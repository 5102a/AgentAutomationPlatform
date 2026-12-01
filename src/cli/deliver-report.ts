import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { DeliverExecutionResult } from './deliver-types.ts';

/** 把任意文本压成可安全放进 Markdown 表格单元格的单行片段。 */
function markdownCell(value: string, maxLength = 200): string {
  const flattened = value.replace(/\r?\n/g, ' ⏎ ').replace(/\|/g, '\\|').trim();
  if (flattened.length <= maxLength) return flattened;
  return `${flattened.slice(0, maxLength)}…`;
}

/** 代码围栏内使用的多行文本：命中 ``` 时改成更长的围栏，避免提前闭合。 */
function markdownFenceBlock(value: string): string {
  const body = value.replace(/\r\n/g, '\n').trimEnd();
  const fence = body.includes('```') ? '````' : '```';
  return [fence, body, fence].join('\n');
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * 把 `aap deliver` 的执行结果渲染为结构化 Markdown 端到端交付报告。
 *
 * 报告为纯函数输出，不含时间戳与随机数：同一份 `DeliverExecutionResult` 始终生成同一份文本，
 * 便于调用方比对、入库与在 CI 中做快照回归。
 */
export function formatDeliverReportMarkdown(result: DeliverExecutionResult): string {
  const verifyCount = result.integration?.verifyResults.length ?? 0;
  const lines: string[] = [
    `# ${result.dryRun ? 'AAP DAG 交付计划预览（dry-run）' : 'AAP DAG 端到端交付报告'}：${result.title}`,
    '',
    '## 概要',
    '',
    '| 项目 | 内容 |',
    '| --- | --- |',
    `| 总体结果 | ${result.ok ? '✅ 成功' : '❌ 失败'} |`,
    `| 执行模式 | ${result.dryRun ? 'dry-run（仅预览，不派单）' : '实跑'} |`,
    `| 仓库 | \`${result.repository}\` |`,
    `| 仓库根目录 | \`${result.repoRoot}\` |`,
    `| 基线提交 | ${result.baseCommit ? `\`${result.baseCommit}\`` : '（未解析到基线，按各节点当前 HEAD）'} |`,
    `| 总耗时 | ${formatDuration(result.totalDurationMs)} (${result.totalDurationMs}ms) |`,
    `| 节点 | ${result.nodes.filter(n => n.ok).length}/${result.nodes.length} 成功 |`,
    `| 复用节点 | ${result.resumedNodes && result.resumedNodes.length > 0
      ? `${result.resumedNodes.length} 个：${result.resumedNodes.map(id => `\`${id}\``).join(', ')}`
      : '（无）'} |`,
    `| 沉淀经验 | ${result.learnEnabled
      ? (result.learnedMemories !== undefined ? `${result.learnedMemories} 条` : '已开启（无沉淀）')
      : '已关闭（--no-learn）'} |`,
  ];

  lines.push(
    '',
    '## 拓扑顺序',
    '',
    result.order.length > 0 ? result.order.map(id => `\`${id}\``).join(' → ') : '（空）',
    '',
    '## 节点明细',
    '',
    '| 节点 | 状态 | taskId | candidateSha | 耗时 | 改动文件 | 摘要 / 错误 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );

  for (const node of result.nodes) {
    const changed = node.changedFiles && node.changedFiles.length > 0
      ? `${node.changedFiles.length} 个：${node.changedFiles.join(', ')}`
      : '-';
    const note = node.error ? `❌ ${node.error}` : (node.summary ?? node.title);
    lines.push([
      `| ${markdownCell(node.id, 60)}`,
      `${node.ok ? '✅' : '⚠️'} ${node.status}${node.resumed ? '（复用上一轮）' : ''}${node.autoAccepted ? '（已自动验收）' : ''}${
        node.attempts !== undefined && node.attempts > 1 ? `（${node.attempts}次尝试）` : ''
      }`,
      node.taskId ? `\`${node.taskId}\`` : '-',
      node.candidateSha ? `\`${node.candidateSha}\`` : '-',
      formatDuration(node.durationMs),
      markdownCell(changed),
      markdownCell(note),
    ].join(' | ') + ' |');
  }

  const changedFiles = [...new Set(result.nodes.flatMap(n => n.changedFiles ?? []))];
  if (changedFiles.length > 0) {
    lines.push('', '## 全部改动文件', '', ...changedFiles.map(file => `- \`${file}\``));
  }

  lines.push('', '## 集成合流与 finalVerify', '');
  if (!result.integration) {
    lines.push(
      result.dryRun
        ? 'dry-run 未执行合流（不修改仓库）。'
        : '未执行集成合流（未传 `--integrate`，或存在未成功交付节点）。',
    );
  } else {
    const integration = result.integration;
    lines.push(
      '| 项目 | 内容 |',
      '| --- | --- |',
      `| 合流结果 | ${integration.ok ? '✅ 通过' : '❌ 失败'} |`,
      `| 合流基线 | \`${integration.baseCommit}\` |`,
      `| 目标分支 | ${integration.targetBranch ? `\`${integration.targetBranch}\`` : '（当前分支）'} |`,
      ...(integration.mergeQueueItemId ? [`| 合流队列单号 | \`${integration.mergeQueueItemId}\` |`] : []),
      `| 合流后 HEAD | ${integration.integrationSha ? `\`${integration.integrationSha}\`` : '（未生成）'} |`,
      `| 合流节点 | ${integration.mergedNodes.length > 0
        ? integration.mergedNodes.map(m => `${m.id}@${m.candidateSha.slice(0, 12)}`).join(', ')
        : '（无）'} |`,
      `| 验收命令 | ${verifyCount} 条 |`,
    );
    if (integration.error) {
      lines.push('', `**合流失败原因**：${integration.error}`);
    }
    if (verifyCount > 0) {
      lines.push(
        '',
        '| # | 验收命令 | 结果 | exitCode |',
        '| --- | --- | --- | --- |',
        ...integration.verifyResults.map((v, index) => (
          `| ${index + 1} | ${markdownCell(v.command, 160)} | ${v.ok ? '✅ 通过' : '❌ 失败'} | ${v.exitCode} |`
        )),
      );
      for (const [index, v] of integration.verifyResults.entries()) {
        const tail = v.outputTail.trim();
        lines.push(
          '',
          `### finalVerify #${index + 1}：\`${markdownCell(v.command, 160)}\``,
          '',
          tail ? markdownFenceBlock(tail) : '（无输出）',
        );
      }
    }
  }

  lines.push('', '## 沉淀经验', '', result.learnEnabled
    ? `本次共沉淀 ${result.learnedMemories ?? 0} 条经验（各节点自学习 + 整单 DAG 编排经验）。`
    : '本次未沉淀经验（`--no-learn` 显式关闭）。', '');

  return lines.join('\n');
}

/** 把 Markdown 报告写入指定路径（自动创建父目录），返回绝对路径。 */
export async function writeDeliverReportFile(
  outPath: string,
  result: DeliverExecutionResult,
): Promise<string> {
  const absPath = resolve(outPath);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, formatDeliverReportMarkdown(result), 'utf8');
  return absPath;
}
