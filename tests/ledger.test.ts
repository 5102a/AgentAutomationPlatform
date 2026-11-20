import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { LedgerConflict, PgLedger, type LedgerRequest } from '../src/postgres/ledger.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

async function fixture() {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const opened: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    opened.push(pool);
    return new PgLedger(pool);
  };
  const close = async () => {
    const pools = opened.splice(0);
    await Promise.all(pools.map(pool => pool.end()));
  };
  const teardown = async () => {
    await close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  };
  return { admin, connect, close, teardown };
}

function request(overrides: Partial<LedgerRequest> = {}): LedgerRequest {
  return {
    key: 'op-1',
    authorizationId: 'auth-1',
    subject: 'agent',
    action: 'publish',
    scope: 'mv:1',
    budgetAccount: 'acct',
    amountMinor: 100,
    ...overrides,
  };
}

test('authorised reservations never overrun the cap and revocation fences dispatch', { skip }, async () => {
  const f = await fixture();
  const one = f.connect();
  const two = f.connect();
  try {
    await migrate(one.pool);
    assert.deepEqual(await one.openBudget('acct', 1000), {
      account: 'acct', capMinor: 1000, reservedMinor: 0, spentMinor: 0,
    });
    await assert.rejects(one.openBudget('acct', 2000), LedgerConflict);

    const grant = { authorizationId: 'auth-1', subject: 'agent', action: 'publish', scope: 'mv:1', budgetAccount: 'acct' };
    assert.deepEqual(await one.grant(grant), { authorizationId: 'auth-1', revoked: false });
    assert.deepEqual(await two.grant(grant), { authorizationId: 'auth-1', revoked: false });
    await assert.rejects(one.grant({ ...grant, scope: 'mv:2' }), LedgerConflict);

    // Two independent keys race for the same budget: exactly one fits the cap.
    const contenders = ['race-a', 'race-b'];
    const race = await Promise.allSettled(contenders.map(candidate =>
      (candidate === 'race-a' ? one : two).reserve(request({ key: candidate, amountMinor: 600 }))));
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    const failure = race.filter((result): result is PromiseRejectedResult => result.status === 'rejected')[0];
    assert.ok(failure.reason instanceof LedgerConflict);
    const reservedKey = contenders[race.findIndex(result => result.status === 'fulfilled')];
    assert.equal((await one.budget('acct')).reservedMinor, 600);

    // Same key and same parameters replay to the same receipt; different parameters are rejected.
    const same = await Promise.all([
      one.reserve(request({ key: 'shared', amountMinor: 300 })),
      two.reserve(request({ key: 'shared', amountMinor: 300 })),
    ]);
    assert.equal(same[0].eventSeq, same[1].eventSeq);
    assert.equal((await one.budget('acct')).reservedMinor, 900);
    await assert.rejects(two.reserve(request({ key: 'shared', amountMinor: 301 })), LedgerConflict);
    await assert.rejects(two.reserve(request({ key: 'shared', amountMinor: 300, scope: 'mv:2' })), LedgerConflict);
    assert.equal((await one.budget('acct')).reservedMinor, 900);

    // A request whose subject/action/scope differs from its grant is refused.
    await assert.rejects(one.reserve(request({ key: 'wrong-subject', subject: 'other', amountMinor: 1 })), LedgerConflict);
    await assert.rejects(one.reserve(request({ key: 'wrong-action', action: 'charge', amountMinor: 1 })), LedgerConflict);
    await assert.rejects(one.reserve(request({ key: 'wrong-scope', scope: 'mv:9', amountMinor: 1 })), LedgerConflict);
    await assert.rejects(one.reserve(request({ key: 'too-big', amountMinor: 101 })), LedgerConflict);
    await assert.rejects(one.reserve(request({ key: 'float', amountMinor: 1.5 })), LedgerConflict);

    // Revocation blocks both new reservations and dispatching already-reserved work.
    assert.equal((await one.revoke('auth-1')).revoked, true);
    assert.equal((await two.revoke('auth-1')).revoked, true);
    await assert.rejects(two.reserve(request({ key: 'after-revoke', amountMinor: 10 })), LedgerConflict);
    await assert.rejects(two.dispatch(reservedKey, 'external-a'), LedgerConflict);

    // Unsent reservations can still be released after revocation.
    const released = await one.releaseUnsent(reservedKey);
    assert.equal(released.status, 'released');
    assert.equal((await one.releaseUnsent(reservedKey)).status, 'released');
    assert.equal((await one.budget('acct')).reservedMinor, 300);
    assert.deepEqual((await one.events(reservedKey)).map(event => event.kind),
      ['operation.reserved', 'operation.released']);
    await assert.rejects(one.dispatch(reservedKey, 'external-a'), LedgerConflict);
  } finally {
    await f.teardown();
  }
});

