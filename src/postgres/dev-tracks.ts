import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/**
 * 多版本并行开发仓储：开发版本（dev track）与集成批次（integration batch）的生命周期
 * （M5 / v14b，迁移 `015_feature_tracks_and_integration.sql`）。
 *
 * 四条硬约束（改这个文件之前先读懂，否则很容易把 M5 的准入语义弄丢）：
 *
 * 1. **状态机只有一张转移表**。`advance` 是唯一能改 `dev_tracks.status` 的入口，
 *    表外的任何跳变都以稳定原因码 `invalid_transition` 拒绝。`updateTrackStatus` 只是
 *    `advance` 的别名（沿用 v14b 工单里的方法名），不是第二条写入路径。
 * 2. **评审结论与提交强绑定**。`review.targetSha` 必须等于这次调用生效后的 `headSha`，
 *    否则 `review_stale`。针对旧提交的评审被当成新提交的通行证，是这条设计里最容易发生的
 *    错误，因此仓储层直接拒绝，而不是交给调用方自觉。
 * 3. **准入守卫只读**。`assertIntegrable` 不写任何一行：守卫本身不能成为第二个写入者，
 *    它返回 `{ ok, tracks, rejects }`，由调用方（`integration.ts`）决定是否继续。
 *    fail-closed：任一轨道不合格即 `ok: false`，且逐条给出原因码。
 * 4. **锁域独占 `92614014`**。所有写方法先在自己的事务里取
 *    `pg_advisory_xact_lock(92614014, 1)`。这里只用**事务级**咨询锁：本仓库的既有约束是
 *    「会话级锁必须在 `BEGIN REPEATABLE READ` 之前取，否则快照过期」，改成
 *    `pg_advisory_lock` 必须先解决那条约束，不要顺手改。隔离级别用默认 `READ COMMITTED`：
 *    守卫读的是刚被锁保护的行，不需要快照隔离。
 *
 * 与 `integration_batches` 的关系：`track_keys` 数组顺序就是期望合流顺序，也是唯一权威；
 * 这里刻意不建关联表，避免「数组顺序 vs 关联表 position」两个真相。
 * 状态为 `verified → rework_required` 与 `verified → integrated` 的两个转移必须带
 * 集成批次的真实证据（失败批次 / 已就绪批次），否则任何人都能凭一句话把轨道推进到
 * 语义上并不成立的下一态。
 */

/** 本模块独占的咨询锁键空间；92614001–92614013 已被迁移、RSI、派单、图编辑、账本、审批与 Worker 池占用。 */
export const DEV_TRACK_LOCK = 92614014;
/** 本模块请求的咨询锁子键（双参 `pg_advisory_xact_lock(92614014, 1)`）。 */
export const DEV_TRACK_LOCK_KEY = 1;
/** 与迁移 015 的 `track_key` CHECK 一致。 */
export const MAX_TRACK_KEY_CHARS = 64;
/**
 * 列表读取的合法上界：`list` / `listIntegrations` 都只接受 1..1000。
 *
 * 对外导出是为了让服务端「汇总必须覆盖整批命中」的读取上限直接在编译期绑定到它，
 * 而不是各写一份 1000——两处各写一份时，仓储上界一改，汇总就会静默变成部分计数
 * （`summary.total` 看起来正常，实际只数了前 N 行）。
 */
export const MAX_DEV_TRACK_LIST_LIMIT = 1000;
/** 单个集成批次最多参与轨道数；超过即 `track_order_invalid`。 */
export const MAX_BATCH_TRACKS = 16;
/** 首次合流 + 最多 2 轮再整合；与迁移 015 的 `attempt BETWEEN 1 AND 3` 一致。 */
export const MAX_INTEGRATION_ATTEMPTS = 3;

export const DEV_TRACK_STATUSES = [
  'developing', 'verifying', 'verified', 'rework_required', 'abandoned', 'integrated',
] as const;
export type DevTrackStatus = (typeof DEV_TRACK_STATUSES)[number];

export const INTEGRATION_BATCH_STATUSES = [
  'pending', 'gating', 'merging', 'regressing', 'ready_for_release', 'released', 'failed', 'aborted',
] as const;
export type IntegrationBatchStatus = (typeof INTEGRATION_BATCH_STATUSES)[number];

/** `advance` 的唯一合法转移表。表外一律 `invalid_transition`。 */
export const DEV_TRACK_TRANSITIONS: Readonly<Record<DevTrackStatus, readonly DevTrackStatus[]>> =
  Object.freeze({
    developing: Object.freeze(['verifying', 'abandoned'] as const),
    verifying: Object.freeze(['verified', 'rework_required', 'abandoned'] as const),
    verified: Object.freeze(['rework_required', 'integrated', 'abandoned'] as const),
    rework_required: Object.freeze(['verifying', 'abandoned'] as const),
    // 终态：已集成的轨道不可放弃、不可返工，只能由新轨道承接。
    integrated: Object.freeze([] as const),
    abandoned: Object.freeze([] as const),
  });

/**
 * `advanceIntegration` 的合法转移表。`failed` 只能转 `aborted`，`released` / `aborted` 是终态。
 *
 * `regressing → ready_for_release` 是**引擎真实执行的最后一步**：上线前全量回归在
 * `regressing` 阶段跑完、CAS 已把 `main` 推进到候选提交之后，批次才落
 * `ready_for_release`。缺了这条转移，引擎要么被状态机拒绝（整批失败但 main 已经动过），
 * 要么只能绕开状态机写库（第二真相）。Wave 2C 审计 P0-1 就是这条缺口。
 */
export const INTEGRATION_TRANSITIONS:
Readonly<Record<IntegrationBatchStatus, readonly IntegrationBatchStatus[]>> = Object.freeze({
  pending: Object.freeze(['gating', 'failed', 'aborted'] as const),
  // 同一状态下重复推进是合法的：门禁阶段按项回写，不改变状态。
  gating: Object.freeze(['gating', 'merging', 'failed', 'aborted'] as const),
  merging: Object.freeze(['merging', 'gating', 'regressing', 'ready_for_release', 'failed', 'aborted'] as const),
  regressing: Object.freeze(
    ['regressing', 'gating', 'merging', 'ready_for_release', 'failed', 'aborted'] as const,
  ),
  ready_for_release: Object.freeze(['released', 'failed', 'aborted'] as const),
  released: Object.freeze([] as const),
  failed: Object.freeze(['aborted'] as const),
  aborted: Object.freeze([] as const),
});

/** 准入守卫的稳定拒绝原因码（HTTP 层与 UIG 直接消费，改名即破坏契约）。 */
export type DevTrackRejectCode =
  | 'track_missing'
  | 'track_not_verified'
  | 'review_not_ready'
  | 'review_has_p0'
  | 'review_digest_missing'
  | 'head_sha_missing'
  | 'base_sha_diverged'
  | 'track_duplicate'
  | 'track_order_invalid'
  | 'verification_missing'
  | 'verification_failed';

/** `DevTrackError.reason` 的稳定取值。 */
export type DevTrackErrorReason =
  | 'invalid_input'
  | 'not_found'
  | 'invalid_transition'
  | 'review_stale'
  | 'track_key_conflict'
  | 'batch_key_conflict'
  | 'integration_failure_not_recorded'
  | 'integration_not_ready'
  | 'attempt_exhausted'
  /** 建批次时参与轨道不满足准入（缺失 / 未 verified / 评审不干净）。 */
  | 'track_not_integrable';

export class DevTrackError extends Error {
  readonly reason: DevTrackErrorReason;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(reason: DevTrackErrorReason, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'DevTrackError';
    this.reason = reason;
    this.details = details;
  }
}

export interface VerificationCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly durationMs?: number;
  readonly detail?: string;
}

/** 验证配方结果（check / build / docs-check / harness-check 的逐项结论）。 */
export interface VerificationSummary {
  readonly passed: boolean;
  readonly checks: readonly VerificationCheck[];
  readonly completedAt?: string;
  readonly detail?: string;
}

export interface DevTrackRow {
  readonly id: string;
  readonly trackKey: string;
  readonly title: string;
  readonly requirementRef: string;
  readonly baseSha: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly status: DevTrackStatus;
  readonly headSha: string | null;
  readonly changedPaths: readonly string[];
  readonly reviewReadyToMerge: boolean;
  readonly reviewP0Count: number;
  readonly reviewP1Count: number;
  readonly reviewDigest: string | null;
  /**
   * 验证配方结果。库里的单列 `verification` jsonb 是唯一真相；`verificationSummary`
   * 是同一份数据在应用层的别名（v14b 工单与 Wave 2 用这个名字读取），不是第二列。
   */
  readonly verification: VerificationSummary;
  readonly verificationSummary: VerificationSummary;
  readonly preview: Record<string, unknown> | null;
  readonly taskId: string | null;
  readonly idempotencyKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly verifiedAt: string | null;
  readonly integratedAt: string | null;
}

export interface PreviewState {
  readonly status: 'starting' | 'running' | 'stopped' | 'failed';
  readonly port?: number;
  readonly schema?: string;
  readonly artifactDir?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly stoppedAt?: string;
  readonly lastHealth?: Record<string, unknown>;
  readonly error?: string;
}

