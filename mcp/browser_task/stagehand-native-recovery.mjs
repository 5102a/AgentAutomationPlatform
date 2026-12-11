/**
 * 任务标签自愈：把"标签被浏览器摘除后能否原地重建"的判定逻辑从原生宿主里抽出来。
 *
 * 原生宿主是一个直接跑起来的进程脚本，无法被单测驱动；而这段判定恰恰是治愈能力的
 * 核心，必须有回归保护。因此这里只放纯决策，真正的 CDP / 扩展调用由调用方注入。
 *
 * 设计约束（对应真实 trace 的教训）：
 * - 只有"标签没了"能重建。任务已收尾、或重建次数用尽，都必须老实报错，否则会与
 *   用户关标签的手速打成死循环。
 * - 并发到达的多条命令只能触发一次重建，避免同时开出好几张标签。
 * - 重建只重放导航，不重放业务动作——重放点击可能产生重复副作用，比失败更糟。
 */

export const MAX_TAB_RECOVERIES = 3;

/** 标签没了、且还允许重建时，返回可执行的重建计划；否则返回 null。 */
export function planTabRecovery(task) {
  if (!task || task.finish || !task.target || task.userOwned) return null;
  if ((task.recoveries ?? 0) >= MAX_TAB_RECOVERIES) return null;
  return {
    attempt: (task.recoveries ?? 0) + 1,
    lastUrl: typeof task.lastUrl === 'string' ? task.lastUrl : undefined,
  };
}

/** 重建后是否要把新标签导航回原地址。about:blank 与空值都不导航。 */
export function shouldReplayNavigation(lastUrl) {
  return typeof lastUrl === 'string' && lastUrl.length > 0 && lastUrl !== 'about:blank' && /^https?:/i.test(lastUrl);
}

/** 重建后交给调用方的错误：必须让调用方知道"旧文档没了，要重拍快照"，而不是静默继续。 */
export function recreatedTabError(message) {
  const error = new Error(message);
  error.retryable = true;
  error.code = 'TASK_TAB_RECREATED';
  return error;
}

/**
 * 用注入的副作用执行一次重建。
 *
 * openTab() 负责开新标签并返回 { targetInfo }；navigate(url) 负责导航；onState() 把
 * 新 target 与重置后的状态写回任务对象。任何一步失败都返回 null（调用方据此判死），
 * 不向上抛——判死路径自己会抛更明确的错误。
 */
export async function runTabRecovery(task, { openTab, navigate, onState }) {
  const plan = planTabRecovery(task);
  if (!plan) return null;
  if (task.recovering) {
    await task.recovering.catch(() => {});
    return null;
  }
  task.recoveries = plan.attempt;
  task.recovering = (async () => {
    const { targetInfo } = await openTab();
    if (!targetInfo?.targetId || targetInfo.type !== 'page') {
      throw new Error('Recovered tab did not yield a page target.');
    }
    await onState({ ...targetInfo, attached: true, url: 'about:blank' });
    if (shouldReplayNavigation(plan.lastUrl)) await navigate(plan.lastUrl);
    return true;
  })().finally(() => { task.recovering = undefined; });
  try {
    return await task.recovering;
  } catch {
    return null;
  }
}
