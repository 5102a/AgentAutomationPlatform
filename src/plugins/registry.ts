import { execFile } from 'node:child_process';
import {
  chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, rmdir, stat, unlink, writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Type, type Static, type TSchema } from 'typebox';
import { Check, Errors } from 'typebox/value';
import type { Capability, Claim, JsonObject, JsonValue } from '@aap/core';
import { artifactName, fileSha256 } from '../artifacts.ts';
import type { Workflow } from '../postgres/tasks.ts';
import { isTcbProtected } from '../rsi/policy.ts';

/**
 * 开放领域插件注册中心与安全沙箱执行器（M4 / v13c 板块 ③）。
 *
 * 三条硬红线，缺一不可：
 *
 * 1. **命名空间隔离**：插件工作流只能是 `plugin.<id>.v<n>`，平台内置的 `local.*` /
 *    `mv.*` / `agent.*` 永远不可能被插件顶替（清单 Schema 的 pattern 写死前缀，
 *    语义检查再核对 `workflow === plugin.<pluginId>.v<n>`）。
 * 2. **入口实时可信**：清单里的 `entrySha256` 在加载时与**每次执行前**都重新核对；
 *    哪怕只改了一个字节也 fail-closed 拒载/拒跑，绝不「先跑起来再说」。
 * 3. **无凭据沙箱**：插件子进程只继承启动所必需的最小系统变量（PATH / PATHEXT /
 *    ComSpec / SystemRoot / WINDIR / TEMP / TMP），`AAP_*`、`PG*`、`DATABASE_URL`、
 *    `ANTHROPIC_*`、`OPENAI_*`、`DEEPSEEK_*`、`T3CODE_*` 等一律不透传。
 *
 * 外部副作用插件（`kind: 'external-action'`）不得绕过平台账本：注册成工作流时必须
 * 由调用方注入经人工审批与 `PgLedger` 的 `DomainPluginActionGuard`，运行期还必须
 * 带已批准的 `approvalId`，否则直接抛 `external_action_guard_required`。
 *
 * **入口哈希按 LF 归一计算**（与 `src/postgres/migrate.ts` 的迁移摘要同一口径）：
 * Windows 上 `core.autocrlf` 会把检出的 `.mjs` 变成 CRLF，若按原始字节算摘要，
 * 同一份提交在不同机器上会得到不同哈希、把合法插件误判为被篡改。归一后
 * 「文件内容的逻辑行不变 → 摘要不变」，真正的篡改（增删改任何一个字符）仍然逃不掉。
 */

const exec = promisify(execFile);

export const DOMAIN_PLUGIN_SCHEMA = 'domain-plugin-v1';
export const DOMAIN_PLUGIN_RUN_SCHEMA = 'domain-plugin-run-v1';
export const DOMAIN_PLUGIN_RESULT_SCHEMA = 'domain-plugin-result-v1';
export const DOMAIN_PLUGIN_REPORT_SCHEMA = 'domain-plugin-report-v1';
export const DOMAIN_PLUGIN_WORKFLOW_PREFIX = 'plugin.';
export const DOMAIN_PLUGIN_MANIFEST_FILE = 'plugin.json';

/** 平台内置工作流前缀；插件工作流一律不得落在这些命名空间里。 */
export const RESERVED_WORKFLOW_PREFIXES: readonly string[] = ['local.', 'mv.', 'agent.', 'rsi.'];

export const MIN_PLUGIN_TIMEOUT_MS = 1000;
export const MAX_PLUGIN_TIMEOUT_MS = 60_000;
export const MIN_PLUGIN_OUTPUT_BYTES = 1024;
export const MAX_PLUGIN_OUTPUT_BYTES = 262_144;
export const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
export const MAX_PLUGIN_INPUT_FIELDS = 32;
export const MAX_PLUGIN_STRING_CHARS = 65_536;
export const MAX_PLUGIN_ARRAY_ITEMS = 64;
export const MAX_PLUGIN_ARRAY_ITEM_CHARS = 4096;
/** 外部副作用插件必须声明、且只能由平台审批门禁解释的保留输入键。 */
export const EXTERNAL_ACTION_APPROVAL_FIELD = 'approvalId';

const PLUGIN_ID_PATTERN = '^[a-z0-9][a-z0-9._-]{1,63}$';
const PLUGIN_WORKFLOW_PATTERN = '^plugin\\.[a-z0-9][a-z0-9._-]{1,63}\\.v[1-9][0-9]*$';
const PLUGIN_ENTRY_PATTERN = '^[A-Za-z0-9_][A-Za-z0-9._-]*(?:/[A-Za-z0-9_][A-Za-z0-9._-]*)*\\.mjs$';
const CHECKSUM_PATTERN = '^[a-f0-9]{64}$';

/**
 * 插件目录内**不得**被当作入口的相对路径首段。
 *
 * 这些名字与仓库顶层受保护/运行面目录同名（`src/`、`scripts/`、`packages/`、`apps/`、
 * `migrations/`、`harness/`、`.agents/`、`node_modules/` 等），以及仓库根的 `package.json`
 * 一类控制文件。允许它们出现在入口路径里，等于允许插件在自身目录内伪造一条「看起来像
 * 仓库受保护路径」的执行面，后续任何按仓库相对路径做判定的环节都会指向歧义目标。
 * 判定前统一小写比较（Windows/macOS 大小写不敏感，宁可多拦不可漏拦）。
 */
const PLUGIN_ENTRY_RESERVED_ROOTS: ReadonlySet<string> = new Set([
  'src', 'scripts', 'packages', 'apps', 'migrations', 'harness', '.agents', '.claude',
  'node_modules', 'dist', 'plugins', 'tests', 'docs', 'public',
  'package.json', 'tsconfig.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
]);

/**
 * 结构化插件错误：`reason` 是稳定的机器可读原因码，消息里再带人类可读细节。
 * 所有 fail-closed 路径都抛这个类型，调用方（Wave 2 接线、UI、测试）按 reason 分支，
 * 不必解析中文文案。
 */
export class DomainPluginError extends Error {
  readonly reason: string;

  constructor(reason: string, detail?: string) {
    super(detail === undefined || detail === '' ? reason : `${reason}：${detail}`);
    this.name = 'DomainPluginError';
    this.reason = reason;
  }
}

export type DomainPluginKind = 'readonly-local' | 'external-action';

const inputFieldSchema = Type.Object({
  name: Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' }),
  type: Type.Union([
    Type.Literal('string'),
    Type.Literal('number'),
    Type.Literal('boolean'),
    Type.Literal('string[]'),
  ]),
  required: Type.Boolean(),
  description: Type.Optional(Type.String({ minLength: 0, maxLength: 500 })),
}, { additionalProperties: false });

