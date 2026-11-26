import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import { compileDeliveryCatalog, QUICK_FIX, resolveT3ThreadOptions, snapshotWorkflow, type WorkflowSnapshot } from '../src/delivery/composition.ts';
import { analyzeArchivedTraces, readArchivedTraces } from '../src/cli/commands/trace.ts';
import {
  inspectWorkflowCatalog,
  installLocalWorkflowFile,
  loadWorkflowSnapshots,
  removeLocalWorkflow,
  setWorkflowEnabled,
} from '../src/delivery/workflow-catalog.ts';
import { acceptsDeliveryInput, codeDeliveryInput, CODE_DELIVERY, type StageReceipt } from '../src/delivery/protocol.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgTraceTree } from '../src/postgres/trace-tree.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { createApi } from '../src/server/http.ts';

async function catalogue() {
  return JSON.parse(await readFile(new URL('../docs/examples/code-delivery-catalog.json', import.meta.url), 'utf8'));
}

test('发布门禁允许三条直接业务分支并拦截第四条，Provider 替换需满足能力', async () => {
  const raw = await catalogue();
  const standard = raw.workflows[1];
  const addBranch = (name: string) => {
    standard.nodes[0].branches.push({ to: name, when: name });
    standard.nodes.splice(1, 0, { ...standard.nodes.find((node: { key: string }) => node.key === 'develop-direct'), key: name });
    standard.nodes.find((node: { key: string }) => node.key === 'review').needs.push(name);
  };
  addBranch('third');
  assert.equal(compileDeliveryCatalog(raw)[1]?.nodes[0]?.branches?.length, 3);
  addBranch('fourth');
  assert.throws(() => compileDeliveryCatalog(raw), /最多 3 个直接业务分支/);

  const revised = await catalogue();
  const [original] = compileDeliveryCatalog(revised);
  revised.t3Providers.push({ ...revised.t3Providers[1], revision: 2, effort: 'low' });
  revised.workflows[0].nodes[0].t3 = { key: 't3-code-single', revision: 2 };
  const [replacement] = compileDeliveryCatalog(revised);
  assert.notEqual(original?.id, replacement?.id);
  assert.equal(original?.nodes[0]?.t3.effort, 'medium');
  assert.equal(replacement?.nodes[0]?.t3.effort, 'low');
  revised.workflows[0].nodes[0].t3 = { key: 't3-code-standard', revision: 1 };
  assert.throws(() => compileDeliveryCatalog(revised), /缺少阶段所需能力/);
});

const database = process.env.AAP_TEST_DATABASE_URL;

