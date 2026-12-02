import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, type Claim, type ExecutionBackend } from '@aap/core';
import { herdrBackend } from '../execution/herdr.ts';
import { assertSingleAgentProvider, codeDeliveryCapabilities, createT3DeliveryTransport } from '../execution/t3-delivery.ts';
import { snapshotWorkflow, type T3Provider } from '../delivery/composition.ts';
import { inspectWorkflowCatalog, type WorkflowCatalogInspection } from '../delivery/workflow-catalog.ts';
import { acceptsDeliveryInput, codeDeliveryInput } from '../delivery/protocol.ts';
import { RETIRED_WORKFLOWS } from '../orchestration/workflow-registry.ts';
import {
  DEFAULT_CODE_EFFORT, DEFAULT_CODE_HARNESS, assertCodeReviewOutcome, buildSanitizedHarnessEnv,
  headlessReviewArgs, markPreserveWorktreeError,
  type CodeExecuteRequest, type CodeReviewExecutor, type CodeWorkflowExecutor,
} from '../orchestration/code-workflow.ts';
import { PgApprovals } from '../postgres/approvals.ts';
import { PgSharedContext } from '../postgres/context.ts';
import { migrate } from '../postgres/migrate.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks } from '../postgres/tasks.ts';
import { PgTraceTree } from '../postgres/trace-tree.ts';
import { exportTraceTreeToDevArchive } from '../execution/trace-archive.ts';
import {
  DEFAULT_STALE_AFTER_MS, PgWorkerRegistry, WORKER_MAX_CONCURRENCY,
} from '../postgres/workers.ts';
import {
  DEEPSEEK_MODEL, assertHarness, createT3Executor, type AgentExecutor, type HarnessSpec, type WorkOrder,
} from '../execution/t3-executor.ts';
import { createApi } from './http.ts';
import { ControlPlaneWatchdog, watchdogOptionsFromEnv } from './watchdog.ts';

const DEFAULT_PRODUCTION_PORT = 8786;
const exec = promisify(execFile);

/**
 * 本地启动器 `scripts/windows.pyw` 的绝对路径。
 *
 * 不能依赖 `process.cwd()`：API/Worker 的 cwd 是可配置的（发行启动会把它切到
 * 发行目录），一旦从别处启动就会解析到一个不存在（或更糟：别人放置的）脚本。
 * 这里以本模块位置为锚点向上查找，兼容源码运行（`src/server/main.ts`）与编译后
 * 运行（`dist/server/main.js`）；找不到时 fail-closed 报错，绝不回退到相对路径。
 *
 * 查找在**包根**（含 `package.json` 的目录）即停：没有这条边界，发行目录里的
 * `dist/server/main.js` 会一路爬到外层仓库根，悄悄借用另一份启动器，跨发行混用
 * 版本还没有任何提示。
 *
 * 发行包按 `scripts/aap-release.mjs` 的 `SOURCES` 只带 `dist` / `packages` /
 * `migrations` / `package.json`，**不含 `scripts/`**，所以发行目录里这条查找必然
 * 落空。为此提供 `AAP_CODE_LAUNCHER` 显式覆盖（必须绝对路径且真实存在）：发行
 * 部署要么在打包时补上该文件，要么指向宿主机上已验证的那一份。两条路都要求
 * 显式配置，绝不靠 cwd 猜测。
 */
export function resolveWindowsLauncher(
  moduleUrl: string,
  base: NodeJS.ProcessEnv = process.env,
): string {
  const override = (base.AAP_CODE_LAUNCHER ?? '').trim();
  if (override !== '') {
    if (!isAbsolute(override)) {
      throw new Error('AAP_CODE_LAUNCHER 必须是 scripts/windows.pyw 的绝对路径。');
    }
    if (!existsSync(override)) {
      throw new Error(`AAP_CODE_LAUNCHER 指向的本地启动器不存在：${override}`);
    }
    return override;
  }
  const candidates: string[] = [];
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(join(directory, 'scripts', 'windows.pyw'));
    const isPackageRoot = existsSync(join(directory, 'package.json'));
    const parent = dirname(directory);
    if (isPackageRoot || parent === directory) break;
    directory = parent;
  }
  const found = candidates.find(candidate => existsSync(candidate));
  if (!found) {
    throw new Error(
      `找不到本地启动器 scripts/windows.pyw（自 ${dirname(fileURLToPath(moduleUrl))} 向上查找到包根 `
      + `${candidates.length} 层）。发行包默认不含 scripts/，请用 AAP_CODE_LAUNCHER 指定绝对路径。`,
    );
  }
  return found;
}

/**
 * 生产编码 / 评审子进程的环境变量：只保留操作系统运行必需项与显式凭据白名单。
 *
 * 关键点是不能把 `process.env` 全量透传——那会把 `AAP_DATABASE_URL`、
 * `AAP_TEST_DATABASE_URL`、`PG*` 口令与平台密钥一起交给一个能读文件、能跑命令的
 * agent（v12 Wave 2 P0-2）。守卫在这里再加一层：即使 `buildSanitizedHarnessEnv`
 * 将来放松了白名单，这些键也不会出现在返回值里。
 */
const HARNESS_FORBIDDEN_ENV = /^(AAP_|PG|DATABASE_URL$|PGPASSWORD$|T3CODE_|GIT_)/i;

export function buildProductionCodeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = buildSanitizedHarnessEnv(base);
  for (const name of Object.keys(env)) {
    if (HARNESS_FORBIDDEN_ENV.test(name)) delete env[name];
  }
  // T3 客户端需要自己的 home 与 CLI 启动标志；它们来自显式平台配置，不是数据库凭据。
  const t3Home = base.AAP_RSI_T3_HOME;
  if (typeof t3Home === 'string' && t3Home.trim() !== '') env.T3CODE_HOME = t3Home.trim();
  env.ELECTRON_RUN_AS_NODE = '1';
  env.T3CODE_DESKTOP_CLI_LAUNCHER = '1';
  // 子进程不得交互式索要 Git 凭据。
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * 只读评审子进程的环境：与编码同一份清洗结果，但去掉 T3 客户端配置。
 *
 * 评审是一次性 headless `claude`，不需要 T3 的 home 与 Electron 启动标志；
 * 把这些键留在一个能任意读文件的 agent 环境里，只会给「顺着 home 找配置」这条
 * 路径留下不必要的入口。
 */
export function buildReviewCodeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const { T3CODE_HOME: _home, ELECTRON_RUN_AS_NODE: _electron, T3CODE_DESKTOP_CLI_LAUNCHER: _cli, ...env } =
    buildProductionCodeEnv(base);
  return env;
}

/**
 * 本机直连 CLI（`claude` / `codex`）的子进程环境：
 * - 在 `buildReviewCodeEnv` 基础上放行本机已登录 CLI 所需的账号/代理/配置变量
 *   （`OPENAI_*`、`CODEX_*`、`CLAUDE_*`、`XDG_*`、`HTTP(S)_PROXY`、`NO_PROXY`、`NODE_EXTRA_CA_CERTS`）；
 * - 始终严格剥离 `AAP_*`、`PG*`、`DATABASE_URL`、`T3CODE_*`、`GIT_*`（只设 `GIT_TERMINAL_PROMPT=0`），
 *   防止数据库口令或平台密钥泄漏给执行代理。
 */
const LOCAL_CLI_EXTRA_ENV = /^(?:OPENAI_|CODEX_|CLAUDE_|XDG_|HTTP_PROXY$|HTTPS_PROXY$|NO_PROXY$|ALL_PROXY$|http_proxy$|https_proxy$|no_proxy$|all_proxy$|NODE_EXTRA_CA_CERTS$|SSL_CERT_FILE$|SSL_CERT_DIR$)/;

