import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, type JsonObject } from '@aap/core';
import { ApiError, createClient } from '@aap/sdk';
import { jsonlCapabilities } from '../src/local/workflow.ts';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks, type Workflow } from '../src/postgres/tasks.ts';
import { PgTraceTree, MAX_TRACE_DEPTH, MAX_TRACE_NODES } from '../src/postgres/trace-tree.ts';
import { createApi } from '../src/server/http.ts';
import {
  buildControlledCodePrompt, buildLocalCliCodeArgv, buildLocalCliEnv, buildLocalCliReviewArgv,
  buildProductionCodeEnv, buildProductionReviewArgv, buildReviewCodeEnv,
  parseAllowedRepoRoots, resolveHarnessBinary, resolveWindowsLauncher,
} from '../src/server/main.ts';
import { HEADLESS_REVIEW_FLAGS } from '../src/orchestration/code-workflow.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

// 单步工作流：根任务领取一次就能完成整份交付，适合在造出委派边后立刻收口。
const SINGLE_STEP_WORKFLOW: Workflow = {
  key: 'm3.single.v1',
  steps: [{ key: 'work', capability: 'm3.work', needs: [] }],
  deliveryStep: 'work',
};

function sha(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function injectFetch(app: Awaited<ReturnType<typeof createApi>>, authority: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = { host: authority };
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        headers[key] = value;
      }
    }
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
      url: parsed.pathname + parsed.search,
      headers,
      ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
    });
    const replyHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) replyHeaders.append(key, item);
      } else {
        replyHeaders.set(key, String(value));
      }
    }
    return new Response(response.body, { status: response.statusCode, headers: replyHeaders });
  }) as typeof fetch;
}

interface ApiFixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly ledger: PgLedger;
  readonly traceTree: PgTraceTree;
  readonly tempRoot: string;
  readonly artifactDir: string;
  readonly backend: ReturnType<typeof localBackend>;
  app: Awaited<ReturnType<typeof createApi>> | null;
  client: ReturnType<typeof createClient> | null;
  start(options?: { enableCodeWorkflows?: boolean; enableLlmBrief?: boolean; withRepositories?: boolean }): Promise<ReturnType<typeof createClient>>;
  teardown(): Promise<void>;
}

