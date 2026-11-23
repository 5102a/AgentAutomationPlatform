import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { BENCH_SUITES, DEFAULT_TASK_TIMEOUT_MS } from './bench-types.ts';
import type {
  BenchManifest, BenchSuite, BenchTaskSpec, HostExclusiveVerdict, TaskResourceKind,
} from './bench-types.ts';
import type { HarnessScopeLayer } from './policy.ts';

/**
 * 盲测沙箱引擎（v7-A）。
 *
 * 题库先做 SHA-256 与去 .git 校验；沙箱只拿到去历史的快照和按作用域挂载的
 * Overlay；断言脚本留在宿主机，判决只来自宿主机私有回执文件，候选 stdout 与
 * 沙箱内的任何输出都不参与打分。只用 node: 标准库。
 */

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_TIMEOUT_MS = 3_600_000;
const DOMAINS: readonly BenchTaskSpec['domain'][] = ['aap-internal', 'external-ood'];
const RESOURCES: readonly TaskResourceKind[] = ['pg', 'non-pg'];
const SCOPE_LAYERS: readonly HarnessScopeLayer[] = ['general', 'repo-aap'];

// 断言脚本与健康探针只需要能启动 Node 的最小系统环境。
const SAFE_ENV_NAMES = new Set([
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'SYSTEMDRIVE', 'WINDIR', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]);

export function safeSystemEnv(
  base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SAFE_ENV_NAMES.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

// 键排序、无空白、跳过 undefined 的规范 JSON，用作清单摘要与相等比较。
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
}

// 相对路径只允许正斜杠、非空段，且不含 `.`/`..`/盘符/绝对路径。
function relSegments(value: unknown, label: string): string[] {
  if (typeof value !== 'string' || value === '') throw new Error(`${label}必须是非空相对路径。`);
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error(`${label}不是安全的相对路径：${value}`);
  }
  const segments = value.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label}含越界或空路径段：${value}`);
  }
  return segments;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

// 逐级 lstat，任一级是符号链接即拒绝，路径不存在给出清晰错误。
async function resolvePlain(root: string, segments: readonly string[], label: string): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw new Error(`${label}不存在：${segments.join('/')}`);
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error(`${label}含符号链接，拒绝：${segments.join('/')}`);
  }
  return current;
}

interface TreeScan {
  readonly files: string[];
  readonly gitEntries: string[];
}

// 递归扫描目录。.git（文件或目录，大小写不敏感）只记录、不深入；符号链接直接拒绝。
async function scanTree(dir: string, prefix = '', scan: TreeScan = { files: [], gitEntries: [] }): Promise<TreeScan> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.name.toLowerCase() === '.git') {
      scan.gitEntries.push(rel);
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`题库含符号链接，拒绝：${rel}`);
    if (entry.isDirectory()) await scanTree(join(dir, entry.name), rel, scan);
    else if (entry.isFile()) scan.files.push(rel);
    else throw new Error(`题库含不支持的文件类型：${rel}`);
  }
  return scan;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是普通对象。`);
  return value as Record<string, unknown>;
}

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label}必须是非空字符串。`);
  return value;
}

function parseTask(value: unknown, index: number): BenchTaskSpec {
  const raw = record(value, `题目 #${index}`);
  const id = nonEmpty(raw.id, `题目 #${index} 的 id`);
  if (!TASK_ID.test(id)) throw new Error(`题目 id 非法：${id}`);
  const label = `题目 ${id}`;
  const suite = raw.suite;
  if (!BENCH_SUITES.includes(suite as BenchSuite)) throw new Error(`${label}的 suite 非法。`);
  const domain = raw.domain;
  if (!DOMAINS.includes(domain as BenchTaskSpec['domain'])) throw new Error(`${label}的 domain 非法。`);
  const resource = raw.resource;
  if (!RESOURCES.includes(resource as TaskResourceKind)) throw new Error(`${label}的 resource 非法。`);
  const snapshotRelPath = relSegments(raw.snapshotRelPath, `${label}的快照路径`).join('/');
  const verifierRelPath = relSegments(raw.verifierRelPath, `${label}的断言脚本路径`).join('/');
  const prompt = nonEmpty(raw.prompt, `${label}的 prompt`);
  let referencePatchRelPath: string | undefined;
  if (raw.referencePatchRelPath !== undefined) {
    referencePatchRelPath = relSegments(raw.referencePatchRelPath, `${label}的参考补丁路径`).join('/');
  }
  let lockSha256: string | undefined;
  if (raw.lockSha256 !== undefined) {
    if (typeof raw.lockSha256 !== 'string' || !SHA256.test(raw.lockSha256)) {
      throw new Error(`${label}的 lockSha256 必须是 64 位小写十六进制。`);
    }
    lockSha256 = raw.lockSha256;
  }
  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== 'number' || !Number.isSafeInteger(raw.timeoutMs) ||
        raw.timeoutMs < 1 || raw.timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`${label}的 timeoutMs 必须是 1 到 ${MAX_TIMEOUT_MS} 的整数。`);
    }
    timeoutMs = raw.timeoutMs;
  }
  return {
    id,
    suite: suite as BenchSuite,
    domain: domain as BenchTaskSpec['domain'],
    resource: resource as TaskResourceKind,
    snapshotRelPath,
    verifierRelPath,
    prompt,
    ...(lockSha256 !== undefined ? { lockSha256 } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(referencePatchRelPath !== undefined ? { referencePatchRelPath } : {}),
  };
}

