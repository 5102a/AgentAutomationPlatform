import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEEPSEEK_MODEL, type AgentExecutor, type ExecutionIdentity, type HarnessSpec, type WorkOrder } from '../src/rsi/executor.ts';
import { createLedgerExecutor, type ExecutionLedger, type LedgerBinding, type SettleRequest } from '../src/rsi/ledger-executor.ts';
import type { LedgerOperation, LedgerRequest } from '../src/postgres/ledger.ts';

const spec: HarnessSpec = { harness: 'claude-code', model: DEEPSEEK_MODEL, effort: 'high' };
const binding: LedgerBinding = {
  key: 'aap-rsi:aap-phase-05:base:execute',
  authorizationId: 'aap-rsi:aap-phase-05',
  subject: 'aap-phase-05',
  action: 'rsi.execute',
  scope: 'repo:/repo:stage:07-aap-phase-05:base:' + 'b'.repeat(40),
  budgetAccount: 'aap-rsi:aap-phase-05',
  amountMinor: 1,
  externalRequestId: 'aap-rsi:aap-phase-05:base:start',
};
const order: WorkOrder = {
  id: 'aap-phase-05',
  stage: '07-aap-phase-05',
  title: 'AAP RSI 07-aap-phase-05 base',
  label: 'AAP RSI 07-aap-phase-05 base',
  cwd: '/repo/.local/rsi/07-aap-phase-05',
  prompt: 'prompt',
};

function identity(sessionId = 'session-1', model = DEEPSEEK_MODEL): ExecutionIdentity {
  return {
    workOrderId: order.id,
    stage: order.stage,
    title: order.title,
    label: order.label,
    sessionId,
    model,
    provider: 't3',
  };
}

function operation(request: LedgerRequest, status: LedgerOperation['status']): LedgerOperation {
  return {
    key: request.key,
    authorizationId: request.authorizationId,
    subject: request.subject,
    action: request.action,
    scope: request.scope,
    budgetAccount: request.budgetAccount,
    amountMinor: request.amountMinor,
    capMinor: 1,
    status,
    externalRequestId: status === 'reserved' ? null : binding.externalRequestId,
    receiptId: null,
    settledMinor: null,
    reason: null,
    eventSeq: 1,
  };
}

function fakeLedger(existing?: LedgerOperation) {
  const calls: string[] = [];
  let current = existing ?? null;
  const ledger: ExecutionLedger & { calls: string[] } = {
    calls,
    async openBudget() {
      calls.push('openBudget');
    },
    async grant() {
      calls.push('grant');
    },
    async reserve(request) {
      calls.push('reserve');
      current ??= operation(request, 'reserved');
      return current;
    },
    async dispatch(_key, externalRequestId) {
      calls.push('dispatch');
      assert.ok(current);
      if (current.status !== 'reserved') return { operation: current, dispatched: false };
      current = { ...current, status: 'dispatching', externalRequestId };
      return { operation: current, dispatched: true };
    },
    async operation() {
      calls.push('operation');
      return current;
    },
    async markUnknown(_key, reason) {
      calls.push('markUnknown');
      assert.ok(current);
      current = { ...current, status: 'unknown', reason };
      return current;
    },
    async settle(_key, receipt: SettleRequest) {
      calls.push(`settle:${receipt.receiptId}`);
      assert.ok(current);
      assert.equal(receipt.externalRequestId, current.externalRequestId);
      assert.equal(receipt.amountMinor, 1);
      current = { ...current, status: 'succeeded', receiptId: receipt.receiptId, settledMinor: receipt.amountMinor };
      return current;
    },
  };
  return ledger;
}

function fakeExecutor(overrides: Partial<AgentExecutor> = {}): AgentExecutor & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    id: 'fake',
    async start() {
      calls.push('start');
      return { status: 'started', sessionId: 'session-1', identity: identity() };
    },
    async inspect() {
      calls.push('inspect');
      return { status: 'running', sessionId: 'session-1', identity: identity() };
    },
    async cancel() {
      return { status: 'unsupported', reason: 'none' };
    },
    ...overrides,
  };
}

function engine(ledger: ExecutionLedger, executor: AgentExecutor) {
  return createLedgerExecutor({
    executor,
    ledger,
    expectedProvider: 't3',
    binding: async () => binding,
  });
}

