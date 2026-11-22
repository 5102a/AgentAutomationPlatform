import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type ApprovalKind = 'external_action' | 'budget' | 'direction' | 'delivery';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export type ApprovalDecisionStatus = 'approved' | 'rejected' | 'cancelled';

export interface ApprovalRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly kind: ApprovalKind;
  readonly title: string;
  readonly reason: string;
  readonly payload: Record<string, unknown>;
  readonly status: ApprovalStatus;
  readonly decisionBy: string | null;
  readonly decisionNote: string | null;
  readonly decidedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateApprovalInput {
  readonly id?: string;
  readonly idempotencyKey: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly kind: ApprovalKind;
  readonly title: string;
  readonly reason: string;
  readonly payload?: Record<string, unknown>;
}

export interface DecideApprovalInput {
  readonly status: ApprovalDecisionStatus;
  readonly decisionBy: string;
  readonly decisionNote?: string | null;
}

export class ApprovalConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalConflict';
  }
}

export class ApprovalMissing extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalMissing';
  }
}

// 92614009 is owned by shared context; approvals own 92614010.
const APPROVAL_KEY_LOCK = 92614010;
const APPROVAL_KINDS: readonly ApprovalKind[] = ['external_action', 'budget', 'direction', 'delivery'];
const APPROVAL_DECISIONS: readonly ApprovalDecisionStatus[] = ['approved', 'rejected', 'cancelled'];

interface ApprovalRow {
  id: string;
  idempotency_key: string;
  task_id: string;
  task_version: number;
  kind: ApprovalKind;
  title: string;
  reason: string;
  payload: Record<string, unknown>;
  status: ApprovalStatus;
  decision_by: string | null;
  decision_note: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function nonEmptyText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') {
    throw new ApprovalConflict(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new ApprovalConflict(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  return trimmed;
}

function optionalNote(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.length > 2000) {
    throw new ApprovalConflict('审批备注必须是长度不超过 2000 的字符串。');
  }
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ApprovalConflict(`${label}必须是 ${allowed.join(' / ')} 之一。`);
  }
  return value as T;
}

function positiveInteger(value: unknown, label: string, max = 2147483647): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ApprovalConflict(`${label}必须是 1 到 ${max} 的整数。`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertJsonValue(value: unknown, seen: Set<object>, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ApprovalConflict(`审批负载 ${path} 不能包含非有限数字。`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new ApprovalConflict('审批负载不能包含循环引用。');
    }
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      assertJsonValue(value[index], seen, `${path}[${index}]`);
    }
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new ApprovalConflict('审批负载不能包含循环引用。');
    }
    seen.add(value);
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) {
        throw new ApprovalConflict(`审批负载 ${path}.${entryKey} 不能为 undefined。`);
      }
      assertJsonValue(entryValue, seen, `${path}.${entryKey}`);
    }
    seen.delete(value);
    return;
  }
  throw new ApprovalConflict(`审批负载 ${path} 必须是合法 JSON 值。`);
}

function normalizePayload(value: unknown): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new ApprovalConflict('审批负载必须是纯 JSON 对象。');
  }
  const seen = new Set<object>([value]);
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      throw new ApprovalConflict(`审批负载 ${entryKey} 不能为 undefined。`);
    }
    assertJsonValue(entryValue, seen, entryKey);
  }
  return value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function approvalOf(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    taskVersion: row.task_version,
    kind: row.kind,
    title: row.title,
    reason: row.reason,
    payload: row.payload,
    status: row.status,
    decisionBy: row.decision_by,
    decisionNote: row.decision_note,
    decidedAt: row.decided_at === null ? null : iso(row.decided_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === '23505',
  );
}

/**
 * 一等公民人工审批仓储。
 *
 * 按 idempotency_key 幂等发起审批请求；终态（approved / rejected / cancelled）一经落库
 * 不可篡改，仅允许完全一致的决定重放；assertApproved 供外部副作用适配器与编排器作为硬门禁。
 */
export class PgApprovals {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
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

  async requestApproval(
    input: CreateApprovalInput,
  ): Promise<{ record: ApprovalRecord; created: boolean }> {
    if (!input || typeof input !== 'object') {
      throw new ApprovalConflict('审批请求参数不能为空。');
    }
    const id = input.id === undefined ? randomUUID() : nonEmptyText(input.id, '审批请求 ID', 200);
    const idempotencyKey = nonEmptyText(input.idempotencyKey, '审批幂等键', 200);
    const taskId = nonEmptyText(input.taskId, '任务 ID', 200);
    const taskVersion = positiveInteger(input.taskVersion, '任务版本');
    const kind = oneOf(input.kind, APPROVAL_KINDS, '审批类型');
    const title = nonEmptyText(input.title, '审批标题', 400);
    const reason = nonEmptyText(input.reason, '审批原因', 2000);
    const payload = normalizePayload(input.payload);
    const canonicalPayload = stableJson(payload);
    const serializedPayload = JSON.stringify(payload);

    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [
        APPROVAL_KEY_LOCK,
        idempotencyKey,
      ]);
      const { rows: [existing] } = await db.query<ApprovalRow>(
        'SELECT * FROM approval_requests WHERE idempotency_key = $1 FOR UPDATE',
        [idempotencyKey],
      );
      if (existing) {
        const same = existing.task_id === taskId
          && existing.task_version === taskVersion
          && existing.kind === kind
          && existing.title === title
          && existing.reason === reason
          && stableJson(existing.payload) === canonicalPayload;
        if (!same) {
          throw new ApprovalConflict('该审批幂等键已绑定另一任务、类型或核心负载。');
        }
        return { record: approvalOf(existing), created: false };
      }