test('隔离 PostgreSQL 暂停实例跨 Worker 版本固定快照，旧新任务同跑且 Trace 可区分', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const schema = 'aap_compose_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema });
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-compose-test-')));
  const repo = join(temp, 'repo');
  const artifactDir = join(temp, 'artifacts');
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    await migrate(pool);
    await mkdir(repo);
    await mkdir(artifactDir);
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.name', 'AAP Test']);
    await runGit(repo, ['config', 'user.email', 'aap-test@example.invalid']);
    await writeFile(join(repo, 'sample.txt'), 'base\n');
    await runGit(repo, ['add', '--', 'sample.txt']);
    await runGit(repo, ['commit', '-qm', 'fixture']);
    const baseCommit = await runGit(repo, ['rev-parse', 'HEAD']);
    const tasks = new PgTasks(pool);
    const registry = new PgWorkerRegistry(pool);
    const boot = async (snapshots: WorkflowSnapshot[]) => {
      await app?.close();
      app = await createApi(tasks, null, { port: 9786, artifactDir, traceTree: new PgTraceTree(pool), workflows: snapshots.map(snapshot => ({
        title: snapshot.title, inputSchema: codeDeliveryInput, flow: snapshotWorkflow(snapshot), accepts: acceptsDeliveryInput,
      })) });
      return createClient({ baseUrl: 'http://127.0.0.1:9786', fetch: (async (url, options) => {
        const target = new URL(String(url));
        const res = await app!.inject({ url: target.pathname + target.search,
          method: (options?.method ?? 'GET') as 'GET' | 'POST',
          headers: { ...Object.fromEntries(new Headers(options?.headers)), host: target.host },
          ...(typeof options?.body === 'string' ? { payload: options.body } : {}) });
        return new Response(res.body, { status: res.statusCode, headers: { 'content-type': res.headers['content-type'] ?? 'application/json' } });
      }) as typeof fetch });
    };
    const raw = await catalogue();
    for (const role of raw.providers.filter((role: { stage: string }) => role.stage === 'develop')) role.verifyChecks = ['check', 'build'];
    const snapshots = compileDeliveryCatalog(raw);
    const first = snapshots.find(snapshot => snapshot.key === CODE_DELIVERY)!;
    let client = await boot(snapshots);
    const goal = { objective: '更新输出', acceptance: ['符合任务目标'] };
    const request = { title: '走指定分支', workflow: CODE_DELIVERY, goal,
      input: { repository: 'aap', baseCommit, allowedPaths: ['sample.txt'], originalRequest: '验证 DAG' } };
    const id = randomUUID();
    await client.createTask(request, id);
    const freshId = randomUUID();
    let newest: WorkflowSnapshot;
    const started: string[] = [];
    const freshStarted: string[] = [];
    const hostChecks: string[] = [];
    let asked = false;
    const transport = (provider: WorkflowSnapshot['nodes'][number]['t3']): DeliveryTransport => ({
      profile: 'fixture', register: async () => 'fixture', find: async () => undefined,
      poll: async () => 'settled',
      async start(cwd) {
        const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8'));
        const key: string = job.payload.node;
        const isNew = job.expected.taskId === freshId;
        const snapshot = isNew ? newest : first;
        (isNew ? freshStarted : started).push(key);
        const node = snapshot.nodes.find(node => node.key === key)!;
        assert.equal(job.payload.snapshotId, snapshot.id);
        assert.deepEqual(provider, node.t3);
        assert.deepEqual(job.instructions, node.instructions);
        assert.deepEqual(job.acceptanceCriteria, [{ id: 'AC-1', requirement: '符合任务目标' }]);
        assert.equal(job.receiptSchema.properties.attemptId.const, job.expected.attemptId);
        const receipt: StageReceipt = { ...job.expected, verdict: 'passed', summary: 'fixture', evidence: ['真实 Git 证据'],
          ...(job.candidateSha ? { candidateSha: job.candidateSha } : {}) };
        switch (receipt.stage) {
          case 'design':
            receipt.plan = '改局部文本';
            receipt.verification = ['验证目标文本'];
            if (isNew) receipt.deliveryPath = 'direct';
            else {
              if (asked) receipt.deliveryPath = started.includes('review') ? 'direct' : 'compatible';
              asked = true;
            }
            break;
          case 'develop':
            await writeFile(join(cwd, 'sample.txt'), key);
            await runGit(cwd, ['add', '--', 'sample.txt']);
            await runGit(cwd, ['commit', '-qm', key]);
            receipt.candidateSha = await runGit(cwd, ['rev-parse', 'HEAD']);
            break;
          case 'review': {
            const blocked = !isNew && key === 'review' && !started.includes('develop-direct');
            assert.equal(job.reviewScope.baseSha, baseCommit);
            assert.equal(job.reviewScope.targetCommitSha, job.candidateSha);
            assert.deepEqual(job.reviewScope.changedFiles, ['sample.txt']);
            if (blocked) receipt.verdict = 'needs_rework';
            receipt.reviewOutcome = { schema: 'code-review-v1', baseSha: baseCommit, targetCommitSha: job.candidateSha,
              readyToMerge: !blocked, p0Findings: blocked ? [{ file: 'sample.txt', reason: '需要重新选择路径' }] : [],
              p1Findings: [], summary: '复核指定提交' };
            if (key === 'verify-compatible') assert.ok(!job.payload.upstreams['develop-direct']);
            break;
          }
          case 'accept':
            receipt.criteria = [{ id: 'AC-1', passed: true, evidence: '候选经检验' }];
            assert.ok(!job.payload.upstreams['develop-compatible']);
            break;
        }
        await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt));
        return randomUUID();
      },
    });
    const worker = async () => {
      const caps = codeDeliveryCapabilities({ tasks, repoRoot: repo, artifactDir, composedTransport: transport,
        checkRunner: async check => { hostChecks.push(check); } });
      const workerId = 'compose-' + randomUUID();
      await registry.registerOrHeartbeat({ workerId, host: 'fixture', pid: process.pid, maxConcurrency: 2, capabilities: [...caps.keys()] });
      return {
        claim: () => registry.claimFairStep({ workerId, leaseMs: 90_000 }),
        run: async (claim: NonNullable<Awaited<ReturnType<typeof registry.claimFairStep>>>) => {
          const output = await caps.get(claim.capability)!(claim, new AbortController().signal);
          assert.equal(await tasks.finish(claim, { output }), true);
        },
      };
    };
    const previousWorker = await worker();
    const initial = await previousWorker.claim();
    assert.ok(initial);
    await previousWorker.run(initial);
    const paused = await client.getTask(id);
    assert.equal(paused.deliveryProgress?.state, 'waiting_for_user');
    assert.equal(await previousWorker.claim(), null);

    raw.workflows[1].revision += 1;
    for (const provider of raw.t3Providers) { provider.revision += 1; provider.effort = 'low'; }
    for (const provider of raw.providers) {
      provider.revision += 1;
      provider.defaultT3.revision += 1;
      provider.rolePrompt += ' 新版';
    }
    for (const workflow of raw.workflows) for (const node of workflow.nodes) {
      node.provider.revision += 1;
      if (node.t3) node.t3.revision += 1;
    }
    const revised = compileDeliveryCatalog(raw);
    newest = revised.find(snapshot => snapshot.key === CODE_DELIVERY)!;
    client = await boot(revised);
    assert.equal((await client.listWorkflows()).find(flow => flow.id === CODE_DELIVERY)?.snapshotId, newest.id);
    assert.notEqual(newest.id, first.id);
    assert.equal((await client.createTask(request, id)).id, id);
    const pending = await client.getTask(id);
    assert.equal(pending.workflowSnapshotId, first.id);
    assert.deepEqual(pending.task.input, request.input);
    assert.equal(pending.deliveryProgress?.attemptId, paused.deliveryProgress?.attemptId);

    const active = await worker();
    await Promise.all([
      client.answerTaskEscalation(id, { questionId: paused.deliveryProgress.attemptId!, version: 1, answer: '走兼容路径' }),
      client.createTask({ ...request, title: '新版同一流程' }, freshId),
    ]);
    const claims = await Promise.all([active.claim(), active.claim()]);
    assert.deepEqual(new Set(claims.map(claim => claim?.taskId)), new Set([id, freshId]));
    for (const claim of claims) await active.run(claim!);
    for (let iteration = 0; iteration < 15; iteration++) {
      const states = await Promise.all([client.getTask(id), client.getTask(freshId)]);
      if (states.every(state => state.task.status === 'delivered')) break;
      const claim = await active.claim();
      assert.ok(claim);
      await active.run(claim);
    }
    const done = await client.getTask(id);
    assert.equal(done.task.status, 'delivered');
    assert.deepEqual(started, ['design', 'design', 'develop-compatible', 'verify-compatible', 'review',
      'design', 'develop-direct', 'review', 'accept']);
    assert.deepEqual(done.steps.filter(s => s.skipped).map(s => s.key), ['develop-compatible', 'verify-compatible']);
    assert.deepEqual(done.events.filter(e => e.kind === 'delivery.branch_selected').map(e => e.data.path), ['compatible', 'direct']);
    assert.equal(done.workflowSnapshotId, first.id);
    const preview = JSON.parse(new TextDecoder().decode((await client.getTaskPreview(id, 1)).bytes));
    assert.ok(preview.candidateSha);
    assert.equal(preview.candidateSha, preview.stages.review.candidateSha);
    assert.equal(preview.candidateSha, preview.stages.accept.candidateSha);
    assert.equal(preview.snapshotId, first.id);
    assert.deepEqual(hostChecks, ['build', 'check', 'build', 'check', 'build', 'check']);
    assert.equal(preview.stages.review.reviewOutcome.targetCommitSha, preview.candidateSha);
    assert.deepEqual(preview.stages.review.reviewOutcome.p0Findings, []);
    const trace = await client.getTraceTree(id, { includeInput: true });
    assert.deepEqual(trace.nodes[0]?.frozenInput, request.input);
    assert.equal((await client.getTask(freshId)).task.status, 'delivered');
    assert.deepEqual(freshStarted, ['design', 'develop-direct', 'review', 'accept']);
    for (const [task, snapshot] of [[id, first], [freshId, newest]] as const) {
      const instance = (await client.getTraceTree(task)).nodes[0]?.workflowSnapshot;
      assert.equal(instance?.id, snapshot.id);
      assert.equal(instance?.revision, snapshot.revision);
      assert.deepEqual(instance?.stages.map(stage => [stage.key, stage.provider.revision,
        stage.executionProvider?.revision, stage.executionProvider?.effort]), snapshot.nodes.map(node =>
        [node.key, node.provider.revision, node.t3.revision, node.t3.effort]));
    }
    assert.equal(trace.nodes[0]?.codeArtifacts.commitSha, preview.candidateSha);
    assert.equal(trace.nodes[0]?.codeArtifacts.reviewReadyToMerge, true);
    assert.equal(trace.nodes[0]?.codeArtifacts.p0Count, 0);
    assert.ok((await client.listWorkflows()).some(flow => flow.id === QUICK_FIX));
  } finally {
    await app?.close();
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
    if (!basename(temp).startsWith('aap-compose-test-') || dirname(temp).toLowerCase() !== (await realpath(tmpdir())).toLowerCase()) {
      throw new Error('测试清理目标不在预期目录。');
    }
    await rm(temp, { recursive: true, force: true });
  }
});