test('same-key concurrency, unknown receipts and idempotent settlement reconcile', { skip }, async () => {
  const f = await fixture();
  const one = f.connect();
  const two = f.connect();
  try {
    await migrate(one.pool);
    await one.openBudget('acct', 1000);
    await one.grant({ authorizationId: 'auth-1', subject: 'agent', action: 'pay', scope: 'invoice:1', budgetAccount: 'acct' });

    const race = await Promise.allSettled([
      one.reserve(request({ key: 'pay-1', action: 'pay', scope: 'invoice:1', amountMinor: 400 })),
      two.reserve(request({ key: 'pay-1', action: 'pay', scope: 'invoice:1', amountMinor: 700 })),
    ]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    const winner = race.find(result => result.status === 'fulfilled');
    if (!winner || winner.status !== 'fulfilled') throw new Error('没有成功的预留。');
    const reserved = winner.value.amountMinor;
    assert.ok(reserved === 400 || reserved === 700);
    assert.equal((await one.budget('acct')).reservedMinor, reserved);
    await assert.rejects(two.reserve(request({
      key: 'pay-1', action: 'pay', scope: 'invoice:1',
      amountMinor: reserved === 400 ? 700 : 400,
    })), LedgerConflict);

    // Dispatch is recorded before the external effect and never re-sent.
    const first = await one.dispatch('pay-1', 'external-1');
    assert.equal(first.dispatched, true);
    assert.equal(first.operation.status, 'dispatching');
    assert.equal((await two.dispatch('pay-1', 'external-1')).dispatched, false);
    await assert.rejects(two.dispatch('pay-1', 'external-2'), LedgerConflict);
    await one.reserve(request({ key: 'pay-2', action: 'pay', scope: 'invoice:1', amountMinor: 50 }));
    await assert.rejects(two.dispatch('pay-2', 'external-1'), LedgerConflict);
    assert.equal((await one.dispatch('pay-2', 'external-2')).dispatched, true);

    // Unknown keeps the reservation until an authoritative receipt arrives.
    assert.equal((await one.markUnknown('pay-1', 'timeout waiting for gateway')).status, 'unknown');
    assert.equal((await one.dispatch('pay-1', 'external-1')).dispatched, false);
    await assert.rejects(one.releaseUnsent('pay-1'), LedgerConflict);
    assert.equal((await one.budget('acct')).reservedMinor, reserved + 50);

    // A confirmed unbilled failure releases exactly once; conflicting receipts are rejected.
    const failed = await two.settle('pay-1', {
      receiptId: 'receipt-fail', externalRequestId: 'external-1', outcome: 'failed', amountMinor: 0,
    });
    assert.equal(failed.status, 'released');
    assert.equal(failed.settledMinor, 0);
    assert.equal((await one.budget('acct')).reservedMinor, 50);
    assert.equal((await two.settle('pay-1', {
      receiptId: 'receipt-fail', externalRequestId: 'external-1', outcome: 'failed', amountMinor: 0,
    })).status, 'released');
    await assert.rejects(one.settle('pay-1', {
      receiptId: 'receipt-fail', externalRequestId: 'external-1', outcome: 'failed', amountMinor: 1,
    }), LedgerConflict);
    await assert.rejects(one.settle('pay-1', {
      receiptId: 'receipt-success', externalRequestId: 'external-1', outcome: 'succeeded', amountMinor: reserved,
    }), LedgerConflict);

    // A genuine charge settles the verified amount once.
    const actual = 40;
    const settled = await one.settle('pay-2', {
      receiptId: 'receipt-ok', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: actual,
    });
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.receiptId, 'receipt-ok');
    assert.equal(settled.settledMinor, actual);
    assert.deepEqual(await one.budget('acct'), {
      account: 'acct', capMinor: 1000, reservedMinor: 0, spentMinor: actual,
    });
    assert.equal((await two.settle('pay-2', {
      receiptId: 'receipt-ok', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: actual,
    })).settledMinor, actual);
    await assert.rejects(one.settle('pay-2', {
      receiptId: 'receipt-ok', externalRequestId: 'external-1', outcome: 'succeeded', amountMinor: actual,
    }), LedgerConflict);
    await assert.rejects(one.settle('pay-2', {
      receiptId: 'receipt-ok', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: actual + 1,
    }), LedgerConflict);
    await assert.rejects(one.settle('pay-2', {
      receiptId: 'receipt-other', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: 10,
    }), LedgerConflict);
    await assert.rejects(one.settle('pay-2', {
      receiptId: 'receipt-big', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: 100,
    }), LedgerConflict);
    assert.deepEqual(await one.receipts('pay-2'), [{
      receiptId: 'receipt-ok', externalRequestId: 'external-2', outcome: 'succeeded', amountMinor: actual,
    }]);
    assert.deepEqual((await one.events('pay-2')).map(event => event.kind),
      ['operation.reserved', 'operation.dispatched', 'operation.settled']);
  } finally {
    await f.teardown();
  }
});

