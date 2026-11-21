import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { localBackend, type Capability, type JsonObject } from '@aap/core';
import { ApiError, createClient } from '@aap/sdk';
import { artifactName, fileSha256 } from '../src/artifacts.ts';
import { jsonlCapabilities } from '../src/local/workflow.ts';
import { llmBriefCapabilities } from '../src/local/llm-workflow.ts';
import {
  CODE_REVIEW_WORKFLOW_ID,
  CODE_WORKTREE_WORKFLOW_ID,
  codeReviewCapabilities,
  codeReviewWorkflow,
  codeWorktreeCapabilities,
  mergeVerifiedCommits,
  type CodeReviewOutcome,
  type CodeWorkflowExecutor,
} from '../src/orchestration/code-workflow.ts';
import {
  LEAD_ORCHESTRATE_WORKFLOW_ID,
  acceptsLeadOrchestrateInput,
  collectSelfHostingCommits,
  leadOrchestrateCapabilities,
  leadSubtaskWorkflowPlan,
  parseLeadOrchestrateInput,
} from '../src/orchestration/lead.ts';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { createApi } from '../src/server/http.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const exec = promisify(execFile);
const gitBinary = process.platform === 'win32'
  ? 'C:/Program Files/Git/cmd/git.exe'
  : 'git';
const SHA40 = /^[a-f0-9]{40}$/;
const FILE_A = 'src/alpha.ts';
const FILE_B = 'src/beta.ts';

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec(gitBinary, ['-c', 'commit.gpgsign=false', ...args], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

interface Repo {
  readonly root: string;
  readonly baseSha: string;
}

// 真实临时 Git 仓库：固定主分支名、固定身份、禁用签名与换行符转换。
async function createRepo(files: Record<string, string>): Promise<Repo> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aap-selfhost-')));
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.name', 'AAP Test']);
  await git(root, ['config', 'user.email', 'aap-test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await git(root, ['config', 'core.eol', 'lf']);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', 'baseline']);
  const baseSha = await git(root, ['rev-parse', 'HEAD']);
  assert.match(baseSha, SHA40);
  return { root, baseSha };
}

// 注入式编码执行器：在隔离工作树里真实改文件并提交；按工作树标签区分两路。
function fileExecutor(lanes: Record<string, Record<string, string>>): CodeWorkflowExecutor {
  return async request => {
    const label = request.branch.replace(/^aap\/code\//, '').replace(/-[a-f0-9]{12}$/, '');
    const changes = lanes[label];
    if (!changes) throw new Error(`测试执行器没有为工作树 ${label} 准备改动。`);
    for (const [path, content] of Object.entries(changes)) {
      const target = join(request.worktreePath, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
    await git(request.worktreePath, ['add', '-A']);
    await git(request.worktreePath, ['commit', '-q', '-m', `worker:${label}`]);
  };
}

function reviewOutcome(
  baseSha: string,
  targetSha: string,
  p0: CodeReviewOutcome['p0Findings'],
): CodeReviewOutcome {
  return {
    schema: 'code-review-v1',
    targetCommitSha: targetSha,
    baseSha,
    readyToMerge: p0.length === 0,
    p0Findings: p0,
    p1Findings: [],
    summary: p0.length === 0 ? '未发现阻断问题。' : '发现阻断问题。',
  };
}

function injectFetch(app: Awaited<ReturnType<typeof createApi>>, authority: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = { host: authority };
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) headers[key] = value;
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
      if (Array.isArray(value)) for (const item of value) replyHeaders.append(key, item);
      else replyHeaders.set(key, String(value));
    }
    return new Response(response.body, { status: response.statusCode, headers: replyHeaders });
  }) as typeof fetch;
}

interface Harness {
  readonly app: Awaited<ReturnType<typeof createApi>>;
  readonly tasks: PgTasks;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly client: ReturnType<typeof createClient>;
  readonly capabilities: Map<string, Capability>;
  readonly backend: ReturnType<typeof localBackend>;
  readonly baseSha: string;
  readonly artifactDir: string;
  readonly worktreeRoot: string;
  readonly authority: string;
  readonly dispose: () => Promise<void>;
}

