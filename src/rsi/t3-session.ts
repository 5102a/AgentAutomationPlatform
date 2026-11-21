import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEEPSEEK_MODEL, type WorkOrder } from './executor.ts';

export async function canContinueT3(
  order: WorkOrder,
  home: string,
  provider: string,
  expectedModel: string = DEEPSEEK_MODEL,
) {
  if (!order.continuation || !order.projectId || !isAbsolute(home)) return false;
  try {
    // shortcut: T3 CLI hides model options, switch to its public read API when it exposes them.
    const database = new DatabaseSync(join(home, 'userdata', 'statev2.sqlite'), { readOnly: true });
    let row;
    try {
      row = database.prepare(`
        SELECT p.workspace_root AS root, json_extract(t.payload_json, '$.worktreePath') AS tree,
               json_extract(t.payload_json, '$.modelSelection') AS selection
        FROM orchestration_v2_projection_threads t
        JOIN projection_projects p ON p.project_id=t.project_id
        WHERE t.thread_id=? AND t.project_id=? AND t.deleted_at IS NULL AND t.archived_at IS NULL
          AND p.deleted_at IS NULL AND p.archived_at IS NULL
      `).get(order.continuation.sessionId, order.projectId);
    } finally {
      database.close();
    }
    if (!row || typeof row.root !== 'string' || typeof row.selection !== 'string') return false;
    const selection = JSON.parse(row.selection);
    const effort = selection.options?.filter((item: { id: string }) => item.id === 'effort');
    return selection.model === expectedModel && selection.instanceId === provider &&
      effort?.length === 1 && effort[0].value === 'high' &&
      await realpath(typeof row.tree === 'string' ? row.tree : row.root) === await realpath(order.cwd);
  } catch {
    return false;
  }
}
