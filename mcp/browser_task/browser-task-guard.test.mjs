import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPointActionGuard,
  extractElementPointLabel,
  guardBrowserTools,
  isPointGuardEligibleAction,
} from './browser-task-guard.mjs';

function harness({ name = 'screenshot', response }) {
  const recorded = [];
  const trace = { record: async (event, entry) => recorded.push({ event, ...entry }) };
  const ledger = { set: async () => {} };
  const guard = guardBrowserTools(trace, ledger, undefined, new AbortController().signal, undefined, {});
  return { recorded, guard, result: guard.callTool(name, {}, async () => response) };
}

const failureText = text => ({ isError: true, content: [{ type: 'text', text }] });

test('a detached task tab is classified as a terminal infrastructure failure', async () => {
  const h = harness({ response: failureText('-32000 The task tab is no longer connected. (tab_removed)') });
  await h.result;
  const error = h.guard.lastError();
  assert.equal(error.code, 'TASK_TAB_DETACHED');
  assert.equal(error.stage, 'browser');
  assert.equal(error.recovery.mode, 'agent');
  assert.match(error.recovery.action, /Stop retrying/);
  assert.match(error.recovery.action, /new browser_task call/);
  const traceEntry = h.recorded.find(entry => entry.event === 'tool_result');
  assert.equal(traceEntry?.ok, false);
  assert.equal(traceEntry?.error, 'TASK_TAB_DETACHED');
});

test('an unresponsive extension tells the caller to retry once, not to loop', async () => {
  const h = harness({ response: failureText('-32000 The Stagehand extension did not respond.') });
  await h.result;
  const error = h.guard.lastError();
  assert.equal(error.code, 'EXTENSION_UNRESPONSIVE');
  assert.match(error.recovery.action, /once/);
  assert.match(error.recovery.action, /lighter view/);
});

test('snapshot staleness keeps its own target classification and is unaffected', async () => {
  const h = harness({
    name: 'run',
    response: failureText('StagehandFacadeInputError: TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot is missing or stale.'),
  });
  await h.result;
  const error = h.guard.lastError();
  assert.equal(error.code, 'TARGET_IDENTITY_CHANGED');
  assert.match(error.recovery.action, /fresh snapshot/);
});

test('a recreated tab tells the caller to re-snapshot instead of reopening the task', async () => {
  const h = harness({
    response: failureText('-32000 The task tab was recreated after it was detached; the previous page document is gone.'),
  });
  await h.result;
  const error = h.guard.lastError();
  assert.equal(error.code, 'TASK_TAB_RECREATED');
  assert.match(error.recovery.action, /new snapshot/);
  assert.match(error.recovery.action, /do not reopen/);
});

test('infrastructure phrasing inside an unrelated message is not misclassified', async () => {
  const h = harness({
    name: 'run',
    response: failureText('The page reported: your extension did not respond in time, but the action was applied.'),
  });
  await h.result;
  const error = h.guard.lastError();
  assert.equal(error.code, 'BROWSER_TOOL_FAILED');
});

test('a paired link export is blocked before dispatch in readonly mode', async () => {
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} },
    undefined, new AbortController().signal, undefined, { readOnlyMode: true });
  const result = await guard.callTool('run', { download: '0-7' }, async () => {
    assert.fail('readonly export handler was dispatched');
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /READ_ONLY_MODE/);
  assert.equal(guard.dispatched(), false);
});

test('a blocked paired download redirect retains its reason after diagnostics', async () => {
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} },
    undefined, new AbortController().signal, undefined, {});
  await guard.callTool('run', { download: '0-7' }, async () => failureText(
    'DOWNLOAD_REDIRECT_BLOCKED: The download link redirected. Its destination was not requested.'));
  await guard.callTool('diagnostics', {}, async () => ({ content: [] }));
  assert.equal(guard.lastError()?.code, 'DOWNLOAD_REDIRECT_BLOCKED');
  assert.equal(guard.lastError()?.effect, 'unknown');
});

test('deterministic batch records prior dispatch and blocks a new write after an uncertain step', async () => {
  const states = [];
  const signal = new AbortController().signal;
  const guard = guardBrowserTools({ record: async () => {} }, { set: async state => states.push(state) }, undefined, signal);
  const steps = [{ op: 'fill', selector: '#name', value: 'example' }, { op: 'read', selector: '#result', text: 'Saved' }];
  const result = await guard.callTool('batch', { steps }, async () => ({
    ...failureText('Batch stopped after filling the input.'),
    structuredContent: { effect: 'unknown', completedSteps: 1 },
  }));
  assert.equal(result.isError, true);
  assert.deepEqual(states, ['dispatching']);
  assert.equal(guard.uncertain(), true);
  await guard.callTool('snapshot', {}, async () => ({ content: [] }));
  const blocked = await guard.callTool('batch', { steps }, async () => assert.fail('repeated side effect'));
  assert.equal(blocked.isError, true);
});

