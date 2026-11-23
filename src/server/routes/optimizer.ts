import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { Type } from 'typebox';
import type {
  OptimizerAllocationView, OptimizerProposalAuditView, OptimizerProposalStoredView,
  OptimizerProposalViolationView, OptimizerTrackEpochView, OptimizerTrackSnapshotView,
  OptimizerTracksView, OptimizerScheduleRoundView,
} from '@aap/sdk';
import {
  approveOptimizerProposal, auditOptimizerProposal, listOptimizerProposals,
  planNextTrackAllocation, readMultiTrackSnapshot, recordOptimizerProposal,
  type ScheduleRoundProjection, type TrackAllocationInput,
} from '../../rsi/optimizer-policy.ts';
import { DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES } from '../../rsi/policy.ts';
import { denyOps, noStore, prefix, type ApiContext } from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A ④：多轨优化器的只读观测、无副作用提案审计，以及 Wave 1B 产出的
// 治理路由（提案落库 / 列表 / 人工批准）。
//
// 两条硬边界：
// 1. **只读投影**在 `REPEATABLE READ READ ONLY` 事务里跑（由数据库强制只读），
//    本层不再另加锁；调度计划是纯函数，同输入同 `digest`。
// 2. **审计入口无副作用**：它只把裁决 JSON 返回给调用方（不落库、不改文件）。
//    落库与批准是**另外两条**路由，且批准受高危凭据守卫——审计通过不等于批准，
//    批准只能由人显式完成（`approveOptimizerProposal` 的硬前置）。
// ---------------------------------------------------------------------------

/**
 * 提案审计的请求体：整体按 `object` 接收，字段级红线由 `auditOptimizerProposal`
 * 判定。这样「字段缺失 / 类型不符 / 夹带未声明字段」都能拿到可落库的裁决
 * （`invalid_proposal` + 具体字段），而不是被边界 400 掉、丢掉命中的 TCB 红线。
 */
const optimizerProposalBody = Type.Object({}, { additionalProperties: true });
const optimizerProposalApproveBody = Type.Object({
  approver: Type.String({ minLength: 1, maxLength: 200 }),
}, { additionalProperties: false });
const optimizerProposalsQuery = Type.Object({
  limit: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,2}$' })),
}, { additionalProperties: false });
/** 与 `listOptimizerProposals` 接受的区间逐值一致（1..500）。 */
const OPTIMIZER_PROPOSAL_LIST_LIMIT = 500;
const OPTIMIZER_PROPOSAL_DEFAULT_LIMIT = 50;
/** 与 `optimizer-policy.ts` 的 `PROPOSAL_APPROVER_MAX` 同口径。 */
const PROPOSAL_APPROVER_MAX = 200;
/**
 * 提案 id 的路径参数：与仓储的 `requireProposalId`（1..400 非空）同口径，
 * 并额外拒绝 NUL / 控制字符——那类值落到 PostgreSQL 会是 22021 而不是入参错误。
 */
const optimizerProposalParams = Type.Object({
  id: Type.String({
    minLength: 1,
    maxLength: 400,
    pattern: '^[^\\u0000-\\u001f\\u007f\\s](?:[^\\u0000-\\u001f\\u007f]*[^\\u0000-\\u001f\\u007f\\s])?$',
  }),
});

/**
 * 仓储的非法入参是普通 `Error`（不是专用错误类），HTTP 层按文案分档会非常脆。
 * 因此本模块**在边界就做完所有格式校验**（TypeBox + 下面的显式范围判定），
 * 到达仓储的入参只可能是合法的；仓储仍然抛错时说明是真的内部故障 → 500。
 */
class OptimizerRequestError extends Error {}

function asScheduleRoundViews(
  rounds: Readonly<Record<string, ScheduleRoundProjection | null>>,
): Record<string, OptimizerScheduleRoundView | null> {
  const view: Record<string, OptimizerScheduleRoundView | null> = {};
  for (const [track, round] of Object.entries(rounds)) {
    view[track] = round === null ? null : { ...round };
  }
  return view;
}

function asStoredProposalView(proposal: {
  readonly proposalId: string;
  readonly proposalDigest: string;
  readonly kind: string;
  readonly verdict: 'accepted' | 'rejected';
  readonly requiresHumanApproval: boolean;
  readonly reasons: readonly { readonly code: string; readonly field: string; readonly detail: string }[];
  readonly approved: boolean;
  readonly approver: string | null;
  readonly approvedAt: string | null;
  readonly createdAt: string;
}): OptimizerProposalStoredView {
  return {
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    kind: proposal.kind,
    verdict: proposal.verdict,
    requiresHumanApproval: proposal.requiresHumanApproval,
    reasons: proposal.reasons.map((reason): OptimizerProposalViolationView => ({
      code: reason.code, field: reason.field, detail: reason.detail,
    })),
    approved: proposal.approved,
    approver: proposal.approver,
    approvedAt: proposal.approvedAt,
    createdAt: proposal.createdAt,
  };
}

