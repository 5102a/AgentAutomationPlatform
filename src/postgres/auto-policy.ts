import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { DEFAULT_GIT_AUTHORITY_ACTIONS } from '../execution/authority-adapters.ts';
import { DEFAULT_ACP_ALLOWED_ACTIONS } from '../execution/external-action.ts';

/**
 * 低风险可逆任务分级自动放行策略（M3 / v12 板块 ②）。
 *
 * 三条必须分开理解的约束：
 *
 * 1. **硬红线在代码里，不在策略表里**：`isIrreversibleSideEffect` 命中即永久豁免自动放行，
 *    即使策略行把 `enabled` 置为 `true`、连续达标次数与预算全部满足，也只记录
 *    `blocked_irreversible` 审计并返回拒绝。涉及支付、对外发布、外部权威写、Webhook、
 *    发版激活、Git 推送等不可逆外部副作用的任务永远强制人工审批。词表直接引用生产适配器的
 *    默认动作白名单（ACP 与 Git 权威适配器），生产新增动作不会静默漏判。
 *
 * 1b. **绝不轻信调用方自报**：`evaluateAutoRelease` 在评估事务内沿 `task_delegations`
 *    递归核对整棵委派子树——外部动作类审批、不可逆工作流、声明的 `operationKey` 任一命中，
 *    或任务本身查无记录无法核实，都按不可逆红线阻断。
 *
 * 2. **一键收紧必须立即生效**：`freezeAll` 同时把单行全局开关 `auto_release_control.global_freeze`
 *    与全部策略行的 `emergency_freeze` 置位。全局开关覆盖尚无策略行、随后才新建策略的工作流，
 *    因此熔断不依赖“某人记得逐行置位”。
 *
 * 判定顺序 fail-closed：不可逆红线（调用方自报 + 数据库委派子树核查）→ 未启用 → 熔断 →
 * 验收未通过 → 超预算 → 连续达标不足 → 放行。每次判定（含拒绝）都在 `auto_release_audit`
 * 留下只追加、不可篡改的审计记录。
 */

export type AutoReleaseDecision =
  | 'auto_approved'
  | 'manual_required'
  | 'blocked_irreversible'
  | 'blocked_frozen';

export interface AutoReleasePolicy {
  readonly workflow: string;
  readonly enabled: boolean;
  readonly minConsecutivePasses: number;
  readonly maxCostMinor: number;
  readonly requireCleanVerification: boolean;
  readonly emergencyFreeze: boolean;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AutoReleaseControl {
  readonly globalFreeze: boolean;
  readonly freezeReason: string | null;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface AutoReleaseAuditRecord {
  readonly id: string;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly workflow: string;
  readonly decision: AutoReleaseDecision;
  readonly reason: string;
  readonly consecutivePasses: number;
  readonly estimatedCostMinor: number;
  readonly createdAt: string;
}

export interface IrreversibleSideEffectInput {
  readonly workflow: string;
  readonly hasExternalSideEffect?: boolean;
  readonly approvalKind?: string;
  readonly actions?: readonly string[];
}

export interface UpsertPolicyInput {
  readonly workflow: string;
  readonly enabled?: boolean;
  readonly minConsecutivePasses: number;
  /** 单位：分（minor units），非负安全整数。 */
  readonly maxCostMinor: number;
  readonly requireCleanVerification?: boolean;
  /** 缺省时新建为 `false`；更新时保持既有值，避免普通编辑静默解除熔断。 */
  readonly emergencyFreeze?: boolean;
  readonly updatedBy: string;
}

export interface EvaluateAutoReleaseInput extends IrreversibleSideEffectInput {
  readonly taskId: string;
  readonly taskVersion: number;
  readonly verificationPassed: boolean;
  readonly estimatedCostMinor?: number;
}

export interface AutoReleaseVerdict {
  readonly allowed: boolean;
  readonly decision: AutoReleaseDecision;
  readonly reason: string;
  readonly consecutivePasses: number;
  readonly estimatedCostMinor: number;
  readonly auditId: string;
  readonly policy: AutoReleasePolicy | null;
}

export interface FreezeOutcome {
  readonly control: AutoReleaseControl;
  readonly affectedPolicies: number;
}

/** 校验并归一化后的判定入参；供 `evaluateAutoRelease` 与 `autoReleaseAtomically` 共用。 */
interface ParsedEvaluateInput {
  taskId: string;
  taskVersion: number;
  workflow: string;
  verificationPassed: boolean;
  estimatedCostMinor: number;
  /** 调用方自报命中不可逆红线（只允许加严，不允许放宽）。 */
  selfReported: boolean;
}

/**
 * 判定入参的 fail-closed 校验。参数非法直接抛 `AutoPolicyError`：调用方不得把异常
 * 当成“可以继续”，也不得在异常后自行放行。
 */
function parseEvaluateInput(input: EvaluateAutoReleaseInput): ParsedEvaluateInput {
  if (!input || typeof input !== 'object') {
    throw new AutoPolicyError('自动放行判定参数不能为空。');
  }
  const taskId = text(input.taskId, '任务 ID', 200);
  if (!UUID.test(taskId)) {
    throw new AutoPolicyError('任务 ID 必须是 36 位小写 UUID。');
  }
  const taskVersion = integer(input.taskVersion, '任务版本', 1, 2147483647);
  const workflow = text(input.workflow, '工作流', MAX_WORKFLOW_CHARS);
  const verificationPassed = boolean(input.verificationPassed, '验收是否通过');
  const estimatedCostMinor = input.estimatedCostMinor === undefined
    ? 0
    : integer(input.estimatedCostMinor, '预估成本（分）', 0, MAX_COST_MINOR);

  // 调用方自报只能“加严”：声明了外部副作用或不可逆审批/动作即直接判定不可逆。
  const selfReported = isIrreversibleSideEffect({
    workflow,
    ...(input.hasExternalSideEffect === undefined ? {} : { hasExternalSideEffect: input.hasExternalSideEffect }),
    ...(input.approvalKind === undefined ? {} : { approvalKind: input.approvalKind }),
    ...(input.actions === undefined ? {} : { actions: input.actions }),
  });
  return { taskId, taskVersion, workflow, verificationPassed, estimatedCostMinor, selfReported };
}

export class AutoPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutoPolicyError';
  }
}

