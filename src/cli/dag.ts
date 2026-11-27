import type { TraceTreeNodeView, TraceTreeSnapshotView } from '@aap/sdk';

/**
 * 终端状态 DAG 渲染器（零外部依赖，纯函数）。
 *
 * 替代 Web UIG 的状态观测能力，直接把任务委派树、当前版本步骤依赖图、
 * Workflow 执行概况以及内部 T3 Code Agent 状态渲染为紧凑、可读的终端文本，
 * 供 `aap status` 与 `aap status --watch` 实时输出。
 */

export interface DagTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly workflow: string;
  readonly status: string;
  readonly version: number;
  readonly updatedAt: string;
}

export interface DagTaskStep {
  readonly id: string;
  readonly key: string;
  readonly status: string;
  readonly version: number;
  readonly attempt: number;
  readonly error: string | null;
  readonly upstreamIds: readonly string[];
}

export interface DagTaskDependency {
  readonly taskId: string;
  readonly version: number;
}

export interface DagTaskDelegation {
  readonly key: string;
  readonly childTaskId: string;
  readonly parentVersion: number;
}

export interface DagTaskTreeNode {
  readonly task: DagTaskSummary;
  readonly delivery: { readonly sha256: string; readonly previewUrl: string } | null;
  readonly steps: readonly DagTaskStep[];
  readonly dependencies: readonly DagTaskDependency[];
  readonly delegation: DagTaskDelegation | null;
  readonly children: readonly DagTaskTreeNode[];
}

export interface DagTaskTreeView {
  readonly root: DagTaskTreeNode;
  readonly task: DagTaskSummary;
  readonly totalTasks: number;
  readonly maxDepth: number;
}

export interface StatusDagEntry {
  readonly task: DagTaskSummary;
  readonly steps?: readonly DagTaskStep[];
  readonly tree?: DagTaskTreeView | null;
  readonly trace?: TraceTreeSnapshotView | null;
}

export interface StatusDagSnapshot {
  readonly apiUrl: string;
  readonly sampledAt: string;
  readonly health: { readonly ok: boolean; readonly release: string | null };
  readonly release: { readonly release: string | null };
  readonly observability: {
    readonly tasks: {
      readonly total: number;
      readonly archived?: number;
      readonly byStatus: Readonly<Record<string, number>>;
    };
  };
  readonly inbox: {
    readonly totalPending: number;
    readonly pendingApprovals: readonly { readonly id: string; readonly action?: string; readonly summary?: string }[];
    readonly pendingReviews: readonly { readonly id: string; readonly title: string }[];
  } | null;
  readonly entries: readonly StatusDagEntry[];
  readonly totalListedTasks: number;
  readonly focusedTaskId?: string | null;
}

export const STATUS_ICON: Readonly<Record<string, string>> = {
  running: '●',
  queued: '○',
  review: '◉',
  delivered: '✓',
  done: '✓',
  failed: '✗',
  rejected: '⊘',
  superseded: '·',
};

const ACTIVE_STATUSES = new Set(['running', 'review', 'queued', 'failed']);

const STATUS_PRIORITY: Readonly<Record<string, number>> = {
  running: 0,
  review: 1,
  queued: 2,
  failed: 3,
  rejected: 4,
  delivered: 5,
};

export function statusIcon(status: string): string {
  return STATUS_ICON[status] ?? '?';
}

function shortHex(id: string | null | undefined, len = 8): string {
  if (!id) return '-';
  return id.length <= len ? id : id.slice(0, len);
}

function compactText(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * 按视觉宽度（CJK 计 2 列、ASCII 计 1 列）软换行，并为每条续行补齐相同缩进，
 * 避免终端硬折行破坏树形缩进与层次。
 */
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  return (cp >= 0x1100 && (
    cp <= 0x115f || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
  )) ? 2 : 1;
}

function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += charWidth(ch);
  return w;
}

