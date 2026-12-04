import { dirname, join } from 'node:path';
import { resolveBrowserConfigPath, resolveComputerConfigPath } from '../aap-home.ts';
import { CliUsageError, flagEnum, flagString, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  loadSharedModule,
  type AtomicFsModule,
  type StateKernelModule,
} from '../shared-loader.ts';

const VALID_TRACE_ID = /^[a-zA-Z0-9_-]{8,80}$/;

export async function runRecipeCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const mod = await loadSharedModule<StateKernelModule>('state-kernel.mjs', ctx.env);
  const kernel = mod.openStateKernel({ env: ctx.env });
  try {
    if (sub === 'list') {
      const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const);
      const recipes = kernel.listRecipes(domain ? { domain } : {});
      const table = recipes.length === 0
        ? '当前尚未保存任何确定性配方（Recipe）。可用 `aap recipe save` 或 `aap recipe compile-from-trace` 创建。'
        : renderTable(
            ['名称', '域', '版本', '成功', '连续失败', '状态', '说明'],
            recipes.map(r => [
              r.name,
              r.domain,
              `v${r.version}`,
              String(r.successCount),
              String(r.failureStreak),
              r.disabled ? '熔断' : '可用',
              r.description || '-',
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

    if (sub === 'compile-from-trace') {
      const traceId = rest[0]?.trim();
      const name = flagString(args, 'name')?.trim();
      const domain = flagEnum(args, 'domain', ['browser', 'desktop'] as const) ?? 'desktop';
      const description = flagString(args, 'description') ?? `Compiled from trace ${traceId}`;
      if (!traceId || !name) {
        throw new CliUsageError('用法：aap recipe compile-from-trace <traceId> --name <recipeName> [--domain desktop|browser]');
      }
      if (!VALID_TRACE_ID.test(traceId)) {
        throw new CliUsageError(`非法的 traceId：${traceId}`);
      }
      const traceFile = domain === 'desktop'
        ? join(dirname(resolveComputerConfigPath(ctx.env)), 'traces', `${traceId}.jsonl`)
        : join(dirname(resolveBrowserConfigPath(ctx.env)), 'browser-recovery', 'traces', `${traceId}.jsonl`);
      const atomicFs = await loadSharedModule<AtomicFsModule>('atomic-fs.mjs', ctx.env);
      const { entries: events } = await atomicFs.readJsonlTolerant(traceFile);
      const steps = mod.compileRecipeFromTraceEvents(events, { domain });
      if (steps.length === 0) {
        throw new CliUsageError(`Trace ${traceId} 中未提取到可回放的确定性步骤。`);
      }
      const saved = kernel.saveRecipe({ name, domain, description, steps });
      emitResult(ctx, { ok: true, recipe: saved, extractedSteps: steps.length }, `已从 Trace ${traceId} 编译并保存配方：${name}（${steps.length} 步）`);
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
      const policies = kernel.listPolicyRules(domain ? { domain } : {});
      const table = renderTable(
        ['规则 ID', '域', '动作', '风险', '说明'],
        policies.map(p => [p.ruleId, p.domain, p.action, p.riskLevel, p.description]),
      );
      emitResult(ctx, { ok: true, policies }, table);
      return EXIT_OK;
    }

    throw new CliUsageError(`未知 recipe 子命令：${sub}。可用：list | show | save | compile-from-trace | remove | policies`);
  } finally {
    kernel.close();
  }
}
