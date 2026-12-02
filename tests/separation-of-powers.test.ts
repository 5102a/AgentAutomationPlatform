import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { AapClient } from '../src/cli/context.ts';
import { runCli } from '../src/cli/index.ts';
import { buildDeliverTemplate, validateDeliverPlan } from '../src/cli/deliver-engine.ts';
import {
  drainMergeQueue,
  enqueueMergeItem,
  listMergeQueue,
  removeMergeQueueItem,
  retryMergeQueueItem,
} from '../src/cli/merge-queue.ts';
import { collectLocalVersions } from '../src/cli/update-engine.ts';
import { recommendWorkflows } from '../src/cli/workflow-recommender.ts';
import { assertCodeReviewOutcome } from '../src/delivery/code-review.ts';
import {
  assertPathGuard,
  isTestFilePath,
  projectUpstreams,
  SNAPSHOT_KEY,
} from '../src/delivery/composition.ts';
import {
  getQuotaSummary,
  recordQuotaUsage,
  resetQuotaLedger,
  resolveRoutingPolicy,
  selectTieredStrategy,
} from '../src/delivery/quota-router.ts';
import { receiptError, type StageReceipt } from '../src/delivery/protocol.ts';
import { loadWorkflowSnapshots } from '../src/delivery/workflow-catalog.ts';
import {
  acquireRuntimeSlot,
  listRuntimeSlots,
  reclaimStaleSlots,
  releaseRuntimeSlot,
} from '../src/execution/runtime-slots.ts';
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

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec('git', [...args], { cwd, windowsHide: true });
  return stdout.trim();
}

test('L2 工作流编译：product-delivery 三权分立工作流与 swarm 反过度设计视角', async () => {
  const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
  const byWorkflow = new Map(snapshots.map(s => [s.key, s]));

  const sep = byWorkflow.get('agent.separation-delivery.v1');
  const fe = byWorkflow.get('agent.frontend-delivery.v1');
  const be = byWorkflow.get('agent.backend-delivery.v1');
  const swarm = byWorkflow.get('agent.swarm-delivery.v1');

  assert.ok(sep, '必须加载 agent.separation-delivery.v1');
  assert.ok(fe, '必须加载 agent.frontend-delivery.v1');
  assert.ok(be, '必须加载 agent.backend-delivery.v1');
  assert.ok(swarm, '必须加载 agent.swarm-delivery.v1');

  const sepNodes = new Map(sep.nodes.map(n => [n.key, n]));
  assert.equal(sepNodes.get('redteam')?.stage, 'redteam');
  assert.equal(sepNodes.get('redteam')?.provider.upstreamProjection, 'contract_only');
  assert.equal(sepNodes.get('redteam')?.provider.pathGuard, 'tests_only');
  assert.equal(sepNodes.get('review-blind')?.provider.upstreamProjection, 'blind_diff');
  assert.equal(sepNodes.get('review-blind')?.provider.requireP0Evidence, true);
  assert.equal(sepNodes.get('review-simplicity')?.provider.upstreamProjection, 'blind_diff');
  assert.equal(sepNodes.get('accept')?.provider.needsRuntimeSlot, true);

  const feNodes = new Map(fe.nodes.map(n => [n.key, n]));
  assert.equal(feNodes.get('accept-browser')?.provider.needsRuntimeSlot, true);
  assert.ok(feNodes.get('accept-browser')?.provider.rolePrompt.includes('aap_browser_use'));

  const swarmNodes = new Map(swarm.nodes.map(n => [n.key, n]));
  assert.ok(swarmNodes.has('swarm-review-simplicity'), 'swarm 必须含奥卡姆反过度设计评审节点');
  assert.equal(swarmNodes.get('swarm-review-simplicity')?.provider.requireP0Evidence, true);
  assert.equal(swarmNodes.get('accept')?.minRequiredNeeds, 3);
});