async function fixture(): Promise<ApiFixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m3_api_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-m3-api-'));
  const artifactDir = join(tempRoot, 'artifacts');
  const uiDir = join(tempRoot, 'ui');
  await Promise.all([
    mkdir(artifactDir, { recursive: true }),
    mkdir(uiDir, { recursive: true }),
  ]);
  await migrate(pool);
  const tasks = new PgTasks(pool);
  const contexts = new PgSharedContext(pool);
  const approvals = new PgApprovals(pool);
  const f: ApiFixture = {
    schema,
    admin,
    pool,
    tasks,
    contexts,
    approvals,
    ledger: new PgLedger(pool),
    traceTree: new PgTraceTree(pool),
    tempRoot,
    artifactDir,
    backend: localBackend(jsonlCapabilities(artifactDir)),
    app: null,
    client: null,
    async start(options = {}) {
      if (f.app) {
        await f.app.close();
        f.app = null;
      }
      const port = options.withRepositories === false ? 8789 : 8788;
      const authority = `127.0.0.1:${port}`;
      const rerun = new PgRerun(pool, tasks);
      const app = await createApi(tasks, null, {
        port, artifactDir, uiDir,
        ...(options.withRepositories === false
          ? {}
          : { contexts, approvals, rerun, traceTree: f.traceTree }),
        enableCodeWorkflows: options.enableCodeWorkflows === true,
        enableLlmBrief: options.enableLlmBrief === true,
        workflows: [
          // 合成单步工作流：只用于 Trace 用例造出根/子结构，能力由测试驱动。
          {
            title: '合成单步工作流',
            inputSchema: { type: 'object' },
            flow: SINGLE_STEP_WORKFLOW,
            accepts: input => typeof input === 'object' && input !== null,
          },
        ],
      });
      f.app = app;
      const client = createClient({ baseUrl: `http://${authority}`, fetch: injectFetch(app, authority) });
      f.client = client;
      return client;
    },
    async teardown() {
      if (f.app) await f.app.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
  return f;
}

test('v12e3 生产编码/评审子进程环境：数据库口令与平台密钥绝不进入子进程', () => {
  // 构造一份「最坏情况」的父进程环境：只要有一条路径把 process.env 全量透传，
  // 数据库口令或平台密钥就会落到一个能读文件、能跑命令的 agent 手里（P0-2）。
  const base: NodeJS.ProcessEnv = {
    PATH: 'C:\\Windows\\System32',
    PATHEXT: '.COM;.EXE',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    TEMP: 'C:\\Temp',
    TMP: 'C:\\Temp',
    USERPROFILE: 'C:\\Users\\tester',
    HOME: 'C:\\Users\\tester',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    AAP_DATABASE_URL: 'postgres://user:secret@localhost/aap',
    AAP_TEST_DATABASE_URL: 'postgres://user:secret@localhost/aap_test',
    AAP_RSI_T3_EXE: 'C:\\t3\\t3.exe',
    AAP_RSI_T3_CLI: 'C:\\t3\\cli.js',
    AAP_RSI_T3_PROVIDER: 'openai-codex',
    AAP_RSI_T3_HOME: 'C:\\t3\\home',
    AAP_RSI_PYTHONW: 'C:\\Python312\\pythonw.exe',
    AAP_CHROME: 'C:\\chrome\\chrome.exe',
    DATABASE_URL: 'postgres://user:secret@localhost/other',
    PGPASSWORD: 'hunter2',
    PGHOST: 'db.internal',
    PGPORT: '5432',
    PGUSER: 'admin',
    T3CODE_TOKEN: 't3-secret',
    GIT_DIR: 'C:\\evil\\.git',
    NODE_OPTIONS: '--require evil',
  };
  const env = buildProductionCodeEnv(base);
  for (const forbidden of [
    'AAP_DATABASE_URL', 'AAP_TEST_DATABASE_URL', 'DATABASE_URL', 'PGPASSWORD', 'PGHOST', 'PGPORT',
    'PGUSER', 'T3CODE_TOKEN', 'GIT_DIR', 'NODE_OPTIONS', 'AAP_CHROME', 'AAP_RSI_PYTHONW',
    'AAP_RSI_T3_EXE', 'AAP_RSI_T3_CLI',
  ]) {
    assert.equal(Object.hasOwn(env, forbidden), false, `${forbidden} 绝不能进入子进程环境`);
  }
  // 序列化后同样不得出现任何口令字面量：键名改个写法漏过去也不行。
  const serialized = JSON.stringify(env);
  for (const secret of ['secret', 'hunter2', 't3-secret', 'db.internal']) {
    assert.equal(serialized.includes(secret), false, `${secret} 绝不能出现在子进程环境里`);
  }
  // 运行必需项要保留，否则 Windows 上子进程连系统目录都找不到。
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.TEMP, 'C:\\Temp');
  // 显式白名单的模型凭据透传；T3 客户端 home 来自平台配置，不是数据库口令。
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.equal(env.T3CODE_HOME, 'C:\\t3\\home');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  // 不做任何隐式回退：没有 PATH 的环境仍然返回一个（空的）显式对象，而不是父环境。
  assert.deepEqual(buildProductionCodeEnv({}), {
    ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1', GIT_TERMINAL_PROMPT: '0',
  });
  // 评审用的那一份再少三个 T3 客户端键：一次性 headless 调用不需要它们。
  const reviewEnv = buildReviewCodeEnv(base);
  assert.equal(Object.hasOwn(reviewEnv, 'T3CODE_HOME'), false);
  assert.equal(Object.hasOwn(reviewEnv, 'ELECTRON_RUN_AS_NODE'), false);
  assert.equal(Object.hasOwn(reviewEnv, 'T3CODE_DESKTOP_CLI_LAUNCHER'), false);
  // 清洗本身不变：其余白名单项照旧，敏感键照旧缺席。
  assert.equal(reviewEnv.PATH, 'C:\\Windows\\System32');
  assert.equal(reviewEnv.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.equal(JSON.stringify(reviewEnv).includes('secret'), false);
});

test('v12e3 windows.pyw 启动器解析不依赖 process.cwd()', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  // 源码运行：从 src/server/main.ts 向上应能找到仓根 scripts/windows.pyw。
  const sourceRun = resolveWindowsLauncher(new URL('../src/server/main.ts', import.meta.url).href);
  assert.equal(sourceRun, join(repoRoot, 'scripts', 'windows.pyw'));
  // 编译后运行：dist/server/main.js 同样要能向上找到同一个文件。
  const compiledRun = resolveWindowsLauncher(
    new URL('../dist/server/main.js', import.meta.url).href,
  );
  assert.equal(compiledRun, sourceRun);
  // cwd 与之无关：无论当前工作目录在哪里，解析结果都相同。
  const cwd = process.cwd();
  try {
    process.chdir(tmpdir());
    assert.equal(
      resolveWindowsLauncher(new URL('../src/server/main.ts', import.meta.url).href),
      sourceRun,
    );
  } finally {
    process.chdir(cwd);
  }
  // 找不到时 fail-closed：不回退到相对路径。
  assert.throws(
    () => resolveWindowsLauncher(new URL('./no-such-module.js', `file:///${tmpdir().replaceAll('\\', '/')}/`).href),
    /找不到本地启动器/,
  );
  // 查找在包根即停：一个带 package.json 的发布目录，即使外层还有一份启动器，
  // 也不会越界借用——跨发行混用版本必须报错，而不是悄悄换成别的脚本。
  const isolated = await mkdtemp(join(tmpdir(), 'aap-launcher-'));
  try {
    await mkdir(join(isolated, 'dist', 'server'), { recursive: true });
    await writeFile(join(isolated, 'package.json'), '{"name":"x"}\n', 'utf8');
    const published = new URL(`./dist/server/main.js`, `file:///${isolated.replaceAll('\\', '/')}/`).href;
    assert.throws(() => resolveWindowsLauncher(published), /找不到本地启动器/);
    // 发行包按 aap-release 的 SOURCES 不含 scripts/，所以必须能显式指定启动器；
    // 否则发行部署开启编码工作流后第一次编码就会失败（本次修复引入的回归）。
    const launcher = join(repoRoot, 'scripts', 'windows.pyw');
    assert.equal(resolveWindowsLauncher(published, { AAP_CODE_LAUNCHER: launcher }), launcher);
    // 覆盖必须是绝对路径且真实存在，否则 fail-closed。
    assert.throws(
      () => resolveWindowsLauncher(published, { AAP_CODE_LAUNCHER: 'scripts/windows.pyw' }),
      /AAP_CODE_LAUNCHER 必须是/,
    );
    assert.throws(
      () => resolveWindowsLauncher(published, { AAP_CODE_LAUNCHER: join(isolated, 'nope.pyw') }),
      /不存在/,
    );
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
});

// Dogfood-1/2/5：真实自举试跑暴露的三处接线，单测逐项钉死，避免再次「配置看起来齐全却静默失败」。
test('v12 收口 生产编码侧显式注入 T3 Electron 启动变量，且绝不泄漏数据库密钥', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    AAP_DATABASE_URL: 'postgres://user:supersecret@localhost/aap',
    AAP_TEST_DATABASE_URL: 'postgres://user:supersecret@localhost/aap_test',
    DATABASE_URL: 'postgres://user:supersecret@localhost/other',
    PGPASSWORD: 'hunter2',
    PGUSER: 'admin',
    // 生产 T3 编码器只认同项目内显式配置，不能靠父进程隐式设定。
    ELECTRON_RUN_AS_NODE: '0',
    T3CODE_DESKTOP_CLI_LAUNCHER: '0',
    AAP_RSI_T3_HOME: 'C:\\t3\\home',
  };
  const env = buildProductionCodeEnv(base);
  // 编码器必须以 Electron-as-Node 启动 T3 CLI；缺这两项时 T3 会以 GUI 身份启动、
  // 无 stdout、约 5 秒退出，错误信息只有一条被截断的 pythonw 命令行（Dogfood-1）。
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.T3CODE_DESKTOP_CLI_LAUNCHER, '1');
  assert.equal(env.T3CODE_HOME, 'C:\\t3\\home');
  // 显式注入不得把数据库口令或平台密钥捎带进来。
  for (const forbidden of [
    'AAP_DATABASE_URL', 'AAP_TEST_DATABASE_URL', 'DATABASE_URL', 'PGPASSWORD', 'PGUSER',
  ]) {
    assert.equal(Object.hasOwn(env, forbidden), false, `${forbidden} 绝不能进入编码子进程环境`);
  }
  const serialized = JSON.stringify(env);
  for (const secret of ['supersecret', 'hunter2']) {
    assert.equal(serialized.includes(secret), false, `${secret} 绝不能出现在编码子进程环境里`);
  }

  // 评审侧必须同时剔除 T3 客户端键与 Electron 启动标志：它是一次性 headless 调用。
  const reviewEnv = buildReviewCodeEnv(base);
  for (const forbidden of [
    'T3CODE_HOME', 'T3CODE_DESKTOP_CLI_LAUNCHER', 'ELECTRON_RUN_AS_NODE',
    'AAP_DATABASE_URL', 'AAP_TEST_DATABASE_URL', 'DATABASE_URL', 'PGPASSWORD',
  ]) {
    assert.equal(Object.hasOwn(reviewEnv, forbidden), false, `${forbidden} 绝不能进入评审子进程环境`);
  }
  assert.equal(JSON.stringify(reviewEnv).includes('supersecret'), false);
});

