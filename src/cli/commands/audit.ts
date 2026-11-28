import { flagNonNegativeInt, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  AUDIT_FAIL_PENALTY,
  AUDIT_WARN_PENALTY,
  DEFAULT_AUDIT_MAX_LINES,
  runAudit,
  type AuditCheck,
  type AuditReport,
} from '../audit.ts';
import { resolveRepoRoot } from '../update-engine.ts';

const STATUS_LABEL: Readonly<Record<AuditCheck['status'], string>> = {
  ok: 'OK',
  warn: 'WARN',
  fail: 'FAIL',
};

const OVERALL_LABEL: Readonly<Record<AuditReport['status'], string>> = {
  convergent: '收敛',
  warning: '有欠账（可收敛）',
  drifted: '已漂移',
};

/**
 * `aap audit [--max-lines N] [--json]` — 离线架构健康度与收敛性量化审计。
 *
 * 纯离线读取仓库源码与本机记忆库，输出 `{ ok, score, status, checks, oversizedFiles }`。
 * 退出码只反映「审计执行是否成功」（0），不反映审计结论：
 * drifted 是审计结果而不是 CLI 故障，脚本应读 `status` / `ok` 字段判定。
 */
export async function runAuditCommand(ctx: CliContext, args: ParsedArgs): Promise<number> {
  const maxLines = flagNonNegativeInt(args, 'max-lines', { min: 1 });
  const report = await runAudit({
    repoRoot: resolveRepoRoot(ctx.env),
    ...(maxLines === undefined ? {} : { maxLines }),
    env: ctx.env,
  });

  const table = renderTable(
    ['检查项', '状态', '摘要'],
    report.checks.map(c => [c.name, STATUS_LABEL[c.status], c.summary]),
  );
  const oversized = report.oversizedFiles.length === 0
    ? `超大文件（> ${report.maxLines} 行）：无`
    : [
      `超大文件（> ${report.maxLines} 行，共 ${report.oversizedFiles.length} 个）：`,
      renderTable(
        ['文件', '行数'],
        report.oversizedFiles.map(f => [f.path, String(f.lines)]),
      ),
    ].join('\n');
  const lines = [
    `AAP 架构审计（${report.repoRoot}）：${OVERALL_LABEL[report.status]} · ${report.score}/100 · ok=${String(report.ok)}`,
    table,
    oversized,
    `判定口径：每条红线 fail 扣 ${AUDIT_FAIL_PENALTY} 分且整体 drifted；每项 warn 扣 ${AUDIT_WARN_PENALTY} 分；全 ok 为 convergent 100 分。`,
    `默认行数上限 ${DEFAULT_AUDIT_MAX_LINES}，可用 --max-lines N 覆盖。`,
  ];

  emitResult(ctx, report, lines.join('\n'));
  return EXIT_OK;
}
