/**
 * 单 Worker 参考循环（零依赖内核）。
 *
 * 架构定位（M7 Wave 1A 明确）：
 * - **本文件的 `work()` 是内核的参考实现**：一个 `WorkQueue` + 一个 `ExecutionBackend`
 *   的领取—续租—提交闭环，用来表达「租约到期即失去采纳权」这一条核心语义，
 *   也让零依赖内核在没有数据库时仍可独立测试（见 `tests/core.test.ts`）。
 * - **单机高并发生产 Worker 池不走这里**：它由 `startWorkerPool`
 *   （`src/server/main.ts`）装配，公平领取与多租约仲裁在
 *   `PgWorkerRegistry.claimFairStep`（`src/postgres/workers.ts`）里完成——那条路径
 *   需要 Postgres 的原子性与公平队列，属于存储层职责，不属于零依赖内核。
 *
 * 因此导出签名保持稳定：内核的语义参考与生产者行为**不要**合并到一处。
 */
import { setTimeout as pause } from 'node:timers/promises';
import type { ExecutionBackend } from './execution.ts';
import type { Claim, JsonObject } from './plan.ts';

export interface WorkQueue {
  claim(leaseMs: number, backendId: string): Promise<Claim | null>;
  renew(claim: Claim, leaseMs: number): Promise<boolean>;
  finish(claim: Claim, result: { output: JsonObject } | { error: string }): Promise<boolean>;
}

export async function work(queue: WorkQueue, backend: ExecutionBackend, stop: AbortSignal, leaseMs = 9000) {
  while (!stop.aborted) {
    const claim = await queue.claim(leaseMs, backend.id);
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
        result = { output: await backend.execute(claim, AbortSignal.any([stop, stale.signal])) };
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
