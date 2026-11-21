import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { localBackend, planSteps, type Capability, type Claim, type JsonObject } from '@aap/core';
import { artifactName, fileSha256 } from '../src/artifacts.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';
import {
  CODE_REVIEW_WORKFLOW_ID,
  CODE_WORKTREE_WORKFLOW_ID,
  CodeMergeConflictError,
  acceptsCodeReviewInput,
  acceptsCodeWorktreeInput,
  assertCodeBranchName,
  assertConfinedWorktree,
  buildSanitizedHarnessEnv,
  codeBranchName,
  codeReviewCapabilities,
  codeReviewWorkflow,
  codeWorktreeCapabilities,
  codeWorktreeDirName,
  codeWorktreeWorkflow,
  defaultGitBinary,
  mergeVerifiedCommits,
  parseCodeWorktreeInput,
  requireHiddenLauncher,
  resolveHarnessExecutable,
  runHiddenCommand,
  toolingEnvironment,
  type CodeReviewOutcome,
  type CodeWorkflowExecutor,
} from '../src/orchestration/code-workflow.ts';

const exec = promisify(execFile);
const gitBinary = process.platform === 'win32'
  ? 'C:/Program Files/Git/cmd/git.exe'
  : 'git';
const SHA40 = /^[a-f0-9]{40}$/;