test('reserve and dispatch precede start and the real session settles one unit', async () => {
  const ledger = fakeLedger();
  const executor = fakeExecutor({
    async start() {
      // The ledger must have durably recorded the dispatch before the provider runs.
      assert.ok(ledger.calls.includes('dispatch'));
      return { status: 'started', sessionId: 'session-1', identity: identity() };
    },
  });
  const receipt = await engine(ledger, executor).start(order, spec);
  assert.equal(receipt.status, 'started');
  assert.equal(receipt.sessionId, 'session-1');
  assert.ok(executor.calls.includes('inspect'), 'the real session must be verified by inspect');
  const settles = ledger.calls.filter((call) => call.startsWith('settle:'));
  assert.equal(settles.length, 1);
  assert.ok(settles[0]!.endsWith('session-1'), 'settlement must use the real session id');
  assert.deepEqual(
    ledger.calls.filter((call) => !call.startsWith('settle:')),
    ['openBudget', 'grant', 'reserve', 'dispatch'],
  );
});

test('a follow-up needs a distinct provider run receipt on its original session', async () => {
  const ledger = fakeLedger();
  const executor = fakeExecutor({
    async inspect() {
      return { status: 'completed', sessionId: 'session-1', identity: { ...identity(), runId: 'turn-2' } };
    },
  });
  const followUp = { ...order, continuation: { sessionId: 'session-1', title: 'initial' } };
  assert.equal((await engine(ledger, executor).start(followUp, spec)).status, 'started');
  assert.deepEqual(ledger.calls.filter(call => call.startsWith('settle:')), ['settle:turn-2']);
  const unbound = fakeLedger();
  assert.equal((await engine(unbound, fakeExecutor()).start(followUp, spec)).status, 'unknown');
  assert.ok(!unbound.calls.some(call => call.startsWith('settle:')));
});

test('an already dispatched request is inspected, never started again', async () => {
  const ledger = fakeLedger(operation(binding, 'dispatching'));
  const executor = fakeExecutor({
    async start() {
      assert.fail('must not dispatch a persisted request');
    },
  });
  const receipt = await engine(ledger, executor).start(order, spec);
  assert.equal(receipt.status, 'reused');
  const settles = ledger.calls.filter((call) => call.startsWith('settle:'));
  assert.equal(settles.length, 1);
  assert.ok(settles[0]!.endsWith('session-1'), 'settlement must use the real session id');
  assert.deepEqual(
    ledger.calls.filter((call) => !call.startsWith('settle:')),
    ['openBudget', 'grant', 'reserve', 'dispatch'],
  );
  assert.deepEqual(executor.calls, ['inspect']);
});

test('restart reconciliation settles the same external request without starting', async () => {
  const ledger = fakeLedger(operation(binding, 'unknown'));
  const executor = fakeExecutor();
  const receipt = await engine(ledger, executor).inspect(order);
  assert.equal(receipt.status, 'running');
  assert.deepEqual(executor.calls, ['inspect']);
  const settles = ledger.calls.filter((call) => call.startsWith('settle:'));
  assert.equal(settles.length, 1);
  assert.ok(settles[0]!.endsWith('session-1'), 'settlement must use the real session id');
  assert.deepEqual(
    ledger.calls.filter((call) => !call.startsWith('settle:')),
    ['operation'],
  );
});

test('an unverified session keeps the reservation and is never settled', async () => {
  const ledger = fakeLedger();
  // start reports the configured identity, but only the real inspect proves it.
  const executor = fakeExecutor({
    async inspect() {
      executor.calls.push('inspect');
      return { status: 'running', sessionId: 'session-1', identity: identity('session-1', 'other-model') };
    },
  });
  const receipt = await engine(ledger, executor).start(order, spec);
  assert.equal(receipt.status, 'unknown');
  assert.deepEqual(executor.calls, ['start', 'inspect']);
  assert.deepEqual(ledger.calls.filter((call) => call.startsWith('settle:')), []);
  assert.equal(ledger.calls.filter((call) => call === 'markUnknown').length, 1);
  assert.equal(ledger.calls.at(-1), 'markUnknown');
});
