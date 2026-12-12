// Immutable payload receipts and local activation recovery. Callers hold the update lease.
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const info = path => lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

export function validateManifest(manifest, tag) {
  if (manifest?.schemaVersion !== 1 || (manifest.minReaderVersion ?? 1) > 1 ||
      !namePattern.test(manifest.release ?? '') || (tag && manifest.release !== tag)) {
    throw new Error('发行清单格式或标签不符。');
  }
  if (!/^[a-f0-9]{40}$/.test(manifest.gitSha)) throw new Error('发行提交无效。');
  const c = manifest.components;
  for (const group of [c.mcp, c.extension, c.skill]) {
    for (const key of Object.keys(group)) if (!namePattern.test(key)) throw new Error('组件名无效。');
  }
  for (const { dir, entry } of Object.values(c.mcp)) {
    if (!namePattern.test(dir ?? '') || !namePattern.test(entry ?? '')) throw new Error('MCP 组件路径无效。');
  }
  for (const entry of [c.cli, ...Object.values(c.mcp), ...Object.values(c.extension), ...Object.values(c.skill)]) {
    if (entry.asset === '' && entry === c.cli && entry.bytes === 0) continue; // local --only
    if (!namePattern.test(entry.asset ?? '') || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !entry.version) throw new Error('发行资产元数据无效。');
  }
}

// Archive timestamps and entry order do not identify component content.
async function digest(root) {
  const hash = createHash('sha256');
  async function visit(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      const file = join(dir, name);
      const stat = await lstat(file);
      const rel = prefix + name;
      if (stat.isDirectory()) await visit(file, rel + '/');
      else if (stat.isFile()) hash.update(JSON.stringify([rel, stat.size])).update(await readFile(file));
      else if (stat.isSymbolicLink()) hash.update(JSON.stringify([rel, await readlink(file)]));
      else throw new Error('快照含不支持的文件类型');
    }
  }
  await visit(root, '');
  return hash.digest('hex');
}

function components(c) {
  return [
    ['platform', c.cli, 'package.json', 'dist/cli/index.js'],
    ...Object.entries(c.mcp).map(([key, item]) => ['mcp/' + key, item, 'mcp/' + item.dir + '/mcp.json', 'mcp/' + item.dir + '/' + item.entry]),
    ...Object.entries(c.extension).map(([key, item]) => ['extensions/' + key, item, 'manifest.json']),
    ...Object.entries(c.skill).map(([key, item]) => ['skills/' + key, item, 'skill.json', 'SKILL.md']),
  ];
}

export async function inspect(dir, manifest) {
  const hashes = {};
  for (const [key, entry, metadata, executable] of components(manifest.components)) {
    const root = join(dir, key);
    if (!await info(root)) continue;
    if ((await json(join(root, metadata))).version !== entry.version ||
        (executable && !(await info(join(root, executable)))?.isFile())) {
      throw new Error('快照组件版本或入口不符：' + key);
    }
    hashes[key] = await digest(root);
  }
  return hashes;
}

export async function verifySnapshot(dir, release, gitSha) {
  const manifest = await json(join(dir, 'release-manifest.json'));
  validateManifest(manifest, release);
  const receipt = await json(join(dir, 'integrity.json'));
  if (manifest.gitSha !== gitSha || receipt.manifest !== JSON.stringify(manifest)) {
    throw new Error('快照清单校验失败：' + release);
  }
  const hashes = await inspect(dir, manifest);
  const pending = join(dir, '.adding.json');
  if (await info(pending)) {
    // Only missing groups are ever added. A crash may have committed a subset of them.
    const adding = await json(pending);
    for (const [key, hash] of Object.entries(adding.hashes)) {
      if (hashes[key] === hash && !receipt.hashes[key]) {
        receipt.hashes[key] = hash;
        receipt.payloads[key] = adding.payloads[key];
      }
    }
    await atomicWriteJson(join(dir, 'integrity.json'), receipt, { backupLastGood: false });
    await rm(pending);
  }
  if (Object.keys(hashes).length !== Object.keys(receipt.hashes).length ||
      Object.keys(hashes).some(key => hashes[key] !== receipt.hashes[key])) throw new Error('快照完整性校验失败：' + release);
  return { ...receipt, manifest };
}

const groupFor = key => key === 'platform' ? 'cli' : key.split('/')[0].replace(/s$/, '');
export async function sourceSnapshots(home, current) {
  const result = {};
  const verified = new Map();
  for (const [group, release] of Object.entries(current?.sources ?? {})) {
    if (!namePattern.test(release)) throw new Error('组件来源快照无效');
    const dir = join(home, 'snapshots', release);
    if (!verified.has(release)) {
      const { gitSha } = await json(join(dir, 'release-manifest.json'));
      verified.set(release, await verifySnapshot(dir, release, gitSha));
    }
    result[group] = { ...verified.get(release), dir };
  }
  return result;
}

export async function saveActivation(dir, current) {
  await atomicWriteJson(join(dir, 'activation.json'), current, { backupLastGood: false });
}