export interface IntegrationBatchRow {
  readonly id: string;
  readonly batchKey: string;
  readonly targetBranch: string;
  readonly baseSha: string;
  readonly candidateSha: string | null;
  readonly status: IntegrationBatchStatus;
  readonly trackKeys: readonly string[];
  readonly mergeOrder: readonly unknown[];
  readonly attempt: number;
  readonly reintegration: readonly unknown[];
  readonly regressions: readonly unknown[];
  readonly lastError: string | null;
  readonly release: Record<string, unknown> | null;
  readonly idempotencyKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly readyAt: string | null;
  readonly releasedAt: string | null;
  /*
   * 以下四个是既有列的**别名**（v14b 工单与 Wave 2 的字段名），不是新列：
   *  - `integratedSha`        = `candidate_sha`（合流成功后的候选提交）
   *  - `conflictReport`       = `last_error`（最后一次冲突/门禁失败的说明）
   *  - `reintegrationRounds`  = `attempt - 1`（已用再整合轮次）
   *  - `regressionSummary`    = `regressions`（六类回归逐项回执）
   * 同名列只有一处真相，别名只做投影，绝不另起一列双写。
   */
  readonly integratedSha: string | null;
  readonly conflictReport: string | null;
  readonly reintegrationRounds: number;
  readonly regressionSummary: readonly unknown[];
  /** 本批次若已就绪/已发行，写盘时的发行 SHA；否则为 null。 */
  readonly releaseSha: string | null;
  /** 发行时的上一版 SHA（秒级回滚目标）；来自 `release.previousSha`。 */
  readonly previousReleaseSha: string | null;
  /** `last_error` 的别名（与 v14b 工单里的 `error` 字段同名同义）。 */
  readonly error: string | null;
}

export interface CreateDevTrackInput {
  readonly trackKey: string;
  readonly title: string;
  readonly requirementRef: string;
  readonly baseSha: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly changedPaths?: readonly string[];
  readonly taskId?: string | null;
  readonly idempotencyKey?: string | null;
}

export interface ListDevTracksFilter {
  readonly status?: DevTrackStatus;
  readonly baseSha?: string;
  readonly limit?: number;
}

export interface ReviewConclusionInput {
  readonly readyToMerge: boolean;
  readonly p0Count: number;
  readonly p1Count?: number;
  /** `review_digest`：评审结论的可复现摘要（64 位小写十六进制）。 */
  readonly digest: string;
  /** 这次评审针对的提交；必须等于本次调用生效后的 `headSha`。 */
  readonly targetSha: string;
}

export interface AdvanceDevTrackInput {
  readonly status: DevTrackStatus;
  readonly headSha?: string;
  readonly verification?: VerificationSummary;
  readonly review?: ReviewConclusionInput;
  readonly changedPaths?: readonly string[];
  /**
   * 集成批次证据：`verified → rework_required` 必须是某个**失败**批次的成员；
   * `verified → integrated` 必须指向一个 `ready_for_release` / `released` 批次。
   */
  readonly batchId?: string;
  readonly detail?: string;
}

export interface AssertIntegrableOptions {
  /** 本批次的基线；给出时才做 `base_sha_diverged` 判定。 */
  readonly baseSha?: string;
  /**
   * 判定 `ancestor` 是否为 `descendant` 祖先的回调（git 侧提供：`integration.ts` 注入）。
   * 声明了 `baseSha` 却没给回调时 fail-closed：无法证明的祖先关系一律按分叉处理。
   */
  readonly isAncestor?: (ancestorSha: string, descendantSha: string) => boolean | Promise<boolean>;
  /** 是否要求 `verification.passed === true`；默认 true（M5 的准入判据）。 */
  readonly requireVerification?: boolean;
}

export interface IntegrableReject {
  readonly trackKey: string;
  readonly code: DevTrackRejectCode;
  readonly detail: string;
}

export interface IntegrableResult {
  readonly ok: boolean;
  readonly tracks: readonly DevTrackRow[];
  readonly rejects: readonly IntegrableReject[];
}

export interface CreateIntegrationBatchInput {
  /**
   * 调用方指定的批次主键（36 位小写 UUID）。
   *
   * 缺省时本方法自己 `randomUUID()`。之所以允许调用方指定：集成引擎在**建行之前**
   * 就要用批次 id 派生临时分支名（`aap/integrate/<id>`）、工作树目录与资源锁
   * `owner.taskId`；建行后再把 id 换成另一个值，会让这四处指向不同的批次。
   * 给了就必须与调用方后续使用的 id 完全一致，否则证据链断裂。
   */
  readonly id?: string;
  readonly batchKey: string;
  readonly baseSha: string;
  readonly trackKeys: readonly string[];
  readonly attempt?: number;
  readonly idempotencyKey?: string | null;
  /**
   * 跳过准入校验（默认**不跳过**）。
   *
   * 只允许直接构造纯状态机行（没有任何 `dev_tracks` 行）的单测置 `true`；生产入口
   * 一律不传。准入判据本身在 `assertIntegrable` 里实现，这里是同一套判据在建行时强制
   * 执行——「轨道必须存在、都已 verified、评审已放行且零 P0」，任何一条不满足就拒绝
   * 建行，绝不先建行后补查（那会让一个注定失败的批次占住 `batch_key`）。
   */
  readonly skipAdmissionCheck?: boolean;
  /**
   * 祖先判定回调（git 侧提供，引擎注入）。准入要求轨道基线是批次基线的祖先；
   * 不给回调时只有「基线完全相等」的轨道能通过——无法证明的祖先关系一律按分叉处理。
   */
  readonly isAncestor?: (ancestorSha: string, descendantSha: string) => boolean | Promise<boolean>;
}

export interface ListIntegrationBatchesFilter {
  readonly status?: IntegrationBatchStatus;
  readonly baseSha?: string;
  readonly limit?: number;
}

export interface AdvanceIntegrationBatchInput {
  readonly status: IntegrationBatchStatus;
  readonly candidateSha?: string | null;
  readonly mergeOrder?: readonly unknown[];
  readonly reintegration?: readonly unknown[];
  readonly regressions?: readonly unknown[];
  readonly error?: string | null;
  readonly release?: Record<string, unknown> | null;
  /** 再整合轮次：只能 +1，且不超过 `MAX_INTEGRATION_ATTEMPTS`。 */
  readonly attempt?: number;
  // ---- 以下为 v14b 工单字段名的别名，写入同一批既有列，不产生第二份数据 ----
  /** `candidateSha` 的别名。 */
  readonly integratedSha?: string | null;
  /** `error` / `last_error` 的别名。 */
  readonly conflictReport?: string | null;
  /** `regressions` 的别名。 */
  readonly regressionSummary?: readonly unknown[];
  /** 发行 SHA；与 `previousReleaseSha` 一起写进 `release` 元数据。 */
  readonly releaseSha?: string;
  readonly previousReleaseSha?: string;
}

interface TrackDbRow {
  id: string;
  track_key: string;
  title: string;
  requirement_ref: string;
  base_sha: string;
  branch: string;
  worktree_path: string;
  status: DevTrackStatus;
  head_sha: string | null;
  changed_paths: unknown;
  review_ready_to_merge: boolean;
  review_p0_count: number;
  review_p1_count: number;
  review_digest: string | null;
  verification: unknown;
  preview: unknown;
  task_id: string | null;
  idempotency_key: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  verified_at: Date | string | null;
  integrated_at: Date | string | null;
}

interface BatchDbRow {
  id: string;
  batch_key: string;
  target_branch: string;
  base_sha: string;
  candidate_sha: string | null;
  status: IntegrationBatchStatus;
  track_keys: unknown;
  merge_order: unknown;
  attempt: number;
  reintegration: unknown;
  regressions: unknown;
  last_error: string | null;
  release: unknown;
  idempotency_key: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  ready_at: Date | string | null;
  released_at: Date | string | null;
}

const SHA40 = /^[a-f0-9]{40}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const TRACK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new DevTrackError('invalid_input', `${field} 必须是字符串。`);
  const text = value.trim();
  if (text.length < 1 || text.length > max) {
    throw new DevTrackError('invalid_input', `${field} 长度必须在 1 到 ${max} 之间。`);
  }
  return text;
}

function requireSha40(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA40.test(value)) {
    throw new DevTrackError('invalid_input', `${field} 必须是 40 位小写十六进制提交 SHA（不接受 HEAD 这类可漂移值）。`);
  }
  return value;
}

function requiredUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new DevTrackError('invalid_input', `${field} 必须是 UUID。`);
  }
  return value;
}

/**
 * 两个同义字段（主名与 v14b 工单别名）同时给出时，必须逐字相等；
 * 不一致就拒绝，而不是挑一个用——否则同一列会出现两个互不相同的声称值。
 */
function mergeAlias(primary: unknown, alias: unknown, primaryName: string, aliasName: string): unknown {
  if (primary === undefined) return alias;
  if (alias === undefined) return primary;
  if (JSON.stringify(primary) !== JSON.stringify(alias)) {
    throw new DevTrackError(
      'invalid_input',
      `${primaryName} 与 ${aliasName} 是同一字段的两种写法，同时给出时必须一致。`,
      { [primaryName]: primary, [aliasName]: alias },
    );
  }
  return primary;
}

