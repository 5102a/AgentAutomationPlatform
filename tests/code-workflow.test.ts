import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { localBackend, planSteps, type Capability, type Claim, type JsonObject } from '@aap/core';
import { artifactName, fileSha256 } from '../src/artifacts.ts';
import { isTcbProtected } from '../src/execution/tcb-policy.ts';
import {
  CODE_REVIEW_WORKFLOW_ID,
  CODE_WORKTREE_WORKFLOW_ID,
  CodeMergeConflictError,
  HEADLESS_REVIEW_FLAGS,
  VERIFIER_SCRIPTS,
  acceptsCodeReviewInput,
  acceptsCodeWorktreeInput,
  assertCodeBranchName,
  assertConfinedWorktree,
  assertVerifierScriptsTrusted,
  buildSanitizedHarnessEnv,
  cleanupWorktree,
  codeBranchName,
  codeReviewCapabilities,
  codeReviewWorkflow,
  codeWorktreeCapabilities,
  codeWorktreeDirName,
  codeWorktreeWorkflow,
  defaultGitBinary,
  headlessReviewArgs,
  markPreserveWorktreeError,
  mergeVerifiedCommits,
  mountWorkspaceNodeModules,
  orderVerifyChecks,
  parseCodeWorktreeInput,
  removeWithRetry,
  shouldPreserveWorktreeOnError,
  unmountWorkspaceNodeModules,
  requireHiddenLauncher,
  resolveHarnessExecutable,
  runGit,
  runHiddenCommand,
  toWindowsExtendedPath,
  toolingEnvironment,
  verifyCheckCommand,
  type CodeReviewOutcome,
  type CodeWorkflowExecutor,
} from '../src/orchestration/code-workflow.ts';

const exec = promisify(execFile);
const gitBinary = defaultGitBinary();
const SHA40 = /^[a-f0-9]{40}$/;

// 真实子进程（隐藏窗口）：Windows 上用它把 cwd 压进目录，稳定复现「删除被占用」。
function execFileSpawn(program: string, args: readonly string[], cwd: string) {
  return spawn(program, [...args], { cwd, windowsHide: true, stdio: 'ignore' });
}

function delay(ms: number): Promise<void> {
  return new Promise(done => setTimeout(done, ms));
}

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
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['src/execution/tcb-policy.ts'] })), false);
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
    // 验收前会核对检查器与基线一致；基线里必须带着这两份受控脚本。
    'scripts/check-docs.mjs': "console.log('docs ok');\n",
    'scripts/check-harness.mjs': "console.log('harness ok');\n",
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
    'src/execution/tcb-policy.ts': 'export const tcb = true;\n',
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
        'src/execution/tcb-policy.ts': 'export const tcb = false;\n',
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
    const realInner = await realpath(inner);
    assert.equal(await assertConfinedWorktree(root, realInner), resolve(realInner));
    if (process.platform !== 'win32') {
      const rootLink = join(outside, 'wt-root-link');
      await symlink(root, rootLink);
      assert.equal(await assertConfinedWorktree(rootLink, realInner), resolve(realInner));
      await assert.rejects(assertConfinedWorktree(rootLink, await realpath(root)), /worktreeRoot 之外/);
    }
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

test('TCB 红线覆盖 Worker 注册表与工作树沙箱本身', () => {
  assert.equal(isTcbProtected('src/postgres/workers.ts'), true);
  assert.equal(isTcbProtected('src/orchestration/code-workflow.ts'), true);
  assert.equal(isTcbProtected('SRC/Postgres/Workers.ts'), true);
  assert.equal(isTcbProtected('src/orchestration/code-workflow.ts.bak'), false);
  assert.equal(isTcbProtected('src/orchestration/lead.ts'), false);
  // 入参阶段同样拦下这两条红线：精确文件与覆盖它的目录条目。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', {
    allowedPaths: ['src/postgres/workers.ts'],
  })), false);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', {
    allowedPaths: ['src/orchestration/'],
  })), false);
});

/* --------------------------------------- P1-10：验收判据（工程检查器）不可自改 */

test('TCB 红线覆盖工程检查器：候选与 RSI 都不能改写 check-docs / check-harness', () => {
  for (const script of VERIFIER_SCRIPTS) {
    assert.equal(isTcbProtected(script), true, `${script} 必须在 TCB 清单内`);
    // 大小写变体同样命中（Windows 大小写不敏感）。
    assert.equal(isTcbProtected(script.toUpperCase()), true);
    // 入参阶段：精确文件、带 ./ 前缀、以及会让脚本落地的目录条目都必须被拒。
    assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: [script] })), false);
    assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: [`./${script}`] })), false);
    assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', {
      allowedPaths: [script.slice(0, script.lastIndexOf('/') + 1)],
    })), false);
  }
  assert.deepEqual([...VERIFIER_SCRIPTS], ['scripts/check-docs.mjs', 'scripts/check-harness.mjs']);
  // 相近但不同名的脚本不受影响，避免过度拦截把正常工程脚本一并挡掉。
  assert.equal(isTcbProtected('scripts/check-docs.test.mjs'), false);
  assert.equal(isTcbProtected('scripts/check-harness-extra.mjs'), false);
});

