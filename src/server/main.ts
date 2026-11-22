import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, work } from '@aap/core';
import { herdrBackend } from '../execution/herdr.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { jsonlCapabilities } from '../local/workflow.ts';
import { llmBriefCapabilities } from '../local/llm-workflow.ts';
import { leadOrchestrateCapabilities } from '../orchestration/lead.ts';
import {
  DEFAULT_CODE_EFFORT, DEFAULT_CODE_HARNESS, assertCodeReviewOutcome, buildSanitizedHarnessEnv,
  codeReviewCapabilities, codeWorktreeCapabilities, headlessReviewArgs,
  type CodeReviewExecutor, type CodeWorkflowExecutor,
} from '../orchestration/code-workflow.ts';
import { PgApprovals } from '../postgres/approvals.ts';
import { PgAutoPolicy } from '../postgres/auto-policy.ts';
import { PgSharedContext } from '../postgres/context.ts';
import { migrate } from '../postgres/migrate.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks } from '../postgres/tasks.ts';
import { PgTraceTree } from '../postgres/trace-tree.ts';
import {
  DEEPSEEK_MODEL, assertHarness, createT3Executor, type AgentExecutor, type HarnessSpec, type WorkOrder,
} from '../rsi/executor.ts';
import { createApi } from './http.ts';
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
  // 启动器在启动期就解析一次：缺它要在 `createCodeExecutors` 抛错，而不是等第一个
  // 编码任务被领取后才在子进程启动处失败。
  const launcher = process.platform === 'win32' ? resolveWindowsLauncher(import.meta.url, env) : undefined;
  const run = argvRunner(env.AAP_RSI_PYTHONW, childEnv, launcher);
  const reviewRun = argvRunner(env.AAP_RSI_PYTHONW, buildReviewCodeEnv(env), launcher);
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
        prompt: request.prompt,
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
          throw new Error('受控编码会话超时未收敛，保留隔离工作树现场供对账。');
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
        // argv 尾部复用 `code-workflow.ts` 的 `headlessReviewArgs`，不在这里另写一份。
        // 少了 `--setting-sources ""`，评审器会加载真实用户 HOME 里的全局 hooks
        // 并在 SessionStart hook 上挂到外层超时（Dogfood-2）；少了
        // `--no-session-persistence` / `--disable-slash-commands`，一次本应无副作用
        // 的只读评审就会落盘会话并解析 skills。`HEADLESS_REVIEW_FLAGS` 单测逐项锁定。
        const stdout = await reviewRun([
          harnessBinary,
          ...buildProductionReviewArgv(promptPath, diffPath),
        ], { cwd: staging, timeout: request.timeoutMs, signal: request.signal });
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
  const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 5000 });
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  if (process.env.AAP_MANAGED === '1') {
    process.stdin.once('end', () => stop.abort());
    process.stdin.resume();
  }
  pool.on('error', error => console.error('postgres idle client', error.message));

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
      // 受控编码 / 只读评审需要 git 基线与 T3 执行入口；未显式开启时 API 不暴露这两条
      // 工作流、Worker 也不挂载对应能力，避免在隔离环境里静默接单后卡在执行期。
      const codeWorkflowEnabled = process.env.AAP_CODE_WORKFLOW_ENABLED === '1';
      if (mode === 'api') {
        const port = Number(process.env.AAP_PORT ?? 8786);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AAP_PORT 必须是有效端口。');
        const app = await createApi(tasks, source, {
          port, artifactDir, uiDir: process.env.AAP_UI_DIR ?? resolve('dist/uig'),
          contexts, approvals, rerun, traceTree, autoPolicy, enableCodeWorkflows: codeWorkflowEnabled,
        });
        await app.listen({ host: '127.0.0.1', port });
        if (!stop.signal.aborted) {
          await new Promise<void>(done => stop.signal.addEventListener('abort', () => done(), { once: true }));
        }
        await app.close();
      } else {
        const name = process.env.AAP_EXECUTION_BACKEND ?? 'local';
        if (name !== 'local' && name !== 'herdr') throw new Error('AAP_EXECUTION_BACKEND 只支持 local 或 herdr。');
        const options = {
          // Only ACP capabilities read this root; non-ACP steps never touch it.
          runRoot: resolve(runRoot ?? '.'), title, artifactDir,
          ffmpeg: process.env.AAP_FFMPEG ?? 'ffmpeg', ffprobe: process.env.AAP_FFPROBE ?? 'ffprobe',
        };
        const llmBriefEnabled = process.env.AAP_LLM_BRIEF_ENABLED === '1';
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
        ]);
        const backend = name === 'herdr'
          ? await herdrBackend(process.env.AAP_HERDR_ENDPOINT ?? '', fileURLToPath(new URL('./step.js', import.meta.url)), options)
          : localBackend(capabilities);
        console.log(JSON.stringify({ event: 'worker.started', backend: backend.id }));
        await work(tasks, backend, stop.signal);
      }
    }
  } finally {
    await pool.end();
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) await main();
