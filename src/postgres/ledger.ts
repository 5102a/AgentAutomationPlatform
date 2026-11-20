import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export class LedgerConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerConflict';
  }
}

export class LedgerMissing extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerMissing';
  }
}

export type OperationStatus = 'reserved' | 'dispatching' | 'unknown' | 'succeeded' | 'released';

export interface LedgerRequest {
  key: string;
  authorizationId: string;
  subject: string;
  action: string;
  scope: string;
  budgetAccount: string;
  amountMinor: number;
}

export interface GrantRequest {
  authorizationId: string;
  subject: string;
  action: string;
  scope: string;
  budgetAccount: string;
}

export interface LedgerOperation {
  key: string;
  authorizationId: string;
  subject: string;
  action: string;
  scope: string;
  budgetAccount: string;
  amountMinor: number;
  capMinor: number;
  status: OperationStatus;
  externalRequestId: string | null;
  receiptId: string | null;
  settledMinor: number | null;
  reason: string | null;
  eventSeq: number;
}

export interface LedgerReceipt {
  receiptId: string;
  externalRequestId: string;
  outcome: 'succeeded' | 'failed';
  amountMinor: number;
}

export interface LedgerEvent {
  seq: number;
  kind: string;
  data: Record<string, unknown>;
  at: string;
}

export interface BudgetView {
  account: string;
  capMinor: number;
  reservedMinor: number;
  spentMinor: number;
}

const MAX_MINOR = Number.MAX_SAFE_INTEGER;

// 92614001 migration, 92614002 RSI, 92614003 delegation, 92614004 graph.
const LEDGER_KEY_LOCK = 92614005;
const LEDGER_GRANT_LOCK = 92614006;
const LEDGER_EXTERNAL_LOCK = 92614007;
const LEDGER_RECEIPT_LOCK = 92614008;

const operationColumns = `
  idempotency_key AS key, authorization_id AS "authorizationId", subject, action, scope,
  budget_account AS "budgetAccount", amount_minor AS "amountMinor", cap_minor AS "capMinor",
  status, external_request_id AS "externalRequestId", receipt_id AS "receiptId",
  settled_minor AS "settledMinor", reason, event_seq AS "eventSeq"
`;

interface OperationRow {
  key: string;
  authorizationId: string;
  subject: string;
  action: string;
  scope: string;
  budgetAccount: string;
  amountMinor: string | number;
  capMinor: string | number;
  status: OperationStatus;
  externalRequestId: string | null;
  receiptId: string | null;
  settledMinor: string | number | null;
  reason: string | null;
  eventSeq: number;
}

interface AuthorizationRow {
  authorization_id: string;
  subject: string;
  action: string;
  scope: string;
  budget_account: string;
  revoked: boolean;
  revoked_at: Date | null;
}

interface BudgetRow {
  account: string;
  cap_minor: string | number;
  reserved_minor: string | number;
  spent_minor: string | number;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new LedgerConflict(`${label}必须是长度 1 到 ${max} 的字符串。`);
  }
  return value;
}

function key(value: unknown): string {
  return text(value, '幂等键', 200);
}

// Amounts cross the database boundary as bigint. The JavaScript side only
// accepts strict safe integers so no floating point can ever reach the ledger.
function minor(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new LedgerConflict(`${label}必须是用最小单位表示的严格整数。`);
  }
  return value;
}

function databaseMinor(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_MINOR) {
    throw new LedgerConflict('数据库中的金额超出安全整数范围。');
  }
  return parsed;
}

function operationOf(row: OperationRow): LedgerOperation {
  return {
    key: row.key,
    authorizationId: row.authorizationId,
    subject: row.subject,
    action: row.action,
    scope: row.scope,
    budgetAccount: row.budgetAccount,
    amountMinor: databaseMinor(row.amountMinor) as number,
    capMinor: databaseMinor(row.capMinor) as number,
    status: row.status,
    externalRequestId: row.externalRequestId,
    receiptId: row.receiptId,
    settledMinor: databaseMinor(row.settledMinor),
    reason: row.reason,
    eventSeq: row.eventSeq,
  };
}