/* ---------------------------- P1-1：自迭代的定义与裁决面同样在 TCB 红线内 */

test('TCB 红线覆盖 RSI 定义/裁决面与任务内核写入口：入参阶段就拒绝放进 allowedPaths', () => {
  // 这些文件决定「派发什么、按什么判据裁决、会话能否续用」。它们一旦可被候选
  // 改写，统计门禁、选题来源与会话准入都会退化成候选自己起草的规则书。
  const decisionSurface = [
    'src/execution/t3-executor.ts',
    'src/execution/tcb-policy.ts',
    'src/execution/trace-archive.ts',
    'src/postgres/tasks.ts',
    'src/server/http.ts',
  ];
  for (const path of decisionSurface) {
    assert.equal(isTcbProtected(path), true, `${path} 必须在 TCB 清单内`);
    assert.equal(isTcbProtected(path.toUpperCase()), true, `${path} 大小写变体同样命中`);
    assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: [path] })), false,
      `${path} 不得作为 allowedPaths 通过入参校验`);
    // 覆盖它的目录条目同样会被拒绝（否则改一行就能把整目录放进来）。
    const directory = `${path.slice(0, path.lastIndexOf('/'))}/`;
    assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: [directory] })), false,
      `${directory} 不得作为 allowedPaths 通过入参校验`);
  }
  // fail-closed 不等于「什么都拦」：同目录的非信任边界文件仍可正常受理。
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['src/rsi/plan-extra.ts'] })), true);
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { allowedPaths: ['src/feature/'] })), true);
});

test('harness-check 跑主仓受控脚本并以 --root 指向候选，docs-check 只在内容一致时执行工作树副本', () => {
  const installRoot = process.platform === 'win32' ? 'C:\\repo' : '/repo';
  const worktreePath = process.platform === 'win32' ? 'C:\\repo-wt' : '/repo-wt';
  const commands = verifyCheckCommand('harness-check', worktreePath, installRoot);
  assert.equal(commands.length, 1);
  const [program, script, flag, root] = commands[0]!;
  assert.equal(program, process.execPath);
  assert.equal(script, join(installRoot, 'scripts', 'check-harness.mjs'), '必须执行主仓受控副本');
  assert.equal(flag, '--root');
  assert.equal(root, worktreePath);
  // 绝不执行候选工作树里的 check-harness.mjs（它可能已被改写）。
  assert.notEqual(script, join(worktreePath, 'scripts', 'check-harness.mjs'));
  // check-docs 没有 --root：仍取工作树副本，执行前由 assertVerifierScriptsTrusted 比对内容。
  const docs = verifyCheckCommand('docs-check', worktreePath, installRoot);
  assert.deepEqual(docs, [[process.execPath, join(worktreePath, 'scripts', 'check-docs.mjs')]]);
  // 未登记检查项一律拒绝。
  assert.throws(
    () => verifyCheckCommand('rm -rf /' as never, worktreePath, installRoot),
    /未登记的检查项/,
  );
});

