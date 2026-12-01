import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { canonicalJson, type JsonObject, type StepSpec } from '@aap/core';
import { deliveryStageSchema, type StageReceipt } from './protocol.ts';
import { verifyCheck } from './code-checks.ts';
import { deliveryInstructions } from './instructions.ts';

export const COMPOSED_CAPABILITY = 'agent.delivery.composed:';
export const SNAPSHOT_KEY = '__aap_workflow_snapshot';
export const QUICK_FIX = 'agent.code-quick-fix.v1';

const key = Type.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' });
const label = Type.String({ minLength: 1, maxLength: 500 });
const prompt = Type.String({ minLength: 1, maxLength: 8000 });
const list = Type.Array(key, { maxItems: 32, uniqueItems: true });
const ref = Type.Object({ key, revision: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
const capability = Type.Union([Type.Literal('write_commit'), Type.Literal('inspect'), Type.Literal('single_agent')]);
const capabilities = Type.Array(capability, { minItems: 1, uniqueItems: true });
const endpointSchema = Type.Object({ home: label, executable: label, cli: label }, { additionalProperties: false });
const t3OptionValue = Type.Union([
  Type.String({ minLength: 1, maxLength: 120 }),
  Type.Boolean(),
]);
const quotaTier = Type.Union([
  Type.Literal('unlimited'),
  Type.Literal('moderate'),
  Type.Literal('scarce'),
]);
const upstreamProjectionSchema = Type.Union([
  Type.Literal('full'),
  Type.Literal('contract_only'),
  Type.Literal('blind_diff'),
]);
const pathGuardSchema = Type.Union([
  Type.Literal('tests_only'),
  Type.Literal('source_only'),
]);
const t3 = Type.Object({
  ...ref.properties,
  instance: key,
  endpoint: Type.Optional(endpointSchema),
  model: label,
  effort: Type.Optional(key),
  fast: Type.Optional(Type.Boolean()),
  quotaTier: Type.Optional(quotaTier),
  maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 1024 })),
  options: Type.Optional(Type.Record(key, t3OptionValue)),
  capabilities,
  basePrompt: Type.Optional(prompt),
  singleAgentPolicy: Type.Optional(Type.Literal('claude-workspace-deny')),
}, { additionalProperties: false });
const protocol = Type.Union([Type.Literal(1), Type.Literal(2)]);
const provider = Type.Object({
  ...ref.properties,
  stage: deliveryStageSchema,
  protocol,
  rolePrompt: prompt,
  verifyChecks: Type.Optional(Type.Array(verifyCheck, { maxItems: 4, uniqueItems: true })),
  requires: capabilities,
  defaultT3: ref,
  backupT3: Type.Optional(Type.Array(ref, { maxItems: 8 })),
  /** 物理上下文投影模式：full（默认全量）、contract_only（仅契约与情报）、blind_diff（剥离开发自证辩解）。 */
  upstreamProjection: Type.Optional(upstreamProjectionSchema),
  /** 写目录硬分权：tests_only（仅允许测试文件）或 source_only（禁止改写测试文件）。 */
  pathGuard: Type.Optional(pathGuardSchema),
  /** 无证据不得否决：评审协议 2 启用后，P0 必须附带 evidence 或 contractRef。 */
  requireP0Evidence: Type.Optional(Type.Boolean()),
  /** 是否需要宿主在执行期动态分配独占运行槽位（端口、测试库 Schema、独立 Chrome Profile）。 */
  needsRuntimeSlot: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const branch = Type.Object({ to: key, when: Type.Optional(key) }, { additionalProperties: false });
const node = Type.Object({
  key, stage: deliveryStageSchema, protocol,
  provider: ref, t3: Type.Optional(ref), backupT3: Type.Optional(Type.Array(ref, { maxItems: 8 })), needs: list,
  minRequiredNeeds: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  branches: Type.Optional(Type.Array(branch, { minItems: 2, maxItems: 32 })),
  reworkTo: Type.Optional(key),
  strategyPrompt: Type.Optional(prompt),
  upstreamProjection: Type.Optional(upstreamProjectionSchema),
  pathGuard: Type.Optional(pathGuardSchema),
  requireP0Evidence: Type.Optional(Type.Boolean()),
  needsRuntimeSlot: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const workflow = Type.Object({
  ...ref.properties,
  title: label, appliesWhen: label, excludedWhen: label, delivery: label,
  deliveryStep: key,
  nodes: Type.Array(node, { minItems: 1, maxItems: 32 }),
}, { additionalProperties: false });
const catalog = Type.Object({
  workflows: Type.Array(workflow, { minItems: 1, maxItems: 32 }),
  providers: Type.Array(provider, { minItems: 1, maxItems: 64 }),
  t3Providers: Type.Array(t3, { minItems: 1, maxItems: 64 }),
}, { additionalProperties: false });

export { t3 as t3ProviderSchema, provider as stageProviderSchema };
export type QuotaTier = Static<typeof quotaTier>;
export type UpstreamProjection = Static<typeof upstreamProjectionSchema>;
export type PathGuard = Static<typeof pathGuardSchema>;
export type T3Provider = Static<typeof t3>;
export type T3Endpoint = Static<typeof endpointSchema>;
type NodeDefinition = Static<typeof node>;
export type BoundNode = Omit<NodeDefinition, 'provider' | 't3' | 'backupT3'> & {
  provider: Static<typeof provider>;
  t3: T3Provider;
  backupT3?: readonly T3Provider[];
  instructions?: readonly string[];
};
export type WorkflowSnapshot = Omit<Static<typeof workflow>, 'nodes'> & { id: string; nodes: BoundNode[] };

export function deliveryDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * 按 T3 Provider 特性解析最终下发给 `t3 thread start` 的 `--option` 键值表：
 * - Codex / GPT 系列使用 `reasoningEffort`，Claude Code 系列使用 `effort`；
 * - GPT 模型默认开启 fast（`serviceTier=priority`），显式 `fast: false` 时切回 `default`；
 * - 非 GPT 模型默认不开启 fast；
 * - 可通过任务级 `overrideEffort` 在不改配置的前提下灵活覆盖当次思考强度。
 */
export function resolveT3ThreadOptions(
  definition: Pick<T3Provider, 'instance' | 'model' | 'effort' | 'fast' | 'options'>,
  overrideEffort?: string,
): Readonly<Record<string, string | boolean>> {
  const isGpt = /^gpt-/i.test(definition.model);
  const usesReasoningEffort = isGpt
    || definition.instance === 'codex'
    || definition.instance.startsWith('codex-');
  const resolved: Record<string, string | boolean> = { ...(definition.options ?? {}) };

  const normalizedOverride = overrideEffort?.trim() || undefined;
  const effectiveEffort = normalizedOverride
    ?? (typeof resolved.reasoningEffort === 'string' ? resolved.reasoningEffort : undefined)
    ?? (typeof resolved.effort === 'string' ? resolved.effort : undefined)
    ?? definition.effort?.trim()
    ?? undefined;

  if (effectiveEffort) {
    if (usesReasoningEffort) {
      resolved.reasoningEffort = effectiveEffort;
      delete resolved.effort;
    } else {
      resolved.effort = effectiveEffort;
    }
  }

  if (isGpt) {
    if (resolved.serviceTier === undefined) {
      resolved.serviceTier = definition.fast === false ? 'default' : 'priority';
    }
  }

  const ordered: Record<string, string | boolean> = {};
  for (const k of Object.keys(resolved).sort()) {
    ordered[k] = resolved[k]!;
  }
  return ordered;
}

function refKey(entry: Static<typeof ref>) {
  return entry.key + '@' + entry.revision;
}

function indexByRevision<T extends Static<typeof ref>>(items: T[]) {
  const indexed = new Map(items.map(item => [refKey(item), item]));
  if (indexed.size !== items.length) throw new Error('定义 ID 与版本重复。');
  return indexed;
}

export function compileDeliveryCatalog(raw: unknown, endpoint?: T3Endpoint): WorkflowSnapshot[] {
  if (!Check(catalog, raw)) throw new Error('工作流目录结构无效。');
  const input = structuredClone(raw);
  const providers = indexByRevision(input.providers);
  const t3Providers = indexByRevision(input.t3Providers.map(provider =>
    endpoint && !provider.endpoint ? { ...provider, endpoint } : provider));
  if (new Set(input.workflows.map(item => item.key)).size !== input.workflows.length) {
    throw new Error('同一工作流 ID 只能发布一份当前版本。');
  }
  for (const t3 of input.t3Providers) {
    if (t3.capabilities.includes('single_agent') !== Boolean(t3.singleAgentPolicy)) {
      throw new Error('T3 单 Agent 能力需要明确的执行策略。');
    }
  }
  for (const provider of input.providers) {
    if (!t3Providers.has(refKey(provider.defaultT3))) throw new Error('找不到阶段 Provider 的默认 T3 版本。');
    for (const backupRef of provider.backupT3 ?? []) {
      if (!t3Providers.has(refKey(backupRef))) throw new Error('找不到阶段 Provider 的备用 T3 版本。');
    }
  }
  return input.workflows.map(({ nodes, ...definition }) => {
    const seen = new Map<string, BoundNode>();
    if (nodes.filter(item => item.needs.length === 0).length !== 1 || nodes.at(-1)?.key !== definition.deliveryStep) {
      throw new Error('DAG 必须有唯一入口，交付节点必须位于末尾。');
    }
    if (!['quick', 'accept'].includes(nodes.at(-1)!.stage)) throw new Error('交付节点必须有逐条验收协议。');
    if (nodes.some(item => item.stage === 'quick') && nodes.length !== 1) throw new Error('快速修复使用单节点闭环。');
    for (const item of nodes) {
      if (seen.has(item.key) || item.needs.some(key => !seen.has(key))) {
        throw new Error('DAG 有重复节点、循环或未声明的依赖。');
      }
      if (item.minRequiredNeeds !== undefined && item.minRequiredNeeds > item.needs.length) {
        throw new Error(`节点 ${item.key} 的 minRequiredNeeds(${item.minRequiredNeeds}) 不能大于其依赖数(${item.needs.length})。`);
      }
      if (item.reworkTo && item.reworkTo !== item.key && !seen.has(item.reworkTo)) {
        throw new Error('返工目标必须是当前节点或其上游。');
      }
      const role = providers.get(refKey(item.provider));
      const target = t3Providers.get(refKey(item.t3 ?? role?.defaultT3 ?? item.provider));
      if (!role || role.stage !== item.stage || role.protocol !== item.protocol || !target) {
        throw new Error('节点阶段类型、协议版本或 Provider 引用不匹配。');
      }
      if (item.protocol === 2 && item.stage !== 'review') throw new Error('评审协议 2 只适用于只读评审阶段。');
      if (role.verifyChecks?.length && item.stage !== 'quick' && item.stage !== 'develop' && item.stage !== 'synthesize' && item.stage !== 'redteam') {
        throw new Error('宿主编码检查只适用于编码、红队测试、融合或快速修复阶段。');
      }
      const required = item.stage === 'quick' ? ['write_commit', 'single_agent'] as const
        : (item.stage === 'develop' || item.stage === 'synthesize' || item.stage === 'redteam') ? ['write_commit'] as const : ['inspect'] as const;
      const neededCaps = [...role.requires, ...required];
      if (neededCaps.some(need => !target.capabilities.includes(need))) {
        throw new Error('T3 Provider 缺少阶段所需能力。');
      }
      const backupRefs = item.backupT3 ?? role.backupT3 ?? [];
      const seenT3Keys = new Set([refKey(item.t3 ?? role.defaultT3)]);
      const boundBackups: T3Provider[] = [];
      for (const backupRef of backupRefs) {
        const backupKey = refKey(backupRef);
        if (seenT3Keys.has(backupKey)) continue;
        const backupTarget = t3Providers.get(backupKey);
        if (!backupTarget) throw new Error('找不到节点指定的备用 T3 版本。');
        if (neededCaps.some(need => !backupTarget.capabilities.includes(need))) {
          throw new Error('备用 T3 Provider 缺少阶段所需能力。');
        }
        seenT3Keys.add(backupKey);
        boundBackups.push(backupTarget);
      }
      if (item.branches && item.branches.length > 3) throw new Error('单个决策节点最多 3 个直接业务分支，请先做拆分评审。');
      if (item.branches) {
        const destinations = new Set(item.branches.map(edge => edge.to));
        const conditions = new Set(item.branches.map(edge => edge.when));
        if (destinations.size !== item.branches.length || conditions.size !== item.branches.length
          || item.branches.some(edge => {
            const next = nodes.find(entry => entry.key === edge.to);
            return !next || next.needs.length !== 1 || next.needs[0] !== item.key;
          })) throw new Error('分支条件必须互斥，分支入口只能直接依赖其决策节点。');
      }
      const { backupT3: _rawBackup, ...nodeRest } = item;
      seen.set(item.key, {
        ...nodeRest,
        provider: role,
        t3: target,
        ...(boundBackups.length > 0 ? { backupT3: boundBackups } : {}),
      });
    }

    const bound = [...seen.values()];
    for (const item of bound) {
      if (item.reworkTo === item.key) {
        throw new Error('任何节点都禁止将 reworkTo 指向自身，防止原地自循环。');
      }
      if ((item.stage === 'review' || item.stage === 'accept') && !item.reworkTo) {
        throw new Error('只读评审或验收节点必须指定上游返工目标 reworkTo，禁止原地返工。');
      }
      if (item.reworkTo && !descendants(bound, item.reworkTo).has(item.key)) {
        throw new Error('返工目标必须是当前节点的严格上游。');
      }
      if (item.key !== definition.deliveryStep && !descendants(bound, item.key).has(definition.deliveryStep)) {
        throw new Error('每个 DAG 节点都必须能到达交付节点。');
      }
    }
    const snapshot = { ...definition, nodes: bound.map(node => ({ ...node, instructions: deliveryInstructions(node.stage, node) })) };
    return { ...snapshot, id: deliveryDigest(snapshot) };
  });
}

export function ancestors(nodes: readonly BoundNode[], key: string) {
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const result = new Set<string>();
  const stack = [...(byKey.get(key)?.needs ?? [])];
  while (stack.length) {
    const parent = stack.pop()!;
    if (parent === key || result.has(parent)) continue;
    result.add(parent);
    for (const grand of byKey.get(parent)?.needs ?? []) stack.push(grand);
  }
  return result;
}

export function descendants(nodes: readonly BoundNode[], key: string) {
  const result = new Set([key]);
  for (const node of nodes) if (node.needs.some(parent => result.has(parent))) result.add(node.key);
  return result;
}

export function snapshotWorkflow(snapshot: WorkflowSnapshot): { key: string; steps: StepSpec[]; deliveryStep: string; snapshot: WorkflowSnapshot } {
  return { key: snapshot.key, deliveryStep: snapshot.deliveryStep, snapshot,
    steps: snapshot.nodes.map(node => ({ key: node.key, needs: node.needs, capability: COMPOSED_CAPABILITY + node.stage })) };
}

export function pinnedSnapshot(planInput: JsonObject): WorkflowSnapshot | undefined {
  const saved = planInput[SNAPSHOT_KEY];
  if (!saved) return undefined;
  const { id, ...body } = saved as unknown as WorkflowSnapshot;
  if (deliveryDigest(body) !== id) throw new Error('已固定的工作流快照校验失败。');
  return saved as unknown as WorkflowSnapshot;
}

export function publicWorkflowInput(input: JsonObject) {
  const { [SNAPSHOT_KEY]: _snapshot, ...taskInput } = input;
  return taskInput;
}

export function branchTarget(node: BoundNode, path?: string): string | undefined {
  if (!path) return undefined;
  return node.branches?.find(edge => edge.when === path)?.to ?? node.branches?.find(edge => edge.when === undefined)?.to;
}

export function skippedNodes(snapshot: WorkflowSnapshot, receipts: ReadonlyMap<string, StageReceipt>) {
  const skipped = new Set<string>();
  const nodes = new Map(snapshot.nodes.map(node => [node.key, node]));
  for (const node of snapshot.nodes) {
    if (node.needs.length && node.needs.every(parent => {
      if (skipped.has(parent)) return true;
      const source = nodes.get(parent)!;
      const receipt = receipts.get(parent);
      return source.branches?.some(edge => edge.to === node.key)
        && receipt?.verdict === 'passed' && branchTarget(source, receipt.deliveryPath) !== node.key;
    })) skipped.add(node.key);
  }
  return [...skipped];
}

const TEST_PATH_SEGMENT = /(?:^|\/)(?:tests?|__tests__|e2e|specs?)(?:\/|$)/i;
const TEST_FILE_SUFFIX = /\.(?:test|spec)\.[A-Za-z0-9]+$/i;

/** 判断相对仓库路径是否属于测试文件（用于红队/开发写目录硬分权）。 */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return TEST_PATH_SEGMENT.test(normalized) || TEST_FILE_SUFFIX.test(normalized);
}

/**
 * 写目录硬分权校验：
 * - `tests_only`：所有改动文件必须位于测试目录或测试文件命名模式内（防红队改业务源码）；
 * - `source_only`：禁止改动任何测试文件（防开发私改红队验收测试作弊过关）。
 */
export function assertPathGuard(changedFiles: readonly string[], guard: PathGuard | undefined): void {
  if (!guard) return;
  if (guard === 'tests_only') {
    const violations = changedFiles.filter(f => !isTestFilePath(f));
    if (violations.length > 0) {
      throw new Error(`写目录硬分权拦截（tests_only）：测试/红队阶段严禁修改非测试文件：${violations.slice(0, 8).join('、')}`);
    }
    return;
  }
  if (guard === 'source_only') {
    const violations = changedFiles.filter(f => isTestFilePath(f));
    if (violations.length > 0) {
      throw new Error(`写目录硬分权拦截（source_only）：业务实现阶段严禁修改红队/测试文件：${violations.slice(0, 8).join('、')}`);
    }
  }
}

const IMPL_STAGES = new Set<string>(['develop', 'synthesize', 'quick']);
const CONTRACT_STAGES = new Set<string>(['scout', 'design']);

/**
 * 物理上下文隔离投影（真分权核心原语）：
 * - `full`（默认）：原样透传全部上游回执；
 * - `contract_only`：仅保留 `scout` / `design` 契约与侦察情报，物理屏蔽一切实现与评审上下文；
 * - `blind_diff`：面向独立司法盲审，保留契约与红队规格，但物理剥离 `develop` / `synthesize` / `quick`
 *   节点的 `summary` / `evidence` 等自证辩解字段，仅留结构锚点（`stage` / `verdict` / `candidateSha`）。
 */
export function projectUpstreams(
  upstreams: Readonly<Record<string, StageReceipt>>,
  projection: UpstreamProjection | undefined,
): Record<string, Record<string, unknown>> {
  if (!projection || projection === 'full') {
    return upstreams as unknown as Record<string, Record<string, unknown>>;
  }
  const projected: Record<string, Record<string, unknown>> = {};
  for (const [nodeKey, receipt] of Object.entries(upstreams)) {
    if (!receipt || typeof receipt !== 'object') continue;
    if (projection === 'contract_only') {
      if (CONTRACT_STAGES.has(receipt.stage)) {
        projected[nodeKey] = receipt as unknown as Record<string, unknown>;
      }
      continue;
    }
    if (projection === 'blind_diff') {
      if (IMPL_STAGES.has(receipt.stage)) {
        projected[nodeKey] = {
          taskId: receipt.taskId,
          stage: receipt.stage,
          attemptId: receipt.attemptId,
          inputDigest: receipt.inputDigest,
          verdict: receipt.verdict,
          ...(receipt.candidateSha ? { candidateSha: receipt.candidateSha } : {}),
          ...(receipt.synthesisMode ? { synthesisMode: receipt.synthesisMode } : {}),
          blindedByHost: true,
        };
      } else {
        projected[nodeKey] = receipt as unknown as Record<string, unknown>;
      }
    }
  }
  return projected;
}