/** `domain-plugin-v1` 声明式清单：严格 `additionalProperties: false`，字段全部必填。 */
export const domainPluginManifestSchema = Type.Object({
  schema: Type.Literal(DOMAIN_PLUGIN_SCHEMA),
  pluginId: Type.String({ pattern: PLUGIN_ID_PATTERN }),
  workflow: Type.String({ pattern: PLUGIN_WORKFLOW_PATTERN }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  description: Type.String({ minLength: 1, maxLength: 2000 }),
  version: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$' }),
  kind: Type.Union([Type.Literal('readonly-local'), Type.Literal('external-action')]),
  entry: Type.String({ pattern: PLUGIN_ENTRY_PATTERN, maxLength: 512 }),
  entrySha256: Type.String({ pattern: CHECKSUM_PATTERN }),
  timeoutMs: Type.Integer({ minimum: MIN_PLUGIN_TIMEOUT_MS, maximum: MAX_PLUGIN_TIMEOUT_MS }),
  maxOutputBytes: Type.Integer({
    minimum: MIN_PLUGIN_OUTPUT_BYTES, maximum: MAX_PLUGIN_OUTPUT_BYTES,
  }),
  inputFields: Type.Array(inputFieldSchema, { minItems: 0, maxItems: MAX_PLUGIN_INPUT_FIELDS }),
}, { additionalProperties: false });

export type DomainPluginManifest = Static<typeof domainPluginManifestSchema>;

export interface DomainPluginInputField {
  readonly name: string;
  readonly type: 'string' | 'number' | 'boolean' | 'string[]';
  readonly required: boolean;
  readonly description?: string;
}

/** 通过全部校验、可以注册进工作队列的插件。 */
export interface LoadedDomainPlugin {
  readonly manifest: DomainPluginManifest;
  /** 插件目录的真实路径（已解析符号链接）。 */
  readonly dir: string;
  /** 插件目录名；清单的 `pluginId` 必须与它逐字一致。 */
  readonly pluginDirName: string;
  /** 入口文件的真实路径（已确认落在插件目录内）。 */
  readonly entryPath: string;
  /** 清单声明的入口摘要（LF 归一后 SHA-256）。 */
  readonly entrySha256: string;
  /** 清单文件本身的规范 JSON 摘要，用于交付回执追溯。 */
  readonly manifestSha256: string;
}

export interface RejectedDomainPlugin {
  /** 仓库相对的插件目录名（无前导路径），便于回执引用。 */
  readonly dir: string;
  readonly pluginId: string | null;
  readonly reason: string;
  readonly detail: string;
}

export interface DomainPluginRegistry {
  readonly plugins: readonly LoadedDomainPlugin[];
  readonly rejected: readonly RejectedDomainPlugin[];
}

export interface LoadDomainPluginsOptions {
  /**
   * `true` 时任一插件被拒绝立即抛出（启动期配置错误应当让服务起不来）；
   * 默认 `false`：逐个隔离，非法插件只进 `rejected`，不影响合法插件。
   */
  readonly strict?: boolean;
}

/**
 * LF 归一后的 SHA-256。
 *
 * 只把字节序列 CRLF（0x0D 0x0A）换成 LF（0x0A），单独出现的 CR 原样保留——
 * 与 `migrate.ts` 的 `sql.replaceAll('\r\n', '\n')` 同口径。在字节层做替换，
 * 避免 UTF-8 解码/再编码引入差异。
 */
export function domainPluginSha256Bytes(bytes: Uint8Array): string {
  const normalized = Buffer.allocUnsafe(bytes.length);
  let written = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0x0d && index + 1 < bytes.length && bytes[index + 1] === 0x0a) continue;
    normalized[written] = byte;
    written += 1;
  }
  return createHash('sha256').update(normalized.subarray(0, written)).digest('hex');
}

/** 读取文件并按其 LF 归一内容算摘要（加载时与每次执行前都走这里）。 */
export async function domainPluginEntrySha256(filePath: string): Promise<string> {
  return domainPluginSha256Bytes(await readFile(filePath));
}

/** 只接受不含 `.`/`..`/空段/反斜杠/盘符/绝对路径的相对 POSIX 路径。 */
function safeRelativeSegments(value: string): string[] | null {
  if (value === '' || value.includes('\\') || value.includes('\0')) return null;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  return segments;
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

/**
 * 插件入口的 TCB 判定：`plugins/` 前缀命中与「插件自身目录」的精确对齐点。
 *
 * 背景（M4 Wave 3A / P1-11）：`plugins/` 整体在 `TCB_IMMUTABLE_PATHS` 内——RSI 候选与
 * `agent.code-worktree.v1` 一律不得改写插件清单或入口，否则就能绕过插件审查把任意
 * 代码塞进平台执行链。但**本模块自己**要加载并执行 `plugins/<id>/run.mjs`，那是已通过
 * 目录 realpath 围栏（根 → 插件目录 → 入口）与入口摘要核验的受信对象，不属于越界。
 *
 * 所以判据必须是「**是否越出本插件自身目录**」，而不是「是否命中 `plugins/` 前缀」：
 *
 * 1. 只接受恰为 `plugins/<pluginDirName>/…` 的规范化仓内相对路径。任何非法形态
 *    （反斜杠、盘符、绝对路径、`.`/`..`/空段）一律 fail-closed 视为受保护；
 * 2. 目录段必须与**本插件**目录名逐字一致：大小写不同、指向同级另一个插件目录、
 *    或指向 `plugins/` 之外（`src/`、`scripts/`、`migrations/` 等）全部判为受保护；
 * 3. 自身目录之内的剩余相对路径仍要再过一遍 `isTcbProtected`，且首段不得占用
 *    仓库顶层保留命名空间——这两条为「插件目录里再造一个 `src/` / `scripts/`
 *    伪装成仓库路径」保留拦截位，绝不因为「在插件目录里」就整体跳过判定。
 *
 * 真正的物理围栏在 `realpath`：入口与插件目录都必须落在已解析的插件根之内，
 * 符号链接指向 `src/`、`scripts/` 或另一个插件目录时会先被 `plugin_symlink_escape` 拦下。
 */
export function pluginEntryTcbProtected(repoRelativeEntry: string, pluginDirName: string): boolean {
  if (typeof repoRelativeEntry !== 'string' || typeof pluginDirName !== 'string') return true;
  const segments = safeRelativeSegments(repoRelativeEntry);
  if (!segments || segments.length < 3) return true;
  if (segments[0] !== 'plugins') return true;
  // 逐字比较：插件 ID 的 Schema 只允许小写，目录名大小写不同即视为另一个目录。
  if (segments[1] !== pluginDirName) return true;
  const within = segments.slice(2);
  const withinPluginDir = within.join('/');
  if (isTcbProtected(withinPluginDir)) return true;
  return PLUGIN_ENTRY_RESERVED_ROOTS.has(within[0]!.toLowerCase());
}

function schemaDetail(schema: TSchema, value: unknown): string {
  const [first] = Errors(schema, value);
  if (!first) return '不符合 Schema';
  const at = first.instancePath === '' ? '/' : first.instancePath;
  return `${at} ${first.message}`;
}

function plainManifestDetail(error: unknown): string {
  return error instanceof Error ? error.message : '清单无法解析';
}

/**
 * 清单 Schema 之前的语义探针。
 *
 * 两件事分开做：Schema 负责「形状与取值域」（严格 `additionalProperties: false`），
 * 这里负责给出**稳定原因码**。先跑这一步，`entry: '../evil.mjs'`、
 * `workflow: 'local.evil.v1'` 才会得到 `plugin_entry_path_invalid` /
 * `plugin_workflow_reserved` 这类可直接分支的原因，而不是笼统的「Schema 不合法」。
 * 安全性不依赖这一步：Schema 本身也拒绝这些取值，语义检查在加载与每次执行前都会重跑。
 */
function probeManifestSemantics(rawManifest: unknown): void {
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) return;
  const candidate = rawManifest as Record<string, unknown>;
  const workflow = candidate.workflow;
  if (typeof workflow === 'string') {
    for (const prefix of RESERVED_WORKFLOW_PREFIXES) {
      if (workflow.startsWith(prefix)) {
        throw new DomainPluginError('plugin_workflow_reserved', `${workflow} 落在平台保留命名空间 ${prefix}`);
      }
    }
    if (!workflow.startsWith(DOMAIN_PLUGIN_WORKFLOW_PREFIX)) {
      throw new DomainPluginError(
        'plugin_workflow_namespace_mismatch', `${workflow} 必须以 ${DOMAIN_PLUGIN_WORKFLOW_PREFIX} 开头`,
      );
    }
  }
  const entry = candidate.entry;
  if (typeof entry === 'string') {
    const segments = safeRelativeSegments(entry);
    if (!segments || !entry.endsWith('.mjs')) {
      throw new DomainPluginError(
        'plugin_entry_path_invalid', `入口必须是插件目录内的 .mjs 相对路径，实际为 ${entry}`,
      );
    }
  }
}

/**
 * 对一个插件目录做全部校验。任何一条不过都返回结构化拒绝原因，绝不「部分接受」。
 * 校验顺序：清单可读 → 语义探针 → 严格 Schema → 语义（目录名/命名空间/输入字段）
 * → 入口路径围栏 → 入口摘要。
 */
