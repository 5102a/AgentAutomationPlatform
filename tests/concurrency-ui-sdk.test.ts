import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  ApiError,
  createClient,
  type ConcurrencyConfigView,
  type ConcurrencyPointOverrideView,
  type ConcurrencyProfileSnapshotView,
} from '../packages/sdk/src/index.ts';

/**
 * 「并发三档 / 自定义配置中心」的 SDK 契约与 UIG 面板静态护栏。
 *
 * 只用 `node:test` + `node:assert/strict`，零第三方依赖：不连数据库、不启动 HTTP
 * 服务，也不启动浏览器。SDK 直接用**自定义 fetch double** 断言真实发出的请求，
 * 面板只做「读源码就能判死」的静态检查。
 *
 * 刻意从 `packages/sdk/src/index.ts` 导入而不是 `@aap/sdk`：后者解析到构建产物
 * `packages/sdk/dist`，工作树里未构建时根本解析不到（会悄悄回落到主仓的旧 dist，
 * 那里没有这三个新方法）。导入源码既能独立运行，又测的正是本工作树的契约。
 */

const PANEL = 'apps/uig/src/components/concurrency/concurrency-profile-panel.tsx';
const BASE = 'http://127.0.0.1:8799';

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// 一、SDK：请求路径 / HTTP 方法 / x-aap-client 头 / 请求体
// ---------------------------------------------------------------------------

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | undefined;
}

/**
 * 最小 fetch double：记录每次调用的 URL、方法、头、请求体与信号，并按 `reply`
 * 返回预置响应。头统一过 `Headers` 归一化（键小写），与服务端实际收到的一致。
 */
function recorder(reply: () => Response): { calls: Recorded[]; fetch: typeof fetch } {
  const calls: Recorded[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      signal: init?.signal ?? undefined,
    });
    return reply();
  };
  return { calls, fetch: impl as typeof fetch };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const POINT_IDS = [
  'acp.song-lyrics', 'acp.screenwriting', 'acp.mv-outline', 'acp.drama-storyboard',
  'acp.prompt-enhance', 'acp.character-compile', 'acp.cover-concept', 'acp.distribution-copy',
  'aap.llm-tournament', 'aap.code-worktree', 'aap.code-review', 'aap.lead-decompose',
  'aap.rsi-dev-search',
] as const;

function snapshot(): ConcurrencyProfileSnapshotView {
  return {
    config: {
      mode: 'custom',
      basePreset: 'medium',
      custom: { maxTotalConcurrency: 48, maxTaskConcurrency: 14, defaultCandidates: 8, defaultTopK: 2, pairwiseSwap: true },
      pointOverrides: { 'aap.code-review': { candidates: 4, selectTopK: 2 } },
    },
    presets: {
      low: {
        id: 'low', maxTotalConcurrency: 16, maxTaskConcurrency: 4, reservedInteractiveSlots: 4,
        defaultCandidates: 3, defaultTopK: 1, pairwiseSwap: false, codeCandidates: 1,
        codeReviewPerspectives: 2, rsiNonPgConcurrency: 8,
      },
      medium: {
        id: 'medium', maxTotalConcurrency: 40, maxTaskConcurrency: 12, reservedInteractiveSlots: 10,
        defaultCandidates: 6, defaultTopK: 2, pairwiseSwap: true, codeCandidates: 2,
        codeReviewPerspectives: 3, rsiNonPgConcurrency: 32,
      },
      high: {
        id: 'high', maxTotalConcurrency: 72, maxTaskConcurrency: 24, reservedInteractiveSlots: 18,
        defaultCandidates: 12, defaultTopK: 2, pairwiseSwap: true, codeCandidates: 3,
        codeReviewPerspectives: 5, rsiNonPgConcurrency: 72,
      },
    },
    points: POINT_IDS.map((id, index) => ({
      id,
      project: id.startsWith('aap.') ? 'aap' : 'acp',
      title: `点位 ${index + 1}`,
      defaultStrategy: 'best_of_n_deterministic',
      defaultTopK: 1,
      maxCandidates: 16,
      allowSynthesis: false,
    })),
    updatedAt: '2026-11-24T09:30:00.000Z',
    source: 'configured',
  };
}

