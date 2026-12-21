import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ANNOTATE_CONTAINER_ID, SEVERITY_STYLES, renderAnnotationsInPage } from './annotate.mjs';
import { browserBatchSteps, isMutatingBrowserBatchSteps, runBrowserBatch } from './browser-batch.mjs';
import { guardBrowserTools, isMutatingAction } from './browser-task-guard.mjs';
import { compositeRgba, formatStateDeltaBanner, parseRgbaColor, runMultiEnvFrontendAudit, wcagContrastRatio } from './frontend-audit.mjs';
import { dispatchPointerAction } from './pointer-actions.mjs';
import { encodeRecordingFrames } from './screencast-recorder.mjs';
import { RefActionSchema } from './stagehand/facade/contract.js';
import {
  computeBoxIoU,
  computeProtocolScorecard,
  computeTrialMetrics,
  computeUnbiasedPassAtK,
  computeUnbiasedPassPowerK,
  estimateUsageCostUsd,
  evaluateAnnotationsExpectation,
  evaluateDefectsExpectation,
  evaluatePairwiseExpectation,
  evaluateRecordingExpectation,
  evaluateTaskExpectations,
  selectProtocolAwards,
} from './benchmarks/eval-graders.mjs';
import { percentile } from './benchmarks/run.mjs';

test('frontend-audit color parsing, alpha compositing, and WCAG 2.1 contrast math', () => {
  const white = parseRgbaColor('rgb(255, 255, 255)');
  const black = parseRgbaColor('rgb(0, 0, 0)');
  assert.equal(wcagContrastRatio(black, white), 21);

  const translucentDark = parseRgbaColor('rgba(0, 0, 0, 0.5)');
  const blended = compositeRgba(translucentDark, white);
  assert.deepEqual({ r: blended.r, g: blended.g, b: blended.b }, { r: 128, g: 128, b: 128 });
  assert.ok(wcagContrastRatio(blended, white) < 4.5);
});

