import type {
  DevTrackPreviewView, DevTrackReviewView, DevTrackStatusSummary, DevTrackVerificationView,
  DevTrackView, IntegrationBatchResultView, IntegrationBatchSummary, IntegrationBatchView,
  IntegrationRegressionView, TrackPreviewHealthView, TrackPreviewStatus, TrackPreviewView,
} from '@aap/sdk';
import type {
  DevTrackRow, IntegrationBatchRow, PreviewState,
} from '../../postgres/dev-tracks.ts';
import type { IntegrationBatchResult } from '../../orchestration/integration.ts';
import type { RunningPreview } from '../../orchestration/track-preview.ts';
import { isPlainObject, jsonArrayOf, jsonObjectOf } from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：M5 开发版本 / 预览 / 集成批次的协议投影。
//
// 三条口径（都在这里一次写死，路由里不再各自解释）：
// 1. **如实投影**：仓储里没有的值就是 null，绝不补 0 / 空串 / 伪造时间戳。
// 2. **预览只描述「上一次已知状态」**：权威事实是实际进程与 schema 是否存在；
//    因此停止后的 `port` / `pid` 可以为 null，`baseUrl` 只在端口已知时给出。
// 3. **汇总覆盖整批命中**：`summary` 直接来自仓储的 `GROUP BY` 汇总
//    （`summarizeTracks` / `summarizeIntegrations`），与 `tracks`（当前页）分开，
//    调用方不需要翻页才能知道总数，也不会再受列表上限截断。
// ---------------------------------------------------------------------------

/** 库里的预览元数据（jsonb）→ 协议投影；缺字段一律 null，不猜。 */
export function asPreviewView(preview: Record<string, unknown> | null): TrackPreviewView | null {
  if (preview === null) return null;
  const status = preview.status;
  if (status !== 'starting' && status !== 'running' && status !== 'stopped' && status !== 'failed') {
    // 库里的值不在枚举内（旧版本写入或人工改动）：如实报 `failed` 而不是猜一个状态，
    // 让运维看到「这里有问题」而不是一个看起来很正常的空对象。
    return {
      status: 'failed', port: null, baseUrl: null, schema: null, artifactDir: null,
      apiPid: null, workerPid: null, health: null, startedAt: null, stoppedAt: null,
      error: '库中的预览状态不在受控枚举内。',
    };
  }
  const port = Number.isSafeInteger(preview.port) ? (preview.port as number) : null;
  const schema = typeof preview.schema === 'string' ? preview.schema : null;
  const artifactDir = typeof preview.artifactDir === 'string' ? preview.artifactDir : null;
  // 仓储的 `PreviewState` 把健康探测结果存在 **`lastHealth`** 键下（迁移 015 的
  // 列注释就是 `lastHealth`）；`health` 只是某些历史行里出现过的别名。两个都要认，
  // 否则读回来的健康结论永远是 null，看起来像「预览起来了但没探活」。
  const healthRaw = isPlainObject(preview.lastHealth)
    ? preview.lastHealth
    : (isPlainObject(preview.health) ? preview.health : null);
  const health: TrackPreviewHealthView | null = healthRaw === null ? null : {
    ok: healthRaw.ok === true,
    release: typeof healthRaw.release === 'string' && /^[a-f0-9]{40}$/.test(healthRaw.release)
      ? healthRaw.release : null,
    checkedAt: typeof healthRaw.checkedAt === 'string' ? healthRaw.checkedAt : '',
    ...(Number.isSafeInteger(healthRaw.statusCode) ? { statusCode: healthRaw.statusCode as number } : {}),
  };
  // 迁移 015 的 `preview` 只是一个 jsonb 元数据对象，仓储的 `assertPreviewShape` 只保留
  // 已知键，因此两个 PID 都写进 `lastHealth.processes`（那是唯一原样透传的字段）。
  // 读侧按「显式字段 → processes → 单 pid」三级解析，绝不把 API 进程号当 Worker 进程号。
  const processes = isPlainObject(healthRaw?.processes) ? healthRaw.processes : null;
  const pidOf = (explicit: unknown, fromProcesses: unknown, fallback: unknown): number | null => {
    for (const candidate of [explicit, fromProcesses, fallback]) {
      if (Number.isSafeInteger(candidate)) return candidate as number;
    }
    return null;
  };
  return {
    status: status as TrackPreviewStatus,
    port,
    baseUrl: port === null ? null : `http://127.0.0.1:${port}`,
    schema,
    artifactDir,
    apiPid: pidOf(preview.apiPid, processes?.apiPid, preview.pid),
    workerPid: pidOf(preview.workerPid, processes?.workerPid, null),
    health,
    startedAt: typeof preview.startedAt === 'string' ? preview.startedAt : null,
    stoppedAt: typeof preview.stoppedAt === 'string' ? preview.stoppedAt : null,
    error: typeof preview.error === 'string' ? preview.error : null,
  };
}

