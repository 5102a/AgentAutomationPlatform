import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TraceTreeSnapshotView } from '@aap/sdk';

/**
 * Archive 物理分舱与单向信息流守卫。
 *
 * 开发（dev）归档允许 Digester 与 Proposer 读取；Held-out 与 OOD 的明细只能写入
 * 受保护目录 `_restricted/<partition>/`，对外可读的只有低比特聚合判决
 * `summaries/<partition>/`。这一限制同时落在物理目录与导出接口两层，任何
 * 明细字段都不会进入 summary。
 */

export type ArchivePartition = 'dev' | 'heldout' | 'ood';
export type BlindPartition = 'heldout' | 'ood';

export interface BlindAggregateSummary {
  readonly runId: string;
  readonly partition: BlindPartition;
  readonly epochId: string;
  readonly passedGate: boolean;
  readonly passRateBand: string;
  readonly ciLowerPositive: boolean;
  readonly nonInferior: boolean;
  readonly computeVerdict: string;
  readonly at: string;
}

export interface RsiArchiveOptions {
  readonly maxDevEntries?: number;
  readonly maxAgeMs?: number;
  readonly secrets?: readonly string[];
  readonly aapVersion?: {
    readonly release: string;
    readonly cliVersion?: string | null;
    readonly gitSha?: string | null;
    readonly platform?: string;
  };
}

export interface DevArchiveEntry {
  readonly runId: string;
  readonly data: Record<string, unknown>;
}

export interface BlindAuditPaths {
  readonly detailPath: string;
  readonly summaryPath: string;
}

export interface RsiArchive {
  writeDevTrace(runId: string, payload: Record<string, unknown>): Promise<string>;
  readDevArchive(limit?: number): Promise<DevArchiveEntry[]>;
  writeBlindAudit(
    partition: BlindPartition,
    runId: string,
    fullDetails: Record<string, unknown>,
    lowBitSummary: BlindAggregateSummary,
  ): Promise<BlindAuditPaths>;
  readBlindSummaries(partition: BlindPartition): Promise<BlindAggregateSummary[]>;
}

const REDACTED = '[REDACTED]';
const USER_PATH = '<USER_PATH>';

