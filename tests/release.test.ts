import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import {
  activateRelease, computeUigMetadata, packRelease, readActive, releaseStatus, releasesRoot,
  rollbackRelease, verifyRelease,
} from '../scripts/aap-release.mjs';

const sha = (c: string) => c.repeat(40);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// 发行内容完全由测试写入，摘要由 createHash 现算，不执行 Git 或其它系统命令。
const files: Record<string, string> = {
  'dist/server/main.js': 'console.log("api");\n',
  'dist/uig/index.html': '<!doctype html><title>AAP</title>\n',
  'packages/core/dist/index.js': 'export const core = 1;\n',
  'packages/core/package.json': '{"name":"@aap/core","type":"module"}\n',
  'packages/sdk/dist/index.js': 'export const sdk = 1;\n',
  'packages/sdk/package.json': '{"name":"@aap/sdk","type":"module"}\n',
  'migrations/001_tasks.sql': 'CREATE TABLE tasks ();\n',
  'package.json': '{"name":"agent-automation-platform","type":"module"}\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
};

// 共享运行根：同一依赖锁和实际安装的 @aap 包。
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'aap-release-'));
  await writeFile(join(root, 'pnpm-lock.yaml'), files['pnpm-lock.yaml'], 'utf8');
  for (const pkg of ['core', 'sdk']) {
    const target = join(root, 'node_modules', '@aap', pkg);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'package.json'), files[`packages/${pkg}/package.json`], 'utf8');
  }
  return root;
}

// 只允许删除本次 mkdtemp 在临时根内创建的目录，绝不覆盖用户文件。
async function dispose(root: string) {
  const base = await realpath(tmpdir());
  const actual = await realpath(root);
  const inside = actual !== base &&
    actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith('aap-release-')) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true });
}

