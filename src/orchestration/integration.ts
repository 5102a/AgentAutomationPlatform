import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  CodeMergeConflictError,
  MAX_REVIEW_DIFF_CHARS,
  assertCodeReviewOutcome,
  assertConfinedWorktree,
  assertGitRepoRoot,
  assertVerifierScriptsTrusted,
  changedFilesBetween,
  isWorkTreeClean,
  mergeVerifiedCommits,
  removeWithRetry,
  requireHiddenLauncher,
  resolveCommit,
  runGit,
  toolingEnvironment,
  verifyCheckCommand,
  type CodeReviewExecutor,
  type CodeReviewOutcome,
  type GitRunOptions,
} from './code-workflow.ts';
// 仅类型导入：运行期零依赖、无循环（`dev-tracks.ts` 只依赖 `node:crypto` 与 `pg`），
// 但接口定义与仓储**同源**，两侧字段或枚举一旦漂移就在这里编译失败。
import type {
  AdvanceIntegrationBatchInput,
  CreateIntegrationBatchInput,
  IntegrationBatchRow,
} from '../postgres/dev-tracks.ts';

/**
 * M5（v14c）：隔离集成工作树、冲突定向再整合、上线前全量回归硬门禁与原子推进 `main`。
 *
 * 本模块是 AAP 里**唯一**写 `main` 的入口，因此它自己也在 `TCB_IMMUTABLE_PATHS` 内
 * （[policy.ts](../rsi/policy.ts)）：一个能改它的候选，就能绕过全部门禁把代码推进
 * 生产分支。七条硬边界，任何一条不满足都 fail-closed：
 *
 * 1. **串行仲裁**：整批在 `integration:main` 资源锁下独占执行（键值就是资源键，
 *    不是进程内锁；换到多机只需换仲裁实现）。拿不到锁**不排队**，直接
 *    `integration_busy` 并把当前持有者原样报出——门禁阶段天然可并行，只有写
 *    `main` 那一步必须串行。
 * 2. **前置准入**：批次非空、`trackKey` 不重复、每条轨道 `verified`、
 *    `reviewReadyToMerge === true`、`reviewP0Count === 0`、`verificationPassed === true`、
 *    `headSha` 是 40 位且在本仓库可解析。任一不满足立刻抛 `IntegrationGateError`，
 *    **绝不建工作树、绝不碰 `main`**。
 * 3. **隔离集成**：在仓库外的隔离 worktree 与临时分支 `aap/integrate/<batchId>` 上
 *    按序合流，`main` 的 ref 在整个门禁期间从未被 checkout，也从未被写入。这是
 *    「集成失败绝不污染 main」的物理保证，不是靠流程纪律。
 * 4. **合流复用**：[mergeVerifiedCommits](./code-workflow.ts) 已经实现「干净工作区 +
 *    HEAD 正好在基线 → 按序 cherry-pick → 任一失败中止并回滚到基线 → 回滚后再确认」
 *    的完整语义。本模块**不复制、不重写**这套逻辑，只决定提交顺序与工作树位置。
 * 5. **受控再整合（≤ 2 轮）**：冲突或跨特性一致性校验失败时，只有注入的
 *    `reintegrationExecutor` 能在集成工作树内定向修复；产出的修复提交必须
 *    `base..reintegrated` **重新**过只读交叉评审（`readyToMerge === true` 且零 P0，
 *    评审旧 SHA 一律按 `review_stale` 拒收）。**绝不内置**自动解冲突的默认实现：
 *    默认实现一旦写错，就会在没有评审的情况下把猜出来的代码推进 `main`。
 * 6. **上线前全量回归**：`build` / `check` / `migration-check` / `docs-check` /
 *    `harness-check` / `full-regression` 六项必须全部逐项通过。缺项、任一项
 *    `exitCode !== 0`、或全量回归出现**任何** `fail` 或 `skip`（skip 视为未验证）
 *    都直接阻断合入。
 * 7. **原子推进**：`git update-ref refs/heads/main <integratedSha> <baseSha>` 的第二个
 *    参数是「期望旧值」，Git 在旧值不匹配时直接拒绝——原子性来自 CAS，不来自锁。
 *    集成期间 `main` 被外部推进过就抛 `IntegrationBaseDriftError`，**绝不强推**。
 *
 * 本模块**绝不**调用 `aap-release` 的任何命令：集成批次最多产出
 * `ready_for_release`，生产激活与回滚永远是人工执行的显式动作（M5 红线）。
 */

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

/** 写 `main` 的串行资源键。与 `PgRerun.withResource` 的键空间一致，是资源键而非进程锁。 */
export const INTEGRATION_RESOURCE_KEY = 'integration:main';
/**
 * 同一个键的第二个名字（M5 工单口径写作 `INTEGRATION_LOCK_KEY`）。
 *
 * 两个名字指向**同一个字符串常量**，不存在第二个真相：设计稿 4.1 用的是
 * `INTEGRATION_RESOURCE_KEY`，波次工单用的是 `INTEGRATION_LOCK_KEY`，装配侧用哪个
 * 都不会把锁打到别的键上。
 */
export const INTEGRATION_LOCK_KEY = INTEGRATION_RESOURCE_KEY;
/** 冲突后允许的受控再整合轮数上限。 */
export const MAX_REINTEGRATION_ROUNDS = 2;
/** 单个批次的轨道数上限，与 `dev_tracks` / 迁移 `015` 的口径一致。 */
export const MAX_BATCH_TRACKS = 16;
/** 集成目标分支：M5 只允许 `main`。 */
export const INTEGRATION_TARGET_BRANCH = 'main';

/**
 * 上线前必填门禁，顺序即执行顺序，缺任意一项都判失败。
 *
 * `full-regression` 的测试清单与 `package.json` 的 `scripts.test` 同源解析，但**判据
 * 不同**：门禁要求 `0 fail, 0 skip`，跳过不算通过。
 */
export const REQUIRED_PRE_RELEASE_GATES = [
  'build',
  'check',
  'migration-check',
  'docs-check',
  'harness-check',
  'full-regression',
] as const;

export type PreReleaseGate = typeof REQUIRED_PRE_RELEASE_GATES[number];

/**
 * 资源锁租约。
 *
 * M5 设计稿写的是 30 分钟，但 `PgRerun.acquireResource` 的硬上限是
 * `MAX_RESOURCE_LEASE_MS = 600_000`（10 分钟），30 分钟会被它直接拒绝。这里取上限
 * 值，并在整批执行期间按 `leaseMs / 2` 续租；续租失败立刻放弃并 `failed`，**绝不
 * 带着过期租约推进 `main`**。
 */
export const INTEGRATION_LOCK_LEASE_MS = 600_000;
/** 默认续租间隔（租约的一半）。 */
export const DEFAULT_LOCK_RENEW_INTERVAL_MS = INTEGRATION_LOCK_LEASE_MS / 2;
/** 全量回归默认超时：M4 实测 197666ms，留足余量；超时即失败，绝不缩减范围。 */
export const DEFAULT_REGRESSION_TIMEOUT_MS = 45 * 60_000;
/** 单条非回归门禁命令的默认超时。 */
export const DEFAULT_GATE_TIMEOUT_MS = 15 * 60_000;
/** 再整合执行器的默认超时。 */
export const DEFAULT_REINTEGRATION_TIMEOUT_MS = 30 * 60_000;
/** 交叉评审的默认超时。 */
export const DEFAULT_REVIEW_TIMEOUT_MS = 10 * 60_000;
/** Git 命令默认超时（与 `code-workflow.ts` 的内部默认值一致）。 */
const DEFAULT_GIT_TIMEOUT_MS_FALLBACK = 120_000;

const SHA40_PATTERN = /^[a-f0-9]{40}$/;const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** 集成临时分支的受控形态；清理前用它回验，绝不删除外部拼出来的名字。 */
const INTEGRATION_BRANCH_PATTERN = /^aap\/integrate\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** 集成工作树目录的受控形态（批次 ID 前 8 位十六进制）。 */
const INTEGRATION_DIR_PATTERN = /^aap-integration-[a-f0-9]{8}$/;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REGRESSION_OUTPUT_BYTES = 128 * 1024 * 1024;
const MAX_ERROR_CHARS = 4000;

// 门禁命令用「捕获退出码」的形态执行：非 0 退出是结果而不是异常。
const exec = promisify(execFile);

export type IntegrationErrorReason =
  | 'batch_invalid'
  | 'track_not_integrable'
  | 'integration_busy'
  | 'lock_lost'
  | 'base_drift'
  | 'main_moved'
  | 'repo_dirty'
  | 'base_unresolvable'
  | 'worktree_setup_failed'
  | 'merge_conflict'
  | 'integration_check_failed'
  | 'reintegration_unavailable'
  | 'reintegration_failed'
  | 'reintegration_review_rejected'
  | 'review_stale'
  | 'regression_database_missing'
  | 'regression_failed'
  | 'regression_incomplete';

/** 结构化失败：`reason` 是稳定字符串，HTTP / SDK / UIG 直接消费。 */
export class IntegrationError extends Error {
  readonly reason: IntegrationErrorReason;
  /** 失败时集成工作树的绝对路径（清理前记录，供人工复核现场）。 */
  worktreePath?: string;

  constructor(reason: IntegrationErrorReason, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'IntegrationError';
    this.reason = reason;
  }
}

export type IntegrationTrackRejectReason =
  | 'track_duplicate'
  | 'track_order_invalid'
  | 'track_not_verified'
  | 'review_not_ready'
  | 'review_has_p0'
  | 'head_sha_missing'
  | 'head_sha_invalid'
  | 'head_sha_unresolvable'
  | 'verification_failed';

export interface IntegrationTrackReject {
  readonly trackKey: string;
  readonly reason: IntegrationTrackRejectReason;
}

/** 前置准入失败：`rejects` **逐条**给出原因码，调用方不需要解析文案。 */
export class IntegrationGateError extends IntegrationError {
  readonly rejects: readonly IntegrationTrackReject[];

  constructor(rejects: readonly IntegrationTrackReject[], message?: string) {
    const detail = rejects.map(item => `${item.trackKey || '(批次)'}:${item.reason}`).join(', ');
    super('track_not_integrable', message ?? `批次不满足集成准入条件：${detail}`);
    this.name = 'IntegrationGateError';
    this.rejects = rejects.map(item => ({ trackKey: item.trackKey, reason: item.reason }));
  }
}

/** 基线漂移或推进时被外部改动：携带期望值与实际值，绝不覆盖。 */
export class IntegrationBaseDriftError extends IntegrationError {
  readonly expectedSha: string;
  readonly actualSha: string | null;

