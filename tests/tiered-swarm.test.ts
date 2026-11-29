import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { TaskDetail, WorkflowInfo } from '@aap/sdk';
import type { AapClient } from '../src/cli/context.ts';
import { runCli } from '../src/cli/index.ts';
import {
  buildDeliverTemplate,
  executeDeliverPlan,
  validateDeliverPlan,
} from '../src/cli/deliver-engine.ts';
import { recommendWorkflows } from '../src/cli/workflow-recommender.ts';
import {
  classifyTaskComplexity,
  getQuotaSummary,
  recordQuotaUsage,
  resetQuotaLedger,
  selectTieredStrategy,
} from '../src/delivery/quota-router.ts';
import { receiptError, type StageReceipt } from '../src/delivery/protocol.ts';
import { loadWorkflowSnapshots } from '../src/delivery/workflow-catalog.ts';
import { SNAPSHOT_KEY } from '../src/delivery/composition.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import type { PgTasks } from '../src/postgres/tasks.ts';

const exec = promisify(execFile);

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s: string) => { out += s; return true; } },
    stderr: { write: (s: string) => { err += s; return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('Step 1 & 2 协议与目录编译：agent.tiered-swarm.v1 含 scout/design/3路竞标/synthesize/review/accept 与三级 quotaTier', async () => {
  const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
  const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1');
  assert.ok(tiered, '共享目录必须加载 agent.tiered-swarm.v1');

  const byKey = new Map(tiered.nodes.map(n => [n.key, n]));
  assert.equal(byKey.get('scout')?.stage, 'scout');
  assert.equal(byKey.get('scout')?.t3.quotaTier, 'unlimited');
  assert.equal(byKey.get('design')?.t3.quotaTier, 'scarce');
  assert.equal(byKey.get('bid-minimal')?.stage, 'develop');
  assert.equal(byKey.get('bid-robust')?.stage, 'develop');
  assert.equal(byKey.get('bid-clean')?.stage, 'develop');
  assert.ok(byKey.get('bid-minimal')?.instructions?.some(i => i.includes('[本节点竞标策略]')));
  assert.equal(byKey.get('synthesize')?.stage, 'synthesize');
  assert.equal(byKey.get('synthesize')?.t3.quotaTier, 'moderate');
  assert.deepEqual(byKey.get('synthesize')?.needs, ['bid-minimal', 'bid-robust', 'bid-clean']);
  assert.equal(byKey.get('review')?.t3.quotaTier, 'scarce');
  assert.equal(byKey.get('accept')?.t3.quotaTier, 'unlimited');

  // scout 回执协议：passed 时必须提供 contextPack
  const expected = {
    taskId: randomUUID(),
    stage: 'scout' as const,
    attemptId: randomUUID(),
    inputDigest: 'a'.repeat(64),
  };
  const goal = { objective: '调研目标', acceptance: ['输出完整情报'] };
  const missingPackErr = receiptError(
    { ...expected, verdict: 'passed', summary: '完成扫描', evidence: ['git grep'] },
    expected,
    goal,
  );
  assert.match(missingPackErr ?? '', /contextPack/);

  const validPackErr = receiptError(
    { ...expected, verdict: 'passed', summary: '完成扫描', evidence: ['git grep'], contextPack: '核心文件 src/a.ts:10-40' },
    expected,
    goal,
  );
  assert.equal(validPackErr, undefined);
});

test('Step 1 失败自动阶梯升档：escalationWorkflows 校验与失败后自动升档接管', async () => {
  assert.throws(
    () => validateDeliverPlan({
      title: '非法升档',
      defaultEscalationWorkflows: 'not-array',
      nodes: [{ id: 'a', goal: 'A' }],
    }),
    /字符串数组/,
  );

  const workDir = await mkdtemp(join(tmpdir(), 'aap-tiered-escalate-'));
  const repoDir = join(workDir, 'demo-repo');
  const regFile = join(workDir, 'repositories.json');
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_REPOSITORIES_FILE: regFile, AAP_MEMORY_FILE: memFile };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await exec('git', ['config', 'user.name', 'AAP Test'], { cwd: repoDir, windowsHide: true });
    await exec('git', ['config', 'user.email', 'aap-test@example.invalid'], { cwd: repoDir, windowsHide: true });
    await writeFile(join(repoDir, 'index.txt'), 'hello\n', 'utf8');
    await exec('git', ['add', '.'], { cwd: repoDir, windowsHide: true });
    await exec('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });
    const baseSha = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repoDir, windowsHide: true })).stdout.trim();

    const submittedWorkflows: string[] = [];
    const submittedGoals: string[] = [];
    const workflows: WorkflowInfo[] = [
      { id: 'agent.code-quick-fix.v1', title: '快修', inputSchema: {} },
      { id: 'agent.code-delivery.v1', title: '标准交付', inputSchema: {} },
      { id: 'agent.tiered-swarm.v1', title: '三级阶梯蜂群', inputSchema: {} },
    ];
    let callCount = 0;
    const taskStates = new Map<string, TaskDetail>();
    const client = {
      listWorkflows: async () => workflows,
      createTask: async (req: { workflow: string; title: string; input: Record<string, unknown> }) => {
        callCount += 1;
        submittedWorkflows.push(req.workflow);
        submittedGoals.push(String(req.input.originalRequest ?? ''));
        const id = randomUUID();
        const isFirst = callCount === 1;
        taskStates.set(id, {
          task: {
            id,
            title: req.title,
            workflow: req.workflow,
            status: isFirst ? 'failed' : 'delivered',
            version: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          steps: [
            {
              key: isFirst ? 'quick' : 'accept',
              status: isFirst ? 'failed' : 'done',
              version: 1,
              attempt: 1,
              error: isFirst ? '单模型快修无法解决跨模块接口冲突' : null,
              output: isFirst ? null : { receipt: { summary: '升档后完整交付' } },
            },
          ],
        } as unknown as TaskDetail);
        return { id, status: isFirst ? 'failed' : 'delivered' };
      },
      getTask: async (id: string) => taskStates.get(id)!,
      decideDelivery: async () => ({}),
    } as unknown as AapClient;

    const validated = validateDeliverPlan({
      title: '阶梯升档验证',
      repository: repoDir,
      baseCommit: baseSha,
      defaultRetries: 2,
      defaultEscalationWorkflows: ['agent.code-delivery.v1', 'agent.tiered-swarm.v1'],
      nodes: [
        {
          id: 'task-1',
          goal: '完成复杂状态机修复',
          workflow: 'agent.code-quick-fix.v1',
          allowedPaths: ['index.txt'],
        },
      ],
    });

    const io = capture();
    const result = await executeDeliverPlan(
      {
        client,
        apiUrl: 'http://127.0.0.1:8786',
        json: true,
        env,
        stdout: io.stdout,
        stderr: io.stderr,
        runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      },
      validated.plan,
      validated.order,
      { dryRun: false, autoAccept: true, learn: false },
    );

    assert.equal(result.ok, true);
    assert.deepEqual(submittedWorkflows, ['agent.code-quick-fix.v1', 'agent.code-delivery.v1']);
    assert.match(submittedGoals[1] ?? '', /阶梯升档：第 2 次尝试已从 agent\.code-quick-fix\.v1 自动升档至 agent\.code-delivery\.v1 接管/);
    assert.equal(result.nodes[0]?.attempts, 2);
    assert.deepEqual(result.nodes[0]?.escalatedWorkflows, ['agent.code-quick-fix.v1', 'agent.code-delivery.v1']);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Step 2 解除单候选限制：多路 develop 竞标 -> synthesize 收到 candidateBundles 融合产出新 SHA -> 下游绑定唯一融合 SHA', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-synth-test-')));
  const repo = join(temp, 'repo');
  const artifactDir = join(temp, 'artifacts');
  const quotaFile = join(temp, 'quota.json');
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = quotaFile;

  try {
    await mkdir(repo);
    await mkdir(artifactDir);
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.name', 'AAP Test']);
    await runGit(repo, ['config', 'user.email', 'aap-test@example.invalid']);
    await writeFile(join(repo, 'app.txt'), 'base\n', 'utf8');
    await runGit(repo, ['add', '--', 'app.txt']);
    await runGit(repo, ['commit', '-qm', 'base']);
    const baseCommit = await runGit(repo, ['rev-parse', 'HEAD']);

    // 构造两个不同竞标提交（模拟 bid-minimal 与 bid-robust 各自在隔离工作树产生的提交）
    await runGit(repo, ['checkout', '-q', '--detach', baseCommit]);
    await writeFile(join(repo, 'app.txt'), 'base\nminimal-patch\n', 'utf8');
    await runGit(repo, ['add', '--', 'app.txt']);
    await runGit(repo, ['commit', '-qm', 'bid-minimal']);
    const bidASha = await runGit(repo, ['rev-parse', 'HEAD']);

    await runGit(repo, ['checkout', '-q', '--detach', baseCommit]);
    await writeFile(join(repo, 'app.txt'), 'base\nrobust-guard\n', 'utf8');
    await runGit(repo, ['add', '--', 'app.txt']);
    await runGit(repo, ['commit', '-qm', 'bid-robust']);
    const bidBSha = await runGit(repo, ['rev-parse', 'HEAD']);

    await runGit(repo, ['checkout', '-q', '--detach', baseCommit]);

    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;

    const checkpoints = new Map<string, Record<string, unknown>>();
    const fakeTasks = {
      deliveryCheckpoint: async (claim: { key: string }) => checkpoints.get(claim.key) ?? {},
      saveDeliveryCheckpoint: async (claim: { key: string }, value: Record<string, unknown>) => {
        checkpoints.set(claim.key, value);
      },
    } as unknown as PgTasks;

    let observedBundles: Array<{ nodeKey: string; candidateSha: string; diffStat: string }> = [];
    let synthCommitSha = '';
    const transport = (): DeliveryTransport => ({
      profile: 'fixture-synth',
      register: async () => 'proj-1',
      find: async () => undefined,
      poll: async () => 'settled',
      async start(cwd) {
        const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
          expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          candidateBundles?: Array<{ nodeKey: string; candidateSha: string; diffStat: string }>;
          candidateSha?: string;
        };
        if (job.expected.stage === 'synthesize') {
          observedBundles = job.candidateBundles ?? [];
          await writeFile(join(cwd, 'app.txt'), 'base\nminimal-patch\nrobust-guard\n', 'utf8');
          await runGit(cwd, ['add', '--', 'app.txt']);
          await runGit(cwd, ['commit', '-qm', 'synthesized-crossover']);
          synthCommitSha = await runGit(cwd, ['rev-parse', 'HEAD']);
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '融合 minimal 与 robust 两个竞标版本',
            evidence: ['融合后全量测试通过'],
            candidateSha: synthCommitSha,
            synthesisMode: 'crossover',
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        } else if (job.expected.stage === 'accept') {
          assert.equal(job.candidateSha, synthCommitSha, '下游 accept 必须绑定 synthesize 产出的唯一融合 SHA');
          const receipt: StageReceipt = {
            ...job.expected,
            verdict: 'passed',
            summary: '验收通过',
            evidence: ['AC-1 实测通过'],
            candidateSha: job.candidateSha!,
            criteria: [{ id: 'AC-1', passed: true, evidence: '验证融合内容包含两方优点' }],
          };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
        }
        return 'thread-1';
      },
    });

    const caps = codeDeliveryCapabilities({
      tasks: fakeTasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: () => transport(),
      pollMs: 10,
      waitMs: 5000,
    });

    const taskId = randomUUID();
    const baseInput = {
      repository: 'aap',
      baseCommit,
      allowedPaths: ['app.txt'],
      originalRequest: '测试多候选融合',
      [SNAPSHOT_KEY]: tiered,
    };
    const goal = { objective: '融合多候选', acceptance: ['保留双方优点'] };
    const bidUpstreams = {
      'bid-minimal': {
        output: {
          receipt: { stage: 'develop', verdict: 'passed', candidateSha: bidASha, summary: '最小改动版', evidence: ['ok'] },
          stageHistory: {},
        },
      },
      'bid-robust': {
        output: {
          receipt: { stage: 'develop', verdict: 'passed', candidateSha: bidBSha, summary: '防御增强版', evidence: ['ok'] },
          stageHistory: {},
        },
      },
    };

    // 1) 非 synthesize 阶段遇到多个不同 develop 候选依然 fail-closed
    const acceptCap = caps.get('agent.delivery.composed:accept')!;
    await assert.rejects(
      () => acceptCap(
        { taskId, version: 1, key: 'accept', input: baseInput, goal, upstreams: bidUpstreams } as never,
        new AbortController().signal,
      ),
      /上游提供了不同的候选提交/,
    );

    // 2) synthesize 阶段正常接收多个 candidateBundles 并融合产出新 SHA
    const synthCap = caps.get('agent.delivery.composed:synthesize')!;
    const synthOut = await synthCap(
      { taskId, version: 1, key: 'synthesize', input: baseInput, goal, upstreams: bidUpstreams } as never,
      new AbortController().signal,
    );
    assert.equal(observedBundles.length, 2);
    assert.deepEqual(
      observedBundles.map(b => b.nodeKey).sort(),
      ['bid-minimal', 'bid-robust'],
    );
    assert.ok(observedBundles.every(b => b.diffStat.includes('app.txt')));
    assert.ok(synthCommitSha && synthCommitSha !== bidASha && synthCommitSha !== bidBSha);

    // 3) 下游 accept 优先绑定 synthesize 产出的唯一融合 SHA
    const acceptOut = await acceptCap(
      {
        taskId,
        version: 1,
        key: 'accept',
        input: baseInput,
        goal,
        upstreams: {
          synthesize: {
            output: synthOut,
          },
        },
      } as never,
      new AbortController().signal,
    );
    assert.equal((acceptOut.codeArtifacts as { commitSha: string }).commitSha, synthCommitSha);
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('Step 3 配额账本、预算感知路由、tiered 模板与 capabilities 配额水位', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-quota-test-'));
  const quotaFile = join(temp, 'quota-ledger.json');
  const env = {
    ...process.env,
    AAP_QUOTA_FILE: quotaFile,
    AAP_QUOTA_SCARCE_LIMIT: '2',
    AAP_QUOTA_MODERATE_LIMIT: '5',
  };

  try {
    await resetQuotaLedger(env);
    let summary = await getQuotaSummary(env);
    assert.equal(summary.tiers.unlimited.exhausted, false);
    assert.equal(summary.tiers.scarce.remaining, 2);
    assert.equal(classifyTaskComplexity('修复一个 typo'), 'trivial');
    assert.equal(classifyTaskComplexity('核心架构重构并启用多版本竞标融合求最优解'), 'critical');

    // 配额健康时，critical 任务优先走 agent.tiered-swarm.v1
    const healthyStrategy = selectTieredStrategy('核心架构重构并启用多版本竞标融合求最优解', summary);
    assert.equal(healthyStrategy.preferredWorkflow, 'agent.tiered-swarm.v1');
    assert.equal(healthyStrategy.degraded, false);

    // 消耗完 scarce 配额（2 次 Gemini 调用）
    await recordQuotaUsage({ tier: 'scarce', model: 'opendesign-gemini-4-neon', provider: 'claude-gemini4-neon', stage: 'design' }, env);
    await recordQuotaUsage({ tier: 'scarce', model: 'opendesign-gemini-4-neon', provider: 'claude-gemini4-neon', stage: 'review' }, env);
    await recordQuotaUsage({ tier: 'unlimited', model: 'deepseek-v4.1-flash', provider: 'claude-dsv41', stage: 'scout' }, env);

    summary = await getQuotaSummary(env);
    assert.equal(summary.tiers.scarce.exhausted, true);
    assert.equal(summary.tiers.scarce.remaining, 0);
    assert.equal(summary.tiers.unlimited.exhausted, false);
    assert.equal(summary.tiers.unlimited.used, 1);

    // 配额耗尽后，自动降级为 agent.swarm-delivery.v1
    const degradedStrategy = selectTieredStrategy('核心架构重构并启用多版本竞标融合求最优解', summary);
    assert.equal(degradedStrategy.preferredWorkflow, 'agent.swarm-delivery.v1');
    assert.equal(degradedStrategy.degraded, true);

    // recommendWorkflows 预算感知验证
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const candidates = snapshots.map(s => ({
      id: s.key,
      title: s.title,
      appliesWhen: s.appliesWhen,
      excludedWhen: s.excludedWhen,
      delivery: s.delivery,
    }));
    const recHealthy = recommendWorkflows('复杂核心模块多版本竞标融合求最高质量', candidates);
    assert.equal(recHealthy.recommended?.id, 'agent.tiered-swarm.v1');

    const recDegraded = recommendWorkflows('复杂核心模块多版本竞标融合求最高质量', candidates, { quotaSummary: summary });
    assert.notEqual(recDegraded.recommended?.id, 'agent.tiered-swarm.v1');
    assert.ok(
      recDegraded.candidates.find(c => c.id === 'agent.tiered-swarm.v1')?.reasons.some(r => r.includes('配额降级')),
    );

    // deliver init --template tiered 与 capabilities --json 集成验证
    const tpl = await buildDeliverTemplate('端到端核心协议升级', 'tiered', {
      cwd: temp,
      isGitRepo: false,
      repository: temp,
      repoId: 'demo',
      baseCommit: null,
      defaultAllowedPaths: ['src', 'tests'],
    });
    assert.equal(tpl.defaultRetries, 2);
    assert.deepEqual(tpl.defaultEscalationWorkflows, ['agent.code-delivery.v1', 'agent.tiered-swarm.v1']);
    assert.equal(tpl.nodes[0]?.workflow, 'agent.tiered-swarm.v1');

    const capIo = capture();
    const capCode = await runCli(['capabilities', '--json'], { env, stdout: capIo.stdout, stderr: capIo.stderr });
    assert.equal(capCode, 0, capIo.err);
    const capOut = JSON.parse(capIo.out) as { quota?: { tiers?: { scarce?: { exhausted?: boolean } } } };
    assert.equal(capOut.quota?.tiers?.scarce?.exhausted, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
