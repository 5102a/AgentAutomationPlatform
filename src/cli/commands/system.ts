import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CliUsageError,
  flagBool,
  flagEnum,
  flagNonNegativeInt,
  flagString,
  requireArg,
  type ParsedArgs,
} from '../args.ts';
import type { CliContext } from '../context.ts';
import {
  renderStatusDagSnapshot,
  selectFocusTasks,
  type StatusDagEntry,
  type StatusDagSnapshot,
} from '../dag.ts';
import { emitResult, renderTable, shortId } from '../format.ts';
import { resolveTaskId } from '../task-id.ts';
import { collectLocalVersions } from '../update-engine.ts';
import { formatLocalVersions } from './update.ts';
import {
  deleteLocalWorkflow,
  readMergedWorkflowCatalog,
  saveLocalWorkflowFile,
  setLocalWorkflowEnabled,
} from '../workflow-store.ts';
import { recommendWorkflows } from '../workflow-recommender.ts';
import { buildWorkflowRoute, type RouteChainStep } from '../workflow-route.ts';
import { buildWorkflowScaffold, SCAFFOLD_TEMPLATES } from '../workflow-scaffold.ts';
import { readT3InstanceSnapshot } from '../t3-settings.ts';

/**
 * 系统观测与工作流发现命令域（全部经 `@aap/sdk` 调用）：
 * - `aap health`
 * - `aap version`
 * - `aap status [taskId] [--task <id>] [--watch|-w] [--interval <ms>] [--limit N] [--all]`
 * - `aap observability`
 * - `aap workbench`
 * - `aap workflow list | show <workflowId>`
 */

const DEFAULT_JSON_STATUS_LIMIT = 5;
const MAX_STATUS_LIMIT = 50;
const DEFAULT_WATCH_INTERVAL_MS = 1500;

export async function runHealth(ctx: CliContext): Promise<void> {
  const health = await ctx.client.getHealth();
  emitResult(
    ctx,
    health,
    `状态：${health.ok ? '正常 (ok)' : '异常'}\n发行 SHA：${health.release ?? '（开发构建）'}`,
  );
}

export async function runVersion(ctx: CliContext, args?: ParsedArgs): Promise<void> {
  const parsed: ParsedArgs = args ?? { positionals: [], flags: {} };
  const localOnly = flagBool(parsed, 'local', false);
  const showAll = flagBool(parsed, 'all', false);
  if (localOnly) {
    const local = await collectLocalVersions({ env: ctx.env });
    emitResult(ctx, local, formatLocalVersions(local));
    return;
  }
  if (showAll) {
    const [local, server] = await Promise.all([
      collectLocalVersions({ env: ctx.env }),
      ctx.client.getRelease().catch(() => null),
    ]);
    const lines = [
      formatLocalVersions(local),
      server
        ? `服务端主发行 SHA：${server.release ?? '（开发构建）'}`
        : '服务端主发行 SHA：（本机服务未运行或不可达）',
    ];
    emitResult(ctx, { local, server }, lines.join('\n'));
    return;
  }
  const info = await ctx.client.getRelease();
  const lines = [
    `主发行 SHA：${info.release ?? '（开发构建）'}`,
  ];
  if (info.uig) {
    lines.push(
      `UIG 独立通道：${shortId(info.uig.bundleSha256, 16)}（来源 ${shortId(info.uig.sourceSha, 12)}，激活于 ${info.uig.activatedAt ?? '-'}）`,
    );
  }
  emitResult(ctx, info, lines.join('\n'));
}

