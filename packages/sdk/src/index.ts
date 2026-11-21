import type {
  ApprovalDecisionRequest, ApprovalView, CreateTask, DecisionInboxView, Improvement, Observability,
  ReleaseInfo, ReplanTask, RerunOutcomeView, RerunPlanView, RoadmapSnapshot, RoutingDecisionView,
  SharedContextView, TaskDecision, TaskDetail, TaskStatus, TaskSummary, TaskTreeView, Workbench,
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
  };
}
