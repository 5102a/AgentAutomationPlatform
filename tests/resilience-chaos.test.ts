import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { SNAPSHOT_KEY, type T3Provider } from '../src/delivery/composition.ts';
import { acceptsDeliveryInput, codeDeliveryInput, type StageReceipt } from '../src/delivery/protocol.ts';
import { inspectWorkflowCatalog, loadWorkflowSnapshots } from '../src/delivery/workflow-catalog.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { snapshotWorkflow } from '../src/delivery/composition.ts';

async function initTempRepo(tempDir: string): Promise<{ repo: string; artifactDir: string; baseCommit: string }> {
  const repo = join(tempDir, 'repo');
  const artifactDir = join(tempDir, 'artifacts');
  await mkdir(repo, { recursive: true });
  await mkdir(artifactDir, { recursive: true });
  await runGit(repo, ['init', '-q']);
  await runGit(repo, ['config', 'user.name', 'AAP Chaos']);
  await runGit(repo, ['config', 'user.email', 'chaos@example.invalid']);
  await writeFile(join(repo, 'app.txt'), 'base\n', 'utf8');
  await runGit(repo, ['add', '--', 'app.txt']);
  await runGit(repo, ['commit', '-qm', 'init']);
  const baseCommit = await runGit(repo, ['rev-parse', 'HEAD']);
  return { repo, artifactDir, baseCommit };
}

function makeFakeTasks() {
  const checkpoints = new Map<string, Record<string, unknown>>();
  return {
    checkpoints,
    tasks: {
      deliveryCheckpoint: async (claim: { key: string }) => checkpoints.get(claim.key) ?? {},
      saveDeliveryCheckpoint: async (claim: { key: string }, value: Record<string, unknown>) => {
        checkpoints.set(claim.key, value);
      },
    } as unknown as PgTasks,
  };
}

