import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type ContextScope = 'task' | 'project';
export type ContextVisibility = 'scoped' | 'project_shared';
export type ContextKind = 'fact' | 'decision' | 'negative_constraint';

export interface ContextEvidenceLineage {
  readonly sourceTaskId?: string;
  readonly artifactSha?: string;
  readonly approvalId?: string;
  readonly derivedFromContextIds?: readonly string[];
  readonly reason?: string;
}

export interface SharedContextRecord {
  readonly id: string;
  readonly scope: ContextScope;
  readonly scopeId: string;
  readonly projectId: string;
  readonly key: string;
  readonly version: number;
  readonly authorTaskId: string | null;
  readonly payload: Record<string, unknown>;
  readonly visibility: ContextVisibility;
  readonly kind: ContextKind;
  readonly evidenceLineage: ContextEvidenceLineage;
  readonly supersededBy: string | null;
  readonly supersededAt: string | null;
  readonly createdAt: string;
}

export interface WriteSharedContextInput {
  readonly id?: string;
  readonly scope: ContextScope;
  readonly scopeId: string;
  readonly projectId: string;
  readonly key: string;
  readonly authorTaskId?: string | null;
  readonly payload: Record<string, unknown>;
  readonly visibility?: ContextVisibility;
  readonly kind?: ContextKind;
  readonly evidenceLineage?: ContextEvidenceLineage;
  readonly supersedesContextId?: string;
}

export interface ReadSharedContextQuery {
  readonly scope?: ContextScope;
  readonly scopeId?: string;
  readonly key?: string;
  readonly kind?: ContextKind;
  readonly includeSuperseded?: boolean;
  readonly latestOnly?: boolean;
  readonly limit?: number;
}

export interface ContextReadPrincipal {
  readonly taskId: string;
  readonly projectId: string;
  readonly authorizedUpstreamTaskIds?: readonly string[];
}

export class ContextAccessDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextAccessDenied';
  }
}

export class ContextMissing extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextMissing';
  }
}

// 92614001..92614008 are owned by migration/RSI/delegation/graph/ledger; shared context owns 92614009.
const CONTEXT_VERSION_LOCK = 92614009;
const CONTEXT_SCOPES: readonly ContextScope[] = ['task', 'project'];
const CONTEXT_VISIBILITIES: readonly ContextVisibility[] = ['scoped', 'project_shared'];
const CONTEXT_KINDS: readonly ContextKind[] = ['fact', 'decision', 'negative_constraint'];
const FORBIDDEN_TOP_LEVEL_KEYS = ['_private', 'scratchpad'] as const;

interface SharedContextRow {
  id: string;
  scope: ContextScope;
  scope_id: string;
  project_id: string;
  key: string;
  version: number;
  author_task_id: string | null;
  payload: Record<string, unknown>;
  visibility: ContextVisibility;
  kind?: ContextKind;
  evidence_lineage?: ContextEvidenceLineage | null;
  superseded_by?: string | null;
  superseded_at?: Date | string | null;
  created_at: Date | string;
}

