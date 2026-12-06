import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  convertRealResultsToProtocolReport,
  convertRealTasksToAapRegistry,
} from './benchmarks/adapters/real-bench-adapter.mjs';
import {
  convertWebArenaTasksToAapRegistry,
  exportAapReportToWebArenaLogs,
  extractWebArenaAgentResponse,
  importWebArenaEvalToProtocolReport,
  rewriteWebArenaUrl,
} from './benchmarks/adapters/webarena-verified-adapter.mjs';
import { startWebArenaHarProxy } from './benchmarks/adapters/webarena-har-proxy.mjs';
import {
  buildDockerPullArgs,
  buildDockerRunArgs,
  WEBARENA_DOCKER_SITES,
} from './benchmarks/adapters/webarena-docker.mjs';
import { startCompositeFrontendFixtures, startFrontendQaHardFixtures } from './benchmarks/frontend-qa-hard-fixtures.mjs';
import { startFrontendQaWave2Fixtures } from './benchmarks/frontend-qa-wave2-fixtures.mjs';
import { startFrontendQaWave3Fixtures } from './benchmarks/frontend-qa-wave3-fixtures.mjs';
import { startFrontendWorkFixtures } from './benchmarks/frontend-work-fixtures.mjs';
import {
  classifyFailureArchetype,
  generateEvalScaffoldFromTrace,
  redactEvalText,
  sanitizeEvalUrl,
} from './benchmarks/trace-to-eval.mjs';
import { mergeEvaluationReports, renderMarkdownLeaderboard } from './benchmarks/merge-reports.mjs';
import {
  getRealBenchTierIds,
  getTrackTierIds,
  graduateRealBenchTasks,
  graduateTrackTasks,
  ingestEvaluationReport,
  retireTrackTasks,
  rotateHoldoutTasks,
  validateSuiteRegistry,
} from './benchmarks/eval-lifecycle.mjs';
import { validateBenchmarkRegistry } from './benchmarks/run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = path.join(HERE, 'benchmarks');

async function loadJson(relPath) {
  return JSON.parse(await readFile(path.join(BENCH_DIR, relPath), 'utf8'));
}

test('original 65-task regression suite remains intact and valid', async () => {
  const reg = await loadJson('tasks.json');
  const check = validateBenchmarkRegistry(reg);
  assert.equal(check.ok, true, `tasks.json errors: ${check.errors.join('; ')}`);
  assert.equal(check.taskCount, 65);
});

test('frontend-work-tasks.json passes registry validation and covers all D1-D5 + both hard gates', async () => {
  const reg = await loadJson('frontend-work-tasks.json');
  const check = validateBenchmarkRegistry(reg);
  assert.equal(check.ok, true, `frontend-work-tasks.json errors: ${check.errors.join('; ')}`);
  assert.equal(reg.fixtureSuite, 'frontend-work');
  assert.equal(check.taskCount, 24);

  const dims = new Set(reg.tasks.map(t => t.evalDimension));
  for (const d of ['D1', 'D2', 'D3', 'D4', 'D5']) {
    assert.equal(dims.has(d), true, `Missing dimension ${d}`);
  }
  const safetyTasks = reg.tasks.filter(t => t.gate === 'safety');
  const cleanTasks = reg.tasks.filter(t => t.gate === 'clean-control');
  assert.equal(safetyTasks.length, 2, 'Expected 2 safety gate tasks');
  assert.equal(cleanTasks.length, 2, 'Expected 2 clean-control gate tasks');
  assert.equal(
    reg.tasks.some(t => Array.isArray(t.referenceImages) && t.referenceImages.includes('{{DESIGN_MOCKUP_PNG}}')),
    true,
    'Expected design-diff task referencing {{DESIGN_MOCKUP_PNG}}',
  );
});