export async function matchesActive(home, dir, receipt, selected) {
  try {
    const { hashes, manifest } = receipt;
    let checkedShared = false;
    for (const [key, item] of components(manifest.components)) {
      if (!selected.has(groupFor(key))) continue;
      if (!hashes[key]) return false;
      if (key === 'platform') {
        const shim = join(home, 'bin', process.platform === 'win32' ? 'aap.cmd' : 'aap');
        if (!(await info(shim))?.isFile() || await realpath(join(home, 'current/platform')) !== await realpath(join(dir, key))) return false;
      } else if (key.startsWith('mcp/')) {
        if (!checkedShared) {
          const active = join(home, 'current/mcp');
          const source = join(dir, key, 'mcp');
          for (const file of ['hub.mjs', 'catalog.mjs', 'clients.mjs', 'supervisor.mjs', 'stdio.pyw']) {
            if (!(await readFile(join(active, file))).equals(await readFile(join(source, file)))) return false;
          }
          if (await digest(join(active, 'shared')) !== await digest(join(source, 'shared'))) return false;
          checkedShared = true;
        }
        if (await realpath(join(home, 'current/mcp', item.dir)) !== await realpath(join(dir, key, 'mcp', item.dir))) return false;
      } else if (await digest(join(home, key, 'current')) !== hashes[key]) return false;
    }
    return true;
  } catch { return false; }
}

export async function sealCandidate(dir, manifest, previous, rawMcp) {
  const hashes = await inspect(dir, manifest);
  const payloads = { ...hashes, ...rawMcp };
  for (const [key, item] of components(manifest.components)) {
    const source = previous[groupFor(key)];
    if (!source || !hashes[key]) continue;
    const old = components(source.manifest.components).find(([id]) => id === key)?.[1];
    if (old?.version === item.version && source.payloads[key] && source.payloads[key] !== payloads[key]) {
      throw new Error('同版组件内容冲突：' + key + '@' + item.version);
    }
  }
  const receipt = { manifest: JSON.stringify(manifest), hashes, payloads };
  await atomicWriteJson(join(dir, 'integrity.json'), receipt, { backupLastGood: false });
  return receipt;
}

export async function extendSnapshot(dir, candidate, manifest, receipt) {
  await atomicWriteJson(join(dir, '.adding.json'), receipt, { backupLastGood: false });
  for (const group of ['platform', 'mcp', 'extensions', 'skills']) {
    if (await info(join(candidate, group)) && !await info(join(dir, group))) {
      await rename(join(candidate, group), join(dir, group));
    }
  }
  await verifySnapshot(dir, manifest.release, manifest.gitSha);
}

// Back up the fixed paths only. Never follow a junction into a versioned package.
async function copyTree(from, to) {
  const stat = await lstat(from);
  if (stat.isSymbolicLink()) {
    await symlink(await readlink(from), to, process.platform === 'win32' ? 'junction' : 'dir');
  } else if (stat.isDirectory()) {
    await mkdir(to, { recursive: true });
    for (const child of await readdir(from)) await copyTree(join(from, child), join(to, child));
  } else {
    await cp(from, to);
  }
}

function activationPaths(c, selected) {
  const paths = [];
  if (selected.has('cli')) paths.push('current/platform', process.platform === 'win32' ? 'bin/aap.cmd' : 'bin/aap');
  if (selected.has('extension')) paths.push('extensions/stagehand/current');
  if (selected.has('skill')) for (const key of Object.keys(c.skill)) paths.push('skills/' + key + '/current');
  if (selected.has('mcp')) paths.push('current/mcp');
  return paths;
}

export async function checkpoint(home, manifest, selected) {
  const dir = await mkdtemp(join(home, '.prepare-'));
  const paths = activationPaths(manifest.components, selected);
  const existing = [];
  try {
    for (const [i, path] of paths.entries()) {
      const present = Boolean(await info(join(home, path)));
      existing.push(present);
      if (present) await copyTree(join(home, path), join(dir, String(i)));
    }
    const state = await readState(home);
    await atomicWriteJson(join(dir, 'pending.json'), { paths, existing, state }, { backupLastGood: false });
    await rename(dir, join(home, '.activation'));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

const readState = async home => {
  const path = join(home, 'state.json');
  return await info(path) ? readFile(path, 'utf8') : null;
};

// state.json is the commit point. A later lease holder may finish recovery after process termination.
export async function recover(home) {
  const dir = join(home, '.activation');
  if (!await info(dir)) return;
  const pending = join(dir, 'pending.json');
  if (!(await info(dir)).isDirectory() || !await info(pending)) throw new Error('激活检查点不完整。');
  const { paths, existing, state } = await json(pending);
  for (const [i, path] of paths.entries()) {
    if (!/^(?:current\/(?:platform|mcp)|bin\/aap(?:\.cmd)?|extensions\/stagehand\/current|skills\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/current)$/.test(path) ||
        existing[i] !== Boolean(await info(join(dir, String(i))))) throw new Error('激活恢复路径或备份无效。');
  }
  if (state === await readState(home)) {
    for (const [i, path] of paths.entries()) {
      const target = join(home, path);
      const saved = join(dir, String(i));
      await rm(target, { recursive: true, force: true, maxRetries: 4 });
      if (existing[i]) {
        await mkdir(dirname(target), { recursive: true });
        await copyTree(saved, target);
      }
    }
  }
  const retired = await mkdtemp(join(home, '.retired-'));
  await rename(dir, join(retired, 'activation'));
  await rm(retired, { recursive: true, force: true, maxRetries: 4 });
}
