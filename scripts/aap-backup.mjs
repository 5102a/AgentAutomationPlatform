#!/usr/bin/env node
// Local PostgreSQL + confirmed-artifact backup/restore CLI.
//
// The database archive is a pg_dump custom-format dump taken from an exported
// snapshot. Delivery receipts are read from the same snapshot, so the dump and
// the artifact list describe one database state. Restore only accepts the
// restricted manifest in this file format, verifies every byte first, and lets
// pg_restore import the archive in a single transaction.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm,
  rmdir, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FORMAT = 'aap-backup';
const FORMAT_VERSION = 1;
const DUMP_FILE = 'database.dump';
const MANIFEST_FILE = 'aap-backup.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TABLES = [
  'tasks', 'plans', 'steps', 'dependencies', 'task_events', 'task_dependencies',
  'task_delegations', 'ledger_budgets', 'ledger_authorizations', 'ledger_operations',
  'ledger_receipts', 'ledger_events', 'rsi_stages', 'rsi_reviews', 'roadmap_phases',
  'roadmap_attempts', 'schema_migrations',
  'rsi_stage_transitions', 'optimizer_proposals', 'optimizer_schedule_state',
];
const SECRETS = new Set();

class BackupError extends Error {}

const USAGE = `用法：
  node scripts/aap-backup.mjs backup --out <目录> [--artifacts <目录>]
  node scripts/aap-backup.mjs restore --from <目录> --artifacts <目录>

备份读取 AAP_DATABASE_URL，默认产物目录为 $AAP_DATA_DIR/artifacts（或 .local/data/artifacts）。
恢复读取 AAP_RESTORE_DATABASE_URL，目标数据库和产物目录必须为空且不同于备份来源。
pg 工具目录可用 AAP_PG_BIN 指定；Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe。
成功向 stdout 输出一行 JSON；失败向 stderr 输出一行 JSON，退出码为 1。`;

function sanitize(value) {
  let text = value instanceof Error ? value.message : String(value ?? '');
  for (const secret of SECRETS) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text;
}

function parseArgs(argv, allowed) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new BackupError(`无法识别的参数：${token}`);
    const equals = token.indexOf('=');
    const name = token.slice(2, equals === -1 ? undefined : equals);
    if (!allowed.includes(name)) throw new BackupError(`无法识别的参数：--${name}`);
    let value = equals === -1 ? argv[index + 1] : token.slice(equals + 1);
    if (equals === -1) index += 1;
    if (!value || value.startsWith('--')) throw new BackupError(`参数 --${name} 缺少值。`);
    if (args[name] !== undefined) throw new BackupError(`参数 --${name} 重复。`);
    args[name] = value;
  }
  return args;
}

