import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  ASSERTION_KEYS,
  EXPECTED_CAPTURE_COUNT,
  EXPECTED_THEME_PAIRS,
  EXPECTED_UNIQUE_STATES,
  PANELS,
  ROUNDS,
  SCHEMA,
  TARGET_FILES,
  THEMES,
  WIDTHS,
  buildComparisons,
  buildMatrixPlan,
  collectFailures,
  computeExitCode,
  computeExpectedOverflow,
  parseArgs,
  parsePngDimensions,
  sha256Hex,
  summarizeCaptures,
} from '../scripts/okr-design-system-visual-matrix.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-design-system-visual-matrix.mjs', import.meta.url));

function syntheticPngHeader(width, height) {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'latin1');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function syntheticCapture(entry) {
  const assertions = Object.fromEntries(ASSERTION_KEYS.map(key => [key, true]));
  const sha256 = sha256Hex(`${entry.panel}|${entry.width}|${entry.theme}`);
  return {
    index: entry.index,
    id: entry.id,
    panel: entry.panel,
    panelLabel: entry.panelLabel,
    width: entry.width,
    height: entry.height,
    theme: entry.theme,
    round: entry.round,
    ok: true,
    error: null,
    png: { file: `${entry.id}.png`, bytes: 1000 + entry.index, sha256, width: entry.width, height: entry.height },
    operation: { actions: ['navigate', 'theme-switch', 'panel-operation'], panelState: {}, assertions: { state: true }, passed: true },
    assertions,
    geometry: {
      viewportWidth: entry.width,
      viewportHeight: entry.height,
      devicePixelRatio: 1,
      clientWidth: entry.width,
      horizontalOverflowPx: computeExpectedOverflow(entry.width, 420),
      overflowBoundPx: computeExpectedOverflow(entry.width, 420),
      expectedPopupWidthPx: 420,
    },
    tokens: {},
    a11y: {},
  };
}

function syntheticPassingReport() {
  const captures = buildMatrixPlan().map(syntheticCapture);
  const computed = summarizeCaptures(captures, 420);
  return {
    schema: SCHEMA,
    ok: true,
    exitCode: 0,
    generatedAt: { startedAt: '2026-12-21T00:00:00.000Z', finishedAt: '2026-12-21T00:00:10.000Z', durationMs: 10000 },
    commit: { sha: 'a'.repeat(40), branch: '5102a/test', subject: 'test', dirty: false },
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    seed: { kind: 'none', value: 0 },
    config: {
      schema: SCHEMA,
      panelIds: PANELS.map(panel => panel.id),
      viewports: WIDTHS,
      themes: THEMES,
      rounds: ROUNDS.length,
      expectedCaptures: EXPECTED_CAPTURE_COUNT,
      deviceScaleFactor: 1,
      mobile: false,
      reducedMotion: 'reduce',
      fixture: 'populated',
      page: 'pair.html?scenario=populated',
      extensionVersion: '1.3.11',
      popupWidthPx: 420,
      fixtureScriptHash: 'b'.repeat(64),
      targetFileHashes: Object.fromEntries(TARGET_FILES.map(name => [name, 'c'.repeat(64)])),
      importFixtureText: 'x-tt-env: ppe_demo',
      overflowBoundRule: 'horizontalOverflowPx <= max(0, popupWidthPx - viewportWidth)',
    },
    browser: {
      executable: 'chrome',
      version: 'Chrome/158.0.0.0',
      protocolVersion: '1.3',
      userAgent: 'Mozilla/5.0',
      launchArgs: [
        '--headless=new',
        '--user-data-dir=<isolated-temp-profile>',
        '--disable-extensions',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
        '--remote-debugging-port=0',
        '--window-size=1440,900',
        'about:blank',
      ],
    },
    tokenCheck: { ok: true, violations: [], stats: { tokenCount: 91, htmlFiles: 1, cssFiles: 1, jsFiles: 3 } },
    captures,
    comparisons: computed.comparisons,
    telemetry: {
      requests: { total: 378, loopback: 378, nonNetwork: 0, unexpected: 0, unexpectedUrls: [] },
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      httpErrors: [],
      logErrors: [],
    },
    artifacts: { verified: true, checked: EXPECTED_CAPTURE_COUNT, mismatches: [] },
    cleanup: {
      browserCloseRequested: true,
      browserExited: true,
      browserExitCode: 0,
      browserSignal: null,
      forceKilled: false,
      leftoverProcessCount: 0,
      serverClosed: true,
      profileRemoved: true,
      errors: [],
    },
    summary: computed.summary,
    knownFindings: computed.knownFindings,
    limitations: [],
    failures: [],
    fatalError: null,
  };
}