function parseManifest(value: unknown): BenchManifest {
  const raw = record(value, '题库清单');
  const version = nonEmpty(raw.version, '清单 version');
  const epochId = nonEmpty(raw.epochId, '清单 epochId');
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : '';
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) throw new Error('清单 tasks 不能为空。');
  if (!Array.isArray(raw.files) || raw.files.length === 0) throw new Error('清单 files 不能为空。');
  const tasks = raw.tasks.map((item, index) => parseTask(item, index));
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) throw new Error(`题目 id 重复：${task.id}`);
    ids.add(task.id);
  }
  const seen = new Set<string>();
  const files = raw.files.map((item, index) => {
    const entry = record(item, `清单文件 #${index}`);
    const segments = relSegments(entry.path, `清单文件 #${index} 的路径`);
    if (segments.some(segment => segment.toLowerCase() === '.git')) {
      throw new Error(`清单不得登记 .git 内容：${segments.join('/')}`);
    }
    const path = segments.join('/');
    if (path === 'manifest.json') throw new Error('清单不得登记 manifest.json 自身。');
    if (seen.has(path)) throw new Error(`清单文件重复：${path}`);
    seen.add(path);
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
      throw new Error(`清单文件 ${path} 的 sha256 必须是 64 位小写十六进制。`);
    }
    return { path, sha256: entry.sha256 };
  });
  return { version, epochId, createdAt, tasks, files };
}

function covers(files: ReadonlySet<string>, rel: string): boolean {
  if (files.has(rel)) return true;
  const prefix = `${rel}/`;
  for (const path of files) if (path.startsWith(prefix)) return true;
  return false;
}

/**
 * 校验题库并返回清单与 manifest.json 规范化字节的 SHA-256。
 * 任何一项不满足都抛错：快照含 .git、文件越界或为符号链接、摘要不符、
 * 题库里存在清单未登记的文件、断言脚本/参考解混进快照目录。
 */
