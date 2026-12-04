import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 统一解析 AAP 本机数据根目录（仅认 AAP_DATA_DIR，默认 ~/.local/share/aap）。
 */
export function resolveAapDataDir(env = process.env) {
  const override = env.AAP_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(homedir(), '.local', 'share', 'aap');
}

export function resolveAapLeasesDir(env = process.env) {
  return path.join(resolveAapDataDir(env), 'leases');
}

export function resolveAapUpdateHome(env = process.env) {
  const override = env.AAP_UPDATE_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveAapDataDir(env), 'updates');
}

export function resolveAapStateDbPath(env = process.env) {
  const override = env.AAP_STATE_DB?.trim();
  if (override) return override === ':memory:' ? ':memory:' : path.resolve(override);
  return path.join(resolveAapDataDir(env), 'state', 'aap.db');
}

export function resolveBrowserConfigPath(env = process.env) {
  const override = env.AAP_BROWSER_TASK_CONFIG?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveAapDataDir(env), 'mcp', 'browser_task', 'local.json');
}

export function resolveComputerConfigPath(env = process.env) {
  const override = env.AAP_COMPUTER_USE_CONFIG?.trim();
  if (override) return path.resolve(override);
  return path.join(resolveAapDataDir(env), 'mcp', 'computer_use', 'local.json');
}

export function resolveBrowserTracesDir(env = process.env) {
  return path.join(path.dirname(resolveBrowserConfigPath(env)), 'browser-recovery', 'traces');
}

export function resolveComputerTracesDir(env = process.env) {
  return path.join(path.dirname(resolveComputerConfigPath(env)), 'traces');
}

export function resolveHubTracesDir(env = process.env) {
  return path.join(resolveAapDataDir(env), 'traces', 'hub');
}

export function resolveRuntimeTracesDir(env = process.env) {
  return path.join(resolveAapDataDir(env), 'traces', 'runtime');
}

export function resolveRuntimeEventsPath(env = process.env) {
  return path.join(resolveRuntimeTracesDir(env), 'events.jsonl');
}
