import { assertAllowedFlags, CliUsageError, flagBool, flagEnum, flagString, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable, shortId } from '../format.ts';
import { loadSharedModule, type TraceEngineModule } from '../shared-loader.ts';
import {
  ALL_UPDATE_COMPONENTS,
  applyUpdate,
  checkUpdate,
  collectLocalVersions,
  rollbackUpdate,
  type ComponentPlanItem,
  type LocalVersionSnapshot,
  type UpdateComponent,
} from '../update-engine.ts';

/**
 * 统一版本观测与一键更新命令域（离线/本机 + GitHub Releases）：
 * - `aap update status [--json]`
 * - `aap update check [--source github|local|git] [--version <tag>] [--repo <owner/repo>] [--manifest <path>] [--only <list>] [--json]`
 * - `aap update [apply] [--source github|local|git] [--version <tag>] [--repo <owner/repo>] [--manifest <path>] [--only <list>] [--client <agent|all>] [--dry-run] [--force] [--skip-build] [--json]`
 * - `aap update rollback [--to <release>] [--json]`
 */

const UPDATE_SOURCES = ['github', 'local', 'git'] as const;

function parseOnlyComponents(raw: string | undefined): readonly UpdateComponent[] | undefined {
  if (!raw) return undefined;
  const items = raw.split(',').map(item => item.trim()).filter(Boolean);
  if (items.length === 0) throw new CliUsageError(`--only 至少需要指定一个组件（${ALL_UPDATE_COMPONENTS.join(',')}）。`);
  for (const item of items) {
    if (!(ALL_UPDATE_COMPONENTS as readonly string[]).includes(item)) {
      throw new CliUsageError(`未知更新组件：${item}。可选：${ALL_UPDATE_COMPONENTS.join(', ')}`);
    }
  }
  return [...new Set(items)] as UpdateComponent[];
}

export function formatLocalVersions(local: LocalVersionSnapshot): string {
  const rows: string[][] = [
    ['cli', local.cli.version, local.cli.gitSha ? shortId(local.cli.gitSha, 12) : '-'],
  ];
  for (const [name, info] of Object.entries(local.mcp)) {
    rows.push([`mcp:${name}`, info.version, `mcp/${info.dir}/${info.entry}`]);
  }
  rows.push([
    'extension:stagehand',
    local.extension.stagehand.installedVersion ?? local.extension.stagehand.repoVersion ?? '-',
    local.extension.stagehand.installedVersion
      ? `已同步 (${local.extension.stagehand.currentDir})`
      : '仅源码目录',
  ]);
  for (const [name, info] of Object.entries(local.skill)) {
    rows.push([
      `skill:${name}`,
      info.installedVersion ?? info.repoVersion ?? '-',
      info.installedVersion
        ? `已同步 (${info.currentDir})`
        : '仅源码目录',
    ]);
  }
  rows.push([
    'native-host',
    `proto-v${local.nativeHost.protocolVersion}`,
    `${local.nativeHost.registered ? '已注册' : '未注册'} · ${local.nativeHost.scriptSha256 ? shortId(local.nativeHost.scriptSha256, 12) : '-'}`,
  ]);
  const lines = [renderTable(['组件', '版本', '来源 / 状态'], rows)];
  if (local.activeUpdate) {
    lines.push(
      `当前激活快照：${local.activeUpdate.release}（${shortId(local.activeUpdate.gitSha, 12)}，来源 ${local.activeUpdate.source}，更新于 ${local.activeUpdate.updatedAt}）`,
    );
  }
  return lines.join('\n');
}

function formatPlanTable(plan: readonly ComponentPlanItem[]): string {
  return renderTable(
    ['组件', '当前版本', '目标版本', '动作'],
    plan.map(item => [item.component, item.fromVersion ?? '（未安装）', item.toVersion, item.action]),
  );
}

const UPDATE_ALLOWED_FLAGS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  rollback: ['to'],
  check: ['source', 'version', 'repo', 'manifest', 'only', 'force'],
  apply: ['source', 'version', 'repo', 'manifest', 'only', 'force', 'client', 'dry-run', 'skip-build'],
};