test('Chaos 1 & 6（运行期模型中途崩溃 + Worktree 清道夫）：poll=failed 自动清理旧 worktree 并切 backupT3 自愈成功', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-chaos-poll-fail-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const { repo, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const { checkpoints, tasks } = makeFakeTasks();

    const calledModels: string[] = [];
    const transportFactory = (provider: T3Provider): DeliveryTransport => ({
      profile: `prof-${provider.key}`,
      register: async () => `proj-${provider.key}`,
      find: async () => undefined,
      async start(cwd) {
        calledModels.push(provider.model);
        if (provider.key !== 't3-scout-flash') {
          // 备用模型 t3-accept-flash 正常产出有效 scout 回执
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          };
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '备用模型自愈完成情报采集',
            evidence: ['git grep'],
            contextPack: 'app.txt:1 base',
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        }
        return `thread-${provider.key}`;
      },
      async poll() {
        // 入侵：主模型启动成功但在运行期中途崩溃返回 failed
        return provider.key === 't3-scout-flash' ? 'failed' : 'settled';
      },
    });

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: transportFactory,
      pollMs: 10,
      waitMs: 5000,
    });

    const scoutCap = caps.get('agent.delivery.composed:scout')!;
    const claim = {
      taskId: randomUUID(),
      version: 1,
      key: 'scout',
      input: {
        repository: 'aap',
        baseCommit,
        allowedPaths: ['app.txt'],
        originalRequest: '测试运行期崩溃自动切 backupT3',
        [SNAPSHOT_KEY]: tiered,
      },
      goal: { objective: '采集情报', acceptance: ['产出 contextPack'] },
      upstreams: {},
    } as never;

    // 第 1 次执行：主模型中途 failed -> 自动返回 reconciling 并切到 backupIndex=1
    const firstOut = await scoutCap(claim, new AbortController().signal);
    const nextAttempt = firstOut.deliveryAttempt as { status: string; backupIndex: number; backupHistory: Array<{ error: string }> };
    assert.equal(nextAttempt.status, 'reconciling');
    assert.equal(nextAttempt.backupIndex, 1);
    assert.equal(nextAttempt.backupHistory.length, 1);
    assert.match(nextAttempt.backupHistory[0]!.error, /T3 线程异常终止/);

    // 模拟 Worker 重入（把 reconciling 写回 checkpoint）
    checkpoints.set('scout', firstOut);
    const secondOut = await scoutCap(claim, new AbortController().signal);
    const receipt = secondOut.receipt as StageReceipt;
    assert.equal(receipt.verdict, 'passed');
    assert.equal((secondOut.executionRoute as { backupIndex: number }).backupIndex, 1);
    assert.equal(calledModels.length, 2);

    // Chaos 6 验证：阶段完成后 .code-delivery 下零残留 worktree
    const deliveryDir = join(artifactDir, '.code-delivery');
    const entries = await readdir(deliveryDir).catch(() => []);
    assert.equal(entries.length, 0, `期望 worktree 已自动清理，实际残留：${entries.join(', ')}`);
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('Chaos 2（回执持续畸形入侵）：主模型 repair 后仍输出非法回执 -> 自动切 backupT3 自愈成功', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-chaos-bad-receipt-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const { repo, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const { checkpoints, tasks } = makeFakeTasks();

    let repairCalls = 0;
    const transportFactory = (provider: T3Provider): DeliveryTransport => ({
      profile: `prof-${provider.key}`,
      register: async () => `proj-${provider.key}`,
      find: async () => undefined,
      poll: async () => 'settled',
      async repair() {
        repairCalls += 1;
        // 故意不修复，模拟主模型彻底糊涂
      },
      async start(cwd) {
        const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
          expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
        };
        if (provider.key === 't3-scout-flash') {
          await writeFile(join(cwd, '.aap-stage-receipt.json'), '{ "broken": true }', 'utf8');
        } else {
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '备用模型产出合法回执',
            evidence: ['ok'],
            contextPack: 'app.txt:1',
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        }
        return `thread-${provider.key}`;
      },
    });

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: transportFactory,
      pollMs: 10,
      waitMs: 5000,
    });
    const scoutCap = caps.get('agent.delivery.composed:scout')!;
    const claim = {
      taskId: randomUUID(),
      version: 1,
      key: 'scout',
      input: {
        repository: 'aap',
        baseCommit,
        allowedPaths: ['app.txt'],
        originalRequest: '测试回执畸形自愈',
        [SNAPSHOT_KEY]: tiered,
      },
      goal: { objective: '采集情报', acceptance: ['产出 contextPack'] },
      upstreams: {},
    } as never;

    // 第 1 次：触发 repair
    const r1 = await scoutCap(claim, new AbortController().signal);
    assert.equal(repairCalls, 1);
    assert.equal((r1.deliveryAttempt as { repairAsked?: boolean }).repairAsked, true);

    // 第 2 次：repair 后仍畸形 -> 自动切 backupIndex=1
    checkpoints.set('scout', r1);
    const r2 = await scoutCap(claim, new AbortController().signal);
    assert.equal((r2.deliveryAttempt as { backupIndex: number }).backupIndex, 1);

    // 第 3 次：backupT3 接管并成功交付
    checkpoints.set('scout', r2);
    const r3 = await scoutCap(claim, new AbortController().signal);
    assert.equal((r3.receipt as StageReceipt).verdict, 'passed');
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('Chaos 3（死循环卡死看门狗入侵）：主模型永远 running -> maxStageDurationMs 触发止损并切 backupT3；无备用时确定性报错', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-chaos-watchdog-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const { repo, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const { checkpoints, tasks } = makeFakeTasks();

    const transportFactory = (provider: T3Provider): DeliveryTransport => ({
      profile: `prof-${provider.key}`,
      register: async () => `proj-${provider.key}`,
      find: async () => undefined,
      async start(cwd) {
        if (provider.key !== 't3-scout-flash') {
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          };
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '看门狗切备用后成功',
            evidence: ['ok'],
            contextPack: 'app.txt:1',
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        }
        return `thread-${provider.key}`;
      },
      // 入侵：主模型永远返回 running 卡死
      poll: async () => (provider.key === 't3-scout-flash' ? 'running' : 'settled'),
    });

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: transportFactory,
      pollMs: 15,
      waitMs: 500,
      maxStageDurationMs: 120,
    });
    const scoutCap = caps.get('agent.delivery.composed:scout')!;
    const claim = {
      taskId: randomUUID(),
      version: 1,
      key: 'scout',
      input: {
        repository: 'aap',
        baseCommit,
        allowedPaths: ['app.txt'],
        originalRequest: '测试墙钟看门狗止损',
        [SNAPSHOT_KEY]: tiered,
      },
      goal: { objective: '采集情报', acceptance: ['产出 contextPack'] },
      upstreams: {},
    } as never;

    const r1 = await scoutCap(claim, new AbortController().signal);
    const nextAttempt = r1.deliveryAttempt as { backupIndex: number; backupHistory: Array<{ error: string }> };
    assert.equal(nextAttempt.backupIndex, 1);
    assert.match(nextAttempt.backupHistory[0]!.error, /看门狗止损/);

    checkpoints.set('scout', r1);
    const r2 = await scoutCap(claim, new AbortController().signal);
    assert.equal((r2.receipt as StageReceipt).verdict, 'passed');

    // 无备用模型时（全部永远 running），最终必须明确报错退出而不是无限空转
    const allHangCaps = codeDeliveryCapabilities({
      tasks: makeFakeTasks().tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: provider => ({
        profile: `hang-${provider.key}`,
        register: async () => 'p',
        find: async () => undefined,
        start: async () => 't',
        poll: async () => 'running',
      }),
      pollMs: 10,
      waitMs: 500,
      maxStageDurationMs: 30,
    });
    const hangCap = allHangCaps.get('agent.delivery.composed:scout')!;
    const hangTasks = makeFakeTasks();
    const hangCaps2 = codeDeliveryCapabilities({
      tasks: hangTasks.tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: provider => ({
        profile: `hang-${provider.key}`,
        register: async () => 'p',
        find: async () => undefined,
        start: async () => 't',
        poll: async () => 'running',
      }),
      pollMs: 10,
      waitMs: 500,
      maxStageDurationMs: 30,
    });
    const hangCap2 = hangCaps2.get('agent.delivery.composed:scout')!;
    const step1 = await hangCap2(claim, new AbortController().signal);
    hangTasks.checkpoints.set('scout', step1);
    await assert.rejects(
      () => hangCap2(claim, new AbortController().signal),
      /看门狗止损.*无可用备用模型/,
    );
    void hangCap;
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('Chaos 4（恶意/损坏工作流文件入侵目录）：单份坏 JSON 与非法 Schema 被舱壁隔离，其余合法工作流 100% 正常启动', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-chaos-catalog-')));
  const localDir = join(temp, 'local-workflows');
  try {
    await mkdir(localDir, { recursive: true });
    // 入侵 1：语法彻底损坏的 JSON
    await writeFile(join(localDir, 'zzz-broken-syntax.json'), '{ "workflows": [ BROKEN ', 'utf8');
    // 入侵 2：语法合法但 Schema 非法（引用不存在的 provider 且缺少交付节点）
    await writeFile(
      join(localDir, 'zzz-invalid-schema.json'),
      JSON.stringify({
        workflows: [
          {
            key: 'agent.corrupted.v1',
            revision: 1,
            title: '损坏的工作流',
            appliesWhen: 'never',
            excludedWhen: 'always',
            delivery: 'none',
            deliveryStep: 'missing-step',
            nodes: [
              {
                key: 'bad',
                stage: 'design',
                protocol: 1,
                provider: { key: 'nonexistent.provider', revision: 1 },
                needs: [],
              },
            ],
          },
        ],
      }),
      'utf8',
    );

    const inspection = await inspectWorkflowCatalog({ localDir, extraCatalogFile: null });
    assert.ok(inspection.workflows.length >= 6, `合法工作流应全部存活，实际 ${inspection.workflows.length}`);
    assert.ok(inspection.workflows.some(w => w.id === 'agent.tiered-swarm.v1'));
    assert.ok(!inspection.workflows.some(w => w.id === 'agent.corrupted.v1'));
    assert.ok((inspection.skippedInvalid?.length ?? 0) >= 2, '应准确记录被舱壁隔离的 2 份坏文件/坏工作流');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

const database = process.env.AAP_TEST_DATABASE_URL;

test('Chaos 5（真实 PG 并发竞标法定数降级）：3路竞标挂2路仍正常融合交付；3路全挂立刻止损', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const schema = 'aap_chaos_quorum_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const admin = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-chaos-pg-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');

  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    const { repo, artifactDir, baseCommit } = await initTempRepo(temp);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;
    const flow = snapshotWorkflow(tiered);
    const tasks = new PgTasks(pool);

    // === 5a：3 路竞标故意击溃 bid-minimal 与 bid-clean（2/3 失败），仅 bid-robust 存活 ===
    const taskIdA = randomUUID();
    await tasks.submit(
      taskIdA,
      {
        title: 'Chaos 5a: 3路竞标挂2路自愈交付',
        goal: { objective: '验证法定数降级', acceptance: ['幸存候选正常融合验收'] },
        input: {
          repository: 'aap',
          baseCommit,
          allowedPaths: ['app.txt'],
          originalRequest: '测试 3 路竞标挂 2 路',
        },
      },
      flow,
    );

    let survivedSha = '';
    let synthSeenNodes: string[] = [];
    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: () => ({
        profile: 'chaos-quorum',
        register: async () => 'p',
        find: async () => undefined,
        poll: async () => 'settled',
        async start(cwd) {
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
            payload: { node: string };
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
            candidateBundles?: Array<{ nodeKey: string; candidateSha: string }>;
            candidateSha?: string;
            reviewScope?: { baseSha: string; targetCommitSha: string };
          };
          const nodeKey = job.payload.node;
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: `${nodeKey} ok`,
            evidence: ['chaos-ok'],
            ...(job.candidateSha ? { candidateSha: job.candidateSha } : {}),
          };
          if (job.expected.stage === 'scout') {
            receipt.contextPack = 'app.txt:1';
          } else if (job.expected.stage === 'design') {
            receipt.plan = '修改 app.txt';
            receipt.verification = ['校验内容'];
          } else if (job.expected.stage === 'develop') {
            await writeFile(join(cwd, 'app.txt'), `base\n${nodeKey}\n`, 'utf8');
            await runGit(cwd, ['add', '--', 'app.txt']);
            await runGit(cwd, ['commit', '-qm', nodeKey]);
            survivedSha = await runGit(cwd, ['rev-parse', 'HEAD']);
            receipt.candidateSha = survivedSha;
          } else if (job.expected.stage === 'synthesize') {
            synthSeenNodes = (job.candidateBundles ?? []).map(b => b.nodeKey);
            await runGit(cwd, ['reset', '--hard', survivedSha]);
            receipt.candidateSha = survivedSha;
            receipt.synthesisMode = 'tournament';
            receipt.selectedCandidateSha = survivedSha;
          } else if (job.expected.stage === 'review') {
            receipt.reviewOutcome = {
              schema: 'code-review-v1',
              baseSha: job.reviewScope!.baseSha,
              targetCommitSha: job.reviewScope!.targetCommitSha,
              summary: 'ok',
              p0Findings: [],
              p1Findings: [],
              readyToMerge: true,
            };
          } else if (job.expected.stage === 'accept') {
            receipt.criteria = [{ id: 'AC-1', passed: true, evidence: 'ok' }];
          }
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
          return 't';
        },
      }),
      pollMs: 10,
      waitMs: 5000,
    });

    for (let guard = 0; guard < 20; guard += 1) {
      const claim = await tasks.claim(60_000, 'chaos-worker');
      if (!claim) break;
      if (claim.key === 'bid-minimal' || claim.key === 'bid-clean') {
        // 真实入侵：直接让 2/3 竞标节点彻底失败
        await tasks.finish(claim, { error: `混沌注入：${claim.key} 节点模拟崩溃` });
        continue;
      }
      const cap = caps.get(claim.capability)!;
      const out = await cap(claim, new AbortController().signal);
      await tasks.finish(claim, { output: out });
    }

    const detailA = await tasks.snapshot(taskIdA);
    assert.ok(detailA, '任务 A 应存在');
    assert.ok(
      detailA.task.status === 'review' || detailA.task.status === 'delivered',
      `2/3 竞标失败仍应成功推进到 review/delivered，实际 ${detailA.task.status}`,
    );
    assert.deepEqual(synthSeenNodes, ['bid-robust'], 'synthesize 应只收到唯一幸存的 bid-robust 候选');
    // 确认 worktree 已被清道夫回收
    assert.equal(await lstat(join(artifactDir, '.code-delivery')).then(async () => (await readdir(join(artifactDir, '.code-delivery'))).length, () => 0), 0);

    // === 5b：3 路竞标全部失败（0/3 < minRequiredNeeds=1）-> 必须立刻 failTask 止损 ===
    const taskIdB = randomUUID();
    await tasks.submit(
      taskIdB,
      {
        title: 'Chaos 5b: 3路竞标全挂止损',
        goal: { objective: '验证全挂止损', acceptance: ['及时失败不死锁'] },
        input: {
          repository: 'aap',
          baseCommit,
          allowedPaths: ['app.txt'],
          originalRequest: '测试 3 路全挂',
        },
      },
      flow,
    );
    for (let guard = 0; guard < 20; guard += 1) {
      const claim = await tasks.claim(60_000, 'chaos-worker');
      if (!claim) break;
      if (claim.key.startsWith('bid-')) {
        await tasks.finish(claim, { error: `混沌注入：${claim.key} 崩溃` });
        continue;
      }
      const cap = caps.get(claim.capability)!;
      const out = await cap(claim, new AbortController().signal);
      await tasks.finish(claim, { output: out });
    }
    const detailB = await tasks.snapshot(taskIdB);
    assert.equal(detailB?.task.status, 'failed', '3路竞标全部失败低于法定数时必须立刻止损为 failed');
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
});
