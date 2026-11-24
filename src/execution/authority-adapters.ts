import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  ExternalActionValidationError,
  type ExternalActionAdapter,
  type ExternalActionDomain,
  type ExternalActionMode,
  type ExternalActionRequest,
  type ExternalDispatchResult,
  type ExternalInspectResult,
} from './external-action.ts';

/**
 * Real external authority write adapters (M2 / v11 板块 ③).
 *
 * Both adapters implement the existing ExternalActionAdapter contract and are
 * driven by createGuardedExternalExecutor's four-step ledger state machine,
 * which this module never touches. Their single job is to describe honestly what
 * happened to the external system: they never retry, never settle on a guess,
 * and never report succeeded without an authoritative receipt.
 */

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
/** Floor for the construction-time bare-repository probe (spawning git is not free on Windows). */
const CONSTRUCTION_GIT_TIMEOUT_MS = 2_000;
/**
 * Floor for the read-only reconciliation read. inspect() must be able to finish
 * even when the caller's per-operation budget is tiny: otherwise an operation
 * that timed out could never converge through reconcile.
 */
const RECONCILE_GIT_TIMEOUT_MS = 5_000;
const MIN_WEBHOOK_SECRET_LENGTH = 16;
const MAX_REASON_LENGTH = 1800;
const MAX_GIT_OUTPUT = 64 * 1024;

