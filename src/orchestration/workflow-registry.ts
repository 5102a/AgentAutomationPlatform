import type { JsonObject } from '@aap/core';
import type { Pool } from 'pg';
import { PgRerun } from '../postgres/rerun.ts';
import type { PgTasks, Workflow } from '../postgres/tasks.ts';

/**
 * 单一权威的 `WorkflowRegistry`（M7 Wave 1A）。
 *
 * 背景：「有哪些工作流、各自能不能重跑 / 能不能当子任务」此前被写了三遍——
 * `src/server/http.ts` 的 `RegisteredWorkflow` 数组、`src/postgres/rerun.ts` 的
 * `workflowFor(key)` 开关、`src/orchestration/lead.ts` 的子任务白名单。三处各自
 * 维护，新增一个工作流要改三遍；漏改时表现为「能派单但不能重跑」「能重跑但不是
 * 子任务」这类半接线状态。为了在 `rerun.ts` 里还原工作流，`src/postgres` 还必须
 * 反向 import `src/orchestration`，把分层方向倒了回来。
 *
 * 本模块是这三处的**唯一真相源**：
 * - `RegisteredWorkflow` 描述一份工作流的全部接线字段（标题、输入 Schema、步骤
 *   定义、严格校验器、两个能力位）；
 * - 能力位（`supportsRerun` / `subtaskEligible`）由 `BUILTIN_WORKFLOW_CAPABILITIES`
 *   统一声明，调用方不再各自写死；
 * - `resolveForRerun` / `resolveForSubtask` 是存储层与编排层唯一该问的两个问题。
 *
 * 分层约束：本模块**不 import** `src/local/*` 或其它编排模块，因此不会与
 * `src/orchestration/lead.ts` 形成模块环。内置工作流的重跑工厂由各领域模块在加载
 * 时自注册到存储层（`PgRerun.registerRerunWorkflow`），本模块只做能力位与查询。
 */

/** HTTP 派单边界需要的可选输入改写器（例如 ACP 母片引用冻结）。 */
export type WorkflowPrepare = (input: JsonObject, previous?: JsonObject) => JsonObject;

export interface RegisteredWorkflow {
  /** 与 `flow.key` 相同的持久化工作流键。 */
  readonly key: string;
  readonly title: string;
  readonly inputSchema: object;
  readonly flow: Workflow;
  readonly accepts: (input: unknown) => boolean;
  /** 是否支持「上游重交后自动精准重跑」（`PgRerun.recomputeDownstream`）。 */
  readonly supportsRerun: boolean;
  /** 是否可作为 `agent.lead-orchestrate.v1` 的子任务工作流。 */
  readonly subtaskEligible: boolean;
  /** 派单边界可选的输入改写器（`prepare`），重跑不使用它。 */
  readonly prepare?: WorkflowPrepare;
}

export interface WorkflowRegistry {
  readonly size: number;
  /** 按持久化键取完整条目；未注册返回 `null`（绝不回退到任意默认工作流）。 */
  get(key: string): RegisteredWorkflow | null;
  /** 全部条目，按注册顺序。 */
  list(): readonly RegisteredWorkflow[];
  /** 重跑用：仅返回 `supportsRerun` 为真的工作流定义，其余返回 `null`。 */
  resolveForRerun(key: string): Workflow | null;
  /** 子任务用：仅返回 `subtaskEligible` 为真的工作流定义，其余返回 `null`。 */
  resolveForSubtask(key: string): Workflow | null;
}

/**
 * 内置工作流的能力位。新增内置工作流必须同时在这里登记，否则
 * `builtinWorkflowEntry` 直接抛错——刻意的 fail-closed：宁可启动失败，也不要
 * 出现「注册了但不知道能不能重跑」的半接线状态。
 *
 * 这些布尔值必须与既有行为逐项一致（`rerun-locks` / `code-workflow` /
 * `self-hosting` 的既有用例就是它们的回归基线）：
 * - `mv.excerpt.v1`：依赖服务端冻结的母片引用，stage 2 之前不支持自动重跑；
 * - `local.*`：本地纯函数步骤，可重跑、可作子任务；
 * - `agent.lead-orchestrate.v1`：可重跑（重跑会重建整棵编排计划），但不能再嵌套
 *   成子任务（防止无限委派）；
 * - `agent.code-*.v1`：依赖真实工作树与提交，重跑语义未定义，只作为子任务存在。
 */