export async function runObservability(ctx: CliContext): Promise<void> {
  const obs = await ctx.client.getObservability();
  const by = obs.tasks.byStatus;
  const pool = obs.databasePool;
  const lines = [
    `采集时间：${obs.generatedAt}`,
    `任务总计：${obs.tasks.total}（运行 ${by.running} · 待验收 ${by.review} · 排队 ${by.queued} · 已交付 ${by.delivered} · 失败 ${by.failed} · 退回 ${by.rejected}）`,
    pool
      ? `API 连接池：占用 ${pool.totalCount}/${pool.poolMax}（空闲 ${pool.idleCount}，等待 ${pool.waitingCount}，PG 上限 ${pool.pgMaxConnections ?? '不可得'}）`
      : 'API 连接池：未装配探针',
    `路线图阶段：${obs.roadmap.filter(p => p.status === 'passed').length}/${obs.roadmap.length} 已通过`,
    obs.latestFailure
      ? `最近失败：${obs.latestFailure.source} · ${obs.latestFailure.kind}（${obs.latestFailure.at}）`
      : '最近失败：无',
  ];
  emitResult(ctx, obs, lines.join('\n'));
}

async function loadEntryForTask(
  ctx: CliContext,
  taskId: string,
  fallbackTask?: StatusDagEntry['task'],
  signal?: AbortSignal,
): Promise<StatusDagEntry | null> {
  const [tree, trace] = await Promise.all([
    ctx.client.getTaskTree(taskId, signal).catch(() => null),
    ctx.client.getTraceTree(taskId, {}, signal).catch(() => null),
  ]);
  if (tree) {
    return { task: tree.task, steps: tree.root.steps, tree, ...(trace ? { trace } : {}) };
  }
  const detail = await ctx.client.getTask(taskId, signal).catch(() => null);
  if (detail) {
    return { task: detail.task, steps: detail.steps, tree: null, ...(trace ? { trace } : {}) };
  }
  return fallbackTask ? { task: fallbackTask, tree: null, ...(trace ? { trace } : {}) } : null;
}