async function inspectPlugin(
  pluginsRootReal: string,
  dirName: string,
): Promise<LoadedDomainPlugin> {
  const dir = join(pluginsRootReal, dirName);
  const dirReal = await realpath(dir).catch(() => {
    throw new DomainPluginError('plugin_dir_unreadable', `${dirName} 无法解析真实路径`);
  });
  if (!isWithin(pluginsRootReal, dirReal)) {
    throw new DomainPluginError('plugin_symlink_escape', `${dirName} 的真实路径逃出插件根目录`);
  }
  const manifestPath = join(dirReal, DOMAIN_PLUGIN_MANIFEST_FILE);
  const manifestStat = await stat(manifestPath).catch(() => null);
  if (!manifestStat || !manifestStat.isFile()) {
    throw new DomainPluginError('plugin_manifest_missing', `${dirName}/${DOMAIN_PLUGIN_MANIFEST_FILE} 不存在`);
  }
  if (manifestStat.size > MAX_PLUGIN_MANIFEST_BYTES) {
    throw new DomainPluginError(
      'plugin_manifest_too_large', `${dirName} 清单 ${manifestStat.size} 字节超过 ${MAX_PLUGIN_MANIFEST_BYTES}`,
    );
  }
  const rawText = await readFile(manifestPath, 'utf8').catch(() => {
    throw new DomainPluginError('plugin_manifest_unreadable', `${dirName} 清单无法读取`);
  });
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(rawText);
  } catch (error) {
    throw new DomainPluginError('plugin_manifest_invalid_json', `${dirName} ${plainManifestDetail(error)}`);
  }
  probeManifestSemantics(rawManifest);
  if (!Check(domainPluginManifestSchema, rawManifest)) {
    throw new DomainPluginError(
      'plugin_manifest_schema_invalid', `${dirName} ${schemaDetail(domainPluginManifestSchema, rawManifest)}`,
    );
  }
  const manifest = rawManifest as DomainPluginManifest;

  if (manifest.pluginId !== dirName) {
    throw new DomainPluginError(
      'plugin_id_directory_mismatch', `${dirName} 的 pluginId 为 ${manifest.pluginId}，必须与目录名一致`,
    );
  }
  for (const prefix of RESERVED_WORKFLOW_PREFIXES) {
    if (manifest.workflow.startsWith(prefix)) {
      throw new DomainPluginError('plugin_workflow_reserved', `${manifest.workflow} 落在平台保留命名空间 ${prefix}`);
    }
  }
  const versionMatch = /^plugin\.(.+)\.v([1-9][0-9]*)$/.exec(manifest.workflow);
  if (!versionMatch || versionMatch[1] !== manifest.pluginId) {
    throw new DomainPluginError(
      'plugin_workflow_namespace_mismatch',
      `${manifest.workflow} 必须是 plugin.${manifest.pluginId}.v<n>`,
    );
  }

  const names = new Set<string>();
  for (const field of manifest.inputFields) {
    if (names.has(field.name)) {
      throw new DomainPluginError('plugin_input_field_duplicate', `${dirName} 重复声明输入字段 ${field.name}`);
    }
    names.add(field.name);
  }
  if (manifest.kind === 'external-action') {
    const approval = manifest.inputFields.find(field => field.name === EXTERNAL_ACTION_APPROVAL_FIELD);
    if (!approval || approval.type !== 'string' || !approval.required) {
      throw new DomainPluginError(
        'plugin_approval_field_required',
        `${dirName} 为 external-action，必须声明必填 string 字段 ${EXTERNAL_ACTION_APPROVAL_FIELD}`,
      );
    }
  } else if (names.has(EXTERNAL_ACTION_APPROVAL_FIELD)) {
    throw new DomainPluginError(
      'plugin_input_field_reserved',
      `${dirName} 为只读插件，不得声明保留字段 ${EXTERNAL_ACTION_APPROVAL_FIELD}`,
    );
  }

  const entrySegments = safeRelativeSegments(manifest.entry);
  if (!entrySegments || !manifest.entry.endsWith('.mjs')) {
    throw new DomainPluginError('plugin_entry_path_invalid', `${dirName} 入口路径非法：${manifest.entry}`);
  }
  const entryCandidate = resolve(dirReal, ...entrySegments);
  const entryReal = await realpath(entryCandidate).catch(() => {
    throw new DomainPluginError('plugin_entry_missing', `${dirName} 入口 ${manifest.entry} 不存在`);
  });
  const entryStat = await lstat(entryReal).catch(() => null);
  if (!entryStat || !entryStat.isFile()) {
    throw new DomainPluginError('plugin_entry_not_file', `${dirName} 入口 ${manifest.entry} 不是普通文件`);
  }
  if (!isWithin(dirReal, entryReal)) {
    throw new DomainPluginError(
      'plugin_symlink_escape', `${dirName} 入口 ${manifest.entry} 的真实路径逃出插件目录`,
    );
  }
  // TCB 判定必须在物理围栏之后，且以**解析后的真实相对路径**为输入：
  // 字面清单写 `plugins/<id>/run.mjs` 不构成越权理由，只有 realpath 已确认落在本插件
  // 目录内的那一条相对路径才进入判定（见 `pluginEntryTcbProtected`）。
  const relativeEntry = relative(dirReal, entryReal).split(sep).join('/');
  const repoRelativeEntry = ['plugins', dirName, relativeEntry].join('/');
  if (pluginEntryTcbProtected(repoRelativeEntry, dirName)) {
    throw new DomainPluginError('plugin_entry_tcb_protected', `${repoRelativeEntry} 命中 TCB 红线`);
  }

  const actualSha = await domainPluginEntrySha256(entryReal);
  if (actualSha !== manifest.entrySha256) {
    throw new DomainPluginError(
      'plugin_entry_sha256_mismatch',
      `${dirName} 入口实际摘要 ${actualSha}，清单声明 ${manifest.entrySha256}`,
    );
  }

  return {
    manifest,
    dir: dirReal,
    pluginDirName: dirName,
    entryPath: entryReal,
    entrySha256: actualSha,
    manifestSha256: createHash('sha256').update(rawText).digest('hex'),
  };
}

/**
 * 扫描插件根目录，逐个严格校验并返回 `{ plugins, rejected }`。
 *
 * 目录顺序固定（按名字排序），因此同名的重复工作流/插件 ID 冲突永远由同一个后来者
 * 被拒绝，回执可复现。`strict: true` 时第一处拒绝即抛 `DomainPluginError`。
 */
export async function loadDomainPlugins(
  pluginsDir: string,
  options: LoadDomainPluginsOptions = {},
): Promise<DomainPluginRegistry> {
  const pluginsRootReal = await realpath(resolve(pluginsDir)).catch(() => {
    throw new DomainPluginError('plugin_root_missing', `插件根目录不存在：${pluginsDir}`);
  });
  const rootStat = await stat(pluginsRootReal).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new DomainPluginError('plugin_root_not_directory', `插件根目录不是目录：${pluginsDir}`);
  }
  const entries = (await readdir(pluginsRootReal, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

  const plugins: LoadedDomainPlugin[] = [];
  const rejected: RejectedDomainPlugin[] = [];
  const byId = new Map<string, string>();
  const byWorkflow = new Map<string, string>();

  for (const dirName of entries) {
    let plugin: LoadedDomainPlugin;
    try {
      plugin = await inspectPlugin(pluginsRootReal, dirName);
    } catch (error) {
      const reason = error instanceof DomainPluginError ? error.reason : 'plugin_inspect_failed';
      const detail = error instanceof Error ? error.message : '未知错误';
      if (options.strict === true) {
        throw error instanceof DomainPluginError ? error : new DomainPluginError(reason, detail);
      }
      rejected.push({ dir: dirName, pluginId: null, reason, detail });
      continue;
    }
    const sameId = byId.get(plugin.manifest.pluginId);
    const sameWorkflow = byWorkflow.get(plugin.manifest.workflow);
    const conflict = sameId !== undefined
      ? { reason: 'plugin_id_conflict', detail: `${plugin.manifest.pluginId} 与 ${sameId} 重名` }
      : sameWorkflow !== undefined
        ? { reason: 'plugin_workflow_conflict', detail: `${plugin.manifest.workflow} 与 ${sameWorkflow} 重复` }
        : null;
    if (conflict) {
      if (options.strict === true) throw new DomainPluginError(conflict.reason, conflict.detail);
      rejected.push({ dir: dirName, pluginId: plugin.manifest.pluginId, ...conflict });
      continue;
    }
    byId.set(plugin.manifest.pluginId, dirName);
    byWorkflow.set(plugin.manifest.workflow, dirName);
    plugins.push(plugin);
  }

  return { plugins, rejected };
}

/**
 * 插件子进程唯一允许继承的环境变量（大小写不敏感）。
 *
 * 这张白名单只覆盖「启动一个 Node 进程所必需」的系统变量。`AAP_*`、`PG*`、
 * `DATABASE_URL`、`ANTHROPIC_*`、`OPENAI_*`、`DEEPSEEK_*`、`T3CODE_*`、`GIT_*`、
 * `NODE_OPTIONS` 等一律不在表内，因此即使父进程带着数据库口令与模型密钥，
 * 插件也读不到它们（回归测试直接在父进程注入假凭据后核对 `process.env`）。
 */
export const PLUGIN_SAFE_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP',
]);