async function writeRelease(root: string, shaValue: string) {
  const folder = join(releasesRoot(root), shaValue);
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  for (const [path, text] of Object.entries(files)) {
    await put(join(folder, ...path.split('/')), text);
  }
  // 固定 core/sdk 运行副本，校验会逐字节比对清单。
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}/`;
    for (const [path, text] of Object.entries(files)) {
      if (!path.startsWith(source)) continue;
      const target = join(folder, 'node_modules', '@aap', pkg, ...path.slice(source.length).split('/'));
      await put(target, text);
    }
  }
  const lock = files['pnpm-lock.yaml'];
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
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(lock) },
    files: Object.keys(files).sort().map(path => ({
      path,
      sha256: digest(files[path]),
      bytes: Buffer.byteLength(files[path]),
    })),
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

test('verify accepts a controlled release and pack still rejects invalid SHA', async () => {
  const root = await fixture();
  try {
    const manifest = await writeRelease(root, sha('a'));
    const verified = await verifyRelease({ root, sha: sha('a') });
    assert.equal(verified.manifest.sha, sha('a'));
    assert.equal(verified.files.size, manifest.files.length);
    assert.equal(verified.manifest.dependencyLock.path, 'pnpm-lock.yaml');
    assert.equal(verified.manifest.entry.core, 'packages/core/dist/index.js');
    assert.ok(manifest.files.every(file => /^[a-f0-9]{64}$/.test(file.sha256)));
    // 无效 SHA 在触碰 Git 之前就被拒绝，产品校验未放松。
    await assert.rejects(packRelease({ root, sha: 'bad' }), /40 位/);
  } finally {
    await dispose(root);
  }
});

test('tampered release is rejected and never becomes active', async () => {
  const root = await fixture();
  try {
    await writeRelease(root, sha('b'));
    await writeFile(join(releasesRoot(root), sha('b'), 'dist', 'server', 'main.js'),
      'console.log("tampered");\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('b') }), /篡改/);
    await assert.rejects(activateRelease({ root, sha: sha('b') }), /篡改/);
    assert.equal(await readActive({ root }), null);
    // 清单外文件同样视为篡改。
    await rm(join(releasesRoot(root), sha('b')), { recursive: true, force: true });
    await writeRelease(root, sha('b'));
    await writeFile(join(releasesRoot(root), sha('b'), 'dist', 'server', 'extra.js'),
      'export {};\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('b') }), /文件集合与清单不符/);
  } finally {
    await dispose(root);
  }
});

test('activation keeps the previous release selectable and rollback moves only the pointer', async () => {
  const root = await fixture();
  try {
    await writeRelease(root, sha('c'));
    await writeRelease(root, sha('d'));
    const first = await activateRelease({ root, sha: sha('c') });
    assert.deepEqual(await readActive({ root }), first);
    assert.equal(first.sha, sha('c'));
    assert.equal(first.previousSha, null);
    const second = await activateRelease({ root, sha: sha('d') });
    assert.equal(second.sha, sha('d'));
    assert.equal(second.previousSha, sha('c'));
    const status = await releaseStatus({ root });
    assert.equal(status.active?.sha, sha('d'));
    assert.equal(status.previous, sha('c'));
    assert.deepEqual(status.releases.map(item => item.sha).sort(), [sha('c'), sha('d')].sort());
    assert.ok(status.releases.every(item => item.verified));
    // 回滚只移动本机受控指针，旧发行仍在。
    const rolled = await rollbackRelease({ root });
    assert.equal(rolled.sha, sha('c'));
    assert.equal((await readActive({ root }))?.sha, sha('c'));
    assert.equal((await releaseStatus({ root })).releases.length, 2);
    // 回滚后再切回同一已验证发行是幂等的。
    assert.equal((await activateRelease({ root, sha: sha('c') })).sha, sha('c'));
  } finally {
    await dispose(root);
  }
});

// v2 追加的可变 Harness 层内容：通用 Memory 与一份 Skill，均为普通文件。
const variableFiles: Record<string, string> = {
  'harness/general/README.md': '# 通用可变脚手架层\n',
  'harness/general/memory/entries.json': '{"version":1,"entries":[]}\n',
  '.agents/skills/add-workflow/SKILL.md': '---\nname: add-workflow\n---\n',
};

// 同一套基础文件按指定清单版本落盘；v1 不含可变层，v2 额外登记 harness 与 skills。
async function writeReleaseVersion(root: string, shaValue: string, version: 1 | 2) {
  const folder = join(releasesRoot(root), shaValue);
  const contents = { ...files, ...(version === 2 ? variableFiles : {}) };
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  for (const [path, text] of Object.entries(contents)) {
    await put(join(folder, ...path.split('/')), text);
  }
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}/`;
    for (const [path, text] of Object.entries(files)) {
      if (!path.startsWith(source)) continue;
      const target = join(folder, 'node_modules', '@aap', pkg, ...path.slice(source.length).split('/'));
      await put(target, text);
    }
  }
  const entry: Record<string, string> = {
    main: 'dist/server/main.js',
    ui: 'dist/uig/index.html',
    migrations: 'migrations',
    core: 'packages/core/dist/index.js',
    sdk: 'packages/sdk/dist/index.js',
    ...(version === 2 ? { harness: 'harness', skills: '.agents/skills' } : {}),
  };
  const manifest = {
    version,
    sha: shaValue,
    createdAt: new Date().toISOString(),
    node: '>=26.13.1 <27',
    entry,
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(files['pnpm-lock.yaml']) },
    files: Object.keys(contents).sort().map(path => ({
      path,
      sha256: digest(contents[path]),
      bytes: Buffer.byteLength(contents[path]),
    })),
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

