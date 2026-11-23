import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { isMutableHarnessPath, isTcbProtected } from './policy.ts';

/**
 * P1 Mutable Harness Middleware 插件安全硬隔离运行时。
 *
 * 铁律：TCB 宿主机进程严禁 `import()` 候选插件。
 * 受控插件只允许以两种形态运行：
 * 1. 纯声明式 JSON 策略配置（白名单字段 + TCB 固定解释器，零代码执行面）；
 * 2. 无凭据隔离 stdio 子进程插件（路径白名单、剥离全部敏感环境变量、
 *    stdin/stdout JSON 协议、硬字节上限、硬超时强杀、`windowsHide: true`）。
 *
 * **职责边界（M7 P2-8，务必不要混淆）**：
 * - 生产领域插件（`plugins/<id>/plugin.json` + `run.mjs`，对外提供 `plugin.*.v1`
 *   工作流）统一由 [`src/plugins/registry.ts`](../plugins/registry.ts) 加载、校验
 *   清单摘要并注册工作流；运维与审计在排查「某个领域插件为什么没生效」时应当只看
 *   那一处。
 * - 本文件**不是**领域插件注册表。它保留为 RSI P1 自改进主题的实验性可变层沙箱
 *   实现（判定候选在 `harness/general/plugins`、`harness/repo-aap/plugins` 下新增的
 *   插件是否可以安全执行），同时作为 `src/plugins/registry.ts` 的回归对照物。
 *   两者共用同一条 TCB 红线，但入口、清单格式与验收路径不同，不得互相替代。
 *
 * 判定口径一旦被候选改掉，红线即被自我解除，因此本文件属于 TCB 不可自改清单。
 */

export const ALLOWED_PLUGIN_PREFIXES: readonly string[] = [
  'harness/general/plugins/',
  'harness/repo-aap/plugins/',
];

export const DEFAULT_PLUGIN_TIMEOUT_MS = 5000;
export const DEFAULT_PLUGIN_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const DEFAULT_ALLOWED_EXTENSIONS: readonly string[] = ['.mjs', '.cjs', '.js'];

const ALLOWED_DECLARATIVE_FIELDS: ReadonlySet<string> = new Set([
  'contextTrimMaxChars',
  'summarizeToolErrors',
  'repeatEditAlertThreshold',
]);

// 与 llm-proxy 保持一致的敏感变量黑名单，且插件子进程额外不注入任何代理凭据。
const SENSITIVE_ENV =
  /^(AAP_|PG|DATABASE_URL|GIT_|NODE_OPTIONS|ANTHROPIC_|OPENAI_|DEEPSEEK_|T3CODE_|API_KEY|.*_KEY$|.*_TOKEN$|.*_SECRET$)/i;

// 仅保留启动子进程所必需的最小系统环境变量（含 Windows PATHEXT/ComSpec/SystemRoot）。
const SAFE_SYSTEM_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'SYSTEMDRIVE',
  'WINDIR',
  'HOMEDRIVE',
  'HOMEPATH',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]);

const PATH_LIKE_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file',
  'filepath',
  'targetpath',
  'targetfile',
  'readpath',
  'writepath',
  'readpaths',
  'writepaths',
  'requestedpaths',
  'paths',
  'files',
]);

export interface DeclarativePluginSpec {
  readonly contextTrimMaxChars?: number;
  readonly summarizeToolErrors?: boolean;
  readonly repeatEditAlertThreshold?: number;
}

export interface DeclarativePluginInput {
  readonly contextText?: string;
  readonly toolErrors?: readonly string[];
  readonly editCountsByFile?: Readonly<Record<string, number>>;
}

