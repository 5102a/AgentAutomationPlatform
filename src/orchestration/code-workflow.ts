import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { canonicalJson, stripSensitiveEnv, type Capability, type Claim, type JsonObject } from '@aap/core';
import { artifactName, fileSha256 } from '../artifacts.ts';
import type { PgSharedContext } from '../postgres/context.ts';
import type { Workflow } from '../postgres/tasks.ts';
import { safeSystemEnv } from '../rsi/bench-sandbox.ts';
import { DEEPSEEK_MODEL, SUPPORTED_HARNESSES, assertHarness, harnessCommand, type HarnessId } from '../rsi/executor.ts';
import { TCB_IMMUTABLE_PATHS, isTcbProtected } from '../rsi/policy.ts';

// M3 v12a：受控隔离编码、只读交叉评审与无冲突合流。
//
// 三条红线贯穿本模块：
// 1. 任何子进程都是 execFile + 参数数组 + windowsHide，绝不拼接 shell 字符串；
// 2. 任何越界路径、TCB 触碰、脏工作区、非 40 位提交都 fail-closed，绝不猜测意图；
// 3. 交付物原子落盘（临时文件 fsync 后 hard link），同内容幂等复用，异内容拒绝覆盖。

export const CODE_WORKTREE_WORKFLOW_ID = 'agent.code-worktree.v1';
export const CODE_REVIEW_WORKFLOW_ID = 'agent.code-review.v1';
export const CODE_WORKTREE_DELIVERY_SCHEMA = 'code-worktree-delivery-v1';
export const CODE_REVIEW_DELIVERY_SCHEMA = 'code-review-delivery-v1';
export const CODE_REVIEW_RESULT_SCHEMA = 'code-review-v1';
export const DEFAULT_CODE_BASE_REF = 'HEAD';
export const DEFAULT_CODE_HARNESS: HarnessId = 'claude-code';
export const DEFAULT_CODE_EFFORT = 'medium';
export const MAX_PROMPT_CHARS = 8000;
export const MAX_ALLOWED_PATHS = 50;
export const MAX_CHANGED_FILES = 2000;
export const MAX_REVIEW_DIFF_CHARS = 400_000;
// 评审任务整份经临时文件交付，篇幅上限只受内存与模型上下文约束，不再受 Windows
// argv 32KB 限制。
export const MAX_REVIEW_PROMPT_CHARS = 1_500_000;
export const MAX_REVIEW_FINDINGS = 200;
export const MAX_CHECKLIST_ITEMS = 20;

const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_CHARS = 800;

const SHA40_PATTERN = '^[a-f0-9]{40}$';
// 安全标识：首字符必须是字母或数字，其余只允许字母数字与 . _ -，杜绝路径片段与
// 以 - 开头的 git flag 注入。
const LABEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const sha40 = Type.String({ pattern: SHA40_PATTERN });
const label = Type.String({ minLength: 1, maxLength: 64, pattern: LABEL_PATTERN });
const relativePath = Type.String({ minLength: 1, maxLength: 512, pattern: '\\S' });

export const VERIFY_CHECKS = ['check', 'docs-check', 'harness-check', 'build'] as const;
export type VerifyCheck = typeof VERIFY_CHECKS[number];

const verifyCheck = Type.Union([
  Type.Literal('check'),
  Type.Literal('docs-check'),
  Type.Literal('harness-check'),
  Type.Literal('build'),
]);

export const codeWorktreeInput = Type.Object({
  projectId: Type.String({
    minLength: 1, maxLength: 120, pattern: '\\S',
    description: '项目标识（如仓库名 axon-web），用于归档与共享上下文隔离。',
  }),
  worktreeLabel: Type.String({
    minLength: 1, maxLength: 64, pattern: LABEL_PATTERN,
    description: '隔离工作树与临时分支标签（首字符须为字母或数字，仅含字母数字与 . _ -，如 i18n-copy）。',
  }),
  repoRoot: Type.Optional(Type.String({
    minLength: 1, maxLength: 512, pattern: '\\S',
    description: '可选：目标 Git 仓库绝对路径；须在服务端 AAP_CODE_ALLOWED_REPOS 白名单内，省略则使用服务端默认主仓。',
  })),
  baseRef: Type.Optional(Type.String({
    minLength: 1, maxLength: 200, pattern: '\\S',
    description: '可选：创建隔离工作树的基线 Git 引用（默认 HEAD），禁止以 - 开头或含 ..。',
  })),
  prompt: Type.String({
    minLength: 1, maxLength: MAX_PROMPT_CHARS, pattern: '\\S',
    description: '给编码执行器的任务说明（最多 8000 字符）；执行器在隔离工作树内修改并提交，不自动 push。',
  }),
  allowedPaths: Type.Array(relativePath, {
    minItems: 1, maxItems: MAX_ALLOWED_PATHS,
    description: '允许修改的相对路径白名单（相对仓库根的 POSIX 路径，目录以 / 结尾，如 apps/web/src/；禁止 ..、绝对路径及受保护路径）。',
  }),
  verifyChecks: Type.Optional(Type.Array(verifyCheck, {
    minItems: 0, maxItems: VERIFY_CHECKS.length,
    description: '可选：编码后运行的 AAP 内置校验项（check/build/docs-check/harness-check）；外部仓库请省略或传 []。',
  })),
  harness: Type.Optional(Type.String({
    minLength: 1, maxLength: 32,
    description: '可选：执行器入口，支持 claude-code 或 codex；省略则使用服务端默认配置。',
  })),
  model: Type.Optional(Type.String({
    minLength: 1, maxLength: 120,
    description: '可选：覆盖执行模型；本机直连模式下建议省略以沿用 CLI/服务端默认模型。',
  })),
  effort: Type.Optional(Type.String({
    minLength: 1, maxLength: 32,
    description: '可选：推理力度（默认 medium）。',
  })),
  cleanupOnVerify: Type.Optional(Type.Boolean({
    description: '可选：验收交付后是否自动清理隔离工作树与临时分支（默认 false，保留分支以便检查或合流）。',
  })),
}, { additionalProperties: false });

export type CodeWorktreeInput = Static<typeof codeWorktreeInput>;

export const codeReviewInput = Type.Object({
  projectId: Type.String({
    minLength: 1, maxLength: 120, pattern: '\\S',
    description: '项目标识（如仓库名 axon-web），用于归档与共享上下文隔离。',
  }),
  repoRoot: Type.Optional(Type.String({
    minLength: 1, maxLength: 512, pattern: '\\S',
    description: '可选：目标 Git 仓库绝对路径；须在服务端 AAP_CODE_ALLOWED_REPOS 白名单内，省略则使用服务端默认主仓。',
  })),
  targetCommitSha: Type.String({
    pattern: SHA40_PATTERN,
    description: '40 位小写目标提交 SHA，须可达且与 baseSha 不同。',
  }),
  baseSha: Type.String({
    pattern: SHA40_PATTERN,
    description: '40 位小写基线提交 SHA，须为 targetCommitSha 的祖先。',
  }),
  allowedPaths: Type.Array(relativePath, {
    minItems: 1, maxItems: MAX_ALLOWED_PATHS,
    description: '评审区间允许改动的相对路径白名单（POSIX 路径，目录以 / 结尾）；区间内存在越界改动将直接拒收。',
  }),
  checklist: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
    {
      minItems: 0, maxItems: MAX_CHECKLIST_ITEMS,
      description: '可选：附加评审关注点列表（最多 20 条）。',
    },
  )),
  harness: Type.Optional(Type.String({
    minLength: 1, maxLength: 32,
    description: '可选：只读评审执行器，支持 claude-code 或 codex；省略则使用服务端默认配置。',
  })),
}, { additionalProperties: false });

export type CodeReviewInput = Static<typeof codeReviewInput>;

export interface ParsedCodeWorktreeInput {
  readonly projectId: string;
  readonly worktreeLabel: string;
  readonly repoRoot?: string;
  readonly baseRef: string;
  readonly prompt: string;
  readonly promptSha256: string;
  readonly allowedPaths: readonly string[];
  readonly verifyChecks: readonly VerifyCheck[];
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort: string;
  readonly cleanupOnVerify: boolean;
  readonly inputSha256: string;
}

export interface ParsedCodeReviewInput {
  readonly projectId: string;
  readonly repoRoot?: string;
  readonly targetCommitSha: string;
  readonly baseSha: string;
  readonly allowedPaths: readonly string[];
  readonly checklist: readonly string[];
  readonly harness?: HarnessId;
  readonly inputSha256: string;
}

const findingSchema = Type.Object({
  file: Type.String({ minLength: 1, maxLength: 512, pattern: '\\S' }),
  reason: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, { additionalProperties: false });

export const codeReviewOutcomeSchema = Type.Object({
  schema: Type.Literal(CODE_REVIEW_RESULT_SCHEMA),
  targetCommitSha: sha40,
  baseSha: sha40,
  readyToMerge: Type.Boolean(),
  p0Findings: Type.Array(findingSchema, { minItems: 0, maxItems: MAX_REVIEW_FINDINGS }),
  p1Findings: Type.Array(findingSchema, { minItems: 0, maxItems: MAX_REVIEW_FINDINGS }),
  summary: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
}, { additionalProperties: false });

export interface CodeReviewFinding {
  readonly file: string;
  readonly reason: string;
}

export interface CodeReviewOutcome {
  readonly schema: typeof CODE_REVIEW_RESULT_SCHEMA;
  readonly targetCommitSha: string;
  readonly baseSha: string;
  readonly readyToMerge: boolean;
  readonly p0Findings: readonly CodeReviewFinding[];
  readonly p1Findings: readonly CodeReviewFinding[];
  readonly summary: string;
}

export interface AgentExecutionProgress {
  readonly executor: 't3' | 'local-cli';
  readonly phase: string;
  readonly status: 'starting' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  readonly sessionId?: string | null;
  readonly projectId?: string | null;
  readonly harness?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly detail?: string | null;
}

export interface CodeExecuteRequest {
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly prompt: string;
  readonly allowedPaths: readonly string[];
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: AgentExecutionProgress) => Promise<void> | void;
}

export type CodeWorkflowExecutor = (request: CodeExecuteRequest) => Promise<void>;

const PRESERVE_WORKTREE_SYMBOL = Symbol.for('aap.codeWorktree.preserveOnFailure');

/**
 * 标记外部异步编码会话尚未确认退出（例如无取消接口的 T3 会话超时）。
 * 此时 `execute` 失败路径必须保留隔离工作树现场供对账，绝不强行撕毁活进程脚下的
 * `.git`（既避免 Windows EBUSY 假清理失败，也防止活进程 git 穿透到主仓）。
 */
export function markPreserveWorktreeError<T extends Error>(error: T): T {
  (error as T & { [PRESERVE_WORKTREE_SYMBOL]?: boolean })[PRESERVE_WORKTREE_SYMBOL] = true;
  return error;
}

export function shouldPreserveWorktreeOnError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as { [PRESERVE_WORKTREE_SYMBOL]?: unknown })[PRESERVE_WORKTREE_SYMBOL] === true,
  );
}

export interface CodeReviewRequest {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly targetCommitSha: string;
  readonly diff: string;
  readonly changedFiles: readonly string[];
  readonly checklist: readonly string[];
  readonly harness?: HarnessId;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: AgentExecutionProgress) => Promise<void> | void;
}