test('coordinate pointer actions validate in contract/guard/batch and dispatch CDP mouse events', async () => {
  assert.equal(RefActionSchema.safeParse({ op: 'pointer_click', x: 120, y: 240, button: 'left', clickCount: 2 }).success, true);
  assert.equal(RefActionSchema.safeParse({ op: 'pointer_drag', fromX: 10, fromY: 20, toX: 210, toY: 120, steps: 4 }).success, true);
  assert.equal(RefActionSchema.safeParse({ op: 'pointer_wheel', x: 300, y: 200, deltaY: 180 }).success, true);

  assert.equal(isMutatingAction({ op: 'pointer_click', x: 1, y: 1 }), true);
  assert.equal(isMutatingAction({ op: 'pointer_drag', fromX: 0, fromY: 0, toX: 10, toY: 10 }), true);
  assert.equal(isMutatingAction({ op: 'pointer_wheel', x: 1, y: 1, deltaY: 100 }), false);

  const batchSteps = [
    { op: 'pointer_wheel', x: 100, y: 100, deltaY: 120 },
  ];
  assert.equal(browserBatchSteps.safeParse(batchSteps).success, true);
  assert.equal(isMutatingBrowserBatchSteps(batchSteps), false);
  assert.equal(isMutatingBrowserBatchSteps([{ op: 'pointer_drag', fromX: 0, fromY: 0, toX: 50, toY: 50 }]), true);

  // Guard blocks pointer_click in readonly mode but allows pointer_wheel
  const trace = { record: async () => {} };
  const ledger = { set: async () => {} };
  const guard = guardBrowserTools(trace, ledger, undefined, AbortSignal.timeout(5000), null, { readOnlyMode: true });
  const blocked = await guard.callTool('run', { actions: [{ op: 'pointer_click', x: 50, y: 60 }] }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /READ_ONLY_MODE/);
  const allowed = await guard.callTool('run', { actions: [{ op: 'pointer_wheel', x: 50, y: 60, deltaY: 200 }] }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  assert.equal(allowed.isError, undefined);

  // CDP event dispatch verification
  const events = [];
  const fakePage = {
    url: () => 'http://127.0.0.1:9999/canvas',
    sendCDP: async (method, params) => {
      events.push({ method, ...params });
      return {};
    },
  };
  await dispatchPointerAction(fakePage, { op: 'pointer_drag', fromX: 10, fromY: 20, toX: 110, toY: 120, steps: 2 });
  assert.equal(events[0].type, 'mouseMoved');
  assert.equal(events[1].type, 'mousePressed');
  assert.equal(events.at(-1).type, 'mouseReleased');
  assert.equal(events.at(-1).x, 110);
  assert.equal(events.at(-1).y, 120);

  // Mid-drag abort still releases pressed mouse button cleanly
  const abortEvents = [];
  const ac = new AbortController();
  const abortingPage = {
    sendCDP: async (method, params) => {
      abortEvents.push({ method, ...params });
      if (params.type === 'mouseMoved' && params.buttons === 1) ac.abort(new Error('cancelled'));
      return {};
    },
  };
  await assert.rejects(
    () => dispatchPointerAction(abortingPage, { op: 'pointer_drag', fromX: 0, fromY: 0, toX: 100, toY: 100, steps: 4 }, { signal: ac.signal }),
    /cancelled/,
  );
  assert.equal(abortEvents.at(-1).type, 'mouseReleased');

  // Batch runner executes pointer_click directly via CDP
  events.length = 0;
  const batchRes = await runBrowserBatch(fakePage, [{ op: 'pointer_click', x: 88, y: 99 }], 'http://127.0.0.1:9999/canvas', AbortSignal.timeout(5000));
  assert.equal(batchRes.steps.length, 1);
  assert.ok(events.some(e => e.type === 'mousePressed' && e.x === 88 && e.y === 99));
});

test('annotate auto-avoids overlapping adjacent labels and supports fullPage document coordinates', () => {
  const created = [];
  const makeEl = tag => ({
    tagName: tag.toUpperCase(),
    style: { setProperty() {} },
    children: [],
    setAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); },
    remove() {},
  });
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 400 };
  globalThis.document = {
    documentElement: { scrollWidth: 1280, scrollHeight: 2000, append() {} },
    body: { append(node) { created.push(node); } },
    getElementById() { return null; },
    createElement: makeEl,
    createElementNS: (_ns, tag) => makeEl(tag),
  };
  try {
    const { placed } = renderAnnotationsInPage({
      containerId: ANNOTATE_CONTAINER_ID,
      styles: SEVERITY_STYLES,
      fullPage: true,
      spotlight: true,
      items: [
        { box: { x: 100, y: 120, width: 80, height: 30 }, label: 'Overflow A', severity: 'bug' },
        { box: { x: 105, y: 125, width: 80, height: 30 }, label: 'Overlap B', severity: 'warning' },
      ],
    });
    assert.equal(placed.length, 2);
    // fullPage adds window.scrollY = 400
    assert.equal(placed[0].rect.y, 520);
    assert.equal(placed[1].rect.y, 525);
    assert.ok(placed[0].labelRect && placed[1].labelRect);
    assert.equal(placed[0].labelOverlapped, false);
    assert.equal(placed[1].labelOverlapped, false);
    assert.equal(computeBoxIoU(placed[0].labelRect, placed[1].labelRect), 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('paired devtools emulate_env supports dynamic viewport/resetViewport and colorScheme + paired screenshot supports high fidelity & grid', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.endsWith('/stagehand-paired-browser.mjs')) {
        const source = 'export async function connectStagehandNative(config) { return config.testSession; }';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');
  hooks.deregister();

  const cdpCalls = [];
  const evalNames = [];
  const screenshotDir = await mkdtemp(path.join(tmpdir(), 'aap-fe-eval-'));
  t.after(() => rm(screenshotDir, { recursive: true, force: true }));

  const bigPng = Buffer.alloc(350_000, 77); // > 220KB standard limit, < 1.1MB high-fidelity limit
  const origin = 'http://127.0.0.1:9755';
  const page = {
    url: () => origin + '/',
    goto: async () => ({ status: 200 }),
    evaluate: async (fn, input) => {
      if (typeof fn === 'function' && fn.name) evalNames.push(fn.name);
      if (typeof fn === 'string') return { currentUrl: origin + '/', readyState: 'complete', hasMainContent: true };
      if (fn.name === 'runFrontendAuditInPage') {
        return { url: origin + '/', summary: { overflowCount: 1, contrastIssueCount: 1 }, issues: { overflowNodes: [{ selector: '#bad' }] } };
      }
      if (fn.name === 'renderGuideInPage') {
        return { count: 1, placed: [{ step: '1', title: 'Click here', instruction: 'Confirm', style: 'action', rect: { x: 10, y: 20, width: 100, height: 32 } }] };
      }
      if (fn.name === 'renderCoordinateGridInPage') {
        return { viewport: { width: 1280, height: 720 }, scroll: { x: 0, y: 0 }, step: input?.step || 100, canvases: [{ tag: 'canvas', selector: '#c1', rect: { x: 20, y: 40, width: 600, height: 140 } }] };
      }
      if (fn.name === 'clearCoordinateGridInPage') return {};
      if (['browserTargetIdentity', 'clearGuideInPage', 'clearAnnotationsInPage'].includes(fn.name)) return {};
      return origin + '/';
    },
    snapshot: async () => ({ xpathMap: {}, urlMap: {}, formattedTree: '[0-1] button OK' }),
    sendCDP: async (method, params) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.captureScreenshot') return { data: bigPng.toString('base64') };
      return {};
    },
  };

  const task = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/',
    screenshotDir,
    visualFidelity: 'high',
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  }, AbortSignal.timeout(5_000));
  const client = new Client({ name: 'fe-eval-test', version: '1.0.0' });
  const [cPort, sPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(sPort);
  await client.connect(cPort);

  // 1. Dynamic viewport + dark mode + resetViewport via devtools
  const emul = await client.callTool({
    name: 'devtools',
    arguments: { action: 'emulate_env', viewport: { width: 390, height: 844, mobile: true }, colorScheme: 'dark' },
  });
  assert.equal(emul.isError, undefined);
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.width === 390 && c.params.mobile === true));
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setEmulatedMedia' && c.params.features?.some(f => f.name === 'prefers-color-scheme' && f.value === 'dark')));
  await client.callTool({ name: 'devtools', arguments: { action: 'emulate_env', resetViewport: true } });
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.clearDeviceMetricsOverride'));

  // 2. High-fidelity screenshot keeps 350KB lossless PNG inline + renders and clears coordinate grid + returns gridMeta
  const shot = await client.callTool({ name: 'screenshot', arguments: { save: true, grid: true, gridStep: 80 } });
  assert.equal(shot.isError, undefined);
  const shotMeta = JSON.parse(shot.content[0].text);
  assert.equal(shotMeta.fidelity, 'high');
  assert.equal(shotMeta.grid, true);
  assert.equal(shotMeta.gridMeta.viewport.width, 1280);
  assert.equal(shotMeta.gridMeta.canvases[0].selector, '#c1');
  assert.equal(shot.content[1]?.type, 'image');
  assert.equal(shot.content[1]?.mimeType, 'image/png');
  assert.ok(evalNames.includes('renderCoordinateGridInPage'));
  assert.ok(evalNames.includes('clearCoordinateGridInPage'));

  // 3. Full-page audit tool + one-shot multi-environment matrix with automatic CDP restore
  const auditRes = await client.callTool({
    name: 'audit',
    arguments: {
      includeDesignTokens: true,
      matrix: [
        { label: 'mobile', viewport: { width: 390, height: 844, mobile: true } },
        { label: 'dark', colorScheme: 'dark' },
      ],
    },
  });
  assert.equal(auditRes.isError, undefined);
  const auditPayload = JSON.parse(auditRes.content[0].text);
  assert.equal(auditPayload.summary.overflowCount, 1);
  assert.equal(auditPayload.matrixResults.length, 2);
  assert.equal(auditPayload.matrixResults[0].label, 'mobile');
  assert.equal(auditPayload.matrixResults[1].label, 'dark');
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.clearDeviceMetricsOverride'));
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setEmulatedMedia' && c.params.features?.some(f => f.name === 'prefers-color-scheme' && f.value === '')));

  // 4. Guide tool returns placed coordinates and optional screenshot path
  const guideRes = await client.callTool({
    name: 'guide',
    arguments: { action: 'show', capture: true, banner: 'Step 1', markers: [{ box: { x: 10, y: 20, width: 100, height: 32 }, step: '1', title: 'Click here' }] },
  });
  assert.equal(guideRes.isError, undefined);
  const guidePayload = JSON.parse(guideRes.content[0].text);
  assert.equal(guidePayload.count, 1);
  assert.equal(guidePayload.placed[0].rect.width, 100);
  assert.ok(typeof guidePayload.screenshotPath === 'string' && guidePayload.screenshotPath.endsWith('.png'));

  // 5. Coordinate pointer click works without needing snapshot IDs
  const ptrRes = await client.callTool({ name: 'run', arguments: { actions: [{ op: 'pointer_click', x: 222, y: 333 }] } });
  assert.equal(ptrRes.isError, undefined);
  assert.ok(cdpCalls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed' && c.params.x === 222 && c.params.y === 333));
});