export function buildLocalCliEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = buildReviewCodeEnv(base);
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'string' || value === '') continue;
    if (HARNESS_FORBIDDEN_ENV.test(key)) continue;
    if (LOCAL_CLI_EXTRA_ENV.test(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv): string {
  const declared = env.AAP_CODE_CODEX_BIN;
  if (declared !== undefined && declared.trim() !== '') {
    if (!isAbsolute(declared.trim())) throw new Error('AAP_CODE_CODEX_BIN 必须是绝对路径。');
    return declared.trim();
  }
  const win = process.platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(win ? ';' : ':')
    .map(dir => dir.trim())
    .filter(dir => dir !== '');
  const names = win ? ['codex.exe'] : ['codex'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = resolve(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('未找到 codex 可执行文件：请设置 AAP_CODE_CODEX_BIN 指向绝对路径。');
}

export function parseAllowedRepoRoots(
  raw: string | undefined,
  defaultRoot: string,
): string[] {
  const roots = [resolve(defaultRoot)];
  if (!raw || raw.trim() === '') return roots;
  for (const item of raw.split(',').map(part => part.trim()).filter(Boolean)) {
    if (!isAbsolute(item)) {
      throw new Error(`AAP_CODE_ALLOWED_REPOS 中的路径必须是绝对路径：${item}`);
    }
    const normalized = resolve(item);
    if (!roots.includes(normalized)) roots.push(normalized);
  }
  return roots;
}

export type LocalCliExecutorKind = 'claude-code' | 'codex';

function normalizeLocalCliExecutor(raw: string | undefined, fallback: LocalCliExecutorKind = 'claude-code'): LocalCliExecutorKind {
  const text = (raw ?? '').trim().toLowerCase();
  if (text === '') return fallback;
  if (text === 'claude' || text === 'claude-code') return 'claude-code';
  if (text === 'codex') return 'codex';
  throw new Error(`不支持的本地编码执行器：${raw}（支持 claude / claude-code / codex）。`);
}

export function buildLocalCliCodeArgv(
  kind: LocalCliExecutorKind,
  prompt: string,
  options: { readonly model?: string; readonly effort?: string } = {},
): string[] {
  const model = options.model?.trim() || undefined;
  const effort = options.effort?.trim() || undefined;
  if (kind === 'codex') {
    return [
      'exec',
      '--sandbox', 'workspace-write',
      '--ephemeral',
      '--color', 'never',
      ...(model ? ['--model', model] : []),
      prompt,
    ];
  }
  return [
    '--print',
    '--no-session-persistence',
    '--permission-prompts', 'none',
    '--permission-mode', 'bypassPermissions',
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    prompt,
  ];
}

export function buildLocalCliReviewArgv(
  kind: LocalCliExecutorKind,
  promptPath: string,
  diffPath: string,
  options: { readonly model?: string; readonly outputPath?: string } = {},
): string[] {
  const model = options.model?.trim() || undefined;
  const instruction = `请读取 ${promptPath} 作为评审指令，并按其要求只读取 ${diffPath}，不要修改任何文件，直接输出单个 JSON 对象。`;
  if (kind === 'codex') {
    if (!options.outputPath) throw new Error('codex 只读评审需要 outputPath 接收最终结论。');
    return [
      'exec',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color', 'never',
      '-o', options.outputPath,
      ...(model ? ['--model', model] : []),
      instruction,
    ];
  }
  return [
    '--no-session-persistence',
    '--permission-prompts', 'none',
    '--permission-mode', 'plan',
    ...(model ? ['--model', model] : []),
    '--print',
    instruction,
  ];
}

function spawnHiddenPosix(
  program: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeout: number;
    readonly maxBuffer: number;
    readonly signal?: AbortSignal;
  },
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      // 关闭子进程 stdin（/dev/null），防止 claude / codex 等 CLI 因检测到管道打开而阻塞等待标准输入。
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err: Error | null, stdout?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) rejectPromise(err);
      else resolvePromise(stdout ?? '');
    };
    const killChild = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 2000).unref();
    };
    const onAbort = () => {
      killChild();
      finish(
        options.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error(String(options.signal?.reason ?? '外部命令已取消。')),
      );
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxBuffer) {
        killChild();
        finish(new Error(`外部命令输出超过 ${options.maxBuffer} 字节上限。`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > options.maxBuffer) {
        killChild();
        finish(new Error(`外部命令错误输出超过 ${options.maxBuffer} 字节上限。`));
        return;
      }
      stderrChunks.push(chunk);
    });
    child.on('error', error => {
      finish(error);
    });
    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        const err = new Error(`外部命令执行超时（${options.timeout}ms）`) as Error & { stderr?: string; stdout?: string };
        err.stderr = stderr;
        err.stdout = stdout;
        finish(err);
        return;
      }
      if (code === 0) {
        finish(null, stdout);
        return;
      }
      const err = new Error(
        `外部命令退出异常（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
      ) as Error & { stderr?: string; stdout?: string };
      err.stderr = stderr;
      err.stdout = stdout;
      finish(err);
    });
  });
}

/**
 * 把一次外部命令失败折叠成一条用户可读的消息。
 *
 * 超时原因必须排在进程名与 stderr 噪声**之前**：真实事故里 claude 会把
 * `[claude-code:unrecognized_model]` 写进 stderr（退出码 0 时它只是无害警告），
 * 旧实现无条件用 stderr 覆盖 `spawnHiddenPosix` 已经给出的超时原因，于是一个
 * 30 分钟超时被伪装成模型配置错误。这里超时先行，stderr/stdout 只作为后缀证据。
 *
 * detail 取 stderr 优先、stdout 兜底，并只保留尾部 600 字符（沿用既有行为：
 * 长日志的开头通常是无关噪声，真正的原因在末尾）。
 */
export function describeCommandFailure(
  program: string,
  error: { message?: string; stderr?: unknown; stdout?: unknown },
): string {
  // name 只保留最后一段路径：`C:\...\claude.cmd` 与 `/usr/local/bin/claude` 都要读成 claude。
  const name = program.split(/[\\/]/).pop() || program;
  const stderrText = typeof error.stderr === 'string' ? error.stderr.trim() : '';
  const stdoutText = typeof error.stdout === 'string' ? error.stdout.trim() : '';
  const detail = stderrText !== '' ? stderrText : stdoutText;
  const tail = detail.length > 600 ? detail.slice(-600) : detail;
  const message = typeof error.message === 'string' ? error.message.trim() : '';
  if (message.startsWith('外部命令执行超时')) {
    return tail === '' ? `${message}（${name}）` : `${message}（${name}）：${tail}`;
  }
  if (tail !== '') return `外部命令执行失败（${name}）：${tail}`;
  return message !== '' ? message : `外部命令执行失败（${name}）`;
}

// Windows 上所有外部命令都必须走本机启动器：它用 CREATE_NO_WINDOW 持有真实子进程，
// 保证后台不弹控制台，超时也由 Python 侧先于 Node 触发。POSIX 用 spawn + stdio: ignore
// 关闭 stdin，避免 headless claude/codex 阻塞等待标准输入。
// 两条分支都接 AbortSignal：租约失效或进程收到 SIGINT 时，子进程必须立刻结束，
// 而不是拖到整个超时窗口耗尽。
//
// 子进程环境一律由调用方显式给出（`buildProductionCodeEnv` / `buildLocalCliEnv` 的产物），
// 绝不隐式继承 `process.env`：编码与评审是能读文件、能跑命令的 agent，数据库口令与平台密钥
// 不能出现在它的环境里。
function argvRunner(
  pythonw: string | undefined,
  env: Readonly<Record<string, string>>,
  launcher?: string,
) {
  return async (
    argv: readonly string[],
    options: { cwd: string; timeout?: number; signal?: AbortSignal },
  ): Promise<string> => {
    options.signal?.throwIfAborted();
    const [program, ...args] = argv;
    if (!program) throw new Error('执行 argv 为空。');
    const timeout = options.timeout ?? 30_000;
    const post = {
      cwd: options.cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
    } as const;
    try {
      if (process.platform === 'win32') {
        if (!pythonw || !isAbsolute(pythonw)) throw new Error('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe 路径。');
        // 启动器在 createCodeExecutors 里解析一次（可能失败），这里只沿用结果。
        const resolved = launcher ?? resolveWindowsLauncher(import.meta.url);
        const { stdout } = await exec(pythonw, [
          resolved, 'exec-argv', String(timeout / 1000), options.cwd, program, ...args,
        ], { ...post, timeout: timeout + 15_000, ...(options.signal ? { signal: options.signal } : {}) });
        return stdout.trim();
      }
      const stdout = await spawnHiddenPosix(program, args, {
        cwd: options.cwd,
        env,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return stdout.trim();
    } catch (error) {
      // 取消时抛出取消原因本身，让上层看到「已取消」而不是一条伪造的命令失败。
      // 这条分支必须优先：取消也可能同时带着 stderr，但用户要看的是「已取消」。
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      throw new Error(
        describeCommandFailure(program, error as { message?: string; stderr?: unknown; stdout?: unknown }),
      );
    }
  };
}

// Optional positive-millisecond override: unset or invalid falls back to the
// default so a NaN never reaches the execution chain.
function positiveMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? value : fallback;
}

// The Windows launcher (`scripts/windows.pyw exec-argv`) only accepts an absolute
// executable, and Windows cannot spawn a `.cmd` shim without a shell. Resolve the
// real binary once at startup so neither path can silently pick a wrapper:
// explicit `AAP_CODE_HARNESS_BIN` first (the name `code-workflow.ts` uses),
// then the older `AAP_CODE_CLAUDE_BIN` alias, then the real executable that the
// global npm `claude` shim points at, then a plain PATH lookup on POSIX.
//
// The two variable names existed side by side in v12 (Dogfood-5): the harness
// resolver read only `AAP_CODE_CLAUDE_BIN`, so an operator who configured
// `AAP_CODE_HARNESS_BIN` still got a PATH lookup — and vice versa. Reading both,
// in one fixed order, keeps one operator-visible name from silently winning.
export function resolveHarnessBinary(env: NodeJS.ProcessEnv): string {
  for (const name of ['AAP_CODE_HARNESS_BIN', 'AAP_CODE_CLAUDE_BIN'] as const) {
    const declared = env[name];
    if (declared === undefined || declared.trim() === '') continue;
    if (!isAbsolute(declared.trim())) throw new Error(`${name} 必须是绝对路径。`);
    return declared.trim();
  }
  const win = process.platform === 'win32';
  const dirs = (env.PATH ?? env.Path ?? '')
    .split(win ? ';' : ':')
    .map(dir => dir.trim())
    .filter(dir => dir !== '');
  const relative = win
    // npm 全局安装的 `claude.cmd` 只是个转发壳，真正可执行文件在这里。
    ? [join('claude.exe'), join('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')]
    : ['claude'];
  for (const dir of dirs) {
    for (const suffix of relative) {
      const candidate = isAbsolute(suffix) ? suffix : resolve(dir, suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('未找到 claude 可执行文件：请设置 AAP_CODE_HARNESS_BIN 或 AAP_CODE_CLAUDE_BIN 指向绝对路径。');
}

/**
 * 生产执行器：受控编码与只读评审都由本机 `claude-code` harness 承载。
 *
 * - 编码走 T3 适配器：隔离工作树的正确性由 git 证据判定，外部会话只需给出可对账的
 *   执行回执，因此用 T3 的 project/thread 语义（可续派、可对账）而不是一次性 argv。
 * - 评审走 headless 一次性 `claude --print --permission-mode plan`：评审结论是严格
 *   结构化 JSON，必须从标准输出读回，T3 适配器不返回普通文本。
 *
 * 两条路径共用同一个 argv 执行器，因此在 Windows 上都经 `scripts/windows.pyw
 * exec-argv` 启动（`claude` 在 Windows 上是 .cmd 包装器，不能直接 execFile），
 * 由 Python 侧持有 CREATE_NO_WINDOW 子进程与超时，`windowsHide` 保持开启。
 * 模型与 harness 都不允许回退：`assertHarness` 要求显式 `deepseek-v4.1-flash`。
 */
const REVIEW_INSTRUCTION = [
  '你是只读交叉代码评审器。只能阅读给定的 git diff 与改动文件列表，不得修改任何文件。',
  '只输出一个 JSON 对象，不要输出任何额外文字或代码围栏，结构必须严格为：',
  '{"schema":"code-review-v1","targetCommitSha":"<40位>","baseSha":"<40位>",',
  '"readyToMerge":true|false,"p0Findings":[{"file":"...","reason":"..."}],',
  '"p1Findings":[{"file":"...","reason":"..."}],"summary":"..."}',
  'P0 指阻断合流的正确性、安全或数据破坏问题；只要存在 P0，readyToMerge 必须为 false。',
].join('\n');

function jsonObjectOf(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('评审器没有返回 JSON 结论。');
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('评审器返回的 JSON 结论无法解析。');
  }
}

/**
 * 生产只读评审的完整 argv（不含可执行文件本身）。
 *
 * 必须是**一个**被导出的纯函数：argv 尾部与 `code-workflow.ts` 的
 * `createHarnessReviewExecutor` 共用 `headlessReviewArgs`，单测在这里逐项核对
 * `--setting-sources ""`、只读 plan 模式与会话不落盘，而不是等到真实评审在用户
 * HOME 的全局 hook 上挂死才发现（Dogfood-2）。
 */
export function buildProductionReviewArgv(
  promptPath: string,
  diffPath: string,
): string[] {
  return [
    ...headlessReviewArgs(
      DEEPSEEK_MODEL,
      `请读取 ${promptPath} 作为评审指令，并按其要求只读取 ${diffPath}。`,
    ),
  ];
}

/**
 * 为生产 `agent.code-worktree.v1` 会话构造受控执行指令。
 *
 * 解决真实线上复现过的三类失败：
 * 1. 未告知精确白名单导致误改允许路径外文件或遗留 `.tmp-*` 临时脚本；
 * 2. 编码 Agent 在单轮工单内自发派生多层后台 subagent/workflow 审查循环，拖过超时窗口；
 * 3. 改完测通后未在当前隔离分支执行 `git commit`，被 verify 拒绝交付。
 */
export function buildControlledCodePrompt(
  request: Pick<CodeExecuteRequest, 'branch' | 'baseSha' | 'allowedPaths' | 'timeoutMs' | 'prompt'>,
): string {
  const budgetMin = Math.max(1, Math.floor(request.timeoutMs / 60_000));
  const paths = request.allowedPaths.map(item => `- ${item}`).join('\n');
  return [
    '【AAP 受控隔离工作树执行纪律（必须严格遵守）】',
    `- 当前工作目录是独立 Git 隔离工作树，分支：${request.branch}，冻结基线：${request.baseSha}。`,
    `- 唯一允许改动的白名单路径（严禁修改/新增白名单之外的任何文件）：\n${paths}`,
    `- 时间预算约 ${budgetMin} 分钟：请在本会话内直接阅读、修改并执行最小必要校验，严禁派生后台 subagent / workflow 多轮审查循环，也不要等待后台任务。`,
    '- 结束前务必删除一切自建临时脚本（如 `.tmp-*` / `_probe*` / `*.tmp`），确保 `git status --porcelain` 仅含白名单内目标改动。',
    '- 校验通过后，必须在当前分支执行 `git add` 与 `git commit`（保证工作区 100% 干净且 HEAD 推进到基线之后），随后立即结束本回合，不要继续等待或反复重构。',
    '',
    '【本次任务要求】',
    request.prompt,
  ].join('\n');
}

async function isHttpEndpointReachable(baseUrl: string | undefined, signal?: AbortSignal): Promise<boolean> {
  const raw = (baseUrl ?? '').trim();
  if (raw === '') return false;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return false;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    // 只要网络层能连上并收到任意 HTTP 响应（哪怕 404/405），即表明直连网关存活。
    await fetch(target.origin, { method: 'HEAD', signal: ac.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function createLocalCliCodeExecutors(env: NodeJS.ProcessEnv): {
  codeExecutor: CodeWorkflowExecutor;
  reviewExecutor: CodeReviewExecutor;
} {
  const defaultKind = normalizeLocalCliExecutor(env.AAP_CODE_EXECUTOR, 'claude-code');
  const configuredModel = (env.AAP_CODE_MODEL ?? '').trim() || undefined;
  const cliEnv = buildLocalCliEnv(env);
  const launcher = process.platform === 'win32' ? resolveWindowsLauncher(import.meta.url, env) : undefined;
  const run = argvRunner(env.AAP_RSI_PYTHONW, cliEnv, launcher);

  const claudeBin = (() => {
    try { return resolveHarnessBinary(env); } catch { return null; }
  })();
  const codexBin = (() => {
    try { return resolveCodexBinary(env); } catch { return null; }
  })();
  const resolveBinaryFor = (kind: LocalCliExecutorKind): string => {
    const bin = kind === 'codex' ? codexBin : claudeBin;
    if (!bin) {
      throw new Error(
        kind === 'codex'
          ? '未找到 codex 可执行文件：请设置 AAP_CODE_CODEX_BIN 指向绝对路径。'
          : '未找到 claude 可执行文件：请设置 AAP_CODE_HARNESS_BIN 或 AAP_CODE_CLAUDE_BIN 指向绝对路径。',
      );
    }
    return bin;
  };
  // 启动期立即校验默认执行器可用，避免接单后才发现二进制缺失。
  resolveBinaryFor(defaultKind);

  return {
    codeExecutor: async request => {
      request.signal.throwIfAborted();
      const kind: LocalCliExecutorKind = request.harness === 'codex'
        ? 'codex'
        : request.harness === 'claude-code'
          ? (env.AAP_CODE_EXECUTOR ? defaultKind : 'claude-code')
          : defaultKind;
      const binary = resolveBinaryFor(kind);
      const argv = buildLocalCliCodeArgv(kind, buildControlledCodePrompt(request), {
        ...(configuredModel ? { model: configuredModel } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
      });
      await run([binary, ...argv], {
        cwd: request.worktreePath,
        timeout: request.timeoutMs,
        signal: request.signal,
      });
    },
    reviewExecutor: async request => {
      request.signal.throwIfAborted();
      const kind: LocalCliExecutorKind = request.harness === 'codex'
        ? 'codex'
        : request.harness === 'claude-code'
          ? 'claude-code'
          : defaultKind;
      const binary = resolveBinaryFor(kind);
      const staging = await mkdtemp(join(tmpdir(), 'aap-code-review-'));
      const diffPath = join(staging, 'diff.patch');
      const promptPath = join(staging, 'review-prompt.txt');
      const outputPath = join(staging, 'review-outcome.txt');
      try {
        await writeFile(diffPath, request.diff, 'utf8');
        const prompt = [
          REVIEW_INSTRUCTION,
          '单轮直出纪律：严禁派生子代理或工作流，只读取下方 diff 文件后立即输出单个 JSON 对象。',
          '',
          `baseSha: ${request.baseSha}`,
          `targetCommitSha: ${request.targetCommitSha}`,
          `改动文件：${request.changedFiles.length ? request.changedFiles.join(', ') : '（无）'}`,
          ...(request.checklist.length
            ? ['评审关注点：', ...request.checklist.map(item => `- ${item}`)]
            : []),
          '',
          `完整 git diff 位于 ${diffPath}，请只读取该文件，不要修改任何文件。`,
        ].join('\n');
        await writeFile(promptPath, prompt, 'utf8');

        const argv = buildLocalCliReviewArgv(kind, promptPath, diffPath, {
          ...(configuredModel ? { model: configuredModel } : {}),
          ...(kind === 'codex' ? { outputPath } : {}),
        });
        const stdout = await run([binary, ...argv], {
          cwd: staging,
          timeout: request.timeoutMs,
          signal: request.signal,
        });
        const rawOutput = kind === 'codex'
          ? (await readFile(outputPath, 'utf8').catch(() => stdout)).trim() || stdout
          : stdout;
        return assertCodeReviewOutcome(jsonObjectOf(rawOutput), {
          baseSha: request.baseSha,
          targetCommitSha: request.targetCommitSha,
        });
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

export function createCodeExecutors(env: NodeJS.ProcessEnv): {
  codeExecutor: CodeWorkflowExecutor;
  reviewExecutor: CodeReviewExecutor;
} {
  const mode = (env.AAP_CODE_EXECUTOR_MODE ?? 'auto').trim().toLowerCase();
  if (mode !== 'auto' && mode !== 't3' && mode !== 'local-cli') {
    throw new Error(`AAP_CODE_EXECUTOR_MODE 只支持 auto / local-cli / t3，收到：${env.AAP_CODE_EXECUTOR_MODE}`);
  }
  const executable = env.AAP_RSI_T3_EXE ?? '';
  const cli = env.AAP_RSI_T3_CLI ?? '';
  const provider = env.AAP_RSI_T3_PROVIDER ?? '';
  const hasT3 = isAbsolute(executable) && isAbsolute(cli) && provider !== '';
  if (mode === 'local-cli' || (mode === 'auto' && !hasT3)) {
    return createLocalCliCodeExecutors(env);
  }
  if (!hasT3) {
    throw new Error('受控编码 T3 模式需要 AAP_RSI_T3_EXE、AAP_RSI_T3_CLI 绝对路径与 AAP_RSI_T3_PROVIDER。');
  }
  // 子进程环境在这里一次性构造：编码（T3 适配器）与评审（headless claude）各自一份，
  // 都来自同一套清洗规则，任何一条路径都不会拿到 `process.env` 的全量拷贝。
  // 评审再进一步去掉 T3 客户端配置：它是一次性 headless 调用，不需要那些键。
  const childEnv = buildProductionCodeEnv(env);
  const reviewEnv = buildReviewCodeEnv(env);
  // 启动器在启动期就解析一次：缺它要在 `createCodeExecutors` 抛错，而不是等第一个
  // 编码任务被领取后才在子进程启动处失败。
  const launcher = process.platform === 'win32' ? resolveWindowsLauncher(import.meta.url, env) : undefined;
  const run = argvRunner(env.AAP_RSI_PYTHONW, childEnv, launcher);
  const reviewRun = argvRunner(env.AAP_RSI_PYTHONW, reviewEnv, launcher);
  const harnessBinary = resolveHarnessBinary(env);
  const spec: HarnessSpec = { harness: DEFAULT_CODE_HARNESS, model: DEEPSEEK_MODEL, effort: DEFAULT_CODE_EFFORT };
  assertHarness(spec);
  const executor: AgentExecutor = createT3Executor({
    run, executable, cli, provider, model: DEEPSEEK_MODEL, env: childEnv,
  });
  // 编码会话由 T3 异步承载；轮询间隔与一次检查的 argv 预算都设上限，
  // 避免长时间轮询里单次调用卡住整条链。
  const pollMs = 5_000;
  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((done, fail) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      done();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      fail(signal.reason ?? new Error('受控编码已取消。'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  return {
    codeExecutor: async request => {
      const session = `code-worktree:${request.branch}`;
      const workOrder: WorkOrder = {
        id: session,
        stage: 'code-worktree',
        title: `受控编码 ${request.branch}`,
        label: `受控编码 ${request.branch}`,
        cwd: request.worktreePath,
        prompt: buildControlledCodePrompt(request),
      };
      await request.onProgress?.({
        executor: 't3',
        phase: 'code-worktree',
        status: 'starting',
        harness: spec.harness,
        model: spec.model,
        effort: spec.effort ?? null,
        detail: `启动 T3 编码会话（${request.branch}）`,
      });
      const started = await executor.start(workOrder, spec);
      if (started.status === 'unknown') {
        await request.onProgress?.({
          executor: 't3',
          phase: 'code-worktree',
          status: 'unknown',
          sessionId: started.sessionId ?? null,
          projectId: started.projectId ?? null,
          harness: spec.harness,
          model: spec.model,
          effort: spec.effort ?? null,
          detail: started.reason ?? '外部会话状态未知',
        });
        throw new Error(`受控编码会话未能确认：${started.reason ?? '外部会话状态未知'}`);
      }
      if (!started.projectId || !started.sessionId) {
        throw new Error('受控编码会话缺少项目或会话标识，拒绝在无对账依据时推进。');
      }
      await request.onProgress?.({
        executor: 't3',
        phase: 'code-worktree',
        status: 'running',
        sessionId: started.sessionId,
        projectId: started.projectId,
        harness: spec.harness,
        model: spec.model,
        effort: spec.effort ?? null,
      });
      const bound: WorkOrder = { ...workOrder, projectId: started.projectId, sessionId: started.sessionId };
      // T3 会话是异步的：必须等到终态，否则后续的 git 证据校验会读到空改动并把
      // 一次仍在运行的编码误判为失败。
      const deadline = Date.now() + request.timeoutMs;
      for (;;) {
        request.signal.throwIfAborted();
        const receipt = await executor.inspect(bound);
        await request.onProgress?.({
          executor: 't3',
          phase: 'code-worktree',
          status: receipt.status,
          sessionId: started.sessionId,
          projectId: started.projectId,
          harness: spec.harness,
          model: spec.model,
          effort: spec.effort ?? null,
          detail: receipt.reason ?? null,
        });
        if (receipt.status === 'completed') return;
        if (receipt.status === 'failed' || receipt.status === 'cancelled') {
          throw new Error(`受控编码会话以 ${receipt.status} 结束${receipt.reason ? `：${receipt.reason}` : '。'}`);
        }
        if (Date.now() >= deadline) {
          await request.onProgress?.({
            executor: 't3',
            phase: 'code-worktree',
            status: 'failed',
            sessionId: started.sessionId,
            projectId: started.projectId,
            harness: spec.harness,
            model: spec.model,
            effort: spec.effort ?? null,
            detail: '受控编码会话超时未收敛',
          });
          throw markPreserveWorktreeError(
            new Error('受控编码会话超时未收敛，保留隔离工作树现场供对账。'),
          );
        }
        await pause(pollMs, request.signal);
      }
    },
    reviewExecutor: async request => {
      request.signal.throwIfAborted();
      // diff 可达数十万字符，直接塞进 argv 会撞上 Windows 的 32k 命令行上限。
      // 把它落到仓库外的临时目录里，只把绝对路径交给评审器。
      //
      // 这个临时目录同时充当评审子进程的 **cwd**：绝不以活主仓根目录
      // `request.repoRoot` 作为 cwd，否则评审器只要读一下 `./.env` 就能拿到主仓的
      // 数据库口令与平台密钥（v12 Wave 2 P0-2）。评审只需要 diff 与文件清单，
      // 仓库内容不应出现在它的可见范围里。writability 也只限该临时目录。
      const staging = await mkdtemp(join(tmpdir(), 'aap-code-review-'));
      const diffPath = join(staging, 'diff.patch');
      const promptPath = join(staging, 'review-prompt.txt');
      try {
        await writeFile(diffPath, request.diff, 'utf8');
        const prompt = [
          REVIEW_INSTRUCTION,
          '单轮直出纪律：严禁派生子代理或工作流，只读取下方 diff 文件后立即输出单个 JSON 对象。',
          '',
          `baseSha: ${request.baseSha}`,
          `targetCommitSha: ${request.targetCommitSha}`,
          `改动文件：${request.changedFiles.length ? request.changedFiles.join(', ') : '（无）'}`,
          ...(request.checklist.length
            ? ['评审关注点：', ...request.checklist.map(item => `- ${item}`)]
            : []),
          '',
          `完整 git diff 位于 ${diffPath}，请只读取该文件，不要修改任何文件。`,
        ].join('\n');
        // prompt 同样落在临时目录里，argv 里只留固定指令与两个绝对路径，
        // 避免超长 prompt 撞命令行上限。
        await writeFile(promptPath, prompt, 'utf8');

        // 若直连 ANTHROPIC_BASE_URL 存活，优先走 headless `claude --permission-mode plan`；
        // 若直连端点未启动/不可达（例如本地仅通过 T3 Code 网关访问模型），则改由 T3 在同一
        // 隔离空临时目录 `staging` 中运行一次性只读评审并经 `thread show` 读回助手 JSON 结论，
        // 避免 headless claude 对死端口无限重试直至 1800s 超时。
        let stdout: string;
        const directReady = await isHttpEndpointReachable(reviewEnv.ANTHROPIC_BASE_URL, request.signal);
        if (directReady) {
          await request.onProgress?.({
            executor: 'local-cli',
            phase: 'code-review',
            status: 'running',
            harness: request.harness ?? spec.harness,
            model: spec.model,
            effort: spec.effort ?? null,
          });
          try {
            stdout = await reviewRun([
              harnessBinary,
              ...buildProductionReviewArgv(promptPath, diffPath),
            ], { cwd: staging, timeout: request.timeoutMs, signal: request.signal });
            await request.onProgress?.({
              executor: 'local-cli',
              phase: 'code-review',
              status: 'completed',
              harness: request.harness ?? spec.harness,
              model: spec.model,
              effort: spec.effort ?? null,
            });
          } catch (error) {
            await request.onProgress?.({
              executor: 'local-cli',
              phase: 'code-review',
              status: 'failed',
              harness: request.harness ?? spec.harness,
              model: spec.model,
              effort: spec.effort ?? null,
              detail: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        } else {
          const reviewOrder: WorkOrder = {
            id: `code-review:${request.targetCommitSha.slice(0, 12)}`,
            stage: 'code-review',
            title: `只读评审 ${request.targetCommitSha.slice(0, 12)}`,
            label: `只读评审 ${request.targetCommitSha.slice(0, 12)}`,
            cwd: staging,
            prompt: `请只读取当前目录的 ${promptPath} 与 ${diffPath}，严禁修改任何文件、严禁派生子代理，直接输出单个 JSON 对象。`,
          };
          await request.onProgress?.({
            executor: 't3',
            phase: 'code-review',
            status: 'starting',
            harness: spec.harness,
            model: spec.model,
            effort: spec.effort ?? null,
            detail: `启动 T3 只读评审会话（${request.targetCommitSha.slice(0, 12)}）`,
          });
          const started = await executor.start(reviewOrder, spec);
          if (started.status === 'unknown' || !started.projectId || !started.sessionId) {
            await request.onProgress?.({
              executor: 't3',
              phase: 'code-review',
              status: 'unknown',
              sessionId: started.sessionId ?? null,
              projectId: started.projectId ?? null,
              harness: spec.harness,
              model: spec.model,
              effort: spec.effort ?? null,
              detail: started.reason ?? '缺少项目或会话标识',
            });
            throw new Error(`只读评审 T3 会话未能确认：${started.reason ?? '缺少项目或会话标识'}`);
          }
          await request.onProgress?.({
            executor: 't3',
            phase: 'code-review',
            status: 'running',
            sessionId: started.sessionId,
            projectId: started.projectId,
            harness: spec.harness,
            model: spec.model,
            effort: spec.effort ?? null,
          });
          const boundReview: WorkOrder = {
            ...reviewOrder,
            projectId: started.projectId,
            sessionId: started.sessionId,
          };
          const deadline = Date.now() + request.timeoutMs;
          for (;;) {
            request.signal.throwIfAborted();
            const receipt = await executor.inspect(boundReview);
            await request.onProgress?.({
              executor: 't3',
              phase: 'code-review',
              status: receipt.status,
              sessionId: started.sessionId,
              projectId: started.projectId,
              harness: spec.harness,
              model: spec.model,
              effort: spec.effort ?? null,
              detail: receipt.reason ?? null,
            });
            if (receipt.status === 'completed') break;
            if (receipt.status === 'failed' || receipt.status === 'cancelled') {
              throw new Error(`只读评审会话以 ${receipt.status} 结束${receipt.reason ? `：${receipt.reason}` : '。'}`);
            }
            if (Date.now() >= deadline) {
              await request.onProgress?.({
                executor: 't3',
                phase: 'code-review',
                status: 'failed',
                sessionId: started.sessionId,
                projectId: started.projectId,
                harness: spec.harness,
                model: spec.model,
                effort: spec.effort ?? null,
                detail: '只读评审会话超时未收敛',
              });
              throw new Error('只读评审会话超时未收敛。');
            }
            await pause(pollMs, request.signal);
          }
          const shown = JSON.parse(await run(
            [executable, cli, 'thread', 'show', '--json', '--messages', '20', started.sessionId],
            { cwd: staging, timeout: 30_000, signal: request.signal },
          )) as { messages?: Array<{ role?: string; text?: string }> };
          const assistantMsgs = (shown.messages ?? []).filter(m => m.role === 'assistant' && typeof m.text === 'string' && m.text.trim() !== '');
          const lastText = assistantMsgs.at(-1)?.text ?? '';
          if (lastText === '') throw new Error('只读评审会话未返回助手结论文本。');
          stdout = lastText;
        }
        // 结论必须过严格结构校验：区间绑定、P0 与 readyToMerge 互斥都在这里查死。
        return assertCodeReviewOutcome(jsonObjectOf(stdout), {
          baseSha: request.baseSha,
          targetCommitSha: request.targetCommitSha,
        });
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// M4 / v13e ①：Worker 池运行时（心跳注册、僵尸租约回收、优雅排水）。
//
// 设计要点（每一条都是可观测的真实信号，不靠估计）：
// - 本进程用**唯一**的 `workerId` 注册：同 id 反复注册只是刷心跳，`started_at` 与
//   `draining`/`stopped` 状态不会被心跳悄悄改写（014 的 UPSERT 语义）。
// - 领单走 `claimFairStep`：能力亲和、`maxConcurrency`、排水期拒领三项判定都在
//   仓储的同一事务里完成，Worker 侧不再另写一份门槛。
// - 停机的两条路截然不同：排水**只停领新单**，在途步骤照常跑完，结束后
//   `markStopped` 交还仍持有的步骤；强制停止立刻中止在途执行，**不写伪造回执**，
//   租约自然过期后由既有回收分支接管，并如实计入 `abandoned`。
// ---------------------------------------------------------------------------

/** 默认并发度：单进程 8 路，运维可用 `AAP_WORKER_CONCURRENCY`（1..64）调高。 */
export const DEFAULT_WORKER_CONCURRENCY = 8;
/**
 * **整机**建议并发上限（默认值，不参与硬拒，只用于启动告警）：
 * `AAP_WORKER_COUNT × AAP_WORKER_CONCURRENCY` 超过它时打印
 * `worker.concurrency_above_vendor_limit`。按上游 90 并发池（50 Max + 4×10）预留 10 路给
 * 交互式派单与 RSI 突发，默认建议线为 80；运维可用 `AAP_VENDOR_CONCURRENCY_LIMIT` 显式覆盖
 * （例如常态只跑 Max 账号时设为 `50`）。
 *
 * 与 `WORKER_MAX_CONCURRENCY = 64` 不是同一件事：后者是**单进程**硬天花板（014 迁移
 * 的 `max_concurrency <= 64` 与之对齐，改它要动 TCB 与迁移），前者是整机运行建议值。
 */
export const WORKER_RECOMMENDED_CONCURRENCY = 80;
/** `AAP_VENDOR_CONCURRENCY_LIMIT` 显式覆盖的合法上界。 */
export const VENDOR_CONCURRENCY_CEILING = 1024;

/**
 * 解析整机建议并发上限：显式 `AAP_VENDOR_CONCURRENCY_LIMIT` 优先，空串或未设回退
 * `WORKER_RECOMMENDED_CONCURRENCY`（80），非法值 fail-closed 抛错。
 */
export function resolveRecommendedConcurrency(rawEnv: string | undefined): number {
  const raw = (rawEnv ?? '').trim();
  if (raw === '') return WORKER_RECOMMENDED_CONCURRENCY;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(
      `AAP_VENDOR_CONCURRENCY_LIMIT 必须是 1 到 ${VENDOR_CONCURRENCY_CEILING} 的整数，收到 ${JSON.stringify(rawEnv)}。`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > VENDOR_CONCURRENCY_CEILING) {
    throw new Error(
      `AAP_VENDOR_CONCURRENCY_LIMIT 必须是 1 到 ${VENDOR_CONCURRENCY_CEILING} 的整数，收到 ${JSON.stringify(rawEnv)}。`,
    );
  }
  return value;
}
/** 心跳周期。必须显著小于 `DEFAULT_STALE_AFTER_MS`，否则空闲 Worker 会被自己回收。 */
export const DEFAULT_WORKER_HEARTBEAT_MS = 5000;
/** 排水默认期限：到点仍有在途步骤就放弃它们（如实计数，绝不假装完成）。 */
export const DEFAULT_WORKER_DRAIN_DEADLINE_MS = 10 * 60_000;

/**
 * `pg.Pool` 上限的硬天花板。超过即拒绝启动，绝不因为一个环境变量把便携 PG 打爆。
 *
 * 设计稿曾写过「按上限截断并告警」，实现改成**显式报错**：截断会让运维以为自己
 * 配的 200 生效了，而实际池上限是 128——连接超时会表现成「莫名其妙的慢」，比
 * 启动就失败难查得多。
 */
export const POOL_MAX_CEILING = 128;
/**
 * 显式 `AAP_PG_POOL_MAX` 的合法下界（与设计稿 2.3 的 `1..128` 同口径）。
 *
 * 为什么不是 8：历史上多版本隔离预览会给单个预览实例硬编码 `AAP_PG_POOL_MAX=2`
 * （api + worker 各 2 条连接足够，避免打爆便携 PG），下界提到 8 会让预览启动直接抛错。
 * 预览子系统已移除（`975bc96`），但下界保持 1 仍有实际意义：小连接池（隔离测试库、
 * 单连接调试）必须能被显式配置，且 `resolvePoolMax` 的入参校验不应把合法值判成越界。
 */
export const POOL_MAX_FLOOR = 1;

/** `pg.Pool` 上限的装配口径；`worker` 分支要用到本进程的并发度。 */
export type PoolMode = 'api' | 'worker' | 'rsi' | 'migrate';

/**
 * 按运行模式计算 `pg.Pool` 上限，显式 `AAP_PG_POOL_MAX` 优先。
 *
 * 三个默认值互相配套：
 * - `api = 32`：一条领单事务 + 一条只读投影 + 并发的 HTTP 写入，还剩大量余量；
 * - `worker = max(32, min(100, concurrency + 12))`：`+12` 是留给「领单事务 + 心跳 +
 *   回收 + 排水收尾」的非执行连接。它必须小于真实并发，否则执行步骤会等连接而不是
 *   等模型；
 * - `rsi = 8` / `migrate = 2`：短事务只读投影与一次性迁移，保持 v13 的保守口径。
 *
 * 非法值一律**抛错**（fail-closed），不静默回落到默认值：运维显式写了
 * `AAP_PG_POOL_MAX=abc` 却拿到 32 个连接，比启动失败更难发现。空串视为未设置。
 */
export function resolvePoolMax(mode: PoolMode, workerConcurrency: number, rawEnv: string | undefined): number {
  const raw = (rawEnv ?? '').trim();
  if (raw !== '') {
    if (!/^[0-9]+$/.test(raw)) {
      throw new Error(`AAP_PG_POOL_MAX 必须是 ${POOL_MAX_FLOOR} 到 ${POOL_MAX_CEILING} 的整数，收到 ${JSON.stringify(rawEnv)}。`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < POOL_MAX_FLOOR || value > POOL_MAX_CEILING) {
      throw new Error(`AAP_PG_POOL_MAX 必须是 ${POOL_MAX_FLOOR} 到 ${POOL_MAX_CEILING} 的整数，收到 ${JSON.stringify(rawEnv)}。`);
    }
    return value;
  }
  switch (mode) {
    case 'api':
      return 32;
    case 'worker': {
      const concurrency = Number.isSafeInteger(workerConcurrency) && workerConcurrency >= 1 ? workerConcurrency : 1;
      return Math.max(32, Math.min(100, concurrency + 12));
    }
    case 'rsi':
      return 8;
    case 'migrate':
      return 2;
    default: {
      // 兜底分支保留 v13 的保守值；新增模式必须先在这里显式登记，绝不错用别的上限。
      const exhaustive: never = mode;
      throw new Error(`未知的池模式 ${String(exhaustive)}。`);
    }
  }
}

/**
 * 领单空转的等待时长（毫秒）：`400 + floor(random() * 200)`，即 `[400, 600)`。
 *
 * 只在 `claimFairStep` 返回 `null`（真的没单）时使用：固定 400ms 会让全部
 * `AAP_WORKER_COUNT × AAP_WORKER_CONCURRENCY` 个等待者在同一时刻醒来并同时打同一个
 * 队列（16–64 并发时形成周期性尖峰）。抖动只为削峰，正确性由 `SKIP LOCKED` 保证，
 * 因此这里不引入 `Math.random` 之外的随机源，也不改 SQL。
 *
 * 错误重试路径仍用固定 400ms：运维按错误日志判断真实故障时，「每次都是 400」是
 * 一个可读的信号，「每次都不一样」只会让人怀疑抖动本身有问题。
 */
export const CLAIM_IDLE_BASE_MS = 400;
export const CLAIM_IDLE_JITTER_MS = 200;

export function claimIdleDelayMs(random: () => number = Math.random): number {
  const sample = random();
  const bounded = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999999) : 0;
  return CLAIM_IDLE_BASE_MS + Math.floor(bounded * CLAIM_IDLE_JITTER_MS);
}

export function positiveIntegerEnv(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) return fallback;
  return value;
}

/** 安装期登记的发行 SHA；未设或格式非法时为空，绝不伪造版本。 */
export function releaseShaFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.AAP_RELEASE_SHA;
  return typeof raw === 'string' && /^[a-f0-9]{40}$/.test(raw) ? raw : null;
}

/** 本进程的 Worker 标识：`AAP_WORKER_ID` 显式覆盖，否则「主机-进程号-随机后缀」。 */
export function workerIdFor(env: NodeJS.ProcessEnv = process.env): string {
  const declared = (env.AAP_WORKER_ID ?? '').trim();
  if (declared !== '') return declared;
  const raw = `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  // 014 的 CHECK 要求 1..200；主机名理论上可能超长，超限时退化为纯随机标识。
  return raw.length <= 200 ? raw : `worker-${randomUUID()}`;
}

