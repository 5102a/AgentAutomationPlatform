import assert from 'node:assert/strict';
import { localBackend, type Capability, type JsonObject } from '@aap/core';
import type { PgTasks, Workflow } from '../../src/postgres/tasks.ts';

// Drives one task through the real PgTasks queue with the supplied capabilities,
// finishing every step in plan order until the delivery step completes.
export async function runTask(
  tasks: PgTasks,
  taskId: string,
  workflow: Workflow,
  input: JsonObject,
  capabilities: ReadonlyMap<string, Capability>,
) {
  const backend = localBackend(capabilities);
  for (const step of workflow.steps) {
    const claim = await tasks.claim(4000);
    assert.ok(claim);
    assert.equal(claim.taskId, taskId);
    assert.equal(claim.key, step.key);
    assert.deepEqual(claim.input, input);
    const output = await backend.execute(claim, AbortSignal.timeout(5000));
    assert.equal(await tasks.finish(claim, { output }), true);
  }
}