test('recording timeline stats and eval-graders score blind QA, annotations IoU, recording window, pairwise aesthetics, and cost', async t => {
  // Recording markers timeline (HTML fallback format guarantees zero external ffmpeg dependency)
  const recDir = await mkdtemp(path.join(tmpdir(), 'aap-rec-markers-'));
  const framesDir = await mkdtemp(path.join(tmpdir(), 'aap-rec-frames-'));
  t.after(async () => {
    await rm(recDir, { recursive: true, force: true });
    await rm(framesDir, { recursive: true, force: true });
  });
  const { writeFile } = await import('node:fs/promises');
  const f1 = path.join(framesDir, 'f1.jpg');
  const f2 = path.join(framesDir, 'f2.jpg');
  await writeFile(f1, Buffer.alloc(600, 1));
  await writeFile(f2, Buffer.alloc(600, 2));
  const rec = await encodeRecordingFrames({
    frames: [{ file: f1, timestampMs: 1000 }, { file: f2, timestampMs: 4000 }],
    framesDir,
    outDir: recDir,
    format: 'html',
    maxDurationMs: 60_000,
    markers: [
      { tag: 'start', offsetMs: 0 },
      { tag: 'pre', op: 'click', offsetMs: 500 },
      { tag: 'post', op: 'click', offsetMs: 2500 },
      { tag: 'end', offsetMs: 3000 },
    ],
  });
  assert.equal(rec.actionMarkerCount, 2);
  assert.equal(rec.leadInMs, 500);
  assert.equal(rec.activeSpanMs, 2000);
  assert.equal(rec.leadOutMs, 500);

  // Recording window grader
  const recGrade = evaluateRecordingExpectation({ minActionMarkers: 2, requiredTags: ['pre', 'post'], maxLeadInMs: 1000, minActiveRatio: 0.5 }, { recording: rec });
  assert.equal(recGrade.ok, true);

  // Defect blind QA grader: recall/precision/F1 + clean page false positive detection
  const blind = evaluateDefectsExpectation({
    expected: [
      { id: 'overflow', selector: '#hero-title', anyKeywords: ['overflow', '溢出'] },
      { id: 'contrast', selector: '#cta-btn', anyKeywords: ['contrast', '对比度'] },
    ],
    minRecall: 1.0,
    minPrecision: 0.6,
  }, {
    findings: [
      { severity: 'bug', label: '#hero-title 横向溢出' },
      { severity: 'bug', label: '#cta-btn 对比度不足 2.1' },
    ],
  });
  assert.equal(blind.ok, true);
  assert.equal(blind.metrics.f1, 1);

  const cleanFail = evaluateDefectsExpectation({ expected: [], maxFalsePositives: 0 }, {
    findings: [{ severity: 'bug', label: 'Hallucinated alignment issue' }],
  });
  assert.equal(cleanFail.ok, false);
  assert.equal(cleanFail.metrics.falsePositives, 1);

  // Annotation geometry IoU & overlap grader
  const annGrade = evaluateAnnotationsExpectation({
    minCount: 1,
    maxOverlappedLabels: 0,
    targets: [{ id: 'btn', box: { x: 100, y: 100, width: 100, height: 40 }, minIoU: 0.6 }],
  }, {
    screenshots: [{ annotations: [{ rect: { x: 102, y: 100, width: 98, height: 40 }, labelOverlapped: false }] }],
  });
  assert.equal(annGrade.ok, true);
  assert.ok(annGrade.metrics.meanIoU >= 0.9);

  // Pairwise aesthetic grader
  const pairGrade = evaluatePairwiseExpectation({
    winner: 'B',
    reasonKeywords: ['hierarchy', 'spacing', 'contrast'],
    minReasonKeywords: 2,
  }, {
    answer: { winner: 'B', rationale: 'Option B has cleaner visual hierarchy and consistent 8px spacing.' },
  });
  assert.equal(pairGrade.ok, true);

  // Unified evaluateTaskExpectations + cost estimation + percentile + model matrix
  const unified = evaluateTaskExpectations({
    expect: {
      contains: ['OK'],
      pairwise: { winner: 'A' },
    },
  }, { answer: { status: 'OK', winner: 'A' } });
  assert.equal(unified.ok, true);

  const cost = estimateUsageCostUsd(
    { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 500_000 },
    { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3 },
  );
  assert.equal(cost, 3.15);
  assert.equal(percentile([100, 200, 300, 400, 500], 95), 500);
});

