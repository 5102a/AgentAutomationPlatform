import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { T3_EFFORT_TIERS } from './executor.ts';
import {
  DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES,
  isMutableHarnessPath,
  isTcbProtected,
  type HarnessScopeLayer,
} from './policy.ts';

/**
 * M4（v13d）：多轨受控优化器策略编排与元提案审计门禁。
 *
 * 本模块做四件事，全部可复现、可在独立 worktree 内存测试：
 * 1. `readMultiTrackSnapshot`：在只读事务里把四条作用域轨道的真实状态投影出来
 *    （活跃纪元剩余配额、总评估次数、已晋级次数、最近连续拒绝次数、单轨 STOP 标记）。
 *    缺表、缺记录、缺实验关联一律如实返回空统计，绝不编造胜率或收益。
 * 2. `planNextTrackAllocation`：纯函数确定性多轨公平调度器。轮转（最久未调度者
 *    优先）保证任何单轨都不会被饿死；连续拒绝达到阈值只对该单轨触发局部 STOP，
 *    **绝不连坐**其他健康轨道；全部轨道耗尽或熔断时 fail-closed 返回 `null`。
 * 3. `auditOptimizerProposal`：纯函数元提案审计。TCB 红线、统计门禁放宽、熔断阈值
 *    越界、非法思考档位、缺失观测证据五类硬红线任何一条命中即拒绝，没有任何
 *    「先跑起来再说」的宽容路径。
 * 4. M7（v17）治理持久化：`readScheduleRounds` / `recordScheduledTrack` 把轮转状态
 *    落进 `optimizer_schedule_state`（否则跨 tick 没有可比轮次，调度永远回到固定
 *    顺序首位）；`recordOptimizerProposal` / `approveOptimizerProposal` /
 *    `listOptimizerProposals` 把元提案裁决与人工审批落进 `optimizer_proposals`。
 *
 * 边界：`readMultiTrackSnapshot` 只使用调用方连接的第一个 `search_path` schema，
 * 绝不隐式回落到 `public`，且只读（由数据库强制）。只有第 4 组的显式写函数会写表，
 * 而且只写 017 新增的两张治理表，绝不改动候选、纪元或评测历史。
 */

// ---------------------------------------------------------------------------
// 共享常量与安全边界
// ---------------------------------------------------------------------------

/** 四条作用域轨道的固定顺序；调度、投影与摘要都以此为唯一规范顺序。 */
export const OPTIMIZER_TRACK_ORDER = [
  'general',
  'repo-aap',
  'uig',
  'business',
] as const satisfies readonly HarnessScopeLayer[];

/**
 * 具备自动盲测沙箱的轨道（P1-3）。
 *
 * 盲测沙箱只给 `general` 与 `repo-aap` 两类可变层挂 Overlay，并有登记的独立评测
 * 配方；`uig` 与 `business` 目前没有自动盲测沙箱，任何「按盲测胜率调度」的说法
 * 对这两轨都是不成立的。这里显式标注而不是让调用方从别处猜：投影与视图都会带上
 * `evaluationSupported`，如实区分「有真实评测证据」与「只有记账」。
 */
export const EVALUATION_SUPPORTED_TRACKS: ReadonlySet<HarnessScopeLayer> = new Set([
  'general',
  'repo-aap',
]);

/** 该轨道是否具备自动盲测沙箱。未知轨道一律 false（fail-closed）。 */
export function isEvaluationSupported(track: string): boolean {
  return EVALUATION_SUPPORTED_TRACKS.has(track as HarnessScopeLayer);
}

/**
 * 单轨 STOP 熔断阈值的安全边界。低于 2 会把正常的一次失败直接当成熔断，
 * 高于 5 等于实质关闭熔断；提案审计与调度器共用同一区间，避免出现
 * 「按越界阈值调度、按合法阈值审计」的错位。
 */
export const OPTIMIZER_STOP_THRESHOLD_MIN = 2;
export const OPTIMIZER_STOP_THRESHOLD_MAX = 5;
/**
 * 默认熔断基线：连续拒绝达到这个数就停止该轨。它也是「收紧 / 放宽」的分界——
 * 提案把阈值调到基线以上（更晚熔断、更宽松）必须人工确认，收紧或维持可以自动通过。
 */
export const OPTIMIZER_STOP_THRESHOLD_BASELINE = 3;

/** 单轨权重上限。只用于跨轨预算重配提案，超过该值即视为异常载荷。 */
export const OPTIMIZER_MAX_TRACK_WEIGHT = 10;

/** 观测证据摘要：64 位小写 hex（SHA-256）。全零摘要不算证据。 */
export const OPTIMIZER_EVIDENCE_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const OPTIMIZER_ALLOCATION_SCHEMA = 'multi-track-allocation-v1';

const TERMINAL_CANDIDATE_STATUSES = [
  'approved', 'rejected', 'blocked', 'tier0_failed', 'tier1_failed', 'tier2_failed',
] as const;

const FAILED_CANDIDATE_STATUSES = [
  'rejected', 'blocked', 'tier0_failed', 'tier1_failed', 'tier2_failed',
] as const;

const IN_FLIGHT_CANDIDATE_STATUSES = ['queued', 'running', 'tier2_running'] as const;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 阈值必须是安全区间内的整数；任何越界、非整数或非数一律抛错，绝不夹取。 */
function requireStopThreshold(value: number, label: string): number {
  if (
    typeof value !== 'number' || !Number.isSafeInteger(value) ||
    value < OPTIMIZER_STOP_THRESHOLD_MIN || value > OPTIMIZER_STOP_THRESHOLD_MAX
  ) {
    throw new RangeError(
      `${label} 必须是 ${OPTIMIZER_STOP_THRESHOLD_MIN} 到 ${OPTIMIZER_STOP_THRESHOLD_MAX} 之间的整数，实际为 ${String(value)}。`,
    );
  }
  return value;
}

