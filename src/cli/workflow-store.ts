import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 零第三方依赖的 AAP 产品工作流目录存储层（仅使用 node:* 标准库）。
 *
 * 供独立分发的 `aap` CLI（无 `node_modules`）与服务端 `src/delivery/workflow-catalog.ts` 共用，
 * 负责两层目录发现、片段合并、`selection.json` 启停选择以及本机自定义工作流的增删。
 */

export const SELECTION_FILE_NAME = 'selection.json';

export interface CatalogFragment {
  readonly t3Providers?: readonly Record<string, unknown>[];
  readonly providers?: readonly Record<string, unknown>[];
  readonly workflows?: readonly Record<string, unknown>[];
}

export interface WorkflowSelectionFile {
  readonly disabled: readonly string[];
}

export type WorkflowSourceKind = 'builtin' | 'local' | 'override';

export interface RawCatalogWorkflowEntry {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly source: WorkflowSourceKind;
  readonly enabled: boolean;
  readonly file: string;
  readonly appliesWhen: string;
  readonly excludedWhen: string;
  readonly delivery: string;
  readonly raw: Record<string, unknown>;
}

export interface SkippedCatalogFile {
  readonly file: string;
  readonly error: string;
  readonly id?: string;
}

export interface LayeredCatalogEntry {
  readonly id: string;
  readonly layer: 'shared' | 'local';
  readonly file: string;
  readonly raw: Record<string, unknown>;
}

export interface MergedWorkflowCatalog {
  readonly sharedDir: string | null;
  readonly localDir: string | null;
  readonly disabled: readonly string[];
  readonly t3Providers: readonly Record<string, unknown>[];
  readonly providers: readonly Record<string, unknown>[];
  readonly workflows: readonly RawCatalogWorkflowEntry[];
  /** 每个 provider(key@revision) 来源文件映射，便于舱壁诊断定位坏条目。 */
  readonly providerOrigins?: Readonly<Record<string, string>>;
  /** 每个 t3Provider(key@revision) 来源文件映射，便于舱壁诊断定位坏条目。 */
  readonly t3ProviderOrigins?: Readonly<Record<string, string>>;
  /** 共享层 t3Provider 候选项（用于本机覆盖非法时自动回退至同版本合法共享定义）。 */
  readonly sharedT3Providers?: Readonly<Record<string, LayeredCatalogEntry>>;
  /** 共享层 provider 候选项（用于本机覆盖非法时自动回退至同版本合法共享定义）。 */
  readonly sharedProviders?: Readonly<Record<string, LayeredCatalogEntry>>;
  /** 共享层 workflow 候选项（用于本机覆盖非法时自动回退至同键合法共享定义）。 */
  readonly sharedWorkflows?: Readonly<Record<string, RawCatalogWorkflowEntry>>;
  /** 舱壁隔离跳过的语法损坏或结构非法的工作流/Provider/选择文件。 */
  readonly skippedFiles?: readonly SkippedCatalogFile[];
}

export interface WorkflowStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly sharedDir?: string | null;
  readonly localDir?: string | null;
  readonly extraCatalogFile?: string | null;
}

export function defaultSharedWorkflowsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_SHARED_WORKFLOWS_DIR?.trim();
  if (override) return resolve(override);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', 'workflows'),
    resolve(here, '..', '..', '..', 'workflows'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export function defaultLocalWorkflowsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_LOCAL_WORKFLOWS_DIR?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'workflows');
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT');
}

export function assertFragmentObject(raw: unknown, sourcePath: string): CatalogFragment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`工作流目录文件格式无效（必须是 JSON 对象）：${sourcePath}`);
  }
  const obj = raw as Record<string, unknown>;
  for (const field of ['t3Providers', 'providers', 'workflows'] as const) {
    if (obj[field] !== undefined && !Array.isArray(obj[field])) {
      throw new Error(`工作流目录文件字段 ${field} 必须是数组：${sourcePath}`);
    }
  }
  return obj as CatalogFragment;
}

