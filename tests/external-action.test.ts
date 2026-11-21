import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import {
  createAcpAuthorityAdapter,
  createGuardedExternalExecutor,
  ExternalActionValidationError,
  type ApprovalGate,
  type ExternalActionAdapter,
  type ExternalActionRequest,
  type ExternalDispatchResult,
  type ExternalInspectResult,
  type ExternalLedgerSubset,
} from '../src/execution/external-action.ts';
import {
  LedgerConflict,
  PgLedger,
  type LedgerOperation,
  type LedgerReceipt,
  type LedgerRequest,
} from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';

const dbUrl = process.env.AAP_TEST_DATABASE_URL;
const skipPg = !dbUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const SAMPLE_SHA256 = 'a'.repeat(64);

function makeRequest(overrides: Partial<ExternalActionRequest> = {}): ExternalActionRequest {
  return {
    key: 'ext-op-1',
    externalRequestId: 'ext-req-1',
    authorizationId: 'auth-acp-1',
    subject: 'agent-worker',
    taskId: 'task-001',
    domain: 'acp',
    action: 'acp.confirm-cut',
    scope: 'asset:mv-001',
    budgetAccount: 'acct-acp',
    amountMinor: 100,
    approvalId: 'appr-001',
    payload: {
      assetId: 'mv-001',
      artifactSha256: SAMPLE_SHA256,
    },
    ...overrides,
  };
}