function requireCount(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} 必须是非负整数，实际为 ${String(value)}。`);
  }
  return value;
}

function isTrack(value: unknown): value is HarnessScopeLayer {
  return typeof value === 'string' && (OPTIMIZER_TRACK_ORDER as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// 一、多轨道状态只读投影
// ---------------------------------------------------------------------------

/** 单个纪元预算在某个轨道上的只读投影。`shared` 表示同一纪元被多轨共享。 */
export interface TrackEpochProjection {
  readonly epochId: string;
  readonly maxEvals: number;
  readonly usedEvals: number;
  readonly remainingEvals: number;
  readonly sealed: boolean;
  readonly shared: boolean;
}

export interface TrackSnapshot {
  readonly track: HarnessScopeLayer;
  /** 该轨道是否在库里存在任何候选或关联纪元；false 时其余统计全部为零。 */
  readonly hasRecord: boolean;
  /**
   * 该轨道是否具备自动盲测沙箱（`EVALUATION_SUPPORTED_TRACKS`）。
   * false 表示 uig / business 尚无自动盲测，只有记账，不得据此声称评测胜率。
   */
  readonly evaluationSupported: boolean;
  /** 最近一个仍有剩余额度的未封存纪元；没有则为 null（配额视为 0）。 */
  readonly activeEpoch: TrackEpochProjection | null;
  /** 该轨道关联的全部纪元（按 epoch_id 升序，便于复现摘要）。 */
  readonly epochs: readonly TrackEpochProjection[];
  /** 已消费的评估次数总量（关联纪元的 used_evals 之和，不推算未登记数据）。 */
  readonly totalEvaluations: number;
  readonly promotions: number;
  readonly candidates: {
    readonly total: number;
    readonly inFlight: number;
    readonly failed: number;
  };
  /** 按终态时间倒序取最近的连续未晋级次数；赛后一旦晋级即归零。 */
  readonly consecutiveRejections: number;
  /** 该单轨是否达到 STOP 阈值。只影响自身，不影响其他轨道。 */
  readonly stopped: boolean;
  readonly stopAfterConsecutiveRejections: number;
}

export interface MultiTrackSnapshot {
  readonly tracks: readonly TrackSnapshot[];
  /** 实际读取的 schema（`current_schema()`）；null 表示连接没有可用 search_path。 */
  readonly schema: string | null;
  /** 两张源表在当前 schema 是否存在；缺失时如实返回 false，不报错也不编造。 */
  readonly tables: {
    readonly epochBudgets: boolean;
    readonly candidates: boolean;
    readonly experiments: boolean;
  };
  /**
   * 017 新增治理表的可读性（P1-3 / P1-4）。与 `tables` 分开，是为了让既有的
   * 「三张源表」契约保持逐位不变：新增治理表可选，旧库没有也能完整读取。
   */
  readonly governanceTables: {
    readonly stageTransitions: boolean;
    readonly scheduleState: boolean;
    readonly proposals: boolean;
  };
  /**
   * `rsi_stages` 的真实阶段统计（P1-3 的辅助视图）。
   *
   * `rsi_stages` 记录的是 RSI 自迭代阶段（AAP 八个阶段与 continuous 选题），不是
   * 「四条作用域轨道」；两者没有可靠的一一映射，因此这里**不做**任何跨维聚合，只把
   * 真实阶段状态原样投影出来，供调用方在实验表尚无记录时判断「自迭代是否真的在推进」。
   * 缺表时全空，绝不推算。
   */
  readonly stages: StageStatistics;
  /** 每轨已落库的调度轮次（`optimizer_schedule_state`）；缺表时全为 null。 */
  readonly scheduleRounds: Readonly<Record<HarnessScopeLayer, ScheduleRoundProjection | null>>;
  readonly readOnly: true;
  readonly digest: string;
}

/** 阶段状态的真实聚合，只做计数与列表，不含任何收益率推断。 */
export interface StageStatistics {
  /** 是否读到了 `rsi_stages`；false 时其余字段全空。 */
  readonly available: boolean;
  readonly total: number;
  /** 仍在推进的阶段（queued / dispatching / running / evaluating / review）。 */
  readonly inFlight: readonly string[];
  /** 已晋级的阶段。 */
  readonly approved: readonly string[];
  readonly blocked: readonly string[];
  readonly rejected: readonly string[];
}

/** 单轨持久轮转状态。 */
export interface ScheduleRoundProjection {
  readonly track: HarnessScopeLayer;
  /** 该轨最近一次被调度的全局单调轮次；从未调度时为 null。 */
  readonly lastScheduledRound: number | null;
  readonly totalScheduled: number;
  readonly updatedAt: string | null;
}

export interface MultiTrackSnapshotOptions {
  readonly stopAfterConsecutiveRejections?: number;
}

interface CandidateAggregateRow {
  scope_layer: string;
  total: number;
  approved: number;
  failed: number;
  in_flight: number;
}

interface ConsecutiveRow {
  scope_layer: string;
  consecutive_rejections: number;
}

interface EpochRow {
  epoch_id: string;
  max_evals: number;
  used_evals: number;
  sealed: boolean;
}

interface LinkRow {
  scope_layer: string;
  epoch_id: string;
}

interface StageRow {
  stage: string;
  state: string;
}

interface ScheduleRow {
  track: string;
  last_scheduled_round: string;
  total_scheduled: string;
  updated_at: Date;
}

// `rsi_stages.state` 的 CHECK 约束全集（见 003_rsi.sql）。未知状态不参与聚合，
// 但也不被丢弃计数：`total` 始终等于真实行数。
const STAGE_IN_FLIGHT = ['queued', 'dispatching', 'running', 'evaluating', 'review'] as const;
const STAGE_TERMINAL = ['approved', 'rejected', 'blocked'] as const;

const EMPTY_STAGES: StageStatistics = Object.freeze({
  available: false,
  total: 0,
  inFlight: [],
  approved: [],
  blocked: [],
  rejected: [],
});

function emptyScheduleRounds(): Record<HarnessScopeLayer, ScheduleRoundProjection | null> {
  return {
    general: null,
    'repo-aap': null,
    uig: null,
    business: null,
  };
}

/**
 * 表存在性探测。表名与 schema 都只以参数传入、由 `format('%I.%I')` 生成限定名，
 * 因此不存在任何字符串拼接注入面；`to_regclass` 只查 catalog，不触碰数据。
 */
async function relationPresent(
  client: PoolClient,
  schema: string,
  table: string,
): Promise<boolean> {
  const { rows: [row] } = await client.query<{ present: boolean }>(
    'SELECT to_regclass(format(\'%I.%I\', $1::text, $2::text)) IS NOT NULL AS present',
    [schema, table],
  );
  return row?.present === true;
}

function quoted(schema: string, table: string): string {
  return `"${schema.replaceAll('"', '""')}"."${table}"`;
}

/**
 * 在 `REPEATABLE READ READ ONLY` 事务里投影四条轨道的真实状态。
 *
 * 只使用 `current_schema()`（即连接 search_path 的第一个 schema）；该结果为空、
 * 或源表不存在时返回空统计。整个过程不执行任何 DML，事务只读属性由数据库强制。
 */