export const BUILTIN_WORKFLOW_CAPABILITIES = {
  'mv.excerpt.v1': { supportsRerun: false, subtaskEligible: false },
  'local.jsonl-summary.v1': { supportsRerun: true, subtaskEligible: true },
  'local.llm-brief.v1': { supportsRerun: true, subtaskEligible: true },
  'agent.lead-orchestrate.v1': { supportsRerun: true, subtaskEligible: false },
  'agent.code-delivery.v1': { supportsRerun: false, subtaskEligible: false },
  'agent.code-quick-fix.v1': { supportsRerun: false, subtaskEligible: false },
  'agent.code-worktree.v1': { supportsRerun: false, subtaskEligible: true },
  'agent.code-review.v1': { supportsRerun: false, subtaskEligible: true },
} as const satisfies Record<string, { supportsRerun: boolean; subtaskEligible: boolean }>;

export type BuiltinWorkflowKey = keyof typeof BUILTIN_WORKFLOW_CAPABILITIES;

export const RETIRED_WORKFLOWS = ['local.llm-tournament.v1'] as const;

interface WorkflowCapabilities {
  readonly supportsRerun: boolean;
  readonly subtaskEligible: boolean;
}

function capabilitiesOf(key: string): WorkflowCapabilities | null {
  return (BUILTIN_WORKFLOW_CAPABILITIES as Record<string, WorkflowCapabilities>)[key] ?? null;
}

/**
 * 按能力位筛出工作流键（排序后）。
 *
 * 「可重跑」与「可作子任务」两份清单此前各写一遍 `Object.entries(...).filter(...)`
 * ——同一份能力表被遍历两次、排序两次，新增能力位时还要记得两处都补。这里只留
 * 一条筛选路径：调用方给谓词，键集合与排序口径统一由本函数决定。
 */
function declaredKeysWhere(
  predicate: (capabilities: WorkflowCapabilities) => boolean,
): readonly string[] {
  return Object.entries(BUILTIN_WORKFLOW_CAPABILITIES)
    .filter(([, capabilities]) => predicate(capabilities))
    .map(([key]) => key)
    .sort();
}

/**
 * 按内置能力表补全一份工作流条目。
 *
 * 能力位来自 `BUILTIN_WORKFLOW_CAPABILITIES`，调用方只给出与领域相关的字段，
 * 因此「同一个工作流在两处被写成不同能力位」这种漂移不再可能发生。
 * 非内置键（插件工作流等）不能用本函数，必须显式写出两个能力位。
 */
export function builtinWorkflowEntry(definition: {
  readonly flow: Workflow;
  readonly title: string;
  readonly inputSchema: object;
  readonly accepts: (input: unknown) => boolean;
  readonly prepare?: WorkflowPrepare;
}): RegisteredWorkflow {
  const key = definition.flow.key;
  const capabilities = capabilitiesOf(key);
  if (!capabilities) throw new Error(`工作流 ${key} 未在 BUILTIN_WORKFLOW_CAPABILITIES 登记能力位。`);
  return { key, ...definition, ...capabilities };
}

/**
 * 组装注册表。重复键、键与 `flow.key` 不一致都直接抛错：注册表是唯一真相源，
 * 内部自相矛盾等于让下游随机拿到其中一份。
 */
export function createWorkflowRegistry(entries: readonly RegisteredWorkflow[]): WorkflowRegistry {
  const byKey = new Map<string, RegisteredWorkflow>();
  const ordered: RegisteredWorkflow[] = [];
  for (const entry of entries) {
    if (typeof entry.key !== 'string' || entry.key.trim() === '') {
      throw new Error('工作流注册缺少有效的 key。');
    }
    if (entry.flow.key !== entry.key) {
      throw new Error(`工作流 ${entry.key} 的 flow.key（${entry.flow.key}）与注册键不一致。`);
    }
    if (byKey.has(entry.key)) throw new Error(`工作流 ${entry.key} 重复注册。`);
    byKey.set(entry.key, entry);
    ordered.push(entry);
  }
  const frozen = Object.freeze(ordered);
  return {
    size: frozen.length,
    get: key => byKey.get(key) ?? null,
    list: () => frozen,
    resolveForRerun: key => {
      const entry = byKey.get(key);
      return entry && entry.supportsRerun ? entry.flow : null;
    },
    resolveForSubtask: key => {
      const entry = byKey.get(key);
      return entry && entry.subtaskEligible ? entry.flow : null;
    },
  };
}