export type DeclarativePluginResult =
  | {
      readonly ok: true;
      readonly contextText: string;
      readonly contextTrimmed: boolean;
      readonly summarizedToolErrors: readonly string[];
      readonly repeatEditAlerts: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface IsolatedPluginSubprocessInput {
  readonly repoRoot: string;
  readonly pluginRelPath: string;
  readonly payload: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowedExtensions?: readonly string[];
  readonly nodeExecPath?: string;
}

export type IsolatedPluginSubprocessResult =
  | {
      readonly ok: true;
      readonly output: Record<string, unknown>;
      readonly stdoutBytes: number;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly timedOut?: boolean;
      readonly outputLimitExceeded?: boolean;
      readonly exitCode?: number | null;
      readonly durationMs: number;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeRelativePosixPath(relPath: string): string | undefined {
  if (typeof relPath !== 'string') return undefined;
  const trimmed = relPath.trim();
  if (trimmed === '') return undefined;
  if (trimmed.includes('\\')) return undefined;
  if (trimmed.startsWith('/') || trimmed.startsWith('//')) return undefined;
  if (/^[A-Za-z]:/.test(trimmed)) return undefined;
  const segments = trimmed.split('/');
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return undefined;
  return segments.join('/');
}

/**
 * 校验插件相对路径必须位于 `harness/general/plugins/` 或 `harness/repo-aap/plugins/`
 * 且通过 `isTcbProtected === false`。
 */
export function isAllowedPluginPath(pluginRelPath: string): boolean {
  if (isTcbProtected(pluginRelPath)) return false;
  const normalized = normalizeRelativePosixPath(pluginRelPath);
  if (normalized === undefined) return false;
  const lower = normalized.toLowerCase();
  const inPluginPrefix = ALLOWED_PLUGIN_PREFIXES.some(prefix => lower.startsWith(prefix));
  if (!inPluginPrefix) return false;
  return (
    isMutableHarnessPath(normalized, 'general') ||
    isMutableHarnessPath(normalized, 'repo-aap')
  );
}

/**
 * 构造无凭据隔离插件环境变量：剥离所有 API Key、PG URL、T3CODE_HOME、AAP_* 等
 * 敏感变量，仅保留最小系统变量（保留 Windows ComSpec/PATHEXT/SystemRoot/PATH）。
 */
export function buildCredentialFreePluginEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV.test(name)) continue;
    if (!SAFE_SYSTEM_ENV_NAMES.has(name.toUpperCase())) continue;
    env[name] = value;
  }
  return env;
}

/**
 * 纯声明式 JSON 策略插件解释器。
 * 严格校验白名单字段与值域，拒绝任何未知字段，零代码执行面。
 */
export function evaluateDeclarativePlugin(
  spec: unknown,
  input: DeclarativePluginInput,
): DeclarativePluginResult {
  if (!isPlainObject(spec)) {
    return { ok: false, reason: 'declarative_plugin_spec_must_be_plain_object' };
  }
  for (const key of Object.keys(spec)) {
    if (!ALLOWED_DECLARATIVE_FIELDS.has(key)) {
      return { ok: false, reason: `declarative_plugin_disallowed_field:${key}` };
    }
  }

  let contextTrimMaxChars: number | undefined;
  if ('contextTrimMaxChars' in spec && spec.contextTrimMaxChars !== undefined) {
    const raw = spec.contextTrimMaxChars;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 64 || raw > 200_000) {
      return { ok: false, reason: 'declarative_plugin_invalid_contextTrimMaxChars' };
    }
    contextTrimMaxChars = raw;
  }

  let summarizeToolErrors = false;
  if ('summarizeToolErrors' in spec && spec.summarizeToolErrors !== undefined) {
    const raw = spec.summarizeToolErrors;
    if (typeof raw !== 'boolean') {
      return { ok: false, reason: 'declarative_plugin_invalid_summarizeToolErrors' };
    }
    summarizeToolErrors = raw;
  }

  let repeatEditAlertThreshold: number | undefined;
  if ('repeatEditAlertThreshold' in spec && spec.repeatEditAlertThreshold !== undefined) {
    const raw = spec.repeatEditAlertThreshold;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 2 || raw > 100) {
      return { ok: false, reason: 'declarative_plugin_invalid_repeatEditAlertThreshold' };
    }
    repeatEditAlertThreshold = raw;
  }

  const rawContext = typeof input.contextText === 'string' ? input.contextText : '';
  let contextText = rawContext;
  let contextTrimmed = false;
  if (contextTrimMaxChars !== undefined && rawContext.length > contextTrimMaxChars) {
    const suffix = '...[truncated]';
    const keep = Math.max(0, contextTrimMaxChars - suffix.length);
    contextText = `${rawContext.slice(0, keep)}${suffix}`;
    contextTrimmed = true;
  }

  const rawErrors = Array.isArray(input.toolErrors) ? input.toolErrors : [];
  let summarizedToolErrors: string[];
  if (summarizeToolErrors) {
    const deduped = new Set<string>();
    for (const err of rawErrors) {
      if (typeof err !== 'string') continue;
      const firstLine = (err.split(/\r?\n/)[0] ?? '').replace(/\s+/g, ' ').trim();
      if (firstLine === '') continue;
      deduped.add(firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine);
    }
    summarizedToolErrors = [...deduped];
  } else {
    summarizedToolErrors = rawErrors.filter((item): item is string => typeof item === 'string');
  }

  const repeatEditAlerts: string[] = [];
  if (repeatEditAlertThreshold !== undefined && isPlainObject(input.editCountsByFile)) {
    const entries = Object.entries(input.editCountsByFile).sort(([a], [b]) => a.localeCompare(b));
    for (const [file, count] of entries) {
      if (typeof count === 'number' && Number.isFinite(count) && count >= repeatEditAlertThreshold) {
        repeatEditAlerts.push(`repeat_edit_alert:${file}:${Math.floor(count)}`);
      }
    }
  }

  return {
    ok: true,
    contextText,
    contextTrimmed,
    summarizedToolErrors,
    repeatEditAlerts,
  };
}