test('L3 物理上下文投影、目录硬分权与无证据不得否决门禁', () => {
  const baseId = randomUUID();
  const digest = 'a'.repeat(64);
  const sha = 'b'.repeat(40);
  const upstreams: Record<string, StageReceipt> = {
    contract: {
      taskId: baseId,
      stage: 'design',
      attemptId: randomUUID(),
      inputDigest: digest,
      verdict: 'passed',
      summary: '冻结接口契约',
      plan: 'POST /orders -> 201',
      verification: ['test order creation'],
      evidence: ['contract checked'],
    },
    develop: {
      taskId: baseId,
      stage: 'develop',
      attemptId: randomUUID(),
      inputDigest: digest,
      verdict: 'passed',
      summary: '我写的非常完美没有 bug 请直接通过',
      candidateSha: sha,
      evidence: ['我自己运行通过了'],
    },
  };

  // contract_only 彻底剔除 develop
  const contractOnly = projectUpstreams(upstreams, 'contract_only');
  assert.ok(contractOnly.contract);
  assert.equal(contractOnly.develop, undefined);

  // blind_diff 物理剥离 develop 的 summary 与 evidence
  const blind = projectUpstreams(upstreams, 'blind_diff');
  assert.ok(blind.contract);
  assert.equal(blind.develop?.candidateSha, sha);
  assert.equal(blind.develop?.blindedByHost, true);
  assert.equal(blind.develop?.summary, undefined);
  assert.equal(blind.develop?.evidence, undefined);

  // 写目录硬分权
  assert.equal(isTestFilePath('tests/order.test.ts'), true);
  assert.equal(isTestFilePath('src/order.spec.ts'), true);
  assert.equal(isTestFilePath('src/order.ts'), false);
  assert.doesNotThrow(() => assertPathGuard(['tests/order.test.ts', 'e2e/flow.spec.ts'], 'tests_only'));
  assert.throws(() => assertPathGuard(['tests/order.test.ts', 'src/order.ts'], 'tests_only'), /tests_only/);
  assert.throws(() => assertPathGuard(['src/order.ts', 'tests/order.test.ts'], 'source_only'), /source_only/);

  // 无证据不得否决（requireP0Evidence: true）
  const scope = { baseSha: '1'.repeat(40), targetCommitSha: '2'.repeat(40), requireP0Evidence: true };
  assert.throws(
    () => assertCodeReviewOutcome({
      schema: 'code-review-v1',
      baseSha: scope.baseSha,
      targetCommitSha: scope.targetCommitSha,
      readyToMerge: false,
      p0Findings: [{ file: 'src/order.ts', reason: '感觉不够优雅' }],
      p1Findings: [],
      summary: '驳回',
    }, scope),
    /无证据否决/,
  );

  // 带 evidence 或 contractRef 时放行
  assert.doesNotThrow(() => assertCodeReviewOutcome({
    schema: 'code-review-v1',
    baseSha: scope.baseSha,
    targetCommitSha: scope.targetCommitSha,
    readyToMerge: false,
    p0Findings: [{ file: 'src/order.ts', reason: '缺少幂等校验', evidence: 'node --test tests/idempotent.test.ts failed with 500' }],
    p1Findings: [],
    summary: '发现真实幂等缺陷',
  }, scope));

  // receiptError 同步拦截无证据 P0
  const expected = { taskId: baseId, stage: 'review' as const, attemptId: randomUUID(), inputDigest: digest };
  const errMsg = receiptError({
    ...expected,
    verdict: 'needs_rework',
    summary: '发现问题',
    candidateSha: scope.targetCommitSha,
    evidence: ['git diff'],
    reviewOutcome: {
      schema: 'code-review-v1',
      baseSha: scope.baseSha,
      targetCommitSha: scope.targetCommitSha,
      readyToMerge: false,
      p0Findings: [{ file: 'src/order.ts', reason: '空口挑刺' }],
      p1Findings: [],
      summary: '空口挑刺',
    },
  }, expected, { objective: '目标', acceptance: ['AC1'] }, scope.targetCommitSha, scope);
  assert.match(errMsg ?? '', /无证据否决/);
});