function requireStatus<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new DevTrackError('invalid_input', `${field} 必须是 ${allowed.join(' / ')} 之一。`);
  }
  return value as T;
}

function requireTrackKey(value: unknown): string {
  if (typeof value !== 'string' || !TRACK_KEY.test(value)) {
    throw new DevTrackError(
      'invalid_input',
      `trackKey 必须匹配 ${String(TRACK_KEY)}（首字符字母或数字，最长 ${MAX_TRACK_KEY_CHARS} 字符）。`,
    );
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new DevTrackError('invalid_input', `${field} 必须是字符串数组。`);
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new DevTrackError('invalid_input', `${field}[${index}] 必须是非空字符串。`);
    }
    return item;
  });
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DevTrackError('invalid_input', `${field} 必须是 JSON 对象。`);
  }
  return value as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 列表与汇总共用的过滤条件构造（F-18）。
//
// 抽出来是为了让 `list` 与 `summarizeTracks`（以及 `listIntegrations` 与
// `summarizeIntegrations`）**不可能**因为「一个改了一个没改」而统计口径分叉：
// 两条 SQL 的 WHERE 由同一段代码生成，校验也走同一条路径。此前汇总靠一次
// `limit: 1000` 的 `list` 读取再内存计数，两处口径虽然当下相同，但是靠约定维持的；
// 现在由构造器保证。
// ---------------------------------------------------------------------------

interface FilterSql {
  readonly clauses: readonly string[];
  readonly values: readonly unknown[];
}

function trackFilterOf(filter: Omit<ListDevTracksFilter, 'limit'>): FilterSql {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (filter.status !== undefined) {
    values.push(requireStatus(filter.status, DEV_TRACK_STATUSES, 'status'));
    clauses.push(`status=$${values.length}`);
  }
  if (filter.baseSha !== undefined) {
    values.push(requireSha40(filter.baseSha, 'baseSha'));
    clauses.push(`base_sha=$${values.length}`);
  }
  return { clauses, values };
}

function batchFilterOf(filter: Omit<ListIntegrationBatchesFilter, 'limit'>): FilterSql {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (filter.status !== undefined) {
    values.push(requireStatus(filter.status, INTEGRATION_BATCH_STATUSES, 'status'));
    clauses.push(`status=$${values.length}`);
  }
  if (filter.baseSha !== undefined) {
    values.push(requireSha40(filter.baseSha, 'baseSha'));
    clauses.push(`base_sha=$${values.length}`);
  }
  return { clauses, values };
}

/** 全零状态计数表：**每个合法键都出现**，缺项补 0 由调用方逐行覆盖。 */
function emptyStatusCounts<T extends string>(statuses: readonly T[]): Record<T, number> {
  const counts = {} as Record<T, number>;
  for (const status of statuses) counts[status] = 0;
  return counts;
}

/**
 * `count(*)` 的返回值归一成 JS 数字。
 *
 * `pg` 把 `bigint`（`int8`）当字符串返回（超过 2^53 会失真），这里显式转 `Number`：
 * 开发版本与集成批次的数量远达不到 `Number.MAX_SAFE_INTEGER`，但**先判安全范围**
 * 再转换——真到了那个量级，宁可抛错也不要静默给出一个错的计数。
 */
function countOf(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DevTrackError('invalid_input', `汇总计数 ${String(value)} 超出安全整数范围，拒绝汇总。`);
  }
  return parsed;
}

/** 把库里的 `verification` jsonb 归一到 `VerificationSummary`；非法形状按「未通过」处理，绝不猜成通过。 */
export function normalizeVerification(value: unknown): VerificationSummary {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { passed: false, checks: [] };
  }
  const raw = value as Record<string, unknown>;
  const checks: VerificationCheck[] = Array.isArray(raw.checks)
    ? raw.checks.flatMap(item => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return [];
      const check = item as Record<string, unknown>;
      if (typeof check.name !== 'string') return [];
      return [{
        name: check.name,
        passed: check.passed === true,
        ...(typeof check.durationMs === 'number' ? { durationMs: check.durationMs } : {}),
        ...(typeof check.detail === 'string' ? { detail: check.detail } : {}),
      }];
    })
    : [];
  return {
    // 只有显式 `passed === true` 才算通过；缺字段或类型不对都按未通过。
    passed: raw.passed === true,
    checks,
    ...(typeof raw.completedAt === 'string' ? { completedAt: raw.completedAt } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
  };
}

function toTrackRow(row: TrackDbRow): DevTrackRow {
  const verification = normalizeVerification(row.verification);
  return {
    id: row.id,
    trackKey: row.track_key,
    title: row.title,
    requirementRef: row.requirement_ref,
    baseSha: row.base_sha,
    branch: row.branch,
    worktreePath: row.worktree_path,
    status: row.status,
    headSha: row.head_sha,
    changedPaths: Array.isArray(row.changed_paths)
      ? row.changed_paths.filter((item): item is string => typeof item === 'string')
      : [],
    reviewReadyToMerge: row.review_ready_to_merge === true,
    reviewP0Count: Number(row.review_p0_count ?? 0),
    reviewP1Count: Number(row.review_p1_count ?? 0),
    reviewDigest: row.review_digest,
    verification,
    verificationSummary: verification,
    preview: row.preview === null || typeof row.preview !== 'object' || Array.isArray(row.preview)
      ? null
      : row.preview as Record<string, unknown>,
    taskId: row.task_id,
    idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
    verifiedAt: iso(row.verified_at),
    integratedAt: iso(row.integrated_at),
  };
}

function toBatchRow(row: BatchDbRow): IntegrationBatchRow {
  const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? [...value] : []);
  const release = row.release === null || typeof row.release !== 'object' || Array.isArray(row.release)
    ? null
    : row.release as Record<string, unknown>;
  const releaseSha = release !== null && typeof release.releaseSha === 'string' ? release.releaseSha : null;
  const previousReleaseSha = release !== null && typeof release.previousSha === 'string'
    ? release.previousSha
    : null;
  const regressions = listOf(row.regressions);
  const attempt = Number(row.attempt ?? 1);
  return {
    id: row.id,
    batchKey: row.batch_key,
    targetBranch: row.target_branch,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    status: row.status,
    trackKeys: listOf(row.track_keys).filter((item): item is string => typeof item === 'string'),
    mergeOrder: listOf(row.merge_order),
    attempt,
    reintegration: listOf(row.reintegration),
    regressions,
    lastError: row.last_error,
    release,
    idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at) ?? '',
    updatedAt: iso(row.updated_at) ?? '',
    readyAt: iso(row.ready_at),
    releasedAt: iso(row.released_at),
    integratedSha: row.candidate_sha,
    conflictReport: row.last_error,
    reintegrationRounds: Math.max(0, attempt - 1),
    regressionSummary: regressions,
    releaseSha,
    previousReleaseSha,
    error: row.last_error,
  };
}

function normalizeTrackKeys(trackKeys: unknown): string[] {
  if (!Array.isArray(trackKeys) || trackKeys.length < 1 || trackKeys.length > MAX_BATCH_TRACKS) {
    throw new DevTrackError(
      'invalid_input',
      `trackKeys 必须是 1 到 ${MAX_BATCH_TRACKS} 个轨道标识的数组。`,
      { maxTracks: MAX_BATCH_TRACKS },
    );
  }
  return trackKeys.map(item => requireTrackKey(item));
}

function assertNoDuplicateTrackKeys(trackKeys: readonly string[]): void {
  const seen = new Set<string>();
  const duplicates = trackKeys.filter(key => (seen.has(key) ? true : (seen.add(key), false)));
  if (duplicates.length) {
    throw new DevTrackError('invalid_input', `trackKeys 内存在重复轨道：${[...new Set(duplicates)].join(', ')}。`, {
      duplicates: [...new Set(duplicates)],
    });
  }
}

/**
 * `PgDevTracks`：开发版本与集成批次的唯一写入口。
 *
 * 全部写方法在各自事务里持 `pg_advisory_xact_lock(92614014, 1)`；`assertIntegrable` 只读，
 * 不取写锁也不写任何行。
 */
