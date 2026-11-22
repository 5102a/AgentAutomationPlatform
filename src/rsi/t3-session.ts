import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEEPSEEK_MODEL, type WorkOrder } from './executor.ts';

// 判断一个 T3 会话能否被「续用」的只读探测。
//
// 它只回答一个问题：这条会话还在、模型/入口/思考强度都与工作单一致、并且它
// 指向的目录就是当前隔离工作树。任何一项不满足都必须返回 false，绝不放宽——
// 续错会话会让候选跑到别的目录或换一个模型上。
//
// Wave 1C（P2-10）：此前所有失败都收敛成 `catch { return false }`，T3 的 SQLite
// schema 一旦改名（上游升级），续用会永久静默失败，表现成「每一步都新建会话、
// 工作树反复重置」，排查时完全看不出是 schema 不符。现在把探测结果拆成
// 「可续用 / 有明确原因不可续用」，原因写到 evidence 里，人能一眼看出是
// 会话过期、配置不符，还是 T3 数据库结构与代码预期不一致。

export type T3ContinuityReason =
  | 'continuable'
  | 'missing-continuation'
  | 'missing-home'
  | 'database-unavailable'
  | 'schema-mismatch'
  | 'session-missing'
  | 'config-mismatch'
  | 'worktree-mismatch';

export interface T3Continuity {
  readonly continuable: boolean;
  readonly reason: T3ContinuityReason;
  /** 面向运维的可读说明；`continuable` 为 true 时是空串。 */
  readonly detail: string;
}

const SESSION_TABLE = 'orchestration_v2_projection_threads';
const PROJECT_TABLE = 'projection_projects';

function unreadable(detail: string): T3Continuity {
  return { continuable: false, reason: 'database-unavailable', detail };
}

async function readRow(home: string, order: WorkOrder) {
  const database = new DatabaseSync(join(home, 'userdata', 'statev2.sqlite'), { readOnly: true });
  try {
    // 先做表存在性探测：SQLite 在表缺失时抛的是「no such table」，和连接失败、
    // 列缺失混在一起时无法区分。显式列出 schema 之后，schema 漂移有专门原因。
    const tables = new Set(
      database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
        .map(entry => String((entry as { name?: unknown }).name ?? '')));
    const missing = [SESSION_TABLE, PROJECT_TABLE].filter(name => !tables.has(name));
    if (missing.length > 0) {
      return {
        row: undefined,
        reason: {
          continuable: false,
          reason: 'schema-mismatch' as const,
          detail: `T3 数据库缺少表 ${missing.join('、')}，与代码预期的 schema 不一致。`,
        },
      };
    }
    // shortcut: T3 CLI hides model options, switch to its public read API when it exposes them.
    const row = database.prepare(`
      SELECT p.workspace_root AS root, json_extract(t.payload_json, '$.worktreePath') AS tree,
             json_extract(t.payload_json, '$.modelSelection') AS selection
      FROM ${SESSION_TABLE} t
      JOIN ${PROJECT_TABLE} p ON p.project_id=t.project_id
      WHERE t.thread_id=? AND t.project_id=? AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND p.deleted_at IS NULL AND p.archived_at IS NULL
    `).get(order.continuation?.sessionId ?? '', order.projectId ?? '');
    return { row, reason: undefined };
  } finally {
    database.close();
  }
}

/**
 * 探测 T3 会话是否可续用，并给出不可续用的具体原因。
 *
 * 正常主链路只需要 `continuable`；诊断与证据落库使用 `reason` / `detail`。
 */
export async function probeT3Continuity(
  order: WorkOrder,
  home: string,
  provider: string,
  expectedModel: string = DEEPSEEK_MODEL,
): Promise<T3Continuity> {
  if (!order.continuation) {
    return { continuable: false, reason: 'missing-continuation', detail: '工作单没有指定要续用的会话。' };
  }
  if (!order.projectId || !isAbsolute(home)) {
    return { continuable: false, reason: 'missing-home', detail: '缺少 T3 项目标识或 T3 主目录。' };
  }
  let row: unknown;
  try {
    const result = await readRow(home, order);
    if (result.reason) return result.reason;
    row = result.row;
  } catch (error) {
    // 只剩两种可能：文件不存在 / 打不开 / 读不出来。把它如实说出来，而不是
    // 伪装成「会话不存在」。
    const code = (error as { code?: unknown }).code;
    return unreadable(`无法读取 T3 会话数据库（${typeof code === 'string' ? code : 'unknown'}）。`);
  }
  const record = row as { root?: unknown; tree?: unknown; selection?: unknown } | undefined;
  if (!record || typeof record.root !== 'string' || typeof record.selection !== 'string') {
    return {
      continuable: false,
      reason: 'session-missing',
      detail: 'T3 会话不存在、已归档，或缺少根目录/模型选择字段。',
    };
  }
  let selection: { model?: unknown; instanceId?: unknown; options?: unknown };
  try {
    selection = JSON.parse(record.selection);
  } catch {
    return {
      continuable: false,
      reason: 'schema-mismatch',
      detail: 'T3 会话的 modelSelection 不是合法 JSON，与代码预期的 schema 不一致。',
    };
  }
  const options = Array.isArray(selection.options) ? selection.options : [];
  const effort = options.filter((item): item is { id: string; value?: unknown } =>
    Boolean(item) && typeof item === 'object' && (item as { id?: unknown }).id === 'effort');
  if (selection.model !== expectedModel || selection.instanceId !== provider) {
    return {
      continuable: false,
      reason: 'config-mismatch',
      detail: `会话模型/入口与工作单不符（期望 ${expectedModel}@${provider}）。`,
    };
  }
  if (effort.length !== 1 || effort[0]?.value !== 'high') {
    return {
      continuable: false,
      reason: 'config-mismatch',
      detail: '会话的思考强度不是唯一且为 high。',
    };
  }
  const tree = typeof record.tree === 'string' ? record.tree : record.root;
  const [sessionTree, orderTree] = await Promise.all([
    realpath(tree).catch(() => null),
    realpath(order.cwd).catch(() => null),
  ]);
  if (!sessionTree || !orderTree || sessionTree !== orderTree) {
    return {
      continuable: false,
      reason: 'worktree-mismatch',
      detail: '会话指向的工作树与当前隔离工作树不一致。',
    };
  }
  return { continuable: true, reason: 'continuable', detail: '' };
}

export async function canContinueT3(
  order: WorkOrder,
  home: string,
  provider: string,
  expectedModel: string = DEEPSEEK_MODEL,
): Promise<boolean> {
  const probe = await probeT3Continuity(order, home, provider, expectedModel);
  // 「本来就没有要续用的会话」与「环境里没配 T3 主目录」是正常分支，不刷日志；
  // 其余原因（schema 漂移、库打不开、会话丢失、配置/工作树不符）都是运维级信号。
  if (!probe.continuable && probe.reason !== 'missing-continuation' && probe.reason !== 'missing-home') {
    console.error(JSON.stringify({
      event: 'rsi.t3_continuity_rejected',
      stage: order.stage,
      reason: probe.reason,
      detail: probe.detail,
    }));
  }
  return probe.continuable;
}
