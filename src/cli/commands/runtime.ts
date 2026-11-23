import type { ConcurrencyConfigView, ConcurrencyPointOverrideView, UpsertAutoReleasePolicy } from '@aap/sdk';
import {
  CliUsageError,
  flagBool,
  flagEnum,
  flagNonNegativeInt,
  flagProvided,
  flagString,
  readJsonObjectFlag,
  requireArg,
  requireFlagString,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, renderTable, shortId } from '../format.ts';

/**
 * 运行态控制面命令域（全部经 `@aap/sdk` 调用）：
 * - `aap worker list [--stale-ms N] | drain <workerId> | reap [--stale-ms N]`
 * - `aap plugin list`
 * - `aap policy list | set <workflow> --enabled|--disabled --min-passes N --max-cost N --by <actor> [--require-clean|--no-require-clean] | freeze --by <actor> [--reason <text>] | unfreeze --by <actor> | audit [--task <id>] [--limit N]`
 * - `aap concurrency get | set (--config <json> | --config-file <path> | --mode low|medium|high) | resolve <pointId> [--override <json>]`
 */

/** 档位简写白名单（`custom` 只能经 `--config` 传入，不提供简写）。 */
const CONCURRENCY_SHORTCUT_MODES: readonly ConcurrencyConfigView['mode'][] = ['low', 'medium', 'high'];
/** 服务端 `auto-policies` 的请求体约束：连过门槛 1..100、成本上限非负。 */
const MIN_PASSES_RANGE = { min: 1, max: 100 } as const;
/** 与服务端 `AUTO_POLICY_AUDIT_MAX_LIMIT` 同界，避免把明显越界的值送出去换 4xx。 */
const AUDIT_LIMIT = { min: 1, max: 1000 } as const;

export async function runWorkerCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const staleAfterMs = flagNonNegativeInt(args, 'stale-ms', { min: 1 });
    const view = await ctx.client.listWorkers(staleAfterMs);
    const header = `Worker 汇总：总 ${view.summary.total}（在线 ${view.summary.alive} · 活跃 ${view.summary.active} · 排水 ${view.summary.draining} · 已停 ${view.summary.stopped}）\n`;
    const table = renderTable(
      ['Worker ID', '状态', '存活', '在途/上限', '发行 SHA', '最后心跳'],
      view.workers.map(w => [
        w.workerId,
        w.status,
        w.alive ? 'yes' : 'no',
        `${w.inflight}/${w.maxConcurrency}`,
        shortId(w.releaseSha, 10),
        w.lastHeartbeatAt.slice(0, 19),
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }
  if (sub === 'drain') {
    const id = requireArg(rest[0], 'workerId');
    const view = await ctx.client.drainWorker(id);
    emitResult(ctx, view, `已请求 Worker ${view.workerId} 优雅排水（当前状态 ${view.status}，在途 ${view.inflight}）。`);
    return;
  }
  if (sub === 'reap') {
    const staleAfterMs = flagNonNegativeInt(args, 'stale-ms', { min: 1 });
    const res = await ctx.client.reapDeadWorkers(staleAfterMs);
    emitResult(
      ctx,
      res,
      res.reapedWorkers.length === 0
        ? '回收完成：没有心跳超时的僵尸 Worker。'
        : `回收完成：清理 ${res.reapedWorkers.length} 个失联 Worker（${res.reapedWorkers.join(', ')}），释放 ${res.releasedStepCount} 个租约。`,
    );
    return;
  }
  throw new CliUsageError(`未知 worker 子命令：${sub}。支持：list、drain <workerId>、reap`);
}

export async function runPluginCommand(
  ctx: CliContext,
  action: string | undefined,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub !== 'list') {
    throw new CliUsageError(`未知 plugin 子命令：${sub}。支持：list`);
  }
  const catalog = await ctx.client.listDomainPlugins();
  const lines = [
    `已加载插件（${catalog.plugins.length}）：`,
    renderTable(
      ['插件 ID', '工作流', '类型', '版本', '超时(ms)', '标题'],
      catalog.plugins.map(p => [p.pluginId, p.workflow, p.kind, p.version, String(p.timeoutMs), p.title]),
    ),
  ];
  if (catalog.rejected.length > 0) {
    lines.push(
      '',
      `拒载插件（${catalog.rejected.length}）：`,
      renderTable(
        ['目录', '原因码', '详情'],
        catalog.rejected.map(r => [r.dir, r.reason, r.detail]),
      ),
    );
  }
  emitResult(ctx, catalog, lines.join('\n'));
}