  constructor(
    expectedSha: string,
    actualSha: string | null,
    message?: string,
    reason: IntegrationErrorReason = 'base_drift',
  ) {
    super(
      reason,
      message ?? `main 已不在集成基线 ${expectedSha}（实际 ${actualSha ?? '未知'}），拒绝覆盖他人提交。`,
    );
    this.name = 'IntegrationBaseDriftError';
    this.expectedSha = expectedSha;
    this.actualSha = actualSha;
  }
}

/** 一条已通过验证与只读评审的开发版本，进入集成批次的输入投影。 */
export interface IntegrationTrackInput {
  readonly trackId: string;
  readonly trackKey: string;
  readonly status: string;
  /** 轨道自己的开发基线；跨基线合流必须先 rebase，由调用方守卫拒绝。 */
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly reviewReadyToMerge: boolean;
  readonly reviewP0Count: number;
  readonly verificationPassed: boolean;
}

export interface IntegrationBatchInput {
  /** 批次 ID（36 位小写 UUID）：既是资源锁 `owner.taskId`，也是临时分支名后缀。 */
  readonly batchId: string;
  readonly batchKey: string;
  /** 期望的 `main` 基线（40 位）。必须是当前 `main` 的实际 SHA，否则 `base_drift`。 */
  readonly baseSha: string;
  /** 合流顺序的唯一权威就是数组顺序。 */
  readonly tracks: readonly IntegrationTrackInput[];
  /** 外部重试时的尝试序号，默认 1；它同时是资源锁的 `owner.version`。 */
  readonly attempt?: number;
}

export interface IntegrationRegressionView {
  readonly name: PreReleaseGate;
  readonly command: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly failures: number;
  readonly skipped: number;
  readonly passed: boolean;
}

export interface RegressionSummary {
  readonly passed: boolean;
  readonly checks: readonly IntegrationRegressionView[];
  /** 人类可读的阻断原因；`passed === false` 时至少一条。 */
  readonly blockers: readonly string[];
}

export interface ReintegrationRecord {
  readonly round: number;
  readonly failedSha: string | null;
  readonly outcome: 'conflict' | 'integration_check_failed' | 'resolved';
  readonly files: readonly string[];
  readonly detail: string;
  /** 该轮产出的修复提交；只有 `outcome === 'resolved'` 时才存在。 */
  readonly reintegratedSha?: string;
  readonly reviewDigest?: string;
}

export interface ConflictReportEntry {
  readonly round: number;
  readonly failedSha: string | null;
  readonly outcome: 'conflict' | 'integration_check_failed' | 'resolved' | 'review_stale' | 'review_rejected';
  readonly files: readonly string[];
  readonly detail: string;
}

export interface IntegrationBatchResult {
  readonly id: string;
  readonly batchKey: string;
  readonly baseSha: string;
  /** 已原子推进到 `main` 的集成提交。 */
  readonly integratedSha: string;
  readonly status: 'ready_for_release';
  readonly trackKeys: readonly string[];
  /** 实际合流顺序（含再整合替换进来的修复提交）。 */
  readonly mergeOrder: readonly string[];
  readonly attempt: number;
  readonly reintegrationRounds: number;
  readonly reintegration: readonly ReintegrationRecord[];
  readonly conflictReport: readonly ConflictReportEntry[];
  readonly regressions: readonly IntegrationRegressionView[];
  readonly regressionSummary: RegressionSummary;
  readonly readyAt: string;
  /** 参与轨道是否已被置为 `integrated`（没有注入对应仓储方法时为 `false`）。 */
  readonly tracksIntegrated: boolean;
  /** 显式声明：本模块绝不激活生产发布。 */
  readonly releaseActivated: false;
}

/**
 * 批次持久化快照：`PgDevTracks` 返回的 `IntegrationBatchRow` 是它的**超集**。
 *
 * 这里只声明引擎真正读取的字段，且每个字段都用 `IntegrationBatchRow` 的索引类型
 * 绑定：仓储那边改名字或改可空性，这里立刻编译失败，不会等运行期才发现读到 `undefined`。
 */
export interface IntegrationBatchSnapshot {
  readonly id: IntegrationBatchRow['id'];
  readonly batchKey: IntegrationBatchRow['batchKey'];
  readonly baseSha: IntegrationBatchRow['baseSha'];
  readonly candidateSha: IntegrationBatchRow['candidateSha'];
  /** 仓储侧是枚举 `IntegrationBatchStatus`（`string` 的子集）。 */
  readonly status: IntegrationBatchRow['status'] | string;
  readonly trackKeys: IntegrationBatchRow['trackKeys'];
  /**
   * 合流顺序（逐位 SHA）。`merge_order` 是 jsonb 列，仓储读回时只能如实声明为
   * `unknown[]`；本引擎只读 `.id`，不做元素类型假设。
   */
  readonly mergeOrder: IntegrationBatchRow['mergeOrder'];
  readonly attempt: IntegrationBatchRow['attempt'];
  readonly reintegration: IntegrationBatchRow['reintegration'];
  readonly regressions: IntegrationBatchRow['regressions'];
  readonly lastError: IntegrationBatchRow['lastError'];
  readonly readyAt: IntegrationBatchRow['readyAt'];
  readonly createdAt: IntegrationBatchRow['createdAt'];
  readonly updatedAt: IntegrationBatchRow['updatedAt'];
}

/**
 * 批次推进补丁 = 仓储的**规范入参** + 一个仅供内存替身使用的 `readyAt`。
 *
 * 直接 `extends AdvanceIntegrationBatchInput`，不另抄一份字段表：状态枚举、字段名、
 * 可空性全部同源。`readyAt` 不被 `PgDevTracks` 采用（它在 `ready_for_release` 时
 * 用 `clock_timestamp()` 自己落 `ready_at`），只为测试替身保留。
 */
export interface IntegrationBatchPatch extends AdvanceIntegrationBatchInput {
  readonly readyAt?: string | null;
}

/**
 * 批次仓储的**结构化**接口，与 `PgDevTracks` 逐字段同形（Wave 1.5 冻结）。
 *
 * 入参类型直接取自 `src/postgres/dev-tracks.ts`（仅类型导入，运行期零依赖），因此
 * `new PgDevTracks(pool)` 可以**直接**赋给本接口，Wave 2 不需要适配层；两侧枚举一旦
 * 漂移，编译期立刻报错。编译期契约由 `tests/dev-tracks-preview.test.ts` 的类型断言
 * 持续守护。
 *
 * 三条已经踩过的接线级坑，改这里之前先读：
 *  1. `advanceIntegration` 的失败说明入参叫 **`error`**，不是 `lastError`。`lastError`
 *     是**返回行**上的字段名。写错名字不会抛错——仓储只更新它认识的列，失败原因就
 *     整条消失。现在由 `AdvanceIntegrationBatchInput` 的同源类型守住。
 *  2. `beginIntegration` 必须用引擎给出的批次 id 建行：引擎在建行前就用它派生了临时
 *     分支名（`aap/integrate/<id>`）、工作树目录与资源锁 `owner.taskId`。因此本接口把
 *     `id` 声明为**必填**，对应 `PgDevTracks` 的可选 `id`。若仓储另生成主键，后续
 *     所有 `advanceIntegration(batchId, …)` 都会 `not_found`。
 *  3. `readyAt` 不被 `PgDevTracks` 接受：`ready_for_release` 时它自己落 `ready_at`。
 *     调用方给的时间只用于内存替身断言。
 */
export interface IntegrationBatchStore {
  beginIntegration(input: CreateIntegrationBatchInput & { readonly id: string }): Promise<IntegrationBatchSnapshot>;
  advanceIntegration(batchId: string, patch: IntegrationBatchPatch): Promise<IntegrationBatchSnapshot>;
  /**
   * 原子推进成功后把参与轨道置为 `integrated`（可选）。
   *
   * 之所以可选：`PgDevTracks` 原生的轨道状态入口是 `advance(id, { status, batchId })`，
   * 没有批量版本，而且每条轨道都要带 `batchId` 证据；把它设成必填就等于要求装配侧
   * 先写一层循环适配，「结构性满足」也就不成立了。不给时结果里的
   * `tracksIntegrated` 明确为 `false`，绝不假装已经翻转过轨道状态。
   */
  markTracksIntegrated?(trackKeys: readonly string[], candidateSha: string, at: string): Promise<void>;
}

export interface IntegrationResourceOwner {
  readonly taskId: string;
  readonly version: number;
}

export interface IntegrationResourceHolder extends IntegrationResourceOwner {
  readonly resourceKey: string;
  readonly leaseUntil: string;
  readonly acquiredAt: string;
}

/**
 * 串行仲裁接口，与 `PgRerun.withResource` **逐字段同形**：把 `PgRerun` 实例直接传
 * 进来即可，不需要适配层。
 *
 * `acquireResource` 是可选的续租入口（`PgRerun.acquireResource` 对同一 owner 就是
 * 续租）。长回归期间按租约一半的间隔续租；续租失败立刻放弃，绝不带过期租约推进。
 */
export interface IntegrationResourceLock {
  withResource<T>(
    resourceKey: string,
    owner: IntegrationResourceOwner,
    leaseMs: number,
    fn: () => Promise<T>,
  ): Promise<T>;
  acquireResource?(
    resourceKey: string,
    owner: IntegrationResourceOwner,
    leaseMs: number,
  ): Promise<{ readonly acquired: boolean; readonly holder?: IntegrationResourceHolder }>;
  /** 释放（`PgRerun.releaseResource` 同形）；续租落空时用它把锁还回去。 */
  releaseResource?(resourceKey: string, owner: IntegrationResourceOwner): Promise<boolean>;
}

export interface IntegrationCheckContext {
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly integratedSha: string;
  readonly trackKeys: readonly string[];
  readonly signal: AbortSignal;
}

export interface RegressionCheckRequest {
  readonly name: PreReleaseGate;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly installRoot: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** 隔离回归库连接串（只有 `full-regression` 需要）。 */
  readonly regressionDatabaseUrl?: string;
}

export interface RegressionCheckResult {
  readonly exitCode: number;
  readonly durationMs: number;
  readonly failed: number;
  readonly skipped: number;
  readonly command: string;
  readonly detail?: string;
}

/** 门禁执行器：测试可注入受控实现，生产默认实现跑真实命令。 */
export type RegressionCheckExecutor = (request: RegressionCheckRequest) => Promise<RegressionCheckResult>;