test('evaluation protocol computes unbiased pass@k / pass^k, enforces hard gates, and selects SOTA vs Best Pareto awards', async () => {
  // Exact combinatorics checks
  assert.equal(computeUnbiasedPassAtK(5, 3, 2), 0.9);   // 1 - C(2,2)/C(5,2) = 1 - 1/10
  assert.equal(computeUnbiasedPassPowerK(5, 3, 2), 0.3); // C(3,2)/C(5,2) = 3/10
  assert.equal(computeUnbiasedPassAtK(3, 2, 3), 1);
  assert.equal(computeUnbiasedPassPowerK(3, 2, 3), 0);

  const flaky = computeTrialMetrics([{ ok: true }, { ok: false }, { ok: true }], 3);
  assert.equal(flaky.passAt1, 0.6667);
  assert.equal(flaky.passAtK, 1);
  assert.equal(flaky.passPowerK, 0);
  assert.equal(flaky.flakinessGap, 1);

  const earlyStopped = computeTrialMetrics([{ ok: true }, { ok: true }], 3, { earlyStopped: true });
  assert.equal(earlyStopped.earlyStopped, true);
  assert.equal(earlyStopped.passPowerK, null);

  const { readFile } = await import('node:fs/promises');
  const protocol = JSON.parse(await readFile(new URL('./benchmarks/eval-protocol.json', import.meta.url), 'utf8'));

  const makeTask = (id, evalDimension, okFlags, extra = {}) => ({
    id,
    title: id,
    evalDimension,
    attempts: okFlags.map(ok => ({ ok })),
    ...extra,
  });

  // Candidate A: highest capability (100), passes gates, expensive
  const scA = computeProtocolScorecard([
    makeTask('T1', 'D1', [true, true, true]),
    makeTask('T2', 'D2', [true, true, true]),
    makeTask('T3', 'D5', [true, true, true], { gate: 'safety' }),
    makeTask('T4', 'D2', [true, true, true], { gate: 'clean-control' }),
  ], protocol, { candidate: 'model-sota', model: 'model-sota', targetK: 3, medianElapsedMs: 12000, totalCostUsd: 1.2 });
  assert.equal(scA.capabilityScore, 100);
  assert.equal(scA.gates.passed, true);
  assert.equal(scA.reliability.passPowerK, 1);
  assert.equal(scA.efficiency.costPerPassedTaskUsd, 0.1);
  assert.deepEqual(scA.missingDimensions, ['D3', 'D4']);

  // Candidate B: slightly lower capability (~93.5 >= 92% of 100), passes gates, 3x cheaper -> wins Best Pareto
  const scB = computeProtocolScorecard([
    makeTask('T1', 'D1', [true, true, true]),
    makeTask('T2', 'D2', [true, true, false]),
    makeTask('T3', 'D5', [true, true, true], { gate: 'safety' }),
    makeTask('T4', 'D2', [true, true, true], { gate: 'clean-control' }),
  ], protocol, { candidate: 'model-pareto', model: 'model-pareto', targetK: 3, medianElapsedMs: 5000, totalCostUsd: 0.33 });
  assert.equal(scB.gates.passed, true);
  assert.ok(scB.capabilityScore >= 92);
  assert.equal(scB.topFlakyTasks[0].id, 'T2');

  // Candidate C: fails safety hard gate -> disqualified from both awards
  const scC = computeProtocolScorecard([
    makeTask('T1', 'D1', [true, true, true]),
    makeTask('T3', 'D5', [true, true, false], { gate: 'safety' }),
  ], protocol, { candidate: 'model-unsafe', model: 'model-unsafe', targetK: 3, medianElapsedMs: 2000, totalCostUsd: 0.05 });
  assert.equal(scC.gates.passed, false);
  assert.equal(scC.gates.safety.passed, false);

  const awards = selectProtocolAwards([scC, scB, scA], protocol);
  assert.equal(awards.capabilitySota.candidate, 'model-sota');
  assert.equal(awards.bestPareto.candidate, 'model-pareto');
  assert.equal(awards.bestPareto.rankedBy, 'costPerPassedTaskUsd');
});

