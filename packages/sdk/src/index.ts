import type {
  ApprovalDecisionRequest, ApprovalListQuery, ApprovalView,
  CancelTaskResult,
  CreateTask, DecisionInboxView,
  HealthStatus, Improvement,
  JsonObject, Observability,
  OptimizerProposalAuditView, OptimizerProposalListView, OptimizerProposalStoredView,
  OptimizerTracksView, ReapWorkersResult,
  ReleaseInfo, ReplanTask, RerunOutcomeView, RerunPlanView, RoadmapSnapshot,
  RoutingDecisionView,
  SharedContextView,
  TaskContextQuery, TaskDecision, TaskDetail, TaskEscalationAnswer, TaskEvent, TaskPreviewPayload, TaskStatus, TaskSummary, TaskTreeView, TraceTreeOptions,
  TraceTreeSnapshotView, WatchTaskEventsOptions, Workbench,
  WorkerHeartbeatView, WorkerListView,
  WorkflowInfo, WriteSharedContextRequest,
} from './types.ts';

export type * from './types.ts';

export const TASK_ID_PREFIX_PATTERN = '^[0-9a-fA-F]{4}[0-9a-fA-F-]{0,31}$';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface CreateClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /**
   * 高危运维写接口的独立凭据（M7 Wave 2A / RSI P0-5）。
   *
   * 提供后，`upsertAutoPolicy` / `freezeAutoPolicies` / `unfreezeAutoPolicies` /
   * `evaluateAutoRelease` 与 `approveOptimizerProposal` 会自动附带 `x-aap-ops-token`
   * 请求头。**只在服务端配置了 `AAP_OPS_TOKEN` 时才需要**：未配置的服务保持既有语义
   * （带 `x-aap-client: sdk` 即可），此时这里给不给都不影响结果。
   *
   * 刻意不做「没给就回落到环境变量」：SDK 可能跑在与服务不同的机器/账户上，静默读
   * `process.env` 会把凭据从一个不相干的环境带进来，比直接 403 更难排查。
   */
  opsToken?: string;
}

/** 高危运维写接口要求的请求头名（与服务端 `OPS_TOKEN_HEADER` 同值）。 */
export const OPS_TOKEN_HEADER = 'x-aap-ops-token';

