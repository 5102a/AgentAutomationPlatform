import assert from 'node:assert/strict';
import { test } from 'node:test';

interface StepLike { op: string; [key: string]: unknown }
interface AssertionLike { type: string; stepIndex?: number; value?: string; count?: number }
interface RecipeLike {
  id: string;
  name: string;
  description: string;
  startUrl: string;
  params: Record<string, unknown>;
  steps: StepLike[];
  assertions: AssertionLike[];
}
interface AttemptRecord {
  recipeId?: string;
  ok?: boolean;
  elapsedMs?: number;
  timedOut?: boolean;
  llmFallback?: boolean;
  drift?: boolean;
  modelRequests?: number;
  startedAt?: string;
  finishedAt?: string;
}
interface LatencyStats { count: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null; meanMs: number | null }
interface Summary {
  attempts: number;
  successes: number;
  failures: number;
  timeouts: number;
  llmFallbacks: number;
  drifts: number;
  invalidLatencies: number;
  successRate: number | null;
  latency: LatencyStats;
  latencySuccessful: LatencyStats;
}
interface BaselineModule {
  REPORT_SCHEMA: string;
  EXPECTED_RECIPE_COUNT: number;
  DEFAULT_ATTEMPTS: number;
  buildFixturePages: () => Record<string, string>;
  buildRecipeDefinitions: (origin: string) => RecipeLike[];
  buildReentryRecipe: (origin: string) => RecipeLike;
  validateRecipeSet: (recipes: unknown, options?: { expectedCount?: number }) => { ok: boolean; errors: string[] };
  hashRecipeSet: (recipes: unknown) => string;
  hashFixturePages: (pages: Record<string, string>) => string;
  classifyAttempt: (record: unknown) => {
    ok: boolean;
    reasons: string[];
    timedOut: boolean;
    llmFallback: boolean;
    drift: boolean;
    modelRequests: boolean;
  };
  percentile: (values: number[], p: number) => number | null;
  summarizeAttempts: (records: AttemptRecord[]) => Summary;
  summarizePerRecipe: (records: AttemptRecord[]) => Array<Summary & { recipeId: string; p95EqualsMax: boolean }>;
  validateRunReport: (report: unknown, options?: { expectedAttempts?: number }) => { ok: boolean; errors: string[] };
  parseArgs: (argv: string[]) => { json: boolean; selfTest: boolean; out: string; attempts: number; timeoutMs: number; chrome: string };
  runSelfTest: () => { ok: boolean; failures: string[] };
}

// 脚本是纯 .mjs（无类型声明），用运行时 URL 动态导入避免 tsc 解析失败。
const moduleUrl = new URL('../scripts/okr-recipe-real-baseline.mjs', import.meta.url).href;
const baseline = (await import(moduleUrl)) as BaselineModule;

const ORIGIN = 'http://127.0.0.1:45678';
const recipes = baseline.buildRecipeDefinitions(ORIGIN);
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

test('配方集恰好 15 条、id/name 唯一且通过内置校验', () => {
  assert.equal(recipes.length, baseline.EXPECTED_RECIPE_COUNT);
  assert.equal(new Set(recipes.map(recipe => recipe.id)).size, baseline.EXPECTED_RECIPE_COUNT);
  assert.equal(new Set(recipes.map(recipe => recipe.name)).size, baseline.EXPECTED_RECIPE_COUNT);
  const verdict = baseline.validateRecipeSet(recipes);
  assert.equal(verdict.ok, true, verdict.errors.join('; '));
});

test('配方参数覆盖全部 {{placeholder}}（缺参数会让真实回放直接失败）', () => {
  for (const recipe of recipes) {
    const serialized = JSON.stringify(recipe.steps);
    for (const match of serialized.matchAll(PLACEHOLDER)) {
      assert.ok(
        Object.hasOwn(recipe.params, match[1]),
        `${recipe.id} 使用了未提供参数的占位符 ${match[1]}`,
      );
    }
    assert.ok(!PLACEHOLDER.test(recipe.startUrl), `${recipe.id} 的 startUrl 残留占位符`);
    PLACEHOLDER.lastIndex = 0;
  }
});