export type CodeReviewExecutor = (request: CodeReviewRequest) => Promise<CodeReviewOutcome>;

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function stdoutOf(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function truncate(text: string, limit = MAX_STDERR_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

// 原子落盘：写临时文件并 fsync 后 hard link 到目标路径；同内容幂等复用，异内容拒绝覆盖。
async function materialize(path: string, content: string, signal?: AbortSignal): Promise<void> {
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
    return;
  }
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const stagedDir = await mkdtemp(join(dir, '.code-workflow-'));
  const staged = join(stagedDir, 'delivery.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    signal?.throwIfAborted();
    await link(staged, path).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  if (await readFile(path, 'utf8') !== content) {
    throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
  }
}

function requireSha40(value: unknown, labelText: string): string {
  if (typeof value !== 'string' || !new RegExp(SHA40_PATTERN).test(value)) {
    throw new Error(`${labelText}必须是 40 位小写十六进制提交 SHA。`);
  }
  return value;
}

// TCB 红线的根形式：去掉末尾 / 的精确文件路径比较没有意义，这里只保留可用于
// 「白名单条目是否会覆盖受保护路径」判断的形式。
const TCB_ROOTS: readonly string[] = TCB_IMMUTABLE_PATHS.map(path => path.replace(/\/$/, '').toLowerCase());

// 归一化白名单条目。目录条目保留末尾 / 作为前缀匹配；其余一律返回小写精确路径。
// 任何非法形态（反斜杠、绝对路径、盘符、`.`/`..`/空段）都直接拒绝，绝不猜测意图。
function normalizeAllowedPath(raw: unknown, index: number): string {
  if (typeof raw !== 'string') throw new Error(`allowedPaths[${index}] 必须是字符串。`);
  const text = raw.trim();
  if (text === '') throw new Error(`allowedPaths[${index}] 不能为空。`);
  if (text.includes('\0')) throw new Error(`allowedPaths[${index}] 不能包含空字节。`);
  if (text.includes('\\')) throw new Error(`allowedPaths[${index}] 必须使用 / 分隔，不能包含反斜杠。`);
  if (text.startsWith('/') || text.startsWith('//')) {
    throw new Error(`allowedPaths[${index}] 必须是仓库相对路径，不能是绝对路径。`);
  }
  if (/^[A-Za-z]:/.test(text)) throw new Error(`allowedPaths[${index}] 不能带盘符。`);
  const directory = text.endsWith('/');
  const body = directory ? text.slice(0, -1) : text;
  if (body === '') throw new Error(`allowedPaths[${index}] 不能是仓库根目录本身。`);
  const segments = body.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`allowedPaths[${index}] 含有空段、. 或 ..，拒绝越界路径。`);
  }
  const normalized = segments.join('/').toLowerCase();
  // TCB 红线在入参阶段就拦下，绝不留到执行期才发现。两条判据：
  // 1. 条目自身就落在受保护区域内（例如 .claude/settings.json）；
  // 2. 条目会覆盖到某个受保护路径（例如 migrations 覆盖 migrations/ 与
  //    src/rsi 覆盖 src/rsi/policy.ts）。宁可多拦不可漏拦。
  if (isTcbProtected(normalized) || TCB_ROOTS.some(root => root === normalized || root.startsWith(`${normalized}/`))) {
    throw new Error(`allowedPaths[${index}] 命中不可自改的 TCB 红线（${normalized}），拒绝接收。`);
  }
  return directory ? `${normalized}/` : normalized;
}