      try {
        const { rows: [inserted] } = await db.query<ApprovalRow>(`
          INSERT INTO approval_requests(
            id, idempotency_key, task_id, task_version, kind, title, reason, payload, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending')
          RETURNING *
        `, [id, idempotencyKey, taskId, taskVersion, kind, title, reason, serializedPayload]);
        if (!inserted) {
          throw new ApprovalConflict('审批请求创建失败。');
        }
        return { record: approvalOf(inserted), created: true };
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ApprovalConflict(`审批请求 ID ${id} 已存在。`);
        }
        throw error;
      }
    });
  }

  async listPending(limit?: number): Promise<ApprovalRecord[]> {
    if (limit !== undefined) {
      const safeLimit = positiveInteger(limit, '待审批查询条数上限', 1000);
      const { rows } = await this.pool.query<ApprovalRow>(`
        SELECT *
        FROM approval_requests
        WHERE status = 'pending'
        ORDER BY created_at ASC, id ASC
        LIMIT $1
      `, [safeLimit]);
      return rows.map(approvalOf);
    }
    const { rows } = await this.pool.query<ApprovalRow>(`
      SELECT *
      FROM approval_requests
      WHERE status = 'pending'
      ORDER BY created_at ASC, id ASC
    `);
    return rows.map(approvalOf);
  }

  async listByTask(taskId: string): Promise<ApprovalRecord[]> {
    const safeTaskId = nonEmptyText(taskId, '任务 ID', 200);
    const { rows } = await this.pool.query<ApprovalRow>(`
      SELECT *
      FROM approval_requests
      WHERE task_id = $1
      ORDER BY task_version DESC, created_at DESC, id DESC
    `, [safeTaskId]);
    return rows.map(approvalOf);
  }

  /**
   * 决策收件箱的「全部」读取：待办优先，其余按创建时间倒序。
   *
   * 排序逐字锁定为「`pending` 先、再 `created_at` 倒序、最后 `id` 升序作稳定尾键」：
   * 收件箱是人工决策入口，同一批行必须每次以同一顺序出现，否则两次刷新之间
   * 待办会因为同秒创建而互换位置。`limit` 只是读取上界，不影响顺序。
   */
  async listForInbox(limit = 200): Promise<ApprovalRecord[]> {
    const safeLimit = positiveInteger(limit, '收件箱查询条数上限', 1000);
    const { rows } = await this.pool.query<ApprovalRow>(`
      SELECT *
      FROM approval_requests
      ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC, id ASC
      LIMIT $1
    `, [safeLimit]);
    return rows.map(approvalOf);
  }

  async readApproval(id: string): Promise<ApprovalRecord> {
    const safeId = nonEmptyText(id, '审批请求 ID', 200);
    const { rows: [row] } = await this.pool.query<ApprovalRow>(
      'SELECT * FROM approval_requests WHERE id = $1',
      [safeId],
    );
    if (!row) {
      throw new ApprovalMissing(`审批请求 ${safeId} 不存在。`);
    }
    return approvalOf(row);
  }

  async decideApproval(id: string, input: DecideApprovalInput): Promise<ApprovalRecord> {
    if (!input || typeof input !== 'object') {
      throw new ApprovalConflict('审批决定参数不能为空。');
    }
    const safeId = nonEmptyText(id, '审批请求 ID', 200);
    const status = oneOf(input.status, APPROVAL_DECISIONS, '审批决定状态');
    const decisionBy = nonEmptyText(input.decisionBy, '审批决定人', 200);
    const decisionNote = optionalNote(input.decisionNote);

    return this.transaction(async db => {
      const { rows: [existing] } = await db.query<ApprovalRow>(
        'SELECT * FROM approval_requests WHERE id = $1 FOR UPDATE',
        [safeId],
      );
      if (!existing) {
        throw new ApprovalMissing(`审批请求 ${safeId} 不存在。`);
      }
      if (existing.status !== 'pending') {
        const sameDecision = existing.status === status
          && existing.decision_by === decisionBy
          && existing.decision_note === decisionNote;
        if (sameDecision) {
          return approvalOf(existing);
        }
        throw new ApprovalConflict(
          `审批请求 ${safeId} 已处于终态 ${existing.status}，不能改为 ${status} 或修改决定人/备注。`,
        );
      }

      const { rows: [updated] } = await db.query<ApprovalRow>(`
        UPDATE approval_requests
        SET status = $2,
            decision_by = $3,
            decision_note = $4,
            decided_at = now(),
            updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [safeId, status, decisionBy, decisionNote]);
      if (!updated) {
        throw new ApprovalConflict('审批决定更新失败。');
      }
      return approvalOf(updated);
    });
  }

  async assertApproved(id: string, expectedTaskId?: string): Promise<ApprovalRecord> {
    const record = await this.readApproval(id);
    if (expectedTaskId !== undefined) {
      const safeExpectedTaskId = nonEmptyText(expectedTaskId, '预期任务 ID', 200);
      if (record.taskId !== safeExpectedTaskId) {
        throw new ApprovalConflict(
          `审批请求 ${record.id} 绑定任务 ${record.taskId}，与预期任务 ${safeExpectedTaskId} 不匹配，拒绝放行。`,
        );
      }
    }
    if (record.status !== 'approved') {
      throw new ApprovalConflict(
        `审批请求 ${record.id} 当前状态为 ${record.status}，尚未获得人工批准，拒绝放行。`,
      );
    }
    return record;
  }
}