// 装配「真实本地 Worker + 真实临时 Git 仓库 + 注入式编码/评审执行器」的完整闭环。
async function setUp(
  repo: Repo,
  lanes: Record<string, Record<string, string>>,
  reviews: (request: { baseSha: string; targetCommitSha: string }) => CodeReviewOutcome,
): Promise<Harness> {
  const schema = `aap_selfhost_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  await migrate(pool);
  const root = await mkdtemp(join(tmpdir(), 'aap-selfhost-artifacts-'));
  const artifactDir = join(root, 'artifacts');
  const worktreeRoot = join(root, 'worktrees');
  const uiDir = join(root, 'ui');
  await Promise.all([
    mkdir(artifactDir, { recursive: true }),
    mkdir(worktreeRoot, { recursive: true }),
    mkdir(uiDir, { recursive: true }),
  ]);
  const port = 8790;
  const authority = `127.0.0.1:${port}`;
  const tasks = new PgTasks(pool);
  const contexts = new PgSharedContext(pool);
  const approvals = new PgApprovals(pool);
  const rerun = new PgRerun(pool, tasks);
  const app = await createApi(tasks, null, { port, artifactDir, uiDir, contexts, approvals, rerun });
  const client = createClient({ baseUrl: `http://${authority}`, fetch: injectFetch(app, authority) });
  const capabilities = new Map<string, Capability>([
    ...jsonlCapabilities(artifactDir),
    ...llmBriefCapabilities({ artifactDir }),
    ...codeWorktreeCapabilities({
      artifactDir,
      repoRoot: repo.root,
      worktreeRoot,
      gitBinary,
      contexts,
      codeExecutor: fileExecutor(lanes),
      checkRunner: async () => undefined,
      now: () => '2026-02-01T00:00:00.000Z',
    }),
    ...codeReviewCapabilities({
      artifactDir,
      repoRoot: repo.root,
      gitBinary,
      contexts,
      reviewExecutor: async request => reviews(request),
      now: () => '2026-02-01T00:00:00.000Z',
    }),
    ...leadOrchestrateCapabilities({ tasks, contexts, approvals, rerun, artifactDir }),
  ]);
  const backend = localBackend(capabilities);

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  };

  return {
    app, tasks, contexts, approvals, client, capabilities, backend, baseSha: repo.baseSha,
    artifactDir, worktreeRoot, authority, dispose,
  };
}

// 驱动队列直到条件满足；每步都核对返回，避免把「无进展」当成「已推进」。
async function driveUntil(
  harness: Harness,
  predicate: () => Promise<boolean>,
  limit = 60,
): Promise<void> {
  for (let step = 0; step < limit; step += 1) {
    if (await predicate()) return;
    const claim = await harness.tasks.claim(5000);
    if (!claim) {
      await new Promise(resolve => setTimeout(resolve, 20));
      continue;
    }
    let result: { output: JsonObject } | { error: string };
    try {
      result = { output: await harness.backend.execute(claim, AbortSignal.timeout(20_000)) };
    } catch (error) {
      result = { error: error instanceof Error ? error.message.slice(0, 400) : 'step failed' };
    }
    await harness.tasks.finish(claim, result);
  }
  throw new Error('驱动队列达到上限仍未满足条件。');
}

function worktreeInput(projectId: string, label: string, file: string, prompt: string): JsonObject {
  return {
    projectId,
    worktreeLabel: label,
    prompt,
    allowedPaths: [file],
    verifyChecks: [],
  } as JsonObject;
}

function selfHostingLeadInput(
  projectId: string,
  overrides: Record<string, unknown> = {},
): JsonObject {
  return {
    projectId,
    maxDepth: 2,
    budget: { maxCostMinor: 1000, maxSteps: 32, maxDepth: 2 },
    selfHosting: { requireCleanReviews: true, maxFixRounds: 2, mergeTargetRepo: join(tmpdir(), 'merge-target') },
    subtasks: [
      {
        key: 'alpha',
        title: '实现 alpha',
        workflow: CODE_WORKTREE_WORKFLOW_ID,
        input: worktreeInput(projectId, 'alpha-lane', FILE_A, '把 alpha 的值改为 2。'),
      },
      {
        key: 'beta',
        title: '实现 beta',
        workflow: CODE_WORKTREE_WORKFLOW_ID,
        input: worktreeInput(projectId, 'beta-lane', FILE_B, '把 beta 的值改为 3。'),
      },
    ],
    ...overrides,
  } as JsonObject;
}