export function buildPluginSandboxEnv(
  base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || value === '') continue;
    if (!PLUGIN_SAFE_ENV_NAMES.has(name.toUpperCase())) continue;
    env[name] = value;
  }
  return env;
}

function canonicalJsonValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonValue(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJsonValue(value), 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 按清单声明的 `inputFields` 校验一次运行的输入。
 *
 * 只返回声明过的字段、按声明顺序重建对象：调用方（HTTP 派单、计划里冻结的输入）
 * 多带的键在这里被拒，而不是被悄悄透传给插件。数值必须是有限数，数组上限与
 * 单项长度也有硬限制，避免用超大输入撑爆子进程或产物。
 *
 * 重建一律用 `Object.defineProperty` 写自有数据属性：`__proto__` 这类键名在
 * 普通赋值下会去改原型而不是成为一个字段，那样「合法声明的字段」会被静默丢掉。
 */
export function validatePluginPayload(
  manifest: DomainPluginManifest,
  payload: unknown,
): JsonObject {
  if (!isPlainRecord(payload)) {
    throw new DomainPluginError('plugin_payload_invalid', '插件输入必须是 JSON 对象');
  }
  const declared = new Map(manifest.inputFields.map(field => [field.name, field]));
  for (const key of Object.keys(payload)) {
    if (!declared.has(key)) {
      throw new DomainPluginError('plugin_payload_unknown_field', `未声明的输入字段 ${key}`);
    }
  }
  const result: JsonObject = {};
  const put = (name: string, value: JsonValue) => {
    Object.defineProperty(result, name, {
      value, enumerable: true, writable: true, configurable: true,
    });
  };
  for (const field of manifest.inputFields) {
    const value = payload[field.name];
    const present = Object.prototype.hasOwnProperty.call(payload, field.name) && value !== undefined;
    if (!present) {
      if (field.required) {
        throw new DomainPluginError('plugin_payload_missing_field', `缺少必填输入字段 ${field.name}`);
      }
      continue;
    }
    switch (field.type) {
      case 'string':
        if (typeof value !== 'string') {
          throw new DomainPluginError('plugin_payload_type_invalid', `${field.name} 必须是字符串`);
        }
        if (value.length > MAX_PLUGIN_STRING_CHARS) {
          throw new DomainPluginError(
            'plugin_payload_too_large', `${field.name} 超过 ${MAX_PLUGIN_STRING_CHARS} 字符`,
          );
        }
        // 审批编号必须与 `pluginInputSchema` 的 `minLength: 1` + `\S` 完全一致：
        // 派单边的 Schema 与 Worker 边的校验共用一个判据，空串/纯空白都当场拒绝。
        if (field.name === EXTERNAL_ACTION_APPROVAL_FIELD && (value === '' || !/\S/.test(value))) {
          throw new DomainPluginError(
            'external_action_guard_required', `${field.name} 必须是非空的已批准审批编号`,
          );
        }
        put(field.name, value);
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new DomainPluginError('plugin_payload_type_invalid', `${field.name} 必须是有限数值`);
        }
        put(field.name, value);
        break;
      case 'boolean':
        if (typeof value !== 'boolean') {
          throw new DomainPluginError('plugin_payload_type_invalid', `${field.name} 必须是布尔值`);
        }
        put(field.name, value);
        break;
      case 'string[]':
        if (!Array.isArray(value)) {
          throw new DomainPluginError('plugin_payload_type_invalid', `${field.name} 必须是字符串数组`);
        }
        if (value.length > MAX_PLUGIN_ARRAY_ITEMS) {
          throw new DomainPluginError(
            'plugin_payload_too_large', `${field.name} 超过 ${MAX_PLUGIN_ARRAY_ITEMS} 项`,
          );
        }
        put(field.name, value.map((item, index) => {
          if (typeof item !== 'string') {
            throw new DomainPluginError(
              'plugin_payload_type_invalid', `${field.name}[${index}] 必须是字符串`,
            );
          }
          if (item.length > MAX_PLUGIN_ARRAY_ITEM_CHARS) {
            throw new DomainPluginError(
              'plugin_payload_too_large',
              `${field.name}[${index}] 超过 ${MAX_PLUGIN_ARRAY_ITEM_CHARS} 字符`,
            );
          }
          return item;
        }));
        break;
      default: {
        throw new DomainPluginError('plugin_manifest_schema_invalid', `未知输入类型 ${String(field.type)}`);
      }
    }
  }
  return result;
}

/**
 * 运行前实时核对入口文件：真实路径仍在插件目录内、是普通文件，且 LF 归一摘要
 * 与清单逐字一致。
 *
 * 只做「路径围栏」，**不**返回可执行路径——真正要执行的内容由
 * [`readTrustedPluginEntry`] 一次读进内存后核对摘要，再由 [`runPluginEntry`]
 * 写进本次运行专属的只读临时副本执行，从而消除「核验的字节」与「执行的字节」
 * 之间被换掉的 TOCTOU 窗口。
 */
export async function assertPluginEntryTrusted(plugin: LoadedDomainPlugin): Promise<string> {
  const { sha256 } = await readTrustedPluginEntry(plugin);
  return sha256;
}

/**
 * 一次性把入口读入内存、完成全部围栏核对并返回**已核验的字节**。
 *
 * 摘要必须与 `plugin.entrySha256` 以及清单声明逐字一致；任一不符即 fail-closed。
 * 调用方此后只能使用这份内存字节，绝不得再次从可变路径加载。
 */
export async function readTrustedPluginEntry(
  plugin: LoadedDomainPlugin,
): Promise<{ bytes: Buffer; sha256: string }> {
  const relativeEntry = relative(plugin.dir, plugin.entryPath).split(sep).join('/');
  if (relativeEntry === '' || relativeEntry.startsWith('../')) {
    throw new DomainPluginError('plugin_symlink_escape', '入口真实路径不在插件目录内');
  }
  const repoRelativeEntry = `plugins/${plugin.pluginDirName}/${relativeEntry}`;
  if (pluginEntryTcbProtected(repoRelativeEntry, plugin.pluginDirName)) {
    throw new DomainPluginError('plugin_entry_tcb_protected', `${repoRelativeEntry} 命中 TCB 红线`);
  }
  const entryReal = await realpath(plugin.entryPath).catch(() => null);
  if (entryReal === null || entryReal !== plugin.entryPath) {
    throw new DomainPluginError('plugin_symlink_escape', '入口真实路径在运行期间发生变化');
  }
  if (!isWithin(plugin.dir, entryReal)) {
    throw new DomainPluginError('plugin_symlink_escape', '入口真实路径逃出插件目录');
  }
  const info = await lstat(entryReal).catch(() => null);
  if (!info || !info.isFile()) {
    throw new DomainPluginError('plugin_entry_not_file', '入口不是普通文件');
  }
  // 一次读入内存：此后摘要计算与执行用的都是同一份字节，不再回头读磁盘。
  const bytes = await readFile(entryReal);
  const actual = domainPluginSha256Bytes(bytes);
  if (actual !== plugin.entrySha256 || actual !== plugin.manifest.entrySha256) {
    throw new DomainPluginError(
      'plugin_entry_sha256_mismatch',
      `入口摘要为 ${actual}，与清单 ${plugin.manifest.entrySha256} 不一致（插件可能已被篡改）`,
    );
  }
  return { bytes, sha256: actual };
}

export interface PluginRunEnvelope {
  readonly schema: typeof DOMAIN_PLUGIN_RUN_SCHEMA;
  readonly pluginId: string;
  readonly workflow: string;
  readonly pluginVersion: string;
  readonly inputSha256: string;
  readonly payload: JsonObject;
}

export interface PluginRunResult {
  /** 插件产物（严格 JSON 对象），原样返回给上层。 */
  readonly output: JsonObject;
  /** 产物对象的规范 JSON 摘要。 */
  readonly resultSha256: string;
  readonly durationMs: number;
  readonly outputBytes: number;
  readonly entrySha256: string;
}