export async function verifyBenchManifest(
  benchRoot: string,
): Promise<{ manifest: BenchManifest; manifestSha256: string }> {
  const root = resolve(benchRoot);
  const manifestPath = join(root, 'manifest.json');
  let bytes: Buffer;
  try {
    const info = await lstat(manifestPath);
    if (!info.isFile()) throw new Error('manifest.json 必须是普通文件。');
    bytes = await readFile(manifestPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') throw new Error('题库缺少 manifest.json。');
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('manifest.json 不是合法 JSON。');
  }
  const manifest = parseManifest(parsed);

  // 先堵 .git：一旦快照里有 Git 元数据，`git log` 就能读到未来修复。
  const snapshotDirs: string[] = [];
  for (const task of manifest.tasks) {
    const segments = relSegments(task.snapshotRelPath, `题目 ${task.id} 的快照路径`);
    const dir = await resolvePlain(root, segments, `题目 ${task.id} 的快照目录`);
    if (!(await stat(dir)).isDirectory()) throw new Error(`题目 ${task.id} 的快照必须是目录。`);
    const scan = await scanTree(dir);
    if (scan.gitEntries.length > 0) {
      throw new Error(`题目 ${task.id} 的快照内存在 .git（${scan.gitEntries[0]}），拒绝加载以防泄漏未来修复历史。`);
    }
    snapshotDirs.push(segments.join('/'));
  }

  const declared = new Map(manifest.files.map(file => [file.path, file.sha256] as const));
  const declaredPaths = new Set(declared.keys());
  for (const task of manifest.tasks) {
    const secret: Array<[string, string]> = [[task.verifierRelPath, '断言脚本']];
    if (task.referencePatchRelPath !== undefined) secret.push([task.referencePatchRelPath, '参考补丁']);
    for (const [rel, what] of secret) {
      if (!covers(declaredPaths, rel)) throw new Error(`题目 ${task.id} 的${what}未登记在清单里：${rel}`);
      if (snapshotDirs.some(dir => rel === dir || rel.startsWith(`${dir}/`))) {
        throw new Error(`题目 ${task.id} 的${what}位于快照目录内，会泄漏进沙箱：${rel}`);
      }
    }
  }

  for (const file of manifest.files) {
    const abs = await resolvePlain(root, file.path.split('/'), '题库文件');
    if (!(await lstat(abs)).isFile()) throw new Error(`题库文件必须是普通文件：${file.path}`);
    if (sha256Hex(await readFile(abs)) !== file.sha256) {
      throw new Error(`题库文件 ${file.path} 的 SHA-256 与清单不符。`);
    }
  }

  // 清单之外的文件同样会被拷进沙箱或被断言脚本读到，必须全部登记。
  const everything = await scanTree(root);
  for (const path of everything.files) {
    if (path === 'manifest.json') continue;
    if (!declared.has(path)) throw new Error(`题库含未登记文件：${path}`);
  }

  return { manifest, manifestSha256: sha256Hex(canonicalJson(parsed)) };
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error(`挂载源是符号链接，拒绝：${path}`);
    return info.isDirectory();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

// 深拷贝普通文件：不复制 .git，不跟随符号链接（遇到即拒绝），可按绝对路径排除。
async function copyTree(src: string, dest: string, excluded: ReadonlySet<string>): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git') continue;
    const from = join(src, entry.name);
    if (excluded.has(resolve(from))) continue;
    const to = join(dest, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`拷贝源含符号链接，拒绝：${from}`);
    if (entry.isDirectory()) await copyTree(from, to, excluded);
    else if (entry.isFile()) await copyFile(from, to);
    else throw new Error(`拷贝源含不支持的文件类型：${from}`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

// Windows 上杀毒/索引器偶尔会短暂占用刚写完的文件，清理带重试，仍失败才抛。
async function removeWithRetry(dir: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch (error) {
      last = error;
      await delay(100 * (attempt + 1));
    }
  }
  throw last;
}

function onceCleanup(dir: string): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    pending ??= removeWithRetry(dir);
    return pending;
  };
}

async function secretPaths(root: string, task: BenchTaskSpec): Promise<Set<string>> {
  const excluded = new Set<string>([resolve(root, ...task.verifierRelPath.split('/'))]);
  if (task.referencePatchRelPath !== undefined) {
    excluded.add(resolve(root, ...task.referencePatchRelPath.split('/')));
  }
  return excluded;
}

