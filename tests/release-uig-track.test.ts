import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

// 锚定用例与发行脚本用同一套证据标准：来源必须是真实提交且工作区干净。
// 脚本要求 AAP_RSI_GIT（Windows 另需 AAP_RSI_PYTHONW）为绝对路径，缺失时跳过，
// 不让用例在没有 Git 的环境里给出"通过"的假结论。
const gitBin = process.env.AAP_RSI_GIT ?? '';
const pythonwBin = process.env.AAP_RSI_PYTHONW ?? '';
const gitToolsReady = isAbsolute(gitBin) && existsSync(gitBin) &&
  (process.platform !== 'win32' || (isAbsolute(pythonwBin) && existsSync(pythonwBin)));
const skipGit = gitToolsReady
  ? false
  : 'Set AAP_RSI_GIT（Windows 另需 AAP_RSI_PYTHONW）to absolute executables';

const LAUNCHER = fileURLToPath(new URL('../scripts/windows.pyw', import.meta.url));

function runGitTool(args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(gitBin, args, {
      cwd,
      // 与脚本一致：外部 GIT_ 环境不得改变测试仓库的行为。
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        GIT_TERMINAL_PROMPT: '0',
      },
      timeout: 60_000,
      windowsHide: true,
      shell: false,
      encoding: 'utf8',
    }, (error, stdout) => {
      if (error) rejectPromise(error);
      else resolvePromise(stdout);
    });
  });
}

// runGit 只借受控根里的启动器隐藏控制台，从仓库原样复制一份，
// 使临时发行根具备与线上相同的可信启动器；来源检出仍是独立临时仓库。
async function seedLauncher(root: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const target = join(root, 'scripts', 'windows.pyw');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await readFile(LAUNCHER));
}