// 真实临时 Git 仓库：固定主分支名、固定身份、禁用签名与钩子，保证测试可复现。
async function git(root: string, args: readonly string[]) {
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

async function createRepo(files: Record<string, string>): Promise<Repo> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aap-code-wf-')));
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.name', 'AAP Test']);
  await git(root, ['config', 'user.email', 'aap-test@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  // 关掉换行符转换，让临时仓库的字节内容与断言完全一致。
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

// 注入式编码执行器：在隔离工作树里真实改文件并提交，模拟受控 harness 的行为。
function fileExecutor(changes: Record<string, string>, options: { readonly commit?: boolean } = {}): CodeWorkflowExecutor {
  return async request => {
    for (const [path, content] of Object.entries(changes)) {
      const target = join(request.worktreePath, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
    if (options.commit !== false) {
      await git(request.worktreePath, ['add', '-A']);
      await git(request.worktreePath, ['commit', '-q', '-m', 'worker change']);
    }
  };
}

// 把一组步骤按计划顺序在真实 claim 上跑完，返回各步骤输出。
async function runWorkflow(
  workflow: { key: string; steps: readonly { key: string; capability: string; needs: readonly string[] }[] },
  capabilities: ReadonlyMap<string, Capability>,
  input: JsonObject,
) {
  const steps = planSteps(workflow.steps);
  const backend = localBackend(capabilities);
  const upstreams: Record<string, { stepId: string; output: JsonObject }> = {};
  const outputs = new Map<string, JsonObject>();
  const version = 1;
  for (const step of steps) {
    const claim: Claim = {
      taskId: randomUUID(),
      stepId: step.id,
      key: step.key,
      capability: step.capability,
      version,
      attempt: 1,
      input,
      upstreams: Object.fromEntries(step.upstreams.map(id => {
        const parent = steps.find(candidate => candidate.id === id)!;
        return [parent.key, upstreams[parent.key]!];
      })),
    };
    const output = await backend.execute(claim, AbortSignal.timeout(30_000));
    outputs.set(step.key, output);
    upstreams[step.key] = { stepId: step.id, output };
  }
  return outputs;
}

const allowedFile = 'src/feature.ts';

function worktreeInput(projectId: string, overrides: Record<string, unknown> = {}): JsonObject {
  return {
    projectId,
    worktreeLabel: 'feature-work',
    prompt: '实现一个受控的小改动。',
    allowedPaths: [allowedFile],
    ...overrides,
  } as JsonObject;
}

test('受控编码输入在边界拒绝越界路径与 TCB 触碰（fail-closed）', () => {
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a')), true);
  // 越界路径：父目录穿越、绝对路径、盘符、反斜杠。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['../escape.ts'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['/etc/passwd'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['C:/secret.txt'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['src\\feature.ts'] })), false);
  // TCB 红线：精确文件、目录前缀与不带斜杠的目录条目都必须在入参阶段被拒。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['src/rsi/policy.ts'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['migrations/'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['migrations'] })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['.claude/settings.json'] })), false);
  // 以 - 开头的 baseRef 是 git flag 注入，必须拒绝。
  assert.throws(
    () => parseCodeWorktreeInput(worktreeInput('proj-a', { baseRef: '--upload-pack=touch /tmp/pwned' })),
    /baseRef/,
  );
  // 任意命令字符串不是登记检查项。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { verifyChecks: ['rm -rf /'] })), false);
  // 非白名单模型必须被 assertHarness 拦下。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { model: 'gpt-9' })), false);
});

test('agent.code-worktree.v1 正向闭环：建隔离工作树、白名单改动、校验通过并原子交付带 SHA-256 的 JSON', async () => {
  const { root, baseSha } = await createRepo({
    'README.md': 'baseline\n',
    [allowedFile]: 'export const value = 1;\n',
  });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-code-wt-'));
  const checked: string[] = [];
  try {
    const capabilities = codeWorktreeCapabilities({
      artifactDir,
      repoRoot: root,
      worktreeRoot,
      gitBinary,
      codeExecutor: fileExecutor({ [allowedFile]: 'export const value = 2;\n' }),
      checkRunner: async check => { checked.push(check); },
      now: () => '2026-01-01T00:00:00.000Z',
    });
    const input = worktreeInput('proj-main', { verifyChecks: ['check', 'harness-check'] });
    const outputs = await runWorkflow(codeWorktreeWorkflow(), capabilities, input);

    const executed = outputs.get('execute')!;
    assert.notEqual(executed.headSha, baseSha);
    assert.deepEqual(executed.changedFiles, [allowedFile]);
    assert.equal(executed.baseSha, baseSha);
    assert.match(String(executed.worktreePath), /feature-work/);

    const verified = outputs.get('verify')!;
    assert.equal(verified.schema, 'code-worktree-delivery-v1');
    assert.deepEqual(verified.checksPassed, ['check', 'harness-check']);
    assert.deepEqual(checked, ['check', 'harness-check']);

    // 交付产物是带 SHA-256 的原子 JSON。
    const path = join(artifactDir, artifactName(String(verified.artifactId), 'json'));
    const text = await readFile(path, 'utf8');
    const delivery = JSON.parse(text) as Record<string, unknown>;
    assert.equal(delivery.schema, 'code-worktree-delivery-v1');
    assert.equal(delivery.commitSha, executed.headSha);
    assert.equal(delivery.baseSha, baseSha);
    assert.equal(delivery.verifiedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(await fileSha256(path), verified.sha256);
    assert.equal((await stat(path)).size, verified.bytes);

    // 默认 cleanupOnVerify=false：分支与工作树保留，供后续合流读取。
    assert.equal(await git(root, ['rev-parse', String(executed.branch)]), executed.headSha);
    assert.ok(await realpath(String(executed.worktreePath)).then(() => true, () => false));

    // 隔离工作树里的提交真实落在新分支上，主仓 HEAD 未被移动。
    assert.equal(await git(root, ['rev-parse', 'HEAD']), baseSha);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
  }
});

test('agent.code-worktree.v1 越界或触碰 TCB 的改动被拦截并清理隔离工作树', async () => {
  const { root } = await createRepo({
    'README.md': 'baseline\n',
    [allowedFile]: 'export const value = 1;\n',
    'src/rsi/policy.ts': 'export const tcb = true;\n',
  });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-code-wt-'));
  try {
    // 越界：改动落在白名单之外。
    const outOfScope = codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({ 'src/other.ts': 'export const other = 1;\n' }),
    });
    await assert.rejects(
      runWorkflow(codeWorktreeWorkflow(), outOfScope, worktreeInput('proj-oos')),
      /越出 allowedPaths 白名单/,
    );
    // 越界被拒后工作树与临时分支都已清理。
    const afterOos = (await git(root, ['worktree', 'list', '--porcelain']))
      .split('\n').filter(line => line.startsWith('worktree '));
    assert.equal(afterOos.length, 1);
    assert.deepEqual(await git(root, ['branch', '--list', 'aap/code/*']), '');

    // TCB：白名单本身合法，但执行器偷偷改动了受保护文件。
    const tcb = codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({
        [allowedFile]: 'export const value = 3;\n',
        'src/rsi/policy.ts': 'export const tcb = false;\n',
      }),
    });
    await assert.rejects(
      runWorkflow(codeWorktreeWorkflow(), tcb, worktreeInput('proj-tcb')),
      /TCB 红线/,
    );
    // 清理后不留工作树与临时分支。
    const entries = (await git(root, ['worktree', 'list', '--porcelain']))
      .split('\n').filter(line => line.startsWith('worktree '));
    assert.equal(entries.length, 1);
    assert.deepEqual(await git(root, ['branch', '--list', 'aap/code/*']), '');

    // 未提交改动同样被拦截，并且工作树被清理。
    const dirty = codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({ [allowedFile]: 'export const value = 4;\n' }, { commit: false }),
    });
    await assert.rejects(
      runWorkflow(codeWorktreeWorkflow(), dirty, worktreeInput('proj-dirty')),
      /工作区不干净/,
    );
    assert.deepEqual(await git(root, ['branch', '--list', 'aap/code/*']), '');

    // 验收检查失败：隔离工作树与临时分支同样被清理，不留孤儿。
    const failingCheck = codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({ [allowedFile]: 'export const value = 5;\n' }),
      checkRunner: async () => { throw new Error('检查未通过'); },
    });
    await assert.rejects(
      runWorkflow(codeWorktreeWorkflow(), failingCheck, worktreeInput('proj-failcheck', { verifyChecks: ['check'] })),
      /检查未通过/,
    );
    assert.deepEqual(await git(root, ['branch', '--list', 'aap/code/*']), '');
    assert.equal(
      (await git(root, ['worktree', 'list', '--porcelain'])).split('\n').filter(line => line.startsWith('worktree ')).length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
  }
});