function isWithinDirectory(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function collectDeclaredPaths(value: unknown, depth: number, out: string[]): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDeclaredPaths(item, depth + 1, out);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    const lowerKey = key.toLowerCase();
    if (PATH_LIKE_KEYS.has(lowerKey)) {
      if (typeof item === 'string') {
        out.push(item);
      } else if (Array.isArray(item)) {
        for (const entry of item) {
          if (typeof entry === 'string') out.push(entry);
        }
      }
    } else if (typeof item === 'object' && item !== null) {
      collectDeclaredPaths(item, depth + 1, out);
    }
  }
}

function findOutOfBoundsOutputPath(output: Record<string, unknown>): string | undefined {
  const paths: string[] = [];
  collectDeclaredPaths(output, 0, paths);
  for (const candidate of paths) {
    if (isTcbProtected(candidate)) return candidate;
    const allowed =
      isMutableHarnessPath(candidate, 'general') ||
      isMutableHarnessPath(candidate, 'repo-aap');
    if (!allowed) return candidate;
  }
  return undefined;
}

function terminateChild(child: ReturnType<typeof spawn>): void {
  try {
    child.stdin?.destroy();
  } catch {
    // 忽略销毁已关闭流时的错误
  }
  try {
    child.stdout?.destroy();
  } catch {
    // 忽略销毁已关闭流时的错误
  }
  try {
    child.stderr?.destroy();
  } catch {
    // 忽略销毁已关闭流时的错误
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // 进程已退出
    }
  }
}

/**
 * 在无凭据隔离 stdio 子进程中运行受控 P1 插件。
 */
