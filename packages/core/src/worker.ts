import { setTimeout as pause } from 'node:timers/promises';
import type { Capability, Claim, JsonObject } from './plan.ts';

export interface WorkQueue {
  claim(leaseMs: number): Promise<Claim | null>;
  renew(claim: Claim, leaseMs: number): Promise<boolean>;
  finish(claim: Claim, result: { output: JsonObject } | { error: string }): Promise<boolean>;
}

export async function work(queue: WorkQueue, capabilities: ReadonlyMap<string, Capability>, stop: AbortSignal, leaseMs = 9000) {
  while (!stop.aborted) {
    const claim = await queue.claim(leaseMs);
    if (claim) {
      const stale = new AbortController();
      const lease = new AbortController();
      const heartbeat = (async () => {
        while (!lease.signal.aborted) {
          await pause(leaseMs / 3, undefined, { signal: lease.signal });
          if (!await queue.renew(claim, leaseMs)) {
            stale.abort();
            break;
          }
        }
      })().catch(error => {
        if (!lease.signal.aborted) stale.abort(error);
      });
      let result: { output: JsonObject } | { error: string };
      try {
        const execute = capabilities.get(claim.capability);
        if (!execute) throw new Error('当前 Worker 未注册该能力');
        result = { output: await execute(claim, AbortSignal.any([stop, stale.signal])) };
      } catch (error) {
        result = { error: error instanceof Error ? error.message.slice(0, 400) : '步骤执行失败' };
      } finally {
        lease.abort();
        await heartbeat;
      }
      if (!stop.aborted) await queue.finish(claim, result);
    } else {
      await pause(400, undefined, { signal: stop }).catch(error => {
        if (!stop.aborted) throw error;
      });
    }
  }
}