test('v12 收口 生产评审 argv 复用无头隔离标志，绝不继承用户 HOME 的全局 hooks', () => {
  const argv = buildProductionReviewArgv('C:\\stage\\review-prompt.txt', 'C:\\stage\\diff.patch');
  // 与仓储层逐项同源：顺序和内容都由 headlessReviewArgs 决定。
  assert.deepEqual(argv.slice(0, HEADLESS_REVIEW_FLAGS.length), [...HEADLESS_REVIEW_FLAGS]);
  const sourcesAt = argv.indexOf('--setting-sources');
  assert.ok(sourcesAt >= 0, '必须带 --setting-sources');
  assert.equal(argv[sourcesAt + 1], '', '--setting-sources 必须显式传空串，否则会加载全局 hooks');
  assert.ok(argv.includes('--no-session-persistence'), '评审不得落盘会话');
  assert.ok(argv.includes('--disable-slash-commands'), '评审不得解析 skills/commands');
  const modeAt = argv.indexOf('--permission-mode');
  assert.ok(modeAt >= 0);
  assert.equal(argv[modeAt + 1], 'plan', '评审必须只读 plan 模式');
  const promptsAt = argv.indexOf('--permission-prompts');
  assert.ok(promptsAt >= 0);
  assert.equal(argv[promptsAt + 1], 'none');
  assert.ok(argv.includes('--print'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'deepseek-v4.1-flash');
  // 提示词是最后一个 argv 元素，且只含两个临时绝对路径，绝不含主仓路径。
  const instruction = argv.at(-1)!;
  assert.match(instruction, /review-prompt\.txt/);
  assert.match(instruction, /diff\.patch/);
});

test('v20 自迭代 buildControlledCodePrompt 显式注入白名单、单轮直出纪律与强制 git commit 收口', () => {
  const prompt = buildControlledCodePrompt({
    branch: 'aap/code/opt-demo-1234567890ab',
    baseSha: 'a'.repeat(40),
    allowedPaths: ['src/cli/args.ts', 'tests/cli.test.ts'],
    timeoutMs: 1_800_000,
    prompt: '优化 CLI 参数解析',
  });
  assert.match(prompt, /aap\/code\/opt-demo-1234567890ab/);
  assert.match(prompt, /src\/cli\/args\.ts/);
  assert.match(prompt, /tests\/cli\.test\.ts/);
  assert.match(prompt, /严禁派生后台 subagent/);
  assert.match(prompt, /git commit/);
  assert.match(prompt, /优化 CLI 参数解析/);
});

test('本机直连 local-cli 环境清洗、argv 构造与多仓库白名单解析', () => {
  const env = buildLocalCliEnv({
    PATH: '/usr/bin',
    HOME: '/Users/dev',
    AAP_DATABASE_URL: 'postgresql://secret@127.0.0.1:5432/aap',
    PGPASSWORD: 'secret-pg-password',
    T3CODE_HOME: '/tmp/t3',
    OPENAI_API_KEY: 'sk-openai-test',
    CODEX_HOME: '/Users/dev/.codex',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
  });
  assert.equal(env.AAP_DATABASE_URL, undefined);
  assert.equal(env.PGPASSWORD, undefined);
  assert.equal(env.T3CODE_HOME, undefined);
  assert.equal(env.OPENAI_API_KEY, 'sk-openai-test');
  assert.equal(env.CODEX_HOME, '/Users/dev/.codex');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');

  const claudeCode = buildLocalCliCodeArgv('claude-code', 'do work', { effort: 'medium' });
  assert.ok(claudeCode.includes('--print'));
  assert.ok(claudeCode.includes('bypassPermissions'));
  assert.equal(claudeCode.includes('--model'), false, '未指定 model 时沿用本机默认模型');

  const codexCode = buildLocalCliCodeArgv('codex', 'do work', { model: 'o3' });
  assert.deepEqual(codexCode.slice(0, 4), ['exec', '--sandbox', 'workspace-write', '--ephemeral']);
  assert.ok(codexCode.includes('o3'));

  const codexReview = buildLocalCliReviewArgv('codex', '/tmp/p.txt', '/tmp/d.patch', { outputPath: '/tmp/out.txt' });
  assert.ok(codexReview.includes('read-only'));
  assert.ok(codexReview.includes('--skip-git-repo-check'));
  assert.ok(codexReview.includes('/tmp/out.txt'));

  const claudeReview = buildLocalCliReviewArgv('claude-code', '/tmp/p.txt', '/tmp/d.patch');
  assert.ok(claudeReview.includes('plan'));
  assert.equal(claudeReview.includes('--setting-sources'), false);

  const roots = parseAllowedRepoRoots('/tmp/repo-b, /tmp/repo-a', '/tmp/repo-a');
  assert.equal(roots.length, 2);
  assert.throws(() => parseAllowedRepoRoots('relative/path', '/tmp/repo-a'), /绝对路径/);
});

test('v12 收口 harness 可执行文件兼容 AAP_CODE_HARNESS_BIN 与 AAP_CODE_CLAUDE_BIN 两个变量名', async () => {
  const fakeBin = await mkdtemp(join(tmpdir(), 'aap-harness-alias-'));
  try {
    const real = join(fakeBin, process.platform === 'win32' ? 'claude.exe' : 'claude');
    await writeFile(real, 'binary', 'utf8');
    // 两个变量名任一显式给出都必须被采纳，且解析到同一个绝对文件。
    assert.equal(
      resolveHarnessBinary({ AAP_CODE_HARNESS_BIN: real }).toLowerCase(),
      real.toLowerCase(),
    );
    assert.equal(
      resolveHarnessBinary({ AAP_CODE_CLAUDE_BIN: real }).toLowerCase(),
      real.toLowerCase(),
    );
    // 两个都给出时 AAP_CODE_HARNESS_BIN 优先（与 code-workflow.ts 口径一致）。
    const other = join(fakeBin, process.platform === 'win32' ? 'other.exe' : 'other');
    await writeFile(other, 'binary', 'utf8');
    assert.equal(
      resolveHarnessBinary({ AAP_CODE_HARNESS_BIN: real, AAP_CODE_CLAUDE_BIN: other }).toLowerCase(),
      real.toLowerCase(),
    );
    // 显式变量不是绝对路径即 fail-closed，绝不回退到 PATH。
    assert.throws(
      () => resolveHarnessBinary({ AAP_CODE_HARNESS_BIN: './claude.exe', PATH: fakeBin }),
      /AAP_CODE_HARNESS_BIN 必须是绝对路径/,
    );
    assert.throws(
      () => resolveHarnessBinary({ AAP_CODE_CLAUDE_BIN: 'claude.exe', PATH: fakeBin }),
      /AAP_CODE_CLAUDE_BIN 必须是绝对路径/,
    );
    // 两个变量都不设时才走 PATH 解析。
    assert.equal(resolveHarnessBinary({ PATH: fakeBin }).toLowerCase(), real.toLowerCase());
    // 完全找不到时错误信息同时点名两个变量名，避免排障走错方向。
    assert.throws(
      () => resolveHarnessBinary({ PATH: join(fakeBin, 'nope') }),
      /AAP_CODE_HARNESS_BIN 或 AAP_CODE_CLAUDE_BIN/,
    );
  } finally {
    await rm(fakeBin, { recursive: true, force: true });
  }
});

test('v12e2 全链路 Trace 钻取：多节点树、路由、审批、真实账本外部回执与成本汇总', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();
    const workflow = SINGLE_STEP_WORKFLOW;

    // 根任务先被领取（running），再用真实委派边建出两个子任务；根任务是单步工作流，
    // 领取后即可直接完成，队列里不会再留下可抢占的步骤。
    const root = randomUUID();
    await f.tasks.submit(root, {
      title: '根编排任务',
      input: { root: 1 },
      goal: { objective: '回读一条完整 Trace', acceptance: ['节点与回执齐全'] },
    }, workflow);
    const rootClaim = await f.tasks.claim(4000);
    assert.ok(rootClaim);
    assert.equal(rootClaim.taskId, root);
    const childA = (await f.tasks.delegate(rootClaim, {
      key: 'm3-trace-child-a', title: '子任务 A', input: { a: 1 },
    }, workflow)).id;
    const childB = (await f.tasks.delegate(rootClaim, {
      key: 'm3-trace-child-b', title: '子任务 B', input: { b: 1 },
    }, workflow)).id;
    assert.equal(await f.tasks.finish(rootClaim, {
      output: { artifactId: 'artifact-root', sha256: sha('root'), summary: '根任务交付摘要' },
    }), true);

    // 两个孩子任务按创建顺序领取；顺序本身不是本用例要验证的契约，所以两个分支都
    // 处理。委派要求父步骤仍持有活动租约，因此「领取到 B 时就地委派孙任务」，
    // 不能等 B 完成后再补——那样父步骤已非 running，委派会被正确拒绝。
    let grandchild = '';
    const handled: string[] = [];
    while (handled.length < 2) {
      const claim = await f.tasks.claim(4000);
      assert.ok(claim, '两个孩子任务都应可领取');
      assert.ok([childA, childB].includes(claim.taskId), `意外领取到 ${claim.taskId}`);
      if (claim.taskId === childB) {
        grandchild = (await f.tasks.delegate(claim, {
          key: 'm3-trace-grandchild', title: '孙任务', input: { g: 1 },
        }, workflow)).id;
      }
      const output: JsonObject = {
        artifactId: `artifact-${claim.taskId}`, sha256: sha(claim.taskId),
      };
      assert.equal(await f.tasks.finish(claim, { output }), true);
      handled.push(claim.taskId);
    }
    assert.deepEqual(new Set(handled), new Set([childA, childB]));
    assert.ok(grandchild, '必须已委派出孙任务');
    // 孙任务此时才可领取：树恰好三层（depth 0/1/2），「maxDepth 截断」因此可被证伪。
    const grandchildClaim = await f.tasks.claim(4000);
    assert.ok(grandchildClaim);
    assert.equal(grandchildClaim.taskId, grandchild);
    assert.equal(await f.tasks.finish(grandchildClaim, {
      output: { artifactId: 'artifact-grandchild', sha256: sha('grandchild') },
    }), true);
    // 直接走仓储验收：合成工作流的产物没有真实落盘文件，HTTP 验收入口会因
    // 「交付文件缺失」正确地拒绝，而本用例要的是节点状态，不是产物文件校验。
    for (const childId of [...handled, grandchild]) {
      const detail = await f.tasks.snapshot(childId);
      assert.ok(detail.delivery);
      assert.equal(
        await f.tasks.decide(childId, {
          version: detail.task.version, sha256: detail.delivery.sha256, decision: 'accept',
        }),
        'delivered',
      );
    }

    // 路由决策与代码关联：只按白名单字段回读，内部备注不得透出。
    await f.contexts.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-m3-api',
      key: 'routing_decision',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        schema: 'lead-routing-decision-v1',
        rootTaskId: root,
        taskId: root,
        taskVersion: 1,
        planKey: 'm3-plan',
        profile: 'balanced',
        rule: 'balanced-within-budget',
        totalCostMinor: 240,
        totalSteps: 3,
        decisionDigest: sha('routing'),
        internalNote: 'must-not-leak',
        subtasks: [],
      },
    });
    await f.contexts.writeContext({
      scope: 'task',
      scopeId: root,
      projectId: 'proj-m3-api',
      key: 'code_worktree_delivery',
      authorTaskId: root,
      visibility: 'project_shared',
      payload: {
        operationKey: 'op-m3-publish',
        codeArtifacts: { commitSha: 'd'.repeat(40), branch: 'feat/m3', reviewReadyToMerge: true, p0Count: 0 },
        secretToken: 'must-not-leak-either',
      },
    });

    // 真实审批：一条已批准的外部动作，一条仍待决的交付确认。
    const approved = await f.approvals.requestApproval({
      idempotencyKey: 'm3-approval-1',
      taskId: root,
      taskVersion: 1,
      kind: 'external_action',
      title: '确认对外发布',
      reason: '外部权威写需要人工批准',
      payload: { operationKey: 'op-m3-publish' },
    });
    await f.approvals.decideApproval(approved.record.id, { status: 'approved', decisionBy: 'alice' });
    await f.approvals.requestApproval({
      idempotencyKey: 'm3-approval-2',
      taskId: childB,
      taskVersion: 1,
      kind: 'delivery',
      title: '确认交付',
      reason: '等待人工验收',
    });

    // 真实账本：一条已结算 + 一条在途预留，金额取自账本而非调用方声明。
    const account = 'm3-api-acct';
    const authorization = {
      authorizationId: 'm3-auth-1',
      subject: 'agent',
      action: 'acp.confirm-cut',
      scope: 'acp:cut-m3',
      budgetAccount: account,
    };
    await f.ledger.openBudget(account, 1000);
    await f.ledger.grant(authorization);
    await f.ledger.reserve({ ...authorization, key: 'op-m3-publish', amountMinor: 100 });
    await f.ledger.dispatch('op-m3-publish', 'ext-m3-1');
    await f.ledger.settle('op-m3-publish', {
      receiptId: 'rcpt-m3-1', externalRequestId: 'ext-m3-1', outcome: 'succeeded', amountMinor: 100,
    });

    const tree = await client.getTraceTree(root);
    assert.equal(tree.rootTaskId, root);
    // 完整链路：既不截断，也不得凭空生成缺口。
    assert.equal(tree.truncated, false);
    assert.deepEqual(tree.gaps, []);
    assert.equal(tree.nodes.length, 4);
    assert.deepEqual(new Set(tree.nodes.map(node => node.taskId)), new Set([root, childA, childB, grandchild]));
    assert.equal(tree.nodes[0]?.taskId, root);
    assert.equal(tree.nodes[0]?.parentTaskId, null);
    assert.equal(tree.nodes[0]?.depth, 0);
    assert.equal(tree.nodes[0]?.depth, 0);
    // 三层结构：depth 1 是根的直接子任务，depth 2 是孙任务。
    for (const child of tree.nodes.filter(node => node.taskId !== root && node.taskId !== grandchild)) {
      assert.equal(child.parentTaskId, root);
      assert.equal(child.depth, 1);
    }
    const grandchildNode = tree.nodes.find(node => node.taskId === grandchild)!;
    assert.equal(grandchildNode.parentTaskId, childB);
    assert.equal(grandchildNode.depth, 2);

    const rootNode = tree.nodes[0]!;
    assert.deepEqual(rootNode.goal, {
      objective: '回读一条完整 Trace',
      acceptance: ['节点与回执齐全'],
    });
    assert.deepEqual(rootNode.delivery, {
      artifactId: 'artifact-root', sha256: sha('root'), summary: '根任务交付摘要',
    });
    assert.deepEqual(rootNode.routing, {
      profile: 'balanced',
      rule: 'balanced-within-budget',
      decisionDigest: sha('routing'),
      totalCostMinor: 240,
      totalSteps: 3,
    });
    assert.deepEqual(rootNode.codeArtifacts, {
      commitSha: 'd'.repeat(40),
      branch: 'feat/m3',
      reviewReadyToMerge: true,
      p0Count: 0,
    });
    assert.deepEqual(rootNode.operationKeys, ['op-m3-publish']);
    assert.deepEqual(rootNode.approvals.map(item => [item.kind, item.status, item.decisionBy]), [
      ['external_action', 'approved', 'alice'],
    ]);
    assert.match(rootNode.approvals[0]!.createdAt, /^\d{4}-\d{2}-\d{2}T/);

    const nodeB = tree.nodes.find(node => node.taskId === childB)!;
    assert.equal(nodeB.status, 'delivered');
    assert.deepEqual(nodeB.approvals.map(item => [item.kind, item.status, item.decisionBy]), [
      ['delivery', 'pending', null],
    ]);
    assert.equal(nodeB.approvals[0]!.decidedAt, null);

    assert.equal(tree.externalReceipts.length, 1);
    const receipt = tree.externalReceipts[0]!;
    assert.equal(receipt.key, 'op-m3-publish');
    assert.equal(receipt.externalRequestId, 'ext-m3-1');
    assert.equal(receipt.authorizationId, 'm3-auth-1');
    assert.equal(receipt.status, 'succeeded');
    assert.equal(receipt.reservedMinor, 100);
    assert.equal(receipt.settledMinor, 100);
    assert.equal(receipt.receiptId, 'rcpt-m3-1');
    assert.match(receipt.updatedAt, /^\d{4}-\d{2}-\d{2}T/);

    assert.deepEqual(tree.costSummary, {
      estimatedRoutingCostMinor: 240,
      ledgerReservedMinor: 0,
      ledgerSettledMinor: 100,
      externalOperationCount: 1,
      approvalCount: 2,
      pendingApprovalCount: 1,
    });

    // 只读投影不得透出内部备注或敏感字段。
    const serialized = JSON.stringify(tree);
    for (const forbidden of ['must-not-leak', 'must-not-leak-either', 'secretToken', 'subtasks']) {
      assert.equal(serialized.includes(forbidden), false, forbidden);
    }

    // 深度上限生效；越界与非法参数在 HTTP 边界被拒。
    // 深度上限必须真的截断：三层树在 maxDepth=1 时只能看到根与直接子任务。
    const shallow = await client.getTraceTree(root, { maxDepth: 1 });
    assert.deepEqual(
      shallow.nodes.map(node => node.taskId),
      [root, ...tree.nodes.filter(node => node.depth === 1).map(node => node.taskId)],
    );
    assert.equal(shallow.nodes.some(node => node.taskId === grandchild), false, 'maxDepth=1 必须截掉孙任务');
    // 截断必须显式可见：`truncated` 与 `gaps` 要经 HTTP 边界原样透传给 SDK，
    // 且缺口记在最后一个被保留的父任务上，而不是悄悄返回一棵「看起来完整」的子树。
    assert.equal(shallow.truncated, true, 'maxDepth 截断必须置 truncated');
    assert.deepEqual(shallow.gaps.map(gap => [gap.kind, gap.taskId]), [['depth_truncated', childB]]);
    assert.match(shallow.gaps[0]!.detail, /最大深度 1/);
    const deep = await client.getTraceTree(root, { maxDepth: 2 });
    assert.equal(deep.nodes.length, 4, 'maxDepth=2 应包含全部三层节点');
    assert.equal(deep.truncated, false, '未触达上限时不得标记截断');
    assert.deepEqual(deep.gaps, []);
    const single = await client.getTraceTree(root, { maxNodes: 1 });
    assert.deepEqual(single.nodes.map(node => node.taskId), [root]);
    assert.equal(single.truncated, true, 'maxNodes 截断必须置 truncated');
    assert.deepEqual(single.gaps.map(gap => [gap.kind, gap.taskId]), [['nodes_truncated', root]]);
    // 深度/节点硬顶与仓储层是**同一个数字**（MAX_TRACE_DEPTH=16、MAX_TRACE_NODES=200）：
    // 边界放行而仓储拒绝会变成中段 500。这里逐一钉住两侧的行为。
    for (const query of [
      '?maxDepth=0', '?maxDepth=17', '?maxDepth=64', '?maxDepth=65',
      '?maxNodes=0', '?maxNodes=201', '?maxNodes=5000', '?maxNodes=5001', '?maxDepth=abc',
    ]) {
      const reply = await f.app!.inject({
        method: 'GET', url: `/api/v1/tasks/${root}/trace-tree${query}`, headers: { host: '127.0.0.1:8788' },
      });
      assert.equal(reply.statusCode, 400, query);
    }
    // 边界内的合法值必须正常返回 200：上界不能因为统一常量而被错误收紧。
    for (const query of ['?maxDepth=16', '?maxNodes=200']) {
      const reply = await f.app!.inject({
        method: 'GET', url: `/api/v1/tasks/${root}/trace-tree${query}`, headers: { host: '127.0.0.1:8788' },
      });
      assert.equal(reply.statusCode, 200, query);
    }
    await assert.rejects(
      client.getTraceTree(randomUUID()),
      (error: unknown) => error instanceof ApiError && error.status === 404,
    );
    await assert.rejects(
      client.getTraceTree('not-a-task-id'),
      // 非 UUID 的 id 无法通过路径参数 schema，同样必须是 4xx 而不是 500。
      (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500,
    );

    // 未注入仓储时返回 503，而不是编造一棵空树。
    const bare = await f.start({ withRepositories: false });
    await assert.rejects(
      bare.getTraceTree(root),
      (error: unknown) => error instanceof ApiError && error.status === 503,
    );
  } finally {
    await f.teardown();
  }
});

