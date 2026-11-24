import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect as netConnect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';

/**
 * 开发版本的独立试跑预览引擎（M5 / v14b）。
 *
 * 预览是 M5「并行」的物理载体：每个开发版本都能起一对自己的 `api + worker`，多个功能
 * 同时试跑，互不干扰，也绝不碰线上数据。这里的三重隔离**缺一不可**：
 *
 * | 维度 | 实现 | 强制断言 |
 * | --- | --- | --- |
 * | 端口 | 回环 `127.0.0.1` 上**先绑 `port: 0` 探测**真实空闲端口再释放，随后启动服务并探活；失败换下一个端口重试 | 端口必须 `≥ 1024`、永远不在 `AAP_PORT`（生产 8786）上、永远不监听 `0.0.0.0` |
 * | 数据库 | 独立 schema `aap_preview_<shortId>`，连接串用 `?options=-c search_path=<schema>` 注入；先 `CREATE SCHEMA`，再在该 schema 内跑该开发版本自己的 `migrate` | 起服务后 `SELECT current_schemas(false)` 必须**恰好**是 `{aap_preview_<shortId>}`；出现 `public`、为空或超集即停机（fail-closed） |
 * | 产物 | 独立临时目录（系统临时目录下的 `aap-preview-*`），停止后整目录删除；失败时保留并打印路径 | 目录必须是本次 `mkdtemp` 新建的、位于系统临时根之下（`resolve` + `realpath` 双校验） |
 *
 * 为什么不用 `scripts/windows.pyw` 的 `exec-argv`：它是「同步等待 + 超时强杀」的一次性命令
 * 执行器，而预览是长驻服务，用它会把整个 Node 进程挂在一次调用上。这里复用的是**同一套
 * 契约**（绝对程序路径 + 独立 argv 数组 + 不解析 shell 字符串 + `windowsHide` + 进程树强杀），
 * 而不是同一个入口。
 *
 * 停机顺序与 `scripts/windows.pyw serve()` 的语义一致：先关子进程 stdin（`AAP_MANAGED=1`
 * 时 `main.ts` 会 `requestDrain()` 优雅排水），到 `stopDeadlineMs` 仍未退出时用
 * `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` 树杀（Windows 上 `SIGKILL` 不可用）。
 * 强杀失败不吞掉：记 `kill_failed` 并保留 PID，如实告诉调用方。
 */

/** 预览 schema 必须匹配的格式（与迁移/文档口径一致）。 */
export const PREVIEW_SCHEMA_PATTERN = /^aap_preview_[a-z0-9_]{4,32}$/;
/** 永不占用的生产端口。 */
export const DEFAULT_PRODUCTION_PORT = 8786;
/** 并发预览实例上限；超过即 `preview_capacity_exceeded`，**不排队、不静默拒绝**。 */
export const MAX_PREVIEW_INSTANCES = 8;
export const DEFAULT_MAX_PREVIEW_INSTANCES = 4;
/** 停机默认期限（毫秒）。 */
export const DEFAULT_STOP_DEADLINE_MS = 120_000;
export const MAX_STOP_DEADLINE_MS = 600_000;
/** 端口探测重试次数上限。 */
export const DEFAULT_PORT_ATTEMPTS = 8;

/** 预览实例的环境变量必须**覆盖或删除**的键（宁可功能缺失，也不能让预览产生真实外部副作用）。 */
const FORCED_OFF_ENV = [
  'AAP_CODE_WORKFLOW_ENABLED',
  'AAP_LLM_BRIEF_ENABLED',
  'AAP_RSI_ENABLED',
  'AAP_RSI_PYTHONW',
  'AAP_ACP_RUN_ROOT',
  'AAP_M5_REGRESSION_DATABASE_URL',
  'AAP_SERVICE_INSTANCE_ID',
] as const;
/**
 * 凭据类变量一律不继承（`AAP_DATABASE_URL` 单独改写，见 `buildPreviewEnv`）。
 *
 * 三道判据，任一命中即剥离：
 *  1. **形状**：结尾是 `TOKEN(S)` / `SECRET(S)` / `API_KEY` / `PASSWORD` / `PASSWD` /
 *     `CREDENTIAL(S)` / `PRIVATE_KEY`。必须同时覆盖「有前缀」与「裸名」两种写法：
 *     裸的 `API_KEY` / `SECRET` / `PASSWORD` 与 `GITHUB_TOKEN` 一样是真的凭据。
 *  2. **任意位置**：`*PASSWORD*` / `*PASSWD*` / `*SECRET*` / `*TOKEN*` / `*API_KEY*` /
 *     `*PRIVATE_KEY*` 出现在名字中间也剥（`AWS_SECRET_ACCESS_KEY`、`MY_TOKEN_FILE`、
 *     `DB_PASSWORD_HINT`）。
 *  3. **数据库/缓存/云连接串**：`PGPASSWORD`、`PGUSER`、`PGHOST`、`PGPORT`、`PGDATABASE`、
 *     `PGPASSFILE`（整个 `PG*` 前缀）、`DATABASE_URL`、`REDIS_URL`、`AWS_*`。这些不是
 *     「看起来像凭据」，而是**真的能连到真实库或真实云账号**（Wave 2C 审计 P1-7）。
 */
const CREDENTIAL_ENV = new RegExp([
  // 1. 形状（结尾）
  '(?:^|_)(?:TOKENS?|SECRETS?|API_?KEY|PASSWORDS?|PASSWD|CREDENTIALS?|PRIVATE_KEY)$',
  // 2. 任意位置（防止中间夹词）
  '(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIAL)',
  // 3. 连接串与云账号
  '^(?:PG[A-Z0-9_]*|DATABASE_URL|REDIS_URL|MONGO[A-Z0-9_]*|AWS[A-Z0-9_]*)',
].join('|'), 'i');
/** 预览永远只接这两类角色。 */
export const PREVIEW_ROLES = ['api', 'worker'] as const;

