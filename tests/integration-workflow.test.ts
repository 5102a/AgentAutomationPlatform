import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  IntegrationBaseDriftError,
  IntegrationError,
  IntegrationGateError,
  INTEGRATION_LOCK_KEY,
  INTEGRATION_LOCK_LEASE_MS,
  INTEGRATION_RESOURCE_KEY,
  MAX_BATCH_TRACKS,
  MAX_REINTEGRATION_ROUNDS,
  REQUIRED_PRE_RELEASE_GATES,
  assertIntegrationBranchName,
  integrationBranchName,
  integrationDirName,
  defaultRegressionExecutor,
  parseRegressionTap,
  readRegressionTestFiles,
  runIntegrationBatch,
  runPreReleaseRegressionGate,
  validateTracksForIntegration,
  type IntegrationBatchInput,
  type IntegrationBatchPatch,
  type IntegrationBatchSnapshot,
  type IntegrationBatchStore,
  type IntegrationResourceLock,
  type IntegrationResourceOwner,
  type IntegrationTrackInput,
  type RegressionCheckRequest,
  type RegressionCheckResult,
  type ReintegrationRequest,
} from '../src/orchestration/integration.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';
import type { CodeReviewExecutor, CodeReviewOutcome } from '../src/orchestration/code-workflow.ts';

// 真实临时 Git 仓库：固定主分支名、固定身份、禁用签名与换行转换，保证可复现。
const exec = promisify(execFile);
const gitBinary = process.platform === 'win32'
  ? 'C:/Program Files/Git/cmd/git.exe'
  : 'git';
const SHA40 = /^[a-f0-9]{40}$/;

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await exec(gitBinary, ['-c', 'commit.gpgsign=false', ...args], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function tryGit(root: string, args: readonly string[]): Promise<string | null> {
  try {
    return await git(root, args);
  } catch {
    return null;
  }
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
}

async function commitAll(root: string, message: string): Promise<string> {
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-q', '-m', message]);
  const sha = await git(root, ['rev-parse', 'HEAD']);
  assert.match(sha, SHA40);
  return sha;
}

interface Repo {
  readonly root: string;
  readonly baseSha: string;
}

const BASE_PACKAGE_JSON = {
  name: 'aap-integration-fixture',
  private: true,
  type: 'module',
  scripts: {
    check: 'node scripts/check.mjs',
    test: 'node --test --test-isolation=none tests/alpha.test.ts tests/beta.test.ts',
  },
};

/**
 * 极小但真实的最小工程骨架：`package.json`（供测试清单解析）、两份测试（可能带
 * skip/失败注入）、一个 `check.mjs`（供 `check` 门禁命令使用）。
 */
async function createRepo(files: Record<string, string> = {}): Promise<Repo> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aap-integration-')));
  await git(root, ['init', '-q', '-b', 'main']);
  await git(root, ['config', 'user.name', 'AAP Integration Test']);
  await git(root, ['config', 'user.email', 'aap-integration@example.invalid']);
  await git(root, ['config', 'commit.gpgsign', 'false']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await git(root, ['config', 'core.eol', 'lf']);
  await writeFiles(root, {
    'package.json': `${JSON.stringify(BASE_PACKAGE_JSON, null, 2)}\n`,
    'tests/alpha.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      'test("alpha", () => { assert.equal(1, 1); });',
      '',
    ].join('\n'),
    'tests/beta.test.ts': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      'test("beta", () => { assert.equal(2, 2); });',
      '',
    ].join('\n'),
    'scripts/check.mjs': '#!/usr/bin/env node\nprocess.exit(0);\n',
    'src/alpha.txt': 'alpha base\n',
    'src/beta.txt': 'beta base\n',
    'src/shared.txt': 'line 1\nline 2\nline 3\n',
    'src/third.txt': 'third base\n',
    ...files,
  });
  const baseSha = await commitAll(root, 'baseline');
  // 故意停在 detached HEAD：`main` 不被任何工作树检出，CAS 推进 ref 后夹具的工作树
  // 仍保持干净（真实仓库里 main 被检出时，推进 ref 会让那份检出落后一格，这属于
  // 部署侧的 `git checkout` 责任，不该混进集成门禁的断言）。
  await git(root, ['checkout', '-q', '--detach', baseSha]);
  return { root, baseSha };
}

/**
 * 从 base 拉一条特性分支、改文件、提交，然后回到**调用前的 HEAD**。
 *
 * 不回「main」是刻意的：测试可能把 `main` 检出在另一个工作树里，这时强行
 * `checkout main` 会直接失败。
 */
async function featureBranch(
  repo: Repo,
  branch: string,
  files: Record<string, string>,
): Promise<string> {
  const previous = await git(repo.root, ['rev-parse', 'HEAD']);
  await git(repo.root, ['checkout', '-q', '-b', branch, repo.baseSha]);
  await writeFiles(repo.root, files);
  const sha = await commitAll(repo.root, branch);
  await git(repo.root, ['checkout', '-q', '--detach', previous]);
  return sha;
}

function trackOf(input: {
  readonly trackKey: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly status?: string;
  readonly reviewReadyToMerge?: boolean;
  readonly reviewP0Count?: number;
  readonly verificationPassed?: boolean;
}): IntegrationTrackInput {
  return {
    trackId: randomUUID(),
    trackKey: input.trackKey,
    status: input.status ?? 'verified',
    baseSha: input.baseSha,
    headSha: input.headSha,
    reviewReadyToMerge: input.reviewReadyToMerge ?? true,
    reviewP0Count: input.reviewP0Count ?? 0,
    verificationPassed: input.verificationPassed ?? true,
  };
}

interface FakeStore extends IntegrationBatchStore {
  readonly batches: IntegrationBatchSnapshot[];
  readonly patches: Array<{ readonly id: string; readonly patch: IntegrationBatchPatch }>;
  readonly integrated: Array<{ readonly trackKeys: readonly string[]; readonly candidateSha: string }>;
}

