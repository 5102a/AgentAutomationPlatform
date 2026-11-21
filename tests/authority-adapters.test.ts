import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as setTimeoutPromise } from 'node:timers/promises';
import pg from 'pg';
import {
  createGuardedExternalExecutor,
  ExternalActionValidationError,
  type ApprovalGate,
  type ExternalActionAdapter,
  type ExternalActionRequest,
} from '../src/execution/external-action.ts';
import {
  createGitAuthorityAdapter,
  createWebhookAuthorityAdapter,
  DEFAULT_GIT_AUTHORITY_ACTIONS,
  type GitAuthorityAdapterOptions,
} from '../src/execution/authority-adapters.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import { migrate } from '../src/postgres/migrate.ts';

const dbUrl = process.env.AAP_TEST_DATABASE_URL;
const skipPg = !dbUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

/** Hard cap on all git subprocesses in this suite so a hung child cannot wedge the run. */
const GIT_TEST_TIMEOUT_MS = 60_000;

const approvedGate: ApprovalGate = {
  async assertApproved() {
    // Every scenario here exercises the ledger, not the approval workflow.
  },
};

function makeRequest(overrides: Partial<ExternalActionRequest> = {}): ExternalActionRequest {
  return {
    key: 'ext-op-1',
    externalRequestId: 'ext-req-1',
    authorizationId: 'auth-git-1',
    subject: 'agent-worker',
    taskId: 'task-001',
    // Git and Webhook actions share the existing domain discriminators; the hard
    // split is the action whitelist (git.* / webhook.*), not a new domain member.
    domain: 'generic',
    action: 'git.push-ref',
    scope: 'repo:aap-bare',
    budgetAccount: 'acct-git',
    amountMinor: 100,
    approvalId: 'appr-001',
    payload: {
      artifactSha256: 'a'.repeat(64),
      sourceRef: 'refs/heads/main',
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// git helpers (real git, real bare repositories, no network)
// ---------------------------------------------------------------------------

function runTool(command: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        cwd,
        windowsHide: true,
        shell: false,
        timeout: GIT_TEST_TIMEOUT_MS,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout) => {
        if (error) rejectPromise(error);
        else resolvePromise(stdout);
      },
    );
  });
}

interface GitFixture {
  readonly root: string;
  readonly barePath: string;
  readonly seedPath: string;
  /** Commit id that has been pushed into the bare repo, so update-ref can resolve it. */
  readonly commit: string;
  readonly otherCommit: string;
}

async function gitFixture(): Promise<GitFixture> {
  const root = await mkdtemp(join(tmpdir(), 'aap-authority-git-'));
  const barePath = join(root, 'bare.git');
  const seedPath = join(root, 'seed');

  await runTool('git', ['init', '--bare', '-q', barePath], root);

  await mkdir(seedPath);
  await runTool('git', ['init', '-q'], seedPath);
  await runTool('git', ['config', 'user.email', 'authority@example.invalid'], seedPath);
  await runTool('git', ['config', 'user.name', 'AAP Authority Test'], seedPath);
  await runTool('git', ['config', 'commit.gpgsign', 'false'], seedPath);
  await writeFile(join(seedPath, 'a.txt'), 'first\n', 'utf8');
  await runTool('git', ['add', 'a.txt'], seedPath);
  await runTool('git', ['commit', '-qm', 'first'], seedPath);
  const commit = (await runTool('git', ['rev-parse', 'HEAD'], seedPath)).trim();

  await writeFile(join(seedPath, 'a.txt'), 'second\n', 'utf8');
  await runTool('git', ['add', 'a.txt'], seedPath);
  await runTool('git', ['commit', '-qm', 'second'], seedPath);
  const otherCommit = (await runTool('git', ['rev-parse', 'HEAD'], seedPath)).trim();

  // Objects must exist inside the bare repo before update-ref can point at them.
  await runTool('git', ['push', '-q', barePath, 'HEAD:refs/heads/main'], seedPath);

  return { root, barePath, seedPath, commit, otherCommit };
}

async function readRef(barePath: string, ref: string): Promise<string | null> {
  try {
    const out = await runTool('git', [`--git-dir=${barePath}`, 'rev-parse', '--verify', '--quiet', ref], barePath);
    const value = out.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Every ref currently in the bare repo, so "zero writes" can be asserted exactly. */
async function listRefs(barePath: string): Promise<string> {
  return (await runTool('git', [`--git-dir=${barePath}`, 'for-each-ref', '--format=%(refname) %(objectname)'], barePath)).trim();
}

/**
 * Relative path + size + mtime of every file in the bare repo. Proves a dry-run
 * touched nothing at all, including objects/ and refs/ internals.
 */
async function repoSnapshot(barePath: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(barePath, prefix), { withFileTypes: true });
  const lines: string[] = [];
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      lines.push(...(await repoSnapshot(barePath, rel)));
      continue;
    }
    const info = await stat(join(barePath, rel));
    lines.push(`${rel} ${info.size} ${info.mtimeMs}`);
  }
  return lines.sort();
}

/**
 * Absolute path of the real git executable. The Git adapter really spawns this
 * binary at construction time to probe the bare repo, so the happy path needs a
 * working one; on Windows the standard install location is what the adapter
 * itself falls back to.
 */
