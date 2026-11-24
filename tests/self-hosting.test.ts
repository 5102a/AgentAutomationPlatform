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
  defaultGitBinary,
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
// 必须是绝对路径：`runHiddenCommand` 只接受绝对程序（`src/orchestration/code-workflow.ts`），
// 裸名 `git` 会让每个编码子任务的 prepare 直接失败，进而把整份用例变成平台相关的假红。
const gitBinary = defaultGitBinary();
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
  assert.equal(await git(root, ['status', '--porcelain', '--untracked-files=all']), '', '克隆目标仓必须干净');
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
  executor?: CodeWorkflowExecutor,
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
  // 这份 harness 在本地挂了 LLM 摘要与受控编码能力（见下面的 capabilities），
  // API 侧必须报同样的能力位：主 Agent 编排的子工作流白名单按装配选项收窄，
  // 漏传会让带 code-worktree 子任务的派单在 HTTP 边界直接 400。
  const app = await createApi(tasks, null, {
    port, artifactDir, uiDir, contexts, approvals, rerun,
    enableCodeWorkflows: true, enableLlmBrief: true,
  });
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
      codeExecutor: executor ?? fileExecutor(lanes),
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


// ---------------------------------------------------------------------------
// 真实 PG + 真实临时 git 仓的完整闭环用例
// ---------------------------------------------------------------------------

interface SelfHostingPlan {
  readonly leadId: string;
  readonly projectId: string;
  readonly alphaId: string;
  readonly betaId: string;
  readonly alphaCommit: string;
  readonly betaCommit: string;
  readonly version: number;
}

/** 派单主任务并把两路编码子任务跑到「review」（各自产出真实提交）。 */
async function runTwoCodeLanes(harness: Harness, repo: Repo, overrides: Record<string, unknown> = {})
: Promise<SelfHostingPlan> {
  const leadId = randomUUID();
  const projectId = `proj-self-hosting-${randomUUID().slice(0, 8)}`;
  const input = selfHostingLeadInput(projectId, overrides);
  await harness.client.createTask({ workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '自举闭环', input }, leadId);
  await driveUntil(harness, async () => (await harness.tasks.delegations(leadId)).length >= 2, 30);
  const delegations = await harness.tasks.delegations(leadId);
  const byKey = new Map(delegations.map(item => [item.key.split(':').at(-1), item.childTaskId]));
  const alphaId = byKey.get('alpha');
  const betaId = byKey.get('beta');
  assert.ok(alphaId && betaId, '两路编码子任务都必须被创建');
  await driveUntil(harness, async () => {
    const alpha = await harness.tasks.snapshot(alphaId);
    const beta = await harness.tasks.snapshot(betaId);
    return alpha.task.status === 'review' && beta.task.status === 'review';
  }, 60);
  const commitOf = async (childId: string) => String((await harness.contexts.readAuthorizedContexts(
    { taskId: leadId, projectId },
    { scope: 'task', scopeId: childId, key: 'code_worktree_delivery', latestOnly: true },
  ))[0]?.payload.commitSha);
  const alphaCommit = await commitOf(alphaId);
  const betaCommit = await commitOf(betaId);
  assert.match(alphaCommit, SHA40);
  assert.match(betaCommit, SHA40);
  const version = (await harness.tasks.snapshot(leadId)).task.version;
  return { leadId, projectId, alphaId, betaId, alphaCommit, betaCommit, version };
}

/** 派一个独立评审任务（真实 code-review 工作流）审一个提交区间。 */
async function submitReview(
  harness: Harness,
  projectId: string,
  baseSha: string,
  commitSha: string,
): Promise<string> {
  const reviewId = randomUUID();
  await harness.tasks.submit(reviewId, {
    title: `交叉评审 ${commitSha.slice(0, 12)}`,
    input: { projectId, targetCommitSha: commitSha, baseSha, allowedPaths: [FILE_A, FILE_B] },
  }, codeReviewWorkflow());
  await driveUntil(harness, async () => {
    const snap = await harness.tasks.snapshot(reviewId);
    return snap.task.status === 'review' || snap.task.status === 'failed';
  }, 30);
  assert.equal((await harness.tasks.snapshot(reviewId)).task.status, 'review', '评审任务应通过验收');
  return reviewId;
}

