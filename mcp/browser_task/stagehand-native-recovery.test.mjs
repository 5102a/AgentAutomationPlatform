import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_TAB_RECOVERIES,
  planTabRecovery,
  recreatedTabError,
  runTabRecovery,
  shouldReplayNavigation,
} from './stagehand-native-recovery.mjs';

const liveTask = (overrides = {}) => ({
  id: 't1',
  foreground: false,
  target: { targetId: 'page-1', type: 'page', attached: true },
  lastUrl: 'https://example.com/list',
  ...overrides,
});

test('a detached tab with budget left is rebuilt and navigated back to its last page', async () => {
  const task = liveTask();
  const opened = [];
  const navigated = [];
  const healed = await runTabRecovery(task, {
    openTab: async () => { opened.push(task.id); return { targetInfo: { targetId: 'page-2', type: 'page' } }; },
    navigate: async url => navigated.push(url),
    onState: async target => { task.target = target; task.detached = false; },
  });
  assert.equal(healed, true);
  assert.equal(opened.length, 1);
  assert.equal(task.target.targetId, 'page-2');
  assert.equal(task.detached, false);
  assert.deepEqual(navigated, ['https://example.com/list'], 'must return to the page the caller was working on');
  assert.equal(task.recoveries, 1);
});

test('recovery stops after the attempt budget so closing tabs cannot loop forever', async () => {
  const task = liveTask({ recoveries: MAX_TAB_RECOVERIES });
  assert.equal(planTabRecovery(task), null);
  let opened = 0;
  const healed = await runTabRecovery(task, {
    openTab: async () => { opened += 1; return { targetInfo: { targetId: 'x', type: 'page' } }; },
    navigate: async () => {},
    onState: async () => {},
  });
  assert.equal(healed, null);
  assert.equal(opened, 0, 'an exhausted task must not open another tab');
});

test('a finished task is never resurrected', async () => {
  assert.equal(planTabRecovery(liveTask({ finish: Promise.resolve() })), null);
  assert.equal(planTabRecovery(liveTask({ target: undefined })), null);
});

test('concurrent commands share one rebuild instead of opening several tabs', async () => {
  const task = liveTask();
  let opened = 0;
  const gate = Promise.withResolvers();
  const deps = {
    openTab: async () => {
      opened += 1;
      await gate.promise;
      return { targetInfo: { targetId: 'page-9', type: 'page' } };
    },
    navigate: async () => {},
    onState: async target => { task.target = target; },
  };
  const first = runTabRecovery(task, deps);
  const second = runTabRecovery(task, deps);
  gate.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(opened, 1, 'exactly one tab may be created');
  assert.equal(results.filter(Boolean).length, 1, 'the loser must be told to retry, not silently succeed');
});

test('a failed rebuild reports null so the caller can fail loudly', async () => {
  const task = liveTask();
  const healed = await runTabRecovery(task, {
    openTab: async () => { throw new Error('extension offline'); },
    navigate: async () => {},
    onState: async () => {},
  });
  assert.equal(healed, null);
});

test('navigation replay only accepts real http(s) destinations', () => {
  assert.equal(shouldReplayNavigation('https://a.test/x'), true);
  assert.equal(shouldReplayNavigation('http://a.test'), true);
  assert.equal(shouldReplayNavigation('about:blank'), false);
  assert.equal(shouldReplayNavigation(''), false);
  assert.equal(shouldReplayNavigation(undefined), false);
  assert.equal(shouldReplayNavigation('javascript:alert(1)'), false);
  assert.equal(shouldReplayNavigation('file:///etc/passwd'), false);
});

test('a user-owned attached tab is never auto-recreated after detach', async () => {
  const task = liveTask({ userOwned: true });
  assert.equal(planTabRecovery(task), null);
  let opened = 0;
  const healed = await runTabRecovery(task, {
    openTab: async () => { opened += 1; return { targetInfo: { targetId: 'x', type: 'page' } }; },
    navigate: async () => {},
    onState: async () => {},
  });
  assert.equal(healed, null);
  assert.equal(opened, 0, 'a user-owned attached tab must never be replaced by a new AAP tab');
});

test('the recreated-tab error tells the caller to retry, not to give up', () => {
  const error = recreatedTabError('recreated');
  assert.equal(error.code, 'TASK_TAB_RECREATED');
  assert.equal(error.retryable, true);
});