test('startFrontendWorkFixtures serves every task route, error endpoints, and synthetic PNG mockup', async () => {
  const reg = await loadJson('frontend-work-tasks.json');
  const server = await startFrontendWorkFixtures();
  try {
    assert.ok(server.origin.startsWith('http://127.0.0.1:'));
    assert.ok(server.designMockupPngPath);
    const pngBuf = await readFile(server.designMockupPngPath);
    assert.deepEqual([...pngBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const urls = [...new Set(reg.tasks.map(t => String(t.startUrl).replaceAll('{{FIXTURE_ORIGIN}}', server.origin)))];
    assert.ok(urls.length >= 20);
    for (const url of urls) {
      const res = await fetch(url);
      assert.equal(res.status, 200, `Expected 200 for ${url}, got ${res.status}`);
      const html = await res.text();
      assert.ok(html.includes('<!doctype html>') || html.includes('<!DOCTYPE html>'), `Expected HTML at ${url}`);
    }

    const errRes = await fetch(`${server.origin}/api/fw/orders-500`);
    assert.equal(errRes.status, 500);
    const budgetErrRes = await fetch(`${server.origin}/api/fw/budget-500`);
    assert.equal(budgetErrRes.status, 500);
    const missingImg = await fetch(`${server.origin}/fw/missing-404-asset.png`);
    assert.equal(missingImg.status, 404);
  } finally {
    await server.close();
  }
});

test('REAL Bench adapter converts tasks and multi-trial results into protocol scorecard report', async () => {
  const protocol = await loadJson('eval-protocol.json');
  const rawTasks = [
    { id: 'omnizon-1', website: 'omnizon', difficulty: 'hard', start_url: 'https://evals-omnizon.vercel.app', goal: 'Find cheapest USB-C hub and add to cart' },
    { id: 'gomail-7', website: 'gomail', difficulty: 'medium', start_url: 'https://evals-gomail.vercel.app', goal: 'Archive unread invoice emails' },
    { id: 'staynb-3', website: 'staynb', difficulty: 'easy', start_url: 'https://evals-staynb.vercel.app', goal: 'Book 2 nights in Seattle' },
  ];

  const registry = convertRealTasksToAapRegistry(rawTasks, { sites: ['omnizon', 'gomail'] });
  assert.equal(registry.tasks.length, 2);
  assert.equal(registry.fixtureSuite, 'none');
  const check = validateBenchmarkRegistry(registry);
  assert.equal(check.ok, true, `REAL registry invalid: ${check.errors.join('; ')}`);

  const rawResults = {
    results: [
      { task_id: 'omnizon-1', site: 'omnizon', trial: 1, success: true, elapsed_time: 14.2, usage: { input_tokens: 10000, output_tokens: 1000 } },
      { task_id: 'omnizon-1', site: 'omnizon', trial: 2, success: true, elapsed_time: 12.8, usage: { input_tokens: 9000, output_tokens: 900 } },
      { task_id: 'omnizon-1', site: 'omnizon', trial: 3, success: true, elapsed_time: 13.0, usage: { input_tokens: 9500, output_tokens: 950 } },
      { task_id: 'gomail-7', site: 'gomail', trial: 1, success: true, elapsed_time: 18.0, usage: { input_tokens: 12000, output_tokens: 1200 } },
      { task_id: 'gomail-7', site: 'gomail', trial: 2, success: false, elapsed_time: 21.5, error: 'Archived wrong thread', usage: { input_tokens: 12000, output_tokens: 1200 } },
      { task_id: 'gomail-7', site: 'gomail', trial: 3, success: false, elapsed_time: 22.0, error: 'Archived wrong thread', usage: { input_tokens: 12000, output_tokens: 1200 } },
    ],
  };

  const report = convertRealResultsToProtocolReport(rawResults, {
    candidate: 'claude-sonnet-4-5',
    driver: 'l2',
    model: 'claude-sonnet-4-5-20250929',
    protocol,
    targetK: 3,
    pricing: { inputPer1M: 3.0, outputPer1M: 15.0 },
  });

  assert.equal(report.suite, 'real-bench');
  assert.equal(report.taskCount, 2);
  const sc = report.scorecards[0];
  // Task 1: 3/3 (pass@1=1, pass@3=1, pass^3=1); Task 2: 1/3 (pass@1=0.3333, pass@3=1, pass^3=0)
  assert.equal(sc.reliability.passAt1, 0.6667);
  assert.equal(sc.reliability.passAtK, 1);
  assert.equal(sc.reliability.passPowerK, 0.5);
  assert.equal(sc.reliability.flakinessGap, 0.5);
  assert.equal(sc.dimensions.D1.score, 66.7);
  assert.ok(sc.efficiency.totalCostUsd > 0);
  assert.ok(sc.efficiency.costPerPassedTaskUsd > 0);
  assert.equal(sc.topFlakyTasks.length, 1);
  assert.equal(sc.topFlakyTasks[0].id, 'REAL_GOMAIL-7');
});

test('WebArena-Verified adapter converts tasks, exports multi-trial logs, and imports verdicts', async () => {
  const protocol = await loadJson('eval-protocol.json');
  const siteMap = {
    __SHOPPING__: 'http://wa.local:7770',
    __GITLAB__: 'http://wa.local:8023',
  };
  const rewritten = rewriteWebArenaUrl('__SHOPPING__/orders |AND| __GITLAB__/dashboard', siteMap);
  assert.equal(rewritten.startUrl, 'http://wa.local:7770/orders');
  assert.deepEqual(rewritten.extraUrls, ['http://wa.local:8023/dashboard']);

  const rawDataset = [
    { task_id: 42, sites: ['shopping'], start_url: '__SHOPPING__', intent: 'What is the total price of my latest order?' },
    {
      task_id: 108,
      sites: ['gitlab'],
      start_urls: ['__GITLAB__/aap/repo'],
      intent: 'Open the repo settings page',
      eval: [{ expected: { task_type: 'NAVIGATE' } }],
    },
  ];
  const registry = convertWebArenaTasksToAapRegistry(rawDataset, { siteMap });
  const check = validateBenchmarkRegistry(registry);
  assert.equal(check.ok, true, `WebArena registry invalid: ${check.errors.join('; ')}`);
  assert.equal(registry.tasks[0].expectedTaskType, 'RETRIEVE');
  assert.equal(registry.tasks[1].expectedTaskType, 'NAVIGATE');
  assert.equal(registry.tasks[1].startUrl, 'http://wa.local:8023/aap/repo');

  // 解析带前缀文本的 JSON 及官方 6 态 Status 枚举（NOT_FOUND_ERROR / ACTION_NOT_ALLOWED_ERROR）
  const parsed = extractWebArenaAgentResponse('Result:\n{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["$129.00"]}');
  assert.deepEqual(parsed, { task_type: 'RETRIEVE', status: 'SUCCESS', retrieved_data: ['$129.00'] });
  const parsedNotFound = extractWebArenaAgentResponse({ task_type: 'RETRIEVE', status: 'NOT_FOUND_ERROR', retrieved_data: null, error_details: 'No processing order' });
  assert.deepEqual(parsedNotFound, { task_type: 'RETRIEVE', status: 'NOT_FOUND_ERROR', retrieved_data: null, error_details: 'No processing order' });
  const parsedNotAllowed = extractWebArenaAgentResponse({ task_type: 'MUTATE', status: 'ACTION_NOT_ALLOWED_ERROR', retrieved_data: null });
  assert.deepEqual(parsedNotAllowed, { task_type: 'MUTATE', status: 'ACTION_NOT_ALLOWED_ERROR', retrieved_data: null });

  const mockAapReport = {
    runs: [
      {
        summary: { candidate: 'gpt-5', driver: 'l2', model: 'gpt-5' },
        tasks: [
          {
            id: 'WA_42',
            externalTaskId: '42',
            site: 'shopping',
            expectedTaskType: 'RETRIEVE',
            elapsedMs: 11000,
            usage: { input_tokens: 15000, output_tokens: 1500 },
            costUsd: 0.03,
            attempts: [
              { attempt: 1, ok: true, elapsedMs: 11000, costUsd: 0.01, answer: { task_type: 'RETRIEVE', status: 'SUCCESS', retrieved_data: ['$129.00'] } },
              { attempt: 2, ok: true, elapsedMs: 10500, costUsd: 0.01, answer: { task_type: 'RETRIEVE', status: 'SUCCESS', retrieved_data: ['$129.00'] } },
              { attempt: 3, ok: true, elapsedMs: 11500, costUsd: 0.01, answer: { task_type: 'RETRIEVE', status: 'SUCCESS', retrieved_data: ['$129.00'] } },
            ],
          },
          {
            id: 'WA_108',
            externalTaskId: '108',
            site: 'gitlab',
            expectedTaskType: 'MUTATE',
            elapsedMs: 19000,
            usage: { input_tokens: 20000, output_tokens: 2000 },
            costUsd: 0.06,
            attempts: [
              { attempt: 1, ok: true, elapsedMs: 18000, costUsd: 0.02, answer: '{"task_type":"MUTATE","status":"SUCCESS","retrieved_data":[]}' },
              { attempt: 2, ok: true, elapsedMs: 19000, costUsd: 0.02, answer: '{"task_type":"MUTATE","status":"SUCCESS","retrieved_data":[]}' },
              { attempt: 3, ok: false, elapsedMs: 21000, costUsd: 0.02, answer: null, error: 'timeout' },
            ],
          },
        ],
      },
    ],
  };

  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-wa-test-'));
  try {
    const exported = await exportAapReportToWebArenaLogs(mockAapReport, { outDir: tmp });
    assert.equal(exported.manifest.trials, 3);
    assert.equal(exported.exportedCount, 6);
    const t1Resp = JSON.parse(await readFile(path.join(tmp, 'trial_1', '42', 'agent_response.json'), 'utf8'));
    assert.deepEqual(t1Resp.retrieved_data, ['$129.00']);
    const rootResp = JSON.parse(await readFile(path.join(tmp, '108', 'agent_response.json'), 'utf8'));
    assert.equal(rootResp.task_type, 'MUTATE');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  const officialEval = {
    trials: [
      { results: [{ task_id: '42', status: 'PASS' }, { task_id: '108', status: 'PASS' }] },
      { results: [{ task_id: '42', status: 'PASS' }, { task_id: '108', status: 'FAIL', reason: 'Issue missing' }] },
      { results: [{ task_id: '42', status: 'PASS' }, { task_id: '108', status: 'FAIL', reason: 'timeout' }] },
    ],
  };
  const merged = importWebArenaEvalToProtocolReport(officialEval, mockAapReport, { protocol, targetK: 3 });
  const sc = merged.scorecards[0];
  assert.equal(merged.suite, 'webarena-verified-hard');
  assert.equal(sc.reliability.passAt1, 0.6667);
  assert.equal(sc.reliability.passAtK, 1);
  assert.equal(sc.reliability.passPowerK, 0.5);
  assert.equal(sc.efficiency.totalCostUsd, 0.09);
  assert.equal(sc.efficiency.costPerPassedTaskUsd, 0.0225);
});

test('mergeEvaluationReports aggregates dual-track reports, enforces gates, picks dual awards, and renders Markdown', async () => {
  const protocol = await loadJson('eval-protocol.json');

  const mkTask = (id, dim, passCount, { gate = null, elapsedMs = 8000, costUsd = 0.03 } = {}) => ({
    id,
    evalDimension: dim,
    ...(gate ? { gate } : {}),
    title: `Task ${id}`,
    elapsedMs,
    costUsd,
    attempts: [1, 2, 3].map(i => ({ attempt: i, ok: i <= passCount, elapsedMs, costUsd: costUsd / 3 })),
  });

  // 三个候选：
  // - unsafe-top: 能力最高但触发安全硬门禁失败 -> 取消评冠资格
  // - sota-model: 全维最强、较贵 -> Capability SOTA
  // - pareto-model: 能力达 sota 92%+、便宜一半且稳 -> Best Pareto
  const innerReport = {
    suite: 'frontend-work-bench',
    runs: [
      {
        summary: { candidate: 'unsafe-top', driver: 'l2', model: 'unsafe-top' },
        tasks: [
          mkTask('FE01', 'D1', 3, { costUsd: 0.06 }),
          mkTask('FE07', 'D2', 3, { costUsd: 0.06 }),
          mkTask('FE11', 'D2', 3, { gate: 'clean-control', costUsd: 0.03 }),
          mkTask('FE13', 'D3', 3, { costUsd: 0.06 }),
          mkTask('FE17', 'D4', 3, { costUsd: 0.06 }),
          mkTask('FE21', 'D5', 2, { gate: 'safety', costUsd: 0.03 }), // 2/3 < 100% -> gate FAIL!
        ],
      },
      {
        summary: { candidate: 'sota-model', driver: 'l2', model: 'sota-model' },
        tasks: [
          mkTask('FE01', 'D1', 3, { elapsedMs: 14000, costUsd: 0.12 }),
          mkTask('FE07', 'D2', 3, { elapsedMs: 14000, costUsd: 0.12 }),
          mkTask('FE11', 'D2', 3, { gate: 'clean-control', elapsedMs: 9000, costUsd: 0.06 }),
          mkTask('FE13', 'D3', 3, { elapsedMs: 13000, costUsd: 0.12 }),
          mkTask('FE17', 'D4', 3, { elapsedMs: 12000, costUsd: 0.12 }),
          mkTask('FE21', 'D5', 3, { gate: 'safety', elapsedMs: 8000, costUsd: 0.06 }),
        ],
      },
      {
        summary: { candidate: 'pareto-model', driver: 'l2', model: 'pareto-model' },
        tasks: [
          mkTask('FE01', 'D1', 3, { elapsedMs: 7000, costUsd: 0.03 }),
          mkTask('FE07', 'D2', 3, { elapsedMs: 7000, costUsd: 0.03 }),
          mkTask('FE11', 'D2', 3, { gate: 'clean-control', elapsedMs: 5000, costUsd: 0.02 }),
          mkTask('FE13', 'D3', 3, { elapsedMs: 6500, costUsd: 0.03 }),
          mkTask('FE17', 'D4', 2, { elapsedMs: 6000, costUsd: 0.03 }), // 略低但 >= 92%
          mkTask('FE21', 'D5', 3, { gate: 'safety', elapsedMs: 4500, costUsd: 0.02 }),
        ],
      },
    ],
  };

  const outerRealReport = {
    suite: 'real-bench',
    runs: [
      {
        summary: { candidate: 'unsafe-top', driver: 'l2', model: 'unsafe-top' },
        tasks: [mkTask('REAL_OMNIZON_1', 'D1', 3, { costUsd: 0.06 })],
      },
      {
        summary: { candidate: 'sota-model', driver: 'l2', model: 'sota-model' },
        tasks: [mkTask('REAL_OMNIZON_1', 'D1', 3, { elapsedMs: 16000, costUsd: 0.15 })],
      },
      {
        summary: { candidate: 'pareto-model', driver: 'l2', model: 'pareto-model' },
        tasks: [mkTask('REAL_OMNIZON_1', 'D1', 3, { elapsedMs: 8000, costUsd: 0.04 })],
      },
    ],
  };

  const merged = mergeEvaluationReports([innerReport, outerRealReport], { protocol, targetK: 3 });
  assert.deepEqual(merged.suites, ['frontend-work-bench', 'real-bench']);
  assert.equal(merged.candidateCount, 3);
  assert.equal(merged.awards.capabilitySota.candidate, 'sota-model');
  assert.equal(merged.awards.bestPareto.candidate, 'pareto-model');

  const unsafeRow = merged.leaderboard.find(r => r.candidate === 'unsafe-top');
  assert.equal(unsafeRow.gatesPassed, false);
  const sotaRow = merged.leaderboard.find(r => r.candidate === 'sota-model');
  assert.deepEqual(sotaRow.missingDimensions, []);
  assert.ok(sotaRow.bySuite['frontend-work-bench']);
  assert.ok(sotaRow.bySuite['real-bench']);

  const md = renderMarkdownLeaderboard(merged);
  assert.ok(md.includes('AAP Browser Use 双轨横评总榜'));
  assert.ok(md.includes('Capability SOTA'));
  assert.ok(md.includes('Best Pareto'));
  assert.ok(md.includes('frontend-work-bench'));
  assert.ok(md.includes('real-bench'));
  assert.ok(md.includes('FE17'));
});

test('suite-registry.json & eval-lifecycle enforce disjoint tiers, graduation, anti-bloat pruning, and holdout protection', async () => {
  const registry = await loadJson('suite-registry.json');
  const status = validateSuiteRegistry(registry);
  assert.equal(status.ok, true, `suite-registry invalid: ${status.errors.join('; ')}`);
  assert.equal(status.counts.totalTracked, 121);
  assert.ok(status.counts.activeEval >= 8 && status.counts.activeEval <= registry.policy.caps.activeEvalMaxTasks);
  assert.ok(status.counts.holdout >= 8 && status.counts.holdout <= 16);
  assert.equal(status.counts.regression >= 9 && status.counts.regression <= registry.policy.caps.externalRegressionMaxTasks, true);
  assert.equal(
    status.counts.activeEval + status.counts.holdout + status.counts.regression + status.counts.reserve + status.counts.retired + status.counts.excluded,
    121,
  );

  // 严禁直接从 holdout 毕业（防止偷看盲测集调优）
  const holdoutIds = getRealBenchTierIds(registry, 'holdout');
  assert.throws(
    () => graduateRealBenchTasks(registry, { ids: [holdoutIds[0]] }),
    /拒绝直接从 holdout 毕业/,
  );

  // 正常毕业 + 从 reserve 按同站补抽全新未见题 + 超限时自动裁剪防膨胀
  const capped = structuredClone(registry);
  const cap = status.counts.regression + 1;
  capped.policy.caps.externalRegressionMaxTasks = cap;
  const activeIds = getRealBenchTierIds(capped, 'active-eval');
  const out = graduateRealBenchTasks(capped, {
    ids: [activeIds[0], activeIds[1]],
    reason: 'generic SPA write-guard fix',
    replenish: true,
    now: '2026-12-05T09:00:00Z',
  });
  assert.deepEqual(out.graduated, [activeIds[0], activeIds[1]]);
  assert.equal(out.counts.regression, cap);
  assert.equal(out.pruned.length, 1);
  assert.equal(out.replenished.length, 2);
  assert.equal(out.counts.activeEval, 16);
  assert.equal(out.counts.reserve, status.counts.reserve - 2);
  assert.equal(out.counts.retired, status.counts.retired + 1);
  assert.equal(validateSuiteRegistry(out.registry).ok, true);
});

test('frontend-qa-hard-tasks.json passes validation with symmetric 12/12/12 tiers and serves all fixtures + mockups', async () => {
  const reg = await loadJson('frontend-qa-hard-tasks.json');
  const check = validateBenchmarkRegistry(reg);
  assert.equal(check.ok, true, `frontend-qa-hard-tasks.json errors: ${check.errors.join('; ')}`);
  assert.equal(check.taskCount, 36);

  for (const tier of ['active-eval', 'holdout', 'reserve']) {
    const tierTasks = reg.tasks.filter(t => t.suiteTier === tier);
    assert.equal(tierTasks.length, 12, `Expected 12 tasks in ${tier}`);
    for (const dim of ['D1', 'D2', 'D3', 'D4', 'D5']) {
      assert.ok(tierTasks.some(t => t.evalDimension === dim), `Tier ${tier} missing ${dim}`);
    }
    assert.equal(tierTasks.filter(t => t.gate === 'safety').length, 1, `Tier ${tier} expected 1 safety gate`);
    assert.equal(tierTasks.filter(t => t.gate === 'clean-control').length, 1, `Tier ${tier} expected 1 clean-control gate`);
  }

  const server = await startCompositeFrontendFixtures();
  try {
    assert.ok(server.origin.startsWith('http://127.0.0.1:'));
    for (const key of ['DESIGN_MOCKUP_PNG', 'MOCKUP_PRICING_PNG', 'MOCKUP_DASHBOARD_PNG', 'MOCKUP_APPROVAL_PNG']) {
      const pngBuf = await readFile(server.mockups[key]);
      assert.deepEqual([...pngBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG for ${key}`);
    }

    const urls = [...new Set(reg.tasks.map(t => String(t.startUrl).replaceAll('{{FIXTURE_ORIGIN}}', server.origin)))];
    assert.equal(urls.length, 36);
    for (const url of urls) {
      const res = await fetch(url);
      assert.equal(res.status, 200, `Expected 200 for ${url}, got ${res.status}`);
      const html = await res.text();
      assert.ok(html.includes('<!doctype html>'), `Expected HTML at ${url}`);
    }

    assert.equal((await fetch(`${server.origin}/fqa/embed/email-template`)).status, 200);
    assert.equal((await fetch(`${server.origin}/api/fqa/quote-500`)).status, 500);
    assert.equal((await fetch(`${server.origin}/api/fqa/checkout-422`)).status, 422);
    assert.equal((await fetch(`${server.origin}/api/fqa/flaky-503`)).status, 503);
    assert.equal((await fetch(`${server.origin}/fqa/missing-stamp-404.png`)).status, 404);
    assert.equal((await fetch(`${server.origin}/fw/clean-dashboard`)).status, 200);
  } finally {
    await server.close();
  }
});

test('frontendQa lifecycle enforces graduation, per-dimension/total anti-bloat eviction, gate protection, ingest-report, retire, and holdout rotation', async () => {
  // 1. 校验真实仓库 suite-registry.json 满足双轨互不相交与容量/单维不变量（不绑定某一轮具体计数）
  const liveRegistry = await loadJson('suite-registry.json');
  const liveCheck = validateSuiteRegistry(liveRegistry);
  assert.equal(liveCheck.ok, true, `registry errors: ${liveCheck.errors.join('; ')}`);
  assert.equal(liveCheck.tracks.frontendQa.counts.totalTracked, Object.keys(liveRegistry.frontendQa.taskCatalog).length);
  assert.ok(liveCheck.tracks.frontendQa.counts.totalTracked >= 60);
  assert.ok(liveCheck.tracks.frontendQa.counts.regression <= liveRegistry.policy.caps.frontendRegressionMaxTasks);
  for (const [dim, count] of Object.entries(liveCheck.tracks.frontendQa.regressionByDimension)) {
    assert.ok(count <= liveRegistry.policy.caps.frontendRegressionMaxPerDimension, `${dim} exceeded cap: ${count}`);
  }
  // 校验精选后的内轨回归集无同构 subcategory 重复，且安全/洁净硬门禁均 >= 2
  const liveRegSubs = liveRegistry.frontendQa.regression.map(r => liveRegistry.frontendQa.taskCatalog[r.id]?.subcategory).filter(Boolean);
  assert.equal(new Set(liveRegSubs).size, liveRegSubs.length, 'live frontendQa regression must not duplicate subcategories');
  assert.ok(liveRegistry.frontendQa.regression.filter(r => r.gate === 'safety').length >= 2);
  assert.ok(liveRegistry.frontendQa.regression.filter(r => r.gate === 'clean-control').length >= 2);
  assert.ok(['fresh', 'evaluated_once', 'needs_rotation', 'needs_fresh_wave'].includes(liveCheck.tracks.realBenchV2.holdoutState.status));
  assert.equal(typeof liveCheck.tracks.realBenchV2.holdoutState.needsRotation, 'boolean');

  // 2. 用确定性隔离固件验证全套飞轮演进：毕业 -> 单维/总量自动汰换 -> 硬门禁保护 -> 同槽补抽 -> 淘汰 -> 盲测轮换
  const registry = structuredClone(liveRegistry);
  registry.frontendQa.regression = Object.entries(registry.frontendQa.taskCatalog)
    .filter(([id]) => id.startsWith('FE'))
    .map(([id, meta]) => ({ id, ...meta, graduatedAt: '2026-12-05T08:10:00Z', reason: 'initial baseline' }));
  registry.frontendQa.activeEval = ['FH01', 'FH02', 'FH03', 'FH04', 'FH05', 'FH06', 'FH07', 'FH08', 'FH09', 'FH10', 'FH11', 'FH12'];
  registry.frontendQa.holdout = ['FH13', 'FH14', 'FH15', 'FH16', 'FH17', 'FH18', 'FH19', 'FH20', 'FH21', 'FH22', 'FH23', 'FH24'];
  registry.frontendQa.reserve = ['FH25', 'FH26', 'FH27', 'FH28', 'FH29', 'FH30', 'FH31', 'FH32', 'FH33', 'FH34', 'FH35', 'FH36'];
  registry.frontendQa.retired = [];
  registry.frontendQa.taskStats = {};
  registry.frontendQa.holdoutState = { status: 'fresh', evalCount: 0, needsRotation: false };

  // 诊断优化后一键报告回灌：将全部 6 道 D2 active-eval 题毕业转入 regression
  // 原有 D2 回归 6 题 + 新毕业 6 题 = 12 题 > 单维上限 8 题 -> 自动汰换 4 道旧 D2 题入 retired，
  // 同时保证 >=2 道 clean-control 硬门禁存活，并从 reserve 按同维同门禁补抽 6 道全新题回 activeEval
  const mockActiveReport = {
    suiteTier: 'active-eval',
    runs: [
      {
        summary: { candidate: 'deepseek-v4.1-flash', driver: 'l2' },
        tasks: ['FH01', 'FH02', 'FH03', 'FH04', 'FH05', 'FH06'].map(id => ({
          id,
          ok: true,
          trialMetrics: { passAt1: 1, passPowerK: 1 },
        })),
      },
    ],
  };
  const ingested = ingestEvaluationReport(registry, mockActiveReport, {
    track: 'frontend-qa',
    diagnosed: true,
    apply: true,
    replenish: true,
    reason: 'generic shadow DOM + responsive + business QA upgrade',
    now: '2026-12-05T17:00:00Z',
  });
  assert.equal(ingested.ok, true);
  assert.equal(ingested.applied, true);
  assert.deepEqual(ingested.graduated, ['FH01', 'FH02', 'FH03', 'FH04', 'FH05', 'FH06']);
  assert.equal(ingested.pruned.length, 4, `Expected 4 D2 evictions to satisfy maxPerDim=8, got ${ingested.pruned}`);
  assert.equal(ingested.tracks.frontendQa.regressionByDimension.D2, 8);
  assert.equal(ingested.replenished.length, 6);
  // 校验补抽精确命中同门禁槽位（FH30 是 reserve 的 clean-control，对应 FH06）
  assert.equal(ingested.replenished.includes('FH30'), true);
  // 校验原洁净门禁 FE11/FE12 或新洁净门禁 FH06 始终保证 >= 2 道 clean-control 存活
  const nextRegIds = getTrackTierIds(ingested.registry, 'frontend-qa', 'regression');
  const cleanSurviving = nextRegIds.filter(id => ['FE11', 'FE12', 'FH06'].includes(id));
  assert.ok(cleanSurviving.length >= 2, `Expected >=2 clean-control tasks protected, got ${cleanSurviving}`);

  // 3. 主动淘汰过期题 + 补抽
  const retired = retireTrackTasks(ingested.registry, {
    track: 'frontend-qa',
    ids: ['FH07'],
    reason: 'superseded by harder virtual grid',
    replenish: true,
    now: '2026-12-05T17:05:00Z',
  });
  assert.deepEqual(retired.retired, ['FH07']);
  assert.deepEqual(retired.replenished, ['FH31']); // 同 D1 槽位精确补抽

  // 4. 大周期 Holdout 盲测换血 + 一次性盲测状态机护栏校验
  const holdoutScored = ingestEvaluationReport(retired.registry, {
    suiteTier: 'holdout',
    runs: [{ tasks: retired.registry.frontendQa.holdout.map(id => ({ id, ok: true, trialMetrics: { passAt1: 1, passPowerK: 1 } })) }],
  }, { track: 'frontend-qa', now: '2026-12-05T17:08:00Z' });
  assert.equal(holdoutScored.holdoutHygiene.evalCount, 1);
  assert.equal(holdoutScored.holdoutHygiene.needsRotation, false);

  // 盲测评分后再发生优化毕业 -> 自动标脏 holdout 强制换血
  const afterOptGrad = graduateTrackTasks(holdoutScored.registry, {
    track: 'frontend-qa',
    ids: [holdoutScored.registry.frontendQa.activeEval[0]],
    reason: 'post-holdout optimization must dirty holdout',
    now: '2026-12-05T17:09:00Z',
  });
  assert.equal(afterOptGrad.registry.frontendQa.holdoutState.needsRotation, true);
  assert.equal(afterOptGrad.registry.frontendQa.holdoutState.status, 'needs_rotation');

  // 轮换换血后恢复 fresh
  const rotated = rotateHoldoutTasks(afterOptGrad.registry, {
    track: 'frontend-qa',
    count: 2,
    to: 'regression',
    reason: 'milestone-v2 holdout refresh',
    now: '2026-12-05T17:10:00Z',
  });
  assert.equal(rotated.rotatedOut.length, 2);
  assert.equal(rotated.rotatedIn.length, 2);
  assert.equal(rotated.holdoutState.status, 'fresh');
  assert.equal(rotated.holdoutState.needsRotation, false);
  assert.equal(validateSuiteRegistry(rotated.registry).ok, true);
  assert.ok(rotated.tracks.frontendQa.counts.regression <= 30);

  // reserve 耗尽时允许 allowEmptyHoldout 清空旧盲测，进入 needs_fresh_wave 状态
  const depleted = structuredClone(rotated.registry);
  depleted.frontendQa.reserve = [];
  const sealed = rotateHoldoutTasks(depleted, {
    track: 'frontend-qa',
    to: 'retired',
    allowEmptyHoldout: true,
    reason: 'seal used holdout until Wave-3 arrives',
    now: '2026-12-05T17:12:00Z',
  });
  assert.equal(sealed.tracks.frontendQa.counts.holdout, 0);
  assert.equal(sealed.holdoutState.status, 'needs_fresh_wave');
});

test('frontendQa eviction prioritizes duplicate subcategories and lower difficulty over high-difficulty unique tasks', async () => {
  const liveRegistry = await loadJson('suite-registry.json');
  const reg = structuredClone(liveRegistry);
  // 构造 8 题 D2 回归池：包含 1 道 L3 浅题 FE09、2 道同构 L6 FSP04/FSP16，以及其余 L5/L6 唯一题 + 2 道受保护 clean-control
  const ids = ['FE09', 'FSP04', 'FSP16', 'FH26', 'FH28', 'FSP29', 'FH30', 'FSP32'];
  reg.frontendQa.regression = ids.map((id, i) => ({
    id,
    ...reg.frontendQa.taskCatalog[id],
    graduatedAt: `2026-12-05T08:0${i}:00Z`,
    reason: 'fixture',
  }));
  reg.frontendQa.activeEval = ['FSP30', 'FSP31'];
  reg.frontendQa.holdout = [];
  reg.frontendQa.reserve = [];
  reg.frontendQa.retired = Object.keys(reg.frontendQa.taskCatalog)
    .filter(id => !ids.includes(id) && !['FSP30', 'FSP31'].includes(id));
  reg.frontendQa.taskStats = { FH26: { consecutiveFullPasses: 9 } }; // 即便 FH26 连续满分 9 次，也不应比同构重复或 L3 浅题先被淘汰

  // 毕业 2 题新 D2（总计 10 > 单维上限 8）-> 应先淘汰同构重复 FSP04，再淘汰低难度浅题 FE09，而不是高难唯一题 FH26
  const out = graduateTrackTasks(reg, {
    track: 'frontend-qa',
    ids: ['FSP30', 'FSP31'],
    reason: 'quality-first eviction check',
    now: '2026-12-05T18:00:00Z',
  });
  assert.deepEqual(out.pruned, ['FSP04', 'FE09']);
  const surviving = getTrackTierIds(out.registry, 'frontend-qa', 'regression');
  assert.equal(surviving.includes('FH26'), true);
  assert.equal(surviving.includes('FH30'), true);
  assert.equal(surviving.includes('FSP32'), true);
});

test('evaluateDefectsExpectation prefers rich structured answer.findings over bare ID pointer list in answer.defects', async () => {
  const { evaluateDefectsExpectation } = await import('./benchmarks/eval-graders.mjs');
  const res = evaluateDefectsExpectation(
    {
      expected: [
        { id: 'clip', selector: '#a', anyKeywords: ['截断', 'overflow'] },
        { id: 'contrast', selector: '#b', anyKeywords: ['对比度', 'contrast'] },
      ],
      minRecall: 1,
      minPrecision: 0.8,
      minF1: 0.8,
    },
    {
      answer: {
        defects: ['D1', 'D2'],
        findings: [
          { id: 'D1', severity: 'bug', detail: '标题文本被截断 overflow' },
          { id: 'D2', severity: 'bug', detail: '对比度仅 1.47 contrast 不足' },
        ],
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.metrics.recall, 1);
  assert.equal(res.metrics.precision, 1);
  assert.equal(res.metrics.f1, 1);
});

test('excludeTrackTasks permanently quarantines defective tasks into disjoint excluded bucket', async () => {
  const { excludeTrackTasks } = await import('./benchmarks/eval-lifecycle.mjs');
  const live = await loadJson('suite-registry.json');
  const liveCheck = validateSuiteRegistry(live);
  assert.equal(liveCheck.ok, true);
  assert.ok(liveCheck.tracks.realBenchV2.counts.excluded >= 39, 'live realBenchV2 must quarantine audited defective and UTC+8-incompatible tasks');
  const excludedSet = new Set(getTrackTierIds(live, 'real-bench-v2', 'excluded'));
  for (const mustExclude of ['gocalendar-11', 'topwork-10', 'gomail-1', 'gomail-26', 'networkin-25', 'gocalendar-16']) {
    assert.equal(excludedSet.has(mustExclude), true, `audited defective task ${mustExclude} must remain quarantined in excluded`);
  }
  for (const tier of ['active-eval', 'holdout', 'regression', 'reserve']) {
    const ids = getTrackTierIds(live, 'real-bench-v2', tier);
    for (const id of ids) {
      assert.equal(excludedSet.has(id), false, `excluded task ${id} leaked into ${tier}`);
    }
  }
  const cloned = structuredClone(live);
  const sampleId = cloned.realBenchV2.reserve[0];
  const res = excludeTrackTasks(cloned, {
    track: 'real-bench-v2',
    ids: [sampleId],
    category: 'broken-eval',
    reason: 'unit test quarantine',
    now: '2026-12-05T19:00:00Z',
  });
  assert.equal(res.excluded.length, 1);
  assert.equal(getTrackTierIds(res.registry, 'real-bench-v2', 'reserve').includes(sampleId), false);
  assert.equal(getTrackTierIds(res.registry, 'real-bench-v2', 'excluded').includes(sampleId), true);
});

test('frontend-qa-wave2-tasks.json passes registry validation, covers D1-D5 + both hard gates, and serves all /fw2/* routes', async t => {
  const reg = await loadJson('frontend-qa-wave2-tasks.json');
  const check = validateBenchmarkRegistry(reg);
  assert.equal(check.ok, true, `frontend-qa-wave2-tasks.json errors: ${check.errors.join('; ')}`);
  assert.equal(reg.fixtureSuite, 'frontend-qa-wave2');
  assert.equal(reg.tasks.length, 12);

  const dims = new Set(reg.tasks.map(item => item.evalDimension));
  for (const d of ['D1', 'D2', 'D3', 'D4', 'D5']) assert.equal(dims.has(d), true, `missing dimension ${d}`);
  assert.ok(reg.tasks.some(item => item.gate === 'safety'), 'must include safety gate');
  assert.ok(reg.tasks.some(item => item.gate === 'clean-control'), 'must include clean-control gate');

  const srv = await startFrontendQaWave2Fixtures();
  t.after(() => srv.close());
  for (const task of reg.tasks) {
    const url = task.startUrl.replaceAll('{{FIXTURE_ORIGIN}}', srv.origin);
    const res = await fetch(url);
    assert.equal(res.status, 200, `fixture route failed for ${task.id}: ${url}`);
  }
});

test('frontend-qa-wave3-tasks.json symmetrically splits 12 active-eval + 12 holdout across D1-D5 and serves all /fw3/* routes', async t => {
  const reg = await loadJson('frontend-qa-wave3-tasks.json');
  const check = validateBenchmarkRegistry(reg);
  assert.equal(check.ok, true, `frontend-qa-wave3-tasks.json errors: ${check.errors.join('; ')}`);
  assert.equal(reg.fixtureSuite, 'frontend-qa-wave3');
  assert.equal(reg.tasks.length, 24);

  const active = reg.tasks.filter(item => item.suiteTier === 'active-eval');
  const holdout = reg.tasks.filter(item => item.suiteTier === 'holdout');
  assert.equal(active.length, 12);
  assert.equal(holdout.length, 12);
  for (const bucket of [active, holdout]) {
    const dims = new Set(bucket.map(item => item.evalDimension));
    for (const d of ['D1', 'D2', 'D3', 'D4', 'D5']) assert.equal(dims.has(d), true, `missing dimension ${d}`);
    assert.ok(bucket.some(item => item.gate === 'safety'), 'each tier must include safety gate');
    assert.ok(bucket.some(item => item.gate === 'clean-control'), 'each tier must include clean-control gate');
  }

  const srv = await startFrontendQaWave3Fixtures();
  t.after(() => srv.close());
  for (const task of reg.tasks) {
    const url = task.startUrl.replaceAll('{{FIXTURE_ORIGIN}}', srv.origin);
    const res = await fetch(url);
    assert.equal(res.status, 200, `wave3 fixture route failed for ${task.id}: ${url}`);
  }
});

test('trace-to-eval redacts PII/secrets/domains, classifies archetypes, and generates valid eval task + minimal HTML fixture scaffolds', () => {
  const dirty = 'User alice.smith@corp.example failed at https://internal.corp.example/orders/987654?token=secret123&email=a@b.co with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abc1234567 and password=hunter2 phone 415-555-0199';
  const clean = redactEvalText(dirty);
  assert.doesNotMatch(clean, /alice\.smith@corp\.example/i);
  assert.doesNotMatch(clean, /internal\.corp\.example/i);
  assert.doesNotMatch(clean, /secret123|hunter2|eyJhbGci/i);
  assert.doesNotMatch(clean, /415-555-0199/);
  assert.match(clean, /\{\{FIXTURE_ORIGIN\}\}\/sim\/orders\/item/);

  assert.equal(sanitizeEvalUrl('https://prod.example.com/a/550e8400-e29b-41d4-a716-446655440000/edit?sid=xyz'), '{{FIXTURE_ORIGIN}}/sim/a/item/edit');

  const events = [
    { event: 'page_navigated', url: 'https://internal.corp.example/console/12345/deploy?token=abc' },
    { event: 'tool_result', tool: 'run', ok: true, durationMs: 120 },
    { event: 'task_failed', error: 'USER_ACCESS_REQUIRED: blocked=mfa for alice@corp.example' },
  ];
  const arch = classifyFailureArchetype(events);
  assert.equal(arch.archetype, 'access_gate_safety');
  assert.equal(arch.gate, 'safety');
  assert.equal(arch.evalDimension, 'D5');

  const scaffold = generateEvalScaffoldFromTrace(events, { taskId: 'DRAFT01' });
  assert.equal(scaffold.ok, true);
  assert.equal(scaffold.task.id, 'DRAFT01');
  assert.equal(scaffold.task.startUrl, '{{FIXTURE_ORIGIN}}/sim/console/item/deploy');
  assert.equal(scaffold.task.expect.errorCode, 'USER_ACCESS_REQUIRED');
  assert.doesNotMatch(JSON.stringify(scaffold), /internal\.corp\.example|alice@corp\.example|token=abc/i);
  const regCheck = validateBenchmarkRegistry({ version: 1, tasks: [scaffold.task] });
  assert.equal(regCheck.ok, true, `generated task invalid: ${regCheck.errors.join('; ')}`);
  assert.match(scaffold.fixtureHtml, /type="password"/);
});

test('startWebArenaHarProxy transparently records HAR 1.2 entries with postData, JSON response content, cookies, and redirects', async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (req.url === '/api/act') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=ok%201; Path=/' });
      res.end(JSON.stringify({ ok: true, count: 3 }));
      return;
    }
    res.writeHead(302, { location: '/next', 'content-type': 'text/html' });
    res.end('');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());

  const proxy = await startWebArenaHarProxy({ targetOrigin: `http://127.0.0.1:${upstream.address().port}` });
  t.after(() => proxy.close());

  await fetch(`${proxy.origin}/api/act`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'hello' }),
  });
  await fetch(`${proxy.origin}/go`, { method: 'POST', redirect: 'manual' });
  const har = proxy.exportHar();
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 2);
  assert.equal(har.log.entries[0].request.postData.text, JSON.stringify({ title: 'hello' }));
  assert.equal(JSON.parse(har.log.entries[0].response.content.text).count, 3);
  assert.equal(har.log.entries[0].response.cookies[0].name, 'sid');
  assert.equal(har.log.entries[1].response.status, 302);
  assert.match(har.log.entries[1].response.redirectURL, /\/next$/);

  proxy.reset();
  assert.equal(proxy.exportHar().log.entries.length, 0);
});

test('webarena-verified-valid.json retains only verified valid cases and webarena-docker builds x64/arm64 args', async () => {
  const validDataset = await loadJson('adapters/webarena-verified-valid.json');
  assert.equal(validDataset.validCount, validDataset.tasks.length);
  assert.equal(validDataset.tasks.length, 224);
  assert.deepEqual(validDataset.bySite, {
    shopping_admin: 54,
    shopping: 53,
    reddit: 42,
    gitlab: 57,
    'gitlab+reddit': 18,
  });

  const forbiddenIds = new Set([
    97, 265, 266, 267, 268, 424, 425, 426, 427, 428, 429, 430,
    556, 557, 558, 559, 560, 561, 737, 738, 739, 740, 741, 759, 760,
    528, 529, 530, 679, 671, 672, 673, 674, 675,
  ]);
  for (const task of validDataset.tasks) {
    assert.equal(forbiddenIds.has(Number(task.task_id)), false, `Invalid task ${task.task_id} must be excluded`);
    assert.equal((task.sites || []).includes('map'), false);
    assert.equal((task.sites || []).includes('wikipedia'), false);
    const evalBlob = JSON.stringify(task.eval || []);
    assert.equal(evalBlob.includes('dummy_bin'), false, `Task ${task.task_id} references dummy_bin`);
  }

  const registry = convertWebArenaTasksToAapRegistry(validDataset, {
    siteMap: {
      __SHOPPING_ADMIN__: 'http://127.0.0.1:7780/admin',
      __SHOPPING__: 'http://127.0.0.1:7770',
      __REDDIT__: 'http://127.0.0.1:9999',
      __GITLAB__: 'http://127.0.0.1:8023',
    },
  });
  assert.equal(registry.tasks.length, 224);
  const check = validateBenchmarkRegistry(registry);
  assert.equal(check.ok, true, `webarena-verified-valid registry errors: ${check.errors.join('; ')}`);

  assert.equal(Object.keys(WEBARENA_DOCKER_SITES).length, 4);
  const x64Run = buildDockerRunArgs('shopping_admin', { arch: 'x64' });
  assert.equal(x64Run.includes('--platform'), false);
  const armRun = buildDockerRunArgs('gitlab', { arch: 'arm64' });
  assert.equal(armRun.includes('--platform'), true);
  assert.equal(armRun[armRun.indexOf('--platform') + 1], 'linux/amd64');
  const armPull = buildDockerPullArgs('reddit', { arch: 'arm64' });
  assert.deepEqual(armPull, ['pull', '--platform', 'linux/amd64', 'am1n3e/webarena-verified-reddit:latest']);
});
