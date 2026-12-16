import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardBrowserTools } from './browser-task-guard.mjs';
import {
  attachDispatchReceiptToResult,
  createDispatchState,
  extractDispatchReceipt,
} from './dispatch-state.mjs';
import { guardedSnapshotAction, browserTargetIdentity } from './stagehand/facade/target-identity.js';
import { runHubElicitationFlow } from '../shared/hub-stdio.mjs';

test('createDispatchState keeps preflight rejections on subsequent calls as not_dispatched without falsifying priorDispatched', () => {
  const s = createDispatchState({ priorDispatched: true, actionCount: 1 });
  s.beginPreflight('resolve_target');
  const receipt = s.markRejectedBeforeDispatch('TARGET_IDENTITY_CHANGED');
  assert.equal(s.wasDispatched(), false);
  assert.equal(receipt.state, 'not_dispatched');
  assert.equal(receipt.effect, 'not_dispatched');
  assert.equal(receipt.priorDispatched, true);
  assert.equal(receipt.dispatchUncertain, false);
  assert.equal(receipt.dispatchedCount, 0);

  const attached = attachDispatchReceiptToResult({ isError: true, content: [{ type: 'text', text: 'err' }] }, s);
  assert.deepEqual(extractDispatchReceipt(attached), receipt);
});

test('guardBrowserTools trusts structured post_dispatch_unknown receipt over SNAPSHOT_CHANGED text and records POST_ACTION_OBSERVATION_FAILED', async () => {
  const ledgerStates = [];
  const guard = guardBrowserTools(
    { record: async () => {} },
    { set: async state => ledgerStates.push(state) },
    undefined,
    new AbortController().signal,
  );

  // Even if error text says SNAPSHOT_CHANGED, a post-dispatch receipt prevents false "not_dispatched".
  const s = createDispatchState();
  s.beginWrite('click');
  s.confirmWrite(1);
  s.markPostDispatchFailure('SNAPSHOT_CHANGED: dom replaced after click');
  await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () =>
    attachDispatchReceiptToResult({
      isError: true,
      content: [{ type: 'text', text: 'SNAPSHOT_CHANGED: page mutated' }],
    }, s));
  assert.equal(guard.dispatched(), true);
  assert.equal(guard.uncertain(), true);
  assert.equal(guard.hasPriorDispatch(), true);
  assert.equal(ledgerStates.includes('dispatching'), true);
  assert.equal(ledgerStates.includes('not_dispatched'), false);

  const guard2 = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, new AbortController().signal);
  await guard2.callTool('run', { actions: [{ op: 'click', id: '0-2' }] }, async () => ({
    isError: true,
    content: [{ type: 'text', text: 'POST_ACTION_OBSERVATION_FAILED (1 actions dispatched): snapshot timed out' }],
  }));
  assert.equal(guard2.dispatched(), true);
  assert.equal(guard2.uncertain(), true);
  assert.equal(guard2.lastError()?.code, 'POST_ACTION_OBSERVATION_FAILED');
  assert.equal(guard2.lastError()?.effect, 'unknown');
});

test('guardBrowserTools keeps mid-flow AUTH_REDIRECT_REQUIRED clean without marking uncertain=true', async () => {
  const guard = guardBrowserTools({ record: async () => {} }, { set: async () => {} }, undefined, new AbortController().signal);
  const s = createDispatchState();
  s.beginWrite('click');
  s.confirmWrite(1, 'post_action_observation');
  await guard.callTool('run', { actions: [{ op: 'click', id: '0-5' }] }, async () =>
    attachDispatchReceiptToResult({
      isError: true,
      content: [{ type: 'text', text: 'AUTH_REDIRECT_REQUIRED: redirected to SSO' }],
    }, s));
  assert.equal(guard.dispatched(), true);
  assert.equal(guard.uncertain(), false);
  assert.equal(guard.lastError()?.code, 'USER_ACCESS_REQUIRED');
});

test('guardedSnapshotAction returns partial instead of stale once CDP pointer input was sent', async () => {
  let step = 0;
  let cdpSent = false;
  const fakePage = {
    async evaluate(_fn, args) {
      step += 1;
      if (args.op === 'finish') {
        assert.equal(args.pointerDispatched, true);
        return args.pointerDispatched ? 'partial' : 'stale';
      }
      return { status: 'dispatch_pointer', x: 100, y: 120 };
    },
    async sendCDP(method, params) {
      assert.equal(method, 'Input.dispatchMouseEvent');
      if (params.type === 'mousePressed') cdpSent = true;
    },
  };
  const outcome = await guardedSnapshotAction(
    fakePage,
    browserTargetIdentity,
    { xpath: '/button[1]', expected: 'x' },
    { op: 'click' },
    'm-ptr',
    () => { throw new Error('unused'); },
  );
  assert.equal(cdpSent, true);
  assert.equal(step, 2);
  assert.equal(outcome, 'partial');
});

test('runHubElicitationFlow refuses blind retryWithApproval when priorDispatch=true', async () => {
  let retried = false;
  const decisions = [];
  const res = await runHubElicitationFlow({
    initialRes: {
      content: [{
        type: 'text',
        text: JSON.stringify({
          status: 'approval_required',
          operationId: 'op-prior-1',
          approvalId: 'apr-prior-1',
          priorDispatch: true,
          message: 'Confirm click',
        }),
      }],
    },
    clientSupportsElicitation: true,
    requestClientElicitation: async () => ({ action: 'accept', content: { confirm: true } }),
    kernel: {
      decideApproval(id, decision) {
        decisions.push([id, decision]);
        return { ok: true };
      },
    },
    env: {},
    hubTrace: null,
    retryWithApproval: async () => {
      retried = true;
      return { content: [{ type: 'text', text: 'replayed' }] };
    },
    errJson: (code, message, extra) => ({
      isError: true,
      structuredContent: { error: { code, message, ...extra } },
      content: [{ type: 'text', text: JSON.stringify({ code, message, ...extra }) }],
    }),
  });
  assert.deepEqual(decisions, [['apr-prior-1', 'approve_once']]);
  assert.equal(retried, false);
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
});