function createMemoryLedger(options?: {
  capMinor?: number;
  revokedAuthorizations?: string[];
}) {
  const capMinor = options?.capMinor ?? 1000;
  let reservedMinor = 0;
  let spentMinor = 0;
  const revoked = new Set<string>(options?.revokedAuthorizations ?? []);
  const operations = new Map<string, LedgerOperation>();
  const calls: string[] = [];

  const ledger: ExternalLedgerSubset & {
    readonly calls: string[];
    revoke(authorizationId: string): void;
    budget(): { capMinor: number; reservedMinor: number; spentMinor: number };
  } = {
    calls,
    revoke(authorizationId: string) {
      revoked.add(authorizationId);
    },
    budget() {
      return { capMinor, reservedMinor, spentMinor };
    },
    async reserve(request: LedgerRequest): Promise<LedgerOperation> {
      calls.push(`reserve:${request.key}`);
      const existing = operations.get(request.key);
      if (existing) {
        if (
          existing.authorizationId !== request.authorizationId ||
          existing.subject !== request.subject ||
          existing.action !== request.action ||
          existing.scope !== request.scope ||
          existing.budgetAccount !== request.budgetAccount ||
          existing.amountMinor !== request.amountMinor
        ) {
          throw new LedgerConflict('该幂等键已绑定另一组参数。');
        }
        return existing;
      }
      if (revoked.has(request.authorizationId)) {
        throw new LedgerConflict('授权已撤销，不能预留新的副作用。');
      }
      if (request.amountMinor > capMinor - spentMinor - reservedMinor) {
        throw new LedgerConflict('预算不足，预留会超过账户上限。');
      }
      reservedMinor += request.amountMinor;
      const op: LedgerOperation = {
        key: request.key,
        authorizationId: request.authorizationId,
        subject: request.subject,
        action: request.action,
        scope: request.scope,
        budgetAccount: request.budgetAccount,
        amountMinor: request.amountMinor,
        capMinor,
        status: 'reserved',
        externalRequestId: null,
        receiptId: null,
        settledMinor: null,
        reason: null,
        eventSeq: 1,
      };
      operations.set(request.key, op);
      return op;
    },
    async dispatch(idempotencyKey: string, externalRequestId: string) {
      calls.push(`dispatch:${idempotencyKey}`);
      const existing = operations.get(idempotencyKey);
      if (!existing) throw new LedgerConflict('操作不存在。');
      if (existing.externalRequestId !== null && existing.externalRequestId !== externalRequestId) {
        throw new LedgerConflict('该操作已绑定另一外部请求 id。');
      }
      if (
        existing.status === 'dispatching' ||
        existing.status === 'unknown' ||
        existing.status === 'succeeded'
      ) {
        return { operation: existing, dispatched: false };
      }
      if (existing.status === 'released') {
        throw new LedgerConflict('已释放的操作不能派单。');
      }
      if (revoked.has(existing.authorizationId)) {
        throw new LedgerConflict('授权已撤销，不能开始新的副作用。');
      }
      const next: LedgerOperation = {
        ...existing,
        status: 'dispatching',
        externalRequestId,
        eventSeq: existing.eventSeq + 1,
      };
      operations.set(idempotencyKey, next);
      return { operation: next, dispatched: true };
    },
    async operation(idempotencyKey: string): Promise<LedgerOperation | null> {
      calls.push(`operation:${idempotencyKey}`);
      return operations.get(idempotencyKey) ?? null;
    },
    async markUnknown(idempotencyKey: string, reason: string): Promise<LedgerOperation> {
      calls.push(`markUnknown:${idempotencyKey}`);
      const existing = operations.get(idempotencyKey);
      if (!existing) throw new LedgerConflict('操作不存在。');
      if (existing.status === 'unknown' || existing.status === 'succeeded') return existing;
      if (existing.status !== 'dispatching') {
        throw new LedgerConflict('只有已派发的操作可标记为未知。');
      }
      const next: LedgerOperation = {
        ...existing,
        status: 'unknown',
        reason,
        eventSeq: existing.eventSeq + 1,
      };
      operations.set(idempotencyKey, next);
      return next;
    },
    async settle(idempotencyKey: string, receipt: LedgerReceipt): Promise<LedgerOperation> {
      calls.push(`settle:${idempotencyKey}:${receipt.receiptId}`);
      const existing = operations.get(idempotencyKey);
      if (!existing) throw new LedgerConflict('操作不存在。');
      if (existing.externalRequestId !== receipt.externalRequestId) {
        throw new LedgerConflict('外部请求 id 不一致。');
      }
      if (existing.status === 'succeeded' || existing.status === 'released') {
        if (existing.receiptId === receipt.receiptId) return existing;
        throw new LedgerConflict('操作已结算，不能覆盖。');
      }
      if (receipt.outcome === 'succeeded') {
        reservedMinor -= existing.amountMinor;
        spentMinor += receipt.amountMinor;
        const next: LedgerOperation = {
          ...existing,
          status: 'succeeded',
          receiptId: receipt.receiptId,
          settledMinor: receipt.amountMinor,
          eventSeq: existing.eventSeq + 1,
        };
        operations.set(idempotencyKey, next);
        return next;
      }
      if (receipt.amountMinor !== 0) {
        throw new LedgerConflict('失败释放时金额必须为 0。');
      }
      reservedMinor -= existing.amountMinor;
      const next: LedgerOperation = {
        ...existing,
        status: 'released',
        receiptId: receipt.receiptId,
        settledMinor: 0,
        reason: 'confirmed_unbilled',
        eventSeq: existing.eventSeq + 1,
      };
      operations.set(idempotencyKey, next);
      return next;
    },
    async releaseUnsent(idempotencyKey: string): Promise<LedgerOperation> {
      calls.push(`releaseUnsent:${idempotencyKey}`);
      const existing = operations.get(idempotencyKey);
      if (!existing) throw new LedgerConflict('操作不存在。');
      if (existing.status === 'released') return existing;
      if (existing.status !== 'reserved') {
        throw new LedgerConflict('只有未派发的预留可释放。');
      }
      reservedMinor -= existing.amountMinor;
      const next: LedgerOperation = {
        ...existing,
        status: 'released',
        reason: 'not_dispatched',
        eventSeq: existing.eventSeq + 1,
      };
      operations.set(idempotencyKey, next);
      return next;
    },
  };

  return ledger;
}