export interface RunPluginEntryOptions {
  /** Windows 启动器解释器；缺省读 `AAP_RSI_PYTHONW`（仅供测试/发行动态注入）。 */
  readonly pythonw?: string;
  /** `scripts/windows.pyw` 绝对路径；缺省读 `AAP_CODE_LAUNCHER` 或用模块相对位置。 */
  readonly launcher?: string;
  readonly nodeExecPath?: string;
  /** 父进程环境（测试注入假凭据）；只按白名单过滤后才交给子进程。 */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  /** 只允许调低：实际超时 = min(此处, 清单 timeoutMs)。 */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

const PLUGIN_RESULT_KEYS = new Set(['schema', 'output']);

function pluginRunResult(outputText: string, maxOutputBytes: number): { output: JsonObject; resultSha256: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(outputText);
  } catch {
    throw new DomainPluginError('plugin_output_invalid_json', '插件产物不是有效 JSON');
  }
  if (!isPlainRecord(parsed)) {
    throw new DomainPluginError('plugin_output_invalid_shape', '插件产物必须是 JSON 对象');
  }
  for (const key of Object.keys(parsed)) {
    if (!PLUGIN_RESULT_KEYS.has(key)) {
      throw new DomainPluginError('plugin_output_invalid_shape', `插件产物含未声明键 ${key}`);
    }
  }
  if (parsed.schema !== DOMAIN_PLUGIN_RESULT_SCHEMA) {
    throw new DomainPluginError('plugin_output_invalid_shape', `schema 必须是 ${DOMAIN_PLUGIN_RESULT_SCHEMA}`);
  }
  if (!isPlainRecord(parsed.output)) {
    throw new DomainPluginError('plugin_output_invalid_shape', 'output 必须是 JSON 对象');
  }
  const output = parsed.output as JsonObject;
  const resultSha256 = sha256Canonical(output);
  const bytes = Buffer.byteLength(JSON.stringify(output), 'utf8');
  if (bytes > maxOutputBytes) {
    throw new DomainPluginError(
      'plugin_output_limit_exceeded', `产物 ${bytes} 字节超过上限 ${maxOutputBytes}`,
    );
  }
  return { output, resultSha256 };
}

function executableAbsolute(path: string, label: string): string {
  if (!isAbsolute(path)) throw new DomainPluginError(`${label}_invalid`, `${label} 必须是绝对路径`);
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new DomainPluginError(`${label}_invalid`, `${label} 指向的文件不存在：${path}`);
  }
  return path;
}

const MODULE_LAUNCHER = fileURLToPath(new URL('../../scripts/windows.pyw', import.meta.url));

function resolveLauncher(options: RunPluginEntryOptions): string {
  const override = options.launcher ?? (options.baseEnv ?? process.env).AAP_CODE_LAUNCHER ?? '';
  if (override.trim() !== '') {
    const candidate = override.trim();
    if (!isAbsolute(candidate) || !existsSync(candidate)) {
      throw new DomainPluginError('plugin_launcher_invalid', `本地启动器不存在：${candidate}`);
    }
    return candidate;
  }
  if (!existsSync(MODULE_LAUNCHER)) {
    throw new DomainPluginError(
      'plugin_launcher_missing', '找不到 scripts/windows.pyw；发行包请用 AAP_CODE_LAUNCHER 指定绝对路径',
    );
  }
  return MODULE_LAUNCHER;
}

/**
 * 在无凭据隔离子进程中执行一次插件运行。
 *
 * - 运行前把入口一次性读入内存并核对摘要（fail-closed），随后只执行**这份已核验
 *   字节**在本次运行专属目录里的只读副本：核验与执行之间不存在可被替换的窗口
 *   （TOCTOU），插件发布目录后续被改动也不会影响已在途的运行；
 * - 输入/输出都走插件专属的隔离临时目录里的 JSON 文件（`--input` / `--output`），
 *   避免命令行长度限制与参数注入；
 * - 子进程 cwd 固定为该隔离工作目录，而不是插件目录本身：插件运行时不应该、
 *   也不需要往自己的发布目录里写东西；
 * - Windows 上经 `scripts/windows.pyw tree-argv` 启动：子进程在 Win32 Job Object
 *   里创建（`KILL_ON_JOB_CLOSE`），超时/取消时整棵父子孙进程树一起终止，绝不留下
 *   孤儿孙进程；取消走本次运行目录里的标记文件，由启动器持有超时；
 * - 超时、输出体积上限与退出码任何一项不达标都抛结构化错误，临时目录在
 *   `finally` 里清理（Windows 上带重试，避免句柄未释放导致清理失败）。
 */
