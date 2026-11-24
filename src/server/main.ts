import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, type Claim, type ExecutionBackend } from '@aap/core';
import { herdrBackend } from '../execution/herdr.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { jsonlCapabilities } from '../local/workflow.ts';
import { llmBriefCapabilities } from '../local/llm-workflow.ts';
import { llmTournamentCapabilities } from '../local/llm-tournament-workflow.ts';
import { leadOrchestrateCapabilities } from '../orchestration/lead.ts';
import {
  DEFAULT_CODE_EFFORT, DEFAULT_CODE_HARNESS, assertCodeReviewOutcome, buildSanitizedHarnessEnv,
  codeReviewCapabilities, codeWorktreeCapabilities, headlessReviewArgs, markPreserveWorktreeError,
  type CodeExecuteRequest, type CodeReviewExecutor, type CodeWorkflowExecutor,
} from '../orchestration/code-workflow.ts';
import { PgApprovals } from '../postgres/approvals.ts';
import { PgAutoPolicy } from '../postgres/auto-policy.ts';
import { PgSharedContext } from '../postgres/context.ts';
import { PgDevTracks } from '../postgres/dev-tracks.ts';
import { migrate } from '../postgres/migrate.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks } from '../postgres/tasks.ts';
import { PgTraceTree } from '../postgres/trace-tree.ts';
import { runIntegrationBatch } from '../orchestration/integration.ts';
import {
  DEFAULT_MAX_PREVIEW_INSTANCES, DEFAULT_PRODUCTION_PORT, MAX_PREVIEW_INSTANCES, TrackPreviewManager,
} from '../orchestration/track-preview.ts';
import {
  DEFAULT_STALE_AFTER_MS, PgWorkerRegistry, WORKER_MAX_CONCURRENCY,
} from '../postgres/workers.ts';
import {
  DomainPluginError, buildPluginWorkflows, loadDomainPlugins,
  type DomainPluginRegistry, type LoadedDomainPlugin, type RejectedDomainPlugin,
} from '../plugins/registry.ts';
import {
  DEEPSEEK_MODEL, assertHarness, createT3Executor, type AgentExecutor, type HarnessSpec, type WorkOrder,
} from '../rsi/executor.ts';
import { createApi, type IntegrationRunner } from './http.ts';
import { runRsi } from '../rsi/runner.ts';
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

