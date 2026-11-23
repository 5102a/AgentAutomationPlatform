import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { DEFAULT_GIT_AUTHORITY_ACTIONS } from '../execution/authority-adapters.ts';
import { DEFAULT_ACP_ALLOWED_ACTIONS } from '../execution/external-action.ts';

/**
 * 低风险可逆任务分级自动放行策略（M3 / v12 板块 ②）。
 *
 * 四条必须分开理解的约束：
 *
 * 1. **硬红线在代码里，不在策略表里**：`isIrreversibleSideEffect` 命中即永久豁免自动放行，
 *    即使策略行把 `enabled` 置为 `true`、连续达标次数与预算全部满足，也只记录
 *    `blocked_irreversible` 审计并返回拒绝。涉及支付结算、账本预算、对外发布、外部权威写、
 *    Webhook、发版激活/回滚、Git 推送等不可逆外部副作用的任务永远强制人工审批。
 *    词表按**域**（`acp` / `git` / `webhook` / `external` / `release` / `ledger` / `payment`）
 *    整域不可逆，而不是只认默认动作白名单的精确拼写：适配器允许自定义动作白名单
 *    （`createAcpAuthorityAdapter({ allowedActions })`），只认默认拼写会让 `acp.refund`、
 *    `git.force-push`、`release.rollback`、`ledger.settle` 这类真实写动作漏判。
 *
 * 1b. **绝不轻信调用方自报**：`evaluateAutoRelease` 在评估事务内沿 `task_delegations`
 *    递归核对整棵委派子树——外部动作类审批（含 payload 里的动作）、不可逆工作流、
 *    声明的 `operationKey`、账本已结算/已下发记录任一命中，或任务本身查无记录无法核实，
 *    都按不可逆红线阻断。
 *
 * 1c. **不轻信调用方的工作流名**：数据库里读出的 `tasks.workflow` 必须与调用方声明的一致，
 *    不一致即 `workflow_mismatch` fail-closed。否则调用方可以拿一个已启用策略、名字完全
 *    无害的工作流，替另一个工作流的任务骗到自动放行。
 *
 * 2. **一键收紧必须立即生效**：`freezeAll` 同时把单行全局开关 `auto_release_control.global_freeze`
 *    与全部策略行的 `emergency_freeze` 置位。全局开关覆盖尚无策略行、随后才新建策略的工作流，
 *    因此熔断不依赖“某人记得逐行置位”。
 *
 * 判定顺序 fail-closed：工作流一致性核查与不可逆红线（调用方自报 + 数据库委派子树核查）→
 * 未启用 → 熔断 → 验收未通过 → 超预算 → 连续达标不足 → 放行。每次判定（含拒绝）都在
 * `auto_release_audit` 留下只追加、不可篡改的审计记录。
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
  /**
   * 成本证据的来源口径（缺省 `provided`）。
   *
   * - `provided`：调用方已用 `estimateCostMinor(db, ...)` **在同一个事务连接上**算出
   *   证据并显式传入 `estimatedCostMinor`——原作者需要自己保证它与判定同属一个快照。
   * - `from_snapshot`：要求仓储在**判定所在的同一个事务连接**上自行读取成本证据，
   *   此时 `estimatedCostMinor` 必须缺省（同时给出即拒绝，避免两个来源打架）。
   *
   * 两者都与「未给成本按 0 计」区分开：`estimatedCostMinor` 缺省且未指定
   * `from_snapshot` 时仍然按 0 计，保持既有调用方的语义不变。
   */
  readonly costEvidence?: 'provided' | 'from_snapshot';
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
 * 不可逆外部副作用命名空间：这些域下的**任意**动作都不可逆，不再只认默认白名单的
 * 精确拼写。
 *
 * 之前只把 `DEFAULT_ACP_ALLOWED_ACTIONS` / `DEFAULT_GIT_AUTHORITY_ACTIONS` 归一化后
 * 并入前缀表，而 `matchesPrefix` 是整体分段等长匹配——结果红线只等于「默认动作的精确
 * 拼写」：适配器允许自定义白名单（`createAcpAuthorityAdapter({ allowedActions })`），
 * 于是 `acp.refund`、`acp.release-asset`、`git.force-push`、`git.delete-tag` 全部漏判，
 * 付款与强推可以被自动放行。这四域在本平台里没有可逆动作，整域视为不可逆风险最低。
 *
 * 发版与钱的三域同理（Wave 2 安全评审 P0-1）：`release`（`release.activate`、
 * `release.rollback`、`aap-release.rollback`、`uig.activate`、`uig.rollback` 等激活/
 * 回滚动作）、`ledger`（`ledger.settle`、`ledger.pay`、`ledger.reserve`、`ledger_*`
 * 等预算结算动作）、`payment`（`payment.settle` 及一切 `payment.*`）。它们的动作名
 * 由适配器与发版脚本自定义，同样不能只认一种拼写：激活会替换线上版本，回滚会覆盖
 * 已发布状态，结算是真实扣款，三者都不可逆。
 *
 * 判定按**分段边界**整体比较（见 `matchesPrefix`）：`release` 域命中 `release.rollback`
 * 与 `agent.release.rollback`，但不会命中 `prerelease.tag`、`releasex.activate`——
 * `local.jsonl-summary.v1`、`mv.excerpt.v1` 这类正常可逆工作流不受影响。
 *
 * 词表不抄字符串：生产适配器的默认动作白名单（ACP 与 Git 权威适配器）里的**域名**
 * 会被自动并入整域表，适配器未来新增一个域，红线自动跟随，不会出现「生产能发但
 * 红线不认识」的漏判。
 */
const PRODUCTION_ACTION_DOMAINS: readonly string[] = [...new Set(
  [...DEFAULT_ACP_ALLOWED_ACTIONS, ...DEFAULT_GIT_AUTHORITY_ACTIONS]
    .map(action => action.split('.')[0]!.trim().toLowerCase())
    .filter(domain => domain.length > 0),
)];