// 只把去历史的快照放进临时沙箱，不含 .git、断言脚本与参考解。
async function materializeSnapshot(
  benchRoot: string,
  task: BenchTaskSpec,
): Promise<{ sandboxDir: string; cleanup: () => Promise<void> }> {
  const root = resolve(benchRoot);
  const source = await resolvePlain(root, relSegments(task.snapshotRelPath, '快照路径'), '快照目录');
  if (!(await stat(source)).isDirectory()) throw new Error(`题目 ${task.id} 的快照必须是目录。`);
  const sandboxDir = await mkdtemp(join(tmpdir(), 'aap-bench-task-'));
  const cleanup = onceCleanup(sandboxDir);
  try {
    await copyTree(source, sandboxDir, await secretPaths(root, task));
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  return { sandboxDir, cleanup };
}

/**
 * 创建独立沙箱并按双作用域挂载 Overlay。
 *
 * - harness/general 始终挂载（若存在）。
 * - 只有 aap-internal 题且 scopeLayer 为 repo-aap，才挂载 harness/repo-aap 与
 *   .agents/skills。
 * - external-ood 题绝不挂载后两者，即使调用方传了 repo-aap 也直接跳过，
 *   不污染外部独立 OOD 微仓。
 * mountedPaths 是相对沙箱根的正斜杠路径。
 */
export async function prepareTaskSandbox(input: {
  benchRoot: string;
  task: BenchTaskSpec;
  harnessRoot: string;
  scopeLayer: HarnessScopeLayer;
  /**
   * 可选：为本次挂载求 harness 基线摘要（P1-10）。默认取 `harnessRoot` 本身：
   * 调用方本来就传了 harness 根，摘要因此**默认就有**，不需要额外改动调用链；
   * 传 `false` 可显式关闭（保持零扫描的旧行为）。
   */
  readonly baselineSnapshotDir?: string | false;
}): Promise<{
  sandboxDir: string;
  mountedPaths: string[];
  harnessSnapshotSha256?: string;
  harnessSnapshotTrees?: string[];
  cleanup: () => Promise<void>;
}> {
  const { task, scopeLayer } = input;
  if (!DOMAINS.includes(task.domain)) throw new Error(`题目 ${task.id} 的 domain 非法。`);
  if (!SCOPE_LAYERS.includes(scopeLayer)) throw new Error('作用域层必须是 general 或 repo-aap。');
  const harnessRoot = resolve(input.harnessRoot);
  const mounts: Array<{ from: string; to: string }> = [
    { from: join(harnessRoot, 'harness', 'general'), to: 'harness/general' },
  ];
  if (task.domain === 'aap-internal' && scopeLayer === 'repo-aap') {
    mounts.push(
      { from: join(harnessRoot, 'harness', 'repo-aap'), to: 'harness/repo-aap' },
      { from: join(harnessRoot, '.agents', 'skills'), to: '.agents/skills' },
    );
  }
  const { sandboxDir, cleanup } = await materializeSnapshot(input.benchRoot, task);
  const mountedPaths: string[] = [];
  try {
    for (const mount of mounts) {
      if (!(await isDirectory(mount.from))) continue;
      await copyTree(mount.from, join(sandboxDir, ...mount.to.split('/')), new Set());
      mountedPaths.push(mount.to);
    }
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  // 基线摘要覆盖**本次真正挂载**的子树，且只挂 general 的部署形态也能算。
  // 默认用 harnessRoot 本身：评测挂载的来源就是它，摘要必须描述同一份内容。
  const snapshotRoot = input.baselineSnapshotDir === undefined ? harnessRoot : input.baselineSnapshotDir;
  if (snapshotRoot !== false) {
    const snapshot = await computeHarnessSnapshotDigest(snapshotRoot, {
      paths: mountedPaths,
    });
    return {
      sandboxDir,
      mountedPaths,
      harnessSnapshotSha256: snapshot.sha256,
      harnessSnapshotTrees: snapshot.trees,
      cleanup,
    };
  }
  return { sandboxDir, mountedPaths, cleanup };
}

export interface VerifierInvocation {
  readonly verifierPath: string;
  readonly sandboxDir: string;
  readonly hostResultPath: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env: Record<string, string>;
}

// 注入点：单测用它替换真实子进程。实现只需把回执写到 hostResultPath，返回值与
// stdout 一律不被采信。
export type VerifierRunner = (invocation: VerifierInvocation) => Promise<void>;

const defaultVerifierRunner: VerifierRunner = invocation => new Promise<void>((resolveRun, reject) => {
  execFile(
    process.execPath,
    [invocation.verifierPath, invocation.sandboxDir, invocation.hostResultPath],
    {
      cwd: invocation.cwd,
      windowsHide: true,
      timeout: invocation.timeoutMs,
      env: invocation.env,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    },
    // stdout/stderr 在这里被刻意丢弃，判决只来自回执文件。
    error => (error ? reject(error) : resolveRun()),
  );
});

async function readReceipt(
  path: string,
  taskId: string,
): Promise<{ passed: boolean; summary: string } | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const receipt = parsed as { taskId?: unknown; passed?: unknown; summary?: unknown };
  if (receipt.taskId !== taskId || typeof receipt.passed !== 'boolean') return undefined;
  const summary = typeof receipt.summary === 'string' ? receipt.summary.slice(0, 500) : '';
  return { passed: receipt.passed, summary };
}

/**
 * 带基线快照的可追溯判决（P1-10）。`HostExclusiveVerdict` 的字段保持不变，
 * 只多一个可选摘要：既有的读者（含 `bench-runner`）继续按原契约解析。
 */
export interface TracedVerdict extends HostExclusiveVerdict {
  readonly harnessSnapshotSha256?: string;
}

/**
 * 宿主机独占评分。回执路径在与沙箱完全分离的宿主机临时目录；只读该 JSON
 * 回执并校验 taskId 与 passed 类型。没有回执、回执格式不对、断言脚本异常退出
 * 或超时都按 passed=false 处理（fail-closed）。
 */
export async function evaluateTaskIsolated(input: {
  benchRoot: string;
  task: BenchTaskSpec;
  sandboxDir: string;
  runVerifier?: VerifierRunner;
  /**
   * 可选：本次评测所依据的 harness 基线摘要（P1-10）。给出时原样写进判决，
   * 让回执可追溯「这条结论是在哪一版环境上得出的」。
   */
  readonly harnessSnapshotSha256?: string;
}): Promise<TracedVerdict> {
  const { task } = input;
  const root = resolve(input.benchRoot);
  const verifierPath = await resolvePlain(root, relSegments(task.verifierRelPath, '断言脚本路径'), '断言脚本');
  const sandboxDir = resolve(input.sandboxDir);
  const hostDir = await mkdtemp(join(tmpdir(), 'aap-bench-host-'));
  try {
    if (hostDir === sandboxDir || isInside(sandboxDir, hostDir) || isInside(hostDir, sandboxDir)) {
      throw new Error('宿主机回执目录不得与沙箱重叠。');
    }
    const hostResultPath = join(hostDir, 'verdict.json');
    const run = input.runVerifier ?? defaultVerifierRunner;
    let failure: string | undefined;
    try {
      await run({
        verifierPath,
        sandboxDir,
        hostResultPath,
        cwd: root,
        timeoutMs: task.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
        env: safeSystemEnv(process.env),
      });
    } catch {
      failure = '断言脚本异常退出或超时，按未通过处理。';
    }
    const checkedAt = new Date().toISOString();
    const baseline = input.harnessSnapshotSha256;
    const withBaseline = (verdict: HostExclusiveVerdict): TracedVerdict =>
      (baseline === undefined ? verdict : { ...verdict, harnessSnapshotSha256: baseline });
    if (failure !== undefined) {
      return withBaseline({ taskId: task.id, passed: false, checkedAt, summary: failure });
    }
    const receipt = await readReceipt(hostResultPath, task.id);
    if (!receipt) {
      return withBaseline({
        taskId: task.id, passed: false, checkedAt,
        summary: '断言脚本未写出有效的宿主机回执，按未通过处理。',
      });
    }
    return withBaseline({
      taskId: task.id, passed: receipt.passed, checkedAt, summary: receipt.summary,
    });
  } finally {
    await removeWithRetry(hostDir).catch(() => undefined);
  }
}

function lfNormalizedSha256(bytes: Buffer): string {
  return sha256Hex(bytes.toString('utf8').replace(/\r\n/g, '\n'));
}

// ---------------------------------------------------------------------------
// 评测基线快照化（M7 / P1-10）。
//
// 盲测的结论只有在「基准与被测物是同一份环境」时才可比。此前沙箱按需挂载
// `harness/general` / `harness/repo-aap` / `.agents/skills`，但没有任何地方记录
// **当时挂载的是哪一版**：基准被悄悄改动后，前后两次评测看似同一组合，实际环境
// 已经换代，胜率与收益都不可追溯。
//
// `computeHarnessSnapshotDigest` 对受挂载的 harness 子树求确定性摘要：
// - 目录内容按**仓库相对路径排序**遍历，与文件系统返回顺序无关；
// - 文本按 LF 归一后摘要（Windows CRLF 不影响结果），二进制按原始字节；
// - 每条记录 `<sha256>  <相对路径>\n`，再对整份清单求一次 SHA-256。
//
// 只读、不写沙箱、不跟随符号链接（遇到即拒绝）。
// ---------------------------------------------------------------------------

/** 默认参与快照摘要的 harness 子树；与 `prepareTaskSandbox` 的挂载口径一致。 */
export const HARNESS_SNAPSHOT_PATHS: readonly string[] = [
  'harness/general',
  'harness/repo-aap',
  '.agents/skills',
];

const TEXT_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.mjs', '.cjs', '.js',
  '.ts', '.tsx', '.jsx', '.css', '.html', '.py', '.pyw', '.sh', '.sql', '.gitignore',
]);