export function registerOptimizerRoutes(app: FastifyInstance, context: ApiContext): void {
  const { optimizerPool } = context;

  const requireOptimizer = (reply: FastifyReply): Pool | null => {
    if (!optimizerPool) {
      void reply.code(503).send({ message: '当前服务未装配多轨优化器只读投影。' });
      return null;
    }
    return optimizerPool;
  };

  app.get(`${prefix}/rsi/optimizer/tracks`, async (_, reply) => {
    const pool = requireOptimizer(reply);
    if (!pool) return reply;
    const snapshot = await readMultiTrackSnapshot(pool);
    // 调度输入直接取自同一份投影：剩余配额取活跃纪元，连续拒绝与 STOP 判定
    // 都来自快照，避免「按一份数据投影、按另一份数据调度」出现两套结论。
    const allocation = planNextTrackAllocation(
      snapshot.tracks.map((track): TrackAllocationInput => ({
        track: track.track,
        remainingQuota: track.activeEpoch?.remainingEvals ?? 0,
        consecutiveRejections: track.consecutiveRejections,
      })),
      { stopAfterConsecutiveRejections: DEFAULT_STOP_AFTER_CONSECUTIVE_FAILURES },
    );
    const view: OptimizerTracksView = {
      // 固定四轨顺序由 `readMultiTrackSnapshot` 决定（`OPTIMIZER_TRACK_ORDER`），
      // HTTP 层不再排一次：多一处排序就多一份可能与调度器错位的口径。
      tracks: snapshot.tracks.map((track): OptimizerTrackSnapshotView => ({
        track: track.track,
        hasRecord: track.hasRecord,
        // Wave 1B 新增：如实区分「有真实盲测沙箱」与「只有记账」，调用方据此决定
        // 能不能声称评测胜率。缺省不给会让 uig / business 两轨看起来和 repo-aap 同权。
        evaluationSupported: track.evaluationSupported,
        activeEpoch: track.activeEpoch === null
          ? null
          : { ...track.activeEpoch } satisfies OptimizerTrackEpochView,
        epochs: track.epochs.map(epoch => ({ ...epoch } satisfies OptimizerTrackEpochView)),
        totalEvaluations: track.totalEvaluations,
        promotions: track.promotions,
        candidates: { ...track.candidates },
        consecutiveRejections: track.consecutiveRejections,
        stopped: track.stopped,
        stopAfterConsecutiveRejections: track.stopAfterConsecutiveRejections,
      })),
      // 每轨已落库的调度轮次（Wave 1B 的持久轮转状态）；缺表时全为 null，绝不推算。
      // 这是 `planNextTrackAllocation` 计算 `lastScheduledRound` / `roundsSinceScheduled`
      // 的同一份来源，因此它与 `allocation.trackStates` 必然自洽。
      scheduleRounds: asScheduleRoundViews(snapshot.scheduleRounds),
      allocation: {
        schema: allocation.schema,
        selectedTrack: allocation.selectedTrack,
        reason: allocation.reason,
        trackStates: allocation.trackStates.map(state => ({
          ...state,
          haltReasons: [...state.haltReasons],
        })),
        stopAfterConsecutiveRejections: allocation.stopAfterConsecutiveRejections,
        round: allocation.round,
        digest: allocation.digest,
      } satisfies OptimizerAllocationView,
    };
    return noStore(reply).send(view);
  });

  // -------------------------------------------------------------------------
  // 无副作用审计：**保持既有语义不变**（不落库、不改文件、结构不合法也返回裁决）。
  // 既有测试与 UIG 依赖这一点，因此新增的落库能力放在下面独立的 POST /proposals 上。
  // -------------------------------------------------------------------------
  app.post<{ Body: Record<string, unknown> }>(`${prefix}/rsi/optimizer/audit-proposal`, {
    schema: { body: optimizerProposalBody },
  }, async (request, reply) => {
    // 只做「本机是否装配了优化器能力」的门禁；判定本身是纯函数，不连库。
    if (!requireOptimizer(reply)) return reply;
    const verdict = auditOptimizerProposal(request.body);
    const view: OptimizerProposalAuditView = {
      approved: verdict.approved,
      requiresHumanApproval: verdict.requiresHumanApproval,
      reasonCode: verdict.reasonCode,
      violations: verdict.violations.map(violation => ({
        code: violation.code,
        field: violation.field,
        detail: violation.detail,
      })),
    };
    return noStore(reply).send(view);
  });

  // -------------------------------------------------------------------------
  // 治理路由（Wave 1B 的落库能力接线）：列表、落库审计、人工批准。
  //
  // 三条都复用同一份 `optimizerPool`；缺表（旧库未跑 017）时仓储会 fail-closed，
  // 这里把它翻成 503 并原样带出仓储的中文说明——运维据此知道「要先跑迁移 017」。
  // -------------------------------------------------------------------------
  app.get<{ Querystring: { limit?: string } }>(`${prefix}/rsi/optimizer/proposals`, {
    schema: { querystring: optimizerProposalsQuery },
  }, async (request, reply) => {
    const pool = requireOptimizer(reply);
    if (!pool) return reply;
    const limit = request.query.limit === undefined
      ? OPTIMIZER_PROPOSAL_DEFAULT_LIMIT
      : Number(request.query.limit);
    // 边界先拒一次，绝不把越界参数交给仓储去抛普通 Error（那会变成 500）。
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > OPTIMIZER_PROPOSAL_LIST_LIMIT) {
      return reply.code(400).send({
        message: `limit 必须是 1 到 ${OPTIMIZER_PROPOSAL_LIST_LIMIT} 的整数。`,
      });
    }
    try {
      const proposals = await listOptimizerProposals(pool, limit);
      return noStore(reply).send({ proposals: proposals.map(asStoredProposalView) });
    } catch (error) {
      return governanceFailure(reply, error);
    }
  });

  /**
   * 落库一份元提案的审计结果。
   *
   * 与 `POST /audit-proposal` 的区别是**有副作用**：它会写 `optimizer_proposals`。
   * 但它**不会**执行任何提案——落库只是把「审计说了什么」钉进不可覆盖的历史
   * （同一 `proposalId` 带不同载荷再登记会直接失败）。因此它不需要高危凭据；
   * 真正改变行为的是下面的人工批准。
   */
  app.post<{ Body: Record<string, unknown> }>(`${prefix}/rsi/optimizer/proposals`, {
    schema: { body: optimizerProposalBody },
  }, async (request, reply) => {
    const pool = requireOptimizer(reply);
    if (!pool) return reply;
    const verdict = auditOptimizerProposal(request.body);
    try {
      const stored = await recordOptimizerProposal(pool, request.body, verdict);
      return reply.code(201).header('cache-control', 'no-store').send(asStoredProposalView(stored));
    } catch (error) {
      return governanceFailure(reply, error);
    }
  });

  /**
   * 人工批准一份元提案。**受高危凭据守卫**（`denyOps`）：批准之后这份提案就拿到了
   * 「可执行」资格，那是自迭代链里唯一需要人签字的地方，不能只靠能连上本机。
   */
  app.post<{ Params: { id: string }; Body: { approver: string } }>(
    `${prefix}/rsi/optimizer/proposals/:id/approve`,
    { schema: { params: optimizerProposalParams, body: optimizerProposalApproveBody } },
    async (request, reply) => {
      if (denyOps(request, reply, context.opsGuard)) return reply;
      const pool = requireOptimizer(reply);
      if (!pool) return reply;
      const approver = request.body.approver.trim();
      if (approver === '' || approver.length > PROPOSAL_APPROVER_MAX) {
        return reply.code(400).send({
          message: `审批人必须是长度 1 到 ${PROPOSAL_APPROVER_MAX} 的非空字符串。`,
        });
      }
      try {
        const approved = await approveOptimizerProposal(pool, request.params.id, approver);
        return noStore(reply).send(asStoredProposalView(approved));
      } catch (error) {
        return governanceFailure(reply, error);
      }
    },
  );
}