const POSTGRES_URL = /postgres(?:ql)?:\/\/[^\s"'<>]+/g;
const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._-]{8,}/g;
// 必须要求词边界（前一个字符不能是字母/数字/下划线/连字符）且长度 >= 12，
// 避免把 "aap-task-trace-v2" 中的 "sk-trace-v2" 误判为 sk- 密钥。
const SK_KEY = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{12,}/g;
const ASSIGNED_SECRET = /(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,"';}]+/gi;
const WINDOWS_USER_PATH = /[A-Za-z]:\\Users\\[^\s"'<>]+/g;
const MAC_USER_PATH = /\/Users\/[^\s"'<>]+/g;
const LINUX_USER_PATH = /\/home\/[^\s"'<>]+/g;

// Extra secrets are literal strings, so they are replaced by exact split/join
// rather than by an interpolated regular expression. Longer secrets go first so
// a shorter prefix can never split a longer credential.
function literalSecrets(secrets: readonly string[] | undefined): string[] {
  if (!secrets) return [];
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) unique.add(secret);
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function replaceLiteral(text: string, secret: string): string {
  return text.split(secret).join(REDACTED);
}

export function sanitizeArchiveText(input: string, extraSecrets?: readonly string[]): string {
  if (typeof input !== 'string') throw new Error('归档文本必须是字符串。');
  let text = input;
  for (const secret of literalSecrets(extraSecrets)) text = replaceLiteral(text, secret);
  return text
    .replace(POSTGRES_URL, REDACTED)
    .replace(BEARER_TOKEN, REDACTED)
    .replace(SK_KEY, REDACTED)
    .replace(ASSIGNED_SECRET, REDACTED)
    .replace(WINDOWS_USER_PATH, USER_PATH)
    .replace(MAC_USER_PATH, USER_PATH)
    .replace(LINUX_USER_PATH, USER_PATH);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function sanitizeArchiveObject<T>(value: T, extraSecrets?: readonly string[]): T {
  if (typeof value === 'string') return sanitizeArchiveText(value, extraSecrets) as unknown as T;
  if (Array.isArray(value)) {
    return value.map(item => sanitizeArchiveObject(item, extraSecrets)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // Keys can carry credentials too (for example an inline env map).
      sanitized[sanitizeArchiveText(key, extraSecrets)] = sanitizeArchiveObject(item, extraSecrets);
    }
    return sanitized as unknown as T;
  }
  return value;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

function safeRunId(value: unknown): string {
  if (typeof value !== 'string' || !RUN_ID_PATTERN.test(value) || value === '.' || value === '..') {
    throw new Error('归档运行 id 只允许字母、数字、点、下划线与连字符。');
  }
  return value;
}

function blindPartition(value: unknown): BlindPartition {
  if (value !== 'heldout' && value !== 'ood') {
    throw new Error('盲审分区只允许 heldout 或 ood。');
  }
  return value;
}

function positiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label}必须是正整数。`);
  }
  return value;
}

function ageWindow(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('归档保留时长必须是非负毫秒数。');
  }
  return value;
}

// Only the fixed aggregate fields may ever leave the restricted partition.
const SUMMARY_KEYS = [
  'runId', 'partition', 'epochId', 'passedGate',
  'passRateBand', 'ciLowerPositive', 'nonInferior', 'computeVerdict', 'at',
] as const;
const ALLOWED_SUMMARY_KEYS: ReadonlySet<string> = new Set(SUMMARY_KEYS);

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 400) {
    throw new Error(`低比特判决的 ${label} 必须是长度 1 到 400 的字符串。`);
  }
  return value;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`低比特判决的 ${label} 必须是布尔值。`);
  return value;
}

/**
 * Validate a blind aggregate summary. Any key outside the fixed allowlist — in
 * particular `taskId`, `prompt`, `trace`, `logs` or `error` — is rejected before
 * anything is written, so no detail can leak into the summary partition.
 */
export function blindSummaryOf(value: unknown): BlindAggregateSummary {
  if (!isPlainObject(value)) throw new Error('低比特判决必须是普通对象。');
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SUMMARY_KEYS.has(key)) {
      throw new Error(`低比特判决禁止携带明细字段：${key}。`);
    }
  }
  const at = requiredText(value.at, 'at');
  if (Number.isNaN(Date.parse(at))) throw new Error('低比特判决的 at 必须是可解析的时间。');
  return {
    runId: safeRunId(value.runId),
    partition: blindPartition(value.partition),
    epochId: requiredText(value.epochId, 'epochId'),
    passedGate: requiredBoolean(value.passedGate, 'passedGate'),
    passRateBand: requiredText(value.passRateBand, 'passRateBand'),
    ciLowerPositive: requiredBoolean(value.ciLowerPositive, 'ciLowerPositive'),
    nonInferior: requiredBoolean(value.nonInferior, 'nonInferior'),
    computeVerdict: requiredText(value.computeVerdict, 'computeVerdict'),
    at,
  };
}

interface FileEntry {
  readonly name: string;
  readonly path: string;
  readonly modifiedMs: number;
}

async function listJson(directory: string): Promise<FileEntry[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files: FileEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(directory, entry.name);
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    files.push({ name: entry.name, path, modifiedMs: info.mtimeMs });
  }
  return files;
}

export function createRsiArchive(archiveRoot: string, options: RsiArchiveOptions = {}): RsiArchive {
  if (typeof archiveRoot !== 'string' || archiveRoot.length < 1) {
    throw new Error('归档根目录必须是字符串。');
  }
  const maxDevEntries = positiveInteger(options.maxDevEntries, '归档条数上限', 100);
  const maxAgeMs = ageWindow(options.maxAgeMs, 30 * 24 * 60 * 60 * 1000);
  const secrets = options.secrets ? [...options.secrets] : [];

  const devDir = join(archiveRoot, 'dev');
  const restrictedDir = join(archiveRoot, '_restricted');
  const summariesDir = join(archiveRoot, 'summaries');

  async function pruneDev(keep: string): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    let files = await listJson(devDir);
    for (const file of files) {
      if (file.path === keep) continue;
      if (file.modifiedMs < cutoff) await unlink(file.path).catch(() => undefined);
    }
    files = (await listJson(devDir)).sort((left, right) =>
      left.modifiedMs - right.modifiedMs || left.name.localeCompare(right.name));
    let excess = files.length - maxDevEntries;
    for (const file of files) {
      if (excess <= 0) break;
      if (file.path === keep) continue;
      await unlink(file.path).catch(() => undefined);
      excess -= 1;
    }
  }

  return {
    async writeDevTrace(runId, payload) {
      const id = safeRunId(runId);
      if (!isPlainObject(payload)) throw new Error('开发归档内容必须是普通对象。');
      await mkdir(devDir, { recursive: true });
      const sanitized = sanitizeArchiveObject(payload, secrets);
      const path = join(devDir, `${id}.json`);
      await writeFile(path, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
      await pruneDev(path);
      return path;
    },

    async readDevArchive(limit) {
      const max = limit === undefined ? maxDevEntries : positiveInteger(limit, '读取条数上限', maxDevEntries);
      // Newest first. Equal timestamps (a coarse filesystem clock) fall back to
      // the name so the order stays deterministic across platforms.
      const files = (await listJson(devDir))
        .sort((left, right) => right.modifiedMs - left.modifiedMs || right.name.localeCompare(left.name))
        .slice(0, max);
      const entries: DevArchiveEntry[] = [];
      for (const file of files) {
        const raw = await readFile(file.path, 'utf8').catch(() => null);
        if (raw === null) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!isPlainObject(parsed)) continue;
        entries.push({ runId: file.name.slice(0, -'.json'.length), data: parsed });
      }
      return entries;
    },

    async writeBlindAudit(partition, runId, fullDetails, lowBitSummary) {
      const area = blindPartition(partition);
      const id = safeRunId(runId);
      if (!isPlainObject(fullDetails)) throw new Error('盲审明细必须是普通对象。');
      const summary = blindSummaryOf(lowBitSummary);
      if (summary.runId !== id) throw new Error('低比特判决的运行 id 与明细不一致。');
      if (summary.partition !== area) throw new Error('低比特判决的分区与明细不一致。');
      const detailPath = join(restrictedDir, area, `${id}.json`);
      const summaryPath = join(summariesDir, area, `${id}.json`);
      await mkdir(join(restrictedDir, area), { recursive: true });
      await mkdir(join(summariesDir, area), { recursive: true });
      // Write the aggregate first: a summary never points at details that were
      // not archived, and the detail file stays in the restricted partition.
      await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      const sanitized = sanitizeArchiveObject(fullDetails, secrets);
      await writeFile(detailPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
      return { detailPath, summaryPath };
    },

    async readBlindSummaries(partition) {
      const area = blindPartition(partition);
      const files = (await listJson(join(summariesDir, area)))
        .sort((left, right) => left.name.localeCompare(right.name));
      const summaries: BlindAggregateSummary[] = [];
      for (const file of files) {
        const raw = await readFile(file.path, 'utf8').catch(() => null);
        if (raw === null) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        summaries.push(blindSummaryOf(parsed));
      }
      return summaries.sort((left, right) =>
        left.at.localeCompare(right.at) || left.runId.localeCompare(right.runId));
    },
  };
}

export interface ArchiveAapVersionMeta {
  readonly release: string;
  readonly cliVersion?: string | null;
  readonly gitSha?: string | null;
  readonly platform: string;
}

let cachedWorkflowAapVersion: ArchiveAapVersionMeta | null = null;

function normalizeReleaseTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^\d+\.\d+\.\d+/.test(trimmed) ? `v${trimmed}` : trimmed;
}

export function resolveArchiveAapVersion(env: NodeJS.ProcessEnv = process.env): ArchiveAapVersionMeta {
  const customEnv = env !== process.env;
  if (!customEnv && cachedWorkflowAapVersion) return cachedWorkflowAapVersion;

  const envRelease = normalizeReleaseTag(env.AAP_RELEASE ?? env.AAP_VERSION);
  const envSha = typeof env.AAP_RELEASE_SHA === 'string' && env.AAP_RELEASE_SHA.trim()
    ? env.AAP_RELEASE_SHA.trim().slice(0, 12)
    : null;

  let stateRelease: string | null = null;
  let stateCliVersion: string | null = null;
  let stateSha: string | null = null;
  try {
    const aapHomeOverride = env.AAP_DATA_DIR?.trim() || env.AAP_HOME?.trim();
    const stateFile = env.AAP_UPDATE_STATE_FILE?.trim()
      || (env.AAP_UPDATE_HOME?.trim() ? join(resolve(env.AAP_UPDATE_HOME.trim()), 'state.json') : null)
      || (aapHomeOverride ? join(resolve(aapHomeOverride), 'updates', 'state.json') : null)
      || join(homedir(), '.local', 'share', 'aap', 'updates', 'state.json');
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      current?: { release?: string; gitSha?: string; components?: { cli?: string } };
    };
    stateRelease = normalizeReleaseTag(parsed?.current?.release ?? parsed?.current?.components?.cli);
    stateCliVersion = typeof parsed?.current?.components?.cli === 'string' && parsed.current.components.cli.trim()
      ? parsed.current.components.cli.trim()
      : null;
    stateSha = typeof parsed?.current?.gitSha === 'string' && parsed.current.gitSha.trim()
      ? parsed.current.gitSha.trim().slice(0, 12)
      : null;
  } catch {
    // state.json absent or unreadable
  }

  let pkgVersion: string | null = null;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    if (typeof pkg?.version === 'string' && pkg.version.trim()) pkgVersion = pkg.version.trim();
  } catch {
    // ignore
  }

  const release = envRelease ?? stateRelease ?? normalizeReleaseTag(pkgVersion) ?? 'unknown';
  const cliVersion = stateCliVersion ?? pkgVersion ?? (release !== 'unknown' ? release.replace(/^v/, '') : null);
  const gitSha = envSha ?? stateSha ?? null;
  const resolved: ArchiveAapVersionMeta = {
    release,
    ...(cliVersion ? { cliVersion } : {}),
    ...(gitSha ? { gitSha } : {}),
    platform: process.platform,
  };
  if (!customEnv) cachedWorkflowAapVersion = resolved;
  return resolved;
}

/**
 * 将全链路 `TraceTreeSnapshotView` 映射为 `Digester` 可直接消费的脱敏 Dev Archive 条目。
 *
 * 只写入 `dev/` 分舱（经 `createRsiArchive(archiveRoot).writeDevTrace`），
 * 绝不触碰 `_restricted/heldout` 或 `_restricted/ood`。
 */
export async function exportTraceTreeToDevArchive(
  archiveRoot: string,
  snapshot: TraceTreeSnapshotView,
  options: RsiArchiveOptions = {},
): Promise<string> {
  const root = snapshot.nodes.find(node => node.taskId === snapshot.rootTaskId) ?? snapshot.nodes[0];
  const workflow = root?.workflow ?? 'unknown';
  const track = workflow.startsWith('agent.') ? 'repo-aap' : 'business';
  const status = root?.status ?? 'unknown';
  const version = root?.version ?? 1;
  const runId = `trace-${snapshot.rootTaskId}-v${version}`
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 180);

  const steps = snapshot.nodes.flatMap(node =>
    node.execution.steps.map(step => ({
      taskId: node.taskId,
      workflow: node.workflow,
      name: `${node.workflow}:${step.key}`,
      stepKey: step.key,
      attempt: step.attempt,
      status: step.status === 'completed' ? 'ok' : step.status,
      ...(step.durationMs !== null ? { durationMs: step.durationMs } : {}),
      ...(step.error !== null ? { error: step.error } : {}),
    })));

  const aapMeta = options.aapVersion
    ? {
        release: normalizeReleaseTag(options.aapVersion.release) ?? 'unknown',
        ...(options.aapVersion.cliVersion ? { cliVersion: options.aapVersion.cliVersion } : {}),
        ...(options.aapVersion.gitSha ? { gitSha: options.aapVersion.gitSha.slice(0, 12) } : {}),
        platform: options.aapVersion.platform ?? process.platform,
      }
    : resolveArchiveAapVersion();

  const payload: Record<string, unknown> = {
    schema: 'aap-task-trace-v2',
    aapVersion: aapMeta.release,
    aap: aapMeta,
    track,
    workflow,
    rootTaskId: snapshot.rootTaskId,
    version,
    status,
    durationMs: snapshot.executionSummary.totalDurationMs,
    wastedSteps: snapshot.executionSummary.retryCount + snapshot.executionSummary.deferCount,
    retryCount: snapshot.executionSummary.retryCount,
    deferCount: snapshot.executionSummary.deferCount,
    failedStepCount: snapshot.executionSummary.failedStepCount,
    actualLlmCost: snapshot.executionSummary.actualLlmCost,
    totalTokens: snapshot.executionSummary.totalTokens,
    nodeCount: snapshot.nodes.length,
    truncated: snapshot.truncated,
    gapCount: snapshot.gaps.length,
    steps,
    at: root?.updatedAt ?? new Date().toISOString(),
  };

  const archive = createRsiArchive(archiveRoot, options);
  return archive.writeDevTrace(runId, payload);
}
