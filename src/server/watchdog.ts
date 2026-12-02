import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { reclaimStaleSlots } from '../execution/runtime-slots.ts';
import { DEFAULT_STALE_AFTER_MS, type PgWorkerRegistry } from '../postgres/workers.ts';
import { AlertNotifier, type AlertNotifierStats } from './notifier.ts';

/**
 * 控制面 7×24 后台巡检器（ControlPlaneWatchdog）。
 *
 * 解决无人值守高并发运行时的四类核心隐患：
 * 1. 死 Worker 僵尸步骤租约：主动调用 `reapDeadWorkerLeases` 加速回收，不等下游领单；
 * 2. 任务卡死 / 阻塞早发现：扫描长期 `queued` 无人领、长期 `running` 无进展、长期等待
 *    `review` / `approval` 以及新近 `failed` / `rejected` 的任务，通过 `AlertNotifier` 及时上升；
 * 3. 系统退化监控：活跃 Worker 数跌破下限、数据库连接池持续排队 `waitingCount > 0` 立即预警并在恢复时通知；
 * 4. 7×24 卫生自洁：周期性回收死 PID / TTL 过期的运行槽位，以及安全清理已终态任务遗留的孤儿 worktree 目录。
 */

export interface WatchdogOptions {
  readonly pool: Pool;
  readonly workers?: PgWorkerRegistry | null;
  readonly notifier?: AlertNotifier;
  readonly artifactDir?: string;
  readonly slotsDir?: string;
  readonly intervalMs?: number;
  readonly staleWorkerAfterMs?: number;
  readonly minActiveWorkers?: number;
  readonly queuedStallMs?: number;
  readonly runningStallMs?: number;
  readonly humanWaitMs?: number;
  readonly cleanupIntervalMs?: number;
  readonly orphanWorktreeAgeMs?: number;
  readonly now?: () => number;
  readonly onLog?: (entry: Record<string, unknown>) => void;
}

export interface WatchdogTickSummary {
  readonly at: string;
  readonly reapedWorkers: number;
  readonly reapedSteps: number;
  readonly activeWorkers: number | null;
  readonly stalledQueuedTasks: number;
  readonly stalledRunningSteps: number;
  readonly waitingHumanCount: number;
  readonly newFailedTasks: number;
  readonly poolWaitingCount: number;
  readonly reclaimedSlots: number;
  readonly cleanedOrphanWorktrees: number;
  readonly alertsEmitted: number;
}

export interface WatchdogSnapshot {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly intervalMs: number;
  readonly tickCount: number;
  readonly lastTickAt: string | null;
  readonly lastError: string | null;
  readonly reapedStepsTotal: number;
  readonly reclaimedSlotsTotal: number;
  readonly cleanedOrphanWorktreesTotal: number;
  readonly activeWorkers: number | null;
  readonly notifier: AlertNotifierStats;
}

export const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;
export const DEFAULT_QUEUED_STALL_MS = 5 * 60_000;
export const DEFAULT_RUNNING_STALL_MS = 8 * 60_000;
export const DEFAULT_HUMAN_WAIT_MS = 10 * 60_000;
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_ORPHAN_WORKTREE_AGE_MS = 2 * 60 * 60_000;

function parsePositiveIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
}