export function asDevTrackView(track: DevTrackRow): DevTrackView {
  const review: DevTrackReviewView = {
    readyToMerge: track.reviewReadyToMerge,
    p0Count: track.reviewP0Count,
    p1Count: track.reviewP1Count,
    digest: track.reviewDigest,
  };
  const verification: DevTrackVerificationView = {
    passed: track.verification.passed,
    checks: track.verification.checks.map(check => ({
      name: check.name,
      passed: check.passed,
      ...(check.durationMs === undefined ? {} : { durationMs: check.durationMs }),
      ...(check.detail === undefined ? {} : { detail: check.detail }),
    })),
    completedAt: track.verification.completedAt ?? null,
    detail: track.verification.detail ?? null,
  };
  return {
    id: track.id,
    trackKey: track.trackKey,
    title: track.title,
    requirementRef: track.requirementRef,
    baseSha: track.baseSha,
    branch: track.branch,
    worktreePath: track.worktreePath,
    status: track.status,
    headSha: track.headSha,
    changedPaths: [...track.changedPaths],
    review,
    verification,
    preview: asPreviewView(track.preview),
    taskId: track.taskId,
    createdAt: track.createdAt,
    updatedAt: track.updatedAt,
    verifiedAt: track.verifiedAt,
    integratedAt: track.integratedAt,
  };
}

/** 空汇总：六个状态键必须全部出现（缺项记 0），与仓储 `summarizeTracks` 同口径。 */
export function emptyDevTrackSummary(): DevTrackStatusSummary {
  return {
    total: 0,
    byStatus: {
      developing: 0, verifying: 0, verified: 0, rework_required: 0, abandoned: 0, integrated: 0,
    },
  };
}

/**
 * 内存计数版本：**已不在任何路由上使用**（列表路由改走仓储 `GROUP BY` 汇总）。
 *
 * 保留它是为了给「仓储汇总」提供一份可差分核对的参照实现：`tests/m7-security-and-
 * summary.test.ts` 用同一批真实行同时跑两侧，逐键比对，任何一侧漂移都会被抓住。
 */
export function devTrackSummaryOf(tracks: readonly DevTrackRow[]): DevTrackStatusSummary {
  const summary = emptyDevTrackSummary();
  for (const track of tracks) {
    summary.total += 1;
    summary.byStatus[track.status] += 1;
  }
  return summary;
}

export function emptyIntegrationSummary(): IntegrationBatchSummary {
  return {
    total: 0,
    byStatus: {
      pending: 0, gating: 0, merging: 0, regressing: 0,
      ready_for_release: 0, released: 0, failed: 0, aborted: 0,
    },
    readyForRelease: 0,
  };
}

/** 内存计数版本，作用同 `devTrackSummaryOf`：只作为差分核对的参照实现。 */
export function integrationSummaryOf(batches: readonly IntegrationBatchRow[]): IntegrationBatchSummary {
  const summary = emptyIntegrationSummary();
  for (const batch of batches) {
    summary.total += 1;
    summary.byStatus[batch.status] += 1;
    if (batch.status === 'ready_for_release') summary.readyForRelease += 1;
  }
  return summary;
}

export function asIntegrationBatchView(batch: IntegrationBatchRow): IntegrationBatchView {
  return {
    id: batch.id,
    batchKey: batch.batchKey,
    targetBranch: batch.targetBranch,
    baseSha: batch.baseSha,
    candidateSha: batch.candidateSha,
    status: batch.status,
    trackKeys: [...batch.trackKeys],
    mergeOrder: batch.mergeOrder.filter((item): item is string => typeof item === 'string'),
    attempt: batch.attempt,
    reintegration: jsonArrayOf(batch.reintegration),
    regressions: batch.regressions.map(asRegressionView)
      .filter((item): item is IntegrationRegressionView => item !== null),
    lastError: batch.lastError,
    release: jsonObjectOf(batch.release as Record<string, unknown> | null),
    readyAt: batch.readyAt,
    releasedAt: batch.releasedAt,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    releaseSha: batch.releaseSha,
    previousReleaseSha: batch.previousReleaseSha,
  };
}