export async function runPluginEntry(
  plugin: LoadedDomainPlugin,
  payload: JsonObject,
  options: RunPluginEntryOptions = {},
): Promise<PluginRunResult> {
  const { manifest } = plugin;
  const validated = validatePluginPayload(manifest, payload);
  const { bytes: entryBytes, sha256: entrySha256 } = await readTrustedPluginEntry(plugin);

  const timeoutMs = Math.min(
    manifest.timeoutMs,
    options.timeoutMs === undefined ? manifest.timeoutMs : Math.max(MIN_PLUGIN_TIMEOUT_MS, options.timeoutMs),
  );
  const startedAt = Date.now();
  const runtimeDir = await mkdtemp(join(tmpdir(), 'aap-domain-plugin-'));
  const workDir = join(runtimeDir, 'work');
  const inputPath = join(runtimeDir, 'input.json');
  const outputPath = join(runtimeDir, 'output.json');
  // 已核验字节的只读副本：执行对象只能是它，绝不再从插件目录加载。
  const entryCopyPath = join(runtimeDir, 'entry.mjs');
  // 取消标记：tree-argv 每 100ms 检查一次，出现即回收整棵进程树。
  const cancelMarker = join(runtimeDir, 'cancel.marker');
  let cancelListener: (() => void) | undefined;
  try {
    await mkdir(workDir, { recursive: false });
    await writeFile(entryCopyPath, entryBytes, { flag: 'wx', mode: 0o444 });
    // 写完再核验一次副本：即使临时目录被意外放宽权限，执行前也绝不放过被替换的内容。
    if (domainPluginSha256Bytes(await readFile(entryCopyPath)) !== entrySha256) {
      throw new DomainPluginError('plugin_entry_sha256_mismatch', '入口只读副本在写入后被改动');
    }
    const envelope: PluginRunEnvelope = {
      schema: DOMAIN_PLUGIN_RUN_SCHEMA,
      pluginId: manifest.pluginId,
      workflow: manifest.workflow,
      pluginVersion: manifest.version,
      inputSha256: sha256Canonical(validated),
      payload: validated,
    };
    await writeFile(inputPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    const env = buildPluginSandboxEnv(options.baseEnv ?? process.env);
    const nodeExecPath = executableAbsolute(options.nodeExecPath ?? process.execPath, 'plugin_node');
    const pluginArgs = [entryCopyPath, '--input', inputPath, '--output', outputPath];
    const windows = process.platform === 'win32';
    const program = windows
      ? executableAbsolute(
        (options.pythonw ?? (options.baseEnv ?? process.env).AAP_RSI_PYTHONW ?? '').trim(),
        'plugin_pythonw',
      )
      : nodeExecPath;
    const args = windows
      ? [
        resolveLauncher(options), 'tree-argv', String(timeoutMs / 1000), workDir,
        cancelMarker, nodeExecPath, ...pluginArgs,
      ]
      : pluginArgs;
    if (options.signal) {
      cancelListener = () => {
        // 同步写：取消必须立刻生效，不能等事件循环。
        try {
          writeFileSync(cancelMarker, '1', 'utf8');
        } catch {
          // 标记写不进去还有 Node 侧 SIGKILL 兜底（作业对象随之关闭，整棵树一起回收）。
        }
      };
      if (options.signal.aborted) cancelListener();
      else options.signal.addEventListener('abort', cancelListener, { once: true });
    }
    // 上限保护：插件只能写输出文件，stdout/stderr 仍可能被刷屏，给一个小缓冲。
    const maxBuffer = 1024 * 1024;
    try {
      await exec(program, args, {
        cwd: workDir,
        env,
        windowsHide: true,
        // Windows 上真实超时由 Python 启动器持有；Node 侧多留启动器收尾余量。
        timeout: windows ? timeoutMs + 20_000 : timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer,
        encoding: 'buffer',
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      const elapsed = Date.now() - startedAt;
      const detail = error as { killed?: boolean; signal?: string | null; code?: unknown; stderr?: Buffer | string };
      const stderrText = Buffer.isBuffer(detail.stderr) ? detail.stderr.toString('utf8') : String(detail.stderr ?? '');
      // 超时判据必须是**启动器自己**发出的信号，而不是插件 stderr 里恰好出现
      // "timeout" 三个字母（插件完全可以打印「connection timeout」再以 1 退出）。
      // exec-argv 用 `TimeoutExpired`，tree-argv 用 "tree-argv timed out" + 退出码
      // 124；两者都要求真实经过了大半超时窗口。Node 侧 SIGKILL 与「无输出 + 已到时」
      // 作为补充判据。
      const launcherTimeout = (/TimeoutExpired/.test(stderrText) || /tree-argv timed out/.test(stderrText)) &&
        elapsed >= timeoutMs * 0.5;
      const killedByUs = detail.killed === true && detail.signal != null;
      if (launcherTimeout || killedByUs || (stderrText.trim() === '' && elapsed >= timeoutMs)) {
        throw new DomainPluginError('plugin_timeout', `插件 ${manifest.workflow} 在 ${timeoutMs}ms 内未结束，已强杀`);
      }
      if (stderrText.trim() !== '') {
        throw new DomainPluginError(
          'plugin_run_failed', `插件 ${manifest.workflow} 退出码 ${String(detail.code ?? 'unknown')}：${stderrText.trim().slice(0, 200)}`,
        );
      }
      throw new DomainPluginError(
        'plugin_run_failed', `插件 ${manifest.workflow} 执行失败（${String(detail.code ?? 'unknown')}）`,
      );
    }
    const outputReal = await realpath(outputPath).catch(() => null);
    if (outputReal === null) {
      throw new DomainPluginError('plugin_output_missing', `插件 ${manifest.workflow} 没有写出产物文件`);
    }
    if (!isWithin(runtimeDir, outputReal)) {
      throw new DomainPluginError('plugin_output_invalid_shape', '产物文件的真实路径逃出隔离目录');
    }
    const outputInfo = await lstat(outputReal).catch(() => null);
    if (!outputInfo || !outputInfo.isFile()) {
      throw new DomainPluginError('plugin_output_invalid_shape', '产物不是普通文件');
    }
    if (outputInfo.size > manifest.maxOutputBytes) {
      throw new DomainPluginError(
        'plugin_output_limit_exceeded', `产物 ${outputInfo.size} 字节超过上限 ${manifest.maxOutputBytes}`,
      );
    }
    const outputText = await readFile(outputReal, 'utf8');
    const { output, resultSha256 } = pluginRunResult(outputText, manifest.maxOutputBytes);
    return {
      output, resultSha256, durationMs: Date.now() - startedAt,
      outputBytes: outputInfo.size, entrySha256,
    };
  } finally {
    if (cancelListener && options.signal) options.signal.removeEventListener('abort', cancelListener);
    // 只读副本在 Windows 上会阻止删除：先恢复可写再整目录重试清理。
    await chmod(entryCopyPath, 0o666).catch(() => undefined);
    await rm(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// 外部副作用守卫。
//
// 平台的红线是「任何外部副作用都要先过人工审批，再进 PgLedger 四步状态机」。
// 领域插件不允许自带一个「自己说了算」的旁路，因此 `external-action` 插件注册
// 成工作流时，调用方**必须**注入本节定义的守卫（由 `createGuardedExternalExecutor`
// 与本模块的 `createLedgerDomainPluginActionGuard` 组装）。缺守卫时注册即失败，
// 不会留下一条「能派单但跑起来才报错」的工作流。
// ---------------------------------------------------------------------------

export interface DomainPluginActionContext {
  readonly plugin: LoadedDomainPlugin;
  readonly claim: Claim;
  /** 通过清单 Schema 校验后的输入（含 `approvalId`）。 */
  readonly payload: JsonObject;
  readonly approvalId: string;
  /** 输入规范 JSON 摘要；账本幂等键与回执都用它绑定这一次运行。 */
  readonly inputSha256: string;
}

export interface DomainPluginActionSettlement {
  readonly status: 'succeeded' | 'failed' | 'unknown';
  readonly outputSha256: string;
  readonly receiptId?: string;
  readonly reason?: string;
}

export interface DomainPluginActionGuard {
  readonly id: string;
  /**
   * 插件执行**之前**调用：必须完成人工审批校验与账本预留/派发。任何一步不通过
   * 都必须抛错，插件因此不会被启动。
   */
  authorize(context: DomainPluginActionContext): Promise<{ readonly operationKey: string }>;
  /** 插件执行之后调用，按真实回执收敛账本；实现方必须自行兜住「未知」状态。 */
  settle(context: DomainPluginActionContext, result: DomainPluginActionSettlement): Promise<void>;
}

/**
 * 把平台既有的 `GuardedExternalExecutor`（人工审批门禁 + `PgLedger` 四步状态机）
 * 适配成插件守卫。调用方只需给出审批编号到 `ExternalActionRequest` 的映射规则，
 * 账本与审批语义全部沿用平台唯一实现，插件侧没有任何可配置的旁路。
 */
export interface LedgerPluginGuardOptions {
  /**
   * 授权阶段唯一的账本动作入口：**只**做审批门禁校验与预算预留
   * （`PgLedger.reserve`），**绝不**调用外部 `adapter.dispatch`。
   *
   * 为什么单独给出而不是复用 `executor.execute`：`createGuardedExternalExecutor`
   * 的 `execute` 是一条「验审批 → reserve → dispatch 登账 → 真发外部请求 →
   * settle」的完整状态机。若授权阶段直接调它，平台就先真实发出了一次外部动作，
   * 随后插件自己再执行一遍，即刻产生**双重外部副作用**。授权阶段只应该把
   * 「这笔钱被占住、这次审批被核过」这件事落到账本上。
   */
  readonly reserve: (request: ExternalActionRequestLike) => Promise<LedgerReserveOutcome>;
  /**
   * 插件执行**之后**的收敛入口：按真实回执 `settle`，或在结果未知时只读
   * `reconcile`。实现方必须自带幂等（账本 `settle` 对重复回执天然幂等）。
   */
  readonly executor: {
    reconcile(request: ExternalActionRequestLike): Promise<{ status: string; operationKey: string; reason?: string }>;
    settle?: (
      request: ExternalActionRequestLike,
      receipt: { receiptId: string; outcome: 'succeeded' | 'failed'; amountMinor: number },
    ) => Promise<unknown>;
    releaseUnsent?: (operationKey: string) => Promise<unknown>;
  };
  /** 由插件清单与输入构造一次外部动作请求；`approvalId` 已由本模块校验非空。 */
  readonly request: (context: DomainPluginActionContext) => ExternalActionRequestLike;
}

/** `PgLedger.reserve` 的最小结构子集。 */
export interface LedgerReserveOutcome {
  readonly status: string;
  readonly operationKey: string;
  readonly reason?: string;
}

/** `ExternalActionRequest` 的结构子集，避免本模块重复导出执行层类型。 */
export interface ExternalActionRequestLike {
  key: string;
  externalRequestId: string;
  authorizationId: string;
  subject: string;
  taskId: string;
  domain: 'acp' | 'webhook' | 'generic';
  action: string;
  scope: string;
  budgetAccount: string;
  amountMinor: number;
  approvalId?: string;
  payload: Record<string, unknown>;
}

export function createLedgerDomainPluginActionGuard(
  options: LedgerPluginGuardOptions,
): DomainPluginActionGuard {
  return {
    id: 'ledger-external-action',
    async authorize(context) {
      // 授权阶段**只**做审批门禁 + 预算预留；绝不触碰外部适配器，
      // 否则平台先发一次、插件再发一次，形成双重外部副作用。
      let outcome: LedgerReserveOutcome;
      try {
        outcome = await options.reserve(options.request(context));
      } catch (error) {
        throw new DomainPluginError(
          'external_action_blocked',
          `账本预留或审批校验未通过：${String((error as Error)?.message ?? error).slice(0, 300)}`,
        );
      }
      if (outcome.status !== 'succeeded' && outcome.status !== 'reserved' && outcome.status !== 'reused') {
        throw new DomainPluginError(
          'external_action_blocked', `${outcome.status}${outcome.reason ? `：${outcome.reason}` : ''}`,
        );
      }
      return { operationKey: outcome.operationKey };
    },
    async settle(context, result) {
      const request = options.request(context);
      // 回执编号必须来自外部真实返回（插件产物或守卫自己持有时传入）；平台绝不自造。
      const receiptId = result.receiptId !== undefined && result.receiptId.trim() !== ''
        ? result.receiptId.trim()
        : undefined;
      if (result.status === 'unknown') {
        // 未知状态只能只读对账，绝不重发；失败也不掩盖插件产物。
        await options.executor.reconcile(request).catch(() => undefined);
        return;
      }
      if (result.status === 'succeeded') {
        // 插件已确认外部动作成功；账本按同一幂等键收敛。缺少真实回执编号时退化为
        // 只读对账，绝不用编造的回执去结算。
        if (options.executor.settle && receiptId !== undefined) {
          await options.executor.settle(request, {
            receiptId,
            outcome: 'succeeded',
            amountMinor: request.amountMinor,
          });
        } else {
          await options.executor.reconcile(request);
        }
        return;
      }
      // 确定的失败（插件明确报告没有产生外部副作用）：释放未派发的预留。
      if (options.executor.releaseUnsent) {
        await options.executor.releaseUnsent(request.key);
      } else {
        await options.executor.reconcile(request);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 工作流与能力映射。
//
// 本模块不依赖 `src/server/http.ts`（Wave 2 才接线），因此只产出结构化定义：
// - `flow` 与 `src/postgres/tasks.ts` 的 `Workflow` 结构一致（key / steps / deliveryStep）；
// - `inputSchema` / `accepts` 与 `RegisteredWorkflow` 所需的两个字段一致。
// 接线方按需取字段即可，无需再写一份校验。
// ---------------------------------------------------------------------------

export interface DomainPluginWorkflowInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, object>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export interface DomainPluginWorkflowDefinition {
  readonly plugin: LoadedDomainPlugin;
  readonly title: string;
  /** 工作流键，恒为 `plugin.<pluginId>.v<n>`。 */
  readonly key: string;
  /** 与 `@aap/core` `planSteps` 兼容的步骤定义。 */
  readonly flow: Workflow;
  readonly inputSchema: DomainPluginWorkflowInputSchema;
  readonly accepts: (input: unknown) => boolean;
  readonly capabilities: ReadonlyMap<string, Capability>;
}

export interface BuildPluginWorkflowsOptions {
  /** 交付产物目录；`verify` 步骤把可验产物写在这里（`.json`）。 */
  readonly artifactDir: string;
  /**
   * `external-action` 插件必须注入本守卫；缺失时注册直接抛
   * `external_action_guard_required`（fail-closed）。
   */
  readonly externalActionGuard?: DomainPluginActionGuard;
  /** 只允许调低插件清单声明的超时；`undefined` 时按清单执行。 */
  readonly timeoutMs?: number;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly pythonw?: string;
  readonly launcher?: string;
  readonly nodeExecPath?: string;
}

export interface BuiltPluginWorkflows {
  readonly workflows: readonly DomainPluginWorkflowDefinition[];
  /** 所有插件能力合一的映射，可直接交给 `localBackend` / Worker 装配。 */
  readonly capabilities: ReadonlyMap<string, Capability>;
}

const REPORT_KEYS = new Set([
  'schema', 'pluginId', 'workflow', 'pluginVersion', 'kind', 'title', 'entrySha256',
  'manifestSha256', 'inputSha256', 'resultSha256', 'output', 'action', 'checks',
]);

/**
 * 由清单推导运行期输入 Schema：`additionalProperties: false`，字段类型与必填性
 * 全部来自 `inputFields`。HTTP 派单与 Worker 计划冻结都用这一份，口径只有一处。
 */
export function pluginInputSchema(manifest: DomainPluginManifest): DomainPluginWorkflowInputSchema {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const field of manifest.inputFields) {
    // 审批编号是唯一由平台解释的保留字段：空串在派单边界就该被拒，而不是等到
    // Worker 领取后才发现。仅空白字符仍能通过 Schema，由运行期 trim 兜住。
    const approval = field.name === EXTERNAL_ACTION_APPROVAL_FIELD;
    const schema = field.type === 'string'
      ? {
        type: 'string',
        maxLength: MAX_PLUGIN_STRING_CHARS,
        ...(approval ? { minLength: 1, pattern: '\\S' } : {}),
      }
      : field.type === 'number'
        ? { type: 'number' }
        : field.type === 'boolean'
          ? { type: 'boolean' }
          : {
            type: 'array',
            maxItems: MAX_PLUGIN_ARRAY_ITEMS,
            items: { type: 'string', maxLength: MAX_PLUGIN_ARRAY_ITEM_CHARS },
          };
    properties[field.name] = schema;
    if (field.required) required.push(field.name);
  }
  return {
    type: 'object', properties, required, additionalProperties: false,
  };
}

function reportBytes(report: JsonObject): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/**
 * 原子落盘：先写暂存文件再 `link` 到目标名。同名产物只接受**逐字节相同**的内容——
 * 与 `src/local/workflow.ts` 的 `materialize` 同一语义，因此重试不会覆盖已确认的
 * 交付物，也不会因为重跑产生第二份。
 */
async function materializeArtifact(path: string, content: string) {
  const existing = await readFile(path, 'utf8').catch(error => {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) {
      throw new DomainPluginError('plugin_artifact_conflict', '同名产物已存在且内容不同，拒绝覆盖已确认的交付物');
    }
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const stagedDir = await mkdtemp(join(dirname(path), '.domain-plugin-'));
  const staged = join(stagedDir, 'report.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await link(staged, path).catch(error => {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch(error => {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  if (await readFile(path, 'utf8') !== content) {
    throw new DomainPluginError('plugin_artifact_conflict', '同名产物写入后内容不一致，拒绝交付');
  }
}

/**
 * 把一个已校验插件转成标准工作流与能力：`prepare` → `execute` → `verify`。
 *
 * - `prepare` 只做确定性校验并冻结输入摘要（不碰外部世界）；
 * - `execute` 每次执行前重新核对入口 SHA-256，然后跑沙箱；`external-action`
 *   插件在跑之前必须先过守卫；
 * - `verify` 写出可验产物（含 `fileSha256` 由调用方按需再算）并返回交付回执。
 */
export function buildPluginWorkflow(
  plugin: LoadedDomainPlugin,
  options: BuildPluginWorkflowsOptions,
): DomainPluginWorkflowDefinition {
  const { manifest } = plugin;
  const guard = options.externalActionGuard;
  if (manifest.kind === 'external-action' && !guard) {
    throw new DomainPluginError(
      'external_action_guard_required',
      `${manifest.workflow} 是 external-action 插件，注册时必须注入经审批与 PgLedger 的守卫`,
    );
  }
  const artifactDir = resolve(options.artifactDir);
  const base = `${manifest.workflow}`;
  const prepareCapability = `${base}.prepare`;
  const executeCapability = `${base}.execute`;
  const verifyCapability = `${base}.verify`;

  const prepare: Capability = async claim => {
    const payload = validatePluginPayload(manifest, claim.input);
    if (manifest.kind === 'external-action') {
      const approvalId = payload[EXTERNAL_ACTION_APPROVAL_FIELD];
      if (typeof approvalId !== 'string' || approvalId.trim() === '') {
        throw new DomainPluginError(
          'external_action_guard_required', `${manifest.workflow} 缺少已批准的 ${EXTERNAL_ACTION_APPROVAL_FIELD}`,
        );
      }
    }
    await assertPluginEntryTrusted(plugin);
    return {
      pluginId: manifest.pluginId,
      workflow: manifest.workflow,
      kind: manifest.kind,
      inputSha256: sha256Canonical(payload),
      payload,
    };
  };

  const execute: Capability = async (claim, signal) => {
    const prepared = claim.upstreams.prepare?.output;
    const inputSha256 = sha256Canonical(validatePluginPayload(manifest, claim.input));
    if (!prepared || prepared.workflow !== manifest.workflow || prepared.inputSha256 !== inputSha256) {
      throw new DomainPluginError('plugin_plan_mismatch', '执行步骤需要同一输入版本的准备回执');
    }
    const payload = validatePluginPayload(manifest, claim.input);
    let action: JsonObject | undefined;
    let context: DomainPluginActionContext | undefined;
    if (manifest.kind === 'external-action') {
      if (!guard) {
        throw new DomainPluginError('external_action_guard_required', '外部副作用插件缺少审批与账本守卫');
      }
      const approvalId = payload[EXTERNAL_ACTION_APPROVAL_FIELD];
      if (typeof approvalId !== 'string' || approvalId.trim() === '') {
        throw new DomainPluginError(
          'external_action_guard_required', `${manifest.workflow} 缺少已批准的 ${EXTERNAL_ACTION_APPROVAL_FIELD}`,
        );
      }
      context = { plugin, claim, payload, approvalId: approvalId.trim(), inputSha256 };
      const authorized = await guard.authorize(context);
      action = { approvalId: approvalId.trim(), operationKey: authorized.operationKey, status: 'authorized' };
    }
    let run;
    try {
      run = await runPluginEntry(plugin, payload, {
        signal,
        baseEnv: options.baseEnv,
        pythonw: options.pythonw,
        launcher: options.launcher,
        nodeExecPath: options.nodeExecPath,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
    } catch (error) {
      // 执行失败是确定的失败；但「超时/被取消」在外部系统里可能是未知终态，
      // 插件以后再跑也不会给出同一次外部调用的回执。这两种情况都不得被上报成
      // 「已失败、可释放预算」，一律按 unknown 交账本只读对账，绝不自动释放。
      const reason = error instanceof DomainPluginError ? error.reason : 'plugin_run_failed';
      const unknownTerminal = reason === 'plugin_timeout' || signal.aborted;
      if (context && guard) {
        await guard.settle(context, unknownTerminal
          ? {
            status: 'unknown',
            outputSha256: sha256Canonical({ error: reason }),
            reason: '插件执行未给出确定回执（超时或取消），保留账本占用待只读对账',
          }
          : {
            status: 'failed',
            outputSha256: sha256Canonical({ error: String((error as Error)?.message ?? error).slice(0, 400) }),
            reason: '插件执行失败，未产生外部回执',
          }).catch(() => undefined);
      }
      throw error;
    }
    // 外部动作已经真实成功返回。`settle` 失败**绝不能**让本步骤抛错进入重试：
    // 重试会再次 `authorize` 并重跑插件，等于再发一次外部副作用。这里把收敛
    // 异常降级成如实记录在回执里的「未收敛」状态，交给对账方按 operationKey 收尾。
    let settleStatus: 'settled' | 'unsettled' = 'settled';
    let settleError: string | undefined;
    if (context && guard && action) {
      // 回执编号只认插件自己返回的非空字符串：平台绝不编造外部回执。
      const receipt = run.output.receiptId;
      const receiptId = typeof receipt === 'string' && receipt.trim() !== '' ? receipt.trim() : undefined;
      try {
        await guard.settle(context, {
          status: 'succeeded', outputSha256: run.resultSha256,
          ...(receiptId === undefined ? {} : { receiptId }),
        });
      } catch (error) {
        settleStatus = 'unsettled';
        settleError = String((error as Error)?.message ?? error).slice(0, 400);
      }
    }
    return {
      pluginId: manifest.pluginId,
      workflow: manifest.workflow,
      kind: manifest.kind,
      inputSha256,
      entrySha256: run.entrySha256,
      resultSha256: run.resultSha256,
      outputBytes: run.outputBytes,
      durationMs: run.durationMs,
      output: run.output,
      ...(action
        ? {
          action: {
            ...action,
            // 账本收敛真相单独列出：`authorized` 只说明审批与预留通过，不代表已结算。
            settled: settleStatus === 'settled',
            settleStatus,
            ...(settleError === undefined ? {} : { settleError }),
          },
        }
        : {}),
    };
  };

  const verify: Capability = async (claim, signal) => {
    const prepared = claim.upstreams.prepare?.output;
    const executed = claim.upstreams.execute?.output;
    const payload = validatePluginPayload(manifest, claim.input);
    const inputSha256 = sha256Canonical(payload);
    if (!executed || !prepared || executed.workflow !== manifest.workflow ||
        executed.inputSha256 !== inputSha256 || prepared.inputSha256 !== inputSha256) {
      throw new DomainPluginError('plugin_plan_mismatch', '验收输入与冻结的准备/执行回执不匹配');
    }
    const resultSha256 = typeof executed.resultSha256 === 'string' ? executed.resultSha256 : '';
    const output = executed.output;
    if (resultSha256 === '' || !isPlainRecord(output) || sha256Canonical(output) !== resultSha256) {
      throw new DomainPluginError('plugin_output_invalid_shape', '插件产物与执行回执摘要不一致');
    }
    const action = executed.action;
    const report: JsonObject = {
      schema: DOMAIN_PLUGIN_REPORT_SCHEMA,
      pluginId: manifest.pluginId,
      workflow: manifest.workflow,
      pluginVersion: manifest.version,
      kind: manifest.kind,
      title: manifest.title,
      entrySha256: plugin.entrySha256,
      manifestSha256: plugin.manifestSha256,
      inputSha256,
      resultSha256,
      output: output as JsonObject,
      ...(isPlainRecord(action) ? { action: action as JsonObject } : {}),
      checks: [
        '入口摘要实时核验',
        '输入清单白名单',
        '产物结构校验',
        '产物摘要一致',
        ...(manifest.kind === 'external-action' ? ['外部副作用审批与账本守卫'] : []),
      ],
    };
    for (const key of Object.keys(report)) {
      if (!REPORT_KEYS.has(key)) throw new DomainPluginError('plugin_output_invalid_shape', `回执含未声明键 ${key}`);
    }
    const content = reportBytes(report);
    const path = join(artifactDir, artifactName(claim.stepId, 'json'));
    await materializeArtifact(path, content);
    signal.throwIfAborted();
    const sha256 = await fileSha256(path, signal);
    const bytes = (await stat(path)).size;
    if (bytes !== Buffer.byteLength(content, 'utf8')) {
      throw new DomainPluginError('plugin_artifact_conflict', '产物字节数与写入内容不一致');
    }
    const delivered = await readFile(path, 'utf8');
    if (delivered !== content) {
      throw new DomainPluginError('plugin_artifact_conflict', '产物内容与写入内容不一致');
    }
    return {
      artifactId: claim.stepId,
      sha256,
      // 交付回执同时给出 `fileSha256` 别名：HTTP 验收与后续对账都按「产物文件的
      // 真实字节哈希」判真，字段名与其余工作流的 `sha256` 保持同一个值。
      fileSha256: sha256,
      bytes,
      pluginId: manifest.pluginId,
      workflow: manifest.workflow,
      inputSha256,
      resultSha256,
      checks: report.checks as JsonValue,
    };
  };

  return {
    plugin,
    title: manifest.title,
    key: manifest.workflow,
    flow: {
      key: manifest.workflow,
      steps: [
        { key: 'prepare', capability: prepareCapability, needs: [] },
        { key: 'execute', capability: executeCapability, needs: ['prepare'] },
        { key: 'verify', capability: verifyCapability, needs: ['prepare', 'execute'] },
      ],
      deliveryStep: 'verify',
    },
    inputSchema: pluginInputSchema(manifest),
    accepts: (input: unknown) => {
      try {
        validatePluginPayload(manifest, input);
        return true;
      } catch {
        return false;
      }
    },
    capabilities: new Map([
      [prepareCapability, prepare],
      [executeCapability, execute],
      [verifyCapability, verify],
    ]),
  };
}

/**
 * 批量转换。任一 `external-action` 插件缺守卫时**整体失败**（注册期 fail-closed），
 * 不会留下半套工作流。
 */
export function buildPluginWorkflows(
  plugins: readonly LoadedDomainPlugin[],
  options: BuildPluginWorkflowsOptions,
): BuiltPluginWorkflows {
  const workflows: DomainPluginWorkflowDefinition[] = [];
  const capabilities = new Map<string, Capability>();
  const seenKeys = new Set<string>();
  const seenCapabilities = new Set<string>();
  for (const plugin of plugins) {
    const built = buildPluginWorkflow(plugin, options);
    if (seenKeys.has(built.key)) {
      throw new DomainPluginError('plugin_workflow_conflict', `${built.key} 重复注册`);
    }
    for (const capability of built.capabilities.keys()) {
      if (seenCapabilities.has(capability)) {
        throw new DomainPluginError('plugin_capability_conflict', `${capability} 重复注册`);
      }
      seenCapabilities.add(capability);
    }
    seenKeys.add(built.key);
    for (const [name, run] of built.capabilities) capabilities.set(name, run);
    workflows.push(built);
  }
  return { workflows, capabilities };
}
