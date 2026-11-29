import {
  defaultLocalWorkflowsDir,
  defaultSharedWorkflowsDir,
  deleteLocalWorkflow,
  readMergedWorkflowCatalog,
  readWorkflowSelection,
  saveLocalWorkflowFile,
  SELECTION_FILE_NAME,
  setLocalWorkflowEnabled,
  type WorkflowSourceKind,
  type WorkflowStoreOptions,
} from '../cli/workflow-store.ts';
import {
  compileDeliveryCatalog,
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

export async function inspectWorkflowCatalog(
  options: LoadWorkflowSnapshotsOptions = {},
): Promise<WorkflowCatalogInspection> {
  const merged = await readMergedWorkflowCatalog(options);
  const skippedInvalid: SkippedWorkflowInfo[] = (merged.skippedFiles ?? []).map(item => ({
    id: '<invalid-json>',
    file: item.file,
    error: item.error,
  }));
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
  try {
    snapshots = compileDeliveryCatalog(
      {
        t3Providers: [...merged.t3Providers],
        providers: [...merged.providers],
        workflows: merged.workflows.map(item => item.raw),
      },
      options.endpoint,
    );
  } catch {
    // P0 舱壁隔离降级：整体编译失败时逐份校验，只跳过损坏或不兼容的工作流，保底加载全部合法工作流。
    for (const item of merged.workflows) {
      try {
        const [compiled] = compileDeliveryCatalog(
          {
            t3Providers: [...merged.t3Providers],
            providers: [...merged.providers],
            workflows: [item.raw],
          },
          options.endpoint,
        );
        if (compiled) snapshots.push(compiled);
      } catch (err) {
        skippedInvalid.push({
          id: item.id,
          file: item.file,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const metaByKey = new Map(merged.workflows.map(item => [item.id, item]));
  const items: CatalogWorkflowInfo[] = snapshots.map(snapshot => {
    const meta = metaByKey.get(snapshot.key);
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