function normalizeGitPath(path: string): string {
  const text = path.trim();
  if (text === '' || text.includes('\\') || text.includes('\0') ||
      text.startsWith('/') || /^[A-Za-z]:/.test(text)) {
    throw new Error(`Git 返回的改动路径非法（${truncate(text, 200)}），拒绝继续。`);
  }
  const segments = text.split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Git 返回的改动路径含有越界片段（${truncate(text, 200)}），拒绝继续。`);
  }
  return segments.join('/');
}

function matchesAllowedPaths(file: string, allowedPaths: readonly string[]): boolean {
  const normalized = file.toLowerCase();
  return allowedPaths.some(entry =>
    entry.endsWith('/')
      ? normalized.startsWith(entry) && normalized.length > entry.length
      : normalized === entry);
}

// 每个改动文件都必须同时满足：落在白名单内，且不在 TCB 红线之内。越界与
// TCB 各自报错，便于调用方与测试稳定区分两类 fail-closed 原因。
function assertAllowedChangeSet(changedFiles: readonly string[], allowedPaths: readonly string[]): void {
  for (const file of changedFiles) {
    if (isTcbProtected(file)) {
      throw new Error(`改动触碰不可自改的 TCB 红线（${file}），拒绝交付。`);
    }
    if (!matchesAllowedPaths(file, allowedPaths)) {
      throw new Error(`改动越出 allowedPaths 白名单（${file}），拒绝交付。`);
    }
  }
}

// ---------------------------------------------------------------------------
// 受控子进程执行层。
//
// 三条硬约束：
// 1. Windows 上一律经本地启动器的 exec-argv 隐藏入口启动（Python 持有超时与
//    CREATE_NO_WINDOW），POSIX 直接 execFile；任何情况下都设 windowsHide。
// 2. 程序一律是校验过存在的绝对路径；找不到就 fail-closed，绝不传裸名。
// 3. 编码与评审子进程的环境只保留操作系统运行必需变量与显式白名单凭据，
//    数据库口令、平台密钥与 T3/Postgres/Git 变量一律不得进入。
// ---------------------------------------------------------------------------

const exec = promisify(execFile);
const WINDOWS_LAUNCHER = fileURLToPath(new URL('../../scripts/windows.pyw', import.meta.url));
// 受控 env 只透传显式配置的 ANTHROPIC_* 凭据，其余一律不继承。
const HARNESS_ENV_ALLOWLIST = [
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL',
] as const;
const HARNESS_ENV_PATTERN = /^ANTHROPIC_[A-Z0-9_]+$/;
const SAFE_EXTRA_ENV = [
  'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
] as const;
// 敏感变量规则统一由 `@aap/core` 的 `isSensitiveEnvKey` / `stripSensitiveEnv` 提供。

export interface GitRunOptions {
  readonly gitBinary?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SanitizedEnvBase {
  readonly [name: string]: string | undefined;
}

export function isExecutableFile(path: string): boolean {
  if (typeof path !== 'string' || path === '') return false;
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  if (process.platform === 'win32') return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function environmentPath(env: SanitizedEnvBase): string[] {
  const raw = env.PATH ?? env.Path ?? env.path ?? '';
  return String(raw)
    .split(delimiter)
    .map(entry => entry.trim())
    .filter(entry => entry !== '');
}

// 本地受控命令（git、构建与检查工具）继承系统环境，但剔除凭据类变量：GIT_*
// 会把命令指向别处或触发交互式凭据，AAP_/PG/DATABASE_URL/T3CODE_ 是平台密钥。
export function toolingEnvironment(base: SanitizedEnvBase = process.env): Record<string, string> {
  // 敏感名判定上收到 `@aap/core`：编码/评审子进程、RSI 代理、插件沙箱与工具命令
  // 共用同一份规则，任一处再写私有黑名单都会让凭据在某条路径上泄漏。
  const env = stripSensitiveEnv(base);
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

// 编码与评审子进程的环境：只保留操作系统运行必需变量（safeSystemEnv 白名单），
// 再按 ANTHROPIC_* 白名单透传显式凭据。数据库密码与平台密钥绝不进入 agent。
export function buildSanitizedHarnessEnv(
  base: SanitizedEnvBase = process.env,
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const env = safeSystemEnv(base);
  for (const name of SAFE_EXTRA_ENV) {
    const value = base[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  for (const name of HARNESS_ENV_ALLOWLIST) {
    const value = base[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (!HARNESS_ENV_PATTERN.test(name)) {
      throw new Error(`注入的 harness 环境变量 ${name} 不在 ANTHROPIC_* 白名单内，拒绝透传。`);
    }
    if (typeof value !== 'string' || value === '') {
      throw new Error(`注入的 harness 环境变量 ${name} 必须是非空字符串。`);
    }
    env[name] = value;
  }
  return env;
}

// 校验 .cmd/.bat 垫片只能作为转发器：解析出它指向的真实 .exe，绝不让 cmd.exe
// 解释任何参数（否则 prompt 里的 shell 元字符会被当成命令）。
const SHIM_TARGET = /["'](?:%~dp0|%dp0%)\\+(?:\.\.\\)*([^"'\r\n]+?\.(?:exe|com))["']/i;

async function resolveShimTarget(shim: string): Promise<string> {
  const text = await readFile(shim, 'utf8').catch(() => '');
  const match = SHIM_TARGET.exec(text);
  const name = shim.split(/[\\/]/).pop() ?? shim;
  if (!match) {
    throw new Error(`无法解析 .cmd 启动器 ${name} 的真实可执行文件；请用 AAP_CODE_HARNESS_BIN 指定绝对 .exe 路径。`);
  }
  const target = resolve(dirname(shim), match[1].replace(/\\/g, sep));
  if (!isExecutableFile(target)) {
    throw new Error(`启动器 ${name} 指向的可执行文件不存在：${truncate(target, 200)}`);
  }
  return target;
}

export interface HarnessExecutableOptions {
  readonly env?: SanitizedEnvBase;
  readonly override?: string;
}

// 解析 harness 的绝对可执行文件。显式覆盖优先，其次在 PATH 中按扩展名顺序查找；
// 任何一步失败都抛错，绝不回退到裸名让 Node 或 cmd 隐式解析。
export async function resolveHarnessExecutable(
  name: string,
  options: HarnessExecutableOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const override = (options.override ?? env.AAP_CODE_HARNESS_BIN ?? '').trim();
  if (override !== '') {
    if (!isAbsolute(override)) {
      throw new Error(`AAP_CODE_HARNESS_BIN 必须是绝对路径（当前为 ${truncate(override, 200)}）。`);
    }
    if (!isExecutableFile(override)) {
      throw new Error(`AAP_CODE_HARNESS_BIN 指向的可执行文件不存在：${truncate(override, 200)}`);
    }
    return override;
  }
  if (isAbsolute(name)) {
    if (!isExecutableFile(name)) throw new Error(`harness 可执行文件不存在：${truncate(name, 200)}`);
    return name;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(`harness 程序名非法（${truncate(name, 80)}），只允许字母数字与 . _ -。`);
  }
  // Windows 上 .exe 优先；.cmd/.bat 垫片只作为转发器解析，bare 名（npm 的 sh 脚本）
  // 无法被 CreateProcess 直接执行，不参与解析。
  const candidates = process.platform === 'win32'
    ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];
  for (const dir of environmentPath(env)) {
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (!isExecutableFile(full)) continue;
      if (/\.(cmd|bat)$/i.test(full)) return resolveShimTarget(full);
      return full;
    }
  }
  throw new Error(`PATH 中找不到 ${name} 的绝对可执行文件；请用 AAP_CODE_HARNESS_BIN 指定绝对路径。`);
}

export function assertAbsolutePythonw(pythonw: string): string {
  if (typeof pythonw !== 'string' || !isAbsolute(pythonw)) {
    throw new Error('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe');
  }
  if (!isExecutableFile(pythonw)) {
    throw new Error(`AAP_RSI_PYTHONW 指向的文件不存在：${truncate(pythonw, 200)}`);
  }
  return pythonw;
}

// Windows 隐藏启动入口：复用 RSI Runner 的 pythonw + scripts/windows.pyw exec-argv
// 契约（超时、cwd、绝对程序与参数各自独立，绝不拼 shell 字符串）。
export function requireHiddenLauncher(
  env: SanitizedEnvBase = process.env,
): { readonly pythonw: string; readonly launcher: string } {
  const pythonw = assertAbsolutePythonw((env.AAP_RSI_PYTHONW ?? '').trim());
  if (!isExecutableFile(WINDOWS_LAUNCHER)) {
    throw new Error(`本地启动器不存在：${truncate(WINDOWS_LAUNCHER, 200)}`);
  }
  return { pythonw, launcher: WINDOWS_LAUNCHER };
}

// Git 绝对路径解析：显式注入 > AAP_CODE_GIT > AAP_RSI_GIT > PATH。显式注入或
// 环境变量不是绝对路径时 fail-closed；PATH 里找不到绝对 git 同样抛错，绝不回退
// 到裸名 'git'。
export function defaultGitBinary(env: SanitizedEnvBase = process.env): string {
  for (const name of ['AAP_CODE_GIT', 'AAP_RSI_GIT'] as const) {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') continue;
    const candidate = raw.trim();
    if (!isAbsolute(candidate)) {
      throw new Error(`${name} 必须是绝对路径（当前为 ${truncate(candidate, 200)}）。`);
    }
    if (!isExecutableFile(candidate)) {
      throw new Error(`${name} 指向的 Git 可执行文件不存在：${truncate(candidate, 200)}`);
    }
    return candidate;
  }
  const names = process.platform === 'win32' ? ['git.exe', 'git.cmd', 'git.bat'] : ['git'];
  for (const dir of environmentPath(env)) {
    for (const name of names) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  throw new Error('找不到绝对 Git 可执行文件；请用 AAP_RSI_GIT 指定绝对路径。');
}

export interface HiddenRunOptions {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  // 失败信息里的命令名；缺省取程序文件名。
  readonly label?: string;
  // Windows 隐藏启动器解释器；缺省取 AAP_RSI_PYTHONW（仅供测试注入）。
  readonly pythonw?: string;
}

// 唯一的外部命令执行入口：绝对程序 + 参数数组 + 隐藏窗口，失败时只暴露截断后的
// stderr，绝不把整份 env 带进错误信息。
export async function runHiddenCommand(options: HiddenRunOptions): Promise<string> {
  const { program } = options;
  if (!isAbsolute(program)) throw new Error('要求配置绝对执行路径');
  if (!isExecutableFile(program)) throw new Error(`子进程可执行文件不存在：${truncate(program, 200)}`);
  const env = options.env ?? toolingEnvironment();
  let launcherProgram = program;
  let launcherArgs = [...options.args];
  let deadline = options.timeoutMs;
  if (process.platform === 'win32') {
    const hidden = options.pythonw !== undefined
      ? { pythonw: assertAbsolutePythonw(options.pythonw), launcher: WINDOWS_LAUNCHER }
      : requireHiddenLauncher();
    if (!isExecutableFile(hidden.launcher)) {
      throw new Error(`本地启动器不存在：${truncate(hidden.launcher, 200)}`);
    }
    launcherProgram = hidden.pythonw;
    launcherArgs = [hidden.launcher, 'exec-argv', String(options.timeoutMs / 1000), options.cwd, program, ...options.args];
    // Python 持有真实超时；Node 侧留出启动器收尾的余量。
    deadline = options.timeoutMs + 15000;
  }
  try {
    const { stdout } = await exec(launcherProgram, launcherArgs, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      timeout: deadline,
      maxBuffer: options.maxBytes ?? MAX_COMMAND_BYTES,
      encoding: 'utf8',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return stdoutOf(stdout);
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    const errObj = error as { stderr?: unknown; stdout?: unknown };
    const stderr = typeof errObj.stderr === 'string' ? errObj.stderr.trim() : '';
    const stdout = typeof errObj.stdout === 'string' ? errObj.stdout.trim() : '';
    // TypeScript (`tsc`) 等工具将诊断输出写到 stdout 而非 stderr；stderr 为空时回退取 stdout 尾部，
    // 避免只剩「node.exe 执行失败」无诊断依据。
    const rawDetail = stderr !== '' ? stderr : stdout;
    const detail = rawDetail !== ''
      ? `：${truncate(rawDetail.length > MAX_STDERR_CHARS ? rawDetail.slice(-MAX_STDERR_CHARS) : rawDetail)}`
      : '';
    const name = options.label ?? program.split(/[\\/]/).pop() ?? program;
    throw new Error(`${name} 执行失败${detail}`);
  }
}

export async function runGit(
  repoRoot: string,
  args: readonly string[],
  options: GitRunOptions = {},
): Promise<string> {
  const binary = options.gitBinary ?? defaultGitBinary();
  const output = await runHiddenCommand({
    program: binary,
    // core.longpaths 让 Windows Git 按扩展长度路径检出与删除，隔离工作树根挂在
    // .local/data 下，任务 ID 与标签叠加后很容易越过 260 字符的 MAX_PATH，缺这项
    // 时 `git worktree remove` 会以 `Filename too long` 失败。POSIX 上该配置无副作用。
    args: ['-c', 'commit.gpgsign=false', '-c', 'core.longpaths=true', ...args],
    cwd: repoRoot,
    env: toolingEnvironment(),
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    label: `Git 命令 ${args[0] ?? ''}`,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return output.trim();
}

// 仓库根必须是同一条真实路径，绝不接受符号链接或工作树指向别处。
export async function assertGitRepoRoot(
  repoRoot: string,
  options: GitRunOptions = {},
): Promise<string> {
  if (typeof repoRoot !== 'string' || repoRoot.trim() === '') {
    throw new Error('repoRoot 必须是非空目录路径。');
  }
  const root = await realpath(resolve(repoRoot)).catch(() => null);
  if (!root || !(await stat(root).then(info => info.isDirectory(), () => false))) {
    throw new Error('repoRoot 不存在或不是目录。');
  }
  const top = await realpath(await runGit(root, ['rev-parse', '--show-toplevel'], options)).catch(() => null);
  if (!top || !await samePath(top, root)) {
    throw new Error('repoRoot 不是 Git 仓库根目录，拒绝在不受控位置执行。');
  }
  return top;
}

export async function resolveCommit(
  repoRoot: string,
  ref: string,
  options: GitRunOptions = {},
): Promise<string> {
  // --end-of-options 让 git 永不把 ref 当作 flag；返回值必须正好是 40 位小写 SHA。
  const sha = await runGit(
    repoRoot,
    ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    options,
  );
  return requireSha40(sha, `引用 ${truncate(ref, 80)} 解析出的提交`);
}

async function workTreeStatus(repoRoot: string, options: GitRunOptions = {}): Promise<string> {
  return runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'], options);
}

export async function isWorkTreeClean(repoRoot: string, options: GitRunOptions = {}): Promise<boolean> {
  const status = await workTreeStatus(repoRoot, options);
  return status === '';
}

// 改动文件清单：禁用改名检测，让删除侧与新增侧都出现在清单里，白名单核对
// 不会因为一次纯改名而漏掉被删掉的受保护路径。
export async function changedFilesBetween(
  repoRoot: string,
  baseSha: string,
  targetSha: string,
  options: GitRunOptions = {},
): Promise<string[]> {
  const output = await runGit(
    repoRoot,
    ['diff', '--name-only', '--no-renames', '-z', `${baseSha}..${targetSha}`],
    options,
  );
  return output.split('\0')
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
    .map(normalizeGitPath);
}

// ---------------------------------------------------------------------------
// 输入解析：HTTP 边界与 Worker 共用同一套严格解析。
// ---------------------------------------------------------------------------

function normalizePrompt(raw: string): string {
  if (raw.includes('\0')) throw new Error('prompt 不允许包含空字节。');
  const prompt = raw.trim();
  if (prompt === '') throw new Error('prompt 不能为空或仅包含空白字符。');
  return prompt;
}

function normalizeBaseRef(raw: string | undefined): string {
  const ref = (raw ?? DEFAULT_CODE_BASE_REF).trim();
  if (ref === '') throw new Error('baseRef 不能为空。');
  if (ref.startsWith('-')) throw new Error('baseRef 不能以 - 开头，拒绝 git flag 注入。');
  if ([' ', '\t', '\r', '\n', '\0', '\\', ':', '?', '*', '[', '~', '^'].some(bad => ref.includes(bad)) ||
      ref.includes('..')) {
    throw new Error(`baseRef（${truncate(ref, 80)}）含有 Git 不接受或不安全的字符，拒绝执行。`);
  }
  if (!/^[A-Za-z0-9._/@-]+$/.test(ref)) {
    throw new Error(`baseRef（${truncate(ref, 80)}）不是安全的引用名。`);
  }
  return ref;
}

function uniqueAllowedPaths(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  raw.forEach((entry, index) => {
    const normalized = normalizeAllowedPath(entry, index);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    paths.push(normalized);
  });
  return paths;
}

function normalizeOptionalRepoRoot(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('repoRoot 必须是字符串。');
  if (raw.includes('\0')) throw new Error('repoRoot 不允许包含空字节。');
  const trimmed = raw.trim();
  if (trimmed === '' || !isAbsolute(trimmed)) {
    throw new Error('repoRoot 必须是绝对路径。');
  }
  return resolve(trimmed);
}

export function parseCodeWorktreeInput(input: unknown): ParsedCodeWorktreeInput {
  if (!isPlainRecord(input)) throw new Error('受控编码输入必须是 JSON 对象。');
  if (!Check(codeWorktreeInput, input)) {
    throw new Error('受控编码输入包含未声明字段或不符合 Schema 约束。');
  }
  const projectId = (input.projectId as string).trim();
  const worktreeLabel = (input.worktreeLabel as string).trim();
  if (!new RegExp(LABEL_PATTERN).test(worktreeLabel)) {
    throw new Error('worktreeLabel 必须是安全的单段标识（字母数字 . _ -，且不以符号开头）。');
  }
  const repoRoot = normalizeOptionalRepoRoot(input.repoRoot);
  const baseRef = normalizeBaseRef(input.baseRef as string | undefined);
  const prompt = normalizePrompt(input.prompt as string);
  const allowedPaths = uniqueAllowedPaths((input.allowedPaths as readonly string[]) ?? []);
  if (allowedPaths.length === 0) throw new Error('allowedPaths 至少需要一个有效条目。');

  const verifyChecks: VerifyCheck[] = [];
  for (const check of (input.verifyChecks as readonly string[] | undefined) ?? []) {
    if (!VERIFY_CHECKS.includes(check as VerifyCheck)) {
      throw new Error(`verifyChecks 含未登记检查项（${truncate(String(check), 80)}），拒绝任意命令。`);
    }
    if (!verifyChecks.includes(check as VerifyCheck)) verifyChecks.push(check as VerifyCheck);
  }

  const harness = ((input.harness as string | undefined) ?? DEFAULT_CODE_HARNESS).trim() as HarnessId;
  if (!SUPPORTED_HARNESSES.includes(harness)) {
    throw new Error('harness 必须是受支持的本地执行入口。');
  }
  const model = ((input.model as string | undefined) ?? DEEPSEEK_MODEL).trim();
  // 与 assertHarness 共用同一条单模型约束：任何模型回退都在这里被拒。
  assertHarness({ harness, model });
  const effort = ((input.effort as string | undefined) ?? DEFAULT_CODE_EFFORT).trim();
  if (effort === '') throw new Error('effort 必须是非空字符串。');
  const cleanupOnVerify = input.cleanupOnVerify === true;

  const canonicalPayload: JsonObject = {
    projectId,
    worktreeLabel,
    ...(repoRoot ? { repoRoot } : {}),
    baseRef,
    prompt,
    allowedPaths,
    verifyChecks,
    harness,
    model,
    effort,
    cleanupOnVerify,
  };

  return {
    projectId,
    worktreeLabel,
    ...(repoRoot ? { repoRoot } : {}),
    baseRef,
    prompt,
    promptSha256: sha256Text(prompt),
    allowedPaths,
    verifyChecks,
    harness,
    model,
    effort,
    cleanupOnVerify,
    inputSha256: sha256Text(canonicalJson(canonicalPayload)),
  };
}

export function acceptsCodeWorktreeInput(input: unknown): boolean {
  if (!Check(codeWorktreeInput, input)) return false;
  try {
    parseCodeWorktreeInput(input);
    return true;
  } catch {
    return false;
  }
}

export function parseCodeReviewInput(input: unknown): ParsedCodeReviewInput {
  if (!isPlainRecord(input)) throw new Error('代码评审输入必须是 JSON 对象。');
  if (!Check(codeReviewInput, input)) {
    throw new Error('代码评审输入包含未声明字段或不符合 Schema 约束。');
  }
  const projectId = (input.projectId as string).trim();
  const repoRoot = normalizeOptionalRepoRoot(input.repoRoot);
  const targetCommitSha = requireSha40(input.targetCommitSha, 'targetCommitSha');
  const baseSha = requireSha40(input.baseSha, 'baseSha');
  if (targetCommitSha === baseSha) {
    throw new Error('targetCommitSha 不能与 baseSha 相同，评审区间为空。');
  }
  const allowedPaths = uniqueAllowedPaths((input.allowedPaths as readonly string[]) ?? []);
  if (allowedPaths.length === 0) throw new Error('allowedPaths 至少需要一个有效条目。');
  const checklist: string[] = [];
  for (const item of (input.checklist as readonly string[] | undefined) ?? []) {
    const text = item.trim();
    if (text === '') throw new Error('checklist 条目不能为空。');
    if (!checklist.includes(text)) checklist.push(text);
  }
  let harness: HarnessId | undefined;
  if (input.harness !== undefined) {
    const rawHarness = (input.harness as string).trim() as HarnessId;
    if (!SUPPORTED_HARNESSES.includes(rawHarness)) {
      throw new Error('harness 必须是受支持的本地执行入口。');
    }
    harness = rawHarness;
  }

  const canonicalPayload: JsonObject = {
    projectId,
    ...(repoRoot ? { repoRoot } : {}),
    targetCommitSha,
    baseSha,
    allowedPaths,
    checklist,
    ...(harness ? { harness } : {}),
  };

  return {
    projectId,
    ...(repoRoot ? { repoRoot } : {}),
    targetCommitSha,
    baseSha,
    allowedPaths,
    checklist,
    ...(harness ? { harness } : {}),
    inputSha256: sha256Text(canonicalJson(canonicalPayload)),
  };
}

export function acceptsCodeReviewInput(input: unknown): boolean {
  if (!Check(codeReviewInput, input)) return false;
  try {
    parseCodeReviewInput(input);
  } catch {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 默认执行器：全部固定 argv，绝不拼 shell，绝不猜模型。
// ---------------------------------------------------------------------------

// 生产默认编码执行器：在隔离 worktree 内以固定 argv 启动本地 harness，工作目录
// 就是隔离工作树；prompt 始终是单个 argv 元素。harness 程序解析为绝对路径，
// 环境只带系统必需变量与 ANTHROPIC_* 白名单凭据。
export function createHarnessCodeExecutor(options: {
  readonly gitBinary?: string;
  readonly commandTimeoutMs?: number;
  readonly harnessBinary?: string;
  readonly env?: SanitizedEnvBase;
} = {}): CodeWorkflowExecutor {
  return async request => {
    request.signal.throwIfAborted();
    if (request.harness !== DEFAULT_CODE_HARNESS && !SUPPORTED_HARNESSES.includes(request.harness)) {
      throw new Error('不支持的本地执行 harness。');
    }
    assertHarness({ harness: request.harness, model: request.model });
    const argv = harnessCommand(
      { harness: request.harness, model: request.model, effort: request.effort },
      request.prompt,
    );
    const [program, ...args] = argv;
    if (!program) throw new Error('本地 harness argv 为空。');
    const base = options.env ?? process.env;
    const executable = await resolveHarnessExecutable(program, {
      env: base,
      ...(options.harnessBinary ? { override: options.harnessBinary } : {}),
    });
    await runHiddenCommand({
      program: executable,
      args,
      cwd: request.worktreePath,
      env: buildSanitizedHarnessEnv(base),
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      label: program,
    });
  };
}

async function runCommand(
  program: string,
  args: readonly string[],
  cwd: string,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<string> {
  return runHiddenCommand({
    program,
    args,
    cwd,
    env: toolingEnvironment(),
    timeoutMs: options.timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

// 固定检查程序与参数数组。用运行本进程的 node 直接跑脚本，规避 Windows 上
// .cmd/.ps1 需要 shell 的问题；没有任何用户可控的命令字符串。
//
// 检查要验证的是隔离工作树里的改动，所以被检查的源码取自工作树，解释器与
// node_modules 里的二进制取自主仓安装，因为隔离工作树不携带依赖。
//
// 两个工程检查器是验收判据本身，绝不能让候选自带副本决定自己是否通过：
// - `harness-check` 直接执行主仓（冻结安装）里的受控脚本，只用 `--root <工作树>`
//   指到候选内容。候选即使偷偷改了工作树里的同名脚本也影响不到执行体。
// - `docs-check` 没有 `--root`（根由脚本自身位置推导），因此改为「先比对、再执行」：
//   `assertVerifierScriptsTrusted` 用工作树基线提交里的 blob 校验候选脚本内容，
//   只有内容与受控版本一致时才允许执行工作树里的副本，否则 fail-closed。
export function verifyCheckCommand(
  check: VerifyCheck,
  worktreePath: string,
  installRoot: string,
): readonly string[][] {
  const tsc = join(installRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  switch (check) {
    case 'check':
      return [[process.execPath, tsc, '-p', 'tsconfig.json']];
    case 'docs-check':
      return [[process.execPath, join(worktreePath, 'scripts', 'check-docs.mjs')]];
    case 'harness-check':
      return [
        [process.execPath, join(installRoot, 'scripts', 'check-harness.mjs'), '--root', worktreePath],
      ];
    case 'build':
      return [
        [process.execPath, tsc, '--build', 'tsconfig.build.json'],
      ];
    default:
      throw new Error('未登记的检查项，拒绝执行任意命令。');
  }
}

// 受保护工程检查器清单：它们是验收判据，候选与 RSI 候选都绝不能改写。
export const VERIFIER_SCRIPTS = ['scripts/check-docs.mjs', 'scripts/check-harness.mjs'] as const;

// 按 LF 归一化后计算 SHA-256。候选工作树可能因 core.autocrlf 检出为 CRLF，而 git
// blob 恒为 LF；只比原始字节会把一次正常检出误报成篡改。
async function lfNormalizedFileSha256(path: string): Promise<string> {
  const bytes = await readFile(path);
  return createHash('sha256')
    .update(bytes.toString('utf8').replace(/\r?\n/g, '\n'), 'utf8')
    .digest('hex');
}

function lfNormalizedTextSha256(text: string): string {
  return createHash('sha256').update(text.replace(/\r?\n/g, '\n'), 'utf8').digest('hex');
}

export interface VerifierTrustOptions {
  // 工作树的冻结基线提交：受控脚本内容以该提交里的 blob 为准，不受主仓后续漂移影响。
  readonly baseSha: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly gitBinary?: string;
  readonly signal?: AbortSignal;
}

// 读取 git blob 的原始内容。不能用 runGit：它对输出做了 trim，会吃掉文件末尾换行，
// 让内容比对永远不等。
async function readGitBlob(
  repoRoot: string,
  spec: string,
  options: { readonly gitBinary?: string; readonly signal?: AbortSignal },
): Promise<string> {
  return runHiddenCommand({
    program: options.gitBinary ?? defaultGitBinary(),
    args: ['-c', 'commit.gpgsign=false', 'cat-file', 'blob', spec],
    cwd: repoRoot,
    env: toolingEnvironment(),
    timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
    label: 'Git 读取受控 blob',
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

// 校验候选工作树里的工程检查器与基线提交里的 blob 完全一致（LF 归一化后比对）。
// 任何缺失、任何内容差异都 fail-closed：没法证明判据未被改写，就不允许据此验收。
export async function assertVerifierScriptsTrusted(options: VerifierTrustOptions): Promise<void> {
  const gitOptions = {
    ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  for (const relativePath of VERIFIER_SCRIPTS) {
    const trustedBlob = await readGitBlob(options.repoRoot, `${options.baseSha}:${relativePath}`, gitOptions)
      .catch((error: unknown) => {
        throw new Error(
          `无法读取基线提交里的工程检查器 ${relativePath}（${truncate(String(error))}），拒绝执行验收。`,
        );
      });
    if (trustedBlob.trim() === '') {
      throw new Error(`基线提交缺少工程检查器 ${relativePath}，无法证明验收判据未被改写，拒绝执行验收。`);
    }
    const candidatePath = join(options.worktreePath, ...relativePath.split('/'));
    const candidateSha = await lfNormalizedFileSha256(candidatePath).catch(() => null);
    if (candidateSha === null) {
      throw new Error(`隔离工作树缺少工程检查器 ${relativePath}，拒绝执行验收（fail-closed）。`);
    }
    if (candidateSha !== lfNormalizedTextSha256(trustedBlob)) {
      throw new Error(
        `隔离工作树内的工程检查器 ${relativePath} 与受控版本不一致（候选试图改写验收判据），拒绝执行验收。`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 只读交叉评审：固定只读 argv，输出必须是严格结构化结论。
// ---------------------------------------------------------------------------

function extractJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('评审器没有返回 JSON 结论。');
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('评审器返回的 JSON 结论无法解析。');
  }
}

// 严格校验评审结论：Schema 之外还要把区间绑定、P0 强制阻断与空字段一并查死。
export function assertCodeReviewOutcome(
  value: unknown,
  expected: { readonly baseSha: string; readonly targetCommitSha: string },
): CodeReviewOutcome {
  if (!Check(codeReviewOutcomeSchema, value)) {
    throw new Error('评审结论不符合 code-review-v1 结构约束。');
  }
  const outcome = value as CodeReviewOutcome;
  if (outcome.targetCommitSha !== expected.targetCommitSha) {
    throw new Error('评审结论的 targetCommitSha 与冻结区间不一致。');
  }
  if (outcome.baseSha !== expected.baseSha) {
    throw new Error('评审结论的 baseSha 与冻结区间不一致。');
  }
  for (const finding of [...outcome.p0Findings, ...outcome.p1Findings]) {
    if (finding.file.trim() === '' || finding.reason.trim() === '') {
      throw new Error('评审结论包含空的 file 或 reason。');
    }
  }
  if (outcome.p0Findings.length > 0 && outcome.readyToMerge) {
    throw new Error('评审结论含 P0 却声明可合流，拒绝放行。');
  }
  return outcome;
}

const REVIEW_SYSTEM_INSTRUCTION = [
  '你是只读交叉代码评审器。你只能阅读给定的 git diff 与改动文件列表，不得修改任何文件。',
  '只输出一个 JSON 对象，不要输出任何额外文字或代码围栏，结构必须严格为：',
  '{"schema":"code-review-v1","targetCommitSha":"<40位>","baseSha":"<40位>",',
  '"readyToMerge":true|false,"p0Findings":[{"file":"...","reason":"..."}],',
  '"p1Findings":[{"file":"...","reason":"..."}],"summary":"..."}',
  'P0 指阻断合流的正确性、安全或数据破坏问题；只要存在 P0，readyToMerge 必须为 false。',
].join('\n');

const REVIEW_PROMPT_FILE = 'review-prompt.txt';
// 长 prompt 绝不作为 argv 传递：Windows CreateProcess 的命令行上限 32KB，超长 diff
// 会以 ENAMETOOLONG 失败。评审任务整份写进隔离临时目录里的文件，argv 只携带一个
// 固定短指令，模型在该目录内读取任务文件。
const REVIEW_ARGV_INSTRUCTION = [
  `只读评审任务已写入当前工作目录的 ${REVIEW_PROMPT_FILE}。`,
  '请读取该文件并严格按其中的要求执行，最终只输出一个 JSON 对象。',
].join('\n');

export interface HarnessReviewExecutorOptions {
  readonly model?: string;
  readonly commandTimeoutMs?: number;
  readonly harnessBinary?: string;
  readonly env?: SanitizedEnvBase;
  readonly maxPromptChars?: number;
}

// 无头评审的 argv 尾部。每一项都经过本机 `claude --help`（Claude Code 2.1.329）核对：
//
// - `--no-session-persistence`：不落盘会话，评审不留可续跑的痕迹。
// - `--setting-sources ""`：不加载 user/project/local 设置源。实测（伪造 HOME 的
//   `.claude/settings.json` 放一个 90 秒的 SessionStart hook）：不带这项时进程会
//   一直挂在 hook 上，直到外层超时被杀；带上后 4.1 秒内即返回。这是「评审挂死」
//   的主因——真实用户 HOME 里的 hooks 会注入评审子进程。
// - `--disable-slash-commands`：不解析 skills/commands，评审只做只读判断。
// - `--permission-prompts none`：无人应答权限提示，能提示的一律自动拒绝。
// - `--permission-mode plan`：只读，不允许任何写操作。
//
// 不引入 `--strict-mcp-config`（它只在配合 `--mcp-config` 时才有意义，这里没有
// 外部 MCP 配置，加上只会让 argv 更难核对）。argv 顺序与内容由单测逐项锁定。
export const HEADLESS_REVIEW_FLAGS: readonly string[] = [
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--disable-slash-commands',
  '--permission-prompts',
  'none',
  '--permission-mode',
  'plan',
];

export function headlessReviewArgs(model: string, instruction: string): readonly string[] {
  return [...HEADLESS_REVIEW_FLAGS, '--model', model, '--print', instruction];
}

// 生产默认只读评审器：claude-code plan 模式下一轮无头评审。工作目录是一个新建的
// 空临时目录（评测结束后递归清理），绝不是主仓；plan 模式不允许写文件。评审任务
// 经临时文件承载，避免 argv 长度上限。环境只保留系统必需变量与 ANTHROPIC_* 白名单。
export function createHarnessReviewExecutor(options: HarnessReviewExecutorOptions = {}): CodeReviewExecutor {
  const model = (options.model ?? DEEPSEEK_MODEL).trim();
  assertHarness({ harness: 'claude-code', model });
  const maxPromptChars = options.maxPromptChars ?? MAX_REVIEW_PROMPT_CHARS;
  return async request => {
    request.signal.throwIfAborted();
    const prompt = [
      REVIEW_SYSTEM_INSTRUCTION,
      '',
      `baseSha: ${request.baseSha}`,
      `targetCommitSha: ${request.targetCommitSha}`,
      `改动文件：${request.changedFiles.length ? request.changedFiles.join(', ') : '（无）'}`,
      ...(request.checklist.length
        ? ['评审关注点：', ...request.checklist.map(item => `- ${item}`)]
        : []),
      '',
      'git diff：',
      request.diff,
    ].join('\n');
    if (prompt.length > maxPromptChars) {
      throw new Error(`评审任务超过 ${maxPromptChars} 字符上限，拒绝截断评审。`);
    }
    const base = options.env ?? process.env;
    const executable = await resolveHarnessExecutable('claude', {
      env: base,
      ...(options.harnessBinary ? { override: options.harnessBinary } : {}),
    });
    // 每次评审一个独立的空临时目录：既不把 cwd 放在主仓，也保证评审器读不到别的
    // 工作痕迹；无论成败都递归删除。
    const sandbox = await mkdtemp(join(tmpdir(), 'aap-code-review-'));
    try {
      await writeFile(join(sandbox, REVIEW_PROMPT_FILE), prompt, { encoding: 'utf8', mode: 0o600 });
      const stdout = await runHiddenCommand({
        program: executable,
        args: [...headlessReviewArgs(model, REVIEW_ARGV_INSTRUCTION)],
        cwd: sandbox,
        env: buildSanitizedHarnessEnv(base),
        timeoutMs: request.timeoutMs ?? options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        signal: request.signal,
        label: 'claude',
      });
      return assertCodeReviewOutcome(extractJsonObject(stdout), {
        baseSha: request.baseSha,
        targetCommitSha: request.targetCommitSha,
      });
    } finally {
      // 评审子进程刚退出时可能仍短暂持有目录句柄：走有界重试，删不掉也不能让
      // 清理失败覆盖掉真正的评审结论。
      await removeWithRetry(sandbox).catch(() => undefined);
    }
  };
}

// ---------------------------------------------------------------------------
// 工作流定义
// ---------------------------------------------------------------------------

export function codeWorktreeWorkflow(): Workflow {
  return {
    key: CODE_WORKTREE_WORKFLOW_ID,
    steps: [
      { key: 'prepare', capability: 'agent.code-worktree.prepare', needs: [] },
      { key: 'execute', capability: 'agent.code-worktree.execute', needs: ['prepare'] },
      { key: 'verify', capability: 'agent.code-worktree.verify', needs: ['prepare', 'execute'] },
    ],
    deliveryStep: 'verify',
  };
}

export function codeReviewWorkflow(): Workflow {
  return {
    key: CODE_REVIEW_WORKFLOW_ID,
    steps: [
      { key: 'prepare', capability: 'agent.code-review.prepare', needs: [] },
      { key: 'review', capability: 'agent.code-review.review', needs: ['prepare'] },
      { key: 'verify', capability: 'agent.code-review.verify', needs: ['prepare', 'review'] },
    ],
    deliveryStep: 'verify',
  };
}

const checksum = Type.String({ pattern: '^[a-f0-9]{64}$' });

const prepareOutputSchema = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120 }),
  worktreeLabel: Type.String({ minLength: 1, maxLength: 64 }),
  baseRef: Type.String({ minLength: 1, maxLength: 200 }),
  baseSha: sha40,
  repoRoot: Type.String({ minLength: 1 }),
  promptSha256: checksum,
  inputSha256: checksum,
  allowedPaths: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1 }),
  verifyChecks: Type.Array(verifyCheck, { minItems: 0 }),
  cleanupOnVerify: Type.Boolean(),
}, { additionalProperties: false });

type PrepareOutput = Static<typeof prepareOutputSchema>;

const executeOutputSchema = Type.Object({
  baseSha: sha40,
  headSha: sha40,
  branch: Type.String({ minLength: 1, maxLength: 200 }),
  worktreePath: Type.String({ minLength: 1 }),
  changedFiles: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 1 }),
  inputSha256: checksum,
}, { additionalProperties: false });

type ExecuteOutput = Static<typeof executeOutputSchema>;

const reviewPrepareOutputSchema = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 120 }),
  baseSha: sha40,
  targetCommitSha: sha40,
  repoRoot: Type.String({ minLength: 1 }),
  changedFiles: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { minItems: 0 }),
  diffSha256: checksum,
  inputSha256: checksum,
  checklist: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { minItems: 0 }),
}, { additionalProperties: false });

type ReviewPrepareOutput = Static<typeof reviewPrepareOutputSchema>;

const reviewOutputSchema = Type.Object({
  outcome: codeReviewOutcomeSchema,
  outcomeSha256: checksum,
  reviewRepoClean: Type.Literal(true),
}, { additionalProperties: false });

type ReviewOutput = Static<typeof reviewOutputSchema>;

// 生产默认检查执行器；单测可注入 fake，但生产路径永远只跑登记项。
export type CodeCheckRunner = (
  check: VerifyCheck,
  worktreePath: string,
  signal: AbortSignal,
) => Promise<void>;

function defaultCheckRunner(repoRoot: string, timeoutMs: number): CodeCheckRunner {
  return async (check, worktreePath, signal) => {
    // 二进制与依赖取自主仓安装，脚本与源码取自隔离工作树。
    for (const [program, ...args] of verifyCheckCommand(check, worktreePath, repoRoot)) {
      await runCommand(program, args, worktreePath, { timeoutMs, signal });
    }
  };
}

function requireUpstream<T>(schema: unknown, output: JsonObject | undefined, message: string): T {
  if (!Check(schema as Parameters<typeof Check>[0], output)) throw new Error(message);
  return output as T;
}

// 规范化交付 JSON：固定 key 顺序、两空格缩进与结尾换行，保证字节稳定可复现。
function renderDelivery(payload: JsonObject): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export interface CodeWorktreeCapabilityOptions {
  readonly artifactDir: string;
  readonly repoRoot: string;
  /** 允许按任务动态指定的仓库根目录白名单；默认自动包含 `repoRoot`。 */
  readonly allowedRepoRoots?: readonly string[];
  /** 允许主仓工作区存在未提交改动时仍按冻结的 `baseSha` 创建隔离工作树（默认 false；隔离工作树本身仍严格要求洁净）。 */
  readonly allowDirtyRepoRoot?: boolean;
  // 隔离工作树与分支的落点；缺省时放在 artifactDir 同级的 .code-worktrees。
  readonly worktreeRoot?: string;
  readonly contexts?: PgSharedContext;
  readonly gitBinary?: string;
  readonly harnessBinary?: string;
  readonly codeExecutor?: CodeWorkflowExecutor;
  readonly checkRunner?: CodeCheckRunner;
  readonly gitTimeoutMs?: number;
  readonly executeTimeoutMs?: number;
  readonly checkTimeoutMs?: number;
  readonly now?: () => string;
}

export interface CodeReviewCapabilityOptions {
  readonly artifactDir: string;
  readonly repoRoot: string;
  /** 允许按任务动态指定的仓库根目录白名单；默认自动包含 `repoRoot`。 */
  readonly allowedRepoRoots?: readonly string[];
  /** 允许主仓工作区存在既有未提交改动时仍对不可变提交区间做只读评审（默认 false；评审前后仍严格校验状态未变化）。 */
  readonly allowDirtyRepoRoot?: boolean;
  readonly contexts?: PgSharedContext;
  readonly gitBinary?: string;
  readonly harnessBinary?: string;
  readonly reviewExecutor?: CodeReviewExecutor;
  readonly gitTimeoutMs?: number;
  readonly reviewTimeoutMs?: number;
  readonly maxDiffChars?: number;
  readonly now?: () => string;
}

// ---------------------------------------------------------------------------
// 受控隔离编码工作流
// ---------------------------------------------------------------------------

function requireDirectory(value: string, labelText: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${labelText} 必须是非空目录路径。`);
  }
  return resolve(value);
}

