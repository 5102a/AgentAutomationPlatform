import type { Pool, PoolClient } from 'pg';
import type { PgLedger } from '../postgres/ledger.ts';

/**
 * RSI 双模式试验仓储（v6-B）。
 *
 * 试验（experiment）持有顶层预算池；候选（candidate）承载预注册 Change
 * Manifest 与事后校准矩阵；逐题评测写入 `rsi_bench_runs` 以支持断点续跑；
 * 基线按 (base_sha, bench_version, model_spec, compute_tier) 缓存；Holdout
 * 评估预算按 epoch 计数，封存后拒绝再次评估。
 */

export type ExperimentTrack = 'object' | 'meta';
export type ExperimentMode = 'mode-a' | 'mode-b';
export type ExperimentStatus = 'running' | 'paused_stop' | 'completed' | 'failed' | 'revoked';
export type CandidateScopeLayer = 'general' | 'repo-aap' | 'uig' | 'business';
export type CandidatePriorityTier = 'P0' | 'P1' | 'P2' | 'P3';
export type CandidateStatus =
  | 'queued' | 'running' | 'tier0_failed' | 'tier1_failed' | 'tier2_running'
  | 'tier2_failed' | 'approved' | 'rejected' | 'blocked';
export type BenchSuite = 'dev' | 'anchor' | 'holdout' | 'ood';
export type ComputeTier = '1.0x' | '1.5x';
export type BenchRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ExperimentRecord {
  readonly id: string;
  readonly track: ExperimentTrack;
  readonly mode: ExperimentMode;
  readonly budgetAccount: string;
  readonly budgetCapMinor: number;
  readonly baseSha: string;
  readonly baseline0Sha: string;
  readonly epochId: string;
  readonly status: ExperimentStatus;
  readonly consecutiveFailures: number;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CandidateRecord {
  readonly id: string;
  readonly experimentId: string;
  readonly branchIndex: number;
  readonly scopeLayer: CandidateScopeLayer;
  readonly priorityTier: CandidatePriorityTier;
  readonly baseSha: string;
  readonly candidateSha: string | null;
  readonly manifest: Record<string, unknown> | null;
  readonly calibration: Record<string, unknown> | null;
  readonly diffStats: Record<string, unknown> | null;
  readonly status: CandidateStatus;
  readonly reviewId: string | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BenchRunRecord {
  readonly id: string;
  readonly experimentId: string;
  readonly candidateId: string;
  readonly suite: BenchSuite;
  readonly taskId: string;
  readonly benchVersion: string;
  readonly computeTier: ComputeTier;
  readonly runIndex: number;
  readonly status: BenchRunStatus;
  readonly passed: boolean | null;
  readonly metrics: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BaselineCacheEntry {
  readonly baseSha: string;
  readonly benchVersion: string;
  readonly modelSpec: string;
  readonly computeTier: ComputeTier;
  readonly suite: BenchSuite;
  readonly taskId: string;
  readonly runIndex: number;
  readonly passed: boolean;
  readonly metrics: Record<string, unknown>;
}

export interface EpochBudgetRecord {
  readonly epochId: string;
  readonly manifestSha256: string;
  readonly maxEvals: number;
  readonly usedEvals: number;
  readonly sealed: boolean;
  readonly anchorComparison: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateExperimentInput {
  readonly id: string;
  readonly track: ExperimentTrack;
  readonly mode: ExperimentMode;
  readonly budgetAccount: string;
  readonly budgetCapMinor: number;
  readonly baseSha: string;
  readonly baseline0Sha: string;
  readonly epochId: string;
  readonly metadata?: Record<string, unknown>;
}

export interface CreateCandidateInput {
  readonly id: string;
  readonly experimentId: string;
  readonly branchIndex: 1 | 2;
  readonly scopeLayer: CandidateScopeLayer;
  readonly priorityTier: CandidatePriorityTier;
  readonly baseSha: string;
  readonly candidateSha?: string;
  readonly manifest?: Record<string, unknown>;
  readonly diffStats?: Record<string, unknown>;
}

export interface RecordBenchRunInput {
  readonly id: string;
  readonly experimentId: string;
  readonly candidateId: string;
  readonly suite: BenchSuite;
  readonly taskId: string;
  readonly benchVersion: string;
  readonly computeTier: ComputeTier;
  readonly runIndex: number;
  readonly status?: BenchRunStatus;
  readonly passed?: boolean;
  readonly metrics?: Record<string, unknown>;
}

export interface BaselineCacheQuery {
  readonly baseSha: string;
  readonly benchVersion: string;
  readonly modelSpec: string;
  readonly computeTier: ComputeTier;
  readonly suite: BenchSuite;
}

const EXPERIMENT_TRACKS: readonly ExperimentTrack[] = ['object', 'meta'];
const EXPERIMENT_MODES: readonly ExperimentMode[] = ['mode-a', 'mode-b'];
const CANDIDATE_SCOPES: readonly CandidateScopeLayer[] = ['general', 'repo-aap', 'uig', 'business'];
const CANDIDATE_TIERS: readonly CandidatePriorityTier[] = ['P0', 'P1', 'P2', 'P3'];
const BENCH_SUITES: readonly BenchSuite[] = ['dev', 'anchor', 'holdout', 'ood'];
const COMPUTE_TIERS: readonly ComputeTier[] = ['1.0x', '1.5x'];
const BENCH_STATUSES: readonly BenchRunStatus[] =
  ['pending', 'running', 'completed', 'failed', 'cancelled'];

function text(value: unknown, label: string, max = 400): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    throw new Error(`${label}必须是长度 1 到 ${max} 的字符串。`);
  }
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${label}必须是 ${allowed.join(' / ')} 之一。`);
  }
  return value as T;
}

function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label}必须是 ${min} 到 ${max} 的整数。`);
  }
  return value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}必须是普通对象。`);
  }
  return value as Record<string, unknown>;
}

function optionalObject(value: unknown, label: string): Record<string, unknown> | null {
  return value === undefined || value === null ? null : object(value, label);
}

function databaseMinor(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error('数据库中的预算金额超出安全整数范围。');
  }
  return parsed;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

interface ExperimentRow {
  id: string;
  track: ExperimentTrack;
  mode: ExperimentMode;
  budget_account: string;
  budget_cap_minor: string | number;
  base_sha: string;
  baseline0_sha: string;
  epoch_id: string;
  status: ExperimentStatus;
  consecutive_failures: number;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

interface CandidateRow {
  id: string;
  experiment_id: string;
  branch_index: number;
  scope_layer: CandidateScopeLayer;
  priority_tier: CandidatePriorityTier;
  base_sha: string;
  candidate_sha: string | null;
  manifest: Record<string, unknown> | null;
  calibration: Record<string, unknown> | null;
  diff_stats: Record<string, unknown> | null;
  status: CandidateStatus;
  review_id: string | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
}

interface BenchRunRow {
  id: string;
  experiment_id: string;
  candidate_id: string;
  suite: BenchSuite;
  task_id: string;
  bench_version: string;
  compute_tier: ComputeTier;
  run_index: number;
  status: BenchRunStatus;
  passed: boolean | null;
  metrics: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

interface BaselineRow {
  base_sha: string;
  bench_version: string;
  model_spec: string;
  compute_tier: ComputeTier;
  suite: BenchSuite;
  task_id: string;
  run_index: number;
  passed: boolean;
  metrics: Record<string, unknown>;
}

interface EpochRow {
  epoch_id: string;
  manifest_sha256: string;
  max_evals: number;
  used_evals: number;
  sealed: boolean;
  anchor_comparison: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

function experimentOf(row: ExperimentRow): ExperimentRecord {
  return {
    id: row.id,
    track: row.track,
    mode: row.mode,
    budgetAccount: row.budget_account,
    budgetCapMinor: databaseMinor(row.budget_cap_minor),
    baseSha: row.base_sha,
    baseline0Sha: row.baseline0_sha,
    epochId: row.epoch_id,
    status: row.status,
    consecutiveFailures: row.consecutive_failures,
    metadata: row.metadata,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function candidateOf(row: CandidateRow): CandidateRecord {
  return {
    id: row.id,
    experimentId: row.experiment_id,
    branchIndex: row.branch_index,
    scopeLayer: row.scope_layer,
    priorityTier: row.priority_tier,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    manifest: row.manifest,
    calibration: row.calibration,
    diffStats: row.diff_stats,
    status: row.status,
    reviewId: row.review_id,
    reason: row.reason,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function benchRunOf(row: BenchRunRow): BenchRunRecord {
  return {
    id: row.id,
    experimentId: row.experiment_id,
    candidateId: row.candidate_id,
    suite: row.suite,
    taskId: row.task_id,
    benchVersion: row.bench_version,
    computeTier: row.compute_tier,
    runIndex: row.run_index,
    status: row.status,
    passed: row.passed,
    metrics: row.metrics,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function baselineOf(row: BaselineRow): BaselineCacheEntry {
  return {
    baseSha: row.base_sha,
    benchVersion: row.bench_version,
    modelSpec: row.model_spec,
    computeTier: row.compute_tier,
    suite: row.suite,
    taskId: row.task_id,
    runIndex: row.run_index,
    passed: row.passed,
    metrics: row.metrics,
  };
}

function epochOf(row: EpochRow): EpochBudgetRecord {
  return {
    epochId: row.epoch_id,
    manifestSha256: row.manifest_sha256,
    maxEvals: row.max_evals,
    usedEvals: row.used_evals,
    sealed: row.sealed,
    anchorComparison: row.anchor_comparison,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const DEFAULT_STOP_THRESHOLD = 3;

export class PgRsiExperiments {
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
   * Create one experiment row. When a ledger is supplied the experiment opens
   * its top-level budget pool first, so a conflicting cap fails before any
   * experiment row exists.
   */
  async createExperiment(input: CreateExperimentInput, ledger?: PgLedger): Promise<ExperimentRecord> {
    const id = text(input.id, '试验 id');
    const track = oneOf(input.track, EXPERIMENT_TRACKS, '试验轨道');
    const mode = oneOf(input.mode, EXPERIMENT_MODES, '试验模式');
    const budgetAccount = text(input.budgetAccount, '预算账户', 200);
    const budgetCapMinor = integer(input.budgetCapMinor, '预算上限', 1, Number.MAX_SAFE_INTEGER);
    const baseSha = text(input.baseSha, '基线 SHA');
    const baseline0Sha = text(input.baseline0Sha, 'Baseline_0 SHA');
    const epochId = text(input.epochId, '纪元 id');
    const metadata = optionalObject(input.metadata, '试验元数据') ?? {};
    if (ledger) await ledger.openBudget(budgetAccount, budgetCapMinor);
    const { rows: [row] } = await this.pool.query<ExperimentRow>(`
      INSERT INTO rsi_experiments(
        id, track, mode, budget_account, budget_cap_minor, base_sha, baseline0_sha, epoch_id, metadata
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
      ON CONFLICT (id) DO NOTHING
      RETURNING *
    `, [id, track, mode, budgetAccount, budgetCapMinor, baseSha, baseline0Sha, epochId, JSON.stringify(metadata)]);
    if (row) return experimentOf(row);
    const { rows: [existing] } = await this.pool.query<ExperimentRow>(
      'SELECT * FROM rsi_experiments WHERE id=$1', [id]);
    if (!existing) throw new Error('试验创建失败。');
    // An id replays only with the identical binding. A different binding is a conflict.
    const same = existing.track === track && existing.mode === mode &&
      existing.budget_account === budgetAccount &&
      databaseMinor(existing.budget_cap_minor) === budgetCapMinor &&
      existing.base_sha === baseSha && existing.baseline0_sha === baseline0Sha &&
      existing.epoch_id === epochId && stableJson(existing.metadata) === stableJson(metadata);
    if (!same) throw new Error('该试验 id 已绑定另一组轨道、模式、预算、基线或纪元。');
    return experimentOf(existing);
  }

  async readExperiment(experimentId: string): Promise<ExperimentRecord> {
    const { rows: [row] } = await this.pool.query<ExperimentRow>(
      'SELECT * FROM rsi_experiments WHERE id=$1', [text(experimentId, '试验 id')]);
    if (!row) throw new Error('试验不存在。');
    return experimentOf(row);
  }

  /**
   * Atomic failure counter. Mode A stops the experiment after the configured
   * consecutive failures; Mode B keeps running under its own policy.
   */
  async incrementFailureAndCheckStop(
    experimentId: string,
    stopThreshold = DEFAULT_STOP_THRESHOLD,
  ): Promise<{ consecutiveFailures: number; pausedStop: boolean }> {
    const id = text(experimentId, '试验 id');
    const threshold = integer(stopThreshold, '停止阈值', 1, Number.MAX_SAFE_INTEGER);
    const { rows: [row] } = await this.pool.query<{ consecutive_failures: number; status: ExperimentStatus }>(`
      UPDATE rsi_experiments
      SET consecutive_failures = consecutive_failures + 1,
          status = CASE
            WHEN status = 'running' AND mode = 'mode-a'
              AND consecutive_failures + 1 >= $2 THEN 'paused_stop'
            ELSE status END,
          updated_at = now()
      WHERE id=$1
      RETURNING consecutive_failures, status
    `, [id, threshold]);
    if (!row) throw new Error('试验不存在。');
    return { consecutiveFailures: row.consecutive_failures, pausedStop: row.status === 'paused_stop' };
  }

  async resetFailures(experimentId: string): Promise<void> {
    const { rowCount } = await this.pool.query(`
      UPDATE rsi_experiments SET consecutive_failures = 0, updated_at = now() WHERE id=$1
    `, [text(experimentId, '试验 id')]);
    if (rowCount !== 1) throw new Error('试验不存在。');
  }

  async createCandidate(input: CreateCandidateInput): Promise<CandidateRecord> {
    const id = text(input.id, '候选 id');
    const experimentId = text(input.experimentId, '试验 id');
    const branchIndex = integer(input.branchIndex, '分支序号', 1, 2);
    const scopeLayer = oneOf(input.scopeLayer, CANDIDATE_SCOPES, '作用域层');
    const priorityTier = oneOf(input.priorityTier, CANDIDATE_TIERS, '优先级');
    const baseSha = text(input.baseSha, '候选基线 SHA');
    const candidateSha = input.candidateSha === undefined ? null : text(input.candidateSha, '候选 SHA');
    const manifest = optionalObject(input.manifest, '变更清单');
    const diffStats = optionalObject(input.diffStats, '差异统计');
    const { rows: [row] } = await this.pool.query<CandidateRow>(`
      INSERT INTO rsi_candidates(
        id, experiment_id, branch_index, scope_layer, priority_tier, base_sha,
        candidate_sha, manifest, diff_stats
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)
      RETURNING *
    `, [id, experimentId, branchIndex, scopeLayer, priorityTier, baseSha, candidateSha,
      manifest === null ? null : JSON.stringify(manifest),
      diffStats === null ? null : JSON.stringify(diffStats)]);
    if (!row) throw new Error('候选创建失败。');
    return candidateOf(row);
  }

  async readCandidate(candidateId: string): Promise<CandidateRecord> {
    const { rows: [row] } = await this.pool.query<CandidateRow>(
      'SELECT * FROM rsi_candidates WHERE id=$1', [text(candidateId, '候选 id')]);
    if (!row) throw new Error('候选不存在。');
    return candidateOf(row);
  }

  async recordCandidateCalibration(candidateId: string, calibration: Record<string, unknown>): Promise<void> {
    const id = text(candidateId, '候选 id');
    const matrix = object(calibration, '校准矩阵');
    const { rowCount } = await this.pool.query(`
      UPDATE rsi_candidates SET calibration=$2::jsonb, updated_at=now() WHERE id=$1
    `, [id, JSON.stringify(matrix)]);
    if (rowCount !== 1) throw new Error('候选不存在。');
  }

  /**
   * Upsert one per-task bench result. The unique binding keeps a restarted
   * supervisor on exactly the same row, so completed runs are resumed rather
   * than duplicated.
   */
  async upsertBenchRun(input: RecordBenchRunInput): Promise<BenchRunRecord> {
    const id = text(input.id, '评测运行 id');
    const experimentId = text(input.experimentId, '试验 id');
    const candidateId = text(input.candidateId, '候选 id');
    const suite = oneOf(input.suite, BENCH_SUITES, '评测套件');
    const taskId = text(input.taskId, '题目标识');
    const benchVersion = text(input.benchVersion, '基准版本', 200);
    const computeTier = oneOf(input.computeTier, COMPUTE_TIERS, '计算档位');
    const runIndex = integer(input.runIndex, '运行序号', 1, 4);
    const status = input.status === undefined ? 'pending' : oneOf(input.status, BENCH_STATUSES, '评测状态');
    if (input.passed !== undefined && typeof input.passed !== 'boolean') {
      throw new Error('评测通过标记必须是布尔值。');
    }
    const metrics = input.metrics === undefined ? null : object(input.metrics, '评测指标');
    const { rows: [row] } = await this.pool.query<BenchRunRow>(`
      INSERT INTO rsi_bench_runs(
        id, experiment_id, candidate_id, suite, task_id, bench_version, compute_tier,
        run_index, status, passed, metrics
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
      ON CONFLICT (candidate_id, suite, task_id, bench_version, compute_tier, run_index)
      DO UPDATE SET status=EXCLUDED.status, passed=EXCLUDED.passed, metrics=EXCLUDED.metrics,
        updated_at=now()
      RETURNING *
    `, [id, experimentId, candidateId, suite, taskId, benchVersion, computeTier, runIndex,
      status, input.passed ?? null, metrics === null ? null : JSON.stringify(metrics)]);
    if (!row) throw new Error('评测运行写入失败。');
    return benchRunOf(row);
  }

  async listBenchRuns(candidateId: string, suite?: BenchSuite): Promise<BenchRunRecord[]> {
    const id = text(candidateId, '候选 id');
    const area = suite === undefined ? null : oneOf(suite, BENCH_SUITES, '评测套件');
    const { rows } = area === null
      ? await this.pool.query<BenchRunRow>(
        'SELECT * FROM rsi_bench_runs WHERE candidate_id=$1 ORDER BY suite, task_id, run_index', [id])
      : await this.pool.query<BenchRunRow>(
        'SELECT * FROM rsi_bench_runs WHERE candidate_id=$1 AND suite=$2 ORDER BY task_id, run_index',
        [id, area]);
    return rows.map(benchRunOf);
  }

  /** Cache one measured baseline result. An identical key must never be rewritten. */
  async putBaselineCache(entry: BaselineCacheEntry): Promise<void> {
    const baseSha = text(entry.baseSha, '基线 SHA');
    const benchVersion = text(entry.benchVersion, '基准版本', 200);
    const modelSpec = text(entry.modelSpec, '模型规格');
    const computeTier = oneOf(entry.computeTier, COMPUTE_TIERS, '计算档位');
    const suite = oneOf(entry.suite, BENCH_SUITES, '评测套件');
    const taskId = text(entry.taskId, '题目标识');
    const runIndex = integer(entry.runIndex, '运行序号', 1, 4);
    if (typeof entry.passed !== 'boolean') throw new Error('基线通过标记必须是布尔值。');
    const metrics = object(entry.metrics, '基线指标');
    await this.pool.query(`
      INSERT INTO rsi_baseline_cache(
        base_sha, bench_version, model_spec, compute_tier, suite, task_id, run_index, passed, metrics
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
      ON CONFLICT DO NOTHING
    `, [baseSha, benchVersion, modelSpec, computeTier, suite, taskId, runIndex, entry.passed,
      JSON.stringify(metrics)]);
    const cached = await this.getBaselineCache({ baseSha, benchVersion, modelSpec, computeTier, suite });
    const stored = cached.find(item => item.taskId === taskId && item.runIndex === runIndex);
    if (!stored) throw new Error('基线缓存写入失败。');
    if (stored.passed !== entry.passed || stableJson(stored.metrics) !== stableJson(metrics)) {
      throw new Error('该基线缓存键已绑定另一组测量结果，不能用新值覆盖。');
    }
  }

  async getBaselineCache(query: BaselineCacheQuery): Promise<BaselineCacheEntry[]> {
    const { rows } = await this.pool.query<BaselineRow>(`
      SELECT * FROM rsi_baseline_cache
      WHERE base_sha=$1 AND bench_version=$2 AND model_spec=$3 AND compute_tier=$4 AND suite=$5
      ORDER BY task_id, run_index
    `, [
      text(query.baseSha, '基线 SHA'),
      text(query.benchVersion, '基准版本', 200),
      text(query.modelSpec, '模型规格'),
      oneOf(query.computeTier, COMPUTE_TIERS, '计算档位'),
      oneOf(query.suite, BENCH_SUITES, '评测套件'),
    ]);
    return rows.map(baselineOf);
  }

  async registerEpoch(
    epochId: string,
    manifestSha256: string,
    maxEvals: number,
    anchorComparison?: Record<string, unknown>,
  ): Promise<EpochBudgetRecord> {
    const id = text(epochId, '纪元 id');
    const manifest = text(manifestSha256, '清单摘要');
    const max = integer(maxEvals, '评估预算', 1, Number.MAX_SAFE_INTEGER);
    const anchor = anchorComparison === undefined ? null : object(anchorComparison, '换代锚定对照');
    const { rows: [row] } = await this.pool.query<EpochRow>(`
      INSERT INTO rsi_epoch_budgets(epoch_id, manifest_sha256, max_evals, anchor_comparison)
      VALUES ($1,$2,$3,$4::jsonb)
      ON CONFLICT (epoch_id) DO NOTHING
      RETURNING *
    `, [id, manifest, max, anchor === null ? null : JSON.stringify(anchor)]);
    if (row) return epochOf(row);
    const { rows: [existing] } = await this.pool.query<EpochRow>(
      'SELECT * FROM rsi_epoch_budgets WHERE epoch_id=$1', [id]);
    if (!existing) throw new Error('纪元预算登记失败。');
    const sameAnchor = anchor === null
      ? existing.anchor_comparison === null
      : existing.anchor_comparison !== null && stableJson(existing.anchor_comparison) === stableJson(anchor);
    if (existing.manifest_sha256 !== manifest || existing.max_evals !== max || !sameAnchor) {
      throw new Error('该纪元 id 已绑定另一份清单、预算或锚定对照。');
    }
    return epochOf(existing);
  }

  /**
   * Consume exactly one evaluation unit under a row lock. Every evaluation
   * attempt — early stop at k=1 or the full k=3 passes — calls this once. When
   * the last unit is consumed the epoch seals in the same statement, and a
   * sealed epoch is refused with a Chinese error.
   */
  async consumeEpochBudget(epochId: string): Promise<EpochBudgetRecord> {
    const id = text(epochId, '纪元 id');
    return this.transaction(async db => {
      const { rows: [locked] } = await db.query<EpochRow>(
        'SELECT * FROM rsi_epoch_budgets WHERE epoch_id=$1 FOR UPDATE', [id]);
      if (!locked) throw new Error('纪元预算不存在。');
      if (locked.sealed) throw new Error('该纪元评估预算已封存，拒绝再次评估。');
      if (locked.used_evals >= locked.max_evals) {
        throw new Error('该纪元评估预算已用尽，拒绝再次评估。');
      }
      const { rows: [updated] } = await db.query<EpochRow>(`
        UPDATE rsi_epoch_budgets
        SET used_evals = used_evals + 1,
            sealed = (used_evals + 1 >= max_evals),
            updated_at = now()
        WHERE epoch_id=$1
        RETURNING *
      `, [id]);
      if (!updated) throw new Error('纪元预算更新失败。');
      return epochOf(updated);
    });
  }
}
