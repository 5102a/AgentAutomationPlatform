import type {
  ApprovalDecisionRequest, ApprovalView, AutoPolicyAuditQuery, AutoReleaseAuditList,
  AutoReleaseEvaluationView, AutoReleaseFreezeState, AutoReleasePolicyList, AutoReleasePolicyView,
  CreateTask, DecisionInboxView, Improvement, Observability,
  ReleaseInfo, ReplanTask, RerunOutcomeView, RerunPlanView, RoadmapSnapshot, RoutingDecisionView,
  SharedContextView, TaskDecision, TaskDetail, TaskStatus, TaskSummary, TaskTreeView, TraceTreeOptions,
  TraceTreeSnapshotView, UpsertAutoReleasePolicy, Workbench,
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
  };
}
