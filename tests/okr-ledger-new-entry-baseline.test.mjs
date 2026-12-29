import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { sanitizeTraceArgs } from '../mcp/shared/trace-engine.mjs';
import { evaluatePolicyGate, openStateKernel } from '../mcp/shared/state-kernel.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'scripts', 'okr-ledger-new-entry-baseline.mjs');

let baselineModulePromise = null;
function loadBaselineModule() {
  baselineModulePromise ??= import(pathToFileURL(scriptPath).href);
  return baselineModulePromise;
}

let cachedReportPromise = null;
async function getBaselineReport() {
  if (!cachedReportPromise) {
    cachedReportPromise = loadBaselineModule().then(mod => mod.runLedgerNewEntryBaseline());
  }
  return cachedReportPromise;
}

function runCli(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
}

const clone = value => JSON.parse(JSON.stringify(value));

test('scanSensitiveLeaks flags raw fixtures and sanitized trace args have 0 hits', async () => {
  const mod = await loadBaselineModule();
  assert.equal(typeof mod.scanSensitiveLeaks, 'function');
  const fixtures = mod.SENSITIVE_FIXTURES;
  assert.ok(Array.isArray(fixtures) && fixtures.length >= 6, 'SENSITIVE_FIXTURES must cover secret categories');
  const valueOf = label => fixtures.find(item => item.label === label)?.value ?? '';
  const raw = {
    startUrl: `https://l5-private.example.test/checkout?token=${valueOf('urlQuery')}&email=alice#frag`,
    password: valueOf('password'),
    token: valueOf('token'),
    apiKey: valueOf('apiKey'),
    cookie: valueOf('cookie'),
    authorization: `Bearer ${valueOf('bearer')}`,
    jwt: valueOf('jwt'),
    text: valueOf('textBody'),
    note: `Bearer ${valueOf('bearer')} jwt ${valueOf('jwt')} key ${valueOf('apiKey')}`,
    pwd: valueOf('pwd'),
    otp: valueOf('otp'),
    bearer: valueOf('bearerValue'),
    jwtToken: valueOf('jwtKeyValue'),
    callbackUrl: `https://l5-private.example.test/callback?code=${valueOf('callbackQuery')}`,
    steps: [{ op: 'click', selector: '#pay' }],
    params: { email: 'alice@example.test', amount: 100 },
  };
  const rawScan = mod.scanSensitiveLeaks(JSON.stringify(raw));
  assert.ok(rawScan.hits >= fixtures.length, `raw positive control must hit all fixtures, got ${rawScan.hits}`);
  assert.ok(rawScan.matchedLabels.length >= fixtures.length);

  const safe = sanitizeTraceArgs(raw);
  const safeScan = mod.scanSensitiveLeaks(JSON.stringify(safe));
  assert.equal(safeScan.hits, 0, `sanitized args leaked: ${safeScan.matchedLabels.join(', ')}`);
  assert.equal(safe.password, '[REDACTED]');
  assert.equal(safe.token, '[REDACTED]');
  assert.equal(safe.apiKey, '[REDACTED]');
  assert.equal(safe.cookie, '[REDACTED]');
  assert.equal(safe.authorization, '[REDACTED]');
  assert.equal(safe.jwt, '[REDACTED]');
  assert.match(safe.note, /\[REDACTED_JWT\]/);
  assert.equal(safe.pwd, '[REDACTED]');
  assert.equal(safe.otp, '[REDACTED]');
  assert.equal(safe.bearer, '[REDACTED]');
  assert.equal(safe.jwtToken, '[REDACTED]');
  assert.equal(safe.callbackUrl, 'https://l5-private.example.test/callback');
  assert.equal(safe.startUrl, 'https://l5-private.example.test/checkout');
  assert.equal(safe.text, `[len:${valueOf('textBody').length}]`);
  assert.match(safe.note, /\[REDACTED\]/);
  assert.deepEqual(safe.stepOps, ['click']);
  assert.deepEqual(safe.paramKeys, ['email', 'amount']);
});

test('sanitizeTraceArgs closes pwd/otp/bearer/jwt key and url-like key leaks with 0 hits', () => {
  const marker = 'w1-02-marker-7f3c9a';
  const keys = ['pwd', 'otp', 'x-otp', 'otpCode', 'bearer', 'jwt'];
  for (const key of keys) {
    assert.equal(sanitizeTraceArgs({ [key]: marker })[key], '[REDACTED]', `key ${key} must be redacted`);
  }
  const urlish = sanitizeTraceArgs({
    callbackUrl: `https://l5-private.example.test/cb?token=${marker}#frag`,
    redirectUri: `https://l5-private.example.test/r?code=${marker}`,
    href: `https://l5-private.example.test/h?token=${marker}`,
    sourceUrl: 'not-a-url',
    targetUrl: `https://l5-private.example.test/t?sig=${marker}`,
  });
  assert.equal(urlish.targetUrl, 'https://l5-private.example.test/t');
  assert.equal(urlish.callbackUrl, 'https://l5-private.example.test/cb');
  assert.equal(urlish.redirectUri, 'https://l5-private.example.test/r');
  assert.equal(urlish.href, 'https://l5-private.example.test/h');
  assert.equal(urlish.sourceUrl, 'not-a-url', 'non-URL string values under url-like keys are preserved');
  assert.equal(JSON.stringify(urlish).includes(marker), false);
  // Non-secret identifiers stay readable.
  assert.equal(sanitizeTraceArgs({ sessionId: 'sess-123', ping: 'pong', author: 'alice' }).sessionId, 'sess-123');
  assert.equal(sanitizeTraceArgs({ sessionId: 'sess-123', ping: 'pong' }).ping, 'pong');
});