/** payload.artifactSha256: 64 lowercase hex. */
const ARTIFACT_SHA256 = /^[0-9a-f]{64}$/;
/** Full object id: 40 hex (SHA-1 repos) or 64 hex (SHA-256 repos). */
const COMMIT_ISH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** refs/<segment>(/<segment>)*; every segment must start with a non-dot, non-dash character. */
const REF_PREFIX = /^refs\/[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
/** Leaf identifier: one path segment, no separators, no traversal. */
const LEAF_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

const DEFAULT_REMOTE_REF_PREFIX = 'refs/aap/ops';

export const DEFAULT_GIT_AUTHORITY_ACTIONS = ['git.push-ref', 'git.tag'] as const;
export const DEFAULT_WEBHOOK_AUTHORITY_ACTIONS = [
  'webhook.publish',
  'webhook.notify',
] as const;

/**
 * Domain split lives in the action whitelist, not in the domain union:
 * ExternalActionDomain stays untouched, the Git adapter declares `generic` and
 * the Webhook adapter declares `webhook`, and `action` (git.* / webhook.*) is the
 * hard discriminator the executor and validate() both enforce.
 */
export const GIT_AUTHORITY_DOMAIN: ExternalActionDomain = 'generic';

export interface GitAuthorityAdapterOptions {
  readonly bareRepoPath: string;
  /**
   * Ref namespace every write is fenced into. It must be a full `refs/...`
   * prefix; the external request id becomes its leaf, so the adapter can never
   * move an existing branch or a caller-chosen foreign ref.
   */
  readonly remoteRefPrefix?: string;
  readonly mode?: ExternalActionMode;
  readonly gitPath?: string;
  readonly timeoutMs?: number;
  /** Extra actions on top of the built-in git whitelist. */
  readonly allowedActions?: readonly string[];
}

export interface WebhookAuthorityAdapterOptions {
  readonly endpoint: string;
  readonly secret: string;
  readonly mode?: ExternalActionMode;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** Extra actions on top of the built-in webhook whitelist. */
  readonly allowedActions?: readonly string[];
}

export interface ResolvedGitAuthorityAdapter {
  /** Canonical absolute path of the bare repository that passed construction checks. */
  readonly bareRepoPath: string;
  readonly remoteRefPrefix: string;
  readonly gitPath: string;
  readonly timeoutMs: number;
}

export interface ResolvedWebhookAuthorityAdapter {
  /** Normalized endpoint without a trailing slash. */
  readonly endpoint: string;
  readonly timeoutMs: number;
}

// ---------------------------------------------------------------------------
// Shared helpers
//
// external-action.ts is frozen for this wave, so the base-request rules the ACP
// adapter enforces are mirrored here with identical messages. Any divergence
// would let one adapter accept what another rejects under the same executor.
// ---------------------------------------------------------------------------

function truncateReason(reason: string): string {
  if (reason.length <= MAX_REASON_LENGTH) return reason;
  return `${reason.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return truncateReason(error.message.trim());
  }
  return fallback;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ExternalActionValidationError(`${label}必须为非空字符串。`);
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertBaseRequest(request: ExternalActionRequest): void {
  nonEmptyString(request.key, '幂等键 key');
  nonEmptyString(request.externalRequestId, '外部请求 externalRequestId');
  nonEmptyString(request.authorizationId, '授权 authorizationId');
  nonEmptyString(request.subject, '主体 subject');
  nonEmptyString(request.taskId, '任务 taskId');
  nonEmptyString(request.scope, '范围 scope');
  nonEmptyString(request.budgetAccount, '预算账户 budgetAccount');
  if (
    typeof request.amountMinor !== 'number' ||
    !Number.isSafeInteger(request.amountMinor) ||
    request.amountMinor < 1
  ) {
    throw new ExternalActionValidationError('金额 amountMinor 必须为正安全整数。');
  }
  if (!isPlainRecord(request.payload)) {
    throw new ExternalActionValidationError('请求 payload 必须为对象。');
  }
}

function resolveMode(mode: ExternalActionMode | undefined, label: string): ExternalActionMode {
  const resolved = mode ?? 'dry-run';
  if (resolved !== 'dry-run' && resolved !== 'live') {
    throw new ExternalActionValidationError(`${label}不支持的外部动作模式：${String(mode)}`);
  }
  return resolved;
}

function resolveTimeout(timeoutMs: number | undefined, fallback: number): number {
  if (timeoutMs === undefined) return fallback;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ExternalActionValidationError('timeoutMs 必须为正数。');
  }
  return timeoutMs;
}

function resolveAllowedActions(
  extras: readonly string[] | undefined,
  base: readonly string[],
  label: string,
): Set<string> {
  const actions = new Set<string>(base);
  for (const action of extras ?? []) {
    if (typeof action !== 'string' || action.trim().length === 0) {
      throw new ExternalActionValidationError(`${label}动作白名单 allowedActions 含非法条目。`);
    }
    actions.add(action);
  }
  return actions;
}

function parseSettledMinor(value: unknown): { valid: boolean; amount?: number } {
  if (value === undefined || value === null) return { valid: true };
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { valid: true, amount: value };
  }
  return { valid: false };
}

/**
 * Deterministic dry-run receipt derived from the request identity, so repeated
 * dry-runs cannot look like additional authoritative writes.
 */
function dryRunReceipt(
  domain: string,
  externalRequestId: string,
  request: ExternalActionRequest,
): string {
  const canonical = JSON.stringify([
    request.key,
    externalRequestId,
    request.action,
    request.scope,
    request.amountMinor,
  ]);
  const digest = createHmac('sha256', `${domain}:dry-run-v1`).update(canonical).digest('hex');
  return `${domain}:dryrun:${digest.slice(0, 16)}`;
}

/**
 * Compare the request domain with the adapter's own domain. Kept as a helper so
 * the check reads the same in both adapters and never widens the domain union.
 */
function hasDomain(request: ExternalActionRequest, expected: ExternalActionDomain): boolean {
  return request.domain === expected;
}

// ---------------------------------------------------------------------------
// git subprocess boundary
// ---------------------------------------------------------------------------

interface GitExecOptions {
  readonly gitPath: string;
  readonly cwd: string;
  readonly gitDir: string;
  readonly timeoutMs: number;
}

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** 'timeout' | 'spawn' mean "we do not know whether git ran"; 'exit' means it ran and refused. */
  readonly cause?: 'timeout' | 'spawn' | 'exit';
  readonly failure?: string;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Never block on a credential prompt; the bare repo path needs no auth.
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    // Read-only probes must not take optional locks.
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

/**
 * Run git with an explicit program path and an argv array.
 *
 * shell is disabled, cwd and --git-dir are pinned, a hard timeout is set and the
 * console window is suppressed. No caller-supplied value ever reaches a shell.
 */
function runGit(options: GitExecOptions, args: readonly string[]): Promise<GitExecResult> {
  return new Promise<GitExecResult>(settlePromise => {
    let settled = false;
    const settle = (result: GitExecResult): void => {
      if (settled) return;
      settled = true;
      settlePromise(result);
    };
    // AbortSignal.timeout is the authoritative deadline: it kills the child even
    // if spawn itself is stalled and surfaces as an abort error, not as an
    // ambiguous exit code.
    const signal = AbortSignal.timeout(options.timeoutMs);
    const finish = (error: Error | null, stdout: unknown, stderr: unknown): void => {
      const out = typeof stdout === 'string' ? stdout : '';
      const err = typeof stderr === 'string' ? stderr : '';
      if (!error) {
        settle({ ok: true, stdout: out, stderr: err });
        return;
      }
      if (signal.aborted) {
        settle({
          ok: false,
          stdout: out,
          stderr: err,
          cause: 'timeout',
          failure: `git 子进程在 ${options.timeoutMs}ms 内未完成，已强制终止。`,
        });
        return;
      }
      const code = (error as { code?: unknown }).code;
      // Node reports spawn failures as an errno string code (ENOENT, EACCES…).
      if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
        settle({
          ok: false,
          stdout: out,
          stderr: err,
          cause: 'spawn',
          failure: truncateReason(`git 子进程无法启动（${code}）：${error.message}`),
        });
        return;
      }
      settle({
        ok: false,
        stdout: out,
        stderr: err,
        cause: 'exit',
        failure: truncateReason(`git ${args.join(' ')} 退出码非零：${err.trim() || error.message || '无输出'}`),
      });
    };
    try {
      const child = execFile(
        options.gitPath,
        [`--git-dir=${options.gitDir}`, ...args],
        {
          cwd: options.cwd,
          shell: false,
          windowsHide: true,
          signal,
          killSignal: 'SIGKILL',
          encoding: 'utf8',
          maxBuffer: MAX_GIT_OUTPUT,
          env: gitEnv(),
        },
        (error, stdout, stderr) => finish(error, stdout, stderr),
      );
      child.on('error', error => {
        if (signal.aborted) {
          settle({
            ok: false,
            stdout: '',
            stderr: '',
            cause: 'timeout',
            failure: `git 子进程在 ${options.timeoutMs}ms 内未完成，已强制终止。`,
          });
          return;
        }
        settle({
          ok: false,
          stdout: '',
          stderr: '',
          cause: 'spawn',
          failure: truncateReason(`git 子进程无法启动：${error.message}`),
        });
      });
    } catch (error) {
      settle({
        ok: false,
        stdout: '',
        stderr: '',
        cause: 'spawn',
        failure: errorMessage(error, 'git 子进程启动异常。'),
      });
    }
  });
}

/**
 * Case- and separator-insensitive path identity. Windows reports realpath with an
 * upper-case drive letter, and both separators are legal, so a byte comparison
 * would reject perfectly valid paths. This normalises only those two aspects; it
 * still catches a real symlink/redirect because realpath resolves it to a
 * genuinely different path.
 */
function samePath(left: string, right: string): boolean {
  const normalize = (value: string): string => resolve(value).replaceAll('\\', '/');
  if (process.platform === 'win32') {
    return normalize(left).toLowerCase() === normalize(right).toLowerCase();
  }
  return normalize(left) === normalize(right);
}

/**
 * 逐段解析绝对路径：只跟随**由 root 持有的操作系统别名**，拒绝任何其它符号链接
 * 组件，返回按该规则得到的期望规范路径（调用方再与 `realpath` 比对）。
 *
 * 为什么不能一律拒绝符号链接：macOS 的 `/var` → `/private/var`、`/tmp` →
 * `/private/tmp`（以及 Linux 容器的 `/var/run` → `/run`）都是 root 持有的系统别名，
 * `os.tmpdir()` 与 `mkdtemp()` 默认就落在 `/var/folders/...` 下。一律拒绝等于让
 * 「绝对路径 + 无重定向」这条守卫在 macOS 上永远不可满足，测试与真实调用都会被
 * 误判成攻击。这些别名普通用户不可改写，不构成重定向风险；用户自己创建的符号
 * 链接（家目录、工作区里的软链）仍然一律拒绝，`samePath(canonical, expected)`
 * 还会继续挡住大小写重定向与 bind mount。
 */
async function resolveWithoutUserSymlinks(absolute: string): Promise<string> {
  const drivePrefix = absolute.match(/^[A-Za-z]:[\\/]?/);
  const parts = absolute.split(/[\\/]+/).filter(segment => segment.length > 0);
  let current = drivePrefix ? drivePrefix[0] : '/';
  for (let index = drivePrefix ? 1 : 0; index < parts.length; index += 1) {
    current = join(current, parts[index] as string);
    let component;
    try {
      component = await lstat(current);
    } catch {
      return current; // Missing tail: the caller's own existence check reports it.
    }
    if (!component.isSymbolicLink()) continue;
    // Windows 没有等价的可信别名语义（junction 由普通用户创建），保持一律拒绝。
    if (process.platform === 'win32' || component.uid !== 0) {
      throw new ExternalActionValidationError(
        `bareRepoPath 路径中存在符号链接组件：${current}`,
      );
    }
    try {
      current = await realpath(current);
    } catch {
      throw new ExternalActionValidationError(
        `bareRepoPath 路径中的系统别名无法解析：${current}`,
      );
    }
  }
  return current;
}

/**
 * Resolve and harden bareRepoPath.
 *
 * Accepts only an absolute path with no `..` segment, no symlink on any existing
 * component (lexical pre-check, per-component lstat, then realpath identity), that
 * is a directory holding HEAD, objects/ and refs/, and that git itself reports
 * as a bare repository.
 */
async function resolveBareRepoPath(input: unknown, gitPath: string, timeoutMs: number): Promise<string> {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new ExternalActionValidationError('bareRepoPath 必须为非空字符串。');
  }
  const raw = input.trim();
  if (raw.includes('\0')) {
    throw new ExternalActionValidationError('bareRepoPath 含非法字符。');
  }
  if (!isAbsolute(raw)) {
    throw new ExternalActionValidationError(`bareRepoPath 必须是绝对路径，收到：${raw}`);
  }
  if (raw.split(/[\\/]+/).some(segment => segment === '..')) {
    throw new ExternalActionValidationError(`bareRepoPath 禁止包含 .. 路径段：${raw}`);
  }

  const absolute = resolve(raw);

  let info;
  try {
    info = await lstat(absolute);
  } catch {
    throw new ExternalActionValidationError(`bareRepoPath 不存在：${absolute}`);
  }
  if (info.isSymbolicLink()) {
    throw new ExternalActionValidationError(`bareRepoPath 不能是符号链接：${absolute}`);
  }
  if (!info.isDirectory()) {
    throw new ExternalActionValidationError(`bareRepoPath 必须指向目录：${absolute}`);
  }

  const expected = await resolveWithoutUserSymlinks(absolute);

  let canonical: string;
  try {
    canonical = await realpath(absolute);
  } catch {
    throw new ExternalActionValidationError(`bareRepoPath 无法解析真实路径：${absolute}`);
  }
  if (!samePath(canonical, expected)) {
    throw new ExternalActionValidationError(
      `bareRepoPath 经过符号链接或路径重定向，真实路径为 ${canonical}。`,
    );
  }

  for (const marker of ['HEAD', join('objects'), join('refs')]) {
    const target = join(canonical, marker);
    let markerInfo;
    try {
      markerInfo = await lstat(target);
    } catch {
      throw new ExternalActionValidationError(
        `bareRepoPath 不是裸仓：缺少 ${marker}（${canonical}）。`,
      );
    }
    if (markerInfo.isSymbolicLink()) {
      throw new ExternalActionValidationError(
        `bareRepoPath 的 ${marker} 不能是符号链接：${canonical}。`,
      );
    }
  }

  const probe = await runGit(
    { gitPath, cwd: canonical, gitDir: canonical, timeoutMs },
    ['rev-parse', '--is-bare-repository'],
  );
  if (!probe.ok || probe.stdout.trim() !== 'true') {
    throw new ExternalActionValidationError(
      `bareRepoPath 不是裸仓（git rev-parse --is-bare-repository 未返回 true）：${
        probe.failure ?? probe.stdout.trim()
      }`,
    );
  }

  return canonical;
}

interface GitRefTarget {
  /** The ref written by update-ref and read back by inspect. */
  readonly ref: string;
  readonly commitIsh: string;
  readonly kind: 'push-ref' | 'tag';
}

/**
 * Resolve the single controlled ref write for one request.
 *
 * git.push-ref writes `<remoteRefPrefix>/<externalRequestId>` (or a caller-named
 * ref inside that same prefix); git.tag writes `refs/tags/<tag name>`, which is a
 * separate namespace git itself fences to tag objects. Both only ever point the
 * ref at an object the caller named explicitly, and payload.artifactSha256 /
 * payload.sourceRef are validated here, so validate() and dispatch() both
 * re-check them from the caller's raw payload instead of trusting an earlier pass.
 */
function resolveGitRefTarget(
  request: ExternalActionRequest,
  remoteRefPrefix: string,
): GitRefTarget {
  const action = request.action;
  if (action !== 'git.push-ref' && action !== 'git.tag') {
    throw new ExternalActionValidationError(`Git 适配器尚未实现动作：${action}`);
  }

  const externalRequestId = nonEmptyString(
    request.externalRequestId,
    '外部请求 externalRequestId',
  ).trim();
  if (!LEAF_ID.test(externalRequestId)) {
    throw new ExternalActionValidationError(
      `外部请求 externalRequestId 只能包含字母、数字、下划线、点和连字符，且不能以点或连字符开头：${externalRequestId}`,
    );
  }

  const artifactSha256 = nonEmptyString(
    request.payload.artifactSha256,
    'payload.artifactSha256',
  ).trim();
  if (!ARTIFACT_SHA256.test(artifactSha256)) {
    throw new ExternalActionValidationError(
      'payload.artifactSha256 必须是 64 位小写十六进制 SHA-256。',
    );
  }

  nonEmptyString(request.payload.sourceRef, 'payload.sourceRef');

  const commitIsh = nonEmptyString(request.payload.commitIsh, 'payload.commitIsh').trim();
  if (!COMMIT_ISH.test(commitIsh)) {
    throw new ExternalActionValidationError(
      'payload.commitIsh 必须是 40 位或 64 位小写十六进制完整对象 id。',
    );
  }

  if (action === 'git.tag') {
    // Tag names are their own namespace: a tag can never collide with a branch
    // and git rejects a name that is not a valid tag itself.
    const tagName =
      typeof request.payload.tagName === 'string' && request.payload.tagName.trim().length > 0
        ? request.payload.tagName.trim()
        : externalRequestId;
    if (!LEAF_ID.test(tagName) || tagName.toLowerCase().startsWith('refs')) {
      throw new ExternalActionValidationError(`标签名不合法：${tagName}`);
    }
    return { ref: `refs/tags/${tagName}`, commitIsh, kind: 'tag' };
  }

  const defaultRef = `${remoteRefPrefix}/${externalRequestId}`;
  const requestedRef =
    typeof request.payload.targetRef === 'string' && request.payload.targetRef.trim().length > 0
      ? request.payload.targetRef.trim()
      : defaultRef;
  if (!REF_PREFIX.test(requestedRef)) {
    throw new ExternalActionValidationError(`写入引用名不合法：${requestedRef}`);
  }
  if (!requestedRef.startsWith(`${remoteRefPrefix}/`)) {
    throw new ExternalActionValidationError(
      `写入引用必须以 ${remoteRefPrefix}/ 开头：${requestedRef}`,
    );
  }

  return { ref: requestedRef, commitIsh, kind: 'push-ref' };
}

type RefReadOutcome =
  | { readonly kind: 'absent' }
  | { readonly kind: 'commit'; readonly commit: string }
  | { readonly kind: 'not-commit' }
  | { readonly kind: 'error'; readonly reason: string };

/**
 * Read-only ref lookup through rev-parse --verify --quiet '<ref>^{commit}'.
 *
 * exit 0        -> commit id (annotated tags peel to their commit)
 * exit 1, silent-> ref does not exist
 * exit 1, noisy -> ref exists but is not a commit (blob/tree)
 * anything else -> infrastructure failure
 *
 * Never writes.
 */
async function readRefCommit(options: GitExecOptions, ref: string): Promise<RefReadOutcome> {
  const result = await runGit(options, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (result.ok) {
    const commit = result.stdout.trim();
    if (!COMMIT_ISH.test(commit)) {
      return {
        kind: 'error',
        reason: `git rev-parse 回读 ${ref} 的结果不是完整对象 id：${commit.slice(0, 80)}`,
      };
    }
    return { kind: 'commit', commit };
  }
  if (result.cause === 'exit') {
    const hasOutput = result.stdout.trim().length > 0 || result.stderr.trim().length > 0;
    if (!hasOutput) return { kind: 'absent' };
    return { kind: 'not-commit' };
  }
  return { kind: 'error', reason: result.failure ?? `读取 ${ref} 失败，结果未知。` };
}

// ---------------------------------------------------------------------------
// Git authority adapter
// ---------------------------------------------------------------------------

/**
 * Controlled adapter for authoritative Git writes into a local bare repository.
 *
 * Default is dry-run with zero disk writes. Live mode writes exactly one ref per
 * external request id inside remoteRefPrefix; inspect only ever reads and never
 * writes. Any ambiguity (timeout, spawn failure, unreadable ref after a reported
 * success) is surfaced as unknown so the executor reconciles instead of resending.
 */
export async function createGitAuthorityAdapter(
  options: GitAuthorityAdapterOptions,
): Promise<ExternalActionAdapter & ResolvedGitAuthorityAdapter> {
  const mode = resolveMode(options.mode, 'Git');
  const timeoutMs = resolveTimeout(options.timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
  const allowedActionSet = resolveAllowedActions(
    options.allowedActions,
    DEFAULT_GIT_AUTHORITY_ACTIONS,
    'Git',
  );

  const remoteRefPrefix =
    typeof options.remoteRefPrefix === 'string' && options.remoteRefPrefix.trim().length > 0
      ? options.remoteRefPrefix.trim().replace(/\/+$/, '')
      : DEFAULT_REMOTE_REF_PREFIX;
  if (!REF_PREFIX.test(remoteRefPrefix)) {
    throw new ExternalActionValidationError(
      `remoteRefPrefix 必须是合法 refs/ 前缀：${remoteRefPrefix}`,
    );
  }

  // fail-closed：AAP_RSI_GIT 一旦被显式设置就代表「必须走这个受控 git」。设成空串或
  // 相对路径（例如误写成 "git"）时绝不静默回落 PATH 中的 git——那会绕过受控包装器，
  // 直接在这里拒绝，让配置错误在构造期暴露而不是在真实写入时才发现。
  const rawEnvGit = process.env.AAP_RSI_GIT;
  const envGitValue = typeof rawEnvGit === 'string' ? rawEnvGit.trim() : '';
  if (envGitValue.length > 0 && !isAbsolute(envGitValue)) {
    throw new ExternalActionValidationError(
      `AAP_RSI_GIT 必须是绝对值路径（当前为 ${envGitValue}）；留空才使用 PATH 中的 git。`,
    );
  }
  const envGit = envGitValue.length > 0 ? envGitValue : undefined;
  const winDefaultGit =
    process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\cmd\\git.exe')
      ? 'C:\\Program Files\\Git\\cmd\\git.exe'
      : undefined;
  const gitPath =
    typeof options.gitPath === 'string' && options.gitPath.trim().length > 0
      ? options.gitPath.trim()
      : envGit ?? winDefaultGit ?? 'git';
  if (gitPath.includes('\0')) {
    throw new ExternalActionValidationError('gitPath 含非法字符。');
  }
  if (gitPath !== 'git' && !isAbsolute(gitPath)) {
    throw new ExternalActionValidationError(
      `gitPath 必须是绝对路径或省略以使用 PATH 中的 git：${gitPath}`,
    );
  }

  const bareRepoPath = await resolveBareRepoPath(
    options.bareRepoPath,
    gitPath,
    // Construction is a local, bounded pre-check: it must succeed before any
    // reservation exists, so it gets a minimum viable budget rather than the
    // caller's (possibly tiny) per-operation timeoutMs.
    Math.max(timeoutMs, CONSTRUCTION_GIT_TIMEOUT_MS),
  );
  const execOptions: GitExecOptions = { gitPath, cwd: bareRepoPath, gitDir: bareRepoPath, timeoutMs };
  // Read-only reconciliation never writes and must always be able to finish, so
  // it is not bounded by a per-operation budget that was too small for the write.
  const readOptions: GitExecOptions = {
    ...execOptions,
    timeoutMs: Math.max(timeoutMs, RECONCILE_GIT_TIMEOUT_MS),
  };

  function validate(request: ExternalActionRequest): void {
    if (!hasDomain(request, GIT_AUTHORITY_DOMAIN)) {
      throw new ExternalActionValidationError(
        `Git 适配器仅受理 domain='${GIT_AUTHORITY_DOMAIN}' 的请求，实际收到：${request.domain}`,
      );
    }
    if (!allowedActionSet.has(request.action)) {
      throw new ExternalActionValidationError(
        `动作 ${request.action} 不在受控 Git 白名单内。`,
      );
    }
    assertBaseRequest(request);
    resolveGitRefTarget(request, remoteRefPrefix);
  }

  async function dispatch(request: ExternalActionRequest): Promise<ExternalDispatchResult> {
    // Independent re-validation of the caller-supplied artifactSha256 / sourceRef
    // / commitIsh inside dispatch; validate() is not treated as a guarantee.
    validate(request);
    const target = resolveGitRefTarget(request, remoteRefPrefix);

    if (mode === 'dry-run') {
      // A git write has no monetary authority, so a dry-run simulates the full
      // authorized amount like the ACP sandbox does; nothing is written to disk.
      return {
        status: 'succeeded',
        receiptId: dryRunReceipt('git', request.externalRequestId, request),
        settledMinor: request.amountMinor,
        reason: 'Git dry-run 沙箱模拟写引用完成，未对裸仓做任何写入。',
        raw: {
          mode: 'dry-run',
          action: request.action,
          ref: target.ref,
          artifactSha256: request.payload.artifactSha256,
        },
      };
    }

    const before = await readRefCommit(execOptions, target.ref);
    if (before.kind === 'error') {
      return { status: 'unknown', reason: before.reason };
    }
    if (before.kind === 'commit') {
      if (before.commit === target.commitIsh) {
        // Already at the requested object: an idempotent replay, still a
        // genuine authoritative receipt (the ref really points there).
        return {
          status: 'succeeded',
          receiptId: before.commit,
          settledMinor: request.amountMinor,
          reason: '引用已指向目标对象，未重复写入。',
          raw: { ref: target.ref, commit: before.commit, idempotent: true },
        };
      }
      return {
        status: 'failed',
        receiptId: `git-ref-mismatch:${before.commit}`,
        settledMinor: 0,
        reason: `引用 ${target.ref} 已指向 ${before.commit}，与请求的 ${target.commitIsh} 不一致，拒绝覆盖。`,
        raw: { ref: target.ref, current: before.commit, requested: target.commitIsh },
      };
    }
    if (before.kind === 'not-commit') {
      return {
        status: 'failed',
        receiptId: `git-ref-mismatch:${target.ref}`,
        settledMinor: 0,
        reason: `引用 ${target.ref} 已存在且不是提交对象，拒绝覆盖。`,
        raw: { ref: target.ref },
      };
    }

    // A tag is created with `git tag <name> <commit>`; a controlled ref goes
    // through update-ref. Both get the same before/after read-back treatment.
    const write = await runGit(
      execOptions,
      target.kind === 'tag'
        ? ['tag', target.ref.slice('refs/tags/'.length), target.commitIsh]
        : ['update-ref', target.ref, target.commitIsh],
    );
    if (!write.ok) {
      if (write.cause === 'exit') {
        // git ran and refused: no ref was written, so this is a definite failure.
        return {
          status: 'failed',
          receiptId: `git-refused:${target.ref}`,
          settledMinor: 0,
          reason: write.failure ?? `git 拒绝写入引用 ${target.ref}。`,
          raw: { ref: target.ref, stderr: write.stderr.slice(0, 400) },
        };
      }
      // Timeout or spawn failure: the write may or may not have landed.
      return {
        status: 'unknown',
        reason: `${write.failure ?? 'git 写入结果未知。'} 保留现场，引用 ${target.ref} 以只读对账收敛。`,
        raw: { ref: target.ref },
      };
    }

    const after = await readRefCommit(execOptions, target.ref);
    if (after.kind === 'error') {
      return { status: 'unknown', reason: after.reason, raw: { ref: target.ref } };
    }
    if (after.kind !== 'commit') {
      return {
        status: 'unknown',
        reason: `git 写入已返回但引用 ${target.ref} 回读不到提交，保留现场待对账。`,
        raw: { ref: target.ref },
      };
    }
    if (after.commit !== target.commitIsh) {
      return {
        status: 'unknown',
        reason: `git 写入后回读 ${after.commit} 与请求的 ${target.commitIsh} 不一致，保留现场待对账。`,
        raw: { ref: target.ref, commit: after.commit },
      };
    }
    return {
      status: 'succeeded',
      receiptId: after.commit,
      settledMinor: request.amountMinor,
      raw: { ref: target.ref, commit: after.commit },
    };
  }

  async function inspect(
    externalRequestId: string,
    request: ExternalActionRequest,
  ): Promise<ExternalInspectResult> {
    // inspect's externalRequestId is the authoritative ledger-bound id.
    validate(request);
    const boundId = nonEmptyString(externalRequestId, '外部请求 externalRequestId').trim();
    if (boundId !== request.externalRequestId.trim()) {
      throw new ExternalActionValidationError(
        '对账使用的外部请求 id 必须与账本记录的派发 id 一致。',
      );
    }
    const target = resolveGitRefTarget(request, remoteRefPrefix);

    if (mode === 'dry-run') {
      return {
        status: 'succeeded',
        receiptId: dryRunReceipt('git', externalRequestId, request),
        settledMinor: request.amountMinor,
        reason: 'Git dry-run 沙箱模拟对账完成，未读取裸仓。',
      };
    }

    const read = await readRefCommit(readOptions, target.ref);
    if (read.kind === 'error') {
      return { status: 'unknown', reason: read.reason };
    }
    if (read.kind === 'absent' || read.kind === 'not-commit') {
      return {
        status: 'pending',
        reason: `引用 ${target.ref} 尚无提交对象，等待权威回执。`,
      };
    }
    if (read.commit !== target.commitIsh) {
      return {
        status: 'unknown',
        reason: `对账回读引用 ${target.ref} 指向 ${read.commit}，与请求目标 ${target.commitIsh} 不一致，禁止按成功结算。`,
      };
    }
    return {
      status: 'succeeded',
      receiptId: read.commit,
      settledMinor: request.amountMinor,
    };
  }

  const adapter: ExternalActionAdapter & ResolvedGitAuthorityAdapter = {
    id: `git-authority:${mode}`,
    domain: GIT_AUTHORITY_DOMAIN,
    mode,
    bareRepoPath,
    remoteRefPrefix,
    gitPath,
    timeoutMs,
    validate,
    dispatch,
    inspect,
  };
  return adapter;
}

// ---------------------------------------------------------------------------
// Webhook authority adapter
// ---------------------------------------------------------------------------

function normalizeWebhookEndpoint(input: unknown): string {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new ExternalActionValidationError('Webhook endpoint 必须为非空字符串。');
  }
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new ExternalActionValidationError(`Webhook endpoint 不是合法 URL：${input}`);
  }
  if (parsed.username || parsed.password) {
    throw new ExternalActionValidationError('Webhook endpoint 禁止内嵌用户名或密码。');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ExternalActionValidationError(
      'Webhook endpoint 仅允许 https:// 或本机回环 http://127.0.0.1。',
    );
  }
  if (parsed.protocol === 'http:') {
    // Loopback only, and only the literal 127.0.0.1 spelling: no `localhost`
    // (hosts file), no wildcard 0.0.0.0 and no LAN address.
    if (parsed.hostname !== '127.0.0.1') {
      throw new ExternalActionValidationError(
        `Webhook endpoint 的 http:// 仅允许 127.0.0.1 回环地址，收到主机：${parsed.hostname}`,
      );
    }
  } else if (parsed.hostname.length === 0) {
    throw new ExternalActionValidationError('Webhook endpoint 缺少主机名。');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function resolveWebhookSecret(secret: unknown): string {
  if (typeof secret !== 'string') {
    throw new ExternalActionValidationError('Webhook secret 必须为字符串。');
  }
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw new ExternalActionValidationError(
      `Webhook secret 长度至少 ${MIN_WEBHOOK_SECRET_LENGTH} 个字符。`,
    );
  }
  return secret;
}