function budgetOf(row: BudgetRow): BudgetView {
  return {
    account: row.account,
    capMinor: databaseMinor(row.cap_minor) as number,
    reservedMinor: databaseMinor(row.reserved_minor) as number,
    spentMinor: databaseMinor(row.spent_minor) as number,
  };
}

function authorizationOf(row: AuthorizationRow) {
  return {
    authorizationId: row.authorization_id,
    subject: row.subject,
    action: row.action,
    scope: row.scope,
    budgetAccount: row.budget_account,
    revoked: row.revoked,
    revokedAt: row.revoked_at?.toISOString() ?? null,
  };
}

export function fingerprintOf(request: LedgerRequest): string {
  const canonical = JSON.stringify([
    request.authorizationId,
    request.subject,
    request.action,
    request.scope,
    request.budgetAccount,
    request.amountMinor,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Transactional ledger for authorised external operations.
 *
 * Every writer takes locks in the same order: stable idempotency key, then the
 * authorization row, then the operation row, then the budget account. Revocation
 * and dispatch therefore serialise on the authorization row, and concurrent
 * reservations on one budget account cannot overrun its cap.
 */
export class PgLedger {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async openBudget(account: string, capMinor: number): Promise<BudgetView> {
    const name = text(account, '预算账户', 200);
    const cap = minor(capMinor, '预算上限', true);
    return this.transaction(async db => {
      const inserted = await db.query(
        'INSERT INTO ledger_budgets(account, cap_minor) VALUES ($1,$2) ON CONFLICT (account) DO NOTHING',
        [name, cap]);
      const { rows: [row] } = await db.query<BudgetRow>(
        'SELECT * FROM ledger_budgets WHERE account=$1', [name]);
      if (!row) throw new LedgerMissing('预算账户创建失败。');
      if (inserted.rowCount === 0 && databaseMinor(row.cap_minor) !== cap) {
        throw new LedgerConflict('预算账户已存在且上限不同，不能就地修改。');
      }
      return budgetOf(row);
    });
  }

  async budget(account: string): Promise<BudgetView> {
    const { rows: [row] } = await this.pool.query<BudgetRow>(
      'SELECT * FROM ledger_budgets WHERE account=$1', [text(account, '预算账户', 200)]);
    if (!row) throw new LedgerMissing('预算账户不存在。');
    return budgetOf(row);
  }

  /** Grant a versioned authorization. The same id may only replay the same grant. */
  async grant(request: GrantRequest) {
    const authorizationId = text(request.authorizationId, '授权 id', 200);
    const subject = text(request.subject, '主体', 200);
    const action = text(request.action, '动作', 200);
    const scope = text(request.scope, '范围', 1000);
    const account = text(request.budgetAccount, '预算账户', 200);
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))',
        [LEDGER_GRANT_LOCK, authorizationId]);
      const { rows: [existing] } = await db.query<AuthorizationRow>(
        'SELECT * FROM ledger_authorizations WHERE authorization_id=$1 FOR UPDATE', [authorizationId]);
      if (existing) {
        if (existing.subject !== subject || existing.action !== action ||
            existing.scope !== scope || existing.budget_account !== account) {
          throw new LedgerConflict('该授权 id 已绑定另一组主体、动作、范围或预算账户。');
        }
        return { authorizationId, revoked: existing.revoked };
      }
      const budget = await db.query('SELECT 1 FROM ledger_budgets WHERE account=$1', [account]);
      if (!budget.rowCount) throw new LedgerMissing('授权绑定的预算账户不存在。');
      await db.query(`
        INSERT INTO ledger_authorizations(authorization_id, subject, action, scope, budget_account)
        VALUES ($1,$2,$3,$4,$5)
      `, [authorizationId, subject, action, scope, account]);
      return { authorizationId, revoked: false };
    });
  }

  async authorization(authorizationId: string) {
    const { rows: [row] } = await this.pool.query<AuthorizationRow>(
      'SELECT * FROM ledger_authorizations WHERE authorization_id=$1',
      [text(authorizationId, '授权 id', 200)]);
    if (!row) throw new LedgerMissing('授权不存在。');
    return authorizationOf(row);
  }

  /** Revocation is idempotent and takes the same authorization row lock as dispatch. */
  async revoke(authorizationId: string) {
    const id = text(authorizationId, '授权 id', 200);
    return this.transaction(async db => {
      const { rows: [row] } = await db.query<AuthorizationRow>(`
        UPDATE ledger_authorizations SET revoked=true, revoked_at=COALESCE(revoked_at, clock_timestamp())
        WHERE authorization_id=$1 RETURNING *
      `, [id]);
      if (!row) throw new LedgerMissing('授权不存在。');
      return authorizationOf(row);
    });
  }

  async operation(idempotencyKey: string): Promise<LedgerOperation | null> {
    const { rows: [row] } = await this.pool.query<OperationRow>(
      `SELECT ${operationColumns} FROM ledger_operations WHERE idempotency_key=$1`,
      [key(idempotencyKey)]);
    return row ? operationOf(row) : null;
  }

  async events(idempotencyKey: string): Promise<LedgerEvent[]> {
    const { rows } = await this.pool.query<{ seq: number; kind: string; data: Record<string, unknown>; at: Date }>(
      'SELECT seq, kind, data, at FROM ledger_events WHERE idempotency_key=$1 ORDER BY seq',
      [key(idempotencyKey)]);
    return rows.map(row => ({ seq: row.seq, kind: row.kind, data: row.data, at: row.at.toISOString() }));
  }

  async receipts(idempotencyKey: string): Promise<LedgerReceipt[]> {
    const { rows } = await this.pool.query<{
      external_receipt_id: string; external_request_id: string;
      outcome: 'succeeded' | 'failed'; amount_minor: string | number;
    }>(`
      SELECT r.external_receipt_id, o.external_request_id, r.outcome, r.amount_minor
      FROM ledger_receipts r JOIN ledger_operations o USING (idempotency_key)
      WHERE r.idempotency_key=$1 ORDER BY r.created_at, r.external_receipt_id
    `, [key(idempotencyKey)]);
    return rows.map(row => ({
      receiptId: row.external_receipt_id,
      externalRequestId: row.external_request_id,
      outcome: row.outcome,
      amountMinor: databaseMinor(row.amount_minor) as number,
    }));
  }

  /** Reserve budget for one stable request. Replays return the stored receipt. */
  async reserve(request: LedgerRequest): Promise<LedgerOperation> {
    const requestKey = key(request.key);
    const authorizationId = text(request.authorizationId, '授权 id', 200);
    const subject = text(request.subject, '主体', 200);
    const action = text(request.action, '动作', 200);
    const scope = text(request.scope, '范围', 1000);
    const account = text(request.budgetAccount, '预算账户', 200);
    const amount = minor(request.amountMinor, '金额');
    const fingerprint = fingerprintOf({
      key: requestKey, authorizationId, subject, action, scope, budgetAccount: account, amountMinor: amount,
    });
    return this.transaction(async db => {
      await this.lockKey(db, requestKey);
      const authorization = await this.lockAuthorization(db, authorizationId);
      const existing = await this.lockOperation(db, requestKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new LedgerConflict('该幂等键已绑定另一组授权、主体、动作、范围、预算或金额。');
        }
        return operationOf(existing);
      }
      if (authorization.revoked) throw new LedgerConflict('授权已撤销，不能预留新的副作用。');
      if (authorization.subject !== subject || authorization.action !== action ||
          authorization.scope !== scope || authorization.budget_account !== account) {
        throw new LedgerConflict('请求的主体、动作、范围或预算账户与授权不一致。');
      }
      const budget = await this.lockBudget(db, authorization.budget_account);
      const cap = databaseMinor(budget.cap_minor) as number;
      const reserved = databaseMinor(budget.reserved_minor) as number;
      const spent = databaseMinor(budget.spent_minor) as number;
      if (amount > cap - spent - reserved) {
        throw new LedgerConflict('预算不足，预留会超过账户上限。');
      }
      await db.query(`
        UPDATE ledger_budgets SET reserved_minor = reserved_minor + $2, updated_at = clock_timestamp()
        WHERE account=$1
      `, [account, amount]);
      await db.query(`
        INSERT INTO ledger_operations(
          idempotency_key, fingerprint, authorization_id, subject, action, scope,
          budget_account, amount_minor, cap_minor, status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'reserved')
      `, [requestKey, fingerprint, authorizationId, subject, action, scope, account, amount, cap]);
      await this.record(db, requestKey, 'operation.reserved', {
        authorizationId, budgetAccount: account, amountMinor: amount, capMinor: cap,
      });
      return (await this.readLocked(db, requestKey)) as LedgerOperation;
    });
  }

  /**
   * Mark the external submission as started before the side effect happens.
   * Reserved operations are dispatched once; dispatching, unknown or accepted
   * operations are never resent.
   */
  async dispatch(idempotencyKey: string, externalRequestId: string) {
    const requestKey = key(idempotencyKey);
    const external = text(externalRequestId, '外部请求 id', 500);
    return this.transaction(async db => {
      await this.lockKey(db, requestKey);
      const authorization = await this.lockAuthorizationOf(db, requestKey);
      const operation = await this.lockOperationAs(db, requestKey);
      await this.lockExternal(db, external);
      const conflict = await db.query(
        'SELECT 1 FROM ledger_operations WHERE external_request_id=$1 AND idempotency_key<>$2',
        [external, requestKey]);
      if (conflict.rowCount) throw new LedgerConflict('该外部请求 id 已绑定其他操作。');
      if (operation.externalRequestId !== null && operation.externalRequestId !== external) {
        throw new LedgerConflict('该操作已绑定另一外部请求 id，不能重发。');
      }
      if (operation.status === 'unknown' || operation.status === 'succeeded') {
        return { operation, dispatched: false };
      }
      if (operation.status === 'released') throw new LedgerConflict('已释放的操作不能派单。');
      if (operation.status === 'dispatching') return { operation, dispatched: false };
      if (authorization.revoked) throw new LedgerConflict('授权已撤销，不能开始新的副作用。');
      const { rowCount } = await db.query(`
        UPDATE ledger_operations
        SET status='dispatching', external_request_id=$2, updated_at=clock_timestamp()
        WHERE idempotency_key=$1 AND status='reserved'
      `, [requestKey, external]);
      if (!rowCount) throw new LedgerConflict('操作状态已变化，不能派单。');
      await this.record(db, requestKey, 'operation.dispatched', { externalRequestId: external });
      return { operation: (await this.readLocked(db, requestKey)) as LedgerOperation, dispatched: true };
    });
  }

  /** An uncertain external outcome keeps the reservation until an authoritative receipt arrives. */
  async markUnknown(idempotencyKey: string, reason: string) {
    const requestKey = key(idempotencyKey);
    const note = typeof reason === 'string' && reason.length <= 2000 ? reason : null;
    if (note === null) throw new LedgerConflict('原因必须是长度不超过 2000 的字符串。');
    return this.transaction(async db => {
      await this.lockKey(db, requestKey);
      await this.lockAuthorizationOf(db, requestKey);
      const operation = await this.lockOperationAs(db, requestKey);
      if (operation.status === 'unknown' || operation.status === 'succeeded') return operation;
      if (operation.status !== 'dispatching') {
        throw new LedgerConflict('只有已派发且未收敛的操作可以标记为未知。');
      }
      await db.query(`
        UPDATE ledger_operations SET status='unknown', reason=$2, updated_at=clock_timestamp()
        WHERE idempotency_key=$1
      `, [requestKey, note]);
      await this.record(db, requestKey, 'operation.unknown', { reason: note });
      return (await this.readLocked(db, requestKey)) as LedgerOperation;
    });
  }

  /** Release a reservation that was authorised but never submitted. */
  async releaseUnsent(idempotencyKey: string) {
    const requestKey = key(idempotencyKey);
    return this.transaction(async db => {
      await this.lockKey(db, requestKey);
      await this.lockAuthorizationOf(db, requestKey);
      const operation = await this.lockOperationAs(db, requestKey);
      if (operation.status === 'released') return operation;
      if (operation.status !== 'reserved') {
        throw new LedgerConflict('只有尚未派发的预留可以释放。');
      }
      await this.releaseReservation(db, operation);
      await db.query(`
        UPDATE ledger_operations SET status='released', reason='not_dispatched', updated_at=clock_timestamp()
        WHERE idempotency_key=$1
      `, [requestKey]);
      await this.record(db, requestKey, 'operation.released', { reason: 'not_dispatched' });
      return (await this.readLocked(db, requestKey)) as LedgerOperation;
    });
  }

  /**
   * Settle from an authoritative external receipt. A confirmed failure with no
   * charge releases the reservation exactly once; a success settles the actual
   * verified amount. Duplicate identical receipts are idempotent and
   * conflicting receipts are rejected.
   */
  async settle(idempotencyKey: string, receipt: LedgerReceipt) {
    const requestKey = key(idempotencyKey);
    const receiptId = text(receipt.receiptId, '外部回执 id', 500);
    const externalRequestId = text(receipt.externalRequestId, '外部请求 id', 500);
    if (receipt.outcome !== 'succeeded' && receipt.outcome !== 'failed') {
      throw new LedgerConflict('外部回执结果必须是 succeeded 或 failed。');
    }
    const amount = minor(receipt.amountMinor, '结算金额', true);
    if (receipt.outcome === 'failed' && amount !== 0) {
      throw new LedgerConflict('只有在确认未扣费时才可按失败释放。');
    }
    return this.transaction(async db => {
      await this.lockKey(db, requestKey);
      await this.lockAuthorizationOf(db, requestKey);
      const operation = await this.lockOperationAs(db, requestKey);
      await this.lockExternal(db, externalRequestId);
      await this.lockReceipt(db, receiptId);
      if (operation.externalRequestId !== externalRequestId) {
        throw new LedgerConflict('外部请求 id 与派单记录不一致。');
      }
      const { rows: [stored] } = await db.query<{
        external_receipt_id: string; idempotency_key: string;
        outcome: 'succeeded' | 'failed'; amount_minor: string | number;
      }>('SELECT * FROM ledger_receipts WHERE external_receipt_id=$1', [receiptId]);
      if (stored) {
        if (stored.idempotency_key !== requestKey || stored.outcome !== receipt.outcome ||
            databaseMinor(stored.amount_minor) !== amount) {
          throw new LedgerConflict('该外部回执 id 已绑定其他操作或另一金额。');
        }
        return operation;
      }
      if (operation.status === 'succeeded' || operation.status === 'released') {
        throw new LedgerConflict('操作已结算，不能再用新回执覆盖。');
      }
      if (operation.status !== 'dispatching' && operation.status !== 'unknown') {
        throw new LedgerConflict('尚未派发的预留不能按外部回执结算。');
      }
      if (amount > operation.amountMinor) {
        throw new LedgerConflict('实际结算金额不能超过已预留金额。');
      }
      if (receipt.outcome === 'succeeded') {
        const spent = await db.query(`
          UPDATE ledger_budgets SET reserved_minor = reserved_minor - $2,
            spent_minor = spent_minor + $3, updated_at = clock_timestamp()
          WHERE account=$1 AND reserved_minor >= $2
          RETURNING account
        `, [operation.budgetAccount, operation.amountMinor, amount]);
        if (!spent.rowCount) throw new LedgerConflict('预算预留已不一致，不能结算。');
        await db.query(`
          UPDATE ledger_operations SET status='succeeded', receipt_id=$2, settled_minor=$3,
            updated_at=clock_timestamp() WHERE idempotency_key=$1
        `, [requestKey, receiptId, amount]);
      } else {
        await this.releaseReservation(db, operation);
        await db.query(`
          UPDATE ledger_operations SET status='released', receipt_id=$2, settled_minor=0,
            reason='confirmed_unbilled', updated_at=clock_timestamp()
          WHERE idempotency_key=$1
        `, [requestKey, receiptId]);
      }
      await db.query(`
        INSERT INTO ledger_receipts(external_receipt_id, idempotency_key, outcome, amount_minor)
        VALUES ($1,$2,$3,$4)
      `, [receiptId, requestKey, receipt.outcome, amount]);
      await this.record(db, requestKey, 'operation.settled', {
        receiptId, outcome: receipt.outcome, amountMinor: amount,
      });
      return (await this.readLocked(db, requestKey)) as LedgerOperation;
    });
  }

  private async lockKey(db: PoolClient, requestKey: string) {
    await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))',
      [LEDGER_KEY_LOCK, requestKey]);
  }

  private async lockExternal(db: PoolClient, externalId: string) {
    await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))',
      [LEDGER_EXTERNAL_LOCK, externalId]);
  }

  private async lockReceipt(db: PoolClient, receiptId: string) {
    await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))',
      [LEDGER_RECEIPT_LOCK, receiptId]);
  }

  private async record(db: PoolClient, requestKey: string, kind: string, data: Record<string, unknown>) {
    const { rows: [cursor] } = await db.query<{ event_seq: number }>(`
      UPDATE ledger_operations SET event_seq=event_seq+1, updated_at=clock_timestamp()
      WHERE idempotency_key=$1 RETURNING event_seq
    `, [requestKey]);
    await db.query(
      'INSERT INTO ledger_events(idempotency_key, seq, kind, data) VALUES ($1,$2,$3,$4)',
      [requestKey, cursor.event_seq, kind, data]);
  }

  private async lockAuthorization(db: PoolClient, authorizationId: string) {
    const { rows: [row] } = await db.query<AuthorizationRow>(
      'SELECT * FROM ledger_authorizations WHERE authorization_id=$1 FOR UPDATE', [authorizationId]);
    if (!row) throw new LedgerMissing('授权不存在。');
    return row;
  }

  private async lockAuthorizationOf(db: PoolClient, requestKey: string) {
    const { rows: [row] } = await db.query<{ authorization_id: string }>(
      'SELECT authorization_id FROM ledger_operations WHERE idempotency_key=$1', [requestKey]);
    if (!row) throw new LedgerMissing('操作不存在。');
    return this.lockAuthorization(db, row.authorization_id);
  }

  private async lockOperation(db: PoolClient, requestKey: string) {
    const { rows: [row] } = await db.query<OperationRow & { fingerprint: string }>(
      `SELECT ${operationColumns}, fingerprint FROM ledger_operations
       WHERE idempotency_key=$1 FOR UPDATE`, [requestKey]);
    return row ?? null;
  }

  private async lockOperationAs(db: PoolClient, requestKey: string) {
    const operation = await this.lockOperation(db, requestKey);
    if (!operation) throw new LedgerMissing('操作不存在。');
    return operationOf(operation);
  }

  private async lockBudget(db: PoolClient, account: string) {
    const { rows: [row] } = await db.query<BudgetRow>(
      'SELECT * FROM ledger_budgets WHERE account=$1 FOR UPDATE', [account]);
    if (!row) throw new LedgerMissing('预算账户不存在。');
    return row;
  }

  private async readLocked(db: PoolClient, requestKey: string) {
    const { rows: [row] } = await db.query<OperationRow>(
      `SELECT ${operationColumns} FROM ledger_operations WHERE idempotency_key=$1`, [requestKey]);
    return row ? operationOf(row) : null;
  }

  private async releaseReservation(db: PoolClient, operation: LedgerOperation) {
    const released = await db.query(`
      UPDATE ledger_budgets SET reserved_minor = reserved_minor - $2, updated_at = clock_timestamp()
      WHERE account=$1 AND reserved_minor >= $2 RETURNING account
    `, [operation.budgetAccount, operation.amountMinor]);
    if (!released.rowCount) {
      throw new LedgerConflict('预算预留已不一致，不能释放。');
    }
  }
}