function authorize(root: string): Promise<{ baseSha: string; targetSha: string }> {
  return (async () => {
    const baseSha = await git(root, ['rev-parse', 'HEAD']);
    await git(root, ['checkout', '-q', '-b', 'topic']);
    await writeFile(join(root, allowedFile), 'export const value = 42;\n', 'utf8');
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-q', '-m', 'topic change']);
    const targetSha = await git(root, ['rev-parse', 'HEAD']);
    await git(root, ['checkout', '-q', 'main']);
    return { baseSha, targetSha };
  })();
}

function reviewOutcome(baseSha: string, targetSha: string, p0: CodeReviewOutcome['p0Findings']): CodeReviewOutcome {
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

test('agent.code-review.v1 正向放行（0 个 P0 → readyToMerge: true）并交付 JSON', async () => {
  const { root } = await createRepo({ [allowedFile]: 'export const value = 1;\n' });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  try {
    const { baseSha, targetSha } = await authorize(root);
    const capabilities = codeReviewCapabilities({
      artifactDir, repoRoot: root, gitBinary,
      reviewExecutor: async request => {
        assert.match(request.diff, /value = 42/);
        assert.deepEqual(request.changedFiles, [allowedFile]);
        assert.deepEqual(request.checklist, ['正确性']);
        return reviewOutcome(request.baseSha, request.targetCommitSha, []);
      },
    });
    const input: JsonObject = {
      projectId: 'proj-review', targetCommitSha: targetSha, baseSha, allowedPaths: [allowedFile],
      checklist: ['正确性'],
    };
    assert.equal(acceptsCodeReviewInput(input), true);
    const outputs = await runWorkflow(codeReviewWorkflow(), capabilities, input);
    const verified = outputs.get('verify')!;
    assert.equal(verified.readyToMerge, true);
    assert.equal(verified.p0Count, 0);
    const path = join(artifactDir, artifactName(String(verified.artifactId), 'json'));
    const text = await readFile(path, 'utf8');
    const delivery = JSON.parse(text) as Record<string, unknown>;
    assert.equal(delivery.schema, 'code-review-delivery-v1');
    assert.equal(delivery.readyToMerge, true);
    assert.equal(await fileSha256(path), verified.sha256);
    // 只读评审不得改动主仓。
    assert.equal((await git(root, ['status', '--porcelain', '--untracked-files=all'])), '');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('agent.code-review.v1 阻断：含 P0 时 readyToMerge 必须为 false，谎报可合流被拒', async () => {
  const { root } = await createRepo({ [allowedFile]: 'export const value = 1;\n' });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  try {
    const { baseSha, targetSha } = await authorize(root);
    const input: JsonObject = {
      projectId: 'proj-review', targetCommitSha: targetSha, baseSha, allowedPaths: [allowedFile],
    };
    const blocked = codeReviewCapabilities({
      artifactDir, repoRoot: root, gitBinary,
      reviewExecutor: async request => reviewOutcome(request.baseSha, request.targetCommitSha, [
        { file: allowedFile, reason: '引入了空指针解引用。' },
      ]),
    });
    const outputs = await runWorkflow(codeReviewWorkflow(), blocked, input);
    const verified = outputs.get('verify')!;
    assert.equal(verified.readyToMerge, false);
    assert.equal(verified.p0Count, 1);

    // 评审器谎报：有 P0 却声明 readyToMerge=true，必须在 review 步骤被拒。
    const lying = codeReviewCapabilities({
      artifactDir, repoRoot: root, gitBinary,
      reviewExecutor: async request => ({
        ...reviewOutcome(request.baseSha, request.targetCommitSha, [{ file: allowedFile, reason: '阻断问题。' }]),
        readyToMerge: true,
      }),
    });
    await assert.rejects(
      runWorkflow(codeReviewWorkflow(), lying, input),
      /P0 却声明可合流/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('mergeVerifiedCommits：多提交无冲突合流成功，冲突时自动回滚保持干净树', async () => {
  const { root, baseSha } = await createRepo({
    'src/a.ts': 'export const a = 0;\n',
    'src/b.ts': 'export const b = 0;\n',
  });
  try {
    // 两个独立分支各自改不同文件，互不冲突。
    const pickFile = async (name: string, path: string, content: string) => {
      await git(root, ['checkout', '-q', '-b', name, baseSha]);
      await writeFile(join(root, path), content, 'utf8');
      await git(root, ['add', '-A']);
      await git(root, ['commit', '-q', '-m', name]);
      const sha = await git(root, ['rev-parse', 'HEAD']);
      await git(root, ['checkout', '-q', 'main']);
      return sha;
    };
    const first = await pickFile('topic-a', 'src/a.ts', 'export const a = 10;\n');
    const second = await pickFile('topic-b', 'src/b.ts', 'export const b = 20;\n');

    const result = await mergeVerifiedCommits({ repoRoot: root, commits: [first, second], expectedBaseSha: baseSha, gitBinary });
    assert.equal(result.baseSha, baseSha);
    assert.notEqual(result.headSha, baseSha);
    assert.deepEqual(result.mergedCommits, [first, second]);
    assert.equal(await git(root, ['rev-parse', 'HEAD']), result.headSha);
    assert.equal((await git(root, ['status', '--porcelain', '--untracked-files=all'])), '');
    assert.equal(await readFile(join(root, 'src/a.ts'), 'utf8'), 'export const a = 10;\n');
    assert.equal(await readFile(join(root, 'src/b.ts'), 'utf8'), 'export const b = 20;\n');

    // 冲突：两个分支改同一行，第二个必冲突。要求回滚到 expectedBaseSha 且干净。
    const base2 = await git(root, ['rev-parse', 'HEAD']);
    const conflictOne = await pickFile('conflict-a', 'src/a.ts', 'export const a = 100;\n');
    // 只保留第二个冲突提交的内容，避免两个分支的提交 SHA 恰好相同。
    const conflictTwo = await pickFile('conflict-b', 'src/a.ts', 'export const a = 200;\n');
    assert.notEqual(conflictOne, conflictTwo);
    const before = await readFile(join(root, 'src/a.ts'), 'utf8');
    let conflictSeen: CodeMergeConflictError | undefined;
    await assert.rejects(
      mergeVerifiedCommits({ repoRoot: root, commits: [conflictOne, conflictTwo], expectedBaseSha: base2, gitBinary }),
      (error: unknown) => {
        assert.ok(error instanceof CodeMergeConflictError);
        assert.equal(error.rolledBackTo, base2);
        // 冲突必须发生在两次提交中的一次，且指向真实存在的提交前缀。
        assert.match(error.conflictCommitSha, SHA40);
        conflictSeen = error;
        return true;
      },
    );
    assert.ok(conflictSeen, '冲突错误必须被抛出');
    // 第一个提交已落地、第二个冲突 → 回滚后必须正好回到 base2，工作区干净。
    assert.equal(await git(root, ['rev-parse', 'HEAD']), base2);
    assert.equal((await git(root, ['status', '--porcelain', '--untracked-files=all'])), '');
    assert.equal(await readFile(join(root, 'src/a.ts'), 'utf8'), before);
    assert.equal(await git(root, ['rev-parse', 'refs/heads/main']), base2);

    // 前置条件：HEAD 不在 expectedBaseSha 或工作区脏都必须拒绝。
    await assert.rejects(
      mergeVerifiedCommits({ repoRoot: root, commits: [conflictOne], expectedBaseSha: first, gitBinary }),
      /HEAD 不在 expectedBaseSha/,
    );
    // 脏工作区：未跟踪文件也算脏。
    await writeFile(join(root, 'scratch.txt'), 'dirty\n', 'utf8');
    try {
      await assert.rejects(
        mergeVerifiedCommits({ repoRoot: root, commits: [conflictOne], expectedBaseSha: base2, gitBinary }),
        /工作区不干净/,
      );
    } finally {
      await rm(join(root, 'scratch.txt'), { force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('工作流标识稳定且步骤顺序固定', () => {
  assert.equal(codeWorktreeWorkflow().key, CODE_WORKTREE_WORKFLOW_ID);
  assert.equal(codeWorktreeWorkflow().deliveryStep, 'verify');
  assert.deepEqual(codeWorktreeWorkflow().steps.map(step => step.key), ['prepare', 'execute', 'verify']);
  assert.equal(codeReviewWorkflow().key, CODE_REVIEW_WORKFLOW_ID);
  assert.equal(codeReviewWorkflow().deliveryStep, 'verify');
  assert.deepEqual(codeReviewWorkflow().steps.map(step => step.key), ['prepare', 'review', 'verify']);
});

/* ------------------------------------------------- 子进程启动、环境与清理边界 */

// Windows 上任何外部程序都必须经启动器隐藏入口；缺 AAP_RSI_PYTHONW 时 fail-closed，
// 绝不回退到可能弹出控制台的直接 execFile。
test('隐藏启动入口缺绝对 AAP_RSI_PYTHONW 时 fail-closed', async () => {
  assert.throws(() => requireHiddenLauncher({}), /AAP_RSI_PYTHONW/);
  assert.throws(() => requireHiddenLauncher({ AAP_RSI_PYTHONW: 'pythonw.exe' }), /AAP_RSI_PYTHONW/);
  assert.throws(
    () => requireHiddenLauncher({ AAP_RSI_PYTHONW: join(tmpdir(), 'aap-missing-pythonw.exe') }),
    /AAP_RSI_PYTHONW 指向的文件不存在/,
  );
  // 相对程序路径在任何平台都必须先被拒。
  await assert.rejects(
    runHiddenCommand({ program: 'node', args: ['-v'], cwd: tmpdir(), timeoutMs: 10_000 }),
    /绝对执行路径/,
  );
  if (process.platform === 'win32') {
    await assert.rejects(
      runHiddenCommand({
        program: process.execPath, args: ['-v'], cwd: tmpdir(), timeoutMs: 10_000, pythonw: '',
      }),
      /AAP_RSI_PYTHONW/,
    );
  }
});

// 真实子进程回执：子进程只拿到系统变量与 ANTHROPIC_* 白名单，敏感变量必须缺席。
test('编码子进程环境剥离数据库口令、平台密钥与 T3/Postgres 变量', async t => {
  if (process.platform === 'win32' && !process.env.AAP_RSI_PYTHONW) {
    t.skip('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe');
    return;
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'aap-code-env-'));
  const secretNames = [
    'AAP_DATABASE_URL', 'AAP_RSI_TOKEN', 'PGPASSWORD', 'PGHOST', 'DATABASE_URL',
    'T3CODE_TOKEN', 'GIT_DIR', 'NODE_OPTIONS',
  ] as const;
  const saved = new Map(secretNames.map(name => [name, process.env[name]]));
  try {
    for (const name of secretNames) process.env[name] = `secret-${name}`;
    const declared = buildSanitizedHarnessEnv({
      ...process.env,
      ANTHROPIC_MODEL: 'deepseek-v4.1-flash',
    });
    for (const name of secretNames) {
      assert.equal(declared[name], undefined, `${name} 不得进入 harness 子进程`);
    }
    assert.ok(declared.PATH, '系统 PATH 必须保留');
    assert.equal(declared.ANTHROPIC_MODEL, 'deepseek-v4.1-flash');
    // 白名单之外的注入一律拒绝，避免调用方借此把数据库口令透传进去。
    assert.throws(
      () => buildSanitizedHarnessEnv(process.env, { PGPASSWORD: 'leak' }),
      /ANTHROPIC_\* 白名单/,
    );

    const probePath = join(sandbox, 'probe.cjs');
    const probeLines = [
      'process.stdout.write(JSON.stringify({',
      ...secretNames.map(name => `  ${JSON.stringify(name)}: process.env.${name} ?? null,`),
      '  anthropic: process.env.ANTHROPIC_MODEL ?? null,',
      '  cwd: process.cwd(),',
      '}))',
    ];
    await writeFile(probePath, probeLines.join('\n'), 'utf8');
    const stdout = await runHiddenCommand({
      program: process.execPath,
      args: [probePath],
      cwd: sandbox,
      env: declared,
      timeoutMs: 120_000,
    });
    const probe = JSON.parse(stdout) as Record<string, unknown>;
    for (const name of secretNames) assert.equal(probe[name], null, `${name} 出现在子进程环境里`);
    assert.equal(probe.anthropic, 'deepseek-v4.1-flash');
    assert.equal(
      (await realpath(String(probe.cwd))).toLowerCase(),
      (await realpath(sandbox)).toLowerCase(),
    );
    // 工具类命令（git、构建、检查）同样剔除凭据，但保留 GIT_TERMINAL_PROMPT。
    const tooling = toolingEnvironment({ ...declared, GIT_DIR: '/tmp/leak' });
    assert.equal(tooling.GIT_DIR, undefined);
    assert.equal(tooling.GIT_TERMINAL_PROMPT, '0');
    assert.ok(tooling.PATH);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(sandbox, { recursive: true, force: true });
  }
});

// harness 程序解析：只有绝对文件可执行，.cmd 垫片必须解析到真实 .exe，绝不留裸名。
test('harness 程序解析只接受绝对路径，缺失与非转发垫片一律拒收', async () => {
  await assert.rejects(
    resolveHarnessExecutable('aap-no-such-harness-binary', { env: { PATH: '' } }),
    /AAP_CODE_HARNESS_BIN/,
  );
  await assert.rejects(
    resolveHarnessExecutable('claude', { override: './claude.exe' }),
    /AAP_CODE_HARNESS_BIN 必须是绝对路径/,
  );
  await assert.rejects(
    resolveHarnessExecutable('claude', { override: join(tmpdir(), 'aap-missing-claude-12345.exe') }),
    /可执行文件不存在/,
  );
  await assert.rejects(
    resolveHarnessExecutable('../claude', { env: { PATH: '' } }),
    /程序名非法/,
  );
  const fakeBin = await mkdtemp(join(tmpdir(), 'aap-fake-bin-'));
  try {
    const real = process.platform === 'win32'
      ? join(fakeBin, 'aap-fake-harness.exe')
      : join(fakeBin, 'aap-fake-harness');
    await writeFile(real, 'binary', 'utf8');
    if (process.platform !== 'win32') await chmod(real, 0o755);
    const resolved = await resolveHarnessExecutable('aap-fake-harness', { env: { PATH: fakeBin } });
    assert.equal(resolved.toLowerCase(), real.toLowerCase());

    if (process.platform === 'win32') {
      // .cmd 垫片：只作为转发器解析到真实 .exe；目标缺失或无法解析都必须报错。
      await rm(real, { force: true });
      const target = join(fakeBin, 'shim-target.exe');
      await writeFile(target, 'MZ', 'utf8');
      await writeFile(join(fakeBin, 'aap-shim.cmd'), '@ECHO off\r\n"%dp0%\\shim-target.exe" %*\r\n', 'utf8');
      assert.equal(
        (await resolveHarnessExecutable('aap-shim', { env: { PATH: fakeBin } })).toLowerCase(),
        target.toLowerCase(),
      );
      await rm(target, { force: true });
      await assert.rejects(resolveHarnessExecutable('aap-shim', { env: { PATH: fakeBin } }),
        /可执行文件不存在/);
      // 无法解析目标的垫片（例如直接 call 另一个命令）不允许由 cmd.exe 解释参数。
      await writeFile(join(fakeBin, 'aap-call.cmd'), '@ECHO off\r\nCALL other-thing %*\r\n', 'utf8');
      await assert.rejects(resolveHarnessExecutable('aap-call', { env: { PATH: fakeBin } }),
        /AAP_CODE_HARNESS_BIN/);
      // npm 的裸 sh 垫片不能交给 CreateProcess 执行。
      await writeFile(join(fakeBin, 'aap-bare'), '#!/bin/sh\n', 'utf8');
      await assert.rejects(resolveHarnessExecutable('aap-bare', { env: { PATH: fakeBin } }),
        /AAP_CODE_HARNESS_BIN/);
    } else {
      // POSIX：没有可执行位就不是程序，必须 fail-closed。
      await chmod(real, 0o644);
      await assert.rejects(resolveHarnessExecutable('aap-fake-harness', { env: { PATH: fakeBin } }),
        /AAP_CODE_HARNESS_BIN/);
    }
  } finally {
    await rm(fakeBin, { recursive: true, force: true });
  }
});

// Git 绝对路径：显式变量非绝对即拒，PATH 里找不到也拒，绝不回退裸名 'git'。
test('defaultGitBinary 绝不回退裸名 git', async () => {
  assert.throws(() => defaultGitBinary({ AAP_RSI_GIT: 'git' }), /必须是绝对路径/);
  assert.throws(() => defaultGitBinary({ AAP_CODE_GIT: 'relative/git.exe' }), /必须是绝对路径/);
  assert.throws(
    () => defaultGitBinary({ AAP_RSI_GIT: join(tmpdir(), 'aap-missing-git-12345.exe') }),
    /Git 可执行文件不存在/,
  );
  const emptyPath = await mkdtemp(join(tmpdir(), 'aap-empty-git-'));
  try {
    assert.throws(() => defaultGitBinary({ PATH: emptyPath }), /找不到绝对 Git/);
  } finally {
    await rm(emptyPath, { recursive: true, force: true });
  }
  // 合法绝对路径原样使用（真实文件）。
  assert.equal(defaultGitBinary({ AAP_RSI_GIT: gitBinary }), gitBinary);
});

// 清理守卫：worktreeRoot 之外、worktreeRoot 自身、非受控分支名一律拒绝。
test('cleanupWorktree 守卫拒绝越界目录与非受控分支名', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-wt-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'aap-wt-outside-'));
  try {
    const inner = join(root, codeWorktreeDirName('feature-work', randomUUID()));
    await mkdir(inner);
    assert.equal(await assertConfinedWorktree(root, inner), resolve(inner));
    await assert.rejects(assertConfinedWorktree(root, root), /worktreeRoot 之外/);
    await assert.rejects(assertConfinedWorktree(root, outside), /worktreeRoot 之外/);
    await assert.rejects(assertConfinedWorktree(root, join(root, '..', 'escape')), /worktreeRoot 之外/);
    await assert.rejects(
      assertConfinedWorktree(root, `${inner}${sep}..${sep}..${sep}escape`),
      /worktreeRoot 之外/,
    );

    const sha12 = 'a'.repeat(12);
    const good = codeBranchName('feature-work', `${sha12}${'b'.repeat(28)}`);
    assert.equal(good, `aap/code/feature-work-${sha12}`);
    assert.equal(assertCodeBranchName(good), good);
    for (const bad of [
      'main', 'aap/code', 'aap/code/', 'aap/code/label', 'aap/code/label-shortsha',
      'aap/code/label-AAAAAAAAAAAA', 'aap/code/-label-aaaaaaaaaaaa',
      'aap/other/label-aaaaaaaaaaaa', 'refs/heads/aap/code/label-aaaaaaaaaaaa',
      'aap/code/label-aaaaaaaaaaaa/../escape', 'aap/code/label-aaaaaaaaaaaa extra',
      '--force', '',
    ]) {
      assert.throws(() => assertCodeBranchName(bad), /非受控前缀的隔离分支/, bad);
    }
    // 目录名由模块生成，形如 <label>-<任务 ID 前 8 位>。
    assert.equal(codeWorktreeDirName('feature-work', 'abcdefgh-1234-5678'), 'feature-work-abcdefgh');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('cleanupOnVerify 成功后清理隔离工作树与分支，守卫不动外部目录', async () => {
  const { root, baseSha } = await createRepo({
    'README.md': 'baseline\n',
    [allowedFile]: 'export const value = 1;\n',
  });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-code-wt-'));
  const outside = await mkdtemp(join(tmpdir(), 'aap-code-outside-'));
  try {
    await writeFile(join(outside, 'keep.txt'), 'keep\n', 'utf8');
    const capabilities = codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({ [allowedFile]: 'export const value = 2;\n' }),
      checkRunner: async () => undefined,
    });
    const outputs = await runWorkflow(
      codeWorktreeWorkflow(),
      capabilities,
      worktreeInput('proj-clean', { cleanupOnVerify: true, verifyChecks: ['check'] }),
    );
    const verified = outputs.get('verify')!;
    assert.equal(verified.worktreeRemoved, true);
    // 分支与工作树都已删除，主仓仍是冻结基线且干净。
    assert.equal(await git(root, ['branch', '--list', 'aap/code/*']), '');
    const entries = (await git(root, ['worktree', 'list', '--porcelain']))
      .split('\n').filter(line => line.startsWith('worktree '));
    assert.equal(entries.length, 1);
    assert.equal(await git(root, ['rev-parse', 'HEAD']), baseSha);
    assert.equal(await git(root, ['status', '--porcelain', '--untracked-files=all']), '');
    // 守卫不会越过 worktreeRoot 动外部目录。
    await assert.rejects(assertConfinedWorktree(worktreeRoot, join(outside, 'keep.txt')), /worktreeRoot 之外/);
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('TCB 红线覆盖自动放行策略与工作树沙箱本身', () => {
  assert.equal(isTcbProtected('src/postgres/auto-policy.ts'), true);
  assert.equal(isTcbProtected('src/orchestration/code-workflow.ts'), true);
  assert.equal(isTcbProtected('SRC/Postgres/Auto-Policy.ts'), true);
  assert.equal(isTcbProtected('src/orchestration/code-workflow.ts.bak'), false);
  assert.equal(isTcbProtected('src/orchestration/lead.ts'), false);
  // 入参阶段同样拦下这两条红线：精确文件与覆盖它的目录条目。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', {
    allowedPaths: ['src/postgres/auto-policy.ts'],
  })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', {
    allowedPaths: ['src/orchestration/'],
  })), false);
});
