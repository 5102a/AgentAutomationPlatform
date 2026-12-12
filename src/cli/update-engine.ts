import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  resolveBrowserConfigPath,
  resolveUpdateHome,
} from './aap-home.ts';
import {
  downloadAndVerifyAsset,
  fetchGitHubRelease,
  resolveGitHubTokenCandidates,
  type GitHubReleaseAsset,
} from './github-release.ts';
import {
  loadSharedModule,
  type AtomicFsModule,
  type CrossProcessLeaseModule,
} from './shared-loader.ts';

export {
  fetchGitHubRelease,
  resolveBrowserConfigPath,
  resolveGitHubTokenCandidates,
  resolveUpdateHome,
  type GitHubReleaseAsset,
};

const exec = promisify(execFile);
const snapshots = await import(new URL('../../mcp/shared/update-snapshot.mjs', import.meta.url).href);
const NATIVE_HOST_PROTOCOL_VERSION = 1;
const CLI_SHIM_MARKER = '# AAP-MANAGED-CLI-SHIM';

export type UpdateComponent = 'cli' | 'mcp' | 'extension' | 'native-host' | 'skill';
export const ALL_UPDATE_COMPONENTS: readonly UpdateComponent[] = ['cli', 'mcp', 'extension', 'native-host', 'skill'];

export interface ReleaseAssetEntry {
  readonly version: string;
  readonly asset: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly dir?: string;
  readonly entry?: string;
  readonly extensionId?: string;
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly minReaderVersion?: number;
  readonly release: string;
  readonly gitSha: string;
  readonly createdAt: string;
  readonly node: string;
  readonly components: {
    readonly cli: ReleaseAssetEntry;
    readonly mcp: Readonly<Record<string, ReleaseAssetEntry>>;
    readonly extension: Readonly<Record<string, ReleaseAssetEntry>>;
    readonly skill: Readonly<Record<string, ReleaseAssetEntry>>;
    readonly nativeHost: {
      readonly protocolVersion: number;
      readonly scriptSha256: string;
    };
  };
}

export interface UpdateState {
  readonly schemaVersion: 1;
  readonly minReaderVersion: 1;
  readonly current: {
    readonly release: string;
    readonly gitSha: string;
    readonly source: 'github' | 'local' | 'git';
    readonly repo?: string;
    readonly updatedAt: string;
    readonly snapshotDir: string;
    readonly cliBinPath?: string;
    readonly cliShimSha256?: string;
    readonly sources?: Readonly<Partial<Record<UpdateComponent, string>>>;
    readonly components: {
      readonly cli: string;
      readonly mcp: Readonly<Record<string, string>>;
      readonly extension: Readonly<Record<string, string>>;
      readonly skill: Readonly<Record<string, string>>;
      readonly nativeHostSha256: string;
    };
  };
  readonly previous?: UpdateState['current'];
}

export interface LocalSkillVersionEntry {
  readonly repoVersion: string | null;
  readonly installedVersion: string | null;
  readonly currentDir: string;
}

export interface LocalVersionSnapshot {
  readonly repoRoot: string;
  readonly updateHome: string;
  readonly cli: {
    readonly version: string;
    readonly gitSha: string | null;
  };
  readonly mcp: Readonly<Record<string, { readonly version: string; readonly dir: string; readonly entry: string }>>;
  readonly extension: {
    readonly stagehand: {
      readonly repoVersion: string | null;
      readonly installedVersion: string | null;
      readonly currentDir: string;
    };
  };
  readonly skill: Readonly<Record<string, LocalSkillVersionEntry>> & {
    readonly aap: LocalSkillVersionEntry;
  };
  readonly nativeHost: {
    readonly protocolVersion: number;
    readonly scriptSha256: string | null;
    readonly registered: boolean;
  };
  readonly activeUpdate: UpdateState['current'] | null;
}

export interface ComponentPlanItem {
  readonly component: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly action: 'upgrade' | 'downgrade' | 'reinstall' | 'unchanged';
}

export interface UpdateCheckResult {
  readonly source: 'github' | 'local' | 'git';
  readonly repo?: string;
  readonly targetRelease: string;
  readonly targetGitSha: string;
  readonly local: LocalVersionSnapshot;
  readonly plan: readonly ComponentPlanItem[];
  readonly hasUpdates: boolean;
}

export interface ExtensionReloadAttempt {
  readonly provider: string;
  readonly reloaded: boolean;
  readonly method?: 'reload' | 'headless-restart';
  readonly reason?: string;
}

export interface UpdateApplyResult {
  readonly ok: true;
  readonly dryRun: boolean;
  readonly source: 'github' | 'local' | 'git';
  readonly release: string;
  readonly gitSha: string;
  readonly snapshotDir: string;
  readonly extensionCurrentDir: string;
  readonly mcpCurrentDir?: string;
  readonly cliBinPath?: string;
  readonly globalCliLink?: string;
  readonly skillLinks?: readonly string[];
  readonly plan: readonly ComponentPlanItem[];
  readonly applied: readonly string[];
  readonly extensionReloads: readonly ExtensionReloadAttempt[];
  readonly manualActions: readonly string[];
}

export interface UpdateRollbackResult {
  readonly ok: true;
  readonly fromRelease: string;
  readonly toRelease: string;
  readonly snapshotDir: string;
  readonly extensionCurrentDir: string;
  readonly mcpCurrentDir?: string;
  readonly cliBinPath?: string;
  readonly extensionReloads: readonly ExtensionReloadAttempt[];
  readonly manualActions: readonly string[];
}

export function resolveRepoRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_REPO_ROOT?.trim();
  if (override) return resolve(override);
  const current = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  return current;
}

