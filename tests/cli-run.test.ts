import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TaskDetail, TaskSummary, WorkflowInfo } from '@aap/sdk';
import { ApiError, waitForTaskOutcome } from '@aap/sdk';
import type { AapClient } from '../src/cli/context.ts';
import { runCli } from '../src/cli/index.ts';
import { resolveServiceHostRoot } from '../src/cli/launcher.ts';
import { buildTaskNextAction } from '../src/cli/next-action.ts';
import { recommendWorkflows } from '../src/cli/workflow-recommender.ts';
import { compileDeliveryCatalog } from '../src/delivery/composition.ts';
import { acceptsDeliveryInput } from '../src/delivery/protocol.ts';
import { readMergedWorkflowCatalog } from '../src/cli/workflow-store.ts';

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk: string) { out += chunk; } },
    stderr: { write(chunk: string) { err += chunk; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function makeFakeTaskDetail(overrides: Partial<TaskDetail['task']> = {}, extra: Partial<TaskDetail> = {}): TaskDetail {
  const baseTask: TaskDetail['task'] = {
    id: '11111111-2222-3333-4444-555555555555',
    workflow: 'agent.code-quick-fix.v1',
    title: '修复空值校验',
    status: 'review',
    version: 1,
    input: { originalRequest: '修复空值校验' },
    goal: { objective: '修复空值校验', acceptance: ['单测通过'] },
    updatedAt: '2026-11-28T00:01:00.000Z',
    ...overrides,
  };
  return {
    task: baseTask,
    steps: [
      {
        id: 'step-1',
        version: baseTask.version,
        key: 'quick',
        status: baseTask.status === 'failed' ? 'failed' : 'done',
        attempt: 1,
        upstreamIds: [],
        error: baseTask.status === 'failed' ? 'unit test failed' : null,
        output: null,
      },
    ],
    events: [],
    cursor: 2,
    delivery: baseTask.status === 'review' || baseTask.status === 'delivered'
      ? {
          sha256: 'a'.repeat(64),
          previewUrl: `/api/v1/tasks/${baseTask.id}/preview`,
        }
      : null,
    ...extra,
  };
}

test('recommendWorkflows：按目标意图精准推荐工作流', () => {
  const catalog = [
    {
      id: 'agent.code-quick-fix.v1',
      title: '代码快速修复',
      appliesWhen: '局部快速修复或小改补丁，单节点闭环',
      excludedWhen: '跨服务架构重构',
    },
    {
      id: 'agent.code-delivery.v1',
      title: '标准代码交付',
      appliesWhen: '多阶段设计、开发、跨模型独立评审与验收',
      excludedWhen: '极小 typo 修改',
    },
    {
      id: 'agent.trace-optimize.v1',
      title: 'Trace 驱动自迭代优化',
      appliesWhen: '分析 Trace 根因、慢节点与降级热点',
      excludedWhen: '无 Trace 证据',
    },
  ];

  const r1 = recommendWorkflows('修复空值边界校验报错', catalog);
  assert.equal(r1.recommended?.id, 'agent.code-quick-fix.v1');

  const r2 = recommendWorkflows('跨模块架构重构并经过独立评审完整交付', catalog);
  assert.equal(r2.recommended?.id, 'agent.code-delivery.v1');

  const r3 = recommendWorkflows('分析近 7 天 trace 慢节点与 backupT3 降级根因', catalog);
  assert.equal(r3.recommended?.id, 'agent.trace-optimize.v1');
});

test('buildTaskNextAction：覆盖 review / failed / waiting_for_user / delivered 状态', () => {
  const reviewAct = buildTaskNextAction(makeFakeTaskDetail({ status: 'review' }));
  assert.equal(reviewAct.kind, 'accept_or_reject');
  assert.ok(reviewAct.commands.some(c => c.includes('aap task decide') && c.includes('accept')));

  const failedAct = buildTaskNextAction(makeFakeTaskDetail({ status: 'failed' }));
  assert.equal(failedAct.kind, 'rerun_or_replan');
  assert.ok(failedAct.summary.includes('unit test failed'));

  const scopeFailedAct = buildTaskNextAction(makeFakeTaskDetail(
    { status: 'failed' },
    {
      steps: [{
        id: 'step-scope',
        version: 1,
        key: 'quick',
        status: 'failed',
        attempt: 1,
        upstreamIds: [],
        error: '改动越出 allowedPaths 白名单（docs/cli.md），拒绝交付。',
        output: null,
      }],
    },
  ));
  assert.equal(scopeFailedAct.kind, 'rerun_or_replan');
  assert.ok(scopeFailedAct.commands[0]?.includes('allowedPaths'));

  const escalatedAct = buildTaskNextAction(makeFakeTaskDetail(
    { status: 'running' },
    { deliveryProgress: { stage: 'develop', state: 'waiting_for_user', reason: '需要确认接口兼容性', request: { question: '是否保留旧字段？' } } },
  ));
  assert.equal(escalatedAct.kind, 'respond_escalation');
  assert.ok(escalatedAct.commands.some(c => c.includes('aap task respond')));

  const doneAct = buildTaskNextAction(makeFakeTaskDetail({ status: 'delivered' }));
  assert.equal(doneAct.kind, 'done');
});

test('aap run：支持 --dry-run 预览推荐与 --auto-accept 端到端自动收口', async (t) => {
  // 收口后自动学习默认开启，隔离记忆库避免污染宿主 ~/.local/share/aap
  const memDir = await mkdtemp(join(tmpdir(), 'aap-run-auto-accept-'));
  t.after(() => rm(memDir, { recursive: true, force: true }));
  const runEnv = { ...process.env, AAP_MEMORY_FILE: join(memDir, 'memories.json') };
  const workflows: WorkflowInfo[] = [
    { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
    { id: 'agent.code-delivery.v1', title: '标准代码交付', inputSchema: {}, goalSchema: {} },
  ];
  let createdPayload: unknown = null;
  let decidedPayload: unknown = null;
  let currentStatus: TaskDetail['task']['status'] = 'review';

  const fakeClient = {
    async listWorkflows() { return workflows; },
    async createTask(body: unknown) {
      createdPayload = body;
      return { id: '11111111-2222-3333-4444-555555555555', status: 'queued', version: 1 };
    },
    async getTask() {
      return makeFakeTaskDetail({ status: currentStatus });
    },
    async *watchTaskEvents() {
      yield { seq: 1, version: 1, kind: 'task.review', at: '2026-11-28T00:01:00.000Z', data: {} };
    },
    async getTaskPreview() {
      return {
        contentType: 'application/json',
        bytes: new TextEncoder().encode(JSON.stringify({ summary: 'all checks passed' })),
      };
    },
    async decideTask(_id: string, body: unknown) {
      decidedPayload = body;
      currentStatus = 'delivered';
      return { id: '11111111-2222-3333-4444-555555555555', status: 'delivered', version: 1 };
    },
  } as unknown as AapClient;

  // 1. --dry-run 不实际派单，返回自动推荐工作流与输入预览
  const dryIo = capture();
  const dryCode = await runCli(
    ['run', '修复空值校验报错', '--paths', 'src/cli', '--acceptance', '单测通过;类型检查通过', '--dry-run', '--json'],
    { client: fakeClient, stdout: dryIo.stdout, stderr: dryIo.stderr },
  );
  assert.equal(dryCode, 0, dryIo.err);
  const dryJson = JSON.parse(dryIo.out) as { dryRun: boolean; workflow: string; request: { input: { repository: string; allowedPaths: string[] }; goal: { acceptance: string[] } } };
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.workflow, 'agent.code-quick-fix.v1');
  assert.deepEqual(dryJson.request.input.allowedPaths, ['src/cli']);
  assert.deepEqual(dryJson.request.goal.acceptance, ['单测通过', '类型检查通过']);
  assert.equal(acceptsDeliveryInput(dryJson.request.input), true, '自动构造的 input 必须通过真实服务端 acceptsDeliveryInput 校验');
  assert.equal(createdPayload, null);

  // 1b. 零参数（省略 --repo 与 --paths）的 --dry-run 也必须通过真实服务端 acceptsDeliveryInput 校验
  const zeroArgIo = capture();
  const zeroArgCode = await runCli(
    ['run', '修复空值校验报错', '--dry-run', '--json'],
    { client: fakeClient, stdout: zeroArgIo.stdout, stderr: zeroArgIo.stderr },
  );
  assert.equal(zeroArgCode, 0, zeroArgIo.err);
  const zeroArgJson = JSON.parse(zeroArgIo.out) as { request: { input: { repository: string; allowedPaths: string[] } } };
  assert.match(zeroArgJson.request.input.repository, /^[A-Za-z0-9._-]+$/);
  assert.ok(!zeroArgJson.request.input.allowedPaths.includes('.'));
  assert.equal(acceptsDeliveryInput(zeroArgJson.request.input), true, '零参数 aap run 生成的 input 必须直接满足 codeDeliveryInput 契约');

  // 2. --auto-accept 端到端派单 -> 等待 review -> 自动预览并 accept -> delivered
  const runIo = capture();
  const runCode = await runCli(
    ['run', '修复空值校验报错', '--auto-accept', '--json'],
    { env: runEnv, client: fakeClient, stdout: runIo.stdout, stderr: runIo.stderr },
  );
  assert.equal(runCode, 0, runIo.err);
  const runJson = JSON.parse(runIo.out) as {
    autoAccepted: boolean;
    previewSummary: string;
    nextAction: { kind: string };
    learn: { created: boolean; scope: string };
    detail: TaskDetail;
  };
  assert.ok(createdPayload !== null);
  assert.ok(decidedPayload !== null);
  assert.equal(runJson.autoAccepted, true);
  assert.ok(runJson.previewSummary.includes('all checks passed'));
  assert.equal(runJson.detail.task.status, 'delivered');
  assert.equal(runJson.nextAction.kind, 'done');
  // 未传 --learn 也默认提炼经验（自动学习默认开启）；该假任务没有 repository，scope 落 global
  assert.equal(runJson.learn.created, true);
  assert.equal(runJson.learn.scope, 'global');
});

test('aap memory learn --from-task 与 aap run 默认自动学习：提炼、去重与失败根因', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-memory-learn-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_PRESETS_DIR: join(workDir, 'presets') };
  const deliveredTaskId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const failedTaskId = 'bbbbbbbb-2222-4222-8222-222222222222';

  const learnClient = {
    async getTask(id: string) {
      if (id === failedTaskId) {
        return makeFakeTaskDetail(
          {
            id,
            workflow: 'agent.code-quick-fix.v1',
            title: '修复空值校验',
            status: 'failed',
            input: { repository: '/tmp/myrepo', baseCommit: 'a'.repeat(40), allowedPaths: ['src/cli'], originalRequest: '修复空值校验' },
          },
          {
            steps: [{
              id: 'step-q', version: 1, key: 'quick', status: 'failed', attempt: 2, upstreamIds: [],
              error: 'allowedPaths 白名单越界：docs/cli.md', output: null,
            }],
          },
        );
      }
      return makeFakeTaskDetail({
        id,
        workflow: 'agent.code-delivery.v1',
        title: '新增导出接口',
        status: 'delivered',
        input: {
          repository: '/tmp/myrepo',
          baseCommit: 'b'.repeat(40),
          allowedPaths: ['src/sdk', 'tests/sdk.test.ts'],
          originalRequest: '新增导出接口并兼容旧调用方',
        },
        goal: { objective: '新增导出接口并兼容旧调用方', acceptance: ['接口与回归测试通过', '旧调用方零改动'] },
      });
    },
  } as unknown as AapClient;

  try {
    // 1. 成功任务：提炼出目标 + 工作流 + 交付摘要，scope 取仓库名
    const learnIo = capture();
    const learnCode = await runCli(
      ['memory', 'learn', '--from-task', deliveredTaskId, '--json'],
      { env, client: learnClient, stdout: learnIo.stdout, stderr: learnIo.stderr },
    );
    assert.equal(learnCode, 0, learnIo.err);
    const learned = JSON.parse(learnIo.out) as {
      created: boolean;
      scope: string;
      pattern: string;
      entry: { id: string; scope: string; pattern: string; guidance: string; tags: string[] };
    };
    assert.equal(learned.created, true);
    assert.equal(learned.scope, 'myrepo');
    assert.equal(learned.entry.scope, 'myrepo');
    assert.match(learned.pattern, /新增导出接口并兼容旧调用方/);
    assert.match(learned.pattern, /agent\.code-delivery\.v1/);
    assert.match(learned.entry.guidance, /工作流：agent\.code-delivery\.v1（已交付）/);
    assert.match(learned.entry.guidance, /验收标准：接口与回归测试通过；旧调用方零改动/);
    assert.ok(learned.entry.tags.includes('delivered'));

    // 1b. 不传 options.client 时，memory learn 必须创建真实 SDK client（不能落入 LOCAL_ONLY_DOMAINS 占位客户端）
    const fetchIo = capture();
    const fakeTaskPayload = await learnClient.getTask(deliveredTaskId);
    const fetchCode = await runCli(
      ['memory', 'learn', '--from-task', deliveredTaskId, '--api', 'http://127.0.0.1:8786', '--json'],
      {
        env,
        fetch: (async () => new Response(JSON.stringify(fakeTaskPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
        stdout: fetchIo.stdout,
        stderr: fetchIo.stderr,
      },
    );
    assert.equal(fetchCode, 0, fetchIo.err);
    assert.equal((JSON.parse(fetchIo.out) as { created: boolean }).created, false);

    // 2. 再次提炼同一任务：按 scope+pattern 去重合并，不新增条目
    const againIo = capture();
    const againCode = await runCli(
      ['memory', 'learn', '--from-task', deliveredTaskId, '--json'],
      { env, client: learnClient, stdout: againIo.stdout, stderr: againIo.stderr },
    );
    assert.equal(againCode, 0, againIo.err);
    const again = JSON.parse(againIo.out) as { created: boolean; entry: { id: string } };
    assert.equal(again.created, false);
    assert.equal(again.entry.id, learned.entry.id);

    // 3. 失败任务：提炼失败步骤根因与复发规避
    const failIo = capture();
    const failCode = await runCli(
      ['memory', 'learn', '--from-task', failedTaskId, '--json'],
      { env, client: learnClient, stdout: failIo.stdout, stderr: failIo.stderr },
    );
    assert.equal(failCode, 0, failIo.err);
    const failed = JSON.parse(failIo.out) as { created: boolean; entry: { guidance: string; tags: string[] } };
    assert.equal(failed.created, true);
    assert.match(failed.entry.guidance, /失败根因：quick：allowedPaths 白名单越界/);
    assert.match(failed.entry.guidance, /复发规避/);
    assert.ok(failed.entry.tags.includes('failed'));

    // 4. 记忆库内不含任务 UUID / 绝对路径（与 harness 去实体化判据同型）
    const storeRaw = await readFile(memFile, 'utf8');
    assert.equal(storeRaw.includes(deliveredTaskId), false);
    assert.equal(storeRaw.includes('/tmp/myrepo'), false);
    assert.equal(storeRaw.includes('a'.repeat(40)), false);

    // 5. 未收口任务拒绝提炼（退出码 2）
    const runningClient = {
      async getTask() {
        return makeFakeTaskDetail({ status: 'running' });
      },
    } as unknown as AapClient;
    const runningIo = capture();
    const runningCode = await runCli(
      ['memory', 'learn', '--from-task', deliveredTaskId, '--json'],
      { env, client: runningClient, stdout: runningIo.stdout, stderr: runningIo.stderr },
    );
    assert.equal(runningCode, 2);
    assert.match(runningIo.err, /尚未收口/);

    // 6. 缺少 --from-task 时给出用法错误
    const missingIo = capture();
    assert.equal(await runCli(['memory', 'learn', '--json'], { env, client: learnClient, stdout: missingIo.stdout, stderr: missingIo.stderr }), 2);

    // 7. aap run 默认自动学习：不传 --learn 也在单任务收口后提炼（成功任务记交付摘要）
    const runLearnWorkflows: WorkflowInfo[] = [
      { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
    ];
    let runStatus: TaskDetail['task']['status'] = 'review';
    const runLearnClient = {
      async listWorkflows() { return runLearnWorkflows; },
      async createTask() {
        return { id: 'cccccccc-3333-4333-8333-333333333333', status: 'queued', version: 1 };
      },
      async getTask() {
        return makeFakeTaskDetail({
          id: 'cccccccc-3333-4333-8333-333333333333',
          status: runStatus,
          workflow: 'agent.code-quick-fix.v1',
          input: { repository: '/tmp/runrepo', allowedPaths: ['src/cli'], originalRequest: '修复空值校验报错' },
          goal: { objective: '修复空值校验报错', acceptance: ['单测通过'] },
        });
      },
      async *watchTaskEvents() {
        yield { seq: 1, version: 1, kind: 'task.review', at: '2026-11-28T00:01:00Z', data: {} };
      },
      async getTaskPreview() {
        return { contentType: 'application/json', bytes: new TextEncoder().encode(JSON.stringify({ ok: true })) };
      },
    } as unknown as AapClient;
    const runLearnFile = join(workDir, 'run-learn-memories.json');
    const runLearnEnv = { ...env, AAP_MEMORY_FILE: runLearnFile };
    const runLearnIo = capture();
    const runLearnCode = await runCli(
      ['run', '修复空值校验报错', '--json'],
      { env: runLearnEnv, client: runLearnClient, stdout: runLearnIo.stdout, stderr: runLearnIo.stderr },
    );
    assert.equal(runLearnCode, 0, runLearnIo.err);
    const runLearnJson = JSON.parse(runLearnIo.out) as {
      learn: { created: boolean; scope: string; entry: { guidance: string } };
      detail: TaskDetail;
    };
    assert.equal(runLearnJson.learn.created, true);
    assert.equal(runLearnJson.learn.scope, 'runrepo');
    assert.match(runLearnJson.learn.entry.guidance, /修复空值校验报错/);
    const runStore = JSON.parse(await readFile(runLearnFile, 'utf8')) as { entries: Array<{ scope: string }> };
    assert.equal(runStore.entries.length, 1);
    assert.equal(runStore.entries[0]?.scope, 'runrepo');

    // 8. aap run --learn --no-wait：任务未收口，如实跳过而非写入无意义经验
    const noWaitIo = capture();
    const noWaitFile = join(workDir, 'nowait-memories.json');
    const noWaitCode = await runCli(
      ['run', '修复空值校验报错', '--learn', '--no-wait', '--json'],
      { env: { ...env, AAP_MEMORY_FILE: noWaitFile }, client: runLearnClient, stdout: noWaitIo.stdout, stderr: noWaitIo.stderr },
    );
    assert.equal(noWaitCode, 0, noWaitIo.err);
    const noWaitJson = JSON.parse(noWaitIo.out) as { learn: { skipped?: boolean; created?: boolean } };
    assert.equal(noWaitJson.learn.skipped, true);
    assert.equal(noWaitJson.learn.created, undefined);
    await assert.rejects(readFile(noWaitFile, 'utf8'), /ENOENT/);

    // 9. 失败任务在 --learn 下也能沉淀根因（detail 状态 failed 的收口任务）
    runStatus = 'failed';
    const failRunIo = capture();
    const failRunFile = join(workDir, 'failrun-memories.json');
    const failRunCode = await runCli(
      ['run', '修复空值校验报错', '--learn', '--json'],
      { env: { ...env, AAP_MEMORY_FILE: failRunFile }, client: runLearnClient, stdout: failRunIo.stdout, stderr: failRunIo.stderr },
    );
    assert.equal(failRunCode, 0, failRunIo.err);
    const failRunJson = JSON.parse(failRunIo.out) as { learn: { created: boolean; entry: { guidance: string } } };
    assert.equal(failRunJson.learn.created, true);
    assert.match(failRunJson.learn.entry.guidance, /失败根因/);

    // 10. --no-learn 显式关闭自动学习：默认开启的相反面，回执标注 skipped 且不写盘
    runStatus = 'review';
    const noLearnIo = capture();
    const noLearnFile = join(workDir, 'nolearn-memories.json');
    const noLearnCode = await runCli(
      ['run', '修复空值校验报错', '--no-learn', '--json'],
      { env: { ...env, AAP_MEMORY_FILE: noLearnFile }, client: runLearnClient, stdout: noLearnIo.stdout, stderr: noLearnIo.stderr },
    );
    assert.equal(noLearnCode, 0, noLearnIo.err);
    const noLearnJson = JSON.parse(noLearnIo.out) as { learn: { skipped?: boolean; created?: boolean } };
    assert.equal(noLearnJson.learn.skipped, true);
    assert.equal(noLearnJson.learn.created, undefined);
    await assert.rejects(readFile(noLearnFile, 'utf8'), /ENOENT/);

    // 11. --no-learn 与 --learn 同时给出时，关闭语义优先（后者仅保留向后兼容）
    const bothIo = capture();
    const bothCode = await runCli(
      ['run', '修复空值校验报错', '--learn', '--no-learn', '--json'],
      { env: { ...env, AAP_MEMORY_FILE: join(workDir, 'both-memories.json') }, client: runLearnClient, stdout: bothIo.stdout, stderr: bothIo.stderr },
    );
    assert.equal(bothCode, 0, bothIo.err);
    assert.equal((JSON.parse(bothIo.out) as { learn: { skipped?: boolean } }).learn.skipped, true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap workflow recommend --local 与 aap task list --search --limit', async () => {
  const recIo = capture();
  const recCode = await runCli(['workflow', 'recommend', '分析近期 trace 慢节点', '--local', '--json'], {
    stdout: recIo.stdout,
    stderr: recIo.stderr,
  });
  assert.equal(recCode, 0, recIo.err);
  const recJson = JSON.parse(recIo.out) as { recommended: { id: string } | null };
  assert.equal(recJson.recommended?.id, 'agent.trace-optimize.v1');

  const fakeTasks: TaskSummary[] = [
    { id: 'aaaa0000-0000-0000-0000-000000000001', workflow: 'agent.code-quick-fix.v1', title: 'Alpha fix', status: 'delivered', version: 1, input: {}, updatedAt: '2026-11-28T00:01:00Z' },
    { id: 'bbbb0000-0000-0000-0000-000000000002', workflow: 'agent.code-delivery.v1', title: 'Beta feature', status: 'running', version: 1, input: {}, updatedAt: '2026-11-28T00:02:00Z' },
    { id: 'cccc0000-0000-0000-0000-000000000003', workflow: 'agent.code-quick-fix.v1', title: 'Beta hotfix', status: 'review', version: 1, input: {}, updatedAt: '2026-11-28T00:03:00Z' },
  ];
  const listClient = {
    async listTasks() { return fakeTasks; },
  } as unknown as AapClient;
  const listIo = capture();
  const listCode = await runCli(['task', 'list', '--search', 'beta', '--limit', '1', '--json'], {
    client: listClient,
    stdout: listIo.stdout,
    stderr: listIo.stderr,
  });
  assert.equal(listCode, 0, listIo.err);
  const filtered = JSON.parse(listIo.out) as TaskSummary[];
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.title, 'Beta feature');

  // 验证内置泛任务工作流 agent.general-delivery.v1 可被推荐命中
  const genIo = capture();
  const genCode = await runCli(['workflow', 'recommend', '调研竞品并输出对比分析报告文档', '--local', '--json'], {
    stdout: genIo.stdout,
    stderr: genIo.stderr,
  });
  assert.equal(genCode, 0, genIo.err);
  const genJson = JSON.parse(genIo.out) as { recommended: { id: string } | null };
  assert.equal(genJson.recommended?.id, 'agent.general-delivery.v1');

  // 验证 aap task archive --status 批量归档（先 --dry-run 再真实归档，且拒绝非终态）
  const archivedCalls: string[] = [];
  const batchClient = {
    async listTasks() { return fakeTasks; },
    async archiveTask(id: string) {
      archivedCalls.push(id);
      return { id, status: 'delivered', archivedAt: '2026-11-28T00:10:00Z' };
    },
  } as unknown as AapClient;

  const badIo = capture();
  const badCode = await runCli(['task', 'archive', '--status', 'running', '--json'], {
    client: batchClient,
    stdout: badIo.stdout,
    stderr: badIo.stderr,
  });
  assert.equal(badCode, 2);

  const dryBatchIo = capture();
  const dryBatchCode = await runCli(['task', 'archive', '--status', 'delivered,failed', '--dry-run', '--json'], {
    client: batchClient,
    stdout: dryBatchIo.stdout,
    stderr: dryBatchIo.stderr,
  });
  assert.equal(dryBatchCode, 0, dryBatchIo.err);
  assert.equal(JSON.parse(dryBatchIo.out).count, 1);
  assert.equal(archivedCalls.length, 0);

  const realBatchIo = capture();
  const realBatchCode = await runCli(['task', 'archive', '--status', 'delivered', '--json'], {
    client: batchClient,
    stdout: realBatchIo.stdout,
    stderr: realBatchIo.stderr,
  });
  assert.equal(realBatchCode, 0, realBatchIo.err);
  assert.deepEqual(archivedCalls, ['aaaa0000-0000-0000-0000-000000000001']);
});

test('aap preset 全生命周期、aap run --preset / --spec 与 aap task retry --wait --auto-accept', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-preset-test-'));
  const presetsDir = join(workDir, 'presets');
  const specFile = join(workDir, 'task-spec.json');
  const env = { ...process.env, AAP_PRESETS_DIR: presetsDir };
  const workflows: WorkflowInfo[] = [
    { id: 'agent.general-delivery.v1', title: '泛任务端到端交付', inputSchema: {}, goalSchema: {} },
    { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
  ];

  try {
    // 1. aap preset save -> list -> show
    const saveIo = capture();
    const saveCode = await runCli(
      ['preset', 'save', 'weekly-report', '--spec', JSON.stringify({
        workflow: 'agent.general-delivery.v1',
        goal: '汇总本周交付与指标报告',
        paths: ['docs/'],
        acceptance: ['含数据表', '无错别字'],
        autoAccept: true,
      }), '--json'],
      { env, stdout: saveIo.stdout, stderr: saveIo.stderr },
    );
    assert.equal(saveCode, 0, saveIo.err);

    const listIo = capture();
    const listCode = await runCli(['preset', 'list', '--json'], { env, stdout: listIo.stdout, stderr: listIo.stderr });
    assert.equal(listCode, 0, listIo.err);
    assert.equal(JSON.parse(listIo.out).total, 1);

    const showIo = capture();
    const showCode = await runCli(['preset', 'show', 'weekly-report', '--json'], { env, stdout: showIo.stdout, stderr: showIo.stderr });
    assert.equal(showCode, 0, showIo.err);
    assert.equal(JSON.parse(showIo.out).spec.workflow, 'agent.general-delivery.v1');

    // 2. aap run --preset weekly-report --dry-run
    const fakeClient = {
      async listWorkflows() { return workflows; },
    } as unknown as AapClient;
    const presetRunIo = capture();
    const presetRunCode = await runCli(['run', '--preset', 'weekly-report', '--dry-run', '--json'], {
      env,
      client: fakeClient,
      stdout: presetRunIo.stdout,
      stderr: presetRunIo.stderr,
    });
    assert.equal(presetRunCode, 0, presetRunIo.err);
    const presetRunJson = JSON.parse(presetRunIo.out) as { workflow: string; request: { input: { allowedPaths: string[] }; goal: { acceptance: string[] } } };
    assert.equal(presetRunJson.workflow, 'agent.general-delivery.v1');
    assert.deepEqual(presetRunJson.request.input.allowedPaths, ['docs']);
    assert.deepEqual(presetRunJson.request.goal.acceptance, ['含数据表', '无错别字']);

    // 3. aap run --spec <file.json> --dry-run
    await writeFile(specFile, JSON.stringify({
      goal: '修复空值校验',
      paths: ['src/cli'],
    }));
    const specRunIo = capture();
    const specRunCode = await runCli(['run', '--spec', specFile, '--dry-run', '--json'], {
      env,
      client: fakeClient,
      stdout: specRunIo.stdout,
      stderr: specRunIo.stderr,
    });
    assert.equal(specRunCode, 0, specRunIo.err);
    assert.equal(JSON.parse(specRunIo.out).workflow, 'agent.code-quick-fix.v1');

    // 4. aap preset remove
    const rmIo = capture();
    const rmCode = await runCli(['preset', 'remove', 'weekly-report', '--json'], { env, stdout: rmIo.stdout, stderr: rmIo.stderr });
    assert.equal(rmCode, 0, rmIo.err);
    assert.equal(JSON.parse(rmIo.out).removed, true);

    // 5. aap task retry --wait --auto-accept
    let version = 1;
    let status: TaskDetail['task']['status'] = 'failed';
    let replannedInput: unknown = null;
    const retryClient = {
      async getTask() { return makeFakeTaskDetail({ version, status }); },
      async replanTask(_id: string, body: { version: number; input: unknown }) {
        replannedInput = body.input;
        version = body.version + 1;
        status = 'review';
        return { id: '11111111-2222-3333-4444-555555555555', version, status: 'queued' };
      },
      async *watchTaskEvents() {
        yield { seq: 3, version: 2, kind: 'task.review', at: '2026-11-28T00:05:00Z', data: {} };
      },
      async decideTask() {
        status = 'delivered';
        return { id: '11111111-2222-3333-4444-555555555555', version: 2, status: 'delivered' };
      },
    } as unknown as AapClient;
    const retryIo = capture();
    const retryCode = await runCli(
      ['task', 'retry', '11111111-2222-3333-4444-555555555555', '--input', '{"stageEffort":{"quick":"high"}}', '--wait', '--auto-accept', '--json'],
      { client: retryClient, stdout: retryIo.stdout, stderr: retryIo.stderr },
    );
    assert.equal(retryCode, 0, retryIo.err);
    const retryJson = JSON.parse(retryIo.out) as { previousVersion: number; version: number; autoAccepted: boolean; nextAction: { kind: string } };
    assert.equal(retryJson.previousVersion, 1);
    assert.equal(retryJson.version, 2);
    assert.equal(retryJson.autoAccepted, true);
    assert.equal(retryJson.nextAction.kind, 'done');
    assert.deepEqual((replannedInput as { stageEffort?: { quick?: string } })?.stageEffort, { quick: 'high' });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap capabilities --json 与 aap batch 并发批量交付（含单条容错隔离）', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-batch-test-'));
  const batchFile = join(workDir, 'batch.json');
  const presetsDir = join(workDir, 'presets');
  // batch 内部复用 executeSingleRunSpec，收口后默认写经验：隔离到临时库，避免污染宿主记忆库
  const env = { ...process.env, AAP_PRESETS_DIR: presetsDir, AAP_MEMORY_FILE: join(workDir, 'memories.json') };

  try {
    // 1. aap capabilities --json 离线返回工作流、MCP 与入口契约
    const capIo = capture();
    const capCode = await runCli(['capabilities', '--json'], { env, stdout: capIo.stdout, stderr: capIo.stderr });
    assert.equal(capCode, 0, capIo.err);
    const capJson = JSON.parse(capIo.out) as {
      schemaVersion: number;
      workflows: Array<{ id: string }>;
      mcp: Array<{ name: string }>;
      entryCommands: Record<string, string>;
    };
    assert.equal(capJson.schemaVersion, 1);
    assert.ok(capJson.workflows.some(w => w.id === 'agent.general-delivery.v1'));
    assert.ok(capJson.mcp.some(m => m.name === 'aap_browser_use'));
    assert.ok(capJson.entryCommands.batch);

    // 2. aap batch 并发执行 3 条（2 条成功自动验收 + 1 条故意指定不存在工作流触发单条容错隔离）
    await writeFile(batchFile, JSON.stringify([
      { goal: '修复空值校验', paths: ['src/cli'] },
      { goal: '调研竞品并输出报告文档', workflow: 'agent.general-delivery.v1' },
      { goal: '故意失败项', workflow: 'non.existent.v1' },
    ]));

    let seq = 0;
    const statusById = new Map<string, TaskDetail['task']['status']>();
    const batchClient = {
      async listWorkflows(): Promise<WorkflowInfo[]> {
        return [
          { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
          { id: 'agent.general-delivery.v1', title: '泛任务端到端交付', inputSchema: {}, goalSchema: {} },
        ];
      },
      async createTask() {
        const id = `11111111-2222-3333-4444-55555555550${++seq}`;
        statusById.set(id, 'review');
        return { id, status: 'queued', version: 1 };
      },
      async getTask(id: string) {
        return makeFakeTaskDetail({ id, status: statusById.get(id) ?? 'review' });
      },
      async *watchTaskEvents() {
        yield { seq: 1, version: 1, kind: 'task.review', at: '2026-11-28T00:01:00Z', data: {} };
      },
      async getTaskPreview() {
        return { contentType: 'text/plain', bytes: new TextEncoder().encode('ok') };
      },
      async decideTask(id: string) {
        statusById.set(id, 'delivered');
        return { id, status: 'delivered', version: 1 };
      },
    } as unknown as AapClient;

    const batchIo = capture();
    const batchCode = await runCli(
      ['batch', '--from', batchFile, '--concurrency', '2', '--auto-accept', '--json'],
      { env, client: batchClient, stdout: batchIo.stdout, stderr: batchIo.stderr },
    );
    assert.equal(batchCode, 0, batchIo.err);
    const batchJson = JSON.parse(batchIo.out) as {
      total: number;
      succeeded: number;
      failed: number;
      items: Array<{ ok: boolean; status: string; autoAccepted?: boolean; error?: string }>;
    };
    assert.equal(batchJson.total, 3);
    assert.equal(batchJson.succeeded, 2);
    assert.equal(batchJson.failed, 1);
    assert.equal(batchJson.items[0]?.autoAccepted, true);
    assert.equal(batchJson.items[1]?.autoAccepted, true);
    assert.equal(batchJson.items[2]?.ok, false);
    assert.match(batchJson.items[2]?.error ?? '', /不存在/);

    // 3. aap preset capture --from-task 自动剥离一次性 baseCommit，保留可复用 paths/stageEffort/acceptance
    const captureClient = {
      async getTask() {
        return makeFakeTaskDetail({
          workflow: 'agent.general-delivery.v1',
          title: '竞品分析报告',
          status: 'delivered',
          input: {
            repository: '/tmp/repo',
            baseCommit: 'a'.repeat(40),
            allowedPaths: ['docs/'],
            originalRequest: '调研竞品并输出报告',
            stageEffort: { design: 'high' },
          },
          goal: { objective: '调研竞品并输出报告', acceptance: ['附带数据来源'] },
        });
      },
    } as unknown as AapClient;
    const capPresetIo = capture();
    const capPresetCode = await runCli(
      ['preset', 'capture', 'captured-report', '--from-task', '11111111-2222-3333-4444-555555555555', '--auto-accept', '--json'],
      { env, client: captureClient, stdout: capPresetIo.stdout, stderr: capPresetIo.stderr },
    );
    assert.equal(capPresetCode, 0, capPresetIo.err);
    const captured = JSON.parse(capPresetIo.out) as { spec: { workflow: string; paths: string[]; input: Record<string, unknown>; autoAccept: boolean } };
    assert.equal(captured.spec.workflow, 'agent.general-delivery.v1');
    assert.deepEqual(captured.spec.paths, ['docs/']);
    assert.equal(captured.spec.autoAccept, true);
    assert.equal(captured.spec.input.baseCommit, undefined);
    assert.deepEqual(captured.spec.input.stageEffort, { design: 'high' });

    // 4. aap task wait --auto-accept 挂接等待异步任务并自动验收
    let waitStatus: TaskDetail['task']['status'] = 'review';
    const waitClient = {
      async getTask() { return makeFakeTaskDetail({ status: waitStatus }); },
      async *watchTaskEvents() {
        yield { seq: 1, version: 1, kind: 'task.review', at: '2026-11-28T00:01:00Z', data: {} };
      },
      async decideTask() {
        waitStatus = 'delivered';
        return { id: '11111111-2222-3333-4444-555555555555', version: 1, status: 'delivered' };
      },
    } as unknown as AapClient;
    const waitIo = capture();
    const waitCode = await runCli(
      ['task', 'wait', '11111111-2222-3333-4444-555555555555', '--auto-accept', '--json'],
      { client: waitClient, stdout: waitIo.stdout, stderr: waitIo.stderr },
    );
    assert.equal(waitCode, 0, waitIo.err);
    const waitJson = JSON.parse(waitIo.out) as { status: string; autoAccepted: boolean; nextAction: { kind: string } };
    assert.equal(waitJson.status, 'delivered');
    assert.equal(waitJson.autoAccepted, true);
    assert.equal(waitJson.nextAction.kind, 'done');

    // 5. aap workflow scaffold (quick & general) -> validate -> 合并真实 compileDeliveryCatalog 零报错
    const scaffoldFile = join(workDir, 'local.demo.v1.json');
    const scafIo = capture();
    const scafCode = await runCli(
      ['workflow', 'scaffold', 'local.demo.v1', '--template', 'general', '--title', '自定义调研交付', '--out', scaffoldFile, '--json'],
      { env, stdout: scafIo.stdout, stderr: scafIo.stderr },
    );
    assert.equal(scafCode, 0, scafIo.err);
    const scafJson = JSON.parse(scafIo.out) as { definition: { providers: unknown[]; workflows: unknown[] } };

    const valIo = capture();
    const valCode = await runCli(['workflow', 'validate', scaffoldFile, '--json'], { env, stdout: valIo.stdout, stderr: valIo.stderr });
    assert.equal(valCode, 0, valIo.err);
    assert.equal(JSON.parse(valIo.out).ok, true);

    const baseMerged = await readMergedWorkflowCatalog({ localDir: null, extraCatalogFile: null });
    const compiled = compileDeliveryCatalog({
      t3Providers: [...baseMerged.t3Providers],
      providers: [...baseMerged.providers, ...scafJson.definition.providers],
      workflows: [...baseMerged.workflows.map(w => w.raw), ...scafJson.definition.workflows],
    });
    assert.ok(compiled.some(w => w.key === 'local.demo.v1'));

    // 6. aap run --save-preset --dry-run 顺手沉淀预设
    const saveRunIo = capture();
    const saveRunCode = await runCli(
      ['run', '调研并输出对比报告', '--paths', 'docs/', '--save-preset', 'auto-saved-demo', '--dry-run', '--json'],
      { env, client: batchClient, stdout: saveRunIo.stdout, stderr: saveRunIo.stderr },
    );
    assert.equal(saveRunCode, 0, saveRunIo.err);
    assert.equal(JSON.parse(saveRunIo.out).savedPreset?.name, 'auto-saved-demo');

    // 7. aap task report --out 生成结构化 Markdown 端到端交付报告
    const reportPath = join(workDir, 'delivery-report.md');
    const reportClient = {
      async getTask() { return makeFakeTaskDetail({ status: 'delivered', title: '端到端交付验收测试' }); },
      async getTraceTree() {
        return {
          rootTaskId: '11111111-2222-3333-4444-555555555555',
          truncated: false,
          gaps: [],
          nodes: [],
          externalReceipts: [],
          costSummary: { estimatedRoutingCostMinor: 0, ledgerSettledMinor: 0 },
          executionSummary: { totalDurationMs: 4250, retryCount: 1, deferCount: 0, failedStepCount: 0, totalTokens: 1200, actualLlmCost: 0.02 },
        };
      },
      async getTaskPreview() {
        return { contentType: 'text/plain', bytes: new TextEncoder().encode('final deliverable content') };
      },
    } as unknown as AapClient;
    const repIo = capture();
    const repCode = await runCli(
      ['task', 'report', '11111111-2222-3333-4444-555555555555', '--out', reportPath, '--json'],
      { client: reportClient, stdout: repIo.stdout, stderr: repIo.stderr },
    );
    assert.equal(repCode, 0, repIo.err);
    const repJson = JSON.parse(repIo.out) as { out: string; metrics: { totalDurationMs: number; totalTokens: number } };
    assert.equal(repJson.out, reportPath);
    assert.equal(repJson.metrics.totalDurationMs, 4250);
    assert.equal(repJson.metrics.totalTokens, 1200);
    const md = await readFile(reportPath, 'utf8');
    assert.match(md, /AAP 端到端交付报告：端到端交付验收测试/);
    assert.match(md, /final deliverable content/);

    // 8. aap memory add/search/list -> aap run 自动注入相关经验
    const memFile = join(workDir, 'memories.json');
    const memEnv = { ...env, AAP_MEMORY_FILE: memFile };
    const addMemIo = capture();
    const addMemCode = await runCli(
      ['memory', 'add', '--pattern', 'Windows 子进程隐藏链', '--guidance', '所有子进程必须设 windowsHide: true', '--tags', 'windows,subprocess', '--json'],
      { env: memEnv, stdout: addMemIo.stdout, stderr: addMemIo.stderr },
    );
    assert.equal(addMemCode, 0, addMemIo.err);
    const addedMem = JSON.parse(addMemIo.out) as { id: string };
    assert.ok(addedMem.id.startsWith('mem_'));

    const memRunIo = capture();
    const memRunCode = await runCli(
      ['run', '修复 Windows 子进程弹框问题', '--dry-run', '--json'],
      { env: memEnv, client: batchClient, stdout: memRunIo.stdout, stderr: memRunIo.stderr },
    );
    assert.equal(memRunCode, 0, memRunIo.err);
    const memRunJson = JSON.parse(memRunIo.out) as {
      appliedMemories: Array<{ id: string }>;
      request: { input: { originalRequest: string } };
    };
    assert.equal(memRunJson.appliedMemories.length, 1);
    assert.equal(memRunJson.appliedMemories[0]?.id, addedMem.id);
    assert.match(memRunJson.request.input.originalRequest, /windowsHide: true/);

    // 9. 独立安装版 CLI 缺少 .env 时，自动以含 .env 的当前工作目录作为宿主机运行根
    const snapPlatform = join(workDir, 'updates', 'snapshots', 'v0.1.23', 'platform');
    const snapLauncher = join(snapPlatform, 'scripts', 'windows.pyw');
    const hostDir = join(workDir, 'host-repo');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(snapPlatform, 'scripts'), { recursive: true });
    await mkdir(hostDir, { recursive: true });
    await writeFile(snapLauncher, '# stub\n');
    await writeFile(join(hostDir, '.env'), 'AAP_PORT=8786\n');
    const prevCwd = process.cwd();
    try {
      process.chdir(hostDir);
      const cleanEnv = { ...process.env };
      delete cleanEnv.AAP_LAUNCHER_ROOT;
      const resolvedHost = resolveServiceHostRoot(snapLauncher, cleanEnv);
      assert.equal(resolvedHost.toLowerCase(), hostDir.toLowerCase());
    } finally {
      process.chdir(prevCwd);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap run --scale（Best-of-N 择优与 Race 竞速）及 agent.swarm-delivery.v1 推荐', async (t) => {
  // 收口后自动学习默认开启：隔离记忆库，避免污染宿主 ~/.local/share/aap
  const memDir = await mkdtemp(join(tmpdir(), 'aap-scale-memory-'));
  t.after(() => rm(memDir, { recursive: true, force: true }));
  const scaleEnv = { ...process.env, AAP_MEMORY_FILE: join(memDir, 'memories.json') };
  // 1. 蜂群工作流自动推荐命中 agent.swarm-delivery.v1
  const swarmRecIo = capture();
  const swarmRecCode = await runCli(
    ['workflow', 'recommend', '用蜂群多视角并行评审重构核心调度模块', '--local', '--json'],
    { stdout: swarmRecIo.stdout, stderr: swarmRecIo.stderr },
  );
  assert.equal(swarmRecCode, 0, swarmRecIo.err);
  const swarmRecJson = JSON.parse(swarmRecIo.out) as { recommended: { id: string } | null };
  assert.equal(swarmRecJson.recommended?.id, 'agent.swarm-delivery.v1');

  // 2. --scale 3 --scale-strategy best --auto-accept：候选 #1 失败，#2 review 有额外重试，#3 零重试且 readyToMerge 胜出并自动归档落选者
  const workflows: WorkflowInfo[] = [
    { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
    { id: 'agent.swarm-delivery.v1', title: '蜂群并行评审高可靠交付', inputSchema: {}, goalSchema: {} },
  ];
  let seq = 0;
  const acceptedIds: string[] = [];
  const archivedIds: string[] = [];
  const taskStates = new Map<string, TaskDetail>();

  const scaleClient = {
    async listWorkflows() { return workflows; },
    async createTask(body: { title: string; workflow: string; input: Record<string, unknown> }) {
      seq += 1;
      const id = `00000000-0000-4000-8000-00000000000${seq}`;
      if (seq === 1) {
        taskStates.set(id, makeFakeTaskDetail({ id, title: body.title, status: 'failed' }));
      } else if (seq === 2) {
        taskStates.set(id, makeFakeTaskDetail({ id, title: body.title, status: 'review' }, {
          steps: [{ id: 's2', version: 1, key: 'quick', status: 'done', attempt: 3, upstreamIds: [], error: null, output: null }],
        }));
      } else {
        taskStates.set(id, makeFakeTaskDetail({ id, title: body.title, status: 'review' }));
      }
      return { id, status: 'queued', version: 1 };
    },
    async getTask(id: string) {
      return taskStates.get(id)!;
    },
    async *watchTaskEvents(id: string) {
      const detail = taskStates.get(id)!;
      yield { seq: 1, version: 1, kind: detail.task.status === 'failed' ? 'task.failed' : 'task.review', at: '2026-11-28T00:01:00.000Z', data: {} };
    },
    async getTaskPreview(id: string) {
      const ready = id.endsWith('3');
      return {
        contentType: 'application/json',
        bytes: new TextEncoder().encode(JSON.stringify({ readyToMerge: ready, summary: `preview-${id.slice(-1)}` })),
      };
    },
    async decideTask(id: string) {
      acceptedIds.push(id);
      const prev = taskStates.get(id)!;
      taskStates.set(id, { ...prev, task: { ...prev.task, status: 'delivered' } });
      return { id, status: 'delivered', version: 1 };
    },
    async archiveTask(id: string) {
      archivedIds.push(id);
      return { id, status: 'archived', archivedAt: '2026-11-28T00:02:00.000Z' };
    },
  } as unknown as AapClient;

  // dry-run 预览 3 路缩放
  const dryIo = capture();
  const dryCode = await runCli(
    ['run', '修复并发锁竞争问题', '--scale', '3', '--scale-strategy', 'best', '--dry-run', '--json'],
    { client: scaleClient, stdout: dryIo.stdout, stderr: dryIo.stderr },
  );
  assert.equal(dryCode, 0, dryIo.err);
  const dryJson = JSON.parse(dryIo.out) as { scale: number; scaleStrategy: string; candidates: Array<{ index: number }> };
  assert.equal(dryJson.scale, 3);
  assert.equal(dryJson.scaleStrategy, 'best');
  assert.equal(dryJson.candidates.length, 3);

  // best 策略自动择优 #3，自动 accept #3 并归档 #1 和 #2
  const bestIo = capture();
  const bestCode = await runCli(
    ['run', '修复并发锁竞争问题', '--scale', '3', '--scale-strategy', 'best', '--auto-accept', '--json'],
    { env: scaleEnv, client: scaleClient, stdout: bestIo.stdout, stderr: bestIo.stderr },
  );
  assert.equal(bestCode, 0, bestIo.err);
  const bestJson = JSON.parse(bestIo.out) as {
    scale: number;
    autoAccepted: boolean;
    winner: { index: number; taskId: string; status: string };
    archivedLosers: string[];
    candidates: Array<{ index: number; score: number }>;
  };
  assert.equal(bestJson.scale, 3);
  assert.equal(bestJson.autoAccepted, true);
  assert.equal(bestJson.winner.index, 3);
  assert.equal(bestJson.winner.status, 'delivered');
  assert.deepEqual(acceptedIds, ['00000000-0000-4000-8000-000000000003']);
  assert.equal(bestJson.archivedLosers.length, 2);
  assert.equal(archivedIds.length, 2);

  // 非法参数边界拦截
  const badScaleIo = capture();
  assert.equal(await runCli(['run', '测试', '--scale', '9', '--json'], { client: scaleClient, stdout: badScaleIo.stdout, stderr: badScaleIo.stderr }), 2);
  const badStratIo = capture();
  assert.equal(await runCli(['run', '测试', '--scale', '2', '--scale-strategy', 'invalid', '--json'], { client: scaleClient, stdout: badStratIo.stdout, stderr: badStratIo.stderr }), 2);

  // 3. aap service restart 一键优雅重启（先 stop 再 start）
  const launcherCalls: string[][] = [];
  const restartIo = capture();
  const restartCode = await runCli(['service', 'restart', '--json'], {
    stdout: restartIo.stdout,
    stderr: restartIo.stderr,
    runLauncher: async (launcherArgs) => {
      launcherCalls.push([...launcherArgs]);
      const isStop = launcherArgs[0] === 'service-stop';
      return {
        exitCode: 0,
        stdout: JSON.stringify(isStop ? { ok: true, stopped: true } : { ok: true, ready: true }),
        stderr: '',
      };
    },
  });
  assert.equal(restartCode, 0, restartIo.err);
  assert.deepEqual(launcherCalls, [['service-stop'], ['service-start']]);
  const restartJson = JSON.parse(restartIo.out) as { ok: boolean; restarted: boolean };
  assert.equal(restartJson.ok, true);
  assert.equal(restartJson.restarted, true);
});

test('aap task cancel：短 ID 解析、幂等重放、原因透传与终端冲突', async () => {
  const fullId = 'abcd1234-0000-4000-8000-000000000001';
  const cancelCalls: { id: string; options?: { reason?: string } }[] = [];
  const cancelledIds = new Set<string>();
  const cancelClient = {
    async findTasksByPrefix(prefix: string) {
      assert.equal(prefix, 'abcd1234');
      return [{ id: fullId, title: '取消目标' }];
    },
    async cancelTask(id: string, options?: { reason?: string }) {
      cancelCalls.push({ id, ...(options ? { options } : {}) });
      if (cancelledIds.has(id)) {
        return {
          id, status: 'rejected', version: 1, cancelled: false, alreadyCancelled: true,
          supersededStepIds: [], eventSeq: 4,
        };
      }
      cancelledIds.add(id);
      return {
        id, status: 'rejected', version: 1, cancelled: true, alreadyCancelled: false,
        supersededStepIds: ['step-a', 'step-b'], eventSeq: 3,
      };
    },
  } as unknown as AapClient;

  // 1. 短 ID 前缀被解析成完整 UUID，--reason 透传到 SDK
  const firstIo = capture();
  const firstCode = await runCli(
    ['task', 'cancel', 'abcd1234', '--reason', '竞速落败，回收 Worker', '--json'],
    { client: cancelClient, stdout: firstIo.stdout, stderr: firstIo.stderr },
  );
  assert.equal(firstCode, 0, firstIo.err);
  const first = JSON.parse(firstIo.out) as {
    id: string; status: string; cancelled: boolean; alreadyCancelled: boolean; supersededStepIds: string[];
  };
  assert.equal(first.id, fullId);
  assert.equal(first.status, 'rejected');
  assert.equal(first.cancelled, true);
  assert.equal(first.alreadyCancelled, false);
  assert.deepEqual(first.supersededStepIds, ['step-a', 'step-b']);
  assert.deepEqual(cancelCalls, [{ id: fullId, options: { reason: '竞速落败，回收 Worker' } }]);

  // 2. 再次取消同一任务：幂等返回 alreadyCancelled=true，退出码仍为 0
  const againIo = capture();
  const againCode = await runCli(['task', 'cancel', fullId, '--json'], {
    client: cancelClient,
    stdout: againIo.stdout,
    stderr: againIo.stderr,
  });
  assert.equal(againCode, 0, againIo.err);
  const again = JSON.parse(againIo.out) as { cancelled: boolean; alreadyCancelled: boolean };
  assert.equal(again.cancelled, false);
  assert.equal(again.alreadyCancelled, true);

  // 3. 不传 --reason 时绝不发送 reason 字段（空串会被服务端当成真实原因记录下来）
  assert.equal(cancelCalls[1]?.options?.reason, undefined);

  // 4. 完全省略 --reason 的文本输出不出现空「取消原因：」
  const textIo = capture();
  assert.equal(await runCli(['task', 'cancel', fullId], {
    client: cancelClient, stdout: textIo.stdout, stderr: textIo.stderr,
  }), 0);
  assert.match(textIo.out, /此前已取消/);
  assert.doesNotMatch(textIo.out, /取消原因：/);

  // 5. 服务端对终态（delivered/failed）的 409 冲突原样上抛为 ApiError（退出码 3），不在本地吞掉
  const conflictClient = {
    async cancelTask() {
      throw new ApiError(409, '只有 queued、running 或 review 状态的任务可以取消，任务已交付。');
    },
  } as unknown as AapClient;
  const conflictIo = capture();
  const conflictCode = await runCli(['task', 'cancel', fullId, '--json'], {
    client: conflictClient,
    stdout: conflictIo.stdout,
    stderr: conflictIo.stderr,
  });
  assert.equal(conflictCode, 3, '终态取消冲突必须透传为退出码 3');
  assert.match(conflictIo.err, /只有 queued、running 或 review/);

  // 6. 缺少任务 ID 时是用法错误（退出码 2）
  const missingIo = capture();
  assert.equal(await runCli(['task', 'cancel', '--json'], {
    client: cancelClient, stdout: missingIo.stdout, stderr: missingIo.stderr,
  }), 2);
});

test('aap run --scale-strategy race：胜出后尽力取消未收口落败候选，取消失败不阻断交付', async (t) => {
  // 胜出候选收口后默认自动学习：隔离记忆库，避免污染宿主 ~/.local/share/aap
  const memDir = await mkdtemp(join(tmpdir(), 'aap-race-memory-'));
  t.after(() => rm(memDir, { recursive: true, force: true }));
  const raceEnv = { ...process.env, AAP_MEMORY_FILE: join(memDir, 'memories.json') };
  const workflows: WorkflowInfo[] = [
    { id: 'agent.code-quick-fix.v1', title: '代码快速修复', inputSchema: {}, goalSchema: {} },
  ];
  let seq = 0;
  const winnerId = '00000000-0000-4000-8000-000000000001';
  const slowLoserId = '00000000-0000-4000-8000-000000000002';
  const failingCancelLoserId = '00000000-0000-4000-8000-000000000003';
  const taskStates = new Map<string, TaskDetail>();
  const cancelled: { id: string; reason?: string }[] = [];

  const raceClient = {
    async listWorkflows() { return workflows; },
    async createTask(body: { title: string }) {
      seq += 1;
      const id = `00000000-0000-4000-8000-00000000000${seq}`;
      // 只有 #1 立即收口为可验收；#2 / #3 停在 running，模拟被竞速中止等待的落败候选。
      taskStates.set(id, makeFakeTaskDetail({ id, title: body.title, status: seq === 1 ? 'review' : 'running' }, {
        delivery: seq === 1 ? { sha256: 'a'.repeat(64), previewUrl: `/api/v1/tasks/${id}/preview` } : null,
      }));
      return { id, status: 'queued', version: 1 };
    },
    async getTask(id: string) {
      return taskStates.get(id)!;
    },
    async *watchTaskEvents(id: string, options?: { signal?: AbortSignal }) {
      // 胜出候选立刻给出 review 事件；落败候选一直等到被竞速中止，
      // 或 800ms 兜底（best 策略下没有 abort，避免用例白等整个 --timeout-ms）。
      if (id === winnerId) {
        yield { seq: 1, version: 1, kind: 'task.review', at: '2026-11-28T00:01:00.000Z', data: {} };
        return;
      }
      await new Promise<void>(resolve => {
        if (options?.signal?.aborted) return resolve();
        options?.signal?.addEventListener('abort', () => resolve(), { once: true });
        setTimeout(resolve, 800).unref?.();
      });
      return;
    },
    async getTaskPreview() {
      return { contentType: 'application/json', bytes: new TextEncoder().encode(JSON.stringify({ readyToMerge: true })) };
    },
    async cancelTask(id: string, options?: { reason?: string }) {
      cancelled.push({ id, ...(options?.reason !== undefined ? { reason: options.reason } : {}) });
      if (id === failingCancelLoserId) throw new ApiError(409, '任务已进入交付终态，无法取消。');
      const prev = taskStates.get(id)!;
      taskStates.set(id, { ...prev, task: { ...prev.task, status: 'rejected' } });
      return {
        id, status: 'rejected', version: 1, cancelled: true, alreadyCancelled: false,
        supersededStepIds: ['step-x'], eventSeq: 2,
      };
    },
    async archiveTask(id: string) {
      return { id, status: 'rejected', archivedAt: '2026-11-28T00:02:00.000Z' };
    },
  } as unknown as AapClient;

  const io = capture();
  const code = await runCli(
    ['run', '竞速回收资源', '--scale', '3', '--scale-strategy', 'race', '--timeout-ms', '5000', '--json'],
    { env: raceEnv, client: raceClient, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0, io.err);
  const out = JSON.parse(io.out) as {
    scaleStrategy: string;
    winner: { taskId: string; status: string };
    cancelledLosers: string[];
    cancelledLoserErrors: Array<{ taskId: string; error: string }>;
    candidates: Array<{ taskId: string; cancelled?: boolean; status: string }>;
  };
  assert.equal(out.scaleStrategy, 'race');
  assert.equal(out.winner.taskId, winnerId);
  assert.equal(out.winner.status, 'review');

  // 胜出者本身绝不被取消；两个非终态落败候选都被尽力取消（一个成功、一个失败）
  assert.ok(!out.cancelledLosers.includes(winnerId));
  assert.deepEqual(out.cancelledLosers, [slowLoserId]);
  assert.equal(out.cancelledLoserErrors.length, 1);
  assert.equal(out.cancelledLoserErrors[0]?.taskId, failingCancelLoserId);
  assert.match(out.cancelledLoserErrors[0]?.error ?? '', /无法取消/);
  assert.deepEqual(cancelled.map(item => item.id).sort(), [slowLoserId, failingCancelLoserId].sort());
  // 取消原因带上胜出候选，便于排障时定位是哪一路赢了
  for (const item of cancelled) assert.match(item.reason ?? '', /竞速胜出候选 00000000-0000-4000-8000-000000000001/);
  // 成功取消的候选在 candidates 里标注 cancelled: true
  assert.equal(out.candidates.find(c => c.taskId === slowLoserId)?.cancelled, true);
  assert.equal(out.candidates.find(c => c.taskId === failingCancelLoserId)?.cancelled, undefined);

  // best 策略下不触发取消：同样的客户端，落败候选只是归档
  const bestIo = capture();
  const bestCode = await runCli(
    ['run', '择优不取消', '--scale', '2', '--scale-strategy', 'best', '--timeout-ms', '5000', '--json'],
    { env: raceEnv, client: raceClient, stdout: bestIo.stdout, stderr: bestIo.stderr },
  );
  assert.equal(bestCode, 0, bestIo.err);
  const bestOut = JSON.parse(bestIo.out) as { cancelledLosers?: string[] };
  assert.equal(bestOut.cancelledLosers, undefined, 'best 策略回执不应出现 cancelledLosers');
  assert.equal(cancelled.length, 2, 'best 策略不得额外调用 cancelTask');
});

test('waitForTaskOutcome：忽略 delivery.reconciling 续租中间态，直至真正到达终态或取消', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  let stage: 'reconciling' | 'cancelled' = 'reconciling';
  const fakeClient = {
    async getTask() {
      if (stage === 'reconciling') {
        return {
          ...makeFakeTaskDetail({ id, status: 'queued' }),
          deliveryProgress: { state: 'reconciling' as const, stage: 'quick', reason: '等待 T3 交回回执' },
        };
      }
      return makeFakeTaskDetail({ id, status: 'rejected' });
    },
    async *watchTaskEvents() {
      yield { seq: 2, kind: 'delivery.reconciling', version: 1, data: {}, at: '2026-11-28T00:00:01Z' };
      stage = 'cancelled';
      yield { seq: 3, kind: 'task.cancelled', version: 1, data: {}, at: '2026-11-28T00:00:02Z' };
    },
  };
  const detail = await waitForTaskOutcome(fakeClient, id);
  assert.equal(detail.task.status, 'rejected');
});