export function watchdogOptionsFromEnv(
  base: Pick<WatchdogOptions, 'pool' | 'workers' | 'artifactDir' | 'notifier' | 'onLog'>,
  env: NodeJS.ProcessEnv = process.env,
): WatchdogOptions {
  return {
    ...base,
    notifier: base.notifier ?? AlertNotifier.fromEnv(env),
    intervalMs: parsePositiveIntEnv(env, 'AAP_WATCHDOG_INTERVAL_MS', DEFAULT_WATCHDOG_INTERVAL_MS, 1000),
    staleWorkerAfterMs: parsePositiveIntEnv(env, 'AAP_WORKER_STALE_MS', DEFAULT_STALE_AFTER_MS, 1000),
    minActiveWorkers: parsePositiveIntEnv(env, 'AAP_WATCHDOG_MIN_WORKERS', 1, 0),
    queuedStallMs: parsePositiveIntEnv(env, 'AAP_WATCHDOG_QUEUED_STALL_MS', DEFAULT_QUEUED_STALL_MS, 1000),
    runningStallMs: parsePositiveIntEnv(env, 'AAP_WATCHDOG_RUNNING_STALL_MS', DEFAULT_RUNNING_STALL_MS, 1000),
    humanWaitMs: parsePositiveIntEnv(env, 'AAP_WATCHDOG_HUMAN_WAIT_MS', DEFAULT_HUMAN_WAIT_MS, 1000),
    cleanupIntervalMs: parsePositiveIntEnv(env, 'AAP_WATCHDOG_CLEANUP_INTERVAL_MS', DEFAULT_CLEANUP_INTERVAL_MS, 1000),
    orphanWorktreeAgeMs: parsePositiveIntEnv(env, 'AAP_ORPHAN_WORKTREE_AGE_MS', DEFAULT_ORPHAN_WORKTREE_AGE_MS, 1000),
  };
}

interface QueuedTaskRow {
  id: string;
  title: string;
  workflow: string;
  updated_at: Date | string;
}

interface RunningStepRow {
  task_id: string;
  title: string;
  workflow: string;
  step_key: string;
  attempt: number;
  task_updated_at: Date | string;
  lease_until: Date | string | null;
  attempt_id: string | null;
  started_at_ms: string | null;
  last_progress_at_ms: string | null;
}

interface FailedTaskRow {
  id: string;
  title: string;
  workflow: string;
  status: string;
  updated_at: Date | string;
}

interface HumanWaitRow {
  kind: 'review' | 'approval';
  ref_id: string;
  task_id: string;
  title: string;
  since: Date | string;
}

function toMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class ControlPlaneWatchdog {
  private readonly pool: Pool;
  private readonly workers: PgWorkerRegistry | null;
  private readonly notifier: AlertNotifier;
  private readonly artifactDir: string | null;
  private readonly slotsDir?: string;
  private readonly intervalMs: number;
  private readonly staleWorkerAfterMs: number;
  private readonly minActiveWorkers: number;
  private readonly queuedStallMs: number;
  private readonly runningStallMs: number;
  private readonly humanWaitMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly orphanWorktreeAgeMs: number;
  private readonly now: () => number;
  private readonly onLog?: (entry: Record<string, unknown>) => void;

  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<WatchdogTickSummary> | null = null;
  private stopped = false;

  private tickCount = 0;
  private lastTickAt: string | null = null;
  private lastError: string | null = null;
  private reapedStepsTotal = 0;
  private reclaimedSlotsTotal = 0;
  private cleanedOrphanWorktreesTotal = 0;
  private lastActiveWorkers: number | null = null;
  private sawActiveWorker = false;
  private consecutivePoolWaitTicks = 0;
  private lastCleanupAtMs = 0;
  private initializedFailureBaseline = false;
  private readonly notifiedTerminalFailures = new Set<string>();

  constructor(options: WatchdogOptions) {
    this.pool = options.pool;
    this.workers = options.workers ?? null;
    this.notifier = options.notifier ?? new AlertNotifier();
    this.artifactDir = options.artifactDir ? resolve(options.artifactDir) : null;
    this.slotsDir = options.slotsDir;
    this.intervalMs = Math.max(200, options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS);
    this.staleWorkerAfterMs = Math.max(1000, options.staleWorkerAfterMs ?? DEFAULT_STALE_AFTER_MS);
    this.minActiveWorkers = Math.max(0, options.minActiveWorkers ?? 1);
    this.queuedStallMs = Math.max(100, options.queuedStallMs ?? DEFAULT_QUEUED_STALL_MS);
    this.runningStallMs = Math.max(100, options.runningStallMs ?? DEFAULT_RUNNING_STALL_MS);
    this.humanWaitMs = Math.max(100, options.humanWaitMs ?? DEFAULT_HUMAN_WAIT_MS);
    this.cleanupIntervalMs = Math.max(100, options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS);
    this.orphanWorktreeAgeMs = Math.max(100, options.orphanWorktreeAgeMs ?? DEFAULT_ORPHAN_WORKTREE_AGE_MS);
    this.now = options.now ?? Date.now;
    this.onLog = options.onLog;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.runTickOnce().catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
    // 启动后立即建立基线（不阻塞调用方）
    void this.runTickOnce().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      await this.inflight.catch(() => {});
    }
  }

  snapshot(): WatchdogSnapshot {
    return {
      enabled: true,
      running: this.timer !== null && !this.stopped,
      intervalMs: this.intervalMs,
      tickCount: this.tickCount,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      reapedStepsTotal: this.reapedStepsTotal,
      reclaimedSlotsTotal: this.reclaimedSlotsTotal,
      cleanedOrphanWorktreesTotal: this.cleanedOrphanWorktreesTotal,
      activeWorkers: this.lastActiveWorkers,
      notifier: this.notifier.stats(),
    };
  }

  /** 执行单轮确定性巡检（防重入，供定时器与故障注入测试共用）。 */
  runTickOnce(): Promise<WatchdogTickSummary> {
    if (this.inflight) return this.inflight;
    const promise = this.executeTick().finally(() => {
      this.inflight = null;
    });
    this.inflight = promise;
    return promise;
  }

  private async executeTick(): Promise<WatchdogTickSummary> {
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    let reapedWorkers = 0;
    let reapedSteps = 0;
    let activeWorkers: number | null = null;
    let stalledQueuedTasks = 0;
    let stalledRunningSteps = 0;
    let waitingHumanCount = 0;
    let newFailedTasks = 0;
    let reclaimedSlots = 0;
    let cleanedOrphanWorktrees = 0;
    let alertsEmitted = 0;
    const poolWaitingCount = this.pool.waitingCount;

    try {
      // 1. 死 Worker 租约加速回收 + 活跃 Worker 下限巡检
      if (this.workers) {
        const reaped = await this.workers.reapDeadWorkerLeases({ staleAfterMs: this.staleWorkerAfterMs });
        reapedWorkers = reaped.reapedWorkers.length;
        reapedSteps = reaped.releasedStepCount;
        this.reapedStepsTotal += reapedSteps;
        if (reapedSteps > 0) {
          this.onLog?.({
            event: 'watchdog.reaped_dead_leases',
            reapedWorkers: reaped.reapedWorkers,
            releasedStepCount: reapedSteps,
          });
        }
        const list = await this.workers.listWorkers({ staleAfterMs: this.staleWorkerAfterMs });
        activeWorkers = list.filter(w => w.alive && w.status === 'active').length;
        this.lastActiveWorkers = activeWorkers;
        if (activeWorkers >= this.minActiveWorkers) {
          if (activeWorkers > 0) this.sawActiveWorker = true;
          const recovered = await this.notifier.markResolved('service.workers.low', {
            title: '活跃 Worker 数量已恢复',
            summary: `当前活跃 Worker 数已恢复至 ${activeWorkers}（下限 ${this.minActiveWorkers}）。`,
            details: { activeWorkers, minActiveWorkers: this.minActiveWorkers },
          });
          if (recovered) alertsEmitted += 1;
        } else if (this.minActiveWorkers > 0 && (this.sawActiveWorker || list.length > 0)) {
          const sent = await this.notifier.notify({
            dedupKey: 'service.workers.low',
            event: 'service.degraded',
            severity: activeWorkers === 0 ? 'critical' : 'warning',
            title: activeWorkers === 0 ? '无可用活跃 Worker' : '活跃 Worker 数量低于下限',
            summary: `当前活跃 Worker 仅 ${activeWorkers} 个（期望 >= ${this.minActiveWorkers}），新任务可能排队阻塞。`,
            details: { activeWorkers, minActiveWorkers: this.minActiveWorkers, totalRegistered: list.length },
          });
          if (sent) alertsEmitted += 1;
        }
      }

      // 2. 扫描长期 queued 无人领取的任务
      const queuedCutoff = new Date(nowMs - this.queuedStallMs).toISOString();
      const { rows: queuedRows } = await this.pool.query<QueuedTaskRow>(
        `SELECT id::text AS id, title, workflow, updated_at
         FROM tasks
         WHERE status = 'queued' AND updated_at <= $1::timestamptz
         ORDER BY updated_at ASC
         LIMIT 50`,
        [queuedCutoff],
      );
      stalledQueuedTasks = queuedRows.length;
      const currentQueuedKeys = new Set<string>();
      for (const row of queuedRows) {
        const key = `task.stalled.queued:${row.id}`;
        currentQueuedKeys.add(key);
        const ageSec = Math.max(1, Math.round((nowMs - toMs(row.updated_at)) / 1000));
        const sent = await this.notifier.notify({
          dedupKey: key,
          event: 'task.stalled',
          severity: 'warning',
          taskId: row.id,
          title: `任务排队超时未领取：${row.title}`,
          summary: `任务 ${row.id.slice(0, 8)}（${row.workflow}）已在 queued 滞留 ${ageSec}s，请检查 Worker 存活或能力匹配。`,
          details: { taskId: row.id, workflow: row.workflow, status: 'queued', waitedSeconds: ageSec },
        });
        if (sent) alertsEmitted += 1;
      }
      // 清理已不再滞留的 queued 告警
      for (const activeKey of this.notifier.stats().activeAlertKeys) {
        if (activeKey.startsWith('task.stalled.queued:') && !currentQueuedKeys.has(activeKey)) {
          const taskId = activeKey.slice('task.stalled.queued:'.length);
          const rec = await this.notifier.markResolved(activeKey, {
            title: '任务排队阻塞已解除',
            summary: `任务 ${taskId.slice(0, 8)} 已离开长时间 queued 状态。`,
            details: { taskId },
          });
          if (rec) alertsEmitted += 1;
        }
      }

      // 3. 扫描长期 running 无进展的步骤
      const { rows: runningRows } = await this.pool.query<RunningStepRow>(
        `SELECT s.task_id::text AS task_id,
                t.title,
                t.workflow,
                s.key AS step_key,
                s.attempt,
                t.updated_at AS task_updated_at,
                s.lease_until,
                s.output->'deliveryAttempt'->>'id' AS attempt_id,
                s.output->'deliveryAttempt'->>'startedAt' AS started_at_ms,
                s.output->'deliveryAttempt'->>'lastProgressAt' AS last_progress_at_ms
         FROM steps s
         JOIN tasks t ON t.id = s.task_id AND t.version = s.version
         WHERE t.status = 'running' AND s.status = 'running'
         LIMIT 100`,
      );
      const activeAttemptIds = new Set<string>();
      const currentRunningKeys = new Set<string>();
      for (const row of runningRows) {
        if (row.attempt_id) activeAttemptIds.add(row.attempt_id);
        const progressMs = Number(row.last_progress_at_ms) || Number(row.started_at_ms) || toMs(row.task_updated_at);
        if (progressMs > 0 && nowMs - progressMs >= this.runningStallMs) {
          stalledRunningSteps += 1;
          const key = `task.stalled.running:${row.task_id}:${row.step_key}`;
          currentRunningKeys.add(key);
          const idleSec = Math.max(1, Math.round((nowMs - progressMs) / 1000));
          const sent = await this.notifier.notify({
            dedupKey: key,
            event: 'task.stalled',
            severity: 'warning',
            taskId: row.task_id,
            title: `运行阶段长时间无进展：${row.title}`,
            summary: `任务 ${row.task_id.slice(0, 8)} 步骤 ${row.step_key}（第 ${row.attempt} 次尝试）已连续 ${idleSec}s 未见进展。`,
            details: {
              taskId: row.task_id,
              workflow: row.workflow,
              stepKey: row.step_key,
              attempt: row.attempt,
              idleSeconds: idleSec,
            },
          });
          if (sent) alertsEmitted += 1;
        }
      }
      for (const activeKey of this.notifier.stats().activeAlertKeys) {
        if (activeKey.startsWith('task.stalled.running:') && !currentRunningKeys.has(activeKey)) {
          const rest = activeKey.slice('task.stalled.running:'.length);
          const rec = await this.notifier.markResolved(activeKey, {
            title: '阶段无进展告警已恢复',
            summary: `步骤 ${rest} 已恢复推进或结束。`,
            details: { target: rest },
          });
          if (rec) alertsEmitted += 1;
        }
      }

      // 4. 扫描等待人工验收（review）或人工审批（pending approval）超期项
      const humanCutoff = new Date(nowMs - this.humanWaitMs).toISOString();
      const humanItems: HumanWaitRow[] = [];
      const { rows: reviewRows } = await this.pool.query<QueuedTaskRow>(
        `SELECT id::text AS id, title, workflow, updated_at
         FROM tasks
         WHERE status = 'review' AND updated_at <= $1::timestamptz
         ORDER BY updated_at ASC
         LIMIT 30`,
        [humanCutoff],
      );
      for (const row of reviewRows) {
        humanItems.push({ kind: 'review', ref_id: row.id, task_id: row.id, title: row.title, since: row.updated_at });
      }
      const approvalRows = await this.pool.query<{ id: string; task_id: string; summary: string; created_at: Date | string }>(
        `SELECT id::text AS id, task_id, COALESCE(summary, kind) AS summary, created_at
         FROM approval_requests
         WHERE status = 'pending' AND created_at <= $1::timestamptz
         ORDER BY created_at ASC
         LIMIT 30`,
        [humanCutoff],
      ).then(res => res.rows, () => []);
      for (const row of approvalRows) {
        humanItems.push({ kind: 'approval', ref_id: row.id, task_id: row.task_id, title: row.summary, since: row.created_at });
      }
      waitingHumanCount = humanItems.length;
      for (const item of humanItems) {
        const waitSec = Math.max(1, Math.round((nowMs - toMs(item.since)) / 1000));
        const sent = await this.notifier.notify({
          dedupKey: `task.needs_human:${item.kind}:${item.ref_id}`,
          event: 'task.needs_human',
          severity: 'info',
          taskId: item.task_id,
          title: item.kind === 'review' ? `任务待验收提醒：${item.title}` : `人工审批超期提醒：${item.title}`,
          summary: `已等待 ${waitSec}s，请运行 aap inbox 查看并处理。`,
          details: { kind: item.kind, refId: item.ref_id, taskId: item.task_id, waitedSeconds: waitSec },
        }, { trackActive: false });
        if (sent) alertsEmitted += 1;
      }

      // 5. 新近进入终态 failed / rejected 的任务即时通知（首次巡检仅建基线，不补发陈年失败）
      const { rows: failedRows } = await this.pool.query<FailedTaskRow>(
        `SELECT id::text AS id, title, workflow, status, updated_at
         FROM tasks
         WHERE status IN ('failed', 'rejected')
         ORDER BY updated_at DESC
         LIMIT 100`,
      );
      if (!this.initializedFailureBaseline) {
        for (const row of failedRows) {
          this.notifiedTerminalFailures.add(`${row.id}:${row.status}:${toMs(row.updated_at)}`);
        }
        this.initializedFailureBaseline = true;
      } else {
        for (const row of failedRows) {
          const failureKey = `${row.id}:${row.status}:${toMs(row.updated_at)}`;
          if (this.notifiedTerminalFailures.has(failureKey)) continue;
          this.notifiedTerminalFailures.add(failureKey);
          newFailedTasks += 1;
          const sent = await this.notifier.notify({
            dedupKey: `task.failed:${failureKey}`,
            event: 'task.failed',
            severity: 'critical',
            taskId: row.id,
            title: `任务${row.status === 'failed' ? '执行失败' : '被退回'}：${row.title}`,
            summary: `任务 ${row.id.slice(0, 8)}（${row.workflow}）进入终态 ${row.status}，请及时排查或使用 --resume-from 续跑。`,
            details: { taskId: row.id, workflow: row.workflow, status: row.status },
          }, { trackActive: false });
          if (sent) alertsEmitted += 1;
        }
        // 控制内存集合规模
        if (this.notifiedTerminalFailures.size > 500) {
          const entries = [...this.notifiedTerminalFailures];
          for (const old of entries.slice(0, entries.length - 250)) {
            this.notifiedTerminalFailures.delete(old);
          }
        }
      }

      // 6. 数据库连接池持续排队监测
      if (poolWaitingCount > 0) {
        this.consecutivePoolWaitTicks += 1;
        if (this.consecutivePoolWaitTicks >= 2) {
          const sent = await this.notifier.notify({
            dedupKey: 'service.pg_pool.waiting',
            event: 'service.degraded',
            severity: 'warning',
            title: 'PostgreSQL 连接池持续排队拥堵',
            summary: `连续 ${this.consecutivePoolWaitTicks} 轮巡检检测到连接池排队（waitingCount=${poolWaitingCount}, total=${this.pool.totalCount}）。`,
            details: {
              waitingCount: poolWaitingCount,
              totalCount: this.pool.totalCount,
              idleCount: this.pool.idleCount,
              consecutiveTicks: this.consecutivePoolWaitTicks,
            },
          });
          if (sent) alertsEmitted += 1;
        }
      } else {
        this.consecutivePoolWaitTicks = 0;
        const rec = await this.notifier.markResolved('service.pg_pool.waiting', {
          title: 'PostgreSQL 连接池排队已恢复',
          summary: '数据库连接池等待队列已清零。',
          details: { totalCount: this.pool.totalCount, idleCount: this.pool.idleCount },
        });
        if (rec) alertsEmitted += 1;
      }

      // 7. P2 周期性卫生自洁：过期/死 PID 槽位回收 + 孤儿 worktree 清理
      if (this.lastCleanupAtMs === 0 || nowMs - this.lastCleanupAtMs >= this.cleanupIntervalMs) {
        this.lastCleanupAtMs = nowMs;
        const slotCleanup = await reclaimStaleSlots({
          ...(this.slotsDir ? { slotsDir: this.slotsDir } : {}),
          nowMs,
        }).catch(() => ({ reclaimed: [], remainingOccupied: 0 }));
        reclaimedSlots = slotCleanup.reclaimed.length;
        this.reclaimedSlotsTotal += reclaimedSlots;

        if (this.artifactDir) {
          cleanedOrphanWorktrees = await this.cleanupOrphanWorktrees(this.artifactDir, activeAttemptIds, nowMs);
          this.cleanedOrphanWorktreesTotal += cleanedOrphanWorktrees;
        }
        if (reclaimedSlots > 0 || cleanedOrphanWorktrees > 0) {
          this.onLog?.({
            event: 'watchdog.hygiene_cleanup',
            reclaimedSlots,
            cleanedOrphanWorktrees,
          });
        }
      }

      this.lastError = null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.onLog?.({ event: 'watchdog.tick_error', error: this.lastError });
    }

    this.tickCount += 1;
    this.lastTickAt = at;
    return {
      at,
      reapedWorkers,
      reapedSteps,
      activeWorkers,
      stalledQueuedTasks,
      stalledRunningSteps,
      waitingHumanCount,
      newFailedTasks,
      poolWaitingCount,
      reclaimedSlots,
      cleanedOrphanWorktrees,
      alertsEmitted,
    };
  }

  private async cleanupOrphanWorktrees(
    artifactDir: string,
    activeAttemptIds: ReadonlySet<string>,
    nowMs: number,
  ): Promise<number> {
    let cleaned = 0;
    const dirs = [
      join(artifactDir, '.code-delivery'),
      join(artifactDir, '.code-worktrees'),
    ];
    for (const root of dirs) {
      const entries = await readdir(root).catch(() => []);
      for (const name of entries) {
        if (!name || name.startsWith('.') || activeAttemptIds.has(name)) continue;
        const fullPath = join(root, name);
        const info = await lstat(fullPath).catch(() => null);
        if (!info || !info.isDirectory()) continue;
        if (nowMs - info.mtimeMs < this.orphanWorktreeAgeMs) continue;
        await rm(fullPath, { recursive: true, force: true }).catch(() => {});
        const stillExists = await lstat(fullPath).then(() => true, () => false);
        if (!stillExists) cleaned += 1;
      }
    }
    return cleaned;
  }
}