function readContexts(harness: Harness, taskId: string, projectId: string, key: string) {
  return harness.contexts.readAuthorizedContexts(
    { taskId, projectId },
    { scope: 'task', scopeId: taskId, key, latestOnly: true },
  ).then(rows => rows[0]);
}

async function waitForStatus(harness: Harness, taskId: string, status: string, limit = 80): Promise<void> {
  await driveUntil(harness, async () => (await harness.tasks.snapshot(taskId)).task.status === status, limit);
}

test('用例 A（P0-3）：代码子任务失败时主任务在有限步内自动解阻并到达 failed 终态，绝不卡在 running', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  // beta 执行器故意抛错：这是一次真实的编码子任务失败。
  const executor: CodeWorkflowExecutor = async request => {
    if (request.branch.includes('beta-lane')) throw new Error('beta 编码执行失败：模拟真实故障。');
    const target = join(request.worktreePath, FILE_A);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, 'export const alpha = 2;\n', 'utf8');
    await git(request.worktreePath, ['add', '-A']);
    await git(request.worktreePath, ['commit', '-q', '-m', 'worker:alpha-lane']);
  };
  const harness = await setUp(repo, {}, review => reviewOutcome(review.baseSha, review.targetCommitSha, []), executor);
  try {
    const leadId = randomUUID();
    const projectId = 'proj-failed-subtask';
    await harness.client.createTask({
      workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '编码子任务失败', input: selfHostingLeadInput(projectId),
    }, leadId);

    await driveUntil(harness, async () => (await harness.tasks.delegations(leadId)).length >= 2, 30);
    const delegations = await harness.tasks.delegations(leadId);
    const byKey = new Map(delegations.map(item => [item.key.split(':').at(-1), item.childTaskId]));
    const betaId = byKey.get('beta');
    assert.ok(betaId);

    // 有限步内：beta 失败 → 主任务解阻 → 终验显式失败。绝不永久停在 running。
    await waitForStatus(harness, leadId, 'failed', 80);
    const lead = await harness.tasks.snapshot(leadId);
    assert.equal(lead.task.status, 'failed', '主任务必须以 failed 收尾，而不是卡在 running');
    assert.equal(lead.delivery, null, '失败时不得产出交付物');

    const unblocked = lead.events.filter(event => event.kind === 'subtask_failed_unblocked');
    assert.ok(unblocked.length >= 1, '必须留下 subtask_failed_unblocked 解阻事件');
    const betaSnap = await harness.tasks.snapshot(betaId);
    assert.equal(betaSnap.task.status, 'failed');

    const failedCtx = await readContexts(harness, leadId, projectId, 'self_hosting_failed');
    assert.ok(failedCtx, '必须写入结构化 self_hosting_failed');
    assert.equal(failedCtx.payload.schema, 'lead-self-hosting-failed-v1');
    const failedSubtasks = failedCtx.payload.failedSubtasks as Array<{ key: string }>;
    assert.deepEqual(failedSubtasks.map(item => item.key), ['beta']);
    assert.match(String(failedCtx.payload.reason), /beta/);

    // 终验步骤必须是 failed，而不是仍可领取（即没有卡死）。
    const verify = lead.steps.find(step => step.key === 'verify' && step.version === lead.task.version);
    assert.equal(verify?.status, 'failed');
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
  }
});