function wrapIndented(
  text: string,
  firstPrefix: string,
  contPrefix: string,
  maxWidth = 78,
  maxLines = 3,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const out: string[] = [];
  let line = '';
  let prefix = firstPrefix;
  let limit = Math.max(20, maxWidth - displayWidth(prefix));
  let curWidth = 0;

  for (const ch of normalized) {
    const cw = charWidth(ch);
    if (curWidth + cw > limit && line.length > 0) {
      if (out.length + 1 >= maxLines) {
        out.push(`${prefix}${line.slice(0, Math.max(1, line.length - 1))}…`);
        return out;
      }
      out.push(`${prefix}${line}`);
      prefix = contPrefix;
      limit = Math.max(20, maxWidth - displayWidth(prefix));
      line = ch === ' ' ? '' : ch;
      curWidth = ch === ' ' ? 0 : cw;
      continue;
    }
    line += ch;
    curWidth += cw;
  }
  if (line.length > 0) out.push(`${prefix}${line}`);
  return out;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${secs}s`;
}

function latestStepDurations(traceNode?: TraceTreeNodeView | null): ReadonlyMap<string, number | null> | undefined {
  if (!traceNode || !traceNode.execution || traceNode.execution.steps.length === 0) return undefined;
  const map = new Map<string, number | null>();
  for (const s of traceNode.execution.steps) {
    map.set(s.key, s.durationMs);
  }
  return map;
}

function renderTraceMetaLines(
  traceNode: TraceTreeNodeView | null | undefined,
  indent: string,
  sampledAt?: string,
): string[] {
  if (!traceNode) return [];
  const lines: string[] = [];

  // 第 1 组：执行指标（耗时 / 重试 / 路由 / LLM 成本 / 审批 / 产物），控制在短行内避免终端折行
  const execParts: string[] = [];
  if (traceNode.execution) {
    const e = traceNode.execution;
    execParts.push(`耗时 ${formatDuration(e.totalDurationMs)}`);
    if (e.retryCount > 0 || e.deferCount > 0) {
      execParts.push(`重试 ${e.retryCount}/延期 ${e.deferCount}`);
    }
    if (e.actualLlmCost > 0 || e.totalTokens > 0) {
      execParts.push(`LLM ${e.actualLlmCost} (${e.totalTokens} tok)`);
    }
  }
  if (traceNode.routing) {
    execParts.push(`路由 ${traceNode.routing.profile}`);
  }
  if (traceNode.approvals.length > 0) {
    const pending = traceNode.approvals.filter(a => a.status === 'pending').length;
    execParts.push(`审批 ${traceNode.approvals.length}${pending > 0 ? `(待定 ${pending})` : ''}`);
  }
  if (traceNode.delivery) {
    execParts.push(`产物 ${shortHex(traceNode.delivery.sha256, 8)}`);
  }
  if (execParts.length > 0) {
    lines.push(`${indent}执行: ${execParts.join(' · ')}`);
  }

  // 第 2 组：代码与评审摘要独立成行，不和执行指标挤在同一行
  if (traceNode.codeArtifacts) {
    const ca = traceNode.codeArtifacts;
    const codeParts: string[] = [];
    if (ca.branch || ca.commitSha) {
      codeParts.push([ca.branch, ca.commitSha ? `@${shortHex(ca.commitSha, 7)}` : ''].filter(Boolean).join(' '));
    }
    if (ca.reviewReadyToMerge !== null) {
      codeParts.push(`评审 ${ca.reviewReadyToMerge ? '放行' : '阻断'}${ca.p0Count !== null ? `(P0=${ca.p0Count})` : ''}`);
    }
    if (codeParts.length > 0) {
      lines.push(`${indent}代码: ${codeParts.join(' · ')}`);
    }
  }

  // 第 3 组：内部 Agent 执行状态按「状态 / 模型与会话 / 详情」分行左对齐，避免单行过长折行
  if (traceNode.agentState) {
    const a = traceNode.agentState;
    const agentIcon = statusIcon(a.status === 'starting' ? 'running' : a.status === 'completed' ? 'done' : a.status);
    const refMs = sampledAt ? Date.parse(sampledAt) : Date.now();
    const startMs = Date.parse(a.startedAt);
    const endMs = a.status === 'running' || a.status === 'starting' ? refMs : Date.parse(a.updatedAt);
    const durText = !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs
      ? `${a.status === 'running' || a.status === 'starting' ? '已运行' : '用时'} ${formatDuration(endMs - startMs)}`
      : null;

    const headBits = [`${a.executor} [${agentIcon} ${a.status}] ${a.phase}`, durText].filter(Boolean);
    lines.push(`${indent}Agent: ${headBits.join(' · ')}`);

    const subIndent = `${indent}       `;
    const metaBits: string[] = [];
    const modelSpec = [a.harness, a.model].filter(Boolean).join('/');
    if (modelSpec) metaBits.push(`模型 ${modelSpec}${a.effort ? `(${a.effort})` : ''}`);
    if (a.sessionId) metaBits.push(`session ${shortHex(a.sessionId, 14)}`);
    if (metaBits.length > 0) {
      lines.push(`${subIndent}${metaBits.join(' · ')}`);
    }
    if (a.detail) {
      lines.push(...wrapIndented(a.detail, `${subIndent}详情 `, `${subIndent}     `, 78, 3));
    }
  }

  return lines;
}

/**
 * 从任务列表选出最值得在终端 DAG 中展示的任务：
 * - 优先按运行中 > 待验收 > 排队 > 失败 > 退回 > 已交付排序，同级按更新时间倒序；
 * - 默认优先展示活跃任务；若没有活跃任务，回退展示最近的任务，避免终端空屏。
 */
export function selectFocusTasks<T extends DagTaskSummary>(
  tasks: readonly T[],
  options: { readonly limit?: number; readonly includeAll?: boolean } = {},
): T[] {
  const limit = Math.max(1, options.limit ?? 5);
  const sorted = [...tasks].sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status] ?? 9;
    const pb = STATUS_PRIORITY[b.status] ?? 9;
    if (pa !== pb) return pa - pb;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  if (options.includeAll) return sorted.slice(0, limit);
  const active = sorted.filter(t => ACTIVE_STATUSES.has(t.status));
  return (active.length > 0 ? active : sorted).slice(0, limit);
}

function formatStepTag(step: DagTaskStep): string {
  const icon = statusIcon(step.status);
  const attempt = step.attempt > 1 ? ` #${step.attempt}` : '';
  return `${step.key} [${icon}${attempt}]`;
}

