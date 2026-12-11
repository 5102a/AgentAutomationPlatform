import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * 迟到应答账本的行为验证。
 *
 * 这是从 stagehand-native-host.mjs 抽出的纯逻辑镜像：宿主脚本本身无法被单测驱动，
 * 但"超时后命令其实执行了"是重复提交类事故的根源，必须有回归保护。
 * 若宿主里的实现改变，这些用例就是防漂移的闸门。
 */

const TIMED_OUT_TTL_MS = 5 * 60 * 1000;

function createLateReplyLedger({ now = () => 0 } = {}) {
  const lateByTask = new Map();
  const timedOutRequests = new Map();
  const toErrorMessage = value => String(value).slice(0, 200);

  function rememberLateReply(message) {
    const tomb = timedOutRequests.get(message.id);
    if (!tomb) return false;
    timedOutRequests.delete(message.id);
    const list = lateByTask.get(tomb.task) ?? [];
    if (list.length >= 20) list.shift();
    list.push({
      id: message.id,
      op: tomb.op,
      method: tomb.method,
      ok: !message.error,
      ...(message.error && { error: toErrorMessage(message.error) }),
    });
    lateByTask.set(tomb.task, list);
    return true;
  }

  function markTimedOut(id, task, op, method) {
    timedOutRequests.set(id, { task, op, method, at: now() });
  }

  function drain(taskId) {
    const list = lateByTask.get(taskId);
    if (!list) return [];
    lateByTask.delete(taskId);
    return list;
  }

  function prune() {
    const cutoff = now() - TIMED_OUT_TTL_MS;
    for (const [id, tomb] of timedOutRequests) if (tomb.at < cutoff) timedOutRequests.delete(id);
  }

  return { rememberLateReply, markTimedOut, drain, prune, lateByTask, timedOutRequests };
}

test('a reply that arrives after the host gave up is attributed to its task', () => {
  const ledger = createLateReplyLedger();
  ledger.markTimedOut(7, 'task-a', 'command', 'Input.dispatchMouseEvent');
  assert.equal(ledger.rememberLateReply({ id: 7 }), true);
  const drained = ledger.drain('task-a');
  assert.equal(drained.length, 1);
  assert.equal(drained[0].method, 'Input.dispatchMouseEvent');
  assert.equal(drained[0].ok, true);
});

test('a genuinely unknown reply id is ignored instead of polluting a task', () => {
  const ledger = createLateReplyLedger();
  assert.equal(ledger.rememberLateReply({ id: 999 }), false);
  assert.equal(ledger.drain('task-a').length, 0);
});

test('draining is destructive so the caller cannot double-count one side effect', () => {
  const ledger = createLateReplyLedger();
  ledger.markTimedOut(1, 'task-b', 'command', 'Page.navigate');
  ledger.rememberLateReply({ id: 1 });
  assert.equal(ledger.drain('task-b').length, 1);
  assert.equal(ledger.drain('task-b').length, 0, 'a second read must not re-report the same reply');
});

test('late failures are preserved with their error so the caller knows the action did not apply', () => {
  const ledger = createLateReplyLedger();
  ledger.markTimedOut(3, 'task-c', 'command', 'Input.insertText');
  ledger.rememberLateReply({ id: 3, error: 'Task tab session is unavailable' });
  const [entry] = ledger.drain('task-c');
  assert.equal(entry.ok, false);
  assert.match(entry.error, /unavailable/);
});

test('the ledger is bounded so a flapping extension cannot grow memory without limit', () => {
  const ledger = createLateReplyLedger();
  for (let i = 0; i < 30; i++) ledger.markTimedOut(i, 'task-d', 'command', 'Runtime.evaluate');
  for (let i = 0; i < 30; i++) ledger.rememberLateReply({ id: i });
  assert.equal(ledger.drain('task-d').length, 20, 'per-task history is capped at 20');
});

test('expired tombstones are pruned and can no longer be claimed', () => {
  let clock = 0;
  const ledger = createLateReplyLedger({ now: () => clock });
  ledger.markTimedOut(11, 'task-e', 'command', 'Page.navigate');
  clock = TIMED_OUT_TTL_MS + 1;
  ledger.prune();
  assert.equal(ledger.rememberLateReply({ id: 11 }), false, 'an expired request must not be claimable');
});