function createSpyAdapter(handlers?: {
  mode?: 'dry-run' | 'live';
  dispatch?: (request: ExternalActionRequest) => Promise<ExternalDispatchResult>;
  inspect?: (
    externalRequestId: string,
    request: ExternalActionRequest,
  ) => Promise<ExternalInspectResult>;
}) {
  let dispatchCount = 0;
  let inspectCount = 0;
  const adapter: ExternalActionAdapter & {
    readonly stats: () => { dispatchCount: number; inspectCount: number };
  } = {
    id: 'spy-acp',
    domain: 'acp',
    mode: handlers?.mode ?? 'dry-run',
    stats() {
      return { dispatchCount, inspectCount };
    },
    validate() {
      // Valid by default for spy adapter tests.
    },
    async dispatch(request) {
      dispatchCount += 1;
      if (handlers?.dispatch) return handlers.dispatch(request);
      return {
        status: 'succeeded',
        receiptId: `rcpt-${dispatchCount}`,
        settledMinor: request.amountMinor,
      };
    },
    async inspect(externalRequestId, request) {
      inspectCount += 1;
      if (handlers?.inspect) return handlers.inspect(externalRequestId, request);
      return {
        status: 'succeeded',
        receiptId: 'rcpt-inspected',
        settledMinor: request.amountMinor,
      };
    },
  };
  return adapter;
}

async function pgFixture() {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const opened: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
    opened.push(pool);
    return new PgLedger(pool);
  };
  const teardown = async () => {
    const pools = opened.splice(0);
    await Promise.all(pools.map(pool => pool.end()));
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  };
  return { connect, teardown };
}

test('unapproved requests are blocked with zero ledger reservation and zero external dispatch', async () => {
  const ledger = createMemoryLedger();
  const adapter = createSpyAdapter();
  const approvedCalls: Array<{ approvalId: string; taskId: string }> = [];
  const rejectingGate: ApprovalGate = {
    async assertApproved(approvalId, expectedTaskId) {
      approvedCalls.push({ approvalId, taskId: expectedTaskId });
      throw new Error('审批记录未处于 approved 状态');
    },
  };

  const executor = createGuardedExternalExecutor({
    ledger,
    adapter,
    approvalGate: rejectingGate,
  });

  // 1. Missing approvalId is immediately rejected.
  const missingApproval = await executor.execute(makeRequest({ approvalId: undefined }));
  assert.equal(missingApproval.status, 'blocked_unapproved');
  assert.equal(missingApproval.reused, false);
  assert.equal(adapter.stats().dispatchCount, 0);
  assert.deepEqual(ledger.calls, []);
  assert.equal(approvedCalls.length, 0);

  // 2. Approval gate rejection blocks execution with zero side effects.
  const denied = await executor.execute(makeRequest({ approvalId: 'appr-denied' }));
  assert.equal(denied.status, 'blocked_unapproved');
  assert.equal(denied.reused, false);
  assert.match(denied.reason ?? '', /approved/);
  assert.equal(adapter.stats().dispatchCount, 0);
  assert.deepEqual(ledger.calls, []);
  assert.deepEqual(approvedCalls, [{ approvalId: 'appr-denied', taskId: 'task-001' }]);

  // 3. Missing approvalGate when requireApproval defaults to true also blocks.
  const noGateExecutor = createGuardedExternalExecutor({ ledger, adapter });
  const noGateResult = await noGateExecutor.execute(makeRequest());
  assert.equal(noGateResult.status, 'blocked_unapproved');
  assert.equal(adapter.stats().dispatchCount, 0);
  assert.deepEqual(ledger.calls, []);
});

test('revoked authorization blocks external dispatch in memory ledger', async () => {
  const ledger = createMemoryLedger({ revokedAuthorizations: ['auth-revoked'] });
  const adapter = createSpyAdapter();
  const approvalGate: ApprovalGate = {
    async assertApproved() {
      // Approved
    },
  };
  const executor = createGuardedExternalExecutor({ ledger, adapter, approvalGate });

  const outcome = await executor.execute(
    makeRequest({ key: 'revoked-op-1', authorizationId: 'auth-revoked' }),
  );
  assert.equal(outcome.status, 'blocked_ledger');
  assert.equal(outcome.reused, false);
  assert.equal(adapter.stats().dispatchCount, 0);
  assert.equal(ledger.budget().reservedMinor, 0);
  assert.equal(ledger.budget().spentMinor, 0);
});