function requirePositiveMs(value: number | undefined, fallback: number, labelText: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) throw new Error(`${labelText} 必须是正数毫秒。`);
  return value;
}

interface WorktreeEntry {
  readonly path: string;
  readonly branch?: string;
}

async function listWorktrees(root: string, options: GitRunOptions): Promise<WorktreeEntry[]> {
  const output = await runGit(root, ['worktree', 'list', '--porcelain'], options);
  const entries: WorktreeEntry[] = [];
  let current: { path?: string; branch?: string } = {};
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current.path) entries.push({ path: current.path, ...(current.branch ? { branch: current.branch } : {}) });
      current = { path: line.slice('worktree '.length).trim() };
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (current.path) entries.push({ path: current.path, ...(current.branch ? { branch: current.branch } : {}) });
  return entries;
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    realpath(left).catch(() => resolve(left)),
    realpath(right).catch(() => resolve(right)),
  ]);
  // Windows 文件系统大小写不敏感，路径比较统一按小写，宁可多拦不可漏拦。
  return comparablePath(a) === comparablePath(b);
}

// 仅 Windows 折叠大小写；POSIX 路径大小写敏感，不能误判为同一目录。
function comparablePath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// 隔离工作树分支名与目录名一律由本模块生成：分支携带 12 位基线 SHA，目录名携带
// 任务 ID 前缀。清理前用同一条正则回验，任何外部拼出来的名字都拒绝删除。
const CODE_BRANCH_PATTERN = /^aap\/code\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}-[a-f0-9]{12}$/;
const CODE_WORKTREE_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function codeBranchName(worktreeLabel: string, baseSha: string): string {
  return `aap/code/${worktreeLabel}-${baseSha.slice(0, 12)}`;
}