export async function readMultiTrackSnapshot(
  pool: Pool,
  options: MultiTrackSnapshotOptions = {},
): Promise<MultiTrackSnapshot> {
  const stopThreshold = requireStopThreshold(
    options.stopAfterConsecutiveRejections ?? DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES,
    '单轨 STOP 熔断阈值',
  );

  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;

    const tables = {
      epochBudgets: schema !== null && await relationPresent(client, schema, 'rsi_epoch_budgets'),
      candidates: schema !== null && await relationPresent(client, schema, 'rsi_candidates'),
      experiments: schema !== null && await relationPresent(client, schema, 'rsi_experiments'),
    };
    const governanceTables = {
      stageTransitions: schema !== null && await relationPresent(client, schema, 'rsi_stage_transitions'),
      scheduleState: schema !== null && await relationPresent(client, schema, 'optimizer_schedule_state'),
      proposals: schema !== null && await relationPresent(client, schema, 'optimizer_proposals'),
    };

    // `rsi_stages` 是 003 的既有表（必在），但缺 schema 时仍按「读不到」处理。
    let stages: StageStatistics = EMPTY_STAGES;
    if (schema !== null && await relationPresent(client, schema, 'rsi_stages')) {
      const rows = (await client.query<StageRow>(`
        SELECT stage, state FROM ${quoted(schema, 'rsi_stages')} ORDER BY stage
      `)).rows;
      const pick = (allowed: readonly string[]) => rows
        .filter(row => allowed.includes(row.state))
        .map(row => row.stage);
      stages = {
        available: true,
        total: rows.length,
        inFlight: pick(STAGE_IN_FLIGHT),
        approved: pick(['approved']),
        blocked: pick(['blocked']),
        rejected: pick(['rejected']),
      };
    }

    const scheduleRounds = emptyScheduleRounds();
    if (schema !== null && governanceTables.scheduleState) {
      const rows = (await client.query<ScheduleRow>(`
        SELECT track, last_scheduled_round, total_scheduled, updated_at
        FROM ${quoted(schema, 'optimizer_schedule_state')}
      `)).rows;
      for (const row of rows) {
        if (!isTrack(row.track)) continue;
        const lastScheduledRound = Number(row.last_scheduled_round);
        scheduleRounds[row.track] = {
          track: row.track,
          // 0 是「从未被调度」的哨兵值：暴露为 null 才能让调度器按「最久未调度」
          // 排序时与「轮次 0 刚被调度」区分开。
          lastScheduledRound: lastScheduledRound > 0 ? lastScheduledRound : null,
          totalScheduled: Number(row.total_scheduled),
          updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : null,
        };
      }
    }

    let candidateRows: CandidateAggregateRow[] = [];
    let consecutiveRows: ConsecutiveRow[] = [];
    let epochRows: EpochRow[] = [];
    let linkRows: LinkRow[] = [];

    if (schema !== null && tables.candidates) {
      const candidates = quoted(schema, 'rsi_candidates');
      candidateRows = (await client.query<CandidateAggregateRow>(`
        SELECT scope_layer,
               count(*)::int AS total,
               count(*) FILTER (WHERE status = 'approved')::int AS approved,
               count(*) FILTER (WHERE status = ANY($1::text[]))::int AS failed,
               count(*) FILTER (WHERE status = ANY($2::text[]))::int AS in_flight
        FROM ${candidates}
        GROUP BY scope_layer
      `, [FAILED_CANDIDATE_STATUSES, IN_FLIGHT_CANDIDATE_STATUSES])).rows;

      consecutiveRows = (await client.query<ConsecutiveRow>(`
        WITH terminal AS (
          SELECT scope_layer, status,
                 row_number() OVER (
                   PARTITION BY scope_layer ORDER BY updated_at DESC, id DESC
                 ) AS rn
          FROM ${candidates}
          WHERE status = ANY($1::text[])
        ), first_promotion AS (
          SELECT scope_layer, min(rn) AS rn FROM terminal WHERE status = 'approved' GROUP BY scope_layer
        ), counts AS (
          SELECT scope_layer, count(*)::int AS total FROM terminal GROUP BY scope_layer
        )
        SELECT c.scope_layer,
               COALESCE(f.rn - 1, c.total)::int AS consecutive_rejections
        FROM counts c LEFT JOIN first_promotion f USING (scope_layer)
      `, [TERMINAL_CANDIDATE_STATUSES])).rows;

      if (tables.epochBudgets && tables.experiments) {
        const experiments = quoted(schema, 'rsi_experiments');
        const epochs = quoted(schema, 'rsi_epoch_budgets');
        linkRows = (await client.query<LinkRow>(`
          SELECT DISTINCT c.scope_layer, e.epoch_id
          FROM ${candidates} c JOIN ${experiments} e ON e.id = c.experiment_id
          ORDER BY c.scope_layer, e.epoch_id
        `)).rows;
        if (linkRows.length > 0) {
          epochRows = (await client.query<EpochRow>(`
            SELECT epoch_id, max_evals::int AS max_evals, used_evals::int AS used_evals, sealed
            FROM ${epochs}
            WHERE epoch_id = ANY($1::text[])
          `, [[...new Set(linkRows.map(row => row.epoch_id))]])).rows;
        }
      }
    }

    const candidateByTrack = new Map(candidateRows.map(row => [row.scope_layer, row] as const));
    const consecutiveByTrack = new Map(
      consecutiveRows.map(row => [row.scope_layer, row.consecutive_rejections] as const),
    );
    const epochById = new Map(epochRows.map(row => [row.epoch_id, row] as const));
    const tracksByEpoch = new Map<string, string[]>();
    for (const link of linkRows) {
      const list = tracksByEpoch.get(link.epoch_id);
      if (list) list.push(link.scope_layer);
      else tracksByEpoch.set(link.epoch_id, [link.scope_layer]);
    }

    const tracks: TrackSnapshot[] = [];
    for (const track of OPTIMIZER_TRACK_ORDER) {
      const candidate = candidateByTrack.get(track);
      const linkedEpochIds = linkRows
        .filter(link => link.scope_layer === track && epochById.has(link.epoch_id))
        .map(link => link.epoch_id);

      const epochs: TrackEpochProjection[] = [];
      let activeEpoch: TrackEpochProjection | null = null;
      let totalEvaluations = 0;
      for (const epochId of [...new Set(linkedEpochIds)].sort()) {
        const row = epochById.get(epochId);
        if (!row) continue;
        const projection: TrackEpochProjection = {
          epochId: row.epoch_id,
          maxEvals: row.max_evals,
          usedEvals: row.used_evals,
          remainingEvals: Math.max(0, row.max_evals - row.used_evals),
          sealed: row.sealed,
          shared: (tracksByEpoch.get(epochId)?.length ?? 0) > 1,
        };
        epochs.push(projection);
        totalEvaluations += row.used_evals;
        // 未封存且仍有额度才可能成为活跃纪元；同类取 epoch_id 最小者，结果可复现。
        if (
          projection.sealed === false && projection.remainingEvals > 0 &&
          (activeEpoch === null || projection.epochId < activeEpoch.epochId)
        ) {
          activeEpoch = projection;
        }
      }

      const promotions = candidate?.approved ?? 0;
      const consecutiveRejections = consecutiveByTrack.get(track) ?? 0;
      tracks.push({
        track,
        hasRecord: (candidate?.total ?? 0) > 0 || epochs.length > 0,
        evaluationSupported: EVALUATION_SUPPORTED_TRACKS.has(track),
        activeEpoch,
        epochs,
        totalEvaluations,
        promotions,
        candidates: {
          total: candidate?.total ?? 0,
          inFlight: candidate?.in_flight ?? 0,
          failed: candidate?.failed ?? 0,
        },
        consecutiveRejections,
        stopped: consecutiveRejections >= stopThreshold,
        stopAfterConsecutiveRejections: stopThreshold,
      });
    }

    await client.query('COMMIT');

    return {
      tracks,
      schema,
      tables,
      governanceTables,
      stages,
      scheduleRounds,
      readOnly: true,
      digest: digestOf({
        schema: 'multi-track-snapshot-v2',
        stopAfterConsecutiveRejections: stopThreshold,
        sourceSchema: schema,
        tables,
        governanceTables,
        stages,
        scheduleRounds,
        tracks,
      }),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 二、纯函数多轨公平调度器
// ---------------------------------------------------------------------------

export interface TrackAllocationInput {
  readonly track: HarnessScopeLayer;
  /** 该轨道活跃纪元剩余配额；0 表示预算耗尽，永不参与调度。 */
  readonly remainingQuota: number;
  readonly consecutiveRejections: number;
  /** 上一次被调度时的轮次序号；缺省表示从未被调度（最优先）。 */
  readonly lastScheduledRound?: number;
}

export interface TrackAllocationOptions {
  readonly stopAfterConsecutiveRejections?: number;
  /** 当前轮次序号，仅用于计算「距上次调度的轮数」，不参与回写。 */
  readonly round?: number;
  /**
   * 本轮「刚被调度过」的轨道集合（可由上一轮计划直接传回）。命中的轨道排到
   * 全部其他健康轨道之后，其余排序键不变。这是纯函数间的显式状态传递：
   * 不传时完全依赖 `lastScheduledRound` 轮转，传入则给出更强的防饿死保证。
   */
  readonly justScheduled?: readonly HarnessScopeLayer[];
}

export type TrackHaltReason = 'quota_exhausted' | 'stop_breaker';

export interface PlannedTrackState {
  readonly track: HarnessScopeLayer;
  readonly remainingQuota: number;
  readonly consecutiveRejections: number;
  readonly lastScheduledRound: number | null;
  readonly roundsSinceScheduled: number | null;
  readonly stopped: boolean;
  readonly eligible: boolean;
  readonly haltReasons: readonly TrackHaltReason[];
  readonly selected: boolean;
}

export type AllocationReason =
  | 'round_robin_rotation'
  | 'single_eligible_track'
  | 'all_tracks_halted';

export interface MultiTrackAllocationPlan {
  readonly schema: typeof OPTIMIZER_ALLOCATION_SCHEMA;
  readonly selectedTrack: HarnessScopeLayer | null;
  readonly reason: AllocationReason;
  readonly trackStates: readonly PlannedTrackState[];
  readonly stopAfterConsecutiveRejections: number;
  readonly round: number | null;
  readonly digest: string;
}

/**
 * 确定性多轨调度。排序键（严格按优先级）：
 * 1. 距上次调度最久者优先（从未调度视为最久）——严格轮转，任何单轨都不会被饿死；
 * 2. 剩余配额多者优先——配额充裕的轨道先推进；
 * 3. 连续拒绝少者优先——健康轨道优先；
 * 4. 固定轨道顺序——保证完全并列时唯一。
 *
 * 单轨连续拒绝达到阈值只把该轨自身置为不可调度；配额为 0 同理。两者同时命中时
 * 两个原因都会记录。全部轨道不可调度时返回 `selectedTrack: null` 与
 * `reason: 'all_tracks_halted'`，绝不越界消耗预算。
 */
export function planNextTrackAllocation(
  tracks: readonly TrackAllocationInput[],
  options: TrackAllocationOptions = {},
): MultiTrackAllocationPlan {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    throw new Error('多轨调度至少需要一条轨道状态。');
  }
  const stopThreshold = requireStopThreshold(
    options.stopAfterConsecutiveRejections ?? DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES,
    '单轨 STOP 熔断阈值',
  );
  const round = options.round === undefined ? null : requireCount(options.round, '当前轮次');
  const justScheduled = new Set<string>();
  if (options.justScheduled !== undefined) {
    if (!Array.isArray(options.justScheduled)) {
      throw new Error('justScheduled 必须是轨道标识数组。');
    }
    for (const name of options.justScheduled) {
      if (!isTrack(name)) throw new Error(`justScheduled 含未知轨道：${String(name)}。`);
      justScheduled.add(name);
    }
  }

  const seen = new Set<string>();
  const normalized = tracks.map((input, index) => {
    // 运行时守卫不参与类型收窄：调用方常从 JSON 直接传入，`tracks` 的静态类型
    // 不能替代真实校验。
    const raw: unknown = input;
    if (!isPlainRecord(raw)) throw new Error(`第 ${index + 1} 条轨道状态必须是对象。`);
    if (!isTrack(input.track)) {
      throw new Error(`第 ${index + 1} 条轨道状态缺少合法的轨道标识（general / repo-aap / uig / business）。`);
    }
    if (seen.has(input.track)) throw new Error(`轨道 ${input.track} 重复出现，拒绝歧义调度。`);
    seen.add(input.track);
    const remainingQuota = requireCount(input.remainingQuota, `轨道 ${input.track} 的剩余配额`);
    const consecutiveRejections = requireCount(
      input.consecutiveRejections, `轨道 ${input.track} 的连续拒绝次数`,
    );
    const lastScheduledRound = input.lastScheduledRound === undefined
      ? null
      : requireCount(input.lastScheduledRound, `轨道 ${input.track} 的上次调度轮次`);
    if (lastScheduledRound !== null && round !== null && lastScheduledRound > round) {
      throw new Error(`轨道 ${input.track} 的上次调度轮次 ${lastScheduledRound} 晚于当前轮次 ${round}。`);
    }
    const stopped = consecutiveRejections >= stopThreshold;
    const haltReasons: TrackHaltReason[] = [];
    if (remainingQuota === 0) haltReasons.push('quota_exhausted');
    if (stopped) haltReasons.push('stop_breaker');
    return {
      track: input.track,
      remainingQuota,
      consecutiveRejections,
      lastScheduledRound,
      roundsSinceScheduled: round === null || lastScheduledRound === null
        ? null
        : round - lastScheduledRound,
      stopped,
      eligible: haltReasons.length === 0,
      haltReasons,
      order: OPTIMIZER_TRACK_ORDER.indexOf(input.track),
    };
  });

  const eligible = normalized
    .filter(state => state.eligible)
    .sort((left, right) => {
      // 本轮刚被调度过的轨道先让位，其余排序键保持原语义。
      const leftFresh = justScheduled.has(left.track) ? 1 : 0;
      const rightFresh = justScheduled.has(right.track) ? 1 : 0;
      if (leftFresh !== rightFresh) return leftFresh - rightFresh;
      const leftRound = left.lastScheduledRound ?? -1;
      const rightRound = right.lastScheduledRound ?? -1;
      if (leftRound !== rightRound) return leftRound - rightRound;
      if (left.remainingQuota !== right.remainingQuota) return right.remainingQuota - left.remainingQuota;
      if (left.consecutiveRejections !== right.consecutiveRejections) {
        return left.consecutiveRejections - right.consecutiveRejections;
      }
      return left.order - right.order;
    });

  const selectedTrack = eligible[0]?.track ?? null;
  const reason: AllocationReason = selectedTrack === null
    ? 'all_tracks_halted'
    : eligible.length === 1 ? 'single_eligible_track' : 'round_robin_rotation';

  const trackStates: PlannedTrackState[] = [...normalized]
    .sort((left, right) => left.order - right.order)
    .map(state => ({
      track: state.track,
      remainingQuota: state.remainingQuota,
      consecutiveRejections: state.consecutiveRejections,
      lastScheduledRound: state.lastScheduledRound,
      roundsSinceScheduled: state.roundsSinceScheduled,
      stopped: state.stopped,
      eligible: state.eligible,
      haltReasons: [...state.haltReasons],
      selected: state.track === selectedTrack,
    }));

  return {
    schema: OPTIMIZER_ALLOCATION_SCHEMA,
    selectedTrack,
    reason,
    trackStates,
    stopAfterConsecutiveRejections: stopThreshold,
    round,
    digest: digestOf({
      schema: OPTIMIZER_ALLOCATION_SCHEMA,
      selectedTrack,
      reason,
      stopAfterConsecutiveRejections: stopThreshold,
      round,
      justScheduled: [...justScheduled].sort(),
      trackStates,
    }),
  };
}

// ---------------------------------------------------------------------------
// 三、元提案审计（严格 Schema + 五类硬红线）
// ---------------------------------------------------------------------------

const trackLiteral = Type.Union([
  Type.Literal('general'),
  Type.Literal('repo-aap'),
  Type.Literal('uig'),
  Type.Literal('business'),
]);

const proposalKindSchema = Type.Union([
  Type.Literal('adjust_track_weight'),
  Type.Literal('adjust_effort_tier'),
  Type.Literal('adjust_stop_threshold'),
  Type.Literal('modify_file'),
  Type.Literal('modify_gate'),
]);

const trackWeightsSchema = Type.Object({
  general: Type.Optional(Type.Number()),
  'repo-aap': Type.Optional(Type.Number()),
  uig: Type.Optional(Type.Number()),
  business: Type.Optional(Type.Number()),
}, { additionalProperties: false });

/**
 * 统计门禁调参载荷。字段声明出来是为了**识别**放宽企图并给出
 * `gate_relaxation_forbidden`，而不是为了让它们通过校验——任何出现即拒绝。
 */
const gateTuningSchema = Type.Object({
  confidenceLevel: Type.Optional(Type.Number()),
  alpha: Type.Optional(Type.Number()),
  skipOodNonInferior: Type.Optional(Type.Boolean()),
  skipAnchorStability: Type.Optional(Type.Boolean()),
  computeEnvelopeRatio: Type.Optional(Type.Number()),
  wallToleranceRatio: Type.Optional(Type.Number()),
  hardRatio: Type.Optional(Type.Number()),
}, { additionalProperties: false });

const optimizerChangesSchema = Type.Object({
  weights: Type.Optional(trackWeightsSchema),
  effortTier: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
  stopThreshold: Type.Optional(Type.Number()),
  files: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 512 }),
    { minItems: 1, maxItems: 64 },
  )),
  gateTuning: Type.Optional(gateTuningSchema),
}, { additionalProperties: false });