// 92614001 迁移、92614002 RSI、92614003 委派、92614004 图、92614005..92614008 账本、
// 92614009 共享上下文、92614010 审批、92614011 共享资源锁；自动放行策略表独占 92614012。
// 整个策略域（含一键熔断）只用一个双参键 (92614012, 1)：单参 bigint 锁与双参 (int, int)
// 锁属于不同键空间，混用会让熔断与策略写入互不阻塞（曾因此出现 P2 锁键空间不一致）。
const POLICY_LOCK = 92614012;
const POLICY_LOCK_KEY = 1;

/**
 * 锁键对外导出：HTTP 入口曾自行加会话锁，必须证明两边用的是同一组键。
 * 单参 bigint 锁与双参 (int, int) 锁是两个互不相交的键空间，写岔不会让任何
 * 功能测试失败，却会让熔断与策略写入互不阻塞。
 */
export const AUTO_POLICY_LOCK = POLICY_LOCK;
export const AUTO_POLICY_LOCK_KEY = POLICY_LOCK_KEY;

/** 递归核对委派子树的深度上限：防止异常数据（环、超长链）把判定拖成无界查询。 */
const MAX_SUBTREE_DEPTH = 32;

/**
 * 追加的不可逆前缀：生产适配器已落地、但旧词表漏掉的动作族。
 *
 * `acp.settle-payment` 归一化后是 `acp.settle.payment`，旧词表只有 `acp.pay`；
 * `git.tag` 旧词表只有 `git.push`。两条都是真实生产动作，漏判即等于放行了
 * 付款与打标签。
 */
const IRREVERSIBLE_PREFIX_ADDITIONS: readonly string[] = ['acp.settle', 'git.tag'];

/**
 * 不可逆外部副作用词表；命中即永久豁免自动放行（大小写不敏感）。
 *
 * 末尾两项直接取自生产适配器的默认动作白名单（ACP 权威适配器与 Git 权威适配器），
 * 归一化后并入前缀表：适配器新增动作时这里自动跟随，不会出现「生产能发但红线不认识」
 * 的漏判。Webhook 由 `webhook.` 前缀统一覆盖。
 */
const IRREVERSIBLE_PREFIXES: readonly string[] = [
  'git.push',
  'webhook.',
  'acp.publish',
  'acp.pay',
  'acp.confirm',
  'release.activate',
  'external.',
  ...IRREVERSIBLE_PREFIX_ADDITIONS,
  ...DEFAULT_ACP_ALLOWED_ACTIONS.map(normalizeMarker),
  ...DEFAULT_GIT_AUTHORITY_ACTIONS.map(normalizeMarker),
];

/** 这些审批类型本身就代表不可逆外部动作，命中即豁免。 */
const IRREVERSIBLE_APPROVAL_KINDS: readonly string[] = ['external_action', 'release_activate'];