export interface WorkerRunSummary {
  readonly workerId: string;
  readonly claimed: number;
  readonly completed: number;
  readonly failed: number;
  /** 排水期限到达或强制停止时仍在跑的步骤数；非零表示这些步骤被如实放弃。 */
  readonly abandoned: number;
  /** `markStopped` 交还的、原本仍被本 Worker 持有的步骤数。 */
  readonly releasedStepCount: number;
  /** 正常收尾为 `stopped`；被 DB 外部回收或全槽异常退出为 `faulted`（进程须以非零退出码交由 Supervisor 重启）。 */
  readonly status: 'stopped' | 'faulted';
  /** 仅 `status === 'faulted'` 时给出具体故障原因。 */
  readonly faultReason?: string;
}

export interface WorkerPoolRuntime {
  readonly workerId: string;
  /** 排水完成、在途步骤结束并已 `markStopped` 之后才会 resolve。 */
  readonly done: Promise<WorkerRunSummary>;
  /** 请求排水：不再领新单，在途步骤照常完成，结束后转 `stopped`。 */
  requestDrain(): void;
  /** 立刻中止在途执行（不写伪造回执，租约到期后由回收分支接管）。 */
  forceStop(): void;
}

export interface StartWorkerPoolOptions {
  readonly tasks: PgTasks;
  readonly registry: PgWorkerRegistry;
  readonly backend: ExecutionBackend;
  readonly capabilities: readonly string[];
  readonly workerId?: string;
  readonly host?: string;
  readonly pid?: number;
  readonly maxConcurrency?: number;
  readonly releaseSha?: string | null;
  readonly heartbeatMs?: number;
  readonly staleAfterMs?: number;
  readonly drainDeadlineMs?: number;
  readonly leaseMs?: number;
  readonly drainSignal?: AbortSignal;
  readonly forceSignal?: AbortSignal;
  readonly log?: (event: Record<string, unknown>) => void;
  readonly onStepFinished?: (claim: Claim) => Promise<void> | void;
}

