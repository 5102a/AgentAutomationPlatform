import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import type { TaskDetail, WorkflowInfo } from '@aap/sdk';
import type { AapClient } from '../src/cli/context.ts';
import {
  executeDeliverPlan,
  loadResumeNodes,
  validateDeliverPlan,
} from '../src/cli/deliver-engine.ts';
import { integrateDeliverResults } from '../src/cli/deliver-integrate.ts';
import {
  deliveryDigest,
  SNAPSHOT_KEY,
  snapshotWorkflow,
  type T3Provider,
} from '../src/delivery/composition.ts';
import type { StageReceipt } from '../src/delivery/protocol.ts';
import { getQuotaSummary, recordQuotaUsage, resetQuotaLedger } from '../src/delivery/quota-router.ts';
import { inspectWorkflowCatalog, loadWorkflowSnapshots } from '../src/delivery/workflow-catalog.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks, TaskBusyError, type Workflow } from '../src/postgres/tasks.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { createApi } from '../src/server/http.ts';
import { startWorkerPool } from '../src/server/main.ts';

const exec = promisify(execFile);
const database = process.env.AAP_TEST_DATABASE_URL?.trim();

async function initRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await runGit(dir, ['init', '-q']);
  await runGit(dir, ['config', 'user.name', 'AAP RedBlue']);
  await runGit(dir, ['config', 'user.email', 'redblue@example.invalid']);
  await writeFile(join(dir, 'file.txt'), 'line1\n', 'utf8');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-qm', 'base']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