// 干净临时 Git 仓库：提交后的 HEAD 即合法来源 SHA，工作区无未提交改动。
async function makeGitSource(
  root: string,
  subdir: string,
  uigFiles: Record<string, string>,
): Promise<{ dir: string; head: string }> {
  const dir = join(root, subdir);
  await mkdir(dir, { recursive: true });
  for (const [rel, body] of Object.entries({ 'apps/uig/package.json': '{}\n', ...uigFiles })) {
    const full = join(dir, ...rel.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }
  await runGitTool(['init', '-q'], dir);
  await runGitTool(['add', '--', '.'], dir);
  await runGitTool([
    '-c', 'user.email=aap-test@example.invalid',
    '-c', 'user.name=AAP UIG Test',
    '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'uig fixture',
  ], dir);
  return { dir, head: (await runGitTool(['rev-parse', 'HEAD'], dir)).trim() };
}

async function makePlainSource(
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

// 独立 UIG 发行目录数量：被拒绝的打包不得留下任何已落盘发行。
async function countUigReleases(root: string): Promise<number> {
  const entries = await readdir(uigReleasesRoot(root), { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).length;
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

test('UIG 独立发行通道：打包、校验、激活、篡改拦截与双通道独立回滚', { skip: skipGit }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-uig-track-'));
  try {
    await seedLauncher(root);
    // 准备主发行两版与独立 UIG 两版。
    await seedMainRelease(root, sha('a'));
    await seedMainRelease(root, sha('b'));
    await activateRelease({ root, sha: sha('a') });
    await activateRelease({ root, sha: sha('b') });

    const v1 = await makeGitSource(root, 'src-v1', {
      'dist/uig/index.html': '<!doctype html><title>UIG v1</title>\n',
      'dist/uig/assets/app.js': 'console.log("v1");\n',
    });
    const v2 = await makeGitSource(root, 'src-v2', {
      'dist/uig/index.html': '<!doctype html><title>UIG v2</title>\n',
      'dist/uig/assets/app.js': 'console.log("v2");\n',
      'dist/uig/assets/app.css': '.inbox { gap: 8px; }\n',
    });

    const uig1 = await packUigRelease({ root, source: v1.dir, sha: v1.head });
    const uig2 = await packUigRelease({ root, source: v2.dir, sha: v2.head });
    assert.notEqual(uig1.bundleSha256, uig2.bundleSha256);
    assert.equal(uig1.fileCount, 2);
    assert.equal(uig2.fileCount, 3);
    // 打包结果记录来源提交，激活后状态可追溯。
    assert.equal(uig1.sourceSha, v1.head);

    // 不可变性：重复打包同一产物拒绝覆盖。
    await assert.rejects(packUigRelease({ root, source: v1.dir, sha: v1.head }), /已存在/);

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
    // 带 --sha 打包并激活的发行来源已锚定，状态不再给出未锚定提示。
    assert.equal(status.active?.sourceSha, v1.head);
    assert.equal(status.sourceAnchored, true);
    assert.equal(status.sourceNotice, null);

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

test('packUigRelease 拒绝与 HEAD 不符的来源 SHA（脏改动不得伪装成合法提交）', { skip: skipGit }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-uig-anchor-'));
  try {
    await seedLauncher(root);
    const source = await makePlainSource(root, 'src-plain', {
      'dist/uig/index.html': '<!doctype html><title>UIG plain</title>\n',
    });
    const v1 = await makeGitSource(root, 'src-v1', {
      'dist/uig/index.html': '<!doctype html><title>UIG v1</title>\n',
    });
    const v2 = await makeGitSource(root, 'src-v2', {
      'dist/uig/index.html': '<!doctype html><title>UIG v2</title>\n',
    });
    const other = (await runGitTool(['rev-parse', 'HEAD'], v2.dir)).trim();
    assert.notEqual(other, v1.head);

    // 1. 合法格式但不是源检出 HEAD 的 SHA 一律拒绝，且不产生任何发行目录。
    await assert.rejects(
      packUigRelease({ root, source: v1.dir, sha: other }),
      /HEAD 不符/,
    );
    assert.equal(await countUigReleases(root), 0);
    // 尚未提交的 40 位伪 SHA 同样无法通过：它必然不等于 HEAD。
    await assert.rejects(packUigRelease({ root, source: v1.dir, sha: sha('f') }), /HEAD 不符/);

    // 2. 非 Git 工作区无法证明来源，带 --sha 直接拒绝，不允许按裸目录打包。
    await assert.rejects(packUigRelease({ root, source: source, sha: v1.head }), /不是 Git 工作区/);
    // 省略 --sha 的非 Git 目录仍然允许（兼容历史手工打包），但状态明示来源未锚定。
    const plain = await packUigRelease({ root, source });
    assert.equal(plain.sourceSha, null);
    const activated = await activateUigRelease({ root, bundleSha256: plain.bundleSha256 });
    assert.equal(activated.sourceSha, null);
    const status = await uigReleaseStatus({ root });
    assert.equal(status.sourceAnchored, false);
    assert.equal(status.sourceNotice, '来源未锚定');
    // 向后兼容：原有字段形状不变。
    assert.equal(status.previous, null);
    assert.equal(status.releases.length, 1);
    assert.deepEqual(status.releases[0], { bundleSha256: plain.bundleSha256, verified: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('packUigRelease 拒绝脏工作区：未提交改动或未跟踪文件即使 HEAD 一致也不打包', { skip: skipGit }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-uig-dirty-'));
  try {
    await seedLauncher(root);
    const source = await makeGitSource(root, 'src-dirty', {
      'dist/uig/index.html': '<!doctype html><title>UIG v1</title>\n',
      'dist/uig/assets/app.js': 'console.log("v1");\n',
    });

    // 1. 已跟踪文件被改写：HEAD 未变，但内容不再等于提交。
    await writeFile(join(source.dir, 'dist', 'uig', 'index.html'),
      '<!doctype html><title>UIG dirty</title>\n', 'utf8');
    await assert.rejects(
      packUigRelease({ root, source: source.dir, sha: source.head }),
      /不是干净状态/,
    );
    // 省略 --sha 的同一份脏源头同样拒绝：不能把改动当成未锚定发行绕过。
    await assert.rejects(packUigRelease({ root, source: source.dir }), /不是干净状态/);
    assert.equal(await countUigReleases(root), 0);

    // 2. 恢复改动后仅剩未跟踪文件，也必须拒绝（--untracked-files=all）。
    await runGitTool(['checkout', '--', '.'], source.dir);
    assert.equal((await runGitTool(['status', '--porcelain'], source.dir)).trim(), '');
    await writeFile(join(source.dir, 'dist', 'uig', 'assets', 'extra.js'), 'export {};\n', 'utf8');
    await assert.rejects(
      packUigRelease({ root, source: source.dir, sha: source.head }),
      /不是干净状态/,
    );

    // 3. 清理未跟踪文件后同一提交可以正常打包，证明拒绝来自脏状态而非其它前置。
    await rm(join(source.dir, 'dist', 'uig', 'assets', 'extra.js'));
    const packed = await packUigRelease({ root, source: source.dir, sha: source.head });
    assert.equal(packed.sourceSha, source.head);
    assert.equal(packed.fileCount, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
