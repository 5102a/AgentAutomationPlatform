import { CliUsageError } from './args.ts';
import { recommendWorkflows } from './workflow-recommender.ts';
import type { MergedWorkflowCatalog, RawCatalogWorkflowEntry } from './workflow-store.ts';

/**
 * `aap workflow route` 的纯离线解析层：目标 → 工作流 → 全部 DAG 节点 → T3 Provider 降级链 → 本机就绪状态。
 *
 * 绑定规则必须与 `src/delivery/composition.ts` 的 `compileDeliveryCatalog` 一致：
 * 节点显式 `t3` / `backupT3` 优先，否则回落到阶段 Provider 的 `defaultT3` / `backupT3`；
 * 同一节点内按 `key@revision` 去重并保持「主链路在前」的顺序。
 *
 * 这里只读合并后的本机目录，不编译目录、不连服务端，也不写任何文件。
 */

export type ChainRole = 'primary' | 'backup';

export interface RouteChainStep {
  /** T3 Provider 定义的 `key@revision`。 */
  readonly key: string;
  /** 绑定的 T3 Code 实例名；目录中找不到该定义时为 null。 */
  readonly instance: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly role: ChainRole;
  /** 该实例在本机 T3 providerInstances 中已启用。 */
  readonly instanceReady: boolean;
}

export interface RouteNode {
  readonly key: string;
  readonly stage: string;
  /** 阶段 Provider 的 `key@revision`。 */
  readonly providerKey: string;
  readonly chain: readonly RouteChainStep[];
}

export interface WorkflowRoute {
  readonly goal: string;
  readonly workflow: string;
  readonly workflowTitle: string;
  /** 命中的工作流来源：内置共享 / 本机新增 / 本机覆盖。 */
  readonly workflowSource: RawCatalogWorkflowEntry['source'];
  readonly workflowEnabled: boolean;
  readonly reasons: readonly string[];
  /** 全部链路实例均已在本机启用；设置文件缺失或任一实例缺失时为 false。 */
  readonly ready: boolean;
  readonly missingInstances: readonly string[];
  /** 引用了但目录中不存在的 `key@revision`（Provider 或 T3 定义缺失）。 */
  readonly unresolvedRefs: readonly string[];
  /** 本机 T3 settings.json 路径，供调用方定位修复点。 */
  readonly settingsPath: string;
  /** 是否读到本机 providerInstances；false 时 missingInstances 会列出全部引用实例。 */
  readonly instancesConfigured: boolean;
  readonly nodes: readonly RouteNode[];
}

/** 与 doctor / composition 共用的参考号口径：`key@revision`，缺省 revision 视为 1。 */
export function referenceKey(ref: unknown): string {
  if (!ref || typeof ref !== 'object') return '';
  const entry = ref as { key?: unknown; revision?: unknown };
  return typeof entry.key === 'string' ? `${entry.key}@${String(entry.revision ?? 1)}` : '';
}