test('用例 B（P0-4）：只对失败子任务定向返工一轮 → 复审通过 → lead 自动无冲突合流', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  // 合流目标仓必须与编码基线仓同源（子提交是它的后代），且不能被返工分支提前
  // 推进：否则首轮提交不是它的直接后继，cherry-pick 会以冲突收场。这里用一个从
  // 同一基线 clone 出来的独立目标仓，验证真实合流链路。
  // 合流目标就是编码基线仓本身：提交都从它的 HEAD 派生，按序 cherry-pick 回即可。
  const mergeTarget = repo;
  // alpha 首轮评审报 P0，返工轮之后才通过；beta 首轮即干净。
  let alphaRuns = 0;
  const executor: CodeWorkflowExecutor = async request => {
    const label = request.branch.replace(/^aap\/code\//, '').replace(/-[a-f0-9]{12}$/, '');
    const file = label.startsWith('alpha-lane') ? FILE_A : FILE_B;
    const value = label.startsWith('alpha-lane')
      ? (label.includes('-r1') ? 'export const alpha = 3;\n' : 'export const alpha = 2;\n')
      : 'export const beta = 3;\n';
    if (label.startsWith('alpha-lane')) alphaRuns += 1;
    const target = join(request.worktreePath, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, value, 'utf8');
    await git(request.worktreePath, ['add', '-A']);
    await git(request.worktreePath, ['commit', '-q', '-m', `worker:${label}`]);
  };
  // 首轮 alpha 评审报 P0；其后（返工后的新提交）一律放行。
  const reviewed = new Set<string>();
  let alphaFirstCommit = '';
  const harness = await setUp(repo, {}, request => {
    reviewed.add(request.targetCommitSha);
    if (alphaFirstCommit !== '' && request.targetCommitSha === alphaFirstCommit) {
      return reviewOutcome(request.baseSha, request.targetCommitSha, [
        { file: FILE_A, reason: '返回值缺少越界检查。' },
      ]);
    }
    return reviewOutcome(request.baseSha, request.targetCommitSha, []);
  }, executor);
  try {
    const plan = await runTwoCodeLanes(harness, repo, {
      selfHosting: { requireCleanReviews: true, maxFixRounds: 2, mergeTargetRepo: mergeTarget.root },
    });
    alphaFirstCommit = plan.alphaCommit;
    // 首轮 alpha 的 P0 评审（独立任务）先落地，beta 首轮即通过。
    await submitReview(harness, plan.projectId, repo.baseSha, plan.alphaCommit);
    await submitReview(harness, plan.projectId, repo.baseSha, plan.betaCommit);

    // 主任务终验看到 alpha 有 P0 → 只给 alpha 派返工，绝不重跑 beta。
    await waitForStatus(harness, plan.leadId, 'review', 120);

    const delegations = await harness.tasks.delegations(plan.leadId);
    const reworkDelegations = delegations.filter(item => item.key.includes(':rework1'));
    const reviewDelegations = delegations.filter(item => item.key.includes(':review:'));
    assert.equal(reworkDelegations.length, 1, '只应为失败的 alpha 派一轮返工');
    assert.ok(reworkDelegations[0]!.key.includes(':alpha:rework1'), '返工必须只针对 alpha');
    // beta 首轮子任务没有被替换，也没有第二次编码。
    const betaTasks = delegations.filter(item => item.key.endsWith(':beta'));
    assert.equal(betaTasks.length, 1, 'beta 首轮子任务必须原样保留，不得重跑');
    assert.ok(reviewDelegations.length >= 2, '复审子任务必须由 lead 派发');

    const rework = await readContexts(harness, plan.leadId, plan.projectId, 'self_hosting_rework');
    assert.ok(rework, '必须写入 self_hosting_rework 轮次进度');
    assert.equal((rework.payload.rounds as Record<string, number>).alpha, 1);
    assert.equal((rework.payload.rounds as Record<string, number>).beta, undefined);

    const summary = await readContexts(harness, plan.leadId, plan.projectId, 'lead_self_hosting_summary');
    assert.ok(summary, '通过后必须写入 lead_self_hosting_summary');
    assert.equal(summary.payload.allReviewsReady, true);

    const merge = await readContexts(harness, plan.leadId, plan.projectId, 'self_hosting_merge');
    assert.ok(merge, '必须写入 self_hosting_merge 合流证据');
    assert.equal(merge.payload.status, 'merged');
    const mergedCommitSha = String(merge.payload.mergedCommitSha);
    assert.match(mergedCommitSha, SHA40);
    assert.equal(await git(mergeTarget.root, ['rev-parse', 'HEAD']), mergedCommitSha);
    assert.equal(await readFile(join(mergeTarget.root, FILE_A), 'utf8'), 'export const alpha = 3;\n');
    assert.equal(await readFile(join(mergeTarget.root, FILE_B), 'utf8'), 'export const beta = 3;\n');
    assert.equal(await git(mergeTarget.root, ['status', '--porcelain', '--untracked-files=all']), '');

    // 回执里带合流结果与真实评审任务 ID。
    const finalSnap = await harness.tasks.snapshot(plan.leadId);
    const preview = await harness.app.inject({
      method: 'GET', url: finalSnap.delivery!.previewUrl, headers: { host: harness.authority },
    });
    const receipt = JSON.parse(preview.body) as {
      selfHosting: {
        mergedCommitSha: string;
        mergedCommits: string[];
        commits: Array<{ key: string; commitSha: string; reviewTaskId: string }>;
      };
    };
    assert.equal(receipt.selfHosting.mergedCommitSha, mergedCommitSha);
    for (const commit of receipt.selfHosting.commits) {
      assert.ok(commit.reviewTaskId, `提交 ${commit.key} 的评审任务 ID 必须写入回执`);
      const reviewer = await harness.tasks.snapshot(commit.reviewTaskId);
      assert.equal(reviewer.task.workflow, CODE_REVIEW_WORKFLOW_ID, '回执里的评审必须是真实评审任务');
    }
    assert.ok(alphaRuns >= 2, 'alpha 必须经历首轮 + 返工轮两次编码');
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
    await rm(mergeTarget.root, { recursive: true, force: true });
  }
});