/**
 * 将一组步骤渲染为终端 DAG：
 * - 严格线性链且宽度适中时单行紧凑展示：`a [✓] ──▶ b [●] ──▶ c [○]`；
 * - 存在扇出/汇聚或宽度较宽时按 Kahn 拓扑分层展示，标明 `◀─ dep1, dep2` 依赖边。
 */
export function renderStepDag(
  steps: readonly DagTaskStep[],
  options: {
    readonly version?: number;
    readonly indent?: string;
    readonly maxInlineWidth?: number;
    readonly stepTimings?: ReadonlyMap<string, number | null>;
  } = {},
): string[] {
  const indent = options.indent ?? '';
  const maxInlineWidth = options.maxInlineWidth ?? 88;
  if (steps.length === 0) return [];

  const targetVersion = options.version ?? Math.max(...steps.map(s => s.version));
  const active = steps.filter(s => s.version === targetVersion && s.status !== 'superseded');
  if (active.length === 0) return [];

  const byId = new Map<string, DagTaskStep>();
  for (const step of active) byId.set(step.id, step);

  const depsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  for (const step of active) {
    const validDeps = step.upstreamIds.filter(id => id !== step.id && byId.has(id));
    depsOf.set(step.id, validDeps);
    childrenOf.set(step.id, []);
  }
  for (const step of active) {
    for (const depId of depsOf.get(step.id)!) {
      childrenOf.get(depId)!.push(step.id);
    }
  }

  // 检测严格线性链（无分叉、无汇聚、单起点、覆盖全部节点）
  const roots = active.filter(s => depsOf.get(s.id)!.length === 0);
  const isLinear = roots.length === 1
    && active.every(s => depsOf.get(s.id)!.length <= 1 && childrenOf.get(s.id)!.length <= 1);
  if (isLinear) {
    const chain: DagTaskStep[] = [];
    const seen = new Set<string>();
    let cursor: DagTaskStep | undefined = roots[0];
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      const nextId: string | undefined = childrenOf.get(cursor.id)![0];
      cursor = nextId ? byId.get(nextId) : undefined;
    }
    if (chain.length === active.length) {
      const inline = chain.map(step => {
        const tag = formatStepTag(step);
        const dur = options.stepTimings?.get(step.key);
        return typeof dur === 'number' ? tag.replace(/\]$/, ` ${formatDuration(dur)}]`) : tag;
      }).join(' ──▶ ');
      if (indent.length + inline.length <= maxInlineWidth) {
        const lines = [`${indent}${inline}`];
        for (const step of chain) {
          if (step.status === 'failed' && step.error) {
            lines.push(`${indent}  ✗ ${step.key}: ${compactText(step.error, 72)}`);
          }
        }
        return lines;
      }
    }
  }

  // 通用 DAG：Kahn 拓扑分层，环或异常边自动归入末层兜底，永不死循环。
  const inDegree = new Map<string, number>();
  const layerOf = new Map<string, number>();
  const queue: string[] = [];
  for (const step of active) {
    const deg = depsOf.get(step.id)!.length;
    inDegree.set(step.id, deg);
    if (deg === 0) {
      layerOf.set(step.id, 0);
      queue.push(step.id);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const layer = layerOf.get(id) ?? 0;
    for (const childId of childrenOf.get(id)!) {
      const nextLayer = Math.max(layerOf.get(childId) ?? 0, layer + 1);
      layerOf.set(childId, nextLayer);
      const rem = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, rem);
      if (rem === 0) queue.push(childId);
    }
  }
  // 兜底：若出现环边未入队节点，放到最高层 + 1
  const maxResolved = layerOf.size > 0 ? Math.max(...layerOf.values()) : -1;
  for (const step of active) {
    if (!layerOf.has(step.id)) layerOf.set(step.id, maxResolved + 1);
  }

  const layers = new Map<number, DagTaskStep[]>();
  for (const step of active) {
    const layer = layerOf.get(step.id)!;
    const bucket = layers.get(layer) ?? [];
    bucket.push(step);
    layers.set(layer, bucket);
  }

  const maxKeyLen = Math.min(28, Math.max(...active.map(s => s.key.length)));
  const lines: string[] = [];
  for (const layerIndex of [...layers.keys()].sort((a, b) => a - b)) {
    const group = layers.get(layerIndex)!;
    group.forEach((step, idx) => {
      const badge = idx === 0 ? `L${layerIndex}` : '  ';
      const icon = statusIcon(step.status);
      const attempt = step.attempt > 1 ? ` #${step.attempt}` : '';
      const paddedKey = step.key.padEnd(maxKeyLen, ' ');
      const depKeys = depsOf.get(step.id)!.map(id => byId.get(id)!.key);
      const depText = depKeys.length > 0 ? `  ◀─ ${depKeys.join(', ')}` : '';
      const durMs = options.stepTimings?.get(step.key);
      const durText = typeof durMs === 'number' ? `  (${formatDuration(durMs)})` : '';
      lines.push(`${indent}${badge}  ${icon} ${paddedKey}${attempt}${durText}${depText}`.trimEnd());
      if (step.status === 'failed' && step.error) {
        lines.push(...wrapIndented(step.error, `${indent}    ! `, `${indent}      `, 78, 3));
      }
    });
  }
  return lines;
}

