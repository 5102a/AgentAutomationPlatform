import type {
  ApprovalDecisionRequest, ApprovalView, AutoPolicyAuditQuery, AutoReleaseAuditList,
  AutoReleaseEvaluationView, AutoReleaseFreezeState, AutoReleasePolicyList, AutoReleasePolicyView,
  CreateDevTrackInput, CreateIntegrationInput, CreateTask, DecisionInboxView, DevTrackListQuery,
  DevTrackListView, DevTrackPreviewStopView, DevTrackPreviewView, DevTrackView,
  DomainPluginCatalogView, Improvement, IntegrationBatchListQuery, IntegrationBatchListView,
  JsonObject, Observability,
  OptimizerProposalAuditView, OptimizerTracksView, ReapWorkersResult,
  ReleaseInfo, ReplanTask, RerunOutcomeView, RerunPlanView, RoadmapSnapshot, RoutingDecisionView,
  SharedContextView, StartDevTrackPreviewOptions, StopDevTrackPreviewOptions,
  TaskDecision, TaskDetail, TaskStatus, TaskSummary, TaskTreeView, TraceTreeOptions,
  TraceTreeSnapshotView, TriggerIntegrationResponseView, UpsertAutoReleasePolicy, Workbench,
  WorkerHeartbeatView, WorkerListView,
  WorkflowInfo, WriteSharedContextRequest,
} from './types.ts';

