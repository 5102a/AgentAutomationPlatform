#!/usr/bin/env node
// 统一发布包构建与校验脚本：将当前仓库打包为版本化、带 SHA-256 校验的 Release 资产与 release-manifest.json。
// 供本机 `aap update --source local|git` 与 GitHub Actions `.github/workflows/release.yml` 共用。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extensionIdFromManifestKey } from '../mcp/browser_task/stagehand-native-state.mjs';

const exec = promisify(execFile);
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST = /^[a-f0-9]{64}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NATIVE_HOST_PROTOCOL_VERSION = 1;

export const PLATFORM_SOURCES = Object.freeze([
  'dist',
  'mcp/shared',
  'scripts/windows.pyw',
  'package.json',
]);

/** 正式发布必须随包分发的预编译 macOS 原生助手（仅这两个架构，不含整个 bin/ 或 target/）。 */
export const DARWIN_HELPER_PATHS = Object.freeze([
  'mcp/computer_use/bin/darwin-arm64/aap-desktop-helper',
  'mcp/computer_use/bin/darwin-x64/aap-desktop-helper',
]);

export const MCP_SHARED_FILES = Object.freeze([
  'mcp/catalog.mjs',
  'mcp/clients.mjs',
  'mcp/hub.mjs',
  'mcp/stdio.pyw',
  'mcp/supervisor.mjs',
  'mcp/shared',
]);

/** release-manifest.json 声明的组件键（当前无独立 sdk 组件）。 */
export const BUNDLE_COMPONENT_KEYS = Object.freeze(['cli', 'mcp', 'extension', 'skill', 'nativeHost']);

/**
 * 离线核对 SDK 独立分发缺口：sdk/ 是否进入打包白名单、清单是否声明 sdk 组件、依赖闭包覆盖情况。
 * 纯函数，不读写文件系统、不执行打包或热切。
 */
export function auditSdkDistribution({
  sdkFiles = [],
  sdkDependencies = [],
  platformSources = PLATFORM_SOURCES,
  mcpSharedFiles = MCP_SHARED_FILES,
  componentKeys = BUNDLE_COMPONENT_KEYS,
} = {}) {
  const normalize = value => {
    const raw = String(value).replaceAll('\\', '/').replace(/^\.\//, '');
    const parts = [];
    for (const segment of raw.split('/')) {
      if (segment === '' || segment === '.') continue;
      if (segment === '..') {
        parts.pop();
        continue;
      }
      parts.push(segment);
    }
    return parts.join('/');
  };
  const sources = [...new Set([...platformSources, ...mcpSharedFiles].map(normalize))].filter(Boolean);
  const covered = source => sources.some(entry => source === entry || source.startsWith(`${entry}/`));
  const files = [...new Set(sdkFiles.map(normalize))];
  const dependencies = [...new Set(sdkDependencies.map(normalize))];
  const unbundledSdkFiles = files.filter(file => !covered(file));
  const bundledSdkDependencies = dependencies.filter(covered);
  const unbundledSdkDependencies = dependencies.filter(dependency => !covered(dependency));
  const sdkComponentDeclared = componentKeys.includes('sdk');
  const gaps = [];
  if (!sdkComponentDeclared) gaps.push('release-manifest components 未声明 sdk 组件');
  for (const file of unbundledSdkFiles) gaps.push(`SDK 文件未纳入打包白名单：${file}`);
  for (const dependency of unbundledSdkDependencies) gaps.push(`SDK 依赖闭包未纳入打包白名单：${dependency}`);
  return {
    ok: gaps.length === 0,
    sdkComponentDeclared,
    unbundledSdkFiles,
    bundledSdkDependencies,
    unbundledSdkDependencies,
    gaps,
  };
}

async function pathExists(target) {
  return lstat(target).then(() => true, () => false);
}

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export async function sha256NormalizedTextFile(filePath) {
  const text = (await readFile(filePath, 'utf8')).replaceAll('\r\n', '\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function resolveGitSha(root, explicitSha) {
  if (explicitSha && !/^[a-f0-9]{40}$/.test(explicitSha)) throw new Error('源提交格式无效。');
  try {
    const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true, timeout: 10000 });
    const actual = stdout.trim();
    if (explicitSha && explicitSha !== actual) throw new Error('指定提交与检出提交不符。');
    return actual;
  } catch (error) {
    if (explicitSha && !error.code) throw error;
    return explicitSha ?? '0'.repeat(40);
  }
}

async function resolveTarBinary() {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (await pathExists(systemTar)) return systemTar;
  }
  return 'tar';
}

