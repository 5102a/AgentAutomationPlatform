import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveUpdateHome } from './aap-home.ts';

/**
 * 统一动态加载 `mcp/shared/*.mjs`（兼容源码态 `src/cli/` 与打包独立运行态 `updates/current/platform/dist/cli/`）。
 */
export async function loadSharedModule<T>(
  fileName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const here = dirname(fileURLToPath(import.meta.url));
  const updateHome = resolveUpdateHome(env);
  const currentShared = join(updateHome, 'current', 'mcp', 'shared', fileName);
  const repoShared = resolve(here, '..', '..', 'mcp', 'shared', fileName);
  const isInstalled = here.toLowerCase().startsWith(updateHome.toLowerCase())
    || !existsSync(resolve(here, '..', '..', 'src', 'cli'));
  const found = (isInstalled ? [currentShared, repoShared] : [repoShared, currentShared]).find(f => existsSync(f));
  if (!found) {
    throw new Error(`找不到 mcp/shared/${fileName}（请先运行 aap update 同步共享层）`);
  }
  return await import(pathToFileURL(found).href) as T;
}

export interface AtomicFsModule {
  atomicWriteText(targetPath: string, content: string, opts?: { backupLastGood?: boolean; mode?: number }): Promise<void>;
  atomicWriteJson(targetPath: string, data: unknown, opts?: { backupLastGood?: boolean; pretty?: boolean }): Promise<void>;
  readVersionedJson<T = Record<string, unknown>>(filePath: string, opts?: { maxSupportedVersion?: number; quarantineOnCorrupt?: boolean; quarantineLogDir?: string; fallbackLastGood?: boolean }): Promise<
    | { ok: true; missing?: boolean; data: T | null; schemaVersion: number; minReaderVersion: number; forwardCompatMode?: boolean; recoveredFromLastGood?: boolean }
    | { ok: false; code: string; error: string; schemaVersion?: number; minReaderVersion?: number }
  >;
  mergePreservingEnvelope<T extends Record<string, unknown>>(existing: Record<string, unknown> | null | undefined, updates: T, opts?: { currentSchemaVersion?: number; minReaderVersion?: number }): T & { schemaVersion: number; minReaderVersion: number };
  readJsonlTolerant<T = Record<string, unknown>>(filePath: string): Promise<{ entries: T[]; corruptLines: number }>;
}