test('batch is rejected before dispatch for protected operations and readonly tasks', async () => {
  const steps = [{ op: 'click', selector: '#save' }];
  for (const [operation, readOnlyMode] of [[{ id: 'save' }, false], [undefined, true]]) {
    const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} },
      operation, new AbortController().signal, undefined, { readOnlyMode });
    const result = await guard.callTool('batch', { steps }, async () => assert.fail('forbidden batch dispatched'));
    assert.equal(result.isError, true);
    assert.equal(guard.dispatched(), false);
  }
});

test('a confirmed partial batch with fresh evidence allows a new verified step', async () => {
  const signal = new AbortController().signal;
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, signal);
  await guard.callTool('batch', { steps: [{ op: 'click', selector: '#open' }, { op: 'read', selector: '#receipt' }] },
    async () => ({ ...failureText('Fresh page evidence'), structuredContent: { completedSteps: 1, effect: 'unknown', dispatchUncertain: false } }));
  assert.equal(guard.dispatched(), true);
  assert.equal(guard.uncertain(), false);
  const continued = await guard.callTool('batch', { steps: [{ op: 'fill', selector: '#email', value: 'qa@example.test' }] },
    async () => ({ content: [{ type: 'text', text: 'Filled' }] }));
  assert.equal(continued.isError, undefined);
});

test('batch failure records specific BATCH_* code and step counts in tool_result trace', async () => {
  const events = [];
  const signal = new AbortController().signal;
  const guard = guardBrowserTools(
    { record: async (event, data) => events.push({ event, data }) },
    { set: async () => {} },
    undefined,
    signal,
  );
  const steps = [{ op: 'click', selector: '.item' }, { op: 'read', selector: '#status' }];
  await guard.callTool('batch', { steps }, async () => ({
    ...failureText(JSON.stringify({
      error: 'BATCH_TARGET_AMBIGUOUS: More than one element matches the CSS selector.',
      completedSteps: 1,
      failedStep: 2,
      effect: 'not_dispatched',
    })),
    structuredContent: { completedSteps: 1, failedStep: 2, effect: 'not_dispatched' },
  }));
  const toolResult = events.find(e => e.event === 'tool_result');
  assert.ok(toolResult);
  assert.equal(toolResult.data.error, 'BATCH_TARGET_AMBIGUOUS');
  assert.equal(toolResult.data.completedSteps, 1);
  assert.equal(toolResult.data.failedStep, 2);
});

test('non-protected task clears 0-dispatched target error after subsequent successful observation', async () => {
  const signal = new AbortController().signal;
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, signal);
  await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => failureText(
    'TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot is missing or stale.'));
  assert.equal(guard.lastError()?.stage, 'target');
  assert.equal(guard.lastError()?.effect, 'not_dispatched');
  await guard.callTool('query', { selector: '#status' }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  assert.equal(guard.lastError(), undefined);
});

test('non-protected task clears target error after prior write once subsequent run(url/wait) succeeds', async () => {
  const signal = new AbortController().signal;
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, signal);
  await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  await guard.callTool('run', { follow: '0-9' }, async () => failureText(
    'TARGET_IDENTITY_CHANGED (0 actions dispatched): That ID is not a current authorized page link.'));
  assert.equal(guard.lastError()?.stage, 'target');
  assert.equal(guard.lastTargetRejectedZeroActions(), true);
  await guard.callTool('run', { url: 'https://example.test/details' }, async () => ({ content: [{ type: 'text', text: 'Navigated' }] }));
  assert.equal(guard.lastError(), undefined);
  assert.equal(guard.lastTargetRejectedZeroActions(), false);
});

test('lastTargetRejectedZeroActions is false when >=1 action was dispatched before target mismatch', async () => {
  const signal = new AbortController().signal;
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, signal);
  await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }, { op: 'click', id: '0-2' }] }, async () => failureText(
    'TARGET_IDENTITY_CHANGED (1 actions dispatched): Snapshot ID "0-2" no longer matches its business target.'));
  assert.equal(guard.lastError()?.stage, 'target');
  assert.equal(guard.lastTargetRejectedZeroActions(), false);
});