export async function runPolicyCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  if (sub === 'list') {
    const view = await ctx.client.listAutoPolicies();
    const header = `全局一键熔断：${view.globalFreeze ? '已生效（FROZEN）' : '未熔断'}\n`;
    const table = renderTable(
      ['工作流', '启用', '连过门槛', '成本上限', '需洁净验收', '行熔断', '更新人'],
      view.policies.map(p => [
        p.workflow,
        p.enabled ? 'yes' : 'no',
        String(p.minConsecutivePasses),
        String(p.maxCostMinor),
        p.requireCleanVerification ? 'yes' : 'no',
        p.emergencyFreeze ? 'FROZEN' : 'no',
        p.updatedBy,
      ]),
    );
    emitResult(ctx, view, header + table);
    return;
  }
  if (sub === 'set') {
    const workflow = requireArg(rest[0], 'workflow');
    const hasEnabled = flagProvided(args, 'enabled');
    const hasDisabled = flagProvided(args, 'disabled');
    if (hasEnabled && hasDisabled) throw new CliUsageError('--enabled 与 --disabled 不能同时指定。');
    if (!hasEnabled && !hasDisabled) throw new CliUsageError('必须显式指定 --enabled 或 --disabled。');
    const enabled = hasEnabled ? flagBool(args, 'enabled', true) : false;
    const minConsecutivePasses = flagNonNegativeInt(args, 'min-passes', { required: true, ...MIN_PASSES_RANGE });
    const maxCostMinor = flagNonNegativeInt(args, 'max-cost', { required: true });
    const updatedBy = requireFlagString(args, 'by', '操作人标识');
    // `--no-require-clean` / `--require-clean` 是成对开关：显式给出任一侧才下发该字段，
    // 都不给就交给服务端沿用既有值，而不是悄悄写回默认值。
    const requireClean = flagProvided(args, 'no-require-clean')
      ? false
      : flagProvided(args, 'require-clean')
        ? flagBool(args, 'require-clean', true)
        : undefined;
    const emergencyFreeze = flagProvided(args, 'emergency-freeze')
      ? flagBool(args, 'emergency-freeze', true)
      : undefined;
    const body: UpsertAutoReleasePolicy = {
      enabled,
      minConsecutivePasses,
      maxCostMinor,
      updatedBy,
      ...(requireClean !== undefined ? { requireCleanVerification: requireClean } : {}),
      ...(emergencyFreeze !== undefined ? { emergencyFreeze } : {}),
    };
    const saved = await ctx.client.upsertAutoPolicy(workflow, body);
    emitResult(ctx, saved, `已更新自动放行策略：${saved.workflow}（enabled=${saved.enabled}，minPasses=${saved.minConsecutivePasses}，maxCost=${saved.maxCostMinor}）`);
    return;
  }
  if (sub === 'freeze') {
    const updatedBy = requireFlagString(args, 'by', '操作人标识');
    const reason = flagString(args, 'reason');
    const res = await ctx.client.freezeAutoPolicies(updatedBy, reason);
    emitResult(ctx, res, `全局自动放行已一键熔断（受影响策略行：${res.updatedCount}）。`);
    return;
  }
  if (sub === 'unfreeze') {
    const updatedBy = requireFlagString(args, 'by', '操作人标识');
    const res = await ctx.client.unfreezeAutoPolicies(updatedBy);
    emitResult(ctx, res, `已解除全局自动放行熔断（受影响策略行：${res.updatedCount}）。`);
    return;
  }
  if (sub === 'audit') {
    const taskId = flagString(args, 'task');
    const limit = flagNonNegativeInt(args, 'limit', AUDIT_LIMIT);
    const res = await ctx.client.listAutoPolicyAudit({
      ...(taskId ? { taskId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const table = renderTable(
      ['时间', '任务 ID', '版本', '工作流', '裁决', '连过', '原因'],
      res.entries.map(e => [
        e.createdAt.slice(0, 19),
        shortId(e.taskId, 10),
        `v${e.taskVersion}`,
        e.workflow,
        e.decision,
        String(e.consecutivePasses),
        e.reason.slice(0, 50),
      ]),
    );
    emitResult(ctx, res, table);
    return;
  }
  throw new CliUsageError(`未知 policy 子命令：${sub}。支持：list、set、freeze、unfreeze、audit`);
}

export async function runConcurrencyCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'get';
  if (sub === 'get' || sub === 'show') {
    const snap = await ctx.client.getConcurrencyProfile();
    const lines = [
      `并发档位模式：${snap.config.mode}（来源：${snap.source}，更新于 ${snap.updatedAt}）`,
      `已登记点位：${snap.points.length} 个`,
      renderTable(
        ['点位 ID', '项目', '默认策略', '默认 TopK', '候选上限', '标题'],
        snap.points.map(p => [p.id, p.project, p.defaultStrategy, String(p.defaultTopK), String(p.maxCandidates), p.title]),
      ),
    ];
    emitResult(ctx, snap, lines.join('\n'));
    return;
  }
  if (sub === 'set') {
    const mode = flagEnum(args, 'mode', CONCURRENCY_SHORTCUT_MODES, '自定义请用 --config 或 --config-file');
    let config: ConcurrencyConfigView;
    if (mode !== undefined) {
      config = { mode };
    } else {
      const raw = await readJsonObjectFlag(args, 'config', { required: true, stdin: ctx.stdin });
      if (raw === undefined) {
        throw new CliUsageError('必须通过 --config、--config-file 或 --mode 提供并发档位配置。');
      }
      config = raw as unknown as ConcurrencyConfigView;
    }
    const saved = await ctx.client.updateConcurrencyProfile(config);
    emitResult(ctx, saved, `已保存并发档位配置：mode=${saved.config.mode}（更新于 ${saved.updatedAt}）`);
    return;
  }
  if (sub === 'resolve') {
    const pointId = requireArg(rest[0], 'pointId');
    const overrideRaw = await readJsonObjectFlag(args, 'override', { required: false, stdin: ctx.stdin });
    const resolved = await ctx.client.resolveConcurrencyPoint(
      pointId,
      overrideRaw as unknown as ConcurrencyPointOverrideView | undefined,
    );
    emitResult(
      ctx,
      resolved,
      `点位 ${resolved.pointId}：mode=${resolved.mode} · strategy=${resolved.strategy} · 并发=${resolved.effectiveConcurrency} · 候选=${resolved.candidates} · TopK=${resolved.selectTopK} · 摘要=${shortId(resolved.decisionDigest, 12)}`,
    );
    return;
  }
  throw new CliUsageError(`未知 concurrency 子命令：${sub}。支持：get、set、resolve <pointId>`);
}