export interface CrossProcessLeaseModule {
  resolveAapLeasesDir(env?: NodeJS.ProcessEnv): string;
  acquireCrossProcessLease(opts: { dir?: string; scope?: string; key?: string; purpose?: string; meta?: Record<string, unknown> | null; ttlMs?: number; waitTimeoutMs?: number; pollIntervalMs?: number; reclaimStale?: boolean; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<{ lockPath: string; leaseId: string; renew(): Promise<boolean>; release(): Promise<void> }>;
  sweepStaleLeases(dir: string, opts?: { fix?: boolean; excludeScopes?: readonly string[] }): Promise<{ active: unknown[]; stale: Array<{ path: string; reason: string }>; cleaned: string[] }>;
}

export interface ArtifactGcModule {
  buildDefaultGcTargets(opts: { browserRoot: string; computerRoot: string; hubTracesDir?: string; runtimeTracesDir?: string; includeTmp?: boolean }): unknown[];
  pruneExpiredArtifacts(opts: { targets: unknown[]; dryRun?: boolean }): Promise<{ deleted: number; freedBytes: number }>;
  rotateJsonlIfOversized(filePath: string, opts?: { maxBytes?: number; keepLines?: number; dryRun?: boolean }): Promise<{ rotated: boolean; droppedLines?: number }>;
}

export interface TraceEngineModule {
  normalizeAapVersion(value: unknown): string;
  appendRuntimeEvent(entry: Record<string, unknown>, opts?: { env?: NodeJS.ProcessEnv }): Promise<unknown>;
  readRuntimeEvents(env?: NodeJS.ProcessEnv, opts?: { limit?: number; component?: string; kind?: string }): Promise<{ filePath: string; total: number; events: Array<Record<string, unknown>> }>;
  listUnifiedTraces(env?: NodeJS.ProcessEnv, opts?: { source?: 'all' | 'hub' | 'browser' | 'desktop'; tool?: string; status?: 'ok' | 'failed' | 'blocked'; aapVersion?: string; operationId?: string; recipeName?: string; anomalyTag?: string; onlyFailed?: boolean; tailLimit?: number; coverage?: Record<string, unknown>[] }): Promise<Array<Record<string, unknown>>>;
  readTraceDetail(env?: NodeJS.ProcessEnv, opts?: { domain?: 'all' | 'hub' | 'browser' | 'desktop'; traceId: string; limit?: number; includeTree?: boolean }): Promise<Record<string, unknown>>;
  analyzeStoredTraces(records: readonly Record<string, unknown>[], opts?: { source?: 'all' | 'hub' | 'browser' | 'desktop'; windowDays?: number | null; compareFrom?: string; compareTo?: string; includeLocalhost?: boolean; coverage?: Record<string, unknown>[] }, env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>>;
}

export interface TraceIndexModule {
  readTailJsonlEntries<T = Record<string, unknown>>(filePath: string, opts?: { limit?: number; maxTailBytes?: number; filter?: (item: T) => boolean }): Promise<{ total: number; entries: T[] }>;
}

export interface GatewayAuthModule {
  probeL2Gateway(opts?: { gatewayUrl?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<{ available: boolean; host?: string; port?: number; gatewayUrl: string; reason?: string }>;
  resolveSharedGatewayConfig(opts?: { config?: Record<string, unknown>; env?: NodeJS.ProcessEnv }): { gatewayUrl: string; model: string; route: string; configured: boolean; hasCredential: boolean };
}

export interface StateKernelModule {
  openStateKernel(opts?: { env?: NodeJS.ProcessEnv }): {
    inspectHealth(): { ok: boolean; dbPath: string; tableCount: number; maxTables: number; recoveredFromCorruption: boolean };
    getApprovalPolicyMode(env?: NodeJS.ProcessEnv): 'standard' | 'strict';
    setApprovalPolicyMode(mode: 'standard' | 'strict'): 'standard' | 'strict';
    decideApproval(approvalId: string, decision: 'approve_once' | 'completed_by_human' | 'reject', opts?: { actor?: string; env?: NodeJS.ProcessEnv }): { ok: boolean; code?: string; message?: string; approval?: Record<string, unknown> };
    listRecipes(opts?: { domain?: string; origin?: string; query?: string; includeDisabled?: boolean; includeArchived?: boolean; limit?: number }): Array<{ name: string; domain: string; origin?: string; description: string; version: number; requiredParams?: string[]; successCount: number; failureStreak: number; healthScore?: number; recentSuccessRate?: number; disabled: boolean; archived?: boolean; steps: unknown[] }>;
    getRecipe(name: string): Record<string, unknown> | null;
    saveRecipe(input: { name: string; domain: string; description?: string; steps: unknown[]; paramsSchema?: Record<string, unknown>; assertions?: unknown[]; origin?: string; mergeSimilar?: boolean }): Record<string, unknown>;
    deleteRecipe(name: string): boolean;
    pruneRecipes(opts?: { archiveAfterDays?: number; deleteDisabledAfterDays?: number; deleteArchivedAfterDays?: number; maxActivePerOrigin?: number; maxTotalActive?: number; dryRun?: boolean }): { dryRun: boolean; archived: string[]; deleted: Array<{ name: string; reason: string }>; activeCount: number; archivedCount: number; disabledCount: number; totalCount: number };
    listPolicyRules(opts?: { domain?: string; includeDisabled?: boolean }): Array<{ ruleId: string; domain: string; matchPattern: string; action: string; riskLevel: string; description: string; enabled?: boolean }>;
    upsertPolicyRule(input: { ruleId: string; domain?: string; matchPattern: string; action?: string; riskLevel?: string; description?: string; enabled?: boolean }): void;
    deletePolicyRule(ruleId: string): boolean;
    transitionOperation(operationId: string, update: { state?: string; effect?: string; traceId?: string }): Record<string, unknown>;
    sweepStaleLedger?(opts?: { dryRun?: boolean; nowMs?: number }): { dryRun: boolean; expiredApprovals: string[]; unresolvedImplicitOperations?: number; pendingApprovalsRemaining: number; unresolvedExplicitOperations: number };
    close(): void;
  };
  compileRecipeFromTraceEvents(events: unknown[], opts?: { domain?: string }): unknown[];
  compileRecipeArtifactFromTraceEvents(events: unknown[], opts?: { domain?: string }): { domain: string; startUrl?: string; steps: unknown[]; assertions: unknown[]; requiredParams: string[]; paramsSchema: Record<string, unknown>; warnings: string[] };
}