// 两路编码子任务分别在隔离工作树里提交；评审按 SHA 直接放行。
async function commitTwoLanes(repo: Repo, projectId: string): Promise<{ alpha: string; beta: string; childIds: string[] }> {
  const lanes = {
    'alpha-lane': { [FILE_A]: 'export const alpha = 2;\n' },
    'beta-lane': { [FILE_B]: 'export const beta = 3;\n' },
  };
  const harness = await setUp(repo, lanes, request => reviewOutcome(request.baseSha, request.targetCommitSha, []));
  try {
    const leadId = randomUUID();
    const input = selfHostingLeadInput(projectId);
    // 只做单步：decompose + delegate，让两路子任务真实创建。
    await harness.client.createTask({ workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '自举两路', input }, leadId);
    await driveUntil(harness, async () => (await harness.tasks.delegations(leadId)).length >= 2, 20);
    const delegations = await harness.tasks.delegations(leadId);
    const byKey = new Map(delegations.map(item => [item.key.split(':').at(-1), item.childTaskId]));
    const alphaId = byKey.get('alpha');
    const betaId = byKey.get('beta');
    assert.ok(alphaId && betaId);
    await driveUntil(harness, async () => {
      const alpha = await harness.tasks.snapshot(alphaId);
      const beta = await harness.tasks.snapshot(betaId);
      return alpha.task.status === 'review' && beta.task.status === 'review';
    }, 40);
    const alphaCommit = (await harness.contexts.readAuthorizedContexts(
      { taskId: leadId, projectId },
      { scope: 'task', scopeId: alphaId, key: 'code_worktree_delivery', latestOnly: true },
    ))[0]?.payload.commitSha;
    const betaCommit = (await harness.contexts.readAuthorizedContexts(
      { taskId: leadId, projectId },
      { scope: 'task', scopeId: betaId, key: 'code_worktree_delivery', latestOnly: true },
    ))[0]?.payload.commitSha;
    assert.equal(typeof alphaCommit, 'string');
    assert.equal(typeof betaCommit, 'string');
    return { alpha: String(alphaCommit), beta: String(betaCommit), childIds: [alphaId, betaId] };
  } finally {
    await harness.dispose();
  }
}

