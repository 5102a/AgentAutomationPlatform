import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { JsonObject } from '@aap/sdk';

const VALID_PRESET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface TaskRunSpec {
  readonly goal?: string;
  readonly workflow?: string;
  readonly title?: string;
  readonly repo?: string;
  readonly baseCommit?: string;
  readonly paths?: readonly string[];
  readonly acceptance?: readonly string[];
  readonly input?: JsonObject;
  readonly goalSpec?: JsonObject;
  readonly autoAccept?: boolean;
  readonly timeoutMs?: number;
  readonly description?: string;
  /**
   * 固化在预设里的复杂 DAG 交付计划（`aap preset save --from-plan`）。
   * 单任务预设不带该字段；DAG 计划预设通常只有 `deliverPlan`（外加 `title` / `description` 展示信息），
   * 由 `aap deliver --preset <name>` 取出后再次 `validateDeliverPlan` 再执行。
   */
  readonly deliverPlan?: Record<string, unknown>;
}

/** 预设类型：单任务配方（aap run --preset）或 DAG 交付计划（aap deliver --preset）。 */
export function presetKind(spec: TaskRunSpec): 'single' | 'dag' {
  return spec.deliverPlan ? 'dag' : 'single';
}

export interface StoredPreset {
  readonly name: string;
  readonly file: string;
  readonly spec: TaskRunSpec;
}

export function defaultPresetsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_PRESETS_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'presets');
}

export function assertValidPresetName(name: string): string {
  const trimmed = name.trim();
  if (!VALID_PRESET_NAME.test(trimmed)) {
    throw new Error(`无效的预设名称：${name}（仅允许字母、数字、点、下划线和连字符，长度 1..64）`);
  }
  return trimmed;
}

export function normalizeRunSpec(raw: unknown): TaskRunSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('任务规格（spec/preset）必须是 JSON 对象。');
  }
  const obj = raw as Record<string, unknown>;
  const spec: Record<string, unknown> = {};
  if (typeof obj.goal === 'string' && obj.goal.trim()) spec.goal = obj.goal.trim();
  if (typeof obj.workflow === 'string' && obj.workflow.trim()) spec.workflow = obj.workflow.trim();
  if (typeof obj.title === 'string' && obj.title.trim()) spec.title = obj.title.trim();
  if (typeof obj.repo === 'string' && obj.repo.trim()) spec.repo = obj.repo.trim();
  if (typeof obj.baseCommit === 'string' && obj.baseCommit.trim()) spec.baseCommit = obj.baseCommit.trim();
  if (typeof obj.description === 'string' && obj.description.trim()) spec.description = obj.description.trim();
  if (Array.isArray(obj.paths)) {
    spec.paths = obj.paths.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim());
  }
  if (Array.isArray(obj.acceptance)) {
    spec.acceptance = obj.acceptance.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim());
  }
  if (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)) {
    spec.input = obj.input as JsonObject;
  }
  if (obj.goalSpec && typeof obj.goalSpec === 'object' && !Array.isArray(obj.goalSpec)) {
    spec.goalSpec = obj.goalSpec as JsonObject;
  }
  if (typeof obj.autoAccept === 'boolean') spec.autoAccept = obj.autoAccept;
  if (typeof obj.timeoutMs === 'number' && Number.isInteger(obj.timeoutMs) && obj.timeoutMs > 0) {
    spec.timeoutMs = obj.timeoutMs;
  }
  if (obj.deliverPlan !== undefined) {
    if (!obj.deliverPlan || typeof obj.deliverPlan !== 'object' || Array.isArray(obj.deliverPlan)) {
      throw new Error('deliverPlan 必须是 JSON 对象（即 aap deliver --plan 使用的交付计划）。');
    }
    spec.deliverPlan = obj.deliverPlan as Record<string, unknown>;
  }
  // 单任务预设用 goal/workflow 定位任务，DAG 计划预设用 deliverPlan 描述整单编排；
  // 三者全缺的规格既不能派单也不是合法计划，按无效规格拒绝，避免存下一个「看似成功」的空预设。
  if (!spec.goal && !spec.workflow && !spec.deliverPlan) {
    throw new Error('任务规格必须至少提供 goal、workflow 或 deliverPlan 之一。');
  }
  return spec as TaskRunSpec;
}

export async function listPresets(env: NodeJS.ProcessEnv = process.env): Promise<StoredPreset[]> {
  const dir = defaultPresetsDir(env);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
  const results: StoredPreset[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const name = entry.name.slice(0, -5);
    if (!VALID_PRESET_NAME.test(name)) continue;
    const file = join(dir, entry.name);
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      results.push({ name, file, spec: normalizeRunSpec(parsed) });
    } catch {
      // 跳过损坏文件
    }
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function readPreset(name: string, env: NodeJS.ProcessEnv = process.env): Promise<StoredPreset | null> {
  const valid = assertValidPresetName(name);
  const file = join(defaultPresetsDir(env), `${valid}.json`);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return { name: valid, file, spec: normalizeRunSpec(parsed) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function savePreset(
  name: string,
  rawSpec: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<StoredPreset> {
  const valid = assertValidPresetName(name);
  const spec = normalizeRunSpec(rawSpec);
  const dir = defaultPresetsDir(env);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${valid}.json`);
  await writeFile(file, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return { name: valid, file, spec };
}

export async function deletePreset(name: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const valid = assertValidPresetName(name);
  const file = join(defaultPresetsDir(env), `${valid}.json`);
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}
