import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { TaskDetail, WorkflowInfo } from '@aap/sdk';
import type { AapClient } from '../src/cli/context.ts';
import { runCli } from '../src/cli/index.ts';
import {
  listRegisteredRepositories,
  registerRepository,
  removeRegisteredRepository,
  resolveRegisteredRepositoryRoot,
} from '../src/delivery/repo-registry.ts';
import {
  buildDeliverRetryHint,
  executeDeliverPlan,
  extractNodeDeliverable,
  formatDeliverReportMarkdown,
  integrateDeliverResults,
  loadResumeNodes,
  MAX_DELIVER_RETRIES,
  validateDeliverPlan,
  writeDeliverReportFile,
  type DeliverExecutionResult,
} from '../src/cli/deliver-engine.ts';
import {
  addMemory,
  compactMemories,
  getMemoryStats,
  listMemories,
  matchRelevantMemories,
  pruneMemories,
  recordMemoryOutcome,
} from '../src/cli/memory-store.ts';
import {
  buildDeliverPlanFromTraceAnalysis,
  providerBackupFailures,
  slowSteps,
  topFailureReasons,
  TRACE_PLAN_DEFAULT_WORKFLOW,
} from '../src/cli/trace-plan.ts';
import {
  AUDIT_MEMORY_TOTAL_THRESHOLD,
  DEFAULT_AUDIT_MAX_LINES,
  countSourceLines,
  importSpecifiers,
  runAudit,
  scoreAuditChecks,
  type AuditCheck,
} from '../src/cli/audit.ts';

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

/** 直接写入记忆库文件：归并测试需要确定的 hitCount / successHits / updatedAt，走 addMemory 无法构造。 */
function memoryEntry(overrides: {
  id: string;
  scope: string;
  pattern: string;
  tags?: readonly string[];
  hitCount?: number;
  successHits?: number;
  failureHits?: number;
  updatedAt?: string;
}): Record<string, unknown> {
  return {
    id: overrides.id,
    scope: overrides.scope,
    pattern: overrides.pattern,
    guidance: `经验正文：${overrides.pattern}`,
    tags: [...(overrides.tags ?? [])],
    hitCount: overrides.hitCount ?? 0,
    successHits: overrides.successHits ?? 0,
    failureHits: overrides.failureHits ?? 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-01-01T00:00:00.000Z',
  };
}

async function writeMemoryFile(file: string, entries: readonly Record<string, unknown>[]): Promise<void> {
  await writeFile(file, `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`, 'utf8');
}