test('v2 manifests verify both variable layers while v1 manifests keep their old root set', async () => {
  const root = await fixture();
  try {
    await writeReleaseVersion(root, sha('e'), 1);
    const legacy = await verifyRelease({ root, sha: sha('e') });
    assert.equal(legacy.manifest.version, 1);
    assert.equal(legacy.files.size, Object.keys(files).length);

    const manifest = await writeReleaseVersion(root, sha('f'), 2);
    const current = await verifyRelease({ root, sha: sha('f') });
    const entry = current.manifest.entry;
    assert.equal(current.manifest.version, 2);
    assert.equal(entry.harness, 'harness');
    assert.equal(entry.skills, '.agents/skills');
    assert.equal(current.files.size, manifest.files.length);
    for (const key of Object.keys(variableFiles)) {
      assert.ok(current.files.has(key), `清单应登记 ${key}`);
    }

    // 只有部分可变根被声明时，另一层若仍留在发行目录就按清单外条目拒绝。
    const releaseFile = join(releasesRoot(root), sha('f'), 'release.json');
    const harnessOnly = manifest.files.filter(item => !item.path.startsWith('.agents/'));
    const { skills: _skills, ...entryWithoutSkills } = manifest.entry;
    await writeFile(releaseFile, `${JSON.stringify({ ...manifest, entry: entryWithoutSkills, files: harnessOnly }, null, 2)}\n`,
      'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('f') }), /清单外条目|文件集合与清单不符/);

    // 未知版本不得回落到 v1 或 v2 的校验路径。
    await writeFile(releaseFile, `${JSON.stringify({ ...manifest, version: 3 })}\n`, 'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('f') }), /与 SHA 不符/);
  } finally {
    await dispose(root);
  }
});

test('tampering inside the v2 variable layer is rejected', async () => {
  const root = await fixture();
  try {
    await writeReleaseVersion(root, sha('1'), 2);
    const entries = join(releasesRoot(root), sha('1'), 'harness', 'general', 'memory', 'entries.json');
    await writeFile(entries, '{"version":1,"entries":[{"id":"x"}]}\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('1') }), /篡改/);
    await assert.rejects(activateRelease({ root, sha: sha('1') }), /篡改/);
    assert.equal(await readActive({ root }), null);

    // 清单外的 Skill 文件同样算篡改。
    await rm(join(releasesRoot(root), sha('1')), { recursive: true, force: true });
    await writeReleaseVersion(root, sha('1'), 2);
    await mkdir(join(releasesRoot(root), sha('1'), '.agents', 'skills', 'extra'), { recursive: true });
    await writeFile(join(releasesRoot(root), sha('1'), '.agents', 'skills', 'extra', 'SKILL.md'),
      '---\nname: extra\n---\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: sha('1') }), /文件集合与清单不符/);
  } finally {
    await dispose(root);
  }
});

test('rollback from a v2 release returns to the untouched v1 release', async () => {
  const root = await fixture();
  try {
    await writeReleaseVersion(root, sha('2'), 1);
    await writeReleaseVersion(root, sha('3'), 2);
    const legacy = await activateRelease({ root, sha: sha('2') });
    assert.equal(legacy.sha, sha('2'));
    const current = await activateRelease({ root, sha: sha('3') });
    assert.equal(current.sha, sha('3'));
    assert.equal(current.previousSha, sha('2'));
    // 回滚只移动指针，v1 发行目录与可变层文件原样保留。
    const rolled = await rollbackRelease({ root });
    assert.equal(rolled.sha, sha('2'));
    assert.equal((await readActive({ root }))?.sha, sha('2'));
    const status = await releaseStatus({ root });
    assert.ok(status.releases.every(item => item.verified));
    assert.deepEqual(status.releases.map(item => item.sha).sort(), [sha('2'), sha('3')].sort());
    assert.equal(
      await readFile(join(releasesRoot(root), sha('3'), 'harness', 'general', 'memory', 'entries.json'), 'utf8'),
      variableFiles['harness/general/memory/entries.json'],
    );
  } finally {
    await dispose(root);
  }
});

// v2 独立 UIG 元数据回归用的静态资源样例。
const uigAssetFiles: Record<string, string> = {
  'dist/uig/assets/app.js': 'console.log("uig");\n',
  'dist/uig/assets/app.css': 'body { color: #111; }\n',
};

async function writeV2ReleaseWithUig(
  root: string,
  shaValue: string,
  extraFiles: Record<string, string> = uigAssetFiles,
) {
  const folder = join(releasesRoot(root), shaValue);
  const contents = { ...files, ...variableFiles, ...extraFiles };
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  for (const [path, text] of Object.entries(contents)) {
    await put(join(folder, ...path.split('/')), text);
  }
  for (const pkg of ['core', 'sdk']) {
    const source = `packages/${pkg}/`;
    for (const [path, text] of Object.entries(files)) {
      if (!path.startsWith(source)) continue;
      const target = join(folder, 'node_modules', '@aap', pkg, ...path.slice(source.length).split('/'));
      await put(target, text);
    }
  }
  const manifestFiles = Object.keys(contents).sort().map(path => ({
    path,
    sha256: digest(contents[path]),
    bytes: Buffer.byteLength(contents[path]),
  }));
  const uig = computeUigMetadata(manifestFiles);
  const manifest = {
    version: 2 as const,
    sha: shaValue,
    createdAt: new Date().toISOString(),
    node: '>=26.13.1 <27',
    entry: {
      main: 'dist/server/main.js',
      ui: 'dist/uig/index.html',
      migrations: 'migrations',
      core: 'packages/core/dist/index.js',
      sdk: 'packages/sdk/dist/index.js',
      harness: 'harness',
      skills: '.agents/skills',
    },
    uig,
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(files['pnpm-lock.yaml']) },
    files: manifestFiles,
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

test('v2 release uig metadata computes deterministic fileCount and bundleSha256', async () => {
  const root = await fixture();
  try {
    const manifest = await writeV2ReleaseWithUig(root, sha('7'));
    assert.equal(manifest.uig.entry, 'dist/uig/index.html');
    assert.equal(manifest.uig.fileCount, 3);
    assert.match(manifest.uig.bundleSha256, /^[a-f0-9]{64}$/);

    // 独立按排序路径与 SHA-256 汇总核对确定性，乱序或附带非 dist/uig/ 文件均不影响结果。
    const expectedHash = createHash('sha256')
      .update(`dist/uig/assets/app.css\0${digest(uigAssetFiles['dist/uig/assets/app.css'])}\n`)
      .update(`dist/uig/assets/app.js\0${digest(uigAssetFiles['dist/uig/assets/app.js'])}\n`)
      .update(`dist/uig/index.html\0${digest(files['dist/uig/index.html'])}\n`)
      .digest('hex');
    assert.equal(manifest.uig.bundleSha256, expectedHash);

    const reversed = computeUigMetadata([
      ...manifest.files.slice().reverse(),
      { path: 'dist/uig-legacy/ignored.js', sha256: digest('ignored\n') },
    ]);
    assert.deepEqual(reversed, manifest.uig);

    const verified = await verifyRelease({ root, sha: sha('7') });
    assert.deepEqual(verified.manifest.uig, manifest.uig);
  } finally {
    await dispose(root);
  }
});

test('tampering or missing assets under dist/uig is rejected by verifyRelease', async () => {
  const root = await fixture();
  const targetSha = sha('8');
  const folder = join(releasesRoot(root), targetSha);
  const reset = async () => {
    await rm(folder, { recursive: true, force: true });
    return writeV2ReleaseWithUig(root, targetSha);
  };
  try {
    // 1. 篡改 dist/uig/index.html。
    await reset();
    await writeFile(join(folder, 'dist', 'uig', 'index.html'), '<!doctype html><title>BAD</title>\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /篡改.*dist\/uig\/index\.html/);
    await assert.rejects(activateRelease({ root, sha: targetSha }), /篡改.*dist\/uig\/index\.html/);
    assert.equal(await readActive({ root }), null);

    // 2. 篡改 dist/uig/ 下 JS 与 CSS 静态资源。
    await reset();
    await writeFile(join(folder, 'dist', 'uig', 'assets', 'app.js'), 'console.log("bad");\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /篡改.*dist\/uig\/assets\/app\.js/);

    await reset();
    await writeFile(join(folder, 'dist', 'uig', 'assets', 'app.css'), 'body { color: red; }\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /篡改.*dist\/uig\/assets\/app\.css/);

    // 3. 缺失 dist/uig/ 下静态资源或出现清单外资源。
    await reset();
    await rm(join(folder, 'dist', 'uig', 'assets', 'app.css'));
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /缺失.*dist\/uig\/assets\/app\.css/);

    await reset();
    await writeFile(join(folder, 'dist', 'uig', 'assets', 'extra.js'), 'export {};\n', 'utf8');
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /文件集合与清单不符/);

    // 4. 即使同步改写 files 列表，未匹配 uig.bundleSha256 或 uig.fileCount 仍被 uig 校验拒绝。
    const baseManifest = await reset();
    const tamperedJs = 'console.log("repacked-without-uig-update");\n';
    await writeFile(join(folder, 'dist', 'uig', 'assets', 'app.js'), tamperedJs, 'utf8');
    const updatedFiles = baseManifest.files.map(item => (
      item.path === 'dist/uig/assets/app.js'
        ? { ...item, sha256: digest(tamperedJs), bytes: Buffer.byteLength(tamperedJs) }
        : item
    ));
    await writeFile(
      join(folder, 'release.json'),
      `${JSON.stringify({ ...baseManifest, files: updatedFiles }, null, 2)}\n`,
      'utf8',
    );
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /UIG 产物摘要不符/);

    const countManifest = await reset();
    await writeFile(
      join(folder, 'release.json'),
      `${JSON.stringify({ ...countManifest, uig: { ...countManifest.uig, fileCount: 2 } }, null, 2)}\n`,
      'utf8',
    );
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /UIG 文件数量与清单不符/);

    const badEntryManifest = await reset();
    await writeFile(
      join(folder, 'release.json'),
      `${JSON.stringify({ ...badEntryManifest, uig: { ...badEntryManifest.uig, entry: 'dist/server/main.js' } }, null, 2)}\n`,
      'utf8',
    );
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /UIG 入口无效/);

    const nullUigManifest = await reset();
    await writeFile(
      join(folder, 'release.json'),
      `${JSON.stringify({ ...nullUigManifest, uig: null }, null, 2)}\n`,
      'utf8',
    );
    await assert.rejects(verifyRelease({ root, sha: targetSha }), /UIG 元数据无效/);
  } finally {
    await dispose(root);
  }
});

test('legacy v1 and early v2 releases without uig field remain verifiable and rollbackable', async () => {
  const root = await fixture();
  try {
    await writeReleaseVersion(root, sha('4'), 1);
    await writeReleaseVersion(root, sha('5'), 2);
    const withUig = await writeV2ReleaseWithUig(root, sha('6'));

    const v1 = await verifyRelease({ root, sha: sha('4') });
    assert.equal(v1.manifest.version, 1);
    assert.equal(v1.manifest.uig, undefined);

    const earlyV2 = await verifyRelease({ root, sha: sha('5') });
    assert.equal(earlyV2.manifest.version, 2);
    assert.equal(earlyV2.manifest.uig, undefined);

    const currentV2 = await verifyRelease({ root, sha: sha('6') });
    assert.equal(currentV2.manifest.version, 2);
    assert.deepEqual(currentV2.manifest.uig, withUig.uig);

    // 从含 uig 的新 v2 回滚到不含 uig 的早期 v2（如 v6-v9）。
    await activateRelease({ root, sha: sha('5') });
    await activateRelease({ root, sha: sha('6') });
    const rolledToEarlyV2 = await rollbackRelease({ root });
    assert.equal(rolledToEarlyV2.sha, sha('5'));
    assert.equal((await readActive({ root }))?.sha, sha('5'));

    // 从含 uig 的新 v2 回滚到历史 v1。
    await activateRelease({ root, sha: sha('4') });
    await activateRelease({ root, sha: sha('6') });
    const rolledToV1 = await rollbackRelease({ root });
    assert.equal(rolledToV1.sha, sha('4'));
    assert.equal((await readActive({ root }))?.sha, sha('4'));

    const status = await releaseStatus({ root });
    assert.equal(status.releases.length, 3);
    assert.ok(status.releases.every(item => item.verified));
  } finally {
    await dispose(root);
  }
});

// ---------------------------------------------------------------------------
// 共享运行根只约束后端运行时依赖。
// 背景：M6 给 `apps/uig` 加了三/React Flow/Tailwind 等纯前端构建依赖，根
// `dependencies` 一个都没动，却让 v12–v14 三代主发行全部 `verify` 失败、无法回滚。
// 前端依赖打包进 `dist/uig/` 静态文件并在发行里逐字节固定，后端运行期零引用，
// 所以它们不应参与共享根断言；而后端运行时依赖的任何漂移仍必须 fail-closed。
// ---------------------------------------------------------------------------

const runtimePackageJson = `${JSON.stringify({
  name: 'agent-automation-platform',
  type: 'module',
  dependencies: {
    '@aap/core': 'workspace:*',
    '@aap/sdk': 'workspace:*',
    '@fastify/static': '10.1.12',
    fastify: '5.12.8',
    pg: '8.23.1',
    typebox: '1.4.7',
  },
  devDependencies: { typescript: '6.0.3', vite: '8.3.8' },
}, null, 2)}\n`;

// 与 pnpm v9 锁的真实层级一致：importers 下 2 空格、dependencies 4 空格、
// 包名 6 空格、specifier/version 8 空格。末尾的 snapshots 段让「运行时依赖的传递闭包」
// 也能展开：根 importer 只固定直接依赖，实际安装树还要靠快照里的依赖边才能核对。
const runtimeLock = [
  "lockfileVersion: '9.0'",
  '',
  'importers:',
  '',
  '  .:',
  '    dependencies:',
  "      '@aap/core':",
  '        specifier: workspace:*',
  '        version: link:packages/core',
  "      '@aap/sdk':",
  '        specifier: workspace:*',
  '        version: link:packages/sdk',
  "      '@fastify/static':",
  '        specifier: 10.1.12',
  '        version: 10.1.12',
  '      fastify:',
  '        specifier: 5.12.8',
  '        version: 5.12.8',
  '      pg:',
  '        specifier: 8.23.1',
  '        version: 8.23.1',
  '      typebox:',
  '        specifier: 1.4.7',
  '        version: 1.4.7',
  '    devDependencies:',
  "      typescript:",
  '        specifier: 6.0.3',
  '        version: 6.0.3',
  '      vite:',
  '        specifier: 8.3.8',
  '        version: 8.3.8(@types/node@26.6.6)',
  '',
  '  apps/uig:',
  '    dependencies:',
  '      three:',
  '        specifier: 0.187.0',
  '        version: 0.187.0',
  '',
  'snapshots:',
  '',
  "  '@fastify/send@4.2.1': {}",
  '',
  "  '@fastify/static@10.1.12':",
  '    dependencies:',
  "      '@fastify/send': 4.2.1",
  '',
  '  fastify@5.12.8: {}',
  '',
  '  pg@8.23.1: {}',
  '',
  '  typebox@1.4.7: {}',
  '',
].join('\n');

// 只有前端 importer 与根 devDependencies 变动：运行时依赖逐项相同。
// 同时改掉前端侧的传递依赖快照（three 的依赖边），证明闭包比对也只看运行时那棵子树。
const frontendOnlyLock = runtimeLock
  .replace('        version: 8.3.8(@types/node@26.6.6)', '        version: 8.4.0(@types/node@26.6.6)')
  .replace(
    ['      three:', '        specifier: 0.187.0', '        version: 0.187.0', ''].join('\n'),
    ['      three:', '        specifier: 0.188.0', '        version: 0.188.0', '',
      '      "@xyflow/react":', '        specifier: 12.12.1', '        version: 12.12.1', ''].join('\n'),
  )
  .replace('  typebox@1.4.7: {}\n', [
    '  typebox@1.4.7: {}',
    '',
    '  three@0.188.0:',
    '    dependencies:',
    '      "@monogrid/gainmap-js": 3.7.3(three@0.188.0)',
    '      three-mesh-bvh: 0.9.2(three@0.188.0)',
    '',
  ].join('\n'));

const frontendOnlyPackageJson = runtimePackageJson.replace(
  '"vite": "8.3.8"', '"vite": "8.4.0"');

// 派生出一份根 dependencies 变了版本的锁与清单，用于验证后端漂移仍被拒绝。
function bumpRuntimeDependency(name: string, from: string, to: string) {
  const marker = `      ${name}:\n        specifier: ${from}\n        version: ${from}`;
  const replaced = `      ${name}:\n        specifier: ${to}\n        version: ${to}`;
  assert.ok(runtimeLock.includes(marker), `夹具应包含 ${name}@${from}`);
  return {
    lock: runtimeLock.replace(marker, replaced),
    packageJson: runtimePackageJson.replace(`"${name}": "${from}"`, `"${name}": "${to}"`),
  };
}

// 把发行目录自带的 package.json / pnpm-lock.yaml 一并登记进清单，
// 否则文件集合核对会先失败，测不到共享根断言。
async function writeReleaseWithRuntimeLock(
  root: string, shaValue: string, packageJson: string, lockfile: string,
) {
  const folder = join(releasesRoot(root), shaValue);
  const contents: Record<string, string> = {
    ...files, 'package.json': packageJson, 'pnpm-lock.yaml': lockfile,
  };
  const put = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, 'utf8');
  };
  for (const [path, text] of Object.entries(contents)) {
    await put(join(folder, ...path.split('/')), text);
  }
  for (const pkg of ['core', 'sdk']) {
    for (const [path, text] of Object.entries(files)) {
      if (!path.startsWith(`packages/${pkg}/`)) continue;
      await put(join(folder, 'node_modules', '@aap', pkg,
        ...path.slice(`packages/${pkg}/`.length).split('/')), text);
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
    dependencyLock: { path: 'pnpm-lock.yaml', sha256: digest(lockfile) },
    files: Object.keys(contents).sort().map(path => ({
      path,
      sha256: digest(contents[path]),
      bytes: Buffer.byteLength(contents[path]),
    })),
  };
  await writeFile(join(folder, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

// 共享运行根只换锁与清单，不动 node_modules：@aap 包仍在，漂移只发生在依赖声明上。
async function writeSharedRoot(root: string, packageJson: string, lockfile: string) {
  await writeFile(join(root, 'package.json'), packageJson, 'utf8');
  await writeFile(join(root, 'pnpm-lock.yaml'), lockfile, 'utf8');
}

test('frontend-only or devDependency lock drift keeps a historical release verifiable and rollbackable', async () => {
  const root = await fixture();
  try {
    // 发行打包时根锁 = runtimeLock；此后前端依赖升级（M6 的真实情形）。
    await writeReleaseWithRuntimeLock(root, sha('9'), runtimePackageJson, runtimeLock);
    await writeReleaseWithRuntimeLock(root, sha('a'),
      frontendOnlyPackageJson, frontendOnlyLock);
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    // 前置断言：两份锁全文确实不同，用例测的是指纹而不是「锁恰好一样」。
    assert.notEqual(frontendOnlyLock, runtimeLock);
    assert.notEqual(frontendOnlyPackageJson, runtimePackageJson);

    // 共享根换成前端漂移后的锁：历史主发行仍须 verify 通过并可安全回滚。
    // 锁全文已变（前端 importer + devDependencies + three 的传递边），
    // 若判据仍是整份锁逐字节比对，这一步就会失败——这正是本用例要守住的行为。
    await writeSharedRoot(root, frontendOnlyPackageJson, frontendOnlyLock);
    const verified = await verifyRelease({ root, sha: sha('9') });
    assert.equal(verified.manifest.sha, sha('9'));

    // 先激活旧发行、再把指针切到新发行，`previousSha` 才会指向旧发行。
    await activateRelease({ root, sha: sha('9') });
    await activateRelease({ root, sha: sha('a') });
    const rolled = await rollbackRelease({ root });
    assert.equal(rolled.sha, sha('9'));
    assert.equal((await readActive({ root }))?.sha, sha('9'));
    const status = await releaseStatus({ root });
    assert.deepEqual(status.releases.map(item => item.sha).sort(), [sha('9'), sha('a')].sort());
    assert.ok(status.releases.every(item => item.verified));
  } finally {
    await dispose(root);
  }
});

test('a runtime dependency version drift is rejected and names the offending package', async () => {
  const root = await fixture();
  try {
    await writeReleaseWithRuntimeLock(root, sha('b'), runtimePackageJson, runtimeLock);
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    // 基线：运行时依赖一致时通过。
    assert.equal((await verifyRelease({ root, sha: sha('b') })).manifest.sha, sha('b'));

    // 后端运行时依赖换版本（pg 8.23.1 → 8.24.0）：必须 fail-closed，并点名 pg 与两个版本。
    const bumped = bumpRuntimeDependency('pg', '8.23.1', '8.24.0');
    await writeSharedRoot(root, bumped.packageJson, bumped.lock);
    await assert.rejects(verifyRelease({ root, sha: sha('b') }),
      /运行时依赖与发行不一致.*pg.*8\.23\.1.*8\.24\.0/s);
    await assert.rejects(activateRelease({ root, sha: sha('b') }), /运行时依赖与发行不一致/);
    assert.equal(await readActive({ root }), null);

    // 新增一个后端运行时依赖同样算漂移，错误信息点名新包。
    const added = runtimeLock.replace('      typebox:\n        specifier: 1.4.7',
      '      undici:\n        specifier: 7.16.0\n        version: 7.16.0\n      typebox:\n        specifier: 1.4.7');
    const addedPackageJson = runtimePackageJson.replace('"typebox": "1.4.7"',
      '"typebox": "1.4.7",\n    "undici": "7.16.0"');
    await writeSharedRoot(root, addedPackageJson, added);
    await assert.rejects(verifyRelease({ root, sha: sha('b') }),
      /运行时依赖与发行不一致.*undici/s);

    // 删除一个后端运行时依赖也拒绝：方向无关，映射不一致就 fail-closed。
    // 清单经 JSON 解析再序列化，避免手工删行留下语法错误——那样指纹不可比，
    // 会错误地落到逐字节比对分支，测不到「删除依赖被点名」这条判据。
    const removed = runtimeLock.replace(
      ['      typebox:', '        specifier: 1.4.7', '        version: 1.4.7', ''].join('\n'), '');
    const removedBase = JSON.parse(runtimePackageJson);
    delete removedBase.dependencies.typebox;
    const removedPackageJson = `${JSON.stringify(removedBase, null, 2)}\n`;
    await writeSharedRoot(root, removedPackageJson, removed);
    await assert.rejects(verifyRelease({ root, sha: sha('b') }),
      /运行时依赖与发行不一致.*typebox/s);

    // 恢复一致的共享根后重新通过，证明失败来自漂移本身。
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('b') })).manifest.sha, sha('b'));
  } finally {
    await dispose(root);
  }
});

test('a transitive runtime dependency drift is rejected even when the root importer is unchanged', async () => {
  const root = await fixture();
  try {
    await writeReleaseWithRuntimeLock(root, sha('d'), runtimePackageJson, runtimeLock);
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('d') })).manifest.sha, sha('d'));

    // 根 importer 一个字节不动，只把 `@fastify/static` 的传递依赖 `@fastify/send`
    // 换成 5.0.0：共享根实际安装的运行时树已经和发行锁不同，必须拒绝。
    const bumpedTransitive = runtimeLock
      .replace("      '@fastify/send': 4.2.1", "      '@fastify/send': 5.0.0")
      .replace("  '@fastify/send@4.2.1': {}", "  '@fastify/send@5.0.0': {}");
    await writeSharedRoot(root, runtimePackageJson, bumpedTransitive);
    // 错误必须来自闭包这一层：直接依赖段未变时不应退化成「直接依赖不一致」。
    await assert.rejects(verifyRelease({ root, sha: sha('d') }),
      /传递依赖.*@fastify\/send/s);

    // 新增一条传递依赖边同样拒绝。
    const extraEdge = runtimeLock.replace('  pg@8.23.1: {}', [
      '  pg@8.23.1:',
      '    dependencies:',
      '      pg-pool: 3.14.0(pg@8.23.1)',
      '',
      '  pg-pool@3.14.0(pg@8.23.1):',
      '    dependencies:',
      '      pg: 8.23.1',
    ].join('\n'));
    await writeSharedRoot(root, runtimePackageJson, extraEdge);
    await assert.rejects(verifyRelease({ root, sha: sha('d') }), /传递依赖.*pg/s);

    // 恢复一致后重新通过。
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('d') })).manifest.sha, sha('d'));
  } finally {
    await dispose(root);
  }
});