export type * from './types.ts';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function createClient(options: { baseUrl?: string; fetch?: typeof fetch } = {}) {
  const origin = (options.baseUrl ?? '').replace(/\/+$/, '');
  const root = origin + '/api/v1';
  const http = options.fetch ?? globalThis.fetch;
  const taskPath = (id: string) => `/tasks/${encodeURIComponent(id)}`;
  const approvalPath = (id: string) => `/approvals/${encodeURIComponent(id)}`;

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const reply = await http(root + path, init);
    if (!reply.ok) {
      const body: unknown = await reply.json().catch(() => null);
      const message = body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
        ? body.message : `API 请求失败（HTTP ${reply.status}）`;
      throw new ApiError(reply.status, message);
    }
    return reply.json() as Promise<T>;
  }

  function post<T>(path: string, body: unknown, idempotencyKey?: string) {
    return request<T>(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json', 'x-aap-client': 'sdk',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
    });
  }

  // PUT 与 POST 同为写入口：同样带 x-aap-client，服务端对本机 SDK 之外一律拒绝。
  function put<T>(path: string, body: unknown, signal?: AbortSignal) {
    return request<T>(path, {
      method: 'PUT', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      ...(signal ? { signal } : {}),
    });
  }

  return {
    listWorkflows: (signal?: AbortSignal) => request<WorkflowInfo[]>('/workflows', { signal }),
    listTasks: (signal?: AbortSignal) => request<TaskSummary[]>('/tasks', { signal }),
    getWorkbench: (signal?: AbortSignal) => request<Workbench>('/workbench', { signal }),
    // Read-only programmatic views over the existing roadmap and Trace state.
    listImprovements: (signal?: AbortSignal) => request<Improvement[]>('/aap/improvements', { signal }),
    getRoadmap: (signal?: AbortSignal) => request<RoadmapSnapshot>('/aap/roadmap', { signal }),
    getObservability: (signal?: AbortSignal) => request<Observability>('/observability', { signal }),
    getRelease: (signal?: AbortSignal) => request<ReleaseInfo>('/version', { signal }),
    createTask: (input: CreateTask, idempotencyKey: string) => post<{ id: string }>('/tasks', input, idempotencyKey),
    getTask: (id: string, signal?: AbortSignal) => request<TaskDetail>(taskPath(id), { signal }),
    getTaskTree: (id: string, signal?: AbortSignal) => request<TaskTreeView>(taskPath(id) + '/tree', { signal }),
    listTaskContexts: (id: string, projectId: string, signal?: AbortSignal) =>
      request<SharedContextView[]>(
        taskPath(id) + '/contexts?' + new URLSearchParams({ projectId }),
        { signal },
      ),
    writeSharedContext: (input: WriteSharedContextRequest) => post<SharedContextView>('/contexts', input),
    listApprovals: (signal?: AbortSignal) => request<ApprovalView[]>('/approvals', { signal }),
    decideApproval: (id: string, input: ApprovalDecisionRequest) =>
      post<ApprovalView>(approvalPath(id) + '/decision', input),
    getDecisionInbox: (signal?: AbortSignal) => request<DecisionInboxView>('/inbox', { signal }),
    replanTask: (id: string, input: ReplanTask) => post<{ version: number }>(taskPath(id) + '/replan', input),
    getRerunPlan: (id: string, fromVersion?: number, signal?: AbortSignal) => {
      const qs = fromVersion !== undefined ? '?' + new URLSearchParams({ fromVersion: String(fromVersion) }) : '';
      return request<RerunPlanView>(taskPath(id) + '/rerun-plan' + qs, { signal });
    },
    triggerRerun: (id: string, fromVersion: number) =>
      post<RerunOutcomeView>(taskPath(id) + '/rerun', { fromVersion }),
    getRoutingDecision: (id: string, projectId: string, signal?: AbortSignal) =>
      request<RoutingDecisionView>(
        taskPath(id) + '/routing?' + new URLSearchParams({ projectId }),
        { signal },
      ),
    decideTask: (id: string, input: TaskDecision) => post<{ status: TaskStatus }>(taskPath(id) + '/decision', input),
    eventsUrl: (id: string, after: number) => root + taskPath(id) + '/events?' + new URLSearchParams({ after: String(after) }),

    // 全链路 Trace 钻取（只读）。
    getTraceTree: (id: string, options: TraceTreeOptions = {}, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (options.maxDepth !== undefined) query.set('maxDepth', String(options.maxDepth));
      if (options.maxNodes !== undefined) query.set('maxNodes', String(options.maxNodes));
      const qs = query.toString();
      return request<TraceTreeSnapshotView>(taskPath(id) + '/trace-tree' + (qs ? '?' + qs : ''), { signal });
    },

    // 分级自动放行策略：读策略面、逐行改策略、一键熔断与审计回读。
    listAutoPolicies: (signal?: AbortSignal) =>
      request<AutoReleasePolicyList>('/auto-policies', { signal }),
    upsertAutoPolicy: (workflow: string, body: UpsertAutoReleasePolicy, signal?: AbortSignal) =>
      put<AutoReleasePolicyView>('/auto-policies/' + encodeURIComponent(workflow), body, signal),
    freezeAutoPolicies: (updatedBy: string, reason?: string, signal?: AbortSignal) =>
      request<AutoReleaseFreezeState>('/auto-policies/freeze', {
        method: 'POST',
        body: JSON.stringify({ updatedBy, ...(reason === undefined ? {} : { reason }) }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),
    unfreezeAutoPolicies: (updatedBy: string, signal?: AbortSignal) =>
      request<AutoReleaseFreezeState>('/auto-policies/unfreeze', {
        method: 'POST',
        body: JSON.stringify({ updatedBy }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),
    listAutoPolicyAudit: (options: AutoPolicyAuditQuery = {}, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (options.taskId !== undefined) query.set('taskId', options.taskId);
      if (options.limit !== undefined) query.set('limit', String(options.limit));
      const qs = query.toString();
      return request<AutoReleaseAuditList>('/auto-policies/audit' + (qs ? '?' + qs : ''), { signal });
    },
    // 对处于 review 的任务触发一次受控自动放行评估；返回的 status 是评估后的状态。
    evaluateAutoRelease: (id: string, signal?: AbortSignal) =>
      request<AutoReleaseEvaluationView>(taskPath(id) + '/auto-release', {
        method: 'POST', body: JSON.stringify({}),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    // -----------------------------------------------------------------------
    // M4 / v13e：Worker 池（①）、领域插件目录（③）与多轨优化器策略（④）。
    //
    // 三条能力都由服务端在未装配对应仓储时 fail-closed 返回 503；SDK 不做任何
    // 本地兜底或空值填补，调用方拿到的 503 就是「本机没装这条能力」。
    // -----------------------------------------------------------------------

    /** 全部 Worker 快照与汇总；`staleAfterMs` 只影响 `alive`/`summary.alive`。 */
    listWorkers: (staleAfterMs?: number, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (staleAfterMs !== undefined) query.set('staleAfterMs', String(staleAfterMs));
      const qs = query.toString();
      return request<WorkerListView>('/workers' + (qs ? '?' + qs : ''), { signal });
    },
    /** 请求指定 Worker 优雅排水（不再领新单，在途步骤照常完成）。 */
    drainWorker: (workerId: string, signal?: AbortSignal) =>
      request<WorkerHeartbeatView>('/workers/' + encodeURIComponent(workerId) + '/drain', {
        method: 'POST', body: JSON.stringify({}),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),
    /** 回收心跳超时 Worker 名下的僵尸租约；省略阈值时服务端用内置默认值。 */
    reapDeadWorkers: (staleAfterMs?: number, signal?: AbortSignal) =>
      request<ReapWorkersResult>('/workers/reap', {
        method: 'POST',
        body: JSON.stringify(staleAfterMs === undefined ? {} : { staleAfterMs }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    /** 已加载的领域插件与被拒载目录（只读；不含任何宿主绝对路径）。 */
    listDomainPlugins: (signal?: AbortSignal) =>
      request<DomainPluginCatalogView>('/plugins', { signal }),

    /** 四轨真实状态投影与本轮确定性调度计划（只读，事务级只读属性由数据库强制）。 */
    getOptimizerTracks: (signal?: AbortSignal) =>
      request<OptimizerTracksView>('/rsi/optimizer/tracks', { signal }),

    /**
     * 审计一份元提案，**无副作用**：不落库、不改文件、不放行任何 TCB 或门禁放宽。
     * 结构不合法同样返回裁决（`approved: false`），不抛 4xx。
     */
    auditOptimizerProposal: (proposal: JsonObject, signal?: AbortSignal) =>
      request<OptimizerProposalAuditView>('/rsi/optimizer/audit-proposal', {
        method: 'POST', body: JSON.stringify(proposal),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    // -----------------------------------------------------------------------
    // M5 / v14d：多版本并行开发（②）、隔离预览试跑（②）与集成合流（③）。
    //
    // 六条入口与六条 HTTP 路由一一对应。未装配对应仓储时服务端整组返回 503，
    // SDK 不做任何本地兜底：调用方拿到的 503 就是「本机没装这条能力」。
    //
    // 幂等策略按入口分两类，刻意不统一：
    //  - 建轨道 / 触发集成是**新资源**，第二个参数就是幂等键，重复提交返回同一行；
    //  - 启停预览是**资源状态**（启动时已运行返回当前预览、停止时未运行返回
    //    `alreadyStopped: true`），天然幂等，不引入幂等键。
    // -----------------------------------------------------------------------

    /** 列出开发版本；可选按状态 / 基线过滤，服务端按 `updatedAt` 倒序返回。 */
    listDevTracks: (query: DevTrackListQuery = {}, signal?: AbortSignal) => {
      const search = new URLSearchParams();
      if (query.status !== undefined) search.set('status', query.status);
      if (query.baseSha !== undefined) search.set('baseSha', query.baseSha);
      if (query.limit !== undefined) search.set('limit', String(query.limit));
      const qs = search.toString();
      return request<DevTrackListView>('/dev-tracks' + (qs ? '?' + qs : ''), { signal });
    },

    /** 创建开发版本。同一 `idempotencyKey` 重复提交返回同一轨道，不产生第二条。 */
    createDevTrack: (input: CreateDevTrackInput, idempotencyKey?: string, signal?: AbortSignal) =>
      request<DevTrackView>('/dev-tracks', {
        method: 'POST', body: JSON.stringify(input),
        headers: {
          'content-type': 'application/json', 'x-aap-client': 'sdk',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(signal ? { signal } : {}),
      }),

    /** 启动该开发版本的隔离预览；已运行时返回当前预览（幂等），容量满返回 409。 */
    startDevTrackPreview: (trackId: string, options: StartDevTrackPreviewOptions = {}, signal?: AbortSignal) =>
      request<DevTrackPreviewView>('/dev-tracks/' + encodeURIComponent(trackId) + '/preview/start', {
        method: 'POST',
        body: JSON.stringify(options.keepSchema === undefined ? {} : { keepSchema: options.keepSchema }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    /** 停止该开发版本的隔离预览；未运行时返回 200 与 `alreadyStopped: true`（幂等）。 */
    stopDevTrackPreview: (trackId: string, options: StopDevTrackPreviewOptions = {}, signal?: AbortSignal) =>
      request<DevTrackPreviewStopView>('/dev-tracks/' + encodeURIComponent(trackId) + '/preview/stop', {
        method: 'POST',
        body: JSON.stringify(options.dropSchema === undefined ? {} : { dropSchema: options.dropSchema }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    /** 列出集成批次；每条附逐项回归回执摘要。 */
    listIntegrationBatches: (query: IntegrationBatchListQuery = {}, signal?: AbortSignal) => {
      const search = new URLSearchParams();
      if (query.status !== undefined) search.set('status', query.status);
      if (query.limit !== undefined) search.set('limit', String(query.limit));
      const qs = search.toString();
      return request<IntegrationBatchListView>('/integrations' + (qs ? '?' + qs : ''), { signal });
    },

    /**
     * 创建并启动一个集成批次（长事务：含全量回归，服务端同步执行）。
     *
     * 路由级超时取 `REGRESSION_TIMEOUT_MS + 120s`，不是 Fastify 默认的 60s。
     * 未通过准入守卫（未验证 / 有 P0 / 缺 headSha / 基线分叉）时 `accepted: false`
     * 且带完整 `rejects` 数组，此时**绝不建批次、绝不触碰 `main`**。
     */
    triggerIntegrationBatch: (input: CreateIntegrationInput, idempotencyKey?: string, signal?: AbortSignal) =>
      request<TriggerIntegrationResponseView>('/integrations', {
        method: 'POST', body: JSON.stringify(input),
        headers: {
          'content-type': 'application/json', 'x-aap-client': 'sdk',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(signal ? { signal } : {}),
      }),
  };
}