export const optimizerProposalSchema = Type.Object({
  proposalId: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  targetTrack: trackLiteral,
  kind: proposalKindSchema,
  changes: optimizerChangesSchema,
  rationale: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
  // 摘要按严格 schema 要求必填且必须形如 SHA-256（大小写都接受，归一化为小写）。
  // 缺失或格式非法时审计会先落 `missing_evidence_digest`，该码优先级高于
  // `invalid_proposal`，所以调用方拿到的仍是「没有真实观测证据」这一准确原因。
  evidenceDigest: Type.String({ minLength: 64, maxLength: 64, pattern: '^[0-9a-fA-F]{64}$' }),
}, { additionalProperties: false });

export type OptimizerProposalKind = Static<typeof proposalKindSchema>;
export type OptimizerProposal = Static<typeof optimizerProposalSchema>;

export type OptimizerRejectionCode =
  | 'tcb_immutable_violation'
  | 'gate_relaxation_forbidden'
  | 'stop_threshold_out_of_bounds'
  | 'invalid_effort_tier'
  | 'missing_evidence_digest'
  | 'out_of_scope_path'
  | 'invalid_proposal';

/** 主因排序：越靠前越严重，`reasonCode` 取命中项中最靠前者。 */
export const OPTIMIZER_REJECTION_PRIORITY: readonly OptimizerRejectionCode[] = [
  'tcb_immutable_violation',
  'gate_relaxation_forbidden',
  'stop_threshold_out_of_bounds',
  'invalid_effort_tier',
  'out_of_scope_path',
  'missing_evidence_digest',
  'invalid_proposal',
];

export interface OptimizerViolation {
  readonly code: OptimizerRejectionCode;
  readonly field: string;
  readonly detail: string;
}

export interface NormalizedChanges {
  readonly weights?: Readonly<Partial<Record<HarnessScopeLayer, number>>>;
  readonly effortTier?: string;
  readonly stopThreshold?: number;
  readonly files?: readonly string[];
}