/**
 * 渲染整棵任务委派树 + 各节点的步骤 DAG。
 */
export function renderTaskTreeDag(
  tree: DagTaskTreeView,
  options: {
    readonly indent?: string;
    readonly traceNodesById?: ReadonlyMap<string, TraceTreeNodeView>;
    readonly sampledAt?: string;
  } = {},
): string[] {
  const baseIndent = options.indent ?? '';
  const lines: string[] = [];

  const walk = (node: DagTaskTreeNode, prefix: string, isRoot: boolean, isLast: boolean): void => {
    const connector = isRoot ? '' : (isLast ? '└─ ' : '├─ ');
    const icon = statusIcon(node.task.status);
    const delKey = node.delegation ? `[${node.delegation.key}] ` : '';
    const depBadge = node.dependencies.length > 0
      ? `  ◀─ ${node.dependencies.map(d => `${shortHex(d.taskId, 6)}@v${d.version}`).join(', ')}`
      : '';
    lines.push(
      `${prefix}${connector}${icon} ${delKey}${shortHex(node.task.id, 8)} [${node.task.status} v${node.task.version}] `
      + `${node.task.workflow} · ${compactText(node.task.title, 44)}${depBadge}`,
    );

    const childPrefix = isRoot ? prefix : `${prefix}${isLast ? '   ' : '│  '}`;
    const stepIndent = node.children.length > 0 ? `${childPrefix}│  ` : `${childPrefix}   `;
    const traceNode = options.traceNodesById?.get(node.task.id);
    const metaLines = renderTraceMetaLines(traceNode, stepIndent, options.sampledAt);
    lines.push(...metaLines);
    const stepTimings = latestStepDurations(traceNode);
    const stepLines = renderStepDag(node.steps, {
      version: node.task.version,
      indent: stepIndent,
      ...(stepTimings ? { stepTimings } : {}),
    });
    lines.push(...stepLines);

    node.children.forEach((child, idx) => {
      walk(child, childPrefix, false, idx === node.children.length - 1);
    });
  };

  walk(tree.root, baseIndent, true, true);
  return lines;
}