export async function readDirectoryFragments(
  dirPath: string,
  skipped?: SkippedCatalogFile[],
): Promise<Array<{ path: string; data: CatalogFragment }>> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const files = entries
    .filter(entry =>
      (entry.isFile() || entry.isSymbolicLink())
      && !entry.name.startsWith('.')
      && entry.name !== SELECTION_FILE_NAME
      && entry.name.endsWith('.json'),
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const result: Array<{ path: string; data: CatalogFragment }> = [];
  for (const name of files) {
    const filePath = join(dirPath, name);
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
      result.push({ path: filePath, data: assertFragmentObject(parsed, filePath) });
    } catch (error) {
      if (!skipped) throw error;
      skipped.push({
        file: filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

export async function readWorkflowSelection(localDir: string | null): Promise<WorkflowSelectionFile> {
  if (!localDir) return { disabled: [] };
  const filePath = join(localDir, SELECTION_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return { disabled: [] };
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`本机工作流选择文件格式无效：${filePath}`);
  }
  const disabledRaw = (parsed as { disabled?: unknown }).disabled;
  if (disabledRaw === undefined) return { disabled: [] };
  if (!Array.isArray(disabledRaw) || !disabledRaw.every(item => typeof item === 'string' && item.trim() !== '')) {
    throw new Error(`本机工作流选择文件 disabled 必须是字符串数组：${filePath}`);
  }
  return { disabled: [...new Set(disabledRaw.map(item => item.trim()))].sort() };
}

async function writeWorkflowSelection(localDir: string, disabled: readonly string[]): Promise<void> {
  await mkdir(localDir, { recursive: true });
  const normalized = [...new Set(disabled.map(item => item.trim()).filter(Boolean))].sort();
  const filePath = join(localDir, SELECTION_FILE_NAME);
  await writeFile(filePath, `${JSON.stringify({ disabled: normalized }, null, 2)}\n`, 'utf8');
}

function revisionKey(entry: unknown, kind: string, sourcePath: string): string {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${kind} 必须是 JSON 对象：${sourcePath}`);
  }
  const obj = entry as Record<string, unknown>;
  const key = obj.key;
  const revision = obj.revision;
  if (typeof key !== 'string' || key.trim() === '' || typeof revision !== 'number' || !Number.isInteger(revision)) {
    throw new Error(`${kind} 缺少有效的 key 或整数 revision：${sourcePath}`);
  }
  return `${key}@${revision}`;
}

function workflowKey(entry: unknown, sourcePath: string): string {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`workflow 必须是 JSON 对象：${sourcePath}`);
  }
  const obj = entry as Record<string, unknown>;
  const key = obj.key;
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error(`workflow 缺少有效的 key：${sourcePath}`);
  }
  return key;
}

export function resolveWorkflowDirs(options: WorkflowStoreOptions) {
  const env = options.env ?? process.env;
  const sharedDir = options.sharedDir === undefined ? defaultSharedWorkflowsDir(env) : options.sharedDir;
  const localDir = options.localDir === undefined ? defaultLocalWorkflowsDir(env) : options.localDir;
  const extraFile = options.extraCatalogFile === undefined
    ? (env.AAP_CODE_DELIVERY_CATALOG?.trim() || null)
    : options.extraCatalogFile;
  if (extraFile && !isAbsolute(extraFile)) {
    throw new Error('AAP_CODE_DELIVERY_CATALOG 必须是绝对路径。');
  }
  return { sharedDir, localDir, extraFile };
}

export async function readMergedWorkflowCatalog(
  options: WorkflowStoreOptions = {},
): Promise<MergedWorkflowCatalog> {
  const env = options.env ?? process.env;
  const sharedDir = options.sharedDir === undefined ? defaultSharedWorkflowsDir(env) : options.sharedDir;
  const localDir = options.localDir === undefined ? defaultLocalWorkflowsDir(env) : options.localDir;
  const rawExtraFile = options.extraCatalogFile === undefined
    ? (env.AAP_CODE_DELIVERY_CATALOG?.trim() || null)
    : options.extraCatalogFile;
  const skippedFiles: SkippedCatalogFile[] = [];

  let extraFile: string | null = null;
  if (rawExtraFile) {
    if (!isAbsolute(rawExtraFile)) {
      skippedFiles.push({
        id: '<extra-catalog>',
        file: rawExtraFile,
        error: 'AAP_CODE_DELIVERY_CATALOG 必须是绝对路径。',
      });
    } else {
      extraFile = rawExtraFile;
    }
  }

  const sharedFragments = sharedDir ? await readDirectoryFragments(sharedDir, skippedFiles) : [];
  const localFragments = localDir ? await readDirectoryFragments(localDir, skippedFiles) : [];
  const extraFragments: Array<{ path: string; data: CatalogFragment }> = [];
  if (extraFile) {
    try {
      const parsed = JSON.parse(await readFile(extraFile, 'utf8')) as unknown;
      extraFragments.push({ path: extraFile, data: assertFragmentObject(parsed, extraFile) });
    } catch (error) {
      skippedFiles.push({
        id: '<extra-catalog>',
        file: extraFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const t3Providers = new Map<string, Record<string, unknown>>();
  const providers = new Map<string, Record<string, unknown>>();
  const sharedT3Providers: Record<string, LayeredCatalogEntry> = {};
  const sharedProviders: Record<string, LayeredCatalogEntry> = {};
  const sharedWorkflowRaw = new Map<string, { file: string; raw: Record<string, unknown> }>();
  const t3ProviderOrigins: Record<string, string> = {};
  const providerOrigins: Record<string, string> = {};
  const workflows = new Map<string, Record<string, unknown>>();
  const sharedKeys = new Set<string>();
  const originByKey = new Map<string, { source: WorkflowSourceKind; file: string }>();

  const apply = (
    fragments: readonly { path: string; data: CatalogFragment }[],
    layer: 'shared' | 'local',
  ) => {
    for (const { path, data } of fragments) {
      for (const item of data.t3Providers ?? []) {
        try {
          const id = revisionKey(item, 't3Provider', path);
          if (layer === 'shared') sharedT3Providers[id] = { id, layer: 'shared', file: path, raw: item };
          t3Providers.set(id, item);
          t3ProviderOrigins[id] = path;
        } catch (error) {
          skippedFiles.push({ id: '<invalid-t3Provider>', file: path, error: error instanceof Error ? error.message : String(error) });
        }
      }
      for (const item of data.providers ?? []) {
        try {
          const id = revisionKey(item, 'provider', path);
          if (layer === 'shared') sharedProviders[id] = { id, layer: 'shared', file: path, raw: item };
          providers.set(id, item);
          providerOrigins[id] = path;
        } catch (error) {
          skippedFiles.push({ id: '<invalid-provider>', file: path, error: error instanceof Error ? error.message : String(error) });
        }
      }
      for (const item of data.workflows ?? []) {
        try {
          const key = workflowKey(item, path);
          workflows.set(key, item);
          if (layer === 'shared') {
            sharedKeys.add(key);
            sharedWorkflowRaw.set(key, { file: path, raw: item });
            originByKey.set(key, { source: 'builtin', file: path });
          } else {
            originByKey.set(key, { source: sharedKeys.has(key) ? 'override' : 'local', file: path });
          }
        } catch (error) {
          skippedFiles.push({ id: '<invalid-workflow>', file: path, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  };

  apply(sharedFragments, 'shared');
  apply(localFragments, 'local');
  apply(extraFragments, 'local');

  let selection: WorkflowSelectionFile = { disabled: [] };
  try {
    selection = await readWorkflowSelection(localDir);
  } catch (error) {
    skippedFiles.push({
      id: '<invalid-selection>',
      file: localDir ? join(localDir, SELECTION_FILE_NAME) : SELECTION_FILE_NAME,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const disabledSet = new Set(selection.disabled);

  const toEntry = (id: string, raw: Record<string, unknown>, origin: { source: WorkflowSourceKind; file: string }): RawCatalogWorkflowEntry => ({
    id,
    title: typeof raw.title === 'string' ? raw.title : id,
    revision: typeof raw.revision === 'number' ? raw.revision : 1,
    source: origin.source,
    enabled: !disabledSet.has(id),
    file: origin.file,
    appliesWhen: typeof raw.appliesWhen === 'string' ? raw.appliesWhen : '',
    excludedWhen: typeof raw.excludedWhen === 'string' ? raw.excludedWhen : '',
    delivery: typeof raw.delivery === 'string' ? raw.delivery : '',
    raw,
  });

  const items: RawCatalogWorkflowEntry[] = [...workflows.entries()].map(([id, raw]) => {
    const origin = originByKey.get(id) ?? { source: 'builtin' as const, file: '' };
    return toEntry(id, raw, origin);
  });

  const sharedWorkflows: Record<string, RawCatalogWorkflowEntry> = {};
  for (const [id, info] of sharedWorkflowRaw.entries()) {
    sharedWorkflows[id] = toEntry(id, info.raw, { source: 'builtin', file: info.file });
  }

  return {
    sharedDir,
    localDir,
    disabled: selection.disabled,
    t3Providers: [...t3Providers.values()],
    providers: [...providers.values()],
    providerOrigins,
    t3ProviderOrigins,
    sharedT3Providers,
    sharedProviders,
    sharedWorkflows,
    workflows: items,
    ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
  };
}

export async function setLocalWorkflowEnabled(
  workflowId: string,
  enabled: boolean,
  options: WorkflowStoreOptions = {},
): Promise<MergedWorkflowCatalog> {
  const catalog = await readMergedWorkflowCatalog(options);
  if (!catalog.localDir) {
    throw new Error('未配置本机工作流目录，无法保存启用状态。');
  }
  const found = catalog.workflows.find(item => item.id === workflowId);
  if (!found) {
    throw new Error(`未找到工作流：${workflowId}。`);
  }
  const next = new Set(catalog.disabled);
  if (enabled) next.delete(workflowId);
  else next.add(workflowId);
  await writeWorkflowSelection(catalog.localDir, [...next]);
  return readMergedWorkflowCatalog(options);
}

function sanitizeLocalFilename(rawName: string): string {
  const base = basename(rawName).replace(/[^A-Za-z0-9._-]/g, '-');
  if (!base || base === SELECTION_FILE_NAME || base.startsWith('.')) {
    throw new Error(`本地工作流文件名无效或为保留文件名：${rawName}`);
  }
  return base.endsWith('.json') ? base : `${base}.json`;
}

export async function saveLocalWorkflowFile(
  sourceFilePath: string,
  options: WorkflowStoreOptions & {
    readonly targetName?: string;
    readonly validateMerged?: (merged: {
      t3Providers: Record<string, unknown>[];
      providers: Record<string, unknown>[];
      workflows: Record<string, unknown>[];
    }) => void;
  } = {},
): Promise<{ readonly targetPath: string; readonly workflowIds: readonly string[] }> {
  const { sharedDir, localDir, extraFile } = resolveWorkflowDirs(options);
  if (!localDir) throw new Error('未配置本机工作流目录。');
  const resolvedSource = resolve(sourceFilePath);
  const rawText = await readFile(resolvedSource, 'utf8');
  const parsed = assertFragmentObject(JSON.parse(rawText) as unknown, resolvedSource);
  const fileName = sanitizeLocalFilename(options.targetName ?? basename(resolvedSource));
  const targetPath = join(localDir, fileName);

  const sharedFragments = sharedDir ? await readDirectoryFragments(sharedDir) : [];
  const localFragments = (await readDirectoryFragments(localDir)).filter(item => resolve(item.path) !== resolve(targetPath));
  const extraFragments = extraFile
    ? [{ path: extraFile, data: assertFragmentObject(JSON.parse(await readFile(extraFile, 'utf8')) as unknown, extraFile) }]
    : [];

  const t3Providers = new Map<string, Record<string, unknown>>();
  const providers = new Map<string, Record<string, unknown>>();
  const workflows = new Map<string, Record<string, unknown>>();
  for (const { path, data } of [...sharedFragments, ...localFragments, { path: resolvedSource, data: parsed }, ...extraFragments]) {
    for (const item of data.t3Providers ?? []) t3Providers.set(revisionKey(item, 't3Provider', path), item);
    for (const item of data.providers ?? []) providers.set(revisionKey(item, 'provider', path), item);
    for (const item of data.workflows ?? []) workflows.set(workflowKey(item, path), item);
  }
  if (workflows.size > 0 && options.validateMerged) {
    options.validateMerged({
      t3Providers: [...t3Providers.values()],
      providers: [...providers.values()],
      workflows: [...workflows.values()],
    });
  }

  await mkdir(localDir, { recursive: true });
  await writeFile(targetPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  const workflowIds = (parsed.workflows ?? []).map(item => workflowKey(item, resolvedSource));
  return { targetPath, workflowIds };
}

export async function deleteLocalWorkflow(
  workflowId: string,
  options: WorkflowStoreOptions = {},
): Promise<{ readonly removedFiles: readonly string[]; readonly updatedFiles: readonly string[] }> {
  const { localDir } = resolveWorkflowDirs(options);
  if (!localDir) throw new Error('未配置本机工作流目录。');
  const localFragments = await readDirectoryFragments(localDir);
  const removedFiles: string[] = [];
  const updatedFiles: string[] = [];

  for (const { path, data } of localFragments) {
    const list = data.workflows ?? [];
    const remaining = list.filter(item => workflowKey(item, path) !== workflowId);
    if (remaining.length === list.length) continue;
    const hasOtherDefs = (data.t3Providers?.length ?? 0) > 0 || (data.providers?.length ?? 0) > 0 || remaining.length > 0;
    if (!hasOtherDefs) {
      await unlink(path);
      removedFiles.push(path);
    } else {
      const next = {
        ...(data.t3Providers ? { t3Providers: data.t3Providers } : {}),
        ...(data.providers ? { providers: data.providers } : {}),
        ...(remaining.length > 0 ? { workflows: remaining } : {}),
      };
      await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      updatedFiles.push(path);
    }
  }

  if (removedFiles.length === 0 && updatedFiles.length === 0) {
    throw new Error(`本机目录中未找到工作流 ${workflowId}（如需停用内置共享工作流，请运行 aap workflow disable ${workflowId}）。`);
  }
  return { removedFiles, updatedFiles };
}