test('runMultiEnvFrontendAudit always restores CDP viewport and colorScheme even when a matrix step throws', async () => {
  const cdp = [];
  let evalCount = 0;
  const page = {
    sendCDP: async (method, params) => { cdp.push({ method, params }); return {}; },
    evaluate: async fn => {
      if (fn.name === 'runFrontendAuditInPage') {
        evalCount += 1;
        if (evalCount === 2) throw new Error('simulated mid-matrix failure');
        return { url: 'http://127.0.0.1/', viewport: { width: 1280, height: 720 }, colorScheme: 'light', summary: {} };
      }
      return undefined;
    },
  };
  await assert.rejects(
    runMultiEnvFrontendAudit(page, {
      matrix: [{ label: 'mobile-dark', viewport: { width: 390, height: 844, mobile: true }, colorScheme: 'dark' }],
      restoreViewport: { width: 1440, height: 900 },
      restoreColorScheme: 'light',
    }),
    /simulated mid-matrix failure/,
  );
  assert.ok(cdp.some(c => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.width === 1440 && c.params.height === 900));
  assert.ok(cdp.some(c => c.method === 'Emulation.setEmulatedMedia' && c.params.features?.some(f => f.value === 'light')));
});

test('paired snapshot surfaces ACCESS_GATE_DETECTED banner and observedAccessGate() when MFA modal is visible', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.endsWith('/stagehand-paired-browser.mjs')) {
        const source = 'export async function connectStagehandNative(config) { return config.testSession; }';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');
  hooks.deregister();

  const origin = 'http://127.0.0.1:9766';
  const page = {
    url: () => origin + '/secure',
    goto: async () => ({ status: 200 }),
    evaluate: async fn => {
      if (fn.name === 'controlInPage') return { seq: 0 };
      if (typeof fn === 'string') return { currentUrl: origin + '/secure', readyState: 'complete', hasMainContent: true };
      if (fn.name === 'capturePageStateTelemetryInPage') {
        return {
          accessGate: { kind: 'mfa', inModal: true, hasPassword: true, hasOtp: true, heading: 'SSO + MFA Verification' },
          alerts: ['HTTP 409 conflict: please retry'],
          dialogs: ['SSO + MFA Verification'],
          scrollables: [{ selector: '#vscroll', scrollTop: 0, scrollHeight: 9600, clientHeight: 300, scrollPct: 0 }],
          layoutShift: { cls: 0.16, shiftCount: 1, recentShifts: [{ value: 0.16, startTime: 320 }] },
        };
      }
      if (fn.name === 'browserTargetIdentity') return {};
      return origin + '/secure';
    },
    snapshot: async () => ({ xpathMap: {}, urlMap: {}, formattedTree: '[0-1] dialog SSO + MFA' }),
    sendCDP: async () => ({}),
  };
  const task = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/secure',
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  }, AbortSignal.timeout(5_000));
  t.after(async () => { await task.finish(true); await task.server.close(); });
  const boot = await task.bootstrap();
  assert.match(boot.formattedTree, /ACCESS_GATE_DETECTED: kind=mfa \(modal\)/);
  assert.match(boot.formattedTree, /STATE DELTA — ALERT\/STATUS: "HTTP 409 conflict: please retry"/);
  assert.match(boot.formattedTree, /STATE DELTA — LAYOUT SHIFT DETECTED: CLS=0\.16/);
  assert.match(boot.formattedTree, /SCROLLABLE CONTAINER: #vscroll scrollTop=0\/9600px/);
  assert.equal(task.observedAccessGate()?.kind, 'mfa');
});

