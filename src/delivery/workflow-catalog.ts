import { Check } from 'typebox/value';
import {
  defaultLocalWorkflowsDir,
  defaultSharedWorkflowsDir,
  deleteLocalWorkflow,
  readMergedWorkflowCatalog,
  readWorkflowSelection,
  saveLocalWorkflowFile,
  SELECTION_FILE_NAME,
  setLocalWorkflowEnabled,
  type RawCatalogWorkflowEntry,
  type WorkflowSourceKind,
  type WorkflowStoreOptions,
} from '../cli/workflow-store.ts';
import {
  compileDeliveryCatalog,
  stageProviderSchema,
  t3ProviderSchema,
  type T3Endpoint,
  type WorkflowSnapshot,
} from './composition.ts';

export {
  defaultLocalWorkflowsDir,
  defaultSharedWorkflowsDir,
  readWorkflowSelection,
  SELECTION_FILE_NAME,
  type WorkflowSourceKind,
};

export interface CatalogWorkflowInfo {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly source: WorkflowSourceKind;
  readonly enabled: boolean;
  readonly file: string;
  readonly appliesWhen: string;
  readonly excludedWhen: string;
  readonly delivery: string;
  readonly snapshot: WorkflowSnapshot;
}

export interface SkippedWorkflowInfo {
  readonly id: string;
  readonly file: string;
  readonly error: string;
}

export interface WorkflowCatalogInspection {
  readonly sharedDir: string | null;
  readonly localDir: string | null;
  readonly disabled: readonly string[];
  readonly workflows: readonly CatalogWorkflowInfo[];
  /** 舱壁隔离跳过的损坏或不兼容工作流（避免单份坏文件拖垮整个服务启动）。 */
  readonly skippedInvalid?: readonly SkippedWorkflowInfo[];
}

export interface LoadWorkflowSnapshotsOptions extends WorkflowStoreOptions {
  readonly endpoint?: T3Endpoint;
  /** 为 true 时忽略 selection.json 的禁用列表，返回全部已定义工作流。 */
  readonly includeDisabled?: boolean;
}

function refKeyOf(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.key !== 'string' || !obj.key.trim()) return null;
  if (typeof obj.revision !== 'number' || !Number.isInteger(obj.revision)) return null;
  return `${obj.key}@${obj.revision}`;
}

function validateT3ProviderItem(raw: Record<string, unknown>, ref: string): string | null {
  if (!Check(t3ProviderSchema, raw)) {
    return `T3Provider ${ref} 字段结构不满足协议 Schema。`;
  }
  const caps = raw.capabilities as string[];
  if (caps.includes('single_agent') !== Boolean(raw.singleAgentPolicy)) {
    return `T3Provider ${ref} 单 Agent 能力与 singleAgentPolicy 不匹配。`;
  }
  return null;
}

function validateStageProviderItem(
  raw: Record<string, unknown>,
  ref: string,
  validT3Refs: ReadonlySet<string>,
): string | null {
  if (!Check(stageProviderSchema, raw)) {
    return `Provider ${ref} 字段结构不满足协议 Schema。`;
  }
  const defaultRef = refKeyOf(raw.defaultT3);
  if (!defaultRef || !validT3Refs.has(defaultRef)) {
    return `Provider ${ref} 的 defaultT3（${defaultRef ?? '缺失'}）不存在或无效。`;
  }
  if (Array.isArray(raw.backupT3)) {
    for (const backup of raw.backupT3) {
      const backupRef = refKeyOf(backup);
      if (!backupRef || !validT3Refs.has(backupRef)) {
        return `Provider ${ref} 的 backupT3（${backupRef ?? '无效引用'}）不存在或无效。`;
      }
    }
  }
  return null;
}

function collectWorkflowDependencies(
  workflowRaw: Record<string, unknown>,
  providersByRef: ReadonlyMap<string, Record<string, unknown>>,
  t3ProvidersByRef: ReadonlyMap<string, Record<string, unknown>>,
): {
  providers: Record<string, unknown>[];
  t3Providers: Record<string, unknown>[];
} {
  const usedProviderKeys = new Set<string>();
  const usedT3Keys = new Set<string>();
  const nodes = Array.isArray(workflowRaw.nodes) ? workflowRaw.nodes : [];

  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
    const node = rawNode as Record<string, unknown>;
    const providerRef = refKeyOf(node.provider);
    if (providerRef && providersByRef.has(providerRef)) {
      usedProviderKeys.add(providerRef);
      const prov = providersByRef.get(providerRef)!;
      const defaultT3Ref = refKeyOf(prov.defaultT3);
      if (defaultT3Ref && t3ProvidersByRef.has(defaultT3Ref)) {
        usedT3Keys.add(defaultT3Ref);
      }
      if (Array.isArray(prov.backupT3)) {
        for (const backup of prov.backupT3) {
          const backupRef = refKeyOf(backup);
          if (backupRef && t3ProvidersByRef.has(backupRef)) {
            usedT3Keys.add(backupRef);
          }
        }
      }
    }
    const nodeT3Ref = refKeyOf(node.t3);
    if (nodeT3Ref && t3ProvidersByRef.has(nodeT3Ref)) {
      usedT3Keys.add(nodeT3Ref);
    }
    if (Array.isArray(node.backupT3)) {
      for (const backup of node.backupT3) {
        const backupRef = refKeyOf(backup);
        if (backupRef && t3ProvidersByRef.has(backupRef)) {
          usedT3Keys.add(backupRef);
        }
      }
    }
  }

  return {
    providers: [...usedProviderKeys].map(k => providersByRef.get(k)!),
    t3Providers: [...usedT3Keys].map(k => t3ProvidersByRef.get(k)!),
  };
}

