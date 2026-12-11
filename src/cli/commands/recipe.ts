import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveBrowserConfigPath, resolveComputerConfigPath } from '../aap-home.ts';
import { assertAllowedFlags, CliUsageError, flagBool, flagEnum, flagString, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  loadSharedModule,
  type AtomicFsModule,
  type StateKernelModule,
} from '../shared-loader.ts';

const VALID_TRACE_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const RECIPE_ALLOWED_FLAGS: Readonly<Record<string, readonly string[]>> = {
  list: ['domain', 'origin', 'all'],
  show: [],
  save: ['domain', 'steps', 'description'],
  'compile-from-trace': ['name', 'domain', 'description', 'merge', 'dry-run'],
  prune: ['dry-run'],
  approve: ['reject'],
  'policy-mode': [],
  'policy-set': ['domain', 'pattern', 'action', 'risk', 'description', 'disable', 'remove'],
  reconcile: ['effect'],
  remove: [],
  policies: ['domain', 'all'],
};

export async function runRecipeCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const allowed = RECIPE_ALLOWED_FLAGS[sub];
  if (!allowed) {
    throw new CliUsageError(`未知 recipe 子命令：${sub}。可用：list | show | save | compile-from-trace | prune | remove | policies | policy-set | approve | reconcile | policy-mode`);
  }
  assertAllowedFlags(args, allowed, `aap recipe ${sub}`);
  const mod = await loadSharedModule<StateKernelModule>('state-kernel.mjs', ctx.env);

  if (sub === 'compile-from-trace') {
    const traceId = rest[0]?.trim();
    const dryRun = flagBool(args, 'dry-run', false);
    const name = flagString(args, 'name')?.trim();
    const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const) ?? 'desktop';
    const description = flagString(args, 'description') ?? `Compiled from trace ${traceId}`;
    if (!traceId || (!dryRun && !name)) {
      throw new CliUsageError('用法：aap recipe compile-from-trace <traceId> --name <recipeName> [--domain desktop|browser] [--merge] [--dry-run]');
    }
    if (!VALID_TRACE_ID.test(traceId)) {
      throw new CliUsageError(`非法的 traceId：${traceId}`);
    }
    const traceFile = domain === 'desktop'
      ? join(dirname(resolveComputerConfigPath(ctx.env)), 'traces', `${traceId}.jsonl`)
      : join(dirname(resolveBrowserConfigPath(ctx.env)), 'browser-recovery', 'traces', `${traceId}.jsonl`);
    try {
      await access(traceFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new CliUsageError(`Trace 文件不存在（ENOENT）：${traceFile}`);
      }
      throw err;
    }
    const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', ctx.env);
    const { entries: events } = await atomicFs.readJsonlTolerant(traceFile);
    const artifact = mod.compileRecipeArtifactFromTraceEvents(events, { domain });
    if (artifact.steps.length === 0) {
      throw new CliUsageError(`Trace ${traceId} 中未提取到可回放的确定性步骤。`);
    }
    if (dryRun) {
      emitResult(
        ctx,
        {
          ok: true, dryRun: true, traceId, domain, ...(name ? { name } : {}), description,
          steps: artifact.steps, extractedSteps: artifact.steps.length, requiredParams: artifact.requiredParams,
          paramsSchema: artifact.paramsSchema, assertions: artifact.assertions, assertionsCount: artifact.assertions.length, warnings: artifact.warnings,
        },
        `[dry-run] 已从 Trace ${traceId} 预演编译配方（未写入 aap.db）：${artifact.steps.length} 步，${artifact.requiredParams.length} 个参数，${artifact.assertions.length} 条断言`,
      );
      return EXIT_OK;
    }
    const mergeSimilar = flagBool(args, 'merge', false);
    const kernel = mod.openStateKernel({ env: ctx.env });
    try {
      const saved = kernel.saveRecipe({
        name: name!, domain, description, steps: artifact.steps,
        paramsSchema: artifact.paramsSchema, assertions: artifact.assertions, mergeSimilar,
      });
      emitResult(
        ctx,
        {
          ok: true, recipe: saved, extractedSteps: artifact.steps.length,
          requiredParams: artifact.requiredParams, assertionsCount: artifact.assertions.length, warnings: artifact.warnings,
        },
        `已从 Trace ${traceId} 编译并保存配方：${String(saved.name || name)}（${artifact.steps.length} 步，${artifact.requiredParams.length} 个参数，${artifact.assertions.length} 条断言）`,
      );
      return EXIT_OK;
    } finally {
      kernel.close();
    }
  }

  const kernel = mod.openStateKernel({ env: ctx.env });
  try {
    if (sub === 'list') {
      const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const);
      const origin = flagString(args, 'origin');
      const includeArchived = flagBool(args, 'all', false);
      const recipes = kernel.listRecipes({ ...(domain ? { domain } : {}), ...(origin ? { origin } : {}), includeArchived });
      const table = recipes.length === 0
        ? '当前尚未保存任何确定性配方（Recipe）。可用 `aap recipe save` 或 `aap recipe compile-from-trace` 创建。'
        : renderTable(
            ['名称', '域', '版本', '健康分', '成功', '状态', '说明'],
            recipes.map(r => [
              r.name,
              r.domain,
              `v${r.version}`,
              `${r.healthScore ?? 100}`,
              String(r.successCount),
              r.disabled ? '熔断' : (r.archived ? '归档' : '活跃'),
              r.description || r.origin || '-',
            ]),
          );
      emitResult(ctx, { ok: true, count: recipes.length, recipes }, table);
      return EXIT_OK;
    }

    if (sub === 'show') {
      const name = rest[0]?.trim();
      if (!name) throw new CliUsageError('用法：aap recipe show <name>');
      const rec = kernel.getRecipe(name);
      if (!rec) throw new CliUsageError(`未找到配方：${name}`);
      emitResult(ctx, { ok: true, recipe: rec }, JSON.stringify(rec, null, 2));
      return EXIT_OK;
    }

    if (sub === 'save') {
      const name = rest[0]?.trim();
      const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const);
      const stepsRaw = flagString(args, 'steps');
      const description = flagString(args, 'description') ?? '';
      if (!name || !domain || !stepsRaw) {
        throw new CliUsageError('用法：aap recipe save <name> --domain browser|desktop --steps <JSON数组> [--description <说明>]');
      }
      let steps: unknown[];
      try {
        const parsed = JSON.parse(stepsRaw);
        if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('steps 必须为非空数组');
        steps = parsed;
      } catch (e) {
        throw new CliUsageError(`--steps JSON 解析失败：${e instanceof Error ? e.message : String(e)}`);
      }
      const saved = kernel.saveRecipe({ name, domain, description, steps });
      emitResult(ctx, { ok: true, recipe: saved }, `已保存确定性配方：${name} (${domain}, ${steps.length} 步)`);
      return EXIT_OK;
    }

    if (sub === 'prune') {
      const dryRun = flagBool(args, 'dry-run', false);
      const report = kernel.pruneRecipes({ dryRun });
      emitResult(
        ctx,
        { ok: true, ...report },
        `${dryRun ? '[dry-run] ' : ''}Recipe JIT 维护完成：归档 ${report.archived.length} 条、清理 ${report.deleted.length} 条（当前活跃 ${report.activeCount} / 归档 ${report.archivedCount} / 熔断 ${report.disabledCount}）`,
      );
      return EXIT_OK;
    }

    if (sub === 'approve') {
      const approvalId = rest[0]?.trim();
      if (!approvalId) throw new CliUsageError('用法：aap recipe approve <approvalId> [--reject]');
      const reject = flagBool(args, 'reject', false);
      const res = kernel.decideApproval(approvalId, reject ? 'reject' : 'approve_once', { actor: 'human_cli', env: ctx.env });
      if (!res.ok) throw new CliUsageError(`审批处理失败（${res.code ?? 'ERROR'}）：${res.message ?? approvalId}`);
      const scopeSummary = typeof res.approval?.grantScopeSummary === 'string' && res.approval.grantScopeSummary
        ? `\n授权点位范围：\n${res.approval.grantScopeSummary}` : '';
      emitResult(ctx, res, `已由人类终端${reject ? '拒绝' : '批准'}审批票据：${approvalId}${scopeSummary}`);
      return EXIT_OK;
    }

    if (sub === 'policy-set') {
      const ruleId = rest[0]?.trim();
      if (!ruleId) throw new CliUsageError('用法：aap recipe policy-set <ruleId> --pattern <正则> --action <allow|require_approval|require_human_approval|deny> [--domain all|browser|desktop] [--risk low|medium|high|critical] [--description <说明>] [--disable|--remove]');
      if (flagBool(args, 'remove', false)) {
        const deleted = kernel.deletePolicyRule(ruleId);
        emitResult(ctx, { ok: true, ruleId, deleted }, deleted ? `已删除策略规则：${ruleId}` : `策略规则不存在：${ruleId}`);
        return EXIT_OK;
      }
      const existing = kernel.listPolicyRules({ includeDisabled: true }).find(r => r.ruleId === ruleId);
      const matchPattern = flagString(args, 'pattern') ?? existing?.matchPattern;
      if (!matchPattern) throw new CliUsageError('新增策略规则必须提供 --pattern <正则>');
      const domain = flagEnum(args, 'domain', ['all', 'browser', 'desktop'] as const) ?? (existing?.domain as 'all' | 'browser' | 'desktop' | undefined) ?? 'all';
      const actionVal = flagEnum(args, 'action', ['allow', 'require_approval', 'require_human_approval', 'deny'] as const) ?? (existing?.action as 'allow' | 'require_approval' | 'require_human_approval' | 'deny' | undefined) ?? 'require_approval';
      const riskLevel = flagEnum(args, 'risk', ['low', 'medium', 'high', 'critical'] as const) ?? (existing?.riskLevel as 'low' | 'medium' | 'high' | 'critical' | undefined) ?? 'high';
      const description = flagString(args, 'description') ?? existing?.description ?? '';
      const enabled = !flagBool(args, 'disable', false);
      kernel.upsertPolicyRule({ ruleId, domain, matchPattern, action: actionVal, riskLevel, description, enabled });
      emitResult(ctx, { ok: true, rule: { ruleId, domain, matchPattern, action: actionVal, riskLevel, description, enabled } }, `已更新策略规则：${ruleId} (${domain}/${actionVal}/${riskLevel}${enabled ? '' : '/已禁用'})`);
      return EXIT_OK;
    }

    if (sub === 'reconcile') {
      const operationId = rest[0]?.trim();
      const effect = flagEnum(args, 'effect', ['applied', 'not_dispatched'] as const);
      if (!operationId || !effect) throw new CliUsageError('用法：aap recipe reconcile <operationId> --effect <applied|not_dispatched>');
      try {
        const operation = kernel.transitionOperation(operationId, { state: effect, effect });
        emitResult(ctx, { ok: true, actor: 'human_cli', operation }, `已由人类终端确认操作 ${operationId} 终态：${effect}`);
        return EXIT_OK;
      } catch (err) {
        if ((err as { code?: string })?.code === 'OPERATION_NOT_FOUND') throw new CliUsageError(`操作记录不存在：${operationId}`);
        throw err;
      }
    }

    if (sub === 'policy-mode') {
      const next = rest[0]?.trim();
      if (!next) {
        const mode = kernel.getApprovalPolicyMode(ctx.env);
        emitResult(ctx, { ok: true, mode }, `当前审批安全模式：${mode}（standard=允许对话接力，strict=强制人类 Elicitation/CLI 确认）`);
        return EXIT_OK;
      }
      if (next !== 'standard' && next !== 'strict') {
        throw new CliUsageError('用法：aap recipe policy-mode [standard|strict]');
      }
      const mode = kernel.setApprovalPolicyMode(next);
      emitResult(ctx, { ok: true, mode }, `已切换审批安全模式为：${mode}`);
      return EXIT_OK;
    }

    if (sub === 'remove') {
      const name = rest[0]?.trim();
      if (!name) throw new CliUsageError('用法：aap recipe remove <name>');
      const deleted = kernel.deleteRecipe(name);
      emitResult(ctx, { ok: true, name, deleted }, deleted ? `已删除配方：${name}` : `配方不存在：${name}`);
      return EXIT_OK;
    }

    if (sub === 'policies') {
      const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const);
      const includeDisabled = flagBool(args, 'all', false);
      const policies = kernel.listPolicyRules({ ...(domain ? { domain } : {}), includeDisabled });
      const table = renderTable(
        ['规则 ID', '域', '动作', '风险', '状态', '说明'],
        policies.map(p => [p.ruleId, p.domain, p.action, p.riskLevel, p.enabled === false ? '禁用' : '启用', p.description]),
      );
      emitResult(ctx, { ok: true, policies }, table);
      return EXIT_OK;
    }

    throw new CliUsageError(`未知 recipe 子命令：${sub}。可用：list | show | save | compile-from-trace | prune | remove | policies | policy-set | approve | reconcile | policy-mode`);
  } finally {
    kernel.close();
  }
}