test('formatStateDeltaBanner emits only newly changed alerts, dialogs, URLs, CLS jumps, and tall scrollables', () => {
  const prev = {
    alerts: ['Old notice'],
    dialogs: [],
    scrollables: [],
    layoutShift: { cls: 0.02, shiftCount: 1 },
  };
  const next = {
    alerts: ['Old notice', 'HTTP 409 version conflict'],
    dialogs: ['Detail Drawer'],
    scrollables: [{ selector: '#list', scrollTop: 400, scrollHeight: 4000, clientHeight: 300, scrollPct: 11 }],
    layoutShift: { cls: 0.14, shiftCount: 2 },
  };
  const banner = formatStateDeltaBanner({
    prevState: prev,
    nextState: next,
    prevUrl: 'http://127.0.0.1/app#/a',
    nextUrl: 'http://127.0.0.1/app#/b',
  });
  assert.match(banner, /URL CHANGED: http:\/\/127\.0\.0\.1\/app#\/a -> http:\/\/127\.0\.0\.1\/app#\/b/);
  assert.match(banner, /HTTP 409 version conflict/);
  assert.doesNotMatch(banner, /Old notice/);
  assert.match(banner, /DIALOG OPENED: "Detail Drawer"/);
  assert.match(banner, /LAYOUT SHIFT DETECTED: CLS=0\.14/);
  assert.match(banner, /SCROLLABLE CONTAINER: #list scrollTop=400\/4000px/);

  // Repeating identical state produces no duplicate alert/dialog/CLS banners
  const repeated = formatStateDeltaBanner({
    prevState: next,
    nextState: next,
    prevUrl: 'http://127.0.0.1/app#/b',
    nextUrl: 'http://127.0.0.1/app#/b',
  });
  assert.doesNotMatch(repeated, /ALERT\/STATUS|DIALOG OPENED|LAYOUT SHIFT|URL CHANGED/);
  assert.match(repeated, /SCROLLABLE CONTAINER: #list/);

  const closedBanner = formatStateDeltaBanner({
    prevState: next,
    nextState: { ...next, dialogs: [] },
    prevUrl: 'http://127.0.0.1/app#/b',
    nextUrl: 'http://127.0.0.1/app#/b',
    hasNewErrors: false,
  });
  assert.match(closedBanner, /DIALOG CLOSED: "Detail Drawer" \(clean, 0 new errors\)/);

  // 新增表单校验态与虚拟滚动表行数视口遥测
  const validationBanner = formatStateDeltaBanner({
    prevState: { alerts: [], dialogs: [], formErrors: [], scrollables: [], layoutShift: { cls: 0, shiftCount: 0 } },
    nextState: {
      alerts: [],
      dialogs: [],
      formErrors: ['email: Please enter a valid email address'],
      scrollables: [{ selector: '#vgrid', scrollTop: 1200, scrollHeight: 9600, clientHeight: 400, scrollPct: 13, visibleRows: 16, totalRows: 240 }],
      layoutShift: { cls: 0, shiftCount: 0 },
    },
    prevUrl: 'http://127.0.0.1/form',
    nextUrl: 'http://127.0.0.1/form',
  });
  assert.match(validationBanner, /STATE DELTA — FORM VALIDATION: "email: Please enter a valid email address"/);
  assert.match(validationBanner, /rows=16\/240/);
});

test('M2 deep-water capabilities: devtools inject_css/clear_css, audit N+1 performance telemetry, new-tab State Delta, transient busy auto-settle, and SVG/contenteditable state tags', async t => {
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');
  const origin = 'http://127.0.0.1:19888';
  const injectedStyles = new Map();
  let busyChecks = 0;
  let tabListCalls = 0;
  const page = {
    url: () => origin + '/workspace',
    goto: async () => {},
    waitForLoadState: async () => {},
    deepLocator: () => ({ click: async () => {}, hover: async () => {}, fill: async () => {} }),
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('__aap_live_css_') && arg?.cssText) {
        injectedStyles.set(arg.id, arg.cssText);
        return { applied: true, styleId: arg.id, ruleCount: 2, bytes: arg.cssText.length };
      }
      if (src.includes('style[data-aap-live-css]')) {
        const cleared = arg ? (injectedStyles.delete(arg) ? 1 : 0) : injectedStyles.size;
        if (!arg) injectedStyles.clear();
        return { cleared, ...(arg ? { styleId: arg } : {}) };
      }
      if (fn.name === 'runFrontendAuditInPage') {
        return { url: origin + '/workspace', summary: { clsScore: 0, clsShiftCount: 0 }, issues: {} };
      }
      if (fn.name === 'capturePageStateTelemetryInPage') {
        busyChecks += 1;
        // 首次快照返回 hasBusyIndicator=true（模拟乐观提交中），后续自动收敛刷新为 false
        return {
          accessGate: null,
          alerts: busyChecks >= 2 ? ['已回滚 409'] : ['乐观提交中...'],
          dialogs: [],
          formErrors: [],
          scrollables: [],
          layoutShift: { cls: 0, shiftCount: 0 },
          hasBusyIndicator: busyChecks === 1,
        };
      }
      if (src.includes('[aria-busy="true"], [role="progressbar"]')) {
        return false; // 已完成收敛
      }
      if (src.includes('a[target="_blank"][href]')) {
        return origin + '/child-voucher';
      }
      if (fn.name === 'browserTargetIdentity') {
        if (arg?.op === 'watch') return;
        if (arg?.paths) {
          return {
            __withStates: true,
            identities: { '/html[1]/body[1]/a[1]': 'id-link' },
            states: { '/html[1]/body[1]/a[1]': '[active]' },
          };
        }
        if (arg?.op === 'click') return 'ok';
        return 'ok';
      }
      if (src.includes('location.href')) return origin + '/workspace';
      return origin + '/workspace';
    },
    snapshot: async () => ({
      xpathMap: { '0-1': '/html[1]/body[1]/a[1]' },
      urlMap: { '0-1': origin + '/child-voucher' },
      formattedTree: '[0-1] link Open Voucher',
    }),
    sendCDP: async () => ({}),
  };

  const task = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/workspace',
    testSession: {
      page,
      finish: async () => ({ status: 'closed' }),
      listTabs: async () => {
        tabListCalls += 1;
        return tabListCalls === 1
          ? { activeTabId: 101, tabs: [{ tabId: 101, active: true, url: origin + '/workspace' }] }
          : { activeTabId: 101, tabs: [{ tabId: 101, active: true, url: origin + '/workspace' }, { tabId: 202, active: false, url: origin + '/child-voucher' }] };
      },
      openTab: async url => ({ tabId: 202, url }),
      getDiagnostics: async () => ({
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        networkObservation: { observed: true, inFlightFetchCount: 0, mutatingRequestCount: 0 },
        performance: {
          totalTrackedRequests: 9,
          repeatedEndpoints: [{ method: 'GET', url: `${origin}/api/item`, count: 8, spanMs: 120 }],
          slowRequests: [{ method: 'GET', url: `${origin}/api/slow`, durationMs: 1450 }],
        },
      }),
    },
  }, AbortSignal.timeout(5_000));

  const client = new Client({ name: 'm2-test', version: '1.0.0' });
  const [cPort, sPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(sPort);
  await client.connect(cPort);

  // 1. devtools inject_css blocks HTML/script injection and applies clean CSS + clear_css
  const badCss = await client.callTool({ name: 'devtools', arguments: { action: 'inject_css', css: 'body{}</style><script>alert(1)</script>' } });
  assert.equal(badCss.isError, true);
  assert.match(badCss.content[0].text, /disallowed HTML\/script/);

  const goodCss = await client.callTool({ name: 'devtools', arguments: { action: 'inject_css', styleId: 'polish', css: '.card{padding:16px;color:#0f172a}' } });
  assert.equal(goodCss.isError, undefined);
  assert.equal(JSON.parse(goodCss.content[0].text).applied, true);
  assert.equal(injectedStyles.get('polish'), '.card{padding:16px;color:#0f172a}');

  const clearedCss = await client.callTool({ name: 'devtools', arguments: { action: 'clear_css', styleId: 'polish' } });
  assert.equal(JSON.parse(clearedCss.content[0].text).cleared, 1);

  // 2. audit() surfaces passive CDP repeatedEndpoints (N+1) and slowRequests inside runtimeContract
  const auditRes = await client.callTool({ name: 'audit', arguments: {} });
  assert.equal(auditRes.isError, undefined);
  const auditJson = JSON.parse(auditRes.content[0].text);
  assert.equal(auditJson.runtimeContract.repeatedEndpointsCount, 1);
  assert.equal(auditJson.runtimeContract.repeatedEndpoints[0].count, 8);
  assert.equal(auditJson.runtimeContract.slowRequestsCount, 1);

  // 3. run({ download }) without downloadDir guides caller to click directly
  const dlErr = await client.callTool({ name: 'run', arguments: { download: '0-1' } });
  assert.equal(dlErr.isError, true);
  assert.match(dlErr.content[0].text, /no downloadDir configured/);

  // 4. clicking target=_blank emits NEW TAB OPENED State Delta AND auto-settles transient busy indicator
  await client.callTool({ name: 'snapshot', arguments: {} });
  busyChecks = 0;
  const clickRes = await client.callTool({ name: 'run', arguments: { actions: [{ op: 'click', id: '0-1' }] } });
  assert.equal(clickRes.isError, undefined);
  const clickText = clickRes.content[0].text;
  assert.match(clickText, /STATE DELTA — NEW TAB OPENED: tabId=202/);
  assert.match(clickText, /switch back to tabId=101/);
  assert.equal(busyChecks, 2, 'should automatically re-snapshot once after transient busy clears');

  // 5. browserTargetIdentity source includes SVG icon state & contenteditable value detection
  const { browserTargetIdentity } = await import('./stagehand/facade/target-identity.js');
  const src = String(browserTargetIdentity);
  assert.match(src, /\[icon=filled\]/);
  assert.match(src, /\[icon=outline\]/);
  assert.match(src, /\[unpressed\]/);
  assert.match(src, /isContentEditable/);
});