/** HMAC-SHA256 over the exact UTF-8 body bytes, hex encoded. */
function signBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

async function responseText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim().slice(0, 400);
  } catch {
    return '';
  }
}

/**
 * Controlled adapter for a generic authoritative webhook.
 *
 * Default is dry-run with zero network I/O. Live mode signs the exact body bytes
 * and reports succeeded only for a 2xx answering with a non-empty JSON receiptId;
 * 409/422 are the only statuses treated as a definite rejection (failed). Every
 * other ambiguous outcome is unknown so the executor reconciles read-only instead
 * of retrying.
 */
export function createWebhookAuthorityAdapter(
  options: WebhookAuthorityAdapterOptions,
): ExternalActionAdapter & ResolvedWebhookAuthorityAdapter {
  const mode = resolveMode(options.mode, 'Webhook');
  const endpoint = normalizeWebhookEndpoint(options.endpoint);
  const secret = resolveWebhookSecret(options.secret);
  const timeoutMs = resolveTimeout(options.timeoutMs, DEFAULT_WEBHOOK_TIMEOUT_MS);
  const allowedActionSet = resolveAllowedActions(
    options.allowedActions,
    DEFAULT_WEBHOOK_AUTHORITY_ACTIONS,
    'Webhook',
  );
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (mode === 'live' && typeof fetchFn !== 'function') {
    throw new ExternalActionValidationError('Webhook live 模式缺少可用的 fetch 实现。');
  }
  const timeoutSignal = () => AbortSignal.timeout(timeoutMs);

  function validate(request: ExternalActionRequest): void {
    if (request.domain !== 'webhook') {
      throw new ExternalActionValidationError(
        `Webhook 适配器仅受理 domain='webhook' 的请求，实际收到：${request.domain}`,
      );
    }
    if (!allowedActionSet.has(request.action)) {
      throw new ExternalActionValidationError(
        `动作 ${request.action} 不在受控 Webhook 白名单内。`,
      );
    }
    assertBaseRequest(request);
  }

  function buildBody(request: ExternalActionRequest): string {
    return JSON.stringify({
      key: request.key,
      externalRequestId: request.externalRequestId,
      authorizationId: request.authorizationId,
      subject: request.subject,
      taskId: request.taskId,
      domain: request.domain,
      action: request.action,
      scope: request.scope,
      budgetAccount: request.budgetAccount,
      amountMinor: request.amountMinor,
      ...(request.approvalId ? { approvalId: request.approvalId } : {}),
      payload: request.payload,
    });
  }

  function dispatchHeaders(request: ExternalActionRequest, signature: string): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'Idempotency-Key': request.externalRequestId,
      'X-Operation-Key': request.key,
      'X-AAP-Signature': signature,
    };
    if (request.approvalId) headers['X-Approval-Id'] = request.approvalId;
    return headers;
  }

  async function dispatch(request: ExternalActionRequest): Promise<ExternalDispatchResult> {
    validate(request);

    if (mode === 'dry-run') {
      return {
        status: 'succeeded',
        receiptId: dryRunReceipt('webhook', request.externalRequestId, request),
        settledMinor: request.amountMinor,
        reason: 'Webhook dry-run 沙箱模拟派发完成，未发起任何网络请求。',
        raw: {
          mode: 'dry-run',
          action: request.action,
          endpoint,
          artifactSha256: request.payload.artifactSha256,
        },
      };
    }

    // One string is both the transmitted body and the HMAC input, so a receiver
    // recomputing over the raw bytes it received always matches.
    const body = buildBody(request);
    const signature = signBody(secret, body);

    let response: Response;
    try {
      response = await fetchFn(endpoint, {
        method: 'POST',
        headers: dispatchHeaders(request, signature),
        body,
        signal: timeoutSignal(),
      });
    } catch (error) {
      return {
        status: 'unknown',
        reason: errorMessage(error, 'Webhook 网络异常或超时，按 unknown 处理。'),
      };
    }

    if (response.status === 409 || response.status === 422) {
      // Explicit authoritative rejection: the write was definitively not applied.
      const text = await responseText(response);
      return {
        status: 'failed',
        receiptId: `webhook-rejected:${response.status}`,
        settledMinor: 0,
        reason: text.length > 0
          ? `Webhook 明确拒绝（HTTP ${response.status}）：${truncateReason(text)}`
          : `Webhook 明确拒绝（HTTP ${response.status}）。`,
        raw: { status: response.status },
      };
    }

    if (!response.ok) {
      return {
        status: 'unknown',
        reason: `Webhook 返回非 2xx 状态码 ${response.status}，按 unknown 处理。`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return {
        status: 'unknown',
        reason: 'Webhook 返回无法解析的 JSON 响应，按 unknown 处理。',
      };
    }
    if (!isPlainRecord(parsed)) {
      return { status: 'unknown', reason: 'Webhook 响应结构非法，按 unknown 处理。' };
    }

    const receiptId =
      typeof parsed.receiptId === 'string' && parsed.receiptId.trim().length > 0
        ? parsed.receiptId.trim()
        : undefined;
    if (receiptId === undefined) {
      // 2xx without a receipt proves nothing: never treat it as success.
      return {
        status: 'unknown',
        reason: 'Webhook 返回 2xx 但缺少非空回执 receiptId，严禁按成功处理。',
        raw: parsed,
      };
    }

    const settled = parseSettledMinor(parsed.settledMinor);
    if (!settled.valid) {
      return {
        status: 'unknown',
        receiptId,
        reason: 'Webhook 回执的 settledMinor 非法，按 unknown 处理。',
        raw: parsed,
      };
    }
    const reason = typeof parsed.reason === 'string' ? truncateReason(parsed.reason) : undefined;
    return {
      status: 'succeeded',
      receiptId,
      ...(settled.amount !== undefined ? { settledMinor: settled.amount } : {}),
      ...(reason ? { reason } : {}),
      raw: parsed,
    };
  }

  async function inspect(
    externalRequestId: string,
    request: ExternalActionRequest,
  ): Promise<ExternalInspectResult> {
    validate(request);
    const boundId = nonEmptyString(externalRequestId, '外部请求 externalRequestId');
    if (boundId !== request.externalRequestId) {
      throw new ExternalActionValidationError(
        '对账使用的外部请求 id 必须与账本记录的派发 id 一致。',
      );
    }

    if (mode === 'dry-run') {
      return {
        status: 'succeeded',
        receiptId: dryRunReceipt('webhook', externalRequestId, request),
        settledMinor: request.amountMinor,
        reason: 'Webhook dry-run 沙箱模拟对账完成，未发起任何网络请求。',
      };
    }

    // Read-only reconciliation: GET <endpoint>/<requestId>, same signing scheme
    // with the signature taken over the empty body. Never POSTs.
    const target = `${endpoint}/${encodeURIComponent(boundId)}`;
    let response: Response;
    try {
      response = await fetchFn(target, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'Idempotency-Key': boundId,
          'X-Operation-Key': request.key,
          'X-AAP-Signature': signBody(secret, ''),
        },
        signal: timeoutSignal(),
      });
    } catch (error) {
      return {
        status: 'unknown',
        reason: errorMessage(error, 'Webhook 对账请求异常或超时，按 unknown 处理。'),
      };
    }

    if (!response.ok) {
      return {
        status: 'unknown',
        reason: `Webhook 对账接口返回非 2xx 状态码 ${response.status}，按 unknown 处理。`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return {
        status: 'unknown',
        reason: 'Webhook 对账接口返回无法解析的 JSON，按 unknown 处理。',
      };
    }
    if (!isPlainRecord(parsed)) {
      return { status: 'unknown', reason: 'Webhook 对账接口响应结构非法，按 unknown 处理。' };
    }

    const status = parsed.status;
    const receiptId =
      typeof parsed.receiptId === 'string' && parsed.receiptId.trim().length > 0
        ? parsed.receiptId.trim()
        : undefined;
    const reason = typeof parsed.reason === 'string' ? truncateReason(parsed.reason) : undefined;

    if (status === 'pending') {
      return { status: 'pending', ...(reason ? { reason } : {}) };
    }
    if (status === 'failed' && receiptId !== undefined) {
      return { status: 'failed', receiptId, settledMinor: 0, ...(reason ? { reason } : {}) };
    }
    if (status === 'succeeded' && receiptId !== undefined) {
      const settled = parseSettledMinor(parsed.settledMinor);
      if (!settled.valid) {
        return { status: 'unknown', receiptId, reason: '对账回执 settledMinor 非法，按 unknown 处理。' };
      }
      return {
        status: 'succeeded',
        receiptId,
        ...(settled.amount !== undefined ? { settledMinor: settled.amount } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    return {
      status: 'unknown',
      ...(receiptId ? { receiptId } : {}),
      reason: reason ?? 'Webhook 对账接口未返回有效终态，按 unknown 处理。',
    };
  }

  return {
    id: `webhook-authority:${mode}`,
    domain: 'webhook',
    mode,
    endpoint,
    timeoutMs,
    validate,
    dispatch,
    inspect,
  };
}