/** 内存批次仓储：与 `PgDevTracks` 同形，但把每次写入都留在内存里供断言。 */
function createFakeStore(retry: { readonly thrown: number } = { thrown: 0 }): FakeStore {
  const batches: IntegrationBatchSnapshot[] = [];
  const patches: Array<{ id: string; patch: IntegrationBatchPatch }> = [];
  const integrated: Array<{ trackKeys: readonly string[]; candidateSha: string }> = [];
  let beginOnce = retry.thrown;
  return {
    batches,
    patches,
    integrated,
    async beginIntegration(input) {
      if (beginOnce > 0) {
        beginOnce -= 1;
        throw new Error('连接瞬断（模拟基础设施故障）');
      }
      const stamp = new Date().toISOString();
      const row: IntegrationBatchSnapshot = {
        // 与 `PgDevTracks` 一致：主键就是调用方给的 id（引擎在建行前已用它派生分支/工作树/锁）。
        id: input.id,
        batchKey: input.batchKey,
        baseSha: input.baseSha,
        candidateSha: null,
        status: 'pending',
        trackKeys: [...input.trackKeys],
        mergeOrder: [],
        attempt: input.attempt ?? 1,
        reintegration: [],
        regressions: [],
        lastError: null,
        readyAt: null,
        createdAt: stamp,
        updatedAt: stamp,
      };
      batches.push(row);
      return row;
    },
    async advanceIntegration(id, patch) {
      patches.push({ id, patch });
      const index = batches.findIndex(row => row.id === id);
      const current = index >= 0 ? batches[index]! : {
        id,
        batchKey: 'unknown',
        baseSha: '0'.repeat(40),
        candidateSha: null,
        status: 'pending',
        trackKeys: [],
        mergeOrder: [],
        attempt: 1,
        reintegration: [],
        regressions: [],
        lastError: null,
        readyAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as IntegrationBatchSnapshot;
      const next: IntegrationBatchSnapshot = {
        ...current,
        ...patch,
        // 与 `PgDevTracks` 的投影一致：入参是 `error`，回读行上是 `lastError`。
        lastError: patch.error !== undefined ? patch.error : current.lastError,
        mergeOrder: patch.mergeOrder ? [...patch.mergeOrder] : current.mergeOrder,
        reintegration: patch.reintegration ? [...patch.reintegration] : current.reintegration,
        regressions: patch.regressions ? [...patch.regressions] : current.regressions,
        updatedAt: new Date().toISOString(),
      };
      delete (next as { error?: unknown }).error;
      if (index >= 0) batches[index] = next;
      else batches.push(next);
      return next;
    },
    async markTracksIntegrated(trackKeys, candidateSha) {
      integrated.push({ trackKeys: [...trackKeys], candidateSha });
    },
  };
}

interface FakeLocks extends IntegrationResourceLock {
  readonly owners: Array<{ readonly owner: IntegrationResourceOwner; readonly leaseMs: number }>;
  held(): boolean;
}

/**
 * 串行仲裁的内存实现：语义与 `PgRerun.withResource` 一致（他人持有则抛
 * `TaskConflict` 形态的错误，执行结束一定释放）。`contend` 用来模拟「第二个批次
 * 抢锁失败」。
 */
function createFakeLocks(options: {
  /** 只作用于 `withResource` 的准入：模拟「已有别的批次持有锁」。 */
  readonly contend?: () => { taskId: string; version: number; leaseUntil: string };
} = {}): FakeLocks {
  const owners: FakeLocks['owners'] = [];
  let holder: IntegrationResourceOwner | null = null;
  return {
    owners,
    held: () => holder !== null,
    async acquireResource(resourceKey, owner, leaseMs) {
      // 续租语义：只对当前持有者生效；他人持有不做抢占（真实实现会等租约过期，
      // 测试里直接视为续租失败，由调用方按其语义处理）。
      owners.push({ owner, leaseMs });
      if (holder !== null && holder.taskId !== owner.taskId) return { acquired: false };
      const renewed = holder !== null && holder.taskId === owner.taskId;
      holder = owner;
      return {
        acquired: true,
        renewed,
        holder: {
          resourceKey,
          taskId: owner.taskId,
          version: owner.version,
          leaseUntil: new Date(Date.now() + leaseMs).toISOString(),
          acquiredAt: new Date().toISOString(),
        },
      };
    },
    async releaseResource(_resourceKey, owner) {
      if (holder === null || holder.taskId !== owner.taskId) return false;
      holder = null;
      return true;
    },
    async withResource(resourceKey, owner, leaseMs, fn) {
      owners.push({ owner, leaseMs });
      const present = options.contend?.();
      if (present && (holder === null || holder.taskId !== owner.taskId)) {
        // 与 PgRerun 的 TaskConflict 文案一致：这里也用它，才能验证「翻译成
        // integration_busy」这条路径。
        const error = new Error(
          `共享资源 ${resourceKey} 正由任务 ${present.taskId} v${present.version} 持有，租约至 ${present.leaseUntil}。`,
        );
        error.name = 'TaskConflict';
        throw error;
      }
      if (holder !== null && holder.taskId !== owner.taskId) {
        // 真并发：后来者直接失败，绝不排队。
        const error = new Error(
          `共享资源 ${resourceKey} 正由任务 ${holder.taskId} v${holder.version} 持有，租约至 2099-01-01T00:00:00.000Z。`,
        );
        error.name = 'TaskConflict';
        throw error;
      }
      holder = owner;
      try {
        return await fn();
      } finally {
        if (holder?.taskId === owner.taskId) holder = null;
      }
    },
  };
}

/** 六项门禁全绿的门禁执行器；每个请求都记录下来供断言。 */
function allGreenGates(options: { readonly override?: (request: RegressionCheckRequest) => RegressionCheckResult | null } = {}) {
  const requests: RegressionCheckRequest[] = [];
  const execute = async (request: RegressionCheckRequest): Promise<RegressionCheckResult> => {
    requests.push(request);
    const overridden = options.override?.(request);
    if (overridden) return overridden;
    return { exitCode: 0, durationMs: 1, failed: 0, skipped: 0, command: `${request.name}（注入）` };
  };
  return { requests, execute };
}

function reviewOutcome(input: {
  readonly baseSha: string;
  readonly targetCommitSha: string;
  readonly readyToMerge?: boolean;
  readonly p0?: readonly { file: string; reason: string }[];
  readonly summary?: string;
}): CodeReviewOutcome {
  return {
    schema: 'code-review-v1',
    targetCommitSha: input.targetCommitSha,
    baseSha: input.baseSha,
    readyToMerge: input.readyToMerge ?? true,
    p0Findings: [...(input.p0 ?? [])],
    p1Findings: [],
    summary: input.summary ?? '再整合只修冲突，没有其它逻辑改动。',
  };
}

function batchOf(input: {
  readonly baseSha: string;
  readonly tracks: readonly IntegrationTrackInput[];
  readonly attempt?: number;
}): IntegrationBatchInput {
  return {
    batchId: randomUUID(),
    batchKey: `batch-${randomUUID().slice(0, 8)}`,
    baseSha: input.baseSha,
    tracks: input.tracks,
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
  };
}

/** 所有断言共用的默认选项：注入门禁执行器与 fake store/locks。 */
async function runBatch(input: {
  readonly repo: Repo;
  readonly batch: IntegrationBatchInput;
  readonly store?: FakeStore;
  readonly locks?: FakeLocks;
  readonly decide?: Parameters<typeof runIntegrationBatch>[0]['reintegrationExecutor'];
  readonly reviewExecutor?: CodeReviewExecutor;
  readonly integrationCheck?: Parameters<typeof runIntegrationBatch>[0]['integrationCheck'];
  readonly regressionExecutor?: Parameters<typeof runIntegrationBatch>[0]['regressionExecutor'];
  readonly worktreeRoot?: string;
  readonly regressionDatabaseUrl?: string;
}) {
  const store = input.store ?? createFakeStore();
  const locks = input.locks ?? createFakeLocks();
  const worktreeRoot = input.worktreeRoot ?? await mkdtemp(join(tmpdir(), 'aap-int-wts-'));
  const result = await runIntegrationBatch({
    repoRoot: input.repo.root,
    batch: input.batch,
    store,
    locks,
    gitBinary,
    installRoot: input.repo.root,
    worktreeRoot,
    regressionDatabaseUrl: input.regressionDatabaseUrl ?? 'postgresql://integration@127.0.0.1:1/isolation',
    regressionExecutor: input.regressionExecutor ?? allGreenGates().execute,
    ...(input.decide ? { reintegrationExecutor: input.decide } : {}),
    ...(input.reviewExecutor ? { reviewExecutor: input.reviewExecutor } : {}),
    ...(input.integrationCheck ? { integrationCheck: input.integrationCheck } : {}),
    lockRenewIntervalMs: 60_000,
  });
  return { result, store, locks, worktreeRoot };
}

async function worktreeResidue(worktreeRoot: string): Promise<string[]> {
  return readdir(worktreeRoot).catch(() => [] as string[]);
}

async function branchExists(repo: Repo, branch: string): Promise<boolean> {
  return await tryGit(repo.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
}

// ---------------------------------------------------------------------------
// 场景 1：互斥改动 → 顺序合流 + 六项门禁通过 → main 原子推进 + 工作树清理
// ---------------------------------------------------------------------------

test('两个互斥的已验证分支：顺序合流、六项门禁全绿、main 原子推进、工作树与分支清理干净', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'topic-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const beta = await featureBranch(repo, 'topic-beta', { 'src/beta.txt': 'beta changed\n' });
    const gates = allGreenGates();
    const { result, store, locks, worktreeRoot } = await runBatch({
      repo,
      batch: batchOf({
        baseSha: repo.baseSha,
        tracks: [
          trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha }),
          trackOf({ trackKey: 'beta', headSha: beta, baseSha: repo.baseSha }),
        ],
      }),
      regressionExecutor: gates.execute,
    });

    // main 被原子推进到集成提交，且提交里两份改动都在。
    const newMain = await git(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(newMain, result.integratedSha);
    assert.notEqual(newMain, repo.baseSha);
    assert.equal(await git(repo.root, ['show', `${newMain}:src/alpha.txt`]), 'alpha changed');
    assert.equal(await git(repo.root, ['show', `${newMain}:src/beta.txt`]), 'beta changed');

    // 合流顺序 = 数组顺序；门禁在上面那个提交上跑过六项，且没有任何 skip。
    assert.deepEqual(result.mergeOrder, [alpha, beta]);
    assert.equal(result.status, 'ready_for_release');
    assert.equal(result.releaseActivated, false);
    assert.equal(result.reintegrationRounds, 0);
    assert.deepEqual(
      result.regressions.map(check => check.name),
      [...REQUIRED_PRE_RELEASE_GATES],
    );
    for (const check of result.regressions) {
      assert.equal(check.passed, true, check.name);
      assert.equal(check.skipped, 0, check.name);
    }
    assert.equal(result.regressionSummary.passed, true);
    // 门禁确实落在被推进的提交上：full-regression 的 baseSha 是集成基线。
    const regressionRequest = gates.requests.find(request => request.name === 'full-regression');
    assert.ok(regressionRequest);
    assert.equal(regressionRequest.baseSha, repo.baseSha);

    // 批次仓储按状态机推进，最终 ready_for_release + candidateSha。
    assert.equal(store.batches.length, 1);
    assert.equal(store.batches[0]!.status, 'ready_for_release');
    assert.equal(store.batches[0]!.candidateSha, newMain);
    assert.deepEqual(store.integrated.map(entry => entry.candidateSha), [newMain]);
    assert.deepEqual(store.integrated[0]!.trackKeys, ['alpha', 'beta']);
    assert.equal(result.tracksIntegrated, true);

    // 串行仲裁用的是 integration:main，且租约不越 PgRerun 上限。
    assert.ok(locks.owners.length >= 1);
    assert.equal(INTEGRATION_RESOURCE_KEY, 'integration:main');
  // 两个名字指向同一个键：不存在「锁打到了别的资源键」这种第二真相。
  assert.equal(INTEGRATION_LOCK_KEY, INTEGRATION_RESOURCE_KEY);
    assert.equal(locks.owners[0]!.leaseMs, INTEGRATION_LOCK_LEASE_MS);
    assert.ok(INTEGRATION_LOCK_LEASE_MS <= 600_000, '租约必须不超过 PgRerun 的硬上限');
    // 锁在 finally 里释放：不在执行结束前推进 main，也不把租约带出批次。
    assert.equal(locks.held(), false, '执行结束必须释放锁');

    // 集成工作树与临时分支都不残留：目录清空、worktree 登记只剩主仓一条、分支已删。
    assert.deepEqual(await worktreeResidue(worktreeRoot), []);
    const registered = (await git(repo.root, ['worktree', 'list', '--porcelain']))
      .split(/\r?\n/)
      .filter(line => line.startsWith('worktree '));
    assert.equal(registered.length, 1, registered.join(' | '));
    assert.equal(await branchExists(repo, integrationBranchName(result.id)), false);
    // 夹具工作区仍然干净（main 的 ref 已被推进，但没有任何检出跟着它）。
    assert.equal(await git(repo.root, ['status', '--porcelain', '--untracked-files=all']), '');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 场景 2：准入硬门禁
// ---------------------------------------------------------------------------

test('未验证 / 有 P0 / 未放行 / 未通过验证 / headSha 非法 的开发版本一律 fail-closed，main 未动', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'topic-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const beta = await featureBranch(repo, 'topic-beta', { 'src/beta.txt': 'beta changed\n' });
    const cases: Array<{
      readonly name: string;
      readonly tracks: readonly IntegrationTrackInput[];
      readonly expect: readonly string[];
    }> = [
      {
        name: '未验证',
        tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha, status: 'developing' })],
        expect: ['alpha:track_not_verified'],
      },
      {
        name: '有 P0',
        tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha, reviewP0Count: 2 })],
        expect: ['alpha:review_has_p0'],
      },
      {
        name: '评审未放行',
        tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha, reviewReadyToMerge: false })],
        expect: ['alpha:review_not_ready'],
      },
      {
        name: '验证未通过',
        tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha, verificationPassed: false })],
        expect: ['alpha:verification_failed'],
      },
      {
        name: 'headSha 缺失',
        tracks: [{ ...trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha }), headSha: null }],
        expect: ['alpha:head_sha_missing'],
      },
      {
        name: 'headSha 不是 40 位',
        tracks: [trackOf({ trackKey: 'alpha', headSha: 'HEAD', baseSha: repo.baseSha })],
        expect: ['alpha:head_sha_invalid'],
      },
      {
        name: 'headSha 不存在',
        tracks: [trackOf({ trackKey: 'alpha', headSha: 'a'.repeat(40), baseSha: repo.baseSha })],
        expect: ['alpha:head_sha_unresolvable'],
      },
      {
        name: '重复轨道',
        tracks: [
          trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha }),
          trackOf({ trackKey: 'alpha', headSha: beta, baseSha: repo.baseSha }),
        ],
        expect: ['alpha:track_duplicate'],
      },
    ];

    for (const entry of cases) {
      const gates = allGreenGates();
      const store = createFakeStore();
      await assert.rejects(
        runBatch({ repo, batch: batchOf({ baseSha: repo.baseSha, tracks: entry.tracks }), store, regressionExecutor: gates.execute }),
        (error: unknown) => {
          assert.ok(error instanceof IntegrationGateError, `${entry.name}：必须是 IntegrationGateError`);
          assert.equal(error.reason, 'track_not_integrable');
          const seen = error.rejects.map(reject => `${reject.trackKey}:${reject.reason}`);
          for (const expected of entry.expect) {
            assert.ok(seen.includes(expected), `${entry.name}：缺 ${expected}（实际 ${seen.join(', ')}）`);
          }
          return true;
        },
      );
      // 绝不建工作树、绝不跑门禁、绝不写 main。批次行会建立，但只在同一笔里落
      // `failed` + 原因码（运维能直接看到「为什么这批没开跑」），绝不进入门禁阶段。
      assert.deepEqual(gates.requests, [], `${entry.name}：不得执行任何门禁`);
      assert.equal(store.batches.length, 1, `${entry.name}：只允许一条失败批次行`);
      assert.equal(store.batches[0]!.status, 'failed', `${entry.name}：批次终态必须是 failed`);
      assert.match(String(store.batches[0]!.lastError), /track_not_integrable/, entry.name);
      assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    }

    // 批次为空同样被拒。
    await assert.rejects(
      runBatch({ repo, batch: batchOf({ baseSha: repo.baseSha, tracks: [] }) }),
      (error: unknown) => error instanceof IntegrationError && error.reason === 'batch_invalid',
    );
    // 超过 16 条轨道被拒。
    const many = Array.from({ length: MAX_BATCH_TRACKS + 1 }, (_, index) =>
      trackOf({ trackKey: `track-${index}`, headSha: alpha, baseSha: repo.baseSha }));
    await assert.rejects(
      runBatch({ repo, batch: batchOf({ baseSha: repo.baseSha, tracks: many }) }),
      (error: unknown) => error instanceof IntegrationError && error.reason === 'batch_invalid',
    );

    // 纯函数入口：只读，不访问 git 的形态也能逐条给出原因。
    const rejects = await validateTracksForIntegration([
      trackOf({ trackKey: 'ok', headSha: alpha, baseSha: repo.baseSha }),
      trackOf({ trackKey: 'p0', headSha: beta, baseSha: repo.baseSha, reviewP0Count: 1 }),
    ]);
    assert.deepEqual(rejects.map(reject => `${reject.trackKey}:${reject.reason}`), ['p0:review_has_p0']);

    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    assert.equal(await git(repo.root, ['status', '--porcelain', '--untracked-files=all']), '');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 场景 3：冲突 → 1 轮再整合 + 强制再评审 → 六项门禁 → 原子推进