async function collectStatusSnapshot(
  ctx: CliContext,
  options: {
    readonly taskId?: string;
    readonly workflowFilter?: string;
    readonly statusFilters?: ReadonlySet<string>;
    readonly limit: number;
    readonly includeAll: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<StatusDagSnapshot> {
  const [health, release, observability, inbox] = await Promise.all([
    ctx.client.getHealth(options.signal),
    ctx.client.getRelease(options.signal),
    ctx.client.getObservability(options.signal),
    ctx.client.getDecisionInbox(options.signal).catch(() => null),
  ]);

  let entries: StatusDagEntry[] = [];
  let totalListedTasks = observability.tasks.total;

  if (options.taskId) {
    const entry = await loadEntryForTask(ctx, options.taskId, undefined, options.signal);
    if (!entry) {
      // 指定任务不存在或不可读时，直接走 getTask 透传真实 404/错误给调用方
      const detail = await ctx.client.getTask(options.taskId, options.signal);
      entries = [{ task: detail.task, steps: detail.steps, tree: null }];
    } else {
      entries = [entry];
    }
    totalListedTasks = entries.length;
  } else {
    let listed = await ctx.client.listTasks(options.signal).catch(() => []);
    if (options.workflowFilter) {
      listed = listed.filter(t => t.workflow === options.workflowFilter);
    }
    if (options.statusFilters && options.statusFilters.size > 0) {
      listed = listed.filter(t => options.statusFilters!.has(t.status));
    }
    totalListedTasks = listed.length;
    const focused = selectFocusTasks(listed, { limit: options.limit, includeAll: options.includeAll });
    const loaded = await Promise.all(focused.map(async task => {
      if (ctx.json) return loadEntryForTask(ctx, task.id, task, options.signal);
      const detail = await ctx.client.getTask(task.id, options.signal).catch(() => null);
      return detail ? { task: detail.task, steps: detail.steps } : { task };
    }));
    entries = loaded.filter((item): item is StatusDagEntry => item !== null);
  }

  return {
    apiUrl: ctx.apiUrl,
    sampledAt: new Date().toISOString(),
    health,
    release,
    observability,
    inbox,
    entries,
    totalListedTasks,
    ...(options.taskId ? { focusedTaskId: options.taskId } : {}),
  };
}

export async function runStatus(
  ctx: CliContext,
  action?: string,
  args?: ParsedArgs,
): Promise<void> {
  const parsed: ParsedArgs = args ?? { positionals: [], flags: {} };
  const watch = flagBool(parsed, 'watch', false);
  const includeAll = flagBool(parsed, 'all', false);
  const limit = flagNonNegativeInt(parsed, 'limit', { min: 1, max: MAX_STATUS_LIMIT })
    ?? (ctx.json ? DEFAULT_JSON_STATUS_LIMIT : MAX_STATUS_LIMIT);
  const intervalMs = flagNonNegativeInt(parsed, 'interval', { min: 200 }) ?? DEFAULT_WATCH_INTERVAL_MS;
  const maxTicks = flagNonNegativeInt(parsed, 'max-ticks', { min: 1 });
  // 接受 `aap status` 表格里展示的短 ID：状态面与操作面必须自洽（见 src/cli/task-id.ts）。
  const rawTaskId = flagString(parsed, 'task') ?? action;
  const taskId = rawTaskId === undefined ? undefined : await resolveTaskId(ctx, rawTaskId);
  const workflowFilter = flagString(parsed, 'workflow')?.trim();
  const statusRaw = flagString(parsed, 'status')?.trim();
  const statusFilters = statusRaw
    ? new Set(statusRaw.split(',').map(s => s.trim()).filter(Boolean))
    : undefined;

  if (!watch) {
    const snapshot = await collectStatusSnapshot(ctx, {
      ...(taskId ? { taskId } : {}),
      ...(workflowFilter ? { workflowFilter } : {}),
      ...(statusFilters ? { statusFilters } : {}),
      limit,
      includeAll,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    emitResult(ctx, snapshot, renderStatusDagSnapshot(snapshot));
    return;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  process.once('SIGINT', onAbort);
  process.once('SIGTERM', onAbort);
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener('abort', onAbort, { once: true });
  }

  let ticks = 0;
  let lastSnapshot: StatusDagSnapshot | null = null;
  try {
    while (!controller.signal.aborted) {
      let lastError: string | null = null;
      try {
        lastSnapshot = await collectStatusSnapshot(ctx, {
          ...(taskId ? { taskId } : {}),
          ...(workflowFilter ? { workflowFilter } : {}),
          ...(statusFilters ? { statusFilters } : {}),
          limit,
          includeAll,
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) break;
        // 首轮采样失败直接抛错；进入实时监视后的瞬时抖动在屏幕底部提示并继续重试。
        if (!lastSnapshot) throw error;
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (lastSnapshot) {
        if (ctx.json) {
          ctx.stdout.write(JSON.stringify(lastError ? { ...lastSnapshot, error: lastError } : lastSnapshot) + '\n');
        } else {
          const rendered = renderStatusDagSnapshot(lastSnapshot, { watch: true, intervalMs, lastError });
          ctx.stdout.write(`\x1b[2J\x1b[H${rendered}\n`);
        }
      }

      ticks += 1;
      if (maxTicks !== undefined && ticks >= maxTicks) break;

      try {
        await delay(intervalMs, undefined, { signal: controller.signal });
      } catch {
        break;
      }
    }
  } finally {
    process.off('SIGINT', onAbort);
    process.off('SIGTERM', onAbort);
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}

export async function runWorkbench(ctx: CliContext): Promise<void> {
  const wb = await ctx.client.getWorkbench();
  const table = renderTable(
    ['ID', '状态', '版本', '工作流', '标题'],
    wb.tasks.map(t => [shortId(t.id, 12), t.status, `v${t.version}`, t.workflow, t.title]),
  );
  const header = wb.source.title
    ? `默认工作流：${wb.workflow} · 母片：${wb.source.title}（${wb.source.aspect}）\n`
    : `默认工作流：${wb.workflow}\n`;
  emitResult(ctx, wb, `${header}${table}`);
}

export async function runWorkflowCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<void> {
  const sub = action ?? 'list';
  const localOnly = flagBool(args, 'local', false) || flagBool(args, 'all', false);
  const sourceLabel = (source: 'builtin' | 'local' | 'override') =>
    source === 'builtin' ? '内置共享' : source === 'override' ? '本机覆盖' : '本机新增';

  if (sub === 'list') {
    if (localOnly) {
      const catalog = await readMergedWorkflowCatalog({ env: ctx.env });
      const table = renderTable(
        ['工作流 ID', '名称', '来源', '状态'],
        catalog.workflows.map(w => [w.id, w.title, sourceLabel(w.source), w.enabled ? '已启用' : '已禁用']),
      );
      const summary = `共享目录：${catalog.sharedDir ?? '（无）'}\n本机目录：${catalog.localDir ?? '（无）'}\n${table}`;
      emitResult(
        ctx,
        {
          sharedDir: catalog.sharedDir,
          localDir: catalog.localDir,
          disabled: catalog.disabled,
          workflows: catalog.workflows.map(({ raw: _r, ...meta }) => meta),
        },
        summary,
      );
      return;
    }
    const workflows = await ctx.client.listWorkflows();
    const table = renderTable(
      ['工作流 ID', '名称'],
      workflows.map(w => [w.id, w.title]),
    );
    emitResult(ctx, workflows, table);
    return;
  }
  if (sub === 'show' || sub === 'get') {
    const id = requireArg(rest[0], 'workflowId');
    if (localOnly) {
      const catalog = await readMergedWorkflowCatalog({ env: ctx.env });
      const found = catalog.workflows.find(w => w.id === id);
      if (!found) {
        throw new CliUsageError(`本机目录中未找到工作流：${id}。请先运行 aap workflow list --local 查看。`);
      }
      const view = {
        id: found.id,
        title: found.title,
        revision: found.revision,
        source: found.source,
        enabled: found.enabled,
        file: found.file,
        appliesWhen: found.appliesWhen,
        excludedWhen: found.excludedWhen,
        delivery: found.delivery,
        definition: found.raw,
      };
      emitResult(
        ctx,
        view,
        `工作流：${found.id}\n名称：${found.title}\n来源：${sourceLabel(found.source)}（${found.enabled ? '已启用' : '已禁用'}）\n文件：${found.file}\n适用场景：${found.appliesWhen}\n不适用：${found.excludedWhen}\n交付物：${found.delivery}`,
      );
      return;
    }
    const workflows = await ctx.client.listWorkflows();
    const found = workflows.find(w => w.id === id);
    if (!found) {
      throw new CliUsageError(`未找到工作流：${id}。请先运行 aap workflow list 查看已注册工作流。`);
    }
    emitResult(
      ctx,
      found,
      `工作流：${found.id}\n名称：${found.title}\n输入 Schema：\n${JSON.stringify(found.inputSchema, null, 2)}`
        + (found.goalSchema ? `\n目标 Schema：\n${JSON.stringify(found.goalSchema, null, 2)}` : ''),
    );
    return;
  }
  if (sub === 'enable' || sub === 'disable') {
    const id = requireArg(rest[0], 'workflowId');
    const enable = sub === 'enable';
    const updated = await setLocalWorkflowEnabled(id, enable, { env: ctx.env });
    emitResult(
      ctx,
      { id, enabled: enable, disabled: updated.disabled, localDir: updated.localDir },
      `已${enable ? '启用' : '禁用'}工作流：${id}（配置已写入本机目录，重启 AAP 服务后生效）`,
    );
    return;
  }
  if (sub === 'add' || sub === 'install') {
    const filePath = requireArg(rest[0], 'filePath');
    const targetName = flagString(args, 'name');
    const result = await saveLocalWorkflowFile(filePath, {
      env: ctx.env,
      ...(targetName ? { targetName } : {}),
    });
    emitResult(
      ctx,
      result,
      `已安装本地工作流到：${result.targetPath}`
        + (result.workflowIds.length > 0 ? `\n包含工作流：${result.workflowIds.join(', ')}` : '')
        + '\n重启 AAP 服务后生效。',
    );
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = requireArg(rest[0], 'workflowId');
    const result = await deleteLocalWorkflow(id, { env: ctx.env });
    emitResult(
      ctx,
      { id, ...result },
      `已从本机工作流目录移除：${id}\n重启 AAP 服务后生效。`,
    );
    return;
  }
  if (sub === 'recommend') {
    const goalText = rest.join(' ').trim();
    if (!goalText) {
      throw new CliUsageError('请提供目标描述。示例：aap workflow recommend "修复空值边界并补充单测" --json');
    }
    const candidates = localOnly
      ? (await readMergedWorkflowCatalog({ env: ctx.env })).workflows
          .filter(w => w.enabled)
          .map(w => ({
            id: w.id,
            title: w.title,
            appliesWhen: w.appliesWhen,
            excludedWhen: w.excludedWhen,
            delivery: w.delivery,
          }))
      : (await ctx.client.listWorkflows()).map(w => ({ id: w.id, title: w.title }));
    const result = recommendWorkflows(goalText, candidates);
    const table = renderTable(
      ['工作流 ID', '得分', '名称', '推荐理由'],
      result.candidates.map(c => [c.id, String(c.score), c.title, c.reasons.join('；')]),
    );
    const header = result.recommended
      ? `推荐工作流：${result.recommended.id}（得分 ${result.recommended.score}，${result.recommended.reasons.join('；')}）\n`
      : '当前没有可用工作流。\n';
    emitResult(ctx, result, `${header}${table}`);
    return;
  }
  if (sub === 'route') {
    const goalText = rest.join(' ').trim();
    const explicitWorkflow = flagString(args, 'workflow')?.trim();
    if (!explicitWorkflow && !goalText) {
      throw new CliUsageError(
        '请提供目标描述或 --workflow <id>。示例：aap workflow route "修复空值边界并补充单测" --json'
        + ' 或 aap workflow route --workflow agent.code-delivery.v1 --json',
      );
    }
    const [catalog, t3] = await Promise.all([
      readMergedWorkflowCatalog({ env: ctx.env }),
      readT3InstanceSnapshot(ctx.env),
    ]);
    const route = buildWorkflowRoute(catalog, t3, {
      ...(goalText ? { goal: goalText } : {}),
      ...(explicitWorkflow ? { workflowId: explicitWorkflow } : {}),
    });
    emitResult(ctx, route, renderWorkflowRoute(route));
    return;
  }
  if (sub === 'scaffold') {
    const id = requireArg(rest[0], 'workflowId');
    const template = flagEnum(args, 'template', SCAFFOLD_TEMPLATES) ?? 'general';
    const title = flagString(args, 'title');
    const appliesWhen = flagString(args, 'applies-when');
    const excludedWhen = flagString(args, 'excluded-when');
    const outFile = flagString(args, 'out')?.trim();
    const shouldInstall = flagBool(args, 'install', false);
    let definition: Record<string, unknown>;
    try {
      definition = buildWorkflowScaffold({
        id,
        template,
        ...(title ? { title } : {}),
        ...(appliesWhen ? { appliesWhen } : {}),
        ...(excludedWhen ? { excludedWhen } : {}),
      });
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    const serialized = `${JSON.stringify(definition, null, 2)}\n`;
    if (outFile) {
      await writeFile(outFile, serialized, 'utf8');
    }
    let installedPath: string | undefined;
    if (shouldInstall) {
      const targetPath = outFile || `${id.replace(/[^a-zA-Z0-9._-]/g, '-')}.json`;
      const tmpPath = outFile || `${targetPath}.tmp-${process.pid}-${Date.now()}`;
      if (!outFile) await writeFile(tmpPath, serialized, 'utf8');
      try {
        const res = await saveLocalWorkflowFile(tmpPath, {
          env: ctx.env,
          targetName: `${id.replace(/[^a-zA-Z0-9._-]/g, '-')}.json`,
        });
        installedPath = res.targetPath;
      } finally {
        if (!outFile) {
          const { rm } = await import('node:fs/promises');
          await rm(tmpPath, { force: true }).catch(() => {});
        }
      }
    }
    emitResult(
      ctx,
      { id, template, ...(outFile ? { out: outFile } : {}), ...(installedPath ? { installedPath } : {}), definition },
      installedPath
        ? `已生成并安装工作流 ${id}（模板 ${template}）→ ${installedPath}\n重启 AAP 服务后生效。`
        : outFile
          ? `已生成工作流模板 ${id}（${template}）→ ${outFile}\n安装命令：aap workflow add ${outFile}`
          : serialized.trimEnd(),
    );
    return;
  }
  if (sub === 'validate') {
    const filePath = requireArg(rest[0], 'filePath');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
    } catch (error) {
      throw new CliUsageError(`无法解析工作流文件 ${filePath}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError('工作流文件顶层必须是 JSON 对象。');
    }
    const base = await readMergedWorkflowCatalog({ env: ctx.env });
    const rawWorkflows = Array.isArray(parsed.workflows) ? parsed.workflows : [];
    const rawProviders = Array.isArray(parsed.providers) ? parsed.providers : [];
    const rawT3 = Array.isArray(parsed.t3Providers) ? parsed.t3Providers : [];
    if (rawWorkflows.length === 0 && rawProviders.length === 0 && rawT3.length === 0) {
      throw new CliUsageError('工作流文件至少需包含 workflows、providers 或 t3Providers 之一。');
    }
    const wfIds = rawWorkflows
      .filter((w): w is { key: string } => Boolean(w && typeof w === 'object' && typeof (w as { key?: unknown }).key === 'string'))
      .map(w => w.key);
    const mergedT3Count = base.t3Providers.length + rawT3.length;
    const mergedProvCount = base.providers.length + rawProviders.length;
    emitResult(
      ctx,
      { ok: true, file: filePath, workflows: wfIds, providers: rawProviders.length, t3Providers: rawT3.length, mergedContext: { t3Providers: mergedT3Count, providers: mergedProvCount } },
      `工作流文件校验通过：${filePath}（workflows: ${wfIds.join(', ') || '仅片段覆盖'} · providers: ${rawProviders.length} · t3Providers: ${rawT3.length}）`,
    );
    return;
  }
  throw new CliUsageError(
    `未知 workflow 子命令：${sub}。支持：list、show <workflowId>、recommend <目标>、route "<目标>" [--workflow <id>]、scaffold <id>、validate <file>、enable <workflowId>、disable <workflowId>、add <filePath>、remove <workflowId>`,
  );
}

function chainCell(step: RouteChainStep): string {
  const parts = [
    `${step.role === 'primary' ? '主' : '备'}:${step.key}`,
    step.instance ?? '（实例未定义）',
    step.model ?? '（模型未定义）',
  ];
  if (step.effort) parts.push(`effort=${step.effort}`);
  parts.push(step.instanceReady ? '就绪' : '未就绪');
  return parts.join(' · ');
}

/** 终端渲染：先给可执行结论（ready / 缺失实例），再按节点展开降级链。 */
function renderWorkflowRoute(route: ReturnType<typeof buildWorkflowRoute>): string {
  const lines = [
    route.goal ? `目标：${route.goal}` : '目标：（未提供，由 --workflow 显式指定）',
    `工作流：${route.workflow}（${route.workflowTitle}）`,
    `推荐理由：${route.reasons.join('；') || '（无）'}`,
    `就绪状态：${route.ready ? '就绪' : '未就绪'}`,
    route.missingInstances.length > 0
      ? `缺失实例：${route.missingInstances.join(', ')}（本机 T3 设置：${route.settingsPath}）`
      : route.instancesConfigured
        ? `缺失实例：无（本机 T3 设置：${route.settingsPath}）`
        : `缺失实例：无法核对（未读到 providerInstances，本机 T3 设置：${route.settingsPath}）`,
    ...(route.unresolvedRefs.length > 0
      ? [`未解析引用：${route.unresolvedRefs.join(', ')}（工作流目录缺少对应 Provider 或 T3 定义）`]
      : []),
  ];
  const rows = route.nodes.flatMap(node =>
    node.chain.length === 0
      ? [['-', node.key, node.stage, `${node.providerKey}（无 T3 绑定）`]]
      : node.chain.map((step, index) => [
        index === 0 ? String(route.nodes.indexOf(node) + 1) : '',
        index === 0 ? node.key : '',
        index === 0 ? node.stage : '',
        chainCell(step),
      ]));
  lines.push('', renderTable(['#', '节点', '阶段', '降级链（主 → 备，末尾为实例就绪状态）'], rows));
  return lines.join('\n');
}