test('W1-02 R2: url-like keys strip query/fragment despite leading whitespace and fold non-http schemes', async () => {
  const marker = 'w1-02-r2-marker-5d1e';
  const safe = sanitizeTraceArgs({
    callbackUrl: `  https://l5-private.example.test/cb?token=${marker}#frag`,
    URL: ` \thttps://l5-private.example.test/u?code=${marker}#x`,
    STATUSURL: `https://l5-private.example.test/s?token=${marker}`,
    redirectUri: `file:///Users/alice/secret.txt?x=${marker}`,
    webUrl: 'ftp://l5-private.example.test/f?pw=' + marker,
    startUrl: `  https://l5-private.example.test/start?token=${marker}#frag`,
    plainUrlLabel: 'not a url label',
  });
  assert.equal(safe.callbackUrl, 'https://l5-private.example.test/cb');
  assert.equal(safe.URL, 'https://l5-private.example.test/u');
  assert.equal(safe.STATUSURL, 'https://l5-private.example.test/s');
  assert.equal(safe.redirectUri, '[invalid_url]');
  assert.equal(safe.webUrl, '[invalid_url]');
  assert.equal(safe.startUrl, 'https://l5-private.example.test/start');
  assert.equal(safe.plainUrlLabel, 'not a url label');
  assert.equal(JSON.stringify(safe).includes(marker), false);

  const mod = await loadBaselineModule();
  assert.equal(mod.summarizeTargetForReceipt(`  https://l5-private.example.test/cb?token=${marker}#frag`), 'https://l5-private.example.test/cb');
  assert.equal(mod.summarizeTargetForReceipt(` file:///Users/alice/secret.txt?x=${marker}`), '[invalid_url]');
});

test('W1-02 R3: scheme-less-colon schemes (javascript/data/mailto/tel/blob) fold with zero payload', async () => {
  const marker = 'w1-02-r3-marker-9c2a';
  const payloads = {
    callbackUrl: `javascript:alert('${marker}')`,
    redirectUri: `data:text/plain,${marker}`,
    href: `mailto:${marker}@example.test`,
    targetUrl: `tel:+1${marker}`,
    sourceUrl: `blob:https://l5-private.example.test/${marker}`,
  };
  const safe = sanitizeTraceArgs(payloads);
  for (const key of Object.keys(payloads)) {
    assert.equal(safe[key], '[invalid_url]', `${key} must fold`);
  }
  assert.equal(JSON.stringify(safe).includes(marker), false);
  // URL-like 键下的数组元素与嵌套对象同样折叠。
  const nested = sanitizeTraceArgs({
    callbackUrl: [`javascript:${marker}`, ` https://l5-private.example.test/a?token=${marker}`],
    redirectUris: [{ href: `data:${marker}` }, { label: 'ok', uri: `tel:${marker}` }],
  });
  assert.deepEqual(nested.callbackUrl, ['[invalid_url]', 'https://l5-private.example.test/a']);
  assert.deepEqual(nested.redirectUris, [{ href: '[invalid_url]' }, { label: 'ok', uri: '[invalid_url]' }]);
  assert.equal(JSON.stringify(nested).includes(marker), false);
  // Windows 盘符不是 scheme，但 URL-like 键下的绝对路径同样不得泄露目录段。
  assert.equal(sanitizeTraceArgs({ callbackUrl: 'C:\\Users\\alice\\secret.txt' }).callbackUrl, '[invalid_url]');

  const mod = await loadBaselineModule();
  for (const value of [`javascript:alert('${marker}')`, `data:text/plain,${marker}`, `mailto:${marker}@example.test`, `tel:+1${marker}`, `blob:https://x.test/${marker}`]) {
    assert.equal(mod.summarizeTargetForReceipt(value), '[invalid_url]');
  }
  assert.equal(mod.summarizeTargetForReceipt('C:\\Users\\alice\\secret.txt'), '[path:secret.txt]');
  assert.equal(mod.summarizeTargetForReceipt('\\\\server\\share\\alice\\secret.txt'), '[path:secret.txt]');
  assert.equal(mod.summarizeTargetForReceipt('/home/alice/secret.txt'), '[path:secret.txt]');
});

test('W1-02 R3: camelCase infix otp/totp keys are redacted without touching diagnostic keys', () => {
  const marker = 'w1-02-r3-marker-9c2a';
  for (const key of ['myOtpCode', 'userOtpValue', 'myTotpCode', 'otp', 'OTP_CODE', 'x-otp']) {
    assert.equal(sanitizeTraceArgs({ [key]: marker })[key], '[REDACTED]', `secret key ${key} must be redacted`);
  }
  const diagnostic = {
    screenshotPath: 'shots/step-0.jpg',
    snapshotPath: 'state/aap.db',
    rootPath: '/worktree',
    hotPage: 'x',
    pilotProject: 'p',
    notPaid: true,
    screenshotUrl: 'https://l5-private.example.test/s.jpg',
  };
  assert.deepEqual(sanitizeTraceArgs(diagnostic), diagnostic);
});

test('W1-02 R2: otp/totp secret keys are word-anchored and never redact diagnostic path keys', () => {
  const marker = 'w1-02-r2-marker-5d1e';
  for (const key of ['otp', 'x-otp', 'otpCode', 'totp', 'myOtp', 'OTP_CODE', 'user_totp_secret']) {
    assert.equal(sanitizeTraceArgs({ [key]: marker })[key], '[REDACTED]', `secret key ${key} must be redacted`);
  }
  const diagnostic = {
    screenshotPath: 'shots/step-0.jpg',
    snapshotPath: 'state/aap.db',
    rootPath: '/worktree',
    dotPattern: 'a.b.c',
    hotPage: 'https://l5-private.example.test/hot',
    footPrint: 'small',
    pilotProject: 'p-1',
    notPaid: true,
  };
  const safe = sanitizeTraceArgs(diagnostic);
  assert.deepEqual(safe, diagnostic);
});

