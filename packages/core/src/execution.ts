import type { Capability, Claim, JsonObject } from './plan.ts';

export interface ExecutionBackend {
  readonly id: string;
  execute(claim: Claim, signal: AbortSignal): Promise<JsonObject>;
}

export function localBackend(capabilities: ReadonlyMap<string, Capability>): ExecutionBackend {
  return {
    id: 'local',
    async execute(claim, signal) {
      signal.throwIfAborted();
      const run = capabilities.get(claim.capability);
      if (!run) throw new Error('当前 Worker 未注册该能力。');
      return run(claim, signal);
    },
  };
}
