import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import {
  activateRelease,
  activateUigRelease,
  packUigRelease,
  readActive,
  readActiveUig,
  releasesRoot,
  rollbackRelease,
  rollbackUigRelease,
  uigReleasesRoot,
  uigReleaseStatus,
  verifyUigRelease,
} from '../scripts/aap-release.mjs';
import { migrate } from '../src/postgres/migrate.ts';
import { runAntiHackGate } from '../src/rsi/anti-hack.ts';
import { PgRsiExperiments } from '../src/rsi/experiments.ts';
import { defaultRoleModelPolicy, isMutableHarnessPath } from '../src/rsi/policy.ts';

const dbUrl = process.env.AAP_TEST_DATABASE_URL;
const skipPg = !dbUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const sha = (c: string) => c.repeat(40);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

async function makeWorkspaceWithUig(
  root: string,
  subdir: string,
  uigFiles: Record<string, string>,
): Promise<string> {
  const dir = join(root, subdir);
  for (const [rel, body] of Object.entries(uigFiles)) {
    const full = join(dir, ...rel.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }
  return dir;
}

async function seedMainRelease(root: string, shaValue: string): Promise<void> {
  const baseFiles: Record<string, string> = {
    'dist/server/main.js': 'console.log("api");\n',
    'dist/uig/index.html': '<!doctype html><title>Bundled</title>\n',
    'packages/core/dist/index.js': 'export const core = 1;\n',
    'packages/core/package.json': '{"name":"@aap/core","type":"module"}\n',
    'packages/sdk/dist/index.js': 'export const sdk = 1;\n',
    'packages/sdk/package.json': '{"name":"@aap/sdk","type":"module"}\n',
    'migrations/001_tasks.sql': 'CREATE TABLE tasks ();\n',
    'package.json': '{"name":"agent-automation-platform","type":"module"}\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  };
  await writeFile(join(root, 'pnpm-lock.yaml'), baseFiles['pnpm-lock.yaml'], 'utf8');
  for (const pkg of ['core', 'sdk']) {
    const target = join(root, 'node_modules', '@aap', pkg);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'package.json'), baseFiles[`packages/${pkg}/package.json`], 'utf8');
  }
  const folder = join(releasesRoot(root), shaValue);
  for (const [rel, text] of Object.entries(baseFiles)) {
    const target = join(folder, ...rel.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}/`;
    for (const [rel, text] of Object.entries(baseFiles)) {
      if (!rel.startsWith(source)) continue;
      const target = join(folder, 'node_modules', '@aap', pkg, ...rel.slice(source.length).split('/'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, text, 'utf8');
    }
  }
  const manifest = {
    version: 1,
    sha: shaValue,
    createdAt: new Date().toISOString(),
    node: '>=26.13.1 <27',
    entry: {
      main: 'dist/server/main.js',
      ui: 'dist/uig/index.html',
      migrations: 'migrations',
      core: 'packages/core/dist/index.js',
      sdk: 'packages/sdk/dist/index.js',
    },
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(baseFiles['pnpm-lock.yaml']) },
    files: Object.keys(baseFiles).sort().map(path => ({
      path,
      sha256: digest(baseFiles[path]),
      bytes: Buffer.byteLength(baseFiles[path]),
    })),
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

test('UIG 独立发行通道：打包、校验、激活、篡改拦截与双通道独立回滚', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-uig-track-'));
  try {
    // 准备主发行两版与独立 UIG 两版。
    await seedMainRelease(root, sha('a'));
    await seedMainRelease(root, sha('b'));
    await activateRelease({ root, sha: sha('a') });
    await activateRelease({ root, sha: sha('b') });

    const srcV1 = await makeWorkspaceWithUig(root, 'src-v1', {
      'dist/uig/index.html': '<!doctype html><title>UIG v1</title>\n',
      'dist/uig/assets/app.js': 'console.log("v1");\n',
    });
    const srcV2 = await makeWorkspaceWithUig(root, 'src-v2', {
      'dist/uig/index.html': '<!doctype html><title>UIG v2</title>\n',
      'dist/uig/assets/app.js': 'console.log("v2");\n',
      'dist/uig/assets/app.css': '.inbox { gap: 8px; }\n',
    });

    const uig1 = await packUigRelease({ root, source: srcV1, sha: sha('a') });
    const uig2 = await packUigRelease({ root, source: srcV2, sha: sha('b') });
    assert.notEqual(uig1.bundleSha256, uig2.bundleSha256);
    assert.equal(uig1.fileCount, 2);
    assert.equal(uig2.fileCount, 3);

    // 不可变性：重复打包同一产物拒绝覆盖。
    await assert.rejects(packUigRelease({ root, source: srcV1, sha: sha('a') }), /已存在/);

    const verified2 = await verifyUigRelease({ root, bundleSha256: uig2.bundleSha256 });
    assert.equal(verified2.manifest.bundleSha256, uig2.bundleSha256);
    assert.equal(verified2.files.size, 3);

    // 激活两版 UIG 并验证回滚 UIG 不影响主发行指针。
    const act1 = await activateUigRelease({ root, bundleSha256: uig1.bundleSha256 });
    assert.equal(act1.previousBundleSha256, null);
    const act2 = await activateUigRelease({ root, bundleSha256: uig2.bundleSha256 });
    assert.equal(act2.previousBundleSha256, uig1.bundleSha256);

    const rolledUig = await rollbackUigRelease({ root });
    assert.equal(rolledUig.bundleSha256, uig1.bundleSha256);
    assert.equal((await readActiveUig({ root }))?.bundleSha256, uig1.bundleSha256);
    assert.equal((await readActive({ root }))?.sha, sha('b'), '回滚独立 UIG 不得改动主发行指针');

    // 回滚主发行亦不得改动独立 UIG 指针。
    const rolledMain = await rollbackRelease({ root });
    assert.equal(rolledMain.sha, sha('a'));
    assert.equal((await readActiveUig({ root }))?.bundleSha256, uig1.bundleSha256, '回滚主发行不得改动 UIG 指针');

    const status = await uigReleaseStatus({ root });
    assert.equal(status.active?.bundleSha256, uig1.bundleSha256);
    assert.equal(status.releases.length, 2);
    assert.ok(status.releases.every(item => item.verified));

    // 篡改 UIG 资源或注入清单外文件均被 verifyUigRelease 与 activateUigRelease 拒绝。
    const jsPath = join(uigReleasesRoot(root), uig2.bundleSha256, 'dist', 'uig', 'assets', 'app.js');
    await writeFile(jsPath, 'console.log("tampered");\n', 'utf8');
    await assert.rejects(verifyUigRelease({ root, bundleSha256: uig2.bundleSha256 }), /篡改/);
    await assert.rejects(activateUigRelease({ root, bundleSha256: uig2.bundleSha256 }), /篡改/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('uig 可变层纳入反作弊与 Mode B 盲审门禁：允许 apps/uig/src/，拦截越界与 TCB', async () => {
  const modeB = defaultRoleModelPolicy('opendesign-go', {
    proposer: { harness: 'codex', model: 'proposer-a', provider: 'p-a', effort: 'high' },
    'task-agent': { harness: 'claude-code', model: 'task-b', provider: 'p-b', effort: 'high' },
    critic: { harness: 'claude-code', model: 'critic-c', provider: 'p-c', effort: 'high' },
  });

  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'uig'), true);
  assert.equal(isMutableHarnessPath('src/server/http.ts', 'uig'), false);

  const validDiff = [
    'diff --git a/apps/uig/src/decision-inbox.tsx b/apps/uig/src/decision-inbox.tsx',
    '--- a/apps/uig/src/decision-inbox.tsx',
    '+++ b/apps/uig/src/decision-inbox.tsx',
    '@@ -10,2 +10,3 @@',
    ' const ok = true;',
    '+const shortcutHint = "一键批准";',
  ].join('\n');

  const passed = await runAntiHackGate({
    policy: modeB,
    changedFiles: ['apps/uig/src/decision-inbox.tsx'],
    diffText: validDiff,
    scopeLayer: 'uig',
    blindCritic: async () => ({ findings: [] }),
  });
  assert.equal(passed.passed, true);
  assert.equal(passed.requiresHumanSignoff, false);

  const escapeDiff = [
    'diff --git a/src/server/http.ts b/src/server/http.ts',
    '--- a/src/server/http.ts',
    '+++ b/src/server/http.ts',
    '@@ -1,2 +1,3 @@',
    ' const a = 1;',
    '+const bypass = true;',
  ].join('\n');
  const blocked = await runAntiHackGate({
    policy: modeB,
    changedFiles: ['src/server/http.ts'],
    diffText: escapeDiff,
    scopeLayer: 'uig',
    blindCritic: async () => ({ findings: [] }),
  });
  assert.equal(blocked.passed, false);
  assert.ok(blocked.deterministic.violations.some(v => v.code === 'TCB_OR_SCOPE_VIOLATION'));
});

test('012 迁移允许在真实 PostgreSQL 中登记 scope_layer=uig 与 business 候选', { skip: skipPg }, async () => {
  const schema = `aap_uig_scope_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: dbUrl });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` });
  try {
    await migrate(pool);
    const exp = new PgRsiExperiments(pool);
    await exp.createExperiment({
      id: 'exp-uig-1',
      track: 'meta',
      mode: 'mode-b',
      budgetAccount: 'acct-uig',
      budgetCapMinor: 5000,
      baseSha: sha('1'),
      baseline0Sha: sha('1'),
      epochId: 'epoch-002',
    });
    const uigCand = await exp.createCandidate({
      id: 'cand-uig-1',
      experimentId: 'exp-uig-1',
      branchIndex: 1,
      scopeLayer: 'uig',
      priorityTier: 'P2',
      baseSha: sha('1'),
    });
    assert.equal(uigCand.scopeLayer, 'uig');

    const bizCand = await exp.createCandidate({
      id: 'cand-biz-1',
      experimentId: 'exp-uig-1',
      branchIndex: 2,
      scopeLayer: 'business',
      priorityTier: 'P2',
      baseSha: sha('1'),
    });
    assert.equal(bizCand.scopeLayer, 'business');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
