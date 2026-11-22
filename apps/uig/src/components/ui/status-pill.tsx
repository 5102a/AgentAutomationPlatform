import type { TaskStatus } from '@aap/sdk';
import { taskStatusLabels } from '../../labels.ts';

/**
 * 任务状态胶囊。保留 `.status.<status>` 类名——`app.css` 按它上色，
 * `tests/browser.e2e.ts` 也会按 `.status` 的文本内容做判断（如「已退回」「已交付」）。
 * 新增的 `data-tone` 只供未来图表消费，不改变文本。
 */
const TONE: Record<TaskStatus, 'neutral' | 'running' | 'attention' | 'ready' | 'danger'> = {
  queued: 'neutral',
  running: 'running',
  review: 'attention',
  delivered: 'ready',
  rejected: 'danger',
  failed: 'danger',
};

export function StatusPill({ status }: { status: TaskStatus }) {
  return (
    <span className={`status ${status}`} data-tone={TONE[status]}>
      {taskStatusLabels[status]}
    </span>
  );
}
