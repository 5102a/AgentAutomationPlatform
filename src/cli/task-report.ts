import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TaskDetail, TraceTreeSnapshotView } from '@aap/sdk';
import type { CliContext } from './context.ts';
import { shortId } from './format.ts';
import { buildTaskNextAction, type AgentNextAction } from './next-action.ts';

export interface TaskDeliveryReport {
  readonly generatedAt: string;
  readonly task: {
    readonly id: string;
    readonly title: string;
    readonly workflow: string;
    readonly status: string;
    readonly version: number;
    readonly updatedAt: string;
  };
  readonly goal: TaskDetail['task']['goal'] | null;
  readonly metrics: {
    readonly totalDurationMs: number;
    readonly retryCount: number;
    readonly deferCount: number;
    readonly failedStepCount: number;
    readonly totalTokens: number;
    readonly actualLlmCost: number;
  };
  readonly steps: readonly {
    readonly key: string;
    readonly status: string;
    readonly attempt: number;
    readonly error: string | null;
  }[];
  readonly delivery: TaskDetail['delivery'];
  readonly previewSummary: string | null;
  readonly nextAction: AgentNextAction;
}

export async function collectTaskReport(
  ctx: CliContext,
  taskId: string,
  preloadedDetail?: TaskDetail,
): Promise<TaskDeliveryReport> {
  const [detail, trace] = await Promise.all([
    preloadedDetail ? Promise.resolve(preloadedDetail) : ctx.client.getTask(taskId, ctx.signal),
    ctx.client.getTraceTree(taskId, {}, ctx.signal).catch((): TraceTreeSnapshotView | null => null),
  ]);

  let previewSummary: string | null = null;
  if (detail.delivery?.sha256) {
    const preview = await ctx.client.getTaskPreview(detail.task.id, detail.task.version, ctx.signal).catch(() => null);
    if (preview && (preview.contentType.includes('json') || preview.contentType.startsWith('text/'))) {
      previewSummary = new TextDecoder('utf-8').decode(preview.bytes).slice(0, 2000);
    }
  }

  const currentSteps = detail.steps
    .filter(s => s.version === detail.task.version)
    .map(s => ({ key: s.key, status: s.status, attempt: s.attempt, error: s.error ?? null }));

  const exec = trace?.executionSummary;
  return {
    generatedAt: new Date().toISOString(),
    task: {
      id: detail.task.id,
      title: detail.task.title,
      workflow: detail.task.workflow,
      status: detail.task.status,
      version: detail.task.version,
      updatedAt: detail.task.updatedAt,
    },
    goal: detail.task.goal ?? null,
    metrics: {
      totalDurationMs: exec?.totalDurationMs ?? 0,
      retryCount: exec?.retryCount ?? 0,
      deferCount: exec?.deferCount ?? 0,
      failedStepCount: exec?.failedStepCount ?? currentSteps.filter(s => s.status === 'failed').length,
      totalTokens: exec?.totalTokens ?? 0,
      actualLlmCost: exec?.actualLlmCost ?? 0,
    },
    steps: currentSteps,
    delivery: detail.delivery ?? null,
    previewSummary,
    nextAction: buildTaskNextAction(detail),
  };
}

export function renderTaskReportMarkdown(report: TaskDeliveryReport): string {
  const lines: string[] = [
    `# AAP 端到端交付报告：${report.task.title}`,
    '',
    `- **任务 ID**：\`${report.task.id}\`（短前缀 \`${shortId(report.task.id, 12)}\`）`,
    `- **工作流**：\`${report.task.workflow}\``,
    `- **状态 / 版本**：\`${report.task.status}\` · \`v${report.task.version}\``,
    `- **更新时间**：${report.task.updatedAt}`,
    `- **报告生成时间**：${report.generatedAt}`,
  ];

  if (report.goal?.objective) {
    lines.push('', '## 目标与验收标准', '', `- **目标**：${report.goal.objective}`);
    for (const item of report.goal.acceptance ?? []) {
      lines.push(`- [ ] ${item}`);
    }
  }

  lines.push(
    '',
    '## 执行指标',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    `| 总耗时 | ${(report.metrics.totalDurationMs / 1000).toFixed(2)}s (${report.metrics.totalDurationMs}ms) |`,
    `| 重试 / 延期 | ${report.metrics.retryCount} / ${report.metrics.deferCount} |`,
    `| 失败步数 | ${report.metrics.failedStepCount} |`,
    `| Token / LLM 成本 | ${report.metrics.totalTokens} tokens / ${report.metrics.actualLlmCost} |`,
    `| 交付物 SHA-256 | ${report.delivery?.sha256 ? `\`${report.delivery.sha256}\`` : '无'} |`,
  );

  if (report.steps.length > 0) {
    lines.push(
      '',
      '## 步骤明细',
      '',
      '| 步骤 | 状态 | 尝试 | 错误 |',
      '| --- | --- | --- | --- |',
      ...report.steps.map(s => `| ${s.key} | ${s.status} | #${s.attempt} | ${s.error ? s.error.replaceAll('|', '\\|').slice(0, 120) : '-'} |`),
    );
  }

  if (report.previewSummary) {
    lines.push('', '## 交付物摘要', '', '```', report.previewSummary, '```');
  }

  lines.push(
    '',
    `## 下一步建议（\`${report.nextAction.kind}\`）`,
    '',
    report.nextAction.summary,
    '',
    ...report.nextAction.commands.map(cmd => `- \`${cmd}\``),
    '',
  );

  return lines.join('\n');
}

export async function writeTaskReportFile(filePath: string, report: TaskDeliveryReport): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, renderTaskReportMarkdown(report), 'utf8');
}