function resolveGitExecutable(): string {
  return process.platform === 'win32'
    ? 'C:\\Program Files\\Git\\cmd\\git.exe'
    : '/usr/bin/git';
}

function gitOptions(fixture: GitFixture, overrides: Partial<GitAuthorityAdapterOptions> = {}): GitAuthorityAdapterOptions {  return {
    bareRepoPath: fixture.barePath,
    remoteRefPrefix: 'refs/aap/ops',
    mode: 'live',
    ...overrides,
  };
}

async function withGitFixture(run: (fixture: GitFixture) => Promise<void>): Promise<void> {
  const fixture = await gitFixture();
  try {
    await run(fixture);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. Git: dry-run writes nothing, live writes the ref, inspect reads it back
// ---------------------------------------------------------------------------

test('git adapter: dry-run performs zero writes, live writes the ref and inspect reads the same commit', async () => {
  await withGitFixture(async fixture => {
    const targetRef = 'refs/aap/ops/ext-req-git-1';

    // --- dry-run: deterministic receipt, no ref created.
    const before = await listRefs(fixture.barePath);
    const filesBefore = await repoSnapshot(fixture.barePath);
    const dryRun = await createGitAuthorityAdapter(
      gitOptions(fixture, { mode: 'dry-run' }),
    );
    assert.equal(dryRun.mode, 'dry-run');
    // Git and Webhook adapters keep the closed ExternalActionDomain; the action
    // whitelist (git.* / webhook.*) is what tells them apart.
    assert.equal(dryRun.domain, 'generic');

    const dryRequest = makeRequest({
      externalRequestId: 'ext-req-git-1',
      payload: {
        artifactSha256: 'b'.repeat(64),
        sourceRef: 'refs/heads/main',
        commitIsh: fixture.commit,
      },
    });
    const firstDry = await dryRun.dispatch(dryRequest);
    const secondDry = await dryRun.dispatch(dryRequest);
    assert.equal(firstDry.status, 'succeeded');
    assert.match(firstDry.receiptId ?? '', /^git:dryrun:[0-9a-f]{16}$/);
    assert.equal(firstDry.receiptId, secondDry.receiptId, 'dry-run receipt must be deterministic');
    assert.equal(firstDry.settledMinor, dryRequest.amountMinor);

    const dryInspect = await dryRun.inspect(dryRequest.externalRequestId, dryRequest);
    assert.equal(dryInspect.status, 'succeeded');
    assert.equal(dryInspect.receiptId, firstDry.receiptId);

    assert.equal(await readRef(fixture.barePath, targetRef), null, 'dry-run must not create the ref');
    assert.equal(await listRefs(fixture.barePath), before, 'dry-run must not change any ref');
    assert.deepEqual(
      await repoSnapshot(fixture.barePath),
      filesBefore,
      'dry-run must not create or touch any file in the bare repo',
    );

    // --- live: real write into the real bare repo.
    const live = await createGitAuthorityAdapter(gitOptions(fixture));
    assert.equal(live.mode, 'live');

    const written = await live.dispatch(dryRequest);
    assert.equal(written.status, 'succeeded');
    assert.equal(written.receiptId, fixture.commit, 'receipt id is the commit the ref now points at');
    assert.equal(await readRef(fixture.barePath, targetRef), fixture.commit);

    const inspected = await live.inspect(dryRequest.externalRequestId, dryRequest);
    assert.equal(inspected.status, 'succeeded');
    assert.equal(inspected.receiptId, fixture.commit);
    assert.equal(inspected.receiptId, written.receiptId);

    // --- live replay to the same object is idempotent, not a second write.
    const replay = await live.dispatch(dryRequest);
    assert.equal(replay.status, 'succeeded');
    assert.equal(replay.receiptId, fixture.commit);
    assert.equal(replay.raw?.idempotent, true);

    // --- a different object for an already-written ref is refused, not overwritten.
    const conflictRequest = makeRequest({
      externalRequestId: 'ext-req-git-1',
      payload: {
        artifactSha256: 'b'.repeat(64),
        sourceRef: 'refs/heads/main',
        commitIsh: fixture.otherCommit,
      },
    });
    const conflict = await live.dispatch(conflictRequest);
    assert.equal(conflict.status, 'failed');
    assert.equal(conflict.settledMinor, 0);
    assert.equal(await readRef(fixture.barePath, targetRef), fixture.commit, 'ref must be unchanged');

    // --- inspect for a never-written request is pending, never succeeded.
    const untouched = makeRequest({
      externalRequestId: 'ext-req-git-2',
      payload: {
        artifactSha256: 'c'.repeat(64),
        sourceRef: 'refs/heads/main',
        commitIsh: fixture.commit,
      },
    });
    const pendingInspect = await live.inspect(untouched.externalRequestId, untouched);
    assert.equal(pendingInspect.status, 'pending');

    // --- git.tag: the second whitelisted action writes a real tag, and the ref
    // it writes is separate from the branch namespace.
    const tagRequest = makeRequest({
      action: 'git.tag',
      externalRequestId: 'ext-req-tag-1',
      payload: {
        artifactSha256: 'd'.repeat(64),
        sourceRef: 'refs/heads/main',
        commitIsh: fixture.commit,
      },
    });
    const tagged = await live.dispatch(tagRequest);
    assert.equal(tagged.status, 'succeeded');
    assert.equal(tagged.receiptId, fixture.commit);
    assert.equal(await readRef(fixture.barePath, 'refs/tags/ext-req-tag-1'), fixture.commit);
    // Tagging must not move the branch, which still points at the later commit.
    assert.equal(await readRef(fixture.barePath, 'refs/heads/main'), fixture.otherCommit);

    const tagInspect = await live.inspect(tagRequest.externalRequestId, tagRequest);
    assert.equal(tagInspect.status, 'succeeded');
    assert.equal(tagInspect.receiptId, fixture.commit);

    // A tag name cannot escape into another namespace.
    assert.throws(
      () =>
        live.validate(
          makeRequest({
            action: 'git.tag',
            externalRequestId: 'ext-req-tag-2',
            payload: {
              artifactSha256: 'd'.repeat(64),
              sourceRef: 'refs/heads/main',
              commitIsh: fixture.commit,
              tagName: 'refs-heads-main',
            },
          }),
        ),
      ExternalActionValidationError,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Git: relative path / non-bare / symlink are all rejected
// ---------------------------------------------------------------------------

test('git adapter rejects relative paths, non-bare repositories and symlinks', async () => {
  await withGitFixture(async fixture => {
    // Relative path. `relative()` returns an absolute path when the two sides sit on
    // different drives (the temp fixture often does), so build a truly relative one.
    const relativePath = relative(dirname(fixture.barePath), fixture.barePath);
    assert.equal(isAbsolute(relativePath) || relativePath.startsWith(sep), false, '前置条件：必须是相对路径');
    await assert.rejects(
      () => createGitAuthorityAdapter({ bareRepoPath: relativePath }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError);
        assert.match((error as Error).message, /绝对路径/);
        return true;
      },
    );

    // Path traversal, even when the resulting path would be valid.
    await assert.rejects(
      () => createGitAuthorityAdapter({ bareRepoPath: `${fixture.barePath}${sep}..${sep}bare.git` }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError);
        assert.match((error as Error).message, /\.\./);
        return true;
      },
    );

    // Existing directory that is not a bare repository (missing HEAD/objects/refs).
    const plainDir = join(fixture.root, 'plain-dir');
    await mkdir(plainDir);
    await assert.rejects(
      () => createGitAuthorityAdapter({ bareRepoPath: plainDir }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError);
        assert.match((error as Error).message, /裸仓/);
        return true;
      },
    );

    // A directory symlink wrapping the bare repo must be refused, not followed.
    // Windows only lets an unprivileged process create a junction, which lstat
    // reports as a symlink, so that is the portable way to build the case.
    const linked = join(fixture.root, 'linked.git');
    await symlink(fixture.barePath, linked, 'junction');
    await assert.rejects(
      () => createGitAuthorityAdapter({ bareRepoPath: linked }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError);
        assert.match((error as Error).message, /符号链接/);
        return true;
      },
    );

    // A working tree is not a bare repository even though git recognises it.
    await assert.rejects(
      () => createGitAuthorityAdapter({ bareRepoPath: fixture.seedPath }),
      (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError);
        assert.match((error as Error).message, /裸仓/);
        return true;
      },
    );

    // The happy path still constructs, and resolves the canonical path.
    const adapter = await createGitAuthorityAdapter(gitOptions(fixture));
    assert.equal(adapter.bareRepoPath, fixture.barePath);
    assert.equal(adapter.remoteRefPrefix, 'refs/aap/ops');
    assert.deepEqual([...DEFAULT_GIT_AUTHORITY_ACTIONS], ['git.push-ref', 'git.tag']);

    // Valid spellings of the same path must not be mistaken for a redirect:
    // Windows reports realpath with an upper-case drive, and both separators work.
    const acceptedVariants: Array<[string, string]> = [
      ['forward slashes', fixture.barePath.replaceAll('\\', '/')],
      ['trailing separator', `${fixture.barePath}${sep}`],
      ['lowercase drive', fixture.barePath.slice(0, 1).toLowerCase() + fixture.barePath.slice(1)],
    ];
    for (const [label, bareRepoPath] of acceptedVariants) {
      const variant = await createGitAuthorityAdapter({ bareRepoPath, mode: 'live' });
      assert.equal(variant.bareRepoPath, fixture.barePath, `${label} must resolve to the canonical repo`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2b. Git: AAP_RSI_GIT fail-closed — a set-but-relative value never falls back to PATH
// ---------------------------------------------------------------------------

test('git adapter fails closed when AAP_RSI_GIT is set but not an absolute path', async () => {
  await withGitFixture(async fixture => {
    const original = process.env.AAP_RSI_GIT;
    const restore = () => {
      if (original === undefined) delete process.env.AAP_RSI_GIT;
      else process.env.AAP_RSI_GIT = original;
    };
    try {
      // 显式设置但非绝对路径：必须拒绝，绝不静默回落 PATH 中的 git（否则绕过受控包装器）。
      for (const illegal of ['git', 'cmd/git.exe', '  git  ']) {
        process.env.AAP_RSI_GIT = illegal;
        await assert.rejects(
          () => createGitAuthorityAdapter(gitOptions(fixture)),
          (error: unknown) => {
            assert.ok(error instanceof ExternalActionValidationError, `AAP_RSI_GIT=${illegal} 必须抛校验错误`);
            assert.match((error as Error).message, /AAP_RSI_GIT/);
            return true;
          },
        );
      }

      // 空白值等同未设置，允许使用 PATH 中的 git（不抛错）。
      process.env.AAP_RSI_GIT = '   ';
      const fallback = await createGitAuthorityAdapter(gitOptions(fixture));
      assert.equal(fallback.bareRepoPath, fixture.barePath);

      // 合法绝对路径会被采纳为实际 gitPath。用真实 git 可执行文件的绝对路径，
      // 因为构造期确实要用它探测裸仓。
      process.env.AAP_RSI_GIT = resolveGitExecutable();
      const accepted = await createGitAuthorityAdapter(gitOptions(fixture));
      assert.equal(isAbsolute(accepted.gitPath), true);
      assert.equal(accepted.gitPath, resolveGitExecutable());
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Git: payload validation + timeout -> unknown, and a real PgLedger never resends
// ---------------------------------------------------------------------------

test('git adapter re-validates artifactSha256/sourceRef and maps unreadable payload to validation errors', async () => {
  await withGitFixture(async fixture => {
    const adapter = await createGitAuthorityAdapter(gitOptions(fixture));

    const cases: Array<{ label: string; request: ExternalActionRequest; pattern: RegExp }> = [
      {
        label: 'uppercase artifactSha256',
        request: makeRequest({ payload: { artifactSha256: 'A'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /artifactSha256/,
      },
      {
        label: 'short artifactSha256',
        request: makeRequest({ payload: { artifactSha256: 'abc123', sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /artifactSha256/,
      },
      {
        label: 'missing sourceRef',
        request: makeRequest({ payload: { artifactSha256: 'a'.repeat(64), commitIsh: fixture.commit } }),
        pattern: /sourceRef/,
      },
      {
        label: 'ref outside the configured prefix',
        request: makeRequest({
          payload: {
            artifactSha256: 'a'.repeat(64),
            sourceRef: 'refs/heads/main',
            commitIsh: fixture.commit,
            targetRef: 'refs/heads/main',
          },
        }),
        pattern: /refs\/aap\/ops/,
      },
      {
        label: 'externalRequestId with traversal',
        request: makeRequest({ externalRequestId: '../evil', payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /externalRequestId/,
      },
      {
        label: 'non-hex commitIsh',
        request: makeRequest({ payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: 'HEAD' } }),
        pattern: /commitIsh/,
      },
      {
        label: 'wrong domain',
        request: makeRequest({ domain: 'webhook', payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /domain/,
      },
      {
        label: 'action outside the whitelist',
        request: makeRequest({ action: 'git.force-push', payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /白名单/,
      },
      {
        label: 'amount must be a positive safe integer',
        request: makeRequest({ amountMinor: 0, payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit } }),
        pattern: /amountMinor/,
      },
    ];

    for (const { label, request, pattern } of cases) {
      assert.throws(() => adapter.validate(request), (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError, `${label}: expected ExternalActionValidationError`);
        assert.match((error as Error).message, pattern, `${label}: wrong message`);
        return true;
      });
      // dispatch re-validates independently of validate().
      await assert.rejects(adapter.dispatch(request), (error: unknown) => {
        assert.ok(error instanceof ExternalActionValidationError, `${label}: dispatch must re-validate`);
        return true;
      });
    }

    // dispatch() must also re-check the payload when validate() was bypassed by a
    // caller that mutated the request afterwards: the object is re-resolved from
    // the raw payload each time, so a broken payload can never reach git.
    const mutable = makeRequest({
      externalRequestId: 'ext-mutated',
      payload: { artifactSha256: 'a'.repeat(64), sourceRef: 'refs/heads/main', commitIsh: fixture.commit },
    });
    adapter.validate(mutable);
    (mutable.payload as Record<string, unknown>).artifactSha256 = 'not-a-digest';
    await assert.rejects(adapter.dispatch(mutable), ExternalActionValidationError);
    assert.equal(
      await readRef(fixture.barePath, 'refs/aap/ops/ext-mutated'),
      null,
      'a rejected dispatch must never touch the repo',
    );
  });
});

test('git adapter timeout returns unknown and a real PgLedger executor reconciles instead of re-dispatching', { skip: skipPg }, async () => {
  await withGitFixture(async fixture => {
    const f = await pgFixture();
    const ledger = f.connect();
    try {
      await migrate(ledger.pool);
      await ledger.openBudget('acct-git', 500);
      await ledger.grant({
        authorizationId: 'auth-git-live',
        subject: 'agent-worker',
        action: 'git.push-ref',
        scope: 'repo:aap-bare',
        budgetAccount: 'acct-git',
      });

      const reference = await createGitAuthorityAdapter(gitOptions(fixture));
      const targetRef = 'refs/aap/ops/git-timeout-1';
      const request = makeRequest({
        key: 'git-timeout-op-1',
        externalRequestId: 'git-timeout-1',
        authorizationId: 'auth-git-live',
        amountMinor: 120,
        payload: {
          artifactSha256: 'd'.repeat(64),
          sourceRef: 'refs/heads/main',
          commitIsh: fixture.commit,
        },
      });

      // A 1ms per-operation budget guarantees every dispatched git call takes the
      // timeout arm. Construction is a separate bounded pre-check with its own
      // minimum budget, so a valid bare repo still constructs here.
      const timingOut = await createGitAuthorityAdapter(
        gitOptions(fixture, { timeoutMs: 1 }),
      );
      await setTimeoutPromise(1, undefined, { ref: false });

      let dispatchCalls = 0;
      let inspectCalls = 0;
      const observed: ExternalActionAdapter = {
        id: timingOut.id,
        domain: timingOut.domain,
        mode: timingOut.mode,
        validate: (r: ExternalActionRequest) => timingOut.validate(r),
        async dispatch(r: ExternalActionRequest) {
          dispatchCalls += 1;
          return timingOut.dispatch(r);
        },
        async inspect(externalRequestId: string, r: ExternalActionRequest) {
          inspectCalls += 1;
          return timingOut.inspect(externalRequestId, r);
        },
      };

      const executor = createGuardedExternalExecutor({
        ledger,
        adapter: observed,
        approvalGate: approvedGate,
      });

      const first = await executor.execute(request);
      assert.equal(first.status, 'unknown', 'a timed-out git write must never settle');
      assert.equal(first.reused, false);
      assert.equal(dispatchCalls, 1);
      assert.equal(inspectCalls, 0);
      assert.match(first.reason ?? '', /未完成|超时|未知/);
      assert.equal((await ledger.operation(request.key))?.status, 'unknown');
      assert.equal((await ledger.budget('acct-git')).reservedMinor, 120, 'the reservation stays held');

      // Retry through execute(): the four-step state machine must refuse to resend.
      const second = await executor.execute(request);
      assert.equal(second.reused, true);
      assert.equal(dispatchCalls, 1, 'no second external call');
      assert.equal(inspectCalls, 1, 'converged through read-only inspect');
      assert.equal(second.status, 'unknown', 'the ref was never written, so inspect reports pending');
      assert.match(second.reason ?? '', /pending|尚未|等待/);

      // Explicit reconcile() is also read-only and never re-dispatches.
      const reconciled = await executor.reconcile(request);
      assert.equal(reconciled.reused, true);
      assert.equal(dispatchCalls, 1);
      assert.equal(await readRef(fixture.barePath, targetRef), null, 'the timed-out write never landed');

      // The authoritative path still settles once the real write happened.
      const written = await reference.dispatch(request);
      assert.equal(written.status, 'succeeded');
      assert.equal(written.receiptId, fixture.commit);

      const converged = await executor.reconcile(request);
      assert.equal(converged.status, 'succeeded');
      assert.equal(converged.receiptId, fixture.commit);
      assert.equal(dispatchCalls, 1, 'convergence used reconcile only');
      // one read per reconciliation: retry execute(), explicit reconcile(), final reconcile()
      assert.equal(inspectCalls, 3);
      assert.equal((await ledger.operation(request.key))?.status, 'succeeded');
      assert.deepEqual(await ledger.budget('acct-git'), {
        account: 'acct-git',
        capMinor: 500,
        reservedMinor: 0,
        spentMinor: 120,
      });
    } finally {
      await f.teardown();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Webhook: real loopback server verifies the HMAC and sees the idempotency key
// ---------------------------------------------------------------------------

interface LoopbackServer {
  readonly endpoint: string;
  readonly requests: Array<{
    method: string;
    url: string;
    headers: IncomingMessage['headers'];
    body: string;
  }>;
  close(): Promise<void>;
}

type Handler = (request: {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
  response: ServerResponse;
}) => void | Promise<void>;

async function loopbackServer(handler: Handler): Promise<LoopbackServer> {
  const requests: LoopbackServer['requests'] = [];
  const server: Server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on('data', chunk => chunks.push(chunk as Buffer));
    incoming.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: incoming.method ?? 'GET', url: incoming.url ?? '/', headers: incoming.headers, body });
      void handler({
        method: incoming.method ?? 'GET',
        url: incoming.url ?? '/',
        headers: incoming.headers,
        body,
        response,
      });
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close(error => (error ? rejectPromise(error) : resolvePromise()));
      });
    },
  };
}

function jsonResponse(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

function webhookRequest(overrides: Partial<ExternalActionRequest> = {}): ExternalActionRequest {
  return {
    key: 'ext-op-webhook-1',
    externalRequestId: 'wh-req-1',
    authorizationId: 'auth-webhook-1',
    subject: 'agent-worker',
    taskId: 'task-002',
    domain: 'webhook',
    action: 'webhook.publish',
    scope: 'channel:release',
    budgetAccount: 'acct-webhook',
    amountMinor: 50,
    approvalId: 'appr-webhook',
    payload: { artifactSha256: 'e'.repeat(64), sourceRef: 'refs/heads/main' },
    ...overrides,
  };
}

const WEBHOOK_SECRET = 'unit-test-webhook-secret-0001';

test('webhook adapter signs the exact body with HMAC-SHA256 and passes the idempotency key through', async () => {
  const server = await loopbackServer(({ response }) => {
    jsonResponse(response, 200, { receiptId: 'wh-rcpt-1', settledMinor: 50 });
  });
  try {
    const adapter = createWebhookAuthorityAdapter({
      endpoint: server.endpoint,
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 5_000,
    });
    assert.equal(adapter.mode, 'live');
    assert.equal(adapter.domain, 'webhook');

    const request = webhookRequest();
    const result = await adapter.dispatch(request);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.receiptId, 'wh-rcpt-1');
    assert.equal(result.settledMinor, 50);

    assert.equal(server.requests.length, 1);
    const received = server.requests[0]!;
    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/');

    // The receiver recomputes the HMAC over the raw bytes it received.
    const expectedSignature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(received.body, 'utf8').digest('hex')}`;
    assert.equal(received.headers['x-aap-signature'], expectedSignature);
    assert.equal(received.headers['idempotency-key'], request.externalRequestId);
    assert.equal(received.headers['x-operation-key'], request.key);
    assert.equal(received.headers['x-approval-id'], request.approvalId);

    // A wrong secret must not verify, proving the signature is actually keyed.
    const forged = `sha256=${createHmac('sha256', 'another-secret-000000').update(received.body, 'utf8').digest('hex')}`;
    assert.notEqual(received.headers['x-aap-signature'], forged);

    const body = JSON.parse(received.body) as Record<string, unknown>;
    assert.equal(body.externalRequestId, request.externalRequestId);
    assert.equal(body.action, request.action);
    assert.equal(body.amountMinor, request.amountMinor);

    // inspect() must use GET (never POST) and sign the empty body.
    const inspected = await adapter.inspect(request.externalRequestId, request);
    assert.equal(server.requests.length, 2);
    const reconcileRequest = server.requests[1]!;
    assert.equal(reconcileRequest.method, 'GET');
    assert.equal(reconcileRequest.url, `/wh-req-1`);
    assert.equal(reconcileRequest.body, '');
    assert.equal(
      reconcileRequest.headers['x-aap-signature'],
      `sha256=${createHmac('sha256', WEBHOOK_SECRET).update('', 'utf8').digest('hex')}`,
    );
    assert.equal(inspected.status, 'unknown', 'a server without terminal status reconciles as unknown');

    // dry-run default: no network at all.
    const dry = createWebhookAuthorityAdapter({ endpoint: server.endpoint, secret: WEBHOOK_SECRET });
    assert.equal(dry.mode, 'dry-run');
    const before = server.requests.length;
    const dryResult = await dry.dispatch(request);
    assert.equal(dryResult.status, 'succeeded');
    assert.match(dryResult.receiptId ?? '', /^webhook:dryrun:[0-9a-f]{16}$/);
    assert.equal(server.requests.length, before, 'dry-run must not reach the network');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Webhook: 2xx without receiptId / timeout / 409 boundary table
// ---------------------------------------------------------------------------

test('webhook adapter never treats ambiguous answers as success', async () => {
  let behaviour: 'no-receipt' | 'timeout' | 'reject-409' | 'server-error' | 'not-json' = 'no-receipt';
  const server = await loopbackServer(async ({ response }) => {
    switch (behaviour) {
      case 'no-receipt':
        jsonResponse(response, 200, { status: 'ok' });
        return;
      case 'timeout':
        // Never answer: the adapter's AbortSignal must fire.
        return;
      case 'reject-409':
        jsonResponse(response, 409, { error: 'already rejected upstream' });
        return;
      case 'server-error':
        response.writeHead(503).end('unavailable');
        return;
      case 'not-json':
        response.writeHead(200, { 'content-type': 'text/html' }).end('<html>ok</html>');
        return;
    }
  });
  try {
    const adapter = createWebhookAuthorityAdapter({
      endpoint: server.endpoint,
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 300,
    });
    const request = webhookRequest();

    behaviour = 'no-receipt';
    const noReceipt = await adapter.dispatch(request);
    assert.equal(noReceipt.status, 'unknown', '2xx without receiptId must never be success');
    assert.match(noReceipt.reason ?? '', /receiptId/);

    behaviour = 'timeout';
    const timedOut = await adapter.dispatch(request);
    assert.equal(timedOut.status, 'unknown');
    assert.match(timedOut.reason ?? '', /超时|timeout|abort/i);

    behaviour = 'reject-409';
    const rejected = await adapter.dispatch(request);
    assert.equal(rejected.status, 'failed', '409 is an explicit rejection');
    assert.equal(rejected.settledMinor, 0);
    assert.match(rejected.reason ?? '', /409/);

    behaviour = 'server-error';
    const serverError = await adapter.dispatch(request);
    assert.equal(serverError.status, 'unknown', '5xx is ambiguous');

    behaviour = 'not-json';
    const notJson = await adapter.dispatch(request);
    assert.equal(notJson.status, 'unknown', 'a non-JSON 2xx proves nothing');

    // 422 is the other explicitly-rejecting status; every other 4xx stays unknown.
    const mappingAdapter = createWebhookAuthorityAdapter({
      endpoint: server.endpoint,
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 300,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        void init;
        return new Response(JSON.stringify({ error: 'nope' }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const unprocessable = await mappingAdapter.dispatch(request);
    assert.equal(unprocessable.status, 'failed');

    const other4xxAdapter = createWebhookAuthorityAdapter({
      endpoint: server.endpoint,
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 300,
      fetchImpl: (async () => new Response('denied', { status: 403 })) as typeof fetch,
    });
    const forbidden = await other4xxAdapter.dispatch(request);
    assert.equal(forbidden.status, 'unknown', '403 is not a definite rejection');

    // Network failure (no server) is unknown, never failed.
    const deadAdapter = createWebhookAuthorityAdapter({
      endpoint: 'http://127.0.0.1:1',
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 1_000,
    });
    const dead = await deadAdapter.dispatch(request);
    assert.equal(dead.status, 'unknown');

    // inspect() maps every anomaly to unknown too.
    behaviour = 'server-error';
    const inspectFailed = await adapter.inspect(request.externalRequestId, request);
    assert.equal(inspectFailed.status, 'unknown');
  } finally {
    await server.close();
  }
});

test('webhook adapter refuses insecure endpoints, embedded credentials and short secrets', () => {
  const base = { secret: WEBHOOK_SECRET, mode: 'live' as const };

  assert.throws(
    () => createWebhookAuthorityAdapter({ ...base, endpoint: 'http://example.com/hook' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalActionValidationError);
      assert.match((error as Error).message, /127\.0\.0\.1/);
      return true;
    },
  );
  assert.throws(
    () => createWebhookAuthorityAdapter({ ...base, endpoint: 'http://localhost:8080/hook' }),
    ExternalActionValidationError,
  );
  assert.throws(
    () => createWebhookAuthorityAdapter({ ...base, endpoint: 'http://user:pass@127.0.0.1:8080/hook' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalActionValidationError);
      assert.match((error as Error).message, /用户名或密码/);
      return true;
    },
  );
  assert.throws(
    () => createWebhookAuthorityAdapter({ ...base, endpoint: 'ftp://127.0.0.1/hook' }),
    ExternalActionValidationError,
  );
  assert.throws(
    () => createWebhookAuthorityAdapter({ endpoint: 'http://127.0.0.1:8080/hook', secret: 'too-short', mode: 'live' }),
    (error: unknown) => {
      assert.ok(error instanceof ExternalActionValidationError);
      assert.match((error as Error).message, /secret 长度至少 16/);
      return true;
    },
  );
  assert.throws(
    () => createWebhookAuthorityAdapter({ ...base, endpoint: 'not a url' }),
    ExternalActionValidationError,
  );

  // https endpoints are allowed without touching the network at construction.
  const https = createWebhookAuthorityAdapter({ ...base, endpoint: 'https://hooks.example.invalid/aap' });
  assert.equal(https.endpoint, 'https://hooks.example.invalid/aap');

  // Endpoint boundaries are checked in dry-run too: a non-loopback endpoint is
  // never acceptable just because the mode happens to be dry-run.
  assert.throws(
    () => createWebhookAuthorityAdapter({ endpoint: 'http://192.168.1.10/hook', secret: WEBHOOK_SECRET }),
    ExternalActionValidationError,
  );

  // Whitelist and domain fences.
  const adapter = createWebhookAuthorityAdapter({ endpoint: 'https://hooks.example.invalid/aap', secret: WEBHOOK_SECRET });
  assert.throws(() => adapter.validate(webhookRequest({ action: 'webhook.delete-all' })), ExternalActionValidationError);
  assert.throws(() => adapter.validate(webhookRequest({ domain: 'acp' })), ExternalActionValidationError);
  assert.throws(() => adapter.validate(webhookRequest({ key: '  ' })), ExternalActionValidationError);
  assert.throws(() => adapter.validate(webhookRequest({ amountMinor: 1.5 })), ExternalActionValidationError);
  assert.doesNotThrow(() => adapter.validate(webhookRequest({ action: 'webhook.notify' })));
});

// ---------------------------------------------------------------------------
// 6. Revocation: real PgLedger rejects reserve, execute reports blocked_ledger
// ---------------------------------------------------------------------------

test('revoked authorization is refused by reserve with zero external calls', { skip: skipPg }, async () => {
  const f = await pgFixture();
  const ledger = f.connect();
  const server = await loopbackServer(({ response }) => {
    jsonResponse(response, 200, { receiptId: 'must-never-happen', settledMinor: 10 });
  });
  try {
    await migrate(ledger.pool);
    await ledger.openBudget('acct-webhook', 300);
    await ledger.grant({
      authorizationId: 'auth-webhook-revoked',
      subject: 'agent-worker',
      action: 'webhook.publish',
      scope: 'channel:release',
      budgetAccount: 'acct-webhook',
    });

    const adapter = createWebhookAuthorityAdapter({
      endpoint: server.endpoint,
      secret: WEBHOOK_SECRET,
      mode: 'live',
      timeoutMs: 2_000,
    });
    let dispatchCalls = 0;
    const observed: ExternalActionAdapter = {
      id: adapter.id,
      domain: adapter.domain,
      mode: adapter.mode,
      validate: (r: ExternalActionRequest) => adapter.validate(r),
      async dispatch(r: ExternalActionRequest) {
        dispatchCalls += 1;
        return adapter.dispatch(r);
      },
      inspect: (id: string, r: ExternalActionRequest) => adapter.inspect(id, r),
    };
    const executor = createGuardedExternalExecutor({
      ledger,
      adapter: observed,
      approvalGate: approvedGate,
    });

    const request = webhookRequest({
      key: 'wh-revoked-op',
      externalRequestId: 'wh-revoked-req',
      authorizationId: 'auth-webhook-revoked',
      amountMinor: 10,
    });

    // A live, authorised write goes through first so the fenced state is real.
    const approvedRun = await executor.execute(request);
    assert.equal(approvedRun.status, 'succeeded');
    assert.equal(dispatchCalls, 1);
    assert.equal(server.requests.length, 1);

    // Revoke, then a brand new operation on the same authorization must be refused
    // at reserve time: zero network, zero external dispatch, zero reservation.
    await ledger.revoke('auth-webhook-revoked');
    const blockedRequest = webhookRequest({
      key: 'wh-revoked-op-2',
      externalRequestId: 'wh-revoked-req-2',
      authorizationId: 'auth-webhook-revoked',
      amountMinor: 10,
    });
    const blocked = await executor.execute(blockedRequest);
    assert.equal(blocked.status, 'blocked_ledger');
    assert.equal(blocked.reused, false);
    assert.match(blocked.reason ?? '', /撤销/);
    assert.equal(dispatchCalls, 1, 'no external call after revocation');
    assert.equal(server.requests.length, 1, 'no network request after revocation');
    assert.equal(await ledger.operation('wh-revoked-op-2'), null, 'nothing was reserved');
    assert.deepEqual(await ledger.budget('acct-webhook'), {
      account: 'acct-webhook',
      capMinor: 300,
      reservedMinor: 0,
      spentMinor: 10,
    });
  } finally {
    await server.close();
    await f.teardown();
  }
});

test('Git inspect() 遇到目标 ref 指向不同 commit 时返回 unknown，绝不误结算账本', { skip: skipPg }, async () => {
  const git = await gitFixture();
  const f = await pgFixture();
  try {
    const ledger = f.connect();
    await migrate(ledger.pool);
    await ledger.openBudget('acct-git-mismatch', 300);
    await ledger.grant({
      authorizationId: 'auth-git-mismatch',
      subject: 'agent-worker',
      action: 'git.push-ref',
      scope: 'repo:aap-bare',
      budgetAccount: 'acct-git-mismatch',
    });

    const adapter = await createGitAuthorityAdapter(gitOptions(git, { mode: 'live' }));
    const req = makeRequest({
      key: 'git-mismatch-op',
      externalRequestId: 'git-mismatch-req',
      authorizationId: 'auth-git-mismatch',
      budgetAccount: 'acct-git-mismatch',
      amountMinor: 50,
      payload: {
        artifactSha256: 'b'.repeat(64),
        sourceRef: 'refs/heads/main',
        commitIsh: git.commit,
      },
    });

    // 模拟外部状态：账本已登账 dispatching/unknown，但裸仓目标 ref 实际指向了 otherCommit。
    await ledger.reserve({
      key: req.key,
      authorizationId: req.authorizationId,
      subject: req.subject,
      action: req.action,
      scope: req.scope,
      budgetAccount: req.budgetAccount,
      amountMinor: req.amountMinor,
    });
    await ledger.dispatch(req.key, req.externalRequestId);
    await ledger.markUnknown(req.key, 'simulated timeout');
    await runTool('git', [`--git-dir=${git.barePath}`, 'update-ref', `refs/aap/ops/${req.externalRequestId}`, git.otherCommit], git.barePath);

    const executor = createGuardedExternalExecutor({
      ledger,
      adapter,
      approvalGate: approvedGate,
    });
    const reconciled = await executor.reconcile(req);
    assert.equal(reconciled.status, 'unknown', 'ref 指向不匹配 commit 时绝不能误判成功');
    assert.match(reconciled.reason ?? '', /不一致/);
    const op = await ledger.operation(req.key);
    assert.equal(op?.status, 'unknown', '账本必须保留 unknown 而非被误结算为 succeeded');
    assert.deepEqual(await ledger.budget('acct-git-mismatch'), {
      account: 'acct-git-mismatch',
      capMinor: 300,
      reservedMinor: 50,
      spentMinor: 0,
    });
  } finally {
    await f.teardown();
    await rm(git.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// PgLedger fixture (isolated schema per test, mirrors tests/external-action.test.ts)
// ---------------------------------------------------------------------------

async function pgFixture() {
  const schema = `aap_authority_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const opened: pg.Pool[] = [];
  const connect = () => {
    const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
    opened.push(pool);
    return new PgLedger(pool);
  };
  const teardown = async () => {
    const pools = opened.splice(0);
    await Promise.all(pools.map(pool => pool.end()));
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  };
  return { connect, teardown };
}