export type PreviewErrorReason =
  | 'invalid_input'
  | 'preview_capacity_exceeded'
  | 'main_js_missing'
  | 'port_unavailable'
  | 'schema_invalid'
  | 'schema_not_isolated'
  | 'artifact_not_confined'
  | 'plugin_dir_rejected'
  | 'database_url_missing'
  | 'migrate_failed'
  | 'health_failed'
  | 'start_failed'
  | 'already_running'
  | 'not_running'
  | 'stop_failed'
  | 'kill_failed';

export class TrackPreviewError extends Error {
  readonly reason: PreviewErrorReason;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(reason: PreviewErrorReason, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'TrackPreviewError';
    this.reason = reason;
    this.details = details;
  }
}

export interface PreviewHealth {
  readonly ok: boolean;
  readonly release: string | null;
  readonly checkedAt: string;
  readonly statusCode?: number;
}

export interface StartPreviewOptions {
  /** 开发版本标识；必须能派生 `^aap_preview_[a-z0-9_]{4,32}$`。 */
  readonly trackId: string;
  /** 该开发版本自己的仓库根（含 `dist/server/main.js`）；缺省用 `serverEntry` 的目录向上推。 */
  readonly worktreePath?: string;
  /** 直接指定 `dist/server/main.js` 绝对路径（优先于 `worktreePath`）。 */
  readonly serverEntry?: string;
  /** 预览库连接串；缺省读 `AAP_PREVIEW_DATABASE_URL` 或 `AAP_DATABASE_URL`。 */
  readonly databaseUrl?: string;
  /** 平台连接串（仅用于 `CREATE SCHEMA` / `DROP SCHEMA` 与隔离自检）；缺省从 `databaseUrl` 去掉 `options`。 */
  readonly adminDatabaseUrl?: string;
  /** 产物根目录；目录必须在系统临时根之下，且每次 `mkdtemp` 新建。 */
  readonly artifactRoot?: string;
  /** 端口探测次数上限（默认 8）。 */
  readonly portAttempts?: number;
  /** 停机期限（毫秒，默认 120000，上限 600000）。 */
  readonly stopDeadlineMs?: number;
  /** 启动后是否 `DROP SCHEMA … CASCADE`（默认 true）。 */
  readonly dropSchemaOnStop?: boolean;
  /** 追加/覆盖的环境变量（凭据类与强制关闭项仍按规则处理）。 */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 健康探测超时（毫秒，默认 60000）。 */
  readonly healthTimeoutMs?: number;
  /** 插件目录：指向仓库外一律拒绝启动。 */
  readonly pluginsDir?: string;
}

export interface RunningPreview {
  readonly trackId: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly schema: string;
  readonly artifactDir: string;
  readonly apiPid: number;
  readonly workerPid: number;
  readonly health: PreviewHealth;
  /** 预览实例实际使用的 `dist/server/main.js`（用于确认起的是这个开发版本）。 */
  readonly serverEntry: string;
  readonly startedAt: string;
}

interface ManagedPreview extends RunningPreview {
  readonly childProcesses: readonly ChildProcess[];
  readonly logs: readonly string[];
  readonly stopDeadlineMs: number;
  readonly dropSchemaOnStop: boolean;
  readonly databaseUrl: string;
  readonly adminDatabaseUrl: string;
  readonly artifactRoot: string;
  readonly logsDir: string;
  readonly worktreePath: string;
}

/**
 * 按角色分桶的日志（Wave 2C 审计 P1-2）。
 *
 * 单一数组会让「api 打印了一行含 `worker.registered` 字样的日志」被当成 worker 注册
 * 成功；分桶之后，判据只能来自 worker **自己的 stdout**。桶内每行最多保留 400 字符，
 * 每桶最多 200 行——预览只是诊断线索，不需要无限增长。
 */
export class RoleLogs {
  private readonly byRole: Record<'api' | 'worker', string[]> = { api: [], worker: [] };

  private static readonly MAX_LINES = 200;

  push(role: 'api' | 'worker', line: string): void {
    const text = line.trim();
    if (text === '') return;
    const bucket = this.byRole[role];
    bucket.push(text.slice(0, 400));
    if (bucket.length > RoleLogs.MAX_LINES) bucket.splice(0, bucket.length - RoleLogs.MAX_LINES);
  }

  tail(role: 'api' | 'worker', count = 5): string {
    return this.byRole[role].slice(-count).join(' | ');
  }

  /** 全量快照（按角色标注），用于错误详情与停机诊断。 */
  all(): string[] {
    return [
      ...this.byRole.api.map(line => `api: ${line}`),
      ...this.byRole.worker.map(line => `worker: ${line}`),
    ];
  }
}

/** 一个角色自己的日志入口：只把本角色的 stdout/stderr 写进对应桶。 */
class RoleLogSink {
  private registered = false;
  private readonly role: 'api' | 'worker';
  private readonly logs: RoleLogs;

  constructor(role: 'api' | 'worker', logs: RoleLogs) {
    this.role = role;
    this.logs = logs;
  }

  pushStdout(line: string): void {
    const text = line.trim();
    if (text === '') return;
    this.logs.push(this.role, text);
    // 结构化事件：整行必须是 JSON 对象且 `event === 'worker.registered'`。
    // 任何「日志里恰好包含这段文字」的行都不满足这个判据。
    if (this.role === 'worker' && RoleLogSink.isWorkerRegisteredEvent(text)) this.registered = true;
  }

  pushStderr(line: string): void {
    const text = line.trim();
    if (text === '') return;
    this.logs.push(this.role, `[stderr] ${text}`);
  }

  pushLifecycle(message: string): void {
    this.logs.push(this.role, `[lifecycle] ${message}`);
  }

  hasRegistered(): boolean {
    return this.registered;
  }

  private static isWorkerRegisteredEvent(line: string): boolean {
    if (!line.startsWith('{') || !line.endsWith('}')) return false;
    try {
      const parsed = JSON.parse(line) as { event?: unknown };
      return parsed?.event === 'worker.registered';
    } catch {
      return false;
    }
  }
}