export async function runUpdateCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'apply';
  const allowed = UPDATE_ALLOWED_FLAGS[sub];
  if (!allowed) {
    throw new CliUsageError(`未知 update 子命令：${sub}。支持：status、check、apply、rollback`);
  }
  assertAllowedFlags(args, allowed, `aap update ${sub}`);
  if (rest.length > 0) {
    throw new CliUsageError(`update ${sub} 不接受多余位置参数：${rest.join(' ')}`);
  }

  if (sub === 'status') {
    const local = await collectLocalVersions({ env: ctx.env });
    emitResult(ctx, local, formatLocalVersions(local));
    return EXIT_OK;
  }

  if (sub === 'rollback') {
    const toRelease = flagString(args, 'to');
    const result = await rollbackUpdate({
      ...(toRelease ? { toRelease } : {}),
      env: ctx.env,
    });
    await loadSharedModule<TraceEngineModule>('trace-engine.mjs', ctx.env)
      .then(mod => mod.appendRuntimeEvent({
        component: 'cli_update',
        kind: 'version_rollback',
        fromRelease: result.fromRelease,
        release: result.toRelease,
      }, { env: ctx.env }))
      .catch(() => {});
    const lines = [
      `已回滚：${result.fromRelease} → ${result.toRelease}`,
      `快照目录：${result.snapshotDir}`,
      ...result.extensionReloads.map(item =>
        `扩展重载 [${item.provider}]：${
          item.reloaded
            ? (item.method === 'headless-restart' ? '已自动重启无头实例' : '已自动触发')
            : `未自动重载（${item.reason ?? '未知原因'}）`
        }`,
      ),
      ...result.manualActions.map(note => `提示：${note}`),
    ];
    emitResult(ctx, result, lines.join('\n'));
    return EXIT_OK;
  }

  const source = flagEnum(args, 'source', UPDATE_SOURCES);
  const version = flagString(args, 'version');
  const repo = flagString(args, 'repo');
  const manifestPath = flagString(args, 'manifest');
  const only = parseOnlyComponents(flagString(args, 'only'));
  const force = flagBool(args, 'force', false);

  if (sub === 'check') {
    const result = await checkUpdate({
      ...(source ? { source } : {}),
      ...(version ? { version } : {}),
      ...(repo ? { repo } : {}),
      ...(manifestPath ? { manifestPath } : {}),
      ...(only ? { only } : {}),
      force,
      env: ctx.env,
    });
    const header = `目标发行：${result.targetRelease}（${shortId(result.targetGitSha, 12)}，来源 ${result.source}${result.repo ? `:${result.repo}` : ''}）`;
    const summary = result.hasUpdates ? '检测到可用更新。' : '所有选中组件均已是目标版本。';
    emitResult(ctx, result, `${header}\n${formatPlanTable(result.plan)}\n${summary}`);
    return EXIT_OK;
  }

  const client = flagString(args, 'client');
  const dryRun = flagBool(args, 'dry-run', false);
  const skipBuild = flagBool(args, 'skip-build', false);
  const result = await applyUpdate({
    ...(source ? { source } : {}),
    ...(version ? { version } : {}),
    ...(repo ? { repo } : {}),
    ...(manifestPath ? { manifestPath } : {}),
    ...(only ? { only } : {}),
    ...(client ? { client } : {}),
    dryRun,
    force,
    skipBuild,
    env: ctx.env,
  });
  if (!dryRun && result.applied.length > 0) {
    await loadSharedModule<TraceEngineModule>('trace-engine.mjs', ctx.env)
      .then(mod => mod.appendRuntimeEvent({
        component: 'cli_update',
        kind: 'version_activated',
        release: result.release,
        gitSha: result.gitSha,
        source: result.source,
      }, { env: ctx.env }))
      .catch(() => {});
  }
  const lines = [
    dryRun
      ? `[dry-run] 计划更新至 ${result.release}（${shortId(result.gitSha, 12)}，来源 ${result.source}）`
      : `已更新至 ${result.release}（${shortId(result.gitSha, 12)}，来源 ${result.source}）`,
    formatPlanTable(result.plan),
    ...(dryRun ? [] : [
      `快照目录：${result.snapshotDir}`,
      ...(result.cliBinPath ? [`独立 CLI 入口：${result.globalCliLink ?? result.cliBinPath}`] : []),
      ...(result.mcpCurrentDir ? [`MCP 固定入口：${result.mcpCurrentDir}（已通知热重载）`] : []),
      ...(result.skillLinks?.length ? [`全局 Skill 软链：${result.skillLinks.join(', ')}`] : []),
      ...result.extensionReloads.map(item =>
        `扩展重载 [${item.provider}]：${
          item.reloaded
            ? (item.method === 'headless-restart' ? '已自动重启无头实例' : '已自动触发')
            : `未自动重载（${item.reason ?? '未知原因'}）`
        }`,
      ),
      ...result.manualActions.map(note => `提示：${note}`),
    ]),
  ];
  emitResult(ctx, result, lines.join('\n'));
  return EXIT_OK;
}