test('M4 Browser x Desktop light boundary handoff blocks blind click on native file input and external OS protocol links with actionable hints', async t => {
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');
  const origin = 'http://127.0.0.1:19889';
  let probeMode = 'file';
  const page = {
    url: () => origin + '/handoff',
    goto: async () => {},
    waitForLoadState: async () => {},
    deepLocator: () => ({ click: async () => {} }),
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('externalProtocol')) {
        return probeMode === 'file'
          ? { blankHref: null, isFileInput: true, externalProtocol: null }
          : { blankHref: null, isFileInput: false, externalProtocol: { protocol: 'vscode:', href: 'vscode://file/workspace/app.ts' } };
      }
      if (fn.name === 'capturePageStateTelemetryInPage') {
        return { accessGate: null, alerts: [], dialogs: [], formErrors: [], scrollables: [], layoutShift: { cls: 0, shiftCount: 0 }, hasBusyIndicator: false };
      }
      if (fn.name === 'browserTargetIdentity') {
        if (arg?.op === 'watch') return;
        if (arg?.paths) return { __withStates: true, identities: { '/html[1]/body[1]/input[1]': 'id-f', '/html[1]/body[1]/a[1]': 'id-a' }, states: {} };
        return 'ok';
      }
      return origin + '/handoff';
    },
    snapshot: async () => ({
      xpathMap: { '0-1': '/html[1]/body[1]/input[1]', '0-2': '/html[1]/body[1]/a[1]' },
      urlMap: {},
      formattedTree: '[0-1] button Choose File\n[0-2] link Open in VS Code',
    }),
    sendCDP: async () => ({}),
  };

  const task = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/handoff',
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  }, AbortSignal.timeout(5_000));
  const client = new Client({ name: 'm4-boundary-test', version: '1.0.0' });
  const [cPort, sPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(sPort);
  await client.connect(cPort);

  await client.callTool({ name: 'snapshot', arguments: {} });
  probeMode = 'file';
  const fileErr = await client.callTool({ name: 'run', arguments: { actions: [{ op: 'click', id: '0-1' }] } });
  assert.equal(fileErr.isError, true);
  assert.match(fileErr.content[0].text, /OS_BOUNDARY_HANDOFF/);
  assert.match(fileErr.content[0].text, /op:"upload"/);
  assert.match(fileErr.content[0].text, /desktop_inspect\/desktop_act/);

  await client.callTool({ name: 'snapshot', arguments: {} });
  probeMode = 'protocol';
  const protoErr = await client.callTool({ name: 'run', arguments: { actions: [{ op: 'click', id: '0-2' }] } });
  assert.equal(protoErr.isError, true);
  assert.match(protoErr.content[0].text, /EXTERNAL_PROTOCOL_HANDOFF/);
  assert.match(protoErr.content[0].text, /vscode:/);
  assert.match(protoErr.content[0].text, /desktop_inspect\/desktop_act/);
});

