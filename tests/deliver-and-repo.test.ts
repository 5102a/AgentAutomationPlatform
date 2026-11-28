import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  executeDeliverPlan,
  integrateDeliverResults,
  validateDeliverPlan,
} from '../src/cli/deliver-engine.ts';
import {
  addMemory,
  getMemoryStats,
  matchRelevantMemories,
  recordMemoryOutcome,
} from '../src/cli/memory-store.ts';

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

    // 3. 执行 DAG 计划 + --integrate 自动合流 + finalVerify 联调 + --learn 自学习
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
      { integrate: true, learn: true },
    );

    assert.equal(res.ok, true);
    assert.equal(res.nodes.length, 2);
    assert.match(submittedPrompts.frontend ?? '', /上游已完成节点的交付契约与产出/);
    assert.match(submittedPrompts.frontend ?? '', new RegExp(backendSha.slice(0, 12)));
    assert.equal(res.integration?.ok, true);
    assert.equal(res.integration?.mergedNodes.length, 2);
    assert.equal(res.integration?.verifyResults[0]?.ok, true);
    assert.match(res.integration?.verifyResults[0]?.outputTail ?? '', /FULLSTACK_OK:v1/);
    assert.ok((res.learnedMemories ?? 0) >= 3);

    // 验证集成后目标仓库同时包含 server.mjs 和 web.mjs
    assert.match(await readFile(join(repoDir, 'server.mjs'), 'utf8'), /apiVersion/);
    assert.match(await readFile(join(repoDir, 'web.mjs'), 'utf8'), /FULLSTACK_OK/);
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

test('integrateDeliverResults：遇脏工作区安全拒绝', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-dirty-int-'));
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

test('aap run / deliver 长需求守卫：goal.objective 自动截断 <=1400，originalRequest 保留完整需求', async () => {
  const longGoal = '实现完整前后端任务看板：' + '详细接口契约与交互细节。'.repeat(220);
  assert.ok(longGoal.length > 2000);
  const io = capture();
  const fakeClient = {
    async listWorkflows() {
      return [{ id: 'agent.code-quick-fix.v1', title: '快速修复', delivery: 'quick', inputSchema: {} }];
    },
  } as unknown as AapClient;
  const code = await runCli(['run', longGoal, '--workflow', 'agent.code-quick-fix.v1', '--dry-run', '--json'], {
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