export function codeWorktreeDirName(worktreeLabel: string, taskId: string): string {
  return `${worktreeLabel}-${taskId.slice(0, 8)}`;
}

// 删除前强校验目标路径严格位于 worktreeRoot 之下：不等于根、不逃逸到外部目录，
// 也不接受 worktreeRoot 之外的任何同级路径。字面路径与 realpath 各校验一次，
// 后者防 symlink 逃逸；目录已被删掉时以字面路径为准。
export async function assertConfinedWorktree(worktreeRoot: string, worktreePath: string): Promise<string> {
  const root = resolve(worktreeRoot);
  const target = resolve(worktreePath);
  const inside = (parent: string, child: string): boolean => {
    const rel = relative(parent, child);
    if (rel === '') return false;
    if (isAbsolute(rel) || rel.startsWith('..')) return false;
    if (rel.split(/[\\/]/).some(segment => segment === '..')) return false;
    return true;
  };
  if (!inside(root, target)) {
    throw new Error(`拒绝删除 worktreeRoot 之外的目录（${truncate(worktreePath, 200)}）。`);
  }
  const realRoot = await realpath(root).catch(() => root);
  const realTarget = await realpath(target).catch(() => null);
  if (realTarget !== null && !inside(realRoot, realTarget)) {
    throw new Error(`拒绝删除指向 worktreeRoot 之外的目录（${truncate(worktreePath, 200)}）。`);
  }
  return target;
}

export function assertCodeBranchName(branch: string): string {
  if (typeof branch !== 'string' || !CODE_BRANCH_PATTERN.test(branch)) {
    throw new Error(`拒绝删除非受控前缀的隔离分支（${truncate(String(branch), 200)}）。`);
  }
  return branch;
}

// Windows 上子进程刚退出时，它打开的句柄（尤其是 git 的 index/pack 句柄与杀毒软件
// 的扫描句柄）可能还短暂占用目录树，此时 rm 会以 EPERM/EBUSY/ENOTEMPTY 失败。这类
// 失败是瞬时的，但原实现 `.catch(() => undefined)` 直接吞掉，导致「清理报告成功、
// 目录其实还在」。这里改成有界短退避重试（4 次，200/500/1000/1800ms 共约 3.5 秒），
// 仍失败就把真实错误抛出去，由调用方连同主错误一起报出。
const REMOVE_RETRY_DELAYS_MS = [200, 500, 1000, 1800] as const;
const REMOVE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);

// Windows 扩展长度路径前缀：交给 Win32 宽字符 API 后不再受 260 字符 MAX_PATH 限制。
const WINDOWS_EXTENDED_PATH_PREFIX = '\\\\?\\';
const WINDOWS_UNC_PREFIX = '\\\\';
const WINDOWS_EXTENDED_UNC_PREFIX = '\\\\?\\UNC\\';

function isTransientRemoveError(error: unknown): boolean {
  for (let current: unknown = error; current !== null && current !== undefined; current = (current as { cause?: unknown }).cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && REMOVE_RETRY_CODES.has(code)) return true;
  }
  return false;
}

/**
 * 把绝对路径转成 Windows 扩展长度路径（`\\?\C:\...`，UNC 转 `\\?\UNC\server\share\...`）。
 *
 * 只对绝对路径生效：相对路径必须先由调用方解析成绝对路径，否则原样返回。已经是
 * 扩展前缀的路径原样返回；UNC 的三段式（`\\?\UNC\`）同样视为已转换。转换时先
 * `resolve` 去掉 `.`/`..` 并把分隔符统一成反斜杠——扩展前缀下 Win32 不再做这些
 * 规范化，带进去会直接失败。非 Windows 平台原样返回。
 */
export function toWindowsExtendedPath(path: string): string {
  if (process.platform !== 'win32') return path;
  if (path.startsWith(WINDOWS_EXTENDED_UNC_PREFIX) || path.startsWith(WINDOWS_EXTENDED_PATH_PREFIX)) {
    return path;
  }
  if (!isAbsolute(path)) return path;
  const normalized = resolve(path);
  // `\\server\share` 的根不是盘符，必须改用 UNC 扩展前缀，不能写成 `\\?\\\server`。
  if (normalized.startsWith(WINDOWS_UNC_PREFIX)) {
    return `${WINDOWS_EXTENDED_UNC_PREFIX}${normalized.slice(WINDOWS_UNC_PREFIX.length)}`;
  }
  return `${WINDOWS_EXTENDED_PATH_PREFIX}${normalized}`;
}

export interface RemoveWithRetryOptions {
  readonly delaysMs?: readonly number[];
  readonly remover?: (target: string) => Promise<void>;
}

/**
 * 删除目录，遇到 Windows 句柄短暂占用时按固定间隔重试。
 *
 * 只对白名单内的瞬时错误码重试，其余错误立即抛出；重试用尽后抛出最后一次错误，
 * 绝不静默成功。`path` 不存在视为成功（幂等）。
 *
 * Windows 上使用默认 `fs.rm` 时，绝对路径会先加 `\\?\` 扩展前缀，让超长路径也能
 * 被递归删除；注入 `remover` 时不改写路径，测试注入契约（参数即调用方给的路径）
 * 保持不变。
 *
 * `remover` 仅供测试注入：真实调用永远是 `fs.rm`。
 */