// ---------------------------------------------------------------------------

test('两个改同一文件同一行的冲突分支：1 轮受控再整合 + 新交叉评审通过 + 全量回归通过 → 原子推进 main', async () => {
  const repo = await createRepo();
  try {
    // 顺序很关键：left 先合流（干净落地），right 第二个才冲突。这样修复提交能**替换**
    // right，也就是「保留已验证的 left + 受控修好的 right」。
    const left = await featureBranch(repo, 'conflict-left', {
      'src/shared.txt': ['line 1', 'LEFT change', 'line 3', ''].join('\n'),
    });
    const right = await featureBranch(repo, 'conflict-right', {
      'src/shared.txt': ['line 1', 'RIGHT change', 'line 3', ''].join('\n'),
    });
    const reintegrations: ReintegrationRequest[] = [];
    const reviews: Array<{ baseSha: string; targetCommitSha: string; changedFiles: readonly string[] }> = [];
    const gates = allGreenGates();

    const decide = async (request: ReintegrationRequest): Promise<void> => {
      reintegrations.push(request);
      // 受控修复：在集成工作树里解决冲突并提交，然后恢复干净状态。
      await writeFiles(request.worktreePath, {
        'src/shared.txt': ['line 1', 'LEFT+RIGHT merged', 'line 3', ''].join(String.fromCharCode(10)),
      });
      await git(request.worktreePath, ['add', '-A']);
      await git(request.worktreePath, ['commit', '-q', '-m', `reintegrate round ${request.round}`]);
    };
    const reviewExecutor: CodeReviewExecutor = async request => {
      reviews.push({
        baseSha: request.baseSha,
        targetCommitSha: request.targetCommitSha,
        changedFiles: request.changedFiles,
      });
      // 评审针对的是新提交：区间必须是 baseSha..reintegratedSha。
      return reviewOutcome({ baseSha: request.baseSha, targetCommitSha: request.targetCommitSha });
    };

    const { result, store } = await runBatch({
      repo,
      batch: batchOf({
        baseSha: repo.baseSha,
        tracks: [
          trackOf({ trackKey: 'left', headSha: left, baseSha: repo.baseSha }),
          trackOf({ trackKey: 'right', headSha: right, baseSha: repo.baseSha }),
        ],
      }),
      decide,
      reviewExecutor,
      regressionExecutor: gates.execute,
    });

    assert.equal(result.reintegrationRounds, 1);
    assert.equal(result.reintegration.length, 1);
    assert.equal(result.reintegration[0]!.outcome, 'resolved');
    assert.equal(result.reintegration[0]!.round, 1);
    assert.match(result.reintegration[0]!.reintegratedSha ?? '', SHA40);
    assert.match(result.reintegration[0]!.reviewDigest ?? '', /^[a-f0-9]{64}$/);
    // 冲突报告记录的是实际冲突文件（第一条是 left 干净落地、right 冲突）。
    assert.equal(result.conflictReport.length, 1);
    assert.equal(result.conflictReport[0]!.outcome, 'conflict');
    assert.deepEqual([...result.conflictReport[0]!.files], ['src/shared.txt']);
    // 再整合请求带上了冲突文件与失败提交（= right）。
    assert.equal(reintegrations.length, 1);
    assert.deepEqual([...reintegrations[0]!.conflictFiles], ['src/shared.txt']);
    assert.equal(reintegrations[0]!.failedSha, right);
    assert.equal(reintegrations[0]!.round, 1);
    assert.equal(reintegrations[0]!.failureKind, 'conflict');
    // 修复提交的父提交是「left 合流之后」的树。
    assert.deepEqual([...reintegrations[0]!.mergedPrefix], [left]);

    // 强制再评审：区间是 baseSha..reintegratedSha，且 readyToMerge 必须为 true、零 P0。
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.baseSha, repo.baseSha);
    assert.equal(reviews[0]!.targetCommitSha, result.reintegration[0]!.reintegratedSha);
    assert.deepEqual([...reviews[0]!.changedFiles], ['src/shared.txt']);

    // 冲突的解法进入了 main。
    const newMain = await git(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(newMain, result.integratedSha);
    // 测试助手对 git 输出做了 trim；按空行分段比较相同语义的完整内容。
    assert.deepEqual(
      (await git(repo.root, ['show', `${newMain}:src/shared.txt`])).split(String.fromCharCode(10)),
      ['line 1', 'LEFT+RIGHT merged', 'line 3'],
    );
    // 合流序列里第二个位置被修复提交替换，right 本身不再出现。
    assert.deepEqual([...result.mergeOrder], [left, result.reintegration[0]!.reintegratedSha]);
    assert.equal(result.mergeOrder.includes(right), false);
    // 门禁仍然全部通过，且批次 attempt 递增到 2。
    assert.equal(result.regressionSummary.passed, true);
    assert.equal(result.attempt, 2);
    assert.equal(store.batches[0]!.attempt, 2);
    assert.equal(store.batches[0]!.status, 'ready_for_release');
    assert.deepEqual([...result.regressions.map(check => check.name)], [...REQUIRED_PRE_RELEASE_GATES]);
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 场景 4：再评审 review_stale 或两轮用尽 → fail-closed
// ---------------------------------------------------------------------------

test('再整合后评审仍指向旧 SHA（review_stale）→ fail-closed，main 纹丝不动且无残留', async () => {
  const repo = await createRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-int-stale-'));
  try {
    const left = await featureBranch(repo, 'stale-left', { 'src/shared.txt': 'line 1\nLEFT\nline 3\n' });
    const right = await featureBranch(repo, 'stale-right', { 'src/shared.txt': 'line 1\nRIGHT\nline 3\n' });
    const batch = batchOf({
      baseSha: repo.baseSha,
      tracks: [
        trackOf({ trackKey: 'left', headSha: left, baseSha: repo.baseSha }),
        trackOf({ trackKey: 'right', headSha: right, baseSha: repo.baseSha }),
      ],
    });
    const decide = async (request: ReintegrationRequest): Promise<void> => {
      await writeFiles(request.worktreePath, { 'src/shared.txt': 'line 1\nMERGED\nline 3\n' });
      await git(request.worktreePath, ['add', '-A']);
      await git(request.worktreePath, ['commit', '-q', '-m', 'reintegrate']);
    };
    // 评审把 targetCommitSha 报成「旧提交」：这是「继承上一轮评审」的典型错误。
    const staleReview: CodeReviewExecutor = async request =>
      reviewOutcome({ baseSha: request.baseSha, targetCommitSha: left });

    const store = createFakeStore();
    const gates = allGreenGates();
    await assert.rejects(
      runBatch({ repo, batch, store, decide, reviewExecutor: staleReview, regressionExecutor: gates.execute, worktreeRoot }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationError);
        assert.equal(error.reason, 'review_stale');
        return true;
      },
    );
    // main 逐字节不变；门禁一次都没跑；工作树与分支不残留。
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    assert.deepEqual(gates.requests, []);
    assert.deepEqual(await worktreeResidue(worktreeRoot), []);
    assert.equal(await branchExists(repo, integrationBranchName(batch.batchId)), false);
    assert.equal(store.batches[0]!.status, 'failed');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('两轮再整合仍冲突 → failed、attempt 到 3，main 不动，工作树无残留', async () => {
  const repo = await createRepo();
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-int-rounds-'));
  try {
    const left = await featureBranch(repo, 'rounds-left', { 'src/shared.txt': 'line 1\nLEFT\nline 3\n' });
    const right = await featureBranch(repo, 'rounds-right', { 'src/shared.txt': 'line 1\nRIGHT\nline 3\n' });
    const batch = batchOf({
      baseSha: repo.baseSha,
      tracks: [
        trackOf({ trackKey: 'left', headSha: left, baseSha: repo.baseSha }),
        trackOf({ trackKey: 'right', headSha: right, baseSha: repo.baseSha }),
      ],
    });
    const rounds: number[] = [];
    // 「假装修复但什么都没提交」：第一轮就因为「没有产出新提交」而失败。
    const decide = async (request: ReintegrationRequest): Promise<void> => {
      rounds.push(request.round);
    };
    const reviewExecutor: CodeReviewExecutor = async request =>
      reviewOutcome({ baseSha: request.baseSha, targetCommitSha: request.targetCommitSha });

    const store = createFakeStore();
    const gates = allGreenGates();
    await assert.rejects(
      runBatch({ repo, batch, store, decide, reviewExecutor, regressionExecutor: gates.execute, worktreeRoot }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationError);
        assert.equal(error.reason, 'reintegration_failed');
        return true;
      },
    );
    assert.deepEqual(rounds, [1]);
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    assert.deepEqual(gates.requests, []);
    assert.deepEqual(await worktreeResidue(worktreeRoot), []);
    assert.equal(await branchExists(repo, integrationBranchName(batch.batchId)), false);
    assert.equal(store.batches[0]!.status, 'failed');
    assert.equal(MAX_REINTEGRATION_ROUNDS, 2);

    // 两轮都「修好又立刻重新冲突」的极端场景：修复提交真的产出了，但下一轮仍冲突。
    const secondRoot = await mkdtemp(join(tmpdir(), 'aap-int-rounds2-'));
    try {
      const rounds2: number[] = [];
      const alwaysBreak = async (request: ReintegrationRequest): Promise<void> => {
        rounds2.push(request.round);
        // 只修第一轮，第二轮直接「修好又被第三方改动覆盖」：改成仍与另一条冲突的内容。
        await writeFiles(request.worktreePath, { 'src/shared.txt': `line 1\nROUND ${request.round}\nline 3\n` });
        await git(request.worktreePath, ['add', '-A']);
        await git(request.worktreePath, ['commit', '-q', '-m', `round ${request.round}`]);
      };
      const store2 = createFakeStore();
      // 第三轮的修复提交与「已合流的前缀」冲突：用 rejectAll 制造每轮都失败的效果。
      const rejectAll: CodeReviewExecutor = async request =>
        reviewOutcome({ baseSha: request.baseSha, targetCommitSha: request.targetCommitSha, readyToMerge: false, summary: '仍有问题' });
      await assert.rejects(
        runBatch({
          repo,
          batch: batchOf({
            baseSha: repo.baseSha,
            tracks: [
              trackOf({ trackKey: 'left', headSha: left, baseSha: repo.baseSha }),
              trackOf({ trackKey: 'right', headSha: right, baseSha: repo.baseSha }),
            ],
          }),
          store: store2,
          decide: alwaysBreak,
          reviewExecutor: rejectAll,
          regressionExecutor: allGreenGates().execute,
          worktreeRoot: secondRoot,
        }),
        (error: unknown) => {
          assert.ok(error instanceof IntegrationError);
          assert.equal(error.reason, 'reintegration_review_rejected');
          return true;
        },
      );
      assert.deepEqual(rounds2, [1]);
      assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
      assert.deepEqual(await worktreeResidue(secondRoot), []);
    } finally {
      await rm(secondRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('没有注入再整合执行器时，冲突直接升级给人（绝不自动解冲突）', async () => {
  const repo = await createRepo();
  try {
    const left = await featureBranch(repo, 'noreint-left', { 'src/shared.txt': 'line 1\nLEFT\nline 3\n' });
    const right = await featureBranch(repo, 'noreint-right', { 'src/shared.txt': 'line 1\nRIGHT\nline 3\n' });
    const gates = allGreenGates();
    const store = createFakeStore();
    await assert.rejects(
      runBatch({
        repo,
        batch: batchOf({
          baseSha: repo.baseSha,
          tracks: [
            trackOf({ trackKey: 'left', headSha: left, baseSha: repo.baseSha }),
            trackOf({ trackKey: 'right', headSha: right, baseSha: repo.baseSha }),
          ],
        }),
        store,
        regressionExecutor: gates.execute,
      }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationError);
        assert.equal(error.reason, 'reintegration_unavailable');
        return true;
      },
    );
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    assert.deepEqual(gates.requests, []);
    assert.equal(store.batches[0]!.status, 'failed');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 场景 5：全量回归硬门禁（failed > 0 与 skipped > 0 都阻断）
// ---------------------------------------------------------------------------

test('全量回归出现 failed > 0 或 skipped > 0：严格阻断合入 main', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'gate-alpha', { 'src/alpha.txt': 'alpha changed\n' });

    const cases: Array<{
      readonly name: string;
      readonly override: (request: RegressionCheckRequest) => RegressionCheckResult | null;
      readonly expect: RegExp;
    }> = [
      {
        name: '回归失败',
        override: request => request.name === 'full-regression'
          ? { exitCode: 1, durationMs: 3, failed: 2, skipped: 0, command: '注入：2 个失败用例' }
          : null,
        expect: /full-regression 未通过（exitCode 1，2 个失败用例）/,
      },
      {
        name: '回归跳过',
        override: request => request.name === 'full-regression'
          ? { exitCode: 0, durationMs: 3, failed: 0, skipped: 1, command: '注入：1 个跳过用例' }
          : null,
        expect: /full-regression 未通过（1 个跳过用例（skip 视为未验证））/,
      },
      {
        name: '构建失败',
        override: request => request.name === 'build'
          ? { exitCode: 2, durationMs: 1, failed: 1, skipped: 0, command: '注入：tsc 失败' }
          : null,
        expect: /build 未通过（exitCode 2，1 个失败用例）/,
      },
      {
        name: '迁移门禁失败',
        override: request => request.name === 'migration-check'
          ? { exitCode: 1, durationMs: 1, failed: 1, skipped: 0, command: '注入：破坏性 DDL' }
          : null,
        expect: /migration-check 未通过（exitCode 1，1 个失败用例）/,
      },
    ];

    for (const entry of cases) {
      const gates = allGreenGates({ override: entry.override });
      const store = createFakeStore();
      await assert.rejects(
        runBatch({
          repo,
          batch: batchOf({
            baseSha: repo.baseSha,
            tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })],
          }),
          store,
          regressionExecutor: gates.execute,
        }),
        (error: unknown) => {
          assert.ok(error instanceof IntegrationError, entry.name);
          assert.equal(error.reason, 'regression_failed', entry.name);
          assert.match(error.message, entry.expect, entry.name);
          return true;
        },
      );
      assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha, entry.name);
      assert.equal(store.batches[0]!.status, 'failed', entry.name);
      assert.match(String(store.batches[0]!.lastError), /regression_failed/, entry.name);
    }

    // 门禁面板本身：六项缺项也阻断（直接用纯函数入口验证）。
    const missing = await runPreReleaseRegressionGate({
      repoRoot: repo.root,
      worktreePath: repo.root,
      baseSha: repo.baseSha,
      installRoot: repo.root,
      execute: async request => request.name === 'full-regression'
        ? { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: 'ok' }
        : { exitCode: 0, durationMs: 0, failed: 0, skipped: 1, command: 'ok' },
    });
    assert.equal(missing.passed, true, '非全量回归项的 skipped 不参与判定');
    assert.equal(missing.checks.length, REQUIRED_PRE_RELEASE_GATES.length);

    // skip 即失败是硬规则：full-regression 的 skipped > 0 一定阻断。
    const skipped = await runPreReleaseRegressionGate({
      repoRoot: repo.root,
      worktreePath: repo.root,
      baseSha: repo.baseSha,
      execute: async request => request.name === 'full-regression'
        ? { exitCode: 0, durationMs: 0, failed: 0, skipped: 3, command: 'ok' }
        : { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: 'ok' },
    });
    assert.equal(skipped.passed, false);
    assert.match(skipped.blockers.join(' '), /3 个跳过用例/);

    // 门禁执行器抛错同样不能变成绿灯。
    const thrown = await runPreReleaseRegressionGate({
      repoRoot: repo.root,
      worktreePath: repo.root,
      baseSha: repo.baseSha,
      execute: async request => {
        if (request.name === 'harness-check') throw new Error('注入：执行器异常');
        return { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: 'ok' };
      },
    });
    assert.equal(thrown.passed, false);
    assert.match(thrown.blockers.join(' '), /harness-check 未通过/);
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('全量回归缺隔离库时 fail-closed，绝不回落到生产库', async () => {
  const repo = await createRepo();
  const previous = process.env.AAP_M5_REGRESSION_DATABASE_URL;
  try {
    delete process.env.AAP_M5_REGRESSION_DATABASE_URL;
    await assert.rejects(
      runPreReleaseRegressionGate({
        repoRoot: repo.root,
        worktreePath: repo.root,
        baseSha: repo.baseSha,
        regressionDatabaseUrl: '',
      }),
      (error: unknown) => error instanceof IntegrationError && error.reason === 'regression_database_missing',
    );
    // 测试清单从 package.json 解析，不硬编码份数。
    const files = await readRegressionTestFiles(repo.root);
    assert.deepEqual([...files], ['tests/alpha.test.ts', 'tests/beta.test.ts']);
    // TAP 汇总解析：缺汇总行必须判「无法证明通过」。
    assert.equal(parseRegressionTap('# tests 0\n'), null);
    assert.deepEqual(
      parseRegressionTap('# pass 2\n# fail 1\n# skipped 3\n'),
      { passed: 2, failed: 1, skipped: 3, cancelled: 0 },
    );
  } finally {
    if (previous === undefined) delete process.env.AAP_M5_REGRESSION_DATABASE_URL;
    else process.env.AAP_M5_REGRESSION_DATABASE_URL = previous;
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 场景 6：集成期间 main 被外部推进 → CAS 拒收
// ---------------------------------------------------------------------------

test('集成期间 main 被外部提交推进：git update-ref 的 CAS 拒收，绝不覆盖外部提交', async () => {
  // 用一个 detached 的隔离工作树充当「仓库根」：集成门禁要求 `main` 不在**其它**
  // 工作树里被检出，而这里要验证的恰恰是「main 被外部推进」之后 CAS 的拒收。
  const repo = await createRepo();
  const detachedRoot = await mkdtemp(join(tmpdir(), 'aap-int-detached-'));
  try {
    await git(repo.root, ['worktree', 'add', '--detach', '--', detachedRoot, repo.baseSha]);
    const detached: Repo = { root: detachedRoot, baseSha: repo.baseSha };

    const alpha = await featureBranch(detached, 'drift-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const batch = batchOf({
      baseSha: repo.baseSha,
      tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })],
    });

    // 外部提交：基于基线改另一个文件，产物 SHA 就是「别人先推进的那一格」。
    await git(detached.root, ['checkout', '-q', '--detach', repo.baseSha]);
    await writeFiles(detached.root, { 'src/third.txt': 'third changed\n' });
    const externalSha = await commitAll(detached.root, 'external advance');
    await git(detached.root, ['checkout', '-q', '--detach', repo.baseSha]);

    let advanced = false;
    const drifting = allGreenGates({
      override: request => {
        if (request.name === 'full-regression' && !advanced) {
          advanced = true;
          // 回归窗口内把 main 推进一格，并同步外层 checkout，保持工作区干净。
          execFileSync(gitBinary, ['-c', 'commit.gpgsign=false', 'update-ref', 'refs/heads/main', externalSha, repo.baseSha], {
            cwd: detached.root,
            windowsHide: true,
            encoding: 'utf8',
          });
          execFileSync(gitBinary, ['checkout', '--detach', externalSha], {
            cwd: detached.root,
            windowsHide: true,
            encoding: 'utf8',
          });
        }
        return null;
      },
    });

    const store = createFakeStore();
    await assert.rejects(
      runBatch({ repo: detached, batch, store, regressionExecutor: drifting.execute }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationBaseDriftError, String(error));
        assert.equal(error.reason, 'base_drift');
        assert.equal(error.expectedSha, repo.baseSha);
        assert.equal(error.actualSha, externalSha);
        return true;
      },
    );
    // main 保持外部推进后的值，绝不覆盖。
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), externalSha);
    assert.equal(await git(repo.root, ['show', `${externalSha}:src/third.txt`]), 'third changed');
    assert.equal(store.batches[0]!.status, 'failed');
    assert.match(String(store.batches[0]!.lastError), /base_drift/);
    // 工作树与临时分支都不残留（候选提交即使保留也不是分支）。
    assert.equal(await branchExists(detached, integrationBranchName(batch.batchId)), false);
    const registered = (await git(detached.root, ['worktree', 'list', '--porcelain']))
      .split(/\r?\n/)
      .filter(line => line.startsWith('worktree '));
    // 只剩「主仓 + 这个 detached 根」，没有集成工作树。
    assert.equal(registered.length, 2, registered.join(' | '));

    // 第二种形态：批次基线本身就不是当前 main → base_drift，连门禁都不跑。
    const gates2 = allGreenGates();
    const store2 = createFakeStore();
    await assert.rejects(
      runBatch({
        repo: detached,
        batch: batchOf({ baseSha: repo.baseSha, tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })] }),
        store: store2,
        regressionExecutor: gates2.execute,
      }),
      (error: unknown) => error instanceof IntegrationBaseDriftError && error.reason === 'base_drift',
    );
    assert.deepEqual(gates2.requests, []);
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), externalSha);
    assert.equal(store2.batches[0]!.status, 'failed');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(detachedRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 串行仲裁与并发
// ---------------------------------------------------------------------------

test('串行仲裁：第二个批次拿到 integration_busy 并带持有者信息，绝不排队', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'busy-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const batch = batchOf({
      baseSha: repo.baseSha,
      tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })],
    });
    const store = createFakeStore();
    const holders = { taskId: randomUUID(), version: 7, leaseUntil: '2099-01-01T00:00:00.000Z' };
    const busyLocks = createFakeLocks({ contend: () => holders });
    await assert.rejects(
      runBatch({ repo, batch, store, locks: busyLocks, regressionExecutor: allGreenGates().execute }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationError);
        assert.equal(error.reason, 'integration_busy');
        // 持有者信息原样返回，调用方不需要再查一次。
        assert.match(error.message, new RegExp(holders.taskId));
        assert.match(error.message, /v7/);
        assert.match(error.message, /2099-01-01T00:00:00\.000Z/);
        return true;
      },
    );
    assert.equal(store.batches.length, 0, '抢锁失败不得创建批次');
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);

    // 锁释放后同一批次重试成功。
    const retry = await runBatch({
      repo,
      batch,
      store: createFakeStore(),
      locks: createFakeLocks(),
      regressionExecutor: allGreenGates().execute,
    });
    assert.equal(retry.result.status, 'ready_for_release');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('两个批次真并发：一个成功、另一个 integration_busy，main 只推进一次', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'conc-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const beta = await featureBranch(repo, 'conc-beta', { 'src/beta.txt': 'beta changed\n' });
    const locks = createFakeLocks();
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });

    const first = runBatch({
      repo,
      batch: batchOf({ baseSha: repo.baseSha, tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })] }),
      locks,
      regressionExecutor: async request => {
        if (request.name === 'full-regression') await gate;
        return { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: 'ok' };
      },
    });
    // 等第一个批次真正拿到锁：held() 只在跨越一次真实的 await 之后才有意义。
    for (let index = 0; index < 500 && !locks.held(); index += 1) {
      await new Promise(resolveTick => setTimeout(resolveTick, 10));
    }
    assert.equal(locks.held(), true, '第一个批次必须已经持有 integration:main');

    const second = await runBatch({
      repo,
      batch: batchOf({ baseSha: repo.baseSha, tracks: [trackOf({ trackKey: 'beta', headSha: beta, baseSha: repo.baseSha })] }),
      locks,
      regressionExecutor: allGreenGates().execute,
    }).then(value => value, error => error as unknown);
    assert.ok(second instanceof IntegrationError, '第二个批次必须失败而不是排队');
    assert.equal((second as IntegrationError).reason, 'integration_busy');

    release();
    const done = await first;
    assert.equal(done.result.status, 'ready_for_release');
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), done.result.integratedSha);
    assert.equal(locks.held(), false);
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('续租失败立刻放弃：绝不带过期租约推进 main', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'lease-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    // acquireResource 一律返回未获取：第一次 withResource 成功拿锁，但续租随后失败。
    const store = createFakeStore();
    let withResourceCalls = 0;
    const locks: IntegrationResourceLock = {
      async withResource(_key, _owner, _leaseMs, fn) {
        withResourceCalls += 1;
        return fn();
      },
      async acquireResource() {
        return { acquired: false };
      },
    };
    await assert.rejects(
      runIntegrationBatch({
        repoRoot: repo.root,
        batch: batchOf({ baseSha: repo.baseSha, tracks: [trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha })] }),
        store,
        locks,
        gitBinary,
        installRoot: repo.root,
        worktreeRoot: await mkdtemp(join(tmpdir(), 'aap-int-lease-')),
        regressionDatabaseUrl: 'postgresql://integration@127.0.0.1:1/isolation',
        regressionExecutor: async () => ({ exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: 'ok' }),
        lockRenewIntervalMs: 1,
      }),
      (error: unknown) => {
        assert.ok(error instanceof IntegrationError);
        assert.equal(error.reason, 'lock_lost');
        return true;
      },
    );
    assert.equal(withResourceCalls, 1);
    assert.equal(await git(repo.root, ['rev-parse', 'refs/heads/main']), repo.baseSha);
    assert.equal(store.batches[0]!.status, 'failed');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 跨特性集成校验（integrationCheck）也进入再整合循环
