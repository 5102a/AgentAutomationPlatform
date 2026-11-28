import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * 本机 T3 Code 设置的只读解析层（仅使用 node:* 标准库）。
 *
 * `aap doctor` 的 t3-providers 一致性与 `aap workflow route` 的 Provider 降级链就绪诊断
 * 必须共用同一份「T3CODE_HOME → userdata/settings.json → providerInstances」口径，
 * 否则两个入口会对同一个缺失实例给出不同结论。
 */

interface T3SettingsShape {
  readonly providerInstances?: unknown;
}

export interface T3InstanceSnapshot {
  /** 实际读取的 settings.json 绝对路径。 */
  readonly settingsPath: string;
  /**
   * 已启用（`enabled !== false`）的本机实例名，按名称排序。
   * 设置文件缺失、无法解析或缺少 providerInstances 时为 `null`——与空对象区分开，
   * 调用方才能如实说明「未配置」而不是「配置了 0 个」。
   */
  readonly availableInstances: readonly string[] | null;
}

/** 本机 T3 Code 设置目录：优先显式 T3CODE_HOME / AAP_RSI_T3_HOME，否则 ~/.t3。 */
export function resolveT3SettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.T3CODE_HOME?.trim() || env.AAP_RSI_T3_HOME?.trim();
  const home = explicit ? resolve(explicit) : join(homedir(), '.t3');
  return join(home, 'userdata', 'settings.json');
}

export async function readT3InstanceSnapshot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<T3InstanceSnapshot> {
  const settingsPath = resolveT3SettingsPath(env);
  let parsed: T3SettingsShape | null = null;
  try {
    parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as T3SettingsShape;
  } catch {
    parsed = null;
  }
  const instances = parsed?.providerInstances;
  if (!instances || typeof instances !== 'object' || Array.isArray(instances)) {
    return { settingsPath, availableInstances: null };
  }
  const available = Object.entries(instances as Record<string, unknown>)
    .filter(([, value]) => (value as { enabled?: unknown } | null)?.enabled !== false)
    .map(([name]) => name)
    .sort();
  return { settingsPath, availableInstances: available };
}