export async function removeWithRetry(
  path: string,
  options: RemoveWithRetryOptions = {},
): Promise<void> {
  const delays = options.delaysMs ?? REMOVE_RETRY_DELAYS_MS;
  const remover = options.remover
    ?? ((target: string) => rm(target, { recursive: true, force: true, maxRetries: 0 }));
  const target = options.remover === undefined && process.platform === 'win32' && isAbsolute(path)
    ? toWindowsExtendedPath(path)
    : path;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remover(target);
      return;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      if (!isTransientRemoveError(error) || attempt >= delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
    }
  }
}

/**
 * 探测目标是否已不存在。Windows 上走扩展长度路径，避免超长路径下的 stat 本身失败
 * 把「已删除」误判成「仍残留」。返回 `true` 仅当 stat 明确给出 ENOENT；其余错误
 * 原样抛出，由调用方按残留处理——绝不用 catch-all 把权限或 IO 错误当成「已不存在」。
 */
async function pathAbsent(target: string): Promise<boolean> {
  const probe = process.platform === 'win32' ? toWindowsExtendedPath(resolve(target)) : target;
  return stat(probe).then(() => false, error => {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  });
}

const WORKSPACE_NODE_MODULES = [
  'node_modules',
  'apps/uig/node_modules',
  'packages/core/node_modules',
  'packages/sdk/node_modules',
] as const;

/**
 * 为隔离工作树挂载主仓已安装的只读依赖入口（Windows 用 junction，POSIX 用 dir symlink）。
 *
 * 根因：pnpm workspace 子包依赖位于 `apps/uig/node_modules`、`packages/<pkg>/node_modules`，
 * 隔离工作树本身不携带这些目录，直接跑 `tsc -p tsconfig.json` 或 `vite build` 会因找不到
 * `react`/`three` 等子包依赖必然失败。`node_modules` 全在 `.gitignore` 中，不影响工作区洁净度。
 */
export async function mountWorkspaceNodeModules(repoRoot: string, worktreePath: string): Promise<string[]> {
  const mounted: string[] = [];
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  for (const rel of WORKSPACE_NODE_MODULES) {
    const parts = rel.split('/');
    const source = join(repoRoot, ...parts);
    const target = join(worktreePath, ...parts);
    const parent = dirname(target);
    const sourceExists = await stat(source).then(info => info.isDirectory(), () => false);
    if (!sourceExists) continue;
    const parentExists = await stat(parent).then(info => info.isDirectory(), () => false);
    if (!parentExists) continue;
    const targetExists = await lstat(target).then(() => true, () => false);
    if (targetExists) continue;
    await symlink(source, target, kind);
    mounted.push(rel);
  }
  return mounted;
}

/**
 * 卸载隔离工作树里挂载的 `node_modules` junction/symlink。
 * 只解除符号链接本身，绝不递归删除主仓真实的 `node_modules`。
 */
export async function unmountWorkspaceNodeModules(worktreePath: string): Promise<void> {
  // 先卸深层子包再卸根，确保顺序安全。
  for (const rel of [...WORKSPACE_NODE_MODULES].reverse()) {
    const target = join(worktreePath, ...rel.split('/'));
    const info = await lstat(target).catch(() => null);
    if (!info || !info.isSymbolicLink()) continue;
    try {
      await unlink(target);
    } catch {
      await rmdir(target).catch(() => undefined);
    }
  }
}

export function orderVerifyChecks(checks: readonly VerifyCheck[]): VerifyCheck[] {
  const unique = [...new Set(checks)];
  const buildIdx = unique.indexOf('build');
  const checkIdx = unique.indexOf('check');
  // 隔离工作树检出不含 gitignored 的 `packages/*/dist`；若同时请求 build 与 check，
  // 必须先 build 产出 workspace `.d.ts`，再执行全仓 `tsc -p tsconfig.json`。
  if (buildIdx > checkIdx && checkIdx >= 0) {
    unique.splice(buildIdx, 1);
    unique.splice(checkIdx, 0, 'build');
  }
  return unique;
}

// 失败时清理隔离工作树与临时分支，绝不在主仓留下半截状态。清理自身失败也要
// 报出来，不吞掉。目录与分支名先过强校验，不符直接抛错、绝不删除。
//
// `git worktree remove --force` 是首选路径；它失败时（Windows 长路径、句柄短暂
// 占用、工作树元数据已缺失）改由「递归删除 + prune + 复查」判定清理事实是否
// 已经达成——只有目录彻底不存在且登记已清空，才不再上报那条前置报错。
//
// 导出仅供测试直接驱动这条兜底判定（生产调用方是本模块的 prepare / execute / verify）。
export async function cleanupWorktree(
  root: string,
  worktreeRoot: string,
  worktreePath: string,
  branch: string,
  options: GitRunOptions,
): Promise<void> {
  const target = await assertConfinedWorktree(worktreeRoot, worktreePath);
  const branchName = assertCodeBranchName(branch);
  if (!CODE_WORKTREE_DIR_PATTERN.test(target.split(/[\\/]/).pop() ?? '')) {
    throw new Error(`拒绝删除非受控命名的隔离工作树目录（${truncate(worktreePath, 200)}）。`);
  }
  if (await samePath(root, target)) {
    throw new Error('拒绝把主仓目录当作隔离工作树删除。');
  }
  const problems: string[] = [];
  // 先解除主仓 node_modules 的 junction/symlink 挂载，绝不让后续删除触碰主仓依赖目录。
  await unmountWorkspaceNodeModules(target).catch(() => undefined);
  let removeFailure: string | null = null;
  try {
    await runGit(root, ['worktree', 'remove', '--force', '--', target], options);
  } catch (error) {
    // 先记下现场但不急着定死：Windows 上长路径或句柄短暂占用会让 git 这一步失败，
    // 而目录本身仍可被递归删除、登记也能靠 prune 收拾干净。是否算失败由后面的
    // 复查决定（见下）。
    removeFailure = truncate(String(error));
  }
  // 目录删除要重试；真删不掉必须进 problems，不能假装清理成功。
  await removeWithRetry(target).catch(error => {
    problems.push(`临时目录未删除：${truncate(String(error))}`);
  });
  // 兜底 prune：git 删除成功时它清理残留元数据，失败时它清理指向已消失目录的登记。
  const pruned = await runGit(root, ['worktree', 'prune'], options)
    .then(() => true, () => false);
  if (removeFailure !== null) {
    // 清理事实是否已经达成，必须由三处共同证明：目录彻底不存在（只有 ENOENT 才算，
    // 其余错误一律视为残留）、`worktree prune` 成功执行、且 listWorktrees 已不再
    // 包含它。三者都成立才撤下前置的瞬时报错，否则原样上报——绝不假装清理成功。
    const dirGone = await pathAbsent(target).catch(() => false);
    const stillRegistered = pruned
      ? await listWorktrees(root, options).then(
        entries => entries.some(entry =>
          comparablePath(resolve(entry.path)) === comparablePath(target)),
        // 登记读不出来就无法证明已清理干净，按残留处理（fail-closed）。
        () => true,
      )
      : true;
    if (!dirGone || stillRegistered) problems.unshift(removeFailure);
  }
  await runGit(root, ['branch', '-D', '--', branchName], options)
    .catch(error => { problems.push(truncate(String(error))); });
  await runGit(root, ['worktree', 'prune'], options).catch(() => undefined);
  if (problems.length > 0) {
    throw new Error(`隔离工作树清理未完全成功：${problems.join('；')}`);
  }
}

async function writeDeliveryContext(
  contexts: PgSharedContext,
  input: {
    taskId: string;
    projectId: string;
    key: string;
    payload: Record<string, unknown>;
  },
): Promise<{ id: string; version: number }> {
  const existing = await contexts.readAuthorizedContexts(
    { taskId: input.taskId, projectId: input.projectId },
    { scope: 'task', scopeId: input.taskId, key: input.key, latestOnly: true },
  );
  const latest = existing[0];
  if (latest && canonicalJson(latest.payload) === canonicalJson(input.payload)) {
    return { id: latest.id, version: latest.version };
  }
  const record = await contexts.writeContext({
    scope: 'task',
    scopeId: input.taskId,
    projectId: input.projectId,
    key: input.key,
    authorTaskId: input.taskId,
    visibility: 'project_shared',
    payload: input.payload,
  });
  return { id: record.id, version: record.version };
}

function createAgentStateReporter(
  contexts: PgSharedContext | undefined,
  taskId: string,
  projectId: string,
): (progress: AgentExecutionProgress) => Promise<void> {
  const startedAt = new Date().toISOString();
  let lastFingerprint = '';
  return async progress => {
    if (!contexts) return;
    const fingerprint = `${progress.executor}|${progress.phase}|${progress.status}|${progress.sessionId ?? ''}|${progress.detail ?? ''}`;
    if (fingerprint === lastFingerprint) return;
    lastFingerprint = fingerprint;
    await writeDeliveryContext(contexts, {
      taskId,
      projectId,
      key: 'agent_execution_state',
      payload: {
        schema: 'aap-agent-state-v1',
        executor: progress.executor,
        phase: progress.phase,
        status: progress.status,
        sessionId: progress.sessionId ?? null,
        projectId: progress.projectId ?? null,
        harness: progress.harness ?? null,
        model: progress.model ?? null,
        effort: progress.effort ?? null,
        detail: progress.detail ? truncate(progress.detail, 240) : null,
        startedAt,
        updatedAt: new Date().toISOString(),
      },
    }).catch(() => undefined);
  };
}