function stringField(entry: Record<string, unknown> | undefined, field: string): string | null {
  const value = entry?.[field];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function stringArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 解析单个工作流的全部节点及其降级链（不判定就绪，只做结构解析）。
 * 供 `aap workflow route` 与 `aap doctor` 的 t3-providers 检查共用，避免两套绑定规则各写一份。
 */
export function resolveWorkflowChains(
  workflow: RawCatalogWorkflowEntry,
  providersByKey: ReadonlyMap<string, Record<string, unknown>>,
  t3ProvidersByKey: ReadonlyMap<string, Record<string, unknown>>,
): { nodes: RouteNode[]; unresolvedRefs: string[] } {
  const rawNodes = Array.isArray(workflow.raw.nodes)
    ? workflow.raw.nodes as Array<Record<string, unknown>>
    : [];
  const unresolved = new Set<string>();
  const nodes: RouteNode[] = [];

  for (const node of rawNodes) {
    const providerRef = referenceKey(node.provider);
    const provider = providersByKey.get(providerRef);
    if (providerRef && !provider) unresolved.add(providerRef);

    const primaryRef = referenceKey(node.t3) || referenceKey(provider?.defaultT3);
    const nodeBackups = Array.isArray(node.backupT3) ? node.backupT3 : null;
    const backupRefs = nodeBackups ?? stringArray(provider?.backupT3);

    const ordered: Array<{ key: string; role: ChainRole }> = [];
    const seen = new Set<string>();
    for (const [key, role] of [
      [primaryRef, 'primary'] as const,
      ...backupRefs.map(ref => [referenceKey(ref), 'backup'] as const),
    ]) {
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ordered.push({ key, role });
    }

    const chain: RouteChainStep[] = ordered.map(({ key, role }) => {
      const definition = t3ProvidersByKey.get(key);
      if (!definition) unresolved.add(key);
      const instance = stringField(definition, 'instance');
      return {
        key,
        instance,
        model: stringField(definition, 'model'),
        effort: stringField(definition, 'effort'),
        role,
        // 定义缺失时 instance 为 null，就绪判定交由 aggregate 阶段统一标记为未就绪。
        instanceReady: false,
      };
    });

    nodes.push({
      key: typeof node.key === 'string' ? node.key : '',
      stage: typeof node.stage === 'string' ? node.stage : '',
      providerKey: providerRef,
      chain,
    });
  }

  return { nodes, unresolvedRefs: [...unresolved].sort() };
}

export interface RouteT3Snapshot {
  readonly settingsPath: string;
  readonly availableInstances: readonly string[] | null;
}

export interface BuildWorkflowRouteOptions {
  readonly goal?: string;
  readonly workflowId?: string;
}

/**
 * 生成完整路由诊断：显式 `--workflow` 优先，否则按目标描述从本机合并目录推荐。
 *
 * 无法解析出工作流时抛 `CliUsageError`，由 CLI 层统一转成 exit=2。
 */
export function buildWorkflowRoute(
  catalog: MergedWorkflowCatalog,
  t3: RouteT3Snapshot,
  options: BuildWorkflowRouteOptions = {},
): WorkflowRoute {
  const goal = options.goal?.trim() ?? '';
  const explicitId = options.workflowId?.trim();
  const enabledWorkflows = catalog.workflows.filter(item => item.enabled);

  let selected: RawCatalogWorkflowEntry | undefined;
  let reasons: string[] = [];

  if (explicitId) {
    selected = catalog.workflows.find(item => item.id === explicitId);
    if (!selected) {
      throw new CliUsageError(`本机工作流目录中未找到工作流：${explicitId}。请先运行 aap workflow list --local 查看。`);
    }
    reasons = [`由 --workflow 显式指定（${selected.enabled ? '已启用' : '已禁用'}）`];
    if (goal) {
      const recommendation = recommendWorkflows(goal, enabledWorkflows.map(toCandidate));
      reasons.push(
        recommendation.recommended?.id === explicitId
          ? '目标描述推荐结果与显式指定一致'
          : `目标描述的自动推荐为 ${recommendation.recommended?.id ?? '（无）'}，已按显式指定覆盖`,
      );
    }
  } else {
    const recommendation = recommendWorkflows(goal, enabledWorkflows.map(toCandidate));
    if (!recommendation.recommended) {
      throw new CliUsageError('本机工作流目录中没有可用于路由的已启用工作流。请先运行 aap workflow list --local 查看。');
    }
    selected = catalog.workflows.find(item => item.id === recommendation.recommended!.id);
    if (!selected) {
      throw new CliUsageError(`推荐结果无法解析为工作流：${recommendation.recommended.id}。`);
    }
    reasons = [...recommendation.recommended.reasons];
  }

  const providersByKey = new Map<string, Record<string, unknown>>();
  for (const provider of catalog.providers) {
    const key = referenceKey(provider);
    if (key) providersByKey.set(key, provider);
  }
  const t3ProvidersByKey = new Map<string, Record<string, unknown>>();
  for (const provider of catalog.t3Providers) {
    const key = referenceKey(provider);
    if (key) t3ProvidersByKey.set(key, provider);
  }

  const resolved = resolveWorkflowChains(selected, providersByKey, t3ProvidersByKey);
  const available = t3.availableInstances;
  const missing = new Set<string>();
  const nodes = resolved.nodes.map(node => ({
    ...node,
    chain: node.chain.map(step => {
      const instanceReady = step.instance !== null
        && available !== null
        && available.includes(step.instance);
      if (step.instance !== null && !instanceReady) missing.add(step.instance);
      return { ...step, instanceReady };
    }),
  }));

  const ready = nodes.length > 0
    && resolved.unresolvedRefs.length === 0
    && nodes.every(node => node.chain.length > 0 && node.chain.every(step => step.instanceReady));

  return {
    goal,
    workflow: selected.id,
    workflowTitle: selected.title,
    workflowSource: selected.source,
    workflowEnabled: selected.enabled,
    reasons,
    ready,
    missingInstances: [...missing].sort(),
    unresolvedRefs: resolved.unresolvedRefs,
    settingsPath: t3.settingsPath,
    instancesConfigured: available !== null,
    nodes,
  };
}

function toCandidate(item: RawCatalogWorkflowEntry) {
  return {
    id: item.id,
    title: item.title,
    appliesWhen: item.appliesWhen,
    excludedWhen: item.excludedWhen,
    delivery: item.delivery,
  };
}