/**
 * 启动 Worker 池运行时。注册必须先成功：注册不上就不应该接单，否则领到的步骤
 * 会因为 `claimFairStep` 找不到 Worker 行而全部抛错。
 */
export async function startWorkerPool(options: StartWorkerPoolOptions): Promise<WorkerPoolRuntime> {
  const { tasks, registry, backend } = options;
  const workerId = options.workerId ?? workerIdFor();
  const host = options.host ?? hostname();
  const pid = options.pid ?? process.pid;
  const releaseSha = options.releaseSha ?? releaseShaFromEnv();
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_WORKER_CONCURRENCY;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_WORKER_HEARTBEAT_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const drainDeadlineMs = options.drainDeadlineMs ?? DEFAULT_WORKER_DRAIN_DEADLINE_MS;
  const leaseMs = options.leaseMs ?? 9000;
  const log = options.log ?? ((event: Record<string, unknown>) => console.log(JSON.stringify(event)));
  const capabilities = [...new Set(options.capabilities)];

  const heartbeatInput = (revive = false) => ({
    workerId, host, pid, capabilities, maxConcurrency,
    ...(releaseSha === null ? {} : { releaseSha }),
    metadata: { backend: backend.id, release: releaseSha },
    ...(revive ? { revive: true } : {}),
  });
  const initialRecord = await registry.registerOrHeartbeat(heartbeatInput());
  if (initialRecord.status !== 'active') {
    throw new Error(`Worker ${workerId} 启动注册返回非 active 状态（${initialRecord.status}），拒绝在已被回收/停机状态下运行。`);
  }
  log({ event: 'worker.registered', workerId, host, pid, capabilities, maxConcurrency, releaseSha });

  const drain = new AbortController();
  const force = new AbortController();
  let claimed = 0;
  let completed = 0;
  let failed = 0;
  let abandoned = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const slotCount = Math.max(1, maxConcurrency);
  let activeSlots = slotCount;
  let faultReason: string | undefined;
  const MAX_CONSECUTIVE_REVIVE_FAILURES = 3;
  let consecutiveReviveFailures = 0;
  let reviveInFlight: Promise<boolean> | null = null;

  function triggerFault(reason: string): void {
    if (faultReason) return;
    faultReason = reason;
    log({ event: 'worker.faulted', workerId, reason });
    force.abort(new Error(reason));
  }

  /**
   * Round 4 P1-2b：进程内自愈重注册。
   * 当存活 Worker 因瞬态 DB 抖动在库中被超时回收为 `stopped`（非本进程主动排水/强停，也非外部 `draining`），
   * 优先调用 `registerOrHeartbeat({ revive: true })` 就地恢复为 `active` 继续领单，避免退出连坐关停 API 及同机其他 Worker；
   * 仅当连续自愈重注册失败达到上限（3 次）时才触发 `triggerFault`。
   */
  function attemptSelfRevive(source: 'heartbeat' | 'keepalive'): Promise<boolean> {
    if (drain.signal.aborted || force.signal.aborted) return Promise.resolve(false);
    if (reviveInFlight) return reviveInFlight;
    const run = (async () => {
      try {
        const revived = await registry.registerOrHeartbeat(heartbeatInput(true));
        if (drain.signal.aborted || force.signal.aborted) return false;
        if (revived.status === 'active') {
          consecutiveReviveFailures = 0;
          log({ event: 'worker.self_revived', workerId, source });
          return true;
        }
        if (revived.status === 'draining' || (revived.status === 'stopped' && revived.metadata._drainRequested === true)) {
          consecutiveReviveFailures = 0;
          log({ event: 'worker.remote_drain_detected', workerId, source });
          requestDrain();
          return false;
        }
        consecutiveReviveFailures += 1;
        log({
          event: 'worker.revive_failed',
          workerId,
          source,
          attempt: consecutiveReviveFailures,
          maxAttempts: MAX_CONSECUTIVE_REVIVE_FAILURES,
          status: revived.status,
        });
        if (consecutiveReviveFailures >= MAX_CONSECUTIVE_REVIVE_FAILURES) {
          triggerFault(
            `Worker ${workerId} 连续 ${consecutiveReviveFailures} 次自愈重注册仍处于非 active 状态（${revived.status}），触发故障退出。`,
          );
        }
        return false;
      } catch (error) {
        if (drain.signal.aborted || force.signal.aborted) return false;
        consecutiveReviveFailures += 1;
        const reason = String((error as Error)?.message ?? error);
        log({
          event: 'worker.revive_failed',
          workerId,
          source,
          attempt: consecutiveReviveFailures,
          maxAttempts: MAX_CONSECUTIVE_REVIVE_FAILURES,
          reason,
        });
        if (consecutiveReviveFailures >= MAX_CONSECUTIVE_REVIVE_FAILURES) {
          triggerFault(`Worker ${workerId} 连续 ${consecutiveReviveFailures} 次自愈重注册失败（${reason}），触发故障退出。`);
        }
        return false;
      } finally {
        reviveInFlight = null;
      }
    })();
    reviveInFlight = run;
    return run;
  }

  function requestDrain(): void {
    if (drain.signal.aborted) return;
    drain.abort();
    void registry.requestDrain(workerId).catch(error => {
      log({
        event: 'worker.drain_request_failed', workerId,
        reason: String((error as Error)?.message ?? error),
      });
    });
    drainTimer = setTimeout(() => {
      if (force.signal.aborted) return;
      log({ event: 'worker.drain_timeout', workerId });
      force.abort(new Error('排水超期，放弃在途步骤。'));
    }, drainDeadlineMs);
    drainTimer.unref();
  }

  function forceStop(): void {
    force.abort(new Error('收到强制停止信号。'));
  }

  const heartbeatTimer = setInterval(() => {
    if (activeSlots <= 0 || force.signal.aborted) return;
    void registry.registerOrHeartbeat(heartbeatInput()).then(record => {
      // Round 4 P1-2b：若本 Worker 在 DB 中因超时抖动被回收为 stopped（非本进程主动排水/强停），
      // 先执行进程内自愈重注册（revive: true）原地恢复 active，不连坐关停 API 与其他 Worker；
      // 仅在连续自愈失败达上限（3 次）时才触发 faulted 退出。
      if (record.status === 'active') {
        consecutiveReviveFailures = 0;
      } else if (record.status === 'stopped') {
        if (!drain.signal.aborted && !force.signal.aborted) {
          void attemptSelfRevive('heartbeat');
        }
      } else if (record.status === 'draining') {
        if (!drain.signal.aborted) {
          log({ event: 'worker.remote_drain_detected', workerId });
          requestDrain();
        }
      } else if (!drain.signal.aborted && !force.signal.aborted) {
        triggerFault(`Worker ${workerId} 心跳检测到非预期状态（${String(record.status)}），触发故障退出。`);
      }
    }).catch(error => {
      // 心跳失败不中止在途执行（租约续期由 `tasks.renew` 独立维持），但必须可见。
      log({ event: 'worker.heartbeat_failed', workerId, reason: String((error as Error)?.message ?? error) });
    });
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  // 长步骤保活：`backend.execute` 可能一跑就是数十秒到几分钟，期间事件循环虽在
  // 跑，但 `registerOrHeartbeat` 这类重写入仍可能因为连接池被占而延迟。这里用
  // 只写 `last_heartbeat_at` 的轻量心跳按 `staleAfterMs/3` 的节奏独立刷新，保证
  // 「健康但正在跑长步骤」的 Worker 永远不会被 `reapDeadWorkerLeases` 误判为死亡
  // 并被强杀接管；它不碰 status/metadata/inflight，因此与排水/停机语义互不干扰。
  // `unref()` 保证保活定时器不会阻止进程优雅退出。
  const keepaliveMs = Math.max(1000, Math.min(10_000, Math.floor(staleAfterMs / 3)));
  let keepaliveStopped = false;
  const keepaliveTimer = setInterval(() => {
    if (keepaliveStopped || activeSlots <= 0 || force.signal.aborted) return;
    void registry.heartbeat(workerId).then(alive => {
      // 若轻量保活发现记录已变 stopped：非本进程主动排水/强停时先尝试进程内自愈重注册，
      // 恢复后继续保持轻量保活；仅在主动停机或连续自愈失败超限时停止。
      if (!alive) {
        if (drain.signal.aborted || force.signal.aborted) {
          keepaliveStopped = true;
        } else {
          void attemptSelfRevive('keepalive');
        }
      } else {
        consecutiveReviveFailures = 0;
      }
    }).catch(error => {
      log({ event: 'worker.keepalive_failed', workerId, reason: String((error as Error)?.message ?? error) });
    });
  }, keepaliveMs);
  keepaliveTimer.unref?.();

  // 只回收**失联** Worker（心跳超过阈值）的租约；本进程心跳新鲜，绝不会回收自己。
  const reapTimer = setInterval(() => {
    void registry.reapDeadWorkerLeases({ staleAfterMs }).then(outcome => {
      if (outcome.reapedWorkers.length === 0) return;
      log({
        event: 'worker.reaped', workerId,
        reapedWorkers: [...outcome.reapedWorkers].sort(),
        releasedStepCount: outcome.releasedStepCount,
      });
    }).catch(error => {
      log({ event: 'worker.reap_failed', workerId, reason: String((error as Error)?.message ?? error) });
    });
  }, Math.max(staleAfterMs, 1000));
  reapTimer.unref?.();

  const sleep = (ms: number, signal: AbortSignal) =>
    pause(ms, undefined, { signal }).catch(() => undefined);

  /**
   * 幂等回执落库（有界指数退避重试，绝不将成功 output 覆盖为 error，也绝不因 DB 瞬断杀死槽位循环）。
   */
  async function persistFinishWithRetry(
    claim: Claim,
    payload: { output: Awaited<ReturnType<ExecutionBackend['execute']>> } | { error: string },
  ): Promise<{ ok: true; wrote: boolean } | { ok: false; lastError: unknown }> {
    const maxAttempts = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const wrote = await tasks.finish(claim, payload);
        return { ok: true, wrote };
      } catch (error) {
        lastError = error;
        log({
          event: 'worker.finish_retry',
          workerId,
          stepId: claim.stepId,
          key: claim.key,
          attempt,
          maxAttempts,
          kind: 'output' in payload ? 'output' : 'error',
          reason: String((error as Error)?.message ?? error),
        });
        if (attempt < maxAttempts && !force.signal.aborted) {
          await sleep(100 * (2 ** (attempt - 1)), force.signal);
        }
      }
    }
    log({
      event: 'worker.finish_persist_failed',
      workerId,
      stepId: claim.stepId,
      key: claim.key,
      kind: 'output' in payload ? 'output' : 'error',
      reason: String((lastError as Error)?.message ?? lastError),
    });
    return { ok: false, lastError };
  }

  // 一个领取—执行循环。排水信号只阻止**领取**，在途执行继续跑完；
  // 任何瞬态 DB/网络异常都不得让槽位静默退出，仅在显式排水或强制停止时退出。
  async function loop(): Promise<void> {
    let consecutiveFinishFailures = 0;
    try {
      while (!drain.signal.aborted && !force.signal.aborted) {
        let claim: Claim | null;
        try {
          claim = await registry.claimFairStep({ workerId, leaseMs });
        } catch (error) {
          log({ event: 'worker.claim_failed', workerId, reason: String((error as Error)?.message ?? error) });
          await sleep(400, force.signal);
          continue;
        }
        if (!claim) {
          // 真的没单才抖动；错误重试路径保持固定 400ms（见 claimIdleDelayMs 的说明）。
          await sleep(claimIdleDelayMs(), force.signal);
          continue;
        }
        claimed += 1;
        const stale = new AbortController();
        const lease = new AbortController();
        const renewing = (async () => {
          while (!lease.signal.aborted) {
            await sleep(Math.max(1, Math.floor(leaseMs / 3)), lease.signal);
            if (lease.signal.aborted) return;
            if (!await tasks.renew(claim!, leaseMs)) {
              stale.abort(new Error('步骤租约已被他人接管。'));
              return;
            }
          }
        })().catch(error => {
          if (!lease.signal.aborted) stale.abort(error);
        });
        let wrote = false;
        let finishPersisted = true;
        try {
          // 将「步骤执行」与「回执写库」彻底解耦：执行成功后的回执写库失败绝不得覆盖为 error 回执。
          let execResult:
            | { ok: true; output: Awaited<ReturnType<ExecutionBackend['execute']>> }
            | { ok: false; error: unknown };
          try {
            const output = await backend.execute(claim, AbortSignal.any([force.signal, stale.signal]));
            execResult = { ok: true, output };
          } catch (error) {
            execResult = { ok: false, error };
          }

          if (execResult.ok) {
            const persisted = await persistFinishWithRetry(claim, { output: execResult.output });
            finishPersisted = persisted.ok;
            if (persisted.ok && persisted.wrote) {
              wrote = true;
              completed += 1;
            }
          } else if (force.signal.aborted) {
            // 强制停止绝不写伪造回执：租约到期后由既有「running 且租约过期」分支接管。
            abandoned += 1;
            log({ event: 'worker.step_abandoned', workerId, stepId: claim.stepId, key: claim.key });
          } else {
            const message = execResult.error instanceof Error ? execResult.error.message.slice(0, 400) : '步骤执行失败';
            const persisted = await persistFinishWithRetry(claim, { error: message });
            finishPersisted = persisted.ok;
            if (persisted.ok && persisted.wrote) {
              wrote = true;
              failed += 1;
            }
          }
        } finally {
          lease.abort();
          await renewing;
          // 只有真正写了回执的领取才摘掉所有权映射：强制放弃或回执写库失败的步骤保留映射，
          // 交由租约过期回收或 `markStopped` 精确回收，避免幽灵占用或伪造终态。
          if (wrote) {
            await registry.releaseStep(workerId, claim.stepId).catch(error => {
              log({
                event: 'worker.release_failed', workerId, stepId: claim.stepId,
                reason: String((error as Error)?.message ?? error),
              });
            });
            if (options.onStepFinished) {
              await Promise.resolve(options.onStepFinished(claim)).catch(error => {
                log({
                  event: 'worker.trace_archive_failed', workerId, taskId: claim.taskId, stepId: claim.stepId,
                  reason: String((error as Error)?.message ?? error),
                });
              });
            }
          }
        }
        if (!finishPersisted) {
          consecutiveFinishFailures += 1;
          const backoffMs = Math.min(5000, 400 * (2 ** Math.min(4, consecutiveFinishFailures - 1)));
          await sleep(backoffMs, force.signal);
        } else {
          consecutiveFinishFailures = 0;
        }
      }
    } catch (unexpectedError) {
      log({
        event: 'worker.slot_unexpected_exit',
        workerId,
        reason: String((unexpectedError as Error)?.message ?? unexpectedError),
      });
    } finally {
      activeSlots = Math.max(0, activeSlots - 1);
      if (activeSlots === 0 && !drain.signal.aborted && !force.signal.aborted) {
        log({ event: 'worker.all_slots_exited_unexpectedly', workerId });
        triggerFault(`Worker ${workerId} 全部消费槽位异常退出（activeSlots=0），触发故障退出。`);
      }
    }
  }

  // 托管进程可能在注册等待期间收到 EOF。开始领单前必须消费已到达的停止信号。
  options.drainSignal?.addEventListener('abort', requestDrain, { once: true });
  options.forceSignal?.addEventListener('abort', forceStop, { once: true });
  if (options.drainSignal?.aborted) requestDrain();
  if (options.forceSignal?.aborted) forceStop();
  const runtimes = Array.from({ length: slotCount }, () => loop());
  const all = Promise.all(runtimes).catch(() => undefined);

  const done = (async (): Promise<WorkerRunSummary> => {
    // 排水是正常收尾入口；强制停止也必须能收尾，否则调用方 `await done` 会永久挂起。
    // 两个信号任一触发就开始收尾，`markStopped` 保证注册行落到终态。
    if (!drain.signal.aborted && !force.signal.aborted) {
      await new Promise<void>(resolve => {
        drain.signal.addEventListener('abort', () => resolve(), { once: true });
        force.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    await all;
    // 收尾：先停保活与心跳，再落 `stopped` 终态；永不复活已停机记录。
    keepaliveStopped = true;
    clearInterval(keepaliveTimer);
    clearInterval(heartbeatTimer);
    clearInterval(reapTimer);
    clearTimeout(drainTimer);
    options.drainSignal?.removeEventListener('abort', requestDrain);
    options.forceSignal?.removeEventListener('abort', forceStop);
    const stopped = await registry.markStopped(workerId).catch(() => ({
      workerId, status: 'stopped' as const, releasedStepCount: 0, inflight: 0,
    }));
    const finalStatus = faultReason ? ('faulted' as const) : ('stopped' as const);
    log({
      event: faultReason ? 'worker.stopped_faulted' : 'worker.stopped',
      workerId, claimed, completed, failed,
      abandoned, releasedStepCount: stopped.releasedStepCount,
      ...(faultReason ? { faultReason } : {}),
    });
    return {
      workerId, claimed, completed, failed, abandoned,
      releasedStepCount: stopped.releasedStepCount,
      status: finalStatus,
      ...(faultReason ? { faultReason } : {}),
    };
  })();

  return { workerId, done, requestDrain, forceStop };
}

/**
 * 进程入口：只有被直接执行时才运行。
 *
 * 单测需要 import 这个模块来验证环境清洗与启动器解析，若导入即连数据库、还要求
 * `process.argv[2]` 是迁移参数，那些纯函数就永远不可测。判据是「本模块是否就是
 * 被 node 直接启动的入口脚本」，因此对 `dist/server/main.js` 与源码运行都成立。
 */
export function isEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined || argv1 === '') return false;
  try {
    const self = fileURLToPath(moduleUrl);
    if (resolve(argv1) === resolve(self)) return true;
    // Windows 上启动器可能给出不同大小写或 8.3 短名：用真实路径再核对一次，
    // 避免「服务静默不启动」这种最难发现的退化。
    const realSelf = realpathSync(self);
    const realArgv = realpathSync(resolve(argv1));
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realArgv.toLowerCase()
      : realSelf === realArgv;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const connectionString = process.env.AAP_DATABASE_URL;
  if (!connectionString || !['migrate', 'api', 'worker', 'rsi'].includes(mode ?? '')) {
    throw new Error('请设置 AAP_DATABASE_URL 并选择 migrate、api、worker 或 rsi。');
  }
  // 并发度先算出来：worker 模式的池上限要按它推导（`concurrency + 12`），而
  // `AAP_WORKER_CONCURRENCY` 的解析口径在 api / worker 两侧必须一致。
  const workerConcurrency = positiveIntegerEnv(
    process.env.AAP_WORKER_CONCURRENCY, DEFAULT_WORKER_CONCURRENCY, WORKER_MAX_CONCURRENCY,
  );
  // 池上限按模式计算：`AAP_PG_POOL_MAX` 显式覆盖优先（非法值直接抛错，绝不静默回落）。
  // 历史值 8 在 Worker 并发提到 8 之后会成为瓶颈（表现是 `connectionTimeoutMillis`
  // 超时而不是慢），因此按模式分别给出默认值。
  const opsToken = (process.env.AAP_OPS_TOKEN ?? '').trim() || undefined;
  const poolMode = mode as PoolMode;
  const poolMax = resolvePoolMax(poolMode, workerConcurrency, process.env.AAP_PG_POOL_MAX);
  const pool = new pg.Pool({ connectionString, max: poolMax, connectionTimeoutMillis: 5000 });
  const stop = new AbortController();
  const forceWorkerStop = new AbortController();
  const requestStop = () => stop.abort();
  const handleSignal = () => {
    if (mode === 'worker' && stop.signal.aborted) forceWorkerStop.abort();
    else requestStop();
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    if (mode === 'worker') process.on(signal, handleSignal);
    else process.once(signal, handleSignal);
  }
  const managed = process.env.AAP_MANAGED === '1';
  if (managed) {
    process.stdin.once('end', requestStop);
    process.stdin.resume();
  }
  pool.on('error', error => console.error('postgres idle client', error.message));
  console.log(JSON.stringify({
    event: 'pool.configured', mode: poolMode, max: poolMax, ceiling: POOL_MAX_CEILING,
  }));
  // 池上限与 PG 上限的一致性检查：仍是告警而非阻断（预览实例会临时占用连接，
  // 硬阻断会让预览根本起不来）。`AAP_PG_MAX_CONNECTIONS` 由启动器注入，Node 侧只读。
  if (mode === 'api' || mode === 'worker') {
    const pgCeiling = positiveIntegerEnv(process.env.AAP_PG_MAX_CONNECTIONS, 0, 10_000);
    if (pgCeiling > 0) {
      const workerCount = positiveIntegerEnv(process.env.AAP_WORKER_COUNT, 1, 16);
      const planned = workerCount * resolvePoolMax('worker', workerConcurrency, process.env.AAP_PG_POOL_MAX)
        + resolvePoolMax('api', workerConcurrency, process.env.AAP_PG_POOL_MAX) + 16;
      if (planned > pgCeiling) {
        console.log(JSON.stringify({
          event: 'pool.budget_warning', plannedPools: planned, maxConnections: pgCeiling,
          suggestion: `把 AAP_PG_MAX_CONNECTIONS 提到至少 ${planned}，或调低 AAP_WORKER_COUNT / AAP_WORKER_CONCURRENCY。`,
        }));
      }
    }
  }
  const recommendedConcurrency = resolveRecommendedConcurrency(process.env.AAP_VENDOR_CONCURRENCY_LIMIT);
  if (mode === 'worker' && (positiveIntegerEnv(process.env.AAP_WORKER_COUNT, 1, 16) * workerConcurrency)
    > recommendedConcurrency) {
    console.log(JSON.stringify({
      event: 'worker.concurrency_above_vendor_limit',
      workerCount: positiveIntegerEnv(process.env.AAP_WORKER_COUNT, 1, 16),
      workerConcurrency,
      recommended: recommendedConcurrency,
    }));
  }

  try {
    if (mode === 'migrate') {
      await migrate(pool);
      const { rows: legacy } = await pool.query(`
        SELECT 'dev_tracks' AS source, status, count(*)::int AS count FROM dev_tracks GROUP BY status
        UNION ALL
        SELECT 'integration_batches', status, count(*)::int FROM integration_batches GROUP BY status
        ORDER BY source, status
      `);
      const retiredTaskIds = await new PgTasks(pool).retireWorkflowTasks(RETIRED_WORKFLOWS);
      if (legacy.length || retiredTaskIds.length) {
        console.log(JSON.stringify({ event: 'workflow.retirement', retiredTaskIds, legacy }));
      }
      console.log('Database migration verified');
    } else {
      const runRoot = process.env.AAP_ACP_RUN_ROOT;
      const title = process.env.AAP_SOURCE_TITLE ?? 'ACP 母片';
      const artifactDir = resolve(process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts');
      const tasks = new PgTasks(pool);
      const contexts = new PgSharedContext(pool);
      const approvals = new PgApprovals(pool);
      const rerun = new PgRerun(pool, tasks);
      // ③ 全链路 Trace 钻取：只读聚合入口。
      const traceTree = new PgTraceTree(pool);
      // ① 多 Worker 注册表：api 与 worker 都装配同一份仓储，两侧读的是同一批真实
      // `worker_heartbeats` 行，因此运维看到的列表就是 Worker 自己在写的那份。
      const workers = new PgWorkerRegistry(pool);
      // 工作流统一来自两层目录：仓库共享 workflows/ + 本机 ~/.local/share/aap/workflows/
      // （同 key 本机覆盖共享；可选 AAP_CODE_DELIVERY_CATALOG 单文件继续兼容叠加）。
      // 不再装配历史硬编码内置工作流。
      const endpoint = {
        home: process.env.AAP_RSI_T3_HOME ?? '',
        executable: process.env.AAP_RSI_T3_EXE ?? '',
        cli: process.env.AAP_RSI_T3_CLI ?? '',
      };
      const hasDefaultT3Endpoint =
        isAbsolute(endpoint.home) && isAbsolute(endpoint.executable) && isAbsolute(endpoint.cli);
      const catalogInspection: WorkflowCatalogInspection = await inspectWorkflowCatalog({
        env: process.env,
        ...(hasDefaultT3Endpoint ? { endpoint } : {}),
      });
      const snapshots = catalogInspection.workflows
        .filter(item => item.enabled)
        .map(item => item.snapshot);
      const skippedInvalidCount = catalogInspection.skippedInvalid?.length ?? 0;
      const catalogConfigured = Boolean(
        catalogInspection.sharedDir || catalogInspection.localDir || process.env.AAP_CODE_DELIVERY_CATALOG?.trim(),
      );
      // Round 4 P0-3：只要配置/启用了工作流目录，无论 skippedInvalidCount 是否 > 0（含空目录或全部被禁用），
      // 只要 loadedWorkflows === 0，健康探针一律 fail-closed 返回 503！
      const workflowCatalogHealth = catalogConfigured && snapshots.length === 0
        ? {
            ok: false,
            loadedCount: 0,
            skippedInvalidCount,
            reason: skippedInvalidCount > 0
              ? `工作流目录全部拒载导致零可用工作流（跳过 ${skippedInvalidCount} 项无效定义），请检查工作流配置。`
              : '工作流目录已配置但未加载到任何可用工作流（目录为空或全部被禁用），请检查工作流目录配置。',
          }
        : {
            ok: true,
            loadedCount: snapshots.length,
            skippedInvalidCount,
          };
      const deliveryEnabled = process.env.AAP_CODE_DELIVERY_ENABLED === '1';
      const deliveryRoot = process.env.AAP_CODE_DELIVERY_REPO
        || process.env.AAP_CODE_REPO_ROOT
        || resolve('.');
      if (deliveryEnabled && (!isAbsolute(deliveryRoot) || (process.env.AAP_EXECUTION_BACKEND ?? 'local') !== 'local')) {
        throw new Error('代码交付需要绝对 AAP_CODE_DELIVERY_REPO 和本机 Worker。');
      }
      if (mode === 'api') {
        const port = Number(process.env.AAP_PORT ?? DEFAULT_PRODUCTION_PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AAP_PORT 必须是有效端口。');
        const watchdogEnabled = (process.env.AAP_WATCHDOG_ENABLED ?? '1').trim() !== '0';
        const watchdog = watchdogEnabled
          ? new ControlPlaneWatchdog(watchdogOptionsFromEnv({
            pool,
            workers,
            artifactDir,
            onLog: entry => console.log(JSON.stringify(entry)),
          }, process.env))
          : null;
        const app = await createApi(tasks, null, {
          port, artifactDir,
          contexts, approvals, rerun, traceTree,
          includeBuiltinWorkflows: false,
          workflows: snapshots.map(snapshot => ({
            title: snapshot.title,
            inputSchema: codeDeliveryInput,
            flow: snapshotWorkflow(snapshot),
            accepts: acceptsDeliveryInput,
          })),
          workers,
          workflowCatalogHealth,
          observabilityPool: pool,
          ...(watchdog ? { watchdogSnapshot: () => watchdog.snapshot() } : {}),
          ...(opsToken === undefined ? {} : { opsToken }),
        });
        try {
          await app.listen({ host: '127.0.0.1', port });
          watchdog?.start();
          if (!stop.signal.aborted) {
            await new Promise<void>(done => stop.signal.addEventListener('abort', () => done(), { once: true }));
          }
        } finally {
          await watchdog?.stop();
          await app.close();
        }
      } else {
        const name = process.env.AAP_EXECUTION_BACKEND ?? 'local';
        if (name !== 'local' && name !== 'herdr') throw new Error('AAP_EXECUTION_BACKEND 只支持 local 或 herdr。');
        const options = {
          // Only ACP capabilities read this root; non-ACP steps never touch it.
          runRoot: resolve(runRoot ?? '.'), title, artifactDir,
          ffmpeg: process.env.AAP_FFMPEG ?? 'ffmpeg', ffprobe: process.env.AAP_FFPROBE ?? 'ffprobe',
        };
        const allNodesHaveT3 = snapshots.length > 0 && snapshots.every(snapshot =>
          snapshot.nodes.every(node =>
            [node.t3, ...(node.backupT3 ?? [])].every(t3 =>
              isAbsolute(t3.endpoint?.home ?? endpoint.home)
              && isAbsolute(t3.endpoint?.executable ?? endpoint.executable)
              && isAbsolute(t3.endpoint?.cli ?? endpoint.cli),
            ),
          ),
        );
        let composedTransport: ((provider: T3Provider, overrideEffort?: string) => ReturnType<typeof createT3DeliveryTransport>) | undefined;
        if (snapshots.length > 0 && (deliveryEnabled || allNodesHaveT3)) {
          for (const snapshot of snapshots) for (const node of snapshot.nodes) {
            for (const candidate of [node.t3, ...(node.backupT3 ?? [])]) {
              createT3DeliveryTransport(process.env, candidate);
              if (candidate.singleAgentPolicy) {
                await assertSingleAgentProvider(candidate.endpoint?.home ?? endpoint.home, candidate.instance);
              }
            }
          }
          composedTransport = (provider: T3Provider, overrideEffort?: string) =>
            createT3DeliveryTransport(process.env, provider, overrideEffort);
        } else if (snapshots.length > 0) {
          console.log(JSON.stringify({
            event: 'worker.t3_not_configured',
            workflows: snapshots.map(snapshot => snapshot.key),
            hint: '未配置 AAP_RSI_T3_HOME / AAP_RSI_T3_EXE / AAP_RSI_T3_CLI，Worker 暂不挂载组合代码交付执行能力。',
          }));
        }
        const capabilities = new Map([
          ...(composedTransport ? codeDeliveryCapabilities({
            tasks,
            repoRoot: resolve(deliveryRoot),
            artifactDir,
            composedTransport,
          }) : []),
        ]);
        const backend = name === 'herdr'
          ? await herdrBackend(process.env.AAP_HERDR_ENDPOINT ?? '', fileURLToPath(new URL('./step.js', import.meta.url)), options)
          : localBackend(capabilities);
        console.log(JSON.stringify({ event: 'worker.started', backend: backend.id }));
        // ① 能力集合直接取自本进程真正装配的能力名：未挂载的能力绝不注册，否则会
        // 领到「已注册但本进程跑不了」的步骤，把它直接打成 failed。
        const traceArchiveRootEnv = process.env.AAP_TRACE_ARCHIVE_ROOT ?? process.env.AAP_LLM_ARCHIVE_ROOT;
        const traceArchiveRoot = traceArchiveRootEnv?.trim().toLowerCase() === 'off'
          ? null
          : resolve(traceArchiveRootEnv?.trim() || join(homedir(), '.local', 'share', 'aap', 'traces'));
        const runtime = await startWorkerPool({
          tasks, registry: workers, backend,
          capabilities: [...capabilities.keys()],
          // 并发度与 `pg.Pool` 上限共用同一个解析结果：两处各算一次会让
          // 「池按 20 算、Worker 按 8 跑」这类错配无人察觉。
          maxConcurrency: workerConcurrency,
          heartbeatMs: positiveIntegerEnv(process.env.AAP_WORKER_HEARTBEAT_MS, DEFAULT_WORKER_HEARTBEAT_MS, 60_000),
          drainDeadlineMs: positiveIntegerEnv(
            process.env.AAP_WORKER_DRAIN_DEADLINE_MS, DEFAULT_WORKER_DRAIN_DEADLINE_MS, 3_600_000,
          ),
          drainSignal: stop.signal,
          forceSignal: forceWorkerStop.signal,
          ...(process.env.AAP_WORKER_ID ? { workerId: process.env.AAP_WORKER_ID } : {}),
          ...(traceArchiveRoot
            ? {
                onStepFinished: async claim => {
                  const detail = await tasks.snapshot(claim.taskId);
                  const status = detail.task.status;
                  if (status !== 'review' && status !== 'delivered' && status !== 'failed' && status !== 'rejected') {
                    return;
                  }
                  const snapshot = await traceTree.readTraceTree(claim.taskId);
                  await exportTraceTreeToDevArchive(traceArchiveRoot, snapshot);
                },
              }
            : {}),
        });
        const summary = await runtime.done;
        if (summary.status === 'faulted') {
          process.exitCode = 1;
        } else if (managed && process.env.AAP_SERVICE_INSTANCE_ID
          && (summary.abandoned > 0 || forceWorkerStop.signal.aborted)) {
          process.exitCode = 1;
        }
      }
    }
  } finally {
    try {
      await pool.end();
    } finally {
      process.off('SIGINT', handleSignal);
      process.off('SIGTERM', handleSignal);
      if (managed) {
        process.stdin.off('end', requestStop);
        process.stdin.pause();
      }
    }
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) await main();