/**
 * 一条库里的回归回执 → 协议投影；形状不合法的条目返回 null 由调用方过滤。
 *
 * 之所以逐条校验而不是盲转型：`regressions` 是 jsonb，历史行可能来自早期版本；
 * 直接把 `undefined` 透给 SDK 会让 UIG 渲染出「六个空门禁」，看起来像全绿。
 */
export function asRegressionView(value: unknown): IntegrationRegressionView | null {
  if (!isPlainObject(value)) return null;
  const name = value.name;
  if (typeof name !== 'string' || name === '') return null;
  const count = (input: unknown): number => (Number.isSafeInteger(input) ? (input as number) : 0);
  return {
    name,
    exitCode: count(value.exitCode),
    durationMs: count(value.durationMs),
    failures: count(value.failures),
    skipped: count(value.skipped),
    passed: value.passed === true,
  };
}

/** 引擎的完整回执 → 协议投影（`IntegrationBatchResultView`）。 */
export function asIntegrationResultView(result: IntegrationBatchResult): IntegrationBatchResultView {
  return {
    id: result.id,
    batchKey: result.batchKey,
    baseSha: result.baseSha,
    integratedSha: result.integratedSha,
    status: result.status,
    trackKeys: [...result.trackKeys],
    mergeOrder: [...result.mergeOrder],
    attempt: result.attempt,
    reintegrationRounds: result.reintegrationRounds,
    reintegration: jsonArrayOf(result.reintegration),
    conflictReport: jsonArrayOf(result.conflictReport),
    regressions: result.regressions.map(item => ({ ...item })),
    regressionSummary: {
      passed: result.regressionSummary.passed,
      checks: result.regressionSummary.checks.map(item => ({ ...item })),
      blockers: [...result.regressionSummary.blockers],
    },
    readyAt: result.readyAt,
    tracksIntegrated: result.tracksIntegrated,
    // 本层绝不调用 `aap-release`：集成最多产出 `ready_for_release`，上线永远人工。
    releaseActivated: false,
  };
}

/**
 * 两个进程号必须以**嵌套对象**写进 `lastHealth`：读侧的 `asPreviewView` 只从
 * `lastHealth` 保留 health 自己的四个字段，扁平塞进去的 `apiPid` / `workerPid`
 * 会被裁掉。仓储的 `assertPreviewShape` 原样保留整个 `lastHealth`，因此
 * `processes` 能完整往返。
 */
export function previewStateOf(running: RunningPreview): PreviewState {
  return {
    status: 'running',
    port: running.port,
    schema: running.schema,
    artifactDir: running.artifactDir,
    // 仓储的 `PreviewState.pid` 是单值列（唯一有 CHECK 约束的那个）；API 进程号写它，
    // 两个 PID 另存进 `lastHealth.processes`，读侧三级解析（见 `asPreviewView`）。
    pid: running.apiPid,
    startedAt: running.startedAt,
    lastHealth: {
      ok: running.health.ok,
      release: running.health.release,
      checkedAt: running.health.checkedAt,
      processes: { apiPid: running.apiPid, workerPid: running.workerPid },
      ...(running.health.statusCode === undefined ? {} : { statusCode: running.health.statusCode }),
    },
  };
}

/** 预览停止后写回仓储的 `PreviewState`：端口与 PID 一经停机即不再可信，一律不带。 */
export function stoppedPreviewStateOf(
  previous: Record<string, unknown> | null,
  detail: { readonly error?: string },
): PreviewState {
  return {
    status: 'stopped',
    stoppedAt: new Date().toISOString(),
    // 保留 schema / artifactDir 的名字供人工排查；端口与 PID 已不成立，故不写。
    ...(typeof previous?.schema === 'string' ? { schema: previous.schema } : {}),
    ...(typeof previous?.artifactDir === 'string' ? { artifactDir: previous.artifactDir } : {}),
    ...(detail.error === undefined ? {} : { error: detail.error }),
  };
}

/** 运行中预览的兜底视图（仓储里没有可读元数据时用它，绝不编造端口）。 */
export function runningPreviewFallback(running: RunningPreview): DevTrackPreviewView['preview'] {
  return {
    status: 'running', port: running.port, baseUrl: `http://127.0.0.1:${running.port}`,
    schema: running.schema, artifactDir: running.artifactDir, apiPid: running.apiPid,
    workerPid: running.workerPid, health: { ...running.health }, startedAt: running.startedAt,
    stoppedAt: null, error: null,
  };
}
