import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import { listMemories } from '../memory-store.ts';
import { listPresets } from '../presets.ts';
import { getQuotaSummary } from '../../delivery/quota-router.ts';
import { listRuntimeSlots } from '../../execution/runtime-slots.ts';
import { collectLocalVersions, resolveUpdateHome } from '../update-engine.ts';
import { readMergedWorkflowCatalog } from '../workflow-store.ts';

/**
 * `aap capabilities [--json]` — Agent-First 一键能力发现入口（离线可用）。
 * 让新启动的 AI Agent 一次调用即可掌握当前环境全部工作流、预设、MCP 与端到端控制面入口。
 */
export async function runCapabilitiesCommand(ctx: CliContext): Promise<number> {
  const updateHome = resolveUpdateHome(ctx.env);
  const [local, workflowCatalog, presets, memories, quotaSummary, runtimeSlots, supervisorReady] = await Promise.all([
    collectLocalVersions({ updateHome, env: ctx.env }),
    readMergedWorkflowCatalog({ env: ctx.env }),
    listPresets(ctx.env),
    listMemories({ env: ctx.env }),
    getQuotaSummary(ctx.env),
    listRuntimeSlots({ env: ctx.env }).catch(() => []),
    access(join(updateHome, 'current', 'mcp', 'supervisor.mjs')).then(() => true, () => false),
  ]);

  const enabledWorkflows = workflowCatalog.workflows
    .filter(w => w.enabled)
    .map(w => ({
      id: w.id,
      title: w.title,
      source: w.source,
      appliesWhen: w.appliesWhen,
      excludedWhen: w.excludedWhen,
      delivery: w.delivery,
    }));

  const mcpServers = Object.entries(local.mcp).map(([name, info]) => ({
    name,
    version: info.version,
    dir: info.dir,
    hotReloadReady: supervisorReady,
  }));

  const payload = {
    schemaVersion: 1,
    cli: {
      version: local.cli.version,
      activeRelease: local.activeUpdate?.release ?? null,
      node: process.versions.node,
    },
    workflows: enabledWorkflows,
    presets: presets.map(p => ({
      name: p.name,
      workflow: p.spec.workflow ?? null,
      autoAccept: Boolean(p.spec.autoAccept),
      goal: p.spec.goal ?? null,
      description: p.spec.description ?? null,
    })),
    memories: { total: memories.length },
    quota: quotaSummary,
    runtimeSlots: {
      total: runtimeSlots.length,
      occupied: runtimeSlots.filter(s => s.state === 'occupied').length,
      stale: runtimeSlots.filter(s => s.state === 'stale').length,
      free: runtimeSlots.filter(s => s.state === 'free').length,
    },
    mcp: mcpServers,
    extension: {
      stagehand: local.extension.stagehand.installedVersion ?? local.extension.stagehand.repoVersion,
    },
    skill: Object.fromEntries(
      Object.entries(local.skill).map(([name, info]) => [name, info.installedVersion ?? info.repoVersion]),
    ),
    entryCommands: {
      run: 'aap run "<目标>" [--preset <name> | --spec <file>] [--auto-accept] [--no-learn] [--dry-run] --json',
      deliver: 'aap deliver (--plan <plan.json> | --preset <name>) [--integrate] [--merge-queue] [--retries 0..3] [--report <file.md>] --json',
      slot: 'aap slot list | reclaim [--json]',
      mergeQueue: 'aap merge-queue list | drain | retry <itemId> | remove <itemId> [--repo <path>] [--json]',
      recommend: 'aap workflow recommend "<目标>" --local --json',
      retry: 'aap task retry <taskId> --wait --json',
      preset: 'aap preset list | save <name> --spec <json>',
      memory: 'aap memory list | add --pattern "<场景>" --guidance "<经验>" | search "<目标>" | prune [--max-entries N] [--dry-run] | compact [--threshold 0.5..0.95] [--dry-run]',
      trace: 'aap trace analyze --source all --days 7 --json',
      doctor: 'aap doctor [--fix] --json',
      update: 'aap update --client all --json',
    },
  };

  const lines = [
    `AAP 能力清单（CLI v${payload.cli.version}${payload.cli.activeRelease ? ` · 激活 ${payload.cli.activeRelease}` : ''} · Node v${payload.cli.node}）`,
    '',
    `已启用工作流（${enabledWorkflows.length}）：`,
    renderTable(
      ['ID', '名称', '适用场景'],
      enabledWorkflows.map(w => [w.id, w.title, w.appliesWhen.slice(0, 56)]),
    ),
    '',
    `MCP 工具（${mcpServers.length}，热重载：${supervisorReady ? '就绪' : '未初始化'}）：`,
    renderTable(
      ['名称', '版本', '目录'],
      mcpServers.map(m => [m.name, m.version, m.dir]),
    ),
    '',
    `可复用预设（${presets.length}）：${presets.map(p => p.name).join(', ') || '（无，可用 aap preset save 创建）'}`,
  ];

  emitResult(ctx, payload, lines.join('\n'));
  return EXIT_OK;
}
