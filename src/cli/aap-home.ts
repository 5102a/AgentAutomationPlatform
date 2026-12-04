import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * AAP 外骨骼本机数据根目录及标准子路径解析器（零第三方依赖）。
 *
 * 所有运行态数据（`state/aap.db`、`leases/`、`updates/`、`mcp/`）统一收敛于
 * `AAP_DATA_DIR`（默认 `~/.local/share/aap/`），严禁污染任何项目工作区。
 */
export function resolveAapDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.AAP_DATA_DIR?.trim();
  if (dataDir) return resolve(dataDir);
  return join(homedir(), '.local', 'share', 'aap');
}

export function resolveUpdateHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_UPDATE_HOME?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'updates');
}

export function resolveBrowserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_BROWSER_TASK_CONFIG?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'mcp', 'browser_task', 'local.json');
}

export function resolveComputerConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_COMPUTER_USE_CONFIG?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'mcp', 'computer_use', 'local.json');
}
