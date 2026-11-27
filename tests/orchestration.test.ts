import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { localBackend, type JsonObject } from '@aap/core';
import { ApiError, createClient } from '@aap/sdk';
import { artifactExtension } from '../src/artifacts.ts';
import { jsonlCapabilities } from '../src/local/workflow.ts';
import { LLM_BRIEF_WORKFLOW_ID } from '../src/local/llm-workflow.ts';
import {
  acceptsLeadOrchestrateInput,
  advanceLeadApprovalStep,
  APPROVAL_PENDING_PREFIX,
  LEAD_ORCHESTRATE_WORKFLOW_ID,
  LeadApprovalPendingError,
  leadOrchestrateCapabilities,
  leadOrchestrateWorkflow,
  parseLeadOrchestrateInput,
} from '../src/orchestration/lead.ts';
import { ApprovalConflict, PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { createApi } from '../src/server/http.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

function injectFetch(app: Awaited<ReturnType<typeof createApi>>, authority: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = { host: authority };
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        headers[key] = value;
      }
    }
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
      url: parsed.pathname + parsed.search,
      headers,
      ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
    });
    const replyHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) replyHeaders.append(key, item);
      } else {
        replyHeaders.set(key, String(value));
      }
    }
    return new Response(response.body, {
      status: response.statusCode,
      headers: replyHeaders,
    });
  }) as typeof fetch;
}

test('树状编排输入校验拒绝循环依赖、重复键、超量与非法子任务，产物扩展名映射准确', () => {
  const validInput: JsonObject = {
    projectId: 'proj-unit',
    requireApproval: true,
    maxDepth: 2,
    subtasks: [
      {
        key: 'step-a',
        title: '提取指标',
        workflow: 'local.jsonl-summary.v1',
        input: { lines: ['{"metric":1}'] },
      },
      {
        key: 'step-b',
        title: '汇总指标',
        workflow: 'local.jsonl-summary.v1',
        input: { lines: ['{"total":1}'] },
        needs: ['step-a'],
      },
    ],
  };
  assert.equal(acceptsLeadOrchestrateInput(validInput), true);
  const parsed = parseLeadOrchestrateInput(validInput);
  assert.deepEqual(parsed.ordered.map(item => item.key), ['step-a', 'step-b']);
  assert.equal(parsed.maxDepth, 2);

  // 环依赖必须拒绝
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-unit',
    subtasks: [
      { key: 'a', title: 'A', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"a":1}'] }, needs: ['b'] },
      { key: 'b', title: 'B', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"b":1}'] }, needs: ['a'] },
    ],
  }), false);

  // 重复子任务 key 必须拒绝
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-unit',
    subtasks: [
      { key: 'dup', title: 'A', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"a":1}'] } },
      { key: 'dup', title: 'B', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"b":1}'] } },
    ],
  }), false);

  // 超过 5 个子任务或非法子任务输入必须拒绝
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-unit',
    subtasks: Array.from({ length: 6 }, (_, index) => ({
      key: `k${index}`,
      title: `任务 ${index}`,
      workflow: 'local.jsonl-summary.v1',
      input: { lines: ['{"ok":true}'] },
    })),
  }), false);
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-unit',
    subtasks: [
      { key: 'bad', title: '非法 JSONL', workflow: 'local.jsonl-summary.v1', input: { lines: ['[1,2,3]'] } },
    ],
  }), false);

  // 产物扩展名：ACP 短片保持 .mp4，其余工作流统一 .json
  assert.equal(artifactExtension('mv.excerpt.v1'), 'mp4');
  assert.equal(artifactExtension('local.jsonl-summary.v1'), 'json');
  assert.equal(artifactExtension(LLM_BRIEF_WORKFLOW_ID), 'json');
  assert.equal(artifactExtension(LEAD_ORCHESTRATE_WORKFLOW_ID), 'json');
  assert.deepEqual(
    leadOrchestrateWorkflow().steps.map(step => step.key),
    ['decompose', 'delegate', 'verify'],
  );
});

