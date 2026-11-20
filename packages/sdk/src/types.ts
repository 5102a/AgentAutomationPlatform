export type JsonValue = null | boolean | string | number | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface CreateTask {
  workflow: string;
  title: string;
  input: JsonObject;
}
export interface ReplanTask {
  version: number;
  input: JsonObject;
}
export interface TaskDecision {
  version: number;
  sha256: string;
  decision: 'accept' | 'reject';
}

export type TaskStatus = 'queued' | 'running' | 'review' | 'delivered' | 'rejected' | 'failed';
export type StepStatus = 'queued' | 'running' | 'done' | 'failed' | 'superseded';

export interface TaskSummary {
  id: string;
  title: string;
  workflow: string;
  status: TaskStatus;
  version: number;
  input: JsonObject;
  updatedAt: string;
}

export interface TaskStep {
  id: string;
  key: string;
  status: StepStatus;
  version: number;
  attempt: number;
  output: JsonObject | null;
  error: string | null;
  upstreamIds: string[];
}

export interface TaskEvent {
  seq: number;
  kind: string;
  version: number;
  data: JsonObject;
  at: string;
}

export interface TaskDetail {
  task: TaskSummary;
  cursor: number;
  steps: TaskStep[];
  events: TaskEvent[];
  delivery: { sha256: string; previewUrl: string } | null;
}

export interface WorkflowInfo {
  id: string;
  title: string;
  inputSchema: JsonObject;
}

export interface Workbench {
  workflow: string;
  source: { title: string; aspect: string; confirmedAt: string };
  tasks: TaskSummary[];
}