/**
 * 用注册表装配 `PgRerun`：存储层只问注册表，不认识任何具体工作流。
 *
 * 这是显式装配入口，`supportsRerun === false` 的工作流因此拿不到重跑定义；
 * 调用方不必自己写 `resolveWorkflow`（写漏了能力位判断就会让不可重跑的工作流
 * 被误重跑）。
 */
export function createPgRerunWithRegistry(pool: Pool, tasks: PgTasks, registry: WorkflowRegistry): PgRerun {
  return new PgRerun(pool, tasks, {
    resolveWorkflow: key => registry.resolveForRerun(key),
  });
}

// ---------------------------------------------------------------------------
// 内置工作流的重跑工厂：领域 → 存储的自注册表
//
// `PgRerun(pool, tasks)` 的两参构造点分布在服务装配与既有测试里，它们不能（也不
// 该）为了解耦而全部改签名；而让 `src/postgres` 直接 import 领域工厂又会把分层倒
// 过来。因此方向定为**领域 → 存储**：各领域模块在加载时调用
// `PgRerun.registerRerunWorkflow` 登记工厂，存储层只在必要时查这张表。
//
// 「某工作流可重跑」与「它的模块被加载」等价：真实进程里装配方必须先导入模块才
// 能派单这类任务，所以库里存在某工作流的任务时它的工厂必然已登记。
// ---------------------------------------------------------------------------

/**
 * 当前已登记的内置工作流键（排序后）。
 *
 * 与 `BUILTIN_WORKFLOW_CAPABILITIES` 的一致性由
 * `tests/m7-workflow-registry.test.ts` 静态断言：凡是 `supportsRerun` 为真的键都
 * 必须有工厂，反之亦然。两处分开声明时这条测试就是防漂移的那道闸。
 */
export function registeredRerunWorkflowKeys(): readonly string[] {
  return PgRerun.registeredRerunWorkflowKeys();
}

/** 能力表里声明为可作编排子任务的工作流键（排序后）。 */
export function declaredSubtaskWorkflowKeys(): readonly string[] {
  return declaredKeysWhere(capabilities => capabilities.subtaskEligible);
}

/**
 * 校验一份子任务白名单与能力表完全一致（集合相等，不看顺序）。
 *
 * 部署期就抛错而不是等测试：白名单与能力位不一致时，被漏掉的工作流会在入参校验
 * 阶段「合法输入被判非法」，而多出来的那个会让编排层派发一个它不认识的子工作流。
 * 两种都是静默错行为，因此这里 fail-closed。
 *
 * `missing` / `extra` 两侧的文案都经过 `join('、')`：任何一侧为空时该片段整体消失，
 * 分隔符只在两侧都有内容时出现——因此三个分支（缺、多、两者都有）共用一条消息模板，
 * 不会拼出「：；多出」这类空片段。
 */
export function assertSubtaskWorkflowKeys(keys: readonly string[]): void {
  const actual = [...keys].sort();
  const declared = declaredSubtaskWorkflowKeys();
  const missing = declared.filter(key => !actual.includes(key));
  const extra = actual.filter(key => !declared.includes(key));
  if (missing.length === 0 && extra.length === 0) return;
  const parts = [
    missing.length > 0 ? `缺少 ${missing.join('、')}` : '',
    extra.length > 0 ? `多出 ${extra.join('、')}` : '',
  ].filter(part => part !== '');
  throw new Error(
    `编排子任务白名单与 BUILTIN_WORKFLOW_CAPABILITIES 的 subtaskEligible 不一致：`
    + `${parts.join('；')}。`,
  );
}

/** 能力表里声明为可自动重跑的工作流键（排序后）。 */
export function declaredRerunWorkflowKeys(): readonly string[] {
  return declaredKeysWhere(capabilities => capabilities.supportsRerun);
}
