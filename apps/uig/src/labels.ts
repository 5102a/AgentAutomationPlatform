import type {
  ApprovalKind,
  ApprovalStatus,
  DevTrackStatus,
  IntegrationBatchStatus,
  TaskStatus,
} from '@aap/sdk';

// 工作台里同一状态在多处出现（任务列表、任务树、Trace 钻取、收件箱），
// 文案只留一份，避免一处改了另一处还显示旧说法。
//
// 这里是**全站状态文案的唯一真相源**：`lib/projection.ts` 以
// `export { taskStatusLabels as TASK_STATUS_LABELS }` 转出同一份对象，
// `dev-tracks-panel.tsx` 的轨道 / 批次文案也从这里导入。新增状态文案请只改本文件，
// 不要在消费端再复制一份 `Record<Status, string>`。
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

/** 并行开发版本（M5）的状态文案；面板与拟人投影共用这一份。 */
export const devTrackStatusLabels: Record<DevTrackStatus, string> = {
  developing: '开发中',
  verifying: '验证中',
  verified: '已验证',
  rework_required: '需返工',
  abandoned: '已放弃',
  integrated: '已集成',
};

/** 集成合流批次的状态文案；六类上线前门禁由面板单独维护，不在这里。 */
export const integrationBatchStatusLabels: Record<IntegrationBatchStatus, string> = {
  pending: '待执行',
  gating: '门禁中',
  merging: '合流中',
  regressing: '全量回归中',
  ready_for_release: '等待人工发版',
  released: '已上线',
  failed: '失败',
  aborted: '已中止',
};