const INSTANCE_OUTCOME: Readonly<Record<string, string>> = {
  review: '待验收',
  delivered: '已交付',
  rejected: '已退回',
  failed: '失败',
};

function renderWorkflowInstances(entries: readonly StatusDagEntry[]): string[] {
  const groups = new Map<string, StatusDagEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.task.workflow) ?? [];
    group.push(entry);
    groups.set(entry.task.workflow, group);
  }

  const lines: string[] = [];
  for (const [workflow, group] of groups) {
    if (lines.length > 0) lines.push('');
    lines.push(`  ${workflow}`);
    group.forEach((entry, i) => {
      const task = entry.task;
      const connector = i === group.length - 1 ? '└─' : '├─';
      const steps = (entry.steps ?? entry.tree?.root.steps ?? [])
        .filter(step => step.version === task.version && step.status !== 'superseded');
      const phases = steps.map(step => {
        // 任务终止时，仓储会把尚未执行的后续步骤一并标为 failed。
        const status = step.status === 'failed' && step.attempt === 0 ? 'queued' : step.status;
        return `${statusIcon(status)} ${step.key}`;
      }).join('  ');
      const outcome = INSTANCE_OUTCOME[task.status];
      lines.push(`    ${connector} ${shortHex(task.id)} ${compactText(task.title, 28)}    ${phases || '阶段不可得'}`
        + (outcome ? `  · ${outcome}` : ''));
    });
  }
  return lines;
}

