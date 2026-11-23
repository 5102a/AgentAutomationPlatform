import type { JsonObject } from '@aap/core';
import type { Pool } from 'pg';
import type { PgApprovals } from '../../postgres/approvals.ts';
import type { PgAutoPolicy } from '../../postgres/auto-policy.ts';
import type { PgSharedContext } from '../../postgres/context.ts';
import type { PgDevTracks } from '../../postgres/dev-tracks.ts';
import type { PgRerun } from '../../postgres/rerun.ts';
import type { PgTasks, Workflow } from '../../postgres/tasks.ts';
import type { PgTraceTree } from '../../postgres/trace-tree.ts';
import type { PgWorkerRegistry } from '../../postgres/workers.ts';
import type { DomainPluginRegistry } from '../../plugins/registry.ts';
import type {
  IntegrationBatchResult, IntegrationBatchStore, IntegrationTrackInput,
} from '../../orchestration/integration.ts';
import type { RunningPreview } from '../../orchestration/track-preview.ts';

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

/**
 * 隔离预览引擎的结构化接口（M5 ②）。`TrackPreviewManager` 直接满足它。
 *
 * 只声明 HTTP 层真正用到的四个方法：起、停、列、停全部。收窄到这四个是刻意的——
 * 测试可以注入一个受控实现来验证「启停回写仓储」的完整链路，而不必真的拉起
 * `api + worker` 子进程；生产装配仍然传真实的管理器实例。
 */
export interface PreviewEngine {
  startPreview(options: {
    readonly trackId: string;
    readonly worktreePath?: string;
    readonly serverEntry?: string;
    readonly databaseUrl?: string;
    readonly dropSchemaOnStop?: boolean;
  }): Promise<RunningPreview>;
  stopPreview(trackId: string): Promise<{
    readonly trackId: string;
    readonly port: number;
    readonly schema: string;
    readonly schemaDropped: boolean;
    readonly artifactRemoved: boolean;
    readonly portReleased: boolean;
    readonly killed: boolean;
    readonly killFailed: readonly number[];
    readonly errors: readonly string[];
  }>;
  listRunningPreviews(): RunningPreview[];
  stopAll(): Promise<ReadonlyArray<{
    readonly trackId: string;
    readonly errors: readonly string[];
    readonly [key: string]: unknown;
  }>>;
}

/** 集成执行入口的最小结构接口：`runIntegrationBatch` 直接满足它，测试可注入受控实现。 */
export interface IntegrationRunner {
  (input: {
    readonly repoRoot: string;
    readonly installRoot?: string;
    readonly regressionDatabaseUrl?: string;
    readonly store: IntegrationBatchStore;
    readonly locks: { withResource<T>(
      resourceKey: string, owner: { taskId: string; version: number }, leaseMs: number, fn: () => Promise<T>,
    ): Promise<T> };
    readonly batch: {
      readonly batchId: string;
      readonly batchKey: string;
      readonly baseSha: string;
      readonly tracks: readonly IntegrationTrackInput[];
    };
    readonly signal: AbortSignal;
  }): Promise<IntegrationBatchResult>;
}

export interface CreateApiOptions {
  port: number;
  artifactDir: string;
  uiDir: string;
  workflows?: readonly RegisteredWorkflow[];
  contexts?: PgSharedContext;
  approvals?: PgApprovals;
  rerun?: PgRerun;
  traceTree?: PgTraceTree;
  autoPolicy?: PgAutoPolicy;
  /**
   * Worker 池注册表（M4 ①）。未注入时 `/api/v1/workers*` 整组返回 503：这些端点
   * 的每一条都依赖真实的 `worker_heartbeats` 行，凭空返回空列表会让运维以为
   * 集群里确实一个 Worker 都没有。
   */
  workers?: PgWorkerRegistry;
  /**
   * 启动期加载的领域插件目录（M4 ③）。只读投影，未注入时 `/api/v1/plugins` 返回 503。
   * 空目录是合法状态（`{ plugins: [], rejected: [] }`），与「未装配」区分开。
   */
  plugins?: DomainPluginRegistry;
  /**
   * 多轨优化器只读投影用的连接池（M4 ④）。单独给出而不复用 `tasks.pool`，是因为
   * 只读投影要在**自己的**连接上开 `REPEATABLE READ READ ONLY` 事务，不能借用
   * 写路径的连接语义。未注入时 `/api/v1/rsi/optimizer/*` 返回 503。
   */
  optimizerPool?: Pool;
  /**
   * 是否对外暴露受控编码 / 只读评审工作流。默认关闭：没有配置 git 基线与 T3 执行的
   * 隔离环境不应接单，因此派单入口与发现列表都不出现这两条工作流。
   */
  enableCodeWorkflows?: boolean;
  /**
   * 开发版本仓储（M5 ②）。`/api/v1/dev-tracks*` 的全部端点都依赖真实的
   * `dev_tracks` 行，未注入时整组 503——空列表会让运维以为「确实没有开发版本」。
   */
  devTracks?: PgDevTracks;
  /**
   * 隔离预览引擎（M5 ②）。未注入时启停两条路由 503；**列表与创建仍然可用**
   * （预览只是轨道的一个附属事实，没有引擎不代表没有开发版本）。
   * `TrackPreviewManager` 结构性满足本接口，装配侧直接传实例即可。
   */
  previewManager?: PreviewEngine;
  /**
   * 集成执行入口（M5 ③）。签名直接复用引擎导出的 `runIntegrationBatch`。
   *
   * 未注入时 `POST /api/v1/integrations` 只做准入校验并按失败即拒的原则**不建批次**
   * （返回 503 并说明「本机没有集成执行器」）：建一个永远不会被执行的 `pending` 批次
   * 会让运维在 `integration_batches` 里看到一条假在途记录，比直接拒绝更难排查。
   */
  integrationRunner?: IntegrationRunner;
  /** 集成工作树的仓库根；缺省读 `AAP_CODE_REPO_ROOT`，再缺省 cwd。 */
  integrationRepoRoot?: string;
  /** 冻结安装根（门禁命令的执行体来源）；缺省由引擎取仓库根。 */
  integrationInstallRoot?: string;
  /** 隔离回归库连接串；缺省读 `AAP_M5_REGRESSION_DATABASE_URL`，缺失即引擎 fail-closed。 */
  integrationDatabaseUrl?: string;
  /**
   * 集成路由的 handler 超时（毫秒）。设计稿要求取 `REGRESSION_TIMEOUT_MS + 120s`，
   * 不是 Fastify 默认值——否则每次门禁都会被框架先掐断，看起来像「集成总是超时」。
   */
  integrationHandlerTimeoutMs?: number;
  /**
   * 只读连接池遥测的来源（M6 Phase 0）。传进程内的 `pg.Pool` 后，
   * `GET /api/v1/observability` 追加 `databasePool`：三个计数直接取自该池的实时
   * getter，实例上限来自一次带缓存的只读 `SHOW max_connections`。
   *
   * 未注入时该字段整体省略：既有消费方与既有测试对响应形状零感知，向后兼容。
   */
  observabilityPool?: Pool;
  /**
   * 独立 UIG 活动指针文件的路径（M6 Phase 0）。缺省按 `defaultUigActiveFile()` 解析：
   * `AAP_UIG_ACTIVE_FILE` → 发行模式下的可写宿主根 → 当前工作目录。
   * 预览实例与隔离测试**必须**显式给出，否则读到的是宿主上生产通道的指针。
   */
  uigActiveFile?: string;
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