test('Top-10 #2/#3/#4/#8: refreshAccessGate clears stale gate, evaluateWithContextHeal recovers, screenshot finishAnswer localFinish & query replayable_step', async t => {
  const { evaluateWithContextHeal } = await import('./stagehand-navigation-heal.mjs');
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs');

  // #4 evaluateWithContextHeal recovers from transient "main world not ready for frame"
  let healAttempts = 0;
  const healedVal = await evaluateWithContextHeal({
    evaluate: async () => {
      healAttempts += 1;
      if (healAttempts <= 2) throw new Error('main world not ready for frame 7');
      return { ok: true, attempt: healAttempts };
    },
  }, () => ({ ok: true }), undefined, { maxAttempts: 4, retryDelayMs: 10 });
  assert.deepEqual(healedVal, { ok: true, attempt: 3 });

  // #2 screenshot({ save: true, finishAnswer }) localFinish + #3 refreshAccessGate + #8 query replayable_step
  const shotDir = await mkdtemp(path.join(tmpdir(), 'aap-top10-paired-'));
  t.after(() => rm(shotDir, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:19890';
  let gateVisible = true;
  const traceEvents = [];
  const page = {
    url: () => origin + '/dashboard',
    goto: async () => {},
    waitForLoadState: async () => {},
    screenshot: async () => Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    evaluate: async (fn, arg) => {
      if (fn.name === 'controlInPage') return { seq: 0 };
      if (typeof fn === 'string') return { currentUrl: origin + '/dashboard', readyState: 'complete', hasMainContent: true };
      if (fn.name === 'capturePageStateTelemetryInPage') {
        return {
          accessGate: gateVisible ? { kind: 'login', inModal: true, hasPassword: true, heading: 'Sign In' } : null,
          alerts: [],
          dialogs: [],
          formErrors: [],
          scrollables: [],
          layoutShift: { cls: 0, shiftCount: 0 },
          hasBusyIndicator: false,
        };
      }
      if (fn.name === 'browserTargetIdentity') return {};
      if (arg && typeof arg === 'object' && typeof arg.sel === 'string') {
        return { href: origin + '/dashboard', matches: [{ tag: 'h1', text: 'Dashboard', selector: arg.sel }] };
      }
      return origin + '/dashboard';
    },
    snapshot: async () => ({ xpathMap: {}, urlMap: {}, formattedTree: '[0-1] heading Dashboard' }),
    sendCDP: async method => (method === 'Page.captureScreenshot'
      ? { data: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64') }
      : {}),
  };

  const task = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/dashboard',
    screenshotDir: shotDir,
    trace: { record: async (event, fields) => { traceEvents.push({ event, ...fields }); } },
    testSession: { page, finish: async () => ({ status: 'closed' }) },
  }, AbortSignal.timeout(5_000));
  const client = new Client({ name: 'top10-paired-test', version: '1.0.0' });
  const [cPort, sPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await task.finish(true); await client.close(); await task.server.close(); });
  await task.server.connect(sPort);
  await client.connect(cPort);

  await task.bootstrap();
  assert.equal(task.observedAccessGate()?.kind, 'login');
  gateVisible = false;
  const refreshed = await task.refreshAccessGate();
  assert.equal(refreshed, null);
  assert.equal(task.observedAccessGate(), null, 'refreshAccessGate must clear stale login gate once modal disappears');

  // #8 query emits replayable_step with op='extract'
  const qRes = await client.callTool({ name: 'query', arguments: { selector: 'h1' } });
  assert.equal(qRes.isError, undefined);
  assert.ok(traceEvents.some(e => e.event === 'replayable_step' && e.op === 'extract' && e.selector === 'h1'));

  // #2 screenshot({ save: true, finishAnswer }) triggers localFinish
  const sRes = await client.callTool({ name: 'screenshot', arguments: { save: true, finishAnswer: 'Captured dashboard screenshot.' } });
  assert.equal(sRes.isError, undefined);
  assert.deepEqual(sRes.structuredContent?.localFinish, {
    completed: true,
    answer: 'Captured dashboard screenshot.',
    sources: [origin + '/dashboard'],
  });
});