test('getConcurrencyProfile：GET /api/v1/concurrency-profile 且透传 signal 与只读快照', async () => {
  const fixture = snapshot();
  const { calls, fetch } = recorder(() => json(fixture));
  const client = createClient({ baseUrl: BASE, fetch });
  const controller = new AbortController();

  const result = await client.getConcurrencyProfile(controller.signal);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BASE}/api/v1/concurrency-profile`);
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.body, undefined);
  assert.equal(calls[0]!.signal, controller.signal, '取消信号必须原样交给 fetch');
  // 只读投影逐字段透传：13 个点位、三档预设、来源与更新时间都不许被改写。
  assert.deepEqual(result, fixture);
  assert.equal(result.points.length, 13);
  assert.deepEqual(result.presets.medium.id, 'medium');
  assert.equal(result.source, 'configured');
});

test('updateConcurrencyProfile：PUT 全量配置，带 JSON 头与 x-aap-client: sdk', async () => {
  const config: ConcurrencyConfigView = {
    mode: 'high',
    pointOverrides: { 'aap.code-worktree': { enabled: false, candidates: 3, selectTopK: 1 } },
  };
  const saved = { ...snapshot(), config };
  const { calls, fetch } = recorder(() => json(saved));
  const client = createClient({ baseUrl: BASE, fetch });

  const result = await client.updateConcurrencyProfile(config);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BASE}/api/v1/concurrency-profile`);
  assert.equal(calls[0]!.method, 'PUT');
  assert.equal(calls[0]!.headers['x-aap-client'], 'sdk');
  assert.equal(calls[0]!.headers['content-type'], 'application/json');
  // 请求体是配置本身（不是 `{ config }` 之类的包装），键与值一个不多一个不少。
  assert.deepEqual(calls[0]!.body, config);
  assert.deepEqual(result.config, config);

  // custom 模式必须把 basePreset / custom 原样送出（服务端据此取基线档）。
  const customCalls = recorder(() => json(saved));
  const customClient = createClient({ baseUrl: BASE, fetch: customCalls.fetch });
  const customConfig: ConcurrencyConfigView = {
    mode: 'custom',
    basePreset: 'low',
    custom: { maxTotalConcurrency: 20, defaultCandidates: 4, defaultTopK: 2, pairwiseSwap: false },
  };
  await customClient.updateConcurrencyProfile(customConfig);
  assert.deepEqual(customCalls.calls[0]!.body, customConfig);
});