async function commitFile(repo: string, file: string, content: string, msg: string, fromRef: string): Promise<string> {
  await runGit(repo, ['checkout', '-q', '--detach', fromRef]);
  await writeFile(join(repo, file), content, 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-qm', msg]);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

async function withPgSchema<T>(prefix: string, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const schema = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    return await fn(pool);
  } finally {
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
}

function makeFakeTasks() {
  const checkpoints = new Map<string, Record<string, unknown>>();
  const tasks = {
    async deliveryCheckpoint(claim: { key: string }) {
      return checkpoints.get(claim.key) ?? {};
    },
    async saveDeliveryCheckpoint(claim: { key: string }, value: Record<string, unknown>) {
      checkpoints.set(claim.key, { ...(checkpoints.get(claim.key) ?? {}), ...value });
    },
  } as unknown as PgTasks;
  return { tasks, checkpoints };
}

function makeResumeHarness(env: NodeJS.ProcessEnv, defaultSha: string) {
  const workflows: WorkflowInfo[] = [{
    id: 'agent.code-quick-fix.v1', title: '快速修复', delivery: 'quick', inputSchema: {},
  }];
  let dispatched = 0;
  const authTasks = new Map<string, TaskDetail>();
  const makeCtx = (sha = defaultSha) => ({
    json: true,
    stdout: { write: () => true },
    stderr: { write: () => true },
    apiUrl: 'http://127.0.0.1:8786',
    env,
    client: {
      async listWorkflows() { return workflows; },
      async createTask(req: { title: string; workflow: string; input: Record<string, unknown> }) {
        dispatched += 1;
        const id = `00000000-0000-4000-8000-0000000080${String(dispatched).padStart(2, '0')}`;
        authTasks.set(id, {
          task: {
            id, title: req.title, workflow: req.workflow, status: 'delivered', version: 1,
            input: req.input as TaskDetail['task']['input'], goal: null,
            updatedAt: new Date().toISOString(), archivedAt: null,
          },
          steps: [{
            id: `step-${dispatched}`, version: 1, key: 'quick', status: 'done', attempt: 1, upstreamIds: [], error: null,
            output: {
              codeArtifacts: { commitSha: sha },
              codeVerification: { commitSha: sha, changedFiles: ['file.txt'] },
              receipt: { candidateSha: sha, summary: 'done' },
            },
          }],
          events: [], cursor: 1, delivery: null,
        });
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) {
        const found = authTasks.get(id);
        if (!found) throw new Error('404 not found');
        return found;
      },
      async *watchTaskEvents() { /* done */ },
    } as unknown as AapClient,
    runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  return { makeCtx, authTasks, getDispatched: () => dispatched };
}

test('对抗 #1（Git 隔离 Worktree 合流 + 原生原子 CAS + read-tree -m -u 护栏）', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-git-')));
  try {
    // 静态守卫：严禁出现 git reset --hard
    const integrateSrc = await readFile(new URL('../src/cli/deliver-integrate.ts', import.meta.url), 'utf8');
    assert.equal(/['"]reset['"]\s*,\s*['"]--hard['"]/.test(integrateSrc), false);

    const repo = join(temp, 'repo');
    const base = await initRepo(repo);
    const shaA = await commitFile(repo, 'file.txt', 'line1\nfrom-A\n', 'nodeA', base);
    const shaConflict = await commitFile(repo, 'file.txt', 'line1\nconflict-B\n', 'nodeConflict', base);
    const shaClean = await commitFile(repo, 'added.txt', 'hello\n', 'nodeClean', base);
    await runGit(repo, ['checkout', '-q', '-B', 'main', base]);

    // 1. cherry-pick 冲突与 finalVerify 失败均在隔离 worktree 内销毁，主仓零修改、零脏文件
    const conflictRes = await integrateDeliverResults(repo, base, ['a', 'b'], new Map([
      ['a', { id: 'a', title: 'a', status: 'delivered', ok: true, candidateSha: shaA, durationMs: 5 }],
      ['b', { id: 'b', title: 'b', status: 'delivered', ok: true, candidateSha: shaConflict, durationMs: 5 }],
    ]));
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.rolledBack, true);
    assert.equal(await runGit(repo, ['rev-parse', 'HEAD']), base);
    assert.equal(await runGit(repo, ['status', '--porcelain']), '');

    const verifyFail = await integrateDeliverResults(
      repo, base, ['clean'],
      new Map([['clean', { id: 'clean', title: 'clean', status: 'delivered', ok: true, candidateSha: shaClean, durationMs: 5 }]]),
      { finalVerify: ['node -e "require(\'fs\').writeFileSync(\'dirty.tmp\',\'x\'); process.exit(1)"'] },
    );
    assert.equal(verifyFail.ok, false);
    assert.equal(verifyFail.rolledBack, true);
    assert.equal(await runGit(repo, ['rev-parse', 'HEAD']), base);
    assert.equal(await runGit(repo, ['status', '--porcelain']), '');

    // 2. 并发推进目标分支时，Git 原生 ref CAS 拒绝覆盖外部提交
    const shaOther = await commitFile(repo, 'other.txt', 'other\n', 'other', base);
    await runGit(repo, ['checkout', '-q', '-B', 'main', base]);
    await runGit(repo, ['branch', 'target-cas', base]);
    const raced = await integrateDeliverResults(
      repo, base, ['clean'],
      new Map([['clean', { id: 'clean', title: 'clean', status: 'delivered', ok: true, candidateSha: shaClean, durationMs: 5 }]]),
      {
        targetBranch: 'target-cas',
        finalVerify: [`git -C "${repo}" update-ref refs/heads/target-cas ${shaOther} ${base}`],
      },
    );
    assert.equal(raced.ok, false);
    assert.match(raced.error ?? '', /CAS/);
    assert.equal(await runGit(repo, ['rev-parse', 'refs/heads/target-cas']), shaOther);

    // 3. 工作区有未提交冲突改动时，read-tree -m -u 安全中止，不回退已推进 ref 且不丢用户现场
    await writeFile(join(repo, 'file.txt'), 'USER_DIRTY\n', 'utf8');
    await runGit(repo, ['update-ref', 'refs/heads/main', shaA, base]);
    await assert.rejects(() => runGit(repo, ['read-tree', '-m', '-u', base, shaA]));
    assert.equal(await runGit(repo, ['rev-parse', 'refs/heads/main']), shaA);
    assert.equal(await readFile(join(repo, 'file.txt'), 'utf8'), 'USER_DIRTY\n');

    // 4. 恢复干净后正常合流并同步主工作区
    await runGit(repo, ['checkout', '-q', '--', 'file.txt']);
    await runGit(repo, ['update-ref', 'refs/heads/main', base, shaA]);
    const okRes = await integrateDeliverResults(
      repo, base, ['clean'],
      new Map([['clean', { id: 'clean', title: 'clean', status: 'delivered', ok: true, candidateSha: shaClean, durationMs: 5 }]]),
    );
    assert.equal(okRes.ok, true, okRes.error ?? '合流应成功');
    assert.equal(await runGit(repo, ['rev-parse', 'HEAD']), okRes.integrationSha);
    assert.equal((await readFile(join(repo, 'added.txt'), 'utf8')).trim(), 'hello');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('对抗 #2（真实 PG · Worker 槽位韧性、finish 写库重试、原地自愈与 draining→stopped 禁复活）', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  await withPgSchema('aap_rb_worker', async pool => {
    const tasks = new PgTasks(pool);
    const registry = new PgWorkerRegistry(pool);
    const flow: Workflow = {
      key: 'test.rb.worker.v1',
      deliveryStep: 'work',
      steps: [{ key: 'work', capability: 'cap.rb', needs: [] }],
    };

    // 1. registerOrHeartbeat revive 语义：普通心跳粘性 stopped；active→stopped 可 revive；
    //    显式 draining 及 draining→stopped 均严禁被 revive:true 恢复为 active
    await registry.registerOrHeartbeat({ workerId: 'w-sql', host: 'box', pid: process.pid, capabilities: ['cap.rb'], maxConcurrency: 1 });
    await registry.markStopped('w-sql');
    assert.equal((await registry.registerOrHeartbeat({ workerId: 'w-sql', host: 'box', pid: process.pid, capabilities: ['cap.rb'], maxConcurrency: 1 })).status, 'stopped');
    const revived = await registry.registerOrHeartbeat({ workerId: 'w-sql', host: 'box', pid: process.pid, capabilities: ['cap.rb'], maxConcurrency: 1, revive: true });
    assert.equal(revived.status, 'active');
    assert.equal(revived.drainedAt, null);

    await registry.requestDrain('w-sql');
    assert.equal((await registry.registerOrHeartbeat({ workerId: 'w-sql', host: 'box', pid: process.pid, capabilities: ['cap.rb'], maxConcurrency: 1, revive: true })).status, 'draining');
    await registry.markStopped('w-sql');
    const afterDrainStop = await registry.registerOrHeartbeat({ workerId: 'w-sql', host: 'box', pid: process.pid, capabilities: ['cap.rb'], maxConcurrency: 1, revive: true });
    assert.equal(afterDrainStop.status, 'stopped', 'draining→stopped 绝不得被 revive 复活');
    assert.ok(afterDrainStop.drainedAt !== null);

    // 2. finish(output) 瞬断重试不覆写 error；全失败也不杀槽位；外部回收先自愈，连续 3 次失败才 faulted 退出
    const events: Record<string, unknown>[] = [];
    const origFinish = tasks.finish.bind(tasks);
    let failCount = 0;
    const t1 = randomUUID();
    const t2 = randomUUID();
    tasks.finish = async (claim, result) => {
      if (claim.taskId === t1 && failCount < 2) {
        failCount += 1;
        throw new Error(`transient db error #${failCount}`);
      }
      return origFinish(claim, result);
    };

    const runtime = await startWorkerPool({
      tasks, registry, workerId: 'w-live', capabilities: ['cap.rb'],
      maxConcurrency: 1, heartbeatMs: 80, staleAfterMs: 3000, log: e => events.push(e),
      backend: {
        id: 'rb-backend',
        async execute() { return { ok: true, artifactId: randomUUID(), sha256: 'a'.repeat(64) }; },
      },
    });
    try {
      await tasks.submit(t1, { title: 'retry-finish', input: {} }, flow);
      const waitReview = async (id: string) => {
        const dl = Date.now() + 5000;
        while (Date.now() < dl) {
          if ((await tasks.snapshot(id)).task.status === 'review') return true;
          await new Promise(r => setTimeout(r, 40));
        }
        return false;
      };
      assert.equal(await waitReview(t1), true, 'finish(output) 瞬断重试后必须成功交付而非覆写 error');

      // 外部回收为 stopped -> 进程内自愈 revive 恢复消费 t2
      await registry.markStopped('w-live');
      const dlRevive = Date.now() + 5000;
      while (Date.now() < dlRevive && !events.some(e => e.event === 'worker.self_revived')) {
        await new Promise(r => setTimeout(r, 40));
      }
      assert.ok(events.some(e => e.event === 'worker.self_revived'));
      await tasks.submit(t2, { title: 'after-revive', input: {} }, flow);
      assert.equal(await waitReview(t2), true, '自愈后必须继续消费后续任务');

      // 连续 3 次自愈失败 -> 以 faulted 退出
      const origReg = registry.registerOrHeartbeat.bind(registry);
      registry.registerOrHeartbeat = async input => {
        if (input.revive) throw new Error('permanent revive outage');
        return origReg(input);
      };
      await registry.markStopped('w-live');
      const summary = await Promise.race([
        runtime.done,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('未按预期 faulted 退出')), 5000)),
      ]);
      assert.equal(summary.status, 'faulted');
      assert.ok(events.some(e => e.event === 'worker.faulted'));
    } finally {
      runtime.forceStop();
      await runtime.done.catch(() => {});
    }
  });
});

test('对抗 #3（真实 PG · 工作流目录舱壁分层回退共享层 + /api/v1/health 零工作流 503 门禁）', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-cat-')));
  const localDir = join(temp, 'local');
  const emptyDir = join(temp, 'empty');
  try {
    await mkdir(localDir, { recursive: true });
    await mkdir(emptyDir, { recursive: true });
    // 同时注入：坏 JSON、坏 selection.json、缺字段 T3/Provider 覆盖、合法结构但缺能力的 T3 覆盖
    await writeFile(join(localDir, '01-broken.json'), '{bad json', 'utf8');
    await writeFile(join(localDir, 'selection.json'), '{bad selection', 'utf8');
    await writeFile(join(localDir, '10-bad-shape.json'), JSON.stringify({
      t3Providers: [{ key: 't3-accept-flash', revision: 1, instance: 'bad', model: 'm', capabilities: ['single_agent'] }],
      providers: [{ key: 'provider.code-scout', revision: 1, stage: 'scout', protocol: 1, rolePrompt: 'x', requires: ['inspect'], defaultT3: { key: 'missing', revision: 9 } }],
    }), 'utf8');
    await writeFile(join(localDir, '20-missing-cap.json'), JSON.stringify({
      t3Providers: [{ key: 't3-scout-flash', revision: 1, instance: 'local-broken-cap', model: 'm', capabilities: ['review'] }],
    }), 'utf8');

    const inspection = await inspectWorkflowCatalog({ localDir, extraCatalogFile: 'relative/not-abs.json' });
    const tiered = inspection.workflows.find(w => w.id === 'agent.tiered-swarm.v1');
    assert.ok(tiered, '坏本机覆盖绝不可拖垮共享工作流');
    assert.notEqual(tiered!.snapshot.nodes.find(n => n.key === 'scout')!.t3.instance, 'local-broken-cap');
    const skipped = inspection.skippedInvalid ?? [];
    assert.ok(skipped.some(s => s.id === '<extra-catalog>'));
    assert.ok(skipped.some(s => s.id === '<invalid-selection>'));
    assert.ok(skipped.some(s => s.id === 't3Provider:t3-scout-flash@1'));
    assert.ok(skipped.some(s => s.id === 'provider:provider.code-scout@1'));

    // 空目录 0 跳过、0 加载
    const emptyIns = await inspectWorkflowCatalog({ sharedDir: emptyDir, localDir: emptyDir, extraCatalogFile: null });
    assert.equal(emptyIns.workflows.length, 0);

    // /api/v1/health 门禁：loadedCount=0（无论 skippedInvalidCount 为 0 或 >0）返回 503；对照组返回 200
    await withPgSchema('aap_rb_health', async pool => {
      const tasks = new PgTasks(pool);
      const unhealthy = await createApi(tasks, null, {
        port: 9881, artifactDir: temp, includeBuiltinWorkflows: false, workflows: [],
        workflowCatalogHealth: { ok: true, loadedCount: 0, skippedInvalidCount: 0, reason: '零可用工作流' },
      });
      try {
        const res = await unhealthy.inject({ method: 'GET', url: '/api/v1/health', headers: { host: '127.0.0.1:9881' } });
        assert.equal(res.statusCode, 503);
        assert.equal(JSON.parse(res.body).ok, false);
      } finally {
        await unhealthy.close();
      }
      const healthy = await createApi(tasks, null, { port: 9882, artifactDir: temp });
      try {
        const res = await healthy.inject({ method: 'GET', url: '/api/v1/health', headers: { host: '127.0.0.1:9882' } });
        assert.equal(res.statusCode, 200);
      } finally {
        await healthy.close();
      }
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('对抗 #4（真实 PG · 确定性产物独占落盘 + verifiedOutput 先落库 + finish(error)/容错保留 checkpoint）', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-art-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const repo = join(temp, 'repo');
    const artifactDir = join(temp, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    const baseCommit = await initRepo(repo);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const quickSnap = snapshots.find(s => s.key === 'agent.code-quick-fix.v1')!;
    const tieredSnap = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;

    // 1. 确定性产物落盘后模拟 checkpoint 崩溃重入：不产生第二个孤儿文件，且无 .tmp-* 残留
    const { tasks: fakeTasks } = makeFakeTasks();
    const origSave = fakeTasks.saveDeliveryCheckpoint;
    let failOnce = true;
    fakeTasks.saveDeliveryCheckpoint = async (claim, value) => {
      if (failOnce && 'verifiedOutput' in value) {
        failOnce = false;
        throw new Error('crash right after artifact write');
      }
      return origSave(claim, value);
    };
    const caps = codeDeliveryCapabilities({
      tasks: fakeTasks, repoRoot: repo, artifactDir, pollMs: 10, waitMs: 5000,
      composedTransport: (p: T3Provider): DeliveryTransport => ({
        profile: `p-art-${p.key}`,
        register: async () => `proj-${p.key}`,
        find: async () => undefined,
        poll: async () => 'settled',
        async start(cwd) {
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
            expected: { taskId: string; stage: StageReceipt['stage']; attemptId: string; inputDigest: string };
          };
          await writeFile(join(cwd, 'file.txt'), 'line1\ndet\n', 'utf8');
          await runGit(cwd, ['add', 'file.txt']);
          await runGit(cwd, ['commit', '-qm', 'det']);
          const sha = await runGit(cwd, ['rev-parse', 'HEAD']);
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected, verdict: 'passed', summary: 'ok', evidence: ['ok'],
            candidateSha: sha, criteria: [{ id: 'AC-1', passed: true, evidence: 'ok' }],
          }), 'utf8');
          return 'thread-art-1';
        },
      }),
    });
    const quickClaim = {
      taskId: randomUUID(), version: 1, key: 'quick',
      input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 'det', [SNAPSHOT_KEY]: quickSnap },
      goal: { objective: '确定性产物', acceptance: ['ok'] }, upstreams: {},
    } as never;
    await assert.rejects(() => caps.get('agent.delivery.composed:quick')!(quickClaim, new AbortController().signal), /crash/);
    const afterCrash = (await readdir(artifactDir)).filter(f => f.endsWith('.json'));
    assert.equal(afterCrash.length, 1);
    const secondOut = await caps.get('agent.delivery.composed:quick')!(quickClaim, new AbortController().signal);
    const afterReplay = await readdir(artifactDir);
    assert.deepEqual(afterReplay.filter(f => f.endsWith('.json')), afterCrash, '重入必须复用确定性产物 ID，零孤儿文件');
    assert.ok(!afterReplay.some(f => f.includes('.tmp-')));
    assert.equal(`${String(secondOut.artifactId)}.json`, afterCrash[0]);

    // 2. 真实 PG：finish(error) 与容错跳过均保留已有 checkpoint（JSONB 合并）
    await withPgSchema('aap_rb_ckpt', async pool => {
      const pgTasks = new PgTasks(pool);
      const id1 = randomUUID();
      await pgTasks.submit(id1, { title: 'err-preserve', goal: { objective: 'ok', acceptance: ['ok'] }, input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 't' } }, snapshotWorkflow(quickSnap));
      const c1 = (await pgTasks.claim(60_000, 'w1'))!;
      const ckpt = { verifiedOutput: { artifactId: 'det', sha256: 'b'.repeat(64) }, verifiedInputDigest: 'c'.repeat(64) };
      await pgTasks.saveDeliveryCheckpoint(c1, ckpt);
      await pgTasks.finish(c1, { error: 'late transport err' });
      const { rows: [r1] } = await pool.query<{ output: Record<string, unknown> }>('SELECT output FROM steps WHERE id=$1', [c1.stepId]);
      assert.deepEqual(r1?.output, ckpt);

      const id2 = randomUUID();
      await pgTasks.submit(id2, { title: 'tolerate-merge', goal: { objective: 'ok', acceptance: ['ok'] }, input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 't' } }, snapshotWorkflow(tieredSnap));
      for (const key of ['scout', 'design']) {
        const c = (await pgTasks.claim(60_000, 'w1'))!;
        await pgTasks.finish(c, { output: { receipt: { taskId: id2, stage: key, attemptId: randomUUID(), inputDigest: 'a'.repeat(64), verdict: 'passed', summary: 'ok', evidence: ['ok'], ...(key === 'scout' ? { contextPack: 'f:1' } : { plan: 'p', verification: ['v'] }) } } });
      }
      const bid = (await pgTasks.claim(60_000, 'w1'))!;
      const prior = { deliveryAttempt: { id: randomUUID(), status: 'running' as const, inputDigest: 'e'.repeat(64), profile: 'p' }, verifiedInputDigest: 'f'.repeat(64) };
      await pgTasks.saveDeliveryCheckpoint(bid, prior);
      await pgTasks.finish(bid, { error: 'transient bid fail' });
      const { rows: [r2] } = await pool.query<{ status: string; output: Record<string, unknown> }>('SELECT status, output FROM steps WHERE id=$1', [bid.stepId]);
      assert.equal(r2?.status, 'done');
      assert.equal(r2?.output?.workflowBranchFailedTolerated, true);
      assert.deepEqual(r2?.output?.deliveryAttempt, prior.deliveryAttempt);
      assert.equal(r2?.output?.verifiedInputDigest, prior.verifiedInputDigest);
    });
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('对抗 #5（真实 PG · 下游重跑 Kahn 拓扑序 + 半绑定修复 + 断点续传 + replan(requireIdle) 防 TOCTOU）', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  await withPgSchema('aap_rb_rerun', async pool => {
    const tasks = new PgTasks(pool);
    const flow: Workflow = { key: 'test.rb.rerun.v1', deliveryStep: 'run', steps: [{ key: 'run', capability: 'cap.rr', needs: [] }] };
    const rerun = new PgRerun(pool, tasks, { resolveWorkflow: k => (k === flow.key ? flow : null) });

    // 1. 菱形直连+间接依赖（C 字典序小于 B）：Kahn 拓扑序必须排 B 在 C 前
    const a = '10000000-0000-4000-8000-000000000001';
    const c = '10000000-0000-4000-8000-000000000002';
    const b = '10000000-0000-4000-8000-000000000003';
    for (const [id, title] of [[a, 'A'], [b, 'B'], [c, 'C']] as const) await tasks.submit(id, { title, input: {} }, flow);
    await tasks.bind(b, 1, [{ taskId: a, version: 1 }]);
    await tasks.bind(c, 1, [{ taskId: a, version: 1 }, { taskId: b, version: 1 }]);
    await tasks.replan(a, 1, flow, p => p);
    assert.deepEqual((await rerun.planDownstream(a, 1)).items.map(i => i.taskId), [b, c]);
    const res1 = await rerun.recomputeDownstream(a, 1);
    assert.deepEqual(res1.rerun.map(i => i.taskId), [b, c]);
    assert.deepEqual(await tasks.dependencies(c, 2), [{ taskId: a, version: 2 }, { taskId: b, version: 2 }]);

    // 2. 半绑定自动修复 + 无关人工重规划不误传播
    const a2 = '20000000-0000-4000-8000-000000000001';
    const c2 = '20000000-0000-4000-8000-000000000002';
    const b2 = '20000000-0000-4000-8000-000000000003';
    for (const [id, title] of [[a2, 'A2'], [b2, 'B2'], [c2, 'C2']] as const) await tasks.submit(id, { title, input: {} }, flow);
    await tasks.bind(b2, 1, [{ taskId: a2, version: 1 }]);
    await tasks.bind(c2, 1, [{ taskId: a2, version: 1 }, { taskId: b2, version: 1 }]);
    await tasks.replan(a2, 1, flow, p => p);
    await tasks.replan(b2, 1, flow, p => p, [{ taskId: a2, version: 2 }]);
    await tasks.replan(c2, 1, flow, p => p, [{ taskId: a2, version: 2 }, { taskId: b2, version: 1 }]);
    await rerun.recomputeDownstream(a2, 1);
    assert.equal((await tasks.snapshot(c2)).task.version, 3);
    assert.deepEqual(await tasks.dependencies(c2, 3), [{ taskId: a2, version: 2 }, { taskId: b2, version: 2 }]);

    const a3 = randomUUID(), b3 = randomUUID(), c3 = randomUUID();
    for (const [id, title] of [[a3, 'A3'], [b3, 'B3'], [c3, 'C3']] as const) await tasks.submit(id, { title, input: {} }, flow);
    await tasks.bind(b3, 1, [{ taskId: a3, version: 1 }]);
    await tasks.bind(c3, 1, [{ taskId: b3, version: 1 }]);
    await tasks.replan(b3, 1, flow, p => p, []); // 无关人工重规划
    await tasks.replan(a3, 1, flow, p => p);
    const unrel = await rerun.recomputeDownstream(a3, 1);
    assert.equal(unrel.skipped.find(s => s.taskId === c3)?.reason, 'upstream-skipped');

    // 3. 中途 in-flight 断点续传 + TOCTOU 窗口内原子 requireIdle 拦截 TaskBusyError
    const a4 = randomUUID(), b4 = randomUUID();
    await tasks.submit(a4, { title: 'A4', input: {} }, flow);
    await tasks.submit(b4, { title: 'B4', input: {} }, flow);
    await tasks.bind(b4, 1, [{ taskId: a4, version: 1 }]);
    await tasks.replan(a4, 1, flow, p => p);
    const origReplan = tasks.replan.bind(tasks);
    let injected = false;
    tasks.replan = async (id, ver, wf, rev, ups, goal, opts) => {
      if (id === b4 && !injected) {
        injected = true;
        await pool.query("UPDATE steps SET status='running', attempt=1, lease_until=clock_timestamp() + interval '60 seconds' WHERE task_id=$1 AND version=1", [b4]);
      }
      return origReplan(id, ver, wf, rev, ups, goal, opts);
    };
    const toctou = await rerun.recomputeDownstream(a4, 1);
    assert.equal(toctou.skipped.find(s => s.taskId === b4)?.reason, 'in-flight');
    assert.equal((await tasks.snapshot(b4)).task.version, 1);
    await assert.rejects(() => origReplan(b4, 1, flow, p => p, [{ taskId: a4, version: 2 }], undefined, { requireIdle: true }), e => e instanceof TaskBusyError);

    // 释放租约后断点续传成功
    await pool.query("UPDATE steps SET status='queued', lease_until=NULL WHERE task_id=$1 AND version=1", [b4]);
    const resumed = await rerun.recomputeDownstream(a4, 1);
    assert.deepEqual(resumed.rerun.map(i => i.taskId), [b4]);
  });
});

test('对抗 #6（--resume-from 严格契约指纹、权威服务端核对与双向 candidateSha 校验）', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-res-')));
  const repoA = join(temp, 'repo-a');
  const repoB = join(temp, 'repo-b');
  const env = { ...process.env, AAP_MEMORY_FILE: join(temp, 'mem.json'), AAP_REPOSITORIES_FILE: join(temp, 'repos.json') };
  try {
    const baseA = await initRepo(repoA);
    const candA = await commitFile(repoA, 'a.txt', 'a\n', 'candA', baseA);
    await runGit(repoA, ['checkout', '-q', '-B', 'main', baseA]);
    const baseB = await initRepo(repoB);
    const candB = await commitFile(repoB, 'b.txt', 'b\n', 'candB', baseB);
    await runGit(repoB, ['checkout', '-q', '-B', 'main', baseB]);

    const h = makeResumeHarness(env, candA);
    const { plan: planA, order: orderA } = validateDeliverPlan({
      title: 'Plan A', repository: repoA, baseCommit: baseA,
      nodes: [{ id: 'core', goal: '实现 Alpha', workflow: 'agent.code-quick-fix.v1' }],
    });

    // 1. 首轮执行 -> 同仓同基线同 goal 允许复用（0 新派单）
    const run1 = await executeDeliverPlan(h.makeCtx(candA), planA, orderA, { learn: false });
    assert.equal(h.getDispatched(), 1);
    const realDigest = run1.nodes[0]!.specDigest!;
    const realTaskId = run1.nodes[0]!.taskId!;
    const prevA = loadResumeNodes(JSON.parse(JSON.stringify(run1)));
    const same = await executeDeliverPlan(h.makeCtx(candA), planA, orderA, { learn: false, resumeNodes: prevA });
    assert.deepEqual(same.resumedNodes, ['core']);
    assert.equal(h.getDispatched(), 1);

    // 2. 跨仓库 / 改 goal / 缺顶层元数据 / 缺 taskId / 不可达 SHA / 本地删 candidateSha / 服务端 rejected 一律拒复用
    const { plan: planB, order: orderB } = validateDeliverPlan({
      title: 'Plan B', repository: repoB, baseCommit: baseB,
      nodes: [{ id: 'core', goal: '实现 Alpha', workflow: 'agent.code-quick-fix.v1' }],
    });
    const { plan: planGoal2, order: orderGoal2 } = validateDeliverPlan({
      title: 'Plan A2', repository: repoA, baseCommit: baseA,
      nodes: [{ id: 'core', goal: '实现 Beta', workflow: 'agent.code-quick-fix.v1' }],
    });

    const cases: Array<[string, typeof planA, typeof orderA, string, ReturnType<typeof loadResumeNodes>]> = [
      ['跨仓库', planB, orderB, candB, prevA],
      ['改 goal', planGoal2, orderGoal2, candA, prevA],
      ['缺顶层元数据', planA, orderA, candA, loadResumeNodes({ nodes: [{ id: 'core', title: 'c', status: 'delivered', ok: true, taskId: realTaskId, candidateSha: candA, specDigest: realDigest }] })],
      ['缺 taskId', planA, orderA, candA, loadResumeNodes({ repository: run1.repository, repoRoot: run1.repoRoot, baseCommit: baseA, nodes: [{ id: 'core', title: 'c', status: 'delivered', ok: true, workflow: 'agent.code-quick-fix.v1', candidateSha: candA, specDigest: realDigest }] })],
      ['不可达 SHA', planA, orderA, candA, loadResumeNodes({ repository: run1.repository, repoRoot: run1.repoRoot, baseCommit: baseA, nodes: [{ id: 'core', title: 'c', status: 'delivered', ok: true, taskId: realTaskId, workflow: 'agent.code-quick-fix.v1', candidateSha: 'f'.repeat(40), specDigest: realDigest }] })],
      ['删本地 candidateSha', planA, orderA, candA, loadResumeNodes({ repository: run1.repository, repoRoot: run1.repoRoot, baseCommit: baseA, nodes: [{ id: 'core', title: 'c', status: 'delivered', ok: true, taskId: realTaskId, workflow: 'agent.code-quick-fix.v1', specDigest: realDigest }] })],
    ];
    let expectedDispatched = 1;
    for (const [label, p, o, sha, resumeNodes] of cases) {
      expectedDispatched += 1;
      const res = await executeDeliverPlan(h.makeCtx(sha), p, o, { learn: false, resumeNodes });
      assert.equal(res.resumedNodes, undefined, `${label} 严禁复用`);
      assert.equal(h.getDispatched(), expectedDispatched);
    }

    // 服务端状态变为 rejected -> 即使 specDigest 与 taskId 全匹配仍拒复用
    const auth = h.authTasks.get(realTaskId)!;
    h.authTasks.set(realTaskId, { ...auth, task: { ...auth.task, status: 'rejected' } });
    const rejectedRes = await executeDeliverPlan(h.makeCtx(candA), planA, orderA, { learn: false, resumeNodes: prevA });
    assert.equal(rejectedRes.resumedNodes, undefined);
    assert.equal(h.getDispatched(), expectedDispatched + 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('对抗 #7（真实 PG · T3 防双活与切新 Worktree + 兄弟并发 + 法定数双侧守卫）', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-t3-')));
  const prevQuota = process.env.AAP_QUOTA_FILE;
  process.env.AAP_QUOTA_FILE = join(temp, 'quota.json');
  try {
    const repo = join(temp, 'repo');
    const artifactDir = join(temp, 'artifacts');
    await mkdir(artifactDir, { recursive: true });
    const baseCommit = await initRepo(repo);
    const snapshots = await loadWorkflowSnapshots({ localDir: null, extraCatalogFile: null });
    const tiered = snapshots.find(s => s.key === 'agent.tiered-swarm.v1')!;

    // Part A: start() 抛错时先 find() 认回防双活
    const { tasks: tA } = makeFakeTasks();
    const startsA: string[] = [];
    const capsA = codeDeliveryCapabilities({
      tasks: tA, repoRoot: repo, artifactDir, pollMs: 10, waitMs: 5000,
      composedTransport: (p: T3Provider): DeliveryTransport => ({
        profile: `pa-${p.key}`, register: async () => `proj-${p.key}`, poll: async () => 'settled',
        async start(cwd) {
          startsA.push(p.key);
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as { expected: Record<string, unknown> };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({ ...job.expected, verdict: 'passed', summary: 'ok', evidence: ['ok'], contextPack: 'f:1' }), 'utf8');
          throw new Error('504 after start');
        },
        find: async () => (p.key === 't3-scout-flash' ? 'recovered-primary' : undefined),
      }),
    });
    const scoutClaim = {
      taskId: randomUUID(), version: 1, key: 'scout',
      input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 't3', [SNAPSHOT_KEY]: tiered },
      goal: { objective: 'scout', acceptance: ['ok'] }, upstreams: {},
    } as never;
    const outA = await capsA.get('agent.delivery.composed:scout')!(scoutClaim, new AbortController().signal);
    assert.deepEqual(startsA, ['t3-scout-flash']);
    assert.equal(outA.threadId, 'recovered-primary');

    // Part B: start() 抛错且 find() 抛错 -> 切 backupT3 刷新 projectId 并换全新隔离 worktree
    const { tasks: tB, checkpoints: ckB } = makeFakeTasks();
    const startsB: Array<{ provider: string; projectId: string; cwd: string }> = [];
    const capsB = codeDeliveryCapabilities({
      tasks: tB, repoRoot: repo, artifactDir, pollMs: 10, waitMs: 5000,
      composedTransport: (p: T3Provider): DeliveryTransport => ({
        profile: `pb-${p.key}`, register: async () => `proj-${p.key}`, poll: async () => 'settled',
        find: async () => { throw new Error('ECONNRESET'); },
        async start(cwd, projectId) {
          startsB.push({ provider: p.key, projectId, cwd });
          if (p.key === 't3-scout-flash') throw new Error('504');
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as { expected: Record<string, unknown> };
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({ ...job.expected, verdict: 'passed', summary: 'ok', evidence: ['ok'], contextPack: 'f:1' }), 'utf8');
          return 'thread-backup';
        },
      }),
    });
    const hop1 = await capsB.get('agent.delivery.composed:scout')!(scoutClaim, new AbortController().signal);
    assert.equal((hop1.deliveryAttempt as { backupIndex: number }).backupIndex, 1);
    ckB.set('scout', hop1);
    const hop2 = await capsB.get('agent.delivery.composed:scout')!(scoutClaim, new AbortController().signal);
    assert.equal(startsB.length, 2);
    assert.notEqual(startsB[0]!.cwd, startsB[1]!.cwd);
    assert.notEqual(startsB[0]!.projectId, startsB[1]!.projectId);
    assert.equal(hop2.projectId, 'proj-t3-accept-flash');

    // Part C: 无备用模型且 start()/find() 首次失败 -> 保留原 worktree 供下一次 reconcile 认回
    const quickNoBackup = structuredClone(snapshots.find(s => s.key === 'agent.code-quick-fix.v1')!);
    for (const n of quickNoBackup.nodes) n.backupT3 = [];
    const { id: _id, ...qBody } = quickNoBackup;
    quickNoBackup.id = deliveryDigest(qBody);
    const { tasks: tC, checkpoints: ckC } = makeFakeTasks();
    let findCnt = 0;
    let savedCwd = '';
    const capsC = codeDeliveryCapabilities({
      tasks: tC, repoRoot: repo, artifactDir, pollMs: 10, waitMs: 5000,
      composedTransport: (p: T3Provider): DeliveryTransport => ({
        profile: `pc-${p.key}`, register: async () => `proj-${p.key}`, poll: async () => 'settled',
        async start(cwd) {
          savedCwd = cwd;
          const job = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as { expected: Record<string, unknown> };
          await writeFile(join(cwd, 'file.txt'), 'line1\nok\n', 'utf8');
          await runGit(cwd, ['add', 'file.txt']);
          await runGit(cwd, ['commit', '-qm', 'ok']);
          const sha = await runGit(cwd, ['rev-parse', 'HEAD']);
          await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify({
            ...job.expected, verdict: 'passed', summary: 'ok', evidence: ['ok'], candidateSha: sha, criteria: [{ id: 'AC-1', passed: true, evidence: 'ok' }],
          }), 'utf8');
          throw new Error('504');
        },
        async find() {
          findCnt += 1;
          if (findCnt === 1) throw new Error('blip');
          return 'recovered-no-backup';
        },
      }),
    });
    const qClaim = {
      taskId: randomUUID(), version: 1, key: 'quick',
      input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 'nb', [SNAPSHOT_KEY]: quickNoBackup },
      goal: { objective: 'ok', acceptance: ['ok'] }, upstreams: {},
    } as never;
    const cHop1 = await capsC.get('agent.delivery.composed:quick')!(qClaim, new AbortController().signal);
    assert.equal((cHop1.deliveryAttempt as { status: string }).status, 'reconciling');
    assert.equal((JSON.parse(await readFile(join(savedCwd, '.aap-stage-receipt.json'), 'utf8')) as StageReceipt).verdict, 'passed');
    ckC.set('quick', cHop1);
    const cHop2 = await capsC.get('agent.delivery.composed:quick')!(qClaim, new AbortController().signal);
    assert.equal(cHop2.threadId, 'recovered-no-backup');

    // Part D: 真实 PG · 兄弟并发 reconciling 不误杀 + workflowBranchSkipped 与 QUORUM_READY 双侧守卫
    await withPgSchema('aap_rb_quorum', async pool => {
      const pgTasks = new PgTasks(pool);
      const registry = new PgWorkerRegistry(pool);
      await registry.registerOrHeartbeat({ workerId: 'w-q', host: 'box', pid: process.pid, capabilities: ['agent.delivery.composed:synthesize'], maxConcurrency: 2 });

      const custom = structuredClone(tiered);
      custom.nodes.find(n => n.key === 'synthesize')!.minRequiredNeeds = 2;
      const { id: _old, ...cBody } = custom;
      custom.id = deliveryDigest(cBody);

      const taskId = randomUUID();
      await pgTasks.submit(taskId, { title: 'quorum', goal: { objective: 'ok', acceptance: ['ok'] }, input: { repository: 'aap', baseCommit, allowedPaths: ['file.txt'], originalRequest: 'q' } }, snapshotWorkflow(custom));
      await pool.query("UPDATE steps SET status='done', output='{\"receipt\":{\"verdict\":\"passed\"}}'::jsonb WHERE task_id=$1 AND version=1 AND key IN ('scout','design')", [taskId]);

      // 兄弟并发：一个 reconciling 时另一个兄弟 finish 绝不被误杀
      const s1 = (await pgTasks.claim(60_000, 'w1'))!;
      const s2 = (await pgTasks.claim(60_000, 'w2'))!;
      await pgTasks.finish(s1, { output: { deliveryAttempt: { id: randomUUID(), status: 'reconciling', inputDigest: 'a'.repeat(64), profile: 'p' } } });
      assert.equal((await pgTasks.snapshot(taskId)).task.status, 'running');
      assert.equal(await pgTasks.finish(s2, { output: { receipt: { verdict: 'passed' } } }), true);

      // 2 个 bid 被 workflowBranchSkipped，仅剩 1 个有效 < minRequiredNeeds(2)：两侧领单均必须拦截！
      await pool.query("UPDATE steps SET status='done', output='{\"workflowBranchSkipped\":true}'::jsonb WHERE task_id=$1 AND version=1 AND key IN ('bid-minimal','bid-robust','bid-clean') AND key <> $2", [taskId, s2.key]);
      assert.equal(await pgTasks.claim(60_000, 'direct'), null);
      assert.equal(await registry.claimFairStep({ workerId: 'w-q', leaseMs: 60_000 }), null);

      // 恢复第 2 个有效 bid 后立刻放行领取 synthesize
      const otherBid = ['bid-minimal', 'bid-robust', 'bid-clean'].find(k => k !== s2.key)!;
      await pool.query("UPDATE steps SET output='{\"receipt\":{\"verdict\":\"passed\"}}'::jsonb WHERE task_id=$1 AND version=1 AND key=$2", [taskId, otherBid]);
      assert.equal((await registry.claimFairStep({ workerId: 'w-q', leaseMs: 60_000 }))?.key, 'synthesize');
    });
  } finally {
    if (prevQuota === undefined) delete process.env.AAP_QUOTA_FILE;
    else process.env.AAP_QUOTA_FILE = prevQuota;
    await rm(temp, { recursive: true, force: true });
  }
});