test('v12e2 受控编码工作流：开启时经 SDK 发现，越界与 TCB 输入在 HTTP 边界被拒', { skip }, async () => {
  const f = await fixture();
  try {
    // 未开启：两条工作流不出现在发现列表，派单直接 400。
    const closed = await f.start();
    const closedIds = (await closed.listWorkflows()).map(item => item.id);
    assert.equal(closedIds.includes('agent.code-worktree.v1'), false);
    assert.equal(closedIds.includes('agent.code-review.v1'), false);
    // 未开启时派单被拒：工作流未注册 → 400。
    const rejected = await f.app!.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: {
        host: '127.0.0.1:8788', 'content-type': 'application/json',
        'x-aap-client': 'sdk', 'idempotency-key': randomUUID(),
      },
      payload: JSON.stringify({
        workflow: 'agent.code-worktree.v1',
        title: '未开启时的编码任务',
        input: {
          projectId: 'proj-m3', worktreeLabel: 'closed', prompt: '实现一个小改动',
          allowedPaths: ['src/local/workflow.ts'],
        },
      }),
    });
    assert.equal(rejected.statusCode, 400);

    // 开启：发现列表包含两条工作流，且带严格输入 Schema。
    const client = await f.start({ enableCodeWorkflows: true });
    const workflows = await client.listWorkflows();
    const ids = workflows.map(item => item.id);
    assert.ok(ids.includes('agent.code-worktree.v1'), ids.join(','));
    assert.ok(ids.includes('agent.code-review.v1'), ids.join(','));
    const worktree = workflows.find(item => item.id === 'agent.code-worktree.v1')!;
    assert.equal(worktree.title, '受控隔离编码');
    assert.ok(worktree.inputSchema && typeof worktree.inputSchema === 'object');

    const dispatch = (input: Record<string, unknown>, workflow = 'agent.code-worktree.v1') => f.app!.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: {
        host: '127.0.0.1:8788', 'content-type': 'application/json',
        'x-aap-client': 'sdk', 'idempotency-key': randomUUID(),
      },
      payload: JSON.stringify({ workflow, title: '边界校验任务', input }),
    });

    const validWorktree = {
      projectId: 'proj-m3',
      worktreeLabel: 'edge-check',
      prompt: '实现一个受控改动',
      allowedPaths: ['src/local/'],
    };
    // 非法 TCB 路径、越界路径与未声明字段都必须在 HTTP 边界被拒收。
    for (const input of [
      { ...validWorktree, allowedPaths: ['src/rsi/policy.ts'] },
      { ...validWorktree, allowedPaths: ['scripts/aap-release.mjs'] },
      { ...validWorktree, allowedPaths: ['../etc/passwd'] },
      { ...validWorktree, allowedPaths: ['/abs/path.ts'] },
      { ...validWorktree, allowedPaths: ['C:/Windows/system32'] },
      { ...validWorktree, allowedPaths: ['src\\local\\workflow.ts'] },
      { ...validWorktree, allowedPaths: [] },
      { ...validWorktree, model: 'gpt-6-astra' },
      { ...validWorktree, harness: 'made-up-harness' },
      { ...validWorktree, unexpected: true },
    ]) {
      const reply = await dispatch(input);
      assert.equal(reply.statusCode, 400, JSON.stringify(input));
    }

    // 只读评审：区间必须绑 40 位 SHA，端点不能相同。
    for (const input of [
      { projectId: 'proj-m3', targetCommitSha: 'HEAD', baseSha: 'a'.repeat(40), allowedPaths: ['src/'] },
      {
        projectId: 'proj-m3', targetCommitSha: 'a'.repeat(40), baseSha: 'a'.repeat(40),
        allowedPaths: ['src/'],
      },
      { projectId: 'proj-m3', targetCommitSha: 'b'.repeat(40), baseSha: 'a'.repeat(40), allowedPaths: ['src/rsi/'] },
      { projectId: 'proj-m3', targetCommitSha: 'b'.repeat(40), baseSha: 'a'.repeat(40), allowedPaths: [] },
    ]) {
      const reply = await dispatch(input, 'agent.code-review.v1');
      assert.equal(reply.statusCode, 400, JSON.stringify(input));
    }
  } finally {
    await f.teardown();
  }
});