test('配方步骤结构满足 browser_batch schema 的必填字段', () => {
  for (const recipe of recipes) {
    for (const [index, step] of recipe.steps.entries()) {
      const label = `${recipe.id}.steps[${index}](${step.op})`;
      if (['click', 'fill', 'select', 'read', 'check', 'press', 'hover', 'extract'].includes(step.op)) {
        assert.equal(typeof step.selector, 'string', `${label} 缺少 selector`);
      }
      if (step.op === 'scroll') {
        assert.ok(
          typeof step.selector === 'string' || Number.isFinite(step.deltaX) || Number.isFinite(step.deltaY),
          `${label} 需要 selector 或 deltaX/deltaY`,
        );
      }
      if (step.op === 'wait') {
        assert.ok(
          ['selector', 'target', 'text', 'settled', 'ms'].some(key => key in step),
          `${label} 需要 selector/target/text/settled/ms 之一`,
        );
      }
      if (step.op === 'fill' || step.op === 'select') {
        assert.equal(typeof step.value, 'string', `${label} 缺少 value`);
      }
      if (step.op === 'check') {
        assert.equal(typeof step.checked, 'boolean', `${label} 缺少 checked`);
      }
      if (step.op === 'drag') {
        assert.equal(typeof step.targetSelector, 'string', `${label} 缺少 targetSelector`);
      }
      if (step.op === 'goto') {
        assert.match(String(step.url), /^http:\/\/127\.0\.0\.1:\d+\//, `${label} 的 url 必须指向本地 fixture`);
      }
      if (step.op === 'tab') {
        assert.ok(['list', 'open', 'switch'].includes(String(step.action)), `${label} 的 action 非法`);
        if (step.action === 'open') assert.equal(typeof step.url, 'string', `${label} 缺少 url`);
      }
      if (step.op === 'dialog') {
        assert.ok(['accept', 'dismiss'].includes(String(step.action)), `${label} 的 action 非法`);
      }
      assert.ok(!('session' in step), `${label} 不得携带 session`);
    }
  }
});

test('断言索引落在步骤范围内且 url_prefix 绑定本次 fixture origin', () => {
  for (const recipe of recipes) {
    for (const assertion of recipe.assertions) {
      if (Number.isInteger(assertion.stepIndex)) {
        assert.ok(
          (assertion.stepIndex as number) >= 0 && (assertion.stepIndex as number) < recipe.steps.length,
          `${recipe.id} 断言 stepIndex=${String(assertion.stepIndex)} 越界`,
        );
      }
      if (assertion.type === 'url_prefix') {
        assert.ok(String(assertion.value).startsWith(ORIGIN), `${recipe.id} 的 url_prefix 未绑定 origin`);
      }
      if (assertion.type === 'min_steps') {
        assert.ok((assertion.count as number) <= recipe.steps.length, `${recipe.id} 的 min_steps 超过实际步数`);
      }
    }
  }
});

test('配方覆盖 navigate/click/fill/extract/tab/wait/scroll 等真实动作', () => {
  const ops = new Set(recipes.flatMap(recipe => recipe.steps.map(step => step.op)));
  for (const op of ['click', 'fill', 'select', 'check', 'press', 'hover', 'scroll', 'wait', 'read', 'extract', 'tab', 'dialog', 'drag', 'goto']) {
    assert.ok(ops.has(op), `配方集缺少动作 ${op}`);
  }
});

test('校验器拒绝数量不符、外网 startUrl、未知 op 与空断言', () => {
  assert.equal(baseline.validateRecipeSet(recipes.slice(0, 14)).ok, false);
  assert.equal(
    baseline.validateRecipeSet(recipes.map((recipe, index) => (index === 0 ? { ...recipe, startUrl: 'https://example.com/x' } : recipe))).ok,
    false,
  );
  assert.equal(
    baseline.validateRecipeSet(recipes.map((recipe, index) => (index === 0 ? { ...recipe, steps: [{ op: 'teleport', selector: '#x' }] } : recipe))).ok,
    false,
  );
  assert.equal(
    baseline.validateRecipeSet(recipes.map((recipe, index) => (index === 0 ? { ...recipe, assertions: [] } : recipe))).ok,
    false,
  );
  assert.equal(baseline.validateRecipeSet(null).ok, false);
});

test('指纹稳定且对内容敏感', () => {
  const pages = baseline.buildFixturePages();
  assert.equal(baseline.hashRecipeSet(recipes), baseline.hashRecipeSet(baseline.buildRecipeDefinitions(ORIGIN)));
  assert.equal(baseline.hashFixturePages(pages), baseline.hashFixturePages(baseline.buildFixturePages()));
  const mutated = recipes.map((recipe, index) => (index === 0
    ? { ...recipe, steps: [...recipe.steps, { op: 'wait', ms: 50 }] }
    : recipe));
  assert.notEqual(baseline.hashRecipeSet(mutated), baseline.hashRecipeSet(recipes));
  assert.match(baseline.hashRecipeSet(recipes), /^sha256:[0-9a-f]{64}$/);
  assert.match(baseline.hashFixturePages(pages), /^sha256:[0-9a-f]{64}$/);
});

test('成功/失败/超时/LLM 回退/漂移/模型调用判定', () => {
  assert.equal(baseline.classifyAttempt({ ok: true, elapsedMs: 10 }).ok, true);
  assert.equal(baseline.classifyAttempt({ ok: false, elapsedMs: 10 }).ok, false);
  assert.equal(baseline.classifyAttempt({ ok: true, elapsedMs: 10, timedOut: true }).ok, false);
  assert.equal(baseline.classifyAttempt({ ok: true, elapsedMs: 10, llmFallback: true }).ok, false);
  assert.equal(baseline.classifyAttempt({ ok: true, elapsedMs: 10, drift: true }).ok, false);
  assert.equal(baseline.classifyAttempt({ ok: true, elapsedMs: 10, modelRequests: 1 }).ok, false);
  const reasons = baseline.classifyAttempt({ ok: false, elapsedMs: 10, timedOut: true, drift: true }).reasons;
  assert.deepEqual([...reasons].sort(), ['drift', 'error', 'timeout']);
  assert.equal(baseline.classifyAttempt(null).ok, false);
  assert.equal(baseline.classifyAttempt('ok').ok, false);
});

test('百分位采用最近秩口径', () => {
  assert.equal(baseline.percentile([5, 1, 3], 50), 3);
  assert.equal(baseline.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(baseline.percentile([42], 95), 42);
  assert.equal(baseline.percentile([], 95), null);
  assert.equal(baseline.percentile([1, 2], 0), null);
  assert.equal(baseline.percentile([1, 2], 101), null);
  assert.equal(baseline.percentile([1, Number.NaN, 3], 50), 1);
});

test('统计口径：分母不因失败收缩，失败耗时保留在延迟样本中', () => {
  const summary = baseline.summarizeAttempts([
    { recipeId: 'a', ok: true, elapsedMs: 100 },
    { recipeId: 'a', ok: false, elapsedMs: 900, timedOut: true },
    { recipeId: 'b', ok: true, elapsedMs: 300, drift: true },
    { recipeId: 'b', ok: true, elapsedMs: 200, llmFallback: true },
  ]);
  assert.equal(summary.attempts, 4);
  assert.equal(summary.successes, 1);
  assert.equal(summary.failures, 3);
  assert.equal(summary.timeouts, 1);
  assert.equal(summary.drifts, 1);
  assert.equal(summary.llmFallbacks, 1);
  assert.equal(summary.successRate, 0.25);
  assert.equal(summary.latency.count, 4);
  assert.equal(summary.latency.maxMs, 900);
  assert.equal(summary.latencySuccessful.count, 1);
  assert.equal(summary.latencySuccessful.maxMs, 100);
});

test('统计口径：缺失/非法耗时不进入延迟样本但保留分母', () => {
  const summary = baseline.summarizeAttempts([{ ok: true }, { ok: false, elapsedMs: -5 }]);
  assert.equal(summary.attempts, 2);
  assert.equal(summary.invalidLatencies, 2);
  assert.equal(summary.latency.count, 0);
  assert.equal(summary.latency.p95Ms, null);
  assert.equal(summary.successRate, 0.5);
  assert.equal(baseline.summarizeAttempts([]).successRate, null);
});

test('按配方分组统计保留每条配方的分母', () => {
  const grouped = baseline.summarizePerRecipe([
    { recipeId: 'a', ok: true, elapsedMs: 10 },
    { recipeId: 'a', ok: false, elapsedMs: 20 },
    { recipeId: 'b', ok: true, elapsedMs: 30 },
  ]);
  assert.equal(grouped.length, 2);
  const a = grouped.find(item => item.recipeId === 'a');
  assert.equal(a?.attempts, 2);
  assert.equal(a?.failures, 1);
});

test('per-recipe P95 在 n=10 最近秩下恒等于该配方 max（证据须显式披露）', () => {
  const attempts = Array.from({ length: 10 }, (_, index) => ({ recipeId: 'a', ok: true, elapsedMs: 100 + index * 10 }));
  const [group] = baseline.summarizePerRecipe(attempts);
  assert.equal(group?.latency.p95Ms, group?.latency.maxMs);
  assert.equal(group?.p95EqualsMax, true);
});

test('报告校验拒绝残缺/倒置的逐次时间戳与非数值 modelRequests 计数', () => {
  const attempts = Array.from({ length: 150 }, (_, index) => ({
    recipeId: `r${index % 15}`,
    ok: true,
    elapsedMs: 100,
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: '2026-12-20T00:00:01.000Z',
  }));
  const base = {
    schema: baseline.REPORT_SCHEMA,
    environment: { recipeSetHash: 'sha256:x', fixtureHash: 'sha256:y', nodeVersion: 'v24.0.0', chromeVersion: '158.0.0.0' },
    config: { expectedAttempts: 150, fallbackToL2: false },
    attempts,
    summary: baseline.summarizeAttempts(attempts),
    reentry: { covered: true },
    cleanup: { residualProfiles: 0 },
  };
  assert.equal(baseline.validateRunReport(base).ok, true);
  const missingFinish = attempts.map((record, index) => (index === 0 ? { ...record, finishedAt: undefined } : record));
  assert.equal(baseline.validateRunReport({ ...base, attempts: missingFinish }).ok, false);
  const inverted = attempts.map((record, index) => (index === 0 ? { ...record, startedAt: '2026-12-20T00:00:05.000Z' } : record));
  assert.equal(baseline.validateRunReport({ ...base, attempts: inverted }).ok, false);
  assert.equal(baseline.validateRunReport({ ...base, zeroModel: { modelRequestsTotal: 0 } }).ok, true);
  assert.equal(baseline.validateRunReport({ ...base, zeroModel: { modelRequestsTotal: 'zero' } }).ok, false);
});

test('报告校验拒绝分母收缩、残留 profile、缺指纹与非零模型口径', () => {
  const attempts = Array.from({ length: 150 }, (_, index) => ({ recipeId: `r${index % 15}`, ok: true, elapsedMs: 100 }));
  const base = {
    schema: baseline.REPORT_SCHEMA,
    environment: { recipeSetHash: 'sha256:x', fixtureHash: 'sha256:y', nodeVersion: 'v24.0.0', chromeVersion: '158.0.0.0' },
    config: { expectedAttempts: 150, fallbackToL2: false },
    attempts,
    summary: baseline.summarizeAttempts(attempts),
    reentry: { covered: true },
    cleanup: { residualProfiles: 0 },
  };
  assert.equal(baseline.validateRunReport(base).ok, true);

  assert.equal(baseline.validateRunReport({ ...base, attempts: attempts.slice(0, 149) }).ok, false);
  assert.equal(baseline.validateRunReport({ ...base, cleanup: { residualProfiles: 1 } }).ok, false);
  assert.equal(baseline.validateRunReport({ ...base, config: { expectedAttempts: 150, fallbackToL2: true } }).ok, false);
  assert.equal(
    baseline.validateRunReport({ ...base, environment: { ...base.environment, chromeVersion: '' } }).ok,
    false,
  );
  assert.equal(baseline.validateRunReport({ ...base, reentry: null }).ok, false);
  assert.equal(baseline.validateRunReport(null).ok, false);
  const broken = baseline.summarizeAttempts(attempts);
  broken.successes += 1;
  assert.equal(baseline.validateRunReport({ ...base, summary: broken }).ok, false);
});

test('参数解析默认值与非法输入拒绝', () => {
  const defaults = baseline.parseArgs([]);
  assert.equal(defaults.attempts, baseline.DEFAULT_ATTEMPTS);
  assert.equal(defaults.json, false);
  assert.equal(defaults.selfTest, false);
  assert.equal(baseline.parseArgs(['--json', '--out', 'evidence.json']).out, 'evidence.json');
  assert.equal(baseline.parseArgs(['--attempts', '3']).attempts, 3);
  assert.throws(() => baseline.parseArgs(['--attempts', '0']));
  assert.throws(() => baseline.parseArgs(['--timeout-ms', '10']));
  assert.throws(() => baseline.parseArgs(['--unknown']));
});

test('重入配方可编译：参数齐备且断言覆盖提交次数', () => {
  const recipe = baseline.buildReentryRecipe(ORIGIN);
  for (const match of JSON.stringify(recipe.steps).matchAll(PLACEHOLDER)) {
    assert.ok(Object.hasOwn(recipe.params, match[1]), `重入配方缺少参数 ${match[1]}`);
  }
  PLACEHOLDER.lastIndex = 0;
  assert.ok(recipe.assertions.some(assertion => assertion.type === 'step_text_includes' && String(assertion.value).includes('提交次数 1')));
});

test('脚本自检通过', () => {
  const verdict = baseline.runSelfTest();
  assert.equal(verdict.ok, true, verdict.failures.join('; '));
});