/**
 * schema 名派生：清洗后的可读前缀 + 原始 `trackId` 的确定性哈希后缀。
 *
 * 只做「非 `[a-z0-9_]` 折成 `_` + 截断」是不够的：`feat-a`、`feat_a`、`FEAT-A` 会折叠
 * 成同一个 schema，两个开发版本的预览会写进同一个库（Wave 2C 审计 P1-1）。因此后缀取
 * **原始** `trackId`（归一化大小写之前）的 SHA-256 前 8 位：
 *  - 读起来仍然能认出轨道的可读名（前缀保留）；
 *  - 不同的 `trackId` 永不碰撞（不同的原始串 → 不同的哈希前缀，实测碰撞概率 < 2^-32）；
 *  - 结果严格满足 `^aap_preview_[a-z0-9_]{4,32}$`（前缀 ≥1 个字符 + `_` + 8 位十六进制）。
 */
export function previewSchemaName(trackId: string): string {
  const raw = String(trackId ?? '');
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    // `aap_preview_` 之后的尾巴上限是 32 个字符（PREVIEW_SCHEMA_PATTERN），因此可读前缀
    // 最多取 23：23 + `_`(1) + 8 位哈希 = 32。
    .slice(0, 23);
  if (normalized === '' || !/[a-z0-9]/.test(normalized)) {
    // 只有分隔符（`???`、`---`、`.`）的 trackId 派生出的前缀没有任何可读信息，且历史上
    // 这类输入一律 fail-closed；保留这条判据，绝不因为加了哈希后缀就放行。
    throw new TrackPreviewError(
      'schema_invalid',
      `无法从 ${JSON.stringify(trackId)} 派生合法预览 schema（清洗后没有字母或数字）。`,
      { trackId },
    );
  }
  const schema = `aap_preview_${normalized}_${digest}`;
  if (!PREVIEW_SCHEMA_PATTERN.test(schema)) {
    throw new TrackPreviewError(
      'schema_invalid',
      `无法从 ${JSON.stringify(trackId)} 派生合法预览 schema（要求 ${String(PREVIEW_SCHEMA_PATTERN)}）。`,
      { trackId },
    );
  }
  return schema;
}

/**
 * 代码层硬断言：schema 必须匹配白名单格式、不能是 `public`、不能含 SQL 注入字符。
 *
 * 这是一条独立于正则的第二道防线：正则一旦被将来的人放宽，`public` 与引号/分号/注释
 * 字符仍然会被这里拦下。
 */
export function assertPreviewSchema(schema: string): string {
  if (typeof schema !== 'string' || schema === '') {
    throw new TrackPreviewError('schema_invalid', '预览 schema 必须是非空字符串。');
  }
  if (schema === 'public' || schema.toLowerCase() === 'public') {
    throw new TrackPreviewError('schema_invalid', '预览 schema 绝不能是 public。', { schema });
  }
  if (/["'`;\\\s]|--|\/\*|\*\//.test(schema)) {
    throw new TrackPreviewError(
      'schema_invalid',
      `预览 schema 不得含引号、分号、反斜杠、空白或注释字符：${JSON.stringify(schema)}。`,
      { schema },
    );
  }
  if (!PREVIEW_SCHEMA_PATTERN.test(schema)) {
    throw new TrackPreviewError(
      'schema_invalid',
      `预览 schema 必须匹配 ${String(PREVIEW_SCHEMA_PATTERN)}：${JSON.stringify(schema)}。`,
      { schema },
    );
  }
  return schema;
}

/** 把 schema 注入连接串的 `options=-c search_path=<schema>`（覆盖而不是追加）。 */
export function withSearchPath(databaseUrl: string, schema: string): string {
  const checked = assertPreviewSchema(schema);
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new TrackPreviewError('invalid_input', '预览库连接串不是合法 URL。', {});
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new TrackPreviewError('invalid_input', '预览库连接串必须是 postgres:// 或 postgresql://。');
  }
  // 覆盖而不是追加：旧 options 若带着 public 或别的 search_path，会把隔离直接抹掉。
  url.searchParams.set('options', `-c search_path=${checked}`);
  return url.toString();
}

/** 去掉 `options` 参数的连接串（`CREATE SCHEMA` / `DROP SCHEMA` 与隔离自检用）。 */
export function withoutOptions(databaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new TrackPreviewError('invalid_input', '预览库连接串不是合法 URL。', {});
  }
  url.searchParams.delete('options');
  return url.toString();
}

/**
 * 预览子进程的完整环境：**覆盖**关键项、**删除**凭据、强制关闭外部副作用。
 *
 * 关键是 `AAP_DATABASE_URL` 必须被改写成预览 schema 的连接串——不是「也传一个」，
 * 而是必须覆盖，否则预览会写线上库。
 */