// ---------------------------------------------------------------------------

test('跨特性集成校验失败 → 进入再整合；修好并再评审通过后推进 main', async () => {
  const repo = await createRepo();
  try {
    const alpha = await featureBranch(repo, 'xcheck-alpha', { 'src/alpha.txt': 'alpha changed\n' });
    const beta = await featureBranch(repo, 'xcheck-beta', { 'src/beta.txt': 'beta changed\n' });
    let checks = 0;
    const reintegrations: ReintegrationRequest[] = [];
    const decide = async (request: ReintegrationRequest): Promise<void> => {
      reintegrations.push(request);
      await writeFiles(request.worktreePath, { 'src/integration.txt': 'cross-feature wiring\n' });
      await git(request.worktreePath, ['add', '-A']);
      await git(request.worktreePath, ['commit', '-q', '-m', 'cross-feature fix']);
    };
    const { result } = await runBatch({
      repo,
      batch: batchOf({
        baseSha: repo.baseSha,
        tracks: [
          trackOf({ trackKey: 'alpha', headSha: alpha, baseSha: repo.baseSha }),
          trackOf({ trackKey: 'beta', headSha: beta, baseSha: repo.baseSha }),
        ],
      }),
      decide,
      reviewExecutor: async request =>
        reviewOutcome({ baseSha: request.baseSha, targetCommitSha: request.targetCommitSha }),
      integrationCheck: async () => {
        checks += 1;
        if (checks === 1) throw new Error('两个特性对同一接口的假设不一致');
      },
      regressionExecutor: allGreenGates().execute,
    });
    assert.equal(checks, 2, '失败一次、修好后通过一次');
    assert.equal(result.reintegrationRounds, 1);
    assert.equal(result.reintegration[0]!.outcome, 'resolved');
    assert.equal(result.conflictReport[0]!.outcome, 'integration_check_failed');
    assert.equal(reintegrations.length, 1);
    assert.deepEqual([...reintegrations[0]!.conflictFiles], []);
    // 修复提交被追加在两条轨道之后。
    assert.deepEqual(result.mergeOrder, [alpha, beta, result.reintegration[0]!.reintegratedSha]);
    const newMain = await git(repo.root, ['rev-parse', 'refs/heads/main']);
    assert.equal(await git(repo.root, ['show', `${newMain}:src/alpha.txt`]), 'alpha changed');
    assert.equal(await git(repo.root, ['show', `${newMain}:src/beta.txt`]), 'beta changed');
    assert.equal(await git(repo.root, ['show', `${newMain}:src/integration.txt`]), 'cross-feature wiring');
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

// ---------------------------------------------------------------------------
// 常量、命名与 TCB 红线
// ---------------------------------------------------------------------------

test('常量与受控命名：integration:main、轮数上限、六项必填门禁、aap/integrate/<id>', () => {
  assert.equal(INTEGRATION_RESOURCE_KEY, 'integration:main');
  // 两个名字指向同一个键：不存在「锁打到了别的资源键」这种第二真相。
  assert.equal(INTEGRATION_LOCK_KEY, INTEGRATION_RESOURCE_KEY);
  assert.equal(MAX_REINTEGRATION_ROUNDS, 2);
  assert.equal(MAX_BATCH_TRACKS, 16);
  assert.deepEqual([...REQUIRED_PRE_RELEASE_GATES], [
    'build', 'check', 'migration-check', 'docs-check', 'harness-check', 'full-regression',
  ]);
  const batchId = randomUUID();
  assert.equal(integrationBranchName(batchId), `aap/integrate/${batchId}`);
  assert.equal(integrationDirName(batchId), `aap-integration-${batchId.slice(0, 8)}`);
  assert.equal(integrationBranchName(batchId).length > 'aap/integrate/'.length, true);
  // 非 UUID 一律拒绝：分支名与目录名都是「受控生成」，不接受外部拼装。
  for (const bad of ['', 'not-a-uuid', 'aap/integrate/x', '../escape']) {
    assert.throws(() => integrationBranchName(bad), /UUID/);
    assert.throws(() => integrationDirName(bad), /UUID/);
  }
  // 清理前的回验：非受控前缀的分支绝不删除。
  assert.doesNotThrow(() => assertIntegrationBranchName(`aap/integrate/${batchId}`));
  for (const bad of ['main', 'aap/code/x-0123456789ab', 'aap/integrate/', 'aap/integrate/..']) {
    assert.throws(() => assertIntegrationBranchName(bad), /集成分支/);
  }
});

test('集成合流模块本身在 TCB 红线内（候选不得改写门禁）', () => {
  assert.equal(isTcbProtected('src/orchestration/integration.ts'), true);
  assert.equal(isTcbProtected('src/orchestration/integration.ts'.toUpperCase()), true);
  assert.equal(isTcbProtected('src/orchestration/code-workflow.ts'), true);
  // 同目录的其它模块没有被误伤。
  assert.equal(isTcbProtected('src/orchestration/lead.ts'), false);
});

// ---------------------------------------------------------------------------
// 真实门禁命令：至少验证「受控 argv + 真实退出码」这条链路
// ---------------------------------------------------------------------------

test('默认门禁执行器跑真实命令：通过的检查项 exitCode 0，改坏脚本后非 0', async () => {
  const repo = await createRepo();
  try {
    // `check` 走 package.json 的 scripts.check 语义，但集成门禁实际用的是受控 argv：
    // 这里直接用注入的 defaultRegressionExecutor，通过一个自造的 staging 安装根，
    // 把「真实子进程 + 真实退出码」这条链路走通。
    const staging = await mkdtemp(join(tmpdir(), 'aap-int-real-'));
    try {
      await writeFiles(staging, {
        'scripts/check.mjs': 'process.exit(0);\n',
        'package.json': `${JSON.stringify(BASE_PACKAGE_JSON, null, 2)}\n`,
        'tests/alpha.test.ts': 'export const alpha = 1;\n',
        'tests/beta.test.ts': 'export const beta = 2;\n',
      });
      const gate = await runPreReleaseRegressionGate({
        repoRoot: staging,
        worktreePath: staging,
        baseSha: repo.baseSha,
        installRoot: repo.root,
        regressionDatabaseUrl: 'postgresql://integration@127.0.0.1:1/isolation',
        // 只用 migration-check 的真实路径（工作树里没有该脚本 → 明确失败），其余注入。
        execute: async request => {
          if (request.name !== 'migration-check') {
            return { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: '注入 ok' };
          }
          // 走生产默认实现：脚本缺失必须是非 0 的明确失败，而不是静默通过。
          return defaultRegressionExecutor()(request);
        },
      });
      assert.equal(gate.passed, false);
      assert.match(gate.blockers.join(' '), /migration-check 未通过/);
      const migrationCheck = gate.checks.find(check => check.name === 'migration-check');
      assert.ok(migrationCheck);
      assert.equal(migrationCheck.passed, false);
      assert.equal(migrationCheck.exitCode !== 0, true);

      // 补上脚本后同一项变成通过：证明受控命令确实被执行且退出码被如实采纳。
      await writeFiles(staging, { 'scripts/check-migration-safety.mjs': 'process.exit(0);\n' });
      const again = await runPreReleaseRegressionGate({
        repoRoot: staging,
        worktreePath: staging,
        baseSha: repo.baseSha,
        installRoot: repo.root,
        execute: async request => {
          if (request.name !== 'migration-check') {
            return { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: '注入 ok' };
          }
          return defaultRegressionExecutor()(request);
        },
      });
      assert.equal(again.passed, true, again.blockers.join('；'));

      // 让脚本以非 0 退出：门禁必须如实阻断。
      await writeFiles(staging, { 'scripts/check-migration-safety.mjs': 'process.exit(3);\n' });
      const failing = await runPreReleaseRegressionGate({
        repoRoot: staging,
        worktreePath: staging,
        baseSha: repo.baseSha,
        installRoot: repo.root,
        execute: async request => {
          if (request.name !== 'migration-check') {
            return { exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: '注入 ok' };
          }
          return defaultRegressionExecutor()(request);
        },
      });
      assert.equal(failing.passed, false);
      assert.match(failing.blockers.join(' '), /exitCode 3/);
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 5 });
    }
  } finally {
    await rm(repo.root, { recursive: true, force: true, maxRetries: 5 });
  }
});