export interface RunPreReleaseRegressionGateOptions {
  readonly repoRoot: string;
  readonly worktreePath: string;
  /** 集成基线；`docs-check` 的受控脚本比对以该提交里的 blob 为准。 */
  readonly baseSha: string;
  /** 冻结安装根（提供 tsc / vite / 受控检查脚本）；缺省取 `repoRoot`。 */
  readonly installRoot?: string;
  readonly execute?: RegressionCheckExecutor;
  /** 隔离回归库；缺省读 `AAP_M5_REGRESSION_DATABASE_URL`，缺失即 fail-closed。 */
  readonly regressionDatabaseUrl?: string;
  readonly timeoutMs?: number;
  readonly gitBinary?: string;
  readonly signal?: AbortSignal;
}

export interface RunIntegrationBatchOptions {
  readonly repoRoot: string;
  readonly batch: IntegrationBatchInput;
  readonly store: IntegrationBatchStore;
  readonly locks: IntegrationResourceLock;
  /** 冻结安装根；缺省取 `repoRoot`。 */
  readonly installRoot?: string;
  readonly gitBinary?: string;
  readonly reintegrationExecutor?: ReintegrationExecutor;
  readonly reviewExecutor?: CodeReviewExecutor;
  /** 跨特性集成一致性校验（可选）。抛错即按门禁失败处理，可进入再整合。 */
  readonly integrationCheck?: (context: IntegrationCheckContext) => Promise<void>;
  readonly regressionExecutor?: RegressionCheckExecutor;
  readonly regressionDatabaseUrl?: string;
  /** 集成工作树根目录；缺省为系统临时目录下的 `aap-integration-worktrees`。 */
  readonly worktreeRoot?: string;
  readonly lockLeaseMs?: number;
  readonly lockRenewIntervalMs?: number;
  readonly gitTimeoutMs?: number;
  readonly regressionTimeoutMs?: number;
  readonly reintegrationTimeoutMs?: number;
  readonly reviewTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => string;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function truncate(text: string, limit = MAX_ERROR_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function requireSha40(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA40_PATTERN.test(value)) {
    throw new IntegrationError('batch_invalid', `${label} 必须是 40 位小写十六进制提交 SHA。`);
  }
  return value;
}

function requirePositiveMs(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) {
    throw new IntegrationError('batch_invalid', `${label} 必须是正数毫秒。`);
  }
  return value;
}

/** 批次 ID → 集成临时分支名。 */
export function integrationBranchName(batchId: string): string {
  if (!UUID_PATTERN.test(batchId)) {
    throw new IntegrationError('batch_invalid', '批次 ID 必须是 36 位小写 UUID。');
  }
  return `aap/integrate/${batchId}`;
}

/** 批次 ID → 集成工作树目录名（取前 8 位，短路径避开 Windows 长路径限制）。 */
export function integrationDirName(batchId: string): string {
  if (!UUID_PATTERN.test(batchId)) {
    throw new IntegrationError('batch_invalid', '批次 ID 必须是 36 位小写 UUID。');
  }
  return `aap-integration-${batchId.slice(0, 8)}`;
}

export function assertIntegrationBranchName(branch: string): string {
  if (typeof branch !== 'string' || !INTEGRATION_BRANCH_PATTERN.test(branch)) {
    throw new IntegrationError(
      'batch_invalid',
      `拒绝删除非受控前缀的集成分支（${truncate(String(branch), 200)}）。`,
    );
  }
  return branch;
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function realOrResolved(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

function comparablePath(path: string): string {
  // 分隔符统一成 /（git 输出与 Node 的 realpath 一个用 / 一个用 \，不归一就会把
  // 同一个目录判成两个）；Windows 还要折叠大小写，POSIX 路径大小写敏感。
  // 分隔符统一成 /（git 输出与 Node 的 realpath 一个用 / 一个用反斜杠，不归一就会
  // 把同一个目录判成两个）；Windows 还要折叠大小写，POSIX 路径大小写敏感。
  const unified = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([realOrResolved(left), realOrResolved(right)]);
  return comparablePath(a) === comparablePath(b);
}

interface WorktreeEntry {
  readonly path: string;
  readonly branch?: string;
}

async function listWorktrees(repoRoot: string, options: GitRunOptions): Promise<WorktreeEntry[]> {
  const output = await runGit(repoRoot, ['worktree', 'list', '--porcelain'], options);
  const entries: WorktreeEntry[] = [];
  let current: { path?: string; branch?: string } = {};
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current.path) {
        entries.push({ path: current.path, ...(current.branch ? { branch: current.branch } : {}) });
      }
      current = { path: line.slice('worktree '.length).trim() };
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
  }
  if (current.path) {
    entries.push({ path: current.path, ...(current.branch ? { branch: current.branch } : {}) });
  }
  return entries;
}

/** Git 返回的 NUL 分隔清单：逐条归一，任何越界片段都拒绝。 */
function splitNulList(output: string): string[] {
  const paths: string[] = [];
  for (const entry of output.split('\0')) {
    const text = entry.trim();
    if (text === '') continue;
    const normalized = text.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) ||
      normalized.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
      throw new IntegrationError('merge_conflict', `Git 返回了越界路径（${truncate(text, 200)}）。`);
    }
    paths.push(normalized);
  }
  return paths;
}

// ---------------------------------------------------------------------------
// 前置准入硬校验：纯读，绝不建工作树、绝不碰 main。
// ---------------------------------------------------------------------------

export interface ValidateTracksOptions {
  /** 当前仓库根；用于确认 `headSha` 真实存在且可解析。 */
  readonly repoRoot?: string;
  readonly gitBinary?: string;
  readonly signal?: AbortSignal;
}

/**
 * 逐条核对批次是否满足集成准入条件，返回**全部**拒绝项（不是遇到第一条就停）。
 *
 * 这是「写 `main` 之前的第一道闸」：调用方拿到空数组才可以继续；任何一条拒绝都
 * 意味着本批次连集成工作树都不该创建。
 */
export async function validateTracksForIntegration(
  tracks: readonly IntegrationTrackInput[],
  options: ValidateTracksOptions = {},
): Promise<readonly IntegrationTrackReject[]> {
  const rejects: IntegrationTrackReject[] = [];
  if (!Array.isArray(tracks) || tracks.length === 0) {
    rejects.push({ trackKey: '', reason: 'track_order_invalid' });
    return rejects;
  }
  if (tracks.length > MAX_BATCH_TRACKS) {
    rejects.push({ trackKey: '', reason: 'track_order_invalid' });
  }
  const seen = new Set<string>();
  for (const [index, track] of tracks.entries()) {
    const raw = typeof track?.trackKey === 'string' ? track.trackKey.trim() : '';
    if (!LABEL_PATTERN.test(raw)) {
      rejects.push({ trackKey: raw || `#${index}`, reason: 'track_order_invalid' });
      continue;
    }
    if (seen.has(raw)) {
      rejects.push({ trackKey: raw, reason: 'track_duplicate' });
      continue;
    }
    seen.add(raw);
    if (track.status !== 'verified') rejects.push({ trackKey: raw, reason: 'track_not_verified' });
    if (track.reviewReadyToMerge !== true) rejects.push({ trackKey: raw, reason: 'review_not_ready' });
    if (!Number.isSafeInteger(track.reviewP0Count) || track.reviewP0Count !== 0) {
      rejects.push({ trackKey: raw, reason: 'review_has_p0' });
    }
    if (track.verificationPassed !== true) {
      rejects.push({ trackKey: raw, reason: 'verification_failed' });
    }
    const head = track.headSha;
    if (head === null || head === undefined || String(head).trim() === '') {
      rejects.push({ trackKey: raw, reason: 'head_sha_missing' });
      continue;
    }
    if (!SHA40_PATTERN.test(String(head))) {
      rejects.push({ trackKey: raw, reason: 'head_sha_invalid' });
      continue;
    }
    if (options.repoRoot) {
      // 提交必须在本仓库里解析成同一个 40 位 SHA；否则「合流」的对象根本不存在。
      const resolved = await resolveCommit(options.repoRoot, String(head), {
        ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }).catch(() => null);
      if (resolved !== head) rejects.push({ trackKey: raw, reason: 'head_sha_unresolvable' });
    }
  }
  return rejects;
}

// ---------------------------------------------------------------------------
// 隔离集成工作树：创建、校验、清理（清理一律在 finally 里执行）。
// ---------------------------------------------------------------------------

interface IntegrationWorktree {
  readonly path: string;
  readonly branch: string;
  readonly root: string;
}

const WORKTREE_REMOVE_RETRY_DELAYS_MS = [150, 300, 600, 1200] as const;

async function createIntegrationWorktree(
  repoRoot: string,
  worktreeRoot: string,
  worktreePath: string,
  branch: string,
  baseSha: string,
  options: GitRunOptions,
): Promise<IntegrationWorktree> {
  await mkdir(worktreeRoot, { recursive: true });
  const existing = (await listWorktrees(repoRoot, options)).find(entry =>
    comparablePath(resolve(entry.path)) === comparablePath(resolve(worktreePath)));
  if (existing) {
    // 只允许复用「同分支、正好在基线」的残留工作树；任何别的形态都拒绝，绝不去猜。
    const head = await resolveCommit(worktreePath, 'HEAD', options).catch(() => null);
    if (existing.branch !== branch || head !== baseSha) {
      throw new IntegrationError(
        'worktree_setup_failed',
        `同名集成工作树已存在且不在冻结基线（分支 ${existing.branch ?? '未知'}，HEAD ${head ?? '未知'}），拒绝复用。`,
      );
    }
    return { path: worktreePath, branch, root: worktreeRoot };
  }
  if (await pathExists(worktreePath)) {
    throw new IntegrationError(
      'worktree_setup_failed',
      `集成工作树目标目录已存在且未登记（${truncate(worktreePath, 300)}），拒绝覆盖。`,
    );
  }
  const branchSha = await runGit(
    repoRoot,
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
    options,
  ).then(value => value, () => null);
  if (branchSha !== null && branchSha !== baseSha) {
    throw new IntegrationError(
      'worktree_setup_failed',
      `集成分支 ${branch} 已存在于其它提交（${branchSha}），拒绝覆盖已有历史。`,
    );
  }
  // 分支指针先定位到基线，工作树再检出它：这样 cherry-pick 是唯一会推进分支的路径。
  if (branchSha === null) {
    await runGit(repoRoot, ['update-ref', `refs/heads/${branch}`, baseSha], options);
  }
  await runGit(repoRoot, ['worktree', 'add', '--', worktreePath, branch], options).catch(async error => {
    await runGit(repoRoot, ['update-ref', '-d', `refs/heads/${branch}`], options).catch(() => undefined);
    throw new IntegrationError(
      'worktree_setup_failed',
      `创建集成工作树失败：${truncate(errorMessage(error))}`,
      { cause: error },
    );
  });
  const head = await resolveCommit(worktreePath, 'HEAD', options).catch(() => null);
  if (head !== baseSha) {
    throw new IntegrationError(
      'worktree_setup_failed',
      `集成工作树未落在基线 ${baseSha}（实际 ${head ?? '未知'}）。`,
    );
  }
  return { path: worktreePath, branch, root: worktreeRoot };
}