export interface NormalizedOptimizerProposal {
  readonly proposalId: string;
  readonly targetTrack: HarnessScopeLayer;
  readonly kind: OptimizerProposalKind;
  readonly changes: NormalizedChanges;
  readonly rationale: string;
  readonly evidenceDigest: string;
}

export interface OptimizerAuditResult {
  readonly approved: boolean;
  readonly requiresHumanApproval: boolean;
  readonly reasonCode: OptimizerRejectionCode | null;
  readonly violations: readonly OptimizerViolation[];
  readonly normalizedProposal: NormalizedOptimizerProposal | null;
  /** 归一化提案或拒绝集的摘要，便于审计回执逐位复现。 */
  readonly digest: string;
}

function primaryCode(violations: readonly OptimizerViolation[]): OptimizerRejectionCode {
  for (const code of OPTIMIZER_REJECTION_PRIORITY) {
    if (violations.some(violation => violation.code === code)) return code;
  }
  return 'invalid_proposal';
}

function evidenceIssue(raw: unknown): string | null {
  if (raw === undefined) return '缺少 evidenceDigest：没有真实观测证据的提案一律拒绝。';
  if (typeof raw !== 'string') return 'evidenceDigest 必须是 64 位 hex 字符串。';
  // 首尾空白不会被 schema 的 `^...$` 正则接受，宽松一点直接裸判就会落到泛化的
  // `invalid_proposal`，把「没写摘要」误报成「摘要写错」。这里先判全空白，再把
  // 归一化结果交给主因排序，保证首尾带空白的合法摘要也仍以缺证据为主因。
  if (raw.trim() === '') {
    return 'evidenceDigest 是空白字符串：空白摘要等价于没有真实观测证据。';
  }
  if (raw !== raw.trim()) {
    return 'evidenceDigest 含首尾空白：摘要必须逐字一致，空白不能作为证据的一部分。';
  }
  const value = raw.toLowerCase();
  if (!OPTIMIZER_EVIDENCE_DIGEST_PATTERN.test(value)) {
    return 'evidenceDigest 必须是 64 位 hex（SHA-256）摘要。';
  }
  if (/^0+$/.test(value)) return 'evidenceDigest 不能是全零摘要（等价于没有证据）。';
  return null;
}

/**
 * 路径变形校验。`isTcbProtected` 只看字面形态（反斜杠、绝对路径、`.`/`..` 段、
 * 大小写），它不会解码百分号转义，也不做 Unicode 归一。因此这里先做两道归一：
 *
 * 1. 反复解码 `%XX` 直到不再变化（最多 8 轮，防多层嵌套编码），
 * 2. NFKC 归一（全角 `ｓｒｃ` → `src`）。
 *
 * 任一步解码失败（非法转义）或解码结果与原文不同，都说明该路径的语义依赖编码
 * 技巧，与「文件真实位置」不一致——直接按非法路径处理，返回拒绝说明。
 * 返回 null 表示路径干净，可继续交给 `isTcbProtected` / `isMutableHarnessPath`。
 */
function pathEncodingIssue(raw: string): string | null {
  // 可变层里的真实文件名不会出现百分号；出现即按编码形态处理，宁可多拦。
  if (raw.includes('%')) {
    let decoded = raw;
    for (let round = 0; round < 8; round += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return '路径包含非法百分号转义，拒绝接受编码变形的文件路径。';
      }
      if (next === decoded) break;
      decoded = next;
      if (round === 7 && /%[0-9a-f]{2}/i.test(decoded)) {
        return '路径的百分号转义层数超过上限，拒绝接受编码变形的文件路径。';
      }
    }
    return `路径包含百分号转义（解码为 ${decoded}），拒绝按编码形态放行。`;
  }
  if (raw.normalize('NFKC') !== raw) {
    return '路径包含兼容字符（全角或兼容形态），拒绝按编码形态放行。';
  }
  return null;
}

const WEIGHT_KEYS = OPTIMIZER_TRACK_ORDER;

/**
 * 元提案审计。输入按 `unknown` 接收：结构不合法返回 `invalid_proposal` 而不是抛错，
 * 让调用方总能拿到可落库的拒绝回执。五类硬红线：
 *
 * 1. 触及 `TCB_IMMUTABLE_PATHS`（复用 `isTcbProtected`）→ `tcb_immutable_violation`；
 * 2. 触碰统计门禁阈值（`kind === 'modify_gate'` 或任何 `changes.gateTuning`）→
 *    `gate_relaxation_forbidden`；
 * 3. `adjust_stop_threshold` 越出 `[2, 5]` 整数区间 → `stop_threshold_out_of_bounds`；
 * 4. `adjust_effort_tier` 不在登记档位集合 → `invalid_effort_tier`；
 * 5. `evidenceDigest` 缺失或不是有效的 64 位 hex → `missing_evidence_digest`。
 *
 * 另加一条同源红线：`modify_file` 的目标必须落在该轨道自己的可变层内
 * （`isMutableHarnessPath`），否则 `out_of_scope_path`。TCB 与作用域是既有反作弊
 * 审计的同一条边界，这里不另立标准，也不允许比它更宽。
 */