function normalizeAllowedRepoRoots(defaultRoot: string, extra?: readonly string[]): readonly string[] {
  const roots = [defaultRoot];
  for (const candidate of extra ?? []) {
    const resolved = requireDirectory(candidate, 'allowedRepoRoots');
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

async function resolveAuthorizedRepoRoot(
  requested: string | undefined,
  defaultRoot: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (requested === undefined) return defaultRoot;
  for (const allowed of allowedRoots) {
    if (await samePath(requested, allowed)) return allowed;
  }
  throw new Error(`目标仓库 ${truncate(requested, 200)} 不在允许的仓库白名单内，拒绝执行。`);
}

export function codeWorktreeCapabilities(options: CodeWorktreeCapabilityOptions): Map<string, Capability> {
  const dir = requireDirectory(options.artifactDir, 'artifactDir');
  const declaredRoot = requireDirectory(options.repoRoot, 'repoRoot');
  const allowedRepoRoots = normalizeAllowedRepoRoots(declaredRoot, options.allowedRepoRoots);
  const allowDirtyRepoRoot = options.allowDirtyRepoRoot === true;
  const worktreeRoot = options.worktreeRoot
    ? requireDirectory(options.worktreeRoot, 'worktreeRoot')
    : resolve(dir, '..', '.code-worktrees');
  const gitTimeoutMs = requirePositiveMs(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS, 'gitTimeoutMs');
  const executeTimeoutMs = requirePositiveMs(options.executeTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, 'executeTimeoutMs');
  const checkTimeoutMs = requirePositiveMs(options.checkTimeoutMs, DEFAULT_CHECK_TIMEOUT_MS, 'checkTimeoutMs');
  const now = options.now ?? (() => new Date().toISOString());

  const prepare: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeWorktreeInput(claim.input);
    const git = { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs, signal } as const;
    const authorizedRoot = await resolveAuthorizedRepoRoot(parsed.repoRoot, declaredRoot, allowedRepoRoots);
    const root = await assertGitRepoRoot(authorizedRoot, git);
    const baseSha = await resolveCommit(root, parsed.baseRef, git);
    if (!allowDirtyRepoRoot && !await isWorkTreeClean(root, git)) {
      throw new Error('主仓工作区不干净，拒绝在不受控的基线上创建隔离工作树。');
    }
    const prepared: PrepareOutput = {
      projectId: parsed.projectId,
      worktreeLabel: parsed.worktreeLabel,
      baseRef: parsed.baseRef,
      baseSha,
      repoRoot: root,
      promptSha256: parsed.promptSha256,
      inputSha256: parsed.inputSha256,
      allowedPaths: [...parsed.allowedPaths],
      verifyChecks: [...parsed.verifyChecks],
      cleanupOnVerify: parsed.cleanupOnVerify,
    };
    return prepared as unknown as JsonObject;
  };

  const execute: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeWorktreeInput(claim.input);
    const prepared = requireUpstream<PrepareOutput>(
      prepareOutputSchema,
      claim.upstreams.prepare?.output,
      '隔离编码执行需要与冻结输入一致的 prepare 回执。',
    );
    if (prepared.inputSha256 !== parsed.inputSha256 || prepared.promptSha256 !== parsed.promptSha256) {
      throw new Error('下游执行与 prepare 冻结的输入摘要不一致。');
    }
    const root = await assertGitRepoRoot(prepared.repoRoot, { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs });
    const git = { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs, signal } as const;
    if (!allowDirtyRepoRoot && !await isWorkTreeClean(root, git)) {
      throw new Error('主仓工作区在执行前变得不干净，拒绝继续。');
    }
    if (await resolveCommit(root, prepared.baseRef, git) !== prepared.baseSha) {
      // 允许 baseRef 指向更早的提交，但绝不允许它已漂移到别处影响隔离基线。
      throw new Error('baseRef 已漂移，与 prepare 冻结的 baseSha 不一致。');
    }

    const branch = codeBranchName(prepared.worktreeLabel, prepared.baseSha);
    const worktreePath = join(worktreeRoot, codeWorktreeDirName(prepared.worktreeLabel, claim.taskId));
    await mkdir(worktreeRoot, { recursive: true });

    let created = false;
    const entries = await listWorktrees(root, git);
    const registered = entries.find(entry =>
      comparablePath(resolve(entry.path)) === comparablePath(resolve(worktreePath)));
    if (registered) {
      if (registered.branch !== branch) {
        throw new Error('同名隔离工作树已登记到其它分支，拒绝复用。');
      }
      if (await resolveCommit(worktreePath, 'HEAD', git) !== prepared.baseSha) {
        throw new Error('已存在的隔离工作树不在冻结基线，拒绝复用。');
      }
    } else {
      if (await stat(worktreePath).then(() => true, () => false)) {
        throw new Error('隔离工作树目标目录已存在且未登记，拒绝覆盖。');
      }
      const branchExists = await runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], git)
        .then(sha => sha, () => null);
      if (branchExists !== null) {
        if (branchExists !== prepared.baseSha) {
          throw new Error('同名分支已存在于其它提交，拒绝覆盖已有历史。');
        }
        await runGit(root, ['worktree', 'add', worktreePath, branch], git);
      } else {
        await runGit(root, ['worktree', 'add', '-b', branch, worktreePath, prepared.baseSha], git);
      }
      created = true;
    }
    // 挂载主仓 workspace 依赖入口（junction/symlink），让隔离工作树内的编码与验收均可解析子包依赖。
    await mountWorkspaceNodeModules(root, worktreePath);

    // 只清理一次：清理动作由这里统一负责，内部错误不再重复触发清理。清理自身
    // 失败时把两条原因一并报出，绝不吞掉现场。
    // 若外部会话尚未确认退出（标记了 preserveOnFailure），必须诚实保留隔离工作树现场，
    // 不强行在活进程脚下删除 `.git`（避免 EBUSY 及活进程 git 穿透到主仓）。
    const failAfterCleanup = async (error: unknown): Promise<never> => {
      if (!created || shouldPreserveWorktreeOnError(error)) throw error;
      try {
        await cleanupWorktree(root, worktreeRoot, worktreePath, branch, git);
      } catch (cleanupError) {
        throw new Error(
          `${(error as Error)?.message ?? '隔离执行失败'}；且清理失败：${truncate(String(cleanupError))}`,
        );
      }
      throw error;
    };

    try {
      const executor = options.codeExecutor ?? createHarnessCodeExecutor({
        ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
        ...(options.harnessBinary ? { harnessBinary: options.harnessBinary } : {}),
      });
      const onProgress = createAgentStateReporter(options.contexts, claim.taskId, parsed.projectId);
      await executor({
        worktreePath,
        branch,
        baseSha: prepared.baseSha,
        prompt: parsed.prompt,
        allowedPaths: prepared.allowedPaths,
        harness: parsed.harness,
        model: parsed.model,
        effort: parsed.effort,
        timeoutMs: executeTimeoutMs,
        signal,
        onProgress,
      });
      signal.throwIfAborted();

      // 工作区必须干净：未提交的改动不属于已确认的交付。
      if (!await isWorkTreeClean(worktreePath, git)) {
        throw new Error('隔离执行结束后工作区不干净（存在未提交改动），拒绝交付。');
      }
      const headSha = await resolveCommit(worktreePath, 'HEAD', git);
      if (headSha === prepared.baseSha) {
        throw new Error('隔离执行没有产生有效的新提交，拒绝交付。');
      }
      const ancestor = await runGit(
        worktreePath,
        ['merge-base', '--is-ancestor', prepared.baseSha, headSha],
        git,
      ).then(() => true, () => false);
      if (!ancestor) {
        throw new Error('新提交不是冻结基线的后继，拒绝交付。');
      }
      const changedFiles = await changedFilesBetween(worktreePath, prepared.baseSha, headSha, git);
      if (changedFiles.length === 0) {
        throw new Error('隔离执行没有产生任何文件改动，拒绝交付。');
      }
      if (changedFiles.length > MAX_CHANGED_FILES) {
        throw new Error(`改动文件数超过上限 ${MAX_CHANGED_FILES}，拒绝交付。`);
      }
      assertAllowedChangeSet(changedFiles, prepared.allowedPaths);

      const executed: ExecuteOutput = {
        baseSha: prepared.baseSha,
        headSha,
        branch,
        worktreePath: await realpath(worktreePath).catch(() => worktreePath),
        changedFiles,
        inputSha256: prepared.inputSha256,
      };
      return executed as unknown as JsonObject;
    } catch (error) {
      throw await failAfterCleanup(signal.aborted ? signal.reason : error);
    }
  };

  const verify: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeWorktreeInput(claim.input);
    const prepared = requireUpstream<PrepareOutput>(
      prepareOutputSchema,
      claim.upstreams.prepare?.output,
      '验收需要与冻结输入一致的 prepare 回执。',
    );
    const executed = requireUpstream<ExecuteOutput>(
      executeOutputSchema,
      claim.upstreams.execute?.output,
      '验收需要与 execute 一致的完整执行回执。',
    );
    if (prepared.inputSha256 !== parsed.inputSha256 ||
        executed.inputSha256 !== prepared.inputSha256 ||
        executed.baseSha !== prepared.baseSha) {
      throw new Error('验收输入与冻结的 prepare / execute 回执不一致。');
    }
    const git = { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs, signal } as const;
    // 未通过验收的隔离工作树没有保留价值：失败时统一清理，绝不在主仓留下孤儿
    // 分支或工作树。验收成功则按 cleanupOnVerify 决定保留或清理。
    const cleanupOnVerifyFailure = async (error: unknown): Promise<never> => {
      try {
        await cleanupWorktree(prepared.repoRoot, worktreeRoot, executed.worktreePath, executed.branch, git);
      } catch (cleanupError) {
        throw new Error(
          `${(error as Error)?.message ?? '验收失败'}；且清理失败：${truncate(String(cleanupError))}`,
        );
      }
      throw error;
    };

    try {
      // 重新核对隔离工作树仍处于执行回执声明的提交，避免验收期间被替换。
      const head = await resolveCommit(executed.worktreePath, 'HEAD', git);
      if (head !== executed.headSha) {
        throw new Error('隔离工作树当前提交与执行回执不一致，拒绝验收。');
      }
      if (!await isWorkTreeClean(executed.worktreePath, git)) {
        throw new Error('隔离工作树在验收时不干净，拒绝交付。');
      }
      const changedFiles = await changedFilesBetween(executed.worktreePath, executed.baseSha, executed.headSha, git);
      if (canonicalJson(changedFiles) !== canonicalJson(executed.changedFiles)) {
        throw new Error('验收时的改动清单与执行回执不一致。');
      }
      assertAllowedChangeSet(changedFiles, prepared.allowedPaths);

      // 验收判据的完整性先于一切检查：只有候选里两份工程检查器与冻结基线 blob
      // 完全一致，才允许执行验收脚本。默认检查执行器会用到它们（harness-check
      // 直接跑主仓受控副本，docs-check 跑工作树副本），自定义 checkRunner 也一并
      // 受这条前置条件约束——判据不可信时整轮验收直接 fail-closed。
      if (prepared.verifyChecks.includes('docs-check') || prepared.verifyChecks.includes('harness-check')) {
        await assertVerifierScriptsTrusted({
          baseSha: prepared.baseSha,
          repoRoot: prepared.repoRoot,
          worktreePath: executed.worktreePath,
          ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
          signal,
        });
      }

      await mountWorkspaceNodeModules(prepared.repoRoot, executed.worktreePath);
      const runCheck = options.checkRunner ?? defaultCheckRunner(prepared.repoRoot, checkTimeoutMs);
      const checksPassed: VerifyCheck[] = [];
      for (const check of orderVerifyChecks(prepared.verifyChecks)) {
        await runCheck(check, executed.worktreePath, signal);
        checksPassed.push(check);
      }

      const receipt: JsonObject = {
        schema: CODE_WORKTREE_DELIVERY_SCHEMA,
        projectId: parsed.projectId,
        baseSha: executed.baseSha,
        commitSha: executed.headSha,
        branch: executed.branch,
        worktreePath: executed.worktreePath,
        changedFiles: [...executed.changedFiles],
        checksPassed,
        verifiedAt: now(),
      };
      await mkdir(dir, { recursive: true });
      const artifactId = claim.stepId;
      const outputPath = join(dir, artifactName(artifactId, 'json'));
      await materialize(outputPath, renderDelivery(receipt), signal);
      const sha256 = await fileSha256(outputPath, signal);
      const bytes = (await stat(outputPath)).size;
      if (bytes < 1) throw new Error('验收失败：隔离编码交付产物为空文件。');

      const contexts = options.contexts;
      const context = contexts ? await writeDeliveryContext(contexts, {
        taskId: claim.taskId,
        projectId: parsed.projectId,
        key: 'code_worktree_delivery',
        payload: { ...receipt, artifactId, sha256 },
      }) : null;

      // 交付物落盘成功之后再清理；清理失败必须暴露，不能报告成已交付。
      if (prepared.cleanupOnVerify) {
        await cleanupWorktree(prepared.repoRoot, worktreeRoot, executed.worktreePath, executed.branch, git);
      }

      return {
        artifactId,
        sha256,
        bytes,
        schema: CODE_WORKTREE_DELIVERY_SCHEMA,
        projectId: parsed.projectId,
        baseSha: executed.baseSha,
        commitSha: executed.headSha,
        branch: executed.branch,
        worktreePath: executed.worktreePath,
        changedFiles: [...executed.changedFiles],
        checksPassed,
        worktreeRemoved: prepared.cleanupOnVerify,
        ...(context ? { contextId: context.id, contextVersion: context.version } : {}),
      };
    } catch (error) {
      throw await cleanupOnVerifyFailure(signal.aborted ? signal.reason : error);
    }
  };

  return new Map<string, Capability>([
    ['agent.code-worktree.prepare', prepare],
    ['agent.code-worktree.execute', execute],
    ['agent.code-worktree.verify', verify],
  ]);
}

// ---------------------------------------------------------------------------
// 只读交叉评审工作流
// ---------------------------------------------------------------------------

// 评审 diff 上限：先检查字节数再取文本，超过上限就 fail-closed，绝不截断后
// 假装审完了全部改动。
async function readDiff(repoRoot: string, baseSha: string, targetSha: string, git: GitRunOptions, maxChars: number): Promise<string> {
  const diff = await runGit(
    repoRoot,
    ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--unified=3', `${baseSha}..${targetSha}`],
    git,
  );
  if (diff.length > maxChars) {
    throw new Error(`评审 diff 超过 ${maxChars} 字符上限，拒绝截断评审。`);
  }
  return diff;
}