test('用例 C（P0-4 冲突停机）：两路改同一行 → 评审都通过 → 合流冲突显式停机且目标仓干净', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const shared = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  // 合流目标就是编码基线仓本身：提交都从它的 HEAD 派生，按序 cherry-pick 回即可。
  const mergeTarget = repo;
  const executor: CodeWorkflowExecutor = async request => {
    const label = request.branch.replace(/^aap\/code\//, '').replace(/-[a-f0-9]{12}$/, '');
    const alpha = label.startsWith('alpha-lane');
    const target = join(request.worktreePath, FILE_A);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, alpha ? 'export const shared = 2;\n' : 'export const shared = 9;\n', 'utf8');
    await git(request.worktreePath, ['add', '-A']);
    await git(request.worktreePath, ['commit', '-q', '-m', `worker:${label}`]);
  };
  const harness = await setUp(repo, {}, request => reviewOutcome(request.baseSha, request.targetCommitSha, []), executor);
  try {
    // 两路都声明可以改同一文件：冲突来自不同内容，而不是越界路径。
    const projectId = `proj-conflict-${randomUUID().slice(0, 8)}`;
    const input = selfHostingLeadInput(projectId, {
      selfHosting: { requireCleanReviews: true, maxFixRounds: 2, mergeTargetRepo: mergeTarget.root },
      subtasks: [
        {
          key: 'alpha', title: '改共享行 alpha', workflow: CODE_WORKTREE_WORKFLOW_ID,
          input: worktreeInput(projectId, 'alpha-lane', FILE_A, '把共享常量改为 2。'),
        },
        {
          key: 'beta', title: '改共享行 beta', workflow: CODE_WORKTREE_WORKFLOW_ID,
          input: worktreeInput(projectId, 'beta-lane', FILE_A, '把共享常量改为 9。'),
        },
      ],
    });
    const leadId2 = randomUUID();
    await harness.client.createTask({ workflow: LEAD_ORCHESTRATE_WORKFLOW_ID, title: '合流冲突', input }, leadId2);
    await driveUntil(harness, async () => (await harness.tasks.delegations(leadId2)).length >= 2, 30);
    const delegations = await harness.tasks.delegations(leadId2);
    const byKey = new Map(delegations.map(item => [item.key.split(':').at(-1), item.childTaskId]));
    const alphaId = byKey.get('alpha');
    const betaId = byKey.get('beta');
    assert.ok(alphaId && betaId);
    await driveUntil(harness, async () => {
      const a = await harness.tasks.snapshot(alphaId);
      const b = await harness.tasks.snapshot(betaId);
      return a.task.status === 'review' && b.task.status === 'review';
    }, 60);
    const commitOf = async (childId: string) => String((await harness.contexts.readAuthorizedContexts(
      { taskId: leadId2, projectId },
      { scope: 'task', scopeId: childId, key: 'code_worktree_delivery', latestOnly: true },
    ))[0]?.payload.commitSha);
    await submitReview(harness, projectId, repo.baseSha, await commitOf(alphaId));
    await submitReview(harness, projectId, repo.baseSha, await commitOf(betaId));

    await waitForStatus(harness, leadId2, 'failed', 120);
    const plan = { leadId: leadId2, projectId };

    const conflict = await readContexts(harness, plan.leadId, plan.projectId, 'self_hosting_merge_conflict');
    assert.ok(conflict, '必须写入 self_hosting_merge_conflict 证据');
    assert.equal(conflict.payload.code, 'merge_conflict');
    assert.equal(conflict.payload.status, 'merge_conflict');
    assert.match(String(conflict.payload.conflictCommitSha), SHA40);
    assert.equal(conflict.payload.rolledBackTo, mergeTarget.baseSha);
    assert.equal(conflict.payload.repoRoot, mergeTarget.root);
    // 目标仓保持干净、HEAD 回到基线：绝不残留半截冲突。
    assert.equal(await git(mergeTarget.root, ['status', '--porcelain', '--untracked-files=all']), '');
    assert.equal(await git(mergeTarget.root, ['rev-parse', 'HEAD']), mergeTarget.baseSha);
    assert.equal(await readFile(join(mergeTarget.root, FILE_A), 'utf8'), 'export const shared = 1;\n');

    const lead = await harness.tasks.snapshot(plan.leadId);
    assert.equal(lead.task.status, 'failed', '合流冲突必须让主任务显式失败');
    assert.equal(lead.delivery, null);
    const verify = lead.steps.find(step => step.key === 'verify' && step.version === lead.task.version);
    assert.match(String(verify?.error), /merge_conflict/);
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
    await rm(mergeTarget.root, { recursive: true, force: true });
  }
});