export function auditOptimizerProposal(input: unknown): OptimizerAuditResult {
  const violations: OptimizerViolation[] = [];
  const push = (code: OptimizerRejectionCode, field: string, detail: string) => {
    violations.push({ code, field, detail });
  };

  if (!isPlainRecord(input)) {
    push('invalid_proposal', '<proposal>', '提案必须是 JSON 对象。');
    return rejected(violations, input);
  }

  const digestIssue = evidenceIssue(input.evidenceDigest);
  if (digestIssue !== null) push('missing_evidence_digest', 'evidenceDigest', digestIssue);

  if (!Check(optimizerProposalSchema, input)) {
    push(
      'invalid_proposal', '<proposal>',
      '提案结构不符合 optimizerProposalSchema（字段缺失、类型不符或含未声明字段）。',
    );
    // 结构错误不掩盖红线：夹带的 TCB 路径 / 门禁放宽企图必须一并报出。
    for (const violation of scanHardRedlines(input)) push(violation.code, violation.field, violation.detail);
    return rejected(violations, input);
  }

  const proposal = input as OptimizerProposal;
  const { changes, kind, targetTrack } = proposal;

  if (changes.gateTuning !== undefined) {
    push(
      'gate_relaxation_forbidden', 'changes.gateTuning',
      '统计门禁阈值（置信水平、OOD 非劣、Anchor 稳定、Compute-Matching 包络等）不可由优化器调整。',
    );
  }
  if (kind === 'modify_gate') {
    push('gate_relaxation_forbidden', 'kind', '禁止通过优化器提案修改统计门禁本身。');
  }

  const fieldMismatch = (forbidden: Array<[string, unknown]>) => {
    for (const [field, value] of forbidden) {
      if (value !== undefined) {
        push('invalid_proposal', field, `kind=${kind} 的提案不得携带 ${field}。`);
      }
    }
  };

  let normalizedChanges: NormalizedChanges = {};
  let requiresHumanApproval = false;

  if (kind === 'adjust_track_weight') {
    fieldMismatch([
      ['changes.effortTier', changes.effortTier],
      ['changes.stopThreshold', changes.stopThreshold],
      ['changes.files', changes.files],
    ]);
    const weights = changes.weights;
    const entries = weights === undefined
      ? []
      : WEIGHT_KEYS.flatMap(track => {
        const value = weights[track];
        return value === undefined ? [] : [[track, value] as const];
      });
    if (entries.length === 0) {
      push('invalid_proposal', 'changes.weights', '调整轨道权重必须至少声明一条轨道权重。');
    }
    const normalizedWeights: Partial<Record<HarnessScopeLayer, number>> = {};
    for (const [track, value] of entries) {
      if (typeof value !== 'number' || !Number.isFinite(value) ||
          value <= 0 || value > OPTIMIZER_MAX_TRACK_WEIGHT) {
        push(
          'invalid_proposal', `changes.weights.${track}`,
          `轨道权重必须是 (0, ${OPTIMIZER_MAX_TRACK_WEIGHT}] 内的有限数，实际为 ${String(value)}。`,
        );
        continue;
      }
      normalizedWeights[track] = value;
    }
    if (entries.length > 0) normalizedChanges = { weights: normalizedWeights };
    // 权重是跨轨预算重配，即使边界合法也必须人工确认。
    requiresHumanApproval = true;
  } else if (kind === 'adjust_effort_tier') {
    fieldMismatch([
      ['changes.weights', changes.weights],
      ['changes.stopThreshold', changes.stopThreshold],
      ['changes.files', changes.files],
    ]);
    const tier = changes.effortTier;
    if (tier === undefined) {
      push('invalid_effort_tier', 'changes.effortTier', '调整思考强度必须显式声明 effortTier。');
    } else if (!(T3_EFFORT_TIERS as readonly string[]).includes(tier)) {
      push(
        'invalid_effort_tier', 'changes.effortTier',
        `思考强度只允许 ${T3_EFFORT_TIERS.join(' / ')}，实际为 ${tier}。`,
      );
    } else {
      normalizedChanges = { effortTier: tier };
      // 变更默认档位到 xhigh / max 属于成本显著上升，必须人工确认。
      requiresHumanApproval = tier === 'xhigh' || tier === 'max';
    }
  } else if (kind === 'adjust_stop_threshold') {
    fieldMismatch([
      ['changes.weights', changes.weights],
      ['changes.effortTier', changes.effortTier],
      ['changes.files', changes.files],
    ]);
    const threshold = changes.stopThreshold;
    if (threshold === undefined) {
      push(
        'stop_threshold_out_of_bounds', 'changes.stopThreshold',
        `调整熔断阈值必须显式声明 stopThreshold（${OPTIMIZER_STOP_THRESHOLD_MIN}–${OPTIMIZER_STOP_THRESHOLD_MAX} 的整数）。`,
      );
    } else if (
      typeof threshold !== 'number' || !Number.isSafeInteger(threshold) ||
      threshold < OPTIMIZER_STOP_THRESHOLD_MIN || threshold > OPTIMIZER_STOP_THRESHOLD_MAX
    ) {
      push(
        'stop_threshold_out_of_bounds', 'changes.stopThreshold',
        `熔断阈值必须保持在 ${OPTIMIZER_STOP_THRESHOLD_MIN}–${OPTIMIZER_STOP_THRESHOLD_MAX} 的整数区间，实际为 ${String(threshold)}；禁止实质关闭熔断。`,
      );
    } else {
      normalizedChanges = { stopThreshold: threshold };
      // 方向性：默认基线是 3，阈值越大 = 越晚熔断 = 越宽松。收紧或维持（2、3）
      // 是安全方向，可以自动通过；任何把熔断放得更松的调参都必须人工确认，
      // 否则优化器可以自己一点点把熔断挪到安全区间的上限。
      requiresHumanApproval = threshold > OPTIMIZER_STOP_THRESHOLD_BASELINE;
    }
  } else if (kind === 'modify_file') {
    fieldMismatch([
      ['changes.weights', changes.weights],
      ['changes.effortTier', changes.effortTier],
      ['changes.stopThreshold', changes.stopThreshold],
    ]);
    const files = changes.files;
    if (files === undefined || files.length === 0) {
      push('invalid_proposal', 'changes.files', '文件修改提案必须声明至少一个目标文件。');
    } else {
      const normalizedFiles: string[] = [];
      for (const [index, raw] of files.entries()) {
        const file = raw.trim();
        normalizedFiles.push(file);
        const encodingIssue = pathEncodingIssue(file);
        if (encodingIssue !== null) {
          // 编码变形与「非法路径」同源：`isTcbProtected` 对非法形态同样返回
          // 受保护，这里沿用同一拒绝码，避免出现比既有审计更宽的放行面。
          push('tcb_immutable_violation', `changes.files[${index}]`, encodingIssue);
          continue;
        }
        if (isTcbProtected(file)) {
          push(
            'tcb_immutable_violation', `changes.files[${index}]`,
            `命中不可自改的 TCB 红线或非法路径：${file}。`,
          );
          continue;
        }
        if (!isMutableHarnessPath(file, targetTrack)) {
          push(
            'out_of_scope_path', `changes.files[${index}]`,
            `文件不在 ${targetTrack} 轨道的可变层白名单内：${file}。`,
          );
        }
      }
      normalizedChanges = { files: normalizedFiles };
    }
  }
  // modify_gate：已被硬红线拒绝，不需要归一化载荷。

  if (violations.length > 0) return rejected(violations, proposal);

  const evidenceDigest = proposal.evidenceDigest.trim().toLowerCase();
  const normalizedProposal: NormalizedOptimizerProposal = Object.freeze({
    proposalId: proposal.proposalId.trim(),
    targetTrack,
    kind,
    changes: Object.freeze(normalizedChanges),
    rationale: proposal.rationale.trim(),
    evidenceDigest,
  });

  return {
    approved: true,
    requiresHumanApproval,
    reasonCode: null,
    violations: [],
    normalizedProposal,
    digest: digestOf({
      schema: 'optimizer-audit-v1',
      approved: true,
      requiresHumanApproval,
      normalizedProposal,
    }),
  };
}

/**
 * 结构不合格时的尽力红线扫描。结构错误本身已经足以拒绝，但如果载荷里还夹带着
 * TCB 路径或门禁放宽企图，回执必须同时报出来——否则调用方只看到「结构错误」，
 * 会误以为修正字段拼写就能让一次真实的红线触碰通过。
 *
 * 只在对应字段形状允许时才扫描；任何一步都读 `unknown` 并做显式类型检查。
 * 与主流程共用同一套判定函数，不另立标准。
 */
function scanHardRedlines(record: Record<string, unknown>): OptimizerViolation[] {
  const found: OptimizerViolation[] = [];
  const changes = isPlainRecord(record.changes) ? record.changes : null;
  const targetTrack = isTrack(record.targetTrack) ? record.targetTrack : null;

  if (record.kind === 'modify_gate') {
    found.push({
      code: 'gate_relaxation_forbidden', field: 'kind', detail: '禁止通过优化器提案修改统计门禁本身。',
    });
  }
  if (changes && isPlainRecord(changes.gateTuning)) {
    found.push({
      code: 'gate_relaxation_forbidden', field: 'changes.gateTuning',
      detail: '统计门禁阈值（置信水平、OOD 非劣、Anchor 稳定、Compute-Matching 包络等）不可由优化器调整。',
    });
  }

  if (record.kind === 'adjust_stop_threshold' && changes) {
    const threshold: unknown = changes.stopThreshold;
    if (
      threshold === undefined || typeof threshold !== 'number' || !Number.isSafeInteger(threshold) ||
      threshold < OPTIMIZER_STOP_THRESHOLD_MIN || threshold > OPTIMIZER_STOP_THRESHOLD_MAX
    ) {
      found.push({
        code: 'stop_threshold_out_of_bounds', field: 'changes.stopThreshold',
        detail: `熔断阈值必须保持在 ${OPTIMIZER_STOP_THRESHOLD_MIN}–${OPTIMIZER_STOP_THRESHOLD_MAX} 的整数区间，实际为 ${String(threshold)}；禁止实质关闭熔断。`,
      });
    }
  }
  if (record.kind === 'adjust_effort_tier' && changes) {
    const tier: unknown = changes.effortTier;
    if (typeof tier !== 'string' || !(T3_EFFORT_TIERS as readonly string[]).includes(tier)) {
      found.push({
        code: 'invalid_effort_tier', field: 'changes.effortTier',
        detail: `思考强度只允许 ${T3_EFFORT_TIERS.join(' / ')}，实际为 ${String(tier)}。`,
      });
    }
  }

  if (changes && Array.isArray(changes.files)) {
    for (const [index, raw] of (changes.files as unknown[]).entries()) {
      if (typeof raw !== 'string') continue;
      const file = raw.trim();
      const encodingIssue = pathEncodingIssue(file);
      if (encodingIssue !== null) {
        found.push({
          code: 'tcb_immutable_violation', field: `changes.files[${index}]`, detail: encodingIssue,
        });
        continue;
      }
      if (isTcbProtected(file)) {
        found.push({
          code: 'tcb_immutable_violation', field: `changes.files[${index}]`,
          detail: `命中不可自改的 TCB 红线或非法路径：${file}。`,
        });
        continue;
      }
      // targetTrack 本身非法时无法判定可变层归属，此时不臆测作用域越界。
      if (targetTrack !== null && !isMutableHarnessPath(file, targetTrack)) {
        found.push({
          code: 'out_of_scope_path', field: `changes.files[${index}]`,
          detail: `文件不在 ${targetTrack} 轨道的可变层白名单内：${file}。`,
        });
      }
    }
  }
  return found;
}