test('DOM point action guard enforces exact point grants, single-use quota, and blocks scope drift', () => {
  const label = extractElementPointLabel({
    text: '确认支付 ¥199',
    attributes: [['aria-label', 'Pay Now'], ['data-testid', 'pay-btn']],
    record: { text: '无关整行文案 永久删除' },
  });
  assert.match(label, /确认支付/);
  assert.doesNotMatch(label, /永久删除/, 'must inspect only the target element, not surrounding row text');
  assert.equal(isPointGuardEligibleAction({ op: 'click', id: '0-1' }), true);
  assert.equal(isPointGuardEligibleAction({ op: 'scroll', deltaY: 300 }), false);
  assert.equal(isPointGuardEligibleAction({ op: 'press', id: '0-1', key: 'Enter' }), true);
  assert.equal(isPointGuardEligibleAction({ op: 'press', id: '0-1', key: 'Escape' }), false);

  const rules = [
    { ruleId: 'builtin:payment-guard', matchPattern: '确认支付|pay now', action: 'require_approval', riskLevel: 'high', enabled: true },
    { ruleId: 'builtin:destructive-delete-guard', matchPattern: '永久删除|delete permanently', action: 'require_human_approval', riskLevel: 'critical', enabled: true },
    { ruleId: 'custom:deny-wire', matchPattern: '电汇转账', action: 'deny', riskLevel: 'critical', enabled: true },
  ];

  // 1. 未授权：普通按钮直接放行，高危按钮拦截并给出精确点位，deny 规则直接拒止
  const unauthGuard = createPointActionGuard({ policyRules: rules });
  assert.equal(unauthGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#details', label: '查看详情' }).decision, 'allow');
  const blockedPay = unauthGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#pay-btn', label: '确认支付 ¥199' });
  assert.equal(blockedPay.decision, 'require_approval');
  assert.equal(blockedPay.point.selector, '#pay-btn');
  assert.equal(blockedPay.point.origin, 'https://shop.test');
  assert.equal(unauthGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/wire', selector: '#wire', label: '电汇转账' }).decision, 'deny');

  // 2. 授权精确点位（限 1 次）：同点位第 1 次放行，第 2 次超次拦停；换按钮/换页/点删除均拦截（绝不扩权）
  const scopedGuard = createPointActionGuard({
    policyRules: rules,
    grantScope: {
      allowedActions: [{
        op: 'click',
        origin: 'https://shop.test',
        pathname: '/checkout',
        selector: '#pay-btn',
        label: '确认支付 ¥199',
        maxCount: 1,
      }],
    },
  });
  const otherBtn = scopedGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#delete-btn', label: '永久删除账号' });
  assert.equal(otherBtn.decision, 'require_approval');
  const otherPage = scopedGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/other', selector: '#pay-btn', label: '确认支付 ¥199' });
  assert.equal(otherPage.decision, 'require_approval');
  const firstOk = scopedGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#pay-btn', label: '确认支付 ¥199' });
  assert.equal(firstOk.decision, 'allow_authorized');
  assert.equal(firstOk.remaining, 0);
  const secondBlocked = scopedGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#pay-btn', label: '确认支付 ¥199' });
  assert.equal(secondBlocked.decision, 'require_approval');
  assert.equal(secondBlocked.reason, 'quota_exceeded');

  // 3. 入口规则核准 approvedRuleId：仅放行该规则 1 次，第 2 次拦截，且不放行其他规则
  const ruleGuard = createPointActionGuard({
    policyRules: rules,
    grantScope: { approvedRuleId: 'builtin:payment-guard' },
  });
  assert.equal(ruleGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#del', label: '永久删除' }).decision, 'require_approval');
  assert.equal(ruleGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#pay', label: '确认支付' }).decision, 'allow_authorized');
  assert.equal(ruleGuard.evaluate({ op: 'click', pageUrl: 'https://shop.test/checkout', selector: '#pay', label: '确认支付' }).decision, 'require_approval');
});

test('guardBrowserTools treats 0-dispatched point approval, point deny, and origin boundary errors as non-dispatched', async () => {
  for (const [msg, expectedCode] of [
    ['POINT_APPROVAL_REQUIRED (0 actions dispatched): Confirm control "确认支付"', 'POINT_APPROVAL_REQUIRED'],
    ['POINT_POLICY_DENIED (0 actions dispatched): Denied by custom:deny-wire', 'POINT_POLICY_DENIED'],
    ['Browser went outside the site registered for this session (actual=https://pay.vendor.test, allowed=https://shop.test).', 'ORIGIN_OUTSIDE_SCOPE'],
  ]) {
    const states = [];
    const guard = guardBrowserTools({ record: async () => {} }, { set: async s => states.push(s) }, { id: 'op-pt-1' }, new AbortController().signal);
    const res = await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => failureText(msg));
    assert.equal(res.isError, true);
    assert.equal(guard.dispatched(), false, `${expectedCode} must not mark operation dispatched`);
    assert.equal(guard.uncertain(), false, `${expectedCode} must not trigger RECONCILIATION_REQUIRED`);
    assert.equal(guard.lastError()?.code, expectedCode);
    assert.equal(states.at(-1), 'not_dispatched');
  }
});