async function readJsonOptional<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  return lstat(filePath).then(() => true, () => false);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function sha256NormalizedTextFile(filePath: string): Promise<string> {
  const text = (await readFile(filePath, 'utf8')).replaceAll('\r\n', '\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function readUpdateState(
  updateHome: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UpdateState | null> {
  const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
  const res = await atomicFs.readVersionedJson<UpdateState>(join(updateHome, 'state.json'), {
    maxSupportedVersion: 1,
    fallbackLastGood: true,
  });
  if (!res.ok) {
    if (res.code === 'SCHEMA_TOO_NEW') {
      throw new Error(`state.json 版本过新（需要 reader >= v${res.minReaderVersion ?? '?'}）：${res.error}`);
    }
    return null;
  }
  return res.data;
}

async function writeUpdateState(
  updateHome: string,
  nextState: UpdateState,
  prevState: UpdateState | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
  const merged = atomicFs.mergePreservingEnvelope(
    prevState as Record<string, unknown> | null,
    nextState as unknown as Record<string, unknown>,
    { currentSchemaVersion: 1, minReaderVersion: 1 },
  );
  await atomicFs.atomicWriteJson(join(updateHome, 'state.json'), merged, { backupLastGood: true });
}

async function appendHistory(updateHome: string, entry: Record<string, unknown>): Promise<void> {
  await mkdir(updateHome, { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  const handle = await open(join(updateHome, 'history.jsonl'), 'a');
  try {
    await handle.writeFile(line, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.replace(/^v/, '').split('+')[0] ?? '0.0.0';
    const [main = '0.0.0', pre = ''] = clean.split('-', 2);
    const nums = main.split('.').map(part => Number.parseInt(part, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre };
  };
  const left = parse(a);
  const right = parse(b);
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre < right.pre ? -1 : 1;
}

export async function collectLocalVersions(options: {
  readonly repoRoot?: string;
  readonly updateHome?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<LocalVersionSnapshot> {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? resolveRepoRoot(env));
  const updateHome = resolve(options.updateHome ?? resolveUpdateHome(env));

  const state = await readUpdateState(updateHome, env);
  const pkg = await readJsonOptional<{ version?: string }>(join(repoRoot, 'package.json'));
  const cliVersion = state?.current?.components.cli ?? pkg?.version ?? '0.0.0';
  let gitSha: string | null = state?.current?.gitSha ?? null;
  if (!gitSha) {
    try {
      const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, windowsHide: true, timeout: 5000 });
      gitSha = stdout.trim() || null;
    } catch {
      gitSha = null;
    }
  }

  const mcp: Record<string, { version: string; dir: string; entry: string }> = {};
  const mcpDir = join(repoRoot, 'mcp');
  const entries = await readdir(mcpDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifest = await readJsonOptional<{ name?: string; version?: string; entry?: string }>(
      join(mcpDir, entry.name, 'mcp.json'),
    );
    if (!manifest?.version) continue;
    const name = manifest.name ?? entry.name;
    mcp[name] = {
      version: manifest.version,
      dir: entry.name,
      entry: manifest.entry ?? '',
    };
  }
  // 完全脱离源码仓库时，从当前激活快照的 release-manifest.json 补充 MCP 列表
  if (Object.keys(mcp).length === 0 && state?.current?.snapshotDir) {
    const snapManifest = await readJsonOptional<ReleaseManifest>(join(state.current.snapshotDir, 'release-manifest.json'));
    for (const [name, item] of Object.entries(snapManifest?.components.mcp ?? {})) {
      mcp[name] = {
        version: item.version,
        dir: item.dir ?? name,
        entry: item.entry ?? '',
      };
    }
  }

  const repoExtManifest = await readJsonOptional<{ version?: string }>(
    join(repoRoot, 'mcp/browser_task/stagehand-extension/manifest.json'),
  );
  const currentExtDir = join(updateHome, 'extensions', 'stagehand', 'current');
  const installedExtManifest = await readJsonOptional<{ version?: string }>(join(currentExtDir, 'manifest.json'));

  const skillMap: Record<string, LocalSkillVersionEntry> = {};
  const repoSkillsRoot = join(repoRoot, 'skills');
  const repoSkillEntries = await readdir(repoSkillsRoot, { withFileTypes: true }).catch(() => []);
  const discoveredSkillNames = new Set<string>(['aap']);
  for (const entry of repoSkillEntries) {
    if (!entry.isDirectory()) continue;
    if (await pathExists(join(repoSkillsRoot, entry.name, 'skill.json'))) {
      discoveredSkillNames.add(entry.name);
    }
  }
  const installedSkillsRoot = join(updateHome, 'skills');
  const installedSkillEntries = await readdir(installedSkillsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of installedSkillEntries) {
    if (!entry.isDirectory()) continue;
    if (await pathExists(join(installedSkillsRoot, entry.name, 'current', 'skill.json'))) {
      discoveredSkillNames.add(entry.name);
    }
  }
  for (const name of Object.keys(state?.current?.components.skill ?? {})) {
    discoveredSkillNames.add(name);
  }
  for (const skillName of [...discoveredSkillNames].sort()) {
    const repoMeta = await readJsonOptional<{ version?: string }>(join(repoSkillsRoot, skillName, 'skill.json'));
    const currentDir = join(installedSkillsRoot, skillName, 'current');
    const installedMeta = await readJsonOptional<{ version?: string }>(join(currentDir, 'skill.json'));
    skillMap[skillName] = {
      repoVersion: repoMeta?.version ?? null,
      installedVersion: installedMeta?.version ?? null,
      currentDir,
    };
  }

  const nativeHostScript = join(repoRoot, 'mcp/browser_task/stagehand-native-host.mjs');
  const scriptSha256 = await pathExists(nativeHostScript)
    ? await sha256NormalizedTextFile(nativeHostScript)
    : (state?.current?.components.nativeHostSha256 ?? null);
  const browserConfig = resolveBrowserConfigPath(env);
  const launcherFile = join(dirname(browserConfig), 'stagehand-native-host', 'launcher.txt');
  const registered = await pathExists(launcherFile);

  return {
    repoRoot,
    updateHome,
    cli: { version: cliVersion, gitSha },
    mcp,
    extension: {
      stagehand: {
        repoVersion: repoExtManifest?.version ?? null,
        installedVersion: installedExtManifest?.version ?? null,
        currentDir: currentExtDir,
      },
    },
    skill: skillMap as LocalVersionSnapshot['skill'],
    nativeHost: {
      protocolVersion: NATIVE_HOST_PROTOCOL_VERSION,
      scriptSha256,
      registered,
    },
    activeUpdate: state?.current ?? null,
  };
}

export async function resolveGitHubRepo(
  repoRoot: string,
  explicitRepo?: string,
  env: NodeJS.ProcessEnv = process.env,
  updateHome?: string,
): Promise<string> {
  const direct = explicitRepo?.trim() || env.AAP_UPDATE_REPO?.trim();
  if (direct) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(direct)) {
      throw new Error(`无效的 GitHub 仓库标识：${direct}（格式应为 owner/repo）`);
    }
    return direct;
  }
  const state = await readUpdateState(updateHome ?? resolveUpdateHome(env), env);
  if (state?.current?.repo) return state.current.repo;
  try {
    const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot, windowsHide: true, timeout: 5000 });
    const url = stdout.trim();
    const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(url);
    if (match?.[1]) return match[1];
  } catch {
    // fall through
  }
  for (const pkgPath of [join(repoRoot, 'package.json'), resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json')]) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { repository?: string | { url?: string } };
      const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? '';
      const match = /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(rawRepo.trim());
      if (match?.[1]) return match[1];
    } catch {
      // fall through
    }
  }
  throw new Error('无法自动解析 GitHub 更新仓库，请在 package.json 配置 repository 或设置环境变量 AAP_UPDATE_REPO=<owner>/<repo>。');
}

export function planUpdate(
  local: LocalVersionSnapshot,
  target: ReleaseManifest,
  options: { readonly only?: readonly UpdateComponent[]; readonly force?: boolean } = {},
): readonly ComponentPlanItem[] {
  const selected = new Set<UpdateComponent>(options.only?.length ? options.only : ALL_UPDATE_COMPONENTS);
  const plan: ComponentPlanItem[] = [];
  const classify = (fromVersion: string | null, toVersion: string): ComponentPlanItem['action'] => {
    if (!fromVersion) return 'upgrade';
    const cmp = compareSemver(fromVersion, toVersion);
    if (cmp < 0) return 'upgrade';
    if (cmp > 0) return 'downgrade';
    return options.force ? 'reinstall' : 'unchanged';
  };

  if (selected.has('cli')) {
    const currentCli = local.activeUpdate?.components.cli ?? local.cli.version;
    plan.push({
      component: 'cli',
      fromVersion: currentCli,
      toVersion: target.components.cli.version,
      action: classify(currentCli, target.components.cli.version),
    });
  }
  if (selected.has('mcp')) {
    for (const [name, entry] of Object.entries(target.components.mcp)) {
      const currentVer = local.activeUpdate?.components.mcp[name] ?? local.mcp[name]?.version ?? null;
      plan.push({
        component: `mcp:${name}`,
        fromVersion: currentVer,
        toVersion: entry.version,
        action: classify(currentVer, entry.version),
      });
    }
  }
  if (selected.has('extension')) {
    const extEntry = target.components.extension.stagehand;
    if (extEntry) {
      const currentVer = local.extension.stagehand.installedVersion ?? local.extension.stagehand.repoVersion;
      plan.push({
        component: 'extension:stagehand',
        fromVersion: currentVer,
        toVersion: extEntry.version,
        action: classify(currentVer, extEntry.version),
      });
    }
  }
  if (selected.has('skill')) {
    for (const [name, entry] of Object.entries(target.components.skill)) {
      const localSkill = local.skill[name];
      const currentVer = localSkill
        ? (localSkill.installedVersion ?? localSkill.repoVersion)
        : (local.activeUpdate?.components.skill?.[name] ?? null);
      plan.push({
        component: `skill:${name}`,
        fromVersion: currentVer,
        toVersion: entry.version,
        action: classify(currentVer, entry.version),
      });
    }
  }
  if (selected.has('native-host')) {
    const currentSha = local.activeUpdate?.components.nativeHostSha256 ?? local.nativeHost.scriptSha256;
    const targetSha = target.components.nativeHost.scriptSha256;
    const same = !local.nativeHost.registered || Boolean(currentSha && currentSha === targetSha);
    plan.push({
      component: 'native-host',
      fromVersion: currentSha ? currentSha.slice(0, 12) : null,
      toVersion: targetSha.slice(0, 12),
      action: same ? (options.force ? 'reinstall' : 'unchanged') : 'upgrade',
    });
  }
  return plan;
}

async function verifyLocalAsset(
  sourceFile: string,
  expected: { readonly sha256: string; readonly bytes: number; readonly asset: string },
): Promise<void> {
  const info = await stat(sourceFile).catch(() => null);
  if (!info || !info.isFile()) throw new Error(`缺少本地发行资产：${expected.asset}`);
  if (info.size !== expected.bytes) {
    throw new Error(`资产 ${expected.asset} 大小不符（预期 ${expected.bytes}，实际 ${info.size}）。`);
  }
  const actualSha = await sha256File(sourceFile);
  if (actualSha !== expected.sha256) {
    throw new Error(`资产 ${expected.asset} SHA-256 校验失败（预期 ${expected.sha256}，实际 ${actualSha}）。`);
  }
}

async function resolveTarBinary(): Promise<string> {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (await pathExists(systemTar)) return systemTar;
  }
  return 'tar';
}

