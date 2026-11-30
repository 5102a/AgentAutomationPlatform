import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardBrowserTools } from './browser-task-guard.mjs';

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
