import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  CliUsageError,
  flagBool,
  flagInt,
  flagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_ERROR, EXIT_OK, renderTable, shortId } from '../format.ts';
import { detectWorkspaceContext } from './run.ts';
import {
  buildDeliverTemplate,
  executeDeliverPlan,
  validateDeliverPlan,
  writeDeliverReportFile,
} from '../deliver-engine.ts';

/**
 * `aap deliver` — 复杂任务（如前后端全栈 / 多模块）DAG 编排、契约接力、自动合流与端到端验收：
 * - `aap deliver init "<目标>" [--template fullstack|modular] [--out <plan.json>] [--json]`
 * - `aap deliver --plan <plan.json|-> [--integrate] [--target-branch <branch>] [--auto-accept] [--no-learn] [--dry-run] [--concurrency N] [--timeout-ms N] [--report <file.md>] [--json]`
 */
export async function runDeliverCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  if (action === 'init') {
    const goal = rest.join(' ').trim();
    if (!goal) {
      throw new CliUsageError('请提供复杂任务目标。示例：aap deliver init "实现任务看板前后端功能" --template fullstack --out plan.json');
    }
    const rawTemplate = (flagString(args, 'template') ?? 'fullstack').trim().toLowerCase();
    if (rawTemplate !== 'fullstack' && rawTemplate !== 'modular') {
      throw new CliUsageError(`未知模板类型：${rawTemplate}，支持：fullstack、modular`);
    }
    const workspace = await detectWorkspaceContext(process.cwd());
    const plan = await buildDeliverTemplate(goal, rawTemplate, workspace);
    const outPath = flagString(args, 'out')?.trim();
    if (outPath) {
      const absOut = resolve(outPath);
      await writeFile(absOut, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
      emitResult(ctx, { ok: true, file: absOut, plan }, `已生成 DAG 交付计划模板：${absOut}`);
    } else {
      emitResult(ctx, { ok: true, plan }, `${JSON.stringify(plan, null, 2)}`);
    }
    return EXIT_OK;
  }

  const planPath = flagString(args, 'plan')?.trim() || (action && !action.startsWith('--') ? action : undefined);
  if (!planPath) {
    throw new CliUsageError(
      '必须通过 --plan <plan.json|-> 指定交付计划，或运行 aap deliver init "<目标>" 生成模板。',
    );
  }

  let rawParsed: unknown;
  try {
    const rawText = planPath === '-'
      ? (ctx.stdin ? await ctx.stdin() : '')
      : await readFile(planPath, 'utf8');
    rawParsed = JSON.parse(rawText);
  } catch (error) {
    throw new CliUsageError(`无法读取交付计划 ${planPath}：${error instanceof Error ? error.message : String(error)}`);
  }

  let validated;
  try {
    validated = validateDeliverPlan(rawParsed);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }

  const concurrency = flagInt(args, 'concurrency');
  if (concurrency !== undefined && (concurrency < 1 || concurrency > 16)) {
    throw new CliUsageError(`--concurrency 必须在 1..16 之间，收到：${concurrency}`);
  }
  const timeoutMs = flagInt(args, 'timeout-ms');
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    throw new CliUsageError(`--timeout-ms 需要正整数，收到：${timeoutMs}`);
  }

  // --report <file.md>：把结构化 Markdown 端到端交付报告落盘，dry-run 下同样生成计划预览报告。
  // 取值在开跑前校验，避免整单交付跑完才因参数笔误报错。
  const reportPath = flagString(args, 'report', 'Markdown 报告文件路径')?.trim();
  if (args.flags.report !== undefined && !reportPath) {
    throw new CliUsageError('--report 需要非空的 Markdown 文件路径，示例：--report ./deliver-report.md');
  }

  const result = await executeDeliverPlan(ctx, validated.plan, validated.order, {
    dryRun: flagBool(args, 'dry-run', false),
    autoAccept: !flagBool(args, 'no-auto-accept', false),
    integrate: flagBool(args, 'integrate', false),
    ...(flagString(args, 'target-branch') ? { targetBranch: flagString(args, 'target-branch')!.trim() } : {}),
    // 收口后自动沉淀经验默认开启，--no-learn 显式关闭（--learn 保留向后兼容，语义仍是开启）。
    learn: !flagBool(args, 'no-learn', false),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });

  // 报告在交付结果确定后落盘。写盘失败不回滚已完成的交付，但要在回执里如实标出，
  // 否则调用方会以为自己拿到了报告文件。
  let reportFile: string | undefined;
  let reportError: string | undefined;
  if (reportPath) {
    try {
      reportFile = await writeDeliverReportFile(reportPath, result);
    } catch (error) {
      reportError = `交付已完成，但写入报告 ${reportPath} 失败：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  const table = renderTable(
    ['节点', '状态', '任务 ID', '候选 SHA', '耗时(s)', '说明'],
    result.nodes.map(n => [
      n.id,
      n.status,
      n.taskId ? shortId(n.taskId, 12) : '-',
      n.candidateSha ? n.candidateSha.slice(0, 10) : '-',
      (n.durationMs / 1000).toFixed(1),
      n.error ? `错误: ${n.error.slice(0, 48)}` : (n.summary?.slice(0, 48) ?? n.title),
    ]),
  );

  const lines = [
    `DAG 端到端交付${result.dryRun ? '（dry-run）' : ''}：${result.title}（${result.ok ? '成功' : '失败'}）`,
    `仓库：${result.repository} | 拓扑：${result.order.join(' -> ')}`,
    table,
  ];
  if (result.integration) {
    lines.push(
      `集成合流：${result.integration.ok ? '通过' : '失败'}`
      + (result.integration.integrationSha ? `（HEAD=${result.integration.integrationSha.slice(0, 12)}）` : '')
      + (result.integration.error ? `\n原因：${result.integration.error}` : ''),
    );
  }
  if (result.learnedMemories !== undefined) {
    lines.push(`自动沉淀经验：${result.learnedMemories} 条`);
  } else if (!result.learnEnabled) {
    lines.push('自动沉淀经验：已关闭（--no-learn）');
  }
  if (reportFile) {
    lines.push(`交付报告：${reportFile}`);
  } else if (reportError) {
    lines.push(`交付报告：写入失败（${reportError}）`);
  }

  const payload = {
    ...result,
    ...(reportFile ? { reportFile } : {}),
    ...(reportError ? { reportError } : {}),
  };
  emitResult(ctx, payload, lines.join('\n'));
  if (reportError) {
    ctx.stderr.write(`${reportError}\n`);
    return EXIT_ERROR;
  }
  return result.ok ? EXIT_OK : EXIT_ERROR;
}
