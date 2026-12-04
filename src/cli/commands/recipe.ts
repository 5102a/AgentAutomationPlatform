import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CliUsageError, flagEnum, flagString, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';

interface KernelModule {
  openStateKernel(opts?: { env?: NodeJS.ProcessEnv }): {
    listRecipes(opts?: { domain?: string }): Array<{
      name: string;
      domain: string;
      description: string;
      version: number;
      successCount: number;
      failureStreak: number;
      disabled: boolean;
      steps: unknown[];
    }>;
    getRecipe(name: string): Record<string, unknown> | null;
    saveRecipe(input: {
      name: string;
      domain: string;
      description?: string;
      steps: unknown[];
      paramsSchema?: Record<string, unknown>;
      assertions?: unknown[];
    }): Record<string, unknown>;
    deleteRecipe(name: string): boolean;
    listPolicyRules(opts?: { domain?: string }): Array<{
      ruleId: string;
      domain: string;
      matchPattern: string;
      action: string;
      riskLevel: string;
      description: string;
    }>;
    close(): void;
  };
  compileRecipeFromTraceEvents(events: unknown[], opts?: { domain?: string }): unknown[];
}

async function loadKernelModule(): Promise<KernelModule> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', '..', 'mcp', 'shared', 'state-kernel.mjs'),
    join(homedir(), '.local', 'share', 'aap', 'updates', 'current', 'mcp', 'shared', 'state-kernel.mjs'),
  ];
  for (const file of candidates) {
    try {
      return await import(pathToFileURL(file).href) as KernelModule;
    } catch {}
  }
  throw new Error('找不到 mcp/shared/state-kernel.mjs，请先执行 aap update --source local 同步共享层。');
}

export async function runRecipeCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const mod = await loadKernelModule();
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
      const dataDir = ctx.env.AAP_DATA_DIR?.trim() || ctx.env.AAP_HOME?.trim() || join(homedir(), '.local', 'share', 'aap');
      const traceFile = domain === 'desktop'
        ? join(dataDir, 'mcp', 'computer_use', 'traces', `${traceId}.jsonl`)
        : join(dataDir, 'mcp', 'browser_task', 'browser-recovery', 'traces', `${traceId}.jsonl`);
      const raw = await readFile(traceFile, 'utf8');
      const events = raw.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const steps = mod.compileRecipeFromTraceEvents(events, { domain });
      if (steps.length === 0) {
        throw new CliUsageError(`Trace ${traceId} 中未提取到可回放的确定性步骤。`);
      }
      const saved = kernel.saveRecipe({ name, domain, description, steps });
      emitResult(ctx, { ok: true, recipe: saved, extractedSteps: steps.length }, `已从 Trace ${traceId} 编译并保存配方：${name}（${steps.length} 步）`);
      return EXIT_OK;
    }

    if (sub === 'remove' || sub === 'delete') {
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
