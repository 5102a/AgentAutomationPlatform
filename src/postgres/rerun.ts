import type { Pool } from 'pg';
import { TaskBusyError, TaskConflict, TaskMissing, type PgTasks, type TaskUpstream, type Workflow } from './tasks.ts';

/**
 * 上游重交精准重跑 + 共享资源写序仲裁锁（M2 / v11 板块 ②，Wave 1.5 修复收口）。
 *
 * 两件事必须分开理解：
 *
 * 1. **重跑计划**完全由 `task_dependencies` 的版本绑定推导：只有**真正绑定到
 *    被重交版本**的下游才会进入计划；若中间节点因 `delivered`/`rejected`/`in-flight`
 *    被跳过，其更深下游不会收到上游版本变更，因此一并标记 `upstream-skipped` 而非产生幽灵版本。
 *    重跑复用 `PgTasks.replan` 产生新版本，绝不改写旧版本行。
 *
 * 2. **写序锁**按 `resource_key` 粒度互斥，持有者由 `(owner_task_id, owner_version)`
 *    标识，租约到期即视为无人持有。锁与既有 advisory lock 域分离。
 */

// 92614001 迁移、92614002 RSI、92614003 委派、92614004 图、92614005..92614008 账本、
// 92614009 共享上下文、92614010 审批；共享资源锁独占 92614011。
const RESOURCE_LOCK = 92614011;

/**
 * 明确不支持自动重跑的工作流（存储层护栏，不是注册表）。
 *
 * ACP 短片依赖服务端冻结的母片引用，缺该上下文时重建出来的计划是错的，因此即使
 * 上层把它登记成可重跑也得在这里拦住。注册表负责「登记了什么」，这条护栏负责
 * 「有些工作流永远不能自动重跑」——两者都要过。
 */
const NEVER_AUTO_RERUN = new Set(['mv.excerpt.v1']);

/**
 * 从已持久化的工作流键还原出可重跑的计划。
 *
 * 存储层**不认识**任何具体工作流：它只问注入的 `resolveWorkflow`，未注入时查
 * 各领域模块加载时自注册的工厂表。都没有命中就显式拒绝，绝不猜、绝不回退到任意
 * 默认工作流——猜错等于把下游换成另一套步骤重跑，产物会静默变样。
 */
export type WorkflowResolver = (key: string) => Workflow | null;

export const MAX_RERUN_DEPTH = 10;
export const DEFAULT_RESOURCE_LEASE_MS = 30_000;
export const MAX_RESOURCE_LEASE_MS = 600_000;
export const MAX_RESOURCE_KEY_CHARS = 200;

export type RerunSkipReason =
  | 'delivered'
  | 'rejected'
  | 'already-replanned'
  | 'in-flight'
  | 'upstream-skipped';

export interface RerunPlanItem {
  readonly taskId: string;
  readonly version: number;
  /** 该下游实际绑定到的直接上游版本（深度为 1 时等于入参 `fromVersion`）。 */
  readonly bindsVersion: number;
  /** 距被重交任务的依赖深度，根下游为 1。 */
  readonly depth: number;
}

export interface RerunPlannedEntry extends RerunPlanItem {
  readonly toVersion?: number;
  readonly reason?: RerunSkipReason;
}

export interface RerunPlan {
  readonly taskId: string;
  readonly fromVersion: number;
  readonly items: readonly RerunPlanItem[];
}

export interface RerunOutcome {
  readonly taskId: string;
  readonly fromVersion: number;
  readonly planned: readonly RerunPlannedEntry[];
  readonly rerun: readonly RerunPlannedEntry[];
  readonly skipped: readonly RerunPlannedEntry[];
}

export interface ResourceOwner {
  readonly taskId: string;
  readonly version: number;
}

export interface ResourceHolder extends ResourceOwner {
  readonly resourceKey: string;
  readonly leaseUntil: string;
  readonly acquiredAt: string;
}

export type ResourceAcquisition =
  | { readonly acquired: true; readonly holder: ResourceHolder; readonly renewed: boolean }
  | { readonly acquired: false; readonly holder: ResourceHolder };

interface DependencyRow {
  task_id: string;
  version: number;
  binds_version: number;
  depth: number;
}