function normalizeHost(value) {
  return String(value ?? '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
    .replace(/^localhost$/, '127.0.0.1');
}

function parseDatabaseUrl(value, label) {
  if (!value) throw new BackupError(`${label} 未设置。`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BackupError(`${label} 不是有效的 PostgreSQL 连接地址。`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new BackupError(`${label} 必须是 postgres:// 或 postgresql:// 地址。`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const host = normalizeHost(url.hostname);
  if (!database) throw new BackupError(`${label} 缺少数据库名。`);
  if (!host) throw new BackupError(`${label} 缺少主机名。`);
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BackupError(`${label} 的端口无效。`);
  }
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (/[\r\n]/.test(password)) {
    throw new BackupError(`${label} 的密码包含换行，无法写入临时口令文件。`);
  }
  if (password) {
    SECRETS.add(password);
    SECRETS.add(encodeURIComponent(password));
    SECRETS.add(value);
  }
  return {
    connectionString: value, host, port, database, user, password,
    sslmode: url.searchParams.get('sslmode') ?? undefined,
  };
}

function passEntry(db) {
  const escape = value => String(value).replaceAll('\\', '\\\\').replaceAll(':', '\\:');
  const field = value => (value === '' ? '*' : escape(value));
  return `${[field(db.host), field(String(db.port)), field(db.database), field(db.user), db.password]
    .join(':')}\n`;
}

async function makePassfile(db) {
  const dir = await mkdtemp(join(tmpdir(), 'aap-pgpass-'));
  const path = join(dir, 'pgpass');
  try {
    await writeFile(path, passEntry(db), { mode: 0o600 });
    await chmod(path, 0o600).catch(() => {});
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// The pg tools get only connection routing and a temporary passfile. The user's
// long-term .pgpass and every database URL are removed from the child environment.
function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/DATABASE_URL$/i.test(key) || /^PG/i.test(key)) delete env[key];
  }
  return env;
}

function pgEnv(db, passfile) {
  const env = cleanEnv();
  Object.assign(env, {
    PGHOST: db.host,
    PGPORT: String(db.port),
    PGDATABASE: db.database,
    PGPASSFILE: passfile,
    PGCONNECT_TIMEOUT: '15',
  });
  if (db.user) env.PGUSER = db.user;
  if (db.sslmode) env.PGSSLMODE = db.sslmode;
  return env;
}

// pg_restore needs an explicit target. This db-only URI keeps the host, port,
// user and password out of argv; libpq takes them from the sanitised PG*
// environment and the temporary passfile instead.
function restoreDbname(db) {
  return `postgresql:///${encodeURIComponent(db.database)}`;
}

// True when child is the parent itself or nested inside it. Both are resolved
// absolute paths, so ../ segments cannot escape this check.
function inside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

async function pathInfo(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function resolvePgTool(name) {
  const executable = process.platform === 'win32' ? `${name}.exe` : name;
  const configured = process.env.AAP_PG_BIN;
  const candidates = [];
  if (configured) {
    if (process.platform === 'win32' && !isAbsolute(configured)) {
      throw new BackupError('AAP_PG_BIN 必须是绝对路径。');
    }
    candidates.push(configured);
  }
  candidates.push(join(ROOT, '.local', 'pgsql', 'bin'));
  for (const dir of candidates) {
    const candidate = join(dir, executable);
    if (await isFile(candidate)) return resolve(candidate);
  }
  if (configured) throw new BackupError(`AAP_PG_BIN 中找不到 ${executable}。`);
  if (process.platform === 'win32') {
    throw new BackupError(`找不到 ${executable}，请设置 AAP_PG_BIN 或使用 .local/pgsql/bin。`);
  }
  // Unix may use the parameterised command from PATH; no shell string is built.
  return executable;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function syncFile(path) {
  let handle;
  try {
    handle = await open(path, 'r+');
  } catch {
    return;
  }
  try {
    await handle.sync();
  } catch {
    // Durability is best-effort; the atomic rename still prevents partial names.
  } finally {
    await handle.close();
  }
}

async function writeFileAtomic(path, content) {
  const temporary = `${path}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

class ToolError extends BackupError {
  constructor(label, code, stderr) {
    const tail = String(stderr ?? '').trim().slice(-2000);
    super(`${label}失败（退出码 ${code}）${tail ? `：${tail}` : ''}`);
  }
}

async function runCommand(label, executable, args, options) {
  const cwd = options.cwd ?? ROOT;
  const timeoutMs = options.timeoutMs ?? 900000;
  let command = executable;
  let commandArgs = args;
  if (process.platform === 'win32') {
    const pythonw = process.env.AAP_RSI_PYTHONW ?? process.env.AAP_PYTHONW;
    if (!pythonw || !isAbsolute(pythonw)) {
      throw new BackupError('Windows 需要 AAP_RSI_PYTHONW 指向绝对的 pythonw.exe。');
    }
    if (!isAbsolute(executable)) throw new BackupError('Windows 下 pg 工具必须使用绝对路径。');
    command = pythonw;
    commandArgs = [
      join(ROOT, 'scripts', 'windows.pyw'), 'exec-argv',
      String(Math.max(1, Math.ceil(timeoutMs / 1000))), cwd, executable, ...args,
    ];
  }
  return new Promise((done, fail) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(command, commandArgs, {
      cwd, env: options.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(fail, new BackupError(`${label}超时。`));
    }, timeoutMs + 10000);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-65536); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', error => finish(fail, new BackupError(`${label}无法启动：${error.message}`)));
    child.on('close', code => {
      if (code === 0) finish(done, { stdout, stderr });
      else finish(fail, new ToolError(label, code, stderr));
    });
  });
}

async function assertDumpVersion(pgDump, serverVersion) {
  const { stdout } = await runCommand('pg_dump --version', pgDump, ['--version'], {
    env: cleanEnv(), timeoutMs: 15000,
  });
  const tool = /(\d+)/.exec(stdout);
  const server = /^(\d+)/.exec(String(serverVersion));
  if (tool && server && Number(tool[1]) < Number(server[1])) {
    throw new BackupError(`pg_dump 主版本 ${tool[1]} 低于数据库主版本 ${server[1]}。`);
  }
}

function artifactExtension(workflow) {
  return workflow === 'local.jsonl-summary.v1' ? 'json' : 'mp4';
}

async function readReceipts(client) {
  const { rows } = await client.query(`
    SELECT s.output->>'artifactId' AS artifact_id,
           s.output->>'sha256' AS sha256,
           t.workflow AS workflow
    FROM tasks t
    JOIN plans p ON p.task_id=t.id AND p.version=t.version
    JOIN steps s ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
    WHERE t.status IN ('review','delivered') AND s.status='done'
      AND s.output ? 'artifactId' AND s.output ? 'sha256'
    ORDER BY s.output->>'artifactId'
  `);
  return rows;
}

async function readCounts(client) {
  const counts = {};
  for (const table of TABLES) {
    const { rows: [registered] } = await client.query('SELECT to_regclass($1) AS name', [table]);
    if (!registered?.name) continue;
    const { rows: [row] } = await client.query(`SELECT count(*)::bigint AS n FROM "${table}"`);
    counts[table] = Number(row.n);
  }
  return counts;
}

async function describeArtifacts(directory, receipts) {
  const seen = new Set();
  const artifacts = [];
  for (const receipt of receipts) {
    const id = receipt.artifact_id;
    const sha256 = receipt.sha256;
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new BackupError('交付回执包含无效的产物 ID。');
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
      throw new BackupError(`产物 ${id} 的交付回执缺少有效 SHA-256。`);
    }
    const name = `${id}.${artifactExtension(receipt.workflow)}`;
    if (seen.has(name)) throw new BackupError(`产物 ${name} 在交付回执中重复。`);
    seen.add(name);
    const path = join(directory, name);
    const info = await pathInfo(path);
    if (!info) throw new BackupError(`交付回执登记的产物文件缺失：${name}`);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new BackupError(`产物必须是普通文件：${name}`);
    }
    if (info.size < 1) throw new BackupError(`产物文件为空：${name}`);
    const actual = await sha256File(path);
    if (actual !== sha256) throw new BackupError(`产物文件哈希与交付回执不一致：${name}`);
    artifacts.push({ name, sha256: actual, bytes: info.size });
  }
  artifacts.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return artifacts;
}

function assertObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BackupError(`${label} 结构无效。`);
  }
}

function assertKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new BackupError(`${label} 包含未登记字段 ${key}。`);
  }
}

function isSize(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateManifest(manifest) {
  assertObject(manifest, '备份清单');
  assertKeys(manifest,
    ['format', 'formatVersion', 'createdAt', 'source', 'database', 'artifacts', 'counts', 'totals'],
    '备份清单');
  if (manifest.format !== FORMAT) throw new BackupError('备份清单格式不受支持。');
  if (manifest.formatVersion !== FORMAT_VERSION) throw new BackupError('备份清单版本不受支持。');
  if (typeof manifest.createdAt !== 'string' || Number.isNaN(Date.parse(manifest.createdAt))) {
    throw new BackupError('备份清单缺少有效创建时间。');
  }

  assertObject(manifest.source, '备份来源');
  assertKeys(manifest.source, ['host', 'port', 'database', 'serverVersion', 'migrations'], '备份来源');
  if (typeof manifest.source.host !== 'string' || !manifest.source.host) {
    throw new BackupError('备份来源缺少主机。');
  }
  if (!Number.isInteger(manifest.source.port) || manifest.source.port < 1 || manifest.source.port > 65535) {
    throw new BackupError('备份来源端口无效。');
  }
  if (typeof manifest.source.database !== 'string' || !manifest.source.database) {
    throw new BackupError('备份来源缺少数据库名。');
  }
  if (typeof manifest.source.serverVersion !== 'string' || !manifest.source.serverVersion) {
    throw new BackupError('备份来源缺少数据库版本。');
  }
  if (!Array.isArray(manifest.source.migrations)) throw new BackupError('备份来源缺少迁移版本。');
  const migrations = new Set();
  for (const migration of manifest.source.migrations) {
    assertObject(migration, '迁移版本');
    assertKeys(migration, ['version', 'sha256'], '迁移版本');
    if (!Number.isInteger(migration.version) || migration.version < 1 ||
        !SHA256.test(String(migration.sha256)) || migrations.has(migration.version)) {
      throw new BackupError('备份来源的迁移版本无效或重复。');
    }
    migrations.add(migration.version);
  }

  assertObject(manifest.database, '数据库归档');
  assertKeys(manifest.database, ['file', 'format', 'sha256', 'bytes'], '数据库归档');
  if (manifest.database.file !== DUMP_FILE) throw new BackupError('备份清单的数据库归档文件名不受支持。');
  if (manifest.database.format !== 'custom') throw new BackupError('数据库归档必须是 custom 格式。');
  if (!SHA256.test(String(manifest.database.sha256)) ||
      !Number.isSafeInteger(manifest.database.bytes) || manifest.database.bytes < 1) {
    throw new BackupError('数据库归档的哈希或大小无效。');
  }

  if (!Array.isArray(manifest.artifacts)) throw new BackupError('备份清单缺少产物列表。');
  const names = new Set();
  let artifactBytes = 0;
  for (const artifact of manifest.artifacts) {
    assertObject(artifact, '产物条目');
    assertKeys(artifact, ['name', 'sha256', 'bytes'], '产物条目');
    const match = /^([0-9a-f-]{36})\.(mp4|json)$/.exec(String(artifact.name));
    if (!match || !UUID.test(match[1]) || names.has(artifact.name)) {
      throw new BackupError('备份清单包含无效或重复的产物文件名。');
    }
    if (!SHA256.test(String(artifact.sha256)) ||
        !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1) {
      throw new BackupError(`产物 ${artifact.name} 的哈希或大小无效。`);
    }
    names.add(artifact.name);
    artifactBytes += artifact.bytes;
  }

  assertObject(manifest.counts, '表行数');
  assertKeys(manifest.counts, TABLES, '表行数');
  for (const [table, count] of Object.entries(manifest.counts)) {
    if (!isSize(count)) throw new BackupError(`表 ${table} 的行数无效。`);
  }

  assertObject(manifest.totals, '合计');
  assertKeys(manifest.totals, ['artifacts', 'artifactBytes'], '合计');
  if (manifest.totals.artifacts !== manifest.artifacts.length ||
      manifest.totals.artifactBytes !== artifactBytes) {
    throw new BackupError('备份清单的产物合计与列表不一致。');
  }
  return manifest;
}

async function readManifest(directory) {
  const path = join(directory, MANIFEST_FILE);
  const info = await pathInfo(path);
  if (!info) throw new BackupError('备份目录缺少 aap-backup.json。');
  if (info.isSymbolicLink() || !info.isFile()) throw new BackupError('备份清单必须是普通文件。');
  if (info.size > 8 * 1024 * 1024) throw new BackupError('备份清单过大。');
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new BackupError('备份清单不是有效 JSON。');
  }
  return validateManifest(parsed);
}

async function readMagic(path) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(5);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('latin1');
  } finally {
    await handle.close();
  }
}

async function verifyBackupFiles(directory, manifest) {
  const dump = join(directory, DUMP_FILE);
  const info = await pathInfo(dump);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    throw new BackupError('备份缺少数据库归档文件。');
  }
  if (info.size !== manifest.database.bytes) throw new BackupError('数据库归档大小与清单不一致。');
  if (await sha256File(dump) !== manifest.database.sha256) {
    throw new BackupError('数据库归档哈希与清单不一致。');
  }
  if (await readMagic(dump) !== 'PGDMP') {
    throw new BackupError('数据库归档不是 pg_dump custom 格式。');
  }

  const artifactsDir = join(directory, 'artifacts');
  const artifactsInfo = await pathInfo(artifactsDir);
  if (!artifactsInfo || artifactsInfo.isSymbolicLink() || !artifactsInfo.isDirectory()) {
    throw new BackupError('备份缺少产物目录。');
  }
  const entries = await readdir(artifactsDir, { withFileTypes: true });
  const listed = new Map(manifest.artifacts.map(artifact => [artifact.name, artifact]));
  for (const entry of entries) {
    if (!listed.has(entry.name)) throw new BackupError(`备份产物目录包含未登记文件：${entry.name}`);
    if (!entry.isFile()) throw new BackupError(`备份产物不是普通文件：${entry.name}`);
  }
  for (const artifact of manifest.artifacts) {
    if (!entries.some(entry => entry.name === artifact.name)) {
      throw new BackupError(`备份缺少登记产物：${artifact.name}`);
    }
    const path = join(artifactsDir, artifact.name);
    const item = await pathInfo(path);
    if (!item || item.isSymbolicLink() || !item.isFile()) {
      throw new BackupError(`备份产物不是普通文件：${artifact.name}`);
    }
    if (item.size !== artifact.bytes) throw new BackupError(`备份产物大小与清单不一致：${artifact.name}`);
    if (await sha256File(path) !== artifact.sha256) {
      throw new BackupError(`备份产物哈希与清单不一致：${artifact.name}`);
    }
  }
}

async function assertEmptyDatabase(client) {
  const { rows: [row] } = await client.query(`
    SELECT count(*)::int AS n
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
      AND c.relkind IN ('r','p','v','m','S','f')
  `);
  if (row.n !== 0) throw new BackupError('恢复目标数据库不是空库，已拒绝导入。');
}

async function verifyRestored(client, manifest) {
  const { rows } = await client.query('SELECT version, sha256 FROM schema_migrations ORDER BY version');
  const expected = manifest.source.migrations;
  if (rows.length !== expected.length) {
    throw new BackupError('恢复后的迁移版本数量与清单不一致。');
  }
  for (let index = 0; index < rows.length; index += 1) {
    if (Number(rows[index].version) !== expected[index].version ||
        rows[index].sha256 !== expected[index].sha256) {
      throw new BackupError(`恢复后的迁移版本 ${rows[index].version} 与清单不一致。`);
    }
  }
  const counts = await readCounts(client);
  for (const [table, count] of Object.entries(manifest.counts)) {
    if ((counts[table] ?? 0) !== count) {
      throw new BackupError(`恢复后的表 ${table} 行数与清单不一致。`);
    }
  }
}

// One restore per target database at a time. The session-level advisory lock is
// held by this client and released automatically by PostgreSQL on client.end().
async function acquireRestoreLock(client, db) {
  const digest = createHash('sha256').update(`${db.host}:${db.port}/${db.database}`).digest('hex');
  const key = BigInt.asIntN(64, BigInt(`0x${digest.slice(0, 16)}`)).toString();
  const { rows: [row] } = await client.query(
    'SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
  if (row?.locked !== true) {
    throw new BackupError('同一恢复目标数据库已有恢复流程在运行，已停止。');
  }
}

async function stageArtifacts(directory, manifest, target) {
  const existing = await pathInfo(target);
  const existed = Boolean(existing);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new BackupError('恢复产物目标必须是目录。');
    }
    if ((await readdir(target)).length) {
      throw new BackupError('恢复产物目标目录必须为空。');
    }
  }
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), '.aap-restore-'));
  try {
    for (const artifact of manifest.artifacts) {
      const destination = join(stage, artifact.name);
      await copyFile(join(directory, 'artifacts', artifact.name), destination);
      if (await sha256File(destination) !== artifact.sha256) {
        throw new BackupError(`暂存产物校验失败：${artifact.name}`);
      }
      await syncFile(destination);
    }
    return { stage, existed };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function publishArtifacts(stage, target) {
  const current = await pathInfo(target);
  if (current) {
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new BackupError('恢复产物目标已不再是目录。');
    }
    if ((await readdir(target)).length) {
      throw new BackupError('恢复产物目标目录在恢复期间被占用。');
    }
    await rmdir(target);
  }
  await rename(stage, target);
}

// Withdraw only files from this publish whose bytes still match the manifest.
// Anything unexpected or changed is left in place for diagnosis.
async function withdrawArtifacts(target, manifest, existed) {
  const info = await pathInfo(target);
  if (!info) return [];
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new BackupError('恢复产物目标已不是普通目录，无法安全撤回。');
  }
  const entries = await readdir(target, { withFileTypes: true });
  const listed = new Map(manifest.artifacts.map(artifact => [artifact.name, artifact]));
  const blocked = [];
  for (const entry of entries) {
    const artifact = listed.get(entry.name);
    const path = join(target, entry.name);
    if (!artifact || entry.isSymbolicLink() || !entry.isFile()) {
      blocked.push(entry.name);
      continue;
    }
    const item = await pathInfo(path);
    if (!item || item.isSymbolicLink() || !item.isFile() ||
        item.size !== artifact.bytes || await sha256File(path) !== artifact.sha256) {
      blocked.push(entry.name);
      continue;
    }
    await rm(path);
  }
  if (!blocked.length) {
    await rmdir(target);
    // Leave the previous empty directory in place, as it was before publishing.
    if (existed) await mkdir(target);
  }
  return blocked;
}

async function backup(args) {
  if (!args.out) throw new BackupError('backup 需要 --out。');
  const source = parseDatabaseUrl(process.env.AAP_DATABASE_URL, 'AAP_DATABASE_URL');
  const sourceArtifacts = resolve(args.artifacts ??
    resolve(process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts'));
  const output = resolve(args.out);
  if (await pathInfo(output)) throw new BackupError('备份目标已存在，拒绝覆盖。');
  if (inside(output, sourceArtifacts) || inside(sourceArtifacts, output)) {
    throw new BackupError('备份目标不能与产物目录相同或互相嵌套。');
  }

  const pgDump = await resolvePgTool('pg_dump');
  const sourceInfo = await pathInfo(sourceArtifacts);
  if (!sourceInfo || sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    throw new BackupError('备份产物目录不存在或不是普通目录。');
  }
  const client = new pg.Client({ connectionString: source.connectionString, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [snapshotRow] } = await client.query('SELECT pg_export_snapshot() AS snapshot');
    const snapshot = snapshotRow.snapshot;
    const { rows: [serverRow] } = await client.query(
      "SELECT current_setting('server_version') AS version, current_database() AS database");
    await assertDumpVersion(pgDump, serverRow.version);
    const { rows: migrations } = await client.query(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    const counts = await readCounts(client);
    const receipts = await readReceipts(client);
    const artifacts = await describeArtifacts(sourceArtifacts, receipts);

    await mkdir(dirname(output), { recursive: true });
    const stage = await mkdtemp(join(dirname(output), '.aap-backup-'));
    try {
      await mkdir(join(stage, 'artifacts'));
      for (const artifact of artifacts) {
        const destination = join(stage, 'artifacts', artifact.name);
        await copyFile(join(sourceArtifacts, artifact.name), destination);
        if (await sha256File(destination) !== artifact.sha256) {
          throw new BackupError(`暂存产物校验失败：${artifact.name}`);
        }
        await syncFile(destination);
      }

      const dump = join(stage, DUMP_FILE);
      const passfile = await makePassfile(source);
      try {
        await runCommand('pg_dump', pgDump, [
          '--format=custom', '--compress=6', '--no-owner', '--no-privileges',
          `--snapshot=${snapshot}`, `--file=${dump}`,
        ], { env: pgEnv(source, passfile.path), timeoutMs: 1800000 });
      } finally {
        await passfile.cleanup();
      }
      const dumpBytes = (await stat(dump)).size;
      if (dumpBytes < 1) throw new BackupError('pg_dump 没有生成数据库归档。');
      const dumpSha256 = await sha256File(dump);
      await syncFile(dump);

      const createdAt = new Date().toISOString();
      const manifest = {
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        createdAt,
        source: {
          host: source.host,
          port: source.port,
          database: serverRow.database,
          serverVersion: serverRow.version,
          migrations: migrations.map(row => ({ version: Number(row.version), sha256: row.sha256 })),
        },
        database: { file: DUMP_FILE, format: 'custom', sha256: dumpSha256, bytes: dumpBytes },
        artifacts: artifacts.map(({ name, sha256, bytes }) => ({ name, sha256, bytes })),
        counts,
        totals: {
          artifacts: artifacts.length,
          artifactBytes: artifacts.reduce((total, artifact) => total + artifact.bytes, 0),
        },
      };
      const manifestPath = join(stage, MANIFEST_FILE);
      await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      await syncFile(manifestPath);
      await rename(stage, output);
      return {
        command: 'backup',
        directory: output,
        createdAt,
        source: { host: source.host, port: source.port, database: serverRow.database },
        database: { sha256: dumpSha256, bytes: dumpBytes },
        artifacts: artifacts.length,
        artifactBytes: manifest.totals.artifactBytes,
        migrations: manifest.source.migrations.length,
      };
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  }
}

async function restore(args) {
  if (!args.from) throw new BackupError('restore 需要 --from。');
  if (!args.artifacts) throw new BackupError('restore 需要 --artifacts。');
  const directory = resolve(args.from);
  const target = parseDatabaseUrl(process.env.AAP_RESTORE_DATABASE_URL, 'AAP_RESTORE_DATABASE_URL');
  const targetArtifacts = resolve(args.artifacts);
  const manifest = await readManifest(directory);

  if (normalizeHost(manifest.source.host) === target.host &&
      Number(manifest.source.port) === target.port &&
      manifest.source.database === target.database) {
    throw new BackupError('恢复目标不能是备份来源数据库。');
  }
  if (inside(targetArtifacts, directory)) {
    throw new BackupError('恢复产物目标不能位于备份目录内。');
  }

  await verifyBackupFiles(directory, manifest);

  const pgRestore = await resolvePgTool('pg_restore');
  const client = new pg.Client({ connectionString: target.connectionString, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    await acquireRestoreLock(client, target);
    // Create the passfile before publishing anything, so a failure here cannot
    // leave artifacts published while the database is still empty.
    const passfile = await makePassfile(target);
    try {
      const staged = await stageArtifacts(directory, manifest, targetArtifacts);
      let published = false;
      try {
        // Publish while the database is still empty, so a publish failure cannot
        // leave a restored database behind.
        await assertEmptyDatabase(client);
        await publishArtifacts(staged.stage, targetArtifacts);
        published = true;
        try {
          await runCommand('pg_restore', pgRestore, [
            '--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges',
            '--dbname', restoreDbname(target),
            join(directory, DUMP_FILE),
          ], { env: pgEnv(target, passfile.path), timeoutMs: 1800000 });
        } catch (error) {
          let empty = false;
          try {
            await assertEmptyDatabase(client);
            empty = true;
          } catch {
            // The database state is unknown; keep the published artifacts.
          }
          if (!empty) {
            throw new BackupError(
              `${error.message}；数据库不是空库或状态未知，已保留恢复产物现场。`);
          }
          let blocked;
          try {
            blocked = await withdrawArtifacts(targetArtifacts, manifest, staged.existed);
          } catch (cleanupError) {
            throw new BackupError(
              `${error.message}；数据库已回滚为空，但产物撤回失败，保留现场：${cleanupError.message}`);
          }
          if (blocked.length) {
            throw new BackupError(
              `${error.message}；数据库已回滚为空，但以下产物已变化，未撤回：${blocked.join(', ')}`);
          }
          throw error;
        }
        try {
          await verifyRestored(client, manifest);
        } catch (error) {
          throw new BackupError(`${error.message}；数据库已恢复且产物已发布，保留现场用于诊断。`);
        }
        return {
          command: 'restore',
          sourceDirectory: directory,
          target: { host: target.host, port: target.port, database: target.database },
          artifacts: manifest.artifacts.length,
          artifactBytes: manifest.totals.artifactBytes,
          migrations: manifest.source.migrations.length,
        };
      } finally {
        if (!published) await rm(staged.stage, { recursive: true, force: true });
      }
    } finally {
      await passfile.cleanup();
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const command = process.argv[2];
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    if (!command) process.exitCode = 1;
    return;
  }
  try {
    let result;
    if (command === 'backup') {
      result = await backup(parseArgs(process.argv.slice(3), ['out', 'artifacts']));
    } else if (command === 'restore') {
      result = await restore(parseArgs(process.argv.slice(3), ['from', 'artifacts']));
    } else {
      throw new BackupError(`未知子命令：${command}`);
    }
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, command: command ?? null, error: sanitize(error) }));
    process.exitCode = 1;
  }
}

await main();