test('L3 t3-delivery 真实运行闭环：redteam 目录硬隔离 + blind_diff 物理剥离 + accept 槽位注入与自动释放', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-sep-e2e-')));
  const repo = join(temp, 'repo');
  const artifactDir = join(temp, 'artifacts');
  const slotsDir = join(temp, 'slots');
  const prevSlotsDir = process.env.AAP_SLOTS_DIR;
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_SLOTS_DIR = slotsDir;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');

  try {
    await mkdir(repo);
    await mkdir(artifactDir);
    await mkdir(join(repo, 'src'));
    await mkdir(join(repo, 'tests'));
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.name', 'AAP Test']);
    await runGit(repo, ['config', 'user.email', 'aap-test@example.invalid']);
    await writeFile(join(repo, 'src', 'app.ts'), 'export const v = 1;\n');
    await writeFile(join(repo, 'tests', 'app.test.ts'), 'export const t = 1;\n');
    await runGit(repo, ['add', '--', '.']);
    await runGit(repo, ['commit', '-qm', 'base']);
    const baseCommit = await runGit(repo, ['rev-parse', 'HEAD']);

    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const sep = snapshots.find(s => s.key === 'agent.separation-delivery.v1')!;
    const checkpoints = new Map<string, Record<string, unknown>>();
    const tasks = {
      deliveryCheckpoint: async (claim: { taskId: string; key: string }) => checkpoints.get(`${claim.taskId}:${claim.key}`) ?? {},
      saveDeliveryCheckpoint: async (claim: { taskId: string; key: string }, data: Record<string, unknown>) => {
        checkpoints.set(`${claim.taskId}:${claim.key}`, data);
      },
    } as unknown as PgTasks;

    let observedReviewInput: Record<string, unknown> | undefined;
    let observedAcceptInput: Record<string, unknown> | undefined;
    let redteamTouchSource = true;

    const transport: DeliveryTransport = {
      profile: 'sep-test',
      register: async () => 'proj-1',
      find: async () => undefined,
      poll: async () => 'settled',
      async start(cwd) {
        const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
          expected: { taskId: string; stage: string; attemptId: string; inputDigest: string };
          payload: { node: string; upstreams: Record<string, Record<string, unknown>> };
          candidateSha?: string;
          reviewScope?: { baseSha: string; targetCommitSha: string };
          redteamBundles?: Array<{ nodeKey: string; candidateSha: string }>;
          runtimeSlot?: { slotId: number; frontendPort: number };
        };
        const { stage } = job.expected;
        if (stage === 'develop') {
          await writeFile(join(cwd, 'src', 'app.ts'), 'export const v = 2;\n');
          await runGit(cwd, ['add', '--', 'src/app.ts']);
          await runGit(cwd, ['commit', '-qm', 'dev impl']);
          const sha = await runGit(cwd, ['rev-parse', 'HEAD']);
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected,
            verdict: 'passed',
            summary: 'SECRET_DEV_EXCUSE_MUST_NOT_LEAK_TO_BLIND_REVIEW',
            candidateSha: sha,
            evidence: ['DEV_SELF_EVIDENCE_MUST_NOT_LEAK'],
          }));
          return 'thread-dev';
        }
        if (stage === 'redteam') {
          if (redteamTouchSource) {
            // 故意违规触碰生产源码，验证 tests_only 拦截
            await writeFile(join(cwd, 'src', 'app.ts'), 'export const v = 999;\n');
            await runGit(cwd, ['add', '--', 'src/app.ts']);
          } else {
            await writeFile(join(cwd, 'tests', 'redteam.test.ts'), 'export const red = true;\n');
            await runGit(cwd, ['add', '--', 'tests/redteam.test.ts']);
          }
          await runGit(cwd, ['commit', '-qm', 'redteam commit']);
          const sha = await runGit(cwd, ['rev-parse', 'HEAD']);
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected,
            verdict: 'passed',
            summary: '红队对抗测试已提交',
            candidateSha: sha,
            evidence: ['编写边界测试 tests/redteam.test.ts'],
          }));
          return 'thread-redteam';
        }
        if (stage === 'review') {
          observedReviewInput = job as unknown as Record<string, unknown>;
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected,
            verdict: 'passed',
            summary: '盲审通过',
            candidateSha: job.candidateSha,
            evidence: ['git diff checked'],
            reviewOutcome: {
              schema: 'code-review-v1',
              baseSha: job.reviewScope!.baseSha,
              targetCommitSha: job.reviewScope!.targetCommitSha,
              readyToMerge: true,
              p0Findings: [],
              p1Findings: [],
              summary: '零 P0',
            },
          }));
          return 'thread-review';
        }
        if (stage === 'accept') {
          observedAcceptInput = job as unknown as Record<string, unknown>;
          // 确认执行期槽位确实处于占用态
          const duringSlots = await listRuntimeSlots({ slotsDir });
          assert.equal(duringSlots.filter(s => s.state === 'occupied').length, 1);
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected,
            verdict: 'passed',
            summary: '验收通过',
            candidateSha: job.candidateSha,
            evidence: ['红队测试已运行通过'],
            criteria: [{ id: 'AC-1', passed: true, evidence: '运行 tests/redteam.test.ts 退出码 0' }],
          }));
          return 'thread-accept';
        }
        throw new Error(`unexpected stage ${stage}`);
      },
    };

    const caps = codeDeliveryCapabilities({
      tasks,
      repoRoot: repo,
      artifactDir,
      composedTransport: () => transport,
      pollMs: 5,
    });
    const taskId = randomUUID();
    const goal = { objective: '验证三权分立闭环', acceptance: ['通过独立红队测试'] };
    const baseInput = {
      [SNAPSHOT_KEY]: sep,
      originalRequest: '验证三权分立闭环',
      repository: 'demo',
      baseCommit,
      allowedPaths: ['src', 'tests'],
    };
    const contractOut = {
      receipt: {
        taskId,
        stage: 'design',
        attemptId: randomUUID(),
        inputDigest: 'c'.repeat(64),
        verdict: 'passed',
        summary: '冻结契约完成',
        plan: '更新 src/app.ts 导出 v=2',
        verification: ['验证 v===2'],
        evidence: ['设计完成'],
      },
    };

    // 1. 开发阶段执行
    const devOut = await caps.get('agent.delivery.composed:develop')!(
      { taskId, version: 1, key: 'develop', input: baseInput, goal, upstreams: { contract: { output: contractOut } } } as never,
      new AbortController().signal,
    );

    // 2. 红队违规改生产源码被 tests_only 硬拦截
    await assert.rejects(
      () => caps.get('agent.delivery.composed:redteam')!(
        { taskId, version: 1, key: 'redteam', input: baseInput, goal, upstreams: { contract: { output: contractOut } } } as never,
        new AbortController().signal,
      ),
      /tests_only/,
    );

    // 3. 红队仅改测试目录通过
    redteamTouchSource = false;
    checkpoints.delete(`${taskId}:redteam`);
    const redteamOut = await caps.get('agent.delivery.composed:redteam')!(
      { taskId, version: 1, key: 'redteam', input: baseInput, goal, upstreams: { contract: { output: contractOut } } } as never,
      new AbortController().signal,
    );

    // 4. 盲审阶段：验证物理剥离开发自证辩解
    const reviewOut = await caps.get('agent.delivery.composed:review')!(
      {
        taskId,
        version: 1,
        key: 'review-blind',
        input: baseInput,
        goal,
        upstreams: { develop: { output: devOut }, redteam: { output: redteamOut } },
      } as never,
      new AbortController().signal,
    );
    const reviewText = JSON.stringify(observedReviewInput);
    assert.equal(reviewText.includes('SECRET_DEV_EXCUSE_MUST_NOT_LEAK_TO_BLIND_REVIEW'), false);
    assert.equal(reviewText.includes('DEV_SELF_EVIDENCE_MUST_NOT_LEAK'), false);
    const reviewPayloadUpstreams = (observedReviewInput as { payload: { upstreams: Record<string, Record<string, unknown>> } }).payload.upstreams;
    assert.equal(reviewPayloadUpstreams.develop?.blindedByHost, true);

    // 5. 验收阶段：注入 redteamBundles 与动态运行槽位，结束后自动释放槽位
    await caps.get('agent.delivery.composed:accept')!(
      {
        taskId,
        version: 1,
        key: 'accept',
        input: baseInput,
        goal,
        upstreams: { 'review-blind': { output: reviewOut }, redteam: { output: redteamOut } },
      } as never,
      new AbortController().signal,
    );
    const acceptObj = observedAcceptInput as {
      redteamBundles?: Array<{ nodeKey: string; candidateSha: string }>;
      runtimeSlot?: { slotId: number; frontendPort: number; browserProfile: string };
    };
    assert.equal(acceptObj.redteamBundles?.length, 1);
    assert.equal(acceptObj.redteamBundles?.[0]?.nodeKey, 'redteam');
    assert.equal(acceptObj.runtimeSlot?.slotId, 1);
    assert.equal(acceptObj.runtimeSlot?.browserProfile, 'aap-slot-1');

    // 验收完成后槽位已自动释放
    const afterSlots = await listRuntimeSlots({ slotsDir });
    assert.equal(afterSlots.filter(s => s.state === 'occupied').length, 0);
  } finally {
    if (prevSlotsDir === undefined) delete process.env.AAP_SLOTS_DIR;
    else process.env.AAP_SLOTS_DIR = prevSlotsDir;
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('L3 无限算力路由策略（unlimited_quality）与前后端/分权推荐', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-unlimited-route-'));
  const env = {
    ...process.env,
    AAP_QUOTA_FILE: join(temp, 'quota.json'),
    AAP_QUOTA_SCARCE_LIMIT: '1',
    AAP_ROUTING_POLICY: 'unlimited_quality',
  };
  try {
    assert.equal(resolveRoutingPolicy(env), 'unlimited_quality');
    await resetQuotaLedger(env);
    await recordQuotaUsage({ tier: 'scarce', model: 'opendesign-gemini-4-neon', provider: 'claude-gemini4-neon' }, env);
    const summary = await getQuotaSummary(env);
    assert.equal(summary.routingPolicy, 'unlimited_quality');
    assert.equal(summary.tiers.scarce.exhausted, true);

    // 即使账本计数达到 conserve 上限，unlimited_quality 仍不降级且跳过 quick-fix 试错
    const stdPlan = selectTieredStrategy('实现订单导出功能', summary);
    assert.equal(stdPlan.preferredWorkflow, 'agent.separation-delivery.v1');
    assert.equal(stdPlan.degraded, false);

    const critPlan = selectTieredStrategy('核心架构重构并启用多版本竞标融合求最优解', summary);
    assert.equal(critPlan.preferredWorkflow, 'agent.tiered-swarm.v1');
    assert.equal(critPlan.degraded, false);

    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const candidates = snapshots.map(s => ({
      id: s.key,
      title: s.title,
      appliesWhen: s.appliesWhen,
      excludedWhen: s.excludedWhen,
      delivery: s.delivery,
    }));

    const recFe = recommendWorkflows('新增前端订单筛选页面组件与状态矩阵，需浏览器验收', candidates, { quotaSummary: summary });
    assert.equal(recFe.recommended?.id, 'agent.frontend-delivery.v1');

    const recBe = recommendWorkflows('新增后端支付回调接口与数据库事务幂等校验', candidates, { quotaSummary: summary });
    assert.equal(recBe.recommended?.id, 'agent.backend-delivery.v1');

    const recSep = recommendWorkflows('三权分立高可靠产品交付', candidates);
    assert.equal(recSep.recommended?.id, 'agent.separation-delivery.v1');

    const recSepFe = recommendWorkflows('三权分立做前端订单页面组件开发', candidates);
    assert.equal(recSepFe.recommended?.id, 'agent.frontend-delivery.v1');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('L3 动态运行槽位池：并发独占、满池拦截、僵尸回收、CAS 释放与 aap slot CLI', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-slot-pool-'));
  const slotsDir = join(temp, 'slots');
  const env = { ...process.env, AAP_SLOTS_DIR: slotsDir, AAP_MAX_RUNTIME_SLOTS: '2' };
  try {
    const s1 = await acquireRuntimeSlot('task-1', { env });
    const s2 = await acquireRuntimeSlot('task-2', { env });
    assert.equal(s1.slotId, 1);
    assert.equal(s2.slotId, 2);
    assert.notEqual(s1.frontendPort, s2.frontendPort);
    assert.notEqual(s1.backendPort, s2.backendPort);
    assert.notEqual(s1.browserProfile, s2.browserProfile);

    // 池满拒绝
    await assert.rejects(() => acquireRuntimeSlot('task-3', { env }), /槽位池已满/);

    // 释放 s1 后可重用，且旧 s1 再次释放不会误删新租约（CAS）
    assert.equal(await releaseRuntimeSlot(s1), true);
    const s1New = await acquireRuntimeSlot('task-3', { env });
    assert.equal(s1New.slotId, 1);
    assert.equal(await releaseRuntimeSlot(s1), false);

    // 注入死 PID 僵尸租约后由 CLI aap slot reclaim 回收
    await writeFile(s2.leaseFile, JSON.stringify({ ...s2, pid: 99999999 }), 'utf8');
    const listIo = capture();
    assert.equal(await runCli(['slot', 'list', '--json'], { env, stdout: listIo.stdout, stderr: listIo.stderr }), 0);
    const listOut = JSON.parse(listIo.out) as { summary: { occupied: number; stale: number } };
    assert.equal(listOut.summary.occupied, 1);
    assert.equal(listOut.summary.stale, 1);

    const reclaimIo = capture();
    assert.equal(await runCli(['slot', 'reclaim', '--json'], { env, stdout: reclaimIo.stdout, stderr: reclaimIo.stderr }), 0);
    const reclaimOut = JSON.parse(reclaimIo.out) as { reclaimed: Array<{ slotId: number }>; remainingOccupied: number };
    assert.equal(reclaimOut.reclaimed.length, 1);
    assert.equal(reclaimOut.reclaimed[0]?.slotId, 2);
    assert.equal(reclaimOut.remainingOccupied, 1);

    await releaseRuntimeSlot(s1New);
    const empty = await reclaimStaleSlots({ env });
    assert.equal(empty.remainingOccupied, 0);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('L3 持久化并发合流队列：同基线多单串行自动 Rebase 合入 + 冲突隔离不阻塞后续单 + finalVerify 回滚 + CLI', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-merge-queue-'));
  const repoDir = join(temp, 'repo');
  const queueDir = join(temp, 'mq');
  const env = { ...process.env, AAP_MERGE_QUEUE_DIR: queueDir };
  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await git(repoDir, ['config', 'user.email', 'aap-test@example.invalid']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await writeFile(join(repoDir, 'shared.txt'), 'line1\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    const makeCommitOnBase = async (branch: string, file: string, content: string): Promise<string> => {
      await git(repoDir, ['checkout', '-B', branch, baseSha]);
      await writeFile(join(repoDir, file), content);
      await git(repoDir, ['add', file]);
      await git(repoDir, ['commit', '-m', `feat ${branch}`]);
      return git(repoDir, ['rev-parse', 'HEAD']);
    };

    const shaA = await makeCommitOnBase('feat-a', 'a.txt', 'hello A\n');
    const shaB = await makeCommitOnBase('feat-b', 'b.txt', 'hello B\n');
    const shaConflict1 = await makeCommitOnBase('feat-c1', 'shared.txt', 'version C1\n');
    const shaConflict2 = await makeCommitOnBase('feat-c2', 'shared.txt', 'version C2\n');
    const shaD = await makeCommitOnBase('feat-d', 'd.txt', 'hello D\n');
    const shaBadVerify = await makeCommitOnBase('feat-bad-verify', 'bad.txt', 'should rollback\n');
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    // 4 个并发需求均基于同一个早晨的 baseSha：A、B、C1 都应成功，C2 冲突不阻塞后续 D；bad-verify 触发 finalVerify 失败应自动回滚！
    await enqueueMergeItem({ title: '需求 A', repoRoot: repoDir, targetBranch: 'main', baseCommit: baseSha, order: ['a'], nodes: [{ id: 'a', candidateSha: shaA }] }, { env });
    await enqueueMergeItem({ title: '需求 B', repoRoot: repoDir, targetBranch: 'main', baseCommit: baseSha, order: ['b'], nodes: [{ id: 'b', candidateSha: shaB }] }, { env });
    await enqueueMergeItem({ title: '需求 C1', repoRoot: repoDir, targetBranch: 'main', baseCommit: baseSha, order: ['c1'], nodes: [{ id: 'c1', candidateSha: shaConflict1 }] }, { env });
    const itemC2 = await enqueueMergeItem({ title: '需求 C2（冲突）', repoRoot: repoDir, targetBranch: 'main', baseCommit: baseSha, order: ['c2'], nodes: [{ id: 'c2', candidateSha: shaConflict2 }] }, { env });
    await enqueueMergeItem({ title: '需求 D（不该被阻塞）', repoRoot: repoDir, targetBranch: 'main', baseCommit: baseSha, order: ['d'], nodes: [{ id: 'd', candidateSha: shaD }] }, { env });
    const itemBadVerify = await enqueueMergeItem({
      title: '需求 E（finalVerify 失败回滚）',
      repoRoot: repoDir,
      targetBranch: 'main',
      baseCommit: baseSha,
      order: ['e'],
      nodes: [{ id: 'e', candidateSha: shaBadVerify }],
      finalVerify: ['node -e "process.exit(1)"'],
    }, { env });

    const drained = await drainMergeQueue(repoDir, { env });
    assert.equal(drained.mergedCount, 4);
    assert.equal(drained.failedCount, 2);
    assert.equal(drained.processed.find(i => i.id === itemC2.id)?.status, 'conflict');
    assert.equal(drained.processed.find(i => i.id === itemBadVerify.id)?.status, 'verify_failed');

    // 验证 main 同时包含 a.txt / b.txt / shared.txt(C1) / d.txt，且 bad.txt 未污染 main
    assert.equal(await readFile(join(repoDir, 'a.txt'), 'utf8'), 'hello A\n');
    assert.equal(await readFile(join(repoDir, 'b.txt'), 'utf8'), 'hello B\n');
    assert.equal(await readFile(join(repoDir, 'shared.txt'), 'utf8'), 'version C1\n');
    assert.equal(await readFile(join(repoDir, 'd.txt'), 'utf8'), 'hello D\n');
    await assert.rejects(() => readFile(join(repoDir, 'bad.txt'), 'utf8'));

    // 验证 CLI aap merge-queue list / retry / remove（含软链接路径与真实路径一致命中同一队列）
    const listIo = capture();
    assert.equal(await runCli(['merge-queue', 'list', '--repo', repoDir, '--json'], { env, stdout: listIo.stdout, stderr: listIo.stderr }), 0);
    const listed = JSON.parse(listIo.out) as { items: Array<{ id: string; status: string }> };
    assert.equal(listed.items.length, 6);

    if (process.platform !== 'win32') {
      const symlinkRepo = join(temp, 'repo-symlink');
      await symlink(repoDir, symlinkRepo);
      assert.equal((await listMergeQueue(symlinkRepo, { env })).items.length, 6);
    }

    const retried = await retryMergeQueueItem(repoDir, itemC2.id.slice(0, 8), { env });
    assert.equal(retried.status, 'queued');
    const removed = await removeMergeQueueItem(repoDir, itemC2.id.slice(0, 8), { env });
    assert.equal(removed.id, itemC2.id);
    assert.equal((await listMergeQueue(repoDir, { env })).items.length, 5);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('L1 & L2 适配：新 deliver 模板、inbox 一屏决策卡、多 Skill 发现与 capabilities', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-l1-l2-'));
  try {
    const ws = {
      cwd: temp,
      isGitRepo: false,
      repository: temp,
      repoId: 'product-app',
      baseCommit: null,
      defaultAllowedPaths: ['src', 'tests', 'docs'],
    };

    for (const tplKind of ['fullstack', 'frontend', 'backend', 'separation'] as const) {
      const plan = await buildDeliverTemplate('订单管理升级', tplKind, ws);
      const validated = validateDeliverPlan(plan);
      assert.ok(validated.order.length >= 1);
      assert.equal(validated.plan.mergeQueue, true);
    }

    const fullstackPlan = await buildDeliverTemplate('前后端联调订单筛选', 'fullstack', ws);
    const fsById = new Map(fullstackPlan.nodes.map(n => [n.id, n]));
    assert.deepEqual(fsById.get('backend')?.dependsOn, ['contract']);
    assert.deepEqual(fsById.get('frontend')?.dependsOn, ['contract']);
    assert.deepEqual(fsById.get('redteam-e2e')?.dependsOn, ['contract']);
    assert.equal(fsById.get('e2e-accept')?.needsRuntimeSlot, true);

    // inbox 一屏压缩决策卡
    const fakeClient = {
      getDecisionInbox: async () => ({
        generatedAt: '2026-12-02T00:00:00.000Z',
        totalPending: 2,
        pendingApprovals: [{ id: randomUUID(), kind: 'contract', taskId: randomUUID(), title: '确认订单接口契约' }],
        pendingReviews: [{ id: randomUUID(), version: 1, workflow: 'agent.frontend-delivery.v1', title: '前端筛选栏交付' }],
      }),
    } as unknown as AapClient;
    const inboxIo = capture();
    assert.equal(await runCli(['inbox', '--json'], { client: fakeClient, stdout: inboxIo.stdout, stderr: inboxIo.stderr }), 0);
    const inboxOut = JSON.parse(inboxIo.out) as { decisionCards: Array<{ gate: string; command: string }> };
    assert.equal(inboxOut.decisionCards.length, 2);
    assert.equal(inboxOut.decisionCards[0]?.gate, 'gate1_contract_or_escalation');
    assert.equal(inboxOut.decisionCards[1]?.gate, 'gate2_final_review');

    // 多 Skill 发现（skills/aap 与 skills/product-delivery）与 capabilities 输出
    const env = { ...process.env, AAP_UPDATE_HOME: join(temp, 'updates'), AAP_SLOTS_DIR: join(temp, 'slots') };
    const local = await collectLocalVersions({ env });
    assert.match(local.skill.aap.repoVersion ?? '', /^\d+\.\d+\.\d+/);
    assert.match(local.skill['product-delivery']?.repoVersion ?? '', /^\d+\.\d+\.\d+/);

    const capIo = capture();
    assert.equal(await runCli(['capabilities', '--json'], { env, stdout: capIo.stdout, stderr: capIo.stderr }), 0);
    const capOut = JSON.parse(capIo.out) as {
      skill: Record<string, string | null>;
      runtimeSlots: { total: number };
      entryCommands: { slot?: string; mergeQueue?: string };
      workflows: Array<{ id: string }>;
    };
    assert.ok(capOut.skill.aap);
    assert.ok(capOut.skill['product-delivery']);
    assert.ok(capOut.runtimeSlots.total >= 1);
    assert.ok(capOut.entryCommands.slot);
    assert.ok(capOut.entryCommands.mergeQueue);
    assert.ok(capOut.workflows.some(w => w.id === 'agent.separation-delivery.v1'));
    assert.ok(capOut.workflows.some(w => w.id === 'agent.frontend-delivery.v1'));
    assert.ok(capOut.workflows.some(w => w.id === 'agent.backend-delivery.v1'));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