test('timeout leaves unknown reservation, retry never re-dispatches and reconciles via inspect', async () => {
  const ledger = createMemoryLedger();
  const adapter = createSpyAdapter({
    async dispatch() {
      throw new Error('ETIMEDOUT: authority gateway timed out');
    },
    async inspect(externalRequestId) {
      assert.equal(externalRequestId, 'ext-req-timeout');
      return {
        status: 'succeeded',
        receiptId: 'rcpt-authority-999',
        settledMinor: 85,
      };
    },
  });
  const approvalGate: ApprovalGate = {
    async assertApproved() {
      // Approved
    },
  };
  const executor = createGuardedExternalExecutor({ ledger, adapter, approvalGate });
  const req = makeRequest({
    key: 'op-timeout',
    externalRequestId: 'ext-req-timeout',
    amountMinor: 100,
  });

  // First attempt: dispatch throws timeout -> ledger becomes unknown, reservation stays held.
  const first = await executor.execute(req);
  assert.equal(first.status, 'unknown');
  assert.equal(first.reused, false);
  assert.equal(adapter.stats().dispatchCount, 1);
  assert.equal(adapter.stats().inspectCount, 0);
  assert.equal((await ledger.operation(req.key))?.status, 'unknown');
  assert.equal(ledger.budget().reservedMinor, 100);
  assert.equal(ledger.budget().spentMinor, 0);

  // Retry execute(): MUST NOT call adapter.dispatch again; only inspect() and settle().
  const second = await executor.execute(req);
  assert.equal(second.status, 'succeeded');
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, 'rcpt-authority-999');
  assert.equal(adapter.stats().dispatchCount, 1);
  assert.equal(adapter.stats().inspectCount, 1);
  assert.equal((await ledger.operation(req.key))?.status, 'succeeded');
  assert.equal(ledger.budget().reservedMinor, 0);
  assert.equal(ledger.budget().spentMinor, 85);

  // Subsequent reconcile() on already settled operation returns cached outcome without re-dispatch.
  const third = await executor.reconcile(req);
  assert.equal(third.status, 'succeeded');
  assert.equal(third.reused, true);
  assert.equal(third.receiptId, 'rcpt-authority-999');
  assert.equal(adapter.stats().dispatchCount, 1);
});

test('reconcile settles confirmed unbilled external failure and releases budget', async () => {
  const ledger = createMemoryLedger();
  const adapter = createSpyAdapter({
    async dispatch() {
      return { status: 'unknown', reason: '504 gateway timeout' };
    },
    async inspect() {
      return {
        status: 'failed',
        receiptId: 'rcpt-unbilled-fail',
        settledMinor: 0,
        reason: 'authority confirmed rejected without charge',
      };
    },
  });
  const executor = createGuardedExternalExecutor({
    ledger,
    adapter,
    requireApproval: false,
  });
  const req = makeRequest({ key: 'op-fail-reconcile', externalRequestId: 'ext-fail-1' });

  const initial = await executor.execute(req);
  assert.equal(initial.status, 'unknown');
  assert.equal(ledger.budget().reservedMinor, 100);

  const reconciled = await executor.reconcile(req);
  assert.equal(reconciled.status, 'failed');
  assert.equal(reconciled.reused, true);
  assert.equal(reconciled.receiptId, 'rcpt-unbilled-fail');
  assert.equal(adapter.stats().dispatchCount, 1);
  assert.equal(adapter.stats().inspectCount, 1);
  assert.equal((await ledger.operation(req.key))?.status, 'released');
  assert.equal(ledger.budget().reservedMinor, 0);
  assert.equal(ledger.budget().spentMinor, 0);
});