/** 渲染 Workflow 实例总览，或指定任务的详细 DAG。 */
export function renderStatusDagSnapshot(
  snapshot: StatusDagSnapshot,
  options: { readonly watch?: boolean; readonly intervalMs?: number; readonly lastError?: string | null } = {},
): string {
  const by = snapshot.observability.tasks.byStatus;
  const count = (k: string) => by[k] ?? 0;
  const healthLabel = snapshot.health.ok ? '健康' : '异常';
  const rel = shortHex(snapshot.release.release, 10);

  const archivedCount = snapshot.observability.tasks.archived ?? 0;
  const archivedSuffix = archivedCount > 0 ? `  · 归档 ${archivedCount}` : '';

  const lines: string[] = [
    `AAP 状态观测  ${snapshot.apiUrl}  [${healthLabel}]  发行 ${rel === '-' ? 'dev' : rel}`,
    `任务总览: 总 ${snapshot.observability.tasks.total} | `
      + `${statusIcon('running')} 运行 ${count('running')}  `
      + `${statusIcon('review')} 待验收 ${count('review')}  `
      + `${statusIcon('queued')} 排队 ${count('queued')}  `
      + `${statusIcon('delivered')} 已交付 ${count('delivered')}  `
      + `${statusIcon('failed')} 失败 ${count('failed')}`
      + archivedSuffix,
  ];

  if (snapshot.inbox) {
    const inboxLine = `待我决定: ${snapshot.inbox.totalPending} 项`
      + `（待审批 ${snapshot.inbox.pendingApprovals.length} / 待验收 ${snapshot.inbox.pendingReviews.length}）`;
    lines.push(inboxLine);
    const reviewHints = snapshot.inbox.pendingReviews
      .slice(0, 3)
      .map(r => `${shortHex(r.id, 8)}:${compactText(r.title, 20)}`);
    if (reviewHints.length > 0) {
      lines.push(`  待验收: ${reviewHints.join('  |  ')}`);
    }
  } else {
    lines.push('待我决定: 不可得');
  }

  lines.push('');
  if (snapshot.focusedTaskId) {
    lines.push(`任务 DAG（聚焦 ${shortHex(snapshot.focusedTaskId, 12)}）：`);
  } else {
    lines.push(`Workflow 实例（展示 ${snapshot.entries.length}/${snapshot.totalListedTasks}）：`);
  }

  if (snapshot.entries.length === 0) {
    lines.push(archivedCount > 0
      ? `  当前无活跃任务（已归档 ${archivedCount} 条，运行 aap task list --archived 查看）。`
      : '  当前无任务。运行 aap task submit 派单。');
  } else if (!snapshot.focusedTaskId) {
    lines.push(...renderWorkflowInstances(snapshot.entries));
  } else {
    snapshot.entries.forEach((entry, idx) => {
      if (idx > 0) lines.push('');
      const traceNodesById = entry.trace
        ? new Map(entry.trace.nodes.map(n => [n.taskId, n]))
        : undefined;
      const t = entry.task;

      if (entry.tree) {
        lines.push(...renderTaskTreeDag(entry.tree, {
          indent: '  ',
          ...(traceNodesById ? { traceNodesById, sampledAt: snapshot.sampledAt } : {}),
        }));
      } else {
        lines.push(
          `  ${statusIcon(t.status)} ${shortHex(t.id, 8)} [${t.status} v${t.version}] ${t.workflow} · ${compactText(t.title, 44)}`,
        );
        const traceNode = traceNodesById?.get(t.id);
        lines.push(...renderTraceMetaLines(traceNode, '     ', snapshot.sampledAt));
        const stepTimings = latestStepDurations(traceNode);
        if (entry.steps && entry.steps.length > 0) {
          lines.push(...renderStepDag(entry.steps, {
            version: t.version,
            indent: '     ',
            ...(stepTimings ? { stepTimings } : {}),
          }));
        }
      }
      if (entry.trace && entry.trace.gaps.length > 0) {
        const gapKinds = [...new Set(entry.trace.gaps.map(g => g.kind))].join(', ');
        lines.push(`     ⚠ Trace 缺口 (${entry.trace.gaps.length}): ${gapKinds}`);
      }
    });
  }

  if (options.lastError) {
    lines.push('', `⚠ 最近一次刷新失败：${compactText(options.lastError, 100)}`);
  }

  if (options.watch) {
    const ts = snapshot.sampledAt.includes('T')
      ? snapshot.sampledAt.slice(11, 19)
      : snapshot.sampledAt;
    lines.push(
      '',
      `刷新于 ${ts}  间隔 ${options.intervalMs ?? 1500}ms  图例: ●运行 ◉待验收 ○未开始 ✓完成 ✗失败  (Ctrl-C 退出)`,
    );
  }

  return lines.join('\n');
}