test('多项目仓库注册表：register / list / resolve / remove 与 CLI aap repo 闭环', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-repo-reg-'));
  const repoDir = join(workDir, 'my-fullstack-app');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_REPOSITORIES_FILE: regFile };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    const regIo = capture();
    const regCode = await runCli(['repo', 'register', repoDir, '--json'], {
      env, stdout: regIo.stdout, stderr: regIo.stderr,
    });
    assert.equal(regCode, 0, regIo.err);
    const regOut = JSON.parse(regIo.out) as { repository: { name: string; path: string } };
    assert.equal(regOut.repository.name, 'my-fullstack-app');

    const resolved = await resolveRegisteredRepositoryRoot('my-fullstack-app', workDir, env);
    assert.equal(resolved.toLowerCase(), repoDir.toLowerCase());

    const listed = await listRegisteredRepositories(env);
    assert.equal(listed.length, 1);

    const rmIo = capture();
    const rmCode = await runCli(['repo', 'remove', 'my-fullstack-app', '--json'], {
      env, stdout: rmIo.stdout, stderr: rmIo.stderr,
    });
    assert.equal(rmCode, 0, rmIo.err);
    assert.equal((await listRegisteredRepositories(env)).length, 0);

    // 直接 API 路径验证
    await registerRepository('demo-repo', repoDir, env);
    assert.equal(await removeRegisteredRepository('demo-repo', env), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('validateDeliverPlan：拓扑排序、未知依赖与环检测', () => {
  const { order } = validateDeliverPlan({
    title: '全栈需求',
    nodes: [
      { id: 'frontend', goal: '前端页面', dependsOn: ['backend'] },
      { id: 'backend', goal: '后端 API', dependsOn: ['contract'] },
      { id: 'contract', goal: '共享契约' },
    ],
  });
  assert.deepEqual(order, ['contract', 'backend', 'frontend']);

  assert.throws(
    () => validateDeliverPlan({
      title: '循环依赖',
      nodes: [
        { id: 'a', goal: 'A', dependsOn: ['b'] },
        { id: 'b', goal: 'B', dependsOn: ['a'] },
      ],
    }),
    /循环依赖/,
  );

  assert.throws(
    () => validateDeliverPlan({
      title: '未知依赖',
      nodes: [{ id: 'a', goal: 'A', dependsOn: ['missing'] }],
    }),
    /未知上游节点/,
  );
});

test('aap deliver 端到端编排：DAG 契约接力、真实 Git cherry-pick 合流、finalVerify 验收与自学习记忆', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-deliver-e2e-'));
  const repoDir = join(workDir, 'fullstack-demo');
  const memFile = join(workDir, 'memories.json');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: regFile };

  try {
    // 1. 创建真实独立 Git 仓库与初始提交
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# Fullstack Demo\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    // 在两个隔离分支上模拟 AAP 后端与前端节点分别产出的 candidateSha
    await git(repoDir, ['checkout', '-b', 'cand-backend', baseSha]);
    await writeFile(join(repoDir, 'server.mjs'), 'export const apiVersion = "v1";\n', 'utf8');
    await git(repoDir, ['add', 'server.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(backend): add api']);
    const backendSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-frontend', baseSha]);
    await writeFile(join(repoDir, 'web.mjs'), 'import { apiVersion } from "./server.mjs";\nif (apiVersion !== "v1") throw new Error("mismatch");\nconsole.log("FULLSTACK_OK:" + apiVersion);\n', 'utf8');
    await git(repoDir, ['add', 'web.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(frontend): add web ui']);
    const frontendSha = await git(repoDir, ['rev-parse', 'HEAD']);

    // 切回主分支基线
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    // 2. 构造模拟 AAP 服务端（验证下游节点收到上游 candidateSha 与契约摘要）
    const submittedPrompts: Record<string, string> = {};
    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];

    const taskResults = new Map<string, TaskDetail>();
    let seq = 0;
    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask(req: { title: string; workflow: string; input: Record<string, unknown>; goal?: { objective?: string } }) {
        seq += 1;
        const id = `00000000-0000-4000-8000-00000000000${seq}`;
        const isBackend = req.title.includes('backend') || req.title.includes('后端');
        submittedPrompts[isBackend ? 'backend' : 'frontend'] = String(req.input.originalRequest ?? '');
        const sha = isBackend ? backendSha : frontendSha;
        const changedFiles = isBackend ? ['server.mjs'] : ['web.mjs'];
        const detail: TaskDetail = {
          task: {
            id,
            title: req.title,
            workflow: req.workflow,
            status: 'delivered',
            version: 1,
            input: req.input as TaskDetail['task']['input'],
            goal: (req.goal as TaskDetail['task']['goal']) ?? null,
            updatedAt: new Date().toISOString(),
            archivedAt: null,
          },
          steps: [{
            id: `step-${seq}`,
            version: 1,
            key: 'quick',
            status: 'done',
            attempt: 1,
            upstreamIds: [],
            error: null,
            output: {
              codeArtifacts: { commitSha: sha },
              codeVerification: { commitSha: sha, changedFiles },
              receipt: { candidateSha: sha, summary: isBackend ? '已实现 server.mjs 导出 apiVersion=v1' : '已实现 web.mjs 消费 apiVersion' },
            },
          }],
          events: [],
          cursor: 1,
          delivery: null,
        };
        taskResults.set(id, detail);
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) { return taskResults.get(id)!; },
      async *watchTaskEvents() { /* already delivered */ },
    } as unknown as AapClient;

    // 3. 执行 DAG 计划 + --integrate 自动合流 + finalVerify 联调 + 默认自动学习（不传 learn 选项）
    const { plan, order } = validateDeliverPlan({
      title: '全栈联调交付测试',
      repository: repoDir,
      baseCommit: baseSha,
      finalVerify: ['node web.mjs'],
      nodes: [
        { id: 'backend', title: '后端模块', goal: '实现 server.mjs', workflow: 'agent.code-quick-fix.v1' },
        { id: 'frontend', title: '前端模块', goal: '实现 web.mjs', workflow: 'agent.code-quick-fix.v1', dependsOn: ['backend'] },
      ],
    });

    const io = capture();
    const res = await executeDeliverPlan(
      {
        json: true,
        stdout: io.stdout,
        stderr: io.stderr,
        apiUrl: 'http://127.0.0.1:8786',
        env,
        client: fakeClient,
        runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      },
      plan,
      order,
      { integrate: true },
    );

    assert.equal(res.ok, true);
    assert.equal(res.nodes.length, 2);
    assert.match(submittedPrompts.frontend ?? '', /上游已完成节点的交付契约与产出/);
    assert.match(submittedPrompts.frontend ?? '', new RegExp(backendSha.slice(0, 12)));
    assert.equal(res.integration?.ok, true);
    assert.equal(res.integration?.mergedNodes.length, 2);
    assert.equal(res.integration?.verifyResults[0]?.ok, true);
    assert.match(res.integration?.verifyResults[0]?.outputTail ?? '', /FULLSTACK_OK:v1/);
    // 未传 learn 选项时默认自动学习：2 个节点 + 1 条整单编排经验
    assert.equal(res.learnEnabled, true);
    assert.ok((res.learnedMemories ?? 0) >= 3);

    // 验证集成后目标仓库同时包含 server.mjs 和 web.mjs
    assert.match(await readFile(join(repoDir, 'server.mjs'), 'utf8'), /apiVersion/);
    assert.match(await readFile(join(repoDir, 'web.mjs'), 'utf8'), /FULLSTACK_OK/);

    // 4. --no-learn（learn: false）关闭自动学习：回执 learnEnabled=false 且不写经验
    const offMemFile = join(workDir, 'memories-off.json');
    const offIo = capture();
    const offRes = await executeDeliverPlan(
      {
        json: true,
        stdout: offIo.stdout,
        stderr: offIo.stderr,
        apiUrl: 'http://127.0.0.1:8786',
        env: { ...env, AAP_MEMORY_FILE: offMemFile },
        client: fakeClient,
        runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      },
      plan,
      order,
      { learn: false },
    );
    assert.equal(offRes.learnEnabled, false);
    assert.equal(offRes.learnedMemories, undefined);
    await assert.rejects(readFile(offMemFile, 'utf8'), /ENOENT/, '--no-learn 下不得写经验库');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('自学习记忆正负反馈加权与 aap memory stats', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mem-feedback-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile };

  try {
    const good = await addMemory({
      scope: 'demo',
      pattern: '前端构建优化',
      guidance: '优先复用静态资产缓存',
      tags: ['frontend', 'build'],
    }, env);
    const bad = await addMemory({
      scope: 'demo',
      pattern: '前端构建优化',
      guidance: '临时关闭类型检查',
      tags: ['frontend', 'build'],
    }, env);
    // 不同 pattern 测试排序对比
    const good2 = await addMemory({
      scope: 'demo',
      pattern: '前端接口联调规范',
      guidance: '后端先输出契约 JSON 再写前端',
      tags: ['frontend', 'api'],
    }, env);
    const bad2 = await addMemory({
      scope: 'demo',
      pattern: '前端接口联调旧方案',
      guidance: '硬编码 mock 地址',
      tags: ['frontend', 'api'],
    }, env);

    await recordMemoryOutcome([good2.id], true, env);
    await recordMemoryOutcome([good2.id], true, env);
    await recordMemoryOutcome([bad2.id], false, env);
    await recordMemoryOutcome([bad2.id], false, env);

    const matches = await matchRelevantMemories('前端接口联调', { scope: 'demo', limit: 2, env });
    assert.equal(matches[0]?.id, good2.id, '高正反馈经验应排在第一位');

    const stats = await getMemoryStats(env);
    assert.equal(stats.totalSuccessHits, 2);
    assert.equal(stats.totalFailureHits, 2);
    assert.ok(good.id === bad.id);

    const io = capture();
    const code = await runCli(['memory', 'stats', '--json'], { env, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out) as { totalSuccessHits: number; totalFailureHits: number };
    assert.equal(parsed.totalSuccessHits, 2);
    assert.equal(parsed.totalFailureHits, 2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap memory prune：淘汰高失败零成功条目、按容量裁剪低分条目，--dry-run 只预览', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mem-prune-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile };

  try {
    // 噪声条目：反复失败且从未成功
    const noisy = await addMemory({ scope: 'demo', pattern: '噪声经验-全部失败', guidance: '不可复用的错误做法' }, env);
    await recordMemoryOutcome([noisy.id], false, env);
    await recordMemoryOutcome([noisy.id], false, env);

    // 失败 1 次仍保留（未达阈值）
    const onceFailed = await addMemory({ scope: 'demo', pattern: '一次失败待观察', guidance: '有待验证' }, env);
    await recordMemoryOutcome([onceFailed.id], false, env);

    // 失败多次但有成功记录：不是噪声，靠容量裁决
    const resilient = await addMemory({ scope: 'demo', pattern: '失败后成功过', guidance: '验证过可用' }, env);
    await recordMemoryOutcome([resilient.id], false, env);
    await recordMemoryOutcome([resilient.id], false, env);
    await recordMemoryOutcome([resilient.id], true, env);

    // 高质量条目：多次成功
    const gold = await addMemory({ scope: 'demo', pattern: '高胜率经验', guidance: '可直接复用' }, env);
    await recordMemoryOutcome([gold.id], true, env);
    await recordMemoryOutcome([gold.id], true, env);
    await recordMemoryOutcome([gold.id], true, env);

    // 无反馈条目（中性分）
    const neutral = await addMemory({ scope: 'demo', pattern: '尚未使用', guidance: '中性' }, env);

    // 1. dry-run 预览：只淘汰噪声，不落盘
    const preview = await pruneMemories({ dryRun: true }, env);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.failureHitsThreshold, 2);
    assert.deepEqual(preview.removedIds, [noisy.id]);
    assert.equal(preview.remaining, 4);
    assert.equal((await getMemoryStats(env)).total, 5, '--dry-run 不得写盘');

    // 2. 实际执行：噪声条目消失，remaining 与预览一致
    const applied = await pruneMemories({}, env);
    assert.equal(applied.removedCount, 1);
    assert.deepEqual(applied.removedIds, [noisy.id]);
    assert.equal(applied.remaining, 4);
    const statsAfterNoise = await getMemoryStats(env);
    assert.equal(statsAfterNoise.total, 4);
    const remainingPatterns = statsAfterNoise.byScope.demo;
    assert.equal(remainingPatterns, 4);

    // 3. 容量淘汰：裁到 2 条时保留高胜率与中性分，先淘汰失败过的低分条目
    const capped = await pruneMemories({ maxEntries: 2 }, env);
    assert.equal(capped.maxEntries, 2);
    assert.equal(capped.remaining, 2);
    assert.equal(capped.removedCount, 2);
    assert.ok(!capped.removedIds.includes(gold.id), '多次成功的经验必须保留');
    assert.equal((await getMemoryStats(env)).total, 2);

    // 4. 非法容量被拒绝
    await assert.rejects(() => pruneMemories({ maxEntries: 0 }, env), /容量上限需要正整数/);

    // 5. CLI 子命令：--dry-run 回执字段与落盘行为
    const cliFile = join(workDir, 'cli-memories.json');
    const cliEnv = { ...process.env, AAP_MEMORY_FILE: cliFile };
    const noisy2 = await addMemory({ scope: 'demo', pattern: 'CLI 噪声', guidance: '反复失败' }, cliEnv);
    await recordMemoryOutcome([noisy2.id], false, cliEnv);
    await recordMemoryOutcome([noisy2.id], false, cliEnv);
    const keep = await addMemory({ scope: 'demo', pattern: 'CLI 保留', guidance: '成功' }, cliEnv);
    await recordMemoryOutcome([keep.id], true, cliEnv);

    const dryIo = capture();
    const dryCode = await runCli(['memory', 'prune', '--dry-run', '--json'], { env: cliEnv, stdout: dryIo.stdout, stderr: dryIo.stderr });
    assert.equal(dryCode, 0, dryIo.err);
    const dryJson = JSON.parse(dryIo.out) as {
      dryRun: boolean; removedCount: number; removedIds: string[]; remaining: number; maxEntries: number;
    };
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.removedCount, 1);
    assert.deepEqual(dryJson.removedIds, [noisy2.id]);
    assert.equal(dryJson.remaining, 1);
    assert.equal((await getMemoryStats(cliEnv)).total, 2, '--dry-run 不得写盘');

    const applyIo = capture();
    const applyCode = await runCli(['memory', 'prune', '--max-entries', '5', '--json'], { env: cliEnv, stdout: applyIo.stdout, stderr: applyIo.stderr });
    assert.equal(applyCode, 0, applyIo.err);
    const applyJson = JSON.parse(applyIo.out) as { dryRun: boolean; removedCount: number; remaining: number };
    assert.equal(applyJson.dryRun, false);
    assert.equal(applyJson.removedCount, 1);
    assert.equal(applyJson.remaining, 1);
    assert.equal((await getMemoryStats(cliEnv)).total, 1);

    // 6. 非法 --max-entries 是用法错误（退出码 2）
    const badIo = capture();
    const badCode = await runCli(['memory', 'prune', '--max-entries', '0', '--json'], { env: cliEnv, stdout: badIo.stdout, stderr: badIo.stderr });
    assert.equal(badCode, 2);
    assert.match(badIo.err, /--max-entries 需要正整数/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap memory compact：中英文近义条目按 scope+状态维度聚类归并、累加计数与标签，不跨桶误合并', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mem-compact-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile };
  const WF = 'agent.code-quick-fix.v1';
  const zhPattern = (suffix: string) => `[成功] Windows 子进程隐藏启动${suffix}（工作流：${WF}）`;
  const enPattern = (suffix: string) => `[成功] Add memory compact semantic merge dedupe${suffix}（工作流：${WF}）`;

  try {
    await writeMemoryFile(memFile, [
      // 中文近义对：zhA 成功次数更高，必须作为代表条目保留
      memoryEntry({
        id: 'mem_zh_success_a', scope: 'demo', pattern: zhPattern(''),
        tags: ['from-task', 'delivered', 'demo'],
        hitCount: 3, successHits: 5, updatedAt: '2026-03-01T00:00:00.000Z',
      }),
      memoryEntry({
        id: 'mem_zh_success_b', scope: 'demo', pattern: zhPattern('方式'),
        tags: ['from-task', 'review', 'DEMO', 'Windows'],
        hitCount: 2, successHits: 1, failureHits: 1, updatedAt: '2026-03-02T00:00:00.000Z',
      }),
      // 同 scope 的 [失败] 维度：文本几乎相同，但绝不与 [成功] 合并
      memoryEntry({
        id: 'mem_zh_failed', scope: 'demo', pattern: `[失败] Windows 子进程隐藏启动（工作流：${WF}）`,
        tags: ['from-task', 'failed', 'demo'], hitCount: 4, failureHits: 3,
      }),
      // 不同 scope 的同文本条目：绝不跨 scope 合并
      memoryEntry({
        id: 'mem_zh_other_scope', scope: 'other-repo', pattern: zhPattern(''),
        tags: ['from-task', 'delivered', 'other-repo'], hitCount: 2, successHits: 2,
      }),
      // 同 scope 同维度但主题不同：不能被误合并
      memoryEntry({
        id: 'mem_zh_distinct', scope: 'demo', pattern: `[成功] 记忆库语义归并压缩重复经验（工作流：${WF}）`,
        tags: ['from-task', 'delivered', 'demo'], hitCount: 1, successHits: 1,
      }),
      // 英文近义对：中文二元组之外的英文词元也要能聚类
      memoryEntry({
        id: 'mem_en_success_a', scope: 'demo', pattern: enPattern(''),
        tags: ['from-task', 'delivered', 'demo'], hitCount: 1, successHits: 2,
      }),
      memoryEntry({
        id: 'mem_en_success_b', scope: 'demo', pattern: enPattern(' pass'),
        tags: ['from-task', 'review', 'demo'], hitCount: 2, successHits: 1, failureHits: 2,
      }),
    ]);

    // 1. dry-run：只预览、不落盘，回执字段齐全
    const preview = await compactMemories({ dryRun: true }, env);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.threshold, 0.65);
    assert.equal(preview.mergedGroups, 2, '中文与英文各一组');
    assert.equal(preview.removedCount, 2);
    assert.equal(preview.remaining, 5);
    assert.equal((await listMemories({ env })).length, 7, '--dry-run 不得写盘');

    const zhGroup = preview.groups.find(g => g.keptId === 'mem_zh_success_a');
    assert.ok(zhGroup, '中文簇必须保留 successHits 更高的 zhA 作为代表');
    assert.deepEqual(zhGroup.mergedIds, ['mem_zh_success_b']);
    assert.ok(zhGroup.similarity >= 0.65 && zhGroup.similarity < 1, `相似度应在阈值内：${zhGroup.similarity}`);
    assert.equal(zhGroup.similarity, 0.818);

    const enGroup = preview.groups.find(g => g.keptId === 'mem_en_success_a');
    assert.ok(enGroup, '英文簇必须保留 successHits 更高的 enA 作为代表');
    assert.deepEqual(enGroup.mergedIds, ['mem_en_success_b']);
    assert.equal(enGroup.similarity, 0.85);

    // 跨状态、跨 scope、不同主题的条目一条都不许进入任何簇
    const touched = new Set(preview.groups.flatMap(g => [g.keptId, ...g.mergedIds]));
    for (const survivor of ['mem_zh_failed', 'mem_zh_other_scope', 'mem_zh_distinct']) {
      assert.ok(!touched.has(survivor), `${survivor} 绝不能被归并`);
    }

    // 2. 实际执行：计数累加、标签按小写去重合并、取簇内最新时间
    const applied = await compactMemories({}, env);
    assert.equal(applied.mergedGroups, 2);
    assert.equal(applied.removedCount, 2);
    assert.equal(applied.remaining, 5);

    const afterStats = await getMemoryStats(env);
    assert.equal(afterStats.total, 5, '被吸收条目必须真正移除');
    // 总命中不得因归并丢失：3+2+4+2+1+1+2 = 15
    assert.equal(afterStats.totalHits, 15, '归并必须累加而不是丢弃命中计数');
    // 正反馈：zhA 5 + zhB 1 + otherScope 2 + distinct 1 + enA 2 + enB 1 = 12
    assert.equal(afterStats.totalSuccessHits, 12, '正反馈必须累加');
    // 负反馈：zhFailed 3 + zhB 1 + enB 2 = 6
    assert.equal(afterStats.totalFailureHits, 6, '负反馈必须累加');

    const merged = (await listMemories({ env })).find(e => e.id === 'mem_zh_success_a');
    assert.ok(merged);
    assert.equal(merged.hitCount, 5, '3 + 2');
    assert.equal(merged.successHits, 6, '5 + 1');
    assert.equal(merged.failureHits, 1);
    assert.equal(merged.updatedAt, '2026-03-02T00:00:00.000Z', '取簇内最新 updatedAt');
    assert.equal(merged.scope, 'demo');
    // 代表条目的 pattern / guidance 正文保持不变（不丢信息）
    assert.equal(merged.pattern, zhPattern(''));
    assert.equal(merged.guidance, `经验正文：${zhPattern('')}`);
    // 标签按小写键去重：DEMO 与 demo 合并，只保留首次出现的大小写
    assert.deepEqual(merged.tags, ['from-task', 'delivered', 'demo', 'review', 'Windows']);

    const mergedEn = (await listMemories({ env })).find(e => e.id === 'mem_en_success_a');
    assert.ok(mergedEn);
    assert.equal(mergedEn.hitCount, 3);
    assert.equal(mergedEn.successHits, 3);
    assert.equal(mergedEn.failureHits, 2);
    assert.deepEqual(mergedEn.tags, ['from-task', 'delivered', 'demo', 'review']);

    // 3. 幂等：已归并的库再跑一次没有任何分组
    const again = await compactMemories({}, env);
    assert.equal(again.mergedGroups, 0);
    assert.equal(again.removedCount, 0);
    assert.equal(again.remaining, 5);
    assert.deepEqual(again.groups, []);

    // 4. 阈值：更严格时同一对不再合并，更宽松时仍合并
    await writeMemoryFile(memFile, [
      memoryEntry({ id: 'mem_thr_a', scope: 'demo', pattern: zhPattern(''), tags: ['demo'], successHits: 2 }),
      memoryEntry({ id: 'mem_thr_b', scope: 'demo', pattern: zhPattern('方式'), tags: ['demo'], successHits: 1 }),
    ]);
    const strict = await compactMemories({ threshold: 0.95, dryRun: true }, env);
    assert.equal(strict.threshold, 0.95);
    assert.equal(strict.mergedGroups, 0, '0.818 < 0.95 不得合并');
    const loose = await compactMemories({ threshold: 0.5, dryRun: true }, env);
    assert.equal(loose.mergedGroups, 1, '0.818 >= 0.5 应合并');

    // 5. --scope 只压缩指定作用域
    await writeMemoryFile(memFile, [
      memoryEntry({ id: 'mem_s_a', scope: 'repo-a', pattern: zhPattern(''), tags: ['demo'], successHits: 2 }),
      memoryEntry({ id: 'mem_s_b', scope: 'repo-a', pattern: zhPattern('方式'), tags: ['demo'], successHits: 1 }),
      memoryEntry({ id: 'mem_s_c', scope: 'repo-b', pattern: zhPattern(''), tags: ['demo'], successHits: 2 }),
      memoryEntry({ id: 'mem_s_d', scope: 'repo-b', pattern: zhPattern('方式'), tags: ['demo'], successHits: 1 }),
    ]);
    const scoped = await compactMemories({ scope: 'repo-a', dryRun: true }, env);
    assert.equal(scoped.scope, 'repo-a');
    assert.equal(scoped.mergedGroups, 1);
    assert.equal(scoped.remaining, 3, '只统计并压缩 repo-a：4 条中移除 1 条');

    // 6. 非法阈值由库函数拒绝
    await assert.rejects(() => compactMemories({ threshold: 0.49 }, env), /0\.5\.\.0\.95/);
    await assert.rejects(() => compactMemories({ threshold: 0.96 }, env), /0\.5\.\.0\.95/);

    // 7. CLI 子命令：--dry-run 回执字段与落盘行为
    const cliFile = join(workDir, 'cli-memories.json');
    const cliEnv = { ...process.env, AAP_MEMORY_FILE: cliFile };
    await writeMemoryFile(cliFile, [
      memoryEntry({ id: 'mem_cli_a', scope: 'demo', pattern: zhPattern(''), tags: ['demo'], hitCount: 2, successHits: 4 }),
      memoryEntry({ id: 'mem_cli_b', scope: 'demo', pattern: zhPattern('方式'), tags: ['review'], hitCount: 1, successHits: 1 }),
      memoryEntry({ id: 'mem_cli_c', scope: 'demo', pattern: `[失败] Windows 子进程隐藏启动（工作流：${WF}）`, tags: ['failed'] }),
    ]);
    const dryIo = capture();
    const dryCode = await runCli(['memory', 'compact', '--dry-run', '--json'], { env: cliEnv, stdout: dryIo.stdout, stderr: dryIo.stderr });
    assert.equal(dryCode, 0, dryIo.err);
    const dryJson = JSON.parse(dryIo.out) as {
      dryRun: boolean; threshold: number; mergedGroups: number; removedCount: number; remaining: number;
      groups: Array<{ keptId: string; mergedIds: string[]; similarity: number }>;
    };
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.threshold, 0.65);
    assert.equal(dryJson.mergedGroups, 1);
    assert.equal(dryJson.removedCount, 1);
    assert.equal(dryJson.remaining, 2);
    // 这组夹具的 tags 是 demo / review（与上方不同），Jaccard 因此是 0.789 而非 0.818
    assert.deepEqual(dryJson.groups, [{ keptId: 'mem_cli_a', mergedIds: ['mem_cli_b'], similarity: 0.789 }]);
    assert.equal((await listMemories({ env: cliEnv })).length, 3, '--dry-run 不得写盘');

    const applyIo = capture();
    const applyCode = await runCli(['memory', 'compact', '--threshold', '0.75', '--json'], { env: cliEnv, stdout: applyIo.stdout, stderr: applyIo.stderr });
    assert.equal(applyCode, 0, applyIo.err);
    const applyJson = JSON.parse(applyIo.out) as { dryRun: boolean; threshold: number; mergedGroups: number; removedCount: number; remaining: number };
    assert.equal(applyJson.dryRun, false);
    assert.equal(applyJson.threshold, 0.75, '--threshold 必须透传到库函数');
    assert.equal(applyJson.mergedGroups, 1);
    assert.equal(applyJson.removedCount, 1);
    assert.equal(applyJson.remaining, 2);
    assert.equal((await listMemories({ env: cliEnv })).length, 2);

    // 8. 非法 --threshold 是用法错误（退出码 2，且不动库）
    for (const bad of ['0.49', '0.96', 'abc']) {
      const badIo = capture();
      const badCode = await runCli(['memory', 'compact', '--threshold', bad, '--json'], { env: cliEnv, stdout: badIo.stdout, stderr: badIo.stderr });
      assert.equal(badCode, 2, `--threshold ${bad} 应以退出码 2 拒绝`);
      assert.match(badIo.err, /--threshold 需要 0\.5\.\.0\.95 之间的数值/);
    }
    const missingValueIo = capture();
    const missingValueCode = await runCli(['memory', 'compact', '--threshold', '--json'], { env: cliEnv, stdout: missingValueIo.stdout, stderr: missingValueIo.stderr });
    assert.equal(missingValueCode, 2);
    assert.equal((await listMemories({ env: cliEnv })).length, 2, '非法参数不得改动记忆库');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap deliver --report：Markdown 端到端交付报告落盘内容与 JSON reportFile 字段', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-deliver-report-'));
  const repoDir = join(workDir, 'report-demo');
  const memFile = join(workDir, 'memories.json');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: regFile };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# Report Demo\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    // 单节点候选提交 + 一条会通过的 finalVerify 命令
    await git(repoDir, ['checkout', '-b', 'cand-core', baseSha]);
    await writeFile(join(repoDir, 'core.mjs'), 'export const coreVersion = "r2";\n', 'utf8');
    await writeFile(join(repoDir, 'verify.mjs'), 'console.log("REPORT_VERIFY_OK");\n', 'utf8');
    await git(repoDir, ['add', 'core.mjs', 'verify.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(core): add core module']);
    const coreSha = await git(repoDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];
    let seq = 0;
    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask(req: { title: string; workflow: string; input: Record<string, unknown>; goal?: Record<string, unknown> }) {
        seq += 1;
        const id = `00000000-0000-4000-8000-00000000010${seq}`;
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) {
        const detail: TaskDetail = {
          task: {
            id,
            title: '[报告测试] core',
            workflow: 'agent.code-quick-fix.v1',
            status: 'delivered',
            version: 1,
            input: {} as TaskDetail['task']['input'],
            goal: null,
            updatedAt: new Date().toISOString(),
            archivedAt: null,
          },
          steps: [{
            id: 'step-1',
            version: 1,
            key: 'quick',
            status: 'done',
            attempt: 1,
            upstreamIds: [],
            error: null,
            output: {
              codeArtifacts: { commitSha: coreSha },
              codeVerification: { commitSha: coreSha, changedFiles: ['core.mjs', 'verify.mjs'] },
              receipt: { candidateSha: coreSha, summary: '已实现 core.mjs（含 | 管道字符转义检查）' },
            },
          }],
          events: [],
          cursor: 1,
          delivery: null,
        };
        return detail;
      },
      async *watchTaskEvents() { /* already delivered */ },
    } as unknown as AapClient;

    const { plan, order } = validateDeliverPlan({
      title: '报告导出编排',
      repository: repoDir,
      baseCommit: baseSha,
      finalVerify: ['node verify.mjs'],
      nodes: [{ id: 'core', title: '核心模块', goal: '实现 core.mjs', workflow: 'agent.code-quick-fix.v1' }],
    });

    const io = capture();
    const res = await executeDeliverPlan(
      {
        json: true,
        stdout: io.stdout,
        stderr: io.stderr,
        apiUrl: 'http://127.0.0.1:8786',
        env,
        client: fakeClient,
        runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      },
      plan,
      order,
      { integrate: true, learn: false },
    );
    assert.equal(res.ok, true, io.err);
    assert.equal(res.integration?.ok, true);

    // 1. 纯函数渲染：标题、仓库、基线、总体结果、总耗时、拓扑、节点表格、合流与 finalVerify、沉淀经验
    const markdown = formatDeliverReportMarkdown(res);
    assert.match(markdown, /^# AAP DAG 端到端交付报告：报告导出编排/m);
    assert.match(markdown, /## 概要/);
    assert.match(markdown, /## 拓扑顺序/);
    assert.match(markdown, /## 节点明细/);
    assert.match(markdown, /## 集成合流与 finalVerify/);
    assert.match(markdown, /## 沉淀经验/);
    const normalized = (value: string) => value.replace(/\\/g, '/').toLowerCase();
    assert.ok(normalized(markdown).includes(normalized(repoDir)), '报告必须写明仓库根目录');
    assert.ok(markdown.includes(baseSha), '报告必须写明基线提交');
    assert.ok(markdown.includes(coreSha), '报告必须写明节点 candidateSha');
    assert.match(markdown, /✅ 成功/);
    assert.match(markdown, /\| 总耗时 \| \d+\.\d{2}s \(\d+ms\) \|/);
    assert.match(markdown, /\| core \| ✅ delivered/);
    assert.match(markdown, /2 个：core\.mjs, verify\.mjs/);
    assert.match(markdown, /`node verify\.mjs`/);
    assert.match(markdown, /REPORT_VERIFY_OK/);
    assert.match(markdown, /### finalVerify #1：`node verify\.mjs`/);
    assert.match(markdown, /本次未沉淀经验（`--no-learn` 显式关闭）/);
    // 表格单元格里的 `|` 必须转义，避免撑破 Markdown 表格
    assert.ok(markdown.includes('含 \\| 管道字符转义检查'), '摘要中的竖线必须转义');
    // 同一份结果渲染两次必须完全一致（报告不含时间戳/随机数）
    assert.equal(formatDeliverReportMarkdown(res), markdown);

    // 2. 落盘：自动创建父目录并返回绝对路径
    const reportPath = join(workDir, 'out', 'nested', 'deliver-report.md');
    const written = await writeDeliverReportFile(reportPath, res);
    assert.equal(written, reportPath);
    assert.equal(await readFile(reportPath, 'utf8'), markdown);

    // 3. CLI：--report 在 JSON 回执中返回 reportFile，且文件内容与纯函数一致
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);
    const planPath = join(workDir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');
    const cliReport = join(workDir, 'out', 'cli-report.md');
    const cliIo = capture();
    const cliCode = await runCli(['deliver', '--plan', planPath, '--integrate', '--no-learn', '--report', cliReport, '--json'], {
      env,
      client: fakeClient,
      stdout: cliIo.stdout,
      stderr: cliIo.stderr,
    });
    assert.equal(cliCode, 0, cliIo.err);
    const cliJson = JSON.parse(cliIo.out) as DeliverExecutionResult & { reportFile?: string };
    assert.equal(cliJson.reportFile, cliReport);
    assert.equal(cliJson.ok, true);
    const cliMarkdown = await readFile(cliReport, 'utf8');
    assert.match(cliMarkdown, /^# AAP DAG 端到端交付报告：报告导出编排/m);
    assert.ok(cliMarkdown.includes(coreSha));

    // 4. dry-run 同样生成计划预览报告，且回执带 reportFile
    const dryReport = join(workDir, 'out', 'dry-report.md');
    const dryIo = capture();
    const dryCode = await runCli(['deliver', '--plan', planPath, '--dry-run', '--report', dryReport, '--json'], {
      env,
      client: fakeClient,
      stdout: dryIo.stdout,
      stderr: dryIo.stderr,
    });
    assert.equal(dryCode, 0, dryIo.err);
    const dryJson = JSON.parse(dryIo.out) as DeliverExecutionResult & { reportFile?: string };
    assert.equal(dryJson.reportFile, dryReport);
    assert.equal(dryJson.dryRun, true);
    const dryMarkdown = await readFile(dryReport, 'utf8');
    assert.match(dryMarkdown, /^# AAP DAG 交付计划预览（dry-run）：报告导出编排/m);
    assert.match(dryMarkdown, /dry-run 未执行合流（不修改仓库）/);
    assert.match(dryMarkdown, /\| core \| ✅ dry-run/);

    // 5. 空路径 / 无取值是用法错误（退出码 2），且不得先跑交付
    const emptyIo = capture();
    const emptyCode = await runCli(['deliver', '--plan', planPath, '--report', '   ', '--json'], {
      env, client: fakeClient, stdout: emptyIo.stdout, stderr: emptyIo.stderr,
    });
    assert.equal(emptyCode, 2);
    assert.match(emptyIo.err, /--report 需要非空的 Markdown 文件路径/);

    // 6. 报告路径不可写：交付结论保留，但回执带 reportError、退出码 1、stderr 有说明
    const blocker = join(workDir, 'blocker.txt');
    await writeFile(blocker, 'x', 'utf8');
    const badIo = capture();
    const badCode = await runCli(
      ['deliver', '--plan', planPath, '--dry-run', '--report', join(blocker, 'nested', 'r.md'), '--json'],
      { env, client: fakeClient, stdout: badIo.stdout, stderr: badIo.stderr },
    );
    assert.equal(badCode, 1);
    const badJson = JSON.parse(badIo.out) as DeliverExecutionResult & { reportFile?: string; reportError?: string };
    assert.equal(badJson.reportFile, undefined);
    assert.equal(badJson.ok, true, '交付结论不受写报告失败影响');
    assert.match(badJson.reportError ?? '', /写入报告/);
    assert.match(badIo.err, /写入报告/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('loadResumeNodes：只提取 ok 且 delivered/review 的节点，非法结构抛错', () => {
  const sha = 'b'.repeat(40);
  const map = loadResumeNodes({
    nodes: [
      { id: 'done', title: '已完成', status: 'delivered', ok: true, taskId: 't-1', candidateSha: sha, changedFiles: ['a.ts'], summary: '摘要', durationMs: 1234 },
      { id: 'reviewed', title: '待验收', status: 'review', ok: true, taskId: 't-2' },
      { id: 'failed', title: '失败', status: 'failed', ok: false, error: 'x' },
      { id: 'rejected', title: '拒绝', status: 'rejected', ok: true },
      { id: 'errored', title: '异常', status: 'error', ok: true },
      { id: 'skipped', title: '跳过', status: 'skipped', ok: false },
      { id: 'preview', title: '预览', status: 'dry-run', ok: true },
      { id: '', title: '空 ID', status: 'delivered', ok: true },
      'not-an-object',
    ],
  });
  // 只有真正交付完成（且 ok=true）的节点进入复用集合
  assert.deepEqual([...map.keys()], ['done', 'reviewed']);
  const done = map.get('done')!;
  assert.equal(done.candidateSha, sha);
  assert.deepEqual(done.changedFiles, ['a.ts']);
  assert.equal(done.summary, '摘要');
  // 复用节点本次未派单，耗时不得把上一轮数字重复计入本轮
  assert.equal(done.durationMs, 0);
  assert.equal(map.get('reviewed')!.candidateSha, undefined);

  assert.throws(() => loadResumeNodes(null), /必须是 JSON 对象/);
  assert.throws(() => loadResumeNodes([]), /必须是 JSON 对象/);
  assert.throws(() => loadResumeNodes({ title: '缺 nodes' }), /缺少 nodes 数组/);
});

test('aap deliver --resume-from：上游成功节点跳过复用、失败节点重跑、下游契约透传且 --integrate 合流成功', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-deliver-resume-'));
  const repoDir = join(workDir, 'resume-demo');
  const memFile = join(workDir, 'memories.json');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: regFile };

  try {
    // 1. 真实 Git 仓库：三个候选提交（contract → backend → frontend），用于 cherry-pick 合流
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# Resume Demo\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-contract', baseSha]);
    await writeFile(join(repoDir, 'contract.mjs'), 'export const CONTRACT = "v1";\n', 'utf8');
    await git(repoDir, ['add', 'contract.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(contract): add shared contract']);
    const contractSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-backend', baseSha]);
    await writeFile(
      join(repoDir, 'server.mjs'),
      'import { CONTRACT } from "./contract.mjs";\nexport const api = () => CONTRACT;\n',
      'utf8',
    );
    await git(repoDir, ['add', 'server.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(backend): consume contract']);
    const backendSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-frontend', baseSha]);
    await writeFile(
      join(repoDir, 'web.mjs'),
      'import { api } from "./server.mjs";\nconsole.log("RESUME_OK:" + api());\n',
      'utf8',
    );
    await git(repoDir, ['add', 'web.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(frontend): consume api']);
    const frontendSha = await git(repoDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];

    // 2. 每个节点的交付脚本：backend 第一次失败、第二次成功；contract/frontend 一次成功
    const nodeShas: Record<string, string> = { contract: contractSha, backend: backendSha, frontend: frontendSha };
    const nodeFiles: Record<string, string[]> = {
      contract: ['contract.mjs'],
      backend: ['server.mjs'],
      frontend: ['web.mjs'],
    };
    let seq = 0;
    const submitted: { nodeId: string; prompt: string }[] = [];
    let backendFailuresLeft = 1;
    const taskResults = new Map<string, TaskDetail>();

    const makeDetail = (id: string, nodeId: string, status: 'delivered' | 'failed'): TaskDetail => ({
      task: {
        id,
        title: `[resume] ${nodeId}`,
        workflow: 'agent.code-quick-fix.v1',
        status,
        version: 1,
        input: {} as TaskDetail['task']['input'],
        goal: null,
        updatedAt: new Date().toISOString(),
        archivedAt: null,
      },
      steps: [{
        id: `step-${nodeId}`,
        version: 1,
        key: 'quick',
        status: status === 'delivered' ? 'done' : 'failed',
        attempt: 1,
        upstreamIds: [],
        error: status === 'delivered' ? null : '首次尝试失败',
        output: status === 'delivered'
          ? {
            codeArtifacts: { commitSha: nodeShas[nodeId] },
            codeVerification: { commitSha: nodeShas[nodeId], changedFiles: nodeFiles[nodeId] },
            receipt: { candidateSha: nodeShas[nodeId], summary: `${nodeId} 已交付` },
          }
          : {},
      }],
      events: [],
      cursor: 1,
      delivery: null,
    });

    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask(req: { title: string; workflow: string; input: Record<string, unknown> }) {
        seq += 1;
        const id = `00000000-0000-4000-8000-00000000020${seq}`;
        const prompt = String(req.input.originalRequest ?? '');
        // 节点识别：prompt 以该节点自身 goal 开头，取最早出现的节点 ID（上游契约块在其后）
        const nodeId = (['contract', 'backend', 'frontend'] as const)
          .map(id => ({ id, at: prompt.indexOf(id) }))
          .filter(item => item.at >= 0)
          .sort((a, b) => a.at - b.at)[0]?.id ?? 'contract';
        submitted.push({ nodeId, prompt });
        const failed = nodeId === 'backend' && backendFailuresLeft > 0;
        if (failed) backendFailuresLeft -= 1;
        taskResults.set(id, makeDetail(id, nodeId, failed ? 'failed' : 'delivered'));
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) { return taskResults.get(id)!; },
      async *watchTaskEvents() { /* already terminal */ },
    } as unknown as AapClient;

    const ctx = {
      json: true,
      stdout: capture().stdout,
      stderr: capture().stderr,
      apiUrl: 'http://127.0.0.1:8786',
      env,
      client: fakeClient,
      runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    };
    const { plan, order } = validateDeliverPlan({
      title: '断点续跑编排',
      repository: repoDir,
      baseCommit: baseSha,
      finalVerify: ['node web.mjs'],
      nodes: [
        { id: 'contract', title: '共享契约', goal: '实现 contract（共享契约）', workflow: 'agent.code-quick-fix.v1' },
        { id: 'backend', title: '后端模块', goal: '实现 backend 消费契约', workflow: 'agent.code-quick-fix.v1', dependsOn: ['contract'] },
        { id: 'frontend', title: '前端模块', goal: '实现 frontend 消费后端', workflow: 'agent.code-quick-fix.v1', dependsOn: ['backend'] },
      ],
    });

    // 3. 第一轮：contract 成功、backend 失败、frontend 因上游失败被跳过
    const first = await executeDeliverPlan(ctx, plan, order, { learn: false });
    assert.equal(first.ok, false);
    const firstMap = new Map(first.nodes.map(n => [n.id, n]));
    assert.equal(firstMap.get('contract')?.ok, true);
    assert.equal(firstMap.get('backend')?.ok, false);
    assert.equal(firstMap.get('frontend')?.status, 'skipped');
    assert.equal(first.resumedNodes, undefined, '首轮不得出现 resumedNodes');
    const firstRoundSubmits = submitted.length;
    assert.equal(firstRoundSubmits, 2, 'frontend 上游失败应被跳过，不派单');

    // 4. 第二轮 --resume-from：只复用 contract，backend 重跑，frontend 因其上游重跑必须重跑
    const firstResultJson = JSON.parse(JSON.stringify(first)) as unknown;
    const resumeNodes = loadResumeNodes(firstResultJson);
    assert.deepEqual([...resumeNodes.keys()], ['contract']);
    const firstContractTaskId = firstMap.get('contract')!.taskId;
    assert.ok(firstContractTaskId);

    const second = await executeDeliverPlan(ctx, plan, order, {
      learn: false,
      integrate: true,
      resumeNodes,
    });
    assert.equal(second.ok, true);
    assert.deepEqual(second.resumedNodes, ['contract']);

    const secondMap = new Map(second.nodes.map(n => [n.id, n]));
    // contract：跳过派单，保留原 taskId/candidateSha/changedFiles/summary
    const resumedContract = secondMap.get('contract')!;
    assert.equal(resumedContract.resumed, true);
    assert.equal(resumedContract.taskId, firstContractTaskId);
    assert.equal(resumedContract.candidateSha, contractSha);
    assert.deepEqual(resumedContract.changedFiles, ['contract.mjs']);
    assert.equal(resumedContract.summary, 'contract 已交付');
    assert.equal(resumedContract.durationMs, 0);
    // backend 与 frontend：必须重跑，且不得带 resumed 标记
    assert.notEqual(secondMap.get('backend')?.resumed, true);
    assert.notEqual(secondMap.get('frontend')?.resumed, true);
    const secondRoundSubmits = submitted.slice(firstRoundSubmits);
    assert.deepEqual(secondRoundSubmits.map(s => s.nodeId).sort(), ['backend', 'frontend']);
    // 下游契约仍透传：frontend 的 prompt 带 backend 本轮 candidateSha 与上游契约段
    const frontendPrompt = secondRoundSubmits.find(s => s.nodeId === 'frontend')!.prompt;
    assert.match(frontendPrompt, /上游已完成节点的交付契约与产出/);
    assert.match(frontendPrompt, new RegExp(backendSha.slice(0, 12)));
    // --integrate：复用节点的 candidateSha 同样参与合流并按拓扑序落盘
    assert.equal(second.integration?.ok, true, second.integration?.error ?? '集成合流应成功');
    assert.deepEqual(
      second.integration?.mergedNodes.map(m => m.id),
      ['contract', 'backend', 'frontend'],
    );
    assert.match(second.integration?.verifyResults[0]?.outputTail ?? '', /RESUME_OK:v1/);
    assert.match(await readFile(join(repoDir, 'contract.mjs'), 'utf8'), /CONTRACT = "v1"/);
    assert.match(await readFile(join(repoDir, 'web.mjs'), 'utf8'), /RESUME_OK/);

    // 5. 报告体现复用节点
    const markdown = formatDeliverReportMarkdown(second);
    assert.match(markdown, /复用节点 \| 1 个：`contract`/);
    assert.match(markdown, /\| contract \| ✅ delivered（复用上一轮）/);
    assert.match(markdown, /本次未沉淀经验（`--no-learn` 显式关闭）/);

    // 6. 「命中但上游本轮被重跑」必须重跑：上一轮只有 backend 成功、contract 未成功，
    //    此时 contract 重新派单，backend 虽在复用集合里也不得跳过。
    const upstreamRerunResume = loadResumeNodes({
      nodes: [
        { id: 'backend', title: '后端模块', status: 'delivered', ok: true, taskId: 'prev-backend', candidateSha: backendSha },
      ],
    });
    assert.deepEqual([...upstreamRerunResume.keys()], ['backend']);

    const beforeThird = submitted.length;
    const third = await executeDeliverPlan(ctx, plan, order, { learn: false, resumeNodes: upstreamRerunResume });
    assert.equal(third.ok, true);
    // contract 未命中→重跑；backend 命中但上游重跑→重跑；frontend 上游重跑→重跑
    assert.equal(third.resumedNodes, undefined, '上游被重跑时下游不得标注复用');
    const thirdMap = new Map(third.nodes.map(n => [n.id, n]));
    assert.notEqual(thirdMap.get('backend')?.resumed, true);
    const thirdSubmits = submitted.slice(beforeThird).map(s => s.nodeId).sort();
    assert.deepEqual(thirdSubmits, ['backend', 'contract', 'frontend']);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap deliver --resume-from CLI：JSON 回执带 resumedNodes，非法文件/格式退出 2', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-resume-cli-'));
  const repoDir = join(workDir, 'cli-resume-demo');
  const memFile = join(workDir, 'memories.json');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: regFile };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# CLI Resume\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-core', baseSha]);
    await writeFile(join(repoDir, 'core.mjs'), 'export const coreVersion = "r3";\n', 'utf8');
    await git(repoDir, ['add', 'core.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(core): add core']);
    const coreSha = await git(repoDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];
    let dispatched = 0;
    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask() {
        dispatched += 1;
        return { id: `00000000-0000-4000-8000-00000000030${dispatched}`, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) {
        const detail: TaskDetail = {
          task: {
            id,
            title: '[cli resume] core',
            workflow: 'agent.code-quick-fix.v1',
            status: 'delivered',
            version: 1,
            input: {} as TaskDetail['task']['input'],
            goal: null,
            updatedAt: new Date().toISOString(),
            archivedAt: null,
          },
          steps: [{
            id: 'step-1',
            version: 1,
            key: 'quick',
            status: 'done',
            attempt: 1,
            upstreamIds: [],
            error: null,
            output: {
              codeArtifacts: { commitSha: coreSha },
              codeVerification: { commitSha: coreSha, changedFiles: ['core.mjs'] },
              receipt: { candidateSha: coreSha, summary: 'core 已交付' },
            },
          }],
          events: [],
          cursor: 1,
          delivery: null,
        };
        return detail;
      },
      async *watchTaskEvents() { /* already delivered */ },
    } as unknown as AapClient;

    const { plan } = validateDeliverPlan({
      title: 'CLI 断点续跑',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'core', title: '核心模块', goal: '实现 core', workflow: 'agent.code-quick-fix.v1' }],
    });
    const planPath = join(workDir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');

    // 上一轮结果：core 已交付
    const prevPath = join(workDir, 'prev-result.json');
    await writeFile(prevPath, JSON.stringify({
      title: 'CLI 断点续跑',
      ok: true,
      nodes: [{
        id: 'core',
        title: '核心模块',
        status: 'delivered',
        ok: true,
        taskId: '00000000-0000-4000-8000-0000000009aa',
        candidateSha: coreSha,
        changedFiles: ['core.mjs'],
        summary: 'core 已交付',
        durationMs: 4321,
      }],
    }), 'utf8');

    const io = capture();
    const code = await runCli(['deliver', '--plan', planPath, '--resume-from', prevPath, '--no-learn', '--json'], {
      env,
      client: fakeClient,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out) as DeliverExecutionResult;
    assert.deepEqual(parsed.resumedNodes, ['core']);
    assert.equal(parsed.nodes[0]?.resumed, true);
    assert.equal(parsed.nodes[0]?.taskId, '00000000-0000-4000-8000-0000000009aa');
    assert.equal(parsed.nodes[0]?.candidateSha, coreSha);
    assert.equal(dispatched, 0, '命中复用节点不得派单');

    // 文件不存在 / 非 JSON / 缺 nodes：一律用法错误退出 2，且不派单
    const missing = join(workDir, 'nope.json');
    const missingIo = capture();
    const missingCode = await runCli(['deliver', '--plan', planPath, '--resume-from', missing, '--json'], {
      env, client: fakeClient, stdout: missingIo.stdout, stderr: missingIo.stderr,
    });
    assert.equal(missingCode, 2);
    assert.match(missingIo.err, /无法读取上一轮交付结果/);

    const notJson = join(workDir, 'not-json.json');
    await writeFile(notJson, '{oops', 'utf8');
    const notJsonIo = capture();
    const notJsonCode = await runCli(['deliver', '--plan', planPath, '--resume-from', notJson, '--json'], {
      env, client: fakeClient, stdout: notJsonIo.stdout, stderr: notJsonIo.stderr,
    });
    assert.equal(notJsonCode, 2);
    assert.match(notJsonIo.err, /无法读取上一轮交付结果/);

    const badShape = join(workDir, 'bad-shape.json');
    await writeFile(badShape, JSON.stringify({ title: '缺 nodes' }), 'utf8');
    const badShapeIo = capture();
    const badShapeCode = await runCli(['deliver', '--plan', planPath, '--resume-from', badShape, '--json'], {
      env, client: fakeClient, stdout: badShapeIo.stdout, stderr: badShapeIo.stderr,
    });
    assert.equal(badShapeCode, 2);
    assert.match(badShapeIo.err, /--resume-from 文件格式不合法/);

    // 空取值同样是用法错误
    const emptyIo = capture();
    const emptyCode = await runCli(['deliver', '--plan', planPath, '--resume-from', '   ', '--json'], {
      env, client: fakeClient, stdout: emptyIo.stdout, stderr: emptyIo.stderr,
    });
    assert.equal(emptyCode, 2);
    assert.match(emptyIo.err, /--resume-from 需要非空的 JSON 文件路径/);
    assert.equal(dispatched, 0, '所有用法错误都不得先派单');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('validateDeliverPlan：retries / defaultRetries 只接受 0..3 整数，缺省不出现', () => {
  // 合法：计划默认 2，节点覆盖 0 与 3
  const { plan } = validateDeliverPlan({
    title: '重试配置',
    defaultRetries: 2,
    nodes: [
      { id: 'a', goal: 'A', retries: 0 },
      { id: 'b', goal: 'B', retries: 3, dependsOn: ['a'] },
      { id: 'c', goal: 'C', dependsOn: ['b'] },
    ],
  });
  assert.equal(plan.defaultRetries, 2);
  assert.equal(plan.nodes.find(n => n.id === 'a')?.retries, 0);
  assert.equal(plan.nodes.find(n => n.id === 'b')?.retries, 3);
  // 未声明 retries 的节点不落字段，交给 defaultRetries 兜底
  assert.equal('retries' in (plan.nodes.find(n => n.id === 'c') ?? {}), false);

  // 缺省：两个字段都不出现（默认 0 次重试）
  const { plan: bare } = validateDeliverPlan({ title: '无重试', nodes: [{ id: 'a', goal: 'A' }] });
  assert.equal(bare.defaultRetries, undefined);
  assert.equal(bare.nodes[0]?.retries, undefined);

  // 非法：越界、负数、非整数、字符串一律拒绝
  for (const bad of [4, -1, 1.5, '2' as unknown as number]) {
    assert.throws(
      () => validateDeliverPlan({ title: '坏节点重试', nodes: [{ id: 'a', goal: 'A', retries: bad }] }),
      /0\.\.3 的整数/,
      `节点 retries=${String(bad)} 应被拒绝`,
    );
    assert.throws(
      () => validateDeliverPlan({ title: '坏计划重试', defaultRetries: bad, nodes: [{ id: 'a', goal: 'A' }] }),
      /0\.\.3 的整数/,
      `defaultRetries=${String(bad)} 应被拒绝`,
    );
  }
});

test('aap deliver 节点级自动重试：失败根因注入下一次 goal、新幂等键、attempts 与报告标注、次数耗尽仍失败', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-deliver-retry-'));
  const repoDir = join(workDir, 'retry-demo');
  const memFile = join(workDir, 'memories.json');
  const regFile = join(workDir, 'repositories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: regFile };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# Retry Demo\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-flaky', baseSha]);
    await writeFile(join(repoDir, 'flaky.mjs'), 'export const flaky = "fixed";\n', 'utf8');
    await git(repoDir, ['add', 'flaky.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(flaky): fix']);
    const flakySha = await git(repoDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];

    const makeDetail = (id: string, status: 'delivered' | 'failed', nodeId: string): TaskDetail => ({
      task: {
        id,
        title: `[retry] ${nodeId}`,
        workflow: 'agent.code-quick-fix.v1',
        status,
        version: 1,
        input: {} as TaskDetail['task']['input'],
        goal: null,
        updatedAt: new Date().toISOString(),
        archivedAt: null,
      },
      steps: [{
        id: `step-${id}`,
        version: 1,
        key: 'quick',
        status: status === 'delivered' ? 'done' : 'failed',
        attempt: 1,
        upstreamIds: [],
        error: status === 'delivered' ? null : '验收命令 exit=1：TEST_FAILED_ALPHA',
        output: status === 'delivered'
          ? {
            codeArtifacts: { commitSha: flakySha },
            codeVerification: { commitSha: flakySha, changedFiles: ['flaky.mjs'] },
            receipt: { candidateSha: flakySha, summary: 'flaky 已修复' },
          }
          : {},
      }],
      events: [],
      cursor: 1,
      delivery: null,
    });

    // 每个节点首次失败次数与后续行为可配置
    let seq = 0;
    const submits: { nodeId: string; goal: string; idempotencyKey: string }[] = [];
    const failPlan: Record<string, { failures: number; alwaysFail?: boolean }> = {
      flaky: { failures: 1 },
      doomed: { failures: 99, alwaysFail: true },
    };
    const remainingFailures: Record<string, number> = { flaky: 1, doomed: 99 };

    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask(
        req: { title: string; workflow: string; input: Record<string, unknown> },
        idempotencyKey: string,
      ) {
        seq += 1;
        const id = `00000000-0000-4000-8000-00000000040${seq}`;
        const goal = String(req.input.originalRequest ?? '');
        const nodeId = (['flaky', 'doomed'] as const)
          .map(nid => ({ nid, at: goal.indexOf(nid) }))
          .filter(item => item.at >= 0)
          .sort((a, b) => a.at - b.at)[0]?.nid ?? 'flaky';
        submits.push({ nodeId, goal, idempotencyKey });
        const shouldFail = (remainingFailures[nodeId] ?? 0) > 0;
        if (shouldFail) remainingFailures[nodeId] = (remainingFailures[nodeId] ?? 0) - 1;
        taskResults.set(id, makeDetail(id, shouldFail ? 'failed' : 'delivered', nodeId));
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) { return taskResults.get(id)!; },
      async *watchTaskEvents() { /* already terminal */ },
    } as unknown as AapClient;
    const taskResults = new Map<string, TaskDetail>();

    const ctx = {
      json: true,
      stdout: capture().stdout,
      stderr: capture().stderr,
      apiUrl: 'http://127.0.0.1:8786',
      env,
      client: fakeClient,
      runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    };

    // 1. 节点级 retries=1：flaky 首次失败后自动重试并注入根因，二次成功 → attempts=2
    const { plan, order } = validateDeliverPlan({
      title: '自动重试编排',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'flaky', title: '不稳定节点', goal: '实现 flaky 修复', workflow: 'agent.code-quick-fix.v1', retries: 1 }],
    });
    const res = await executeDeliverPlan(ctx, plan, order, { learn: false });
    assert.equal(res.ok, true, '重试后成功应视为整单成功');
    const flakyNode = res.nodes.find(n => n.id === 'flaky')!;
    assert.equal(flakyNode.ok, true);
    assert.equal(flakyNode.status, 'delivered');
    assert.equal(flakyNode.attempts, 2, '首次失败 + 二次成功 = 2 次尝试');
    assert.equal(flakyNode.candidateSha, flakySha);

    const flakySubmits = submits.filter(s => s.nodeId === 'flaky');
    assert.equal(flakySubmits.length, 2, 'flaky 应派单两次');
    // 第一次不带根因，第二次带根因且注入的正是失败步骤的 error
    assert.doesNotMatch(flakySubmits[0]!.goal, /\[上次尝试失败根因与规避提示\]/);
    assert.match(flakySubmits[1]!.goal, /\[上次尝试失败根因与规避提示\]/);
    assert.match(flakySubmits[1]!.goal, /TEST_FAILED_ALPHA/);
    assert.match(flakySubmits[1]!.goal, /第 1 次尝试终态：failed/);
    // 每次尝试都是新幂等键，否则服务端会把重试当成重复提交
    assert.notEqual(flakySubmits[0]!.idempotencyKey, flakySubmits[1]!.idempotencyKey);
    assert.match(flakySubmits[0]!.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // 报告：attempts>1 时标注「（2次尝试）」
    const markdown = formatDeliverReportMarkdown(res);
    assert.match(markdown, /✅ delivered（2次尝试）/);

    // 2. 次数耗尽：doomed 恒失败且 retries=2 → 共 3 次尝试，最终仍失败且带上尝试次数
    submits.length = 0;
    const { plan: doomedPlan, order: doomedOrder } = validateDeliverPlan({
      title: '重试耗尽',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'doomed', title: '必败节点', goal: '实现 doomed 修复', workflow: 'agent.code-quick-fix.v1', retries: 2 }],
    });
    const doomedRes = await executeDeliverPlan(ctx, doomedPlan, doomedOrder, { learn: false });
    assert.equal(doomedRes.ok, false);
    const doomedNode = doomedRes.nodes.find(n => n.id === 'doomed')!;
    assert.equal(doomedNode.ok, false);
    assert.equal(doomedNode.status, 'failed');
    assert.equal(doomedNode.attempts, 3, '1 次首跑 + 2 次重试 = 3 次尝试');
    assert.match(doomedNode.error ?? '', /已尝试 3 次/);
    assert.equal(submits.length, 3, '超限后必须停止重试');
    // 第 2、3 次尝试都带根因，且幂等键互不相同
    assert.doesNotMatch(submits[0]!.goal, /\[上次尝试失败根因与规避提示\]/);
    assert.match(submits[1]!.goal, /TEST_FAILED_ALPHA/);
    assert.match(submits[2]!.goal, /TEST_FAILED_ALPHA/);
    assert.equal(new Set(submits.map(s => s.idempotencyKey)).size, 3);
    assert.match(formatDeliverReportMarkdown(doomedRes), /⚠️ failed（3次尝试）/);

    // 3. 计划级 defaultRetries 兜底 + 命令行 override 优先
    submits.length = 0;
    remainingFailures.flaky = 1;
    const { plan: defaultPlan, order: defaultOrder } = validateDeliverPlan({
      title: '默认重试',
      repository: repoDir,
      baseCommit: baseSha,
      defaultRetries: 1,
      nodes: [{ id: 'flaky', title: '默认节点', goal: '实现 flaky 修复', workflow: 'agent.code-quick-fix.v1' }],
    });
    const defaultRes = await executeDeliverPlan(ctx, defaultPlan, defaultOrder, { learn: false });
    assert.equal(defaultRes.nodes[0]?.attempts, 2, 'defaultRetries 应给未声明 retries 的节点兜底');

    // override 为 0：命令行显式关闭重试，首次失败即终态
    submits.length = 0;
    remainingFailures.flaky = 1;
    const overrideRes = await executeDeliverPlan(ctx, defaultPlan, defaultOrder, { learn: false, retries: 0 });
    assert.equal(overrideRes.nodes[0]?.attempts, 1);
    assert.equal(submits.length, 1, '--retries 0 应压过 defaultRetries');

    // 4. dry-run 不派单也不重试，回执不带 attempts
    const { plan: dryPlan, order: dryOrder } = validateDeliverPlan({
      title: '预览重试',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'flaky', goal: '实现 flaky 修复', workflow: 'agent.code-quick-fix.v1', retries: 3 }],
    });
    const dryRes = await executeDeliverPlan(ctx, dryPlan, dryOrder, { dryRun: true, learn: false });
    assert.equal(dryRes.nodes[0]?.status, 'dry-run');
    assert.equal(dryRes.nodes[0]?.attempts, undefined);
    // 复用节点保留上一轮 attempts 事实
    const resumed = loadResumeNodes({ nodes: [{ id: 'flaky', title: 'x', status: 'delivered', ok: true, attempts: 2 }] });
    assert.equal(resumed.get('flaky')?.attempts, 2);

    // 5. 长目标场景：根因必须送达，不能被 buildAutoInput 的 originalRequest 截断吃掉
    submits.length = 0;
    remainingFailures.flaky = 1;
    const longGoal = `实现 flaky 修复：${'需要兼容既有 CLI 契约与文档同步。'.repeat(600)}`;
    assert.ok(longGoal.length > 8000, '目标长度必须超过 originalRequest 的 7800 预算才能真正验证压缩');
    const { plan: longPlan, order: longOrder } = validateDeliverPlan({
      title: '长目标重试',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'flaky', goal: longGoal, workflow: 'agent.code-quick-fix.v1', retries: 1 }],
    });
    const longRes = await executeDeliverPlan(ctx, longPlan, longOrder, { learn: false });
    assert.equal(longRes.nodes[0]?.attempts, 2);
    const longRetryGoal = submits.filter(s => s.nodeId === 'flaky')[1]!.goal;
    assert.ok(longRetryGoal.length <= 7800, '派单文本不得超出 originalRequest 预算');
    assert.match(longRetryGoal, /TEST_FAILED_ALPHA/, '长目标下失败根因仍必须送达');
    assert.match(longRetryGoal, /\[上次尝试失败根因与规避提示\]/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap deliver --retries CLI：合法取值透传进重试循环，非法取值退出 2 且不派单', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-retries-cli-'));
  const repoDir = join(workDir, 'retries-cli-demo');
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPOSITORIES_FILE: join(workDir, 'repos.json') };

  try {
    await exec('git', ['init', repoDir], { windowsHide: true });
    await git(repoDir, ['config', 'user.email', 'test@aap.local']);
    await git(repoDir, ['config', 'user.name', 'AAP Test']);
    await writeFile(join(repoDir, 'README.md'), '# Retries CLI\n', 'utf8');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    const baseSha = await git(repoDir, ['rev-parse', 'HEAD']);

    await git(repoDir, ['checkout', '-b', 'cand-core', baseSha]);
    await writeFile(join(repoDir, 'core.mjs'), 'export const coreVersion = "r4";\n', 'utf8');
    await git(repoDir, ['add', 'core.mjs']);
    await git(repoDir, ['commit', '-m', 'feat(core): add core']);
    const coreSha = await git(repoDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['checkout', '-B', 'main', baseSha]);

    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1',
      title: '快速修复',
      delivery: 'quick',
      inputSchema: {},
    }];
    let dispatched = 0;
    let failuresLeft = 0;
    const goals: string[] = [];
    const taskResults = new Map<string, TaskDetail>();
    const detailFor = (id: string, status: 'delivered' | 'failed'): TaskDetail => ({
      task: {
        id,
        title: '[cli retries] core',
        workflow: 'agent.code-quick-fix.v1',
        status,
        version: 1,
        input: {} as TaskDetail['task']['input'],
        goal: null,
        updatedAt: new Date().toISOString(),
        archivedAt: null,
      },
      steps: [{
        id: 'step-1',
        version: 1,
        key: 'quick',
        status: status === 'delivered' ? 'done' : 'failed',
        attempt: 1,
        upstreamIds: [],
        error: status === 'delivered' ? null : 'CLI_RETRY_ROOT_CAUSE',
        output: status === 'delivered'
          ? {
            codeArtifacts: { commitSha: coreSha },
            codeVerification: { commitSha: coreSha, changedFiles: ['core.mjs'] },
            receipt: { candidateSha: coreSha, summary: 'core 已交付' },
          }
          : {},
      }],
      events: [],
      cursor: 1,
      delivery: null,
    });
    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask(req: { input: Record<string, unknown> }) {
        dispatched += 1;
        const id = `00000000-0000-4000-8000-00000000060${dispatched}`;
        goals.push(String(req.input.originalRequest ?? ''));
        const failed = failuresLeft > 0;
        if (failed) failuresLeft -= 1;
        taskResults.set(id, detailFor(id, failed ? 'failed' : 'delivered'));
        return { id, status: 'queued' as const, version: 1, deduplicated: false };
      },
      async getTask(id: string) { return taskResults.get(id)!; },
      async *watchTaskEvents() { /* already terminal */ },
    } as unknown as AapClient;

    const { plan } = validateDeliverPlan({
      title: 'CLI 重试',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'core', goal: '实现 core', workflow: 'agent.code-quick-fix.v1' }],
    });
    const planPath = join(workDir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');

    // 1. --retries 1 真的传到执行引擎：首次失败后自动重试一次并成功，attempts=2 且根因被注入
    failuresLeft = 1;
    dispatched = 0;
    goals.length = 0;
    const okIo = capture();
    const okCode = await runCli(['deliver', '--plan', planPath, '--retries', '1', '--no-learn', '--json'], {
      env, client: fakeClient, stdout: okIo.stdout, stderr: okIo.stderr,
    });
    assert.equal(okCode, 0, okIo.err);
    const okParsed = JSON.parse(okIo.out) as DeliverExecutionResult;
    assert.equal(okParsed.ok, true);
    assert.equal(okParsed.nodes[0]?.attempts, 2, '--retries 1 应让失败节点重试一次后成功');
    assert.equal(dispatched, 2);
    assert.doesNotMatch(goals[0] ?? '', /\[上次尝试失败根因与规避提示\]/);
    assert.match(goals[1] ?? '', /CLI_RETRY_ROOT_CAUSE/);

    // 2. 不传 --retries（计划未配置）：同一场景首次失败即终态，attempts=1
    failuresLeft = 1;
    dispatched = 0;
    const baseIo = capture();
    const baseCode = await runCli(['deliver', '--plan', planPath, '--no-learn', '--json'], {
      env, client: fakeClient, stdout: baseIo.stdout, stderr: baseIo.stderr,
    });
    assert.equal(baseCode, 1, '无重试配置时节点失败应退出 1');
    const baseParsed = JSON.parse(baseIo.out) as DeliverExecutionResult;
    assert.equal(baseParsed.nodes[0]?.attempts, 1);
    assert.equal(dispatched, 1);

    // 3. --retries 0 显式关闭；节点级 retries 被命令行覆盖也要生效
    failuresLeft = 1;
    dispatched = 0;
    const planWithNodeRetries = join(workDir, 'plan-node-retries.json');
    await writeFile(planWithNodeRetries, JSON.stringify({
      title: 'CLI 覆盖节点重试',
      repository: repoDir,
      baseCommit: baseSha,
      nodes: [{ id: 'core', goal: '实现 core', workflow: 'agent.code-quick-fix.v1', retries: 3 }],
    }), 'utf8');
    const zeroIo = capture();
    const zeroCode = await runCli(['deliver', '--plan', planWithNodeRetries, '--retries', '0', '--no-learn', '--json'], {
      env, client: fakeClient, stdout: zeroIo.stdout, stderr: zeroIo.stderr,
    });
    assert.equal(zeroCode, 1);
    assert.equal((JSON.parse(zeroIo.out) as DeliverExecutionResult).nodes[0]?.attempts, 1, '--retries 0 应压过节点 retries');

    // 4. 非法：越界、负数、非整数、空值、缺值、非数字一律用法错误退出 2，且不得先派单
    dispatched = 0;
    for (const bad of ['4', '-1', '1.5', '   ', 'abc']) {
      const io = capture();
      const code = await runCli(['deliver', '--plan', planPath, '--retries', bad, '--json'], {
        env, client: fakeClient, stdout: io.stdout, stderr: io.stderr,
      });
      assert.equal(code, 2, `--retries ${bad} 应退出 2`);
      assert.match(io.err, /--retries/, `--retries ${bad} 应给出用法错误`);
    }
    const missingIo = capture();
    const missingCode = await runCli(['deliver', '--plan', planPath, '--retries', '--json'], {
      env, client: fakeClient, stdout: missingIo.stdout, stderr: missingIo.stderr,
    });
    assert.equal(missingCode, 2);
    assert.match(missingIo.err, /--retries/);
    assert.equal(dispatched, 0, '所有用法错误都不得派单');
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('aap preset save --from-plan 与 aap deliver --preset：DAG 计划预设固化、复用与用法错误', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-preset-plan-'));
  const env = {
    ...process.env,
    AAP_PRESETS_DIR: join(workDir, 'presets'),
    AAP_MEMORY_FILE: join(workDir, 'memories.json'),
    AAP_REPOSITORIES_FILE: join(workDir, 'repositories.json'),
  };

  try {
    const plan = {
      title: '预设 DAG 交付',
      concurrency: 2,
      nodes: [
        { id: 'api', title: '接口层', goal: '实现 api 模块', workflow: 'agent.code-quick-fix.v1' },
        { id: 'ui', title: '展示层', goal: '实现 ui 模块', workflow: 'agent.code-quick-fix.v1', dependsOn: ['api'] },
      ],
    };
    const planPath = join(workDir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');

    // 1. save --from-plan：校验后以 deliverPlan 存入，回执 kind=dag
    const saveIo = capture();
    const saveCode = await runCli(['preset', 'save', 'board-dag', '--from-plan', planPath, '--json'], {
      env, stdout: saveIo.stdout, stderr: saveIo.stderr,
    });
    assert.equal(saveCode, 0, saveIo.err);
    const saved = JSON.parse(saveIo.out) as {
      kind: string;
      spec: { deliverPlan: { nodes: unknown[]; title: string }; goal?: string };
    };
    assert.equal(saved.kind, 'dag');
    assert.equal(saved.spec.deliverPlan.nodes.length, 2);
    assert.equal(saved.spec.deliverPlan.title, '预设 DAG 交付');
    assert.equal(saved.spec.goal, undefined, 'DAG 计划预设不应凭空带上 goal');

    // 向后兼容：既有单任务预设照旧保存，类型标为 single
    const singleIo = capture();
    const singleCode = await runCli(
      ['preset', 'save', 'quick-fix', '--spec', JSON.stringify({ goal: '修复空值校验', workflow: 'agent.code-quick-fix.v1' }), '--json'],
      { env, stdout: singleIo.stdout, stderr: singleIo.stderr },
    );
    assert.equal(singleCode, 0, singleIo.err);
    assert.equal((JSON.parse(singleIo.out) as { kind: string }).kind, 'single');

    // 2. list / show 标注类型
    const listIo = capture();
    const listCode = await runCli(['preset', 'list', '--json'], { env, stdout: listIo.stdout, stderr: listIo.stderr });
    assert.equal(listCode, 0, listIo.err);
    const listed = JSON.parse(listIo.out) as { total: number; presets: { name: string; kind: string }[] };
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.presets.map(p => [p.name, p.kind]), [['board-dag', 'dag'], ['quick-fix', 'single']]);

    const showIo = capture();
    const showCode = await runCli(['preset', 'show', 'board-dag', '--json'], { env, stdout: showIo.stdout, stderr: showIo.stderr });
    assert.equal(showCode, 0, showIo.err);
    const shown = JSON.parse(showIo.out) as { kind: string; spec: { deliverPlan: { nodes: { id: string }[] } } };
    assert.equal(shown.kind, 'dag');
    assert.deepEqual(shown.spec.deliverPlan.nodes.map(n => n.id), ['api', 'ui']);

    // 3. deliver --preset --dry-run 执行：读预设计划并按拓扑预览，回执带 planPreset
    const workflows: WorkflowInfo[] = [{
      id: 'agent.code-quick-fix.v1', title: '快速修复', delivery: 'quick', inputSchema: {},
    }];
    const fakeClient = {
      async listWorkflows() { return workflows; },
      async createTask() { throw new Error('dry-run 不应派单'); },
    } as unknown as AapClient;
    const dryIo = capture();
    const dryCode = await runCli(['deliver', '--preset', 'board-dag', '--dry-run', '--no-learn', '--json'], {
      env, client: fakeClient, stdout: dryIo.stdout, stderr: dryIo.stderr,
    });
    assert.equal(dryCode, 0, dryIo.err);
    const dryJson = JSON.parse(dryIo.out) as DeliverExecutionResult & { planPreset?: string };
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.planPreset, 'board-dag');
    assert.deepEqual(dryJson.order, ['api', 'ui']);
    assert.deepEqual(dryJson.nodes.map(n => n.status), ['dry-run', 'dry-run']);

    // 4. 用法错误一律退出 2 且不派单
    const cases: { argv: string[]; pattern: RegExp }[] = [
      { argv: ['deliver', '--preset', 'board-dag', '--plan', planPath, '--json'], pattern: /--preset 与 --plan 不能同时指定/ },
      { argv: ['deliver', '--preset', 'nope', '--json'], pattern: /未找到预设/ },
      { argv: ['deliver', '--preset', 'quick-fix', '--json'], pattern: /不是 DAG 计划预设/ },
      { argv: ['deliver', '--preset', '   ', '--json'], pattern: /--preset 需要非空的预设名称/ },
      { argv: ['deliver', '--json'], pattern: /--plan|--preset/ },
    ];
    for (const { argv, pattern } of cases) {
      const io = capture();
      const code = await runCli(argv, { env, client: fakeClient, stdout: io.stdout, stderr: io.stderr });
      assert.equal(code, 2, `${argv.join(' ')} 应退出 2：${io.err}`);
      assert.match(io.err, pattern);
    }

    // 5. save --from-plan 的互斥与非法输入
    const saveCases: { argv: string[]; pattern: RegExp }[] = [
      {
        argv: ['preset', 'save', 'bad', '--from-plan', planPath, '--spec', '{"goal":"x"}', '--json'],
        pattern: /--from-plan 与 --from \/ --spec \/ --spec-file 不能同时指定/,
      },
      {
        argv: ['preset', 'save', 'bad', '--from-plan', planPath, '--from', planPath, '--json'],
        pattern: /不能同时指定/,
      },
      { argv: ['preset', 'save', 'bad', '--from-plan', join(workDir, 'nope.json'), '--json'], pattern: /无法读取交付计划/ },
      { argv: ['preset', 'save', 'bad', '--from-plan', '   ', '--json'], pattern: /--from-plan 需要非空的交付计划文件路径/ },
    ];
    for (const { argv, pattern } of saveCases) {
      const io = capture();
      const code = await runCli(argv, { env, stdout: io.stdout, stderr: io.stderr });
      assert.equal(code, 2, `${argv.join(' ')} 应退出 2：${io.err}`);
      assert.match(io.err, pattern);
    }

    const invalidPlan = join(workDir, 'invalid-plan.json');
    await writeFile(invalidPlan, JSON.stringify({ nodes: [{ id: 'a', goal: 'A', dependsOn: ['missing'] }] }), 'utf8');
    const invalidIo = capture();
    const invalidCode = await runCli(['preset', 'save', 'bad', '--from-plan', invalidPlan, '--json'], {
      env, stdout: invalidIo.stdout, stderr: invalidIo.stderr,
    });
    assert.equal(invalidCode, 2);
    assert.match(invalidIo.err, /交付计划不合法/);
    // 非法计划不得落盘成预设
    const afterIo = capture();
    await runCli(['preset', 'list', '--json'], { env, stdout: afterIo.stdout, stderr: afterIo.stderr });
    assert.equal((JSON.parse(afterIo.out) as { total: number }).total, 2, '失败的 save 不应留下预设备份');

    // 6. 空规格预设被拒绝（normalizeRunSpec 新校验），既有带 goal 的预设不受影响
    const emptyIo = capture();
    const emptyCode = await runCli(['preset', 'save', 'empty-one', '--spec', '{}', '--json'], {
      env, stdout: emptyIo.stdout, stderr: emptyIo.stderr,
    });
    assert.equal(emptyCode, 2);
    assert.match(emptyIo.err, /goal、workflow 或 deliverPlan/);

    // 7. aap run --preset 指向 DAG 计划预设时明确指路到 aap deliver
    const runIo = capture();
    const runCode = await runCli(['run', '--preset', 'board-dag', '--dry-run', '--json'], {
      env, client: fakeClient, stdout: runIo.stdout, stderr: runIo.stderr,
    });
    assert.equal(runCode, 2);
    assert.match(runIo.err, /aap deliver --preset board-dag/);
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('integrateDeliverResults：遇脏工作区安全拒绝', async () => {  const workDir = await mkdtemp(join(tmpdir(), 'aap-dirty-int-'));
  try {
    await exec('git', ['init', workDir], { windowsHide: true });
    await writeFile(join(workDir, 'dirty.txt'), 'untracked\n', 'utf8');
    const res = await integrateDeliverResults(workDir, 'a'.repeat(40), [], new Map());
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /工作区不干净/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap service status --json：离线/无服务时如实返回结构化状态', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-svc-status-'));
  const env = { ...process.env, AAP_HOST_ROOT: workDir, AAP_API_URL: 'http://127.0.0.1:19999' };
  try {
    const io = capture();
    const code = await runCli(['service', 'status', '--json'], { env, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out) as { running: boolean; apiUrl: string };
    assert.equal(parsed.running, false);
    assert.equal(parsed.apiUrl, 'http://127.0.0.1:19999');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap run / deliver 长需求守卫：goal.objective 自动截断 <=1400，originalRequest 保留完整需求', async (t) => {
  const longGoal = '实现完整前后端任务看板：' + '详细接口契约与交互细节。'.repeat(220);
  assert.ok(longGoal.length > 2000);
  // dry-run 不派单、不写经验，仍隔离记忆库以免读到宿主历史经验影响输入预览
  const memDir = await mkdtemp(join(tmpdir(), 'aap-long-guard-memory-'));
  t.after(() => rm(memDir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_MEMORY_FILE: join(memDir, 'memories.json') };
  const io = capture();
  const fakeClient = {
    async listWorkflows() {
      return [{ id: 'agent.code-quick-fix.v1', title: '快速修复', delivery: 'quick', inputSchema: {} }];
    },
  } as unknown as AapClient;
  const code = await runCli(['run', longGoal, '--workflow', 'agent.code-quick-fix.v1', '--dry-run', '--json'], {
    env,
    client: fakeClient,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  const parsed = JSON.parse(io.out) as {
    request: { title: string; input: { originalRequest: string }; goal: { objective: string } };
  };
  assert.ok(parsed.request.title.length <= 100);
  assert.ok(parsed.request.goal.objective.length <= 1500);
  assert.ok(parsed.request.input.originalRequest.length > 2000);
});

test('aap workflow route：按目标自动路由、--workflow 显式指定、T3 实例就绪/缺失识别与非法入参 exit=2', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-workflow-route-'));
  const sharedDir = join(workDir, 'shared-workflows');
  const localDir = join(workDir, 'local-workflows');
  const t3Home = join(workDir, 't3');
  const settingsFile = join(t3Home, 'userdata', 'settings.json');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AAP_SHARED_WORKFLOWS_DIR: sharedDir,
    AAP_LOCAL_WORKFLOWS_DIR: localDir,
    T3CODE_HOME: t3Home,
    AAP_RSI_T3_HOME: undefined,
  };

  // 两个工作流各自带独立降级链：一个单节点、一个三节点，用来同时覆盖
  // 「按目标选工作流」「沿 defaultT3/backupT3 展开链」「节点显式 t3 覆盖 Provider 默认」。
  await mkdir(sharedDir, { recursive: true });
  await writeFile(join(sharedDir, 'route-catalog.json'), `${JSON.stringify({
    t3Providers: [
      { key: 't3-route-primary', revision: 1, instance: 'claude-route-primary', model: 'primary-model', effort: 'high', capabilities: ['write_commit', 'single_agent'] },
      { key: 't3-route-backup', revision: 1, instance: 'claude-route-backup', model: 'backup-model', effort: 'medium', capabilities: ['write_commit', 'single_agent'] },
      { key: 't3-route-review', revision: 1, instance: 'claude-route-review', model: 'review-model', effort: 'high', capabilities: ['inspect'] },
      { key: 't3-route-alt', revision: 1, instance: 'claude-route-alt', model: 'alt-model', effort: 'low', capabilities: ['inspect'] },
    ],
    providers: [
      {
        key: 'route.quick', revision: 1, stage: 'quick', protocol: 1,
        rolePrompt: '完成最小修复并交候选提交。', requires: ['write_commit', 'single_agent'],
        defaultT3: { key: 't3-route-primary', revision: 1 },
        backupT3: [{ key: 't3-route-backup', revision: 1 }],
      },
      {
        key: 'route.review', revision: 1, stage: 'review', protocol: 1,
        rolePrompt: '独立只读评审并给出结论。', requires: ['inspect'],
        defaultT3: { key: 't3-route-review', revision: 1 },
        backupT3: [{ key: 't3-route-alt', revision: 1 }],
      },
    ],
    workflows: [
      {
        key: 'local.route-quick.v1', revision: 1,
        title: '路由快速修复', appliesWhen: '局部快速修复与边界校验', excludedWhen: '涉及架构重构',
        delivery: '交候选提交与验证证据。', deliveryStep: 'quick',
        nodes: [{ key: 'quick', stage: 'quick', protocol: 1, provider: { key: 'route.quick', revision: 1 }, needs: [] }],
      },
      {
        key: 'local.route-review.v1', revision: 1,
        title: '路由独立评审交付', appliesWhen: '架构重构与独立评审', excludedWhen: '单文件小改',
        delivery: '交完整重构与评审结论。', deliveryStep: 'accept',
        nodes: [
          { key: 'develop', stage: 'quick', protocol: 1, provider: { key: 'route.quick', revision: 1 }, needs: [] },
          {
            key: 'review', stage: 'review', protocol: 1, provider: { key: 'route.review', revision: 1 },
            t3: { key: 't3-route-alt', revision: 1 }, needs: ['develop'], reworkTo: 'develop',
          },
          { key: 'accept', stage: 'accept', protocol: 1, provider: { key: 'route.review', revision: 1 }, needs: ['review'] },
        ],
      },
    ],
  }, null, 2)}\n`);

  const runRoute = async (argv: readonly string[]) => {
    const io = capture();
    const code = await runCli(['workflow', 'route', ...argv], { env, stdout: io.stdout, stderr: io.stderr });
    return { code, io };
  };

  interface RouteJson {
    goal: string;
    workflow: string;
    reasons: string[];
    ready: boolean;
    missingInstances: string[];
    instancesConfigured: boolean;
    settingsPath: string;
    nodes: Array<{
      key: string; stage: string; providerKey: string;
      chain: Array<{ key: string; instance: string | null; model: string | null; effort: string | null; role: string; instanceReady: boolean }>;
    }>;
  }

  try {
    // 1. 未配置本机 T3 设置：仍按目标自动路由，但如实标注未配置与全部引用实例缺失
    const noSettings = await runRoute(['修复空值边界并补充单测', '--json']);
    assert.equal(noSettings.code, 0, noSettings.io.err);
    const noSettingsJson = JSON.parse(noSettings.io.out) as RouteJson;
    assert.equal(noSettingsJson.goal, '修复空值边界并补充单测');
    assert.equal(noSettingsJson.workflow, 'local.route-quick.v1');
    assert.ok(noSettingsJson.reasons.length > 0);
    assert.equal(noSettingsJson.ready, false);
    assert.equal(noSettingsJson.instancesConfigured, false);
    assert.equal(noSettingsJson.settingsPath, settingsFile);
    assert.deepEqual(noSettingsJson.missingInstances, ['claude-route-backup', 'claude-route-primary']);
    assert.deepEqual(noSettingsJson.nodes[0]?.chain.map(step => step.role), ['primary', 'backup']);
    assert.deepEqual(noSettingsJson.nodes[0]?.chain.map(step => step.instanceReady), [false, false]);

    // 2. 本机实例齐备：ready=true，链上带实例名、模型与思考强度
    await mkdir(join(t3Home, 'userdata'), { recursive: true });
    await writeFile(settingsFile, `${JSON.stringify({
      providerInstances: {
        'claude-route-primary': { driver: 'claudeAgent', enabled: true },
        'claude-route-backup': { driver: 'claudeAgent', enabled: true },
        'claude-route-review': { driver: 'claudeAgent', enabled: true },
        'claude-route-alt': { driver: 'claudeAgent', enabled: true },
      },
    }, null, 2)}\n`);
    const ready = await runRoute(['修复空值边界并补充单测', '--json']);
    assert.equal(ready.code, 0, ready.io.err);
    const readyJson = JSON.parse(ready.io.out) as RouteJson;
    assert.equal(readyJson.workflow, 'local.route-quick.v1');
    assert.equal(readyJson.ready, true);
    assert.equal(readyJson.instancesConfigured, true);
    assert.deepEqual(readyJson.missingInstances, []);
    assert.deepEqual(readyJson.nodes[0]?.chain.map(step => step.key), ['t3-route-primary@1', 't3-route-backup@1']);
    assert.equal(readyJson.nodes[0]?.chain[0]?.instance, 'claude-route-primary');
    assert.equal(readyJson.nodes[0]?.chain[0]?.model, 'primary-model');
    assert.equal(readyJson.nodes[0]?.chain[0]?.effort, 'high');
    assert.equal(readyJson.nodes[0]?.chain[0]?.instanceReady, true);

    // 3. --workflow 显式指定：覆盖目标自动推荐，并如实记录覆盖原因
    const explicit = await runRoute(['架构重构并补充独立评审', '--workflow', 'local.route-quick.v1', '--json']);
    assert.equal(explicit.code, 0, explicit.io.err);
    const explicitJson = JSON.parse(explicit.io.out) as RouteJson;
    assert.equal(explicitJson.workflow, 'local.route-quick.v1');
    assert.match(explicitJson.reasons.join('；'), /显式指定/);
    assert.match(explicitJson.reasons.join('；'), /自动推荐为 local\.route-review\.v1/);

    // 4. 多节点工作流：展开全部节点，节点显式 t3 优先于 Provider defaultT3
    const multi = await runRoute(['架构重构并补充独立评审', '--json']);
    assert.equal(multi.code, 0, multi.io.err);
    const multiJson = JSON.parse(multi.io.out) as RouteJson;
    assert.equal(multiJson.workflow, 'local.route-review.v1');
    assert.deepEqual(multiJson.nodes.map(node => node.key), ['develop', 'review', 'accept']);
    assert.deepEqual(multiJson.nodes[0]?.chain.map(step => step.key), ['t3-route-primary@1', 't3-route-backup@1']);
    // 评审节点显式绑 t3-route-alt，备用链回落到 Provider 的 backupT3（t3-route-alt 已在主链，按 key@revision 去重）
    assert.deepEqual(multiJson.nodes[1]?.chain.map(step => step.key), ['t3-route-alt@1']);
    assert.equal(multiJson.nodes[1]?.chain[0]?.role, 'primary');
    assert.equal(multiJson.nodes[1]?.chain[0]?.effort, 'low');
    assert.equal(multiJson.ready, true);

    // 5. 实例被显式 disabled 按缺失处理，且 ready 随之为 false
    await writeFile(settingsFile, `${JSON.stringify({
      providerInstances: {
        'claude-route-primary': { driver: 'claudeAgent', enabled: true },
        'claude-route-backup': { driver: 'claudeAgent', enabled: false },
        'claude-route-review': { driver: 'claudeAgent', enabled: true },
        'claude-route-alt': { driver: 'claudeAgent', enabled: true },
      },
    }, null, 2)}\n`);
    const disabled = await runRoute(['修复空值边界并补充单测', '--json']);
    assert.equal(disabled.code, 0, disabled.io.err);
    const disabledJson = JSON.parse(disabled.io.out) as RouteJson;
    assert.equal(disabledJson.ready, false);
    assert.deepEqual(disabledJson.missingInstances, ['claude-route-backup']);

    // 6. 目标为空且未传 --workflow：用法错误 exit=2
    const empty = await runRoute(['--json']);
    assert.equal(empty.code, 2);
    assert.match((JSON.parse(empty.io.err) as { message: string }).message, /请提供目标描述或 --workflow/);

    // 7. 指定不存在的工作流：用法错误 exit=2
    const unknown = await runRoute(['--workflow', 'local.nope.v1', '--json']);
    assert.equal(unknown.code, 2);
    assert.match((JSON.parse(unknown.io.err) as { message: string }).message, /未找到工作流：local\.nope\.v1/);

    // 8. 纯离线：route 归入本机命令后 client 是占位实现，任何 SDK 调用都会抛错；这里仍应成功退出
    const offline = await runRoute(['--workflow', 'local.route-quick.v1', '--json']);
    assert.equal(offline.code, 0, offline.io.err);
    assert.equal((JSON.parse(offline.io.out) as RouteJson).workflow, 'local.route-quick.v1');

    // 9. 被禁用的工作流仍可显式诊断（route 是诊断命令，不参与「已启用才可路由」的推荐范围）
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, 'selection.json'), `${JSON.stringify({ disabled: ['local.route-quick.v1'] })}\n`);
    const disabledWf = await runRoute(['--workflow', 'local.route-quick.v1', '--json']);
    assert.equal(disabledWf.code, 0, disabledWf.io.err);
    const disabledWfJson = JSON.parse(disabledWf.io.out) as RouteJson & { workflowEnabled: boolean };
    assert.equal(disabledWfJson.workflow, 'local.route-quick.v1');
    assert.equal(disabledWfJson.workflowEnabled, false);
    // 禁用后不再参与目标推荐：改由另一个已启用工作流承接
    const afterDisable = await runRoute(['修复空值边界并补充单测', '--json']);
    assert.equal(afterDisable.code, 0, afterDisable.io.err);
    assert.equal((JSON.parse(afterDisable.io.out) as RouteJson).workflow, 'local.route-review.v1');
    await writeFile(join(localDir, 'selection.json'), `${JSON.stringify({ disabled: [] })}\n`);

    // 10. 文本模式同样给出可读结论（非 JSON 分支不为空）
    const human = await runRoute(['--workflow', 'local.route-quick.v1']);
    assert.equal(human.code, 0, human.io.err);
    assert.match(human.io.out, /工作流：local\.route-quick\.v1/);
    assert.match(human.io.out, /就绪状态/);
    assert.match(human.io.out, /claude-route-backup/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});


test('buildDeliverPlanFromTraceAnalysis：高频根因/慢工作流/降级热点生成合法计划，空分析兜底基线节点', () => {
  const analysis = {
    totalTraces: 12,
    delivered: 6,
    failed: 5,
    windowDays: 7,
    failureClusters: [
      { category: 'timeout', stepKey: 'design', count: 2, sampleTaskIds: ['aaaaaaaa-1111-4111-8111-111111111111'], sampleError: 'step timed out' },
      { category: 'quota_or_rate_limit', stepKey: 'quick', count: 4, sampleTaskIds: ['bbbbbbbb-2222-4222-8222-222222222222'], sampleError: 'HTTP 429' },
      { category: 'git_or_scope_guard', stepKey: 'develop', count: 1, sampleTaskIds: [], sampleError: '越出 allowedPaths' },
      { category: 'receipt_or_acceptance', stepKey: 'review', count: 3, sampleTaskIds: ['cccccccc-3333-4333-8333-333333333333'], sampleError: '回执缺少 criteria' },
    ],
    providerBackupFailures: [
      { provider: 'codex', model: 'gpt-6.2-sol', count: 3, sampleError: '429' },
      { provider: 'claude', model: 'opus', count: 1, sampleError: 'single blip' },
    ],
    byWorkflow: [
      { workflow: 'agent.code-quick-fix.v1', total: 5, failed: 2, p95DurationMs: 420_000, avgDurationMs: 210_000 },
      { workflow: 'agent.code-delivery.v1', total: 4, failed: 1, p95DurationMs: 90_000, avgDurationMs: 60_000 },
    ],
    recommendations: [
      '步骤 quick 出现 4 次限流/额度不足，建议检查主/备 Provider 顺序或降低该阶段并发/思考强度。',
      '工作流 agent.code-quick-fix.v1 P95 耗时达 420s，建议对可并发检查项使用 DeepSeek 4.1 Flash（90 并发）或降低非关键阶段思考强度。',
    ],
  };

  // 1. 三个纯函数按各自阈值筛选并排序
  assert.deepEqual(topFailureReasons(analysis, 3).map(c => c.stepKey), ['quick', 'review', 'design']);
  assert.deepEqual(slowSteps(analysis).map(w => w.workflow), ['agent.code-quick-fix.v1']);
  assert.deepEqual(providerBackupFailures(analysis).map(b => `${b.provider}/${b.model}`), ['codex/gpt-6.2-sol']);

  // 2. 生成计划必须直接通过 validateDeliverPlan，且最多 3 个独立节点 fix-1..fix-3
  const plan = buildDeliverPlanFromTraceAnalysis(analysis);
  const validated = validateDeliverPlan(plan);
  assert.equal(validated.order.length, 3);
  assert.deepEqual(plan.nodes.map(n => n.id), ['fix-1', 'fix-2', 'fix-3']);
  for (const node of plan.nodes) {
    assert.equal(node.workflow, TRACE_PLAN_DEFAULT_WORKFLOW);
    assert.deepEqual(node.dependsOn, []);
    assert.ok(node.goal.length > 0);
    assert.ok((node.acceptance ?? []).length >= 2);
  }
  // 节点按高频优先录取：限流（4 次）→ 回执（3 次）→ 超时（2 次），1 次的 git 越界与慢工作流/降级让位
  assert.match(plan.nodes[0]!.goal, /quota_or_rate_limit/);
  assert.match(plan.nodes[0]!.goal, /并发|Provider/);
  assert.match(plan.nodes[1]!.goal, /receipt_or_acceptance/);
  assert.match(plan.nodes[2]!.goal, /timeout/);
  assert.match(plan.nodes[0]!.goal, /bbbbbbbb/, '样本任务以短 ID 引用');
  assert.equal(plan.goal?.includes('[Trace 优化建议]'), true);

  // 3. 工作流覆盖、maxNodes 上限与 allowedPaths 透传
  const narrowed = buildDeliverPlanFromTraceAnalysis(analysis, {
    workflow: 'agent.code-delivery.v1',
    maxNodes: 1,
    allowedPaths: ['src', 'src', ' docs '],
    repository: 'AgentAutomationPlatform',
    baseCommit: 'a'.repeat(40),
  });
  assert.equal(narrowed.nodes.length, 1);
  assert.equal(narrowed.nodes[0]!.workflow, 'agent.code-delivery.v1');
  assert.deepEqual(narrowed.nodes[0]!.allowedPaths, ['src', 'docs']);
  assert.equal(narrowed.repository, 'AgentAutomationPlatform');
  assert.equal(narrowed.baseCommit, 'a'.repeat(40));
  assert.throws(() => buildDeliverPlanFromTraceAnalysis(analysis, { maxNodes: 4 }), /1\.\.3/);
  assert.throws(() => buildDeliverPlanFromTraceAnalysis(analysis, { maxNodes: 0 }), /1\.\.3/);

  // 4. 无异常/建议时仍生成一个合法基线节点（id 仍从 fix-1 起）
  for (const emptyAnalysis of [
    { totalTraces: 0, delivered: 0, failed: 0, windowDays: null },
    { totalTraces: 3, delivered: 3, failed: 0, windowDays: 30, failureClusters: [], byWorkflow: [{ workflow: 'x', total: 3, p95DurationMs: 1000 }], providerBackupFailures: [], recommendations: ['近期全部归档任务运行健康，无显著失败聚集或降级热点。'] },
  ]) {
    const baseline = buildDeliverPlanFromTraceAnalysis(emptyAnalysis);
    assert.equal(baseline.nodes.length, 1);
    assert.equal(baseline.nodes[0]!.id, 'fix-1');
    assert.equal(baseline.nodes[0]!.title, '基线巡检与性能基线巩固');
    assert.match(baseline.nodes[0]!.goal, /基线巡检|未发现显著失败聚集/);
    assert.match(baseline.goal ?? '', /自动生成的自改进交付计划/);
    assert.doesNotThrow(() => validateDeliverPlan(baseline));
  }

  // 5. 只有慢工作流 / 只有降级热点时也能落到对应节点类型
  const slowOnly = buildDeliverPlanFromTraceAnalysis({ byWorkflow: [{ workflow: 'slow.wf', total: 2, p95DurationMs: 600_000 }] });
  assert.equal(slowOnly.nodes[0]!.id, 'fix-1');
  assert.match(slowOnly.nodes[0]!.title ?? '', /慢节点优化：slow\.wf/);
  const backupOnly = buildDeliverPlanFromTraceAnalysis({ providerBackupFailures: [{ provider: 'p', model: 'm', count: 2 }] });
  assert.match(backupOnly.nodes[0]!.title ?? '', /降级热点：p\/m/);
  assert.doesNotThrow(() => validateDeliverPlan(backupOnly));
});

test('aap trace analyze --emit-plan：递归落盘合法计划、JSON 回执带 emittedPlanFile/emittedPlan、空路径退出 2', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-trace-plan-'));
  const traceRoot = join(workDir, 'trace-archive');
  const env = { ...process.env, AAP_TRACE_ARCHIVE_ROOT: traceRoot };
  const run = (argv: readonly string[], runEnv: NodeJS.ProcessEnv = env) => {
    const io = capture();
    return runCli(argv, { env: runEnv, stdout: io.stdout, stderr: io.stderr })
      .then(code => ({ code, out: io.out, err: io.err }));
  };

  try {
    await mkdir(join(traceRoot, 'dev'), { recursive: true });
    await writeFile(join(traceRoot, 'dev', 'trace-a.json'), JSON.stringify({
      rootTaskId: '11111111-1111-4111-8111-111111111111',
      nodes: [{
        taskId: '11111111-1111-4111-8111-111111111111',
        workflow: 'agent.code-quick-fix.v1',
        status: 'failed',
        updatedAt: new Date().toISOString(),
        execution: { totalDurationMs: 45_000, retryCount: 1, deferCount: 0 },
        steps: [{ key: 'quick', status: 'failed', error: 'HTTP 429 rate limit exceeded' }],
      }],
    }), 'utf8');
    await writeFile(join(traceRoot, 'dev', 'trace-b.json'), JSON.stringify({
      rootTaskId: '22222222-2222-4222-8222-222222222222',
      nodes: [{
        taskId: '22222222-2222-4222-8222-222222222222',
        workflow: 'agent.code-quick-fix.v1',
        status: 'failed',
        updatedAt: new Date().toISOString(),
        execution: { totalDurationMs: 30_000, retryCount: 0, deferCount: 0 },
        steps: [{ key: 'quick', status: 'failed', error: 'HTTP 429 rate limit exceeded' }],
      }],
    }), 'utf8');

    // 1. 不带 --emit-plan：回执结构保持原样，不出现 emittedPlan 字段
    const plain = await run(['trace', 'analyze', '--json']);
    assert.equal(plain.code, 0, plain.err);
    const plainJson = JSON.parse(plain.out) as Record<string, unknown>;
    assert.equal(plainJson.emittedPlan, undefined);
    assert.equal(plainJson.emittedPlanFile, undefined);

    // 2. --emit-plan <nested path> --json：递归建父目录、回执带绝对路径与完整计划、文件可被 validateDeliverPlan 接受
    const planFile = join(workDir, 'out', 'nested', 'trace-plan.json');
    const emitted = await run(['trace', 'analyze', '--json', '--emit-plan', planFile]);
    assert.equal(emitted.code, 0, emitted.err);
    const emittedJson = JSON.parse(emitted.out) as {
      emittedPlanFile: string;
      emittedPlan: { title: string; nodes: Array<{ id: string; workflow: string; goal: string }> };
      failureClusters: Array<{ category: string }>;
    };
    assert.equal(emittedJson.emittedPlanFile, planFile);
    assert.equal(emittedJson.emittedPlan.nodes.length, 1);
    assert.equal(emittedJson.emittedPlan.nodes[0]!.id, 'fix-1');
    assert.equal(emittedJson.emittedPlan.nodes[0]!.workflow, TRACE_PLAN_DEFAULT_WORKFLOW);
    assert.match(emittedJson.emittedPlan.nodes[0]!.goal, /quota_or_rate_limit/);
    assert.ok(emittedJson.failureClusters.some(c => c.category === 'quota_or_rate_limit'), '原有分析字段不得丢失');
    const onDisk = JSON.parse(await readFile(planFile, 'utf8')) as unknown;
    assert.deepEqual(validateDeliverPlan(onDisk).plan, emittedJson.emittedPlan, '落盘文件与回执计划一致且合法');

    // 3. --plan-workflow 覆盖节点工作流
    const customFile = join(workDir, 'out', 'custom.json');
    const custom = await run(['trace', 'analyze', '--json', '--emit-plan', customFile, '--plan-workflow', 'agent.code-delivery.v1']);
    assert.equal(custom.code, 0, custom.err);
    const customJson = JSON.parse(custom.out) as { emittedPlan: { nodes: Array<{ workflow: string }> } };
    assert.equal(customJson.emittedPlan.nodes[0]!.workflow, 'agent.code-delivery.v1');

    // 4. 非 JSON 分支给出可读路径；无异常归档同样产出合法基线计划
    const human = await run(['trace', 'analyze', '--emit-plan', join(workDir, 'out', 'human.json')]);
    assert.equal(human.code, 0, human.err);
    assert.match(human.out, /已生成自改进交付计划/);
    const empty = await run(
      ['trace', 'analyze', '--json', '--emit-plan', join(workDir, 'out', 'empty.json')],
      { ...process.env, AAP_TRACE_ARCHIVE_ROOT: join(workDir, 'no-traces') },
    );
    assert.equal(empty.code, 0, empty.err);
    const emptyJson = JSON.parse(empty.out) as { emittedPlan: { nodes: Array<{ id: string; title: string }> } };
    assert.equal(emptyJson.emittedPlan.nodes[0]!.id, 'fix-1');
    assert.equal(emptyJson.emittedPlan.nodes[0]!.title, '基线巡检与性能基线巩固');

    // 5. --emit-plan 空值 / 只给标志不带值：用法错误 exit=2，且不得先落盘
    const blankFile = join(workDir, 'out', 'blank.json');
    const blank = await run(['trace', 'analyze', '--json', '--emit-plan', '   ']);
    assert.equal(blank.code, 2);
    assert.match((JSON.parse(blank.err) as { message: string }).message, /--emit-plan 需要非空的 JSON 文件路径/);
    const bare = await run(['trace', 'analyze', '--json', '--emit-plan']);
    assert.equal(bare.code, 2);
    assert.match((JSON.parse(bare.err) as { message: string }).message, /--emit-plan 缺少取值/);
    await assert.rejects(readFile(blankFile, 'utf8'));
    const emptyPlanWorkflow = await run(['trace', 'analyze', '--json', '--emit-plan', blankFile, '--plan-workflow', '  ']);
    assert.equal(emptyPlanWorkflow.code, 2);
    assert.match((JSON.parse(emptyPlanWorkflow.err) as { message: string }).message, /--plan-workflow 需要非空的工作流 ID/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('deliver 模块化拆分：deliver-engine 保持 100% 向后兼容的公开面', () => {
  // 拆分（Round 9）后 `deliver-engine.ts` 仍是唯一稳定入口：既有调用方的 import 名一律不改。
  assert.equal(MAX_DELIVER_RETRIES, 3, '重试上限常量仍从 deliver-engine 导出');
  for (const [name, fn] of Object.entries({
    validateDeliverPlan,
    loadResumeNodes,
    extractNodeDeliverable,
    executeDeliverPlan,
    buildDeliverRetryHint,
    formatDeliverReportMarkdown,
    writeDeliverReportFile,
    integrateDeliverResults,
  })) {
    assert.equal(typeof fn, 'function', `${name} 必须继续从 deliver-engine 以函数形式导出`);
  }

  // 行为面抽查：交付物提取仍按版本过滤步骤、从后往前取最新一条 receipt。
  const detail = {
    task: { id: 't1', version: 2 },
    steps: [
      { key: 's1', version: 1, attempt: 1, status: 'delivered', output: { receipt: { summary: '旧版本摘要' } } },
      {
        key: 's2',
        version: 2,
        attempt: 1,
        status: 'delivered',
        output: {
          codeArtifacts: { commitSha: 'A'.repeat(40) },
          codeVerification: { changedFiles: ['src/a.ts'] },
          receipt: { summary: '新版本摘要' },
        },
      },
    ],
  } as unknown as TaskDetail;
  assert.deepEqual(extractNodeDeliverable(detail), {
    candidateSha: 'a'.repeat(40),
    changedFiles: ['src/a.ts'],
    summary: '新版本摘要',
  });
  assert.deepEqual(extractNodeDeliverable(undefined), {});
});

// ---------------------------------------------------------------------------
// `aap audit`：离线架构健康度与收敛性量化审计
// ---------------------------------------------------------------------------

/** 搭一个最小仓库骨架：目录缺失时 audit 会跳过的项显式补齐，保证判定只受被测项影响。 */
async function scaffoldAuditRepo(base: string): Promise<string> {
  const repo = join(base, 'audit-repo');
  await mkdir(join(repo, 'packages', 'core', 'src'), { recursive: true });
  await mkdir(join(repo, 'packages', 'sdk', 'src'), { recursive: true });
  await mkdir(join(repo, 'src', 'cli', 'commands'), { recursive: true });
  await writeFile(join(repo, 'packages', 'core', 'src', 'index.ts'), [
    "import { randomUUID } from 'node:crypto';",
    "import { canonical } from './canonical.ts';",
    'export const id = () => randomUUID() + canonical;',
    '',
  ].join('\n'), 'utf8');
  await writeFile(join(repo, 'packages', 'sdk', 'src', 'index.ts'), [
    "import type { TaskDetail } from './types.ts';",
    "export type * from './types.ts';",
    "export const ping = (_detail: TaskDetail): string => 'pong';",
    '',
  ].join('\n'), 'utf8');
  await writeFile(join(repo, 'src', 'cli', 'index.ts'), [
    "import { createClient } from '@aap/sdk';",
    "import { helper } from './helper.ts';",
    'export const build = () => createClient() && helper();',
    '',
  ].join('\n'), 'utf8');
  await writeFile(join(repo, 'src', 'cli', 'helper.ts'), 'export const helper = (): number => 1;\n', 'utf8');
  return repo;
}

test('aap audit：健康仓库判 convergent / 100 分 / ok=true，回执字段齐备', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-audit-healthy-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPO_ROOT: '' };
  try {
    const repo = await scaffoldAuditRepo(workDir);
    const io = capture();
    const code = await runCli(['audit', '--json'], {
      env: { ...env, AAP_REPO_ROOT: repo }, stdout: io.stdout, stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const report = JSON.parse(io.out) as {
      ok: boolean;
      score: number;
      status: string;
      maxLines: number;
      checks: Array<{ name: string; status: string; summary: string; metrics: Record<string, unknown> }>;
      oversizedFiles: unknown[];
    };
    assert.equal(report.ok, true);
    assert.equal(report.score, 100);
    assert.equal(report.status, 'convergent');
    assert.equal(report.maxLines, DEFAULT_AUDIT_MAX_LINES);
    assert.deepEqual(
      report.checks.map(c => c.name),
      ['core-purity', 'sdk-purity', 'cli-layering', 'file-complexity', 'memory-health'],
    );
    assert.ok(report.checks.every(c => c.status === 'ok'), JSON.stringify(report.checks));
    assert.deepEqual(report.oversizedFiles, []);

    // 直接 API 与 CLI 同源：同一仓库同一结论，避免两条路径各自漂移。
    const direct = await runAudit({ repoRoot: repo, env });
    assert.equal(direct.status, 'convergent');
    assert.equal(direct.score, 100);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap audit：超大文件给 warn（不漂移），--max-lines 覆盖阈值且非法取值 exit=2', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-audit-oversized-'));
  const memFile = join(workDir, 'memories.json');
  const env = { ...process.env, AAP_MEMORY_FILE: memFile };
  try {
    const repo = await scaffoldAuditRepo(workDir);
    // 12 行的小文件在 --max-lines 10 下必然超限，且不影响任何红线项。
    await writeFile(
      join(repo, 'src', 'cli', 'big.ts'),
      Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n',
      'utf8',
    );
    const io = capture();
    const code = await runCli(['audit', '--max-lines', '10', '--json'], {
      env: { ...env, AAP_REPO_ROOT: repo },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const report = JSON.parse(io.out) as {
      ok: boolean;
      score: number;
      status: string;
      maxLines: number;
      oversizedFiles: Array<{ path: string; lines: number }>;
    };
    assert.equal(report.status, 'warning');
    assert.equal(report.ok, true, '只有 warn 时仍可继续交付');
    assert.equal(report.score, 90);
    assert.equal(report.maxLines, 10);
    assert.deepEqual(report.oversizedFiles, [{ path: 'src/cli/big.ts', lines: 12 }]);

    // 默认阈值 800 下同样这个文件不再超限：阈值真的被读进去而不是恒用默认值。
    const defaultIo = capture();
    await runCli(['audit', '--json'], {
      env: { ...env, AAP_REPO_ROOT: repo },
      stdout: defaultIo.stdout,
      stderr: defaultIo.stderr,
    });
    const defaultReport = JSON.parse(defaultIo.out) as { status: string; oversizedFiles: unknown[] };
    assert.equal(defaultReport.status, 'convergent');
    assert.deepEqual(defaultReport.oversizedFiles, []);

    for (const bad of ['0', '-3', '1.5', 'abc']) {
      const badIo = capture();
      const badCode = await runCli(['audit', `--max-lines=${bad}`, '--json'], {
        env: { ...env, AAP_REPO_ROOT: repo },
        stdout: badIo.stdout,
        stderr: badIo.stderr,
      });
      assert.equal(badCode, 2, `--max-lines=${bad} 必须是用法错误：${badIo.out}${badIo.err}`);
      const err = JSON.parse(badIo.err) as { kind: string; message: string };
      assert.equal(err.kind, 'usage_error');
      assert.match(err.message, /--max-lines/);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap audit：core / sdk / cli 三条红线违规判 fail 且 drifted、ok=false、扣 35 分/条', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-audit-drifted-'));
  const memFile = join(workDir, 'memories.json');
  try {
    const repo = await scaffoldAuditRepo(workDir);
    // a) core 引入第三方包
    await writeFile(join(repo, 'packages', 'core', 'src', 'bad.ts'), "import 'fastify';\nexport const x = 1;\n", 'utf8');
    // b) sdk 引入 node: 内置模块
    await writeFile(
      join(repo, 'packages', 'sdk', 'src', 'bad.ts'),
      "import { join } from 'node:path';\nexport const y = join('a', 'b');\n",
      'utf8',
    );
    // c) CLI 绕过 SDK 直连数据库层与 pg
    await writeFile(
      join(repo, 'src', 'cli', 'bad.ts'),
      "import pg from 'pg';\nimport { tasks } from '../postgres/tasks.ts';\nexport const z = () => [pg, tasks];\n",
      'utf8',
    );

    const io = capture();
    const code = await runCli(['audit', '--json'], {
      env: { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPO_ROOT: repo },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const report = JSON.parse(io.out) as {
      ok: boolean;
      score: number;
      status: string;
      checks: Array<{ name: string; status: string; metrics: Record<string, unknown> }>;
    };
    assert.equal(report.status, 'drifted');
    assert.equal(report.ok, false);
    // 三条红线各扣 35 分：100 - 105 被 clamp 到 0，不出现负分。
    assert.equal(report.score, 0, '三条红线 35 分/条，总分下限 0');
    const byName = new Map(report.checks.map(c => [c.name, c]));
    for (const name of ['core-purity', 'sdk-purity', 'cli-layering']) {
      assert.equal(byName.get(name)?.status, 'fail', `${name} 必须判 fail`);
    }
    // 红线项不污染 warn 级口径：复杂度与记忆库仍是独立结论。
    assert.equal(byName.get('file-complexity')?.status, 'ok');
    assert.equal(byName.get('memory-health')?.status, 'ok');
    assert.deepEqual(byName.get('core-purity')?.metrics.violationPaths, ['packages/core/src/bad.ts']);
    assert.deepEqual(byName.get('sdk-purity')?.metrics.violationPaths, ['packages/sdk/src/bad.ts']);
    assert.deepEqual(byName.get('cli-layering')?.metrics.rules, ['pg', 'src/postgres/']);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap audit：记忆库超阈值或含噪声判 warn，评分与状态口径统一', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-audit-memory-'));
  const memFile = join(workDir, 'memories.json');
  try {
    const repo = await scaffoldAuditRepo(workDir);
    const entries = Array.from({ length: AUDIT_MEMORY_TOTAL_THRESHOLD + 1 }, (_, i) => memoryEntry({
      id: `mem_${i}`,
      scope: 'global',
      pattern: `[成功] 目标${i}`,
    }));
    await writeMemoryFile(memFile, entries);
    const io = capture();
    const code = await runCli(['audit', '--json'], {
      env: { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPO_ROOT: repo },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const report = JSON.parse(io.out) as {
      ok: boolean; score: number; status: string;
      checks: Array<{ name: string; status: string; metrics: Record<string, unknown> }>;
    };
    assert.equal(report.status, 'warning');
    assert.equal(report.ok, true);
    assert.equal(report.score, 90);
    const memory = report.checks.find(c => c.name === 'memory-health');
    assert.equal(memory?.status, 'warn');
    assert.equal(memory?.metrics.total, AUDIT_MEMORY_TOTAL_THRESHOLD + 1);
    assert.equal(memory?.metrics.noiseEntries, 0);

    // 噪声条目（失败 >= 2 且从未成功）也应把记忆库判成 warn。
    await writeMemoryFile(memFile, [
      memoryEntry({ id: 'mem_noise', scope: 'global', pattern: '[失败] 反复失败', failureHits: 3 }),
      memoryEntry({ id: 'mem_ok', scope: 'global', pattern: '[成功] 正常', successHits: 2, failureHits: 1 }),
    ]);
    const noiseIo = capture();
    await runCli(['audit', '--json'], {
      env: { ...process.env, AAP_MEMORY_FILE: memFile, AAP_REPO_ROOT: repo },
      stdout: noiseIo.stdout,
      stderr: noiseIo.stderr,
    });
    const noiseReport = JSON.parse(noiseIo.out) as {
      status: string;
      checks: Array<{ name: string; status: string; metrics: Record<string, unknown> }>;
    };
    assert.equal(noiseReport.status, 'warning');
    const noiseCheck = noiseReport.checks.find(c => c.name === 'memory-health');
    assert.equal(noiseCheck?.metrics.noiseEntries, 1, '失败 >= 2 且 successHits === 0 才算噪声');
    assert.equal(noiseCheck?.metrics.total, 2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('aap audit：importSpecifiers 覆盖静态/副作用/动态/require 四种写法且忽略注释文案', () => {
  const source = [
    "import { a } from 'node:fs';",
    "import type { B } from './types.ts';",
    "import 'side-effect-module';",
    "export { c } from '../shared/c.ts';",
    "const d = await import('dynamic-module');",
    "const e = require('cjs-module');",
    "// 注释里举例：import('pg') 不算真实导入",
    "/* 块注释里的 require('fastify') 同样不算 */",
    'const text = "见 import(\'pg\') 的说明";',
  ].join('\n');
  const specifiers = new Set(importSpecifiers(source));
  for (const expected of ['node:fs', './types.ts', 'side-effect-module', '../shared/c.ts', 'dynamic-module', 'cjs-module']) {
    assert.ok(specifiers.has(expected), `应抽取 ${expected}，实际：${[...specifiers].join(', ')}`);
  }
  assert.ok(!specifiers.has('pg'), '行注释里的 import 不是导入');
  assert.ok(!specifiers.has('fastify'), '块注释里的 require 不是导入');

  // 行数口径：末尾单个换行不多算一行，空文件 0 行。
  assert.equal(countSourceLines(''), 0);
  assert.equal(countSourceLines('a\n'), 1);
  assert.equal(countSourceLines('a\r\nb\r\n'), 2);
});

test('aap audit：scoreAuditChecks 覆盖 fail/warn 混合与 0 分下限', () => {
  const check = (status: AuditCheck['status']): AuditCheck => ({ name: 'core-purity', status, summary: '-', metrics: {} });
  assert.deepEqual(scoreAuditChecks([check('ok'), check('ok')]), { ok: true, score: 100, status: 'convergent' });
  assert.deepEqual(scoreAuditChecks([check('ok'), check('warn')]), { ok: true, score: 90, status: 'warning' });
  assert.deepEqual(scoreAuditChecks([check('warn'), check('warn')]), { ok: true, score: 80, status: 'warning' });
  assert.deepEqual(scoreAuditChecks([check('fail'), check('warn')]), { ok: false, score: 55, status: 'drifted' });
  assert.deepEqual(scoreAuditChecks([check('fail')]), { ok: false, score: 65, status: 'drifted' }, '单条红线扣 35 分');
  assert.deepEqual(scoreAuditChecks([check('fail'), check('fail'), check('fail')]), { ok: false, score: 0, status: 'drifted' });
  // 四红线下限 clamp 到 0，不出现负分。
  assert.equal(scoreAuditChecks([check('fail'), check('fail'), check('fail'), check('fail')]).score, 0);
});