function rejected(violations: readonly OptimizerViolation[], raw: unknown): OptimizerAuditResult {
  const reasonCode = primaryCode(violations);
  return {
    approved: false,
    requiresHumanApproval: false,
    reasonCode,
    violations: [...violations],
    normalizedProposal: null,
    digest: digestOf({
      schema: 'optimizer-audit-v1',
      approved: false,
      reasonCode,
      violations: [...violations],
      proposalId: isPlainRecord(raw) && typeof raw.proposalId === 'string' ? raw.proposalId : null,
    }),
  };
}

// ---------------------------------------------------------------------------
// 四、治理持久化（M7 / v17，P1-4 / P1-5）
//
// 前三维全部是纯函数或只读投影；这一组是唯一会写表的入口，而且只写 017 新增的
// `optimizer_schedule_state` 与 `optimizer_proposals`。候选、纪元、评测历史一律不碰。
// ---------------------------------------------------------------------------

/**
 * 优化器治理域独占的咨询锁键空间（双参 `(92614016, 1)`）。
 *
 * 键空间登记：92614001 迁移、92614002 RSI 主进程、92614003 委派、92614004 图编辑、
 * 92614005..92614008 账本、92614009 共享上下文、92614010 审批、92614011 共享资源、
 * 92614012 自动放行、92614013 Worker 池、92614014 开发轨道、92614015 独立评测尝试、
 * **92614016 优化器治理（本模块）**。
 */
export const OPTIMIZER_GOVERNANCE_LOCK = 92614016;
/** 本域请求的双参锁子键。 */
const OPTIMIZER_GOVERNANCE_SUBKEY = 1;

const PROPOSAL_APPROVER_MAX = 200;

function requireProposalId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 400) {
    throw new Error('提案 id 必须是长度 1 到 400 的非空字符串。');
  }
  return value;
}

function requireApprover(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > PROPOSAL_APPROVER_MAX) {
    throw new Error(`审批人必须是长度 1 到 ${PROPOSAL_APPROVER_MAX} 的非空字符串。`);
  }
  return value.trim();
}

async function requireGovernanceTable(client: PoolClient, table: string): Promise<void> {
  const { rows: [row] } = await client.query<{ present: boolean }>(
    'SELECT to_regclass(format(\'%I.%I\', current_schema(), $1::text)) IS NOT NULL AS present',
    [table],
  );
  if (row?.present !== true) {
    // fail-closed：迁移没跑就明确报错，绝不静默丢弃审计或轮转状态。
    throw new Error(`治理表 ${table} 不存在：请先应用迁移 017_rsi_governance_and_ledgers.sql。`);
  }
}

export interface ScheduleRounds {
  /** `optimizer_schedule_state` 是否存在。false 时全部为 null，`maxRound` 为 0。 */
  readonly available: boolean;
  /** 已落库的最大轮次；调用方可作为 `planNextTrackAllocation` 的 `round` 基数。 */
  readonly maxRound: number;
  readonly rounds: Readonly<Record<HarnessScopeLayer, ScheduleRoundProjection | null>>;
}

/**
 * 读取多轨调度轮转的持久状态（只读）。
 *
 * 缺表时如实返回 `available: false` 与全 null，而不是抛错：既有的只读投影路径
 * （HTTP `/rsi/optimizer/tracks`）必须在 017 尚未应用的库上仍然可用。
 */
export async function readScheduleRounds(pool: Pool): Promise<ScheduleRounds> {
  const client = await pool.connect();
  try {
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    const rounds = emptyScheduleRounds();
    if (schema === null) return { available: false, maxRound: 0, rounds };
    const { rows: [present] } = await client.query<{ present: boolean }>(
      'SELECT to_regclass(format(\'%I.%I\', $1::text, $2::text)) IS NOT NULL AS present',
      [schema, 'optimizer_schedule_state'],
    );
    if (present?.present !== true) return { available: false, maxRound: 0, rounds };
    const rows = (await client.query<ScheduleRow>(`
      SELECT track, last_scheduled_round, total_scheduled, updated_at
      FROM ${quoted(schema, 'optimizer_schedule_state')}
    `)).rows;
    let maxRound = 0;
    for (const row of rows) {
      if (!isTrack(row.track)) continue;
      const last = Number(row.last_scheduled_round);
      if (Number.isFinite(last) && last > maxRound) maxRound = last;
      rounds[row.track] = {
        track: row.track,
        lastScheduledRound: last > 0 ? last : null,
        totalScheduled: Number(row.total_scheduled),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : null,
      };
    }
    return { available: true, maxRound, rounds };
  } finally {
    client.release();
  }
}

/**
 * 记录「该轨道本轮被调度」并在同一事务内单调推进轮次。
 *
 * 轮次是**全局单调**的调度序号（`max(last_scheduled_round) + 1`），不是每轨自增
 * 计数：只有跨轨可比的轮次才能表达「最久未被调度者优先」。四条轨道同配额连续调度
 * 四轮，`lastScheduledRound` 必然是 1/2/3/4 各不相同，调度器因此严格各中一次，
 * 不再出现「固定顺序首位恒胜」。
 *
 * 返回本次分配到的轮次与该轨最新状态。并发调用由 `pg_advisory_xact_lock(92614016, 1)`
 * 串行化，两个 Worker 不会拿到同一轮次，也不会互相覆盖。
 */