export function buildPreviewEnv(
  base: NodeJS.ProcessEnv,
  input: {
    readonly databaseUrl: string | null;
    readonly port: number;
    readonly artifactDir: string;
    readonly schema: string;
    readonly pluginsDir: string | null;
    readonly extra?: Readonly<Record<string, string | undefined>>;
    /**
     * 是否按「托管长驻子进程」启动（置 `AAP_MANAGED=1`）。默认真；
     * 一次性命令（`migrate`）必须传 `false`：`main.ts` 在 `AAP_MANAGED=1` 时会
     * `process.stdin.resume()` 等 stdin 结束，一次性命令挂在那里永不退出。
     */
    readonly managed?: boolean;
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string') continue;
    if (CREDENTIAL_ENV.test(key)) continue;
    env[key] = value;
  }
  for (const key of FORCED_OFF_ENV) delete env[key];
  // 预览绝不接管端口：生产端口被显式改写成本次探测到的端口。
  env.AAP_PORT = String(input.port);
  if (input.managed === false) delete env.AAP_MANAGED;
  else env.AAP_MANAGED = '1';
  env.AAP_DATA_DIR = input.artifactDir;
  env.AAP_CODE_WORKFLOW_ENABLED = '0';
  env.AAP_LLM_BRIEF_ENABLED = '0';
  env.AAP_RSI_ENABLED = '0';
  env.AAP_PREVIEW_SCHEMA = input.schema;
  // 预览实例必须有自己的独立 UIG 指针来源：继承宿主环境会把**宿主生产通道**的
  // `uig-active.json` 当成这个原型的「当前前端版本」，看板于是在原型里展示生产事实。
  // 这里显式收窄到本次预览的产物目录（隔离假值），与 schema / 端口 / 产物目录同级的
  // 第三重隔离；真实指针与否由调用方经 `extra.AAP_UIG_ACTIVE_FILE` 显式给出。
  env.AAP_UIG_ACTIVE_FILE = join(input.artifactDir, 'uig-active.json');
  // 预览池只需极小：api + worker 各 2 条连接足够，避免打爆便携 PG 的 24 条上限。
  env.AAP_PG_POOL_MAX = env.AAP_PG_POOL_MAX ?? '2';
  env.AAP_WORKER_CONCURRENCY = env.AAP_WORKER_CONCURRENCY ?? '1';
  if (input.databaseUrl !== null) env.AAP_DATABASE_URL = input.databaseUrl;
  if (input.pluginsDir !== null) env.AAP_PLUGINS_DIR = input.pluginsDir;
  else delete env.AAP_PLUGINS_DIR;
  for (const [key, value] of Object.entries(input.extra ?? {})) {
    if (value === undefined) {
      delete env[key];
      continue;
    }
    if (CREDENTIAL_ENV.test(key) && key !== 'AAP_DATABASE_URL') continue;
    if ((FORCED_OFF_ENV as readonly string[]).includes(key)) continue;
    env[key] = value;
  }
  return env;
}

/** `main.ts` 的 `loadPluginsForStartup` 在遇到 `external-action` 时会拒载，这里只做路径约束。 */
async function resolvePluginsDir(
  pluginsDir: string | undefined,
  worktreePath: string,
): Promise<string | null> {
  if (pluginsDir === undefined) return null;
  const target = resolve(pluginsDir);
  if (!existsSync(target)) {
    throw new TrackPreviewError(
      'plugin_dir_rejected', `AAP_PLUGINS_DIR 指向的目录不存在：${target}`, { pluginsDir: target });
  }
  const realRoot = await realpath(worktreePath).catch(() => resolve(worktreePath));
  const realTarget = await realpath(target).catch(() => target);
  if (!isInside(realRoot, realTarget) && realRoot !== realTarget) {
    throw new TrackPreviewError(
      'plugin_dir_rejected',
      `预览拒绝加载仓库外插件目录（${realTarget} 不在 ${realRoot} 之下）。`,
      { pluginsDir: realTarget, worktreePath: realRoot },
    );
  }
  return realTarget;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === '') return false;
  if (isAbsolute(rel) || rel.startsWith('..')) return false;
  return !rel.split(/[\\/]/).some(segment => segment === '..');
}

/** 探测一个真实空闲的回环端口：绑 `port: 0` 读到系统分配的端口，立即释放。 */
export async function probeFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        if (!Number.isInteger(port) || port < 1024) {
          reject(new TrackPreviewError('port_unavailable', `未能取得合法回环端口：${String(port)}`));
          return;
        }
        resolvePort(port);
      });
    });
  });
}