test('a restarted connection reconciles unknown work and releases confirmed failures', { skip }, async () => {
  const f = await fixture();
  try {
    const before = f.connect();
    await migrate(before.pool);
    await before.openBudget('acct', 1000);
    await before.grant({ authorizationId: 'auth-1', subject: 'agent', action: 'publish', scope: 'mv:1', budgetAccount: 'acct' });
    await before.reserve(request({ key: 'unknown-op', amountMinor: 250 }));
    await before.dispatch('unknown-op', 'external-unknown');
    await before.markUnknown('unknown-op', 'transport reset');

    await before.reserve(request({ key: 'failed-op', amountMinor: 150 }));
    await before.dispatch('failed-op', 'external-failed');

    // Drop every connection: the ledger is re-read through a fresh pool.
    await f.close();
    const after = f.connect();
    const pending = await after.operation('unknown-op');
    assert.equal(pending?.status, 'unknown');
    assert.equal(pending?.externalRequestId, 'external-unknown');
    assert.equal((await after.budget('acct')).reservedMinor, 400);

    // Restart never guesses success: the reservation persists until the receipt.
    const settled = await after.settle('unknown-op', {
      receiptId: 'external-receipt-1', externalRequestId: 'external-unknown',
      outcome: 'succeeded', amountMinor: 240,
    });
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.settledMinor, 240);
    assert.deepEqual(await after.budget('acct'), {
      account: 'acct', capMinor: 1000, reservedMinor: 150, spentMinor: 240,
    });

    // A real failure confirmed unbilled releases the remaining reservation once.
    const released = await after.settle('failed-op', {
      receiptId: 'external-receipt-2', externalRequestId: 'external-failed',
      outcome: 'failed', amountMinor: 0,
    });
    assert.equal(released.status, 'released');
    assert.equal(released.settledMinor, 0);
    assert.deepEqual(await after.budget('acct'), {
      account: 'acct', capMinor: 1000, reservedMinor: 0, spentMinor: 240,
    });
    assert.equal((await after.operation('failed-op'))?.receiptId, 'external-receipt-2');
    assert.equal((await after.settle('failed-op', {
      receiptId: 'external-receipt-2', externalRequestId: 'external-failed',
      outcome: 'failed', amountMinor: 0,
    })).status, 'released');
    await assert.rejects(after.settle('unknown-op', {
      receiptId: 'external-receipt-1', externalRequestId: 'external-unknown',
      outcome: 'succeeded', amountMinor: 250,
    }), LedgerConflict);
  } finally {
    await f.teardown();
  }
});