test('an unparseable lock or missing root importer falls back to byte comparison and fails closed', async () => {
  const root = await fixture();
  try {
    await writeReleaseWithRuntimeLock(root, sha('c'), runtimePackageJson, runtimeLock);
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('c') })).manifest.sha, sha('c'));

    // 共享根锁没有根 importer 的 dependencies 块，无法算出运行时指纹：
    // 必须回落到整份锁的逐字节比对，而两份内容不同 → 拒绝（绝不因解析失败而放行）。
    const withoutRootDeps = runtimeLock.replace(/^ {4}dependencies:$/m, '    peerDependencies:');
    await writeSharedRoot(root, runtimePackageJson, withoutRootDeps);
    await assert.rejects(verifyRelease({ root, sha: sha('c') }), /依赖锁与发行不一致/);

    // 锁被截断/损坏：同样不能解析出可比的指纹，按 fail-closed 拒绝。
    await writeSharedRoot(root, runtimePackageJson, 'not a lockfile\n');
    await assert.rejects(verifyRelease({ root, sha: sha('c') }), /依赖锁与发行不一致/);

    // 锁只剩根 importer 一段，缺 snapshots：直接依赖能算，但传递闭包展开不了。
    // 无法证明实际安装的运行时树与发行一致，必须拒绝，而不是跳过闭包这一层。
    const truncated = runtimeLock.slice(0, runtimeLock.indexOf('  apps/uig:'));
    assert.ok(truncated.includes('      pg:\n'), '截断点应保留根 importer 的直接依赖');
    assert.ok(!truncated.includes('snapshots:'), '截断后应缺少 snapshots 段');
    await writeSharedRoot(root, runtimePackageJson, truncated);
    await assert.rejects(verifyRelease({ root, sha: sha('c') }), /依赖快照无法核对（锁不完整）/);

    // 共享根 package.json 不可解析、但锁与发行逐字节相同：实际安装树由锁决定，
    // 锁相同就证明安装树是发行当时那一份，因此放行（不因清单损坏而误拒）。
    await writeSharedRoot(root, '{ broken json', runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('c') })).manifest.sha, sha('c'));

    // 恢复一致后重新通过。
    await writeSharedRoot(root, runtimePackageJson, runtimeLock);
    assert.equal((await verifyRelease({ root, sha: sha('c') })).manifest.sha, sha('c'));
  } finally {
    await dispose(root);
  }
});