function nonEmptyText(value: unknown, label: string, max = 400): string {
  if (typeof value !== 'string') {
    throw new Error(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new Error(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  return trimmed;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${label}必须是 ${allowed.join(' / ')} 之一。`);
  }
  return value as T;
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
      throw new Error(`共享上下文 payload.${path} 不能包含非有限数字。`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error('共享上下文 payload 不能包含循环引用。');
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
      throw new Error('共享上下文 payload 不能包含循环引用。');
    }
    if (Object.hasOwn(value, 'privateDraft') && value.privateDraft === true) {
      throw new Error('共享上下文严禁写入包含 privateDraft: true 的私有草稿。');
    }
    seen.add(value);
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) {
        throw new Error(`共享上下文 payload.${path}.${entryKey} 不能为 undefined。`);
      }
      assertJsonValue(entryValue, seen, `${path}.${entryKey}`);
    }
    seen.delete(value);
    return;
  }
  throw new Error(`共享上下文 payload.${path} 必须是合法 JSON 值。`);
}

function validatePayload(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error('共享上下文 payload 必须是纯 JSON 对象。');
  }
  for (const forbidden of FORBIDDEN_TOP_LEVEL_KEYS) {
    if (Object.hasOwn(value, forbidden)) {
      throw new Error(`共享上下文 payload 严禁包含顶层私有草稿字段 ${forbidden}。`);
    }
  }
  if (Object.hasOwn(value, 'privateDraft') && value.privateDraft === true) {
    throw new Error('共享上下文严禁写入包含 privateDraft: true 的私有草稿。');
  }
  const seen = new Set<object>([value]);
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      throw new Error(`共享上下文 payload.${entryKey} 不能为 undefined。`);
    }
    assertJsonValue(entryValue, seen, entryKey);
  }
  return value;
}

function normalizePrincipal(principal: ContextReadPrincipal): {
  taskId: string;
  projectId: string;
  upstreamTaskIds: string[];
} {
  if (!principal || typeof principal !== 'object') {
    throw new Error('读取主体不能为空。');
  }
  const taskId = nonEmptyText(principal.taskId, '读取主体任务 ID', 200);
  const projectId = nonEmptyText(principal.projectId, '读取主体项目 ID', 200);
  const upstreams = new Set<string>();
  if (principal.authorizedUpstreamTaskIds !== undefined) {
    if (!Array.isArray(principal.authorizedUpstreamTaskIds)) {
      throw new Error('已授权上游任务 ID 列表必须是数组。');
    }
    for (const upstreamId of principal.authorizedUpstreamTaskIds) {
      upstreams.add(nonEmptyText(upstreamId, '已授权上游任务 ID', 200));
    }
  }
  return { taskId, projectId, upstreamTaskIds: [...upstreams] };
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function validateEvidenceLineage(value: unknown): ContextEvidenceLineage {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw new Error('共享上下文 evidenceLineage 必须是纯 JSON 对象。');
  }
  const out: {
    sourceTaskId?: string;
    artifactSha?: string;
    approvalId?: string;
    derivedFromContextIds?: string[];
    reason?: string;
  } = {};
  if (value.sourceTaskId !== undefined && value.sourceTaskId !== null) {
    out.sourceTaskId = nonEmptyText(value.sourceTaskId, '血缘来源任务 ID', 200);
  }
  if (value.artifactSha !== undefined && value.artifactSha !== null) {
    out.artifactSha = nonEmptyText(value.artifactSha, '血缘产物 SHA', 128);
  }
  if (value.approvalId !== undefined && value.approvalId !== null) {
    out.approvalId = nonEmptyText(value.approvalId, '血缘审批 ID', 200);
  }
  if (value.reason !== undefined && value.reason !== null) {
    out.reason = nonEmptyText(value.reason, '血缘说明', 1000);
  }
  if (value.derivedFromContextIds !== undefined && value.derivedFromContextIds !== null) {
    if (!Array.isArray(value.derivedFromContextIds)) {
      throw new Error('血缘上游上下文 ID 列表必须是数组。');
    }
    const ids = new Set<string>();
    for (const item of value.derivedFromContextIds) {
      ids.add(nonEmptyText(item, '血缘上游上下文 ID', 200));
    }
    if (ids.size > 0) out.derivedFromContextIds = [...ids];
  }
  return out;
}

function recordOf(row: SharedContextRow): SharedContextRecord {
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    projectId: row.project_id,
    key: row.key,
    version: row.version,
    authorTaskId: row.author_task_id,
    payload: row.payload,
    visibility: row.visibility,
    kind: row.kind ?? 'fact',
    evidenceLineage: isPlainObject(row.evidence_lineage) ? (row.evidence_lineage as ContextEvidenceLineage) : {},
    supersededBy: row.superseded_by ?? null,
    supersededAt: row.superseded_at ? iso(row.superseded_at) : null,
    createdAt: iso(row.created_at),
  };
}

function isAuthorizedRecord(
  principal: { taskId: string; projectId: string; upstreamTaskIds: readonly string[] },
  record: SharedContextRecord,
): boolean {
  if (record.scope === 'project' && record.projectId === principal.projectId) {
    return true;
  }
  if (record.scope === 'task' && record.scopeId === principal.taskId) {
    return true;
  }
  if (
    record.scope === 'task'
    && record.projectId === principal.projectId
    && record.visibility === 'project_shared'
  ) {
    return true;
  }
  if (record.scope === 'task' && principal.upstreamTaskIds.includes(record.scopeId)) {
    return true;
  }
  return false;
}

/**
 * 外置共享上下文仓储。
 *
 * 所有写入均校验纯 JSON 对象并阻断 Agent 私有草稿字段；所有读取强制施加
 * 两级权限围栏（同项目共享、本任务、同项目显式 project_shared、已授权上游任务）。
 */
export class PgSharedContext {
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

  async writeContext(input: WriteSharedContextInput): Promise<SharedContextRecord> {
    if (!input || typeof input !== 'object') {
      throw new Error('写入共享上下文参数不能为空。');
    }
    const id = input.id === undefined ? randomUUID() : nonEmptyText(input.id, '上下文记录 ID', 200);
    const scope = oneOf(input.scope, CONTEXT_SCOPES, '上下文作用域');
    const scopeId = nonEmptyText(input.scopeId, '作用域目标 ID', 200);
    const projectId = nonEmptyText(input.projectId, '项目 ID', 200);
    if (scope === 'project' && scopeId !== projectId) {
      throw new Error('项目级共享上下文的 scopeId 必须与 projectId 一致。');
    }
    const key = nonEmptyText(input.key, '上下文键名', 200);
    const authorTaskId = input.authorTaskId === undefined || input.authorTaskId === null
      ? null
      : nonEmptyText(input.authorTaskId, '写入任务 ID', 200);
    const visibility = input.visibility === undefined
      ? 'scoped'
      : oneOf(input.visibility, CONTEXT_VISIBILITIES, '可见性');
    const kind = input.kind === undefined
      ? 'fact'
      : oneOf(input.kind, CONTEXT_KINDS, '上下文类型');
    const evidenceLineage = validateEvidenceLineage(input.evidenceLineage);
    const supersedesContextId = input.supersedesContextId === undefined
      ? null
      : nonEmptyText(input.supersedesContextId, '被替代上下文 ID', 200);
    const payload = validatePayload(input.payload);
    const serialized = JSON.stringify(payload);
    const serializedLineage = JSON.stringify(evidenceLineage);
    const lockScopeKey = JSON.stringify([scope, scopeId, key]);

    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [
        CONTEXT_VERSION_LOCK,
        lockScopeKey,
      ]);
      const { rows: [nextRow] } = await db.query<{ next_version: number | string }>(`
        SELECT COALESCE(MAX(version), 0) + 1 AS next_version
        FROM shared_contexts
        WHERE scope = $1 AND scope_id = $2 AND key = $3
      `, [scope, scopeId, key]);
      const nextVersion = Number(nextRow?.next_version ?? 1);
      const { rows: [inserted] } = await db.query<SharedContextRow>(`
        INSERT INTO shared_contexts(
          id, scope, scope_id, project_id, key, version, author_task_id, payload, visibility, kind, evidence_lineage
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb)
        RETURNING *
      `, [id, scope, scopeId, projectId, key, nextVersion, authorTaskId, serialized, visibility, kind, serializedLineage]);
      if (!inserted) {
        throw new Error('共享上下文写入失败。');
      }
      if (supersedesContextId) {
        await db.query(`
          UPDATE shared_contexts
          SET superseded_by = $2, superseded_at = now()
          WHERE id = $1 AND superseded_by IS NULL
        `, [supersedesContextId, id]);
      }
      return recordOf(inserted);
    });
  }

  async readAuthorizedContexts(
    principal: ContextReadPrincipal,
    query?: ReadSharedContextQuery,
  ): Promise<SharedContextRecord[]> {
    const caller = normalizePrincipal(principal);
    const params: unknown[] = [caller.projectId, caller.taskId, caller.upstreamTaskIds];
    const predicates: string[] = [
      `(
        (scope = 'project' AND project_id = $1)
        OR (scope = 'task' AND scope_id = $2)
        OR (scope = 'task' AND project_id = $1 AND visibility = 'project_shared')
        OR (scope = 'task' AND scope_id = ANY($3::text[]))
      )`,
    ];

    if (!query?.includeSuperseded) {
      predicates.push('superseded_by IS NULL');
    }
    if (query?.scope !== undefined) {
      params.push(oneOf(query.scope, CONTEXT_SCOPES, '查询作用域'));
      predicates.push(`scope = $${params.length}`);
    }
    if (query?.scopeId !== undefined) {
      params.push(nonEmptyText(query.scopeId, '查询作用域目标 ID', 200));
      predicates.push(`scope_id = $${params.length}`);
    }
    if (query?.key !== undefined) {
      params.push(nonEmptyText(query.key, '查询上下文键名', 200));
      predicates.push(`key = $${params.length}`);
    }
    if (query?.kind !== undefined) {
      params.push(oneOf(query.kind, CONTEXT_KINDS, '查询上下文类型'));
      predicates.push(`kind = $${params.length}`);
    }

    let limitClause = '';
    if (query?.limit !== undefined) {
      if (typeof query.limit !== 'number' || !Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 1000) {
        throw new Error('查询条数上限必须是 1 到 1000 的整数。');
      }
      params.push(query.limit);
      limitClause = ` LIMIT $${params.length}`;
    }

    const whereClause = predicates.join(' AND ');
    const sql = query?.latestOnly
      ? `
        SELECT * FROM (
          SELECT DISTINCT ON (scope, scope_id, key) *
          FROM shared_contexts
          WHERE ${whereClause}
          ORDER BY scope, scope_id, key, version DESC
        ) latest
        ORDER BY created_at DESC, version DESC, id ASC${limitClause}
      `
      : `
        SELECT *
        FROM shared_contexts
        WHERE ${whereClause}
        ORDER BY created_at DESC, version DESC, id ASC${limitClause}
      `;

    const { rows } = await this.pool.query<SharedContextRow>(sql, params);
    return rows.map(recordOf);
  }

  async assertCanReadContext(
    principal: ContextReadPrincipal,
    contextId: string,
  ): Promise<SharedContextRecord> {
    const caller = normalizePrincipal(principal);
    const id = nonEmptyText(contextId, '上下文记录 ID', 200);
    const { rows: [row] } = await this.pool.query<SharedContextRow>(
      'SELECT * FROM shared_contexts WHERE id = $1',
      [id],
    );
    if (!row) {
      throw new ContextMissing(`共享上下文 ${id} 不存在。`);
    }
    const record = recordOf(row);
    if (!isAuthorizedRecord(caller, record)) {
      throw new ContextAccessDenied(
        `任务 ${caller.taskId}（项目 ${caller.projectId}）无权读取共享上下文 ${id}。`,
      );
    }
    return record;
  }

  async supersedeContext(
    contextId: string,
    supersededBy = 'manual',
  ): Promise<SharedContextRecord> {
    const id = nonEmptyText(contextId, '上下文记录 ID', 200);
    const marker = nonEmptyText(supersededBy, '失效替代标记', 200);
    const { rows: [updated] } = await this.pool.query<SharedContextRow>(`
      UPDATE shared_contexts
      SET superseded_by = COALESCE(superseded_by, $2),
          superseded_at = COALESCE(superseded_at, now())
      WHERE id = $1
      RETURNING *
    `, [id, marker]);
    if (!updated) {
      throw new ContextMissing(`共享上下文 ${id} 不存在。`);
    }
    return recordOf(updated);
  }

  async supersedeByAuthorTasks(
    taskIds: readonly string[],
    supersededBy: string,
  ): Promise<number> {
    const uniqueIds = [...new Set(taskIds.map(t => t.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return 0;
    const marker = nonEmptyText(supersededBy, '失效替代标记', 200);
    const { rowCount } = await this.pool.query(`
      UPDATE shared_contexts
      SET superseded_by = $2, superseded_at = now()
      WHERE author_task_id = ANY($1::text[])
        AND superseded_by IS NULL
        AND (scope = 'project' OR visibility = 'project_shared')
    `, [uniqueIds, marker]);
    return rowCount ?? 0;
  }

  async deleteContext(contextId: string): Promise<{ readonly id: string; readonly deleted: boolean }> {
    const id = nonEmptyText(contextId, '上下文记录 ID', 200);
    const { rowCount } = await this.pool.query('DELETE FROM shared_contexts WHERE id = $1', [id]);
    return { id, deleted: (rowCount ?? 0) > 0 };
  }
}