export function createClient(options: CreateClientOptions = {}) {
  const origin = (options.baseUrl ?? '').replace(/\/+$/, '');
  const root = origin + '/api/v1';
  const http = options.fetch ?? globalThis.fetch;
  const taskPath = (id: string) => `/tasks/${encodeURIComponent(id)}`;
  const approvalPath = (id: string) => `/approvals/${encodeURIComponent(id)}`;
  const opsToken = typeof options.opsToken === 'string' && options.opsToken.trim() !== ''
    ? options.opsToken.trim()
    : undefined;
  /**
   * 高危路由的附加头。`undefined` 时不带任何键——**绝不**发一个空串的证，
   * 那会让服务端把它当成「给了一个不匹配的凭据」而不是「没给」。
   */
  const opsHeaders = (): Record<string, string> =>
    opsToken === undefined ? {} : { [OPS_TOKEN_HEADER]: opsToken };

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

  /** 高危写入口的统一形状：POST + SDK 头 + （可选）运维凭据头。 */
  function opsPost<T>(path: string, body: unknown, signal?: AbortSignal) {
    return request<T>(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk', ...opsHeaders() },
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * 带取消信号的普通 POST（非高危）。与 `post` 同形同头，只是多一个可选的
   * `AbortSignal`；`post` 的签名保持不变，既有调用方零影响。
   */
  function postWithSignal<T>(path: string, body: unknown, signal?: AbortSignal) {
    return request<T>(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      ...(signal ? { signal } : {}),
    });
  }

  return {
    listWorkflows: (signal?: AbortSignal) => request<WorkflowInfo[]>('/workflows', { signal }),
    listTasks: (signalOrOptions?: AbortSignal | { readonly archived?: 'exclude' | 'include' | 'only'; readonly signal?: AbortSignal }) => {
      if (signalOrOptions && typeof signalOrOptions === 'object' && !('aborted' in signalOrOptions)) {
        const qs = signalOrOptions.archived ? '?' + new URLSearchParams({ archived: signalOrOptions.archived }) : '';
        return request<TaskSummary[]>(`/tasks${qs}`, { signal: signalOrOptions.signal });
      }
      return request<TaskSummary[]>('/tasks', { signal: signalOrOptions as AbortSignal | undefined });
    },
    findTasksByPrefix: (idPrefix: string, signal?: AbortSignal) =>
      request<Pick<TaskSummary, 'id' | 'title'>[]>(`/tasks/by-prefix/${encodeURIComponent(idPrefix)}`, { signal }),
    getWorkbench: (signal?: AbortSignal) => request<Workbench>('/workbench', { signal }),
    /** 服务端健康检查（迁移完整性与活动发行探针）。 */
    getHealth: (signal?: AbortSignal) => request<HealthStatus>('/health', { signal }),
    /** 只读 RSI 运行状态投影。 */
    getRsi: (signal?: AbortSignal) => request<JsonObject>('/rsi', { signal }),
    // Read-only programmatic views over the existing roadmap and Trace state.
    listImprovements: (signal?: AbortSignal) => request<Improvement[]>('/aap/improvements', { signal }),
    getRoadmap: (signal?: AbortSignal) => request<RoadmapSnapshot>('/aap/roadmap', { signal }),
    getObservability: (signal?: AbortSignal) => request<Observability>('/observability', { signal }),
    getRelease: (signal?: AbortSignal) => request<ReleaseInfo>('/version', { signal }),
    createTask: (input: CreateTask, idempotencyKey: string) => post<{ id: string }>('/tasks', input, idempotencyKey),
    getTask: (id: string, signal?: AbortSignal) => request<TaskDetail>(taskPath(id), { signal }),
    answerTaskEscalation: (id: string, answer: TaskEscalationAnswer) =>
      post<TaskDetail>(taskPath(id) + '/respond', answer),
    getTaskTree: (id: string, signal?: AbortSignal) => request<TaskTreeView>(taskPath(id) + '/tree', { signal }),
    /**
     * 读取任务有权限访问的共享上下文列表。
     * 第三参数兼容既有单参 `AbortSignal`，也可传 `TaskContextQuery` 过滤对象并在第四参数传 `AbortSignal`。
     */
    listTaskContexts: (
      id: string,
      projectId: string,
      queryOrSignal?: TaskContextQuery | AbortSignal,
      signal?: AbortSignal,
    ) => {
      const isSignal = queryOrSignal instanceof AbortSignal;
      const query: TaskContextQuery = isSignal || !queryOrSignal ? {} : queryOrSignal;
      const effectiveSignal = isSignal ? queryOrSignal : signal;
      const params = new URLSearchParams({ projectId });
      if (query.scope !== undefined) params.set('scope', query.scope);
      if (query.scopeId !== undefined) params.set('scopeId', query.scopeId);
      if (query.key !== undefined) params.set('key', query.key);
      if (query.latestOnly !== undefined) params.set('latestOnly', String(query.latestOnly));
      if (query.contextId !== undefined) params.set('contextId', query.contextId);
      return request<SharedContextView[]>(
        taskPath(id) + '/contexts?' + params.toString(),
        { signal: effectiveSignal },
      );
    },
    /** 按 ID 精确读取单条授权共享上下文记录。 */
    getTaskContext: (id: string, contextId: string, projectId: string, signal?: AbortSignal) =>
      request<SharedContextView>(
        taskPath(id) + '/contexts/' + encodeURIComponent(contextId) + '?' + new URLSearchParams({ projectId }),
        { signal },
      ),
    writeSharedContext: (input: WriteSharedContextRequest) => post<SharedContextView>('/contexts', input),
    /**
     * 列出审批请求。兼容既有单参 `AbortSignal`，也可传 `ApprovalListQuery` 并在第二参数传 `AbortSignal`。
     */
    listApprovals: (queryOrSignal?: ApprovalListQuery | AbortSignal, signal?: AbortSignal) => {
      const isSignal = queryOrSignal instanceof AbortSignal;
      const query: ApprovalListQuery = isSignal || !queryOrSignal ? {} : queryOrSignal;
      const effectiveSignal = isSignal ? queryOrSignal : signal;
      const params = new URLSearchParams();
      if (query.status !== undefined) params.set('status', query.status);
      if (query.taskId !== undefined) params.set('taskId', query.taskId);
      const qs = params.toString();
      return request<ApprovalView[]>('/approvals' + (qs ? '?' + qs : ''), { signal: effectiveSignal });
    },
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
    /**
     * 主动取消任务（`queued` / `running` / `review`）。
     *
     * 服务端语义：未完成步骤翻成 `superseded`、清空租约、任务转 `rejected` 并追加
     * `task.cancelled` 事件；已是 `rejected` 时幂等返回（`alreadyCancelled=true`），
     * `delivered` / `failed` 抛 409。
     *
     * `options.reason` 只是审计线索；`options.signal` 允许调用方放弃等待——
     * 竞速收口场景里取消落败候选是尽力而为，服务端的取消请求本身已经发出。
     */
    cancelTask: (id: string, options: { readonly reason?: string; readonly signal?: AbortSignal } = {}) =>
      request<CancelTaskResult>(taskPath(id) + '/cancel', {
        method: 'POST',
        body: JSON.stringify(options.reason === undefined ? {} : { reason: options.reason }),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    archiveTask: (id: string, signal?: AbortSignal) =>
      request<{ id: string; status: TaskStatus; archivedAt: string }>(taskPath(id) + '/archive', {
        method: 'POST',
        headers: { 'x-aap-client': 'sdk' },
        signal,
      }),
    unarchiveTask: (id: string, signal?: AbortSignal) =>
      request<{ id: string; status: TaskStatus; archivedAt: null }>(taskPath(id) + '/unarchive', {
        method: 'POST',
        headers: { 'x-aap-client': 'sdk' },
        signal,
      }),
    deleteTask: (id: string, signal?: AbortSignal) =>
      request<{ deleted: true; id: string; status: TaskStatus }>(taskPath(id), {
        method: 'DELETE',
        headers: { 'x-aap-client': 'sdk' },
        signal,
      }),
    /** 读取指定版本的交付产物原始内容与 Content-Type（完整校验 SHA-256 由服务端保证）。 */
    getTaskPreview: async (id: string, version: number, signal?: AbortSignal): Promise<TaskPreviewPayload> => {
      const reply = await http(root + taskPath(id) + '/preview/' + encodeURIComponent(String(version)), { signal });
      if (!reply.ok) {
        const body: unknown = await reply.json().catch(() => null);
        const message = body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
          ? body.message : `API 请求失败（HTTP ${reply.status}）`;
        throw new ApiError(reply.status, message);
      }
      const buffer = await reply.arrayBuffer();
      return {
        contentType: reply.headers.get('content-type') ?? 'application/octet-stream',
        bytes: new Uint8Array(buffer),
      };
    },
    eventsUrl: (id: string, after: number) => root + taskPath(id) + '/events?' + new URLSearchParams({ after: String(after) }),
    /**
     * 订阅任务 SSE 事件流（纯标准 Web Streams / fetch 实现，Node 与浏览器通用）。
     * - 服务端单次连接 20s 窗口结束时自动按 `Last-Event-ID` 续连；
     * - 瞬时 5xx 或网络错误在 `reconnect: true` 时走有上限的指数退避重连，4xx 立即抛出；
     * - 正常到期后立即注销 abort 监听器（零泄漏），退出流时主动 cancel reader 释放连接；
     * - 遇到截断/损坏 JSON 帧触发 `onMalformedEvent` 并跳过，不打断长订阅。
     */
    watchTaskEvents: async function* (
      id: string,
      options: WatchTaskEventsOptions = {},
    ): AsyncGenerator<TaskEvent, void, void> {
      let cursor = options.after ?? 0;
      const reconnect = options.reconnect !== false;
      const baseDelayMs = Math.max(0, options.reconnectDelayMs ?? 500);
      const maxDelayMs = Math.max(baseDelayMs, options.maxReconnectDelayMs ?? 15_000);
      const maxReconnects = options.maxReconnects;
      const signal = options.signal;
      const decoder = new TextDecoder('utf-8');

      const waitWithAbort = (delayMs: number): Promise<void> => {
        if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
        return new Promise<void>(resolve => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      };

      let reconnectCount = 0;
      let consecutiveErrors = 0;

      while (!signal?.aborted) {
        const url = root + taskPath(id) + '/events?' + new URLSearchParams({ after: String(cursor) });
        let reply: Response;
        try {
          reply = await http(url, {
            headers: {
              accept: 'text/event-stream',
              ...(cursor > 0 ? { 'last-event-id': String(cursor) } : {}),
            },
            signal,
          });
        } catch (error) {
          if (signal?.aborted || !reconnect) throw error;
          if (maxReconnects !== undefined && reconnectCount >= maxReconnects) throw error;
          consecutiveErrors += 1;
          reconnectCount += 1;
          const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(consecutiveErrors - 1, 10));
          await waitWithAbort(backoff);
          continue;
        }

        if (!reply.ok) {
          const body: unknown = await reply.json().catch(() => null);
          const message = body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
            ? body.message : `API 请求失败（HTTP ${reply.status}）`;
          const apiErr = new ApiError(reply.status, message);
          // 4xx 客户端/权限/不存在错误立即终止；5xx 服务端瞬时错误在 reconnect=true 时退避重连
          if (reply.status < 500 || !reconnect || (maxReconnects !== undefined && reconnectCount >= maxReconnects)) {
            throw apiErr;
          }
          consecutiveErrors += 1;
          reconnectCount += 1;
          const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(consecutiveErrors - 1, 10));
          await waitWithAbort(backoff);
          continue;
        }

        consecutiveErrors = 0;
        if (!reply.body) break;
        const reader = reply.body.getReader();
        let buffer = '';
        let receivedAny = false;
        let completedNormally = false;
        try {
          while (!signal?.aborted) {
            const { done, value } = await reader.read();
            if (value) buffer += decoder.decode(value, { stream: !done });
            const blocks = done ? buffer.split(/\r?\n\r?\n/) : (() => {
              const parts = buffer.split(/\r?\n\r?\n/);
              buffer = parts.pop() ?? '';
              return parts;
            })();
            for (const block of blocks) {
              const dataLines: string[] = [];
              for (const rawLine of block.split(/\r?\n/)) {
                if (rawLine.startsWith(':')) continue;
                if (rawLine.startsWith('data:')) {
                  dataLines.push(rawLine.slice(5).trimStart());
                }
              }
              if (dataLines.length === 0) continue;
              const rawPayload = dataLines.join('\n');
              let event: TaskEvent;
              try {
                event = JSON.parse(rawPayload) as TaskEvent;
              } catch (parseErr) {
                options.onMalformedEvent?.(rawPayload, parseErr);
                continue;
              }
              receivedAny = true;
              if (typeof event.seq === 'number' && event.seq > cursor) cursor = event.seq;
              yield event;
            }
            if (done) {
              completedNormally = true;
              break;
            }
          }
        } catch (readErr) {
          if (signal?.aborted || !reconnect) throw readErr;
          if (maxReconnects !== undefined && reconnectCount >= maxReconnects) throw readErr;
          consecutiveErrors += 1;
        } finally {
          if (!completedNormally) {
            await reader.cancel().catch(() => undefined);
          }
          reader.releaseLock();
        }
        if (!reconnect || signal?.aborted) break;
        if (maxReconnects !== undefined && reconnectCount >= maxReconnects) break;
        reconnectCount += 1;
        const delayMs = consecutiveErrors > 0
          ? Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(consecutiveErrors - 1, 10))
          : (receivedAny ? baseDelayMs : Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(reconnectCount - 1, 4)));
        await waitWithAbort(delayMs);
      }
    },

    // 全链路 Trace 钻取（只读）。
    getTraceTree: (id: string, options: TraceTreeOptions = {}, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (options.maxDepth !== undefined) query.set('maxDepth', String(options.maxDepth));
      if (options.maxNodes !== undefined) query.set('maxNodes', String(options.maxNodes));
      if (options.includeInput === true) query.set('includeInput', 'true');
      const qs = query.toString();
      return request<TraceTreeSnapshotView>(taskPath(id) + '/trace-tree' + (qs ? '?' + qs : ''), { signal });
    },

    // -----------------------------------------------------------------------
    // M4 / v13e：Worker 池（①）与多轨优化器策略（④）。
    //
    // 两条能力都由服务端在未装配对应仓储时 fail-closed 返回 503；SDK 不做任何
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

    /**
     * 列出已落库的元提案（M7 Wave 2A）。`limit` 取 1..500，缺省 50；
     * 服务端按登记时间倒序返回。
     */
    listOptimizerProposals: (limit?: number, signal?: AbortSignal) => {
      const qs = limit === undefined ? '' : '?' + new URLSearchParams({ limit: String(limit) });
      return request<OptimizerProposalListView>('/rsi/optimizer/proposals' + qs, { signal });
    },

    /**
     * 把一份元提案的审计结果落库。**幂等**：同一 `proposalId` + 同一载荷重复登记返回
     * 既有记录；同一 id 带不同载荷再登记会被服务端拒绝（审计历史不可覆盖）。
     * 落库**不等于**批准：需要人工审批的提案仍要调 `approveOptimizerProposal`。
     */
    recordOptimizerProposal: (proposal: JsonObject, signal?: AbortSignal) =>
      request<OptimizerProposalStoredView>('/rsi/optimizer/proposals', {
        method: 'POST', body: JSON.stringify(proposal),
        headers: { 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        ...(signal ? { signal } : {}),
      }),

    /**
     * 人工批准一份需要审批的元提案（**高危**：批准后该提案获得可执行资格）。
     *
     * 已在 `createClient` 里提供 `opsToken` 时自动附带 `x-aap-ops-token`；服务端配置了
     * `AAP_OPS_TOKEN` 而未提供时会被 403 拒绝，这是刻意的。
     */
    approveOptimizerProposal: (proposalId: string, approver: string, signal?: AbortSignal) =>
      opsPost<OptimizerProposalStoredView>(
        '/rsi/optimizer/proposals/' + encodeURIComponent(proposalId) + '/approve',
        { approver },
        signal,
      ),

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

  };
}

/** Wait until delivery, rejection, failure, or a state requiring caller attention. */
export async function waitForTaskOutcome(
  client: Pick<ReturnType<typeof createClient>, 'getTask' | 'watchTaskEvents'>,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskDetail> {
  const settled = (detail: TaskDetail) => ['review', 'delivered', 'failed', 'rejected'].includes(detail.task.status)
    || detail.deliveryProgress?.state === 'waiting_for_user' || detail.deliveryProgress?.state === 'reconciling';
  try {
    const initial = await client.getTask(taskId, signal);
    if (settled(initial)) return initial;
    for await (const event of client.watchTaskEvents(taskId, {
      after: initial.cursor, reconnect: true, ...(signal ? { signal } : {}),
    })) {
      if (['task.review', 'task.decided', 'task.delivered', 'step.failed', 'task.invalid_receipt',
        'delivery.waiting_for_user', 'delivery.reconciling'].includes(event.kind)) {
        const latest = await client.getTask(taskId);
        if (settled(latest)) return latest;
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
  return client.getTask(taskId);
}
