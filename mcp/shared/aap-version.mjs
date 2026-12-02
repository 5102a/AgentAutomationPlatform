import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cache = new Map();

function normalizeRelease(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+\.\d+\.\d+/.test(trimmed)) return `v${trimmed}`;
  return trimmed;
}

function readJsonSyncSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function defaultStateFile(env = process.env) {
  const custom = env.AAP_UPDATE_STATE_FILE?.trim();
  if (custom) return path.resolve(custom);
  const updateHome = env.AAP_UPDATE_HOME?.trim();
  if (updateHome) return path.join(path.resolve(updateHome), 'state.json');
  const aapHome = env.AAP_DATA_DIR?.trim() || env.AAP_HOME?.trim();
  if (aapHome) return path.join(path.resolve(aapHome), 'updates', 'state.json');
  const home = env.HOME || env.USERPROFILE || homedir();
  return path.join(home, '.local', 'share', 'aap', 'updates', 'state.json');
}

function readRepoPackageVersion() {
  try {
    const repoPkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const pkg = readJsonSyncSafe(repoPkgPath);
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 解析当前 AAP 运行时版本元数据（进程内缓存，零运行时开销）。
 *
 * 读取优先级：
 * 1. 环境变量 `AAP_RELEASE` / `AAP_VERSION` + `AAP_RELEASE_SHA`
 * 2. 本机升级状态 `~/.local/share/aap/updates/state.json` 的 `current`
 * 3. 仓库根目录 `package.json` 的 `version`
 */
export function resolveAapRuntimeVersion({
  component,
  componentVersion,
  extensionVersion,
  env = process.env,
  stateFile,
} = {}) {
  const envRelease = normalizeRelease(env.AAP_RELEASE || env.AAP_VERSION);
  const envSha = typeof env.AAP_RELEASE_SHA === 'string' && env.AAP_RELEASE_SHA.trim()
    ? env.AAP_RELEASE_SHA.trim().slice(0, 12)
    : null;

  const state = readJsonSyncSafe(stateFile || defaultStateFile(env));
  const current = state && typeof state === 'object' ? state.current : null;
  const stateRelease = normalizeRelease(current?.release || current?.components?.cli);
  const stateCliVersion = typeof current?.components?.cli === 'string' && current.components.cli.trim()
    ? current.components.cli.trim()
    : null;
  const stateSha = typeof current?.gitSha === 'string' && current.gitSha.trim()
    ? current.gitSha.trim().slice(0, 12)
    : null;
  const stateComponentVersion = component && typeof current?.components?.mcp?.[component] === 'string'
    ? current.components.mcp[component].trim()
    : null;
  const stateExtensionVersion = typeof current?.components?.extension?.stagehand === 'string'
    ? current.components.extension.stagehand.trim()
    : null;

  const repoVersion = readRepoPackageVersion();
  const aapVersion = envRelease || stateRelease || normalizeRelease(repoVersion) || 'unknown';
  const cliVersion = stateCliVersion || repoVersion || (aapVersion !== 'unknown' ? aapVersion.replace(/^v/, '') : null);
  const resolvedComponentVersion = componentVersion || stateComponentVersion || null;
  const resolvedExtensionVersion = extensionVersion || (component === 'aap_browser_use' ? stateExtensionVersion : null);
  const gitSha = envSha || stateSha || null;

  return {
    aapVersion,
    ...(cliVersion ? { cliVersion } : {}),
    ...(component ? { component } : {}),
    ...(resolvedComponentVersion ? { componentVersion: resolvedComponentVersion } : {}),
    ...(resolvedExtensionVersion ? { extensionVersion: resolvedExtensionVersion } : {}),
    ...(gitSha ? { gitSha } : {}),
    platform: process.platform,
  };
}

export function getCachedAapRuntimeVersion(options = {}) {
  const key = JSON.stringify([
    options.component ?? null,
    options.componentVersion ?? null,
    options.extensionVersion ?? null,
    options.stateFile ?? null,
    options.env ? '__custom_env__' : null,
  ]);
  if (!options.env && cache.has(key)) return cache.get(key);
  const resolved = resolveAapRuntimeVersion(options);
  if (!options.env) cache.set(key, resolved);
  return resolved;
}

export function clearAapRuntimeVersionCache() {
  cache.clear();
}