export async function inspectWorkflowCatalog(
  options: LoadWorkflowSnapshotsOptions = {},
): Promise<WorkflowCatalogInspection> {
  const merged = await readMergedWorkflowCatalog(options);
  const skippedInvalid: SkippedWorkflowInfo[] = (merged.skippedFiles ?? []).map(item => ({
    id: item.id ?? '<invalid-json>',
    file: item.file,
    error: item.error,
  }));
  const pushSkippedOnce = (entry: SkippedWorkflowInfo) => {
    if (!skippedInvalid.some(existing => existing.id === entry.id && existing.file === entry.file)) {
      skippedInvalid.push(entry);
    }
  };
  if (merged.workflows.length === 0) {
    return {
      sharedDir: merged.sharedDir,
      localDir: merged.localDir,
      disabled: merged.disabled,
      workflows: [],
      ...(skippedInvalid.length > 0 ? { skippedInvalid } : {}),
    };
  }

  let snapshots: WorkflowSnapshot[] = [];
  const effectiveMetaByKey = new Map<string, RawCatalogWorkflowEntry>(
    merged.workflows.map(item => [item.id, item]),
  );

  try {
    snapshots = compileDeliveryCatalog(
      {
        t3Providers: [...merged.t3Providers],
        providers: [...merged.providers],
        workflows: merged.workflows.map(item => item.raw),
      },
      options.endpoint,
    );
  } catch (bulkError) {
    const validateLayered = (
      kind: 't3Provider' | 'provider',
      rawList: readonly Record<string, unknown>[],
      origins: Readonly<Record<string, string>> | undefined,
      sharedMap: Readonly<Record<string, { readonly file: string; readonly raw: Record<string, unknown> }>> | undefined,
      validate: (raw: Record<string, unknown>, ref: string) => string | null,
    ): Map<string, Record<string, unknown>> => {
      const resolved = new Map<string, Record<string, unknown>>();
      for (const raw of rawList) {
        const ref = refKeyOf(raw);
        if (!ref) continue;
        const err = validate(raw, ref);
        if (!err) {
          resolved.set(ref, raw);
          continue;
        }
        const originFile = origins?.[ref] ?? '';
        const fallback = sharedMap?.[ref];
        if (fallback && fallback.file !== originFile && !validate(fallback.raw, ref)) {
          resolved.set(ref, fallback.raw);
          pushSkippedOnce({ id: `${kind}:${ref}`, file: originFile, error: `${err} 已自动回退至共享层定义（${fallback.file}）。` });
        } else {
          pushSkippedOnce({ id: `${kind}:${ref}`, file: originFile, error: err });
        }
      }
      return resolved;
    };

    const t3ProvidersByRef = validateLayered(
      't3Provider', merged.t3Providers, merged.t3ProviderOrigins, merged.sharedT3Providers, validateT3ProviderItem,
    );
    const validT3Refs = new Set(t3ProvidersByRef.keys());
    const providersByRef = validateLayered(
      'provider', merged.providers, merged.providerOrigins, merged.sharedProviders,
      (raw, ref) => validateStageProviderItem(raw, ref, validT3Refs),
    );

    const sharedT3ByRef = new Map<string, Record<string, unknown>>();
    for (const [ref, entry] of Object.entries(merged.sharedT3Providers ?? {})) {
      if (!validateT3ProviderItem(entry.raw, ref)) sharedT3ByRef.set(ref, entry.raw);
    }
    const validSharedT3Refs = new Set(sharedT3ByRef.keys());
    const sharedProvidersByRef = new Map<string, Record<string, unknown>>();
    for (const [ref, entry] of Object.entries(merged.sharedProviders ?? {})) {
      if (!validateStageProviderItem(entry.raw, ref, validSharedT3Refs)) sharedProvidersByRef.set(ref, entry.raw);
    }

    const collectLocalCulprits = (
      kind: 'provider' | 't3Provider',
      list: readonly Record<string, unknown>[],
      origins: Readonly<Record<string, string>> | undefined,
      sharedMap: Readonly<Record<string, { readonly file: string }>> | undefined,
      workflowId: string,
      errMsg: string,
    ): SkippedWorkflowInfo[] => {
      const found: SkippedWorkflowInfo[] = [];
      for (const entry of list) {
        const ref = refKeyOf(entry);
        const originFile = ref ? origins?.[ref] ?? '' : '';
        const sharedEntry = ref ? sharedMap?.[ref] : undefined;
        if (ref && sharedEntry && originFile && originFile !== sharedEntry.file) {
          found.push({
            id: `${kind}:${ref}`,
            file: originFile,
            error: `本机 ${kind} 覆盖导致工作流 ${workflowId} 编译失败（${errMsg}），已自动回退至共享层定义（${sharedEntry.file}）。`,
          });
        }
      }
      return found;
    };

    const failedWorkflows = new Set<string>();
    for (const item of merged.workflows) {
      try {
        const subset = collectWorkflowDependencies(item.raw, providersByRef, t3ProvidersByRef);
        const [compiled] = compileDeliveryCatalog(
          { t3Providers: subset.t3Providers, providers: subset.providers, workflows: [item.raw] },
          options.endpoint,
        );
        if (compiled) snapshots.push(compiled);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const sharedWf = merged.sharedWorkflows?.[item.id];
        if (sharedWf) {
          try {
            const pureShared = collectWorkflowDependencies(sharedWf.raw, sharedProvidersByRef, sharedT3ByRef);
            const [fallbackCompiled] = compileDeliveryCatalog(
              { t3Providers: pureShared.t3Providers, providers: pureShared.providers, workflows: [sharedWf.raw] },
              options.endpoint,
            );
            if (fallbackCompiled) {
              snapshots.push(fallbackCompiled);
              effectiveMetaByKey.set(item.id, sharedWf);
              const mergedSubset = collectWorkflowDependencies(item.raw, providersByRef, t3ProvidersByRef);
              const culprits: SkippedWorkflowInfo[] = [
                ...(item.source === 'override'
                  ? [{ id: item.id, file: item.file, error: `${errMsg} 已自动回退至纯共享层定义（${sharedWf.file}）。` }]
                  : []),
                ...collectLocalCulprits('provider', mergedSubset.providers, merged.providerOrigins, merged.sharedProviders, item.id, errMsg),
                ...collectLocalCulprits('t3Provider', mergedSubset.t3Providers, merged.t3ProviderOrigins, merged.sharedT3Providers, item.id, errMsg),
              ];
              if (culprits.length === 0) {
                culprits.push({ id: item.id, file: item.file, error: `${errMsg} 已自动回退至纯共享层定义（${sharedWf.file}）。` });
              }
              for (const culprit of culprits) pushSkippedOnce(culprit);
              continue;
            }
          } catch {
            // 纯共享层回退也失败，按正常失败记录
          }
        }
        failedWorkflows.add(item.id);
        pushSkippedOnce({ id: item.id, file: item.file, error: errMsg });
      }
    }

    if (failedWorkflows.size === 0 && skippedInvalid.length === (merged.skippedFiles?.length ?? 0)) {
      pushSkippedOnce({
        id: '<catalog-global-fallback>',
        file: merged.localDir ?? merged.sharedDir ?? '',
        error: bulkError instanceof Error ? bulkError.message : String(bulkError),
      });
    }
  }

  const items: CatalogWorkflowInfo[] = snapshots.map(snapshot => {
    const meta = effectiveMetaByKey.get(snapshot.key);
    return {
      id: snapshot.key,
      title: snapshot.title,
      revision: snapshot.revision,
      source: meta?.source ?? 'builtin',
      enabled: meta?.enabled ?? true,
      file: meta?.file ?? '',
      appliesWhen: snapshot.appliesWhen,
      excludedWhen: snapshot.excludedWhen,
      delivery: snapshot.delivery,
      snapshot,
    };
  });

  return {
    sharedDir: merged.sharedDir,
    localDir: merged.localDir,
    disabled: merged.disabled,
    workflows: items,
    ...(skippedInvalid.length > 0 ? { skippedInvalid } : {}),
  };
}