async function removeIntegrationWorktree(
  repoRoot: string,
  worktree: IntegrationWorktree,
  options: GitRunOptions,
): Promise<void> {
  const problems: string[] = [];
  try {
    const target = await assertConfinedWorktree(worktree.root, worktree.path);
    if (!INTEGRATION_DIR_PATTERN.test(target.split(/[\\/]/).pop() ?? '')) {
      throw new IntegrationError(
        'worktree_setup_failed',
        `拒绝删除非受控命名的集成工作树目录（${truncate(worktree.path, 300)}）。`,
      );
    }
    if (await samePath(repoRoot, target)) {
      throw new IntegrationError('worktree_setup_failed', '拒绝把主仓目录当作集成工作树删除。');
    }
    await runGit(repoRoot, ['worktree', 'remove', '--force', '--', target], options)
      .catch(error => { problems.push(truncate(errorMessage(error), 800)); });
    // Windows 上 git 退出后 index/pack 句柄与杀毒扫描仍可能短暂占用目录：
    // 有界短退避重试，真删不掉必须暴露，不能假装清理成功。
    await removeWithRetry(target, { delaysMs: WORKTREE_REMOVE_RETRY_DELAYS_MS })
      .catch(error => { problems.push(`临时目录未删除：${truncate(errorMessage(error), 800)}`); });
  } catch (error) {
    problems.push(truncate(errorMessage(error), 800));
  }
  await runGit(repoRoot, ['worktree', 'prune'], options).catch(() => undefined);
  if (INTEGRATION_BRANCH_PATTERN.test(worktree.branch)) {
    await runGit(repoRoot, ['branch', '-D', '--', worktree.branch], options)
      .catch(error => { problems.push(truncate(errorMessage(error), 800)); });
  }
  await runGit(repoRoot, ['worktree', 'prune'], options).catch(() => undefined);
  if (problems.length > 0) {
    throw new IntegrationError(
      'worktree_setup_failed',
      `集成工作树清理未完全成功：${problems.join('；')}`,
    );
  }
}

// ---------------------------------------------------------------------------
// 冲突现场取证：先记下冲突文件与失败提交，再交给 mergeVerifiedCommits 回滚到
// 基线（它的回滚语义不复制、不重写）。
// ---------------------------------------------------------------------------

interface ConflictEvidence {
  readonly files: readonly string[];
  readonly detail: string;
}

/**
 * 冲突文件取证。
 *
 * `mergeVerifiedCommits` 在冲突时会**先回滚**（`cherry-pick --abort` + `reset --hard`
 * + `clean -fd`）再抛错，因此事后读不到未合并索引。这里只在冲突路径上做一次有界
 * 重放：从基线按序重放已成功的提交，再重放失败提交以取得真实冲突文件，随后立刻
 * 复位。重放本身不改写任何 ref，也不决定成败——它是取证，不是第二套合流逻辑。
 */
async function collectConflictEvidence(
  worktreePath: string,
  prefix: readonly string[],
  baseSha: string,
  failedSha: string | null,
  options: GitRunOptions,
  error: unknown,
): Promise<ConflictEvidence> {
  let files: string[] = [];
  if (failedSha !== null) {
    try {
      await runGit(worktreePath, ['reset', '--hard', baseSha], options);
      await runGit(worktreePath, ['clean', '-fd'], options);
      for (const sha of prefix) await runGit(worktreePath, ['cherry-pick', sha], options);
      await runGit(worktreePath, ['cherry-pick', failedSha], options).catch(() => undefined);
      const unmerged = await runGit(
        worktreePath,
        ['diff', '--name-only', '--no-renames', '-z', '--diff-filter=U'],
        options,
      ).catch(() => '');
      files = splitNulList(unmerged);
    } catch {
      files = [];
    } finally {
      await runGit(worktreePath, ['cherry-pick', '--abort'], options).catch(() => undefined);
      await runGit(worktreePath, ['reset', '--hard', baseSha], options).catch(() => undefined);
      await runGit(worktreePath, ['clean', '-fd'], options).catch(() => undefined);
    }
  }
  const parts: string[] = [];
  if (error instanceof CodeMergeConflictError) {
    parts.push(`冲突提交 ${error.conflictCommitSha}`);
  }
  const raw = errorMessage(error);
  if (raw.trim() !== '') parts.push(truncate(raw, 1200));
  if (files.length > 0) parts.push(`冲突文件：${files.slice(0, 40).join(', ')}`);
  return { files, detail: parts.join('；') || '合流失败，但未能取得更细的冲突信息。' };
}

/** 合流失败是否属于「可再整合」的冲突（而不是前置条件不满足这类不可修复错误）。 */
function isRecoverableMergeFailure(error: unknown): boolean {
  return error instanceof CodeMergeConflictError;
}

// ---------------------------------------------------------------------------
// 上线前全量回归：六项必填门禁。
// ---------------------------------------------------------------------------

/** 解析 `package.json` 的 `scripts.test`，得到受控测试文件清单（不硬编码份数）。 */
export async function readRegressionTestFiles(worktreePath: string): Promise<readonly string[]> {
  const raw = await readFile(join(worktreePath, 'package.json'), 'utf8').catch(error => {
    throw new IntegrationError(
      'regression_incomplete',
      `无法读取集成工作树里的 package.json：${truncate(errorMessage(error))}`,
      { cause: error },
    );
  });
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new IntegrationError('regression_incomplete', '集成工作树里的 package.json 不是合法 JSON。', { cause: error });
  }
  const test = (manifest as { scripts?: Record<string, unknown> })?.scripts?.test;
  if (typeof test !== 'string' || test.trim() === '') {
    throw new IntegrationError('regression_incomplete', 'package.json 缺少 scripts.test，无法确定全量回归范围。');
  }
  // 只按空白切分：既有脚本形状里没有被引号包裹的参数，因此不需要 shell 解析，
  // 也绝不把整条命令交给 shell 解释。
  const argv = test.trim().split(/\s+/);
  if (argv[0] !== 'node' || argv[1] !== '--test') {
    throw new IntegrationError(
      'regression_incomplete',
      `scripts.test 必须以 "node --test" 开头（当前为 "${truncate(test, 200)}"），拒绝按未知口径执行。`,
    );
  }
  const files: string[] = [];
  for (const entry of argv.slice(2)) {
    if (entry.startsWith('-')) continue;
    if (!/^tests\/[A-Za-z0-9_./-]+\.test\.ts$/.test(entry)) {
      throw new IntegrationError(
        'regression_incomplete',
        `scripts.test 含非法测试路径（${truncate(entry, 200)}），拒绝执行任意命令。`,
      );
    }
    files.push(entry);
  }
  if (files.length === 0) {
    throw new IntegrationError('regression_incomplete', 'scripts.test 没有列出任何测试文件。');
  }
  return files;
}

function requireRegressionDatabaseUrl(explicit: string | undefined): string {
  const value = (explicit ?? process.env.AAP_M5_REGRESSION_DATABASE_URL ?? '').trim();
  if (value === '') {
    // 绝不回落到 AAP_DATABASE_URL：那会把全量回归写进生产库。
    throw new IntegrationError(
      'regression_database_missing',
      '缺少 AAP_M5_REGRESSION_DATABASE_URL：全量回归必须连隔离库，绝不回落到生产库。',
    );
  }
  return value;
}

export interface ParsedRegressionTap {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
}