const IRREVERSIBLE_NAMESPACES: readonly string[] = [...new Set([
  'acp',
  'git',
  'webhook',
  'external',
  'release',
  'ledger',
  'payment',
  ...PRODUCTION_ACTION_DOMAINS,
])];

/**
 * 复合动作族：语义上无法按整域名空间覆盖时，靠这些前缀兜住。
 *
 * - `release.activate` / `release.rollback`：与 `release` 整域重复，保留是为了让
 *   「发版激活/回滚」这条红线的语义有显式出处。
 * - `aap.release` / `aap-release`：发版脚本自己的命名空间，动作名带项目前缀。
 * - `uig.activate` / `uig.rollback`：工作台自身的激活与回滚入口。
 *
 * 只列真实存在不可逆动作的前缀，不写 `uig.` 整域——`uig.*` 里还有纯读的预览动作，
 * 整域阻断会把可逆的预览工作流永久钉在人工审批上。
 */
const IRREVERSIBLE_PREFIXES: readonly string[] = [
  'release.activate',
  'release.rollback',
  'release.publish',
  'release.deploy',
  'aap.release',
  'aap-release',
  'uig.activate',
  'uig.rollback',
];

/**
 * 调用方自报 `approvalKind` 时视为不可逆的类型：包含迁移 010 枚举之外的
 * `release_activate`——表里插不进这个值，但调用方一旦这么声明就必须按不可逆处理。
 */
const IRREVERSIBLE_APPROVAL_KIND_INPUTS: readonly string[] = ['external_action', 'release_activate'];

/**
 * 能真正存进 `approval_requests.kind` 且代表外部动作的枚举值。
 * 迁移 010 的 CHECK 只有 `external_action` / `budget` / `direction` / `delivery`；
 * 旧代码里的 `release_activate` 永远插不进表，是一条从不触发的死红线。
 * 发版激活改由工作流名与 `release.activate` 前缀覆盖。
 */
const IRREVERSIBLE_APPROVAL_KINDS: readonly string[] = ['external_action'];
const DECLARED_OPERATION_KEY_PATH = '$.**.operationKey';
const DECLARED_OPERATION_KEYS_PATH = '$.**.operationKeys[*]';

/**
 * 在任意 JSONB 载荷里识别「外部动作口径」字段：`action` / `actions` / `approvalKind`。
 *
 * 真实的 `acp.settle-payment` 通常记在 `approval_requests.payload` 里，而不是
 * `approval_requests.kind`（后者是枚举）。这里只取这几个键名，值仍交给
 * `hasIrreversibleMarker` 判定，不会把普通文本误判成动作。
 */
