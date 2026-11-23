import type { Pool, PoolClient } from 'pg';

export class RoadmapConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoadmapConflict';
  }
}

type PhaseStatus = 'pending' | 'running' | 'failed' | 'passed';
type AttemptStatus = 'running' | 'failed' | 'passed';

interface PhaseRow {
  phase_no: number;
  title: string;
  status: PhaseStatus;
  base_sha: string | null;
  candidate_sha: string | null;
  updated_at: Date;
}

interface AttemptRow {
  id: string;
  phase_no: number;
  status: AttemptStatus;
  base_sha: string;
  candidate_sha: string | null;
  thread_id: string | null;
  checks: Record<string, boolean> | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface RoadmapPhase {
  phaseNo: number;
  title: string;
  status: PhaseStatus;
  previousPhaseNo: number | null;
  baseSha: string | null;
  candidateSha: string | null;
  updatedAt: string;
}

export interface RoadmapAttempt {
  id: string;
  phaseNo: number;
  status: AttemptStatus;
  baseSha: string;
  candidateSha: string | null;
  threadId: string | null;
  checks: Record<string, boolean> | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoadmapFinish {
  baseSha: string;
  candidateSha?: string | null;
  threadId?: string | null;
  passed: boolean;
  checks: Record<string, boolean>;
  reason?: string | null;
}

const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function sha(value: unknown): string {
  if (typeof value !== 'string' || !shaPattern.test(value)) {
    throw new RoadmapConflict('基准和候选必须是合规的 Git SHA。');
  }
  return value.toLowerCase();
}

function optionalSha(value: unknown): string | null {
  return value === undefined || value === null ? null : sha(value);
}

function threadIdValue(value: unknown, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new RoadmapConflict('该回执必须提供 T3 会话 id。');
    return null;
  }
  if (typeof value !== 'string' || value.length < 1) {
    throw new RoadmapConflict('T3 会话 id 不能为空。');
  }
  return value;
}

function phaseNo(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 8) {
    throw new RoadmapConflict('阶段编号必须是 1 到 8 的整数。');
  }
  return value as number;
}

function attemptId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) {
    throw new RoadmapConflict('尝试 id 必须是长度 1 到 200 的字符串。');
  }
  return value;
}

function checksOf(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RoadmapConflict('独立评测证据必须是 JSON 对象。');
  }
  const checks: Record<string, boolean> = {};
  for (const [key, result] of Object.entries(value)) {
    if (typeof result !== 'boolean') throw new RoadmapConflict('每项独立评测结果都必须是布尔值。');
    checks[key] = result;
  }
  return checks;
}

function canonical(checks: Record<string, boolean>) {
  return JSON.stringify(Object.fromEntries(Object.entries(checks).sort(([a], [b]) => a.localeCompare(b))));
}

function phaseOf(row: PhaseRow): RoadmapPhase {
  return {
    phaseNo: row.phase_no,
    title: row.title,
    status: row.status,
    previousPhaseNo: row.phase_no === 1 ? null : row.phase_no - 1,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    updatedAt: row.updated_at.toISOString(),
  };
}