/** 解析 Node test runner 的 TAP 汇总。缺汇总行即视为无法证明通过（fail-closed）。 */
export function parseRegressionTap(stdout: string): ParsedRegressionTap | null {
  const found: Record<string, number> = {};
  for (const match of stdout.matchAll(/^# (pass|fail|skipped|cancelled) (\d+)$/gm)) {
    const key = match[1]!;
    if (found[key] === undefined) found[key] = Number(match[2]);
  }
  if (found.pass === undefined || found.fail === undefined || found.skipped === undefined) return null;
  return {
    passed: found.pass,
    failed: found.fail,
    skipped: found.skipped,
    cancelled: found.cancelled ?? 0,
  };
}

interface CommandOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

/**
 * 受控命令执行：绝对程序 + argv 数组 + `windowsHide`，绝不拼 shell 字符串。
 *
 * Windows 上外部程序统一经 `scripts/windows.pyw exec-argv` 隐藏入口启动（Python 持有
 * 真实超时与 `CREATE_NO_WINDOW`），与 `code-workflow.ts` 契约同源；这里以「捕获退出码」
 * 的形式拿到真实 `exitCode`，因为门禁要逐项记录它，而不是把非 0 退出当异常丢掉。
 */
async function runCheckedCommand(options: {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<CommandOutcome> {
  if (!isAbsolute(options.program)) {
    throw new IntegrationError(
      'regression_failed',
      `门禁命令必须是绝对程序路径（${truncate(options.program, 200)}）。`,
    );
  }
  const env = options.env ?? toolingEnvironment();
  const started = process.hrtime.bigint();
  const elapsed = (): number => Number((process.hrtime.bigint() - started) / 1_000_000n);
  let program = options.program;
  let args = [...options.args];
  let deadline = options.timeoutMs;
  if (process.platform === 'win32') {
    const hidden = requireHiddenLauncher();
    program = hidden.pythonw;
    args = [hidden.launcher, 'exec-argv', String(Math.ceil(options.timeoutMs / 1000)), options.cwd,
      options.program, ...options.args];
    // Python 持有真实超时；Node 侧留出启动器收尾的余量。
    deadline = options.timeoutMs + 15_000;
  }
  try {
    const captured = await exec(program, args, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      timeout: deadline,
      maxBuffer: options.maxBytes,
      encoding: 'utf8',
      ...(options.signal ? { signal: options.signal } : {}),
    }) as unknown as { stdout: string; stderr: string; code?: number };
    return {
      exitCode: typeof captured.code === 'number' ? captured.code : 0,
      stdout: captured.stdout ?? '',
      stderr: captured.stderr ?? '',
      durationMs: elapsed(),
    };
  } catch (error) {
    // execFile 抛出时仍带 stdout/stderr 与 code：非 0 退出码本身就是结果，不用异常表达。
    const captured = error as { stdout?: unknown; stderr?: unknown; code?: unknown };
    return {
      exitCode: typeof captured.code === 'number' ? captured.code : 1,
      stdout: typeof captured.stdout === 'string' ? captured.stdout : '',
      stderr: typeof captured.stderr === 'string' ? captured.stderr : truncate(errorMessage(error)),
      durationMs: elapsed(),
    };
  }
}

/** 生产默认门禁执行器：真实命令，全部固定 argv 与绝对程序路径。 */
export function defaultRegressionExecutor(): RegressionCheckExecutor {
  return async request => {
    const { signal, worktreePath, installRoot, name } = request;
    // 跑命令的工作目录一律用**未归一**的 `request.worktreePath`：Windows 上它可能带
    // 8.3 短名（`RUNNER~1`），而 `--root`/`-p` 用的是已归一的长路径；两者指向同一
    // 目录，但混用会让 Git 与 tsc 的路径前缀对不上。
    const regressionWorkdir = request.worktreePath;
    const timeoutMs = request.timeoutMs;
    if (name === 'full-regression') {
      const databaseUrl = requireRegressionDatabaseUrl(request.regressionDatabaseUrl);
      const files = await readRegressionTestFiles(worktreePath);
      const command = `node --test --test-isolation=none ${files.join(' ')}`;
      const outcome = await runCheckedCommand({
        program: process.execPath,
        args: ['--test', '--test-isolation=none', '--test-reporter=tap', ...files],
        // 工作目录必须是被检内容本身：相对测试路径、tsconfig 与 scripts 全按它解析。
        cwd: regressionWorkdir,
        timeoutMs,
        maxBytes: MAX_REGRESSION_OUTPUT_BYTES,
        env: { ...toolingEnvironment(), AAP_TEST_DATABASE_URL: databaseUrl },
        signal,
      });
      const tap = parseRegressionTap(outcome.stdout);
      if (tap === null) {
        // 没有汇总行就无法证明「0 fail 0 skip」；即使退出码是 0 也判失败。
        return {
          command,
          exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode,
          durationMs: outcome.durationMs,
          failed: 1,
          skipped: 0,
          detail: `全量回归没有产出可解析的 TAP 汇总（exitCode ${outcome.exitCode}）：`
            + truncate(outcome.stderr || outcome.stdout, 1200),
        };
      }
      return {
        command,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        failed: tap.failed + tap.cancelled,
        skipped: tap.skipped,
      };
    }

    if (name === 'migration-check') {
      const script = join(worktreePath, 'scripts', 'check-migration-safety.mjs');
      if (!await pathExists(script)) {
        return {
          command: `node ${script}`,
          exitCode: 1,
          durationMs: 0,
          failed: 1,
          skipped: 0,
          detail: '集成工作树缺少 scripts/check-migration-safety.mjs，无法核对迁移安全。',
        };
      }
      const outcome = await runCheckedCommand({
        program: process.execPath,
        args: [script],
        cwd: request.worktreePath,
        timeoutMs,
        maxBytes: MAX_GIT_OUTPUT_BYTES,
        signal,
      });
      return {
        command: `node ${script}`,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        failed: outcome.exitCode === 0 ? 0 : 1,
        skipped: 0,
        ...(outcome.exitCode === 0 ? {} : { detail: truncate(outcome.stderr || outcome.stdout, 1200) }),
      };
    }

    // 其余四类走受控 argv 组装：执行体与 node_modules 取冻结安装，源码取集成工作树。
    const kind = name as 'build' | 'check' | 'docs-check' | 'harness-check';
    // `docs-check` 没有 `--root`，因此先比对候选脚本与集成基线 blob，再执行工作树副本。
    if (kind === 'docs-check') {
      await assertVerifierScriptsTrusted({
        baseSha: request.baseSha,
        repoRoot: request.repoRoot,
        worktreePath,
        ...(signal ? { signal } : {}),
      });
    }
    const commands = verifyCheckCommand(kind, worktreePath, installRoot);
    const command = commands.map(parts => parts.join(' ')).join(' && ');
    let exitCode = 0;
    let durationMs = 0;
    let detail = '';
    for (const [program, ...args] of commands) {
      const outcome = await runCheckedCommand({
        program,
        args,
        cwd: request.worktreePath,
        timeoutMs,
        maxBytes: MAX_GIT_OUTPUT_BYTES,
        signal,
      });
      durationMs += outcome.durationMs;
      if (outcome.exitCode !== 0) {
        exitCode = outcome.exitCode;
        detail = truncate(outcome.stderr || outcome.stdout, 1200);
        break;
      }
    }
    return {
      command,
      exitCode,
      durationMs,
      failed: exitCode === 0 ? 0 : 1,
      skipped: 0,
      ...(detail ? { detail } : {}),
    };
  };
}

/**
 * 在**最终集成提交上**跑全部六项门禁。
 *
 * 硬规则（任何一条都阻断合入 `main`）：
 * - 六项缺任意一项；
 * - 任一项 `exitCode !== 0`；
 * - `full-regression` 出现 `failed > 0` **或** `skipped > 0`（跳过的测试一律判失败，
 *   否则「跳过」会变成合法的绿灯）。
 */
export async function runPreReleaseRegressionGate(
  options: RunPreReleaseRegressionGateOptions,
): Promise<RegressionSummary> {
  const installRoot = resolve(options.installRoot ?? options.repoRoot);
  const worktreePath = resolve(options.worktreePath);
  const baseSha = requireSha40(options.baseSha, 'baseSha');
  const totalTimeout = requirePositiveMs(options.timeoutMs, DEFAULT_REGRESSION_TIMEOUT_MS, 'timeoutMs');
  const execute = options.execute ?? defaultRegressionExecutor();
  const signal = options.signal ?? new AbortController().signal;
  const checks: IntegrationRegressionView[] = [];
  const blockers: string[] = [];
  const seen = new Set<PreReleaseGate>();

  for (const gate of REQUIRED_PRE_RELEASE_GATES) {
    seen.add(gate);
    signal.throwIfAborted();
    let result: RegressionCheckResult;
    try {
      result = await execute({
        name: gate,
        repoRoot: resolve(options.repoRoot),
        worktreePath,
        baseSha,
        installRoot,
        timeoutMs: gate === 'full-regression' ? totalTimeout : Math.min(totalTimeout, DEFAULT_GATE_TIMEOUT_MS),
        signal,
        ...(options.regressionDatabaseUrl !== undefined
          ? { regressionDatabaseUrl: options.regressionDatabaseUrl }
          : {}),
      });
    } catch (error) {
      // 配置类失败（缺隔离库、清单非法）不是「这一项没通过」，而是整轮无法开始：
      // 必须原样抛给调用方，绝不降级成一条 failed 门禁回执。
      if (error instanceof IntegrationError
        && (error.reason === 'regression_database_missing' || error.reason === 'regression_incomplete')) {
        throw error;
      }
      result = {
        exitCode: 1,
        durationMs: 0,
        failed: 1,
        skipped: 0,
        command: gate,
        detail: truncate(errorMessage(error)),
      };
    }
    const view: IntegrationRegressionView = {
      name: gate,
      command: result.command,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      failures: result.failed,
      skipped: result.skipped,
      // 非全量回归项不看 skipped：它们本来就没有用例级跳过语义。
      passed: result.exitCode === 0
        && result.failed === 0
        && (gate === 'full-regression' ? result.skipped === 0 : true),
    };
    checks.push(view);
    if (!view.passed) {
      const reasons: string[] = [];
      if (view.exitCode !== 0) reasons.push(`exitCode ${view.exitCode}`);
      if (view.failures > 0) reasons.push(`${view.failures} 个失败用例`);
      if (gate === 'full-regression' && view.skipped > 0) {
        reasons.push(`${view.skipped} 个跳过用例（skip 视为未验证）`);
      }
      const detailText = result.detail ? `；${truncate(result.detail, 800)}` : '';
      blockers.push(`${gate} 未通过（${reasons.join('，') || '未知原因'}）${detailText}`);
    }
  }

  for (const gate of REQUIRED_PRE_RELEASE_GATES) {
    if (!seen.has(gate)) blockers.push(`缺少必填门禁 ${gate}`);
  }

  return { passed: blockers.length === 0, checks, blockers };
}

// ---------------------------------------------------------------------------
// 再整合：从 base 重建前缀 → 受控修复 → 校验修复提交 → 强制重新评审。
// ---------------------------------------------------------------------------

/**
 * 修复提交的放置语义（它决定「每轮从 base 重新合流」为什么是幂等的）：
 *
 * - 修复提交 `F` 的父提交，是**从 `baseSha` 按序合流某个前缀之后**得到的那棵树；
 *   因此下一轮从 `base` 重放同一批 cherry-pick 时，前缀部分的树逐字节相同，
 *   `cherry-pick F` 的上下文完全一致，必然干净落地。
 * - 冲突型失败：`F` **替换**那条失败的提交（它已吸收该提交的意图并解决冲突）。
 * - 集成校验型失败：`F` **追加**在全部提交之后（它是对合流整体的定向修正）。
 */
export interface ReintegrationRequest {
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly batchId: string;
  readonly baseSha: string;
  readonly round: number;
  /** 冲突失败时为失败的提交，校验失败时为已合流的候选提交。 */
  readonly failedSha: string | null;
  readonly conflictFiles: readonly string[];
  readonly detail: string;
  /** 工作树当前内容 = 「从 base 按序合流这些提交之后」的树；F 的父提交就是它。 */
  readonly mergedPrefix: readonly string[];
  readonly failureKind: 'conflict' | 'integration_check_failed';
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * 受控再整合执行器：只在集成工作树内做定向修复并**提交**。
 *
 * 它没有默认实现——未注入时任何冲突都直接 `failed` 升级给人。实现必须同样遵守
 * 「绝对程序路径 + argv 数组 + windowsHide，绝不拼 shell 字符串」的契约。
 */
export type ReintegrationExecutor = (request: ReintegrationRequest) => Promise<void>;

interface ReintegrationSuccess {
  readonly ok: true;
  readonly sha: string;
  readonly record: ReintegrationRecord;
  /** 下一轮的合流序列（冲突型替换失败提交，校验型追加）。 */
  readonly nextHeads: readonly string[];
}

interface ReintegrationFailure {
  readonly ok: false;
  readonly reason: IntegrationErrorReason;
  readonly detail: string;
  readonly record: ReintegrationRecord;
  readonly reportOutcome: ConflictReportEntry['outcome'];
}

async function reviewReintegratedCommit(input: {
  readonly worktreePath: string;
  readonly baseSha: string;
  readonly targetSha: string;
  readonly git: GitRunOptions;
  readonly reviewExecutor: CodeReviewExecutor;
  readonly reviewTimeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly review: CodeReviewOutcome }
  | { readonly ok: false; readonly stale: boolean; readonly detail: string }
> {
  const diff = await runGit(
    input.worktreePath,
    ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--unified=3',
      `${input.baseSha}..${input.targetSha}`],
    input.git,
  );
  if (diff.trim() === '') {
    return { ok: false, stale: false, detail: '再整合后的评审区间为空，拒绝用空改动通过评审。' };
  }
  if (diff.length > MAX_REVIEW_DIFF_CHARS) {
    return {
      ok: false,
      stale: false,
      detail: `再整合后的 diff 超过 ${MAX_REVIEW_DIFF_CHARS} 字符上限，拒绝截断评审。`,
    };
  }
  const changedFiles = await changedFilesBetween(
    input.worktreePath,
    input.baseSha,
    input.targetSha,
    input.git,
  );
  let outcome: unknown;
  try {
    outcome = await input.reviewExecutor({
      repoRoot: input.worktreePath,
      baseSha: input.baseSha,
      targetCommitSha: input.targetSha,
      diff,
      changedFiles,
      checklist: ['集成再整合修复：确认只修冲突，没有顺手改坏其它逻辑'],
      timeoutMs: input.reviewTimeoutMs,
      signal: input.signal,
    });
  } catch (error) {
    return { ok: false, stale: false, detail: `再整合评审执行失败：${truncate(errorMessage(error))}` };
  }
  // 区间绑定由 assertCodeReviewOutcome 再核一次：评审旧 SHA 就是在这里被拒收的。
  let validated: CodeReviewOutcome;
  try {
    validated = assertCodeReviewOutcome(outcome, {
      baseSha: input.baseSha,
      targetCommitSha: input.targetSha,
    });
  } catch (error) {
    const text = errorMessage(error);
    return {
      ok: false,
      stale: text.includes('targetCommitSha'),
      detail: text.includes('targetCommitSha')
        ? `review_stale：评审结论不是针对再整合后的新提交（${input.targetSha}），拒绝继承旧评审。`
        : `再整合评审结论不合规：${truncate(text)}`,
    };
  }
  if (!validated.readyToMerge) {
    return { ok: false, stale: false, detail: `再整合评审未放行：${truncate(validated.summary)}` };
  }
  if (validated.p0Findings.length > 0) {
    return {
      ok: false,
      stale: false,
      detail: `再整合评审仍有 ${validated.p0Findings.length} 条 P0（${validated.p0Findings[0]!.file}），拒绝合入。`,
    };
  }
  return { ok: true, review: validated };
}

function reviewDigestOf(review: CodeReviewOutcome): string {
  return createHash('sha256').update([
    review.baseSha,
    review.targetCommitSha,
    String(review.p0Findings.length),
    String(review.p1Findings.length),
    review.summary,
  ].join('\n'), 'utf8').digest('hex');
}

async function attemptReintegration(input: {
  readonly repoRoot: string;
  readonly worktree: IntegrationWorktree;
  readonly heads: readonly string[];
  readonly baseSha: string;
  readonly round: number;
  readonly failedSha: string | null;
  readonly conflictFiles: readonly string[];
  readonly detail: string;
  readonly failureKind: 'conflict' | 'integration_check_failed';
  readonly batchId: string;
  readonly executor: ReintegrationExecutor | undefined;
  readonly reviewExecutor: CodeReviewExecutor | undefined;
  readonly reintegrationTimeoutMs: number;
  readonly reviewTimeoutMs: number;
  readonly git: GitRunOptions;
  readonly signal: AbortSignal;
  readonly refName: string;
}): Promise<ReintegrationSuccess | ReintegrationFailure> {
  const base: ReintegrationRecord = {
    round: input.round,
    failedSha: input.failedSha,
    outcome: input.failureKind,
    files: [...input.conflictFiles],
    detail: input.detail,
  };
  if (!input.executor) {
    // 没有注入执行器就绝不自动解冲突：猜出来的代码不能在没有评审的情况下进 main。
    return {
      ok: false,
      reason: 'reintegration_unavailable',
      detail: '未注入 reintegrationExecutor，冲突直接升级给人处理（绝不自动解冲突）。',
      record: base,
      reportOutcome: input.failureKind,
    };
  }
  if (!input.reviewExecutor) {
    return {
      ok: false,
      reason: 'reintegration_review_rejected',
      detail: '没有可用的评审执行器，无法对再整合提交强制再评审，拒绝合入。',
      record: base,
      reportOutcome: 'review_rejected',
    };
  }

  let prefix: readonly string[];
  let nextHeads: readonly string[];
  if (input.failureKind === 'conflict') {
    const index = input.failedSha === null ? -1 : input.heads.indexOf(input.failedSha);
    if (index < 0) {
      return {
        ok: false,
        reason: 'reintegration_failed',
        detail: `无法在合流序列中定位失败提交 ${input.failedSha ?? '（未知）'}，拒绝盲目再整合。`,
        record: base,
        reportOutcome: 'conflict',
      };
    }
    prefix = input.heads.slice(0, index);
    nextHeads = input.heads;
  } else {
    prefix = input.heads;
    nextHeads = input.heads;
  }

  let prefixHead: string = input.baseSha;
  try {
    // 从 base 重建前缀树：每轮都从 base 开始，绝不在失败现场继续叠加。
    await runGit(input.worktree.path, ['reset', '--hard', input.baseSha], input.git);
    await runGit(input.worktree.path, ['clean', '-fd'], input.git);
    if (prefix.length > 0) {
      const prefixResult = await mergeVerifiedCommits({
        repoRoot: input.worktree.path,
        commits: prefix,
        expectedBaseSha: input.baseSha,
        timeoutMs: input.git.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS_FALLBACK,
      });
      if (prefixResult.headSha === input.baseSha) {
        throw new Error('重建合流前缀没有产生提交。');
      }
      prefixHead = prefixResult.headSha;
    }
    await input.executor({
      repoRoot: input.repoRoot,
      worktreePath: input.worktree.path,
      branch: input.worktree.branch,
      batchId: input.batchId,
      baseSha: input.baseSha,
      round: input.round,
      failedSha: input.failedSha,
      conflictFiles: [...input.conflictFiles],
      detail: input.detail,
      mergedPrefix: [...prefix],
      failureKind: input.failureKind,
      timeoutMs: input.reintegrationTimeoutMs,
      signal: input.signal,
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'reintegration_failed',
      detail: `再整合执行失败：${truncate(errorMessage(error))}`,
      record: base,
      reportOutcome: input.failureKind,
    };
  }

  // 产出必须是「工作区干净 + 新提交 + 是基线后继」，缺一即失败。
  if (!await isWorkTreeClean(input.worktree.path, input.git).catch(() => false)) {
    return {
      ok: false,
      reason: 'reintegration_failed',
      detail: '再整合结束后工作区不干净（存在未提交改动），拒绝交付。',
      record: base,
      reportOutcome: input.failureKind,
    };
  }
  const sha = await resolveCommit(input.worktree.path, 'HEAD', input.git).catch(() => null);
  if (sha === null) {
    return {
      ok: false,
      reason: 'reintegration_failed',
      detail: '无法解析再整合后的提交。',
      record: base,
      reportOutcome: input.failureKind,
    };
  }
  if (sha === input.baseSha || sha === prefixHead || input.heads.includes(sha)) {
    return {
      ok: false,
      reason: 'reintegration_failed',
      detail: `再整合没有产出新提交（HEAD 为 ${sha}），拒绝把既有提交当作修复。`,
      record: base,
      reportOutcome: input.failureKind,
    };
  }
  const descendant = await runGit(
    input.worktree.path,
    ['merge-base', '--is-ancestor', input.baseSha, sha],
    input.git,
  ).then(() => true, () => false);
  if (!descendant) {
    return {
      ok: false,
      reason: 'reintegration_failed',
      detail: '再整合产出的提交不是集成基线的后继，拒绝交付。',
      record: base,
      reportOutcome: input.failureKind,
    };
  }
  // 修复提交必须被显式引用住：下一轮 reset --hard 会把它从 HEAD 摘下来，没有引用
  // 就只剩悬空对象（Windows 上 gc 之后 cherry-pick 会直接失败）。
  await runGit(input.worktree.path, ['update-ref', input.refName, sha], input.git).catch(error => {
    throw new IntegrationError(
      'reintegration_failed',
      `无法为再整合修复提交建立引用（${input.refName}）：${truncate(errorMessage(error))}`,
      { cause: error },
    );
  });

  const reviewed = await reviewReintegratedCommit({
    worktreePath: input.worktree.path,
    baseSha: input.baseSha,
    targetSha: sha,
    git: input.git,
    reviewExecutor: input.reviewExecutor,
    reviewTimeoutMs: input.reviewTimeoutMs,
    signal: input.signal,
  });
  if (!reviewed.ok) {
    return {
      ok: false,
      reason: reviewed.stale ? 'review_stale' : 'reintegration_review_rejected',
      detail: reviewed.detail,
      record: base,
      reportOutcome: reviewed.stale ? 'review_stale' : 'review_rejected',
    };
  }

  const resolved: ReintegrationRecord = {
    ...base,
    outcome: 'resolved',
    reintegratedSha: sha,
    reviewDigest: reviewDigestOf(reviewed.review),
  };
  if (input.failureKind === 'conflict') {
    const index = nextHeads.indexOf(input.failedSha ?? '');
    nextHeads = [...nextHeads.slice(0, index), sha, ...nextHeads.slice(index + 1)];
  } else {
    nextHeads = [...nextHeads, sha];
  }
  return { ok: true, sha, record: resolved, nextHeads };
}

// ---------------------------------------------------------------------------
// 租约续租
// ---------------------------------------------------------------------------

interface RenewalLease {
  stop(): void;
  /** 续租是否失败过；失败即放弃整批，绝不带过期租约推进 main。 */
  lost(): boolean;
  /** 等所有在途续租落地（收尾用，保证主流程返回前不再有续租写入）。 */
  settled(): Promise<void>;
}

function startLeaseRenewal(input: {
  readonly locks: IntegrationResourceLock;
  readonly owner: IntegrationResourceOwner;
  readonly leaseMs: number;
  readonly intervalMs: number;
}): RenewalLease {
  const acquire = input.locks.acquireResource?.bind(input.locks);
  const release = input.locks.releaseResource?.bind(input.locks);
  if (!acquire) return { stop: () => undefined, lost: () => false, settled: async () => undefined };
  let stopped = false;
  let failed = false;
  let inFlight = false;
  const tick = async (): Promise<void> => {
    // 节拍不重叠：上一次续租还没回来时不再发下一次，避免并发续租互相覆盖。
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const result = await acquire(INTEGRATION_RESOURCE_KEY, input.owner, input.leaseMs);
      if (!result.acquired) failed = true;
      else if (stopped) {
        // 批次已经结束，这次续租才落地：立刻把锁还回去，绝不让一个已完成的批次
        // 继续占着 integration:main 到租约到期。
        await release?.(INTEGRATION_RESOURCE_KEY, input.owner).catch(() => undefined);
      }
    } catch {
      failed = true;
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, input.intervalMs);
  // 后台续租不得拖住进程退出：unref 让 Node 不为它保活事件循环。
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    lost: () => failed,
    // 批次收尾时等在途续租落地，保证「锁一定是在最后归还」。APP里不能留一个还在
    // 续租的定时器，否则主流程返回后锁可能又被续上 10 分钟。
    settled: async () => {
      for (let index = 0; index < 200 && inFlight; index += 1) {
        await new Promise(resolveTick => setTimeout(resolveTick, 10));
      }
    },
  };
}

function assertLeaseHeld(lease: RenewalLease): void {
  if (lease.lost()) {
    throw new IntegrationError(
      'lock_lost',
      'integration:main 资源锁续租失败，租约可能已过期；放弃本批次，绝不带过期租约推进 main。',
    );
  }
}

function batchTracksOf(batch: IntegrationBatchInput): readonly IntegrationTrackInput[] {
  return Array.isArray(batch?.tracks) ? batch.tracks : [];
}

/** 校验批次输入形态本身（不做任何 git 访问）。 */
function assertBatchShape(batch: IntegrationBatchInput): void {
  if (!batch || typeof batch !== 'object') {
    throw new IntegrationError('batch_invalid', '集成批次必须是对象。');
  }
  if (!UUID_PATTERN.test(String(batch.batchId))) {
    throw new IntegrationError('batch_invalid', 'batchId 必须是 36 位小写 UUID。');
  }
  if (!LABEL_PATTERN.test(String(batch.batchKey))) {
    throw new IntegrationError('batch_invalid', 'batchKey 必须是安全单段标识（字母数字 . _ -）。');
  }
  requireSha40(batch.baseSha, 'baseSha');
  const tracks = batchTracksOf(batch);
  if (tracks.length === 0 || tracks.length > MAX_BATCH_TRACKS) {
    throw new IntegrationError(
      'batch_invalid',
      `批次必须包含 1 到 ${MAX_BATCH_TRACKS} 个开发版本（当前 ${tracks.length}）。`,
    );
  }
  const attempt = batch.attempt ?? 1;
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new IntegrationError('batch_invalid', 'attempt 必须是大于等于 1 的整数。');
  }
}

async function currentMainSha(repoRoot: string, git: GitRunOptions): Promise<string | null> {
  return resolveCommit(repoRoot, `refs/heads/${INTEGRATION_TARGET_BRANCH}`, git).catch(() => null);
}

/** 主仓里是否已有其它工作树 checkout 了 main（有的话 CAS 推进后主仓会被动不一致）。 */
async function mainCheckedOutElsewhere(
  repoRoot: string,
  root: string,
  git: GitRunOptions,
): Promise<boolean> {
  const entries = await listWorktrees(repoRoot, git).catch(() => [] as WorktreeEntry[]);
  for (const entry of entries) {
    if (entry.branch !== INTEGRATION_TARGET_BRANCH) continue;
    if (!await samePath(entry.path, root)) return true;
  }
  return false;
}

function isConflictLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as { name?: unknown }).name === 'TaskConflict') return true;
  // 结构性接口下 PgRerun 的类名可能被包装；认它唯一的持有冲突文案，仍然精确
  // （这段文案只在「他人持有且租约未过期」时出现）。
  return /正由任务 .* 持有，租约至/.test(errorMessage(error));
}