function failuresFor(report) {
  return collectFailures(report);
}

function assertFailure(report, code) {
  const failures = failuresFor(report);
  assert.ok(failures.some(item => item.code === code), `expected failure ${code}, got ${JSON.stringify(failures)}`);
  assert.equal(computeExitCode(report), 1);
}

test('fixed matrix plan enumerates exactly 54 unique captures (3 panels x 3 widths x 2 themes x 3 rounds)', () => {
  const plan = buildMatrixPlan();
  assert.equal(plan.length, 54);
  assert.equal(EXPECTED_CAPTURE_COUNT, 54);
  assert.equal(new Set(plan.map(item => item.id)).size, 54);
  assert.equal(EXPECTED_UNIQUE_STATES, 18);
  assert.equal(EXPECTED_THEME_PAIRS, 27);
  assert.deepEqual(plan.map(item => item.index), Array.from({ length: 54 }, (_, index) => index));
  const counts = { panel: {}, width: {}, theme: {}, round: {} };
  for (const item of plan) {
    counts.panel[item.panel] = (counts.panel[item.panel] ?? 0) + 1;
    counts.width[item.width] = (counts.width[item.width] ?? 0) + 1;
    counts.theme[item.theme] = (counts.theme[item.theme] ?? 0) + 1;
    counts.round[item.round] = (counts.round[item.round] ?? 0) + 1;
    assert.equal(item.id, `${item.panel}-${item.width}-${item.theme}-r${item.round}`);
  }
  assert.deepEqual(counts.panel, { headers: 18, pair: 18, 'import-export': 18 });
  assert.deepEqual(counts.width, { 1440: 18, 1180: 18, 390: 18 });
  assert.deepEqual(counts.theme, { dark: 27, light: 27 });
  assert.deepEqual(counts.round, { 1: 18, 2: 18, 3: 18 });
  assert.deepEqual(buildMatrixPlan(), plan);
  assert.deepEqual(WIDTHS.map(item => [item.width, item.height]), [[1440, 900], [1180, 820], [390, 844]]);
  assert.deepEqual(PANELS.map(item => item.id), ['headers', 'pair', 'import-export']);
  assert.deepEqual(THEMES, ['dark', 'light']);
  assert.deepEqual(ROUNDS, [1, 2, 3]);
});

test('parseArgs resolves required screenshot directory, derives it from --out, and rejects malformed options', () => {
  const base = parseArgs(['--screenshots', 'shots']);
  assert.equal(base.screenshots.endsWith('shots'), true);
  assert.equal(base.out, null);
  assert.equal(base.timeoutMs, 20000);
  const derived = parseArgs(['--out', 'evidence/report.json']);
  assert.equal(derived.screenshots.endsWith('report-screenshots'), true);
  const explicit = parseArgs(['--out=evidence/report.json', '--screenshots=evidence/shots', '--browser=chrome.exe', '--timeout-ms=5000']);
  assert.equal(explicit.screenshots.endsWith('shots'), true);
  assert.equal(explicit.browser, 'chrome.exe');
  assert.equal(explicit.timeoutMs, 5000);
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);
  assert.throws(() => parseArgs([]), /--screenshots/);
  assert.throws(() => parseArgs(['--screenshots']), /缺少参数值/);
  assert.throws(() => parseArgs(['--out', 'r.json', '--timeout-ms', '500']), /timeout-ms/);
  assert.throws(() => parseArgs(['--screenshots', '--out']), /缺少参数值/);
});

test('parsePngDimensions reads IHDR dimensions and rejects invalid PNG buffers', () => {
  const dims = parsePngDimensions(syntheticPngHeader(1440, 900));
  assert.deepEqual(dims, { width: 1440, height: 900 });
  assert.deepEqual(parsePngDimensions(syntheticPngHeader(390, 844)), { width: 390, height: 844 });
  assert.throws(() => parsePngDimensions(Buffer.alloc(10)), /过短/);
  const badSignature = syntheticPngHeader(1, 1);
  badSignature[0] = 0;
  assert.throws(() => parsePngDimensions(badSignature), /签名/);
  const badChunk = syntheticPngHeader(1, 1);
  badChunk.write('IDAT', 12, 'latin1');
  assert.throws(() => parsePngDimensions(badChunk), /IHDR/);
  const badLength = syntheticPngHeader(1, 1);
  badLength.writeUInt32BE(12, 8);
  assert.throws(() => parsePngDimensions(badLength), /IHDR 长度/);
});

