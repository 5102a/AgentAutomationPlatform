import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import {
  activateRelease, packRelease, readActive, releaseStatus, releasesRoot, rollbackRelease,
  verifyRelease,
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