export function codeReviewCapabilities(options: CodeReviewCapabilityOptions): Map<string, Capability> {
  const dir = requireDirectory(options.artifactDir, 'artifactDir');
  const declaredRoot = requireDirectory(options.repoRoot, 'repoRoot');
  const allowedRepoRoots = normalizeAllowedRepoRoots(declaredRoot, options.allowedRepoRoots);
  const allowDirtyRepoRoot = options.allowDirtyRepoRoot === true;
  const gitTimeoutMs = requirePositiveMs(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS, 'gitTimeoutMs');
  const reviewTimeoutMs = requirePositiveMs(options.reviewTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS, 'reviewTimeoutMs');
  const maxDiffChars = options.maxDiffChars ?? MAX_REVIEW_DIFF_CHARS;
  if (!Number.isSafeInteger(maxDiffChars) || maxDiffChars < 1) {
    throw new Error('maxDiffChars 必须是正整数。');
  }
  const now = options.now ?? (() => new Date().toISOString());

  const prepare: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeReviewInput(claim.input);
    const git = { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs, signal } as const;
    const authorizedRoot = await resolveAuthorizedRepoRoot(parsed.repoRoot, declaredRoot, allowedRepoRoots);
    const root = await assertGitRepoRoot(authorizedRoot, git);
    // 两个端点都必须是当前仓库可达的真实提交；目标必须是基线的后继。
    for (const sha of [parsed.baseSha, parsed.targetCommitSha]) {
      if (await resolveCommit(root, sha, git).then(value => value, () => null) !== sha) {
        throw new Error(`提交 ${sha} 不在当前仓库中，拒绝评审。`);
      }
    }
    const ancestor = await runGit(root, ['merge-base', '--is-ancestor', parsed.baseSha, parsed.targetCommitSha], git)
      .then(() => true, () => false);
    if (!ancestor) {
      throw new Error('baseSha 不是 targetCommitSha 的祖先，评审区间无效。');
    }
    if (!allowDirtyRepoRoot && !await isWorkTreeClean(root, git)) {
      throw new Error('主仓工作区不干净，拒绝在脏状态下进行只读评审。');
    }
    const changedFiles = await changedFilesBetween(root, parsed.baseSha, parsed.targetCommitSha, git);
    if (changedFiles.length === 0) throw new Error('评审区间没有任何改动。');
    if (changedFiles.length > MAX_CHANGED_FILES) {
      throw new Error(`评审区间改动文件数超过上限 ${MAX_CHANGED_FILES}。`);
    }
    const diff = await readDiff(root, parsed.baseSha, parsed.targetCommitSha, git, maxDiffChars);

    const prepared: ReviewPrepareOutput = {
      projectId: parsed.projectId,
      baseSha: parsed.baseSha,
      targetCommitSha: parsed.targetCommitSha,
      repoRoot: root,
      changedFiles,
      diffSha256: sha256Text(diff),
      inputSha256: parsed.inputSha256,
      checklist: [...parsed.checklist],
    };
    return prepared as unknown as JsonObject;
  };

  const review: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeReviewInput(claim.input);
    const prepared = requireUpstream<ReviewPrepareOutput>(
      reviewPrepareOutputSchema,
      claim.upstreams.prepare?.output,
      '评审需要与冻结输入一致的 prepare 回执。',
    );
    if (prepared.inputSha256 !== parsed.inputSha256 ||
        prepared.baseSha !== parsed.baseSha ||
        prepared.targetCommitSha !== parsed.targetCommitSha) {
      throw new Error('评审步骤与 prepare 冻结的区间不一致。');
    }
    const git = { gitBinary: options.gitBinary, timeoutMs: gitTimeoutMs, signal } as const;
    const statusBefore = await workTreeStatus(prepared.repoRoot, git);
    if (!allowDirtyRepoRoot && statusBefore !== '') {
      throw new Error('主仓工作区在评审前变得不干净，拒绝只读评审。');
    }
    const diff = await readDiff(prepared.repoRoot, prepared.baseSha, prepared.targetCommitSha, git, maxDiffChars);
    if (sha256Text(diff) !== prepared.diffSha256) {
      throw new Error('评审区间的 diff 已变化，与 prepare 冻结的摘要不一致。');
    }
    const changedFiles = await changedFilesBetween(prepared.repoRoot, prepared.baseSha, prepared.targetCommitSha, git);
    if (canonicalJson(changedFiles) !== canonicalJson(prepared.changedFiles)) {
      throw new Error('评审区间的改动清单已变化，与 prepare 冻结版本不一致。');
    }
    // 白名单核对：评审既检查白名单内的改动，也把越界改动作为 P0 呈现给调用方。
    const outOfScope = changedFiles.filter(file => !matchesAllowedPaths(file, parsed.allowedPaths));

    const executor = options.reviewExecutor ?? createHarnessReviewExecutor({
      commandTimeoutMs: reviewTimeoutMs,
      ...(options.harnessBinary ? { harnessBinary: options.harnessBinary } : {}),
    });
    const onProgress = createAgentStateReporter(options.contexts, claim.taskId, parsed.projectId);
    const outcome = await executor({
      repoRoot: prepared.repoRoot,
      baseSha: prepared.baseSha,
      targetCommitSha: prepared.targetCommitSha,
      diff,
      changedFiles,
      checklist: prepared.checklist,
      ...(parsed.harness ? { harness: parsed.harness } : {}),
      timeoutMs: reviewTimeoutMs,
      signal,
      onProgress,
    });
    signal.throwIfAborted();
    const validated = assertCodeReviewOutcome(outcome, {
      baseSha: prepared.baseSha,
      targetCommitSha: prepared.targetCommitSha,
    });
    // 评审期间主仓不得产生任何新增脏改动；否则评审证据已经失效。
    const statusAfter = await workTreeStatus(prepared.repoRoot, git);
    if (allowDirtyRepoRoot ? statusAfter !== statusBefore : statusAfter !== '') {
      throw new Error('评审期间主仓产生了脏改动，评审证据失效，拒绝交付。');
    }
    if (outOfScope.length > 0) {
      throw new Error(`评审区间存在越界改动（${outOfScope.slice(0, 5).join(', ')}），拒绝交付。`);
    }

    const reviewOutput: ReviewOutput = {
      outcome: {
        schema: validated.schema,
        targetCommitSha: validated.targetCommitSha,
        baseSha: validated.baseSha,
        readyToMerge: validated.readyToMerge,
        p0Findings: validated.p0Findings.map(finding => ({ file: finding.file, reason: finding.reason })),
        p1Findings: validated.p1Findings.map(finding => ({ file: finding.file, reason: finding.reason })),
        summary: validated.summary,
      },
      outcomeSha256: sha256Text(canonicalJson({
        schema: validated.schema,
        targetCommitSha: validated.targetCommitSha,
        baseSha: validated.baseSha,
        readyToMerge: validated.readyToMerge,
        p0Findings: validated.p0Findings,
        p1Findings: validated.p1Findings,
        summary: validated.summary,
      })),
      reviewRepoClean: true,
    };
    return reviewOutput as unknown as JsonObject;
  };

  const verify: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseCodeReviewInput(claim.input);
    const prepared = requireUpstream<ReviewPrepareOutput>(
      reviewPrepareOutputSchema,
      claim.upstreams.prepare?.output,
      '评审验收需要与冻结输入一致的 prepare 回执。',
    );
    const reviewed = requireUpstream<ReviewOutput>(
      reviewOutputSchema,
      claim.upstreams.review?.output,
      '评审验收需要与 review 一致的完整结论。',
    );
    if (prepared.inputSha256 !== parsed.inputSha256) {
      throw new Error('评审验收输入与 prepare 冻结摘要不一致。');
    }
    const validated = assertCodeReviewOutcome(reviewed.outcome, {
      baseSha: prepared.baseSha,
      targetCommitSha: prepared.targetCommitSha,
    });
    // P0 存在即不可合流，验收层再挡一次，绝不依赖评审器自觉。
    if (validated.p0Findings.length > 0 && validated.readyToMerge) {
      throw new Error('评审结论含 P0 却声明可合流，拒绝验收。');
    }

    const receipt: JsonObject = {
      schema: CODE_REVIEW_DELIVERY_SCHEMA,
      projectId: parsed.projectId,
      baseSha: prepared.baseSha,
      targetCommitSha: prepared.targetCommitSha,
      readyToMerge: validated.readyToMerge,
      p0Count: validated.p0Findings.length,
      p1Count: validated.p1Findings.length,
      findings: {
        p0: validated.p0Findings.map(finding => ({ file: finding.file, reason: finding.reason })),
        p1: validated.p1Findings.map(finding => ({ file: finding.file, reason: finding.reason })),
      },
      changedFiles: [...prepared.changedFiles],
      summary: validated.summary,
      reviewOutcomeSha256: reviewed.outcomeSha256,
      verifiedAt: now(),
    };
    await mkdir(dir, { recursive: true });
    const artifactId = claim.stepId;
    const outputPath = join(dir, artifactName(artifactId, 'json'));
    await materialize(outputPath, renderDelivery(receipt), signal);
    const sha256 = await fileSha256(outputPath, signal);
    const bytes = (await stat(outputPath)).size;
    if (bytes < 1) throw new Error('验收失败：交叉评审交付产物为空文件。');

    const contexts = options.contexts;
    const context = contexts ? await writeDeliveryContext(contexts, {
      taskId: claim.taskId,
      projectId: parsed.projectId,
      key: 'code_review_delivery',
      payload: { ...receipt, artifactId, sha256 },
    }) : null;

    return {
      artifactId,
      sha256,
      bytes,
      schema: CODE_REVIEW_DELIVERY_SCHEMA,
      projectId: parsed.projectId,
      baseSha: prepared.baseSha,
      targetCommitSha: prepared.targetCommitSha,
      readyToMerge: validated.readyToMerge,
      p0Count: validated.p0Findings.length,
      p1Count: validated.p1Findings.length,
      changedFiles: [...prepared.changedFiles],
      ...(context ? { contextId: context.id, contextVersion: context.version } : {}),
    };
  };

  return new Map<string, Capability>([
    ['agent.code-review.prepare', prepare],
    ['agent.code-review.review', review],
    ['agent.code-review.verify', verify],
  ]);
}

// ---------------------------------------------------------------------------
// 受控无冲突合流：要么全部落地，要么回到 expectedBaseSha，绝不留半截脏状态。
// ---------------------------------------------------------------------------

export class CodeMergeConflictError extends Error {
  readonly conflictCommitSha: string;
  readonly rolledBackTo: string;

  constructor(conflictCommitSha: string, rolledBackTo: string, detail?: string) {
    const suffix = detail ? `：${detail}` : '';
    super(`合流在提交 ${conflictCommitSha} 发生冲突，已中止并回滚到 ${rolledBackTo}${suffix}`);
    this.name = 'CodeMergeConflictError';
    this.conflictCommitSha = conflictCommitSha;
    this.rolledBackTo = rolledBackTo;
  }
}

export interface MergeVerifiedCommitsOptions {
  readonly repoRoot: string;
  readonly commits: readonly string[];
  readonly expectedBaseSha: string;
  readonly gitBinary?: string;
  readonly timeoutMs?: number;
}

export interface MergeVerifiedCommitsResult {
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergedCommits: readonly string[];
}

/**
 * 依次 cherry-pick 已验收提交。前置条件（干净工作区、HEAD 正好在 expectedBaseSha）
 * 任一不满足即拒绝；任何一步冲突都会中止 cherry-pick 并把整棵工作树重置回
 * expectedBaseSha，然后抛出 CodeMergeConflictError，绝不留下半截脏状态。
 */
export async function mergeVerifiedCommits(
  options: MergeVerifiedCommitsOptions,
): Promise<MergeVerifiedCommitsResult> {
  if (!Array.isArray(options.commits) || options.commits.length === 0) {
    throw new Error('合流至少需要一个提交。');
  }
  const commits = options.commits.map((sha, index) => requireSha40(sha, `commits[${index}]`));
  // 同一提交重复合流没有意义，而且会在中途制造一个必然失败的 cherry-pick。
  if (new Set(commits).size !== commits.length) {
    throw new Error('commits 不允许包含重复提交。');
  }
  const expectedBaseSha = requireSha40(options.expectedBaseSha, 'expectedBaseSha');
  const timeoutMs = requirePositiveMs(options.timeoutMs, DEFAULT_GIT_TIMEOUT_MS, 'timeoutMs');
  const root = await assertGitRepoRoot(options.repoRoot, { gitBinary: options.gitBinary, timeoutMs });
  const git = { gitBinary: options.gitBinary, timeoutMs } as const;

  const preflight = async (message: string) => {
    if (!await isWorkTreeClean(root, git)) throw new Error(message);
  };
  await preflight('合流前工作区不干净，拒绝合流。');
  if (await resolveCommit(root, 'HEAD', git) !== expectedBaseSha) {
    throw new Error('合流前 HEAD 不在 expectedBaseSha，拒绝合流。');
  }

  const rollback = async (): Promise<void> => {
    await runGit(root, ['cherry-pick', '--abort'], git).catch(() => undefined);
    await runGit(root, ['reset', '--hard', expectedBaseSha], git).catch(() => undefined);
    await runGit(root, ['clean', '-fd'], git).catch(() => undefined);
  };

  const merged: string[] = [];
  for (const sha of commits) {
    try {
      await runGit(root, ['cherry-pick', sha], git);
    } catch (error) {
      const detail = (error as Error)?.message;
      await rollback();
      // 回滚后再确认一次：必须正好回到 expectedBaseSha 且工作区干净。
      const head = await resolveCommit(root, 'HEAD', git).catch(() => null);
      if (head !== expectedBaseSha || !await isWorkTreeClean(root, git).catch(() => false)) {
        throw new Error(`合流冲突后回滚未完成，工作树需要人工介入（期望 ${expectedBaseSha}，实际 ${head ?? '未知'}）。`);
      }
      throw new CodeMergeConflictError(sha, expectedBaseSha, truncate(detail ?? ''));
    }
    // cherry-pick 之后工作区必须保持干净，防止被外部改动污染下一次合流。
    if (!await isWorkTreeClean(root, git)) {
      await rollback();
      throw new Error('某次 cherry-pick 之后工作区变脏，已回滚到 expectedBaseSha。');
    }
    merged.push(sha);
  }

  return {
    baseSha: expectedBaseSha,
    headSha: await resolveCommit(root, 'HEAD', git),
    mergedCommits: merged,
  };
}