// ---------------------------------------------------------------------------
// 主流程：准入 → 隔离合流 → 受控再整合 + 强制再评审 → 六项全量回归 →
// `git update-ref` 原子推进 main → `ready_for_release`。
// ---------------------------------------------------------------------------

/**
 * 执行一个集成批次。
 *
 * 失败一律 fail-closed：`main` 保持 `baseSha` 不变，集成工作树、临时分支与再整合
 * 引用在 `finally` 里回收（Windows 下带短期 EBUSY 重试）。
 *
 * **绝不**调用 `aap-release` 的任何命令：本函数最多产出 `ready_for_release`，
 * 生产激活与回滚永远是人工执行的显式动作（M5 红线）。
 */
export async function runIntegrationBatch(
  options: RunIntegrationBatchOptions,
): Promise<IntegrationBatchResult> {
  const { batch, store, locks } = options;
  assertBatchShape(batch);
  const attempt = batch.attempt ?? 1;
  const owner: IntegrationResourceOwner = { taskId: batch.batchId, version: attempt };
  const leaseMs = requirePositiveMs(options.lockLeaseMs, INTEGRATION_LOCK_LEASE_MS, 'lockLeaseMs');
  const renewIntervalMs = requirePositiveMs(
    options.lockRenewIntervalMs,
    Math.max(1, Math.floor(leaseMs / 2)),
    'lockRenewIntervalMs',
  );
  const gitTimeoutMs = requirePositiveMs(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS_FALLBACK, 'gitTimeoutMs');
  const regressionTimeoutMs = requirePositiveMs(
    options.regressionTimeoutMs,
    DEFAULT_REGRESSION_TIMEOUT_MS,
    'regressionTimeoutMs',
  );
  const reintegrationTimeoutMs = requirePositiveMs(
    options.reintegrationTimeoutMs,
    DEFAULT_REINTEGRATION_TIMEOUT_MS,
    'reintegrationTimeoutMs',
  );
  const reviewTimeoutMs = requirePositiveMs(options.reviewTimeoutMs, DEFAULT_REVIEW_TIMEOUT_MS, 'reviewTimeoutMs');
  const signal = options.signal ?? new AbortController().signal;
  const now = options.now ?? (() => new Date().toISOString());
  const trackKeys = batchTracksOf(batch).map(track => track.trackKey);
  const worktreeRoot = resolve(
    options.worktreeRoot
      ?? join(process.env.AAP_INTEGRATION_WORKTREE_ROOT?.trim() || tmpdir(), 'aap-integration-worktrees'),
  );

  try {
    return await locks.withResource(INTEGRATION_RESOURCE_KEY, owner, leaseMs, async () => {
      const lease = startLeaseRenewal({ locks, owner, leaseMs, intervalMs: renewIntervalMs });
      let root = '';
      let git: GitRunOptions = {};
      let worktree: IntegrationWorktree | undefined;
      const reintegrationRefs: string[] = [];
      try {
        return await executeBatch();
      } finally {
        lease.stop();
        await lease.settled();
        // 无论成功还是失败都回收集成工作树、临时分支与再整合引用。清理自身失败只
        // 作为告警暴露，绝不掩盖主错误（主错误对调用方更重要）。
        if (root !== '') {
          for (const ref of reintegrationRefs) {
            await runGit(root, ['update-ref', '-d', ref], git).catch(() => undefined);
          }
          if (worktree) {
            try {
              await removeIntegrationWorktree(root, worktree, git);
            } catch (cleanupError) {
              process.emitWarning(`集成工作树清理未完成：${truncate(errorMessage(cleanupError), 800)}`);
            }
          }
        }
      }

      async function executeBatch(): Promise<IntegrationBatchResult> {
        signal.throwIfAborted();
        root = await assertGitRepoRoot(resolve(options.repoRoot), git);
        git = {
          ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
          timeoutMs: gitTimeoutMs,
        };
        const installRoot = resolve(options.installRoot ?? root);
        // 本引擎在**建行之前**就用 `batch.batchId` 派生了临时分支名、工作树目录与资源锁
        // owner；仓储必须用同一个 id 建行。`PgDevTracks.beginIntegration` 接受可选 `id`
        // （缺省才自己 `randomUUID()`），因此这里把它显式传下去：否则批次行会拿到另一个
        // 主键，后面所有 `advanceIntegration(batch.batchId, …)` 都会 `not_found`。
        const batchRow = await store.beginIntegration({
          id: batch.batchId,
          batchKey: batch.batchKey,
          baseSha: batch.baseSha,
          trackKeys,
          attempt,
        });
        if (batchRow.id !== batch.batchId) {
          throw new IntegrationError(
            'batch_invalid',
            `批次仓储返回了不一致的批次 ID（期望 ${batch.batchId}，实际 ${batchRow.id}）。`
            + '仓储必须采用调用方给出的批次 id（`PgDevTracks.beginIntegration` 的 `id` 入参），'
            + '否则分支名、工作树与资源锁 owner 会指向另一个批次。',
          );
        }

        const reintegration: ReintegrationRecord[] = [];
        const conflictReport: ConflictReportEntry[] = [];
        const gates: IntegrationRegressionView[] = [];
        // 迁移 `015` 的 `attempt` 约束是 1..3，且 `1 + MAX_REINTEGRATION_ROUNDS` 正好
        // 等于 3：每次再整合推进一格，两轮用尽即 3，绝不超过数据库约束。
        let roundsDone = 0;
        const currentAttempt = (): number => attempt + roundsDone;

        const recordFailure = async (reason: IntegrationErrorReason, message: string): Promise<void> => {
          await store.advanceIntegration(batch.batchId, {
            status: 'failed',
            error: truncate(`${reason}: ${message}`),
            reintegration,
            regressions: gates,
            attempt: currentAttempt(),
          }).catch(() => undefined);
        };
        // 记录失败到批次仓储后**返回**错误对象，由调用点 `throw await failure(...)`：
        // 这样控制流在类型层面也明确终止，不依赖 `never` 的可达性推导。
        const failure = async (reason: IntegrationErrorReason, message: string): Promise<IntegrationError> => {
          const error = new IntegrationError(reason, message);
          error.worktreePath = worktree?.path;
          await recordFailure(reason, message);
          return error;
        };

        try {
          // --- 2. 前置准入硬校验（绝不建工作树、绝不碰 main）-------------------------
          const rejects = await validateTracksForIntegration(batchTracksOf(batch), {
            repoRoot: root,
            ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
            signal,
          });
          if (rejects.length > 0) {
            // 批次行已经建立，因此拒绝原因也要落盘：运维在 `integration_batches`
            // 里能直接看到「为什么这批没开跑」，而不是只看到一条 400。
            const error = new IntegrationGateError(rejects);
            await recordFailure(error.reason, error.message);
            throw error;
          }
          if (!await isWorkTreeClean(root, git)) {
            throw await failure('repo_dirty', '主仓工作区不干净，拒绝在不受控基线上做集成。');
          }
          if (await mainCheckedOutElsewhere(root, root, git)) {
            throw await failure(
              'repo_dirty',
              `main 在其它工作树里被检出（${INTEGRATION_TARGET_BRANCH}），`
              + '推进 ref 会让那个工作树与索引不一致；请先切换到别的分支。',
            );
          }
          // 批次 base_sha 必须正好是当前 main：不等即基线漂移，要求人工重开批次。
          const mainSha = await currentMainSha(root, git);
          if (mainSha === null) {
            throw await failure('base_unresolvable', `无法解析 refs/heads/${INTEGRATION_TARGET_BRANCH}。`);
          }
          if (mainSha !== batch.baseSha) {
            const error = new IntegrationBaseDriftError(
              batch.baseSha,
              mainSha,
              `批次基线 ${batch.baseSha} 与当前 main ${mainSha} 不一致，拒绝自动 rebase；请人工重开批次。`,
            );
            await recordFailure(error.reason, error.message);
            throw error;
          }

          // --- 3. 隔离集成工作树（main 的 ref 全程不被 checkout，也不被写入）---------
          await store.advanceIntegration(batch.batchId, { status: 'merging' }).catch(() => undefined);
          const worktreePath = join(worktreeRoot, integrationDirName(batch.batchId));
          const branch = integrationBranchName(batch.batchId);
          signal.throwIfAborted();
          const created = await createIntegrationWorktree(
            root,
            worktreeRoot,
            worktreePath,
            branch,
            batch.baseSha,
            git,
          );
          worktree = created;

          let heads: readonly string[] = batchTracksOf(batch).map(track => String(track.headSha));
          const mergeOrder: string[] = [];
          let round = 0;
          let integratedSha: string = batch.baseSha;
          let pending: {
            readonly failedSha: string | null;
            readonly files: readonly string[];
            readonly detail: string;
            readonly kind: 'conflict' | 'integration_check_failed';
          } | null = null;

          for (;;) {
            assertLeaseHeld(lease);
            signal.throwIfAborted();
            // 每一轮都从 base 重新开始：否则「回滚到基线」的语义会在第二轮失效。
            await runGit(created.path, ['reset', '--hard', batch.baseSha], git);
            await runGit(created.path, ['clean', '-fd'], git);
            try {
              const result = await mergeVerifiedCommits({
                repoRoot: created.path,
                commits: heads,
                expectedBaseSha: batch.baseSha,
                ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
                timeoutMs: gitTimeoutMs,
              });
              integratedSha = result.headSha;
              if (integratedSha === batch.baseSha) {
                throw await failure('worktree_setup_failed', '合流没有产生新提交（integratedSha 等于基线）。');
              }
              pending = null;
            } catch (error) {
              if (!isRecoverableMergeFailure(error)) {
                throw await failure('merge_conflict', `合流失败且不可再整合：${truncate(errorMessage(error))}`);
              }
              const failedSha = error instanceof CodeMergeConflictError ? error.conflictCommitSha : null;
              const failedIndex = failedSha === null ? -1 : heads.indexOf(failedSha);
              const evidence = await collectConflictEvidence(
                created.path,
                failedIndex < 0 ? [] : heads.slice(0, failedIndex),
                batch.baseSha,
                failedSha,
                git,
                error,
              );
              pending = {
                failedSha,
                files: evidence.files,
                detail: evidence.detail,
                kind: 'conflict',
              };
              integratedSha = batch.baseSha;
            }

            // 跨特性集成一致性校验（可选）：作业对象是「合流后的整体」。
            if (pending === null && options.integrationCheck) {
              await store.advanceIntegration(batch.batchId, { status: 'regressing' }).catch(() => undefined);
              try {
                await options.integrationCheck({
                  worktreePath: created.path,
                  baseSha: batch.baseSha,
                  integratedSha,
                  trackKeys,
                  signal,
                });
              } catch (error) {
                pending = {
                  failedSha: integratedSha,
                  files: [],
                  detail: `跨特性集成校验失败：${truncate(errorMessage(error))}`,
                  kind: 'integration_check_failed',
                };
              }
            }

            if (pending === null) {
              mergeOrder.push(...heads);
              break;
            }

            conflictReport.push({
              round: round + 1,
              failedSha: pending.failedSha,
              outcome: pending.kind,
              files: pending.files,
              detail: pending.detail,
            });
            if (round >= MAX_REINTEGRATION_ROUNDS) {
              throw await failure(
                pending.kind === 'conflict' ? 'merge_conflict' : 'integration_check_failed',
                `冲突/集成校验失败且再整合轮次已用尽（${round}/${MAX_REINTEGRATION_ROUNDS}）：`
                + `${pending.detail}。main 保持 ${batch.baseSha} 不变。`,
              );
            }
            round += 1;
            roundsDone = round;
            const refName = `refs/aap-integration/${batch.batchId.slice(0, 8)}/round-${round}`;
            reintegrationRefs.push(refName);
            const outcome = await attemptReintegration({
              repoRoot: root,
              worktree: created,
              heads,
              baseSha: batch.baseSha,
              round,
              failedSha: pending.failedSha,
              conflictFiles: pending.files,
              detail: pending.detail,
              failureKind: pending.kind,
              batchId: batch.batchId,
              executor: options.reintegrationExecutor,
              reviewExecutor: options.reviewExecutor,
              reintegrationTimeoutMs,
              reviewTimeoutMs,
              git,
              signal,
              refName,
            });
            if (!outcome.ok) {
              conflictReport[conflictReport.length - 1] = {
                ...conflictReport[conflictReport.length - 1]!,
                outcome: outcome.reportOutcome,
                detail: outcome.detail,
              };
              reintegration.push(outcome.record);
              throw await failure(outcome.reason, outcome.detail);
            }
            reintegration.push(outcome.record);
            heads = outcome.nextHeads;
            await store.advanceIntegration(batch.batchId, {
              status: 'merging',
              attempt: attempt + round,
              mergeOrder: [...heads],
            }).catch(() => undefined);
            pending = null;
          }

          // --- 5. 上线前全量回归（在集成提交上，不在 main、不在任何人工作站）---------
          await store.advanceIntegration(batch.batchId, { status: 'regressing' }).catch(() => undefined);
          assertLeaseHeld(lease);
          const summary = await runPreReleaseRegressionGate({
            repoRoot: root,
            worktreePath: created.path,
            baseSha: batch.baseSha,
            installRoot,
            ...(options.regressionExecutor ? { execute: options.regressionExecutor } : {}),
            ...(options.regressionDatabaseUrl !== undefined
              ? { regressionDatabaseUrl: options.regressionDatabaseUrl }
              : {}),
            timeoutMs: regressionTimeoutMs,
            ...(options.gitBinary ? { gitBinary: options.gitBinary } : {}),
            signal,
          });
          gates.push(...summary.checks);
          if (!summary.passed) {
            throw await failure('regression_failed', `上线前全量回归未通过：${summary.blockers.join('；')}`);
          }

          // --- 6. 原子 CAS 推进 main（绝不自动激活生产发布）---------------------------
          assertLeaseHeld(lease);
          signal.throwIfAborted();
          // 必须**重新读** main：上面可能已经过了大半个小时，不能复用准入时的结论。
          const latest = await currentMainSha(root, git);
          if (latest !== batch.baseSha) {
            // 漂移同样要落批次终态：否则批次会停在 `regressing`，看不出它已经失败。
            const drift = new IntegrationBaseDriftError(
              batch.baseSha,
              latest,
              `回归窗口内 main 已被外部推进到 ${latest ?? '未知'}，拒绝推进（候选 ${integratedSha} 保留）。`,
            );
            drift.worktreePath = created.path;
            await store.advanceIntegration(batch.batchId, {
              status: 'failed',
              candidateSha: integratedSha,
              error: truncate(`${drift.reason}: ${drift.message}`),
              reintegration,
              regressions: gates,
              attempt: currentAttempt(),
            }).catch(() => undefined);
            throw drift;
          }
          try {
            await runGit(
              root,
              ['update-ref', `refs/heads/${INTEGRATION_TARGET_BRANCH}`, integratedSha, batch.baseSha],
              git,
            );
          } catch (error) {
            const actual = await currentMainSha(root, git);
            const drift = new IntegrationBaseDriftError(
              batch.baseSha,
              actual,
              `git update-ref 的 CAS 被拒绝：main 已被外部推进到 ${actual ?? '未知'}，`
              + `拒绝覆盖他人提交（候选提交 ${integratedSha} 保留）。`,
              'main_moved',
            );
            drift.worktreePath = created.path;
            await store.advanceIntegration(batch.batchId, {
              status: 'failed',
              candidateSha: integratedSha,
              error: truncate(`${drift.reason}: ${drift.message}`),
              reintegration,
              regressions: gates,
              attempt: currentAttempt(),
            }).catch(() => undefined);
            throw drift;
          }

          const readyAt = now();
          await store.advanceIntegration(batch.batchId, {
            status: 'ready_for_release',
            candidateSha: integratedSha,
            mergeOrder,
            attempt: currentAttempt(),
            reintegration,
            regressions: gates,
            error: null,
            readyAt,
          });
          if (store.markTracksIntegrated) {
            await store.markTracksIntegrated(trackKeys, integratedSha, readyAt);
          }

          // 到此为止：本模块绝不调用 aap-release 的 pack / activate。上线永远是人工动作。
          return {
            id: batch.batchId,
            batchKey: batch.batchKey,
            baseSha: batch.baseSha,
            integratedSha,
            status: 'ready_for_release',
            trackKeys,
            mergeOrder,
            attempt: currentAttempt(),
            reintegrationRounds: round,
            reintegration,
            conflictReport,
            regressions: gates,
            regressionSummary: summary,
            readyAt,
            tracksIntegrated: Boolean(store.markTracksIntegrated),
            releaseActivated: false,
          };
        } catch (error) {
          if (error instanceof IntegrationError) {
            // 本地 failure() 已经写过一次；这里是锁续租失败、CAS 前二次漂移等「直接
            // throw」的路径。重复写一次的状态补丁是幂等的，宁可多写不可漏写。
            await recordFailure(error.reason, error.message);
            throw error;
          }
          await recordFailure('worktree_setup_failed', `集成批次异常失败：${truncate(errorMessage(error))}`);
          throw error;
        }
      }
    });
  } catch (error) {
    // PgRerun 在锁被他人持有时抛 TaskConflict（它没有稳定 reason 字段）：翻译成
    // integration_busy，并把当前持有者原样报出，绝不排队。
    if (error instanceof IntegrationError) throw error;
    if (isConflictLike(error)) {
      throw new IntegrationError('integration_busy', truncate(errorMessage(error)), { cause: error });
    }
    throw error;
  }
}