function portIsOpen(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>(resolveProbe => {
    const socket: Socket = netConnect({ host, port });
    const done = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveProbe(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function waitPortClosed(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!await portIsOpen(host, port, 300)) return true;
    await pause(150);
  }
  return !await portIsOpen(host, port, 300);
}

async function fetchJson(url: string, timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function systemTaskkill(): string {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return join(root, 'System32', 'taskkill.exe');
}

function systemTasklist(): string {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return join(root, 'System32', 'tasklist.exe');
}

/** Windows 上按 PID 查活；POSIX 用 `process.kill(pid, 0)`。 */
export function pidAlive(pid: number): Promise<boolean> {
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 0);
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
  return new Promise<boolean>(resolveAlive => {
    execFile(systemTasklist(), ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        if (error) return resolveAlive(false);
        resolveAlive(new RegExp(`"${pid}"`).test(stdout));
      });
  });
}

/** 整树强杀：Windows 用 `taskkill /T /F`，POSIX 用 `SIGKILL`。 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>(done => {
      execFile(systemTaskkill(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => done());
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 进程已退出。
  }
}

/**
 * 多版本预览管理器：无全局单例、无共享端口、无共享 schema。
 *
 * 每个实例独占 `{ port, schema, artifactDir, apiPid, workerPid }`；`startPreview` 并发的
 * 两个实例彼此不可见（不同 schema），也彼此不抢端口（各自 `port: 0` 探测）。
 */
export class TrackPreviewManager {
  private readonly running = new Map<string, ManagedPreview>();
  private readonly maxInstances: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly artifactRoot: string;
  private readonly productionPort: number;
  private readonly defaultStopDeadlineMs: number;

  constructor(options: {
    /** 并发预览实例上限（1..8，默认 4）。 */
    readonly maxInstances?: number;
    /** 父进程环境变量基线；缺省 `process.env`。 */
    readonly baseEnv?: NodeJS.ProcessEnv;
    /** 产物根；缺省系统临时目录。 */
    readonly artifactRoot?: string;
    /** 生产端口；缺省 `AAP_PORT` 或 8786。 */
    readonly productionPort?: number;
    readonly stopDeadlineMs?: number;
  } = {}) {
    const max = options.maxInstances ?? DEFAULT_MAX_PREVIEW_INSTANCES;
    if (!Number.isSafeInteger(max) || max < 1 || max > MAX_PREVIEW_INSTANCES) {
      throw new TrackPreviewError(
        'invalid_input', `maxInstances 必须是 1 到 ${MAX_PREVIEW_INSTANCES} 的整数。`, { maxInstances: max });
    }
    this.maxInstances = max;
    this.baseEnv = options.baseEnv ?? process.env;
    this.artifactRoot = resolve(options.artifactRoot ?? tmpdir());
    const configured = Number(this.baseEnv.AAP_PORT ?? '');
    this.productionPort = options.productionPort
      ?? (Number.isSafeInteger(configured) && configured >= 1024 ? configured : DEFAULT_PRODUCTION_PORT);
    const deadline = options.stopDeadlineMs ?? DEFAULT_STOP_DEADLINE_MS;
    if (!Number.isSafeInteger(deadline) || deadline < 1 || deadline > MAX_STOP_DEADLINE_MS) {
      throw new TrackPreviewError(
        'invalid_input', `stopDeadlineMs 必须是 1 到 ${MAX_STOP_DEADLINE_MS} 的整数。`, { stopDeadlineMs: deadline });
    }
    this.defaultStopDeadlineMs = deadline;
  }

  listRunningPreviews(): RunningPreview[] {
    return [...this.running.values()].map(item => this.publicView(item));
  }

  /** 当前占用名额的轨道标识（容量拒绝时原样告诉调用方）。 */
  private occupiedTracks(): string[] {
    return [...this.running.keys()];
  }

  private publicView(item: ManagedPreview): RunningPreview {
    const { childProcesses: _children, logs: _logs, stopDeadlineMs: _deadline,
      dropSchemaOnStop: _drop, databaseUrl: _url, adminDatabaseUrl: _admin, artifactRoot: _root,
      logsDir: _logsDir, worktreePath: _worktree, ...rest } = item;
    return rest;
  }

  /**
   * 启动一个开发版本的预览实例。
   *
   * 顺序严格固定：容量 → 端口 → 产物目录 → 插件目录 → schema/连接串 → `CREATE SCHEMA` →
   * 该版本自己的 `migrate` → `api` → 探活 → `worker` → **隔离自检**（`current_schemas(false)`
   * 必须恰好等于预览 schema）。任何一步失败就回收已经起来的部分，绝不留下半个实例。
   */
  async startPreview(options: StartPreviewOptions): Promise<RunningPreview> {
    const trackId = String(options?.trackId ?? '').trim();
    if (trackId === '') {
      throw new TrackPreviewError('invalid_input', 'trackId 必须是非空字符串。');
    }
    if (this.running.has(trackId)) {
      throw new TrackPreviewError(
        'already_running', `轨道 ${trackId} 已有预览实例在运行。`, { trackId, port: this.running.get(trackId)?.port });
    }
    if (this.running.size >= this.maxInstances) {
      throw new TrackPreviewError(
        'preview_capacity_exceeded',
        `预览实例已达上限 ${this.maxInstances}；当前占用：${this.occupiedTracks().join(', ') || '无'}。`,
        { maxInstances: this.maxInstances, occupied: this.occupiedTracks() },
      );
    }

    const schema = assertPreviewSchema(previewSchemaName(trackId));
    // 第二道防碰撞：即便两个不同 trackId 派生出了同一个 schema（哈希碰撞、或将来有人
    // 改了派生规则），也绝不能有两个运行中的预览写同一个库——那会让 A 的任务出现在
    // B 的预览里，隔离断言随之失效（Wave 2C 审计 P1-1）。
    const occupiedBy = [...this.running.values()].find(item => item.schema === schema);
    if (occupiedBy !== undefined) {
      throw new TrackPreviewError(
        'already_running',
        `预览 schema ${schema} 已被轨道 ${occupiedBy.trackId} 的实例占用，拒绝让两个实例共用一个 schema。`,
        { trackId, schema, occupiedBy: occupiedBy.trackId, port: occupiedBy.port },
      );
    }
    const serverEntry = options.serverEntry !== undefined
      ? resolve(options.serverEntry)
      : join(resolve(requiredWorktree(options.worktreePath, trackId)), 'dist', 'server', 'main.js');
    if (!existsSync(serverEntry)) {
      throw new TrackPreviewError(
        'main_js_missing',
        `预览需要该开发版本自己的构建产物 ${serverEntry}；先在该 worktree 跑 build。`,
        { serverEntry },
      );
    }
    const worktreePath = options.worktreePath !== undefined
      ? resolve(options.worktreePath)
      : inferWorktreeFromEntry(serverEntry);

    const databaseUrlInput = options.databaseUrl
      ?? this.baseEnv.AAP_PREVIEW_DATABASE_URL
      ?? this.baseEnv.AAP_DATABASE_URL;
    if (typeof databaseUrlInput !== 'string' || databaseUrlInput.trim() === '') {
      throw new TrackPreviewError(
        'database_url_missing',
        '预览需要 AAP_PREVIEW_DATABASE_URL 或 AAP_DATABASE_URL（必须显式给出，绝不回落到生产库）。',
      );
    }
    const adminDatabaseUrl = options.adminDatabaseUrl ?? withoutOptions(databaseUrlInput);
    const scopedUrl = withSearchPath(databaseUrlInput, schema);

    const artifactRoot = resolve(options.artifactRoot ?? this.artifactRoot);
    if (!await isConfinedArtifactRoot(artifactRoot)) {
      throw new TrackPreviewError(
        'artifact_not_confined',
        `产物根必须是位于系统临时目录之下的真实目录：${artifactRoot}`,
        { artifactRoot, tmpdir: resolve(tmpdir()) },
      );
    }
    const pluginsDir = await resolvePluginsDir(options.pluginsDir ?? this.baseEnv.AAP_PLUGINS_DIR, worktreePath);

    const stopDeadlineMs = options.stopDeadlineMs ?? this.defaultStopDeadlineMs;
    if (!Number.isSafeInteger(stopDeadlineMs) || stopDeadlineMs < 1 || stopDeadlineMs > MAX_STOP_DEADLINE_MS) {
      throw new TrackPreviewError(
        'invalid_input', `stopDeadlineMs 必须是 1 到 ${MAX_STOP_DEADLINE_MS} 的整数。`, { stopDeadlineMs });
    }

    const attempts = options.portAttempts ?? DEFAULT_PORT_ATTEMPTS;
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 64) {
      throw new TrackPreviewError('invalid_input', 'portAttempts 必须是 1 到 64 的整数。', { portAttempts: attempts });
    }
    const port = await this.reservePort(attempts);
    const artifactDir = await mkdtemp(join(artifactRoot, 'aap-preview-'));
    const logsDir = join(artifactDir, 'logs');
    await mkdir(logsDir, { recursive: true });

    const admin = new pg.Pool({ connectionString: adminDatabaseUrl, max: 1, connectionTimeoutMillis: 5000 });
    const scoped = new pg.Pool({ connectionString: scopedUrl, max: 2, connectionTimeoutMillis: 5000 });
    const children: ChildProcess[] = [];
    // 日志按角色分桶：worker 注册判据只能来自 worker 自己的 stdout（P1-2）。
    const roleLogs = new RoleLogs();
    try {
      await admin.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      // 该开发版本自己的迁移：预览要试的是这个版本，不是线上版本。
      await this.runMigrate({ serverEntry, worktreePath, schema, port, artifactDir, pluginsDir,
        scopedUrl, logs: roleLogs });
      await this.assertSchemaIsolation(scoped, schema);

      const env = buildPreviewEnv(this.baseEnv, {
        databaseUrl: scopedUrl,
        port, artifactDir, schema, pluginsDir,
        ...(options.env === undefined ? {} : { extra: options.env }),
      });
      const apiSink = new RoleLogSink('api', roleLogs);
      const api = this.spawnRole(serverEntry, 'api', env, join(logsDir, 'api.log'), apiSink);
      children.push(api);
      const health = await this.waitHealth(port, options.healthTimeoutMs ?? 60_000, api, roleLogs);
      const workerSink = new RoleLogSink('worker', roleLogs);
      const worker = this.spawnRole(serverEntry, 'worker', env, join(logsDir, 'worker.log'), workerSink);
      children.push(worker);
      // 必须等它注册完成：worker 的排水监听在注册之后才挂上（见 waitWorkerRegistered）。
      await this.waitWorkerRegistered(worker, workerSink, options.healthTimeoutMs ?? 60_000, roleLogs);
      // 隔离自检放在最后：服务自己开放连接之后再验一次，证明「跑起来的那条路径」也在预览 schema 里。
      await this.assertSchemaIsolation(scoped, schema);
      // `health.release` 为空只说明该 worktree 没设 AAP_RELEASE_SHA，不构成失败：如实保留 null。

      const record: ManagedPreview = {
        trackId, port, baseUrl: `http://127.0.0.1:${port}`, schema, artifactDir,
        apiPid: api.pid ?? 0, workerPid: worker.pid ?? 0, health,
        serverEntry, startedAt: new Date().toISOString(),
        childProcesses: children, logs: roleLogs.all(), stopDeadlineMs,
        dropSchemaOnStop: options.dropSchemaOnStop !== false,
        databaseUrl: scopedUrl, adminDatabaseUrl, artifactRoot, logsDir, worktreePath,
      };
      this.running.set(trackId, record);
      return this.publicView(record);
    } catch (error) {
      await this.releaseChildren(children, stopDeadlineMs, roleLogs);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await rm(artifactDir, { recursive: true, force: true }).catch(() => undefined);
      throw error instanceof TrackPreviewError
        ? error
        : new TrackPreviewError('start_failed', errorMessage(error), { schema, logs: roleLogs.all() });
    } finally {
      await scoped.end().catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }

  /** 健康探测入口（`/api/v1/health` 与 `/api/v1/version`）。 */
  async probePreview(trackId: string): Promise<PreviewHealth> {
    const item = this.running.get(trackId);
    if (!item) throw new TrackPreviewError('not_running', `轨道 ${trackId} 没有运行中的预览实例。`, { trackId });
    return this.fetchHealth(item.port, 5000);
  }

  /** 停一个实例：优雅排水 → 超时树杀 → 释放端口 → 删 schema → 删产物目录。 */
  async stopPreview(trackId: string): Promise<{
    readonly trackId: string;
    readonly port: number;
    readonly schema: string;
    readonly schemaDropped: boolean;
    readonly artifactRemoved: boolean;
    readonly portReleased: boolean;
    readonly killed: boolean;
    readonly killFailed: readonly number[];
    readonly errors: readonly string[];
  }> {
    const item = this.running.get(trackId);
    if (!item) throw new TrackPreviewError('not_running', `轨道 ${trackId} 没有运行中的预览实例。`, { trackId });
    this.running.delete(trackId);

    const errors: string[] = [];
    const stopLogs = new RoleLogs();
    const killFailed = await this.releaseChildren(item.childProcesses, item.stopDeadlineMs, stopLogs);
    errors.push(...stopLogs.all());
    const portReleased = await waitPortClosed('127.0.0.1', item.port, 10_000);
    if (!portReleased) errors.push(`端口 ${item.port} 在 10 秒内仍未释放。`);

    let schemaDropped = false;
    if (item.dropSchemaOnStop) {
      // schema 名在 startPreview 里已经过 assertPreviewSchema，这里再断言一次再拼进标识符。
      const safe = assertPreviewSchema(item.schema);
      const admin = new pg.Pool({ connectionString: item.adminDatabaseUrl, max: 1, connectionTimeoutMillis: 5000 });
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${safe}" CASCADE`);
        schemaDropped = true;
      } catch (error) {
        errors.push(`删除预览 schema 失败：${errorMessage(error)}`);
      } finally {
        await admin.end().catch(() => undefined);
      }
    }

    let artifactRemoved = false;
    try {
      await rm(item.artifactDir, { recursive: true, force: true });
      artifactRemoved = !existsSync(item.artifactDir);
    } catch (error) {
      errors.push(`删除预览产物目录失败：${errorMessage(error)}`);
    }
    if (!artifactRemoved && !errors.some(text => text.includes('产物目录'))) {
      errors.push(`预览产物目录仍然存在：${item.artifactDir}`);
    }
    return {
      trackId, port: item.port, schema: item.schema, schemaDropped, artifactRemoved, portReleased,
      killed: killFailed.length === 0, killFailed, errors,
    };
  }

  /** 停掉全部实例；返回逐实例结果，任一失败不掩盖其余实例。 */
  async stopAll(): Promise<Array<Awaited<ReturnType<TrackPreviewManager['stopPreview']>>>> {
    const results = [];
    for (const trackId of [...this.running.keys()]) {
      try {
        results.push(await this.stopPreview(trackId));
      } catch (error) {
        results.push({
          trackId, port: 0, schema: '', schemaDropped: false, artifactRemoved: false,
          portReleased: false, killed: false, killFailed: [],
          errors: [errorMessage(error)],
        });
      }
    }
    return results;
  }

  // ---------------------------------------------------------------- 内部步骤

  private async reservePort(attempts: number): Promise<number> {
    const tried = new Set<number>();
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const candidate = await probeFreePort('127.0.0.1');
      if (candidate < 1024) {
        tried.add(candidate);
        continue;
      }
      if (candidate === this.productionPort) {
        // 绝不占用生产端口，换一个。
        tried.add(candidate);
        continue;
      }
      if ([...this.running.values()].some(item => item.port === candidate)) {
        tried.add(candidate);
        continue;
      }
      // 探测到的端口必须此刻确实空闲（探测与启动之间可能被别人抢走）。
      if (await portIsOpen('127.0.0.1', candidate, 300)) {
        tried.add(candidate);
        continue;
      }
      return candidate;
    }
    throw new TrackPreviewError(
      'port_unavailable',
      `连续 ${attempts} 次都没拿到可用回环端口（已试：${[...tried].join(', ') || '无'}）。`,
      { attempts, tried: [...tried] },
    );
  }

  private async runMigrate(input: {
    readonly serverEntry: string;
    readonly worktreePath: string;
    readonly schema: string;
    readonly port: number;
    readonly artifactDir: string;
    readonly pluginsDir: string | null;
    readonly scopedUrl: string;
    readonly logs: RoleLogs;
  }): Promise<void> {
    const env = buildPreviewEnv(this.baseEnv, {
      databaseUrl: input.scopedUrl,
      port: input.port, artifactDir: input.artifactDir, schema: input.schema, pluginsDir: input.pluginsDir,
      // `migrate` 是一次性命令：带上 AAP_MANAGED=1 会挂在 stdin 上永不退出。
      managed: false,
    });
    await new Promise<void>((done, fail) => {
      execFile(process.execPath, [input.serverEntry, 'migrate'], {
        cwd: input.worktreePath, env, windowsHide: true, encoding: 'utf8', timeout: 300_000,
      }, (error, stdout, stderr) => {
        const text = `${stdout ?? ''}${stderr ?? ''}`.trim();
        if (!error) {
          input.logs.push('worker', `migrate ok: ${text.split('\n').slice(-1)[0] ?? ''}`);
          done();
          return;
        }
        input.logs.push('worker', `migrate failed: ${text}`);
        fail(new TrackPreviewError(
          'migrate_failed',
          `预览 schema ${input.schema} 的迁移失败：${text || errorMessage(error)}`,
          { schema: input.schema, output: text },
        ));
      });
    });
  }

  private async assertSchemaIsolation(pool: pg.Pool, schema: string): Promise<void> {
    // `current_schemas` 返回 `name[]`（OID 1003），`pg` 默认不解析该类型，会原样返回
    // `"{a,b}"` 字符串。这里显式转成 `text[]`（OID 1009，`pg` 会解析），再兜一层字符串解析，
    // 绝不因为「拿到的不是数组就当空集」把隔离判成失败（等于悄悄禁用这道断言）。
    const { rows: [row] } = await pool.query<{ schemas: string[] | string | null }>(
      'SELECT current_schemas(false)::text[] AS schemas');
    const schemas = parsePgArrayLiteral(row?.schemas);
    const publicHits = schemas.filter(item => item === 'public');
    if (publicHits.length > 0 || schemas.length !== 1 || schemas[0] !== schema) {
      throw new TrackPreviewError(
        'schema_not_isolated',
        `预览 schema 隔离自检失败：current_schemas(false) = {${schemas.join(',')}}，期望恰好 {${schema}}。`,
        { schema, actual: schemas },
      );
    }
  }

  private spawnRole(
    serverEntry: string,
    role: 'api' | 'worker',
    env: NodeJS.ProcessEnv,
    logPath: string,
    logSink: RoleLogSink,
  ): ChildProcess {
    const child = spawn(process.execPath, [serverEntry, role], {
      env,
      cwd: dirname(serverEntry),
      // Windows 严格无控制台窗口；stdio 全部走管道再重定向到文件，不污染父终端。
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const append = (chunk: Buffer) => {
      void appendFile(logPath, chunk).catch(() => undefined);
    };
    // stdout 与 stderr 都进同一个文件，但**只把本角色自己的 stdout 行进内存桶**：
    // `api` 的日志永远进不了 `worker` 的桶，因此「看到了别的角色打印的
    // worker.registered」这种串扰在结构上不存在（Wave 2C 审计 P1-2）。
    child.stdout?.on('data', (chunk: Buffer) => {
      append(chunk);
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        logSink.pushStdout(line);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      append(chunk);
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        logSink.pushStderr(line);
      }
    });
    child.once('error', error => logSink.pushLifecycle(`spawn error ${errorMessage(error)}`));
    child.once('exit', (code, signal) => {
      logSink.pushLifecycle(`exit code=${String(code)} signal=${String(signal)}`);
    });
    return child;
  }

  /**
   * 等 worker 在自己的注册表里落地（`worker.registered`）。
   *
   * 这不是「多等一会儿」的礼节：`main.ts` 的优雅排水监听在 `startWorkerPool` 返回之后才注册，
   * 若子进程还没来得及注册就关 stdin，`stdin` 的 `end` 事件会丢失，worker 会一直挂到停机期限
   * 才被强杀。因此「worker 已注册」是启动成功的最后一道判据，也是优雅停机的前置条件。
   *
   * 只解析 **worker 自己的 stdout**（`logSink` 专属于这个角色）：`api` 打印的日志、
   * worker 的 stderr、以及父进程的其它输出都不会满足这个判据。
   */
  private async waitWorkerRegistered(
    worker: ChildProcess,
    logSink: RoleLogSink,
    timeoutMs: number,
    logs: RoleLogs,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let exited = false;
    const onExit = () => { exited = true; };
    worker.once('exit', onExit);
    try {
      while (Date.now() < deadline) {
        if (exited) {
          throw new TrackPreviewError(
            'start_failed',
            `预览 worker 在注册前就退出了；日志：${logs.tail('worker') || '无'}`,
            { logs: logs.all() },
          );
        }
        // worker 进程必须仍然存活，且它自己的 stdout 里有结构化的 worker.registered 事件。
        if (logSink.hasRegistered()) return;
        await pause(100);
      }
      throw new TrackPreviewError(
        'start_failed',
        `预览 worker 在 ${timeoutMs}ms 内未注册；日志：${logs.tail('worker') || '无'}`,
        { logs: logs.all() },
      );
    } finally {
      worker.removeListener('exit', onExit);
    }
  }

  private async waitHealth(
    port: number,
    timeoutMs: number,
    api: ChildProcess,
    logs: RoleLogs,
  ): Promise<PreviewHealth> {
    const until = Date.now() + timeoutMs;
    let lastError = '未探测';
    let exited = false;
    api.once('exit', () => { exited = true; });
    while (Date.now() < until) {
      if (exited) {
        throw new TrackPreviewError(
          'health_failed', `预览 api 在探活前就退出了；日志：${logs.tail('api')}`,
          { port, logs: logs.all() });
      }
      try {
        const health = await this.fetchHealth(port, 5000);
        if (health.ok) return health;
        lastError = `status=${String(health.statusCode)}`;
      } catch (error) {
        lastError = errorMessage(error);
      }
      await pause(250);
    }
    throw new TrackPreviewError(
      'health_failed', `预览 api 在 ${timeoutMs}ms 内未通过健康探测（${lastError}）。`,
      { port, logs: logs.all() });
  }

  private async fetchHealth(port: number, timeoutMs: number): Promise<PreviewHealth> {
    const checkedAt = () => new Date().toISOString();
    const health = await fetchJson(`http://127.0.0.1:${port}/api/v1/health`, timeoutMs);
    if (health.status !== 200) {
      throw new TrackPreviewError(
        'health_failed', `GET /api/v1/health 返回 ${health.status}。`, { status: health.status });
    }
    const body = health.body === null || typeof health.body !== 'object'
      ? {}
      : health.body as Record<string, unknown>;
    const release = normalizeHealthRelease(body.release);
    // `/api/v1/health` 的 ok 字段是权威；缺失时以 HTTP 200 为准（版本差异不伪造 ok）。
    const ok = body.ok === undefined ? true : body.ok === true;
    return { ok, release, checkedAt: checkedAt(), statusCode: health.status };
  }

  private async releaseChildren(
    children: readonly ChildProcess[],
    stopDeadlineMs: number,
    logs: RoleLogs,
  ): Promise<number[]> {
    const killFailed: number[] = [];
    // 第一步：关闭 stdin 触发 `AAP_MANAGED=1` 的优雅排水（与 scripts/windows.pyw serve() 同语义）。
    for (const child of children) {
      try {
        child.stdin?.end();
      } catch {
        // 已关闭。
      }
    }
    for (const child of children) {
      const pid = child.pid;
      if (pid === undefined) continue;
      const exited = await waitExit(child, stopDeadlineMs);
      if (exited) continue;
      logs.push('worker', `[lifecycle] child ${pid} 未在 ${stopDeadlineMs}ms 内排水退出，改为整树强杀。`);
      await killTree(pid);
      const killed = await waitExit(child, 15_000);
      if (!killed && await pidAlive(pid)) {
        killFailed.push(pid);
        logs.push('worker', `[lifecycle] child ${pid} 强杀后仍然存活。`);
      }
    }
    return killFailed;
  }
}