test('v12e2 LLM 摘要工作流：默认不注册，能力位开启后才出现在发现列表', { skip }, async () => {
  const f = await fixture();
  try {
    // 默认关闭：Worker 只在 AAP_LLM_BRIEF_ENABLED=1 时挂载 local.llm-brief.* 能力，
    // 无条件注册只会让派单成功、任务永远 queued。
    const closed = await f.start();
    const closedIds = (await closed.listWorkflows()).map(item => item.id);
    assert.equal(closedIds.includes('local.llm-brief.v1'), false, closedIds.join(','));
    // 同一份 API 仍需保留永远在的 JSON 行汇总与主 Agent 编排。
    assert.ok(closedIds.includes('local.jsonl-summary.v1'), closedIds.join(','));
    assert.ok(closedIds.includes('agent.lead-orchestrate.v1'), closedIds.join(','));

    // 开启后才暴露：能力位与 Worker 挂载条件对齐。
    const enabled = await f.start({ enableLlmBrief: true });
    const ids = (await enabled.listWorkflows()).map(item => item.id);
    assert.ok(ids.includes('local.llm-brief.v1'), ids.join(','));
  } finally {
    await f.teardown();
  }
});

test('v12e2 主 Agent 编排子任务：未开启的 LLM 摘要在派单边界即被拒', { skip }, async () => {
  const f = await fixture();
  try {
    // 主 Agent 编排永远注册，但它的子工作流必须按运行时能力收窄：默认装配下
    // `local.llm-brief.v1` 没有 Worker 能力挂载，收下这单只会让子任务永久 queued
    // （主任务最终以 delivery_missing 失败），调用方却只看到「已受理」。
    const leadInput = {
      projectId: 'proj-m3',
      subtasks: [
        {
          key: 'brief',
          title: '生成摘要',
          workflow: 'local.llm-brief.v1',
          input: { prompt: '用一句话总结本次改动。' },
        },
      ],
    };
    const closed = await f.start();
    await assert.rejects(
      closed.createTask(
        { workflow: 'agent.lead-orchestrate.v1', title: '关闭态编排', input: leadInput },
        randomUUID(),
      ),
      (error: unknown) => error instanceof ApiError && error.status === 400,
    );

    // 开启能力位后同一份输入被受理：派单边界与能力位由同一个 options 派生。
    const enabled = await f.start({ enableLlmBrief: true });
    const accepted = await enabled.createTask(
      { workflow: 'agent.lead-orchestrate.v1', title: '开启态编排', input: leadInput },
      randomUUID(),
    );
    assert.ok(typeof accepted.id === 'string' && accepted.id.length > 0, JSON.stringify(accepted));
  } finally {
    await f.teardown();
  }
});