/**
 * 治理路由的失败分档。
 *
 * 仓储在这三条路径上只抛普通 `Error`，文案分三类：
 *  - 「不存在」「不能通过人工批准翻案」「无需人工审批」「不能由他人覆盖」→ 409
 *    （请求本身合法，是当前提案状态不允许这次批准）；
 *  - 「请先应用迁移 017」「治理表 ... 不存在」→ 503（本机配置缺失，不是调用方的错）；
 *  - 「已以不同载荷登记」「审计历史不可覆盖」→ 409（幂等键冲突，与业务键冲突同档）；
 *  - 其余 → 500，交给全局处理器（真正的内部故障不在这里伪装成 4xx）。
 */
function governanceFailure(reply: FastifyReply, error: unknown): FastifyReply {
  const message = error instanceof Error ? error.message : String(error);
  if (/请先应用迁移|治理表 .* 不存在|无法登记元提案|无法批准元提案/.test(message)) {
    return reply.code(503).send({ message });
  }
  if (/不存在，不能批准|不能通过人工批准翻案|无需人工审批|不能由他人覆盖|已以不同载荷登记/.test(message)) {
    return reply.code(409).send({ message });
  }
  if (error instanceof OptimizerRequestError) {
    return reply.code(400).send({ message });
  }
  throw error;
}
