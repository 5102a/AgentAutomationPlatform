import { CliUsageError } from './args.ts';
import type { CliContext } from './context.ts';

/**
 * 任务 ID 解析：接受完整 UUID，也接受 `aap status` / `aap task list` 表格里展示的短前缀。
 *
 * 为什么需要这一层：终端表格为了可读性把 UUID 截断成 12 位（`src/cli/dag.ts` 的
 * `shortId`），而服务端 `/api/v1/tasks/:id` 的边界校验只收完整 UUID。不解析前缀的话，
 * 「看一眼 `aap status` 然后照着抄 ID」这个最自然的用法会直接 400 —— 观测面与操作面
 * 自相矛盾。解析放在 CLI 层而不是放宽服务端校验：服务端继续只认完整 UUID，避免把
 * “模糊匹配”这种便利语义写进持久化边界。
 *
 * 匹配规则（全部 fail-closed）：
 * - 完整 UUID（大小写不敏感）→ 原样小写返回，不做任何网络请求；
 * - 十六进制前缀（可含连字符）→ 在 `listTasks()` 结果里做大小写不敏感前缀匹配；
 * - 命中 0 个：明确报「找不到」，并附可见任务数；
 * - 命中多个：明确报「不唯一」，列出候选完整 ID，绝不擅自挑一个。
 */

const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 4 位以上十六进制，允许 `10f7a2b5-cc5` 这种带连字符的截断形态。 */
const ID_PREFIX = /^[0-9a-f]{4,36}(?:-[0-9a-f]{0,36})?$/i;
/** 候选过多时只列前若干条，避免刷屏。 */
const MAX_CANDIDATES = 5;

export async function resolveTaskId(ctx: CliContext, raw: string): Promise<string> {
  const value = raw.trim();
  if (value === '') throw new CliUsageError('缺少任务 ID。');
  if (FULL_UUID.test(value)) return value.toLowerCase();
  if (!ID_PREFIX.test(value)) {
    throw new CliUsageError(
      `不是合法的任务 ID 或 ID 前缀：${value}（需要完整 UUID，或 4 位以上的十六进制前缀）`,
    );
  }
  const needle = value.toLowerCase();
  const tasks = await ctx.client.listTasks();
  const matches = tasks.filter(task => task.id.toLowerCase().startsWith(needle));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length === 0) {
    throw new CliUsageError(
      `找不到以 ${value} 开头的任务（当前可见 ${tasks.length} 个任务）。用 aap task list 查看全部任务 ID。`,
    );
  }
  const listed = matches.slice(0, MAX_CANDIDATES).map(task => `${task.id}（${task.title}）`).join('、');
  const suffix = matches.length > MAX_CANDIDATES ? ` 等 ${matches.length} 个` : '';
  throw new CliUsageError(`任务 ID 前缀 ${value} 不唯一，请给出更长的前缀：${listed}${suffix}`);
}

/** 从位置参数取任务 ID 并解析；命令域里每个子命令都走这一条路径。 */
export async function taskIdFromArgs(
  ctx: CliContext,
  rest: readonly string[],
  argRequired: (value: string | undefined, label: string) => string,
): Promise<string> {
  return resolveTaskId(ctx, argRequired(rest[0], 'taskId'));
}