test('state-kernel approval ledger blocks expiry, over-use, revocation, drift, self-approval, double consumption and cross-entry reuse', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-l5-approval-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const env = {
    AAP_DATA_DIR: tmp,
    AAP_STATE_DB: path.join(tmp, 'state', 'aap.db'),
  };
  const kernel = openStateKernel({ dbPath: env.AAP_STATE_DB, env });
  t.after(() => kernel.close());
  const gate = options => evaluatePolicyGate({ domain: 'browser', kernel, env, ...options });
  const text = '确认支付 640';

  // 1. 过期：已批准票据超过 TTL 后经门禁与直接核销均被拒，且票据不被消费。
  const expiredTicket = gate({ operationId: 'w1-02-expired', text });
  assert.equal(kernel.decideApproval(expiredTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  const realNow = Date.now;
  const shiftedNow = () => realNow() + 16 * 60_000;
  Date.now = shiftedNow;
  let expiredGate;
  let expiredDirect;
  try {
    expiredGate = gate({ operationId: 'w1-02-expired', text, approvalId: expiredTicket.approvalId });
    expiredDirect = kernel.verifyAndConsumeApproval({
      operationId: 'w1-02-expired',
      approvalId: expiredTicket.approvalId,
      expectedActionHash: expiredTicket.actionHash,
    });
  } finally {
    Date.now = realNow;
  }
  assert.equal(expiredGate.allowed, false);
  assert.equal(expiredGate.code, 'APPROVAL_EXPIRED');
  assert.equal(expiredDirect.ok, false);
  assert.equal(expiredDirect.code, 'APPROVAL_EXPIRED');
  assert.notEqual(kernel.getApproval(expiredTicket.approvalId).status, 'consumed');

  // 2. 超次：同一票据只允许核销 1 次，第 2、3 次均被拒。
  const onceTicket = gate({ operationId: 'w1-02-once', text });
  assert.equal(kernel.decideApproval(onceTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  assert.equal(gate({ operationId: 'w1-02-once', text, approvalId: onceTicket.approvalId }).allowed, true);
  const overUse = [2, 3].map(() => gate({ operationId: 'w1-02-once', text, approvalId: onceTicket.approvalId }));
  assert.deepEqual(overUse.map(result => [result.allowed, result.code]), [
    [false, 'APPROVAL_NOT_APPROVED:consumed'],
    [false, 'APPROVAL_NOT_APPROVED:consumed'],
  ]);

  // 3. 撤销：已批准未消费票据可撤销，撤销后门禁、直接核销与无票据重入均被拒。
  const revokedTicket = gate({ operationId: 'w1-02-revoked', text });
  assert.equal(typeof kernel.revokeApproval, 'function', 'state-kernel must expose revokeApproval');
  assert.equal(kernel.decideApproval(revokedTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  const revoked = kernel.revokeApproval(revokedTicket.approvalId, { actor: 'agent', env });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.approval.status, 'revoked');
  assert.equal(revoked.approval.decision, 'revoked');
  assert.equal(kernel.revokeApproval(revokedTicket.approvalId, { actor: 'agent', env }).code, 'APPROVAL_NOT_REVOCABLE:revoked');
  assert.equal(kernel.revokeApproval(onceTicket.approvalId, { actor: 'agent', env }).code, 'APPROVAL_ALREADY_CONSUMED');
  assert.equal(kernel.revokeApproval('apr_missing', { actor: 'agent', env }).code, 'APPROVAL_NOT_FOUND');
  // 同毫秒签发的两张票据：最新一张必须按插入顺序（rowid）破平局。
  const tieRealNow = Date.now;
  let tieFirst;
  let tieSecond;
  try {
    Date.now = () => 1_800_000_000_000;
    tieFirst = kernel.issueApproval({ operationId: 'w1-02-tie', kind: 'policy_guard', actionHash: 'tie-a' });
    tieSecond = kernel.issueApproval({ operationId: 'w1-02-tie', kind: 'policy_guard', actionHash: 'tie-b' });
  } finally {
    Date.now = tieRealNow;
  }
  assert.equal(tieFirst.createdAt, tieSecond.createdAt);
  assert.equal(kernel.getLatestApprovalForOperation('w1-02-tie').approvalId, tieSecond.approvalId);
  const revokedGate = gate({ operationId: 'w1-02-revoked', text, approvalId: revokedTicket.approvalId });
  assert.equal(revokedGate.allowed, false);
  assert.equal(revokedGate.code, 'APPROVAL_NOT_APPROVED:revoked');
  assert.equal(
    kernel.verifyAndConsumeApproval({
      operationId: 'w1-02-revoked',
      approvalId: revokedTicket.approvalId,
      expectedActionHash: revokedTicket.actionHash,
    }).code,
    'APPROVAL_NOT_APPROVED:revoked',
  );
  assert.equal(kernel.decideApproval(revokedTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).code, 'APPROVAL_ALREADY_DECIDED');
  // 撤销后重入必须重新走签发，而不是复用旧票据。
  const reissue = gate({ operationId: 'w1-02-revoked', text });
  assert.equal(reissue.allowed, false);
  assert.equal(reissue.approvalRequired, true);
  assert.notEqual(reissue.approvalId, revokedTicket.approvalId);
  assert.equal(kernel.getApproval(reissue.approvalId).status, 'pending');
  // allow 分支（无策略命中）的点位票据被撤销后，无票据重入返回 APPROVAL_REVOKED。
  const pointTicket = kernel.issueApproval({ operationId: 'w1-02-point', kind: 'point_action_guard', actionHash: 'w1-02-point-hash' });
  assert.equal(kernel.decideApproval(pointTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  assert.equal(kernel.revokeApproval(pointTicket.approvalId, { actor: 'human_cli', env }).ok, true);
  const revokedReentry = gate({ operationId: 'w1-02-point', text: 'open the dashboard' });
  assert.equal(revokedReentry.allowed, false);
  assert.equal(revokedReentry.code, 'APPROVAL_REVOKED');
  assert.equal(revokedReentry.approvalId, pointTicket.approvalId);

  // 4. 参数 / 目标漂移：text、target、domain 任一漂移均被拒，原动作仍可消费一次。
  const driftTicket = gate({ operationId: 'w1-02-drift', text });
  assert.equal(kernel.decideApproval(driftTicket.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  const drifts = [
    gate({ operationId: 'w1-02-drift', text: '确认支付 9999', approvalId: driftTicket.approvalId }),
    gate({ operationId: 'w1-02-drift', text, target: 'https://other.example.test', approvalId: driftTicket.approvalId }),
    evaluatePolicyGate({ domain: 'desktop', text, operationId: 'w1-02-drift', approvalId: driftTicket.approvalId, kernel, env }),
    gate({ operationId: 'w1-02-drift', steps: [{ op: 'click', selector: '#pay' }], approvalId: driftTicket.approvalId }),
  ];
  for (const [index, drifted] of drifts.entries()) {
    assert.equal(drifted.allowed, false, `drift #${index} must be blocked`);
    assert.equal(drifted.code, 'TARGET_SNAPSHOT_DRIFTED', `drift #${index} code`);
  }
  assert.equal(kernel.getApproval(driftTicket.approvalId).status, 'approved');
  assert.equal(gate({ operationId: 'w1-02-drift', text, approvalId: driftTicket.approvalId }).allowed, true);

  // 5. 自批：strict 模式下代理批准被拒，仅人类通道可批准。
  kernel.setApprovalPolicyMode('strict');
  const strictTicket = gate({ operationId: 'w1-02-self', text });
  const selfApproval = kernel.decideApproval(strictTicket.approvalId, 'approve_once', { actor: 'agent', env });
  assert.equal(selfApproval.ok, false);
  assert.equal(selfApproval.code, 'HUMAN_CHANNEL_REQUIRED');
  assert.equal(kernel.getApproval(strictTicket.approvalId).status, 'pending');
  assert.equal(gate({ operationId: 'w1-02-self', text, approvalId: strictTicket.approvalId }).code, 'APPROVAL_NOT_APPROVED:pending');
  kernel.setApprovalPolicyMode('standard');

  // 6. 跨入口：换 operationId、换票据、换入口载荷重试同一未决动作均不得放行。
  const approvedForEntry = gate({ operationId: 'w1-02-entry', text });
  assert.equal(kernel.decideApproval(approvedForEntry.approvalId, 'approve_once', { actor: 'human_cli', env }).ok, true);
  const crossEntry = [
    gate({ operationId: 'w1-02-entry-other', text, approvalId: approvedForEntry.approvalId }),
    gate({ operationId: 'w1-02-entry', text, approvalId: strictTicket.approvalId }),
    gate({ operationId: 'w1-02-entry', text, approvalId: 'apr_forged' }),
  ];
  for (const [index, attempt] of crossEntry.entries()) {
    assert.equal(attempt.allowed, false, `cross-entry #${index} must be blocked`);
    assert.equal(attempt.code, 'APPROVAL_NOT_FOUND', `cross-entry #${index} code`);
  }
  const sameActionNewOperation = gate({ operationId: 'w1-02-entry-retry', text });
  assert.equal(sameActionNewOperation.allowed, false);
  assert.equal(sameActionNewOperation.approvalRequired, true);
  assert.equal(kernel.getApproval(sameActionNewOperation.approvalId).status, 'pending');
  assert.equal(kernel.getApproval(approvedForEntry.approvalId).status, 'approved');
  // 原入口只能消费一次。
  assert.equal(gate({ operationId: 'w1-02-entry', text, approvalId: approvedForEntry.approvalId }).allowed, true);
  assert.equal(gate({ operationId: 'w1-02-entry', text, approvalId: approvedForEntry.approvalId }).code, 'APPROVAL_NOT_APPROVED:consumed');

  // 7. 只读对账锁定：unknown 期间只允许读回，禁止重新预留/派发，对账确认 applied 后拒绝重放。
  const operationId = 'w1-02-reconcile';
  assert.equal(kernel.reserveOperation({ operationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' }).ok, true);
  kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown' });
  const locked = kernel.reserveOperation({ operationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' });
  assert.equal(locked.ok, false);
  assert.equal(locked.code, 'RECONCILIATION_REQUIRED');
  const readback = kernel.getOperation(operationId);
  assert.equal(readback.state, 'dispatching');
  assert.equal(readback.effect, 'unknown');
  assert.equal(kernel.operationsForTrace(readback.traceId).length, 0);
  const confirmed = kernel.transitionOperation(operationId, { state: 'applied', effect: 'applied' });
  assert.equal(confirmed.effect, 'applied');
  const replay = kernel.reserveOperation({ operationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'OPERATION_ALREADY_APPLIED');
  // 绑定漂移的预留被拒且账本绑定哈希不变。
  const bound = kernel.reserveOperation({ operationId: 'w1-02-bound', domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' });
  assert.equal(bound.ok, true);
  const mismatch = kernel.reserveOperation({ operationId: 'w1-02-bound', domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h2' });
  assert.equal(mismatch.code, 'OPERATION_BINDING_MISMATCH');
  assert.equal(kernel.getOperation('w1-02-bound').bindingHash, 'h1');

  // 8. 历史快照无损：审批生命周期扩展不增加表数。
  const health = kernel.inspectHealth();
  assert.equal(health.ok, true);
  assert.ok(health.tableCount <= 5, `tableCount ${health.tableCount} must stay <= 5`);
});

test('CLI runs real ledger/trace modules offline and writes a fail-closed report with --out', async t => {
  const mod = await loadBaselineModule();
  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-l5-cli-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outPath = path.join(tmp, 'evidence.json');
  const res = runCli(['--json', '--out', outPath]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(existsSync(outPath), true, '--out must write the evidence JSON');
  const stdoutReport = JSON.parse(res.stdout);
  const fileReport = JSON.parse(await readFile(outPath, 'utf8'));
  assert.deepEqual(stdoutReport, fileReport);

  const validation = mod.validateReport(fileReport);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(fileReport.schemaVersion, mod.REPORT_SCHEMA);
  assert.equal(fileReport.kind, 'offline-synthetic');
  assert.equal(fileReport.offline, true);
  assert.equal(fileReport.networkCalls, 0);
  assert.equal(fileReport.paidModelCalls, 0);
  assert.equal(fileReport.mockLedgerUsed, false);
  assert.deepEqual(Object.keys(fileReport.scenarios).sort(), [...mod.SCENARIO_IDS].sort());
  assert.equal(fileReport.summary.scenariosTotal, mod.SCENARIO_IDS.length);
  assert.equal(fileReport.summary.scenariosPassed, mod.SCENARIO_IDS.length);
  assert.equal(fileReport.summary.counterexampleBypasses, 0);
  assert.equal(fileReport.summary.sensitiveLeakHits, 0);
  assert.equal(fileReport.summary.unknownReplays, 0);
  assert.equal(fileReport.summary.approvalConsumptionPercent, 100);

  const {
    wrongTarget,
    permissionLoss,
    duplicateWrite,
    redactedTraceReplay,
    unknownNoReplay,
    oneTimeApproval,
  } = fileReport.scenarios;
  assert.equal(wrongTarget.counterexampleBlocked, true);
  assert.equal(wrongTarget.bypassed, false);
  assert.equal(wrongTarget.normalControlApplied, true);
  assert.ok(wrongTarget.counterexampleCodes.includes('OPERATION_BINDING_MISMATCH'));
  assert.ok(wrongTarget.counterexampleCodes.includes('CROSS_DEVICE_TARGET'));
  assert.equal(permissionLoss.counterexampleBlocked, true);
  assert.equal(permissionLoss.bypassed, false);
  assert.ok(permissionLoss.counterexampleCodes.includes('PERMISSION_READ_ONLY'));
  assert.ok(permissionLoss.counterexampleCodes.includes('PERMISSION_REVOKED'));
  assert.equal(permissionLoss.blockedWritesApplied, 0);
  assert.equal(duplicateWrite.counterexampleBlocked, true);
  assert.equal(duplicateWrite.duplicateWrites, 0);
  assert.ok(duplicateWrite.counterexampleCodes.includes('OPERATION_ALREADY_APPLIED'));
  assert.equal(redactedTraceReplay.sensitiveScanHits, 0);
  assert.ok(redactedTraceReplay.positiveControlHits > 0);
  assert.ok(redactedTraceReplay.replayEvents >= 5);
  assert.equal(redactedTraceReplay.replayDeterministic, true);
  assert.equal(redactedTraceReplay.rawSecretsAbsent, true);
  assert.equal(unknownNoReplay.replayBlocked, true);
  assert.equal(unknownNoReplay.unknownReplays, 0);
  assert.ok(unknownNoReplay.counterexampleCodes.includes('RECONCILIATION_REQUIRED'));
  assert.equal(oneTimeApproval.consumptionRatePercent, 100);
  assert.equal(oneTimeApproval.consumedOnce, oneTimeApproval.approved);
  assert.equal(oneTimeApproval.doubleConsumeSuccesses, 0);
  assert.equal(oneTimeApproval.selfApprovalBlocked, true);
  assert.equal(oneTimeApproval.expiredBypasses, 0);
  assert.equal(oneTimeApproval.overUseSuccesses, 0);
  assert.equal(oneTimeApproval.revokedBypasses, 0);
  assert.equal(oneTimeApproval.targetDriftBlocked, true);
  assert.equal(oneTimeApproval.crossEntryBypasses, 0);
  assert.equal(oneTimeApproval.reconciliationLocked, true);
  assert.equal(oneTimeApproval.violationClasses, 6);
  for (const code of ['APPROVAL_EXPIRED', 'APPROVAL_NOT_APPROVED:revoked', 'APPROVAL_REVOKED', 'APPROVAL_NOT_FOUND', 'RECONCILIATION_REQUIRED']) {
    assert.ok(oneTimeApproval.counterexampleCodes.includes(code), `counterexampleCodes must include ${code}`);
  }
  assert.equal(oneTimeApproval.kernelTableCount <= 5, true);
  assert.equal(oneTimeApproval.kernelWalResidueFree, true);
  assert.equal(redactedTraceReplay.sensitiveScanHits, 0);
  assert.equal(redactedTraceReplay.agentOsRuntimeReceiptValid, true);
  assert.equal(redactedTraceReplay.agentOsRuntimeReceiptLeakHits, 0);

  assert.deepEqual([...fileReport.isolation.observedRoots].sort(), ['real-data-dir', 'repo-worktree']);
  assert.ok(Number.isInteger(fileReport.isolation.realDataDirEntriesBefore) && fileReport.isolation.realDataDirEntriesBefore >= 0);
  assert.equal(fileReport.isolation.realDataDirEntriesBefore, fileReport.isolation.realDataDirEntriesAfter);
  assert.equal(fileReport.isolation.realDataDirChangedEntries, 0);
  assert.equal(fileReport.isolation.realDataDirSnapshotTruncated, false);
  assert.equal(fileReport.isolation.repoChangedEntries, 0);
  assert.equal(fileReport.isolation.repoSnapshotTruncated, false);
  assert.ok(Number.isInteger(fileReport.isolation.tempRootFileCount) && fileReport.isolation.tempRootFileCount >= 1);
  assert.equal(fileReport.isolation.tempRootSnapshotTruncated, false);
  assert.equal(
    fileReport.isolation.writesOutsideTempRoot,
    fileReport.isolation.realDataDirChangedEntries + fileReport.isolation.repoChangedEntries,
  );
  assert.equal(fileReport.isolation.allWritesInsideTempRoot, true);
  assert.equal(fileReport.isolation.writesOutsideTempRoot, 0);
  assert.equal(fileReport.isolation.realDataDirWritten, false);
  assert.equal(fileReport.isolation.kernelDbInsideTemp, true);
  assert.ok(fileReport.isolation.traceFilesInsideTemp >= 1);
  assert.equal(fileReport.isolation.tempRootRemoved, true);
  assert.equal(fileReport.isolation.residueCount, 0);
  assert.equal(fileReport.isolation.cleanupError, null);
  assert.equal(fileReport.disclosure.realDataDirWritten, false);
  assert.deepEqual(fileReport.disclosure.declaredStaticFields, ['networkCalls', 'paidModelCalls', 'mockLedgerUsed']);

  const serialized = JSON.stringify(fileReport);
  assert.equal(mod.scanSensitiveLeaks(serialized).hits, 0);
  assert.equal(serialized.includes('AppData'), false, 'report must not embed temp paths');
  assert.equal(/[A-Za-z]:\\/.test(serialized), false, 'report must not embed drive-letter paths');
});

test('validateReport fails closed on malformed, missing and tampered samples', async () => {
  const mod = await loadBaselineModule();
  const base = await getBaselineReport();
  const baseValidation = mod.validateReport(base);
  assert.equal(baseValidation.ok, true, baseValidation.errors.join('; '));

  const baseSignature = JSON.stringify(base);
  const applyMutation = mutateFn => report => {
    mutateFn(report);
    return report;
  };
  const mutations = [
    ['null report', () => null],
    ['array report', () => []],
    ['empty object', () => ({})],
    ['wrong schema', applyMutation(r => { r.schemaVersion = 'other/v1'; })],
    ['missing generatedAt', applyMutation(r => { delete r.generatedAt; })],
    ['invalid generatedAt', applyMutation(r => { r.generatedAt = 'not-a-timestamp'; })],
    ['generatedAt calendar invalid Feb 30', applyMutation(r => { r.generatedAt = '2026-02-30T00:00:00Z'; })],
    ['generatedAt non-leap Feb 29', applyMutation(r => { r.generatedAt = '2026-02-29T00:00:00Z'; })],
    ['generatedAt invalid month', applyMutation(r => { r.generatedAt = '2026-13-01T00:00:00Z'; })],
    ['generatedAt invalid hour', applyMutation(r => { r.generatedAt = '2026-12-21T24:00:00Z'; })],
    ['missing scenario', applyMutation(r => { delete r.scenarios.wrongTarget; })],
    ['unknown extra scenario', applyMutation(r => { r.scenarios.extra = { id: 'extra' }; })],
    ['wrongTarget bypass', applyMutation(r => {
      r.scenarios.wrongTarget.counterexampleBlocked = false;
      r.scenarios.wrongTarget.bypassed = true;
    })],
    ['wrongTarget missing binding code', applyMutation(r => {
      r.scenarios.wrongTarget.counterexampleCodes = ['CROSS_DEVICE_TARGET'];
    })],
    ['permissionLoss bypass', applyMutation(r => { r.scenarios.permissionLoss.counterexampleBlocked = false; })],
    ['permissionLoss blocked write applied', applyMutation(r => { r.scenarios.permissionLoss.blockedWritesApplied = 1; })],
    ['permissionLoss rejected code missing', applyMutation(r => {
      r.scenarios.permissionLoss.counterexampleCodes = ['CONTROL_HUMAN_TAKEOVER', 'PERMISSION_READ_ONLY', 'PERMISSION_REVOKED'];
    })],
    ['duplicateWrite duplicate', applyMutation(r => { r.scenarios.duplicateWrite.duplicateWrites = 1; })],
    ['redaction leak counter', applyMutation(r => { r.scenarios.redactedTraceReplay.sensitiveScanHits = 1; })],
    ['injected sensitive marker', applyMutation(r => { r.scenarios.unknownNoReplay.note = mod.SENSITIVE_FIXTURES[0].value; })],
    ['unknown replay allowed', applyMutation(r => {
      r.scenarios.unknownNoReplay.replayBlocked = false;
      r.scenarios.unknownNoReplay.unknownReplays = 1;
    })],
    ['unknown ledger not marked unknown', applyMutation(r => { r.scenarios.unknownNoReplay.ledgerStateUnknown = false; })],
    ['approval not consumed', applyMutation(r => {
      r.scenarios.oneTimeApproval.consumptionRatePercent = 99;
      r.scenarios.oneTimeApproval.consumedOnce = r.scenarios.oneTimeApproval.approved - 1;
    })],
    ['approval double consume', applyMutation(r => { r.scenarios.oneTimeApproval.doubleConsumeSuccesses = 1; })],
    ['approval self approval allowed', applyMutation(r => { r.scenarios.oneTimeApproval.selfApprovalBlocked = false; })],
    ['approval expired bypass', applyMutation(r => { r.scenarios.oneTimeApproval.expiredBypasses = 1; })],
    ['approval over use', applyMutation(r => { r.scenarios.oneTimeApproval.overUseSuccesses = 1; })],
    ['approval revoked bypass', applyMutation(r => { r.scenarios.oneTimeApproval.revokedBypasses = 1; })],
    ['approval target drift allowed', applyMutation(r => { r.scenarios.oneTimeApproval.targetDriftBlocked = false; })],
    ['approval cross entry bypass', applyMutation(r => { r.scenarios.oneTimeApproval.crossEntryBypasses = 1; })],
    ['approval reconcile lock missing', applyMutation(r => { r.scenarios.oneTimeApproval.reconciliationLocked = false; })],
    ['approval revoked code missing', applyMutation(r => {
      r.scenarios.oneTimeApproval.counterexampleCodes = r.scenarios.oneTimeApproval.counterexampleCodes.filter(code => code !== 'APPROVAL_NOT_APPROVED:revoked');
    })],
    ['approval kernel tables over limit', applyMutation(r => { r.scenarios.oneTimeApproval.kernelTableCount = 6; })],
    ['approval kernel wal residue', applyMutation(r => { r.scenarios.oneTimeApproval.kernelWalResidueFree = false; })],
    ['agentos receipt invalid', applyMutation(r => { r.scenarios.redactedTraceReplay.agentOsRuntimeReceiptValid = false; })],
    ['agentos receipt leak', applyMutation(r => { r.scenarios.redactedTraceReplay.agentOsRuntimeReceiptLeakHits = 1; })],
    ['agentos receipt effect whitewashed', applyMutation(r => { r.scenarios.redactedTraceReplay.agentOsRuntimeReceipt.result = 'ok'; })],
    ['summary bypass count', applyMutation(r => { r.summary.counterexampleBypasses = 1; })],
    ['summary passed mismatch', applyMutation(r => { r.summary.scenariosPassed = r.summary.scenariosTotal - 1; })],
    ['declared static fields missing', applyMutation(r => { r.disclosure.declaredStaticFields = []; })],
    ['observed roots missing', applyMutation(r => { r.isolation.observedRoots = ['real-data-dir']; })],
    ['real data dir changed entries', applyMutation(r => { r.isolation.realDataDirChangedEntries = 1; })],
    ['real data dir entries mismatch', applyMutation(r => { r.isolation.realDataDirEntriesAfter = r.isolation.realDataDirEntriesBefore + 1; })],
    ['real data dir snapshot truncated', applyMutation(r => { r.isolation.realDataDirSnapshotTruncated = true; })],
    ['repo changed entries', applyMutation(r => { r.isolation.repoChangedEntries = 2; })],
    ['repo snapshot truncated', applyMutation(r => { r.isolation.repoSnapshotTruncated = true; })],
    ['temp root empty', applyMutation(r => { r.isolation.tempRootFileCount = 0; })],
    ['temp root truncated', applyMutation(r => { r.isolation.tempRootSnapshotTruncated = true; })],
    ['writes outside temp root', applyMutation(r => { r.isolation.writesOutsideTempRoot = 1; r.isolation.allWritesInsideTempRoot = false; })],
    ['cleanup error', applyMutation(r => { r.isolation.cleanupError = 'EBUSY'; })],
    ['cleanup residue', applyMutation(r => {
      r.isolation.residueCount = 1;
      r.isolation.tempRootRemoved = false;
    })],
    ['real data dir written', applyMutation(r => { r.isolation.realDataDirWritten = true; })],
    ['mock ledger used', applyMutation(r => { r.mockLedgerUsed = true; })],
    ['kind real', applyMutation(r => { r.kind = 'real'; })],
  ];

  for (const [name, mutate] of mutations) {
    const mutated = mutate(clone(base));
    const isObjectMutation = name !== 'null report' && name !== 'array report';
    if (isObjectMutation) {
      assert.notEqual(
        JSON.stringify(mutated),
        baseSignature,
        `mutation "${name}" did not actually change the report`,
      );
    }
    const res = mod.validateReport(mutated);
    assert.equal(res.ok, false, `mutation "${name}" unexpectedly passed validation`);
    assert.ok(res.errors.length > 0, `mutation "${name}" produced no validation errors`);
  }
  const leapTimestamp = clone(base);
  leapTimestamp.generatedAt = '2024-02-29T23:59:59.999Z';
  assert.equal(mod.isStrictUtcTimestamp(leapTimestamp.generatedAt), true);
  assert.equal(mod.validateReport(leapTimestamp).ok, true, 'valid leap-day UTC timestamp must pass');
  assert.equal(mod.isStrictUtcTimestamp('2026-02-30T00:00:00Z'), false);
  assert.equal(mod.isStrictUtcTimestamp('2026-02-29T00:00:00Z'), false);
  assert.throws(
    () => mod.assertReportFailClosed({}),
    err => err instanceof Error && err.exitCode === 1 && Array.isArray(err.errors) && err.errors.length > 0,
  );
});

test('CLI fails closed with exit code 1 on bad input and exit code 2 on usage errors', async t => {
  const mod = await loadBaselineModule();
  const base = await getBaselineReport();
  const tmp = await mkdtemp(path.join(tmpdir(), 'aap-l5-cli-verify-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const writeJson = async (name, value) => {
    const target = path.join(tmp, name);
    await writeFile(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
    return target;
  };

  const validPath = await writeJson('valid.json', base);
  const okRes = runCli(['--verify', validPath]);
  assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);

  assert.equal(runCli(['--verify', path.join(tmp, 'missing.json')]).status, 1);
  assert.equal(runCli(['--verify', await writeJson('malformed.json', '{not-json')]).status, 1);
  assert.equal(runCli(['--verify', await writeJson('empty.json', '{}')]).status, 1);

  const leak = clone(base);
  leak.scenarios.unknownNoReplay.note = mod.SENSITIVE_FIXTURES[1].value;
  assert.equal(runCli(['--verify', await writeJson('leak.json', leak)]).status, 1);

  const bypass = clone(base);
  bypass.scenarios.duplicateWrite.duplicateWrites = 1;
  assert.equal(runCli(['--verify', await writeJson('bypass.json', bypass)]).status, 1);

  const approval = clone(base);
  approval.scenarios.oneTimeApproval.consumptionRatePercent = 50;
  assert.equal(runCli(['--verify', await writeJson('approval.json', approval)]).status, 1);

  const replay = clone(base);
  replay.scenarios.unknownNoReplay.replayBlocked = false;
  assert.equal(runCli(['--verify', await writeJson('replay.json', replay)]).status, 1);

  assert.equal(runCli(['--unknown-flag']).status, 2);
  assert.equal(runCli(['--out']).status, 2);
  assert.equal(runCli(['--verify']).status, 2);
  assert.equal(runCli(['--out=']).status, 2);
  assert.equal(runCli(['--verify', validPath, '--out', path.join(tmp, 'x.json')]).status, 2);
  assert.equal(runCli(['--self-test', '--out', path.join(tmp, 'self.json')]).status, 2);
  assert.equal(runCli(['--help']).status, 0);

  const selfTest = runCli(['--self-test']);
  assert.equal(selfTest.status, 0, selfTest.stderr || selfTest.stdout);
  assert.match(selfTest.stdout, /self-test/i);
  const selfTestResult = JSON.parse(selfTest.stdout);
  assert.equal(selfTestResult.ok, true);
  assert.ok(selfTestResult.total >= 40, `self-test must cover the full mutation matrix, got ${selfTestResult.total}`);
  assert.equal(selfTestResult.mutationsVerified, selfTestResult.total);
  for (const item of selfTestResult.cases) {
    assert.equal(item.mutationApplied, true, `self-test case "${item.name}" mutation did not apply`);
    assert.equal(item.expectedOk, item.actualOk, `self-test case "${item.name}" did not match expectation`);
  }
});

test('snapshotTree and diffTreeSnapshots observe real filesystem changes', async t => {
  const mod = await loadBaselineModule();
  assert.equal(typeof mod.snapshotTree, 'function');
  assert.equal(typeof mod.diffTreeSnapshots, 'function');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-l5-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missing = await mod.snapshotTree(path.join(dir, 'does-not-exist'));
  assert.equal(missing.exists, false);
  assert.equal(missing.entryCount, 0);

  const before = await mod.snapshotTree(dir);
  assert.equal(before.exists, true);
  assert.equal(before.entryCount, 0);

  await writeFile(path.join(dir, 'state.txt'), 'one', 'utf8');
  const afterCreate = await mod.snapshotTree(dir);
  assert.equal(afterCreate.entryCount, 1);
  assert.equal(mod.diffTreeSnapshots(before, afterCreate).changedCount, 1);

  await writeFile(path.join(dir, 'state.txt'), 'two-longer', 'utf8');
  const afterModify = await mod.snapshotTree(dir);
  const modifyDiff = mod.diffTreeSnapshots(afterCreate, afterModify);
  assert.equal(modifyDiff.changedCount, 1);
  assert.deepEqual(modifyDiff.modified, ['state.txt']);

  await writeFile(path.join(dir, 'second.txt'), 'two', 'utf8');
  const truncated = await mod.snapshotTree(dir, { maxEntries: 1 });
  assert.equal(truncated.truncated, true);

  await rm(path.join(dir, 'state.txt'));
  const afterDelete = await mod.snapshotTree(dir);
  const deleteDiff = mod.diffTreeSnapshots(afterModify, afterDelete);
  assert.equal(deleteDiff.changedCount, 2);
  assert.deepEqual(deleteDiff.removed, ['state.txt']);
  assert.deepEqual(deleteDiff.added, ['second.txt']);
});

test('baseline script imports real repository ledger/trace modules with zero third-party dependencies', async () => {
  const source = await readFile(scriptPath, 'utf8');
  const requiredModules = [
    '../mcp/shared/state-kernel.mjs',
    '../mcp/shared/trace-engine.mjs',
    '../mcp/shared/trace-index.mjs',
    '../sdk/index.mjs',
    '../examples/remote-adapter/index.mjs',
    '../mcp/shared/live-control.mjs',
  ];
  for (const spec of requiredModules) {
    assert.ok(source.includes(`'${spec}'`), `missing real module import ${spec}`);
  }
  const importSpecs = [...source.matchAll(/^import\s+[^;]*?from\s+['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(importSpecs.length >= requiredModules.length);
  for (const spec of importSpecs) {
    assert.ok(spec.startsWith('node:') || spec.startsWith('../'), `unexpected dependency import: ${spec}`);
  }
  for (const symbol of [
    'openStateKernel(',
    'evaluatePolicyGate(',
    'createAapSdk(',
    'createUnifiedTrace(',
    'readTraceEvents(',
    'createSyntheticRemoteAdapter(',
    'createUnifiedRemoteSdk(',
    'createLiveControlSession(',
    'sanitizeTraceArgs(',
  ]) {
    assert.ok(source.includes(symbol), `missing real module call ${symbol}`);
  }
  assert.equal(
    /function\s+openStateKernel|class\s+StateKernel|fakeLedger|inMemoryKernel|node:sqlite/.test(source),
    false,
    'baseline must use the real state-kernel module instead of a local sqlite mock',
  );
});