test('对抗 #8（无锁 NDJSON 配额账本：多进程并发零丢账 + 旧版 JSON/截断尾行兼容 + 零 .lock 文件）', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'aap-rb-quota-')));
  const quotaFile = join(temp, 'quota-ledger.json');
  const env = { ...process.env, AAP_QUOTA_FILE: quotaFile };
  try {
    const now = Date.now();
    // 1. 旧版多行 JSON + 残缺行 + 无换行截断尾行 -> 前导换行追加精准入账
    const legacy = JSON.stringify({
      schemaVersion: 1,
      records: [{ timestamp: now, tier: 'scarce', model: 'leg', provider: 'p' }],
    }, null, 2);
    await writeFile(quotaFile, `${legacy}\n{"timestamp":1,"tier":"scarce","model":"cut-off"`, 'utf8');
    await recordQuotaUsage({ tier: 'moderate', model: 'm-after', provider: 'p', timestamp: now }, env);
    const s1 = await getQuotaSummary(env, now);
    assert.equal(s1.tiers.scarce.used, 1);
    assert.equal(s1.tiers.moderate.used, 1);

    // 2. resetQuotaLedger 清零 + 4 个独立子进程各并发写 5 条共 20 条零丢账、零 .lock
    await resetQuotaLedger(env);
    const moduleUrl = new URL('../dist/delivery/quota-router.js', import.meta.url).href;
    const scriptPath = join(temp, 'child.mjs');
    await writeFile(scriptPath, `
      const { recordQuotaUsage } = await import(${JSON.stringify(moduleUrl)});
      const idx = Number(process.argv[1]);
      for (let i = 0; i < 5; i += 1) {
        await recordQuotaUsage({ tier: i === 0 ? 'scarce' : i <= 2 ? 'moderate' : 'unlimited', model: 'm-' + idx + '-' + i, provider: 'p' });
      }
    `, 'utf8');
    await Promise.all(
      Array.from({ length: 4 }, (_, i) => exec(process.execPath, [scriptPath, String(i)], { env, windowsHide: true, timeout: 30_000 })),
    );
    const s2 = await getQuotaSummary(env);
    assert.equal(s2.tiers.scarce.used, 4);
    assert.equal(s2.tiers.moderate.used, 8);
    assert.equal(s2.tiers.unlimited.used, 8);
    assert.ok(!(await readdir(temp)).some(f => f.endsWith('.lock')));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