// Windows 上所有外部命令都必须走本机启动器：它用 CREATE_NO_WINDOW 持有真实子进程，
// 保证后台不弹控制台，超时也由 Python 侧先于 Node 触发。POSIX 直接 execFile。
// 两条分支都接 AbortSignal：租约失效或进程收到 SIGINT 时，子进程必须立刻结束，
// 而不是拖到整个超时窗口耗尽。
//
// 子进程环境一律由调用方显式给出（`buildProductionCodeEnv` 的产物），绝不隐式继承
// `process.env`：编码与评审是能读文件、能跑命令的 agent，数据库口令与平台密钥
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
      const { stdout } = await exec(program, [...args], {
        ...post, timeout, ...(options.signal ? { signal: options.signal } : {}),
      });
      return stdout.trim();
    } catch (error) {
      // 取消时抛出取消原因本身，让上层看到「已取消」而不是一条伪造的命令失败。
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      const err = error as { stderr?: unknown; message?: string };
      const stderrText = typeof err.stderr === 'string' ? err.stderr.trim() : '';
      if (stderrText !== '') {
        const tail = stderrText.length > 600 ? stderrText.slice(-600) : stderrText;
        throw new Error(`外部命令执行失败（${program.split(/[\\/]/).pop() ?? program}）：${tail}`);
      }
      throw error;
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

export function createCodeExecutors(env: NodeJS.ProcessEnv): {
  codeExecutor: CodeWorkflowExecutor;
  reviewExecutor: CodeReviewExecutor;
} {
  const executable = env.AAP_RSI_T3_EXE ?? '';
  const cli = env.AAP_RSI_T3_CLI ?? '';
  const provider = env.AAP_RSI_T3_PROVIDER ?? '';
  if (!isAbsolute(executable) || !isAbsolute(cli) || provider === '') {
    throw new Error('受控编码需要 AAP_RSI_T3_EXE、AAP_RSI_T3_CLI 绝对路径与 AAP_RSI_T3_PROVIDER。');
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
      const started = await executor.start(workOrder, spec);
      if (started.status === 'unknown') {
        throw new Error(`受控编码会话未能确认：${started.reason ?? '外部会话状态未知'}`);
      }
      if (!started.projectId || !started.sessionId) {
        throw new Error('受控编码会话缺少项目或会话标识，拒绝在无对账依据时推进。');
      }
      const bound: WorkOrder = { ...workOrder, projectId: started.projectId, sessionId: started.sessionId };
      // T3 会话是异步的：必须等到终态，否则后续的 git 证据校验会读到空改动并把
      // 一次仍在运行的编码误判为失败。
      const deadline = Date.now() + request.timeoutMs;
      for (;;) {
        request.signal.throwIfAborted();
        const receipt = await executor.inspect(bound);
        if (receipt.status === 'completed') return;
        if (receipt.status === 'failed' || receipt.status === 'cancelled') {
          throw new Error(`受控编码会话以 ${receipt.status} 结束${receipt.reason ? `：${receipt.reason}` : '。'}`);
        }
        if (Date.now() >= deadline) {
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
          stdout = await reviewRun([
            harnessBinary,
            ...buildProductionReviewArgv(promptPath, diffPath),
          ], { cwd: staging, timeout: request.timeoutMs, signal: request.signal });
        } else {
          const reviewOrder: WorkOrder = {
            id: `code-review:${request.targetCommitSha.slice(0, 12)}`,
            stage: 'code-review',
            title: `只读评审 ${request.targetCommitSha.slice(0, 12)}`,
            label: `只读评审 ${request.targetCommitSha.slice(0, 12)}`,
            cwd: staging,
            prompt: `请只读取当前目录的 ${promptPath} 与 ${diffPath}，严禁修改任何文件、严禁派生子代理，直接输出单个 JSON 对象。`,
          };
          const started = await executor.start(reviewOrder, spec);
          if (started.status === 'unknown' || !started.projectId || !started.sessionId) {
            throw new Error(`只读评审 T3 会话未能确认：${started.reason ?? '缺少项目或会话标识'}`);
          }
          const boundReview: WorkOrder = {
            ...reviewOrder,
            projectId: started.projectId,
            sessionId: started.sessionId,
          };
          const deadline = Date.now() + request.timeoutMs;
          for (;;) {
            request.signal.throwIfAborted();
            const receipt = await executor.inspect(boundReview);
            if (receipt.status === 'completed') break;
            if (receipt.status === 'failed' || receipt.status === 'cancelled') {
              throw new Error(`只读评审会话以 ${receipt.status} 结束${receipt.reason ? `：${receipt.reason}` : '。'}`);
            }
            if (Date.now() >= deadline) {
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

/**
 * 领域插件目录的启动装配（M4 / v13e ③）。
 *
 * 边界（三条都 fail-closed 但**不阻塞主服务启动**）：
 * 1. 插件根目录不存在 → 视为空目录（`{ plugins: [], rejected: [] }`），不是错误：
 *    绝大多数部署不带 `plugins/`，把「没有插件」当成启动失败会让服务装不起来。
 * 2. 单个插件被拒载（清单非法、入口被篡改、`external-action` 缺审批+账本守卫）→
 *    只进 `rejected` 并在日志里点名原因码，其余合法插件照常加载。
 * 3. 根目录存在但根本不是目录（例如误建成一个文件）→ 抛错，因为那是配置错误，
 *    静默当成「没有插件」会让运维以为插件已经被加载了。
 *
 * `external-action` 插件目前没有可注入的审批+账本守卫（装配侧还没有对应实现），
 * 因此它们一律被明确拒载并记入 `rejected`，绝不注册成一条「能派单但跑起来才报错」
 * 的工作流。
 */
export interface StartupPlugins {
  /** 只读目录投影：已加载的插件与被拒载目录（含原因码）。 */
  readonly registry: DomainPluginRegistry;
  /** 可注册进平台工作流的标准定义与能力映射；`external-action` 插件一律不在其中。 */
  readonly workflows: ReturnType<typeof buildPluginWorkflows>;
}

export async function loadPluginsForStartup(
  pluginsDir: string,
  options: { artifactDir: string; baseEnv?: NodeJS.ProcessEnv } = { artifactDir: '' },
): Promise<StartupPlugins> {
  const empty: StartupPlugins = {
    registry: { plugins: [], rejected: [] },
    workflows: { workflows: [], capabilities: new Map() },
  };
  const root = resolve(pluginsDir);
  // 目录不存在 = 本次部署不带插件。这是最常见的情况，不是错误。
  if (!existsSync(root)) return empty;
  const registry = await loadDomainPlugins(root);
  const rejected: RejectedDomainPlugin[] = [...registry.rejected];
  const accepted: LoadedDomainPlugin[] = [];
  for (const plugin of registry.plugins) {
    // `external-action` 注册时必须带经人工审批与 PgLedger 的守卫。装配侧没有该守卫，
    // 因此显式拒载（记入 `rejected`），而不是让 `buildPluginWorkflows` 整批抛错、
    // 把同目录下合法的只读插件一起拖下水。
    if (plugin.manifest.kind === 'external-action') {
      rejected.push({
        dir: plugin.pluginDirName,
        pluginId: plugin.manifest.pluginId,
        reason: 'external_action_guard_required',
        detail: `${plugin.manifest.workflow} 是 external-action 插件，装配侧未提供经审批与账本守卫，未注册`,
      });
      continue;
    }
    accepted.push(plugin);
  }
  // baseEnv 只为测试与发行动态注入（pythonw / launcher / nodeExecPath 的默认来源）。
  const built = buildPluginWorkflows(accepted, {
    artifactDir: options.artifactDir,
    ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
  });
  return {
    registry: { plugins: accepted, rejected },
    workflows: built,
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
 * 为什么不是 8：`track-preview.ts` 的 `buildPreviewEnv` **硬编码**给预览实例
 * `AAP_PG_POOL_MAX=2`（「api + worker 各 2 条连接足够，避免打爆便携 PG」）。把下界
 * 提到 8 会让每一次预览启动都在 `resolvePoolMax` 抛错——实测
 * `dev-tracks-preview.test.ts` 的两个并行预览用例立即失败。要改成 8 必须先改那个
 * 硬编码的 2，而 `src/orchestration/track-preview.ts` 不在本工单的白名单里。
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
  readonly status: 'stopped';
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

  const heartbeatInput = () => ({
    workerId, host, pid, capabilities, maxConcurrency,
    ...(releaseSha === null ? {} : { releaseSha }),
    metadata: { backend: backend.id, release: releaseSha },
  });
  await registry.registerOrHeartbeat(heartbeatInput());
  log({ event: 'worker.registered', workerId, host, pid, capabilities, maxConcurrency, releaseSha });

  const drain = new AbortController();
  const force = new AbortController();
  let claimed = 0;
  let completed = 0;
  let failed = 0;
  let abandoned = 0;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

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
    void registry.registerOrHeartbeat(heartbeatInput()).catch(error => {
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
    if (keepaliveStopped) return;
    void registry.heartbeat(workerId).then(alive => {
      // 记录已被停机（本进程排水收尾或他人回收）：停止保活，绝不复活。
      if (!alive) keepaliveStopped = true;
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

  // 一个领取—执行循环。排水信号只阻止**领取**，在途执行继续跑完。
  async function loop(): Promise<void> {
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
      try {
        const output = await backend.execute(claim, AbortSignal.any([force.signal, stale.signal]));
        wrote = await tasks.finish(claim, { output });
        if (wrote) completed += 1;
      } catch (error) {
        if (force.signal.aborted) {
          // 强制停止绝不写伪造回执：租约到期后由既有「running 且租约过期」分支接管。
          abandoned += 1;
          log({ event: 'worker.step_abandoned', workerId, stepId: claim.stepId, key: claim.key });
        } else {
          const message = error instanceof Error ? error.message.slice(0, 400) : '步骤执行失败';
          wrote = await tasks.finish(claim, { error: message });
          if (wrote) failed += 1;
        }
      } finally {
        lease.abort();
        await renewing;
        // 只有真正写了回执的领取才摘掉所有权映射：强制放弃的步骤必须保留映射，
        // 交给 `markStopped` 的租约交还路径精确回收。
        if (wrote) {
          await registry.releaseStep(workerId, claim.stepId).catch(error => {
            log({
              event: 'worker.release_failed', workerId, stepId: claim.stepId,
              reason: String((error as Error)?.message ?? error),
            });
          });
        }
      }
    }
  }

  // 托管进程可能在注册等待期间收到 EOF。开始领单前必须消费已到达的停止信号。
  options.drainSignal?.addEventListener('abort', requestDrain, { once: true });
  options.forceSignal?.addEventListener('abort', forceStop, { once: true });
  if (options.drainSignal?.aborted) requestDrain();
  if (options.forceSignal?.aborted) forceStop();
  const runtimes = Array.from({ length: Math.max(1, maxConcurrency) }, () => loop());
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
    const stopped = await registry.markStopped(workerId);
    log({
      event: 'worker.stopped', workerId, claimed, completed, failed,
      abandoned, releasedStepCount: stopped.releasedStepCount,
    });
    return {
      workerId, claimed, completed, failed, abandoned,
      releasedStepCount: stopped.releasedStepCount, status: 'stopped',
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
      console.log('Database migration verified');
    } else if (mode === 'rsi') {
      await runRsi(pool, stop.signal);
    } else {
      const runRoot = process.env.AAP_ACP_RUN_ROOT;
      // ACP is optional: without AAP_ACP_RUN_ROOT the API/Worker still serve the
      // non-ACP workflow. Configured machines keep the exact existing behaviour.
      const title = process.env.AAP_SOURCE_TITLE ?? 'ACP 母片';
      const source = runRoot ? await readSource(runRoot, title) : null;
      const artifactDir = resolve(process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts');
      const tasks = new PgTasks(pool);
      const contexts = new PgSharedContext(pool);
      const approvals = new PgApprovals(pool);
      const rerun = new PgRerun(pool, tasks);
      // ③ 全链路 Trace 钻取与 ② 分级自动放行策略：两侧都要装配，api 提供读写入口，
      // worker 侧只在自动放行评估入口使用同一份仓储，保证判定口径一致。
      const traceTree = new PgTraceTree(pool);
      const autoPolicy = new PgAutoPolicy(pool);
      // ① 多 Worker 注册表：api 与 worker 都装配同一份仓储，两侧读的是同一批真实
      // `worker_heartbeats` 行，因此运维看到的列表就是 Worker 自己在写的那份。
      const workers = new PgWorkerRegistry(pool);
      // 受控编码 / 只读评审需要 git 基线与 T3 执行入口；未显式开启时 API 不暴露这两条
      // 工作流、Worker 也不挂载对应能力，避免在隔离环境里静默接单后卡在执行期。
      const codeWorkflowEnabled = process.env.AAP_CODE_WORKFLOW_ENABLED === '1';
      // ③ 领域插件：api 与 worker 都从同一个目录装配，因此「能派单」与「能执行」始终
      // 指向同一份插件清单；被拒载的插件在两侧都不可见、也不可执行。
      // 默认目录是仓库根下的 `plugins/`；`AAP_PLUGINS_DIR` 可指向别处，目录不存在
      // 视为「本次部署不带插件」，不是启动失败。
      const pluginsDir = process.env.AAP_PLUGINS_DIR ?? resolve('plugins');
      let plugins: StartupPlugins;
      try {
        plugins = await loadPluginsForStartup(pluginsDir, { artifactDir });
      } catch (error) {
        // 插件根存在但不可用（不是目录、权限不足）属于配置错误：必须显式失败，
        // 绝不静默当成「没有插件」，那样运维会以为插件已经加载。
        throw new Error(
          `领域插件目录 ${pluginsDir} 无法装配：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      for (const plugin of plugins.workflows.workflows) {
        console.log(JSON.stringify({ event: 'plugin.loaded', workflow: plugin.key, title: plugin.title }));
      }
      for (const rejected of plugins.registry.rejected) {
        console.log(JSON.stringify({
          event: 'plugin.rejected', dir: rejected.dir, pluginId: rejected.pluginId,
          reason: rejected.reason, detail: rejected.detail,
        }));
      }
      if (mode === 'api') {
        // 端口缺省值只有一处权威：`track-preview.ts` 的 `DEFAULT_PRODUCTION_PORT`。
        // 预览引擎要避开「生产端口」，两边各写一个 8786 时，改端口会只改一半——
        // 预览反而跳到真实生产端口上去起服务。
        const port = Number(process.env.AAP_PORT ?? DEFAULT_PRODUCTION_PORT);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AAP_PORT 必须是有效端口。');
        // M5 ②③：开发版本仓储、隔离预览引擎与集成执行入口。
        //
        // 预览库的口径（`AAP_TEST_DATABASE_URL ?? AAP_PREVIEW_DATABASE_URL ?? AAP_DATABASE_URL`）
        // 刻意把测试库排在预览库**之前**：预览会 `CREATE SCHEMA aap_preview_*` 并跑迁移，
        // 落在测试库上是本机唯一的「一次性可丢」选择；生产库只通过最后一档兜底，且预览
        // 永远只用独立 schema（引擎侧强制断言 `current_schemas(false)`，绝不触碰 public）。
        const devTracks = new PgDevTracks(pool);
        const previewDatabaseUrl = (process.env.AAP_TEST_DATABASE_URL ?? '').trim()
          || (process.env.AAP_PREVIEW_DATABASE_URL ?? '').trim()
          || (process.env.AAP_DATABASE_URL ?? '').trim();
        // 引擎自己只认 `AAP_PREVIEW_DATABASE_URL ?? AAP_DATABASE_URL`；把解析好的三档口径
        // 归一成 `AAP_PREVIEW_DATABASE_URL` 再交给它，避免「装配侧读一个变量、引擎读另一个」
        // 出现两套结论。空串不注入，让引擎保持自己的 `database_url_missing` fail-closed。
        const previewBaseEnv: NodeJS.ProcessEnv = previewDatabaseUrl === ''
          ? process.env
          : { ...process.env, AAP_PREVIEW_DATABASE_URL: previewDatabaseUrl };
        const previewManager = new TrackPreviewManager({
          baseEnv: previewBaseEnv,
          productionPort: port,
          maxInstances: positiveIntegerEnv(
            process.env.AAP_MAX_PREVIEW_INSTANCES, DEFAULT_MAX_PREVIEW_INSTANCES, MAX_PREVIEW_INSTANCES,
          ),
        });
        // 集成执行入口：直接复用引擎的 `runIntegrationBatch`（不另写适配层）。
        // 回归库显式取自 `AAP_M5_REGRESSION_DATABASE_URL`：缺失时引擎自己 fail-closed，
        // 绝不回落到生产库。
        const integrationRunner = (input: Parameters<IntegrationRunner>[0]) => runIntegrationBatch({
          repoRoot: input.repoRoot,
          ...(input.installRoot === undefined ? {} : { installRoot: input.installRoot }),
          ...(input.regressionDatabaseUrl === undefined
            ? {}
            : { regressionDatabaseUrl: input.regressionDatabaseUrl }),
          store: devTracks,
          locks: rerun,
          batch: {
            batchId: input.batch.batchId,
            batchKey: input.batch.batchKey,
            baseSha: input.batch.baseSha,
            tracks: input.batch.tracks,
          },
          signal: input.signal,
        });
        const app = await createApi(tasks, source, {
          port, artifactDir, uiDir: process.env.AAP_UI_DIR ?? resolve('dist/uig'),
          contexts, approvals, rerun, traceTree, autoPolicy, enableCodeWorkflows: codeWorkflowEnabled,
          workers,
          // 插件只读目录投影：与 worker 侧同一份装配结果。
          plugins: plugins.registry,
          // 只读投影需要独立连接池：它要在自己的连接上开 REPEATABLE READ READ ONLY
          // 事务，不能借用写路径的连接语义。
          optimizerPool: pool,
          // 插件工作流的输入 Schema 与能力映射直接接进平台注册表，派单入口因此能
          // 发现并校验 `plugin.<id>.v<n>`，不需要在 HTTP 层再写一份。
          workflows: plugins.workflows.workflows.map(item => ({
            title: item.title,
            inputSchema: item.inputSchema,
            flow: item.flow,
            accepts: item.accepts,
          })),
          // M5 ②③：开发版本 / 预览 / 集成三块能力的装配结果。
          devTracks,
          previewManager,
          integrationRunner,
          // M6 Phase 0：两处只读遥测投影的真实来源。
          // - 连接池探针就是本进程在用的那个池：计数来自它的实时 getter，实例上限
          //   来自一次带缓存的只读 `SHOW max_connections`（读不到时为 null，不阻断）。
          // - 独立 UIG 活动指针由启动器写在可写宿主根的 `.local/releases/` 下；发行
          //   模式下 `AAP_RELEASE_ROOT` 是不可变目录，`defaultUigActiveFile` 会上推到
          //   宿主根，绝不把 `.local/` 建进发行目录。
          observabilityPool: pool,
          // M7 Wave 2A / RSI P0-5：高危运维写路由的独立凭据。显式透传（而不是依赖
          // `createApi` 自己去读 env）是为了让装配处一眼能看到这条凭据存在；未设置
          // 时传 `undefined`，`createApi` 仍会回落到 `AAP_OPS_TOKEN`，语义一致。
          ...(opsToken === undefined ? {} : { opsToken }),
        });
        // 预览库不是必配项：没有独立预览库时预览引擎仍装配（列表与创建可用），
        // 只是每次启停都会 fail-closed 报 `database_url_missing`，如实告诉调用方。
        if (previewDatabaseUrl === '') {
          console.log(JSON.stringify({
            event: 'preview.database_missing',
            detail: '未配置 AAP_TEST_DATABASE_URL / AAP_PREVIEW_DATABASE_URL，启动预览会 fail-closed。',
          }));
        }
        try {
          await app.listen({ host: '127.0.0.1', port });
          if (!stop.signal.aborted) {
            await new Promise<void>(done => stop.signal.addEventListener('abort', () => done(), { once: true }));
          }
        } finally {
          // 优雅关闭时必须先停干净预览实例：否则 `pool.end()` 之后那些孤儿进程仍持有
          // 各自的 schema 与端口，本进程退出后没有任何人再能回收它们。
          const stopped = await previewManager.stopAll().catch(error => [{
            trackId: '(stopAll)', port: 0, schema: '', schemaDropped: false, artifactRemoved: false,
            portReleased: false, killed: false, killFailed: [] as number[],
            errors: [error instanceof Error ? error.message : String(error)],
          }]);
          for (const item of stopped) {
            if (item.errors.length === 0) continue;
            console.log(JSON.stringify({
              event: 'preview.stop_failed', trackId: item.trackId, errors: item.errors,
            }));
          }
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
        const llmBriefEnabled = process.env.AAP_LLM_BRIEF_ENABLED === '1';
        const llmTournamentEnabled = process.env.AAP_LLM_TOURNAMENT_ENABLED === '1' || llmBriefEnabled;
        const llmTournamentModel = process.env.AAP_LLM_TOURNAMENT_MODEL ?? process.env.AAP_LLM_BRIEF_MODEL;
        // 受控编码的隔离工作树与只读评审都以仓库根为基线；执行入口默认 claude-code +
        // deepseek-v4.1-flash + medium，Windows 上原生启动器要求绝对 pythonw 路径。
        const repoRoot = process.env.AAP_CODE_REPO_ROOT
          ? resolve(process.env.AAP_CODE_REPO_ROOT)
          : resolve('.');
        // 生产执行器只在开启时构造：缺少 T3 配置要在启动期就报错，而不是等到第一个
        // 编码任务被领取后才发现无法执行。
        const codeExecutors = codeWorkflowEnabled ? createCodeExecutors(process.env) : null;
        const capabilities = new Map([
          ...(source ? mvCapabilities(source, artifactDir, options) : []),
          ...jsonlCapabilities(artifactDir),
          ...leadOrchestrateCapabilities({ tasks, contexts, approvals, rerun, artifactDir }),
          ...(llmBriefEnabled ? llmBriefCapabilities({
            artifactDir,
            ...(process.env.AAP_LLM_BRIEF_MODEL ? { defaultModel: process.env.AAP_LLM_BRIEF_MODEL } : {}),
            ...(process.env.AAP_LLM_ARCHIVE_ROOT ? { devArchiveRoot: resolve(process.env.AAP_LLM_ARCHIVE_ROOT) } : {}),
          }) : []),
          ...(llmTournamentEnabled ? llmTournamentCapabilities({
            artifactDir,
            ...(llmTournamentModel ? { defaultModel: llmTournamentModel } : {}),
            ...(process.env.AAP_LLM_ARCHIVE_ROOT ? { devArchiveRoot: resolve(process.env.AAP_LLM_ARCHIVE_ROOT) } : {}),
          }) : []),
          // 编码执行与验证门禁是两个量级的时长：会话给 30 分钟，登记检查项给 10 分钟
          // （`check` / `build` 在真实仓库上就跑这么久），都可用环境变量覆盖。
          ...(codeExecutors ? codeWorktreeCapabilities({
            artifactDir, repoRoot, contexts,
            codeExecutor: codeExecutors.codeExecutor,
            executeTimeoutMs: positiveMs(process.env.AAP_CODE_EXECUTE_TIMEOUT_MS, 30 * 60_000),
          }) : []),
          ...(codeExecutors ? codeReviewCapabilities({
            artifactDir, repoRoot, contexts,
            reviewExecutor: codeExecutors.reviewExecutor,
            reviewTimeoutMs: positiveMs(process.env.AAP_CODE_REVIEW_TIMEOUT_MS, 30 * 60_000),
          }) : []),
          // ③ 领域插件能力：与 api 侧同一份装配结果，派单看到的工作流与这里能执行的
          // 能力因此永远一一对应。
          ...plugins.workflows.capabilities,
        ]);
        const backend = name === 'herdr'
          ? await herdrBackend(process.env.AAP_HERDR_ENDPOINT ?? '', fileURLToPath(new URL('./step.js', import.meta.url)), options)
          : localBackend(capabilities);
        console.log(JSON.stringify({ event: 'worker.started', backend: backend.id }));
        // ① 能力集合直接取自本进程真正装配的能力名：未挂载的能力绝不注册，否则会
        // 领到「已注册但本进程跑不了」的步骤，把它直接打成 failed。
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
        });
        const summary = await runtime.done;
        if (managed && process.env.AAP_SERVICE_INSTANCE_ID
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