test('ACP authority adapter enforces dry-run determinism, whitelist and live endpoint boundaries', async () => {
  // Default dry-run mode: deterministic receipt, zero network calls.
  const dryRunAdapter = createAcpAuthorityAdapter();
  assert.equal(dryRunAdapter.mode, 'dry-run');
  assert.equal(dryRunAdapter.domain, 'acp');

  const req = makeRequest({
    action: 'acp.publish-release',
    payload: {
      assetId: 'asset-42',
      artifactSha256: SAMPLE_SHA256,
    },
  });
  const firstDry = await dryRunAdapter.dispatch(req);
  const secondDry = await dryRunAdapter.dispatch(req);
  assert.equal(firstDry.status, 'succeeded');
  assert.match(firstDry.receiptId ?? '', /^dryrun:[0-9a-f]{16}$/);
  assert.equal(firstDry.receiptId, secondDry.receiptId);
  assert.equal(firstDry.settledMinor, req.amountMinor);

  const inspectedDry = await dryRunAdapter.inspect(req.externalRequestId, req);
  assert.equal(inspectedDry.status, 'succeeded');
  assert.equal(inspectedDry.receiptId, firstDry.receiptId);

  // Reject disallowed actions and missing artifactSha256 / assetId.
  assert.throws(
    () => dryRunAdapter.validate(makeRequest({ action: 'acp.drop-database' })),
    ExternalActionValidationError,
  );
  assert.throws(
    () =>
      dryRunAdapter.validate(
        makeRequest({
          payload: { assetId: 'asset-42' },
        }),
      ),
    ExternalActionValidationError,
  );
  assert.throws(
    () =>
      dryRunAdapter.validate(
        makeRequest({
          payload: { artifactSha256: SAMPLE_SHA256 },
        }),
      ),
    ExternalActionValidationError,
  );

  // Live mode rejects missing or insecure/non-loopback endpoints at construction time.
  assert.throws(
    () => createAcpAuthorityAdapter({ mode: 'live' }),
    ExternalActionValidationError,
  );
  assert.throws(
    () =>
      createAcpAuthorityAdapter({
        mode: 'live',
        authorityEndpoint: 'http://acp.example.com/v1',
      }),
    ExternalActionValidationError,
  );
  assert.throws(
    () =>
      createAcpAuthorityAdapter({
        mode: 'live',
        authorityEndpoint: 'not-a-valid-url',
      }),
    ExternalActionValidationError,
  );

  // Live mode accepts https:// endpoints as well as loopback http://127.0.0.1.
  const httpsAdapter = createAcpAuthorityAdapter({
    mode: 'live',
    authorityEndpoint: 'https://acp.example.com/v1',
    fetchImpl: async () => {
      throw new Error('ECONNRESET: network failure');
    },
  });
  const networkErrResult = await httpsAdapter.dispatch(req);
  assert.equal(networkErrResult.status, 'unknown');
  assert.match(networkErrResult.reason ?? '', /ECONNRESET/);

  // Live mode with loopback http://127.0.0.1 sends Idempotency-Key and maps 504 to unknown.
  const observedRequests: Array<{ url: string; method: string; idempotencyKey: string | null }> = [];
  let nextStatus = 200;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    observedRequests.push({
      url,
      method: init?.method ?? 'GET',
      idempotencyKey: headers.get('Idempotency-Key'),
    });
    if (nextStatus === 504) {
      return new Response('Gateway Timeout', { status: 504 });
    }
    return new Response(
      JSON.stringify({
        status: 'succeeded',
        receiptId: 'live-rcpt-001',
        settledMinor: 100,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const liveAdapter = createAcpAuthorityAdapter({
    mode: 'live',
    authorityEndpoint: 'http://127.0.0.1:9876/acp/',
    fetchImpl: mockFetch,
  });
  assert.equal(liveAdapter.mode, 'live');

  const liveOk = await liveAdapter.dispatch(req);
  assert.equal(liveOk.status, 'succeeded');
  assert.equal(liveOk.receiptId, 'live-rcpt-001');
  assert.equal(observedRequests.length, 1);
  assert.equal(observedRequests[0]!.url, 'http://127.0.0.1:9876/acp/actions/acp.publish-release');
  assert.equal(observedRequests[0]!.method, 'POST');
  assert.equal(observedRequests[0]!.idempotencyKey, req.externalRequestId);

  nextStatus = 504;
  const live504 = await liveAdapter.dispatch(req);
  assert.equal(live504.status, 'unknown');
  assert.match(live504.reason ?? '', /504/);

  const inspect504 = await liveAdapter.inspect(req.externalRequestId, req);
  assert.equal(inspect504.status, 'unknown');
  assert.equal(observedRequests.at(-1)?.method, 'GET');
  assert.equal(observedRequests.at(-1)?.idempotencyKey, req.externalRequestId);
});

test('PgLedger integration: revocation fences dispatch and timeout unknown reconciles with zero re-dispatch', { skip: skipPg }, async () => {
  const f = await pgFixture();
  const ledger = f.connect();
  try {
    await migrate(ledger.pool);
    await ledger.openBudget('acct-acp', 500);
    await ledger.grant({
      authorizationId: 'auth-revoked-pg',
      subject: 'agent-worker',
      action: 'acp.confirm-cut',
      scope: 'asset:mv-revoked',
      budgetAccount: 'acct-acp',
    });
    await ledger.revoke('auth-revoked-pg');

    const approvalGate: ApprovalGate = {
      async assertApproved() {
        // Approved
      },
    };

    // 1. Revoked authorization is fenced by real PgLedger with zero external dispatches.
    const revokedAdapter = createSpyAdapter();
    const revokedExecutor = createGuardedExternalExecutor({
      ledger,
      adapter: revokedAdapter,
      approvalGate,
    });
    const blocked = await revokedExecutor.execute(
      makeRequest({
        key: 'pg-revoked-op',
        externalRequestId: 'pg-revoked-ext',
        authorizationId: 'auth-revoked-pg',
        scope: 'asset:mv-revoked',
      }),
    );
    assert.equal(blocked.status, 'blocked_ledger');
    assert.equal(blocked.reused, false);
    assert.equal(revokedAdapter.stats().dispatchCount, 0);
    assert.deepEqual(await ledger.budget('acct-acp'), {
      account: 'acct-acp',
      capMinor: 500,
      reservedMinor: 0,
      spentMinor: 0,
    });

    // 2. Timeout unknown on real PgLedger -> retry execute() never re-dispatches and converges via inspect().
    await ledger.grant({
      authorizationId: 'auth-live-pg',
      subject: 'agent-worker',
      action: 'acp.settle-payment',
      scope: 'asset:mv-pay-1',
      budgetAccount: 'acct-acp',
    });

    const timeoutAdapter = createSpyAdapter({
      mode: 'live',
      async dispatch() {
        throw new Error('timeout waiting for ACP authority');
      },
      async inspect(externalRequestId) {
        assert.equal(externalRequestId, 'pg-pay-ext-1');
        return {
          status: 'succeeded',
          receiptId: 'pg-real-receipt-1',
          settledMinor: 180,
        };
      },
    });
    const payExecutor = createGuardedExternalExecutor({
      ledger,
      adapter: timeoutAdapter,
      approvalGate,
    });
    const payReq = makeRequest({
      key: 'pg-pay-op-1',
      externalRequestId: 'pg-pay-ext-1',
      authorizationId: 'auth-live-pg',
      action: 'acp.settle-payment',
      scope: 'asset:mv-pay-1',
      amountMinor: 200,
    });

    const firstAttempt = await payExecutor.execute(payReq);
    assert.equal(firstAttempt.status, 'unknown');
    assert.equal(firstAttempt.reused, false);
    assert.equal(timeoutAdapter.stats().dispatchCount, 1);
    assert.equal(timeoutAdapter.stats().inspectCount, 0);
    assert.equal((await ledger.operation('pg-pay-op-1'))?.status, 'unknown');
    assert.equal((await ledger.budget('acct-acp')).reservedMinor, 200);

    const retryAttempt = await payExecutor.execute(payReq);
    assert.equal(retryAttempt.status, 'succeeded');
    assert.equal(retryAttempt.reused, true);
    assert.equal(retryAttempt.receiptId, 'pg-real-receipt-1');
    assert.equal(timeoutAdapter.stats().dispatchCount, 1);
    assert.equal(timeoutAdapter.stats().inspectCount, 1);
    assert.equal((await ledger.operation('pg-pay-op-1'))?.status, 'succeeded');
    assert.deepEqual(await ledger.budget('acct-acp'), {
      account: 'acct-acp',
      capMinor: 500,
      reservedMinor: 0,
      spentMinor: 180,
    });
    assert.deepEqual(
      (await ledger.events('pg-pay-op-1')).map(event => event.kind),
      ['operation.reserved', 'operation.dispatched', 'operation.unknown', 'operation.settled'],
    );
  } finally {
    await f.teardown();
  }
});
