import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * AAP 统一本机资产根目录解析器（仅依赖 node:* 标准库）。
 *
 * 资产归属硬边界：
 * - AAP 自身维护的运行态与治理资产（经验记忆、归档快照、AutoDream 游标/回执/草案、
 *   预设、自定义工作流、Trace 归档、更新包、Skill 母本等）一律收敛在 `AAP_DATA_DIR` /
 *   `AAP_HOME`（默认 `~/.local/share/aap/`）下，由 `aap` CLI 统一提供 CRUD 管理，
 *   严禁写入任何消费者业务代码仓库。
 * - 只有明确面向消费者赋予能力的资产（如 MCP 客户端注册、已确认安装的 Skill）才通过
 *   显式 `install` 入口同步到对应目标客户端目录。
 */

export function resolveAapDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.AAP_DATA_DIR?.trim();
  if (dataDir) return resolve(dataDir);
  const homeOverride = env.AAP_HOME?.trim();
  if (homeOverride) return resolve(homeOverride);
  return join(homedir(), '.local', 'share', 'aap');
}

export function resolveMemoryDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveAapDataDir(env), 'memory');
}

export function resolveMemoryFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_MEMORY_FILE?.trim();
  if (override) return resolve(override);
  return join(resolveMemoryDir(env), 'entries.json');
}

export function resolveMemoryArchiveDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_MEMORY_ARCHIVE_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveMemoryDir(env), 'archive');
}

export function resolveDreamDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_DREAM_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'dream');
}

export function resolveDreamStateFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDreamDir(env), 'state.json');
}

export function resolveDreamRunsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDreamDir(env), 'runs');
}

export function resolveDreamDraftsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDreamDir(env), 'drafts');
}

export function resolveSkillsStagingDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_SKILLS_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'skills');
}

export function resolvePresetsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_PRESETS_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'presets');
}

export function resolveWorkflowsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_WORKFLOWS_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'workflows');
}

export function resolveTracesDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_TRACE_ARCHIVE_ROOT?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'traces');
}

export function resolveUpdatesDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_UPDATES_DIR?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'updates');
}

export function resolveRepositoriesFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_REPOSITORIES_FILE?.trim();
  if (override) return resolve(override);
  return join(resolveAapDataDir(env), 'repositories.json');
}