test('resolveConcurrencyPoint：POST 解析入口，省略 runOverride 时不带该键', async () => {
  const policy = {
    enabled: true,
    pointId: 'aap.code-review',
    mode: 'medium' as const,
    strategy: 'multi_critic_panel' as const,
    effectiveConcurrency: 12,
    candidates: 4,
    selectTopK: 2,
    pairwiseSwap: true,
    criticCount: 3,
    allowSynthesis: true,
    decisionDigest: 'a'.repeat(64),
  };
  const { calls, fetch } = recorder(() => json(policy));
  const client = createClient({ baseUrl: BASE, fetch });

  const result = await client.resolveConcurrencyPoint('aap.code-review');

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${BASE}/api/v1/concurrency-profile/resolve`);
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.headers['x-aap-client'], 'sdk');
  assert.equal(calls[0]!.headers['content-type'], 'application/json');
  // 没有运行覆写时绝不能送一个 `runOverride: undefined` 的键。
  assert.deepEqual(calls[0]!.body, { pointId: 'aap.code-review' });
  assert.ok(!('runOverride' in (calls[0]!.body as Record<string, unknown>)));
  assert.deepEqual(result, policy);
});

test('resolveConcurrencyPoint：带 runOverride 时原样送出且支持单独取消信号', async () => {
  const policy = {
    enabled: true, pointId: 'aap.lead-decompose', mode: 'custom' as const,
    strategy: 'rubric_then_tournament' as const, effectiveConcurrency: 6, candidates: 5,
    selectTopK: 3, pairwiseSwap: false, criticCount: 3, allowSynthesis: true,
    decisionDigest: 'b'.repeat(64),
  };
  const { calls, fetch } = recorder(() => json(policy));
  const client = createClient({ baseUrl: BASE, fetch });
  const runOverride: ConcurrencyPointOverrideView = { candidates: 5, selectTopK: 3, pairwiseSwap: false };
  const controller = new AbortController();

  await client.resolveConcurrencyPoint('aap.lead-decompose', runOverride, controller.signal);

  assert.deepEqual(calls[0]!.body, { pointId: 'aap.lead-decompose', runOverride });
  assert.deepEqual((calls[0]!.body as { runOverride: unknown }).runOverride, runOverride);
  assert.equal(calls[0]!.signal, controller.signal);
});

test('503 未装配：三个入口都原样抛 ApiError（状态码 + 服务端消息），不兜底', async () => {
  const message = '并发配置中心未装配：本机没有可用的配置仓储。';
  const cases: Array<[string, (client: ReturnType<typeof createClient>) => Promise<unknown>]> = [
    ['getConcurrencyProfile', client => client.getConcurrencyProfile()],
    ['updateConcurrencyProfile', client => client.updateConcurrencyProfile({ mode: 'low' })],
    ['resolveConcurrencyPoint', client => client.resolveConcurrencyPoint('aap.code-review')],
  ];
  for (const [name, call] of cases) {
    const { calls, fetch } = recorder(() => json({ message }, 503));
    const client = createClient({ baseUrl: BASE, fetch });
    await assert.rejects(
      call(client),
      (failure: unknown) => {
        assert.ok(failure instanceof ApiError, `${name} 必须抛 ApiError`);
        assert.equal(failure.status, 503, `${name} 必须保留 503`);
        assert.equal(failure.message, message, `${name} 必须透传服务端消息，不许改写`);
        return true;
      },
      `${name} 在未装配时必须 fail-closed`,
    );
    assert.equal(calls.length, 1);
  }
  // 非 JSON 错误体回落成通用文案，但状态码仍然保留。
  const raw = recorder(() => new Response('unavailable', { status: 503 }));
  await assert.rejects(
    createClient({ baseUrl: BASE, fetch: raw.fetch }).getConcurrencyProfile(),
    (failure: unknown) => failure instanceof ApiError && failure.status === 503
      && /HTTP 503/.test(failure.message),
  );
});

test('只增不删：既有 SDK 方法仍在，新增三个方法与它们同源可见', () => {
  const client = createClient({ baseUrl: BASE, fetch: (async () => json({})) as typeof fetch });
  for (const name of [
    'listWorkflows', 'listTasks', 'getWorkbench', 'createTask', 'getTask', 'listApprovals',
    'listDevTracks', 'createDevTrack', 'listWorkers', 'reapDeadWorkers', 'getOptimizerTracks',
    'triggerIntegrationBatch', 'getTraceTree', 'listAutoPolicies',
  ]) {
    assert.equal(typeof (client as unknown as Record<string, unknown>)[name], 'function', `既有 ${name} 不得丢失`);
  }
  for (const name of ['getConcurrencyProfile', 'updateConcurrencyProfile', 'resolveConcurrencyPoint']) {
    assert.equal(typeof (client as unknown as Record<string, unknown>)[name], 'function', `缺少 ${name}`);
  }
});

// ---------------------------------------------------------------------------
// 二、UIG 面板：依赖红线与设计系统护栏
// ---------------------------------------------------------------------------

const panel = read(PANEL);

/** 面板里出现过的所有模块说明符（静态 import / export from / 动态 import）。 */
function specifiers(source: string): string[] {
  const found = new Set<string>();
  for (const pattern of [
    /\b(?:import|export)\b(?:(?!;|\b(?:import|export)\b)[^'"])*?\bfrom\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) found.add(match[2]!);
  }
  return [...found];
}

test('面板只从 @aap/sdk、react 与本地 UI/工具模块导入，不碰服务端 src/、pg、fastify', () => {
  const allowedBare = /^(?:@aap\/sdk|react|react-dom|@radix-ui\/|lucide-react|clsx|tailwind-merge|class-variance-authority)/;
  for (const specifier of specifiers(panel)) {
    assert.doesNotMatch(specifier, /(?:^|\/)src\//, `面板不得导入服务端 src/：${specifier}`);
    assert.doesNotMatch(specifier, /^(?:pg|fastify)(?:\/|$)/, `面板不得导入 pg / fastify：${specifier}`);
    if (specifier.startsWith('.')) {
      // 相对导入只允许落在 UIG 自己的 src 树内（不得上跳到仓库根或服务端源码）。
      assert.doesNotMatch(specifier, /^\.\.\/\.\.\/\.\./, `面板不得上跳到仓库根：${specifier}`);
      continue;
    }
    assert.match(specifier, allowedBare, `面板导入了未登记的外部依赖：${specifier}`);
  }
  // 必须真的经 SDK 读写，而不是自己发裸请求。
  assert.match(panel, /from '@aap\/sdk'/, '面板必须从 @aap/sdk 导入');
  assert.doesNotMatch(panel, /\bfetch\s*\(/, '面板不得发裸 fetch');
});

test('面板没有裸色值与低于 11px 的微字（Obsidian Cyber 令牌纪律）', () => {
  const withoutComments = panel.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // 与 tests/uig-design-system.test.ts 同口径：十六进制与 rgb/rgba/hsl 函数都算字面颜色。
  const hex = withoutComments.match(/#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g) ?? [];
  const fn = withoutComments.match(/(?<![\w-])(?:rgba?|hsla?|hwb)\(/gi) ?? [];
  assert.deepEqual([...hex, ...fn], [], '面板只能用语义令牌或 Tailwind 语义类，不得写裸色值');
  // 微字：className 里的任意值字号同样受 11px 下限约束。
  for (const match of withoutComments.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
    assert.ok(Number(match[1]) >= 11, `text-[${match[1]}px] 低于 11px 下限`);
  }
  assert.doesNotMatch(withoutComments, /\bfontSize\s*=/, '不得把字号写进 SVG / 内联样式');
  assert.doesNotMatch(withoutComments, /font-size\s*:/, '不得内联写 font-size');
});

test('面板具备 fail-closed 三态：读取中、显式未知、就绪；未知态禁用保存', () => {
  // 读取中：骨架屏。
  assert.match(panel, /<Skeleton/, '读取中必须显示骨架屏');
  // 未知：显式「状态未知（读取失败）」并由 StatusUnknown 呈现说明，绝不伪造默认档位。
  assert.match(panel, /状态未知（读取失败）/, '失败态必须显式写出「状态未知（读取失败）」');
  assert.match(panel, /<StatusUnknown/, '失败态必须使用 StatusUnknown 降级卡');
  assert.match(panel, /本机未装配并发配置中心（503）/, '503 必须如实说明「本机未装配」');
  // 保存按钮的可用性必须同时取决于「已知」与「无问题」，未知时被禁用。
  assert.match(
    panel,
    /disabled=\{!canEdit\s*\|\|\s*problems\.length\s*>\s*0\}/,
    '保存按钮必须在未知/有误时禁用',
  );
  assert.match(panel, /const canEdit = known && !loading && !busy;/, '未知态必须整体禁用编辑');
  // 失败即作废旧快照，不能把旧配置继续当权威状态。
  assert.match(panel, /setSnapshot\(null\)/, '读取失败必须作废旧快照');
  assert.match(panel, /setDrafts\(null\)/, '读取失败必须作废编辑草稿');
});

test('面板覆盖三档切换、custom 数值与 13 点位分组（AAP / ACP 两栏）', () => {
  assert.match(panel, /MODE_ORDER[^\n]*\[[^\]]*'low'[\s\S]*?'medium'[\s\S]*?'high'[\s\S]*?'custom'/, '四态模式顺序必须完整');
  for (const label of ['低', '中', '高', '自定义']) {
    assert.ok(panel.includes(`${label}:`) || panel.includes(`'${label}'`), `缺少档位文案 ${label}`);
  }
  // custom 数值面：整机上限 1..90、单任务并发、默认候选数 1..32、默认选取数三选一、Pairwise 开关。
  assert.match(panel, /MAX_TOTAL_CEILING = 90/, '整机并发上限必须是 90');
  assert.match(panel, /MAX_CANDIDATES_CEILING = 32/, '默认候选数上限必须是 32');
  assert.match(panel, /TOP_K_CHOICES = \[1, 2, 3\]/, '默认选取数只给 1 / 2 / 3 三选一');
  assert.match(panel, /Pairwise 交换盲评/, '必须有 Pairwise 交换盲评开关');
  assert.match(panel, /min=\{1\}/, '数值输入必须带 1 的下界');
  // 13 点位按项目分两栏：用服务端给的 `project` 分组，而不是前端写死清单。
  assert.match(panel, /\['aap', 'acp'\] as const/, '点位必须分 AAP / ACP 两栏');
  assert.match(panel, /point\.project === project/, '分组必须来自服务端 point.project');
  assert.match(panel, /defaultStrategy|point\.defaultTopK/, '点位行必须展示服务端登记的默认值');
});

test('面板不静默丢配置：未暴露的覆写字段与 custom 字段随保存原样带回', () => {
  // 面板只暴露 enabled / candidates / selectTopK 与 5 个 custom 字段，其余放在 `rest`，
  // 保存时再 `...rest` 展开，服务端已有的 strategy / criticCount / allowSynthesis 等不被抹掉。
  assert.match(panel, /rest: Omit<[\s\S]*?>/, '点位与 custom 必须保留未暴露字段的类型');
  assert.match(panel, /\.\.\.draft\.rest/, '点位覆写保存时必须展开 rest');
  assert.match(panel, /\.\.\.drafts\.custom\.rest/, 'custom 保存时必须展开 rest');
  // 全量 PUT：只在有覆写时才写 pointOverrides 键，不送空对象冒充「清空」。
  assert.match(panel, /Object\.keys\(pointOverrides\)\.length > 0 \? \{ pointOverrides \}/, '空覆写不送键');
});