interface ResourceRow {
  resource_key: string;
  owner_task_id: string;
  owner_version: number;
  lease_until: Date | string;
  acquired_at: Date | string;
}

interface TaskStateRow {
  id: string;
  version: number;
  status: string;
  workflow: string;
  input: Record<string, unknown>;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new TaskConflict(`${label}必须是字符串。`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) {
    throw new TaskConflict(`${label}必须是长度 1 到 ${max} 的非空字符串。`);
  }
  return trimmed;
}

function taskIdOf(value: unknown): string {
  const id = text(value, '任务 id', 64);
  if (!UUID.test(id)) throw new TaskConflict('任务 id 必须是 36 位小写 UUID。');
  return id;
}

function versionOf(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TaskConflict(`${label}必须是大于等于 1 的整数。`);
  }
  return value as number;
}

function resourceKeyOf(value: unknown): string {
  const key = text(value, '共享资源 key', MAX_RESOURCE_KEY_CHARS);
  if (key.includes('\\') || key.startsWith('/') || key.split('/').includes('..')) {
    throw new TaskConflict('共享资源 key 不得包含反斜杠、绝对路径或 .. 段。');
  }
  return key;
}

function leaseMsOf(value: unknown): number {
  const lease = value ?? DEFAULT_RESOURCE_LEASE_MS;
  if (!Number.isSafeInteger(lease) || (lease as number) < 1 || (lease as number) > MAX_RESOURCE_LEASE_MS) {
    throw new TaskConflict(`资源锁租约必须是 1 到 ${MAX_RESOURCE_LEASE_MS} 之间的整数毫秒。`);
  }
  return lease as number;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function holderOf(row: ResourceRow): ResourceHolder {
  return {
    resourceKey: row.resource_key,
    taskId: row.owner_task_id,
    version: row.owner_version,
    leaseUntil: iso(row.lease_until),
    acquiredAt: iso(row.acquired_at),
  };
}

export interface PgRerunOptions {
  /**
   * 工作流键 → 工作流定义。省略时使用内置自注册表（各领域模块加载时登记）；
   * 两者都没有时任何重跑都 fail-closed。
   */
  readonly resolveWorkflow?: WorkflowResolver;
}

export class PgRerun {
  readonly pool: Pool;
  readonly tasks: PgTasks;

  /**
   * 内置工作流的重跑工厂，由**各领域模块在加载时自注册**（`local/workflow.ts`、
   * `local/llm-workflow.ts`、`orchestration/lead.ts`）。方向是领域 → 存储，因此不
   * 需要 `src/postgres` 反向 import 任何编排模块。
   *
   * 「某工作流可重跑」与「它的模块被加载」等价：真实进程里装配方必须导入模块才能
   * 派单这类任务，所以库里存在某工作流的任务时它的工厂必然已登记。
   */
  private static readonly builtinFactories = new Map<string, () => Workflow>();

  /**
   * 登记重跑工厂（幂等：同 key 重复登记以最后一次为准，便于测试替换）。
   *
   * 不允许登记 `NEVER_AUTO_RERUN` 里的键：那是「无论谁登记都不能自动重跑」的
   * 存储层护栏，允许登记只会制造一个永远走不到的入口。
   */
  static registerRerunWorkflow(key: string, factory: () => Workflow): void {
    if (typeof key !== 'string' || key.trim() === '') throw new Error('重跑工厂的 key 不能为空。');
    if (NEVER_AUTO_RERUN.has(key)) {
      throw new Error(`工作流 ${key} 不支持自动重跑，不能登记重跑工厂。`);
    }
    if (typeof factory !== 'function') throw new Error(`工作流 ${key} 的重跑工厂必须是函数。`);
    PgRerun.builtinFactories.set(key, factory);
  }

  /** 已自注册的内置工作流键（排序后），用于诊断与回归断言。 */
  static registeredRerunWorkflowKeys(): readonly string[] {
    return [...PgRerun.builtinFactories.keys()].sort();
  }

  private readonly injectedResolver: WorkflowResolver | null;

  constructor(pool: Pool, tasks: PgTasks, options: PgRerunOptions = {}) {
    this.pool = pool;
    this.tasks = tasks;
    this.injectedResolver = options.resolveWorkflow ?? null;
  }

  /**
   * 还原工作流定义的唯一入口：显式注入优先，其次内置自注册表。
   * 两者都没有、或解析结果为 `null` 时统一抛 `TaskConflict`。
   */
  private workflowFor(key: string): Workflow {
    if (NEVER_AUTO_RERUN.has(key)) {
      throw new TaskConflict(
        key === 'mv.excerpt.v1'
          ? 'ACP 短片工作流不支持自动重跑，请走人工重规划。'
          : `工作流 ${key} 不支持自动重跑，请走人工重规划。`,
      );
    }
    const flow = this.injectedResolver
      ? this.injectedResolver(key)
      : PgRerun.builtinFactories.get(key)?.() ?? null;
    if (!flow) throw new TaskConflict(`工作流 ${key} 未登记自动重跑规则。`);
    // 解析结果必须自洽：拿回来的定义若声称是另一个工作流，重跑会把任务换成另一套
    // 步骤却不改持久化键，属于静默改语义，直接拒绝。
    if (flow.key !== key) {
      throw new TaskConflict(`工作流 ${key} 的重跑定义自相矛盾（解析出 ${flow.key}）。`);
    }
    return flow;
  }

  /**
   * 反向遍历 `task_dependencies`，只收集**真正绑定到 `fromVersion`** 的下游。
   * 探测至 `MAX_RERUN_DEPTH + 1` 层，真正发现超限立即报错而非静默截断。
   * 结果对受影响子图执行严格 **Kahn 拓扑排序**（按子图实际依赖入度排序，而非仅按最短路径深度），
   * 确保菱形或“直连 + 间接”依赖中所有受影响上游必然严格先于汇合节点排在前面。
   */
  async planDownstream(taskId: string, fromVersion: number): Promise<RerunPlan> {
    const root = taskIdOf(taskId);
    const version = versionOf(fromVersion, '上游版本');
    const exists = await this.pool.query('SELECT 1 FROM plans WHERE task_id=$1 AND version=$2', [root, version]);
    if (!exists.rowCount) throw new TaskMissing('被重交的任务版本不存在。');

    // 允许向前探测一步（depth <= MAX_RERUN_DEPTH，使下一跳产生 MAX_RERUN_DEPTH + 1），
    // 这样才能真实检测超深依赖并显式报错，绝不静默遗漏深层下游。
    const { rows } = await this.pool.query<DependencyRow>(`
      WITH RECURSIVE downstream(task_id, version, binds_version, depth) AS (
        SELECT d.task_id, d.version, d.upstream_version, 1
        FROM task_dependencies d
        WHERE d.upstream_id = $1 AND d.upstream_version = $2 AND d.task_id <> $1
        UNION
        SELECT d.task_id, d.version, d.upstream_version, w.depth + 1
        FROM downstream w
        JOIN task_dependencies d
          ON d.upstream_id = w.task_id AND d.upstream_version = w.version
        WHERE d.task_id <> w.task_id AND w.depth <= $3
      )
      SELECT DISTINCT ON (task_id, version)
        task_id, version, binds_version, depth
      FROM downstream
      ORDER BY task_id, version, depth, binds_version
    `, [root, version, MAX_RERUN_DEPTH]);

    if (rows.some(row => row.depth > MAX_RERUN_DEPTH)) {
      throw new TaskConflict(`下游依赖深度超过上限 ${MAX_RERUN_DEPTH}，拒绝自动重跑。`);
    }

    if (rows.length <= 1) {
      return {
        taskId: root,
        fromVersion: version,
        items: rows.map(row => ({
          taskId: row.task_id,
          version: row.version,
          bindsVersion: row.binds_version,
          depth: row.depth,
        })),
      };
    }

    // 查出受影响子图内部的所有依赖边，执行严格 Kahn 拓扑排序
    const nodeKey = (id: string, ver: number) => `${id}@${ver}`;
    const itemByKey = new Map<string, DependencyRow>();
    const inDegree = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const row of rows) {
      const key = nodeKey(row.task_id, row.version);
      itemByKey.set(key, row);
      inDegree.set(key, 0);
      children.set(key, []);
    }

    const taskIds = [...new Set(rows.map(r => r.task_id))];
    const { rows: edges } = await this.pool.query<{
      task_id: string; version: number; upstream_id: string; upstream_version: number;
    }>(`
      SELECT task_id, version, upstream_id, upstream_version
      FROM task_dependencies
      WHERE task_id = ANY($1::uuid[])
    `, [taskIds]);

    const seenEdge = new Set<string>();
    for (const edge of edges) {
      const toKey = nodeKey(edge.task_id, edge.version);
      const fromKey = nodeKey(edge.upstream_id, edge.upstream_version);
      if (!itemByKey.has(toKey) || !itemByKey.has(fromKey) || fromKey === toKey) continue;
      const edgeId = `${fromKey}->${toKey}`;
      if (seenEdge.has(edgeId)) continue;
      seenEdge.add(edgeId);
      children.get(fromKey)!.push(toKey);
      inDegree.set(toKey, (inDegree.get(toKey) ?? 0) + 1);
    }

    const compareKey = (aKey: string, bKey: string): number => {
      const a = itemByKey.get(aKey)!;
      const b = itemByKey.get(bKey)!;
      return a.depth - b.depth
        || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : a.version - b.version);
    };

    const ready = [...itemByKey.keys()].filter(k => (inDegree.get(k) ?? 0) === 0).sort(compareKey);
    const topo: DependencyRow[] = [];
    while (ready.length > 0) {
      const current = ready.shift()!;
      topo.push(itemByKey.get(current)!);
      for (const next of children.get(current) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 1) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) {
          ready.push(next);
          ready.sort(compareKey);
        }
      }
    }
    if (topo.length !== rows.length) {
      throw new TaskConflict('下游依赖子图存在循环依赖，拒绝自动重跑。');
    }

    return {
      taskId: root,
      fromVersion: version,
      items: topo.map(row => ({
        taskId: row.task_id,
        version: row.version,
        bindsVersion: row.binds_version,
        depth: row.depth,
      })),
    };
  }

  /**
   * 重跑受影响的下游。
   *
   * 语义（写进代码即契约）：
   * - 上游（根任务）当前版本必须已越过 `fromVersion`，否则说明上游根本没有产出新版本，
   *   此时重跑只会把在途下游重新绑回同一个旧版本并静默 `superseded` 掉它们的执行进度，
   *   因此直接抛 `TaskConflict` 拒绝；
   * - 执行任何 `replan` 之前，先预检所有待重跑下游的工作流是否已登记重跑规则，避免半截提交；
   * - `delivered` / `rejected` / `in-flight` 下游不自动重跑并标记跳过原因；
   * - 若某深层下游的全部受牵连直接上游均被跳过，则该下游也标记 `upstream-skipped` 不产生幽灵版本；
   * - 其余下游逐个 `replan` 产生新版本，并在 `rerun` 中记录 `toVersion` 与改绑后的新上游版本。
   */
  async recomputeDownstream(taskId: string, fromVersion: number): Promise<RerunOutcome> {
    const plan = await this.planDownstream(taskId, fromVersion);
    const planned: RerunPlannedEntry[] = [];
    const rerun: RerunPlannedEntry[] = [];
    const skipped: RerunPlannedEntry[] = [];

    // fail-closed：上游根任务当前版本必须已前进。版本未前进意味着没有新产物可传播，
    // 继续执行只会把下游重绑回同一 `fromVersion` 并 superseded 在途步骤，直接拒绝。
    const { rows: [rootState] } = await this.pool.query<{ version: number }>(
      'SELECT version FROM tasks WHERE id=$1', [plan.taskId]);
    if (!rootState) throw new TaskMissing('被重交的任务不存在。');
    if (rootState.version <= plan.fromVersion) {
      throw new TaskConflict(
        `上游任务版本尚未前进（当前 v${rootState.version}，被重交版本 v${plan.fromVersion}），无需重跑下游。`,
      );
    }

    // 改绑用的「上游新版本」映射。重跑根若已前进到新版本（典型的重交时序），
    // 以它当前版本入表；triggered 记录所有「已发生上游变化」的节点（含根）。
    const advanced = new Map<string, number>();
    const triggered = new Set<string>([plan.taskId]);
    advanced.set(plan.taskId, rootState.version);

    // 直接遵循 planDownstream 产出的严格 Kahn 拓扑序，确保所有受影响上游必然先于汇合下游处理。
    const ordered = [...plan.items];

    // 前置检查：所有非终态、版本匹配的候选下游必须拥有已登记重跑规则，防止半截重跑。
    for (const item of ordered) {
      const { rows: [state] } = await this.pool.query<TaskStateRow>(`
        SELECT t.id, t.version, t.status, t.workflow, p.input
        FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.id=$1
      `, [item.taskId]);
      if (state && state.version === item.version && state.status !== 'delivered' && state.status !== 'rejected') {
        this.workflowFor(state.workflow);
      }
    }

    // 按 Kahn 拓扑序处理，保证所有上游先于汇合下游重跑。
    for (const item of ordered) {
      const { rows: [state] } = await this.pool.query<TaskStateRow>(`
        SELECT t.id, t.version, t.status, t.workflow, p.input
        FROM tasks t JOIN plans p ON p.task_id=t.id AND p.version=t.version
        WHERE t.id=$1
      `, [item.taskId]);
      if (!state) {
        skipped.push({ ...item, reason: 'already-replanned' });
        continue;
      }
      if (state.version !== item.version) {
        // Round 3 P1-2 防御（严格完整上游绑定核对）：
        // 核对原版本 `item.version` 的全部直接上游，与新版本 `state.version` 的当前直接上游逐一比对：
        // - 必须至少有一条直接上游在本轮触发了升级（triggered）；
        // - 所有在本轮触发升级的直接上游，在新版本中必须都已绑定到本轮对应的 `advanced.get(dep.taskId)`；
        // - 所有未受本轮影响的直接上游，在新版本中必须仍保留原绑定版本（无无关增删/改绑）；
        // - 全部完全匹配，才视为已由本轮完整升级并恢复传播 `(taskId -> state.version)`；
        //   若新版本只绑定了部分上游（如另一条分支仍在旧版）而本身仍可重规划，必须补齐改绑产生新版本！
        if (state.version > item.version) {
          const oldDeps = await this.currentUpstreams(item.taskId, item.version);
          const currentDeps = await this.currentUpstreams(item.taskId, state.version);
          const triggeredOldDeps = oldDeps.filter(dep => triggered.has(dep.taskId));
          const expectedRebound = new Map<string, number>(
            oldDeps.map(dep => [dep.taskId, advanced.get(dep.taskId) ?? dep.version]),
          );
          const currentMap = new Map<string, number>(
            currentDeps.map(dep => [dep.taskId, dep.version]),
          );
          const exactMatch = triggeredOldDeps.length > 0
            && currentMap.size === expectedRebound.size
            && [...expectedRebound.entries()].every(([upId, upVer]) => currentMap.get(upId) === upVer);

          if (exactMatch) {
            advanced.set(item.taskId, state.version);
            triggered.add(item.taskId);
            planned.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
            skipped.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
            continue;
          }

          // 若新版本已绑定到本轮部分触发上游，但仍有其他受影响上游尚未对齐（例如菱形依赖中断或半绑定），
          // 且任务当前非终态非在途、且不涉及无关解绑，则基于当前版本补齐改绑全部受影响上游。
          const hasAnyCurrentBindingToThisRun = triggeredOldDeps.some(
            dep => currentMap.get(dep.taskId) === advanced.get(dep.taskId),
          );
          const hasMissingOrStaleTriggeredUpstream = triggeredOldDeps.some(
            dep => currentMap.has(dep.taskId) && currentMap.get(dep.taskId) !== advanced.get(dep.taskId),
          );
          if (
            hasAnyCurrentBindingToThisRun
            && hasMissingOrStaleTriggeredUpstream
            && state.status !== 'delivered'
            && state.status !== 'rejected'
          ) {
            const workflow = this.workflowFor(state.workflow);
            const patchedRebound: TaskUpstream[] = currentDeps.map(dep => ({
              taskId: dep.taskId,
              version: advanced.get(dep.taskId) ?? dep.version,
            }));
            const inFlight = await this.hasLiveRunningStep(item.taskId, state.version);
            if (!inFlight) {
              planned.push(item);
              const patchedVersion = await this.replanIfIdle(item.taskId, state.version, workflow, patchedRebound);
              if (patchedVersion !== null) {
                advanced.set(item.taskId, patchedVersion);
                triggered.add(item.taskId);
                rerun.push({ ...item, toVersion: patchedVersion });
                continue;
              }
              skipped.push({ ...item, reason: 'in-flight' });
              continue;
            }
            planned.push(item);
            skipped.push({ ...item, reason: 'in-flight' });
            continue;
          }
        }
        planned.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
        skipped.push({ ...item, toVersion: state.version, reason: 'already-replanned' });
        continue;
      }

      // 若该下游没有任何直接上游已触发重跑（例如中段 B 被 delivered / rejected / in-flight 跳过），
      // 则该下游不应产生幽灵版本，显式标记 upstream-skipped。
      const deps = await this.currentUpstreams(item.taskId, item.version);
      const hasTriggeredUpstream = deps.some(dep => triggered.has(dep.taskId));
      if (!hasTriggeredUpstream) {
        planned.push(item);
        skipped.push({ ...item, reason: 'upstream-skipped' });
        continue;
      }

      if (state.status === 'delivered') {
        planned.push(item);
        skipped.push({ ...item, reason: 'delivered' });
        continue;
      }
      if (state.status === 'rejected') {
        planned.push(item);
        skipped.push({ ...item, reason: 'rejected' });
        continue;
      }

      const workflow = this.workflowFor(state.workflow);
      const rebound: TaskUpstream[] = deps.map(dep => ({
        taskId: dep.taskId,
        version: advanced.get(dep.taskId) ?? dep.version,
      }));

      // 在任务行锁保护下原子复查 in-flight 状态：避免在 check 与 replan 之间被 Worker 领走而遭抢占。
      const inFlight = await this.hasLiveRunningStep(item.taskId, item.version);
      if (inFlight) {
        planned.push(item);
        skipped.push({ ...item, reason: 'in-flight' });
        continue;
      }

      planned.push(item);
      const toVersion = await this.replanIfIdle(item.taskId, item.version, workflow, rebound);
      if (toVersion === null) {
        skipped.push({ ...item, reason: 'in-flight' });
        continue;
      }
      advanced.set(item.taskId, toVersion);
      triggered.add(item.taskId);
      rerun.push({ ...item, toVersion });
    }

    return {
      taskId: plan.taskId,
      fromVersion: plan.fromVersion,
      planned,
      rerun,
      skipped,
    };
  }

  private async currentUpstreams(taskId: string, version: number): Promise<readonly TaskUpstream[]> {
    const { rows } = await this.pool.query<{ upstream_id: string; upstream_version: number }>(`
      SELECT upstream_id, upstream_version FROM task_dependencies
      WHERE task_id=$1 AND version=$2 ORDER BY upstream_id
    `, [taskId, version]);
    return rows.map(row => ({
      taskId: row.upstream_id,
      version: row.upstream_version,
    }));
  }

  private async hasLiveRunningStep(taskId: string, version: number): Promise<boolean> {
    const { rows: [running] } = await this.pool.query<{ live: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM steps
        WHERE task_id=$1 AND version=$2 AND status='running' AND lease_until > clock_timestamp()
      ) AS live
    `, [taskId, version]);
    return Boolean(running?.live);
  }

  /**
   * 通过 `PgTasks.replan(..., { requireIdle: true })` 在持有 `lockTask` 行锁的单个事务内
   * 原子完成「无活跃租约步骤校验 + 版本递增重规划」，彻底消除检查与重规划之间的 TOCTOU 窗口。
   * 命中 `TaskBusyError` 时返回 `null`，由调用方标记为 `skipped: 'in-flight'`。
   */
  private async replanIfIdle(
    taskId: string,
    expectedVersion: number,
    workflow: Workflow,
    upstreams: readonly TaskUpstream[],
  ): Promise<number | null> {
    try {
      return await this.tasks.replan(
        taskId,
        expectedVersion,
        workflow,
        previous => previous,
        upstreams,
        undefined,
        { requireIdle: true },
      );
    } catch (error) {
      if (error instanceof TaskBusyError) return null;
      throw error;
    }
  }

  /**
   * 获取（或续租）共享资源写序锁。
   *
   * - 同一 owner 重复获取只续租，返回 `renewed: true`；
   * - 他人持有且租约未过期时返回 `acquired: false` 与当前持有者，**不抛错**；
   * - 租约已过期则直接抢占。
   */
  async acquireResource(
    resourceKey: string,
    owner: ResourceOwner,
    leaseMs: number = DEFAULT_RESOURCE_LEASE_MS,
  ): Promise<ResourceAcquisition> {
    const key = resourceKeyOf(resourceKey);
    const ownerTaskId = taskIdOf(owner?.taskId);
    const ownerVersion = versionOf(owner?.version, '持有者版本');
    const lease = leaseMsOf(leaseMs);

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [RESOURCE_LOCK, key]);
      const { rows: [existing] } = await db.query<ResourceRow & { live: boolean }>(`
        SELECT resource_key, owner_task_id, owner_version, lease_until, acquired_at,
               (lease_until > clock_timestamp()) AS live
        FROM shared_resource_locks WHERE resource_key=$1 FOR UPDATE
      `, [key]);

      if (existing) {
        const sameOwner = existing.owner_task_id === ownerTaskId && existing.owner_version === ownerVersion;
        if (sameOwner) {
          const { rows: [renewed] } = await db.query<ResourceRow>(`
            UPDATE shared_resource_locks
            SET lease_until = clock_timestamp() + $2::int * interval '1 millisecond'
            WHERE resource_key=$1 RETURNING *
          `, [key, lease]);
          await db.query('COMMIT');
          return { acquired: true, holder: holderOf(renewed), renewed: true };
        }
        if (existing.live) {
          await db.query('COMMIT');
          return { acquired: false, holder: holderOf(existing) };
        }
        const { rows: [taken] } = await db.query<ResourceRow>(`
          UPDATE shared_resource_locks
          SET owner_task_id=$2, owner_version=$3,
              lease_until = clock_timestamp() + $4::int * interval '1 millisecond',
              acquired_at = clock_timestamp()
          WHERE resource_key=$1 RETURNING *
        `, [key, ownerTaskId, ownerVersion, lease]);
        await db.query('COMMIT');
        return { acquired: true, holder: holderOf(taken), renewed: false };
      }

      const { rows: [created] } = await db.query<ResourceRow>(`
        INSERT INTO shared_resource_locks(resource_key, owner_task_id, owner_version, lease_until)
        VALUES ($1, $2, $3, clock_timestamp() + $4::int * interval '1 millisecond')
        RETURNING *
      `, [key, ownerTaskId, ownerVersion, lease]);
      await db.query('COMMIT');
      return { acquired: true, holder: holderOf(created), renewed: false };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /**
   * 释放共享资源锁。只有当前持有者可以释放；锁本就不存在时返回 false（幂等）。
   */
  async releaseResource(resourceKey: string, owner: ResourceOwner): Promise<boolean> {
    const key = resourceKeyOf(resourceKey);
    const ownerTaskId = taskIdOf(owner?.taskId);
    const ownerVersion = versionOf(owner?.version, '持有者版本');

    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2::text))', [RESOURCE_LOCK, key]);
      const { rows: [existing] } = await db.query<ResourceRow>(
        'SELECT * FROM shared_resource_locks WHERE resource_key=$1 FOR UPDATE', [key]);
      if (!existing) {
        await db.query('COMMIT');
        return false;
      }
      if (existing.owner_task_id !== ownerTaskId || existing.owner_version !== ownerVersion) {
        throw new TaskConflict(
          `共享资源 ${key} 当前由任务 ${existing.owner_task_id} v${existing.owner_version} 持有，非持有者不能释放。`,
        );
      }
      await db.query('DELETE FROM shared_resource_locks WHERE resource_key=$1', [key]);
      await db.query('COMMIT');
      return true;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  /**
   * 在持有写序锁的前提下执行 `fn`；无论 `fn` 成功或抛错都会释放锁。
   */
  async withResource<T>(
    resourceKey: string,
    owner: ResourceOwner,
    leaseMs: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const acquisition = await this.acquireResource(resourceKey, owner, leaseMs);
    if (!acquisition.acquired) {
      throw new TaskConflict(
        `共享资源 ${acquisition.holder.resourceKey} 正由任务 ${acquisition.holder.taskId} `
        + `v${acquisition.holder.version} 持有，租约至 ${acquisition.holder.leaseUntil}。`,
      );
    }
    try {
      return await fn();
    } finally {
      await this.releaseResource(resourceKey, owner).catch(() => undefined);
    }
  }
}
