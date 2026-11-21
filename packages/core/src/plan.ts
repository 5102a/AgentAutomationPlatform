import { randomUUID } from 'node:crypto';

export type JsonValue = null | boolean | string | number | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface StepSpec {
  key: string;
  capability: string;
  needs: readonly string[];
}

export interface PlannedStep {
  id: string;
  key: string;
  capability: string;
  upstreams: string[];
}

export function planSteps(specs: readonly StepSpec[]): PlannedStep[] {
  const ids = new Map<string, string>();
  return specs.map(spec => {
    if (ids.has(spec.key)) throw new Error(`重复的步骤 ${spec.key}`);
    const upstreams = spec.needs.map(key => {
      const id = ids.get(key);
      if (!id) throw new Error(`${spec.key} 依赖尚未定义的步骤 ${key}`);
      return id;
    });
    const id = randomUUID();
    ids.set(spec.key, id);
    return { id, key: spec.key, capability: spec.capability, upstreams };
  });
}

export interface Claim {
  taskId: string;
  stepId: string;
  key: string;
  capability: string;
  version: number;
  attempt: number;
  input: JsonObject;
  goal?: JsonObject;
  upstreams: Record<string, { stepId: string; output: JsonObject }>;
}

export type Capability = (claim: Claim, signal: AbortSignal) => Promise<JsonObject>;