/** 数据库中证明「已声明外部副作用」的载荷键：与 Trace 钻取的 operationKey 口径一致。 */
const DECLARED_OPERATION_KEY_PATH = '$.**.operationKey';
const DECLARED_OPERATION_KEYS_PATH = '$.**.operationKeys[*]';

const MAX_WORKFLOW_CHARS = 200;
const MAX_ACTOR_CHARS = 200;
const MAX_REASON_CHARS = 2000;
const MAX_COST_MINOR = 2147483647;
const MAX_PASSES = 100;
const HISTORY_SCAN_LIMIT = 200;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

interface PolicyRow {
  workflow: string;
  enabled: boolean;
  min_consecutive_passes: number;
  max_cost_minor: number;
  require_clean_verification: boolean;
  emergency_freeze: boolean;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ControlRow {
  global_freeze: boolean;
  freeze_reason: string | null;
  updated_by: string;
  updated_at: Date | string;
}

interface AuditRow {
  id: string;
  task_id: string;
  task_version: number;
  workflow: string;
  decision: AutoReleaseDecision;
  reason: string;
  consecutive_passes: number;
  estimated_cost_minor: number;
  created_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function policyOf(row: PolicyRow): AutoReleasePolicy {
  return {
    workflow: row.workflow,
    enabled: row.enabled,
    minConsecutivePasses: row.min_consecutive_passes,
    maxCostMinor: row.max_cost_minor,
    requireCleanVerification: row.require_clean_verification,
    emergencyFreeze: row.emergency_freeze,
    updatedBy: row.updated_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function controlOf(row: ControlRow): AutoReleaseControl {
  return {
    globalFreeze: row.global_freeze,
    freezeReason: row.freeze_reason,
    updatedBy: row.updated_by,
    updatedAt: iso(row.updated_at),
  };
}

function auditOf(row: AuditRow): AutoReleaseAuditRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    taskVersion: row.task_version,
    workflow: row.workflow,
    decision: row.decision,
    reason: row.reason,
    consecutivePasses: row.consecutive_passes,
    estimatedCostMinor: row.estimated_cost_minor,
    createdAt: iso(row.created_at),
  };
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') {
    throw new AutoPolicyError(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new AutoPolicyError(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  return trimmed;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AutoPolicyError(`${label}必须是 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new AutoPolicyError(`${label}必须是布尔值。`);
  }
  return value;
}

/**
 * 归一化工作流名或动作名：小写，把 `:`、`/`、`\`、`~`、空白、`-`、`_` 统一成 `.`，
 * 再合并连续 `.` 并去掉首尾点，使 `git.push-ref`、`git/push`、`Git.Push`、
 * `acp::settle payment`、`acp.settle_payment` 这类写法都无法绕过前缀判定。
 *
 * `_` 按分隔符处理是有意的：它只会让更多写法命中红线（过度阻断），而把它当标识符
 * 一部分会漏掉 `acp.settle_payment` 这类变体。红线宁严不松。
 */
function normalizeMarker(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\\/:~_\s-]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

/**
 * 前缀按 `.` 分段整体匹配，且必须落在分段边界上：`git.tagger` 不是 `git.tag`，
 * `acp.settler` 不是 `acp.settle`，`acp.payments` 不是 `acp.pay`。
 *
 * 以 `.` 结尾的前缀（`webhook.`、`external.`）是命名空间：命名空间本身或其下任意
 * 动作都命中。
 */
function matchesPrefix(segments: readonly string[], prefix: string): boolean {
  const namespace = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix;
  const wanted = namespace.split('.').filter(part => part.length > 0);
  if (wanted.length === 0) {
    return false;
  }
  for (let start = 0; start + wanted.length <= segments.length; start += 1) {
    if (wanted.every((part, offset) => segments[start + offset] === part)) {
      return true;
    }
  }
  return false;
}

function hasIrreversibleMarker(value: string): boolean {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  const normalized = normalizeMarker(value);
  if (normalized.length === 0) {
    return false;
  }
  const segments = normalized.split('.');
  return IRREVERSIBLE_PREFIXES.some(prefix => matchesPrefix(segments, prefix));
}

/**
 * 判定结果与人类可读理由：数据库核查与调用方自报共用同一条阻断口径。
 */
interface IrreversibleFinding {
  readonly irreversible: boolean;
  readonly reason: string;
}

interface SubtreeTaskRow {
  task_id: string;
  workflow: string;
  depth: number;
}

interface SubtreeFindingRow {
  task_id: string;
  source: string;
}

/**
 * 在评估事务内核对真实数据库状态，绝不轻信调用方自报的 `hasExternalSideEffect`。
 *
 * 核对范围是「当前任务 + 沿 `task_delegations` 递归的全部子任务」，因为父任务本身
 * 工作流可能完全普通（如 `local.jsonl-summary.v1`），不可逆副作用却发生在它的委派子树里。
 *
 * 命中任一条即不可逆：
 * 1. 任一节点在 `approval_requests` 中有 `external_action` / `release_activate` 记录；
 * 2. 任一节点的工作流名命中不可逆词表；
 * 3. 任一节点在 `task_events.data` 或 `shared_contexts.payload` 里声明了 `operationKey`
 *    （指向 `ledger_operations` 的外部副作用）。
 *
 * 当前任务查无记录时返回 fail-closed 结论：无法核实即不放行。
 */
async function inspectTaskTree(
  db: PoolClient,
  taskId: string,
): Promise<IrreversibleFinding> {
  const { rows: [root] } = await db.query<{ workflow: string }>(
    'SELECT workflow FROM tasks WHERE id = $1::uuid', [taskId]);
  if (!root) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 在数据库中不存在，无法核实是否存在外部副作用，按不可逆处理（fail-closed）。`,
    };
  }

  // 递归收集委派子树。`task_delegations.child_task_id` 有 UNIQUE 约束，正常数据是一棵森林；
  // 这里仍按 (task_id, depth) 做 UNION 去重，避免历史脏数据（同一子任务多条委派、自环）
  // 让行数按路径数膨胀——深度 32 时按路径去重最坏可到 2^32 行，等于把判定拖死。
  // 按 (task_id, depth) 去重后每层至多「子树节点数」行，环与自环由深度上限截断。
  const { rows: tree } = await db.query<SubtreeTaskRow>(`
    WITH RECURSIVE subtree(task_id, depth) AS (
      SELECT $1::uuid, 0
      UNION
      SELECT d.child_task_id, s.depth + 1
      FROM subtree s
      JOIN task_delegations d ON d.parent_task_id = s.task_id
      WHERE s.depth < $2::int
    )
    SELECT t.id AS task_id, t.workflow, min(s.depth) AS depth
    FROM subtree s
    JOIN tasks t ON t.id = s.task_id
    GROUP BY t.id, t.workflow
    ORDER BY depth, t.id
  `, [taskId, MAX_SUBTREE_DEPTH]);

  // 子树里引用了但已被删除的任务同样无法核实，按不可逆处理。
  if (tree.length === 0) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树为空或已失效，无法核实是否存在外部副作用，按不可逆处理（fail-closed）。`,
    };
  }
  // 深度截断意味着更深的节点没被核查：未核实的部分按不可逆处理，绝不静默截断放行。
  const deepest = tree.filter(row => Number(row.depth) >= MAX_SUBTREE_DEPTH).map(row => row.task_id);
  if (deepest.length > 0) {
    const { rowCount } = await db.query(
      'SELECT 1 FROM task_delegations WHERE parent_task_id = ANY($1::uuid[]) LIMIT 1', [deepest]);
    if (rowCount && rowCount > 0) {
      return {
        irreversible: true,
        reason: `任务 ${taskId} 的委派子树深度超过 ${MAX_SUBTREE_DEPTH} 层，更深节点无法核实外部副作用，`
          + '按不可逆处理（fail-closed）。',
      };
    }
  }
  const taskIds = tree.map(row => row.task_id);

  // 2. 工作流名命中红线（数据库里读到的真实工作流，不是调用方自报的）。
  for (const row of tree) {
    if (hasIrreversibleMarker(row.workflow)) {
      return {
        irreversible: true,
        reason: `任务 ${taskId} 的委派子树中任务 ${row.task_id} 的工作流 ${row.workflow} 涉及不可逆外部副作用，`
          + '永久豁免自动放行，必须人工审批。',
      };
    }
  }

  // 1. 外部动作类审批。
  const { rows: approvals } = await db.query<SubtreeFindingRow>(`
    SELECT task_id, kind AS source FROM approval_requests
    WHERE task_id = ANY($1::text[]) AND kind = ANY($2::text[])
    ORDER BY created_at, id
    LIMIT 1
  `, [taskIds, [...IRREVERSIBLE_APPROVAL_KINDS]]);
  const approvalHit = approvals[0];
  if (approvalHit) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树中任务 ${approvalHit.task_id} 存在 ${approvalHit.source} 审批，`
        + '涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。',
    };
  }