function requiredWorktree(worktreePath: string | undefined, trackId: string): string {
  if (worktreePath === undefined || worktreePath.trim() === '') {
    throw new TrackPreviewError(
      'invalid_input',
      `轨道 ${trackId} 必须给出 worktreePath 或 serverEntry（预览要起该开发版本自己的 dist/server/main.js）。`,
      { trackId },
    );
  }
  return worktreePath;
}

function inferWorktreeFromEntry(serverEntry: string): string {
  // `<worktree>/dist/server/main.js` → `<worktree>`
  return dirname(dirname(dirname(serverEntry)));
}

async function isConfinedArtifactRoot(artifactRoot: string): Promise<boolean> {
  const tmp = resolve(tmpdir());
  if (artifactRoot === tmp) return true;
  if (!isInside(tmp, artifactRoot)) return false;
  const realTmp = await realpath(tmp).catch(() => tmp);
  const realRoot = await realpath(artifactRoot).catch(() => null);
  if (realRoot === null) return false;
  if (realRoot === realTmp) return true;
  return isInside(realTmp, realRoot);
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>(done => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      done(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      done(true);
    };
    child.once('exit', onExit);
  });
}

function normalizeHealthRelease(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) ? value : null;
}

/**
 * 解析 `pg` 回传的数组值。正常路径是已解析的 `string[]`；若驱动没解析该 OID，
 * 会拿到 PostgreSQL 数组字面量 `"{a,b}"`，这里按字面量拆一次，避免把有效结果误判成空集。
 */
export function parsePgArrayLiteral(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return [];
  const body = text.slice(1, -1);
  if (body === '') return [];
  return body.split(',').map(item => {
    const trimmed = item.trim();
    return trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : trimmed;
  }).filter(item => item !== '');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