async function extractTarGz(archivePath: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const tarBin = await resolveTarBinary();
  await exec(tarBin, ['-xzf', archivePath, '-C', destDir], { windowsHide: true, timeout: 120000 });
}

const WIN_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithWinRetry(src: string, dest: string, maxAttempts = 5): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform === 'win32' && code && WIN_RETRY_CODES.has(code) && i + 1 < maxAttempts) {
        await sleep(25 * (2 ** i));
        continue;
      }
      throw err;
    }
  }
}

async function switchSymlinkAtomic(targetPath: string, linkPath: string): Promise<void> {
  await mkdir(dirname(linkPath), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const tempLink = `${linkPath}.tmp-${suffix}`;
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(targetPath, tempLink, linkType);
  try {
    await rename(tempLink, linkPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EEXIST' || code === 'EACCES' || code === 'EBUSY')) {
      const backupLink = `${linkPath}.old-${suffix}`;
      if (await pathExists(linkPath)) {
        await renameWithWinRetry(linkPath, backupLink);
      }
      try {
        await renameWithWinRetry(tempLink, linkPath);
      } catch (swapError) {
        if (await pathExists(backupLink)) await renameWithWinRetry(backupLink, linkPath).catch(() => {});
        await rm(tempLink, { force: true, recursive: true }).catch(() => {});
        throw swapError;
      }
      await rm(backupLink, { force: true, recursive: true }).catch(() => {});
      return;
    }
    await rm(tempLink, { force: true, recursive: true }).catch(() => {});
    throw error;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function switchPlatformAndInstallShim(
  updateHome: string,
  snapshotDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly cliBinPath: string; readonly globalCliLink?: string }> {
  const platformTarget = join(snapshotDir, 'platform');
  const currentPlatform = join(updateHome, 'current', 'platform');
  await switchSymlinkAtomic(platformTarget, currentPlatform);

  const binDir = join(updateHome, 'bin');
  await mkdir(binDir, { recursive: true });
  const entryJs = join(currentPlatform, 'dist', 'cli', 'index.js');
  const nodeBin = process.execPath;

  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'aap.cmd');
    // Node 26 开启 NODE_USE_ENV_PROXY=1 时 undici 不匹配 NO_PROXY CIDR（如 127.0.0.0/8），必须补齐环回字面量避免 127.0.0.1 被送进代理。
    // 使用括号块包裹 node 调用与 exit /b：cmd.exe 会一次性把整个块读入内存，即使 aap update 期间覆写 aap.cmd 也不会按旧字节偏移续读或重复执行。
    const cmdBody = [
      '@echo off',
      'setlocal',
      'if not defined NODE_USE_ENV_PROXY set NODE_USE_ENV_PROXY=1',
      'if defined NO_PROXY (set "NO_PROXY=%NO_PROXY%,127.0.0.1,localhost,::1") else (set "NO_PROXY=127.0.0.1,localhost,::1")',
      'if defined no_proxy (set "no_proxy=%no_proxy%,127.0.0.1,localhost,::1") else (set "no_proxy=127.0.0.1,localhost,::1")',
      '(',
      `  "${nodeBin}" "${entryJs}" %*`,
      '  call exit /b %%ERRORLEVEL%%',
      ')',
      '',
    ].join('\r\n');
    const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
    const currentCmd = await readFile(cmdPath, 'utf8').catch(() => null);
    if (currentCmd !== cmdBody) {
      await atomicFs.atomicWriteText(cmdPath, cmdBody);
    }
    return { cliBinPath: cmdPath };
  }

  const shPath = join(binDir, 'aap');
  const shBody = [
    '#!/bin/sh',
    CLI_SHIM_MARKER,
    'export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"',
    // Node 26 开启 NODE_USE_ENV_PROXY=1 时 undici 不匹配 NO_PROXY CIDR（如 127.0.0.0/8），补齐环回字面量确保 127.0.0.1 直连
    'export NO_PROXY="${NO_PROXY:+${NO_PROXY},}127.0.0.1,localhost,::1"',
    'export no_proxy="${no_proxy:+${no_proxy},}127.0.0.1,localhost,::1"',
    `exec ${shellQuote(nodeBin)} ${shellQuote(entryJs)} "$@"`,
    '',
  ].join('\n');
  const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
  const currentSh = await readFile(shPath, 'utf8').catch(() => null);
  if (currentSh !== shBody) {
    await atomicFs.atomicWriteText(shPath, shBody, { mode: 0o755 });
    await chmod(shPath, 0o755);
  }

  const globalCliLink = await linkGlobalCli(shPath, env);
  return { cliBinPath: shPath, ...(globalCliLink ? { globalCliLink } : {}) };
}

async function linkGlobalCli(shPath: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  let globalCliLink: string | undefined;
  if (process.platform !== 'win32' && env.AAP_SKIP_GLOBAL_BIN !== '1') {
    const localBinDir = join(homedir(), '.local', 'bin');
    const localBinExists = await stat(localBinDir).then(info => info.isDirectory(), () => false);
    if (localBinExists) {
      const targetLink = join(localBinDir, 'aap');
      const existing = await lstat(targetLink).catch(() => null);
      let canReplace = !existing;
      if (existing?.isSymbolicLink()) {
        const dest = await readlink(targetLink).catch(() => '');
        if (dest === shPath || dest.endsWith('/updates/bin/aap')) canReplace = true;
      }
      if (canReplace) {
        const tmp = `${targetLink}.tmp-${process.pid}-${Date.now()}`;
        await symlink(shPath, tmp);
        await rename(tmp, targetLink);
        globalCliLink = targetLink;
      }
    }
  }
  return globalCliLink;
}

const GLOBAL_SKILL_ROOTS = [
  ['.agents', 'skills'],
  ['.claude', 'skills'],
  ['.codex', 'skills'],
  ['.gemini', 'config', 'skills'],
  ['.pi', 'agent', 'skills'],
  ['.omp', 'agent', 'skills'],
] as const;

export async function linkGlobalSkillDirs(
  skillName: string,
  currentSkillDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly string[]> {
  if (env.AAP_SKIP_GLOBAL_BIN === '1') return [];
  const home = homedir();
  const linked: string[] = [];
  for (const segments of GLOBAL_SKILL_ROOTS) {
    const parent = join(home, ...segments);
    const parentExists = await stat(parent).then(info => info.isDirectory(), () => false);
    if (!parentExists) continue;
    const targetLink = join(parent, skillName);
    const existing = await lstat(targetLink).catch(() => null);
    let canReplace = !existing;
    if (existing?.isSymbolicLink()) {
      const dest = await readlink(targetLink).catch(() => '');
      if (dest === currentSkillDir || dest.endsWith(`/skills/${skillName}/current`) || dest.endsWith(`\\skills\\${skillName}\\current`)) {
        canReplace = true;
      }
    }
    if (!canReplace) continue;
    await switchSymlinkAtomic(currentSkillDir, targetLink);
    linked.push(targetLink);
  }
  return linked;
}

async function syncDirectoryAtomic(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(dirname(targetDir), { recursive: true });
  const staging = `${targetDir}.staging-${process.pid}-${Date.now()}`;
  const backup = `${targetDir}.prev-${process.pid}-${Date.now()}`;
  await cp(sourceDir, staging, { recursive: true, dereference: false });
  const hadTarget = await pathExists(targetDir);
  try {
    if (hadTarget) await renameWithWinRetry(targetDir, backup);
    await renameWithWinRetry(staging, targetDir);
    if (hadTarget) await rm(backup, { recursive: true, force: true }).catch(() => {});
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (hadTarget && !await pathExists(targetDir) && await pathExists(backup)) {
      await renameWithWinRetry(backup, targetDir).catch(() => {});
    }
    throw error;
  }
}

async function syncDirectoryFilesInPlace(sourceDir: string, targetDir: string, atomicFs: AtomicFsModule): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const srcEntries = await readdir(sourceDir, { withFileTypes: true });
  const keepNames = new Set(srcEntries.map(e => e.name));
  for (const entry of srcEntries) {
    const from = join(sourceDir, entry.name), to = join(targetDir, entry.name);
    if (entry.isDirectory()) await syncDirectoryFilesInPlace(from, to, atomicFs);
    else if (entry.isFile()) await atomicFs.atomicWriteText(to, await readFile(from, 'utf8'), { backupLastGood: false });
  }
  for (const entry of await readdir(targetDir, { withFileTypes: true }).catch(() => [])) {
    if (!keepNames.has(entry.name) && !entry.name.endsWith('.tmp')) await rm(join(targetDir, entry.name), { recursive: true, force: true }).catch(() => {});
  }
}

const MCP_SHARED_ROOT_FILES = ['catalog.mjs', 'clients.mjs', 'hub.mjs', 'stdio.pyw', 'supervisor.mjs'] as const;

export async function syncCurrentMcpTree(
  updateHome: string,
  snapshotDir: string,
  meta: { readonly release: string; readonly gitSha: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly currentMcpDir: string; readonly syncedDirs: readonly string[]; readonly generationFile: string } | null> {
  const snapMcpBase = join(snapshotDir, 'mcp');
  const pkgEntries = await readdir(snapMcpBase, { withFileTypes: true }).catch(() => []);
  const pkgDirs = pkgEntries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (pkgDirs.length === 0) return null;

  const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', env);
  const currentMcpDir = join(updateHome, 'current', 'mcp');
  await mkdir(currentMcpDir, { recursive: true });

  // 1. 原子同步共享入口文件与 shared/ 目录（取快照内首个完整 MCP 包的共享层）
  let sharedSynced = false;
  const syncedDirs: string[] = [];
  for (const pkgName of pkgDirs) {
    const pkgMcpRoot = join(snapMcpBase, pkgName, 'mcp');
    if (!await pathExists(pkgMcpRoot)) continue;

    if (!sharedSynced) {
      for (const fileName of MCP_SHARED_ROOT_FILES) {
        const srcFile = join(pkgMcpRoot, fileName);
        if (await pathExists(srcFile)) {
          const body = await readFile(srcFile, 'utf8');
          await atomicFs.atomicWriteText(join(currentMcpDir, fileName), body);
        }
      }
      const srcSharedDir = join(pkgMcpRoot, 'shared');
      if (await pathExists(srcSharedDir)) {
        // 原地逐文件原子同步 shared/，既避开 Windows fs.watch 目录句柄占用的 EPERM，也保留 macOS/Linux 目录 inode 避免监听器失效
        await syncDirectoryFilesInPlace(srcSharedDir, join(currentMcpDir, 'shared'), atomicFs);
      }
      sharedSynced = true;
    }

    // 2. 为该包内的真实 MCP 模块目录（含 mcp.json）原子切换 current 指针
    const subEntries = await readdir(pkgMcpRoot, { withFileTypes: true }).catch(() => []);
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      const subDir = join(pkgMcpRoot, sub.name);
      if (!await pathExists(join(subDir, 'mcp.json'))) continue;
      await switchSymlinkAtomic(subDir, join(currentMcpDir, sub.name));
      syncedDirs.push(sub.name);
    }
  }

  if (syncedDirs.length === 0) return null;

  // 3. 原子写入版本代次标记，通知已运行的 MCP Supervisor 无感热重载
  const generationFile = join(currentMcpDir, '.generation');
  await atomicFs.atomicWriteJson(
    generationFile,
    {
      schemaVersion: 1,
      minReaderVersion: 1,
      release: meta.release,
      gitSha: meta.gitSha,
      generation: randomUUID(),
      updatedAt: new Date().toISOString(),
    },
    { backupLastGood: false },
  );

  return { currentMcpDir, syncedDirs, generationFile };
}

async function resolveHeadlessProfileScript(
  env: NodeJS.ProcessEnv,
  updateHome?: string,
  repoRoot?: string,
): Promise<string | null> {
  const candidates = [
    join(resolve(updateHome ?? resolveUpdateHome(env)), 'current', 'mcp', 'browser_task', 'headless-profile.mjs'),
    join(resolve(repoRoot ?? resolveRepoRoot(env)), 'mcp', 'browser_task', 'headless-profile.mjs'),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return null;
}

export async function triggerExtensionReloads(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options: {
    readonly updateHome?: string;
    readonly repoRoot?: string;
    readonly skipRegister?: boolean;
    readonly forceReloadExtension?: boolean;
    readonly restartHeadless?: (provider: string) => Promise<void>;
  } = {},
): Promise<readonly ExtensionReloadAttempt[]> {
  const configFile = resolveBrowserConfigPath(env);
  const config = await readJsonOptional<{
    browserProviders?: Array<{ name: string; enabled?: boolean; transport?: string; headless?: boolean }>;
  }>(configFile);
  if (!config?.browserProviders?.length) return [];
  const stateDir = dirname(configFile);
  const resolvedUpdateHome = resolve(options.updateHome ?? resolveUpdateHome(env));
  const results: ExtensionReloadAttempt[] = [];
  let cachedHeadlessScript: string | null | undefined;
  for (const item of config.browserProviders) {
    if (item.enabled === false || item.transport !== 'stagehand-native') continue;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(item.name)) continue;

    // Linux --headless=new 下 chrome.runtime.reload() 不会自动唤醒 Service Worker 重连 Native Host，
    // 直接重启对应无头实例以重新加载最新扩展并保持持久 user-data 登录态。
    if (item.headless === true) {
      try {
        if (options.restartHeadless) {
          await options.restartHeadless(item.name);
        } else {
          if (cachedHeadlessScript === undefined) {
            cachedHeadlessScript = await resolveHeadlessProfileScript(env, resolvedUpdateHome, options.repoRoot);
          }
          if (!cachedHeadlessScript) {
            results.push({ provider: item.name, reloaded: false, method: 'headless-restart', reason: '未找到 headless-profile.mjs' });
            continue;
          }
          const restartArgs = [
            cachedHeadlessScript,
            'restart',
            item.name,
            ...(options.skipRegister ? ['--skip-register'] : []),
            ...(options.forceReloadExtension ? ['--force-reload-extension'] : []),
            '--json',
          ];
          await exec(process.execPath, restartArgs, {
            cwd: dirname(cachedHeadlessScript),
            env: { ...env, AAP_BROWSER_TASK_CONFIG: configFile, AAP_UPDATE_HOME: resolvedUpdateHome },
            windowsHide: true,
            timeout: 45_000,
          });
        }
        results.push({ provider: item.name, reloaded: true, method: 'headless-restart' });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        results.push({ provider: item.name, reloaded: false, method: 'headless-restart', reason: `无头实例重启失败：${msg.split('\n')[0]}` });
      }
      continue;
    }

    const prefix = join(stateDir, `stagehand-native-${item.name}`);
    const pairing = await readJsonOptional<{ token?: string; instance?: string }>(`${prefix}.json`);
    const endpoint = await readJsonOptional<{ port?: number; instance?: string }>(`${prefix}.endpoint.json`);
    if (!pairing?.token || !endpoint?.port || pairing.instance !== endpoint.instance) {
      results.push({ provider: item.name, reloaded: false, method: 'reload', reason: '扩展未在线或未配对' });
      continue;
    }
    try {
      const res = await fetchImpl(`http://127.0.0.1:${endpoint.port}/reload`, {
        method: 'POST',
        headers: { authorization: `Bearer ${pairing.token}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        results.push({ provider: item.name, reloaded: true, method: 'reload' });
      } else {
        const body = await res.json().catch(() => ({})) as { error?: string };
        results.push({ provider: item.name, reloaded: false, method: 'reload', reason: body.error ?? `HTTP ${res.status}` });
      }
    } catch {
      results.push({ provider: item.name, reloaded: false, method: 'reload', reason: '扩展当前离线（未打开对应 Chrome Profile）' });
    }
  }
  return results;
}

export async function checkUpdate(options: {
  readonly source?: 'github' | 'local' | 'git';
  readonly version?: string;
  readonly repo?: string;
  readonly manifestPath?: string;
  readonly only?: readonly UpdateComponent[];
  readonly force?: boolean;
  readonly repoRoot?: string;
  readonly updateHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
} = {}): Promise<UpdateCheckResult> {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? resolveRepoRoot(env));
  const updateHome = resolve(options.updateHome ?? resolveUpdateHome(env));
  const source = options.source ?? (options.manifestPath ? 'local' : 'github');
  const local = await collectLocalVersions({ repoRoot, updateHome, env });

  let targetManifest: ReleaseManifest;
  let repo: string | undefined;

  if (source === 'github') {
    repo = await resolveGitHubRepo(repoRoot, options.repo, env, updateHome);
    const fetched = await fetchGitHubRelease({
      repo,
      ...(options.version ? { version: options.version } : {}),
      env,
      ...(options.apiBaseUrl ? { apiBaseUrl: options.apiBaseUrl } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    targetManifest = fetched.manifest;
  } else if (options.manifestPath) {
    const loaded = await readJsonOptional<ReleaseManifest>(resolve(options.manifestPath));
    if (!loaded || loaded.schemaVersion !== 1) {
      throw new Error(`本地发行清单无效：${options.manifestPath}`);
    }
    targetManifest = loaded;
  } else {
    // 直接对比当前仓库源码版本与已安装版本（从 repoRoot 读取真实目标版本与 HEAD，避免和已安装 state.json 自比）
    const repoPkg = await readJsonOptional<{ version?: string }>(join(local.repoRoot, 'package.json'));
    const targetCliVersion = repoPkg?.version ?? local.cli.version;
    const headSha = await exec('git', ['rev-parse', 'HEAD'], { cwd: local.repoRoot, windowsHide: true, timeout: 5000 }).then(r => r.stdout.trim(), () => '');
    const targetGitSha = headSha || local.cli.gitSha || '0'.repeat(40);
    const mcpEntries: Record<string, ReleaseAssetEntry> = {};
    for (const [name, info] of Object.entries(local.mcp)) {
      mcpEntries[name] = { version: info.version, dir: info.dir, entry: info.entry, asset: '', bytes: 0, sha256: '' };
    }
    const localSkillEntries: Record<string, ReleaseAssetEntry> = {};
    for (const [name, info] of Object.entries(local.skill)) {
      if (info.repoVersion) {
        localSkillEntries[name] = { version: info.repoVersion, asset: '', bytes: 0, sha256: '' };
      }
    }
    targetManifest = {
      schemaVersion: 1,
      minReaderVersion: 1,
      release: `v${targetCliVersion}`,
      gitSha: targetGitSha,
      createdAt: new Date().toISOString(),
      node: '>=22.18.0',
      components: {
        cli: { version: targetCliVersion, asset: '', bytes: 0, sha256: '' },
        mcp: mcpEntries,
        extension: {
          stagehand: {
            version: local.extension.stagehand.repoVersion ?? '0.0.0',
            asset: '',
            bytes: 0,
            sha256: '',
          },
        },
        skill: localSkillEntries,
        nativeHost: {
          protocolVersion: local.nativeHost.protocolVersion,
          scriptSha256: local.nativeHost.scriptSha256 ?? '',
        },
      },
    };
  }

  if (source === 'github' || options.manifestPath) snapshots.validateManifest(targetManifest, options.version);
  const plan = planUpdate(local, targetManifest, {
    ...(options.only ? { only: options.only } : {}),
    ...(options.force ? { force: options.force } : {}),
  });
  return {
    source,
    ...(repo ? { repo } : {}),
    targetRelease: targetManifest.release,
    targetGitSha: targetManifest.gitSha,
    local,
    plan,
    hasUpdates: plan.some(item => item.action !== 'unchanged'),
  };
}

async function loadCatalog(file: string, tag: string) {
  return await import(`${pathToFileURL(file).href}?v=${Date.now()}-${tag}`) as {
    list(): Promise<Array<{ name: string; supported: boolean; defaultInstall?: boolean }>>;
    install(servers: readonly unknown[], client: string | undefined, env: NodeJS.ProcessEnv): Promise<unknown>;
  };
}

export async function applyUpdate(options: {
  readonly source?: 'github' | 'local' | 'git';
  readonly version?: string;
  readonly repo?: string;
  readonly manifestPath?: string;
  readonly only?: readonly UpdateComponent[];
  readonly client?: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
  readonly skipBuild?: boolean;
  readonly repoRoot?: string;
  readonly updateHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
} = {}): Promise<UpdateApplyResult> {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? resolveRepoRoot(env));
  const updateHome = resolve(options.updateHome ?? resolveUpdateHome(env));
  const source = options.source ?? (options.manifestPath ? 'local' : 'github');
  const selected = new Set<UpdateComponent>(options.only?.length ? options.only : ALL_UPDATE_COMPONENTS);

  if (source === 'git' && !options.dryRun) {
    await exec('git', ['pull', '--ff-only'], { cwd: repoRoot, windowsHide: true, timeout: 60000 });
  }

  const local = await collectLocalVersions({ repoRoot, updateHome, env });
  let targetManifest: ReleaseManifest;
  let bundleSourceDir: string | null = null;
  let stagingBundleDir: string | null = null;
  let stagingSnapshot: string | null = null;
  let updateLease: { release(): Promise<void> } | null = null;
  let githubAssets: ReadonlyMap<string, GitHubReleaseAsset> | null = null;
  let githubToken: string | undefined;
  let resolvedRepo: string | undefined;

  try {
    if (source === 'github') {
      resolvedRepo = await resolveGitHubRepo(repoRoot, options.repo, env, updateHome);
      const fetched = await fetchGitHubRelease({
        repo: resolvedRepo,
        ...(options.version ? { version: options.version } : {}),
        env,
        ...(options.apiBaseUrl ? { apiBaseUrl: options.apiBaseUrl } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      targetManifest = fetched.manifest;
      githubAssets = fetched.assets;
      githubToken = fetched.token;
    } else if (options.manifestPath) {
      const manifestFile = resolve(options.manifestPath);
      const loaded = await readJsonOptional<ReleaseManifest>(manifestFile);
      if (!loaded || loaded.schemaVersion !== 1) throw new Error(`本地发行清单无效：${manifestFile}`);
      targetManifest = loaded;
      bundleSourceDir = dirname(manifestFile);
    } else {
      if (!options.dryRun && !options.skipBuild && selected.has('cli')) {
        const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
        await exec(process.execPath, [tscBin, '--build', 'tsconfig.build.json'], {
          cwd: repoRoot, env, windowsHide: true, timeout: 180000,
        });
      }
      const bundleMod = await import(pathToFileURL(join(repoRoot, 'scripts', 'aap-bundle.mjs')).href) as {
        packBundle(opts: { root: string; outDir: string; releaseTag?: string; only?: readonly string[] }): Promise<{ manifest: ReleaseManifest }>;
      };
      stagingBundleDir = join(updateHome, '.staging-bundle', `${process.pid}-${Date.now()}`);
      const repoPkg = await readJsonOptional<{ version?: string }>(join(repoRoot, 'package.json'));
      const baseTag = options.version?.trim() || `v${repoPkg?.version || local.cli.version}`;
      const resolvedLocalTag = !options.version && await pathExists(join(updateHome, 'snapshots', baseTag))
        ? `${baseTag}-local.${Date.now()}`
        : baseTag;
      const packed = await bundleMod.packBundle({
        root: repoRoot,
        outDir: stagingBundleDir,
        releaseTag: resolvedLocalTag,
        only: [...selected],
      });
      targetManifest = packed.manifest;
      bundleSourceDir = stagingBundleDir;
    }

    snapshots.validateManifest(targetManifest, options.version);
    const plan = planUpdate(local, targetManifest, {
      ...(options.only ? { only: options.only } : {}),
      ...(options.force ? { force: options.force } : {}),
    });
    const snapshotDir = join(updateHome, 'snapshots', targetManifest.release);
    const extensionCurrentDir = join(updateHome, 'extensions', 'stagehand', 'current');

    if (options.dryRun) {
      return {
        ok: true, dryRun: true, source, release: targetManifest.release, gitSha: targetManifest.gitSha,
        snapshotDir, extensionCurrentDir, plan, applied: [], extensionReloads: [], manualActions: [],
      };
    }

    const leaseMod = await loadSharedModule<CrossProcessLeaseModule>('cross-process-lease.mjs', env);
    updateLease = await leaseMod.acquireCrossProcessLease({
      scope: 'update', key: 'lifecycle', purpose: `apply:${targetManifest.release}`,
      ttlMs: 10 * 60_000, waitTimeoutMs: 0, env,
    });

    await snapshots.recover(updateHome);
    const prevState = await readUpdateState(updateHome, env);
    const current = prevState?.current;
    const hostScript = join(updateHome, 'current/mcp/browser_task/stagehand-native-host.mjs');
    if (selected.has('native-host') && !selected.has('mcp') &&
        (!await pathExists(hostScript) || await sha256NormalizedTextFile(hostScript) !== targetManifest.components.nativeHost.scriptSha256)) {
      throw new Error('Native Host 脚本不匹配，请同时更新 mcp 和 native-host。');
    }
    const cached = await pathExists(snapshotDir);
    if (cached) {
      const stored = await readJsonOptional<ReleaseManifest>(join(snapshotDir, 'release-manifest.json'));
      if (stored?.gitSha !== targetManifest.gitSha || JSON.stringify(stored.components) !== JSON.stringify(targetManifest.components)) {
        throw new Error('同名发行快照内容冲突，拒绝覆盖。');
      }
      const receipt = await snapshots.verifySnapshot(snapshotDir, targetManifest.release, targetManifest.gitSha);
      if (current?.release === targetManifest.release && !options.force && !options.client &&
          plan.every(item => item.action === 'unchanged') &&
          (!selected.has('cli') || (current.cliBinPath && current.cliShimSha256 &&
            await sha256File(current.cliBinPath).catch(() => '') === current.cliShimSha256)) &&
          await snapshots.matchesActive(updateHome, snapshotDir, receipt, selected)) {
        return { ok: true, dryRun: false, source, release: current.release, gitSha: current.gitSha,
          snapshotDir, extensionCurrentDir, plan, applied: [], extensionReloads: [], manualActions: [] };
      }
    }

    stagingSnapshot = join(updateHome, 'snapshots', `.staging-${targetManifest.release}-${process.pid}-${Date.now()}`);
    const archivesDir = join(stagingSnapshot, 'archives');
    await mkdir(archivesDir, { recursive: true });

    const prepareAsset = async (entry: ReleaseAssetEntry): Promise<string> => {
      const destArchive = join(archivesDir, entry.asset);
      if (source === 'github') {
        const remoteAsset = githubAssets?.get(entry.asset);
        if (!remoteAsset) throw new Error(`GitHub Release 缺少资产：${entry.asset}`);
        await downloadAndVerifyAsset(remoteAsset, entry, destArchive, {
          ...(githubToken ? { token: githubToken } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
      } else if (bundleSourceDir) {
        const srcArchive = join(bundleSourceDir, entry.asset);
        await cp(srcArchive, destArchive);
        await verifyLocalAsset(destArchive, entry);
      }
      return destArchive;
    };

    const applied: string[] = [];
    let extensionReloads: readonly ExtensionReloadAttempt[] = [];
    const manualActions: string[] = [];

    let rawMcp: Record<string, string> = {};
    // Prepare 阶段：在 stagingSnapshot 内完成解压、npm ci 与原生 Helper 构建校验，零触碰现网 current 指针
    if (selected.has('cli')) {
      const archive = await prepareAsset(targetManifest.components.cli);
      await extractTarGz(archive, join(stagingSnapshot, 'platform'));
      applied.push(`cli@${targetManifest.components.cli.version}`);
    }
    if (selected.has('mcp')) {
      for (const [name, entry] of Object.entries(targetManifest.components.mcp)) {
        const archive = await prepareAsset(entry);
        await extractTarGz(archive, join(stagingSnapshot, 'mcp', name));
        applied.push(`mcp:${name}@${entry.version}`);
      }
      if (targetManifest.components.mcp.aap_browser_use) {
        const bundled = join(stagingSnapshot, 'mcp/aap_browser_use/mcp/browser_task/stagehand-native-host.mjs');
        if (await sha256NormalizedTextFile(bundled) !== targetManifest.components.nativeHost.scriptSha256) {
          throw new Error('Native Host 脚本与发行清单不符。');
        }
      }
      rawMcp = await snapshots.inspect(stagingSnapshot, targetManifest);
      for (const name of Object.keys(targetManifest.components.mcp)) {
        const snapCatalog = join(stagingSnapshot, 'mcp', name, 'mcp', 'catalog.mjs');
        if (!await pathExists(snapCatalog)) continue;
        const catalog = await loadCatalog(snapCatalog, name);
        const allEntries = (await catalog.list()).filter(item => item.supported);
        const exact = allEntries.filter(item => item.name === name);
        const available = exact.length > 0 ? exact : allEntries;
        if (available.length > 0) await catalog.install(available, undefined, env);
      }
    }
    if (selected.has('extension') && targetManifest.components.extension.stagehand) {
      const extEntry = targetManifest.components.extension.stagehand;
      const archive = await prepareAsset(extEntry);
      await extractTarGz(archive, join(stagingSnapshot, 'extensions', 'stagehand'));
      applied.push(`extension:stagehand@${extEntry.version}`);
    }
    if (selected.has('skill')) {
      for (const [name, entry] of Object.entries(targetManifest.components.skill ?? {})) {
        const archive = await prepareAsset(entry);
        await extractTarGz(archive, join(stagingSnapshot, 'skills', name));
        applied.push(`skill:${name}@${entry.version}`);
      }
    }
    await writeFile(join(stagingSnapshot, 'release-manifest.json'), `${JSON.stringify(targetManifest, null, 2)}\n`, 'utf8');

    const previous = source === 'github' || options.manifestPath ? await snapshots.sourceSnapshots(updateHome, current) : {};
    const receipt = await snapshots.sealCandidate(stagingSnapshot, targetManifest, previous, rawMcp);
    if (cached) {
      await snapshots.extendSnapshot(snapshotDir, stagingSnapshot, targetManifest, receipt);
      await rm(stagingSnapshot, { recursive: true, force: true });
    } else {
      await renameWithWinRetry(stagingSnapshot, snapshotDir);
    }
    stagingSnapshot = null;

    await snapshots.checkpoint(updateHome, targetManifest, selected);
    let cliBinPath: string | undefined;
    let globalCliLink: string | undefined;
    let extensionSynced = false;
    const skillLinks: string[] = [];
    let mcpCurrentDir: string | undefined;
    let nativeHostUpdated = false;

    {
      if (selected.has('cli') && await pathExists(join(snapshotDir, 'platform', 'dist', 'cli', 'index.js'))) {
        const shim = await switchPlatformAndInstallShim(updateHome, snapshotDir, { ...env, AAP_SKIP_GLOBAL_BIN: '1' });
        cliBinPath = shim.cliBinPath;
        globalCliLink = shim.globalCliLink;
      }
      if (selected.has('extension') && await pathExists(join(snapshotDir, 'extensions', 'stagehand'))) {
        await syncDirectoryAtomic(join(snapshotDir, 'extensions', 'stagehand'), extensionCurrentDir);
        extensionSynced = true;
      }
      if (selected.has('skill')) {
        for (const name of Object.keys(targetManifest.components.skill)) {
          const snapSkillDir = join(snapshotDir, 'skills', name);
          if (!await pathExists(snapSkillDir)) continue;
          const currentSkillDir = join(updateHome, 'skills', name, 'current');
          await syncDirectoryAtomic(snapSkillDir, currentSkillDir);
        }
      }
      if (selected.has('mcp')) {
        const syncedMcp = await syncCurrentMcpTree(updateHome, snapshotDir, {
          release: targetManifest.release, gitSha: targetManifest.gitSha,
        }, env);
        if (syncedMcp) {
          mcpCurrentDir = syncedMcp.currentMcpDir;
        }
        manualActions.push('已通过 AAP Supervisor 连接的 MCP 将在空闲时自动热切换至最新版。');
      }
    }

    // --only 局部更新保留未选组件的既有版本，绝不误覆写为未安装目标版本
    const prevComp = prevState?.current?.components;
    const nextCurrent: UpdateState['current'] = {
      release: targetManifest.release,
      gitSha: targetManifest.gitSha,
      source,
      ...(resolvedRepo ? { repo: resolvedRepo } : prevState?.current?.repo ? { repo: prevState.current.repo } : {}),
      updatedAt: new Date().toISOString(),
      snapshotDir,
      cliShimSha256: cliBinPath ? await sha256File(cliBinPath) : current?.cliShimSha256,
      sources: { ...current?.sources, ...Object.fromEntries([...selected].map(key => [key, targetManifest.release])) },
      ...(cliBinPath ? { cliBinPath } : prevState?.current?.cliBinPath ? { cliBinPath: prevState.current.cliBinPath } : {}),
      components: {
        cli: selected.has('cli') ? targetManifest.components.cli.version : (prevComp?.cli ?? local.cli.version),
        mcp: selected.has('mcp')
          ? Object.fromEntries(Object.entries(targetManifest.components.mcp).map(([k, v]) => [k, v.version]))
          : (prevComp?.mcp ?? Object.fromEntries(Object.entries(local.mcp).map(([k, v]) => [k, v.version]))),
        extension: selected.has('extension')
          ? Object.fromEntries(Object.entries(targetManifest.components.extension).map(([k, v]) => [k, v.version]))
          : (prevComp?.extension ?? (local.extension.stagehand.installedVersion ? { stagehand: local.extension.stagehand.installedVersion } : {})),
        skill: selected.has('skill')
          ? Object.fromEntries(Object.entries(targetManifest.components.skill).map(([k, v]) => [k, v.version]))
          : (prevComp?.skill ?? Object.fromEntries(
              Object.entries(local.skill).filter(([, v]) => v.installedVersion).map(([k, v]) => [k, v.installedVersion!]),
            )),
        nativeHostSha256: selected.has('native-host')
          ? '' // registered hash is committed only after setup succeeds
          : (prevComp?.nativeHostSha256 ?? local.nativeHost.scriptSha256 ?? ''),
      },
    };
    const nextState: UpdateState = {
      schemaVersion: 1,
      minReaderVersion: 1,
      current: nextCurrent,
      ...(prevState?.current && prevState.current.release !== nextCurrent.release
        ? { previous: prevState.current }
        : prevState?.previous
          ? { previous: prevState.previous }
          : {}),
    };
    await writeUpdateState(updateHome, nextState, prevState, env);
    // Client configuration and global links may only refer to committed local files.
    try {
      if (cliBinPath) globalCliLink = await linkGlobalCli(cliBinPath, env);
      if (selected.has('skill')) for (const name of Object.keys(targetManifest.components.skill)) {
        skillLinks.push(...await linkGlobalSkillDirs(name, join(updateHome, 'skills', name, 'current'), env));
      }
      if (selected.has('mcp')) {
        if (options.client) {
          const currentCatalog = mcpCurrentDir ? join(mcpCurrentDir, 'catalog.mjs') : null;
          const catalogFile = currentCatalog && await pathExists(currentCatalog)
            ? currentCatalog
            : join(repoRoot, 'mcp', 'catalog.mjs');
          if (await pathExists(catalogFile)) {
            const catalog = await loadCatalog(catalogFile, 'reg');
            const available = (await catalog.list()).filter(item => item.supported && item.defaultInstall !== false);
            if (available.length === 0) throw new Error(`未能从 ${catalogFile} 发现任何当前平台支持的 MCP，无法刷新客户端配置。`);
            await catalog.install(available, options.client, env);
          }
        }
      }
      if (selected.has('native-host')) {
        const nativePlan = plan.find(item => item.component === 'native-host');
        const currentNativeSetup = join(updateHome, 'current', 'mcp', 'browser_task', 'setup-stagehand-native.mjs');
        const setupScript = await pathExists(currentNativeSetup)
          ? currentNativeSetup
          : join(repoRoot, 'mcp/browser_task/setup-stagehand-native.mjs');
        const browserConfig = resolveBrowserConfigPath(env);
        const launcherFile = join(dirname(browserConfig), 'stagehand-native-host', 'launcher.txt');
        const launcherText = await readFile(launcherFile, 'utf8').catch(() => '');
        const expectedPrefix = join(updateHome, 'current', 'mcp', 'browser_task');
        const pinned = process.platform === 'win32'
          ? launcherText.toLowerCase().includes(expectedPrefix.toLowerCase())
          : launcherText.includes(expectedPrefix);
        const needsSwitch = await pathExists(currentNativeSetup) && !pinned;
        if (local.nativeHost.registered && (nativePlan?.action !== 'unchanged' || options.force || needsSwitch)) {
          if (!await pathExists(setupScript) || !await pathExists(browserConfig)) throw new Error('Native Host 注册文件缺失。');
          await exec(process.execPath, [setupScript, '--all'], { cwd: dirname(setupScript), env: { ...env, AAP_BROWSER_TASK_CONFIG: browserConfig }, windowsHide: true, timeout: 30000 });
          applied.push(`native-host@${targetManifest.components.nativeHost.scriptSha256.slice(0, 12)}`);
          nativeHostUpdated = true;
        }
        if (local.nativeHost.registered) {
          const components = { ...nextCurrent.components, nativeHostSha256: targetManifest.components.nativeHost.scriptSha256 };
          await writeUpdateState(updateHome, { ...nextState, current: { ...nextCurrent, components } }, nextState, env);
        }
      }
    } catch (error) {
      throw new Error('本地组件已激活，外部注册未完成，请核对客户端配置。' + String(error), { cause: error });
    }

    // 扩展、Native Host、Browser MCP 变更或 local 热切含 mcp 时统一触发重载/无头重启
    const browserMcpChanged = selected.has('mcp') && (
      source === 'local'
      || Boolean(options.force)
      || plan.some(item => item.component === 'mcp:aap_browser_use' && item.action !== 'unchanged')
    );
    if (extensionSynced || nativeHostUpdated || browserMcpChanged) {
      extensionReloads = await triggerExtensionReloads(env, options.fetchImpl, {
        updateHome, repoRoot, skipRegister: nativeHostUpdated, forceReloadExtension: extensionSynced,
      });
      if (extensionSynced && (extensionReloads.length === 0 || extensionReloads.some(item => !item.reloaded))) {
        manualActions.push(
          `Chrome 扩展已同步至 ${extensionCurrentDir}（v${targetManifest.components.extension.stagehand?.version ?? ''}）。`
          + '如 Chrome 尚未自动重载，请打开 chrome://extensions 点击刷新（首次使用可改为加载该固定目录）。',
        );
      }
    }


    const committed = await readUpdateState(updateHome, env);
    await snapshots.saveActivation(snapshotDir, committed?.current);
    await appendHistory(updateHome, {
      event: 'update.applied', source, release: targetManifest.release, gitSha: targetManifest.gitSha, applied,
    });
    await rm(join(snapshotDir, 'archives'), { recursive: true, force: true }).catch(() => {});
    await pruneOldSnapshots(updateHome, {
      keep: 5,
      preserve: [nextState.current.release, ...Object.values(nextCurrent.sources ?? {}),
        ...(nextState.previous ? [nextState.previous.release, ...Object.values(nextState.previous.sources ?? {})] : [])],
    }).catch(() => {});

    return {
      ok: true, dryRun: false, source, release: targetManifest.release, gitSha: targetManifest.gitSha,
      snapshotDir, extensionCurrentDir,
      ...(mcpCurrentDir ? { mcpCurrentDir } : {}),
      ...(cliBinPath ? { cliBinPath } : {}),
      ...(globalCliLink ? { globalCliLink } : {}),
      ...(skillLinks.length > 0 ? { skillLinks } : {}),
      plan, applied, extensionReloads, manualActions,
    };
  } finally {
    if (stagingSnapshot) await rm(stagingSnapshot, { recursive: true, force: true }).catch(() => {});
    if (updateLease) {
      try { await snapshots.recover(updateHome); } finally { await updateLease.release(); }
    }
    if (stagingBundleDir) await rm(stagingBundleDir, { recursive: true, force: true }).catch(() => {});
  }
}

const VALID_RELEASE_NAME = /^[A-Za-z0-9._-]+$/;

export async function rollbackUpdate(options: {
  readonly toRelease?: string;
  readonly updateHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
} = {}): Promise<UpdateRollbackResult> {
  if (options.toRelease !== undefined) {
    if (!VALID_RELEASE_NAME.test(options.toRelease) || options.toRelease === '.' || options.toRelease === '..') {
      throw new Error(`非法的回滚目标版本名（存在路径穿越风险）：${options.toRelease}`);
    }
  }
  const env = options.env ?? process.env;
  const updateHome = resolve(options.updateHome ?? resolveUpdateHome(env));
  const leaseMod = await loadSharedModule<CrossProcessLeaseModule>('cross-process-lease.mjs', env);
  const rollbackLease = await leaseMod.acquireCrossProcessLease({
    scope: 'update',
    key: 'lifecycle',
    purpose: `rollback:${options.toRelease ?? 'previous'}`,
    ttlMs: 10 * 60_000,
    waitTimeoutMs: 0,
    env,
  });

  try {
    await snapshots.recover(updateHome);
    const state = await readUpdateState(updateHome, env);
    if (!state?.current) throw new Error('尚未记录任何已激活的更新快照，无法回滚。');

    let target: UpdateState['current'] | undefined;
    if (options.toRelease && options.toRelease !== state.previous?.release) {
      const dir = join(updateHome, 'snapshots', options.toRelease);
      const recorded = await readJsonOptional<UpdateState['current']>(join(dir, 'activation.json'));
      if (!recorded?.sources || recorded.release !== options.toRelease || recorded.snapshotDir !== dir) {
        throw new Error(`找不到完整的快照激活记录：${options.toRelease}`);
      }
      target = recorded;
    } else {
      target = state.previous;
    }
    if (!target) throw new Error('没有上一版本快照可供回滚。');
    if (!await pathExists(join(target.snapshotDir, 'release-manifest.json'))) {
      throw new Error(`回滚目标快照已缺失或损坏：${target.snapshotDir}`);
    }

    const extensionCurrentDir = join(updateHome, 'extensions', 'stagehand', 'current');
    await snapshots.verifySnapshot(target.snapshotDir, target.release, target.gitSha);
    const rollbackManifest = await readJsonOptional<ReleaseManifest>(join(target.snapshotDir, 'release-manifest.json'));
    const sources = await snapshots.sourceSnapshots(updateHome, target);
    for (const key of ['cli', 'mcp', 'extension', 'skill'] as const) {
      if (state.current.sources?.[key] && !sources[key]) throw new Error(`回滚快照缺少已安装组件 ${key} 的来源。`);
    }
    const platform = sources.cli?.dir ?? target.snapshotDir;
    await snapshots.checkpoint(updateHome, sources.skill?.manifest ?? rollbackManifest, new Set(ALL_UPDATE_COMPONENTS));
    const extSnapshot = join(sources.extension?.dir ?? target.snapshotDir, 'extensions', 'stagehand');
    let cliBinPath: string | undefined;
    let extensionReloads: readonly ExtensionReloadAttempt[] = [];
    const manualActions: string[] = [];

    if (await pathExists(join(platform, 'platform', 'dist', 'cli', 'index.js'))) {
      const shim = await switchPlatformAndInstallShim(updateHome, platform, { ...env, AAP_SKIP_GLOBAL_BIN: '1' });
      cliBinPath = shim.cliBinPath;
    }

    let extensionRolledBack = false;
    if (await pathExists(extSnapshot)) {
      await syncDirectoryAtomic(extSnapshot, extensionCurrentDir);
      extensionRolledBack = true;
    }
    const skillSnapshotBase = join(sources.skill?.dir ?? target.snapshotDir, 'skills');
    const skillEntries = await readdir(skillSnapshotBase, { withFileTypes: true }).catch(() => []);
    for (const entry of skillEntries) {
      if (!entry.isDirectory()) continue;
      const currentSkillDir = join(updateHome, 'skills', entry.name, 'current');
      await syncDirectoryAtomic(join(skillSnapshotBase, entry.name), currentSkillDir);
    }
    let mcpCurrentDir: string | undefined;
    const syncedMcp = await syncCurrentMcpTree(updateHome, sources.mcp?.dir ?? target.snapshotDir, {
      release: sources.mcp?.manifest.release ?? target.release,
      gitSha: sources.mcp?.manifest.gitSha ?? target.gitSha,
    }, env);
    if (syncedMcp) {
      mcpCurrentDir = syncedMcp.currentMcpDir;
    }

    const nextState: UpdateState = {
      schemaVersion: 1,
      minReaderVersion: 1,
      current: {
        ...target, components: { ...target.components, nativeHostSha256: '' },
        ...(cliBinPath ? { cliBinPath, cliShimSha256: await sha256File(cliBinPath) } : {}),
        updatedAt: new Date().toISOString(),
      },
      previous: state.current,
    };
    await writeUpdateState(updateHome, nextState, state, env);
    if (cliBinPath) await linkGlobalCli(cliBinPath, env);
    for (const entry of skillEntries) if (entry.isDirectory()) {
      await linkGlobalSkillDirs(entry.name, join(updateHome, 'skills', entry.name, 'current'), env);
    }
    const currentNativeSetup = join(updateHome, 'current', 'mcp', 'browser_task', 'setup-stagehand-native.mjs');
    const browserConfig = resolveBrowserConfigPath(env);
    let nativeHostSetupRan = false;
    const launcher = join(dirname(browserConfig), 'stagehand-native-host', 'launcher.txt');
    if (await pathExists(launcher)) {
      try {
        const nativeHostSha256 = await sha256NormalizedTextFile(join(dirname(currentNativeSetup), 'stagehand-native-host.mjs'));
        await exec(process.execPath, [currentNativeSetup, '--all'], {
          cwd: dirname(currentNativeSetup), env: { ...env, AAP_BROWSER_TASK_CONFIG: browserConfig }, windowsHide: true, timeout: 30000,
        });
        const components = { ...target.components, nativeHostSha256 };
        await writeUpdateState(updateHome, { ...nextState, current: { ...nextState.current, components } }, nextState, env);
        nativeHostSetupRan = true;
      } catch (error) {
        throw new Error('本地回滚已提交，Native Host 注册未完成。' + String(error), { cause: error });
      }
    }
    if (extensionRolledBack || nativeHostSetupRan) {
      extensionReloads = await triggerExtensionReloads(env, options.fetchImpl, {
        updateHome,
        skipRegister: nativeHostSetupRan,
        forceReloadExtension: extensionRolledBack,
      });
      if (extensionRolledBack && (extensionReloads.length === 0 || extensionReloads.some(item => !item.reloaded))) {
        manualActions.push(`Chrome 扩展已回滚至 ${target.release}（${extensionCurrentDir}），如未自动重载请在 chrome://extensions 刷新。`);
      }
    }
    manualActions.push('已通过 AAP Supervisor 连接的 MCP 将在空闲时自动热回滚至目标版本。');


    await appendHistory(updateHome, {
      event: 'update.rolled_back',
      fromRelease: state.current.release,
      toRelease: target.release,
    });

    return {
      ok: true,
      fromRelease: state.current.release,
      toRelease: target.release,
      snapshotDir: target.snapshotDir,
      extensionCurrentDir,
      ...(mcpCurrentDir ? { mcpCurrentDir } : {}),
      ...(cliBinPath ? { cliBinPath } : {}),
      extensionReloads,
      manualActions,
    };
  } finally {
    try { await snapshots.recover(updateHome); } finally { await rollbackLease.release(); }
  }
}

/**
 * 滚动清理 snapshots/ 目录下过旧的历史快照，保留最近 keep 个及 preserve 列表中受保护的发布版本
 * （当前激活版本与上一回滚版本），跳过 .staging- 临时目录。
 */
export async function pruneOldSnapshots(
  updateHome: string,
  options: { readonly keep?: number; readonly preserve?: readonly string[] } = {},
): Promise<readonly string[]> {
  const keep = Math.max(1, options.keep ?? 10);
  const protectedNames = new Set((options.preserve ?? []).filter(Boolean));
  const snapshotsDir = join(updateHome, 'snapshots');
  const snapshotsReal = await realpath(snapshotsDir).catch(() => resolve(snapshotsDir));
  const protectPointer = async (ptrPath: string): Promise<void> => {
    const resolved = await realpath(ptrPath).catch(() => null);
    const rel = resolved ? relative(snapshotsReal, resolved) : '';
    const snapName = rel && !rel.startsWith('..') && !rel.includes(':') ? rel.split(/[\\/]/)[0] : '';
    if (snapName) protectedNames.add(snapName);
  };
  await protectPointer(join(updateHome, 'current', 'platform'));
  const currentMcpBase = join(updateHome, 'current', 'mcp');
  for (const ent of await readdir(currentMcpBase, { withFileTypes: true }).catch(() => [])) {
    if (ent.isSymbolicLink() || ent.isDirectory()) await protectPointer(join(currentMcpBase, ent.name));
  }
  let entries;
  try {
    entries = await readdir(snapshotsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.staging-')) continue;
    const st = await stat(join(snapshotsDir, entry.name)).catch(() => null);
    candidates.push({ name: entry.name, mtimeMs: st?.mtimeMs ?? 0 });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const kept = new Set<string>(protectedNames);
  for (const item of candidates) {
    if (kept.size < keep + protectedNames.size && candidates.indexOf(item) < keep) {
      kept.add(item.name);
    }
  }
  const removed: string[] = [];
  for (const item of candidates) {
    if (kept.has(item.name)) continue;
    try {
      await rm(join(snapshotsDir, item.name), { recursive: true, force: true });
      removed.push(item.name);
    } catch {
      // 单个快照被占用时跳过，不阻塞主流程
    }
  }
  return removed;
}
