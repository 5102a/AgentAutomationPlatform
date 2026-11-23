import type { FastifyInstance, FastifyReply } from 'fastify';
import { Type } from 'typebox';
import type {
  AutoReleaseAuditList, AutoReleaseEvaluationView, AutoReleaseFreezeState,
  AutoReleasePolicyList, AutoReleasePolicyView, TaskStatus, UpsertAutoReleasePolicy,
} from '@aap/sdk';
import { uuid } from '../../contracts.ts';
import {
  AutoPolicyError, isIrreversibleSideEffect, type AutoReleasePolicy, type PgAutoPolicy,
} from '../../postgres/auto-policy.ts';
import { artifactExtension, artifactFile, fileSha256 } from '../../artifacts.ts';
import { TaskConflict } from '../../postgres/tasks.ts';
import { stepsVerified } from './tasks.ts';
import { denyOps, noStore, prefix, type ApiContext } from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A / RSI P0-5：分级自动放行策略面 + 高危运维写入口的独立凭据。
//
// 本模块的**四条写路由**是平台里「一次点击改变生产放行行为」的全部：
//   - PUT  /auto-policies/:workflow   逐行改策略（可把某工作流设为自动放行）
//   - POST /auto-policies/freeze      一键全局熔断
//   - POST /auto-policies/unfreeze    撤销全局熔断
//   - POST /tasks/:id/auto-release    对一个 review 任务执行自动交付
// 因此它们统一经过 `denyOps`（见 `auth.ts`）。**只读**的策略列表与审计回读不设门槛：
// 运维排查时最需要能读，而读不改变任何放行结论。
// ---------------------------------------------------------------------------

/** 路径与查询参数都必须是「非空白且不含 NUL / 控制字符」的文本。 */
const SAFE_TEXT = '^[^\\u0000-\\u001f\\u007f\\s](?:[^\\u0000-\\u001f\\u007f]*[^\\u0000-\\u001f\\u007f\\s])?$';
const safeText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: SAFE_TEXT });
const idParams = Type.Object({ id: uuid });
const autoPolicyWorkflowParams = Type.Object({ workflow: safeText(200) });

// 数字范围与 `src/postgres/auto-policy.ts` 的 integer(...) 约束保持一致，
// 让非法入参在 HTTP 边界就被拒收，而不是等仓储层抛 AutoPolicyError。
// PUT 是全量替换：`enabled` 必须显式给出。仓储层对缺省值按 false 处理，若这里允许
// 省略，一次「只改阈值」的编辑会静默停用既有自动放行策略，调用方很难察觉。
const autoPolicyBody = Type.Object({
  enabled: Type.Boolean(),
  minConsecutivePasses: Type.Integer({ minimum: 1, maximum: 100 }),
  maxCostMinor: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  requireCleanVerification: Type.Optional(Type.Boolean()),
  emergencyFreeze: Type.Optional(Type.Boolean()),
  updatedBy: safeText(200),
}, { additionalProperties: false });
const autoPolicyFreezeBody = Type.Object({
  updatedBy: safeText(200),
  reason: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
}, { additionalProperties: false });
const autoPolicyUnfreezeBody = Type.Object({
  updatedBy: safeText(200),
}, { additionalProperties: false });
const autoPolicyAuditQuery = Type.Object({
  taskId: Type.Optional(safeText(200)),
  limit: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,3}$' })),
}, { additionalProperties: false });

const AUTO_POLICY_AUDIT_MAX_LIMIT = 1000;

export function autoPolicyStatusOf(message: string): 400 | 409 {
  return /永久豁免自动放行|全局一键熔断生效中/.test(message) ? 409 : 400;
}

/**
 * `POST /tasks/:id/auto-release` 的入口级独立复核：只看工作流与审批证据。
 *
 * 仓储层已覆盖不可逆红线、熔断与限次；这里再判一次是因为红线不能只靠一层——
 * 入口级复核命中时**只评估不交付**，且自报「有外部副作用」只能加严、绝不能放宽。
 */
function entryBlockedBy(
  taskWorkflow: string,
  approvalKinds: readonly string[],
): boolean {
  return isIrreversibleSideEffect({
    workflow: taskWorkflow,
    ...(approvalKinds.includes('external_action') ? { approvalKind: 'external_action' } : {}),
    actions: [...approvalKinds],
  });
}