export async function loadWorkflowSnapshots(
  options: LoadWorkflowSnapshotsOptions = {},
): Promise<WorkflowSnapshot[]> {
  const inspection = await inspectWorkflowCatalog(options);
  return inspection.workflows
    .filter(item => options.includeDisabled === true || item.enabled)
    .map(item => item.snapshot);
}

export async function setWorkflowEnabled(
  workflowId: string,
  enabled: boolean,
  options: LoadWorkflowSnapshotsOptions = {},
): Promise<WorkflowCatalogInspection> {
  await setLocalWorkflowEnabled(workflowId, enabled, options);
  return inspectWorkflowCatalog(options);
}

export async function installLocalWorkflowFile(
  sourceFilePath: string,
  options: LoadWorkflowSnapshotsOptions & { readonly targetName?: string } = {},
): Promise<{ readonly targetPath: string; readonly workflowIds: readonly string[] }> {
  return saveLocalWorkflowFile(sourceFilePath, {
    ...options,
    validateMerged: merged => {
      compileDeliveryCatalog(merged, options.endpoint);
    },
  });
}

export async function removeLocalWorkflow(
  workflowId: string,
  options: LoadWorkflowSnapshotsOptions = {},
): Promise<{ readonly removedFiles: readonly string[]; readonly updatedFiles: readonly string[] }> {
  return deleteLocalWorkflow(workflowId, options);
}