test('树状主 Agent 编排端到端：工作流发现、人工审批阻断与批准续跑、任务树与共享上下文权限隔离', { skip }, async () => {
  const schema = `aap_orch_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-orch-'));
  const artifactDir = join(tempRoot, 'artifacts');
  const uiDir = join(tempRoot, 'ui');
  await Promise.all([
    mkdir(artifactDir, { recursive: true }),
    mkdir(uiDir, { recursive: true }),
  ]);
  const port = 8786;
  const authority = `127.0.0.1:${port}`;
  let app: Awaited<ReturnType<typeof createApi>> | null = null;

  try {
    await migrate(pool);
    const tasks = new PgTasks(pool);
    const contexts = new PgSharedContext(pool);
    const approvals = new PgApprovals(pool);
    app = await createApi(tasks, null, { port, artifactDir, uiDir, contexts, approvals, enableLlmBrief: true });
    const client = createClient({
      baseUrl: `http://${authority}`,
      fetch: injectFetch(app, authority),
    });
    const capabilities = new Map([
      ...jsonlCapabilities(artifactDir),
      ...leadOrchestrateCapabilities({ tasks, contexts, approvals, artifactDir }),
    ]);
    const backend = localBackend(capabilities);

    // 1. listWorkflows() 包含 agent.lead-orchestrate.v1 与 local.llm-brief.v1
    const workflows = await client.listWorkflows();
    const workflowIds = workflows.map(item => item.id);
    assert.ok(workflowIds.includes(LEAD_ORCHESTRATE_WORKFLOW_ID), `缺少 ${LEAD_ORCHESTRATE_WORKFLOW_ID}`);
    assert.ok(workflowIds.includes(LLM_BRIEF_WORKFLOW_ID), `缺少 ${LLM_BRIEF_WORKFLOW_ID}`);
    assert.ok(workflowIds.includes('local.jsonl-summary.v1'));

    // 2. 派发带 goal 与 requireApproval: true 的复合树状任务
    const leadId = randomUUID();
    const projectId = 'proj-alpha';
    const leadInput: JsonObject = {
      projectId,
      requireApproval: true,
      approvalTitle: '批准拆解并委派 2 个汇总子任务',
      approvalReason: '验证阻塞式人工审批门禁与树状子任务委派',
      maxDepth: 2,
      subtasks: [
        {
          key: 'aggregate',
          title: '下游聚合统计',
          workflow: 'local.jsonl-summary.v1',
          input: { lines: ['{"stage":"aggregate","ok":true}'] },
          needs: ['extract'],
        },
        {
          key: 'extract',
          title: '上游原始提取',
          workflow: 'local.jsonl-summary.v1',
          input: { lines: ['{"stage":"extract","count":2}', '{"stage":"extract","count":3}'] },
        },
      ],
    };

    const created = await client.createTask({
      workflow: LEAD_ORCHESTRATE_WORKFLOW_ID,
      title: '主 Agent 树状编排演示',
      input: leadInput,
      goal: {
        objective: '按依赖拆解并委派两个分析子任务，经人工审批后完成交付',
        acceptance: ['未批准绝不委派子任务', '批准后按拓扑序委派并绑定依赖', '交付回执具备可校验 SHA-256'],
        constraints: ['审批前禁止产生任何子任务'],
      },
    }, leadId);
    assert.equal(created.id, leadId);

    // 执行 decompose：写入共享上下文 orchestration_plan
    const decomposeClaim = await tasks.claim(4000);
    assert.ok(decomposeClaim);
    assert.equal(decomposeClaim.taskId, leadId);
    assert.equal(decomposeClaim.key, 'decompose');
    const decomposeOutput = await backend.execute(decomposeClaim, AbortSignal.timeout(5000));
    assert.equal(await tasks.finish(decomposeClaim, { output: decomposeOutput }), true);

    const leadContextsAfterDecompose = await client.listTaskContexts(leadId, projectId);
    const planContext = leadContextsAfterDecompose.find(item => item.key === 'orchestration_plan');
    assert.ok(planContext, 'decompose 必须将 orchestration_plan 写入共享上下文');
    assert.equal(planContext.visibility, 'project_shared');
    assert.equal(planContext.projectId, projectId);

    // 执行 delegate：创建 pending 审批并明确阻断，绝不委派子任务
    const blockedClaim = await tasks.claim(4000);
    assert.ok(blockedClaim);
    assert.equal(blockedClaim.taskId, leadId);
    assert.equal(blockedClaim.key, 'delegate');
    let pendingError: unknown = null;
    try {
      await backend.execute(blockedClaim, AbortSignal.timeout(5000));
    } catch (error) {
      pendingError = error;
    }
    assert.ok(pendingError instanceof LeadApprovalPendingError, '未批准时必须抛出 LeadApprovalPendingError');
    assert.ok(pendingError.message.startsWith(APPROVAL_PENDING_PREFIX));
    const approvalId = pendingError.approvalId;
    assert.equal(await tasks.finish(blockedClaim, { error: pendingError.message }), true);

    // 未批准前绝不产生任何委派子任务
    assert.deepEqual(await tasks.delegations(leadId), []);
    await assert.rejects(advanceLeadApprovalStep(tasks, approvals, leadId), ApprovalConflict);

    // getDecisionInbox() 与 listApprovals() 均返回该待审批项
    const inboxBefore = await client.getDecisionInbox();
    assert.equal(inboxBefore.pendingApprovals.length, 1);
    assert.equal(inboxBefore.pendingApprovals[0].id, approvalId);
    assert.equal(inboxBefore.pendingApprovals[0].taskId, leadId);
    assert.equal(inboxBefore.pendingApprovals[0].status, 'pending');
    assert.equal(inboxBefore.pendingApprovals[0].kind, 'direction');

    const approvalsList = await client.listApprovals();
    assert.ok(approvalsList.some(item => item.id === approvalId && item.status === 'pending'));

    // 通过 SDK decideApproval 批准该审批
    const approved = await client.decideApproval(approvalId, {
      decision: 'approved',
      decisionBy: 'human-lead',
      decisionNote: '计划与依赖关系已核对，允许委派执行',
    });
    assert.equal(approved.id, approvalId);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decisionBy, 'human-lead');

    // 批准即由服务端自动推进主任务进入可重入新版本，无需任何外部手工续跑
    const afterApproval = await client.getTask(leadId);
    assert.equal(afterApproval.task.version, 2, '批准后主任务应自动升到 v2');
    assert.ok(
      afterApproval.task.status === 'queued' || afterApproval.task.status === 'running',
      `批准后主任务应恢复排队或运行，实际 ${afterApproval.task.status}`,
    );
    assert.ok(
      afterApproval.events.some(event => event.kind === 'task.replanned' && event.version === 2),
      '自动续跑必须留下 task.replanned 事件',
    );

    // 终态不可篡改：改判为 rejected 必须返回 409
    await assert.rejects(
      client.decideApproval(approvalId, { decision: 'rejected', decisionBy: 'human-lead' }),
      (error: unknown) => error instanceof ApiError && error.status === 409,
    );

    // 重复提交同一批准决定保持幂等：不报错，也不重复推进版本
    const replay = await client.decideApproval(approvalId, {
      decision: 'approved',
      decisionBy: 'human-lead',
      decisionNote: '计划与依赖关系已核对，允许委派执行',
    });
    assert.equal(replay.status, 'approved');
    assert.equal((await client.getTask(leadId)).task.version, 2, '重复批准不得造成版本膨胀');

    // 服务端已自动续跑，此处仅核对审批与任务的绑定关系保持不变
    const taskApprovals = await client.listApprovals();
    assert.ok(taskApprovals.some(item => item.id === approvalId && item.taskId === leadId && item.status === 'approved'));

    const runClaim = async (claim: NonNullable<Awaited<ReturnType<typeof tasks.claim>>>) => {
      const result = await backend.execute(claim, AbortSignal.timeout(5000))
        .then(output => ({ output }), error => ({ error: (error as Error).message }));
      assert.equal(await tasks.finish(claim, result), true);
    };
    const acceptedChildren: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      if ((await client.getTask(leadId)).task.status === 'review') break;
      const claim = await tasks.claim(4000);
      if (claim) {
        await runClaim(claim);
        continue;
      }
      const { pendingReviews } = await client.getDecisionInbox();
      assert.deepEqual(pendingReviews.map(item => item.title),
        [acceptedChildren.length ? '下游聚合统计' : '上游原始提取']);
      const child = await client.getTask(pendingReviews[0].id);
      assert.ok(child.delivery);
      assert.equal((await client.getTask(leadId)).delivery, null, '子任务未验收时主任务没有交付物');
      await client.decideTask(child.task.id, { decision: 'accept', version: child.task.version, sha256: child.delivery.sha256 });
      acceptedChildren.push(child.task.id);
    }
    assert.equal(acceptedChildren.length, 2);

    const leadDetail = await client.getTask(leadId);
    assert.equal(leadDetail.task.status, 'review');
    assert.equal(leadDetail.task.version, 2);
    assert.ok(leadDetail.delivery, '主任务验收后必须产出带 sha256 的交付物');
    assert.match(leadDetail.delivery.sha256, /^[a-f0-9]{64}$/);

    // 核对交付产物预览路由、Content-Type 与 SHA-256 哈希
    const preview = await app.inject({
      method: 'GET',
      url: leadDetail.delivery.previewUrl,
      headers: { host: authority },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.headers['cache-control'], 'no-store');
    assert.match(String(preview.headers['content-type']), /^application\/json/);
    const actualSha = createHash('sha256').update(preview.body, 'utf8').digest('hex');
    assert.equal(actualSha, leadDetail.delivery.sha256);
    const receipt = JSON.parse(preview.body) as {
      schema: string;
      projectId: string;
      approvalId: string | null;
      childTaskIds: string[];
      subtasks: { taskId: string; delivery: { version: number; sha256: string } }[];
    };
    assert.equal(receipt.schema, 'lead-orchestrate-receipt-v1');
    assert.equal(receipt.projectId, projectId);
    assert.equal(receipt.approvalId, approvalId);
    assert.deepEqual(receipt.childTaskIds, acceptedChildren);
    for (const item of receipt.subtasks) {
      const child = await client.getTask(item.taskId);
      assert.equal(child.task.status, 'delivered');
      assert.equal(item.delivery.version, child.task.version);
      assert.equal(item.delivery.sha256, child.delivery?.sha256);
    }

    // 收件箱中待审批已清空，待验收列表包含主任务
    const inboxAfter = await client.getDecisionInbox();
    assert.equal(inboxAfter.pendingApprovals.length, 0);
    assert.ok(inboxAfter.pendingReviews.some(item => item.id === leadId));

    // 交接摘要已写入共享上下文
    const leadContextsAfterVerify = await client.listTaskContexts(leadId, projectId);
    assert.ok(leadContextsAfterVerify.some(item => item.key === 'handoff_summary'));

    // 旧运行时可能在普通子任务仍为 review 时已经生成父回执。
    const unfinishedChild = await client.getTask(acceptedChildren[1]);
    assert.ok(unfinishedChild.delivery);
    await pool.query("UPDATE tasks SET status='review' WHERE id=$1", [unfinishedChild.task.id]);
    await assert.rejects(client.decideTask(leadId, { decision: 'accept', version: 2, sha256: actualSha }),
      (error: unknown) => error instanceof ApiError && error.status === 409 && /尚未交付/.test(error.message));
    await client.decideTask(unfinishedChild.task.id, { decision: 'accept', version: unfinishedChild.task.version,
      sha256: unfinishedChild.delivery.sha256 });
    await client.decideTask(leadId, { decision: 'accept', version: 2, sha256: actualSha });
    assert.equal((await client.getTask(leadId)).task.status, 'delivered');

    // 3. getTaskTree() 准确返回主任务、全部委派子任务与依赖关系
    const tree = await client.getTaskTree(leadId);
    assert.equal(tree.task.id, leadId);
    assert.equal(tree.root.task.id, leadId);
    assert.equal(tree.children.length, 2);
    assert.equal(tree.delegations.length, 2);
    assert.equal(tree.totalTasks, 3);
    assert.equal(tree.maxDepth, 1);

    const extractNode = tree.children.find(child => child.task.title === '上游原始提取');
    const aggregateNode = tree.children.find(child => child.task.title === '下游聚合统计');
    assert.ok(extractNode && aggregateNode, '任务树应包含全部两个委派子任务');
    assert.deepEqual(extractNode.dependencies, []);
    assert.deepEqual(aggregateNode.dependencies, [{ taskId: extractNode.task.id, version: 1 }]);

    const rejectedLeadId = randomUUID();
    await client.createTask({ workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '子任务驳回',
      input: { ...leadInput, requireApproval: false } }, rejectedLeadId);
    let rejectedChild: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const claim = await tasks.claim(4000);
      if (claim) {
        await runClaim(claim);
        continue;
      }
      if (rejectedChild) break;
      const { pendingReviews } = await client.getDecisionInbox();
      assert.deepEqual(pendingReviews.map(item => item.title), ['上游原始提取']);
      const child = await client.getTask(pendingReviews[0].id);
      assert.ok(child.delivery);
      await client.decideTask(child.task.id, { decision: 'reject', version: child.task.version, sha256: child.delivery.sha256 });
      rejectedChild = child.task.id;
    }
    assert.ok(rejectedChild);
    const rejectedTree = await client.getTaskTree(rejectedLeadId);
    assert.equal(rejectedTree.task.status, 'failed');
    assert.equal(rejectedTree.children.find(child => child.task.id === rejectedChild)?.task.status, 'rejected');
    assert.equal(rejectedTree.children.find(child => child.task.id !== rejectedChild)?.task.status, 'queued');

    // 4. 共享上下文权限隔离与私有草稿拒收
    const scopedUpstreamContext = await client.writeSharedContext({
      scope: 'task',
      scopeId: extractNode.task.id,
      projectId,
      key: 'extract_findings',
      authorTaskId: extractNode.task.id,
      visibility: 'scoped',
      payload: { rows: 2, summary: '仅限自身与已绑定下游可见' },
    });
    assert.equal(scopedUpstreamContext.version, 1);

    // 下游已授权任务 aggregate 可读取同项目 project_shared 上下文以及直接上游 extract 的 scoped 上下文
    const downstreamContexts = await client.listTaskContexts(aggregateNode.task.id, projectId);
    assert.ok(downstreamContexts.some(item => item.key === 'orchestration_plan'));
    assert.ok(downstreamContexts.some(item => item.key === 'handoff_summary'));
    assert.ok(downstreamContexts.some(item => item.id === scopedUpstreamContext.id));

    // 未授权跨项目任务读取返回空，按 contextId 越权读取返回 403
    const foreignTaskId = randomUUID();
    await client.createTask({
      workflow: 'local.jsonl-summary.v1',
      title: '跨项目无关任务',
      input: { lines: ['{"other":1}'] },
    }, foreignTaskId);

    const foreignContexts = await client.listTaskContexts(foreignTaskId, 'proj-beta');
    assert.deepEqual(foreignContexts, []);

    const forbiddenByQuery = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${foreignTaskId}/contexts?projectId=proj-beta&contextId=${encodeURIComponent(scopedUpstreamContext.id)}`,
      headers: { host: authority },
    });
    assert.equal(forbiddenByQuery.statusCode, 403);

    const forbiddenByPath = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${foreignTaskId}/contexts/${encodeURIComponent(planContext.id)}?projectId=proj-beta`,
      headers: { host: authority },
    });
    assert.equal(forbiddenByPath.statusCode, 403);

    // 写入私有草稿字段（_private / scratchpad / privateDraft: true）被 400/403 拒绝
    const forbiddenPayloads: readonly JsonObject[] = [
      { _private: 'raw chain of thought' },
      { scratchpad: 'internal notes' },
      { nested: { privateDraft: true, note: 'draft' } },
    ];
    for (const forbiddenPayload of forbiddenPayloads) {
      await assert.rejects(
        client.writeSharedContext({
          scope: 'task',
          scopeId: extractNode.task.id,
          projectId,
          key: 'forbidden_draft',
          payload: forbiddenPayload,
        }),
        (error: unknown) => error instanceof ApiError && (error.status === 400 || error.status === 403),
      );
    }
  } finally {
    if (app) await app.close();
    await pool.end();
    await rm(tempRoot, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