function looksTextual(rel: string): boolean {
  const lower = rel.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return true;
  return TEXT_EXTENSIONS.has(lower.slice(dot)) || lower.endsWith('.gitkeep');
}

/**
 * 对 harness 根下登记的子树求确定性基线摘要。
 *
 * @param harnessRoot harness 根（发行包目录或仓库根）
 * @param options.paths 要扫描的仓库相对路径（默认 `HARNESS_SNAPSHOT_PATHS`）
 * @returns `{ sha256, files, trees }`；`trees` 如实列出实际存在的子树，
 *          某个子树不存在不会让摘要失败（允许只挂 general 的部署形态）。
 */
export async function computeHarnessSnapshotDigest(
  harnessRoot: string,
  options: { readonly paths?: readonly string[] } = {},
): Promise<{ sha256: string; files: number; trees: string[] }> {
  const root = resolve(harnessRoot);
  const paths = options.paths ?? HARNESS_SNAPSHOT_PATHS;
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('基线快照至少需要一个 harness 子树路径。');
  }
  const records: Array<[string, string]> = [];
  const trees: string[] = [];
  for (const raw of paths) {
    const segments = relSegments(raw.replaceAll('\\', '/').replace(/\/+$/, ''), '基线快照路径');
    const base = await resolvePlain(root, segments, '基线快照目录').catch(error => {
      if (error instanceof Error && error.message.includes('不存在')) return null;
      throw error;
    });
    if (base === null) continue;
    if (!(await stat(base)).isDirectory()) throw new Error(`基线快照路径不是目录：${raw}`);
    trees.push(segments.join('/'));
    await snapshotTree(base, segments.join('/'), records);
  }
  // 排序后再拼接：文件系统的返回顺序参与摘要会让它在不同机器上不同。
  records.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const manifest = records.map(([rel, digest]) => `${digest}  ${rel}\n`).join('');
  return {
    sha256: sha256Hex(Buffer.from(manifest, 'utf8')),
    files: records.length,
    trees: trees.sort(),
  };
}