test('computeExpectedOverflow derives the bound from --popup-width and viewport width', () => {
  assert.equal(computeExpectedOverflow(1440, 420), 0);
  assert.equal(computeExpectedOverflow(1180, 420), 0);
  assert.equal(computeExpectedOverflow(420, 420), 0);
  assert.equal(computeExpectedOverflow(390, 420), 30);
  assert.throws(() => computeExpectedOverflow(Number.NaN, 420));
});

test('synthetic passing report exits 0 while recording the 390px fixed-popup overflow as a known finding', () => {
  const report = syntheticPassingReport();
  assert.equal(collectFailures(report).length, 0);
  assert.equal(computeExitCode(report), 0);
  assert.equal(report.summary.captured, 54);
  assert.equal(report.summary.identicalStates, 18);
  assert.equal(report.summary.themePairsDistinct, 27);
  assert.equal(report.knownFindings.length, 1);
  assert.equal(report.knownFindings[0].width, 390);
  assert.equal(report.knownFindings[0].horizontalOverflowPx, 30);
  assert.equal(report.comparisons.states.length, 18);
  assert.equal(report.comparisons.themePairs.length, 27);
});

test('tampered reports fail closed across every gate class', () => {
  {
    const report = syntheticPassingReport();
    report.captures.pop();
    assertFailure(report, 'CAPTURE_COUNT_MISMATCH');
    assertFailure(report, 'CAPTURE_MISSING');
  }
  {
    const report = syntheticPassingReport();
    report.captures[1] = { ...report.captures[0] };
    assertFailure(report, 'CAPTURE_DUPLICATE');
  }
  {
    const report = syntheticPassingReport();
    report.captures[0].ok = false;
    report.captures[0].error = 'assertions-failed:contrastA11y';
    assertFailure(report, 'CAPTURE_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.captures[0].assertions.contrastA11y = false;
    const failures = failuresFor(report);
    assert.ok(failures.some(item => item.code === 'CAPTURE_ASSERTION_FAILED' && item.detail.includes('contrastA11y')));
    assert.equal(computeExitCode(report), 1);
  }
  {
    const report = syntheticPassingReport();
    report.captures[3].assertions.horizontalOverflowWithinBound = false;
    assertFailure(report, 'CAPTURE_ASSERTION_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.captures[4].operation.passed = false;
    assertFailure(report, 'CAPTURE_OPERATION_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.captures[5].png.sha256 = 'not-a-sha';
    assertFailure(report, 'CAPTURE_ARTIFACT_INVALID');
  }
  {
    const report = syntheticPassingReport();
    report.tokenCheck.violations.push('tokens.css 令牌 --bg 漂移');
    report.tokenCheck.ok = false;
    assertFailure(report, 'TOKEN_CHECK_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.commit.dirty = true;
    assertFailure(report, 'GIT_DIRTY');
  }
  {
    const report = syntheticPassingReport();
    report.commit.sha = 'short';
    assertFailure(report, 'GIT_METADATA_INVALID');
  }
  {
    const report = syntheticPassingReport();
    report.fatalError = 'boom';
    assertFailure(report, 'FATAL_ERROR');
  }
  {
    const report = syntheticPassingReport();
    report.outputError = 'disk full';
    assertFailure(report, 'OUTPUT_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.browser.launchArgs = report.browser.launchArgs.filter(arg => arg !== '--headless=new');
    assertFailure(report, 'BROWSER_ISOLATION_INVALID');
  }
  {
    const report = syntheticPassingReport();
    report.config.mobile = true;
    assertFailure(report, 'CONFIG_INVALID');
  }
  {
    const report = syntheticPassingReport();
    report.seed.value = 1;
    assertFailure(report, 'SEED_INVALID');
  }
  {
    const report = syntheticPassingReport();
    report.comparisons.states[0].identicalAcrossRounds = false;
    assertFailure(report, 'ROUND_INCONSISTENT');
  }
  {
    const report = syntheticPassingReport();
    report.comparisons.themePairs[0].distinct = false;
    assertFailure(report, 'THEME_NOT_DISTINCT');
  }
  {
    const report = syntheticPassingReport();
    report.telemetry.requests.unexpected = 1;
    report.telemetry.requests.unexpectedUrls.push('https://example.com/');
    assertFailure(report, 'UNEXPECTED_NETWORK');
  }
  for (const [key, code] of [['consoleErrors', 'CONSOLE_ERROR'], ['pageErrors', 'PAGE_ERROR'], ['failedRequests', 'REQUEST_FAILED'], ['httpErrors', 'HTTP_ERROR'], ['logErrors', 'LOG_ERROR']]) {
    const report = syntheticPassingReport();
    report.telemetry[key].push({ text: 'synthetic' });
    assertFailure(report, code);
  }
  {
    const report = syntheticPassingReport();
    report.artifacts.verified = false;
    assertFailure(report, 'ARTIFACT_VERIFICATION_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.artifacts.mismatches.push({ id: 'x', reason: 'sha256-mismatch' });
    assertFailure(report, 'ARTIFACT_VERIFICATION_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.cleanup.leftoverProcessCount = 1;
    assertFailure(report, 'CLEANUP_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.cleanup.errors.push('临时 profile 仍存在');
    assertFailure(report, 'CLEANUP_FAILED');
  }
  {
    const report = syntheticPassingReport();
    report.summary.failed = 1;
    assertFailure(report, 'SUMMARY_MISMATCH');
  }
  {
    const report = syntheticPassingReport();
    report.summary.byPanel.headers = 17;
    assertFailure(report, 'SUMMARY_MISMATCH');
  }
  {
    const report = syntheticPassingReport();
    report.schema = 'other';
    assertFailure(report, 'SCHEMA_MISMATCH');
  }
});

test('buildComparisons detects cross-round screenshot drift and identical dark/light themes', () => {
  const captures = buildMatrixPlan().map(syntheticCapture);
  let comparisons = buildComparisons(captures);
  assert.equal(comparisons.states.every(state => state.identicalAcrossRounds), true);
  assert.equal(comparisons.themePairs.every(pair => pair.distinct), true);

  const drifted = captures.map(capture => ({ ...capture, png: { ...capture.png } }));
  const target = drifted.find(capture => capture.id === 'pair-1180-dark-r2');
  target.png.sha256 = 'd'.repeat(64);
  comparisons = buildComparisons(drifted);
  const driftedState = comparisons.states.find(state => state.stateId === 'pair-1180-dark');
  assert.equal(driftedState.identicalAcrossRounds, false);
  assert.equal(comparisons.states.filter(state => !state.identicalAcrossRounds).length, 1);

  const sameTheme = captures.map(capture => ({ ...capture, png: { ...capture.png } }));
  const dark = sameTheme.find(capture => capture.id === 'headers-1440-dark-r1');
  const light = sameTheme.find(capture => capture.id === 'headers-1440-light-r1');
  light.png.sha256 = dark.png.sha256;
  comparisons = buildComparisons(sameTheme);
  assert.equal(comparisons.themePairs.find(pair => pair.panel === 'headers' && pair.width === 1440 && pair.round === 1).distinct, false);
});

test('summarizeCaptures aggregates counts, known overflow findings, and comparisons deterministically', () => {
  const captures = buildMatrixPlan().map(syntheticCapture);
  const { summary, comparisons, knownFindings } = summarizeCaptures(captures, 420);
  assert.equal(summary.expectedCaptures, 54);
  assert.equal(summary.captured, 54);
  assert.equal(summary.succeeded, 54);
  assert.equal(summary.failed, 0);
  assert.equal(summary.totalBytes, captures.reduce((total, capture) => total + capture.png.bytes, 0));
  assert.deepEqual(summary.byPanel, { headers: 18, pair: 18, 'import-export': 18 });
  assert.deepEqual(summary.byWidth, { 1440: 18, 1180: 18, 390: 18 });
  assert.deepEqual(summary.byTheme, { dark: 27, light: 27 });
  assert.deepEqual(summary.byRound, { 1: 18, 2: 18, 3: 18 });
  assert.equal(comparisons.states.length, 18);
  assert.equal(comparisons.themePairs.length, 27);
  assert.equal(knownFindings.length, 1);
  assert.equal(knownFindings[0].code, 'VIEWPORT_NARROWER_THAN_POPUP_WIDTH');
  assert.equal(knownFindings[0].captures, 18);
  assert.equal(knownFindings[0].horizontalOverflowPx, 30);
  assert.equal(knownFindings[0].popupWidthPx, 420);
});

test('CLI --help exits 0 and invalid arguments exit 2', () => {
  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法：/);
  assert.match(help.stdout, /54/);
  const bad = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus'], { encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /参数错误/);
});

test('固定计划结构与禁用值/回退拒绝：非法维度值与空参数值不得静默回退', () => {
  const plan = buildMatrixPlan();
  assert.equal(plan.length, EXPECTED_CAPTURE_COUNT);
  const allowedPanels = new Set(PANELS.map(panel => panel.id));
  const allowedWidths = new Set(WIDTHS.map(viewport => viewport.width));
  const allowedThemes = new Set(THEMES);
  const allowedRounds = new Set(ROUNDS);
  for (const item of plan) {
    assert.ok(allowedPanels.has(item.panel), item.id);
    assert.ok(allowedWidths.has(item.width), item.id);
    assert.ok(allowedThemes.has(item.theme), item.id);
    assert.ok(allowedRounds.has(item.round), item.id);
  }

  const mutations = [
    ['panel', capture => { capture.panel = 'onboarding'; }, 'CAPTURE_PLAN_MISMATCH'],
    ['width', capture => { capture.width = 1280; }, 'CAPTURE_PLAN_MISMATCH'],
    ['theme', capture => { capture.theme = 'sepia'; }, 'CAPTURE_PLAN_MISMATCH'],
    ['round', capture => { capture.round = 4; }, 'CAPTURE_PLAN_MISMATCH'],
    ['id', capture => { capture.id = 'onboarding-1440-dark-r1'; }, 'CAPTURE_UNEXPECTED'],
  ];
  for (const [label, mutate, code] of mutations) {
    const report = syntheticPassingReport();
    mutate(report.captures[0]);
    report.summary = summarizeCaptures(report.captures, 420).summary;
    assertFailure(report, code);
    // 非法值不得被静默回退计入任何合法维度桶
    assert.equal(report.summary.captured, EXPECTED_CAPTURE_COUNT, label);
    assert.equal(report.summary.byWidth['1280'], undefined, label);
    assert.equal(report.summary.byTheme.sepia, undefined, label);
    assert.equal(report.summary.byRound['4'], undefined, label);
    assert.equal(report.summary.byPanel.onboarding, undefined, label);
  }

  // 空参数值必须拒绝，不得回退到当前工作目录
  for (const argv of [['--screenshots', ''], ['--screenshots='], ['--out', ''], ['--out=']]) {
    assert.throws(() => parseArgs(argv), /不能为空/, JSON.stringify(argv));
  }
  assert.throws(() => parseArgs(['--screenshots', '   ']), /不能为空/);

  // 以 - 开头的 flag 不得被当作目录名或浏览器路径
  for (const argv of [
    ['--screenshots', '-h'],
    ['--screenshots', '--out'],
    ['--out', '-x'],
    ['--browser', '-v'],
    ['--screenshots=-h'],
    ['--out=-x'],
    ['--browser=-v'],
  ]) {
    assert.throws(() => parseArgs(argv), /缺少参数值|不能以 - 开头/, JSON.stringify(argv));
  }

  // --browser 空白需裁剪
  assert.equal(parseArgs(['--screenshots', 'shots', '--browser', '  chrome.exe  ']).browser, 'chrome.exe');
  assert.equal(parseArgs(['--screenshots=shots', '--browser= edge.exe ']).browser, 'edge.exe');

  // 原型链键不得污染维度桶
  const polluted = buildMatrixPlan().map(syntheticCapture);
  polluted[0].panel = 'constructor';
  polluted[1].theme = '__proto__';
  polluted[2].width = 'toString';
  const { summary } = summarizeCaptures(polluted, 420);
  assert.equal(Object.hasOwn(summary.byPanel, 'constructor'), false);
  assert.equal(Object.hasOwn(summary.byTheme, '__proto__'), false);
  assert.equal(Object.hasOwn(summary.byWidth, 'toString'), false);
  assert.equal(summary.byPanel.headers, 17);
  assert.equal(summary.byTheme.dark, 26);
  assert.equal(summary.byWidth['1440'], 17);
  assert.equal(summary.captured, EXPECTED_CAPTURE_COUNT);
});
