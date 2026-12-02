import type { JsonObject } from '@aap/core';
import type { ObservabilityWatchdog } from '@aap/sdk';
import type { Pool } from 'pg';
import type { PgApprovals } from '../../postgres/approvals.ts';
import type { PgSharedContext } from '../../postgres/context.ts';
import type { PgRerun } from '../../postgres/rerun.ts';
import type { PgTasks, Workflow } from '../../postgres/tasks.ts';
import type { PgTraceTree } from '../../postgres/trace-tree.ts';
import type { PgWorkerRegistry } from '../../postgres/workers.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：装配契约从 2,511 行的 `src/server/http.ts` 里拆出来的**唯一一份**定义。
//
// 拆分只做「代码搬家」，不改任何对外形状：`src/server/http.ts` 原样再导出这里的
// 每个类型，既有导入点（测试、`src/server/main.ts`、`scripts/rsi-eval.mjs`）零改动。
// 单独成文件是刻意的——路由模块要按域引用这些类型，若它们仍留在 `http.ts` 里，
// `http.ts → routes/*` 的注册调用与 `routes/* → http.ts` 的类型引用会形成环。
// 本文件只有 `import type`，编译后被完全擦除，因此不存在运行期环。
// ---------------------------------------------------------------------------

/** 派单边界可选的输入改写器（例如 ACP 母片引用冻结）。 */
export type WorkflowPrepare = (input: JsonObject, previous?: JsonObject) => JsonObject;

/**
 * 注册进 HTTP 边界的**一份**工作流接线（派单、重规划与发现列表共用）。
 *
 * 与 `src/orchestration/workflow-registry.ts` 的 `RegisteredWorkflow` 不同，这里
 * 刻意不含 `key` / 两个能力位：它们是调用方（装配方与插件加载器）不该操心的字段，
 * 由 `createApi` 按 `BUILTIN_WORKFLOW_CAPABILITIES` 统一补全。
 */
export interface RegisteredWorkflow {
  readonly title: string;
  readonly inputSchema: object;
  readonly flow: Workflow;
  readonly accepts: (input: unknown) => boolean;
  readonly prepare?: WorkflowPrepare;
}

export interface CreateApiOptions {
  port: number;
  artifactDir: string;
  /** 可选静态目录：仅当目录存在且包含 `index.html` 时挂载静态资源，默认走纯 API / CLI-First 模式。 */
  uiDir?: string;
  workflows?: readonly RegisteredWorkflow[];
  /**
   * 是否装配历史内置工作流（`local.jsonl-summary.v1`、`agent.lead-orchestrate.v1` 等）。
   * 生产入口（`src/server/main.ts`）显式设为 `false`，仅暴露共享目录与本机目录加载的工作流；
   * 省略时默认 `true` 以保持既有隔离单元测试兼容。
   */
  readonly includeBuiltinWorkflows?: boolean;
  contexts?: PgSharedContext;
  approvals?: PgApprovals;
  rerun?: PgRerun;
  traceTree?: PgTraceTree;
  /**
   * Worker 池注册表（M4 ①）。未注入时 `/api/v1/workers*` 整组返回 503：这些端点
   * 的每一条都依赖真实的 `worker_heartbeats` 行，凭空返回空列表会让运维以为
   * 集群里确实一个 Worker 都没有。
   */
  workers?: PgWorkerRegistry;
  /**
   * 是否对外暴露受控编码 / 只读评审工作流。默认关闭：没有配置 git 基线与 T3 执行的
   * 隔离环境不应接单，因此派单入口与发现列表都不出现这两条工作流。
   */
  enableCodeWorkflows?: boolean;
  enableCodeDelivery?: boolean;
  /**
   * 是否对外暴露 `local.llm-brief.v1`。默认关闭：Worker 只有
   * `AAP_LLM_BRIEF_ENABLED=1` 时才挂载 `local.llm-brief.*` 能力，未挂载就注册
   * 工作流只会让派单成功、任务永远 queued。理由与 `enableCodeWorkflows` 相同。
   */
  readonly enableLlmBrief?: boolean;
  /**
   * 只读连接池遥测的来源（M6 Phase 0）。传进程内的 `pg.Pool` 后，
   * `GET /api/v1/observability` 追加 `databasePool`：三个计数直接取自该池的实时
   * getter，实例上限来自一次带缓存的只读 `SHOW max_connections`。
   *
   * 未注入时该字段整体省略：既有消费方与既有测试对响应形状零感知，向后兼容。
   */
  observabilityPool?: Pool;
  /** 可选控制面 7×24 巡检器只读快照回调（未注入时 `/observability` 省略 `watchdog` 字段）。 */
  watchdogSnapshot?: () => ObservabilityWatchdog | undefined;
  /**
   * 独立 UIG 活动指针文件的路径（M6 Phase 0）。缺省按 `defaultUigActiveFile()` 解析：
   * `AAP_UIG_ACTIVE_FILE` → 发行模式下的可写宿主根 → 当前工作目录。
   * 预览实例与隔离测试**必须**显式给出，否则读到的是宿主上生产通道的指针。
   */
  uigActiveFile?: string;
  /**
   * 工作流目录加载健康状态（Round 3 P0-3）：
   * 仅在生产 API 装配加载目录后传入；当配置了工作流目录但全部工作流均因损坏/不兼容被拒载导致
   * 零可用工作流时，`GET /api/v1/health` 返回 503 `{ ok: false, reason }` 阻止就绪探针误放行。
   * 省略时（例如隔离 HTTP 单测未加载工作流目录）保持原有 200 ok 行为。
   */
  workflowCatalogHealth?: {
    readonly ok: boolean;
    readonly reason?: string;
    readonly loadedCount: number;
    readonly skippedInvalidCount: number;
  };
  /**
   * 高危运维写接口的独立凭据（M7 Wave 2A / RSI P0-5）。
   *
   * 缺省读 `AAP_OPS_TOKEN`（去首尾空白后非空才生效）。未配置时保持既有
   * 「本机同源浏览器或 `x-aap-client: sdk`」语义，既有调用方与回归零改动；
   * 一旦配置，CLI / SDK 路径（无 `Origin` 头）访问高危写路由**必须**额外携带
   * `x-aap-ops-token`，否则 403。本机工作台同源浏览器请求不受影响。
   */
  opsToken?: string;
}