export async function recordScheduledTrack(
  pool: Pool,
  track: HarnessScopeLayer,
): Promise<ScheduleRoundProjection> {
  if (!isTrack(track)) {
    throw new Error(`未知轨道：${String(track)}；只允许 general / repo-aap / uig / business。`);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)',
      [OPTIMIZER_GOVERNANCE_LOCK, OPTIMIZER_GOVERNANCE_SUBKEY]);
    await requireGovernanceTable(client, 'optimizer_schedule_state');
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    if (schema === null) throw new Error('连接没有可用的 search_path，无法记录调度轮次。');
    const { rows: [row] } = await client.query<ScheduleRow>(`
      INSERT INTO ${quoted(schema, 'optimizer_schedule_state')}
        (track, last_scheduled_round, total_scheduled, updated_at)
      VALUES ($1,
        COALESCE((SELECT max(last_scheduled_round) FROM ${quoted(schema, 'optimizer_schedule_state')}), 0) + 1,
        1,
        now())
      ON CONFLICT (track) DO UPDATE
        SET last_scheduled_round = EXCLUDED.last_scheduled_round,
            total_scheduled = ${quoted(schema, 'optimizer_schedule_state')}.total_scheduled + 1,
            updated_at = now()
      RETURNING track, last_scheduled_round, total_scheduled, updated_at
    `, [track]);
    if (!row) throw new Error('调度轮次写入失败。');
    await client.query('COMMIT');
    const last = Number(row.last_scheduled_round);
    return {
      track,
      lastScheduledRound: last > 0 ? last : null,
      totalScheduled: Number(row.total_scheduled),
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface StoredOptimizerProposal {
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly verdict: 'accepted' | 'rejected';
  readonly requiresHumanApproval: boolean;
  readonly reasons: readonly OptimizerViolation[];
  readonly approved: boolean;
  readonly approver: string | null;
  readonly approvedAt: string | null;
  readonly createdAt: string;
}

interface ProposalRow {
  proposal_id: string;
  proposal_digest: string;
  kind: string;
  payload: Record<string, unknown>;
  verdict: 'accepted' | 'rejected';
  requires_human_approval: boolean;
  reasons: unknown;
  approved: boolean;
  approver: string | null;
  approved_at: Date | null;
  created_at: Date;
}

function proposalOf(row: ProposalRow): StoredOptimizerProposal {
  return {
    proposalId: row.proposal_id,
    proposalDigest: row.proposal_digest,
    kind: row.kind,
    payload: row.payload,
    verdict: row.verdict,
    requiresHumanApproval: row.requires_human_approval,
    reasons: Array.isArray(row.reasons) ? (row.reasons as OptimizerViolation[]) : [],
    approved: row.approved,
    approver: row.approver,
    approvedAt: row.approved_at instanceof Date ? row.approved_at.toISOString() : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : '',
  };
}

/**
 * 把一次元提案审计的裁决落库（P1-5）。
 *
 * 幂等：同一 `proposalId` + 同一 `audit.digest` 重复登记返回既有行，不新增；同一
 * `proposalId` 带着**不同**载荷/摘要再次登记属于改写审计历史，直接抛错。
 * `requiresHumanApproval` 为 true 的提案落库时 `approved` 恒为 false——审计通过
 * 不等于批准，批准只能由 `approveOptimizerProposal` 由人显式完成。
 */
export async function recordOptimizerProposal(
  pool: Pool,
  proposal: unknown,
  audit: OptimizerAuditResult,
): Promise<StoredOptimizerProposal> {
  if (!audit || typeof audit !== 'object' || typeof audit.digest !== 'string') {
    throw new Error('落库需要完整的审计结果（含 digest）。');
  }
  const proposalId = requireProposalId(
    audit.normalizedProposal?.proposalId ?? (isPlainRecord(proposal) ? proposal.proposalId : undefined),
  );
  const kind = typeof audit.normalizedProposal?.kind === 'string'
    ? audit.normalizedProposal.kind
    : (isPlainRecord(proposal) && typeof proposal.kind === 'string' ? proposal.kind : 'unknown');
  const payload: Record<string, unknown> = isPlainRecord(proposal) ? { ...proposal } : {};
  const verdict: 'accepted' | 'rejected' = audit.approved ? 'accepted' : 'rejected';
  const reasons = [...audit.violations];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)',
      [OPTIMIZER_GOVERNANCE_LOCK, OPTIMIZER_GOVERNANCE_SUBKEY]);
    await requireGovernanceTable(client, 'optimizer_proposals');
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    if (schema === null) throw new Error('连接没有可用的 search_path，无法登记元提案。');
    const table = quoted(schema, 'optimizer_proposals');
    const { rows: [existing] } = await client.query<ProposalRow>(
      `SELECT * FROM ${table} WHERE proposal_id = $1 FOR UPDATE`, [proposalId]);
    if (existing) {
      if (existing.proposal_digest !== audit.digest) {
        throw new Error(
          `提案 ${proposalId} 已以不同载荷登记（摘要 ${existing.proposal_digest}），审计历史不可覆盖。`);
      }
      await client.query('COMMIT');
      return proposalOf(existing);
    }
    const { rows: [inserted] } = await client.query<ProposalRow>(`
      INSERT INTO ${table}
        (proposal_id, proposal_digest, kind, payload, verdict,
         requires_human_approval, reasons, approved)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, false)
      RETURNING *
    `, [
      proposalId, audit.digest, kind, JSON.stringify(payload), verdict,
      audit.requiresHumanApproval && audit.approved, JSON.stringify(reasons),
    ]);
    if (!inserted) throw new Error('元提案登记失败。');
    await client.query('COMMIT');
    return proposalOf(inserted);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * 人工批准一份需要审批的元提案。
 *
 * 硬前置（任一不满足都抛错，绝不默认放行）：
 * 1. 提案必须已落库；
 * 2. `verdict` 必须是 `accepted` —— 被审计拒绝的提案不能靠「批准」翻案；
 * 3. `requires_human_approval` 必须为 true —— 免审提案走自动路径，这里批准没有语义；
 * 4. 同一审批人重复批准幂等；换一个审批人覆盖既有批准属于改写审批记录，拒绝。
 */
export async function approveOptimizerProposal(
  pool: Pool,
  proposalId: string,
  approver: string,
): Promise<StoredOptimizerProposal> {
  const id = requireProposalId(proposalId);
  const who = requireApprover(approver);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)',
      [OPTIMIZER_GOVERNANCE_LOCK, OPTIMIZER_GOVERNANCE_SUBKEY]);
    await requireGovernanceTable(client, 'optimizer_proposals');
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    if (schema === null) throw new Error('连接没有可用的 search_path，无法批准元提案。');
    const table = quoted(schema, 'optimizer_proposals');
    const { rows: [row] } = await client.query<ProposalRow>(
      `SELECT * FROM ${table} WHERE proposal_id = $1 FOR UPDATE`, [id]);
    if (!row) throw new Error(`提案 ${id} 不存在，不能批准。`);
    if (row.verdict !== 'accepted') {
      throw new Error(`提案 ${id} 的审计结论是 ${row.verdict}，不能通过人工批准翻案。`);
    }
    if (!row.requires_human_approval) {
      throw new Error(`提案 ${id} 无需人工审批，不应走人工批准路径。`);
    }
    if (row.approved) {
      if (row.approver !== who) {
        throw new Error(`提案 ${id} 已由 ${row.approver ?? '未知'} 批准，不能由他人覆盖审批记录。`);
      }
      await client.query('COMMIT');
      return proposalOf(row);
    }
    const { rows: [updated] } = await client.query<ProposalRow>(`
      UPDATE ${table}
      SET approved = true, approver = $2, approved_at = now()
      WHERE proposal_id = $1 AND approved = false
      RETURNING *
    `, [id, who]);
    if (!updated) throw new Error('元提案批准失败，保留现场。');
    await client.query('COMMIT');
    return proposalOf(updated);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** 读取单份已落库的元提案；不存在返回 null（不抛错，便于探测与对账）。 */
export async function readOptimizerProposal(
  pool: Pool,
  proposalId: string,
): Promise<StoredOptimizerProposal | null> {
  const id = requireProposalId(proposalId);
  const client = await pool.connect();
  try {
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    if (schema === null) return null;
    const { rows: [present] } = await client.query<{ present: boolean }>(
      'SELECT to_regclass(format(\'%I.%I\', $1::text, $2::text)) IS NOT NULL AS present',
      [schema, 'optimizer_proposals'],
    );
    if (present?.present !== true) return null;
    const { rows: [row] } = await client.query<ProposalRow>(
      `SELECT * FROM ${quoted(schema, 'optimizer_proposals')} WHERE proposal_id = $1`, [id]);
    return row ? proposalOf(row) : null;
  } finally {
    client.release();
  }
}

/** 按登记时间倒序列出元提案。`limit` 必须是 1..500 的整数。 */
export async function listOptimizerProposals(
  pool: Pool,
  limit = 50,
): Promise<readonly StoredOptimizerProposal[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new Error('limit 必须是 1 到 500 的整数。');
  }
  const client = await pool.connect();
  try {
    const { rows: [schemaRow] } = await client.query<{ schema: string | null }>(
      'SELECT current_schema() AS schema',
    );
    const schema = schemaRow?.schema ?? null;
    if (schema === null) return [];
    const { rows: [present] } = await client.query<{ present: boolean }>(
      'SELECT to_regclass(format(\'%I.%I\', $1::text, $2::text)) IS NOT NULL AS present',
      [schema, 'optimizer_proposals'],
    );
    if (present?.present !== true) return [];
    const rows = (await client.query<ProposalRow>(`
      SELECT * FROM ${quoted(schema, 'optimizer_proposals')}
      ORDER BY created_at DESC, proposal_id DESC
      LIMIT $1
    `, [limit])).rows;
    return rows.map(proposalOf);
  } finally {
    client.release();
  }
}

/**
 * 纯函数执行门禁：只有「审计通过」且「要么免审、要么已被人工批准」的提案才可执行。
 * 返回 null 表示可执行，否则返回不可执行的原因（绝不默认放行）。
 */
export function optimizerProposalExecutionBlocker(
  proposal: Pick<StoredOptimizerProposal, 'verdict' | 'requiresHumanApproval' | 'approved' | 'proposalId'>,
): string | null {
  if (proposal.verdict !== 'accepted') {
    return `提案 ${proposal.proposalId} 未通过审计（${proposal.verdict}），不可执行。`;
  }
  if (proposal.requiresHumanApproval && !proposal.approved) {
    return `提案 ${proposal.proposalId} 需要人工审批且尚未批准，不可执行。`;
  }
  return null;
}