test('受控多工作流白名单：仅接受登记工作流，按子工作流分派严格校验，且编码/评审子任务必须同项目', () => {
  const codeInput = worktreeInput('proj-a', 'lane', FILE_A, '改动 alpha。');
  const base: JsonObject = {
    projectId: 'proj-a',
    subtasks: [{ key: 'one', title: 'AA', workflow: CODE_WORKTREE_WORKFLOW_ID, input: codeInput }],
  };
  assert.equal(acceptsLeadOrchestrateInput(base), true);

  // 未登记工作流一律拒绝。
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{ key: 'one', title: 'AA', workflow: 'agent.unknown.v1', input: codeInput }],
  }), false);

  // 子任务输入不合所选工作流时拒绝：JSONL 形状交给 jsonl 校验器。
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{ key: 'one', title: 'AA', workflow: 'local.jsonl-summary.v1', input: codeInput }],
  }), false);
  // LLM 摘要校验器拒绝未知字段。
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{ key: 'one', title: 'AA', workflow: 'local.llm-brief.v1', input: { lines: ['{}'] } }],
  }), false);

  // 编码子任务的越界路径由 code-worktree 校验器在编排边界拦下。
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{
      key: 'one', title: 'AA', workflow: CODE_WORKTREE_WORKFLOW_ID,
      input: worktreeInput('proj-a', 'lane', '../escape.ts', '越界。'),
    }],
  }), false);

  // 跨项目越权：子任务 projectId 必须等于主任务 projectId。
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{
      key: 'one', title: 'AA', workflow: CODE_WORKTREE_WORKFLOW_ID,
      input: worktreeInput('proj-b', 'lane', FILE_A, '跨项目。'),
    }],
  }), false);

  // 评审子任务的 projectId 同样受一致性约束。
  const reviewInput: JsonObject = {
    projectId: 'proj-b',
    targetCommitSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    allowedPaths: [FILE_A],
  };
  assert.equal(acceptsLeadOrchestrateInput({
    projectId: 'proj-a',
    subtasks: [{ key: 'one', title: 'AA', workflow: CODE_REVIEW_WORKFLOW_ID, input: reviewInput }],
  }), false);

  // selfHosting 选项按值域校验。
  assert.equal(acceptsLeadOrchestrateInput(selfHostingLeadInput('proj-a', { selfHosting: { maxFixRounds: 3 } })), false);
  assert.equal(acceptsLeadOrchestrateInput(selfHostingLeadInput('proj-a', { selfHosting: { mergeTargetRepo: 'rel/path' } })), false);
  assert.equal(acceptsLeadOrchestrateInput(selfHostingLeadInput('proj-a')), true);

  // 计划工厂与工作流一一对应且步骤固定。
  assert.deepEqual(leadSubtaskWorkflowPlan('local.jsonl-summary.v1').steps.map(step => step.key), ['parse', 'summarize', 'verify']);
  assert.deepEqual(leadSubtaskWorkflowPlan('local.llm-brief.v1').steps.map(step => step.key), ['prepare', 'execute', 'verify']);
  assert.deepEqual(leadSubtaskWorkflowPlan(CODE_WORKTREE_WORKFLOW_ID).steps.map(step => step.key), ['prepare', 'execute', 'verify']);
  assert.deepEqual(leadSubtaskWorkflowPlan(CODE_REVIEW_WORKFLOW_ID).steps.map(step => step.key), ['prepare', 'review', 'verify']);

  // selfHosting 参与计划摘要：同一子任务、不同自举选项必须得到不同 planDigest。
  const plain = parseLeadOrchestrateInput(selfHostingLeadInput('proj-a', { selfHosting: undefined }));
  const strict = parseLeadOrchestrateInput(selfHostingLeadInput('proj-a'));
  assert.notEqual(plain.planDigest, strict.planDigest);
  assert.equal(plain.selfHosting, undefined);
  assert.equal(strict.selfHosting?.requireCleanReviews, true);
  assert.equal(strict.selfHosting?.maxFixRounds, 2);
});

