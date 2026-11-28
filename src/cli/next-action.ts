import type { TaskDetail } from '@aap/sdk';
import { shortId } from './format.ts';

export interface AgentNextAction {
  readonly kind: 'accept_or_reject' | 'respond_escalation' | 'rerun_or_replan' | 'watch_progress' | 'done';
  readonly summary: string;
  readonly commands: readonly string[];
}

/**
 * 为 AI Agent 生成零猜测、可直接执行的下一步控制命令建议。
 */
export function buildTaskNextAction(detail: TaskDetail): AgentNextAction {
  const { task, steps, deliveryProgress } = detail;
  const sid = shortId(task.id, 12);

  if (deliveryProgress?.request || deliveryProgress?.state === 'waiting_for_user') {
    return {
      kind: 'respond_escalation',
      summary: `任务 ${sid} 正在等待人工/上层 Agent 答复升级请求${deliveryProgress.reason ? `：${deliveryProgress.reason}` : ''}。`,
      commands: [
        `aap task get ${sid} --json`,
        `aap task respond ${sid} --input '{"decision":"continue"}' --json`,
      ],
    };
  }

  if (task.status === 'review') {
    return {
      kind: 'accept_or_reject',
      summary: `任务 ${sid} 已进入待验收（review），可预览交付物后决定 accept 或 reject。`,
      commands: [
        `aap task preview ${sid} --json`,
        `aap task decide ${sid} --decision accept --json`,
        `aap task decide ${sid} --decision reject --json`,
      ],
    };
  }

  if (task.status === 'failed' || task.status === 'rejected') {
    const failedStep = steps
      .filter(s => s.version === task.version && s.status === 'failed')
      .at(-1);
    const errText = failedStep?.error ?? '';
    const reason = errText
      ? `（失败步骤 ${failedStep!.key}：${errText.slice(0, 120)}）`
      : '';
    const isAllowedPathsError = /allowedPaths/i.test(errText);
    const commands = isAllowedPathsError
      ? [
          `aap task retry ${sid} --input '{"allowedPaths":["src","tests","docs","skills"]}' --wait --json`,
          `aap task trace ${sid} --steps --json`,
          `aap task replan ${sid} --json`,
        ]
      : [
          `aap task retry ${sid} --wait --json`,
          `aap task trace ${sid} --steps --json`,
          `aap task replan ${sid} --json`,
          `aap task rerun ${sid} --json`,
        ];
    return {
      kind: 'rerun_or_replan',
      summary: isAllowedPathsError
        ? `任务 ${sid} 因改动超出 allowedPaths 白名单被安全拦截${reason}，建议放宽 allowedPaths 后一键重试。`
        : `任务 ${sid} 当前状态为 ${task.status}${reason}，建议查看步骤轨迹后重试或重规划。`,
      commands,
    };
  }

  if (task.status === 'delivered') {
    return {
      kind: 'done',
      summary: `任务 ${sid} 已完成最终交付（delivered）。`,
      commands: [
        `aap task preview ${sid} --json`,
        `aap task trace ${sid} --json`,
      ],
    };
  }

  return {
    kind: 'watch_progress',
    summary: `任务 ${sid} 正在推进（${task.status}），可持续观测直至进入 review 或终态。`,
    commands: [
      `aap status ${sid} --watch`,
      `aap task watch ${sid} --until-terminal --json`,
    ],
  };
}