  // 3. 事件或共享上下文里声明的 operationKey（外部副作用账本键）。
  //    共享上下文沿用 Trace 钻取的归属口径：任务作用域记录，或显式以本子树任务为
  //    `rootTaskId` 的记录（项目作用域下这类记录同样代表本任务树声明的外部操作）。
  const { rows: declared } = await db.query<SubtreeFindingRow>(`
    SELECT task_id::text AS task_id, 'task_events' AS source FROM task_events
    WHERE task_id = ANY($1::uuid[])
      AND (jsonb_path_exists(data, $2::jsonpath) OR jsonb_path_exists(data, $3::jsonpath))
    UNION ALL
    SELECT COALESCE(payload->>'rootTaskId', scope_id) AS task_id, 'shared_contexts' AS source FROM shared_contexts
    WHERE ((scope = 'task' AND scope_id = ANY($1::text[])) OR payload->>'rootTaskId' = ANY($1::text[]))
      AND (jsonb_path_exists(payload, $2::jsonpath) OR jsonb_path_exists(payload, $3::jsonpath))
    LIMIT 1
  `, [taskIds, DECLARED_OPERATION_KEY_PATH, DECLARED_OPERATION_KEYS_PATH]);
  const declaredHit = declared[0];
  if (declaredHit) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树中任务 ${declaredHit.task_id} 在 ${declaredHit.source} 中声明了外部操作键 operationKey，`
        + '指向账本外部副作用，永久豁免自动放行，必须人工审批。',
    };
  }

  return { irreversible: false, reason: '' };
}

/**
 * 代码级不可绕过的硬红线：命中任一条即永久豁免自动放行。
 *
 * 该函数不读取策略表、不读取任务状态，任何调用方（含未来新增的编排入口）都能直接复用，
 * 因此策略表被误配为 `enabled: true` 也不会让不可逆任务越过人工审批。
 */
export function isIrreversibleSideEffect(input: IrreversibleSideEffectInput): boolean {
  if (!input || typeof input !== 'object') {
    throw new AutoPolicyError('不可逆判定参数不能为空。');
  }
  if (input.hasExternalSideEffect === true) {
    return true;
  }
  if (typeof input.approvalKind === 'string'
    && IRREVERSIBLE_APPROVAL_KINDS.includes(input.approvalKind.trim().toLowerCase())) {
    return true;
  }
  if (typeof input.workflow === 'string' && hasIrreversibleMarker(input.workflow)) {
    return true;
  }
  if (Array.isArray(input.actions)) {
    for (const action of input.actions) {
      if (typeof action === 'string' && hasIrreversibleMarker(action)) {
        return true;
      }
    }
  }
  return false;
}

export class PgAutoPolicy {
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

  /**
   * 新建或更新工作流的放行策略。
   *
   * 校验工作流名与数值范围；尝试为不可逆工作流开启 `enabled: true` 直接抛 `AutoPolicyError`
   * 拒绝——策略表里不允许出现“不可逆工作流已启用”这种状态。
   */
  async upsertPolicy(input: UpsertPolicyInput): Promise<AutoReleasePolicy> {
    if (!input || typeof input !== 'object') {
      throw new AutoPolicyError('策略参数不能为空。');
    }
    const workflow = text(input.workflow, '工作流', MAX_WORKFLOW_CHARS);
    const enabled = input.enabled === undefined ? false : boolean(input.enabled, '是否启用');
    const minConsecutivePasses = integer(input.minConsecutivePasses, '连续达标次数', 1, MAX_PASSES);
    const maxCostMinor = integer(input.maxCostMinor, '成本上限（分）', 0, MAX_COST_MINOR);
    const requireCleanVerification = input.requireCleanVerification === undefined
      ? true
      : boolean(input.requireCleanVerification, '是否要求干净验收');
    const emergencyFreeze = input.emergencyFreeze === undefined
      ? undefined
      : boolean(input.emergencyFreeze, '是否熔断');
    const updatedBy = text(input.updatedBy, '更新人', MAX_ACTOR_CHARS);

    if (enabled && isIrreversibleSideEffect({ workflow })) {
      throw new AutoPolicyError(
        `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，不能设为 enabled: true。`,
      );
    }

    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [POLICY_LOCK, POLICY_LOCK_KEY]);
      const control = await this.readControl(db);
      // 一键熔断期间不得逐行解除熔断：确需恢复放行，先由人工 unfreezeAll 显式撤销全局开关。
      if (emergencyFreeze === false && control.globalFreeze) {
        throw new AutoPolicyError('全局一键熔断生效中，不能单独解除工作流熔断；请先撤销全局熔断。');
      }
      const { rows: [row] } = await db.query<PolicyRow>(`
        INSERT INTO auto_release_policies(
          workflow, enabled, min_consecutive_passes, max_cost_minor,
          require_clean_verification, emergency_freeze, updated_by
        ) VALUES ($1, $2, $3, $4, $5, COALESCE($6, $7::boolean), $8)
        ON CONFLICT (workflow) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          min_consecutive_passes = EXCLUDED.min_consecutive_passes,
          max_cost_minor = EXCLUDED.max_cost_minor,
          require_clean_verification = EXCLUDED.require_clean_verification,
          emergency_freeze = COALESCE($6, auto_release_policies.emergency_freeze),
          updated_by = EXCLUDED.updated_by,
          updated_at = now()
        RETURNING *
      `, [workflow, enabled, minConsecutivePasses, maxCostMinor, requireCleanVerification,
        emergencyFreeze ?? null, control.globalFreeze, updatedBy]);
      if (!row) {
        throw new AutoPolicyError(`工作流 ${workflow} 的策略写入失败。`);
      }
      return policyOf(row);
    });
  }

  async getPolicy(workflow: string): Promise<AutoReleasePolicy | null> {
    const safe = text(workflow, '工作流', MAX_WORKFLOW_CHARS);
    const { rows: [row] } = await this.pool.query<PolicyRow>(
      'SELECT * FROM auto_release_policies WHERE workflow = $1', [safe]);
    return row ? policyOf(row) : null;
  }

  async listPolicies(): Promise<AutoReleasePolicy[]> {
    const { rows } = await this.pool.query<PolicyRow>(
      'SELECT * FROM auto_release_policies ORDER BY workflow ASC');
    return rows.map(policyOf);
  }

  async readControl(db: Pool | PoolClient = this.pool): Promise<AutoReleaseControl> {
    const { rows: [row] } = await db.query<ControlRow>(
      'SELECT global_freeze, freeze_reason, updated_by, updated_at FROM auto_release_control WHERE id = 1');
    return controlOf(row ?? {
      global_freeze: false, freeze_reason: null, updated_by: 'unknown', updated_at: new Date(0),
    });
  }

  /**
   * 一键全局熔断：置位单行全局开关，并把全部既有策略行标记为 `emergency_freeze`。
   * 全局开关保证尚无策略行、之后才创建策略的工作流同样立即被拦截。
   */
  async freezeAll(updatedBy: string, reason?: string | null): Promise<FreezeOutcome> {
    const actor = text(updatedBy, '操作人', MAX_ACTOR_CHARS);
    const note = reason === undefined || reason === null
      ? null
      : text(reason, '熔断原因', MAX_REASON_CHARS);
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [POLICY_LOCK, POLICY_LOCK_KEY]);
      const policies = await db.query(`
        UPDATE auto_release_policies
        SET emergency_freeze = true, updated_by = $1, updated_at = now()
        WHERE emergency_freeze = false
      `, [actor]);
      const { rows: [row] } = await db.query<ControlRow>(`
        INSERT INTO auto_release_control(id, global_freeze, freeze_reason, updated_by)
        VALUES (1, true, $1, $2)
        ON CONFLICT (id) DO UPDATE SET
          global_freeze = true,
          freeze_reason = EXCLUDED.freeze_reason,
          updated_by = EXCLUDED.updated_by,
          updated_at = now()
        RETURNING global_freeze, freeze_reason, updated_by, updated_at
      `, [note, actor]);
      return { control: controlOf(row!), affectedPolicies: policies.rowCount ?? 0 };
    });
  }

  /** 撤销一键熔断：同时清空全局开关与全部策略行的 `emergency_freeze`。 */
  async unfreezeAll(updatedBy: string): Promise<FreezeOutcome> {
    const actor = text(updatedBy, '操作人', MAX_ACTOR_CHARS);
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [POLICY_LOCK, POLICY_LOCK_KEY]);
      const policies = await db.query(`
        UPDATE auto_release_policies
        SET emergency_freeze = false, updated_by = $1, updated_at = now()
        WHERE emergency_freeze = true
      `, [actor]);
      const { rows: [row] } = await db.query<ControlRow>(`
        INSERT INTO auto_release_control(id, global_freeze, freeze_reason, updated_by)
        VALUES (1, false, NULL, $1)
        ON CONFLICT (id) DO UPDATE SET
          global_freeze = false,
          freeze_reason = NULL,
          updated_by = EXCLUDED.updated_by,
          updated_at = now()
        RETURNING global_freeze, freeze_reason, updated_by, updated_at
      `, [actor]);
      return { control: controlOf(row!), affectedPolicies: policies.rowCount ?? 0 };
    });
  }

  /**
   * 原子自动放行：**同一连接、同一事务**内完成「持锁 → 评估 → 落 decide」。
   *
   * 锁键与 `freezeAll` / `unfreezeAll` / `upsertPolicy` 完全一致（双参 `(92614012, 1)`
   * 的事务级 `pg_advisory_xact_lock`），因此熔断提交与本次放行严格互斥：只要本次事务
   * 还在评估到 accept 的窗口内，`freezeAll` 就无法提交；反之熔断已提交时，
   * 评估读到的 `auto_release_control` 一定是熔断态，决策必然是 `blocked_frozen`，
   * 不会进入 `accept`。
   *
   * 为什么必须同一条连接、同一个事务：
   *
   * 1. **不能跨连接**。advisory lock 按会话持有，跨连接互斥。若外层会话先
   *    `pg_advisory_lock`，再让内层事务在另一条连接上请求同一把
   *    `pg_advisory_xact_lock`，内层会一直等一把只有外层返回后才会释放的锁——
   *    自死锁。这里全程一条 `PoolClient`，事务级锁随 COMMIT/ROLLBACK 释放，
   *    不存在等待环。
   * 2. **不能在池外先占连接**。`PgTasks.decide` 与 `readControl` 默认各自从 pool
   *    取连接；调用方若先占一条连接持锁，再经由仓储取第二条，池上限较小时
   *    （回归池 10、压测池 6）会把自己等死。本方法把两条路径都收敛到同一个 client。
   * 3. **锁必须覆盖 accept 本身**。只在「读熔断状态」与「落 decide」两头各自加锁
   *    仍留窗口：`freezeAll` 在两者之间提交后，一次已放行的 accept 依然会落地。
   *
   * `accept` 由调用方注入（在给定连接上执行真正的交付写入）；未放行时不会被调用，
   * 判定与审计照常提交，供回读核对。
   */
  async autoReleaseAtomically<T>(
    input: EvaluateAutoReleaseInput,
    accept: (db: PoolClient, verdict: AutoReleaseVerdict) => Promise<T>,
  ): Promise<{ verdict: AutoReleaseVerdict; value: T | null }> {
    const parsed = parseEvaluateInput(input);
    return this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [POLICY_LOCK, POLICY_LOCK_KEY]);
      const verdict = await this.evaluateWithin(db, parsed);
      if (!verdict.allowed) return { verdict, value: null };
      const value = await accept(db, verdict);
      return { verdict, value };
    });
  }

  /**
   * 评估当前任务是否可自动放行，并把判定（含拒绝）写入只追加审计。
   *
   * 参数非法直接抛 `AutoPolicyError`（fail-closed）：调用方不得把异常当成“可以继续”，
   * 也不得在异常后自行放行。
   */
  async evaluateAutoRelease(input: EvaluateAutoReleaseInput): Promise<AutoReleaseVerdict> {
    const parsed = parseEvaluateInput(input);
    return this.transaction(db => this.evaluateWithin(db, parsed));
  }

  /**
   * 判定主体：在调用方给定的连接/事务内读快照、查红线、写审计。
   *
   * 单独抽出是为了让 `autoReleaseAtomically` 能把判定与真正的 accept 放进
   * **同一个事务**——两者分开提交就会重新出现「熔断在判定后、accept 前提交」的窗口。
   */
  private async evaluateWithin(
    db: PoolClient,
    parsed: ParsedEvaluateInput,
  ): Promise<AutoReleaseVerdict> {
    const { taskId, taskVersion, workflow, verificationPassed, estimatedCostMinor, selfReported } = parsed;
    // 决策读快照与审计写入同一事务，避免熔断/策略变更与判定交错。
    // 连续达标次数始终真实计算并写审计，但红线判定先于一切策略判断。
    const consecutivePasses = await this.consecutiveDelivered(db, workflow, taskId);
    const { rows: [policyRow] } = await db.query<PolicyRow>(
      'SELECT * FROM auto_release_policies WHERE workflow = $1', [workflow]);
    const policy = policyRow ? policyOf(policyRow) : null;
    // 不轻信自报：在事务内沿委派子树核查真实数据库状态（审批、工作流、operationKey），
    // 任务查无记录同样 fail-closed。自报已命中时无需再查——结论不会更宽松。
    const treeFinding: IrreversibleFinding = selfReported
      ? { irreversible: true, reason: '' }
      : await inspectTaskTree(db, taskId);
    const irreversible = selfReported || treeFinding.irreversible;
    const control = irreversible ? null : await this.readControl(db);

    const decide = async (
      decision: AutoReleaseDecision, reason: string,
    ): Promise<AutoReleaseVerdict> => {
      const { rows: [audit] } = await db.query<AuditRow>(`
        INSERT INTO auto_release_audit(
          id, task_id, task_version, workflow, decision, reason,
          consecutive_passes, estimated_cost_minor
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id, task_id, task_version, workflow, decision, reason,
          consecutive_passes, estimated_cost_minor, created_at
      `, [randomUUID(), taskId, taskVersion, workflow, decision, reason,
        consecutivePasses, estimatedCostMinor]);
      return {
        allowed: decision === 'auto_approved',
        decision,
        reason,
        consecutivePasses,
        estimatedCostMinor,
        auditId: audit!.id,
        policy,
      };
    };

    // 1. 硬红线：不可逆外部副作用永久豁免自动放行，先于一切策略判断。
    if (irreversible) {
      // 数据库核查命中时用它对具体节点的说明；自报命中时退回通用说明。
      return decide('blocked_irreversible', treeFinding.reason.length > 0
        ? treeFinding.reason
        : `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。`);
    }
    // 2. 策略不存在或未启用：保持人工审批。
    if (!policy || !policy.enabled) {
      return decide('manual_required',
        policy
          ? `工作流 ${workflow} 的自动放行策略已停用，保持人工审批。`
          : `工作流 ${workflow} 未登记自动放行策略，保持人工审批。`);
    }
    // 3. 熔断（全局一键收紧或单行熔断）：立即拦截。
    if (policy.emergencyFreeze || control?.globalFreeze) {
      const detail = policy.emergencyFreeze
        ? '该工作流策略已被熔断'
        : `全局一键熔断已生效${control?.freezeReason ? `：${control.freezeReason}` : ''}`;
      return decide('blocked_frozen', `工作流 ${workflow} 自动放行被拦截：${detail}。`);
    }
    // 4. 验收必须干净。
    if (policy.requireCleanVerification && !verificationPassed) {
      return decide('manual_required',
        `工作流 ${workflow} 要求干净验收，本次验收未通过，保持人工审批。`);
    }
    // 5. 预算上限。
    if (estimatedCostMinor > policy.maxCostMinor) {
      return decide('manual_required',
        `工作流 ${workflow} 预估成本 ${estimatedCostMinor} 分超过上限 ${policy.maxCostMinor} 分，保持人工审批。`);
    }
    // 6. 连续达标次数。
    if (consecutivePasses < policy.minConsecutivePasses) {
      return decide('manual_required',
        `工作流 ${workflow} 连续达标 ${consecutivePasses} 次，未达要求 ${policy.minConsecutivePasses} 次，保持人工审批。`);
    }
    // 7. 全部满足：自动放行。
    return decide('auto_approved',
      `工作流 ${workflow} 连续达标 ${consecutivePasses} 次（要求 ${policy.minConsecutivePasses} 次），`
      + `预估成本 ${estimatedCostMinor} 分未超上限 ${policy.maxCostMinor} 分，自动放行。`);
  }

  /**
   * 当前工作流最近终态任务中，以 `delivered` 开头的连续达标次数。
   *
   * 遇到 `failed` / `rejected`（以及未来可能出现的 `cancelled`）立即中断计数；
   * 排队、执行中、待验收等非终态任务不参与计数，也不中断计数。
   */
  private async consecutiveDelivered(db: Pool | PoolClient, workflow: string, taskId: string): Promise<number> {
    const { rows } = await db.query<{ status: string }>(`
      SELECT status FROM (
        SELECT status, updated_at, id FROM tasks
        WHERE workflow = $1 AND id <> $2::uuid
          AND status IN ('delivered', 'rejected', 'failed', 'cancelled')
        ORDER BY updated_at DESC, id DESC
        LIMIT $3
      ) recent
    `, [workflow, taskId, HISTORY_SCAN_LIMIT]);
    let passes = 0;
    for (const row of rows) {
      if (row.status === 'delivered') {
        passes += 1;
        continue;
      }
      break;
    }
    return passes;
  }

  /** 按时间倒序回读审计记录，可按任务过滤。 */
  async listAudit(taskId?: string, limit?: number): Promise<AutoReleaseAuditRecord[]> {
    const safeLimit = limit === undefined ? 100 : integer(limit, '审计查询条数上限', 1, 1000);
    const safeTaskId = taskId === undefined ? undefined : text(taskId, '任务 ID', 200);
    const { rows } = safeTaskId === undefined
      ? await this.pool.query<AuditRow>(`
          SELECT * FROM auto_release_audit
          ORDER BY created_at DESC, id DESC
          LIMIT $1
        `, [safeLimit])
      : await this.pool.query<AuditRow>(`
          SELECT * FROM auto_release_audit
          WHERE task_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2
        `, [safeTaskId, safeLimit]);
    return rows.map(auditOf);
  }
}