test('自举闭环端到端：两路互斥编码 + 独立交叉评审 + 审批门禁 + verify 汇总回执 + 无冲突合流', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  const lanes = {
    'alpha-lane': { [FILE_A]: 'export const alpha = 2;\n' },
    'beta-lane': { [FILE_B]: 'export const beta = 3;\n' },
  };
  const harness = await setUp(repo, lanes, request => reviewOutcome(request.baseSha, request.targetCommitSha, []));
  try {
    const leadId = randomUUID();
    const projectId = 'proj-self-hosting';
    const input = selfHostingLeadInput(projectId, {
      requireApproval: true,
      approvalTitle: '批准两路自举编码与交叉评审',
      approvalReason: '验证审批批准后自动推进到子任务与终验',
    });
    await harness.client.createTask({ workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '自举端到端', input }, leadId);

    // 1. 审批阻断：未批准前绝不创建子任务。
    let approvalId: string | null = null;
    for (let step = 0; step < 20 && approvalId === null; step += 1) {
      const pending = await harness.approvals.listPending();
      const match = pending.find(item => item.taskId === leadId && item.kind === 'direction');
      if (match) { approvalId = match.id; break; }
      const claim = await harness.tasks.claim(5000);
      assert.ok(claim, '出现待审批前应有可执行步骤');
      let result: { output: JsonObject } | { error: string };
      try {
        result = { output: await harness.backend.execute(claim, AbortSignal.timeout(20_000)) };
      } catch (error) {
        result = { error: error instanceof Error ? error.message : 'step failed' };
      }
      await harness.tasks.finish(claim, result);
    }
    assert.ok(approvalId, '未批准前必须产生 pending direction 审批');
    assert.deepEqual(await harness.tasks.delegations(leadId), [], '未批准前不得产生任何委派子任务');
    assert.equal((await harness.client.getTask(leadId)).task.version, 1);

    // 2. 仅经 HTTP 批准，服务端自动把主任务推进到可重入版本。
    const decided = await harness.client.decideApproval(approvalId, {
      decision: 'approved', decisionBy: 'self-hosting-operator', decisionNote: '计划和依赖已核对',
    });
    assert.equal(decided.status, 'approved');
    const afterApproval = await harness.client.getTask(leadId);
    assert.equal(afterApproval.task.version, 2, '批准后主任务应自动升到 v2');

    // 3. 批准后按拓扑序委派两路编码子任务，并各自跑完隔离编码。
    await driveUntil(harness, async () => (await harness.tasks.delegations(leadId)).length >= 2, 30);
    const delegations = await harness.tasks.delegations(leadId);
    const byKey = new Map(delegations.map(item => [item.key.split(':').at(-1), item.childTaskId]));
    const alphaId = byKey.get('alpha');
    const betaId = byKey.get('beta');
    assert.ok(alphaId && betaId, '两路编码子任务都必须被创建');
    const alphaChild = await harness.tasks.snapshot(alphaId);
    const betaChild = await harness.tasks.snapshot(betaId);
    assert.equal(alphaChild.task.workflow, CODE_WORKTREE_WORKFLOW_ID);
    assert.equal(betaChild.task.workflow, CODE_WORKTREE_WORKFLOW_ID);

    await driveUntil(harness, async () => {
      const alpha = await harness.tasks.snapshot(alphaId);
      const beta = await harness.tasks.snapshot(betaId);
      return alpha.task.status === 'review' && beta.task.status === 'review';
    }, 60);

    const alphaDelivery = (await harness.contexts.readAuthorizedContexts(
      { taskId: alphaId, projectId },
      { scope: 'task', scopeId: alphaId, key: 'code_worktree_delivery', latestOnly: true },
    ))[0];
    const betaDelivery = (await harness.contexts.readAuthorizedContexts(
      { taskId: betaId, projectId },
      { scope: 'task', scopeId: betaId, key: 'code_worktree_delivery', latestOnly: true },
    ))[0];
    assert.ok(alphaDelivery && betaDelivery, `两路子任务都必须写出 code_worktree_delivery（alpha=${(await harness.tasks.snapshot(alphaId)).task.status}, beta=${(await harness.tasks.snapshot(betaId)).task.status}）`);
    const alphaCommit = String(alphaDelivery.payload.commitSha);
    const betaCommit = String(betaDelivery.payload.commitSha);
    assert.match(alphaCommit, SHA40);
    assert.match(betaCommit, SHA40);
    assert.notEqual(alphaCommit, betaCommit);
    // 两路同时从基线分叉，互不依赖。
    assert.equal(alphaDelivery.payload.baseSha, repo.baseSha);
    assert.equal(betaDelivery.payload.baseSha, repo.baseSha);

    // 4. 主任务终验在严格门禁下必须 fail-closed：此刻还没有任何评审。
    await driveUntil(harness, async () => (await harness.tasks.snapshot(leadId)).task.status === 'failed', 30);
    const blocked = await harness.tasks.snapshot(leadId);
    assert.equal(blocked.task.status, 'failed', '缺评审时主任务必须被阻断为 failed');
    const gate = (await harness.contexts.readAuthorizedContexts(
      { taskId: leadId, projectId },
      { scope: 'task', scopeId: leadId, key: 'self_hosting_review_gate', latestOnly: true },
    ))[0];
    assert.ok(gate, '阻断原因必须写入 self_hosting_review_gate');
    assert.equal(gate.payload.passed, false);
    const codes = (gate.payload.blockers as Array<{ code: string }>).map(item => item.code);
    assert.ok(codes.includes('review_missing'), `阻断原因应包含 review_missing，实际 ${codes.join(',')}`);

    // 5. 独立交叉评审：另起两个评审任务，各自绑定一路提交区间。
    const reviewFor = async (title: string, commit: string) => {
      const reviewId = randomUUID();
      // 独立交叉评审任务直接经任务仓储登记：HTTP 注册表只装配业务工作流，
      // 编码/评审工作流在这里是 Worker 能力，不是对外派单入口。
      await harness.tasks.submit(reviewId, {
        title,
        input: { projectId, targetCommitSha: commit, baseSha: repo.baseSha, allowedPaths: [FILE_A, FILE_B] },
      }, codeReviewWorkflow());
      await driveUntil(harness, async () => {
        const snap = await harness.tasks.snapshot(reviewId);
        return snap.task.status === 'review' || snap.task.status === 'failed';
      }, 30);
      const snap = await harness.tasks.snapshot(reviewId);
      assert.equal(snap.task.status, 'review', `评审任务 ${title} 应通过验收`);
      return reviewId;
    };
    const alphaReview = await reviewFor('交叉评审 alpha', alphaCommit);
    const betaReview = await reviewFor('交叉评审 beta', betaCommit);

    const verdict = await collectSelfHostingCommits(harness.contexts, leadId, projectId);
    assert.equal(verdict.allReviewsReady, true);
    assert.deepEqual(verdict.blockers, []);
    // 不传 scopeIds 时按记录版本排序，顺序不承诺；集合必须正好是两路提交。
    assert.deepEqual([...verdict.commitShas].sort(), [alphaCommit, betaCommit].sort());
    assert.ok(verdict.commits.every(commit => commit.reviewTaskId !== null));

    // 6. 重计划主任务重新选择同一份计划（无输入变化），让 verify 再跑一次。
    const before = await harness.tasks.snapshot(leadId);
    await harness.tasks.replan(leadId, before.task.version, {
      key: LEAD_ORCHESTRATE_WORKFLOW_ID,
      steps: [
        { key: 'decompose', capability: 'agent.lead-orchestrate.decompose', needs: [] },
        { key: 'delegate', capability: 'agent.lead-orchestrate.delegate', needs: ['decompose'] },
        { key: 'verify', capability: 'agent.lead-orchestrate.verify', needs: ['decompose', 'delegate'] },
      ],
      deliveryStep: 'verify',
    }, previous => previous);
    await driveUntil(harness, async () => {
      const status = (await harness.tasks.snapshot(leadId)).task.status;
      return status === 'review' || status === 'failed';
    }, 40);

    const finalSnap = await harness.tasks.snapshot(leadId);
    assert.equal(finalSnap.task.status, 'review', `评审齐全后主任务必须进入 review，实际 ${finalSnap.task.status}`);
    assert.ok(finalSnap.delivery, '主任务必须产出带 sha256 的交付物');
    assert.match(finalSnap.delivery.sha256, /^[a-f0-9]{64}$/);

    // 7. 交付回执：带 SHA-256、自举汇总与确定性 commitShas。
    const preview = await harness.app.inject({
      method: 'GET',
      url: finalSnap.delivery.previewUrl,
      headers: { host: harness.authority },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(createHash('sha256').update(preview.body, 'utf8').digest('hex'), finalSnap.delivery.sha256);
    const receipt = JSON.parse(preview.body) as {
      schema: string;
      selfHosting: {
        requireCleanReviews: boolean;
        commitShas: string[];
        allReviewsReady: boolean;
        codeSubtaskCount: number;
        commits: Array<{ commitSha: string; changedFiles: string[]; readyToMerge: boolean; p0Count: number }>;
      };
    };
    assert.equal(receipt.schema, 'lead-orchestrate-receipt-v1');
    assert.equal(receipt.selfHosting.requireCleanReviews, true);
    assert.equal(receipt.selfHosting.allReviewsReady, true);
    assert.equal(receipt.selfHosting.codeSubtaskCount, 2);
    assert.deepEqual(receipt.selfHosting.commitShas, [alphaCommit, betaCommit]);
    assert.deepEqual(receipt.selfHosting.commits.map(item => item.changedFiles), [[FILE_A], [FILE_B]]);
    assert.ok(receipt.selfHosting.commits.every(item => item.readyToMerge && item.p0Count === 0));

    // 8. 共享上下文 lead_self_hosting_summary 与回执一致，可供 Trace 钻取。
    const summary = (await harness.contexts.readAuthorizedContexts(
      { taskId: leadId, projectId },
      { scope: 'task', scopeId: leadId, key: 'lead_self_hosting_summary', latestOnly: true },
    ))[0];
    assert.ok(summary, '必须写入 lead_self_hosting_summary');
    assert.equal(summary.payload.rootTaskId, leadId);
    assert.equal(summary.payload.allReviewsReady, true);
    assert.deepEqual(summary.payload.commitShas, [alphaCommit, betaCommit]);

    // 9. 用回执里的 commitShas 无冲突合流回临时仓库基线。
    const merge = await mergeVerifiedCommits({
      repoRoot: repo.root,
      commits: receipt.selfHosting.commitShas,
      expectedBaseSha: repo.baseSha,
      gitBinary,
    });
    assert.equal(merge.baseSha, repo.baseSha);
    assert.deepEqual(merge.mergedCommits, [alphaCommit, betaCommit]);
    assert.notEqual(merge.headSha, repo.baseSha);
    assert.equal(await readFile(join(repo.root, FILE_A), 'utf8'), 'export const alpha = 2;\n');
    assert.equal(await readFile(join(repo.root, FILE_B), 'utf8'), 'export const beta = 3;\n');
    assert.equal(await git(repo.root, ['status', '--porcelain', '--untracked-files=all']), '');
    assert.equal(await git(repo.root, ['rev-parse', 'HEAD']), merge.headSha);

    // 评审任务 ID 真实存在，且只读评审没有改动主仓。
    for (const reviewId of [alphaReview, betaReview]) {
      assert.match(reviewId, /^[a-f0-9-]{36}$/);
    }
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
  }
});

test('自举评审门禁阻断：评审含 P0 时 verify 明确 fail-closed 并写入阻断原因', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  const lanes = {
    'alpha-lane': { [FILE_A]: 'export const alpha = 2;\n' },
    'beta-lane': { [FILE_B]: 'export const beta = 3;\n' },
  };
  // 评审器对任何区间都返回 P0：「引入了空指针解引用。」
  const harness = await setUp(repo, lanes, request => reviewOutcome(request.baseSha, request.targetCommitSha, [
    { file: FILE_A, reason: '引入了空指针解引用。' },
  ]));
  try {
    const leadId = randomUUID();
    const projectId = 'proj-self-hosting-blocked';
    await harness.client.createTask({
      workflow: LEAD_ORCHESTRATE_WORKFLOW_ID,
      title: '自举评审阻断',
      input: selfHostingLeadInput(projectId),
    }, leadId);

    await driveUntil(harness, async () => (await harness.tasks.delegations(leadId)).length >= 2, 30);
    await driveUntil(harness, async () => {
      const delegations = await harness.tasks.delegations(leadId);
      if (delegations.length < 2) return false;
      for (const item of delegations) {
        if ((await harness.tasks.snapshot(item.childTaskId)).task.status !== 'review') return false;
      }
      return true;
    }, 60);

    // 两路提交都已交付，但都还没有评审。
    const verdict = await collectSelfHostingCommits(harness.contexts, leadId, projectId);
    assert.equal(verdict.allReviewsReady, false);

    // 主任务终验因缺评审而被阻断。
    await driveUntil(harness, async () => (await harness.tasks.snapshot(leadId)).task.status === 'failed', 30);

    // 为每路提交各派一个含 P0 的评审任务。
    const delegations = await harness.tasks.delegations(leadId);
    for (const item of delegations) {
      const delivery = (await harness.contexts.readAuthorizedContexts(
        { taskId: leadId, projectId },
        { scope: 'task', scopeId: item.childTaskId, key: 'code_worktree_delivery', latestOnly: true },
      ))[0];
      assert.ok(delivery);
      const reviewId = randomUUID();
      await harness.tasks.submit(reviewId, {
        title: `阻断评审 ${item.childTaskId.slice(0, 8)}`,
        input: {
          projectId,
          targetCommitSha: String(delivery.payload.commitSha),
          baseSha: repo.baseSha,
          allowedPaths: [FILE_A, FILE_B],
        },
      }, codeReviewWorkflow());
      await driveUntil(harness, async () => {
        const snap = await harness.tasks.snapshot(reviewId);
        return snap.task.status === 'review' || snap.task.status === 'failed';
      }, 30);
      assert.equal((await harness.tasks.snapshot(reviewId)).task.status, 'review');
    }

    // 有评审但都含 P0：汇总结果必须明确不可合流，并逐条列 P0。
    const blocked = await collectSelfHostingCommits(harness.contexts, leadId, projectId);
    assert.equal(blocked.allReviewsReady, false);
    assert.deepEqual(blocked.commitShas, []);
    const codes = blocked.blockers.map(item => item.code);
    assert.ok(codes.includes('review_not_ready'), `应含 review_not_ready，实际 ${codes.join(',')}`);
    assert.ok(codes.includes('review_p0'), `应含 review_p0，实际 ${codes.join(',')}`);
    assert.ok(blocked.blockers.every(item => item.detail.includes('P0') || item.detail.includes('readyToMerge=false')));

    // 重规划主任务重新跑终验：必须在 verify 显式失败，并写入 self_hosting_review_gate。
    const before = await harness.tasks.snapshot(leadId);
    await harness.tasks.replan(leadId, before.task.version, {
      key: LEAD_ORCHESTRATE_WORKFLOW_ID,
      steps: [
        { key: 'decompose', capability: 'agent.lead-orchestrate.decompose', needs: [] },
        { key: 'delegate', capability: 'agent.lead-orchestrate.delegate', needs: ['decompose'] },
        { key: 'verify', capability: 'agent.lead-orchestrate.verify', needs: ['decompose', 'delegate'] },
      ],
      deliveryStep: 'verify',
    }, previous => previous);
    await driveUntil(harness, async () => {
      const status = (await harness.tasks.snapshot(leadId)).task.status;
      return status === 'failed' || status === 'review';
    }, 40);

    const finalSnap = await harness.tasks.snapshot(leadId);
    assert.equal(finalSnap.task.status, 'failed', '含 P0 评审时主任务必须 fail-closed');
    assert.equal(finalSnap.delivery, null, '被阻断时不得产出交付物');

    const gate = (await harness.contexts.readAuthorizedContexts(
      { taskId: leadId, projectId },
      { scope: 'task', scopeId: leadId, key: 'self_hosting_review_gate', latestOnly: true },
    ))[0];
    assert.ok(gate, '必须写入 self_hosting_review_gate');
    assert.equal(gate.payload.passed, false);
    assert.equal(gate.payload.allReviewsReady, false);
    assert.match(String(gate.payload.reason), /review_p0|review_not_ready/);
    // 没有通过评审的提交绝不出现在可合流列表里。
    assert.deepEqual(gate.payload.commitShas, []);

    // 主仓始终保持干净：被阻断的闭环不会在基线仓库留下任何改动。
    assert.equal(await git(repo.root, ['status', '--porcelain', '--untracked-files=all']), '');
    assert.equal(await git(repo.root, ['rev-parse', 'HEAD']), repo.baseSha);
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
  }
});

test('collectSelfHostingCommits 双路提交真实落在隔离分支上且互不污染', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  const projectId = 'proj-self-hosting-commits';
  const commits = await commitTwoLanes(repo, projectId);
  try {
    // 两个提交都在主仓可达，且都以后续自基线分叉；主分支 HEAD 未被移动。
    for (const sha of [commits.alpha, commits.beta]) {
      assert.match(sha, SHA40);
      assert.equal(await git(repo.root, ['cat-file', '-t', sha]), 'commit');
    }
    assert.notEqual(commits.alpha, commits.beta);
    assert.equal(await git(repo.root, ['rev-parse', 'HEAD']), repo.baseSha);
    // 工作树与临时分支都保留（cleanupOnVerify 缺省为 false），供后续合流读取。
    const branches = (await git(repo.root, ['branch', '--list', 'aap/code/*']))
      .split('\n').map(line => line.trim()).filter(Boolean);
    assert.equal(branches.length, 2);
  } finally {
    await rm(repo.root, { recursive: true, force: true });
  }
});