export function registerAutoPolicyRoutes(app: FastifyInstance, context: ApiContext): void {
  const { tasks, approvals, autoPolicy, options } = context;

  const requirePolicies = (reply: FastifyReply): PgAutoPolicy | null => {
    if (!autoPolicy) {
      void reply.code(503).send({ message: '当前服务未装配自动放行策略仓储。' });
      return null;
    }
    return autoPolicy;
  };

  app.get(`${prefix}/auto-policies`, async (_, reply) => {
    const policies = requirePolicies(reply);
    if (!policies) return reply;
    const [control, items] = await Promise.all([policies.readControl(), policies.listPolicies()]);
    const view: AutoReleasePolicyList = { globalFreeze: control.globalFreeze, policies: items };
    return noStore(reply).send(view);
  });

  app.put<{ Params: { workflow: string }; Body: UpsertAutoReleasePolicy }>(
    `${prefix}/auto-policies/:workflow`,
    { schema: { params: autoPolicyWorkflowParams, body: autoPolicyBody } },
    async (request, reply) => {
      // 凭据门禁先于任何读写：拒绝时绝不查库、绝不改变任何策略行。
      if (denyOps(request, reply, context.opsGuard)) return reply;
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const workflow = request.params.workflow.trim();
      // 代码级硬红线先于写库：不可逆工作流永远不能出现 enabled: true 的策略行。
      // 仓储层同样会拒绝，这里提前给出 409，避免把“写进去了再报错”暴露给调用方。
      if (request.body.enabled === true && isIrreversibleSideEffect({ workflow })) {
        throw new AutoPolicyError(
          `工作流 ${workflow} 涉及不可逆外部副作用，永久豁免自动放行，不能设为 enabled: true。`,
        );
      }
      const policy: AutoReleasePolicy = await policies.upsertPolicy({
        workflow,
        enabled: request.body.enabled,
        minConsecutivePasses: request.body.minConsecutivePasses,
        maxCostMinor: request.body.maxCostMinor,
        ...(request.body.requireCleanVerification === undefined
          ? {} : { requireCleanVerification: request.body.requireCleanVerification }),
        ...(request.body.emergencyFreeze === undefined
          ? {} : { emergencyFreeze: request.body.emergencyFreeze }),
        updatedBy: request.body.updatedBy.trim(),
      });
      const view: AutoReleasePolicyView = { ...policy };
      return noStore(reply).send(view);
    },
  );

  app.post<{ Body: { updatedBy: string; reason?: string | null } }>(
    `${prefix}/auto-policies/freeze`,
    { schema: { body: autoPolicyFreezeBody } },
    async (request, reply) => {
      if (denyOps(request, reply, context.opsGuard)) return reply;
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const outcome = await policies.freezeAll(request.body.updatedBy.trim(), request.body.reason ?? null);
      const view: AutoReleaseFreezeState = {
        globalFreeze: outcome.control.globalFreeze,
        updatedCount: outcome.affectedPolicies,
      };
      return noStore(reply).send(view);
    },
  );

  app.post<{ Body: { updatedBy: string } }>(
    `${prefix}/auto-policies/unfreeze`,
    { schema: { body: autoPolicyUnfreezeBody } },
    async (request, reply) => {
      if (denyOps(request, reply, context.opsGuard)) return reply;
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const outcome = await policies.unfreezeAll(request.body.updatedBy.trim());
      const view: AutoReleaseFreezeState = {
        globalFreeze: outcome.control.globalFreeze,
        updatedCount: outcome.affectedPolicies,
      };
      return noStore(reply).send(view);
    },
  );

  app.get<{ Querystring: { taskId?: string; limit?: string } }>(
    `${prefix}/auto-policies/audit`,
    { schema: { querystring: autoPolicyAuditQuery } },
    async (request, reply) => {
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
      if (limit !== undefined && limit > AUTO_POLICY_AUDIT_MAX_LIMIT) {
        return reply.code(400).send({ message: `limit 不能超过 ${AUTO_POLICY_AUDIT_MAX_LIMIT}。` });
      }
      const entries = await policies.listAudit(request.query.taskId?.trim(), limit);
      const view: AutoReleaseAuditList = { entries };
      return noStore(reply).send(view);
    },
  );

  // -------------------------------------------------------------------------
  // ② 对处于 review 的任务触发一次受控自动放行评估。
  //
  // 关键约束：只有 `allowed === true` 才自动执行 accept；其余一律保持 review。
  // 外部副作用与生产发版在仓储层已被硬红线拦下（blocked_irreversible），这里再按
  // 工作流与审批证据做一次独立核验——红线不能只靠一层。
  // -------------------------------------------------------------------------
  app.post<{ Params: { id: string } }>(
    `${prefix}/tasks/:id/auto-release`,
    { schema: { params: idParams } },
    async (request, reply) => {
      if (denyOps(request, reply, context.opsGuard)) return reply;
      const policies = requirePolicies(reply);
      if (!policies) return reply;
      const id = request.params.id;
      const detail = await tasks.snapshot(id);
      const { workflow: taskWorkflow, status, version } = detail.task;
      if (status !== 'review') {
        return reply.code(409).send({
          message: `只有处于 review 状态的任务可以走自动放行评估，当前状态为 ${status}。`,
        });
      }
      const receipt = await tasks.artifact(id, version);
      if (!receipt) throw new TaskConflict('当前任务没有可放行的交付产物。');
      // 与人工验收入口同一套完整性门禁：产物文件必须仍在且字节一致。自动放行
      // 跳过的是点击，不是证据；文件缺失或被替换时绝不能自动交付。
      const file = await artifactFile(options.artifactDir, receipt.artifactId,
        artifactExtension(receipt.workflow));
      const actual = file ? await fileSha256(file.path).catch(() => null) : null;
      if (actual !== receipt.sha256) {
        return reply.code(409).send({ message: '交付文件缺失或已变化，不能自动放行，需重新生成并人工验收。' });
      }
      // 外部副作用的证据只看该任务版本自己的审批记录，且只认 `external_action`：
      // 它代表对外权威写、对外发布或 Webhook 投递，属于设计里的硬红线。刻意不看
      // `budget`——预算审批本身可逆，把它算成外部副作用会让本可自动放行的低风险
      // 任务永久落回人工，红线会因为误标而失去意义。
      const taskApprovals = (await approvals.listByTask(id)).filter(item => item.taskVersion === version);
      const externalApproval = taskApprovals.find(item => item.kind === 'external_action');
      const hasExternalSideEffect = externalApproval !== undefined;
      // 验收是否干净同样来自真实回执：步骤未全部完成、或存在失败步骤时，策略的
      // `requireCleanVerification` 必须能把它挡回人工审批。
      const verificationPassed = stepsVerified(detail.steps, version);

      // 入口级独立复核只作为最后一道防线：仓储层已覆盖不可逆红线、熔断与限次。
      // 命中时**不进入**自动放行事务，只做一次只读判定与审计留痕——accept 一旦提交
      // 就是不可逆的对外交付，事后补一次 reject 既撤销不了已发生的交付，也无法保证
      // 一定成功，那正是 v12 Wave 2 P1-1 指出的死分支。
      const entryBlocked = entryBlockedBy(taskWorkflow, taskApprovals.map(item => item.kind));
      const evaluation = {
        taskId: id,
        taskVersion: version,
        workflow: taskWorkflow,
        verificationPassed,
        // 入口级复核命中时以「自报不可逆」交给仓储：自报只能加严，绝不会放宽。
        hasExternalSideEffect: hasExternalSideEffect || entryBlocked,
        // 成本证据不再从事务外的另一个连接读：交给仓储在**判定所在的同一个
        // REPEATABLE READ 快照**里自取（F-10）。事务外读取时，「读策略行 →
        // 读熔断 → 读成本」三段分属不同时刻，中间提交的 `routing_decision`
        // 会让审计记录的成本与门禁实际比较的成本不是同一个数。
        costEvidence: 'from_snapshot',
        ...(externalApproval ? { approvalKind: externalApproval.kind } : {}),
      } as const;
      // 「持锁 → 评估 → 落 decide」必须是**同一条连接、同一个事务**：
      //
      // - 不同连接之间 advisory lock 互斥。若 HTTP 层先占一条池连接持会话锁，仓储
      //   再从同一池取第二条连接请求同一把事务锁，第二条会永远等一条只有第一条返回后
      //   才释放的锁——自死锁；池上限较小时（回归池 10、压测 6）还会把池等干。
      // - 评估与 accept 分成两个事务仍留窗口：`freezeAll` 在两者之间提交后，一次已经
      //   放行的 accept 依然会落地，违背“一键收紧立即生效”。
      //
      // 因此锁、熔断复核、判定、审计与 accept 全部交给仓储的同一事务完成。熔断已在
      // 锁内提交时，判定必然是 blocked_frozen 且不会调用 accept。
      const outcome = entryBlocked
        // 入口级复核命中：只评估（写审计），不提供 accept 回调，交付不可能发生。
        ? { verdict: await policies.evaluateAutoRelease(evaluation), value: null }
        : await policies.autoReleaseAtomically(evaluation,
          db => tasks.decide(id, { version, sha256: receipt.sha256, decision: 'accept' }, db));
      const verdict = outcome.verdict;

      const finalStatus: TaskStatus = outcome.value ?? status;
      const allowed = verdict.allowed;
      const view: AutoReleaseEvaluationView = {
        taskId: id,
        taskVersion: version,
        workflow: taskWorkflow,
        allowed,
        decision: verdict.decision,
        reason: verdict.reason,
        consecutivePasses: verdict.consecutivePasses,
        estimatedCostMinor: verdict.estimatedCostMinor,
        auditId: verdict.auditId,
        status: finalStatus,
      };
      return noStore(reply).send(view);
    },
  );
}