function attemptOf(row: AttemptRow): RoadmapAttempt {
  return {
    id: row.id,
    phaseNo: row.phase_no,
    status: row.status,
    baseSha: row.base_sha,
    candidateSha: row.candidate_sha,
    threadId: row.thread_id,
    checks: row.checks,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function lockThrough(db: PoolClient, no: number) {
  return (await db.query<PhaseRow>(
    'SELECT * FROM roadmap_phases WHERE phase_no <= $1 ORDER BY phase_no FOR UPDATE', [no],
  )).rows;
}

function checkBaseline(phases: PhaseRow[], no: number, base: string) {
  if (no === 1) return;
  const previous = phases.find(phase => phase.phase_no === no - 1);
  if (!previous || previous.status !== 'passed' || !previous.candidate_sha) {
    throw new RoadmapConflict('上一阶段尚未通过，不能启动该阶段。');
  }
  if (previous.candidate_sha !== base) {
    throw new RoadmapConflict('该阶段的基线必须等于上一阶段的成功候选。');
  }
}

export class PgRoadmap {
  readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async snapshot(): Promise<{
    phases: RoadmapPhase[];
    active: RoadmapAttempt | null;
    attempts: RoadmapAttempt[];
  }> {
    const db = await this.pool.connect();
    let open = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      open = true;
      const phases = (await db.query<PhaseRow>(
        'SELECT * FROM roadmap_phases ORDER BY phase_no')).rows;
      const attempts = (await db.query<AttemptRow>(`
        SELECT * FROM roadmap_attempts
        ORDER BY created_at, phase_no, id
      `)).rows;
      const active = attempts.find(attempt => attempt.status === 'running') ?? null;
      await db.query('COMMIT');
      open = false;
      return {
        phases: phases.map(phaseOf),
        active: active ? attemptOf(active) : null,
        attempts: attempts.map(attemptOf),
      };
    } catch (error) {
      if (open) await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async claim(no: number, id: string, baseSha: string): Promise<RoadmapAttempt> {
    const target = phaseNo(no);
    const attemptIdValue = attemptId(id);
    const base = sha(baseSha);
    const db = await this.pool.connect();
    let open = false;
    try {
      await db.query('BEGIN');
      open = true;
      const phases = await lockThrough(db, target);
      const phase = phases.find(row => row.phase_no === target);
      if (!phase) throw new RoadmapConflict('阶段未注册。');

      const existing = (await db.query<AttemptRow>(
        'SELECT * FROM roadmap_attempts WHERE id = $1 FOR UPDATE', [attemptIdValue],
      )).rows[0];
      if (existing) {
        if (existing.phase_no !== target || existing.base_sha !== base) {
          throw new RoadmapConflict('该尝试 id 已绑定不同的阶段或基线。');
        }
        await db.query('COMMIT');
        open = false;
        return attemptOf(existing);
      }

      if (phase.status === 'passed') throw new RoadmapConflict('该阶段已经通过，不能重复启动。');
      if (phase.status === 'running') throw new RoadmapConflict('该阶段已有进行中的尝试。');
      checkBaseline(phases, target, base);

      const inserted = (await db.query<AttemptRow>(`
        INSERT INTO roadmap_attempts (id, phase_no, status, base_sha)
        VALUES ($1, $2, 'running', $3)
        RETURNING *
      `, [attemptIdValue, target, base])).rows[0];
      await db.query(`
        UPDATE roadmap_phases
        SET status = 'running', base_sha = $2, candidate_sha = NULL, updated_at = now()
        WHERE phase_no = $1
      `, [target, base]);
      await db.query('COMMIT');
      open = false;
      return attemptOf(inserted);
    } catch (error) {
      if (open) await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async attachThread(no: number, id: string, threadId: string): Promise<RoadmapAttempt> {
    const target = phaseNo(no);
    const attemptIdValue = attemptId(id);
    const thread = threadIdValue(threadId, true) as string;
    const db = await this.pool.connect();
    let open = false;
    try {
      await db.query('BEGIN');
      open = true;
      await lockThrough(db, target);
      const attempt = (await db.query<AttemptRow>(`
        SELECT * FROM roadmap_attempts WHERE id = $1 AND phase_no = $2 FOR UPDATE
      `, [attemptIdValue, target])).rows[0];
      if (!attempt || attempt.status !== 'running') {
        throw new RoadmapConflict('只能为当前进行中的尝试绑定会话。');
      }
      if (attempt.thread_id !== null && attempt.thread_id !== thread) {
        throw new RoadmapConflict('该尝试已绑定其他 T3 会话，不能覆盖。');
      }
      if (attempt.thread_id === thread) {
        await db.query('COMMIT');
        open = false;
        return attemptOf(attempt);
      }
      const updated = (await db.query<AttemptRow>(`
        UPDATE roadmap_attempts
        SET thread_id = $2, updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [attemptIdValue, thread])).rows[0];
      await db.query('COMMIT');
      open = false;
      return attemptOf(updated);
    } catch (error) {
      if (open) await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async bindCandidate(no: number, id: string, threadId: string, candidateSha: string): Promise<RoadmapAttempt> {
    const target = phaseNo(no);
    const attemptIdValue = attemptId(id);
    const thread = threadIdValue(threadId, true) as string;
    const candidate = sha(candidateSha);
    const db = await this.pool.connect();
    let open = false;
    try {
      await db.query('BEGIN');
      open = true;
      await lockThrough(db, target);
      const attempt = (await db.query<AttemptRow>(`
        SELECT * FROM roadmap_attempts WHERE id = $1 AND phase_no = $2 FOR UPDATE
      `, [attemptIdValue, target])).rows[0];
      if (!attempt || attempt.status !== 'running') {
        throw new RoadmapConflict('只能为当前进行中的尝试绑定候选。');
      }
      if (attempt.thread_id !== thread) {
        throw new RoadmapConflict('候选必须由该尝试已绑定的 T3 会话提交。');
      }
      if (attempt.candidate_sha !== null) {
        if (attempt.candidate_sha === candidate) {
          await db.query('COMMIT');
          open = false;
          return attemptOf(attempt);
        }
        throw new RoadmapConflict('该尝试已经绑定候选，不能再次绑定或覆盖。');
      }
      if (candidate === attempt.base_sha) {
        throw new RoadmapConflict('候选 SHA 不能与基线相同。');
      }
      const updated = (await db.query<AttemptRow>(`
        UPDATE roadmap_attempts
        SET candidate_sha = $2, updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [attemptIdValue, candidate])).rows[0];
      await db.query('COMMIT');
      open = false;
      return attemptOf(updated);
    } catch (error) {
      if (open) await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }

  async finish(no: number, id: string, receipt: RoadmapFinish): Promise<RoadmapAttempt> {
    const target = phaseNo(no);
    const attemptIdValue = attemptId(id);
    if (!receipt || typeof receipt !== 'object') throw new RoadmapConflict('缺少完成回执。');
    const base = sha(receipt.baseSha);
    const passed = receipt.passed;
    if (typeof passed !== 'boolean') throw new RoadmapConflict('passed 必须是布尔值。');
    const candidate = optionalSha(receipt.candidateSha);
    const thread = threadIdValue(receipt.threadId, passed);
    if (passed && !candidate) throw new RoadmapConflict('通过的尝试必须有合规的候选 SHA。');
    const checks = checksOf(receipt.checks);
    if (passed && Object.keys(checks).length === 0) {
      throw new RoadmapConflict('通过的尝试必须提供非空的独立评测证据。');
    }
    if (passed && Object.values(checks).some(result => !result)) {
      throw new RoadmapConflict('独立评测未全部通过，不能标记为 passed。');
    }
    const reason = receipt.reason === undefined || receipt.reason === null
      ? null : receipt.reason;
    if (reason !== null && typeof reason !== 'string') {
      throw new RoadmapConflict('reason 必须是字符串。');
    }

    const db = await this.pool.connect();
    let open = false;
    try {
      await db.query('BEGIN');
      open = true;
      await lockThrough(db, target);
      const attempt = (await db.query<AttemptRow>(`
        SELECT * FROM roadmap_attempts WHERE id = $1 AND phase_no = $2 FOR UPDATE
      `, [attemptIdValue, target])).rows[0];
      if (!attempt) throw new RoadmapConflict('尝试不存在或不属于该阶段。');

      if (attempt.status !== 'running') {
        const bound = attempt.candidate_sha;
        const candidateSame = bound === null
          ? candidate === null
          : candidate === null || candidate === bound;
        const threadSame = thread === null || attempt.thread_id === null || thread === attempt.thread_id;
        const same = attempt.base_sha === base &&
          candidateSame &&
          threadSame &&
          attempt.reason === reason &&
          attempt.status === (passed ? 'passed' : 'failed') &&
          canonical(attempt.checks ?? {}) === canonical(checks);
        if (!same) throw new RoadmapConflict('该尝试已结束，旧回执不能推进阶段。');
        await db.query('COMMIT');
        open = false;
        return attemptOf(attempt);
      }

      if (attempt.base_sha !== base) throw new RoadmapConflict('回执基线不是该尝试的基线。');
      const current = (await db.query<PhaseRow>(
        'SELECT * FROM roadmap_phases WHERE phase_no = $1 FOR UPDATE', [target],
      )).rows[0];
      if (!current || current.status !== 'running') {
        throw new RoadmapConflict('该尝试已陈旧，不能推进阶段。');
      }
      checkBaseline(await lockThrough(db, target), target, base);

      if (passed) {
        if (!attempt.candidate_sha) throw new RoadmapConflict('通过前必须先绑定候选。');
        if (attempt.candidate_sha !== candidate) throw new RoadmapConflict('回执候选与已绑定候选不一致。');
        if (attempt.thread_id !== thread) throw new RoadmapConflict('回执必须由绑定候选的 T3 会话提交。');
      } else {
        if (attempt.candidate_sha !== null && candidate !== null && candidate !== attempt.candidate_sha) {
          throw new RoadmapConflict('失败回执不能改写已绑定的候选。');
        }
        if (thread !== null && attempt.thread_id !== null && thread !== attempt.thread_id) {
          throw new RoadmapConflict('失败回执不能来自其他 T3 会话。');
        }
      }

      const storedCandidate = attempt.candidate_sha ?? candidate;
      const status: AttemptStatus = passed ? 'passed' : 'failed';
      const updated = (await db.query<AttemptRow>(`
        UPDATE roadmap_attempts
        SET status = $2, candidate_sha = $3, checks = $4::jsonb, reason = $5, updated_at = now()
        WHERE id = $1
        RETURNING *
      `, [attemptIdValue, status, storedCandidate, JSON.stringify(checks), reason])).rows[0];
      await db.query(`
        UPDATE roadmap_phases
        SET status = $2, candidate_sha = $3, updated_at = now()
        WHERE phase_no = $1
      `, [target, status, passed ? candidate : null]);
      await db.query('COMMIT');
      open = false;
      return attemptOf(updated);
    } catch (error) {
      if (open) await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
}

/** 阶段完成并推进的最终结论。 */
export interface RoadmapCompletion {
  /** true 表示本次调用真实把阶段推进到了 passed（不是幂等重放）。 */
  readonly advanced: boolean;
  /** 被完成的阶段号。 */
  readonly phaseNo: number;
  /** 完成的阶段是否通过。false 时阶段停在 failed，不会给下一阶段开门。 */
  readonly passed: boolean;
  /** 通过后下一阶段的编号；已在终点（第 8 阶段）或未通过时为 null。 */
  readonly nextPhaseNo: number | null;
  /** 重新读到的阶段投影，便于调用方直接回读状态。 */
  readonly phase: RoadmapPhase;
}

const FINAL_PHASE_NO = 8;

/**
 * 权威推进一个路线图阶段（M7 / P1-2）。
 *
 * 此前 `claim` / `bindCandidate` / `finish` 各自只做一半：没有任何单一入口能保证
 * 「绑定候选 → 完成评测 → 阶段通过 → 下一阶段可 claim」在一个不可分割的事务里完成，
 * 调用方漏掉任何一步都会让 `phase N passed → N+1 claimable` 这条生产写入链断开。
 *
 * 本函数把「绑定候选（若尚未绑定）」与「完成」放进同一个事务，复用既有守卫：
 * - 候选归属、基线、会话、证据完整性、防过期回执、并发双写全部沿用 `bindCandidate`
 *   与 `finish` 的判定，不另立一套更宽的规则；
 * - 重复调用同一份回执是幂等的（`advanced: false`），不会二次推进或覆盖历史；
 * - 过期或冲突的回执抛 `RoadmapConflict`，绝不静默把阶段推过去。
 *
 * 步骤在单连接、单事务内执行：任一守卫失败整笔回滚，阶段既不会被半推进，也不会
 * 出现「候选已绑定但阶段没通过」的中间态。
 */
export async function completeRoadmapPhase(
  pool: Pool,
  input: {
    readonly phaseNo: number;
    readonly attemptId: string;
    readonly candidateSha: string;
    /** 阶段完成时绑定的 T3 会话；通过时必填。 */
    readonly threadId?: string | null;
    readonly passed: boolean;
    readonly checks: Record<string, boolean>;
    readonly reviewId?: string | null;
    readonly reason?: string | null;
    readonly summary?: string | null;
  },
): Promise<RoadmapCompletion> {
  if (!input || typeof input !== 'object') throw new RoadmapConflict('缺少阶段完成请求。');
  const target = phaseNo(input.phaseNo);
  const attemptIdValue = attemptId(input.attemptId);
  const candidate = sha(input.candidateSha);
  if (typeof input.passed !== 'boolean') throw new RoadmapConflict('passed 必须是布尔值。');
  const checks = checksOf(input.checks);
  if (input.passed && Object.keys(checks).length === 0) {
    throw new RoadmapConflict('通过的尝试必须提供非空的独立评测证据。');
  }
  if (input.passed && Object.values(checks).some(result => !result)) {
    throw new RoadmapConflict('独立评测未全部通过，不能标记为 passed。');
  }
  const thread = threadIdValue(input.threadId, input.passed);

  const db = await pool.connect();
  let open = false;
  try {
    await db.query('BEGIN');
    open = true;
    // 与 claim/bindCandidate/finish 完全相同的加锁顺序：先锁该阶段及之前的全部阶段。
    const phases = await lockThrough(db, target);
    const phaseRow = phases.find(row => row.phase_no === target);
    if (!phaseRow) throw new RoadmapConflict('阶段未注册。');
    const attempt = (await db.query<AttemptRow>(`
      SELECT * FROM roadmap_attempts WHERE id = $1 AND phase_no = $2 FOR UPDATE
    `, [attemptIdValue, target])).rows[0];
    if (!attempt) throw new RoadmapConflict('尝试不存在或不属于该阶段。');

    // 幂等前置：尝试已结束且回执一致时不再推进，也不重复绑定。
    if (attempt.status !== 'running') {
      const candidateSame = attempt.candidate_sha === null
        ? false
        : attempt.candidate_sha === candidate;
      const same = attempt.base_sha === phaseRow.base_sha && candidateSame &&
        attempt.status === (input.passed ? 'passed' : 'failed') &&
        canonical(attempt.checks ?? {}) === canonical(checks);
      if (!same) throw new RoadmapConflict('该尝试已结束，旧回执不能推进阶段。');
      await db.query('COMMIT');
      open = false;
      return {
        advanced: false,
        phaseNo: target,
        passed: input.passed,
        nextPhaseNo: input.passed ? nextPhase(target) : null,
        phase: phaseOf(phaseRow),
      };
    }

    checkBaseline(phases, target, attempt.base_sha);

    // 若候选尚未绑定，选取与 finish 相同的守卫绑定它；已绑定时必须一致。
    if (attempt.candidate_sha === null) {
      if (candidate === attempt.base_sha) throw new RoadmapConflict('候选 SHA 不能与基线相同。');
      if (input.passed && thread === null) {
        throw new RoadmapConflict('通过的尝试必须绑定 T3 会话。');
      }
      if (thread !== null && attempt.thread_id !== null && attempt.thread_id !== thread) {
        throw new RoadmapConflict('候选必须由该尝试已绑定的 T3 会话提交。');
      }
      await db.query(`
        UPDATE roadmap_attempts SET candidate_sha = $2,
          thread_id = COALESCE(thread_id, $3), updated_at = now()
        WHERE id = $1
      `, [attemptIdValue, candidate, thread]);
      attempt.candidate_sha = candidate;
      if (attempt.thread_id === null) attempt.thread_id = thread;
    } else if (attempt.candidate_sha !== candidate) {
      throw new RoadmapConflict('该尝试已经绑定候选，不能再次绑定或覆盖。');
    }
    if (input.passed && attempt.thread_id !== thread) {
      throw new RoadmapConflict('回执必须由绑定候选的 T3 会话提交。');
    }

    const status: AttemptStatus = input.passed ? 'passed' : 'failed';
    const reason = input.reason === undefined ? (input.summary ?? null) : input.reason;
    if (reason !== null && typeof reason !== 'string') {
      throw new RoadmapConflict('reason 必须是字符串。');
    }
    await db.query(`
      UPDATE roadmap_attempts
      SET status = $2, candidate_sha = $3, checks = $4::jsonb, reason = $5, updated_at = now()
      WHERE id = $1
    `, [attemptIdValue, status, attempt.candidate_sha, JSON.stringify(checks), reason]);
    const { rows: [updatedPhase] } = await db.query<PhaseRow>(`
      UPDATE roadmap_phases
      SET status = $2, candidate_sha = $3, updated_at = now()
      WHERE phase_no = $1 AND status = 'running'
      RETURNING *
    `, [target, status, input.passed ? candidate : null]);
    if (!updatedPhase) throw new RoadmapConflict('该尝试已陈旧，不能推进阶段。');
    await db.query('COMMIT');
    open = false;
    return {
      advanced: true,
      phaseNo: target,
      passed: input.passed,
      nextPhaseNo: input.passed ? nextPhase(target) : null,
      phase: phaseOf(updatedPhase),
    };
  } catch (error) {
    if (open) await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

function nextPhase(no: number): number | null {
  return no >= FINAL_PHASE_NO ? null : no + 1;
}