const PAYLOAD_ACTION_PATHS: readonly string[] = [
  '$.**.action',
  '$.**.actions[*]',
  '$.**.approvalKind',
];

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
 * 归一化工作流名或动作名：先做 NFKC（把全角 `．`、全角连字符 `－`、`Ａ` 等折叠成
 * 半角，避免用全角点写 `acp．settle-payment` 绕过红线），再小写，把 `:`、`/`、
 * `\`、`~`、空白、`-`、`_` 统一成 `.`，合并连续 `.` 并去掉首尾点。
 *
 * `_` 按分隔符处理是有意的：它只会让更多写法命中红线（过度阻断），而把它当标识符
 * 一部分会漏掉 `acp.settle_payment` 这类变体。红线宁严不松。
 *
 * 鸽子洞（驼峰）单独处理：`acp.settlePayment` 在全小写后是 `acp.settlepayment`，
 * 会在 `settle`/`payment` 之间丢掉分隔。因此对「含大写字母的原文」额外在
 * 小写-大写边界插入 `.`，再归一化。
 */
/** 分隔符：反斜杠、`/`、`:`、`~`、下划线、任意空白、点、以及 Unicode 各种连字符。 */
const SEPARATORS = /[\\/:~_\s.‐-―\-−﹘﹣－／：]+/g;

function normalizeMarker(value: string): string {
  const nfkc = value.normalize('NFKC').trim();
  // 驼峰拆词：只在原文确实有大写时才加分隔，避免影响全小写标识符。
  const camelSplit = /[a-z0-9][A-Z]/.test(nfkc)
    ? nfkc.replace(/([a-z0-9])([A-Z])/g, '$1.$2')
    : nfkc;
  return camelSplit
    .toLowerCase()
    .replace(SEPARATORS, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

/**
 * 前缀按 `.` 分段整体匹配，且必须落在分段边界上：`git.tagger` 不是 `git.tag`，
 * `acp.settler` 不是 `acp.settle`，`prerelease.tag` 不是 `release`，
 * `releasex.activate` 不是 `release.activate`。
 *
 * 命名空间（`acp`、`git`、`webhook`、`external`、`release`、`ledger`、`payment`）
 * 命中其下**任意**动作——这些域没有可逆动作，整域视为不可逆。动作名带项目/代理前缀
 * 时（`agent.acp.refund`、`aap-release.rollback`）按分段滑窗整体匹配，仍能命中。
 */
function matchesPrefix(segments: readonly string[], prefix: string): boolean {
  const wanted = prefix.split('.').filter(part => part.length > 0);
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
  return IRREVERSIBLE_NAMESPACES.some(ns => matchesPrefix(segments, ns))
    || IRREVERSIBLE_PREFIXES.some(prefix => matchesPrefix(segments, prefix));
}

/**
 * 判定结果与人类可读理由：数据库核查与调用方自报共用同一条阻断口径。
 *
 * `rootWorkflow` 是数据库里该任务自己的工作流，供调用方核对「声明的 workflow 与任务
 * 归属是否一致」；任务查无记录时为 `null`（此时已经 fail-closed，调用方不必再比较）。
 */
interface IrreversibleFinding {
  readonly irreversible: boolean;
  readonly reason: string;
  readonly rootWorkflow: string | null;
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
 * 1. 任一节点的工作流名命中不可逆命名空间/前缀；
 * 2. 任一节点有 `external_action` 审批，或其审批 `payload` 里声明了不可逆动作
 *    （真实 `acp.settle-payment` 通常记在 payload，`kind` 只是枚举）；
 * 3. 任一节点在 `task_events.data`、`shared_contexts.payload` 里声明了 `operationKey`
 *    或不可逆 `action`；
 * 4. 账本双通道核查——按 `subject` 记任务 ID 且已真实结算（`settled_minor > 0`），
 *    或子树事件/上下文里声明的 `operationKey` 在 `ledger_operations.idempotency_key`
 *    上存在已结算/非取消记录。任一条都说明外部副作用已经发生（或正在发生），
 *    即使任务被删掉审批与事件，也不能被自动放行；
 * 5. 任务查无记录 → fail-closed。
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
      rootWorkflow: null,
    };
  }
  const rootWorkflow = root.workflow;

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
      rootWorkflow,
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
        rootWorkflow,
      };
    }
  }
  const taskIds = tree.map(row => row.task_id);
  const textIds = taskIds.map(id => id.toLowerCase());

  // 1. 工作流名命中红线（数据库里读到的真实工作流，不是调用方自报的）。
  for (const row of tree) {
    if (hasIrreversibleMarker(row.workflow)) {
      return {
        irreversible: true,
        reason: `任务 ${taskId} 的委派子树中任务 ${row.task_id} 的工作流 ${row.workflow} 涉及不可逆外部副作用，`
          + '永久豁免自动放行，必须人工审批。',
        rootWorkflow,
      };
    }
  }

  // 2a. 外部动作类审批。`approval_requests.task_id` 是 text 列，按大小写不敏感比较，
  //     否则写成大写 UUID 的审批会被静默漏查（text 的 = ANY 是精确比较）。
  const { rows: approvals } = await db.query<SubtreeFindingRow>(`
    SELECT task_id, kind AS source FROM approval_requests
    WHERE lower(task_id) = ANY($1::text[]) AND kind = ANY($2::text[])
    ORDER BY created_at, id
    LIMIT 1
  `, [textIds, [...IRREVERSIBLE_APPROVAL_KINDS]]);
  const approvalHit = approvals[0];
  if (approvalHit) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树中任务 ${approvalHit.task_id} 存在 ${approvalHit.source} 审批，`
        + '涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。',
      rootWorkflow,
    };
  }

  // 2b. 审批 payload 里声明的动作（kind 是枚举，真实动作名通常写在 payload）。
  //     先在 SQL 里粗筛出候选行，再用纯函数精确判定，避免把普通文本当成动作。
  const { rows: approvalPayloads } = await db.query<{ task_id: string; payload: unknown }>(`
    SELECT task_id, payload FROM approval_requests
    WHERE lower(task_id) = ANY($1::text[])
      AND (jsonb_path_exists(payload, $2::jsonpath) OR jsonb_path_exists(payload, $3::jsonpath)
        OR jsonb_path_exists(payload, $4::jsonpath))
    ORDER BY created_at, id
    LIMIT 50
  `, [textIds, ...PAYLOAD_ACTION_PATHS]);
  for (const row of approvalPayloads) {
    for (const candidate of collectActionStrings(row.payload)) {
      if (hasIrreversibleMarker(candidate)) {
        return {
          irreversible: true,
          reason: `任务 ${taskId} 的委派子树中任务 ${row.task_id} 的审批 payload 声明了外部动作 ${candidate}，`
            + '涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。',
          rootWorkflow,
        };
      }
    }
  }

  // 3. 事件或共享上下文里声明的 operationKey / 动作。
  //    共享上下文沿用 Trace 钻取的归属口径，并补上 `author_task_id`——真实写入由
  //    PgSharedContext 填这一列，`payload.rootTaskId` 只有 lead 编排才会写。
  //
  //    operationKey 是否存在**只认 SQL**（`jsonb_path_query` 抽键）：JS 收集器
  //    `collectOperationKeys` 有深度与条数上限，深处声明的键会被它漏掉，而 SQL 不受
  //    这个上限约束。若让「上层没认出」决定是否继续核查，深处声明就会变成一条漏判路径。
  //    JS 收集器只用于载荷里的**动作字符串**（`action` / `actions` / `approvalKind`）。
  const { rows: declared } = await db.query<SubtreeFindingRow & { payload: unknown }>(`
    SELECT task_id::text AS task_id, 'task_events' AS source, data AS payload FROM task_events
    WHERE task_id = ANY($1::uuid[])
      AND (jsonb_path_exists(data, $2::jsonpath) OR jsonb_path_exists(data, $3::jsonpath)
        OR jsonb_path_exists(data, $4::jsonpath) OR jsonb_path_exists(data, $5::jsonpath)
        OR jsonb_path_exists(data, $6::jsonpath))
    UNION ALL
    SELECT COALESCE(payload->>'rootTaskId', author_task_id, scope_id) AS task_id,
      'shared_contexts' AS source, payload FROM shared_contexts
    WHERE ((scope = 'task' AND lower(scope_id) = ANY($7::text[]))
        OR lower(COALESCE(author_task_id, '')) = ANY($7::text[])
        OR lower(COALESCE(payload->>'rootTaskId', '')) = ANY($7::text[]))
      AND (jsonb_path_exists(payload, $2::jsonpath) OR jsonb_path_exists(payload, $3::jsonpath)
        OR jsonb_path_exists(payload, $4::jsonpath) OR jsonb_path_exists(payload, $5::jsonpath)
        OR jsonb_path_exists(payload, $6::jsonpath))
    LIMIT 50
  `, [taskIds, DECLARED_OPERATION_KEY_PATH, DECLARED_OPERATION_KEYS_PATH,
    ...PAYLOAD_ACTION_PATHS, textIds]);

  // 子树里声明的全部 operationKey，由 SQL 全量抽取（无深度上限），供两处共用：
  // 「声明了外部操作」判定与账本第二通道。
  const { rows: ledgerKeys } = await db.query<{ operation_key: string }>(`
    SELECT DISTINCT v.value #>> '{}' AS operation_key
    FROM task_events t,
      LATERAL jsonb_path_query(t.data, '$.**.operationKey') AS v(value)
    WHERE t.task_id = ANY($1::uuid[]) AND jsonb_typeof(v.value) = 'string'
    UNION
    SELECT DISTINCT v.value #>> '{}' AS operation_key
    FROM task_events t,
      LATERAL jsonb_path_query(t.data, '$.**.operationKeys[*]') AS v(value)
    WHERE t.task_id = ANY($1::uuid[]) AND jsonb_typeof(v.value) = 'string'
    UNION
    SELECT DISTINCT v.value #>> '{}' AS operation_key
    FROM shared_contexts c,
      LATERAL jsonb_path_query(c.payload, '$.**.operationKey') AS v(value)
    WHERE ((c.scope = 'task' AND lower(c.scope_id) = ANY($2::text[]))
        OR lower(COALESCE(c.author_task_id, '')) = ANY($2::text[])
        OR lower(COALESCE(c.payload->>'rootTaskId', '')) = ANY($2::text[]))
      AND jsonb_typeof(v.value) = 'string'
    UNION
    SELECT DISTINCT v.value #>> '{}' AS operation_key
    FROM shared_contexts c,
      LATERAL jsonb_path_query(c.payload, '$.**.operationKeys[*]') AS v(value)
    WHERE ((c.scope = 'task' AND lower(c.scope_id) = ANY($2::text[]))
        OR lower(COALESCE(c.author_task_id, '')) = ANY($2::text[])
        OR lower(COALESCE(c.payload->>'rootTaskId', '')) = ANY($2::text[]))
      AND jsonb_typeof(v.value) = 'string'
    LIMIT 200
  `, [taskIds, textIds]);
  // 键值是与写入侧逐字节比较的账本幂等键：只去首尾空白，绝不归一化大小写或分隔符
  // ——归一化会造出一个库里不存在的键，等于静默漏查。
  const operationKeys = ledgerKeys
    .map(row => row.operation_key?.trim() ?? '')
    .filter(key => key.length > 0);

  // 4a. 账本结算记录：subject 记任务 ID 且已真实结算（settled_minor > 0），说明外部
  //     副作用已经发生，任何后续自动放行都等于在没有人工确认的情况下继续推进。
  const { rows: settled } = await db.query<{ task_id: string }>(`
    SELECT lower(subject) AS task_id FROM ledger_operations
    WHERE lower(subject) = ANY($1::text[]) AND settled_minor IS NOT NULL AND settled_minor > 0
    LIMIT 1
  `, [textIds]);
  const settledHit = settled[0];
  if (settledHit) {
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树中任务 ${settledHit.task_id} 已有账本结算记录，`
        + '外部副作用已经发生，永久豁免自动放行，必须人工审批。',
      rootWorkflow,
    };
  }

  // 4b. 账本第二通道（先查，因为它是更强、更具体的证据）：子树声明的 operationKey
  //     可能用任意 subject 记进 `ledger_operations`（subject 不一定是任务 ID），只按
  //     subject 关联（4a）会漏掉这类记录。这里按 `idempotency_key = ANY(...)` 再核一遍。
  //
  //     `released` 是唯一表示「已撤销、没有副作用」的状态（预留被放回）；其余状态
  //     （reserved / dispatching / unknown / succeeded）都代表外部操作已经挂上账本，
  //     加上 `settled_minor > 0` 的已结算记录，一律按不可逆处理。
  if (operationKeys.length > 0) {
    const { rows: ledgerHits } = await db.query<{ idempotency_key: string; status: string }>(`
      SELECT idempotency_key, status FROM ledger_operations
      WHERE idempotency_key = ANY($1::text[])
        AND (status <> 'released' OR COALESCE(settled_minor, 0) > 0)
      ORDER BY created_at, idempotency_key
      LIMIT 1
    `, [operationKeys]);
    const ledgerHit = ledgerHits[0];
    if (ledgerHit) {
      return {
        irreversible: true,
        reason: `任务 ${taskId} 的委派子树声明的 operationKey ${ledgerHit.idempotency_key} 在账本中`
          + `存在非取消记录（状态 ${ledgerHit.status}）或已结算记录，外部副作用已经发生，`
          + '永久豁免自动放行，必须人工审批。',
        rootWorkflow,
      };
    }
  }

  // 4c. 声明了 operationKey 本身即不可逆（既有口径，与是否已落账无关）：这一条与
  //     上面两条**互为备份**——账本通道给具体证据，这条保证即使账本行被清理、或将来
  //     有人放宽了账本判定口径，光是「声明了外部操作键」也不会被自动放行。
  if (operationKeys.length > 0) {
    const first = declared[0];
    const where = first ? `任务 ${first.task_id} 在 ${first.source} 中` : '任务子树中';
    return {
      irreversible: true,
      reason: `任务 ${taskId} 的委派子树${where}声明了外部操作键 operationKey ${operationKeys[0]}，`
        + '指向账本外部副作用，永久豁免自动放行，必须人工审批。',
      rootWorkflow,
    };
  }
  // 动作字符串（`action` / `actions` / `approvalKind`）交给 JS 收集器精确判定，
  // 避免把普通文本误判成动作。
  for (const row of declared) {
    if (declaresExternalAction(row.payload)) {
      return {
        irreversible: true,
        reason: `任务 ${taskId} 的委派子树中任务 ${row.task_id} 在 ${row.source} 中声明了不可逆动作，`
          + '指向账本外部副作用，永久豁免自动放行，必须人工审批。',
        rootWorkflow,
      };
    }
  }

  return { irreversible: false, reason: '', rootWorkflow };
}

/**
 * 从审批/事件/上下文载荷里取出可能代表外部动作的字符串。只读
 * `action` / `actions` / `approvalKind` 键，深度与条数都有上限。
 */
function collectActionStrings(value: unknown, into: string[] = [], depth = 0): string[] {
  if (depth > 8 || value === null || typeof value !== 'object' || into.length >= 100) {
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) collectActionStrings(item, into, depth + 1);
    return into;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'action' || key === 'approvalKind') {
      if (typeof entry === 'string' && entry.trim()) into.push(entry);
      continue;
    }
    if (key === 'actions' && Array.isArray(entry)) {
      for (const item of entry.slice(0, 50)) {
        if (typeof item === 'string' && item.trim()) into.push(item);
      }
      continue;
    }
    collectActionStrings(entry, into, depth + 1);
  }
  return into;
}

/**
 * 载荷是否声明了不可逆**动作**（`action` / `actions` / `approvalKind`）。
 *
 * 只判动作；`operationKey` 的存在性一律由 SQL 全量抽取（`$.**.operationKey`）判定，
 * 因为 JS 收集器有深度与条数上限，深处声明的键会被漏掉。两条口径分开，才不会出现
 * 「SQL 粗筛命中、JS 没认出 → 整段跳过核查」的漏判。
 */
function declaresExternalAction(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object') {
    return false;
  }
  return collectActionStrings(payload).some(candidate => hasIrreversibleMarker(candidate));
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
    && IRREVERSIBLE_APPROVAL_KIND_INPUTS.includes(input.approvalKind.trim().toLowerCase())) {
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

/** 校验并归一化后的判定入参；`evaluateAutoRelease` 与 `autoReleaseAtomically` 共用。 */
interface ParsedEvaluateInput {
  readonly workflow: string;
  /** 调用方自报命中不可逆红线（只允许加严，不允许放宽）。 */
  readonly selfReported: boolean;
}

/**
 * 判定入参的 fail-closed 校验。参数非法直接抛 `AutoPolicyError`：调用方不得把异常
 * 当成“可以继续”，也不得在异常后自行放行。
 *
 * 只校验会对所有判定入口生效的字段；任务归属（`tasks.workflow`）必须在事务内由
 * `evaluateWithin` 查库核对，不能在这里凭调用方输入下结论。
 */
function parseEvaluateInput(input: EvaluateAutoReleaseInput): ParsedEvaluateInput {
  if (!input || typeof input !== 'object') {
    throw new AutoPolicyError('自动放行判定参数不能为空。');
  }
  const taskId = text(input.taskId, '任务 ID', 200);
  if (!UUID.test(taskId)) {
    throw new AutoPolicyError('任务 ID 必须是 36 位小写 UUID。');
  }
  integer(input.taskVersion, '任务版本', 1, 2147483647);
  const workflow = text(input.workflow, '工作流', MAX_WORKFLOW_CHARS);
  boolean(input.verificationPassed, '验收是否通过');
  if (input.estimatedCostMinor !== undefined) {
    integer(input.estimatedCostMinor, '预估成本（分）', 0, MAX_COST_MINOR);
  }
  if (input.costEvidence !== undefined && input.costEvidence !== 'provided' && input.costEvidence !== 'from_snapshot') {
    throw new AutoPolicyError('成本证据口径必须是 provided 或 from_snapshot。');
  }
  if (input.costEvidence === 'from_snapshot' && input.estimatedCostMinor !== undefined) {
    throw new AutoPolicyError('成本证据必须只有一个来源：指定 from_snapshot 时不得同时传入 estimatedCostMinor。');
  }

  // 调用方自报只能“加严”：声明了外部副作用或不可逆审批/动作即直接判定不可逆。
  const selfReported = isIrreversibleSideEffect({
    workflow,
    ...(input.hasExternalSideEffect === undefined ? {} : { hasExternalSideEffect: input.hasExternalSideEffect }),
    ...(input.approvalKind === undefined ? {} : { approvalKind: input.approvalKind }),
    ...(input.actions === undefined ? {} : { actions: input.actions }),
  });
  return { workflow, selfReported };
}

export class PgAutoPolicy {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  /**
   * 策略域事务：**一条连接、一个事务**内先持有策略域锁，再执行 `run`
   * （读快照 → 判定 → 落 accept）。`upsertPolicy` / `freezeAll` / `unfreezeAll` /
   * `evaluateAutoRelease` / `autoReleaseAtomically` 全部走这条路径，因此熔断提交与
   * 任何一次判定严格互斥。
   *
   * ### 为什么锁必须在 `BEGIN` 之前取，而且必须是会话级
   *
   * 需求原本写的是「`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ` + 事务级
   * `pg_advisory_xact_lock(92614012, 1)`」。这个顺序在 PostgreSQL 里**是错的**，
   * 2026-11-22 用真实双会话探针验证过：
   *
   * ```
   * RR + xact lock（锁在 BEGIN 之后取）: 等锁后读到 v=0，实际已提交 v=1 → 过期快照
   * READ COMMITTED + xact lock:          等锁后读到 v=2，实际已提交 v=2 → 新鲜
   * 先会话锁、再 BEGIN RR:               等锁后读到 v=200，实际已提交 v=200 → 新鲜
   * ```
   *
   * 原因是 REPEATABLE READ 在**事务里第一条需要快照的语句**处建立快照，而
   * `SELECT pg_advisory_xact_lock(...)` 本身就要取快照。于是：
   *
   * 1. B 事务持锁，并提交 `freezeAll`；
   * 2. A 以 RR 开始事务、执行 `pg_advisory_xact_lock` → **先建快照**，再阻塞等锁；
   * 3. B 提交并释放，A 拿到锁，但它的快照建立于 B 提交**之前** —— 后续
   *    `auto_release_control`、`auto_release_policies`、`approval_requests`、
   *    `ledger_operations` 的读取全部看不到那次熔断/结算，照样签 `auto_approved`。
   *
   * 这正好**重新打开**了本次要关掉的 TOCTOU 窗口。取锁顺序只有两种正确写法：
   *
   * - 锁在 `BEGIN` 之前取（本实现）：会话级 `pg_advisory_lock` → `BEGIN ISOLATION
   *   LEVEL REPEATABLE READ` → 快照晚于持锁，既得到 RR 的单一快照，又不存在过期快照。
   * - 用 READ COMMITTED + 事务级锁：持锁后每条语句都看到最新已提交状态。
   *
   * 本实现选前者，因为 RR 的单一快照让「连续达标计数 / 策略行 / 红线证据 / 熔断开关」
   * 全部来自同一时刻，不会在判定中途漂移。
   *
   * ### 会话级锁的释放纪律
   *
   * 会话锁不随 COMMIT/ROLLBACK 释放，探针实测：ROLLBACK 后锁仍在（残余 1 把）。
   * 因此 **`finally` 必须无条件 `pg_advisory_unlock`，且失败时 `release(true)`
   * 毁灭连接**（销毁后该 backend 的 advisory 锁实测归零）。漏一条就会把连接池毒死：
   * 归还的连接仍持着策略域锁，后续任何判定与熔断都会永久阻塞。
   */
  private async lockedTransaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    let locked = false;
    let destroyed = false;
    try {
      // 1. 会话级锁必须在 BEGIN 之前：快照必须晚于持锁，见上方 RR 探针结论。
      await db.query('SELECT pg_advisory_lock($1::int, $2::int)', [POLICY_LOCK, POLICY_LOCK_KEY]);
      locked = true;
      // 2. 持锁之后才建立事务与快照：此刻起所有读取都晚于锁获取时刻的提交。
      await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      if (locked) {
        // 锁在会话上，不用则必须显式归还；任何一步失败都直接销毁连接，绝不让
        // 一把策略域锁随连接回到池里。
        try {
          const { rows: [row] } = await db.query<{ released: boolean }>(
            'SELECT pg_advisory_unlock($1::int, $2::int) AS released', [POLICY_LOCK, POLICY_LOCK_KEY]);
          if (row?.released !== true) throw new Error('unlock failed');
        } catch (error) {
          destroyed = true;
          db.release(true);
          // 控制流不变（照旧毁灭连接 fail-closed，绝不让可能的残留锁回到池里），
          // 但必须留下结构化告警：销毁连接是池的静默收缩，没有这条日志时
          // 「池里连接越来越少」只能靠猜。告警里不带 taskId 等业务字段，
          // 只给锁键与失败原因。
          console.warn(JSON.stringify({
            event: 'auto_policy.unlock_failed',
            lock: [POLICY_LOCK, POLICY_LOCK_KEY],
            destroyed: true,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      }
      if (!destroyed) db.release();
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

    return this.lockedTransaction(async db => {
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

  /**
   * 读全局熔断控制行。**fail-closed**：控制行缺失时返回「已熔断」而不是「未熔断」。
   *
   * 背景（M7 Wave 2A / RSI P0-5 的安全补强）：此前缺行时回退
   * `global_freeze: false`，等于「把控制行删掉」就能解除全局熔断——一行
   * `DELETE FROM auto_release_control WHERE id = 1` 会让所有后续自动放行评估走
   * 到策略判定并可能直接交付。控制行是熔断器的唯一开关，它的缺失只能是异常
   * （误删、迁移失败、schema 被替换），绝不能解读成「运维选择了解除熔断」。
   *
   * 迁移 013 会插入 `(id=1, global_freeze=false)`，因此正常库永远有这一行，
   * 正常路径行为不变；只有真的丢了这一行时才收紧。`updatedBy` 写 `system`、
   * `updated_at` 写纪元起点，让审计一眼看出「这是兜底值，不是某个操作人写的」。
   */
  async readControl(db: Pool | PoolClient = this.pool): Promise<AutoReleaseControl> {
    const { rows: [row] } = await db.query<ControlRow>(
      'SELECT global_freeze, freeze_reason, updated_by, updated_at FROM auto_release_control WHERE id = 1');
    return controlOf(row ?? {
      global_freeze: true,
      freeze_reason: '控制行缺失（fail-closed）',
      updated_by: 'system',
      updated_at: new Date(0),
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
    return this.lockedTransaction(async db => {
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
    return this.lockedTransaction(async db => {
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
   * 原子自动放行：**同一条连接、同一个事务、同一把策略域锁**内完成
   * 「持锁 → 评估 → 落 decide」。
   *
   * 锁键与 `freezeAll` / `unfreezeAll` / `upsertPolicy` / `evaluateAutoRelease` 完全一致
   * （`(92614012, 1)`），因此熔断提交与本次放行严格互斥：只要本次事务还在评估到 accept
   * 的窗口内，`freezeAll` 就无法提交；反之熔断已提交时，评估读到的
   * `auto_release_control` 一定是熔断态，决策必然是 `blocked_frozen`，不会进入 `accept`。
   *
   * 为什么必须同一条连接、同一个事务：
   *
   * 1. **不能跨连接**。advisory lock 按会话持有，跨连接互斥。若外层会话先持锁，再让
   *    内层事务在另一条连接上请求同一把锁，内层会一直等一把只有外层返回后才会释放的
   *    锁——自死锁。这里全程一条 `PoolClient`，锁随 `finally` 显式释放，不存在等待环。
   * 2. **不能在池外先占连接**。`PgTasks.decide` 与 `readControl` 默认各自从 pool
   *    取连接；调用方若先占一条连接持锁，再经由仓储取第二条，池上限较小时（回归池 10、
   *    压测池 6）会把自己等死。本方法把两条路径都收敛到同一个 client。
   * 3. **锁必须覆盖 accept 本身**。只在「读熔断状态」与「落 decide」两头各自加锁
   *    仍留窗口：`freezeAll` 在两者之间提交后，一次已放行的 accept 依然会落地。
   * 4. **快照必须晚于持锁**。会话锁在 `BEGIN ... REPEATABLE READ` 之前取（见
   *    `lockedTransaction` 的探针结论），否则等锁期间提交的熔断会被过期快照漏掉。
   *
   * `accept` 由调用方注入（在给定连接上执行真正的交付写入）；未放行时不会被调用，
   * 判定与审计照常提交，供回读核对。
   */
  async autoReleaseAtomically<T>(
    input: EvaluateAutoReleaseInput,
    accept: (db: PoolClient, verdict: AutoReleaseVerdict) => Promise<T>,
  ): Promise<{ verdict: AutoReleaseVerdict; value: T | null }> {
    const { workflow, selfReported } = parseEvaluateInput(input);
    return this.lockedTransaction(async db => {
      const verdict = await this.evaluateWithin(db, input, workflow, selfReported);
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
    const { workflow, selfReported } = parseEvaluateInput(input);
    return this.lockedTransaction(db => this.evaluateWithin(db, input, workflow, selfReported));
  }

  /**
   * 判定主体：在调用方给定的连接/事务内读快照、查红线、写审计。
   *
   * 单独抽出是为了让 `autoReleaseAtomically` 能把判定与真正的 accept 放进
   * **同一个事务**——两者分开提交就会重新出现「熔断在判定后、accept 前提交」的窗口。
   *
   * 判定顺序（全部 fail-closed）：
   * 1. **工作流归属**：数据库里的 `tasks.workflow` 必须等于调用方声明；不一致则拒绝。
   * 2. **不可逆红线**：调用方自报 + 数据库委派子树核查（审批、工作流名、operationKey、
   *    账本双通道），任一条命中即永久豁免。
   * 3. 策略未启用 → 熔断 → 验收 → 预算 → 连续达标 → 放行。
   */
  private async evaluateWithin(
    db: PoolClient,
    input: EvaluateAutoReleaseInput,
    workflow: string,
    selfReported: boolean,
  ): Promise<AutoReleaseVerdict> {
    const taskId = text(input.taskId, '任务 ID', 200);
    const taskVersion = integer(input.taskVersion, '任务版本', 1, 2147483647);
    const verificationPassed = boolean(input.verificationPassed, '验收是否通过');
    // 成本证据与判定必须来自同一个快照：显式传值时由调用方在 db 上先算出（见
    // `estimateCostMinor`）；`from_snapshot` 时就在**这里**、在同一个事务连接上读，
    // 不再另开连接（另开连接会读到判定之外的另一个快照）。
    const estimatedCostMinor = input.costEvidence === 'from_snapshot'
      ? await this.estimateCostMinor(input.taskId, input.taskVersion, db)
      : (input.estimatedCostMinor === undefined
        ? 0
        : integer(input.estimatedCostMinor, '预估成本（分）', 0, MAX_COST_MINOR));

    // 不轻信自报：在事务内沿委派子树核查真实数据库状态（审批、工作流、operationKey、
    // 账本结算），任务查无记录同样 fail-closed。自报已命中时结论已定，仍做核查只为
    // 让审计带上数据库证据；核查出错按 fail-closed 处理。
    const treeFinding = await inspectTaskTree(db, taskId).catch(
      (): IrreversibleFinding => ({
        irreversible: true,
        reason: `任务 ${taskId} 的外部副作用核查失败，按不可逆处理（fail-closed）。`,
        rootWorkflow: null,
      }));

    // 0. 调用方声明的 workflow 必须就是数据库里该任务自己的工作流（Wave 2 评审 P1-3）。
    //
    // 否则：策略按 workflow 查、连续达标按 workflow 数、审计按 workflow 记，全部以
    // **调用方输入的字符串**为准。攻击面很具体——调用方可以传一个已启用策略、名字
    // 完全无害（例如 `local.jsonl-summary.v1`）的 workflow，替一个名字命中红线、
    // 或根本没登记策略的另一个工作流的任务骗到 `auto_approved`，然后用这份判定去交付。
    // 真实工作流以数据库为准，二者不一致即 fail-closed，并单独记 `workflow_mismatch`。
    //
    // 这一步先于策略读取：不一致时连「调用方声称的 workflow 有没有启用策略」都不该
    // 参与结论，审计里也不给出一个并不适用的策略行。
    const rootWorkflow = treeFinding.rootWorkflow;
    if (rootWorkflow !== null && rootWorkflow !== workflow) {
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy: null,
        decision: 'blocked_irreversible',
        reason: `调用方声明的 workflow ${workflow} 与数据库里任务 ${taskId} 的真实 workflow `
          + `${rootWorkflow} 不一致（workflow_mismatch），无法确认放行对象与策略归属，按不可逆处理拒绝自动放行。`,
        consecutivePasses: 0, estimatedCostMinor,
      });
    }

    // 判定与审计写在同一个事务、同一个快照里；连续达标次数始终真实计算并写审计，
    // 但红线判定先于一切策略判断。
    const consecutivePasses = await this.consecutiveDelivered(db, workflow, taskId);
    const { rows: [policyRow] } = await db.query<PolicyRow>(
      'SELECT * FROM auto_release_policies WHERE workflow = $1', [workflow]);
    const policy = policyRow ? policyOf(policyRow) : null;

    if (selfReported || treeFinding.irreversible) {
      const reason = treeFinding.reason.length > 0
        ? treeFinding.reason
        : `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。`;
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy,
        decision: 'blocked_irreversible', reason, consecutivePasses, estimatedCostMinor,
      });
    }

    // 2. 策略不存在或未启用：保持人工审批。
    if (!policy || !policy.enabled) {
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
        decision: 'manual_required',
        reason: policy
          ? `工作流 ${workflow} 的自动放行策略已停用，保持人工审批。`
          : `工作流 ${workflow} 未登记自动放行策略，保持人工审批。`,
      });
    }
    // 3. 熔断（全局一键收紧或单行熔断）：立即拦截。熔断开关与策略行同处一个快照，
    //    且快照晚于持锁，因此锁等待期间提交的 freezeAll 一定能被读到。
    const control = await this.readControl(db);
    if (policy.emergencyFreeze || control.globalFreeze) {
      const detail = policy.emergencyFreeze
        ? '该工作流策略已被熔断'
        : `全局一键熔断已生效${control.freezeReason ? `：${control.freezeReason}` : ''}`;
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
        decision: 'blocked_frozen', reason: `工作流 ${workflow} 自动放行被拦截：${detail}。`,
      });
    }
    // 4. 验收必须干净。
    if (policy.requireCleanVerification && !verificationPassed) {
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
        decision: 'manual_required',
        reason: `工作流 ${workflow} 要求干净验收，本次验收未通过，保持人工审批。`,
      });
    }
    // 5. 预算上限。
    if (estimatedCostMinor > policy.maxCostMinor) {
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
        decision: 'manual_required',
        reason: `工作流 ${workflow} 预估成本 ${estimatedCostMinor} 分超过上限 ${policy.maxCostMinor} 分，保持人工审批。`,
      });
    }
    // 6. 连续达标次数。
    if (consecutivePasses < policy.minConsecutivePasses) {
      return this.writeAudit(db, {
        taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
        decision: 'manual_required',
        reason: `工作流 ${workflow} 连续达标 ${consecutivePasses} 次，未达要求 ${policy.minConsecutivePasses} 次，保持人工审批。`,
      });
    }
    // 7. 全部满足：自动放行。
    return this.writeAudit(db, {
      taskId, taskVersion, workflow, policy, consecutivePasses, estimatedCostMinor,
      decision: 'auto_approved',
      reason: `工作流 ${workflow} 连续达标 ${consecutivePasses} 次（要求 ${policy.minConsecutivePasses} 次），`
        + `预估成本 ${estimatedCostMinor} 分未超上限 ${policy.maxCostMinor} 分，自动放行。`,
    });
  }

  /**
   * 任务的预估成本（分）：取该任务当前版本最新的 `routing_decision.totalCostMinor`。
   *
   * 没有路由决策的任务（例如纯本地 JSONL 汇总）确实不产生路由成本，返回 0；
   * 有路由决策时则用真实预估值，这样策略里的 `maxCostMinor` 才是有效门禁，
   * 审计里的 `estimated_cost_minor` 也才有真实数字。
   *
   * **快照口径**：`db` 给了就在这条连接上读（自动放行判定传入的是它自己那个
   * `REPEATABLE READ` 事务连接，于是策略行、熔断开关与成本证据同属一个快照）；
   * 不给时才用本仓储自己的池（只读预检等场景）。F-10 的根因正是判定在事务内、
   * 成本在事务外另取连接读——两次读取之间证据可被改写。
   *
   * 证据必须落在**同一个项目**里：`shared_contexts.project_id` 是唯一的项目边界，
   * 而无约束的 `payload->>'rootTaskId'` 只是调用方自报的字段。缺了项目围栏，
   * 别的项目写入方只要伪造 `rootTaskId` + `totalCostMinor: 0`，就能把目标任务的
   * 预估成本压到 0，直接绕过 `maxCostMinor` 预算门禁（v12 Wave 2 P1-5）。
   *
   * 项目边界取「该任务自身作用域上下文行声明的项目集合」：`scope='task', scope_id=taskId`
   * 的行由编排器以真实项目写入，跨项目的伪造写入方进不了这个集合。
   *
   * 聚合必须在 **SQL 里一次算完**，不能先取一窗再在内存里求最大值：`LIMIT` 窗口
   * 可以被刷掉——写入方灌入足够多更新的低成本记录后，真实的高成本记录被挤出窗口，
   * 「窗口内最大值」就成了 0，门禁照样失效。这里用 `MAX ... FILTER` 对全部命中行
   * 聚合，没有窗口可刷。
   *
   * 优先取当前版本的证据；没有当前版本记录时退回全版本最大值。两种情况下成本只
   * 朝「更高」走：伪造记录只能让任务退回人工，不可能让它越权自动交付。
   */
  async estimateCostMinor(
    taskId: string,
    taskVersion: number,
    db?: Pick<Pool, 'query'>,
  ): Promise<number> {
    const safeTaskId = text(taskId, '任务 ID', 200);
    const safeVersion = integer(taskVersion, '任务版本', 1, 2147483647);
    const [row] = (await (db ?? this.pool).query<{ cost: string | null }>(`
      WITH own_project AS (
        SELECT DISTINCT project_id FROM shared_contexts
        WHERE scope = 'task' AND scope_id = $1::text
      ), hits AS (
        SELECT (payload->>'totalCostMinor')::bigint AS cost,
          (payload->>'taskVersion') = $2 AS current
        FROM shared_contexts
        WHERE key = 'routing_decision'
          AND project_id IN (SELECT project_id FROM own_project)
          AND ((scope = 'task' AND scope_id = $1::text) OR payload->>'rootTaskId' = $1)
          -- 只接受与 costMinorOf 同口径的值：非负十进制整数且不超过 int 上限。
          AND payload->>'totalCostMinor' ~ '^[0-9]{1,10}$'
          AND (payload->>'totalCostMinor')::bigint <= 2147483647
      )
      SELECT COALESCE(MAX(cost) FILTER (WHERE current), MAX(cost), 0) AS cost FROM hits
    `, [safeTaskId, String(safeVersion)])).rows;
    return row?.cost === undefined || row.cost === null ? 0 : Number(row.cost);
  }

  /** 只追加审计写入 + 组装判定结果；判定与审计永远同一条语句、同一个事务。 */
  private async writeAudit(
    db: PoolClient,
    entry: {
      taskId: string;
      taskVersion: number;
      workflow: string;
      policy: AutoReleasePolicy | null;
      decision: AutoReleaseDecision;
      reason: string;
      consecutivePasses: number;
      estimatedCostMinor: number;
    },
  ): Promise<AutoReleaseVerdict> {
    const { rows: [audit] } = await db.query<AuditRow>(`
      INSERT INTO auto_release_audit(
        id, task_id, task_version, workflow, decision, reason,
        consecutive_passes, estimated_cost_minor
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, task_id, task_version, workflow, decision, reason,
        consecutive_passes, estimated_cost_minor, created_at
    `, [randomUUID(), entry.taskId, entry.taskVersion, entry.workflow, entry.decision, entry.reason,
      entry.consecutivePasses, entry.estimatedCostMinor]);
    return {
      allowed: entry.decision === 'auto_approved',
      decision: entry.decision,
      reason: entry.reason,
      consecutivePasses: entry.consecutivePasses,
      estimatedCostMinor: entry.estimatedCostMinor,
      auditId: audit!.id,
      policy: entry.policy,
    };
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