export class PgDevTracks {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1,$2)', [DEV_TRACK_LOCK, DEV_TRACK_LOCK_KEY]);
      const result = await run(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /** 幂等创建：同一 `idempotencyKey` 重复调用返回已有行，不产生第二条。 */
  async create(input: CreateDevTrackInput): Promise<DevTrackRow> {
    const trackKey = requireTrackKey(input?.trackKey);
    const title = requiredText(input?.title, 'title', 200);
    const requirementRef = requiredText(input?.requirementRef, 'requirementRef', 200);
    const baseSha = requireSha40(input?.baseSha, 'baseSha');
    const branch = requiredText(input?.branch, 'branch', 200);
    const worktreePath = requiredText(input?.worktreePath, 'worktreePath', 1000);
    const changedPaths = input?.changedPaths === undefined
      ? []
      : stringArray(input.changedPaths, 'changedPaths');
    const idempotencyKey = input?.idempotencyKey === undefined || input.idempotencyKey === null
      ? null
      : requiredText(input.idempotencyKey, 'idempotencyKey', 200);
    const taskId = input?.taskId === undefined || input.taskId === null
      ? null
      : requiredUuid(input.taskId, 'taskId');

    return this.transaction(async db => {
      if (idempotencyKey !== null) {
        const { rows } = await db.query<TrackDbRow>(
          'SELECT * FROM dev_tracks WHERE idempotency_key=$1', [idempotencyKey]);
        if (rows[0]) return toTrackRow(rows[0]);
      }
      const id = randomUUID();
      try {
        const { rows: [row] } = await db.query<TrackDbRow>(`
          INSERT INTO dev_tracks (
            id, track_key, title, requirement_ref, base_sha, branch, worktree_path,
            status, changed_paths, task_id, idempotency_key
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,'developing',$8::jsonb,$9,$10)
          RETURNING *
        `, [
          id, trackKey, title, requirementRef, baseSha, branch, worktreePath,
          JSON.stringify(changedPaths), taskId, idempotencyKey,
        ]);
        return toTrackRow(row);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '23505') {
          throw new DevTrackError('track_key_conflict', `轨道 ${trackKey} 已存在。`, { trackKey });
        }
        throw error;
      }
    });
  }

  async get(id: string): Promise<DevTrackRow | null> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new DevTrackError('invalid_input', 'id 必须是 UUID。');
    }
    const { rows: [row] } = await this.pool.query<TrackDbRow>('SELECT * FROM dev_tracks WHERE id=$1', [id]);
    return row ? toTrackRow(row) : null;
  }

  async getByKey(trackKey: string): Promise<DevTrackRow | null> {
    const key = requireTrackKey(trackKey);
    const { rows: [row] } = await this.pool.query<TrackDbRow>(
      'SELECT * FROM dev_tracks WHERE track_key=$1', [key]);
    return row ? toTrackRow(row) : null;
  }

  /**
   * 按幂等键读一条开发版本的 id（只读，命中 `dev_tracks(idempotency_key)` 的唯一索引）。
   *
   * `create` 内部已经做过同一判定，但它只返回行、表达不了「新建还是命中」，而 HTTP
   * 需要据此区分 201 与 200。读方法归仓储所有：调用方不应再自己拼业务表的 SQL。
   * 键的形态与 `create` 同口径（1..200 个字符，去首尾空白后非空），不合法即
   * `invalid_input`，绝不把格式错误当作「没有命中」。
   */
  async findTrackByIdempotencyKey(idempotencyKey: string): Promise<string | null> {
    const key = requiredText(idempotencyKey, 'idempotencyKey', 200);
    const { rows: [row] } = await this.pool.query<{ id: string }>(
      'SELECT id FROM dev_tracks WHERE idempotency_key=$1', [key]);
    return row?.id ?? null;
  }

  async list(filter: ListDevTracksFilter = {}): Promise<DevTrackRow[]> {
    const { clauses, values: rawValues } = trackFilterOf(filter);
    const values: unknown[] = [...rawValues];
    const limit = filter.limit === undefined ? 100 : filter.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DEV_TRACK_LIST_LIMIT) {
      throw new DevTrackError('invalid_input', `limit 必须是 1 到 ${MAX_DEV_TRACK_LIST_LIMIT} 的整数。`);
    }
    values.push(limit);
    const { rows } = await this.pool.query<TrackDbRow>(`
      SELECT * FROM dev_tracks
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, created_at DESC
      LIMIT $${values.length}
    `, values);
    return rows.map(toTrackRow);
  }

  /**
   * 按状态汇总开发版本（M7 Wave 2A / F-18）。**由 PostgreSQL 做 `GROUP BY status`**。
   *
   * 为什么必须下推：列表路由此前用一次 `limit: 1000` 的读取把命中行全拉回内存再计数。
   * 两个后果——(1) 超过 1000 条时 `summary.total` 静默停在 1000，运维无法回答「总共
   * 有多少个开发版本」；(2) 每次列表请求都要传 1000 行完整轨道记录（含 jsonb 的
   * `verification` / `preview` / `changed_paths`），只为数个数。
   *
   * 口径与 `list` **逐字相同**：同一套 `status` / `baseSha` 校验（`requireStatus` /
   * `requireSha40`），非法值抛同一种 `DevTrackError`，绝不把格式错误当成「没有命中」。
   * 六个合法状态键一定全部出现（缺项补 0），`total` 等于各键之和。
   */
  async summarizeTracks(filter: Omit<ListDevTracksFilter, 'limit'> = {}): Promise<{
    total: number;
    byStatus: Record<DevTrackStatus, number>;
  }> {
    const { clauses, values: rawValues } = trackFilterOf(filter);
    const values: unknown[] = [...rawValues];
    const { rows } = await this.pool.query<{ status: string; count: string | number }>(`
      SELECT status, count(*) AS count FROM dev_tracks
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      GROUP BY status
    `, values);
    const byStatus = emptyStatusCounts(DEV_TRACK_STATUSES);
    for (const row of rows) {
      // 数据库的 CHECK 约束保证 status 落在枚举内；真出现枚举外的值说明 schema 被改过，
      // 这时**不静默丢弃**——它会计入 total 之外，但至少让 count 与 status 键不吻合，
      // 比悄悄把它加进某个桶要好。这里选择直接抛错：汇总失真比接口报错更难发现。
      if (!(row.status in byStatus)) {
        throw new DevTrackError(
          'invalid_input',
          `dev_tracks.status 出现受控枚举外的值 ${JSON.stringify(row.status)}，拒绝汇总。`,
        );
      }
      byStatus[row.status as DevTrackStatus] = countOf(row.count);
    }
    const total = Object.values(byStatus).reduce((sum, value) => sum + value, 0);
    return { total, byStatus };
  }

  /**
   * 状态机推进（唯一入口）。
   *
   * 转移表见 `DEV_TRACK_TRANSITIONS`；两个需要集成证据的转移在本方法内读取
   * `integration_batches` 核对，不接受调用方自报。
   */
  async advance(id: string, input: AdvanceDevTrackInput): Promise<DevTrackRow> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new DevTrackError('invalid_input', 'id 必须是 UUID。');
    }
    return this.transaction(db => this.advanceWithin(db, id, input));
  }

  /**
   * `advance` 的事务内实现：调用方必须已经持有本模块的写事务（咨询锁）。
   *
   * 抽出来是为了让 `markTracksIntegrated` 在**同一个事务**里批量翻转多条轨道：
   * 「批次已就绪」与「参与轨道都 integrated」要么一起成立，要么一条都不成立。
   * 所有转移判据仍只写在这里，不存在第二条改状态路径。
   */
  private async advanceWithin(
    db: PoolClient,
    id: string,
    input: AdvanceDevTrackInput,
  ): Promise<DevTrackRow> {
    const next = requireStatus(input?.status, DEV_TRACK_STATUSES, 'status');
    const headSha = input?.headSha === undefined ? null : requireSha40(input.headSha, 'headSha');
    const verification = input?.verification === undefined
      ? null
      : this.assertVerificationShape(input.verification);
    const review = input?.review === undefined ? null : this.assertReviewShape(input.review);
    const changedPaths = input?.changedPaths === undefined
      ? null
      : stringArray(input.changedPaths, 'changedPaths');
    const batchId = input?.batchId === undefined || input.batchId === null
      ? null
      : requiredUuid(input.batchId, 'batchId');

    const { rows: [current] } = await db.query<TrackDbRow>(
      'SELECT * FROM dev_tracks WHERE id=$1 FOR UPDATE', [id]);
    if (!current) throw new DevTrackError('not_found', `轨道 ${id} 不存在。`, { id });

    const from = current.status;
    if (from === next) {
      throw new DevTrackError('invalid_transition', `轨道已处于 ${from}，不能重复推进到同一状态。`, { from, to: next });
    }
    const allowed = DEV_TRACK_TRANSITIONS[from];
    if (!allowed.includes(next)) {
      throw new DevTrackError(
        'invalid_transition',
        `不允许的状态转移 ${from} → ${next}；${allowed.length ? `合法目标为 ${allowed.join(' / ')}` : '该状态是终态'}。`,
        { from, to: next, allowed: [...allowed] },
      );
    }

    // 生效后的 headSha：本方法里只有 developing→verifying 与 rework_required→verifying
    // 允许写入新提交，其余转移沿用库内现值。
    let effectiveHead = current.head_sha;
    if (headSha !== null) {
      if (from !== 'developing' && from !== 'rework_required') {
        throw new DevTrackError(
          'invalid_input',
          `只有 developing → verifying 与 rework_required → verifying 能写入新的 headSha（当前 ${from} → ${next}）。`,
          { from, to: next },
        );
      }
      effectiveHead = headSha;
    }
    if (next === 'verifying' && (effectiveHead === null || !SHA40.test(effectiveHead))) {
      throw new DevTrackError(
        'invalid_input', `${from} → verifying 必须提供 40 位 headSha。`, { from, to: next });
    }

    // 评审结论与提交强绑定：这一条必须先于任何写库判定。
    if (review !== null) {
      if (effectiveHead === null) {
        throw new DevTrackError('review_stale', '轨道尚无 headSha，评审结论无处绑定。', { from, to: next });
      }
      if (review.targetSha !== effectiveHead) {
        throw new DevTrackError(
          'review_stale',
          `评审针对 ${review.targetSha}，但本次生效提交是 ${effectiveHead}；请对新提交重新评审。`,
          { targetSha: review.targetSha, headSha: effectiveHead },
        );
      }
    }

    if (next === 'verified') {
      if (verification === null) {
        throw new DevTrackError(
          'invalid_input', 'verifying → verified 必须提交 verification 逐项结论。', { from, to: next });
      }
      if (!verification.passed || verification.checks.some(check => !check.passed)) {
        throw new DevTrackError(
          'invalid_transition',
          'verification 未全部通过，不能进入 verified（应先转 rework_required 并记录失败明细）。',
          { from, to: next, failed: verification.checks.filter(check => !check.passed).map(check => check.name) },
        );
      }
    }
    if (next === 'rework_required') {
      const failed = verification !== null && (!verification.passed || verification.checks.some(check => !check.passed));
      if (from === 'verifying' && !failed) {
        throw new DevTrackError(
          'invalid_transition',
          'verifying → rework_required 必须有失败的验证项；全部通过应转 verified。',
          { from, to: next },
        );
      }
      if (from === 'verified') {
        const batch = await this.findIntegrationFailureEvidence(db, current.track_key, batchId);
        if (batch === null) {
          throw new DevTrackError(
            'integration_failure_not_recorded',
            'verified → rework_required 只允许在已进入某个批次并再整合失败后发生；未找到失败批次证据。',
            { trackKey: current.track_key, batchId },
          );
        }
      }
    }
    if (next === 'integrated') {
      // 应用层先判一次（迁移 015 的 `dev_tracks_integrity_requires_clean_review` 是第二道）：
      // 直接撞数据库约束只会给调用方一条 23514，说不出「缺什么」。
      const readyToMerge = review !== null ? review.readyToMerge : current.review_ready_to_merge;
      const p0Count = review !== null ? review.p0Count : current.review_p0_count;
      if (readyToMerge !== true) {
        throw new DevTrackError(
          'integration_not_ready',
          '只有只读交叉评审给出 reviewReadyToMerge=true 的轨道才能标记 integrated。',
          { trackKey: current.track_key },
        );
      }
      if (Number(p0Count) > 0) {
        throw new DevTrackError(
          'integration_not_ready',
          `评审仍有 ${p0Count} 个 P0 问题，不能标记 integrated。`,
          { trackKey: current.track_key, reviewP0Count: p0Count },
        );
      }
      const batch = await this.findReadyIntegrationEvidence(db, current.track_key, batchId);
      if (batch === null) {
        throw new DevTrackError(
          'integration_not_ready',
          '只有 ready_for_release / released 批次包含该轨道且候选提交就绪时才能标记 integrated。',
          { trackKey: current.track_key, batchId },
        );
      }
    }

    const reviewFromInput = review !== null;
    const clearingReview = from === 'rework_required' && next === 'verifying';
    const { rows: [row] } = await db.query<TrackDbRow>(`
      UPDATE dev_tracks SET
        status=$2,
        head_sha=$3,
        changed_paths=COALESCE($4::jsonb, changed_paths),
        verification=CASE WHEN $5::jsonb IS NULL THEN verification ELSE $5::jsonb END,
        review_ready_to_merge=CASE WHEN $6 THEN $7::boolean
                                   WHEN $8 THEN false
                                   ELSE review_ready_to_merge END,
        review_p0_count=CASE WHEN $6 THEN $9::int
                             WHEN $8 THEN 0
                             ELSE review_p0_count END,
        review_p1_count=CASE WHEN $6 THEN $10::int
                             WHEN $8 THEN 0
                             ELSE review_p1_count END,
        review_digest=CASE WHEN $6 THEN $11::text
                           WHEN $8 THEN NULL
                           ELSE review_digest END,
        verified_at=CASE WHEN $2='verified' THEN clock_timestamp() ELSE verified_at END,
        integrated_at=CASE WHEN $2='integrated' THEN clock_timestamp() ELSE integrated_at END,
        updated_at=clock_timestamp()
      WHERE id=$1
      RETURNING *
    `, [
      id, next, effectiveHead,
      changedPaths === null ? null : JSON.stringify(changedPaths),
      // rework → verifying 时清空旧验证结论：它针对的是旧提交。
      verification === null ? (clearingReview ? JSON.stringify({ passed: false, checks: [] }) : null)
        : JSON.stringify(verification),
      reviewFromInput, review?.readyToMerge ?? false, clearingReview,
      review?.p0Count ?? 0, review?.p1Count ?? 0, review?.digest ?? null,
    ]);
    return toTrackRow(row);
  }

  /** `advance` 的别名：沿用 v14b 工单里的方法名，语义与约束完全一致。 */
  updateTrackStatus(id: string, input: AdvanceDevTrackInput): Promise<DevTrackRow> {
    return this.advance(id, input);
  }

  /**
   * 原子推进成功后把参与轨道全部置为 `integrated`（引擎在 CAS 之后调用）。
   *
   * 三条硬约束：
   *  1. **同一事务**：要么全部轨道翻转，要么一条都不翻——半批集成会让运维看到
   *     「批次 ready_for_release，但只集成了一半轨道」这种无法自解释的状态。
   *  2. **证据来自库**：只认 `ready_for_release` / `released` 且 `candidate_sha` 等于
   *     本次候选提交的批次；调用方自报的候选 SHA 必须与库里的行一致，否则拒绝。
   *  3. **逐条走状态机**：内部复用 `advanceWithin`，每条轨道仍要满足
   *     `verified → integrated` 的全部判据（评审干净 + 批次证据）。
   *
   * 第三个参数是引擎给的批次 UUID（用来钉住证据批次）；非 UUID（例如时间戳）只被忽略，
   * 不参与判定——`integrated_at` 由 `advanceWithin` 用 `clock_timestamp()` 落。
   */
  async markTracksIntegrated(
    trackKeys: readonly string[],
    candidateSha: string,
    batchIdOrAt?: string,
  ): Promise<DevTrackRow[]> {
    const keys = normalizeTrackKeys(trackKeys);
    assertNoDuplicateTrackKeys(keys);
    const candidate = requireSha40(candidateSha, 'candidateSha');
    const requestedBatchId = typeof batchIdOrAt === 'string' && UUID.test(batchIdOrAt)
      ? batchIdOrAt.toLowerCase()
      : null;

    return this.transaction(async db => {
      const { rows: batches } = await db.query<BatchDbRow>(`
        SELECT * FROM integration_batches
        WHERE status IN ('ready_for_release','released')
          AND candidate_sha=$1
          AND track_keys @> $2::jsonb
          ${requestedBatchId === null ? '' : 'AND id=$3'}
        ORDER BY updated_at DESC
        LIMIT 1
      `, requestedBatchId === null
        ? [candidate, JSON.stringify(keys)]
        : [candidate, JSON.stringify(keys), requestedBatchId]);
      const batch = batches[0];
      if (!batch) {
        throw new DevTrackError(
          'integration_not_ready',
          `找不到候选提交 ${candidate} 对应的 ready_for_release 批次，拒绝把轨道标记为已集成。`,
          { candidateSha: candidate, trackKeys: [...keys], batchId: requestedBatchId },
        );
      }
      // 批次必须覆盖全部参与轨道：少一条就说明调用方给错了批次。
      const batchKeys = Array.isArray(batch.track_keys)
        ? batch.track_keys.filter((item): item is string => typeof item === 'string')
        : [];
      const missing = keys.filter(key => !batchKeys.includes(key));
      if (missing.length > 0) {
        throw new DevTrackError(
          'integration_not_ready',
          `批次 ${batch.id} 不包含轨道 ${missing.join(', ')}，拒绝用它作为集成证据。`,
          { batchId: batch.id, missing },
        );
      }

      const { rows: tracks } = await db.query<TrackDbRow>(
        'SELECT * FROM dev_tracks WHERE track_key = ANY($1::text[])', [keys]);
      const byKey = new Map(tracks.map(row => [row.track_key, row]));
      const absent = keys.filter(key => !byKey.has(key));
      if (absent.length > 0) {
        throw new DevTrackError('not_found', `轨道 ${absent.join(', ')} 不存在。`, { missing: absent });
      }

      const updated: DevTrackRow[] = [];
      for (const key of keys) {
        const track = byKey.get(key)!;
        // 已 integrated 是幂等的：重复调用不报错、也不重写时间戳。
        if (track.status === 'integrated') {
          updated.push(toTrackRow(track));
          continue;
        }
        updated.push(await this.advanceWithin(db, track.id, { status: 'integrated', batchId: batch.id }));
      }
      return updated;
    });
  }

  /**
   * 只写 `preview` 元数据，不改 `status`。预览是外部进程事实，不参与生命周期状态机；
   * 权威事实始终是实际进程与 schema 是否存在。
   */
  async recordPreview(id: string, preview: PreviewState): Promise<DevTrackRow> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new DevTrackError('invalid_input', 'id 必须是 UUID。');
    }
    const state = this.assertPreviewShape(preview);
    return this.transaction(async db => {
      const { rows: [row] } = await db.query<TrackDbRow>(`
        UPDATE dev_tracks SET preview=$2::jsonb, updated_at=clock_timestamp()
        WHERE id=$1
        RETURNING *
      `, [id, JSON.stringify(state)]);
      if (!row) throw new DevTrackError('not_found', `轨道 ${id} 不存在。`, { id });
      return toTrackRow(row);
    });
  }

  /** `recordPreview` 的别名。 */
  updatePreviewState(id: string, preview: PreviewState): Promise<DevTrackRow> {
    return this.recordPreview(id, preview);
  }

  /**
   * 准入守卫（fail-closed、纯读）。
   *
   * 判定顺序：数组形状 → 重复 → 逐条存在性 → 状态 → 评审就绪 → P0 → 评审摘要 →
   * headSha → 验证结论 → 基线分叉。先报结构性错误再报内容错误，调用方拿到的原因码
   * 总是最靠前、最可行动的那一条。
   */
  async assertIntegrable(
    trackKeys: readonly string[],
    options: AssertIntegrableOptions = {},
  ): Promise<IntegrableResult> {
    return this.evaluateIntegrable(null, trackKeys, options);
  }

  /**
   * 事务内准入：判据与 `assertIntegrable` 完全相同，但不满足即**抛错**（fail-closed）。
   *
   * `beginIntegration` 用它把「批次行建立」与「轨道真的可集成」绑在同一笔事务里：
   * 准入失败时不会留下一条注定失败却占着 `batch_key` 的行。
   */
  private async assertIntegrableWithin(
    db: PoolClient,
    trackKeys: readonly string[],
    options: AssertIntegrableOptions,
  ): Promise<IntegrableResult> {
    const result = await this.evaluateIntegrable(db, trackKeys, options);
    if (!result.ok) {
      throw new DevTrackError(
        'track_not_integrable',
        `批次不满足集成准入条件：${result.rejects.map(item => `${item.trackKey || '(批次)'}:${item.code}`).join(', ')}`,
        { rejects: result.rejects.map(item => ({ ...item })) },
      );
    }
    return result;
  }

  private async evaluateIntegrable(
    db: PoolClient | null,
    trackKeys: readonly string[],
    options: AssertIntegrableOptions,
  ): Promise<IntegrableResult> {
    const rejects: IntegrableReject[] = [];
    if (!Array.isArray(trackKeys) || trackKeys.length < 1 || trackKeys.length > MAX_BATCH_TRACKS) {
      return {
        ok: false,
        tracks: [],
        rejects: [{
          trackKey: '',
          code: 'track_order_invalid',
          detail: `trackKeys 必须是 1 到 ${MAX_BATCH_TRACKS} 个轨道标识的数组。`,
        }],
      };
    }
    const keys: string[] = [];
    for (const [index, item] of trackKeys.entries()) {
      try {
        keys.push(requireTrackKey(item));
      } catch {
        rejects.push({ trackKey: String(item ?? ''), code: 'track_order_invalid', detail: `trackKeys[${index}] 不是合法轨道标识。` });
      }
    }
    if (rejects.length) return { ok: false, tracks: [], rejects };

    const seen = new Set<string>();
    for (const key of keys) {
      if (seen.has(key)) {
        rejects.push({ trackKey: key, code: 'track_duplicate', detail: `轨道 ${key} 在批次内重复。` });
      }
      seen.add(key);
    }

    const { rows } = db === null
      ? await this.pool.query<TrackDbRow>(
        'SELECT * FROM dev_tracks WHERE track_key = ANY($1::text[])', [keys])
      : await db.query<TrackDbRow>(
        'SELECT * FROM dev_tracks WHERE track_key = ANY($1::text[])', [keys]);
    const byKey = new Map(rows.map(row => [row.track_key, toTrackRow(row)]));
    const baseSha = options.baseSha === undefined ? null : requireSha40(options.baseSha, 'baseSha');
    const requireVerification = options.requireVerification !== false;
    const ordered: DevTrackRow[] = [];

    for (const key of keys) {
      const track = byKey.get(key);
      if (!track) {
        rejects.push({ trackKey: key, code: 'track_missing', detail: `轨道 ${key} 不存在。` });
        continue;
      }
      ordered.push(track);
      if (track.status !== 'verified') {
        rejects.push({ trackKey: key, code: 'track_not_verified', detail: `状态是 ${track.status}，只有 verified 可进入集成。` });
      }
      if (track.reviewReadyToMerge !== true) {
        rejects.push({ trackKey: key, code: 'review_not_ready', detail: '只读交叉评审尚未给出 readyToMerge。' });
      }
      if (track.reviewP0Count > 0) {
        rejects.push({ trackKey: key, code: 'review_has_p0', detail: `评审仍有 ${track.reviewP0Count} 个 P0 问题。` });
      }
      if (track.reviewDigest === null || !SHA256_HEX.test(track.reviewDigest)) {
        rejects.push({ trackKey: key, code: 'review_digest_missing', detail: '缺少可复现的评审摘要（review_digest）。' });
      }
      if (track.headSha === null || !SHA40.test(track.headSha)) {
        rejects.push({ trackKey: key, code: 'head_sha_missing', detail: '缺少 40 位 headSha。' });
      }
      if (requireVerification) {
        const summary = track.verification;
        if (summary.checks.length === 0 && summary.passed !== true) {
          rejects.push({ trackKey: key, code: 'verification_missing', detail: '没有任何验证结论。' });
        } else if (summary.passed !== true) {
          rejects.push({ trackKey: key, code: 'verification_failed', detail: '验证结论 passed 不为 true。' });
        } else if (summary.checks.some(check => !check.passed)) {
          rejects.push({ trackKey: key, code: 'verification_failed', detail: '存在未通过的验证项。' });
        }
      }
      if (baseSha !== null) {
        if (track.baseSha === baseSha) continue;
        if (!options.isAncestor) {
          rejects.push({
            trackKey: key,
            code: 'base_sha_diverged',
            detail: `轨道基线 ${track.baseSha} 与批次基线 ${baseSha} 不同，且未提供祖先判定回调，无法证明可安全合流。`,
          });
          continue;
        }
        let ancestor = false;
        try {
          ancestor = await options.isAncestor(track.baseSha, baseSha);
        } catch {
          ancestor = false;
        }
        if (!ancestor) {
          rejects.push({
            trackKey: key,
            code: 'base_sha_diverged',
            detail: `轨道基线 ${track.baseSha} 不是批次基线 ${baseSha} 的祖先，跨基线合流必须先 rebase。`,
          });
        }
      }
    }
    return { ok: rejects.length === 0, tracks: ordered, rejects };
  }

  /** `assertIntegrable` 的别名（v14b 工单里的方法名）。 */
  assertTracksReadyForIntegration(
    trackKeys: readonly string[],
    options: AssertIntegrableOptions = {},
  ): Promise<IntegrableResult> {
    return this.assertIntegrable(trackKeys, options);
  }

  /** 开启集成批次；同一 `idempotencyKey` 重复调用返回已有行。 */
  async beginIntegration(input: CreateIntegrationBatchInput): Promise<IntegrationBatchRow> {
    const batchKey = requireTrackKey(input?.batchKey);
    const baseSha = requireSha40(input?.baseSha, 'baseSha');
    const trackKeys = normalizeTrackKeys(input?.trackKeys);
    assertNoDuplicateTrackKeys(trackKeys);
    const attempt = input?.attempt === undefined ? 1 : input.attempt;
    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_INTEGRATION_ATTEMPTS) {
      throw new DevTrackError('invalid_input', `attempt 必须是 1 到 ${MAX_INTEGRATION_ATTEMPTS} 的整数。`);
    }
    const idempotencyKey = input?.idempotencyKey === undefined || input.idempotencyKey === null
      ? null
      : requiredText(input.idempotencyKey, 'idempotencyKey', 200);
    // 调用方指定的 id 必须先校验形态：它会被写进主键，也必须与调用方派生出来的
    // 分支名 / 工作树 / 锁 owner 逐字一致。
    const requestedId = input?.id === undefined || input.id === null
      ? null
      : (typeof input.id === 'string' && UUID.test(input.id)
        ? input.id
        : (() => { throw new DevTrackError('invalid_input', 'id 必须是 36 位小写 UUID。'); })());
    // 默认**强制**准入：批次里的每条轨道都必须真实存在、已 verified、评审已放行且零 P0。
    // 不信任调用方自报的投影——那正是「先建行、再补查」让注定失败的批次占住 batch_key 的开端。
    const skipAdmissionCheck = input?.skipAdmissionCheck === true;

    return this.transaction(async db => {
      if (idempotencyKey !== null) {
        const { rows } = await db.query<BatchDbRow>(
          'SELECT * FROM integration_batches WHERE idempotency_key=$1', [idempotencyKey]);
        if (rows[0]) return toBatchRow(rows[0]);
      }
      if (!skipAdmissionCheck) {
        await this.assertIntegrableWithin(db, trackKeys, {
          baseSha,
          ...(input?.isAncestor === undefined ? {} : { isAncestor: input.isAncestor }),
        });
      }
      const id = requestedId ?? randomUUID();
      try {
        const { rows: [row] } = await db.query<BatchDbRow>(`
          INSERT INTO integration_batches (
            id, batch_key, target_branch, base_sha, status, track_keys, attempt, idempotency_key
          ) VALUES ($1,$2,'main',$3,'pending',$4::jsonb,$5,$6)
          RETURNING *
        `, [id, batchKey, baseSha, JSON.stringify(trackKeys), attempt, idempotencyKey]);
        return toBatchRow(row);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '23505') {
          throw new DevTrackError('batch_key_conflict', `集成批次 ${batchKey} 已存在。`, { batchKey });
        }
        throw error;
      }
    });
  }

  /** `beginIntegration` 的别名。 */
  createIntegrationBatch(input: CreateIntegrationBatchInput): Promise<IntegrationBatchRow> {
    return this.beginIntegration(input);
  }

  async getIntegration(id: string): Promise<IntegrationBatchRow | null> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new DevTrackError('invalid_input', 'id 必须是 UUID。');
    }
    const { rows: [row] } = await this.pool.query<BatchDbRow>(
      'SELECT * FROM integration_batches WHERE id=$1', [id]);
    return row ? toBatchRow(row) : null;
  }

  /** `getIntegration` 的别名。 */
  getIntegrationBatch(id: string): Promise<IntegrationBatchRow | null> {
    return this.getIntegration(id);
  }

  async listIntegrations(filter: ListIntegrationBatchesFilter = {}): Promise<IntegrationBatchRow[]> {
    const { clauses, values: rawValues } = batchFilterOf(filter);
    const values: unknown[] = [...rawValues];
    const limit = filter.limit === undefined ? 100 : filter.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DEV_TRACK_LIST_LIMIT) {
      throw new DevTrackError('invalid_input', `limit 必须是 1 到 ${MAX_DEV_TRACK_LIST_LIMIT} 的整数。`);
    }
    values.push(limit);
    const { rows } = await this.pool.query<BatchDbRow>(`
      SELECT * FROM integration_batches
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, created_at DESC
      LIMIT $${values.length}
    `, values);
    return rows.map(toBatchRow);
  }

  /**
   * 按状态汇总集成批次（M7 Wave 2A / F-18）。与 `summarizeTracks` 同一套下推理由：
   * 汇总由 PostgreSQL `GROUP BY status` 给出，不再把命中行拉回内存、也不再受
   * `MAX_DEV_TRACK_LIST_LIMIT` 截断。
   *
   * 八个合法状态键一定全部出现（缺项补 0），`total` 等于各键之和；
   * `readyForRelease` 是 `byStatus.ready_for_release` 的具名投影（协议里两者都要），
   * 因此它**恒等于**该键，不会与 `byStatus` 出现两套口径。
   */
  async summarizeIntegrations(
    filter: Omit<ListIntegrationBatchesFilter, 'limit'> = {},
  ): Promise<{
    total: number;
    byStatus: Record<IntegrationBatchStatus, number>;
    readyForRelease: number;
  }> {
    const { clauses, values: rawValues } = batchFilterOf(filter);
    const values: unknown[] = [...rawValues];
    const { rows } = await this.pool.query<{ status: string; count: string | number }>(`
      SELECT status, count(*) AS count FROM integration_batches
      ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
      GROUP BY status
    `, values);
    const byStatus = emptyStatusCounts(INTEGRATION_BATCH_STATUSES);
    for (const row of rows) {
      if (!(row.status in byStatus)) {
        throw new DevTrackError(
          'invalid_input',
          `integration_batches.status 出现受控枚举外的值 ${JSON.stringify(row.status)}，拒绝汇总。`,
        );
      }
      byStatus[row.status as IntegrationBatchStatus] = countOf(row.count);
    }
    const total = Object.values(byStatus).reduce((sum, value) => sum + value, 0);
    return { total, byStatus, readyForRelease: byStatus.ready_for_release };
  }

  /** `listIntegrations` 的别名。 */
  listIntegrationBatches(filter: ListIntegrationBatchesFilter = {}): Promise<IntegrationBatchRow[]> {
    return this.listIntegrations(filter);
  }

  /**
   * 按幂等键读一条集成批次的 id（只读，命中 `integration_batches(idempotency_key)`
   * 上的唯一部分索引）。
   *
   * 与 `findTrackByIdempotencyKey` 同型：HTTP 需要先判定「这次提交是不是重放」才能
   * 决定是否重跑集成，而重跑会在 `main` 上再叠一个候选提交。
   */
  async findBatchByIdempotencyKey(idempotencyKey: string): Promise<string | null> {
    const key = requiredText(idempotencyKey, 'idempotencyKey', 200);
    const { rows: [row] } = await this.pool.query<{ id: string }>(
      'SELECT id FROM integration_batches WHERE idempotency_key=$1', [key]);
    return row?.id ?? null;
  }

  /**
   * 把幂等键绑到批次行上（只改 `idempotency_key` 一列，不动任何状态列）。
   *
   * 为什么不在建行时写入：批次行由**引擎**在锁内创建（`beginIntegration` 必须用引擎
   * 给的 id），引擎的调用形态里没有幂等键。HTTP 层是唯一知道幂等键的一方，因此在
   * 引擎返回后补写这一列；只写 `IS NULL` 的行，已有键绝不覆盖。
   */
  async bindBatchIdempotencyKey(batchId: string, idempotencyKey: string): Promise<void> {
    if (typeof batchId !== 'string' || !UUID.test(batchId)) {
      throw new DevTrackError('invalid_input', 'batchId 必须是 UUID。');
    }
    const key = requiredText(idempotencyKey, 'idempotencyKey', 200);
    await this.pool.query(
      'UPDATE integration_batches SET idempotency_key=$2 WHERE id=$1 AND idempotency_key IS NULL',
      [batchId, key],
    );
  }

  /**
   * 集成批次状态机推进。
   *
   * 与 `advance` 同型：转移表见 `INTEGRATION_TRANSITIONS`；`ready_for_release` 必须带候选
   * 提交（`ready_at` 自动落库），`released` 必须带发行元数据（`released_at` 自动落库）。
   * `attempt` 只能 +1，且不超过 `MAX_INTEGRATION_ATTEMPTS`。
   */
  async advanceIntegration(id: string, input: AdvanceIntegrationBatchInput): Promise<IntegrationBatchRow> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw new DevTrackError('invalid_input', 'id 必须是 UUID。');
    }
    const next = requireStatus(input?.status, INTEGRATION_BATCH_STATUSES, 'status');
    // 别名优先解析成同一变量：`integratedSha` 就是 `candidateSha`，两者都给且不一致即拒绝，
    // 绝不让同一字段出现两个互不相同的值。
    const candidateInput = mergeAlias(input?.candidateSha, input?.integratedSha, 'candidateSha', 'integratedSha');
    const candidateSha = candidateInput === undefined
      ? undefined
      : (candidateInput === null ? null : requireSha40(candidateInput, 'candidateSha'));
    const mergeOrder = input?.mergeOrder === undefined ? undefined : this.assertJsonArray(input.mergeOrder, 'mergeOrder');
    const reintegration = input?.reintegration === undefined
      ? undefined
      : this.assertJsonArray(input.reintegration, 'reintegration');
    const regressionInput = mergeAlias(input?.regressions, input?.regressionSummary, 'regressions', 'regressionSummary');
    const regressions = regressionInput === undefined
      ? undefined
      : this.assertJsonArray(regressionInput, 'regressions');
    const errorInput = mergeAlias(input?.error, input?.conflictReport, 'error', 'conflictReport');
    const error = errorInput === undefined
      ? undefined
      : (errorInput === null ? null : (typeof errorInput === 'string'
        ? errorInput.slice(0, 8000)
        : (() => { throw new DevTrackError('invalid_input', 'error 必须是字符串或 null。'); })()));
    // 发行元数据：显式 `release` 优先；否则由 `releaseSha` / `previousReleaseSha` 别名组装。
    const releaseInput = input?.release !== undefined
      ? input.release
      : (input?.releaseSha !== undefined || input?.previousReleaseSha !== undefined
        ? {
          ...(input?.releaseSha === undefined ? {} : { releaseSha: requireSha40(input.releaseSha, 'releaseSha') }),
          ...(input?.previousReleaseSha === undefined
            ? {}
            : { previousSha: requireSha40(input.previousReleaseSha, 'previousReleaseSha') }),
        }
        : undefined);
    const release = releaseInput === undefined
      ? undefined
      : (releaseInput === null ? null : asObject(releaseInput, 'release'));
    const attempt = input?.attempt;

    return this.transaction(async db => {
      const { rows: [current] } = await db.query<BatchDbRow>(
        'SELECT * FROM integration_batches WHERE id=$1 FOR UPDATE', [id]);
      if (!current) throw new DevTrackError('not_found', `集成批次 ${id} 不存在。`, { id });

      const from = current.status;
      const allowed = INTEGRATION_TRANSITIONS[from];
      if (!allowed.includes(next)) {
        throw new DevTrackError(
          'invalid_transition',
          `不允许的批次状态转移 ${from} → ${next}；${allowed.length ? `合法目标为 ${allowed.join(' / ')}` : '该状态是终态'}。`,
          { from, to: next, allowed: [...allowed] },
        );
      }

      let effectiveAttempt = current.attempt;
      if (attempt !== undefined) {
        if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_INTEGRATION_ATTEMPTS) {
          throw new DevTrackError('invalid_input', `attempt 必须是 1 到 ${MAX_INTEGRATION_ATTEMPTS} 的整数。`);
        }
        if (attempt < current.attempt) {
          throw new DevTrackError('invalid_input', 'attempt 只能递增，不能回退。', { attempt, current: current.attempt });
        }
        if (attempt > current.attempt + 1) {
          throw new DevTrackError('invalid_input', 'attempt 每次最多 +1。', { attempt, current: current.attempt });
        }
        if (attempt > MAX_INTEGRATION_ATTEMPTS) {
          throw new DevTrackError('attempt_exhausted', `再整合轮次已达上限 ${MAX_INTEGRATION_ATTEMPTS}。`, { attempt });
        }
        effectiveAttempt = attempt;
      }

      const effectiveCandidate = candidateSha === undefined ? current.candidate_sha : candidateSha;
      const effectiveRelease = release === undefined ? null : release;
      if (next === 'ready_for_release' && effectiveCandidate === null) {
        throw new DevTrackError(
          'invalid_input', 'ready_for_release 必须提供 candidateSha（合流成功后的候选提交）。', { to: next });
      }
      if (next === 'released' && (release === undefined || release === null)) {
        throw new DevTrackError(
          'invalid_input', 'released 必须提供 release 元数据（releaseSha / previousSha / channels）。', { to: next });
      }

      // 候选提交与批次包含的轨道数必须一致：merge_order 是逐位复现的唯一依据。
      if (mergeOrder !== undefined) {
        const keys = Array.isArray(current.track_keys) ? current.track_keys : [];
        if (mergeOrder.length > keys.length) {
          throw new DevTrackError(
            'invalid_input',
            `mergeOrder 长度 ${mergeOrder.length} 超过批次轨道数 ${keys.length}。`,
            { mergeOrder: mergeOrder.length, tracks: keys.length },
          );
        }
      }

      const { rows: [row] } = await db.query<BatchDbRow>(`
        UPDATE integration_batches SET
          status=$2,
          candidate_sha=CASE WHEN $3::text IS NULL AND $4 THEN NULL ELSE $3 END,
          merge_order=CASE WHEN $5::jsonb IS NULL THEN merge_order ELSE $5::jsonb END,
          reintegration=CASE WHEN $6::jsonb IS NULL THEN reintegration ELSE $6::jsonb END,
          regressions=CASE WHEN $7::jsonb IS NULL THEN regressions ELSE $7::jsonb END,
          last_error=CASE WHEN $8::boolean THEN $9::text ELSE last_error END,
          release=CASE WHEN $10::boolean THEN $11::jsonb ELSE release END,
          attempt=$12,
          ready_at=CASE WHEN $2='ready_for_release' THEN COALESCE(ready_at, clock_timestamp()) ELSE ready_at END,
          released_at=CASE WHEN $2='released' THEN COALESCE(released_at, clock_timestamp()) ELSE released_at END,
          updated_at=clock_timestamp()
        WHERE id=$1
        RETURNING *
      `, [
        id, next,
        effectiveCandidate, candidateSha === null,
        mergeOrder === undefined ? null : JSON.stringify(mergeOrder),
        reintegration === undefined ? null : JSON.stringify(reintegration),
        regressions === undefined ? null : JSON.stringify(regressions),
        error !== undefined, error ?? null,
        release !== undefined, effectiveRelease === null ? null : JSON.stringify(effectiveRelease),
        effectiveAttempt,
      ]);
      return toBatchRow(row);
    });
  }

  /** `advanceIntegration` 的别名。 */
  updateIntegrationBatch(id: string, input: AdvanceIntegrationBatchInput): Promise<IntegrationBatchRow> {
    return this.advanceIntegration(id, input);
  }

  private async findIntegrationFailureEvidence(
    db: PoolClient,
    trackKey: string,
    batchId: string | null,
  ): Promise<BatchDbRow | null> {
    const { rows } = await db.query<BatchDbRow>(`
      SELECT * FROM integration_batches
      WHERE status='failed'
        AND track_keys @> $1::jsonb
        AND ($2::uuid IS NULL OR id=$2::uuid)
      ORDER BY updated_at DESC
      LIMIT 1
    `, [JSON.stringify([trackKey]), batchId]);
    return rows[0] ?? null;
  }

  private async findReadyIntegrationEvidence(
    db: PoolClient,
    trackKey: string,
    batchId: string | null,
  ): Promise<BatchDbRow | null> {
    const { rows } = await db.query<BatchDbRow>(`
      SELECT * FROM integration_batches
      WHERE status IN ('ready_for_release','released')
        AND candidate_sha IS NOT NULL
        AND track_keys @> $1::jsonb
        AND ($2::uuid IS NULL OR id=$2::uuid)
      ORDER BY updated_at DESC
      LIMIT 1
    `, [JSON.stringify([trackKey]), batchId]);
    return rows[0] ?? null;
  }

  private assertVerificationShape(value: unknown): VerificationSummary {
    const raw = asObject(value, 'verification');
    if (typeof raw.passed !== 'boolean') {
      throw new DevTrackError('invalid_input', 'verification.passed 必须是布尔值。');
    }
    if (!Array.isArray(raw.checks)) {
      throw new DevTrackError('invalid_input', 'verification.checks 必须是数组。');
    }
    const checks: VerificationCheck[] = raw.checks.map((item, index) => {
      const check = asObject(item, `verification.checks[${index}]`);
      if (typeof check.name !== 'string' || check.name.trim() === '') {
        throw new DevTrackError('invalid_input', `verification.checks[${index}].name 必须是非空字符串。`);
      }
      if (typeof check.passed !== 'boolean') {
        throw new DevTrackError('invalid_input', `verification.checks[${index}].passed 必须是布尔值。`);
      }
      return {
        name: check.name,
        passed: check.passed,
        ...(typeof check.durationMs === 'number' ? { durationMs: check.durationMs } : {}),
        ...(typeof check.detail === 'string' ? { detail: check.detail } : {}),
      };
    });
    return {
      passed: raw.passed,
      checks,
      ...(typeof raw.completedAt === 'string' ? { completedAt: raw.completedAt } : {}),
      ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    };
  }

  private assertReviewShape(value: unknown): ReviewConclusionInput {
    const raw = asObject(value, 'review');
    if (typeof raw.readyToMerge !== 'boolean') {
      throw new DevTrackError('invalid_input', 'review.readyToMerge 必须是布尔值。');
    }
    const p0Count = raw.p0Count;
    if (!Number.isSafeInteger(p0Count) || (p0Count as number) < 0) {
      throw new DevTrackError('invalid_input', 'review.p0Count 必须是非负整数。');
    }
    const p1Count = raw.p1Count === undefined ? 0 : raw.p1Count;
    if (!Number.isSafeInteger(p1Count) || (p1Count as number) < 0) {
      throw new DevTrackError('invalid_input', 'review.p1Count 必须是非负整数。');
    }
    if (typeof raw.digest !== 'string' || !SHA256_HEX.test(raw.digest)) {
      throw new DevTrackError('invalid_input', 'review.digest 必须是 64 位小写十六进制摘要。');
    }
    const targetSha = requireSha40(raw.targetSha, 'review.targetSha');
    return {
      readyToMerge: raw.readyToMerge,
      p0Count: p0Count as number,
      p1Count: p1Count as number,
      digest: raw.digest,
      targetSha,
    };
  }

  private assertPreviewShape(value: unknown): PreviewState {
    const raw = asObject(value, 'preview');
    const status = raw.status;
    if (status !== 'starting' && status !== 'running' && status !== 'stopped' && status !== 'failed') {
      throw new DevTrackError('invalid_input', 'preview.status 必须是 starting / running / stopped / failed 之一。');
    }
    const optionalPort = raw.port;
    if (optionalPort !== undefined && (!Number.isSafeInteger(optionalPort) || (optionalPort as number) < 1 || (optionalPort as number) > 65535)) {
      throw new DevTrackError('invalid_input', 'preview.port 必须是 1 到 65535 的整数。');
    }
    const optionalSchema = raw.schema;
    if (optionalSchema !== undefined
        && (typeof optionalSchema !== 'string' || !/^aap_preview_[a-z0-9_]{4,32}$/.test(optionalSchema))) {
      throw new DevTrackError('invalid_input', 'preview.schema 必须匹配 ^aap_preview_[a-z0-9_]{4,32}$。');
    }
    const optionalPid = raw.pid;
    if (optionalPid !== undefined && (!Number.isSafeInteger(optionalPid) || (optionalPid as number) < 1)) {
      throw new DevTrackError('invalid_input', 'preview.pid 必须是正整数。');
    }
    return {
      status,
      ...(optionalPort === undefined ? {} : { port: optionalPort as number }),
      ...(optionalSchema === undefined ? {} : { schema: optionalSchema as string }),
      ...(typeof raw.artifactDir === 'string' ? { artifactDir: raw.artifactDir } : {}),
      ...(optionalPid === undefined ? {} : { pid: optionalPid as number }),
      ...(typeof raw.startedAt === 'string' ? { startedAt: raw.startedAt } : {}),
      ...(typeof raw.stoppedAt === 'string' ? { stoppedAt: raw.stoppedAt } : {}),
      ...(raw.lastHealth === undefined ? {} : { lastHealth: asObject(raw.lastHealth, 'preview.lastHealth') }),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    };
  }

  private assertJsonArray(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value)) throw new DevTrackError('invalid_input', `${field} 必须是数组。`);
    return [...value];
  }
}