async function createTarGz(sourceDir, outFile) {
  await mkdir(dirname(outFile), { recursive: true });
  const tarBin = await resolveTarBinary();
  const stable = process.platform === 'linux' && process.env.SOURCE_DATE_EPOCH
    ? ['--sort=name', '--mtime=@' + process.env.SOURCE_DATE_EPOCH, '--owner=0', '--group=0', '--numeric-owner'] : [];
  // COPYFILE_DISABLE 阻止 macOS bsdtar 写入 ._ AppleDouble 附属文件，保证 tar 只包含白名单产物。
  await exec(tarBin, [...stable, '-czf', outFile, '-C', sourceDir, '.'], {
    windowsHide: true,
    timeout: 120000,
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const info = await stat(outFile);
  return {
    bytes: info.size,
    sha256: await sha256File(outFile),
  };
}

async function discoverMcpPackages(root) {
  const mcpRoot = join(root, 'mcp');
  const entries = await readdir(mcpRoot, { withFileTypes: true }).catch(() => []);
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(mcpRoot, entry.name, 'mcp.json');
    if (!await pathExists(manifestPath)) continue;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const name = manifest.name || entry.name;
    const version = manifest.version;
    if (typeof version !== 'string' || !SEMVER.test(version)) throw new Error(`MCP ${name} 版本号无效：${version}`);
    results.push({ name, dir: entry.name, version, entry: manifest.entry });
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export function shouldIncludeMcpPath(src, rootDir = DEFAULT_ROOT) {
  const rel = relative(rootDir, src).replaceAll('\\', '/');
  if (!rel || rel === '.') return true;
  if (/(?:^|\/)node_modules(?:\/|$)/.test(rel)) return false;
  // 仅放行 computer_use 预编译 macOS helper 及其父目录，其余 bin/ 与全部 target/ 继续排除。
  if (rel === 'mcp/computer_use/bin' || /^mcp\/computer_use\/bin\/darwin-(?:arm64|x64)(?:\/aap-desktop-helper)?$/.test(rel)) return true;
  if (/(?:^|\/)bin(?:\/|$)/.test(rel)) return false;
  if (/(?:^|\/)target(?:\/|$)/.test(rel)) return false;
  if (/(?:^|\/)test(?:\/|$)/.test(rel)) return false;
  if (/(?:^|\/)benchmarks(?:\/|$)/.test(rel)) return false;
  if (/\.test\.[cm]?js$/.test(rel)) return false;
  return true;
}

export function shouldIncludeExtensionPath(src, rootDir = DEFAULT_ROOT) {
  const rel = relative(rootDir, src).replaceAll('\\', '/');
  if (!rel || rel === '.') return true;
  if (/\.test\.[cm]?js$/.test(rel)) return false;
  return true;
}

/**
 * 将当前仓库构建产物、MCP 与 Chrome 扩展打包为统一 Release 资产目录。
 */
export async function packBundle({ root = DEFAULT_ROOT, outDir, releaseTag, gitSha, only, requireDarwinHelper = false } = {}) {
  if (!outDir) throw new Error('必须指定 --out 输出目录。');
  const resolvedRoot = resolve(root);
  const resolvedOut = resolve(outDir);
  if (requireDarwinHelper) {
    for (const rel of DARWIN_HELPER_PATHS) {
      const info = await stat(join(resolvedRoot, rel)).catch(() => null);
      if (!info?.isFile() || info.size === 0) {
        throw new Error(`缺少预编译 macOS helper：${rel}（正式发布需先在 macOS runner 执行 cargo build --release 并放置该产物）`);
      }
    }
  }
  const selected = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
  const includeCli = !selected || selected.has('cli');
  const pkg = JSON.parse(await readFile(join(resolvedRoot, 'package.json'), 'utf8'));
  const cliVersion = pkg.version;
  if (typeof cliVersion !== 'string' || !SEMVER.test(cliVersion)) {
    throw new Error(`根 package.json 版本号无效：${cliVersion}`);
  }
  const release = releaseTag?.trim() || `v${cliVersion}`;
  const sha = await resolveGitSha(resolvedRoot, gitSha);

  await mkdir(resolvedOut, { recursive: true });
  const stageBase = await mkdtemp(join(tmpdir(), 'aap-bundle-'));

  try {
    const mcpFilter = src => shouldIncludeMcpPath(src, resolvedRoot);
    // 1. 打包独立 CLI 平台包（含零依赖 mcp/shared 共享底座；显式 --only 排除 cli 时跳过以支持秒级热切）
    let platformAsset = '';
    let platformMeta = { bytes: 0, sha256: '' };
    if (includeCli) {
      const platformStage = join(stageBase, 'platform');
      await mkdir(platformStage, { recursive: true });
      for (const rel of PLATFORM_SOURCES) {
        const from = join(resolvedRoot, rel);
        if (!await pathExists(from)) {
          throw new Error(`缺少已构建的平台文件：${rel}（请先执行 pnpm build）`);
        }
        const to = join(platformStage, rel);
        await mkdir(dirname(to), { recursive: true });
        await cp(from, to, { recursive: true, dereference: false, filter: mcpFilter });
      }
      platformAsset = `aap-platform-${cliVersion}.tar.gz`;
      platformMeta = await createTarGz(platformStage, join(resolvedOut, platformAsset));
    }

    // 2. 打包每个已登记的 MCP
    const mcpList = await discoverMcpPackages(resolvedRoot);
    const mcpComponents = {};
    for (const item of mcpList) {
      const mcpStage = join(stageBase, `mcp-${item.name}`);
      await mkdir(mcpStage, { recursive: true });
      for (const shared of MCP_SHARED_FILES) {
        const from = join(resolvedRoot, shared);
        if (!await pathExists(from)) continue;
        const to = join(mcpStage, shared);
        await mkdir(dirname(to), { recursive: true });
        await cp(from, to, { recursive: true, dereference: false, filter: mcpFilter });
      }
      await cp(
        join(resolvedRoot, 'mcp', item.dir),
        join(mcpStage, 'mcp', item.dir),
        { recursive: true, dereference: false, filter: mcpFilter },
      );
      const asset = `aap-mcp-${item.name}-${item.version}.tar.gz`;
      const meta = await createTarGz(mcpStage, join(resolvedOut, asset));
      mcpComponents[item.name] = {
        version: item.version,
        dir: item.dir,
        entry: item.entry,
        asset,
        bytes: meta.bytes,
        sha256: meta.sha256,
      };
    }

    // 3. 打包 Chrome 扩展（AAP Stagehand Runtime）
    const extDir = join(resolvedRoot, 'mcp/browser_task/stagehand-extension');
    const extManifest = JSON.parse(await readFile(join(extDir, 'manifest.json'), 'utf8'));
    const extVersion = extManifest.version;
    if (typeof extVersion !== 'string' || !SEMVER.test(extVersion)) {
      throw new Error(`Chrome 扩展版本号无效：${extVersion}`);
    }
    const extensionId = extensionIdFromManifestKey(extManifest.key);
    const extStage = join(stageBase, 'extension-stagehand');
    await mkdir(extStage, { recursive: true });
    await cp(extDir, extStage, { recursive: true, dereference: false, filter: src => shouldIncludeExtensionPath(src, resolvedRoot) });
    const extAsset = `aap-extension-stagehand-${extVersion}.tar.gz`;
    const extMeta = await createTarGz(extStage, join(resolvedOut, extAsset));

    // 4. 打包 AAP 产品使用指南 Skill（skills/aap）
    const skillComponents = {};
    const skillsRoot = join(resolvedRoot, 'skills');
    const skillDirs = await readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of skillDirs) {
      if (!entry.isDirectory()) continue;
      const skillDir = join(skillsRoot, entry.name);
      const skillJsonPath = join(skillDir, 'skill.json');
      if (!await pathExists(skillJsonPath)) continue;
      const skillMetaJson = JSON.parse(await readFile(skillJsonPath, 'utf8'));
      const skillName = skillMetaJson.name || entry.name;
      const skillVersion = skillMetaJson.version;
      if (typeof skillVersion !== 'string' || !SEMVER.test(skillVersion)) {
        throw new Error(`产品 Skill ${skillName} 版本号无效：${skillVersion}`);
      }
      const skillStage = join(stageBase, `skill-${skillName}`);
      await mkdir(skillStage, { recursive: true });
      await cp(skillDir, skillStage, { recursive: true, dereference: false });
      const skillAsset = `aap-skill-${skillName}-${skillVersion}.tar.gz`;
      const skillMeta = await createTarGz(skillStage, join(resolvedOut, skillAsset));
      skillComponents[skillName] = {
        version: skillVersion,
        asset: skillAsset,
        bytes: skillMeta.bytes,
        sha256: skillMeta.sha256,
      };
    }

    // 5. Native Host 脚本摘要（跨平台统一 LF 换行后再算 SHA-256，消除 Windows/Linux 假差异）
    const nativeHostScript = join(resolvedRoot, 'mcp/browser_task/stagehand-native-host.mjs');
    const nativeHostSha256 = await sha256NormalizedTextFile(nativeHostScript);

    const manifest = {
      schemaVersion: 1,
      minReaderVersion: 1,
      release,
      gitSha: sha,
      createdAt: new Date(process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : Date.now()).toISOString(),
      node: pkg.engines?.node ?? '>=22.18.0',
      components: {
        cli: {
          version: cliVersion,
          asset: platformAsset,
          bytes: platformMeta.bytes,
          sha256: platformMeta.sha256,
        },
        mcp: mcpComponents,
        extension: {
          stagehand: {
            version: extVersion,
            extensionId,
            asset: extAsset,
            bytes: extMeta.bytes,
            sha256: extMeta.sha256,
          },
        },
        skill: skillComponents,
        nativeHost: {
          protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
          scriptSha256: nativeHostSha256,
        },
      },
    };

    const manifestPath = join(resolvedOut, 'release-manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { manifestPath, manifest };
  } finally {
    await rm(stageBase, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 校验 Release 产物目录中的 release-manifest.json 及全部资产文件的大小与 SHA-256。
 */
export async function verifyBundle(bundleDir, { release, gitSha } = {}) {
  const dir = resolve(bundleDir);
  const manifestPath = join(dir, 'release-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest || manifest.schemaVersion !== 1 || (manifest.minReaderVersion ?? 1) > 1 || !manifest.components) {
    throw new Error('release-manifest.json 格式无效或 schemaVersion 不受支持。');
  }
  if (release && manifest.release !== release) throw new Error('发行标签与清单不符。');
  if (gitSha && manifest.gitSha !== gitSha) throw new Error('源提交与清单不符。');
  const assets = [];
  const collectAsset = (label, item) => {
    if (!item || !/^[A-Za-z0-9_][A-Za-z0-9._-]*\.tar\.gz$/.test(item.asset ?? '') || !DIGEST.test(item.sha256 ?? '') || !Number.isSafeInteger(item.bytes) || item.bytes <= 0) {
      throw new Error(`release-manifest.json 组件 ${label} 元数据无效。`);
    }
    assets.push({ label, ...item });
  };
  collectAsset('cli', manifest.components.cli);
  for (const [name, item] of Object.entries(manifest.components.mcp ?? {})) {
    collectAsset(`mcp:${name}`, item);
  }
  for (const [name, item] of Object.entries(manifest.components.extension ?? {})) {
    collectAsset(`extension:${name}`, item);
  }
  const skillEntries = Object.entries(manifest.components.skill ?? {});
  if (skillEntries.length === 0) {
    throw new Error('release-manifest.json 缺少必需组件 skill。');
  }
  for (const [name, item] of skillEntries) {
    collectAsset(`skill:${name}`, item);
  }

  for (const asset of assets) {
    const filePath = join(dir, asset.asset);
    const info = await stat(filePath).catch(() => null);
    if (!info || !info.isFile()) throw new Error(`缺少发行资产：${asset.asset}（${asset.label}）`);
    if (info.size !== asset.bytes) {
      throw new Error(`资产大小不符：${asset.asset}（预期 ${asset.bytes}，实际 ${info.size}）`);
    }
    const actualSha = await sha256File(filePath);
    if (actualSha !== asset.sha256) {
      throw new Error(`资产 SHA-256 校验失败：${asset.asset}（预期 ${asset.sha256}，实际 ${actualSha}）`);
    }
  }
  return { ok: true, release: manifest.release, verifiedAssets: assets.length, manifest };
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' || arg === '--release' || arg === '--root' || arg === '--sha' || arg === '--verify') {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} 需要参数值。`);
      parsed[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--require-darwin-helper') {
      parsed.requireDarwinHelper = true;
    } else if (arg.startsWith('--')) {
      const [key, value] = arg.slice(2).split('=', 2);
      if (value === undefined) throw new Error(`未知参数：${arg}`);
      parsed[key] = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return parsed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.verify) {
      const result = await verifyBundle(args.verify, { release: args.release, gitSha: args.sha });
      console.log(JSON.stringify(result, null, 2));
    } else {
      const { manifestPath, manifest } = await packBundle({
        root: args.root ?? DEFAULT_ROOT,
        outDir: args.out ?? join(DEFAULT_ROOT, '.local', 'dist-release', args.release ?? 'latest'),
        releaseTag: args.release,
        gitSha: args.sha,
        requireDarwinHelper: args.requireDarwinHelper === true,
      });
      console.log(JSON.stringify({ ok: true, manifestPath, release: manifest.release, gitSha: manifest.gitSha }, null, 2));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
