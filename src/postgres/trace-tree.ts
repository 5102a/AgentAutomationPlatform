import type { Pool, PoolClient } from 'pg';
import type { GoalSpec, TaskStatus } from '@aap/sdk';
import type { ApprovalKind, ApprovalStatus } from './approvals.ts';
import type { OperationStatus } from './ledger.ts';
import { TaskMissing } from './tasks.ts';

export interface TraceTreeRoutingSummary {
  readonly profile: string;
  readonly rule: string;
  readonly decisionDigest: string;
  readonly totalCostMinor: number;
  readonly totalSteps: number;
}

export interface TraceTreeApprovalItem {
  readonly id: string;
  readonly kind: ApprovalKind;
  readonly title: string;
  readonly status: ApprovalStatus;
  readonly decisionBy: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface TraceTreeExternalReceipt {
  readonly key: string;
  readonly externalRequestId: string | null;
  readonly authorizationId: string;
  readonly action: string;
  readonly scope: string;
  readonly status: OperationStatus;
  readonly reservedMinor: number;
  readonly settledMinor: number | null;
  readonly receiptId: string | null;
  readonly updatedAt: string;
}

export interface TraceTreeCostSummary {
  readonly estimatedRoutingCostMinor: number;
  readonly ledgerReservedMinor: number;
  readonly ledgerSettledMinor: number;
  readonly externalOperationCount: number;
  readonly approvalCount: number;
  readonly pendingApprovalCount: number;
}

export interface TraceTreeNode {
  readonly taskId: string;
  readonly parentTaskId: string | null;
  readonly depth: number;
  readonly title: string;
  readonly workflow: string;
  readonly status: TaskStatus;
  readonly version: number;
  readonly goal: GoalSpec | null;
  readonly delivery: {
    readonly artifactId: string;
    readonly sha256: string;
    readonly summary: string | null;
  } | null;
  /** 当前计划版本的步骤数。 */
  readonly stepCount: number;
  /** 该任务全部版本的追加事件数。 */
  readonly eventCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly routing: TraceTreeRoutingSummary | null;
  readonly codeArtifacts: {
    readonly commitSha: string | null;
    readonly branch: string | null;
    readonly reviewReadyToMerge: boolean | null;
    readonly p0Count: number | null;
  };
  readonly approvals: readonly TraceTreeApprovalItem[];
  readonly operationKeys: readonly string[];
}

export interface TraceTreeSnapshot {
  readonly rootTaskId: string;
  readonly nodes: readonly TraceTreeNode[];
  readonly externalReceipts: readonly TraceTreeExternalReceipt[];
  readonly costSummary: TraceTreeCostSummary;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_NODES = 200;
const MAX_DEPTH_LIMIT = 64;
const MAX_NODE_LIMIT = 5000;
const KEY_DEPTH_LIMIT = 8;
const IN_FLIGHT: readonly OperationStatus[] = ['reserved', 'dispatching', 'unknown'];

interface NodeRef {
  taskId: string;
  parentTaskId: string | null;
  depth: number;
}

interface CodeArtifactsDraft {
  commitSha: string | null;
  branch: string | null;
  reviewReadyToMerge: boolean | null;
  p0Count: number | null;
}

interface NodeDraft extends CodeArtifactsDraft {
  taskId: string;
  parentTaskId: string | null;
  depth: number;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  goal: GoalSpec | null;
  delivery: TraceTreeNode['delivery'];
  stepCount: number;
  eventCount: number;
  createdAt: string;
  updatedAt: string;
  routing: TraceTreeRoutingSummary | null;
  approvals: TraceTreeApprovalItem[];
  operationKeys: Set<string>;
}

interface TaskRow {
  id: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  goal: unknown;
  stepCount: string | number;
  eventCount: string | number;
  createdAt: Date;
  updatedAt: Date;
}

interface DelegationRow {
  parentTaskId: string;
  childTaskId: string;
}

interface DeliveryRow {
  taskId: string;
  output: unknown;
}

interface ContextRow {
  scopeId: string;
  key: string;
  payload: unknown;
}

interface ApprovalRow {
  id: string;
  taskId: string;
  kind: ApprovalKind;
  title: string;
  status: ApprovalStatus;
  decisionBy: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

interface EventRow {
  taskId: string;
  data: unknown;
}

interface OperationRow {
  key: string;
  authorizationId: string;
  action: string;
  scope: string;
  status: OperationStatus;
  amountMinor: string | number;
  settledMinor: string | number | null;
  externalRequestId: string | null;
  receiptId: string | null;
  updatedAt: Date;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 只接受原样字符串，绝不裁剪：摘要、幂等键与分支名必须按存储字节回读。
function exactText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length >= 1 && value.length <= max ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function minorOf(value: string | number | null): number | null {
  if (value === null) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function optionInteger(value: unknown, fallback: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${label}必须是 1 到 ${max} 的整数。`);
  }
  return value;
}

function goalOf(value: unknown): GoalSpec | null {
  if (!isPlain(value)) return null;
  const objective = exactText(value.objective, 4000);
  const acceptance = value.acceptance;
  if (objective === null) return null;
  if (!Array.isArray(acceptance) || !acceptance.every(item => typeof item === 'string')) return null;
  const constraints = value.constraints;
  if (constraints !== undefined && (!Array.isArray(constraints) || !constraints.every(item => typeof item === 'string'))) {
    return null;
  }
  return {
    objective,
    acceptance: [...acceptance],
    ...(constraints === undefined ? {} : { constraints: [...constraints] }),
  };
}

function deliveryOf(output: unknown): TraceTreeNode['delivery'] {
  if (!isPlain(output)) return null;
  const artifactId = exactText(output.artifactId, 500);
  const sha256 = exactText(output.sha256, 200);
  if (artifactId === null || sha256 === null) return null;
  const summary = exactText(output.summary, 2000);
  return { artifactId, sha256, summary };
}

// 只按 lead-routing-decision-v1 的公开字段抽取摘要；结构不符或脏数据一律返回 null，
// 绝不把原始 payload 透出（其中可能混入内部备注）。
function routingOf(payload: unknown): TraceTreeRoutingSummary | null {
  if (!isPlain(payload)) return null;
  const profile = exactText(payload.profile, 40);
  const rule = exactText(payload.rule, 200);
  const decisionDigest = exactText(payload.decisionDigest, 200);
  const totalCostMinor = nonNegativeInteger(payload.totalCostMinor);
  const totalSteps = nonNegativeInteger(payload.totalSteps);
  if (profile === null || rule === null || decisionDigest === null
      || totalCostMinor === null || totalSteps === null) {
    return null;
  }
  return { profile, rule, decisionDigest, totalCostMinor, totalSteps };
}

const CODE_ARTIFACT_FIELDS = ['codeArtifacts', 'code_artifacts'] as const;

// 代码关联信息只取白名单字段：提交 SHA、分支、是否可合入与 P0 数。
function applyCodeArtifacts(source: unknown, into: CodeArtifactsDraft): void {
  if (!isPlain(source)) return;
  const scopes: Record<string, unknown>[] = [source];
  for (const nested of CODE_ARTIFACT_FIELDS) {
    if (isPlain(source[nested])) scopes.push(source[nested]);
  }
  for (const scope of scopes) {
    if (into.commitSha === null) into.commitSha = exactText(scope.commitSha, 200);
    if (into.branch === null) into.branch = exactText(scope.branch, 200);
    if (into.reviewReadyToMerge === null && typeof scope.reviewReadyToMerge === 'boolean') {
      into.reviewReadyToMerge = scope.reviewReadyToMerge;
    }
    if (into.p0Count === null) into.p0Count = nonNegativeInteger(scope.p0Count);
  }
}

// 操作键可能声明在事件负载或共享上下文的任意嵌套层里；只在已知键名下取字符串，
// 深度与宽度均有上限，遇到循环引用（JSONB 不会有，防御手写对象）也不会爆栈。
function collectOperationKeys(value: unknown, into: Set<string>, depth = 0): void {
  if (depth > KEY_DEPTH_LIMIT || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 500)) collectOperationKeys(item, into, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'operationKey') {
      const declared = exactText(entry, 200);
      if (declared !== null) into.add(declared);
      continue;
    }
    if (key === 'operationKeys' && Array.isArray(entry)) {
      for (const item of entry.slice(0, 200)) {
        const declared = exactText(item, 200);
        if (declared !== null) into.add(declared);
      }
      continue;
    }
    collectOperationKeys(entry, into, depth + 1);
  }
}

/**
 * 全链路只读 Trace 钻取聚合仓储。
 *
 * 以根任务为起点沿 `task_delegations` 做确定性广度优先遍历（visited 防环、
 * 深度与节点数双重上限），再把每个节点的计划、交付物哈希、路由决策摘要、
 * 代码关联、人工审批与声明的外部操作键聚合起来，最后一次性对照账本给出
 * 外部权威回执与成本汇总。
 *
 * 只读保证：整次读取运行在 `REPEATABLE READ READ ONLY` 事务里，只发 SELECT，
 * 任何写操作都会被 PostgreSQL 拒绝；共享上下文只抽取白名单字段，绝不透出
 * 私有草稿、原始 payload 或敏感凭据。
 */
export class PgTraceTree {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async readTraceTree(
    rootTaskId: string,
    options: { maxDepth?: number; maxNodes?: number } = {},
  ): Promise<TraceTreeSnapshot> {
    if (typeof rootTaskId !== 'string' || !UUID.test(rootTaskId)) {
      // 非 UUID 的标识不可能对应任何任务，与根任务缺失同样处理。
      throw new TaskMissing('任务不存在。');
    }
    const rootId = rootTaskId;
    const maxDepth = optionInteger(options.maxDepth, DEFAULT_MAX_DEPTH, MAX_DEPTH_LIMIT, '最大深度');
    const maxNodes = optionInteger(options.maxNodes, DEFAULT_MAX_NODES, MAX_NODE_LIMIT, '节点上限');

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows: [root] } = await db.query<{ id: string }>('SELECT id FROM tasks WHERE id=$1', [rootId]);
      if (!root) throw new TaskMissing('任务不存在。');

      const refs = await this.walkTree(db, rootId, maxDepth, maxNodes);
      const ids = refs.map(ref => ref.taskId);
      const nodeIds = new Set(ids);

      const { rows: taskRows } = await db.query<TaskRow>(`
        SELECT t.id, t.title, t.workflow, t.status, t.version, p.goal,
          (SELECT count(*) FROM steps s WHERE s.task_id=t.id AND s.version=t.version) AS "stepCount",
          (SELECT count(*) FROM task_events e WHERE e.task_id=t.id) AS "eventCount",
          t.created_at AS "createdAt", t.updated_at AS "updatedAt"
        FROM tasks t
        LEFT JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.id = ANY($1::uuid[])
      `, [ids]);
      const tasksById = new Map(taskRows.map(row => [row.id, row]));

      const { rows: deliveryRows } = await db.query<DeliveryRow>(`
        SELECT t.id AS "taskId", s.output
        FROM tasks t
        JOIN plans p ON p.task_id=t.id AND p.version=t.version
        JOIN steps s ON s.task_id=p.task_id AND s.version=p.version AND s.key=p.delivery_step
        WHERE t.id = ANY($1::uuid[]) AND s.status='done'
      `, [ids]);
      const deliveryByTask = new Map(deliveryRows.map(row => [row.taskId, row.output]));

      // 该任务自身写入的上下文，以及显式以本根任务为 rootTaskId 的上下文。
      const { rows: contextRows } = await db.query<ContextRow>(`
        SELECT scope_id AS "scopeId", key, payload
        FROM shared_contexts
        WHERE (scope='task' AND scope_id = ANY($1::text[])) OR payload->>'rootTaskId' = $2
        ORDER BY created_at DESC, version DESC, id ASC
      `, [ids, rootId]);

      const { rows: approvalRows } = await db.query<ApprovalRow>(`
        SELECT id, task_id AS "taskId", kind, title, status, decision_by AS "decisionBy",
          created_at AS "createdAt", decided_at AS "decidedAt"
        FROM approval_requests
        WHERE task_id = ANY($1::text[])
        ORDER BY created_at ASC, id ASC
      `, [ids]);

      const { rows: eventRows } = await db.query<EventRow>(`
        SELECT task_id AS "taskId", data FROM task_events
        WHERE task_id = ANY($1::uuid[])
        ORDER BY task_id, seq
      `, [ids]);

      const drafts = new Map<string, NodeDraft>();
      for (const ref of refs) {
        const row = tasksById.get(ref.taskId);
        if (!row) continue;
        drafts.set(ref.taskId, {
          taskId: row.id,
          parentTaskId: ref.parentTaskId,
          depth: ref.depth,
          title: row.title,
          workflow: row.workflow,
          status: row.status,
          version: row.version,
          goal: goalOf(row.goal),
          delivery: deliveryOf(deliveryByTask.get(row.id) ?? null),
          stepCount: Number(row.stepCount),
          eventCount: Number(row.eventCount),
          createdAt: iso(row.createdAt),
          updatedAt: iso(row.updatedAt),
          routing: null,
          commitSha: null,
          branch: null,
          reviewReadyToMerge: null,
          p0Count: null,
          approvals: [],
          operationKeys: new Set<string>(),
        });
      }

      // 每个节点只认最新一条 routing_decision；更旧或结构非法的记录不参与回填。
      const routingResolved = new Set<string>();
      for (const row of contextRows) {
        const owner = nodeIds.has(row.scopeId)
          ? row.scopeId
          : isPlain(row.payload) && row.payload.rootTaskId === rootId ? rootId : null;
        if (owner === null) continue;
        const draft = drafts.get(owner);
        if (!draft) continue;
        if (row.key === 'routing_decision' && !routingResolved.has(owner)) {
          const routing = routingOf(row.payload);
          // 结构非法的历史记录跳过，继续找下一条合法决策，而不是把摘要判成空。
          if (routing !== null) {
            routingResolved.add(owner);
            draft.routing = routing;
          }
        }
        applyCodeArtifacts(row.payload, draft);
        collectOperationKeys(row.payload, draft.operationKeys);
      }

      // 交付摘要也可能携带代码关联字段（旧流程），在上下文之后补缺。
      for (const [taskId, output] of deliveryByTask) {
        const draft = drafts.get(taskId);
        if (draft) applyCodeArtifacts(output, draft);
      }

      for (const row of eventRows) {
        const draft = drafts.get(row.taskId);
        if (draft) collectOperationKeys(row.data, draft.operationKeys);
      }

      for (const row of approvalRows) {
        const draft = drafts.get(row.taskId);
        if (!draft) continue;
        draft.approvals.push({
          id: row.id,
          kind: row.kind,
          title: row.title,
          status: row.status,
          decisionBy: row.decisionBy,
          createdAt: iso(row.createdAt),
          decidedAt: row.decidedAt === null ? null : iso(row.decidedAt),
        });
      }

      const nodes = [...drafts.values()]
        .map(draft => ({
          taskId: draft.taskId,
          parentTaskId: draft.parentTaskId,
          depth: draft.depth,
          title: draft.title,
          workflow: draft.workflow,
          status: draft.status,
          version: draft.version,
          goal: draft.goal,
          delivery: draft.delivery,
          stepCount: draft.stepCount,
          eventCount: draft.eventCount,
          createdAt: draft.createdAt,
          updatedAt: draft.updatedAt,
          routing: draft.routing,
          codeArtifacts: {
            commitSha: draft.commitSha,
            branch: draft.branch,
            reviewReadyToMerge: draft.reviewReadyToMerge,
            p0Count: draft.p0Count,
          },
          approvals: [...draft.approvals].sort((left, right) =>
            compare(left.createdAt, right.createdAt) || compare(left.id, right.id)),
          operationKeys: [...draft.operationKeys].sort(compare),
        }))
        .sort((left, right) =>
          left.depth - right.depth
          || compare(left.createdAt, right.createdAt)
          || compare(left.taskId, right.taskId));

      const declaredKeys = new Set<string>();
      for (const node of nodes) for (const key of node.operationKeys) declaredKeys.add(key);
      const operations = await this.readOperations(db, [...declaredKeys].sort(compare));

      const externalReceipts: TraceTreeExternalReceipt[] = operations.map(row => ({
        key: row.key,
        externalRequestId: row.externalRequestId,
        authorizationId: row.authorizationId,
        action: row.action,
        scope: row.scope,
        status: row.status,
        reservedMinor: minorOf(row.amountMinor) ?? 0,
        settledMinor: minorOf(row.settledMinor),
        receiptId: row.receiptId,
        updatedAt: iso(row.updatedAt),
      }));

      let estimatedRoutingCostMinor = 0;
      for (const node of nodes) estimatedRoutingCostMinor += node.routing?.totalCostMinor ?? 0;
      let ledgerReservedMinor = 0;
      let ledgerSettledMinor = 0;
      for (const row of operations) {
        if (IN_FLIGHT.includes(row.status)) ledgerReservedMinor += minorOf(row.amountMinor) ?? 0;
        ledgerSettledMinor += minorOf(row.settledMinor) ?? 0;
      }
      const approvalCount = nodes.reduce((sum, node) => sum + node.approvals.length, 0);
      const pendingApprovalCount = nodes.reduce(
        (sum, node) => sum + node.approvals.filter(item => item.status === 'pending').length, 0);

      await db.query('COMMIT');
      return {
        rootTaskId: rootId,
        nodes,
        externalReceipts,
        costSummary: {
          estimatedRoutingCostMinor,
          ledgerReservedMinor,
          ledgerSettledMinor,
          externalOperationCount: externalReceipts.length,
          approvalCount,
          pendingApprovalCount,
        },
      };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /** 确定性广度优先：同层按父任务顺序、父任务内按委派时间与子任务 ID 排序。 */
  private async walkTree(db: PoolClient, rootId: string, maxDepth: number, maxNodes: number) {
    const refs: NodeRef[] = [{ taskId: rootId, parentTaskId: null, depth: 0 }];
    const visited = new Set<string>([rootId]);
    let frontier = [rootId];
    let depth = 0;
    while (frontier.length > 0 && refs.length < maxNodes && depth < maxDepth) {
      const { rows } = await db.query<DelegationRow>(`
        SELECT parent_task_id AS "parentTaskId", child_task_id AS "childTaskId"
        FROM task_delegations
        WHERE parent_task_id = ANY($1::uuid[])
        ORDER BY parent_task_id, created_at, child_task_id
      `, [frontier]);
      const childrenOf = new Map<string, string[]>();
      for (const row of rows) {
        const list = childrenOf.get(row.parentTaskId);
        if (list) list.push(row.childTaskId);
        else childrenOf.set(row.parentTaskId, [row.childTaskId]);
      }
      const next: string[] = [];
      for (const parent of frontier) {
        for (const child of childrenOf.get(parent) ?? []) {
          if (visited.has(child)) continue;
          if (refs.length >= maxNodes) break;
          visited.add(child);
          refs.push({ taskId: child, parentTaskId: parent, depth: depth + 1 });
          next.push(child);
        }
        if (refs.length >= maxNodes) break;
      }
      frontier = next;
      depth += 1;
    }
    return refs;
  }

  private async readOperations(db: PoolClient, keys: readonly string[]) {
    if (keys.length === 0) return [] as OperationRow[];
    const { rows } = await db.query<OperationRow>(`
      SELECT o.idempotency_key AS key, o.authorization_id AS "authorizationId", o.action, o.scope,
        o.status, o.amount_minor AS "amountMinor", o.settled_minor AS "settledMinor",
        o.external_request_id AS "externalRequestId",
        COALESCE(o.receipt_id, (
          SELECT r.external_receipt_id FROM ledger_receipts r
          WHERE r.idempotency_key = o.idempotency_key
          ORDER BY r.created_at DESC, r.external_receipt_id DESC
          LIMIT 1
        )) AS "receiptId",
        o.updated_at AS "updatedAt"
      FROM ledger_operations o
      WHERE o.idempotency_key = ANY($1::text[])
      ORDER BY o.idempotency_key
    `, [keys]);
    return rows;
  }
}