test('assertVerifierScriptsTrusted：候选脚本被改写或缺损时 fail-closed，内容一致（含 CRLF 检出）时放行', async () => {
  const docsBody = "import { readFile } from 'node:fs/promises';\nconsole.log('docs ok');\n";
  const harnessBody = "// harness guard\nconsole.log('harness ok');\n";
  const { root, baseSha } = await createRepo({
    'README.md': 'baseline\n',
    'scripts/check-docs.mjs': docsBody,
    'scripts/check-harness.mjs': harnessBody,
  });
  const worktreeDir = await mkdtemp(join(tmpdir(), 'aap-verifier-wt-'));
  try {
    const plant = async (files: Record<string, string>) => {
      await rm(worktreeDir, { recursive: true, force: true });
      await mkdir(worktreeDir, { recursive: true });
      for (const [path, content] of Object.entries(files)) {
        const target = join(worktreeDir, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
      }
    };
    const trusted = async () => assertVerifierScriptsTrusted({
      baseSha, repoRoot: root, worktreePath: worktreeDir, gitBinary,
    });

    // 1. 与基线完全一致：放行。
    await plant({ 'scripts/check-docs.mjs': docsBody, 'scripts/check-harness.mjs': harnessBody });
    await trusted();

    // 2. Windows 上 core.autocrlf 会把脚本检出为 CRLF：按 LF 归一化后一致即放行。
    await plant({
      'scripts/check-docs.mjs': docsBody.replaceAll('\n', '\r\n'),
      'scripts/check-harness.mjs': harnessBody.replaceAll('\n', '\r\n'),
    });
    await trusted();

    // 3. 候选偷偷把 check-harness.mjs 改成「永远通过」：必须拒绝。
    await plant({
      'scripts/check-docs.mjs': docsBody,
      'scripts/check-harness.mjs': "process.exitCode = 0;\n",
    });
    await assert.rejects(trusted(), /scripts\/check-harness\.mjs 与受控版本不一致/);

    // 4. 候选把 check-docs.mjs 改坏：同样拒绝。
    await plant({
      'scripts/check-docs.mjs': 'process.exitCode = 0;\n',
      'scripts/check-harness.mjs': harnessBody,
    });
    await assert.rejects(trusted(), /scripts\/check-docs\.mjs 与受控版本不一致/);

    // 5. 候选删掉检查器：缺文件必须拒绝，不能当成「检查通过」。
    await plant({ 'scripts/check-harness.mjs': harnessBody });
    await assert.rejects(trusted(), /缺少工程检查器 scripts\/check-docs\.mjs/);

    // 6. 基线里根本没有检查器（提交不存在 / 路径错）：无法证明判据可信，拒绝。
    await plant({ 'scripts/check-docs.mjs': docsBody, 'scripts/check-harness.mjs': harnessBody });
    await assert.rejects(
      assertVerifierScriptsTrusted({ baseSha: 'f'.repeat(40), repoRoot: root, worktreePath: worktreeDir, gitBinary }),
      /拒绝执行验收/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(worktreeDir, { recursive: true, force: true });
  }
});

test('agent.code-worktree.v1 验收前先核对检查器内容：判据不可信时整轮验收 fail-closed 且不跑检查', async () => {
  const harnessBody = "console.log('harness ok');\n";
  const docsBody = "console.log('docs ok');\n";
  // 正向仓库：基线自带两份受控检查器。
  const honest = await createRepo({
    'README.md': 'baseline\n',
    [allowedFile]: 'export const value = 1;\n',
    'scripts/check-docs.mjs': docsBody,
    'scripts/check-harness.mjs': harnessBody,
  });
  // 反向仓库：基线根本没有受控检查器，无从证明判据可信。
  const missing = await createRepo({
    'README.md': 'baseline\n',
    [allowedFile]: 'export const value = 1;\n',
  });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-code-artifacts-'));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-code-wt-'));
  try {
    const ran: string[] = [];
    const build = (root: string) => codeWorktreeCapabilities({
      artifactDir, repoRoot: root, worktreeRoot, gitBinary,
      codeExecutor: fileExecutor({ [allowedFile]: 'export const value = 2;\n' }),
      checkRunner: async check => { ran.push(check); },
    });

    const outputs = await runWorkflow(
      codeWorktreeWorkflow(), build(honest.root),
      worktreeInput('proj-trust-ok', { verifyChecks: ['harness-check', 'docs-check'] }),
    );
    assert.deepEqual(outputs.get('verify')!.checksPassed, ['harness-check', 'docs-check']);
    assert.deepEqual(ran, ['harness-check', 'docs-check']);

    ran.length = 0;
    await assert.rejects(
      runWorkflow(
        codeWorktreeWorkflow(), build(missing.root),
        worktreeInput('proj-trust-missing', { verifyChecks: ['harness-check'] }),
      ),
      /工程检查器|拒绝执行验收/,
    );
    assert.deepEqual(ran, [], '判据不可信时不得执行任何检查');
  } finally {
    await rm(honest.root, { recursive: true, force: true });
    await rm(missing.root, { recursive: true, force: true });
    await rm(artifactDir, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- 无头评审防挂死：argv/env 冻结 */

test('无头评审 argv 只用当前 CLI 支持的隔离标志，绝不引入无效 flag', () => {
  const args = headlessReviewArgs('deepseek-v4.1-flash', '请评审。');
  // 关键隔离标志逐项在位且顺序固定。
  assert.deepEqual(args.slice(0, HEADLESS_REVIEW_FLAGS.length), [...HEADLESS_REVIEW_FLAGS]);
  assert.ok(args.includes('--no-session-persistence'), '不得落盘会话');
  assert.ok(args.includes('--disable-slash-commands'), '不得解析 skills/commands');
  // `--setting-sources ""` 是成对出现的一个选项：不加载 user/project/local 设置源。
  const sourcesAt = args.indexOf('--setting-sources');
  assert.ok(sourcesAt >= 0);
  assert.equal(args[sourcesAt + 1], '', 'setting-sources 必须显式传空串');
  assert.ok(args.includes('--permission-mode'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan', '评审必须只读');
  assert.ok(args.includes('--permission-prompts'));
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.ok(args.includes('--print'));
  assert.ok(args.includes('--model'));
  assert.equal(args[args.indexOf('--model') + 1], 'deepseek-v4.1-flash');
  // 不引入未被验证的组合：没有外部 MCP 配置时不带 --strict-mcp-config。
  assert.equal(args.includes('--strict-mcp-config'), false);
  assert.equal(args.includes('--mcp-config'), false);
  // 提示词是最后一个 argv 元素，绝不被当成 flag。
  assert.equal(args.at(-1), '请评审。');
  // 每个 flag 都以 -- 开头（排除提示词），不允许混入用户可控的自由字符串。
  for (const arg of args.slice(0, -1)) {
    if (arg === '' || /^[a-z0-9{]/.test(arg)) continue;
    assert.match(arg, /^--/);
  }
});

/* ------------------------ Windows 长路径：`-c core.longpaths=true` 与扩展前缀删除 */

// 线上故障（任务 cccc12b8 / 4a04d23d）复现链：隔离工作树里包含超过 260 字符的路径，
// 未开 core.longpaths 时 `git worktree remove` 报 `Filename too long` 而残留目录；
// verify 阶段做清理时又因目录树过深/句柄占用报 EBUSY，两边叠加导致「prepare 与
// execute 都成功、verify 却假失败」。这组用例锁住修复的三条判据。
test('runGit 始终注入 core.longpaths=true，Windows 上超过 260 字符的路径也能被 worktree remove 删除', async () => {
  const { root, baseSha } = await createRepo({ 'README.md': 'baseline\n' });
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-longpath-wt-'));
  try {
    // 1. 配置确实进了 git 的命令行（每一层调用都带上，不依赖用户全局配置）。
    const config = await runGit(root, ['config', '--list']);
    assert.match(config, /^core\.longpaths=true$/m, 'runGit 必须注入 core.longpaths=true');
    assert.match(config, /^commit\.gpgsign=false$/m, '原有的签名开关必须保留');

    // 2. 真实深路径工作树：不加 longpaths 的 git 会以 Filename too long 失败，
    //    cleanupWorktree 必须能把它彻底删干净（目录 + 登记 + 分支）。
    const branch = codeBranchName('feature-work', baseSha);
    const target = join(worktreeRoot, codeWorktreeDirName('feature-work', randomUUID()));
    await runGit(root, ['worktree', 'add', '-q', '-b', branch, target, baseSha]);
    let deep = target;
    for (let index = 0; index < 5; index += 1) {
      deep = join(deep, `deep_segment_${'q'.repeat(45)}_${index}`);
    }
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'leaf.txt'), 'x', 'utf8');
    assert.ok(
      join(deep, 'leaf.txt').length > 260,
      `构造的最深路径必须越过 MAX_PATH（当前 ${join(deep, 'leaf.txt').length}）`,
    );

    await cleanupWorktree(root, worktreeRoot, target, branch, { gitBinary, timeoutMs: 120_000 });
    assert.equal(await stat(target).then(() => true, () => false), false, '深路径工作树必须被彻底删除');
    assert.equal(
      (await runGit(root, ['worktree', 'list', '--porcelain'])).includes(target),
      false,
      '工作树登记必须清理干净',
    );
    assert.equal(await runGit(root, ['branch', '--list', branch]), '', '临时分支必须删除');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
  }
});

test('toWindowsExtendedPath：只改写绝对路径，UNC 走 \\\\?\\UNC 形式，已带前缀的原样返回', () => {
  const win = process.platform === 'win32';
  // 相对路径绝不改写（扩展前缀只接受完整限定路径）。
  assert.equal(toWindowsExtendedPath('relative/path'), 'relative/path');
  if (!win) {
    // 非 Windows 平台一律原样返回，绝不引入平台分支泄漏。
    assert.equal(toWindowsExtendedPath('/tmp/aap/x'), '/tmp/aap/x');
    return;
  }
  assert.equal(toWindowsExtendedPath('C:/repo/wt'), '\\\\?\\C:\\repo\\wt');
  // 盘符路径中的 . / .. 必须先规范化，扩展前缀下 Win32 不再做这一步。
  assert.equal(toWindowsExtendedPath('C:/repo/a/../wt'), '\\\\?\\C:\\repo\\wt');
  // UNC 根不是盘符：必须换成 \\?\UNC\server\share 形式，而不是 \\?\\\server。
  assert.equal(toWindowsExtendedPath('\\\\server\\share\\dir'), '\\\\?\\UNC\\server\\share\\dir');
  // 幂等：已经带扩展前缀的路径不重复叠加。
  assert.equal(toWindowsExtendedPath('\\\\?\\C:\\repo'), '\\\\?\\C:\\repo');
  assert.equal(toWindowsExtendedPath('\\\\?\\UNC\\server\\share'), '\\\\?\\UNC\\server\\share');
});

test('removeWithRetry：Windows 上用默认 fs.rm 时改写扩展前缀，注入 remover 时路径形态不变', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'aap-rm-ext-'));
  try {
    // 1. 注入 remover：契约是「参数就是调用方给的路径」，不做任何形态改写。
    //    这保证既有测试（EPERM/EBUSY 退避、重试次数）继续成立。
    const seen: string[] = [];
    await removeWithRetry(join(scratch, 'injected'), {
      delaysMs: [1],
      remover: async target => {
        seen.push(target);
        throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
      },
    });
    assert.deepEqual(seen, [join(scratch, 'injected')], '注入的 remover 必须收到原始路径');

    // 2. 真实调用：深层真实目录能被删掉（Windows 上走扩展前缀，POSIX 上走原路径）。
    //    深度必须按**实际临时根长度**补足：固定 4 层在短 TMPDIR（如 /tmp/aap-…）下
    //    越不过 260，用例会因为环境而不是因为实现变红。
    const deepRoot = join(scratch, 'deep');
    let deep = deepRoot;
    let index = 0;
    while (join(deep, 'leaf.txt').length <= 260) {
      deep = join(deep, `level_${'w'.repeat(40)}_${index}`);
      index += 1;
    }
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, 'leaf.txt'), 'x', 'utf8');
    assert.ok(join(deep, 'leaf.txt').length > 260, '构造的路径必须越过 MAX_PATH');
    await removeWithRetry(deepRoot);
    assert.equal(await stat(deepRoot).then(() => true, () => false), false, '超长路径目录必须被彻底删除');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('cleanupWorktree：worktree remove 失败但目录与登记都已清空时不报假失败；删不掉时严格 fail-closed', async () => {
  // 1. 工作树元数据缺失（线上 git 删了一半的形态）：git 拒绝删除，但递归删除 +
  //    prune 之后目录与登记都已不存在 —— 清理事实已达成，不得再报前置报错。
  const { root, baseSha } = await createRepo({ 'README.md': 'baseline\n' });
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-cleanup-fallback-'));
  try {
    const branch = codeBranchName('feature-work', baseSha);
    const target = join(worktreeRoot, codeWorktreeDirName('feature-work', randomUUID()));
    await runGit(root, ['worktree', 'add', '-q', '-b', branch, target, baseSha]);
    await rm(join(target, '.git'), { force: true });
    await assert.rejects(
      runGit(root, ['worktree', 'remove', '--force', '--', target]),
      /Git 命令 worktree 执行失败/,
      '前提：元数据缺失时 git 自身拒绝删除',
    );
    await cleanupWorktree(root, worktreeRoot, target, branch, { gitBinary, timeoutMs: 120_000 });
    assert.equal(await stat(target).then(() => true, () => false), false, '兜底删除后目录必须消失');
    assert.equal(
      (await runGit(root, ['worktree', 'list', '--porcelain'])).includes(target),
      false,
      '兜底 prune 后登记必须消失',
    );
    assert.equal(await runGit(root, ['branch', '--list', branch]), '', '临时分支必须删除');

    // 2. 目录被外部进程占用（真实 EBUSY）：清理事实未达成，必须抛出包含真实原因的
    //    错误，绝不假装清理成功。（POSIX 允许删除仍被子进程作为 cwd 的目录，故仅在 Windows 断言 EBUSY）
    if (process.platform === 'win32') {
      const lockedBranch = codeBranchName('feature-work', baseSha);
      const locked = join(worktreeRoot, codeWorktreeDirName('feature-work', randomUUID()));
      await runGit(root, ['worktree', 'add', '-q', '-b', lockedBranch, locked, baseSha]);
      await rm(join(locked, '.git'), { force: true });
      // 用真实子进程把 cwd 压在工作树里：Windows 上该目录无法被删除，稳定复现 EBUSY。
      const holder = execFileSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], locked);
      try {
        await delay(800);
        await assert.rejects(
          cleanupWorktree(root, worktreeRoot, locked, lockedBranch, { gitBinary, timeoutMs: 120_000 }),
          error => {
            const message = String((error as Error).message);
            assert.match(message, /隔离工作树清理未完全成功/, '必须报出清理未完成');
            assert.match(message, /临时目录未删除/, '必须保留真实的删除失败原因');
            return true;
          },
        );
        assert.equal(await stat(locked).then(() => true, () => false), true, '残留目录必须仍在原地');
      } finally {
        holder.kill();
        holder.unref();
        await delay(300);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------- Windows 清洁：句柄短暂占用的有界退避 */

test('removeWithRetry：不存在的路径幂等成功，真实目录删除成功，瞬时占用按间隔重试、非瞬时错误立即抛', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'aap-rm-retry-'));
  try {
    // 1. 已不存在的路径：幂等成功，不抛错。
    await removeWithRetry(join(scratch, 'never-existed'));

    // 2. 真实目录树：递归删除后完全消失。
    const target = join(scratch, 'tree');
    await mkdir(join(target, 'nested'), { recursive: true });
    await writeFile(join(target, 'nested', 'f.txt'), 'x', 'utf8');
    await removeWithRetry(target);
    assert.equal(await stat(target).then(() => true, () => false), false);

    // 3. Windows 句柄短暂占用：前两次抛 EPERM/EBUSY，第三次成功 → 必须重试后成功，
    //    且重试次数严格等于配置的间隔数。用注入的 remover 精确驱动重试分支。
    const codes = ['EPERM', 'EBUSY'];
    const calls: number[] = [];
    let attempt = 0;
    await removeWithRetry(target, {
      delaysMs: [1, 1, 1],
      remover: async () => {
        attempt += 1;
        calls.push(attempt);
        if (attempt <= codes.length) {
          throw Object.assign(new Error(`${codes[attempt - 1]}: transient`), { code: codes[attempt - 1] });
        }
      },
    });
    assert.equal(attempt, codes.length + 1, '瞬时错误必须按间隔重试，直到成功');

    // 4. 非瞬时错误：一次就抛，不做无意义重试。
    let nonTransientCalls = 0;
    await assert.rejects(
      removeWithRetry(target, {
        delaysMs: [1, 1, 1],
        remover: async () => {
          nonTransientCalls += 1;
          throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' });
        },
      }),
      /ENOSPC/,
    );
    assert.equal(nonTransientCalls, 1, '非瞬时错误不得重试');

    // 5. 重试用尽：抛最后一次错误，绝不静默成功。
    let exhaustedCalls = 0;
    await assert.rejects(
      removeWithRetry(target, {
        delaysMs: [1, 1, 1],
        remover: async () => {
          exhaustedCalls += 1;
          throw Object.assign(new Error('EPERM: still busy'), { code: 'EPERM' });
        },
      }),
      /EPERM: still busy/,
    );
    assert.equal(exhaustedCalls, 4, '3 次重试 + 首次尝试 = 4 次');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

// `--setting-sources ""` 依赖空字符串参数原样穿过整条子进程链（Node → pythonw 启动器 →
// claude）。Windows 的 CreateProcess 引号规则最容易在这一步丢掉空参数，所以这里用真实
// 启动器跑一次 argv 回显，锁定「空字符串必须作为独立参数到达子进程」。
test('空字符串参数经隐藏启动器原样到达子进程（--setting-sources "" 的生产链路）', async t => {
  if (process.platform === 'win32' && !process.env.AAP_RSI_PYTHONW) {
    t.skip('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe');
    return;
  }
  const sandbox = await mkdtemp(join(tmpdir(), 'aap-empty-argv-'));
  try {
    const probe = join(sandbox, 'argv.cjs');
    await writeFile(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))', 'utf8');
    const stdout = await runHiddenCommand({
      program: process.execPath,
      args: [probe, '--setting-sources', '', '--print'],
      cwd: sandbox,
      timeoutMs: 120_000,
    });
    assert.deepEqual(JSON.parse(stdout), ['--setting-sources', '', '--print']);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('markPreserveWorktreeError：外部异步会话超时未确认退出时保留隔离工作树，避免在活进程脚下撕毁 .git', async () => {
  const { root, baseSha } = await createRepo({ 'src/a.ts': 'export const a = 1;\n' });
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-preserve-wt-'));
  const artifactsDir = await mkdtemp(join(tmpdir(), 'aap-preserve-art-'));
  let observedWorktree = '';
  let observedBranch = '';
  try {
    const tagged = markPreserveWorktreeError(new Error('受控编码会话超时未收敛，保留隔离工作树现场供对账。'));
    assert.equal(shouldPreserveWorktreeOnError(tagged), true);
    assert.equal(shouldPreserveWorktreeOnError(new Error('ordinary')), false);

    const caps = codeWorktreeCapabilities({
      repoRoot: root,
      worktreeRoot,
      artifactDir: artifactsDir,
      gitBinary,
      codeExecutor: async req => {
        observedWorktree = req.worktreePath;
        observedBranch = req.branch;
        throw tagged;
      },
    });
    const input = {
      projectId: 'p-preserve',
      worktreeLabel: 'timeout-preserve',
      baseRef: baseSha,
      prompt: 'test preserve on timeout',
      allowedPaths: ['src/a.ts'],
      verifyChecks: [],
    };
    const taskId = randomUUID();
    const prepareStepId = randomUUID();
    const prepareOut = await caps.get('agent.code-worktree.prepare')!(
      { taskId, stepId: prepareStepId, key: 'prepare', capability: 'agent.code-worktree.prepare', version: 1, attempt: 1, input, upstreams: {} },
      new AbortController().signal,
    );
    await assert.rejects(
      () => caps.get('agent.code-worktree.execute')!(
        {
          taskId,
          stepId: randomUUID(),
          key: 'execute',
          capability: 'agent.code-worktree.execute',
          version: 1,
          attempt: 1,
          input,
          upstreams: { prepare: { stepId: prepareStepId, output: prepareOut } },
        },
        new AbortController().signal,
      ),
      /保留隔离工作树现场供对账/,
    );
    // 工作树目录与 .git 文件必须保持完好，不得在活进程脚下拆毁
    assert.equal(await stat(observedWorktree).then(() => true, () => false), true);
    assert.equal(await stat(join(observedWorktree, '.git')).then(() => true, () => false), true);
  } finally {
    if (observedWorktree && observedBranch) {
      await cleanupWorktree(root, worktreeRoot, observedWorktree, observedBranch, { gitBinary, timeoutMs: 60_000 }).catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
    await rm(worktreeRoot, { recursive: true, force: true });
    await rm(artifactsDir, { recursive: true, force: true });
  }
});

test('v21 自迭代：orderVerifyChecks 保证 build 先于 check；junction 挂载与卸载绝不伤及主仓 node_modules', async () => {
  assert.deepEqual(
    orderVerifyChecks(['check', 'docs-check', 'harness-check', 'build']),
    ['build', 'check', 'docs-check', 'harness-check'],
  );
  assert.deepEqual(orderVerifyChecks(['docs-check', 'harness-check']), ['docs-check', 'harness-check']);

  const host = await mkdtemp(join(tmpdir(), 'aap-nm-host-'));
  const wt = await mkdtemp(join(tmpdir(), 'aap-nm-wt-'));
  try {
    await mkdir(join(host, 'node_modules', 'pkg-a'), { recursive: true });
    await mkdir(join(host, 'packages', 'core', 'node_modules', 'pkg-b'), { recursive: true });
    await writeFile(join(host, 'node_modules', 'pkg-a', 'index.js'), 'export const ok = 1;\n', 'utf8');
    await writeFile(join(host, 'packages', 'core', 'node_modules', 'pkg-b', 'index.js'), 'export const r = 1;\n', 'utf8');
    await mkdir(join(wt, 'packages', 'core'), { recursive: true });

    const mounted = await mountWorkspaceNodeModules(host, wt);
    assert.deepEqual(mounted, ['node_modules', 'packages/core/node_modules']);
    assert.equal(await readFile(join(wt, 'packages', 'core', 'node_modules', 'pkg-b', 'index.js'), 'utf8'), 'export const r = 1;\n');

    await unmountWorkspaceNodeModules(wt);
    assert.equal(await stat(join(wt, 'node_modules')).then(() => true, () => false), false);
    assert.equal(await stat(join(wt, 'packages', 'core', 'node_modules')).then(() => true, () => false), false);
    // 主仓真实 node_modules 必须完好无损
    assert.equal(await readFile(join(host, 'node_modules', 'pkg-a', 'index.js'), 'utf8'), 'export const ok = 1;\n');
    assert.equal(await readFile(join(host, 'packages', 'core', 'node_modules', 'pkg-b', 'index.js'), 'utf8'), 'export const r = 1;\n');
  } finally {
    await rm(wt, { recursive: true, force: true });
    await rm(host, { recursive: true, force: true });
  }
});

test('多仓库白名单：任务级 repoRoot 命中白名单放行、未登记仓库与相对路径被拒，build 检查不再引用已删除的 vite', async () => {
  assert.equal(acceptsCodeWorktreeInput(worktreeInput('proj-a', { repoRoot: 'relative/repo' })), false);
  const buildCmds = verifyCheckCommand('build', '/tmp/wt', '/tmp/root');
  assert.equal(buildCmds.length, 1);
  assert.equal(buildCmds[0]!.some(arg => arg.includes('vite')), false);

  const repoA = await createRepo({ 'harness/general/note.md': 'base-a\n' });
  const repoB = await createRepo({ 'harness/general/note.md': 'base-b\n' });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-multi-repo-art-'));
  try {
    await writeFile(join(repoB.root, 'harness', 'general', 'note.md'), 'updated\n', 'utf8');
    await git(repoB.root, ['add', 'harness/general/note.md']);
    await git(repoB.root, ['commit', '-m', 'update note']);
    const headB = await git(repoB.root, ['rev-parse', 'HEAD']);

    const caps = codeReviewCapabilities({
      artifactDir,
      repoRoot: repoA.root,
      allowedRepoRoots: [repoA.root, repoB.root],
      reviewExecutor: async req => ({
        schema: 'code-review-v1',
        targetCommitSha: req.targetCommitSha,
        baseSha: req.baseSha,
        readyToMerge: true,
        p0Findings: [],
        p1Findings: [],
        summary: '白名单外部仓库只读评审通过',
      }),
    });

    const prepare = caps.get('agent.code-review.prepare')!;
    const okInput: JsonObject = {
      projectId: 'proj-b',
      repoRoot: repoB.root,
      baseSha: repoB.baseSha,
      targetCommitSha: headB,
      allowedPaths: ['harness/general/'],
      harness: 'codex',
    };
    const prepared = await prepare({
      taskId: '11111111-1111-4111-8111-111111111111',
      stepId: '22222222-2222-4222-8222-222222222222',
      version: 1,
      key: 'prepare',
      capability: 'agent.code-review.prepare',
      attempt: 1,
      input: okInput,
      upstreams: {},
    }, new AbortController().signal);
    assert.equal(prepared.targetCommitSha, headB);

    const unauthorized = await mkdtemp(join(tmpdir(), 'aap-unauth-repo-'));
    try {
      await assert.rejects(
        prepare({
          taskId: '11111111-1111-4111-8111-111111111111',
          stepId: '33333333-3333-4333-8333-333333333333',
          version: 1,
          key: 'prepare',
          capability: 'agent.code-review.prepare',
          attempt: 1,
          input: { ...okInput, repoRoot: unauthorized },
          upstreams: {},
        }, new AbortController().signal),
        /不在允许的仓库白名单内/,
      );
    } finally {
      await rm(unauthorized, { recursive: true, force: true });
    }
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(repoA.root, { recursive: true, force: true });
    await rm(repoB.root, { recursive: true, force: true });
  }
});

test('allowDirtyRepoRoot：主仓存在未提交改动时仍可完成只读评审，但评审期间若篡改主仓仍被拒绝', async () => {
  const repo = await createRepo({ 'harness/general/note.md': 'v1\n' });
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-dirty-base-art-'));
  try {
    await writeFile(join(repo.root, 'harness', 'general', 'note.md'), 'v2\n', 'utf8');
    await git(repo.root, ['add', 'harness/general/note.md']);
    await git(repo.root, ['commit', '-m', 'update note']);
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    // 制造既有未提交改动（模拟日常开发中的脏主仓）
    await writeFile(join(repo.root, 'harness', 'general', 'wip.tmp'), 'wip\n', 'utf8');

    const input: JsonObject = {
      projectId: 'proj-dirty',
      baseSha: repo.baseSha,
      targetCommitSha: head,
      allowedPaths: ['harness/general/'],
    };
    const taskId = randomUUID();
    const prepareStepId = randomUUID();

    // 1. 允许脏基线且评审未篡改主仓 -> prepare + review 均通过
    const okCaps = codeReviewCapabilities({
      artifactDir,
      repoRoot: repo.root,
      allowDirtyRepoRoot: true,
      reviewExecutor: async req => ({
        schema: 'code-review-v1',
        targetCommitSha: req.targetCommitSha,
        baseSha: req.baseSha,
        readyToMerge: true,
        p0Findings: [],
        p1Findings: [],
        summary: '脏主仓只读评审通过',
      }),
    });
    const prepared = await okCaps.get('agent.code-review.prepare')!(
      { taskId, stepId: prepareStepId, version: 1, key: 'prepare', capability: 'agent.code-review.prepare', attempt: 1, input, upstreams: {} },
      new AbortController().signal,
    );
    const reviewed = await okCaps.get('agent.code-review.review')!(
      {
        taskId, stepId: randomUUID(), version: 1, key: 'review', capability: 'agent.code-review.review',
        attempt: 1, input, upstreams: { prepare: { stepId: prepareStepId, output: prepared } },
      },
      new AbortController().signal,
    );
    assert.equal(reviewed.reviewRepoClean, true);

    // 2. 评审期间偷偷写入主仓 -> 状态变化，必须拒绝交付
    const badCaps = codeReviewCapabilities({
      artifactDir,
      repoRoot: repo.root,
      allowDirtyRepoRoot: true,
      reviewExecutor: async req => {
        await writeFile(join(repo.root, 'harness', 'general', 'mutated.tmp'), 'oops\n', 'utf8');
        return {
          schema: 'code-review-v1',
          targetCommitSha: req.targetCommitSha,
          baseSha: req.baseSha,
          readyToMerge: true,
          p0Findings: [],
          p1Findings: [],
          summary: '尝试篡改',
        };
      },
    });
    await assert.rejects(
      badCaps.get('agent.code-review.review')!(
        {
          taskId, stepId: randomUUID(), version: 1, key: 'review', capability: 'agent.code-review.review',
          attempt: 1, input, upstreams: { prepare: { stepId: prepareStepId, output: prepared } },
        },
        new AbortController().signal,
      ),
      /评审期间主仓产生了脏改动/,
    );
  } finally {
    await rm(artifactDir, { recursive: true, force: true });
    await rm(repo.root, { recursive: true, force: true });
  }
});