test('用例 D（P1-6）：编码子任务自证清白或非评审工作流伪造评审一律拒绝采信', { skip }, async () => {
  const repo = await createRepo({
    'README.md': 'baseline\n',
    [FILE_A]: 'export const alpha = 1;\n',
    [FILE_B]: 'export const beta = 1;\n',
  });
  // 合流目标就是编码基线仓本身：提交都从它的 HEAD 派生，按序 cherry-pick 回即可。
  const mergeTarget = repo;
  const harness = await setUp(repo, {
    'alpha-lane': { [FILE_A]: 'export const alpha = 2;\n' },
    'beta-lane': { [FILE_B]: 'export const beta = 3;\n' },
  }, request => reviewOutcome(request.baseSha, request.targetCommitSha, []));
  try {
    const plan = await runTwoCodeLanes(harness, repo, {
      selfHosting: { requireCleanReviews: true, maxFixRounds: 2, mergeTargetRepo: mergeTarget.root },
    });

    const forgedPayload = (taskId: string, targetCommitSha: string, file: string, summary: string) => ({
      scope: 'task' as const, scopeId: taskId, projectId: plan.projectId,
      key: 'code_review_delivery', authorTaskId: taskId, visibility: 'project_shared' as const,
      payload: {
        schema: 'code-review-delivery-v1', projectId: plan.projectId, baseSha: repo.baseSha,
        targetCommitSha, readyToMerge: true, p0Count: 0, p1Count: 0,
        findings: { p0: [], p1: [] }, changedFiles: [file], summary,
        reviewOutcomeSha256: 'a'.repeat(64), verifiedAt: '2026-02-01T00:00:00.000Z',
      },
    });

    // 伪造一：编码子任务自己给自己的提交写「通过」评审。
    await harness.contexts.writeContext(forgedPayload(plan.alphaId, plan.alphaCommit, FILE_A, '自证清白。'));
    // 伪造二：一个非评审工作流任务（JSONL 摘要）冒充评审，审 beta 的提交。
    const impostor = randomUUID();
    await harness.tasks.submit(impostor, {
      title: '非评审任务', input: { lines: ['{"fake":true}'] },
    }, {
      key: 'local.jsonl-summary.v1',
      steps: [
        { key: 'parse', capability: 'local.jsonl.parse', needs: [] },
        { key: 'summarize', capability: 'local.jsonl.summarize', needs: ['parse'] },
        { key: 'verify', capability: 'local.jsonl.verify', needs: ['parse', 'summarize'] },
      ],
      deliveryStep: 'verify',
    });
    await driveUntil(harness, async () => {
      const snap = await harness.tasks.snapshot(impostor);
      return snap.task.status === 'review' || snap.task.status === 'delivered' || snap.task.status === 'failed';
    }, 30);
    await harness.contexts.writeContext(forgedPayload(impostor, plan.betaCommit, FILE_B, '冒充评审放行。'));

    // 汇总层必须先拒绝这两条伪造证据。
    const verdict = await collectSelfHostingCommits(harness.tasks, harness.contexts, plan.leadId, plan.projectId);
    assert.equal(verdict.allReviewsReady, false);
    const forged = verdict.blockers.filter(blocker => blocker.code === 'review_forged');
    assert.equal(forged.length, 2, `两路伪造都必须被识别，实际 ${JSON.stringify(verdict.blockers)}`);
    assert.deepEqual(verdict.commitShas, []);
    assert.ok(verdict.commits.every(commit => commit.reviewTaskId === null));

    // 主任务终验同样拒绝采信：既不验收通过，也绝不触发合流。
    await waitForStatus(harness, plan.leadId, 'failed', 160);
    const lead = await harness.tasks.snapshot(plan.leadId);
    assert.equal(lead.task.status, 'failed', '伪造评审必须阻断验收');
    assert.equal(lead.delivery, null, '伪造评审时不得产出交付物，更不得合流');
    assert.equal(await git(mergeTarget.root, ['rev-parse', 'HEAD']), mergeTarget.baseSha, '合流目标仓必须原封不动');
    assert.equal(await git(mergeTarget.root, ['status', '--porcelain', '--untracked-files=all']), '');
    assert.equal(await readContexts(harness, plan.leadId, plan.projectId, 'self_hosting_merge'), undefined);
    const gate = await readContexts(harness, plan.leadId, plan.projectId, 'self_hosting_review_gate');
    assert.ok(gate, '必须写入 self_hosting_review_gate');
    const codes = (gate.payload.blockers as Array<{ code: string }>).map(item => item.code);
    assert.ok(codes.includes('review_forged'), `阻断原因应含 review_forged，实际 ${codes.join(',')}`);
  } finally {
    await harness.dispose();
    await rm(repo.root, { recursive: true, force: true });
    await rm(mergeTarget.root, { recursive: true, force: true });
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
    for (const sha of [commits.alpha, commits.beta]) {
      assert.match(sha, SHA40);
      assert.equal(await git(repo.root, ['cat-file', '-t', sha]), 'commit');
    }
    assert.notEqual(commits.alpha, commits.beta);
    assert.equal(await git(repo.root, ['rev-parse', 'HEAD']), repo.baseSha);
    const branches = (await git(repo.root, ['branch', '--list', 'aap/code/*']))
      .split('\n').map(line => line.trim()).filter(Boolean);
    assert.equal(branches.length, 2);
  } finally {
    await rm(repo.root, { recursive: true, force: true });
  }
});
