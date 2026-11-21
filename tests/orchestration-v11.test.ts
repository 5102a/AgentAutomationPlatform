import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { localBackend, type JsonObject } from '@aap/core';
import { ApiError, createClient } from '@aap/sdk';
import { jsonlCapabilities, jsonlWorkflow } from '../src/local/workflow.ts';
import {
  acceptsLeadOrchestrateInput,
  LEAD_ORCHESTRATE_WORKFLOW_ID,
  leadOrchestrateCapabilities,
} from '../src/orchestration/lead.ts';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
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

test('编排输入在 HTTP 边界拦截超预算计划（fail-closed）', () => {
  const overBudgetInput: JsonObject = {
    projectId: 'proj-tight',
    budget: { maxCostMinor: 1, maxSteps: 1, maxDepth: 2 },
    subtasks: [
      { key: 'a', title: '子任务 A', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"a":1}'] } },
      { key: 'b', title: '子任务 B', workflow: 'local.jsonl-summary.v1', input: { lines: ['{"b":2}'] } },
    ],
  };
  assert.equal(acceptsLeadOrchestrateInput(overBudgetInput), false);
});

test('v11d 端到端：主 Agent 编排写入路由决策并经 SDK 回读 + 上游重规划精准触发受影响下游重跑', { skip }, async () => {
  const schema = `aap_v11d_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-v11d-'));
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
    const rerun = new PgRerun(pool, tasks);
    app = await createApi(tasks, null, { port, artifactDir, uiDir, contexts, approvals, rerun });
    const client = createClient({
      baseUrl: `http://${authority}`,
      fetch: injectFetch(app, authority),
    });
    const capabilities = new Map([
      ...jsonlCapabilities(artifactDir),
      ...leadOrchestrateCapabilities({ tasks, contexts, approvals, rerun, artifactDir }),
    ]);
    const backend = localBackend(capabilities);

    // 1. 派发带预算包络的树状编排任务并运行至 review
    const leadId = randomUUID();
    const projectId = 'proj-v11-routing';
    await client.createTask({
      workflow: LEAD_ORCHESTRATE_WORKFLOW_ID,
      title: '动态路由与关联键验证',
      input: {
        projectId,
        maxDepth: 2,
        budget: { maxCostMinor: 300, maxSteps: 6, maxDepth: 2 },
        subtasks: [
          {
            key: 'ingest',
            title: '采集 JSONL',
            workflow: 'local.jsonl-summary.v1',
            input: { lines: ['{"k":1}', '{"k":2}'] },
          },
          {
            key: 'merge',
            title: '聚合指标',
            workflow: 'local.jsonl-summary.v1',
            input: { lines: ['{"m":10}'] },
            needs: ['ingest'],
            requiredDepth: 2,
          },
        ],
      },
    }, leadId);

    for (let i = 0; i < 10; i += 1) {
      const snap = await client.getTask(leadId);
      if (snap.task.status === 'review') break;
      const claim = await tasks.claim(4000);
      assert.ok(claim);
      const output = await backend.execute(claim, AbortSignal.timeout(5000));
      assert.equal(await tasks.finish(claim, { output }), true);
    }

    // 2. 通过 SDK getRoutingDecision 回读确定性路由决策与 rootTaskId 关联键
    const routing = await client.getRoutingDecision(leadId, projectId);
    assert.equal(routing.rootTaskId, leadId);
    assert.equal(routing.taskId, leadId);
    assert.equal(routing.projectId, projectId);
    assert.equal(routing.profile, 'balanced');
    assert.equal(routing.rule, 'budget-fit');
    assert.match(routing.decisionDigest, /^[a-f0-9]{64}$/);
    const ingestRoute = routing.subtasks.find(s => s.key === 'ingest');
    const mergeRoute = routing.subtasks.find(s => s.key === 'merge');
    assert.equal(ingestRoute?.profile, 'economy');
    assert.equal(mergeRoute?.profile, 'balanced');
    assert.ok(mergeRoute?.rejected.some(r => r.profile === 'economy' && r.reason === 'depth_insufficient:1<2'));

    // 未记录路由决策的普通任务查询 routing 返回 404
    const tree = await client.getTaskTree(leadId);
    const ingestNode = tree.children.find(c => c.task.title === '采集 JSONL')!;
    const mergeNode = tree.children.find(c => c.task.title === '聚合指标')!;
    await assert.rejects(
      client.getRoutingDecision(ingestNode.task.id, projectId),
      (err: unknown) => err instanceof ApiError && err.status === 404,
    );

    // 3. 另建一个无关独立任务 D，验证上游重规划 + POST /rerun 仅重跑受影响下游
    const unrelatedId = randomUUID();
    await tasks.submit(unrelatedId, { title: '无关任务 D', input: { lines: ['{"d":1}'] } }, jsonlWorkflow());

    // 先查 ingest v1 的重跑计划：只应包含绑定了 ingest v1 的 mergeNode
    const planBefore = await client.getRerunPlan(ingestNode.task.id, 1);
    assert.equal(planBefore.taskId, ingestNode.task.id);
    assert.equal(planBefore.fromVersion, 1);
    assert.deepEqual(planBefore.items.map(i => i.taskId), [mergeNode.task.id]);

    // 将 ingest 从 v1 重规划为 v2
    const replanned = await client.replanTask(ingestNode.task.id, {
      version: 1,
      input: { lines: ['{"k":100}', '{"k":200}'] },
    });
    assert.equal(replanned.version, 2);

    // 触发精准重跑：mergeNode 升至 v2 且改绑 ingest v2；unrelatedId 保持 v1
    const outcome = await client.triggerRerun(ingestNode.task.id, 1);
    assert.equal(outcome.rerun.length, 1);
    assert.equal(outcome.rerun[0].taskId, mergeNode.task.id);
    assert.equal(outcome.rerun[0].toVersion, 2);
    assert.equal((await client.getTask(mergeNode.task.id)).task.version, 2);
    assert.deepEqual(await tasks.dependencies(mergeNode.task.id, 2), [{ taskId: ingestNode.task.id, version: 2 }]);
    assert.equal((await client.getTask(unrelatedId)).task.version, 1, '未受影响任务版本号必须不变');

    // 再次对同一 (ingest, v1) 触发重跑保持幂等（零新增版本）
    const idempotent = await client.triggerRerun(ingestNode.task.id, 1);
    assert.deepEqual(idempotent.rerun, []);
    assert.equal((await client.getTask(mergeNode.task.id)).task.version, 2);
  } finally {
    if (app) await app.close();
    await pool.end();
    await rm(tempRoot, { recursive: true, force: true });
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