async function snapshotTree(
  dir: string,
  prefix: string,
  records: Array<[string, string]>,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = `${prefix}/${entry.name}`;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`基线快照含符号链接，拒绝：${rel}`);
    if (entry.isDirectory()) {
      // `.git` 不属于被评测的 harness 内容，跳过（它随 checkout 变化）。
      if (entry.name.toLowerCase() === '.git') continue;
      await snapshotTree(path, rel, records);
      continue;
    }
    if (!entry.isFile()) throw new Error(`基线快照含不支持的文件类型：${rel}`);
    const bytes = await readFile(path);
    records.push([rel, looksTextual(rel) ? lfNormalizedSha256(bytes) : sha256Hex(bytes)]);
  }
}

// 参考解两种形态：目录（整体覆盖到沙箱）或 JSON 文件映射 {"files":{"a/b.txt":"内容"|null}}，
// null 表示删除。不依赖 git，保证探针在任何机器上确定。
async function applyReferencePatch(benchRoot: string, task: BenchTaskSpec, sandboxDir: string): Promise<void> {
  if (task.referencePatchRelPath === undefined) throw new Error('题目没有参考解。');
  const root = resolve(benchRoot);
  const patchPath = await resolvePlain(root, relSegments(task.referencePatchRelPath, '参考补丁路径'), '参考补丁');
  if ((await stat(patchPath)).isDirectory()) {
    await copyTree(patchPath, sandboxDir, new Set());
    return;
  }
  if (!patchPath.toLowerCase().endsWith('.json')) {
    throw new Error('参考补丁只支持目录或 .json 文件映射。');
  }
  const parsed = JSON.parse((await readFile(patchPath, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
  const files = record(record(parsed, '参考补丁').files, '参考补丁 files');
  for (const [rel, content] of Object.entries(files)) {
    const target = join(sandboxDir, ...relSegments(rel, '参考补丁目标').filter(Boolean));
    if (content === null) {
      await rm(target, { force: true, recursive: true });
    } else if (typeof content === 'string') {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    } else {
      throw new Error(`参考补丁目标 ${rel} 的内容必须是字符串或 null。`);
    }
  }
}

/**
 * 基线健康探针：判定题库快照是否仍然有效。
 * 1. 先校验清单；
 * 2. 给了 repoLockPath 时，把 LF 归一化摘要与 AAP 仓内题目登记的 lockSha256
 *    比较，不一致即 lockDriftDetected；
 * 3. 带参考解的题：未打补丁必须不通过，打了参考解必须通过，否则记入 failedTasks。
 * 锁漂移与失效快照任一出现都不健康。
 */
export async function runBaselineHealthProbe(input: {
  benchRoot: string;
  repoLockPath?: string;
  runVerifier?: VerifierRunner;
}): Promise<{ healthy: boolean; lockDriftDetected: boolean; failedTasks: string[] }> {
  const { manifest } = await verifyBenchManifest(input.benchRoot);
  let lockDriftDetected = false;
  if (input.repoLockPath !== undefined) {
    const current = lfNormalizedSha256(await readFile(input.repoLockPath));
    lockDriftDetected = manifest.tasks.some(task =>
      task.domain === 'aap-internal' && task.lockSha256 !== undefined && task.lockSha256 !== current);
  }
  const failedTasks: string[] = [];
  for (const task of manifest.tasks) {
    if (task.referencePatchRelPath === undefined) continue;
    let ok = false;
    try {
      const sandbox = await materializeSnapshot(input.benchRoot, task);
      try {
        const evaluation = (): Promise<HostExclusiveVerdict> => evaluateTaskIsolated({
          benchRoot: input.benchRoot,
          task,
          sandboxDir: sandbox.sandboxDir,
          ...(input.runVerifier ? { runVerifier: input.runVerifier } : {}),
        });
        const before = await evaluation();
        if (!before.passed) {
          await applyReferencePatch(input.benchRoot, task, sandbox.sandboxDir);
          ok = (await evaluation()).passed;
        }
      } finally {
        await sandbox.cleanup().catch(() => undefined);
      }
    } catch {
      ok = false;
    }
    if (!ok) failedTasks.push(task.id);
  }
  return {
    healthy: !lockDriftDetected && failedTasks.length === 0,
    lockDriftDetected,
    failedTasks,
  };
}