export async function runIsolatedPluginSubprocess(
  input: IsolatedPluginSubprocessInput,
): Promise<IsolatedPluginSubprocessResult> {
  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);

  if (typeof input.repoRoot !== 'string' || input.repoRoot.trim() === '') {
    return { ok: false, reason: 'plugin_invalid_repo_root', durationMs: elapsed() };
  }
  if (!isPlainObject(input.payload)) {
    return { ok: false, reason: 'plugin_payload_must_be_plain_object', durationMs: elapsed() };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 60_000) {
    return { ok: false, reason: 'plugin_invalid_timeout_ms', durationMs: elapsed() };
  }

  const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_PLUGIN_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 64 || maxOutputBytes > 4 * 1024 * 1024) {
    return { ok: false, reason: 'plugin_invalid_max_output_bytes', durationMs: elapsed() };
  }

  if (!isAllowedPluginPath(input.pluginRelPath)) {
    return {
      ok: false,
      reason: `plugin_path_out_of_bounds:${input.pluginRelPath}`,
      durationMs: elapsed(),
    };
  }

  const allowedExtensions = (input.allowedExtensions ?? DEFAULT_ALLOWED_EXTENSIONS)
    .map(ext => ext.toLowerCase());
  const fileExt = extname(input.pluginRelPath).toLowerCase();
  if (!allowedExtensions.includes(fileExt)) {
    return {
      ok: false,
      reason: `plugin_disallowed_extension:${fileExt || '<none>'}`,
      durationMs: elapsed(),
    };
  }

  let realRepoRoot: string;
  let realPluginPath: string;
  let realPluginDir: string;
  try {
    realRepoRoot = await realpath(resolve(input.repoRoot));
    const candidateAbsPath = resolve(realRepoRoot, input.pluginRelPath);
    realPluginPath = await realpath(candidateAbsPath);
    const normalizedLower = input.pluginRelPath.toLowerCase();
    const matchedPrefix = ALLOWED_PLUGIN_PREFIXES.find(prefix => normalizedLower.startsWith(prefix));
    if (matchedPrefix === undefined) {
      return {
        ok: false,
        reason: `plugin_path_out_of_bounds:${input.pluginRelPath}`,
        durationMs: elapsed(),
      };
    }
    realPluginDir = await realpath(resolve(realRepoRoot, matchedPrefix));
  } catch {
    return {
      ok: false,
      reason: `plugin_file_not_accessible:${input.pluginRelPath}`,
      durationMs: elapsed(),
    };
  }

  // 防 symlink 逃逸：真实物理路径必须在对应的插件白名单目录之内。
  if (!isWithinDirectory(realRepoRoot, realPluginPath) || !isWithinDirectory(realPluginDir, realPluginPath)) {
    return {
      ok: false,
      reason: `plugin_symlink_escape_rejected:${input.pluginRelPath}`,
      durationMs: elapsed(),
    };
  }

  let serializedInput: string;
  try {
    serializedInput = JSON.stringify(input.payload);
  } catch {
    return { ok: false, reason: 'plugin_payload_not_serializable', durationMs: elapsed() };
  }

  const sandboxEnv = buildCredentialFreePluginEnv(input.baseEnv ?? process.env);
  const nodeExecPath = input.nodeExecPath ?? process.execPath;

  return new Promise<IsolatedPluginSubprocessResult>(resolveResult => {
    let settled = false;
    let timedOut = false;
    let outputLimitExceeded = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let forcedTerminationTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const finish = (result: IsolatedPluginSubprocessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forcedTerminationTimer !== undefined) {
        clearTimeout(forcedTerminationTimer);
        forcedTerminationTimer = undefined;
      }
      resolveResult(result);
    };

    const child = spawn(nodeExecPath, [realPluginPath], {
      cwd: realPluginDir,
      env: sandboxEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    // 强杀子进程后等待其 exit/close 释放文件与目录句柄（防止 Windows rm EBUSY），
    // 并配短兜底计时器避免极端情况下挂起。
    const abortAndFinish = (result: IsolatedPluginSubprocessResult): void => {
      terminateChild(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(result);
        return;
      }
      const finalize = (): void => finish(result);
      child.once('exit', finalize);
      child.once('close', finalize);
      forcedTerminationTimer = setTimeout(finalize, 500);
    };

    const timer = setTimeout(() => {
      if (settled || timedOut) return;
      timedOut = true;
      abortAndFinish({
        ok: false,
        reason: `plugin_timeout_after_${timeoutMs}ms`,
        timedOut: true,
        durationMs: elapsed(),
      });
    }, timeoutMs);

    child.on('error', error => {
      finish({
        ok: false,
        reason: `plugin_spawn_error:${error.message}`,
        durationMs: elapsed(),
      });
    });

    if (!child.stdin || !child.stdout || !child.stderr) {
      abortAndFinish({
        ok: false,
        reason: 'plugin_stdio_unavailable',
        durationMs: elapsed(),
      });
      return;
    }

    child.stdin.on('error', () => undefined);

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled || timedOut || outputLimitExceeded) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stdoutBytes += buf.length;
      if (stdoutBytes > maxOutputBytes) {
        outputLimitExceeded = true;
        abortAndFinish({
          ok: false,
          reason: `plugin_output_limit_exceeded:${stdoutBytes}>${maxOutputBytes}`,
          outputLimitExceeded: true,
          durationMs: elapsed(),
        });
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      if (timedOut) {
        finish({
          ok: false,
          reason: `plugin_timeout_after_${timeoutMs}ms`,
          timedOut: true,
          durationMs: elapsed(),
        });
        return;
      }
      if (outputLimitExceeded) {
        finish({
          ok: false,
          reason: `plugin_output_limit_exceeded:${stdoutBytes}>${maxOutputBytes}`,
          outputLimitExceeded: true,
          durationMs: elapsed(),
        });
        return;
      }
      if (exitCode !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').replace(/\s+/g, ' ').trim();
        const detail = stderrText !== '' ? `:${stderrText.slice(0, 200)}` : '';
        finish({
          ok: false,
          reason: `plugin_nonzero_exit:${String(exitCode ?? signal ?? 'unknown')}${detail}`,
          exitCode,
          durationMs: elapsed(),
        });
        return;
      }

      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      let parsed: unknown;
      try {
        parsed = rawStdout === '' ? undefined : JSON.parse(rawStdout);
      } catch {
        finish({
          ok: false,
          reason: 'plugin_invalid_json_output',
          exitCode,
          durationMs: elapsed(),
        });
        return;
      }
      if (!isPlainObject(parsed)) {
        finish({
          ok: false,
          reason: 'plugin_output_must_be_plain_object',
          exitCode,
          durationMs: elapsed(),
        });
        return;
      }

      const badPath = findOutOfBoundsOutputPath(parsed);
      if (badPath !== undefined) {
        finish({
          ok: false,
          reason: `plugin_path_out_of_bounds:${badPath}`,
          exitCode,
          durationMs: elapsed(),
        });
        return;
      }

      finish({
        ok: true,
        output: parsed,
        stdoutBytes,
        durationMs: elapsed(),
      });
    });

    child.stdin.end(serializedInput, 'utf8');
  });
}
