import type { ApprovalKind, ApprovalStatus, TaskStatus } from '@aap/sdk';

// 工作台里同一状态在多处出现（任务列表、任务树、Trace 钻取、收件箱），
// 文案只留一份，避免一处改了另一处还显示旧说法。
export const taskStatusLabels: Record<TaskStatus, string> = {
  queued: '待执行',
  running: '进行中',
  review: '待你验收',
  delivered: '已交付',
  rejected: '已退回',
  failed: '失败',
};

export const approvalKindLabels: Record<ApprovalKind, string> = {
  direction: '方向决策',
  budget: '预算审批',
  external_action: '外部动作',
  delivery: '交付确认',
};

export const approvalStatusLabels: Record<ApprovalStatus, string> = {
  pending: '待决定',
  approved: '已批准',
  rejected: '已退回',
  cancelled: '已撤销',
};
