import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * 低风险可逆任务分级自动放行策略（M3 / v12 板块 ②）。
 *
 * 两条必须分开理解的约束：
 *
 * 1. **硬红线在代码里，不在策略表里**：`isIrreversibleSideEffect` 命中即永久豁免自动放行，
 *    即使策略行把 `enabled` 置为 `true`、连续达标次数与预算全部满足，也只记录
 *    `blocked_irreversible` 审计并返回拒绝。涉及支付、对外发布、外部权威写、Webhook、
 *    发版激活、Git 推送等不可逆外部副作用的任务永远强制人工审批。
 *
 * 2. **一键收紧必须立即生效**：`freezeAll` 同时把单行全局开关 `auto_release_control.global_freeze`
 *    与全部策略行的 `emergency_freeze` 置位。全局开关覆盖尚无策略行、随后才新建策略的工作流，
 *    因此熔断不依赖“某人记得逐行置位”。
 *
 * 判定顺序 fail-closed：不可逆红线 → 未启用 → 熔断 → 验收未通过 → 超预算 → 连续达标不足 →
 * 放行。每次判定（含拒绝）都在 `auto_release_audit` 留下只追加、不可篡改的审计记录。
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

export class AutoPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutoPolicyError';
  }
}

// 92614001 迁移、92614002 RSI、92614003 委派、92614004 图、92614005..92614008 账本、
// 92614009 共享上下文、92614010 审批、92614011 共享资源锁；自动放行策略表独占 92614012。
const POLICY_LOCK = 92614012;

/** 不可逆外部副作用前缀；命中即永久豁免自动放行（大小写不敏感）。 */
const IRREVERSIBLE_PREFIXES: readonly string[] = [
  'git.push',
  'webhook.',
  'acp.publish',
  'acp.pay',
  'acp.confirm',
  'release.activate',
  'external.',
];

/** 这些审批类型本身就代表不可逆外部动作，命中即豁免。 */
const IRREVERSIBLE_APPROVAL_KINDS: readonly string[] = ['external_action', 'release_activate'];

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
 * 归一化工作流名或动作名：小写，并把 `:`、`/`、`\`、空白与常见连字符变体统一成 `.`，
 * 使 `git.push-ref`、`git/push`、`Git.Push` 这类写法都无法绕过前缀判定。
 */
function normalizeMarker(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll('::', '.')
    .replace(/[\\/:~\s]+/g, '.')
    .replaceAll('-', '.');
}

function hasIrreversibleMarker(value: string): boolean {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }
  const normalized = normalizeMarker(value);
  return IRREVERSIBLE_PREFIXES.some(prefix => normalized === prefix || normalized.startsWith(prefix)
    || normalized.includes(`.${prefix}`));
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
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [POLICY_LOCK, workflow]);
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
      await db.query('SELECT pg_advisory_xact_lock($1)', [POLICY_LOCK]);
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
      await db.query('SELECT pg_advisory_xact_lock($1)', [POLICY_LOCK]);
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
   * 评估当前任务是否可自动放行，并把判定（含拒绝）写入只追加审计。
   *
   * 参数非法直接抛 `AutoPolicyError`（fail-closed）：调用方不得把异常当成“可以继续”，
   * 也不得在异常后自行放行。
   */
  async evaluateAutoRelease(input: EvaluateAutoReleaseInput): Promise<AutoReleaseVerdict> {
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

    const irreversible = isIrreversibleSideEffect({
      workflow,
      ...(input.hasExternalSideEffect === undefined ? {} : { hasExternalSideEffect: input.hasExternalSideEffect }),
      ...(input.approvalKind === undefined ? {} : { approvalKind: input.approvalKind }),
      ...(input.actions === undefined ? {} : { actions: input.actions }),
    });

    return this.transaction(async db => {
      // 决策读快照与审计写入同一事务，避免熔断/策略变更与判定交错。
      // 连续达标次数始终真实计算并写审计，但红线判定先于一切策略判断。
      const consecutivePasses = await this.consecutiveDelivered(db, workflow, taskId);
      const { rows: [policyRow] } = await db.query<PolicyRow>(
        'SELECT * FROM auto_release_policies WHERE workflow = $1', [workflow]);
      const policy = policyRow ? policyOf(policyRow) : null;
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
        return decide('blocked_irreversible',
          `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，必须人工审批。`);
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
    });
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