test('两层工作流目录：加载仓库共享 workflows/，本机目录同 key 覆盖共享，且 API 关闭旧内置', async () => {
  const sharedSnapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
  assert.deepEqual(
    sharedSnapshots.map(item => item.key),
    [QUICK_FIX, CODE_DELIVERY, 'agent.trace-optimize.v1'],
  );

  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-wf-layers-')));
  const sharedDir = join(temp, 'shared');
  const localDir = join(temp, 'local');
  try {
    await mkdir(sharedDir);
    await mkdir(localDir);
    const base = await catalogue();
    await writeFile(join(sharedDir, '01-shared.json'), JSON.stringify(base));
    await writeFile(join(localDir, '01-override.json'), JSON.stringify({
      t3Providers: [
        { ...base.t3Providers[1], effort: 'low' },
      ],
      workflows: [
        { ...base.workflows[0], title: '本机覆盖后的快速修复' },
      ],
    }));

    const merged = await loadWorkflowSnapshots({ sharedDir, localDir, extraCatalogFile: null });
    assert.deepEqual(merged.map(item => item.key), [QUICK_FIX, CODE_DELIVERY]);
    const quick = merged.find(item => item.key === QUICK_FIX)!;
    assert.equal(quick.title, '本机覆盖后的快速修复');
    assert.equal(quick.nodes[0]?.t3.effort, 'low');

    // 本机按需禁用/重新启用内置共享工作流
    await setWorkflowEnabled(CODE_DELIVERY, false, { sharedDir, localDir, extraCatalogFile: null });
    const afterDisable = await loadWorkflowSnapshots({ sharedDir, localDir, extraCatalogFile: null });
    assert.deepEqual(afterDisable.map(item => item.key), [QUICK_FIX]);
    const inspected = await inspectWorkflowCatalog({ sharedDir, localDir, extraCatalogFile: null });
    assert.equal(inspected.workflows.find(w => w.id === CODE_DELIVERY)?.enabled, false);
    assert.equal(inspected.workflows.find(w => w.id === QUICK_FIX)?.source, 'override');
    await setWorkflowEnabled(CODE_DELIVERY, true, { sharedDir, localDir, extraCatalogFile: null });

    // 本机新增自定义本地工作流并移除
    const customSrc = join(temp, 'custom-local.json');
    await writeFile(customSrc, JSON.stringify({
      workflows: [
        { ...base.workflows[0], key: 'local.custom-fix.v1', title: '本机自定义修复' },
      ],
    }));
    const added = await installLocalWorkflowFile(customSrc, { sharedDir, localDir, extraCatalogFile: null });
    assert.deepEqual(added.workflowIds, ['local.custom-fix.v1']);
    const withLocal = await inspectWorkflowCatalog({ sharedDir, localDir, extraCatalogFile: null });
    assert.equal(withLocal.workflows.find(w => w.id === 'local.custom-fix.v1')?.source, 'local');
    await removeLocalWorkflow('local.custom-fix.v1', { sharedDir, localDir, extraCatalogFile: null });
    const afterRemove = await inspectWorkflowCatalog({ sharedDir, localDir, extraCatalogFile: null });
    assert.equal(afterRemove.workflows.find(w => w.id === 'local.custom-fix.v1'), undefined);

    // 通用产品契约允许非 aap 仓库标识与任务级 stageEffort 动态覆写
    assert.equal(acceptsDeliveryInput({
      originalRequest: '通用仓库修复',
      repository: 'my-business-repo',
      baseCommit: 'a'.repeat(40),
      allowedPaths: ['src/app.ts'],
      stageEffort: { design: 'xhigh', review: 'xhigh', quick: 'low' },
    }), true);

    // 验证 T3 智能路由选项解析：GPT 默认开 fast + reasoningEffort，非 GPT 不开 fast + effort，支持任务级覆写
    assert.deepEqual(
      resolveT3ThreadOptions({ instance: 'codex', model: 'gpt-6.2-sol', effort: 'high' }),
      { reasoningEffort: 'high', serviceTier: 'priority' },
    );
    assert.deepEqual(
      resolveT3ThreadOptions({ instance: 'codex', model: 'gpt-6.2-sol', effort: 'high', fast: false }),
      { reasoningEffort: 'high', serviceTier: 'default' },
    );
    assert.deepEqual(
      resolveT3ThreadOptions({ instance: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, 'xhigh'),
      { reasoningEffort: 'xhigh', serviceTier: 'priority' },
    );
    assert.deepEqual(
      resolveT3ThreadOptions({ instance: 'claude-gemini4-neon', model: 'opendesign-gemini-4-neon', effort: 'high' }),
      { effort: 'high' },
    );
    assert.deepEqual(
      resolveT3ThreadOptions({ instance: 'claude-dsv41', model: 'deepseek-v4.1-flash', effort: 'high' }, 'low'),
      { effort: 'low' },
    );

    // 验证仓库内置共享工作流的默认智能路由绑定（Codex 主力设计/开发、Gemini 精准交叉评审、DeepSeek 90 并发快修/复测/验收）
    const sharedDelivery = sharedSnapshots.find(item => item.key === CODE_DELIVERY)!;
    const nodeByKey = new Map(sharedDelivery.nodes.map(n => [n.key, n]));
    assert.equal(nodeByKey.get('design')?.t3.instance, 'codex');
    assert.equal(nodeByKey.get('design')?.t3.model, 'gpt-6.2-sol');
    assert.deepEqual(resolveT3ThreadOptions(nodeByKey.get('design')!.t3), { reasoningEffort: 'high', serviceTier: 'priority' });
    assert.equal(nodeByKey.get('develop-direct')?.t3.instance, 'codex');
    assert.equal(nodeByKey.get('develop-direct')?.t3.model, 'gpt-6.2-sol');
    assert.deepEqual(resolveT3ThreadOptions(nodeByKey.get('develop-direct')!.t3), { reasoningEffort: 'high', serviceTier: 'priority' });
    assert.equal(nodeByKey.get('verify-compatible')?.t3.instance, 'claude-dsv41');
    assert.equal(nodeByKey.get('verify-compatible')?.t3.maxConcurrency, 90);
    assert.deepEqual(resolveT3ThreadOptions(nodeByKey.get('verify-compatible')!.t3), { effort: 'low' });
    assert.equal(nodeByKey.get('review')?.t3.instance, 'claude-gemini4-neon');
    assert.equal(nodeByKey.get('review')?.t3.model, 'opendesign-gemini-4-neon');
    assert.deepEqual(resolveT3ThreadOptions(nodeByKey.get('review')!.t3), { effort: 'high' });
    assert.equal(nodeByKey.get('accept')?.t3.instance, 'claude-dsv41');
    assert.equal(nodeByKey.get('accept')?.t3.maxConcurrency, 90);
    assert.deepEqual(resolveT3ThreadOptions(nodeByKey.get('accept')!.t3), { effort: 'high' });
    const sharedQuick = sharedSnapshots.find(item => item.key === QUICK_FIX)!;
    assert.equal(sharedQuick.nodes[0]?.t3.instance, 'claude-dsv41');
    assert.equal(sharedQuick.nodes[0]?.t3.model, 'deepseek-v4.1-flash');
    assert.equal(sharedQuick.nodes[0]?.t3.maxConcurrency, 90);
    assert.deepEqual(resolveT3ThreadOptions(sharedQuick.nodes[0]!.t3), { effort: 'high' });

    // 验证各阶段 backupT3 降级链（按 codex -> claude-dsv41 -> claude-gemini4-neon 顺序）
    assert.deepEqual(
      nodeByKey.get('design')?.backupT3?.map(t => t.instance),
      ['claude-dsv41', 'claude-gemini4-neon'],
    );
    assert.deepEqual(
      nodeByKey.get('develop-direct')?.backupT3?.map(t => t.instance),
      ['claude-dsv41', 'claude-gemini4-neon'],
    );
    assert.deepEqual(
      nodeByKey.get('review')?.backupT3?.map(t => t.instance),
      ['codex', 'claude-dsv41'],
    );
    assert.deepEqual(
      nodeByKey.get('accept')?.backupT3?.map(t => t.instance),
      ['codex', 'claude-gemini4-neon'],
    );
    assert.deepEqual(
      sharedQuick.nodes[0]?.backupT3?.map(t => t.instance),
      ['claude-gemini4-neon'],
    );

    // 验证运行时按 backupT3 链自动降级（主 Provider 失败 -> 备用 1 失败 -> 备用 2 成功交付）
    const repo = join(temp, 'backup-repo');
    const artifactDir = join(temp, 'backup-artifacts');
    await mkdir(repo);
    await mkdir(artifactDir);
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.name', 'AAP Test']);
    await runGit(repo, ['config', 'user.email', 'aap-test@example.invalid']);
    await writeFile(join(repo, 'sample.txt'), 'base\n');
    await runGit(repo, ['add', '--', 'sample.txt']);
    await runGit(repo, ['commit', '-qm', 'init']);
    const baseCommit = await runGit(repo, ['rev-parse', 'HEAD']);
    const triedProviders: string[] = [];
    let checkpointState: Record<string, unknown> = {};
    const fakeTasks = {
      deliveryCheckpoint: async () => checkpointState,
      saveDeliveryCheckpoint: async (_claim: unknown, next: Record<string, unknown>) => {
        checkpointState = next;
      },
      recordDeliveryEscalation: async () => undefined,
      saveReview: async () => undefined,
    } as unknown as PgTasks;
    const caps = codeDeliveryCapabilities({
      tasks: fakeTasks,
      repoRoot: repo,
      artifactDir,
      pollMs: 5,
      waitMs: 5_000,
      composedTransport: (provider) => ({
        profile: `${provider.instance}:${provider.model}`,
        register: async () => 'proj-1',
        find: async () => undefined,
        poll: async () => 'settled',
        async start(cwd) {
          triedProviders.push(provider.instance);
          if (provider.instance === 'codex') throw new Error('codex 429 rate limited');
          if (provider.instance === 'claude-dsv41') throw new Error('dsv41 temporary timeout');
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8'));
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: 'backup neon succeeded',
            plan: 'direct plan',
            verification: ['npm test'],
            deliveryPath: 'direct',
            evidence: ['verified via neon backup'],
          };
          await writeFile(join(cwd, job.outputName), JSON.stringify(receipt));
          return 'thread-neon-1';
        },
      }),
    });
    const designCap = caps.get('agent.delivery.composed:design')!;
    const out = await designCap({
      taskId: randomUUID(),
      stepId: randomUUID(),
      key: 'design',
      version: 1,
      attempt: 1,
      capability: 'agent.delivery.composed:design',
      input: {
        __aap_workflow_snapshot: sharedDelivery as unknown as Record<string, unknown>,
        repository: 'aap',
        baseCommit,
        allowedPaths: ['sample.txt'],
        originalRequest: '验证 backup 降级链',
      },
      goal: { objective: '验证自动 backup', acceptance: ['降级成功'] },
      upstreams: {},
    } as unknown as Parameters<typeof designCap>[0], new AbortController().signal);
    assert.deepEqual(triedProviders, ['codex', 'claude-dsv41', 'claude-gemini4-neon']);
    assert.equal(out.threadId, 'thread-neon-1');
    const savedAttempt = (checkpointState as { deliveryAttempt?: { backupIndex?: number; backupHistory?: unknown[] } }).deliveryAttempt;
    assert.equal(savedAttempt?.backupIndex, 2);
    assert.equal(savedAttempt?.backupHistory?.length, 2);

    // 验证 agent.trace-optimize.v1 的双分支 DAG 与 Trace 分析聚合建议
    const traceOptimize = sharedSnapshots.find(item => item.key === 'agent.trace-optimize.v1')!;
    assert.equal(traceOptimize.nodes[0]?.key, 'diagnose');
    assert.deepEqual(
      traceOptimize.nodes[0]?.branches?.map(b => b.when),
      ['workflow-tuning', 'arch-refactor'],
    );
    const traceRoot = join(temp, 'trace-archive');
    await mkdir(join(traceRoot, 'dev'), { recursive: true });
    await writeFile(join(traceRoot, 'dev', 'trace-1.json'), JSON.stringify({
      rootTaskId: '11111111-1111-4111-8111-111111111111',
      nodes: [{
        taskId: '11111111-1111-4111-8111-111111111111',
        workflow: CODE_DELIVERY,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        execution: { totalDurationMs: 120_000, retryCount: 2, deferCount: 0 },
        steps: [{
          key: 'design',
          status: 'failed',
          error: 'HTTP 429 rate limit exceeded',
          output: { executionRoute: { provider: 'codex', model: 'gpt-6.2-sol', backupIndex: 1, backupHistory: [{ provider: 'codex', model: 'gpt-6.2-sol', error: '429' }] } },
        }],
      }],
    }));
    const archived = await readArchivedTraces(traceRoot);
    const analysis = analyzeArchivedTraces(archived, traceRoot, 7);
    assert.equal(analysis.totalTraces, 1);
    assert.equal(analysis.failed, 1);
    assert.equal(analysis.failureClusters[0]?.category, 'quota_or_rate_limit');
    assert.ok(analysis.recommendations.some(r => r.includes('design')));

    const empty = await loadWorkflowSnapshots({
      sharedDir: join(temp, 'non-existent-shared'),
      localDir: join(temp, 'non-existent-local'),
      extraCatalogFile: null,
    });
    assert.deepEqual(empty, []);

    const app = await createApi({} as PgTasks, null, {
      port: 9787,
      artifactDir: temp,
      includeBuiltinWorkflows: false,
      workflows: merged.map(snapshot => ({
        title: snapshot.title,
        inputSchema: codeDeliveryInput,
        flow: snapshotWorkflow(snapshot),
        accepts: acceptsDeliveryInput,
      })),
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows',
        headers: { host: '127.0.0.1:9787' },
      });
      assert.equal(res.statusCode, 200);
      const listed = JSON.parse(res.body) as Array<{ id: string; title: string }>;
      assert.deepEqual(
        listed.map(item => item.id),
        [QUICK_FIX, CODE_DELIVERY],
      );
      assert.equal(listed[0]?.title, '本机覆盖后的快速修复');
    } finally {
      await app.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
