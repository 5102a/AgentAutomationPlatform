import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, type Claim, type JsonObject, type Capability } from '@aap/core';
import type { GoalSpec } from '@aap/sdk';
import type { PgTasks } from '../postgres/tasks.ts';
import { assertCommittedCodeChanges, assertGitRepoRoot, readFrozenReview, runCodeVerificationChecks, runGit, runHiddenCommand, toolingEnvironment, type CodeCheckRunner } from '../orchestration/code-workflow.ts';
import { deliveryInstructions } from '../delivery/instructions.ts';
import type { CodeReviewScope } from '../delivery/code-review.ts';
import { ancestors, assertPathGuard, branchTarget, COMPOSED_CAPABILITY, pinnedSnapshot, projectUpstreams, publicWorkflowInput, resolveT3ThreadOptions, type T3Provider } from '../delivery/composition.ts';
import { recordQuotaUsage } from '../delivery/quota-router.ts';
import {
  CODE_DELIVERY, acceptsDeliveryInput, deliveryStages, receiptContract, receiptError,
  type DeliveryAttempt, type DeliveryRole, type StageReceipt,
} from '../delivery/protocol.ts';
import { resolveRegisteredRepositoryRoot } from '../delivery/repo-registry.ts';
import { acquireRuntimeSlot, releaseRuntimeSlot, type RuntimeSlotLease } from './runtime-slots.ts';

export interface DeliveryTransport {
  profile: string;
  register(workspace: string, label: string, signal: AbortSignal): Promise<string>;
  start(workspace: string, project: string, label: string, message: string, signal: AbortSignal): Promise<string>;
  find(workspace: string, project: string, label: string, signal: AbortSignal): Promise<string | undefined>;
  poll(workspace: string, thread: string, project: string, label: string, signal: AbortSignal): Promise<'running' | 'settled' | 'failed' | 'unknown'>;
  /** 可选：返回当前线程活动水位指纹，用于无进展卡死（No-Progress Stall）看门狗。 */
  probeActivity?(workspace: string, thread: string, project: string, label: string, signal: AbortSignal): Promise<string | null>;
  repair?(workspace: string, thread: string, reason: string, signal: AbortSignal): Promise<void>;
}

export function createT3DeliveryTransport(
  env: NodeJS.ProcessEnv,
  definition?: T3Provider,
  overrideEffort?: string,
): DeliveryTransport {
  const executable = definition?.endpoint?.executable ?? env.AAP_RSI_T3_EXE ?? '';
  const cli = definition?.endpoint?.cli ?? env.AAP_RSI_T3_CLI ?? '';
  const provider = definition?.instance ?? env.AAP_RSI_T3_PROVIDER ?? '';
  const model = definition?.model ?? env.AAP_CODE_DELIVERY_MODEL ?? '';
  const home = definition?.endpoint?.home ?? env.AAP_RSI_T3_HOME ?? '';
  if (!isAbsolute(executable) || !isAbsolute(cli) || !provider || !model || !isAbsolute(home)) {
    throw new Error('代码交付需要 T3 可执行文件、CLI、绝对 T3 HOME、已登记 Provider 和 AAP_CODE_DELIVERY_MODEL。');
  }
  const resolvedOptions = definition
    ? resolveT3ThreadOptions(definition, overrideEffort)
    : resolveT3ThreadOptions({
      instance: provider,
      model,
      ...(env.AAP_CODE_DELIVERY_EFFORT?.trim() ? { effort: env.AAP_CODE_DELIVERY_EFFORT.trim() } : {}),
    }, overrideEffort);
  const optionArgs = Object.entries(resolvedOptions).flatMap(([k, v]) => ['--option', `${k}=${String(v)}`]);
  const profile = createHash('sha256')
    .update(JSON.stringify([home, provider, model, resolvedOptions, ...(definition ? [definition] : [])]))
    .digest('hex');
  const run = (cwd: string, args: string[], signal: AbortSignal) => runHiddenCommand({
    cwd, program: executable, args: [cli, ...args], timeoutMs: 20_000, signal, label: 'T3 Code',
    env: { ...toolingEnvironment(), T3CODE_HOME: home, ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' },
  });
  type Thread = {
    threadId?: string;
    title?: string;
    status?: string;
    projectId?: string;
    providerInstanceId?: string;
    model?: string;
    updatedAt?: string;
    lastActivityAt?: string;
    messageCount?: number;
  };
  type ThreadShowResult = {
    thread?: Thread;
    messages?: Array<{ id?: string; role?: string; updatedAt?: string; createdAt?: string; text?: string; content?: string }>;
  };
  const lastActivityByThread = new Map<string, string>();
  return {
    profile,
    async register(cwd, label, signal) {
      const output = await run(cwd, ['project', 'add', '--title', label, cwd], signal);
      const project = output.match(/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/i)?.[0];
      if (!project) throw new Error('T3 未返回项目 ID。');
      return project;
    },
    async start(cwd, project, label, message, signal) {
      if (definition?.singleAgentPolicy) await assertSingleAgentProvider(home, provider);
      const output = JSON.parse(await run(cwd, [
        'thread', 'start', '--json', '--title', label, '--provider', provider, '--model', model,
        ...optionArgs, project, message,
      ], signal)) as Thread;
      if (!output.threadId) throw new Error('T3 未返回线程 ID。');
      return output.threadId;
    },
    async find(cwd, project, label, signal) {
      const list = JSON.parse(await run(cwd, ['thread', 'list', '--json', '--project', project], signal)) as Thread[];
      const matches = list.filter(thread => thread.title === label && thread.providerInstanceId === provider && thread.model === model);
      return matches.length === 1 ? matches[0]?.threadId : undefined;
    },
    async repair(cwd, threadId, reason, signal) {
      await run(cwd, ['thread', 'send', '--json', threadId, 'AAP 回执校验反馈：' + reason
        + ' 请按当前工作区 .aap-stage-input.json 的 receiptSchema 补正 .aap-stage-receipt.json，保留已有候选和实测结果。'], signal);
    },
    async poll(cwd, threadId, project, label, signal) {
      const result = JSON.parse(await run(cwd, ['thread', 'show', '--json', '--messages', '1', threadId], signal)) as ThreadShowResult;
      const thread = result.thread;
      if (thread?.threadId !== threadId || thread.projectId !== project || thread.title !== label
          || thread.providerInstanceId !== provider || thread.model !== model) return 'unknown';
      const lastMsg = Array.isArray(result.messages) && result.messages.length > 0
        ? result.messages[result.messages.length - 1]
        : undefined;
      const activitySig = [
        thread.status ?? '',
        thread.updatedAt ?? '',
        thread.lastActivityAt ?? '',
        String(thread.messageCount ?? ''),
        lastMsg?.id ?? '',
        lastMsg?.updatedAt ?? lastMsg?.createdAt ?? '',
        String((lastMsg?.text ?? lastMsg?.content ?? '').length),
      ].join('|');
      lastActivityByThread.set(threadId, activitySig);
      const status = thread.status?.toLowerCase();
      if (['idle', 'done', 'completed', 'ready'].includes(status ?? '')) return 'settled';
      if (['failed', 'interrupted', 'error', 'cancelled', 'canceled'].includes(status ?? '')) return 'failed';
      return ['active', 'running', 'working', 'starting', 'pending', 'queued', 'waiting'].includes(status ?? '') ? 'running' : 'unknown';
    },
    async probeActivity(_cwd, threadId) {
      return lastActivityByThread.get(threadId) ?? null;
    },
  };
}

const formatHash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * 基于 `(taskId, version, stepKey, attemptId)` 生成确定性 UUID v5-like ID，
 * 避免终态产物落盘后崩溃重入产生新的随机文件名或孤儿产物文件。
 */
function deterministicDeliveryArtifactId(
  taskId: string,
  version: number,
  stepKey: string,
  attemptId: string,
): string {
  const bytes = createHash('sha256')
    .update(`aap-delivery-artifact-v1:${taskId}:${version}:${stepKey}:${attemptId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 原子写入确定性交付产物（Round 4 P1-1）：
 * 先写入同目录临时文件 `${artifactPath}.tmp-${randomUUID()}`，再带 Windows 瞬态重试执行 `rename`。
 * 若目标文件已存在（并发/崩溃重入），校验现有文件 SHA-256 与本次内容完全一致后清理临时文件并幂等复用，
 * 绝不产生半写残缺 JSON 文件，也绝不覆盖不同内容！
 */
async function writeDeterministicArtifactAtomically(
  artifactPath: string,
  artifactId: string,
  content: string,
  contentSha: string,
): Promise<void> {
  await mkdir(dirname(artifactPath), { recursive: true });
  const verifyExistingOrThrow = async (): Promise<boolean> => {
    try {
      const existing = await readFile(artifactPath, 'utf8');
      const existingSha = createHash('sha256').update(existing).digest('hex');
      if (existingSha !== contentSha) {
        throw new Error(`确定性交付产物 ${artifactId}.json 已存在且内容校验不一致，拒绝覆盖。`);
      }
      return true;
    } catch (readErr) {
      if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw readErr;
    }
  };

  if (await verifyExistingOrThrow()) return;

  const tmpPath = `${artifactPath}.tmp-${randomUUID()}`;
  await writeFile(tmpPath, content, 'utf8');
  try {
    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // 每次 rename 前若目标已由并发/重入落盘，直接校验一致并清理临时文件
      if (await verifyExistingOrThrow()) {
        await rm(tmpPath, { force: true }).catch(() => {});
        return;
      }
      try {
        // 终轮收口 #4：使用内核级排他 link() 落盘（目标若已存在直接 EEXIST，绝不覆盖并发写入的完整文件）
        await link(tmpPath, artifactPath);
        await rm(tmpPath, { force: true }).catch(() => {});
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || await verifyExistingOrThrow()) {
          await rm(tmpPath, { force: true }).catch(() => {});
          return;
        }
        if (code === 'EXDEV' || code === 'EPERM' && process.platform !== 'win32') {
          await rename(tmpPath, artifactPath);
          return;
        }
        if (attempt < maxAttempts && code && WINDOWS_TRANSIENT_RENAME_CODES.has(code)) {
          await delay(20 * attempt);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function assertSingleAgentProvider(home: string, provider: string) {
  const settings = JSON.parse(await readFile(join(home, 'userdata', 'settings.json'), 'utf8')) as {
    providerInstances?: Record<string, { driver?: string; enabled?: boolean }>;
  };
  const instance = settings.providerInstances?.[provider];
  if (instance?.driver !== 'claudeAgent' || instance.enabled === false) {
    throw new Error('单 Agent 执行策略需要已启用的 Claude Code T3 实例。');
  }
}

const policyFile = '.claude/settings.local.json';
const singleAgentSettings = JSON.stringify({ permissions: { deny: [
  'Agent', 'Task', 'Workflow', 'Skill(ultracode)', 'mcp__t3_orchestrator', 'mcp__t3-orchestrator',
] } });

export const DEFAULT_MAX_STAGE_DURATION_MS = 15 * 60_000;
export const DEFAULT_MAX_STAGE_IDLE_MS = 5 * 60_000;

async function computeWorktreeActivitySignature(worktree: string, receiptPath: string, signal: AbortSignal): Promise<string> {
  const receiptStat = await lstat(receiptPath).catch(() => null);
  const receiptPart = receiptStat ? `${receiptStat.size}:${Math.trunc(receiptStat.mtimeMs)}` : 'none';
  const gitHead = await runGit(worktree, ['rev-parse', 'HEAD'], { signal }).catch(() => '');
  const gitStatus = await runGit(worktree, ['status', '--porcelain', '--untracked-files=all'], { signal }).catch(() => '');
  const statusHash = gitStatus ? createHash('sha256').update(gitStatus).digest('hex').slice(0, 12) : 'clean';
  return `${receiptPart}|${gitHead.slice(0, 12)}|${statusHash}`;
}

async function cleanupDeliveryWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  try {
    await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    // 忽略 worktree remove 失败，继续用 rm 兜底
  }
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  await runGit(repoRoot, ['worktree', 'prune']).catch(() => {});
}

export function codeDeliveryCapabilities(options: {
  tasks: PgTasks; repoRoot: string; artifactDir: string; transport?: DeliveryTransport;
  composedTransport?: (provider: T3Provider, overrideEffort?: string) => DeliveryTransport;
  pollMs?: number; waitMs?: number; maxUnknownReconciles?: number;
  /** 阶段墙钟超时看门狗上限（毫秒），默认 15 分钟；超时后自动止损并尝试切换下一个 backupT3。 */
  maxStageDurationMs?: number;
  /** 阶段无进展卡死看门狗上限（毫秒），默认 5 分钟；连续无线程/工作树进展时提前止损并切备用模型。 */
  maxStageIdleMs?: number;
  /** 阶段终结或故障切换后自动清理临时隔离 worktree，默认 true。 */
  cleanupWorktree?: boolean;
  checkRunner?: CodeCheckRunner;
}): Map<string, Capability> {
  const codes: Array<[string, DeliveryRole]> = [
    ...(options.transport ? deliveryStages.map(stage => [CODE_DELIVERY + ':' + stage, stage] as [string, DeliveryRole]) : []),
    ...(options.composedTransport ? ['scout' as const, 'redteam' as const, 'synthesize' as const, ...deliveryStages, 'quick' as const].map(stage => [COMPOSED_CAPABILITY + stage, stage] as [string, DeliveryRole]) : []),
  ];
  return new Map(codes.map(([capability, stage]) => [capability, async (claim: Claim, signal: AbortSignal) => {
    const composed = capability.startsWith(COMPOSED_CAPABILITY);
    const snapshot = composed ? pinnedSnapshot(claim.input) : undefined;
    const node = snapshot?.nodes.find(node => node.key === claim.key);
    if (composed && (!node || node.stage !== stage)) throw new Error('阶段缺少已固定的执行配置。');
    const input = snapshot ? publicWorkflowInput(claim.input) : claim.input;
    if (!acceptsDeliveryInput(input) || !claim.goal) throw new Error('代码交付需要有效的任务单及仓库基线。');
    const overrideEffort = input.stageEffort?.[claim.key] ?? input.stageEffort?.[stage];
    const t3Chain: readonly T3Provider[] = node ? [node.t3, ...(node.backupT3 ?? [])] : [];
    const resolveTransport = (index: number): DeliveryTransport => {
      if (!node) return options.transport!;
      const chosen = t3Chain[index];
      if (!chosen) throw new Error(`T3 备用执行配置索引越界：${index}`);
      return options.composedTransport!(chosen, overrideEffort);
    };
    const goal = claim.goal as unknown as GoalSpec;
    const prior = await options.tasks.deliveryCheckpoint(claim);
    const upstreams = Object.fromEntries(Object.entries(claim.upstreams).flatMap(([key, entry]) =>
      Object.entries({ ...(composed ? entry.output.stageHistory as JsonObject : {}), [key]: entry.output.receipt }))) as Record<string, StageReceipt>;
    const synthCandidates = new Set(
      Object.values(upstreams)
        .filter(receipt => receipt?.stage === 'synthesize' && typeof receipt.candidateSha === 'string')
        .map(receipt => receipt.candidateSha!),
    );
    const devCandidateEntries = Object.entries(upstreams)
      .filter(([, receipt]) => receipt?.stage === 'develop' && typeof receipt.candidateSha === 'string')
      .map(([nodeKey, receipt]) => ({ nodeKey, receipt, candidateSha: receipt.candidateSha! }));
    const redteamCandidateEntries = Object.entries(upstreams)
      .filter(([, receipt]) => receipt?.stage === 'redteam' && typeof receipt.candidateSha === 'string')
      .map(([nodeKey, receipt]) => ({ nodeKey, receipt, candidateSha: receipt.candidateSha! }));
    const devCandidates = new Set(devCandidateEntries.map(entry => entry.candidateSha));
    let candidateSha: string | undefined;
    if (stage === 'synthesize') {
      if (devCandidates.size === 0) throw new Error('融合阶段缺少上游开发候选提交。');
      // 融合阶段允许多个不同上游候选，不绑定单一 candidateSha；工作区从 input.baseCommit 启动
      candidateSha = undefined;
    } else if (stage === 'redteam') {
      // 红队测试阶段只看冻结契约、在独立基线工作树编写测试，严禁绑定任何开发候选
      candidateSha = undefined;
    } else if (synthCandidates.size > 0) {
      if (synthCandidates.size > 1) throw new Error('上游提供了不同的融合候选提交。');
      candidateSha = synthCandidates.values().next().value;
    } else {
      if (devCandidates.size > 1) throw new Error('上游提供了不同的候选提交。');
      candidateSha = devCandidates.values().next().value;
    }
    const effectiveProjection = node?.upstreamProjection ?? node?.provider.upstreamProjection;
    const effectivePathGuard = node?.pathGuard ?? node?.provider.pathGuard;
    const requireP0Evidence = node?.requireP0Evidence ?? node?.provider.requireP0Evidence ?? false;
    const needsRuntimeSlot = node?.needsRuntimeSlot ?? node?.provider.needsRuntimeSlot ?? false;
    const projectedUpstreams = projectUpstreams(upstreams, effectiveProjection);
    const payload = { taskId: claim.taskId, version: claim.version, stage, input, goal, upstreams: projectedUpstreams, feedback: prior.feedback ?? null,
      ...(snapshot ? { snapshotId: snapshot.id, node: claim.key } : {}) };
    const inputDigest = formatHash(payload);
    let activeBackupIndex = prior.deliveryAttempt?.backupIndex ?? 0;
    let transport = resolveTransport(activeBackupIndex);
    let attempt: DeliveryAttempt = prior.deliveryAttempt ?? {
      id: randomUUID(), status: 'dispatching', inputDigest, profile: transport.profile,
      startedAt: Date.now(),
      ...(t3Chain.length > 1 ? { backupIndex: 0 } : {}),
    };
    if (attempt.startedAt === undefined) {
      attempt = { ...attempt, startedAt: Date.now() };
    }
    if (attempt.lastProgressAt === undefined) {
      attempt = { ...attempt, lastProgressAt: attempt.startedAt ?? Date.now() };
    }
    if (attempt.inputDigest !== inputDigest || attempt.profile !== transport.profile) {
      throw new Error('本轮输入或 T3 执行配置已变化。');
    }
    const save = (next: DeliveryAttempt) => {
      attempt = next;
      return options.tasks.saveDeliveryCheckpoint(claim, { ...prior, deliveryAttempt: next });
    };
    const maxUnknownReconciles = options.maxUnknownReconciles ?? 5;
    const envMaxStageMs = Number.parseInt(process.env.AAP_MAX_STAGE_DURATION_MS ?? '', 10);
    const maxStageDurationMs = options.maxStageDurationMs
      ?? (Number.isSafeInteger(envMaxStageMs) && envMaxStageMs > 0 ? envMaxStageMs : DEFAULT_MAX_STAGE_DURATION_MS);
    const envMaxIdleMs = Number.parseInt(process.env.AAP_MAX_STAGE_IDLE_MS ?? '', 10);
    const maxStageIdleMs = options.maxStageIdleMs
      ?? (Number.isSafeInteger(envMaxIdleMs) && envMaxIdleMs > 0 ? envMaxIdleMs : DEFAULT_MAX_STAGE_IDLE_MS);
    const shouldCleanupWorktree = options.cleanupWorktree !== false;
    const reconciling = (reason: string, patch?: Partial<DeliveryAttempt>) => ({
      ...prior, reason, deliveryAttempt: { ...attempt, ...patch, status: 'reconciling', resumeAt: Date.now() + 10_000 },
    });
    const resolvedRepoRoot = await resolveRegisteredRepositoryRoot(input.repository, options.repoRoot);
    const repoRoot = await assertGitRepoRoot(resolvedRepoRoot, { signal });
    const isSelfRepo = resolve(repoRoot).toLowerCase() === resolve(options.repoRoot).toLowerCase();
    const worktrees = join(options.artifactDir, '.code-delivery');
    const worktree = join(worktrees, attempt.id);
    const writesCommit = stage === 'develop' || stage === 'quick' || stage === 'synthesize' || stage === 'redteam';

    // 红军 P1-1 防御：若前一次执行已校验通过并把终态结果写入 checkpoint（在 cleanupDeliveryWorktree 之前），
    // Worker 在 tasks.finish() 前崩溃重入时，无需重新派发、也不依赖已销毁的工作树：
    // 核对 inputDigest 一致且（若 writesCommit）候选提交在目标仓库 Git 对象库仍可达，直接幂等返回该已验证输出。
    if (prior.verifiedOutput && prior.verifiedInputDigest === inputDigest) {
      const verifiedOut = prior.verifiedOutput;
      const verifiedReceipt = verifiedOut.receipt as unknown as StageReceipt | undefined;
      const verifiedSha = verifiedReceipt?.candidateSha
        ?? (verifiedOut.codeVerification as { commitSha?: string } | undefined)?.commitSha;
      let commitReachable = true;
      if (writesCommit && verifiedReceipt?.verdict === 'passed') {
        commitReachable = Boolean(
          verifiedSha
          && await runGit(repoRoot, ['rev-parse', '--verify', verifiedSha + '^{commit}'], { signal })
            .then(sha => sha === verifiedSha, () => false),
        );
      }
      if (commitReachable) {
        if (shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
        return verifiedOut;
      }
    }
    /**
     * P0/P2 全生命周期故障自愈切换：
     * 运行期 poll=failed、回执 repair 后仍无效、连续 unknown 达上限、或触发墙钟看门狗超时时，
     * 若仍有下一个 backupT3，清理当前失败 worktree 并自动切换到下一备用模型重跑本阶段；
     * 仅当整条 t3Chain 全部耗尽时返回 null，交由调用方抛出终态错误。
     */
    const failoverToNextBackup = async (reason: string, cleanupWhenExhausted = true): Promise<JsonObject | null> => {
      const nextIndex = activeBackupIndex + 1;
      if (nextIndex >= t3Chain.length) {
        if (cleanupWhenExhausted && shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
        return null;
      }
      const failedT3 = t3Chain[activeBackupIndex];
      const history = [
        ...(attempt.backupHistory ?? []),
        ...(failedT3 ? [{ provider: failedT3.instance, model: failedT3.model, error: reason }] : []),
      ];
      if (shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
      const nextTransport = resolveTransport(nextIndex);
      const nextAttempt: DeliveryAttempt = {
        id: randomUUID(),
        status: 'reconciling',
        inputDigest,
        profile: nextTransport.profile,
        backupIndex: nextIndex,
        backupHistory: history,
        startedAt: Date.now(),
        resumeAt: Date.now() + 1_000,
      };
      return {
        ...prior,
        reason: `主/前序模型失败（${reason}），已自动切换至 backupT3[${nextIndex}]（${t3Chain[nextIndex]?.model}）自愈重跑。`,
        deliveryAttempt: nextAttempt,
      };
    };
    const normalizeErrorFingerprint = (raw: string): string => raw
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
      .replace(/\b[0-9a-f]{40}\b/gi, '<sha>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ts>')
      .replace(/\b\d+(?:ms|s)\b/g, '<dur>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    const maxIdenticalErrorStreak = 3;
    const escalateOnUnknown = async (reason: string): Promise<JsonObject> => {
      const unknownCount = (attempt.unknownCount ?? 0) + 1;
      const fp = normalizeErrorFingerprint(reason);
      const identicalErrorStreak = attempt.lastErrorFingerprint === fp
        ? (attempt.identicalErrorStreak ?? 1) + 1
        : 1;
      if (identicalErrorStreak >= maxIdenticalErrorStreak && unknownCount < maxUnknownReconciles) {
        const streakReason = `T3 会话连续 ${identicalErrorStreak} 次出现相同错误指纹（熔断防空转）：${reason}`;
        const switched = await failoverToNextBackup(streakReason);
        if (switched) return switched;
        throw new Error(`${streakReason}，已终止并上升。`);
      }
      if (unknownCount >= maxUnknownReconciles) {
        const switched = await failoverToNextBackup(`T3 会话连续 ${unknownCount} 次无法确认状态：${reason}`);
        if (switched) return switched;
        throw new Error(`T3 会话连续 ${unknownCount} 次无法确认状态，已终止并上升：${reason}`);
      }
      return reconciling(reason, { unknownCount, lastErrorFingerprint: fp, identicalErrorStreak });
    };
    // P2 墙钟看门狗与总重入硬上限：
    // 1) 无 threadId 反复重入超过 40 次直接熔断；
    // 2) 无论是否已建 threadId，单阶段总 attempt 超过 45 次直接熔断（防止 73 次空转风暴）。
    const maxStageReentries = 40;
    const maxTotalStageAttempts = 45;
    if ((claim.attempt > maxStageReentries && !attempt.threadId) || claim.attempt > maxTotalStageAttempts) {
      const stormReason = !attempt.threadId
        ? `阶段 ${claim.key} 在未建立 T3 会话的情况下重入 ${claim.attempt} 次（超过上限 ${maxStageReentries}）`
        : `阶段 ${claim.key} 累计执行重入 ${claim.attempt} 次（超过硬上限 ${maxTotalStageAttempts}）`;
      const switched = await failoverToNextBackup(stormReason);
      if (switched) return switched;
      throw new Error(`${stormReason}，已熔断并上升。`);
    }
    if (attempt.threadId && attempt.startedAt !== undefined && Date.now() - attempt.startedAt >= maxStageDurationMs) {
      const stallReason = `阶段 ${claim.key} 运行超过墙钟上限 ${maxStageDurationMs}ms（看门狗止损）`;
      const switched = await failoverToNextBackup(stallReason);
      if (switched) return switched;
      throw new Error(`${stallReason}，且无可用备用模型，已终止并上升。`);
    }
    if (attempt.threadId && attempt.lastProgressAt !== undefined && Date.now() - attempt.lastProgressAt >= maxStageIdleMs) {
      const idleReason = `阶段 ${claim.key} 连续 ${maxStageIdleMs}ms 无新进展（无进展看门狗止损）`;
      const switched = await failoverToNextBackup(idleReason);
      if (switched) return switched;
      throw new Error(`${idleReason}，且无可用备用模型，已终止并上升。`);
    }
    const base = stage === 'review' || stage === 'accept' ? candidateSha : input.baseCommit;
    const resolvedBase = base
      ? await runGit(repoRoot, ['rev-parse', '--verify', base + '^{commit}'], { signal }).catch(() => null)
      : null;
    if (!base || resolvedBase !== base) {
      throw new Error(`阶段的仓库基线或候选提交不可读（repo=${repoRoot}, ref=${base || '<empty>'}）。请确认目标仓库存在该 commit。`);
    }
    const label = 'AAP ' + claim.key + ' ' + attempt.id;
    const workingAt = await lstat(worktree).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!workingAt) {
      await mkdir(worktrees, { recursive: true });
      await runGit(repoRoot, ['worktree', 'add', '--detach', worktree, base], { signal });
    } else if (!workingAt.isDirectory() || workingAt.isSymbolicLink() || resolve(await realpath(worktree)) !== resolve(await realpath(worktrees), attempt.id)) {
      throw new Error('隔离工作树路径无效。');
    }
    // Check worktree membership before reading or observing an external result.
    const listed = await runGit(repoRoot, ['worktree', 'list', '--porcelain'], { signal });
    if (!listed.split('\n').some(line => line.startsWith('worktree ')
        && resolve(line.slice(9).trim()).toLowerCase() === resolve(worktree).toLowerCase())) {
      throw new Error('隔离工作树未登记在目标仓库。');
    }

    const reviewScope: CodeReviewScope | undefined = node?.provider.protocol === 2
      ? { baseSha: input.baseCommit, targetCommitSha: base, ...(requireP0Evidence ? { requireP0Evidence: true } : {}) } : undefined;
    const reviewedRange = reviewScope ? await readFrozenReview(worktree, reviewScope, { signal }) : undefined;
    const inputName = '.aap-stage-input.json';
    const outputName = '.aap-stage-receipt.json';
    const receiptPath = join(worktree, outputName);
    const expected = { taskId: claim.taskId, stage, attemptId: attempt.id, inputDigest };
    const fallback = node?.branches?.some(branch => branch.when === undefined)
      ? ['otherwise', 'fallback', 'default'].find(value => !node.branches!.some(branch => branch.when === value))
      : undefined;
    const choices = node?.branches?.map(branch => branch.when ?? fallback!);
    const reworkTargets = snapshot
      ? snapshot.nodes
          .filter(candidate => ancestors(snapshot.nodes, claim.key).has(candidate.key) && candidate.key in upstreams)
          .map(candidate => candidate.key)
      : stage === 'quick' || stage === 'scout' || stage === 'redteam'
        ? []
        : deliveryStages.slice(0, Math.max(0, (deliveryStages as readonly string[]).indexOf(stage)));
    const candidateBundles = stage === 'synthesize'
      ? await Promise.all(devCandidateEntries.map(async entry => {
        const diffStat = await runGit(repoRoot, ['diff', '--stat', `${input.baseCommit}..${entry.candidateSha}`], { signal })
          .catch(() => '');
        return {
          nodeKey: entry.nodeKey,
          candidateSha: entry.candidateSha,
          summary: entry.receipt.summary,
          evidence: entry.receipt.evidence ?? [],
          diffStat: diffStat.slice(0, 2000),
        };
      }))
      : undefined;
    const redteamBundles = (stage === 'review' || stage === 'accept' || stage === 'synthesize') && redteamCandidateEntries.length > 0
      ? await Promise.all(redteamCandidateEntries.map(async entry => {
        const diffStat = await runGit(repoRoot, ['diff', '--stat', `${input.baseCommit}..${entry.candidateSha}`], { signal })
          .catch(() => '');
        return {
          nodeKey: entry.nodeKey,
          candidateSha: entry.candidateSha,
          summary: entry.receipt.summary,
          evidence: entry.receipt.evidence ?? [],
          diffStat: diffStat.slice(0, 2000),
        };
      }))
      : undefined;
    let runtimeSlot: RuntimeSlotLease | undefined;
    if (needsRuntimeSlot) {
      runtimeSlot = await acquireRuntimeSlot(`${claim.taskId}:${claim.key}:${attempt.id}`);
    }
    try {
    const profile = {
      expected, payload,
      ...(stage === 'synthesize' ? { candidateBundles } : { candidateSha }),
      ...(redteamBundles ? { redteamBundles } : {}),
      ...(runtimeSlot ? {
        runtimeSlot: {
          slotId: runtimeSlot.slotId,
          frontendPort: runtimeSlot.frontendPort,
          backendPort: runtimeSlot.backendPort,
          previewPort: runtimeSlot.previewPort,
          testDbSchema: runtimeSlot.testDbSchema,
          browserProfile: runtimeSlot.browserProfile,
          envVars: runtimeSlot.envVars,
        },
      } : {}),
      outputName,
      ...(reviewScope && reviewedRange ? { reviewScope: { ...reviewScope, changedFiles: reviewedRange.changedFiles,
        diffSha256: reviewedRange.diffSha256 } } : {}),
      ...receiptContract(expected, goal, stage === 'synthesize' ? undefined : candidateSha, choices, reviewScope, reworkTargets),
      instructions: node?.instructions ?? deliveryInstructions(stage, node),
    };
    if (!attempt.projectId) {
      // Before the launch, retries can reuse the same isolated checkout and project path.
      await save(attempt);
      await writeFile(join(worktree, inputName), JSON.stringify(profile, null, 2), { flag: 'wx' }).catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const path = join(worktree, inputName);
        const entry = await lstat(path);
        if (!entry.isFile() || entry.size > 1024 * 1024) throw error;
        const stored = JSON.parse(await readFile(path, 'utf8')) as {
          payload?: unknown;
          expected?: unknown;
          outputName?: string;
          candidateSha?: string;
        };
        // Keep the original instructions when a previously written attempt resumes.
        if (formatHash(stored.payload) !== inputDigest || canonicalJson(stored.expected) !== canonicalJson(expected)
          || stored.outputName !== outputName || stored.candidateSha !== candidateSha) throw error;
      });
      if (node?.t3.singleAgentPolicy) {
        const policyDir = join(worktree, '.claude');
        await mkdir(policyDir, { recursive: true });
        if (resolve(await realpath(policyDir)) !== resolve(worktree, '.claude')
          || await runGit(worktree, ['ls-files', '--', policyFile], { signal })) {
          throw new Error('隔离工作区不能安全装配单 Agent 策略。');
        }
        const path = join(worktree, policyFile);
        await writeFile(path, singleAgentSettings, { flag: 'wx' }).catch(async error => {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(path)).isFile()
            || await readFile(path, 'utf8') !== singleAgentSettings) throw error;
        });
      }
      const launchPrompt = '读取当前工作树的 ' + inputName + '，按其任务和回执契约执行。'
        + (stage === 'quick' ? ' 本轮为单 Agent 快速修复，请直接定位、修改、验证和交付，禁止启动 Workflow、子 Agent 或其他会话。' : '')
        + (stage === 'quick' || stage === 'develop' || stage === 'synthesize' || stage === 'redteam'
          ? ' 提交前务必核对 git diff --name-only 全部改动都在 allowedPaths 白名单内；若工作树通过 junction 挂载 node_modules，运行 pnpm 可加 PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false 或直接用 node 调用本地工具。'
          : '');
      const totalCandidates = Math.max(1, t3Chain.length);
      let startedThreadId: string | undefined;
      let lastLaunchError: string | undefined;
      for (let idx = activeBackupIndex; idx < totalCandidates; idx += 1) {
        if (idx !== activeBackupIndex) {
          activeBackupIndex = idx;
          transport = resolveTransport(idx);
          // 蓝军基线补充 #7：切换至不同 T3 实例时必须清空上一个实例的 projectId，强制新实例重新 register()
          const { projectId: _staleProjectId, threadId: _staleThreadId, ...attemptWithoutIds } = attempt;
          await save({ ...attemptWithoutIds, profile: transport.profile, backupIndex: idx });
        }
        let currentProjectId: string | undefined;
        try {
          // 红蓝对抗加固（漏洞 #2）：将 transport.register 纳入 backupT3 容错循环，主实例注册失败可无缝切备用。
          currentProjectId = attempt.projectId ?? await transport.register(worktree, label, signal);
          if (!attempt.projectId) await save({ ...attempt, projectId: currentProjectId });
          startedThreadId = await transport.start(worktree, currentProjectId, label, launchPrompt, signal);
          await save({ ...attempt, projectId: currentProjectId, threadId: startedThreadId, status: 'running', startedAt: Date.now() });
          break;
        } catch (error) {
          signal.throwIfAborted();
          const message = error instanceof Error ? error.message : 'T3 派发响应未知。';
          // Round 3+4 补充 #7：若 transport.register() 已成功而 transport.start() 抛错（可能是响应丢失但远端线程实际已启动），
          // 先调用一次 transport.find() 对账：
          // - 若认回已启动线程 -> 直接接管，杜绝同一 worktree 起双活线程；
          // - 若 find() 抛临时异常或返回 undefined（无法确认远端是否真的未启动线程）-> 严禁在当前同一个 worktree 上继续起备用模型！
          //   直接跳出循环调用 failoverToNextBackup(message)，在全新 attempt.id + 全新隔离 worktree 上启动下一个备用模型！
          if (currentProjectId) {
            const recoveredThreadId = await transport.find(worktree, currentProjectId, label, signal).catch(() => undefined);
            signal.throwIfAborted();
            if (recoveredThreadId) {
              startedThreadId = recoveredThreadId;
              await save({ ...attempt, projectId: currentProjectId, threadId: recoveredThreadId, status: 'running', startedAt: Date.now(), unknownCount: 0 });
              break;
            }
            // 终轮收口 #7：无备用模型仍需走 escalateOnUnknown 对账时，严禁提前删除旧 worktree（保留原线程已写回执）
            const switched = await failoverToNextBackup(message, false);
            if (switched) return switched;
            return await escalateOnUnknown(message);
          }
          lastLaunchError = message;
          const failedT3 = t3Chain[idx];
          const history = [
            ...(attempt.backupHistory ?? []),
            ...(failedT3 ? [{ provider: failedT3.instance, model: failedT3.model, error: message }] : []),
          ];
          attempt = { ...attempt, backupHistory: history };
          if (idx + 1 >= totalCandidates) {
            // 红蓝对抗加固（漏洞 #5）：整条 t3Chain 派发全部失败时走有界 escalateOnUnknown 计数止损，避免无限空转。
            return await escalateOnUnknown(lastLaunchError);
          }
        }
      }
      if (!startedThreadId) {
        return await escalateOnUnknown(lastLaunchError ?? 'T3 派发响应未知。');
      }
    }
    if (!attempt.threadId) {
      const found = await transport.find(worktree, attempt.projectId!, label, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!found) return await escalateOnUnknown('未能唯一认回已发起的 T3 线程。');
      await save({ ...attempt, threadId: found, status: 'running', unknownCount: 0 });
    }
    const readAndValidateReceipt = async () => {
      const info = await lstat(receiptPath).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      let fileIssue: string | undefined;
      let parsed: unknown;
      if (!info?.isFile() || info.size > 128 * 1024) {
        fileIssue = '请写入常规文件 ' + outputName + '，大小限 128 KiB。';
      } else {
        try { parsed = JSON.parse(await readFile(receiptPath, 'utf8')) as unknown; }
        catch { fileIssue = '请将 ' + outputName + ' 写成合法的 UTF-8 JSON 对象。'; }
      }
      return { parsed, error: fileIssue ?? receiptError(parsed, expected, goal, candidateSha, reviewScope, reworkTargets) };
    };
    const deadline = Date.now() + (options.waitMs ?? 120_000);
    let raw: unknown;
    let problem = '等待 T3 完成并交回回执。';
    let lastState: 'running' | 'settled' | 'failed' | 'unknown' = 'running';
    do {
      const state = await transport.poll(worktree, attempt.threadId!, attempt.projectId!, label, signal).catch(() => 'unknown' as const);
      signal.throwIfAborted();
      lastState = state;
      if (state === 'failed') {
        const { parsed, error } = await readAndValidateReceipt();
        if (!error) {
          raw = parsed;
          break;
        }
        const switched = await failoverToNextBackup('T3 线程异常终止且未产出有效回执：' + error);
        if (switched) return switched;
        throw new Error('T3 线程异常终止且未产出有效回执，已终止并上升：' + error);
      }
      if (state === 'settled') {
        const { parsed, error } = await readAndValidateReceipt();
        if (!error) {
          raw = parsed;
          break;
        }
        if (!attempt.repairAsked && transport.repair) {
          await save({ ...attempt, repairAsked: true, unknownCount: 0 });
          await transport.repair(worktree, attempt.threadId!, error, signal);
          signal.throwIfAborted();
          return reconciling(error, { unknownCount: 0 });
        }
        const switched = await failoverToNextBackup('T3 线程已完成但回执仍无效：' + error);
        if (switched) return switched;
        throw new Error('T3 线程已完成但回执仍无效，已终止并上升：' + error);
      }
      if (attempt.startedAt !== undefined && Date.now() - attempt.startedAt >= maxStageDurationMs) {
        const stallReason = `阶段 ${claim.key} 运行超过墙钟上限 ${maxStageDurationMs}ms（看门狗止损）`;
        const switched = await failoverToNextBackup(stallReason);
        if (switched) return switched;
        throw new Error(`${stallReason}，且无可用备用模型，已终止并上升。`);
      }
      if (state === 'running') {
        const threadAct = transport.probeActivity
          ? await transport.probeActivity(worktree, attempt.threadId!, attempt.projectId!, label, signal).catch(() => null)
          : null;
        const wtAct = await computeWorktreeActivitySignature(worktree, receiptPath, signal).catch(() => '');
        const combinedSig = `${threadAct ?? ''}|${wtAct}`;
        const nowMs = Date.now();
        if (attempt.lastProgressSignature === undefined) {
          attempt = { ...attempt, lastProgressSignature: combinedSig, lastProgressAt: attempt.lastProgressAt ?? nowMs };
        } else if (combinedSig !== attempt.lastProgressSignature) {
          attempt = { ...attempt, lastProgressSignature: combinedSig, lastProgressAt: nowMs };
        } else if (attempt.lastProgressAt !== undefined && nowMs - attempt.lastProgressAt >= maxStageIdleMs) {
          const idleReason = `阶段 ${claim.key} 连续 ${maxStageIdleMs}ms 无新进展（无进展看门狗止损）`;
          const switched = await failoverToNextBackup(idleReason);
          if (switched) return switched;
          throw new Error(`${idleReason}，且无可用备用模型，已终止并上升。`);
        }
      }
      if (state === 'unknown') problem = 'T3 会话状态或关联身份尚未确认。';
      else problem = '等待 T3 完成并交回回执。';
      await delay(options.pollMs ?? 1500, undefined, { signal });
    } while (Date.now() < deadline);
    const invalid = receiptError(raw, expected, goal, candidateSha, reviewScope, reworkTargets);
    if (invalid) {
      if (attempt.startedAt !== undefined && Date.now() - attempt.startedAt >= maxStageDurationMs) {
        const stallReason = `阶段 ${claim.key} 运行超过墙钟上限 ${maxStageDurationMs}ms（看门狗止损）`;
        const switched = await failoverToNextBackup(stallReason);
        if (switched) return switched;
        throw new Error(`${stallReason}，且无可用备用模型，已终止并上升。`);
      }
      if (attempt.lastProgressAt !== undefined && Date.now() - attempt.lastProgressAt >= maxStageIdleMs) {
        const idleReason = `阶段 ${claim.key} 连续 ${maxStageIdleMs}ms 无新进展（无进展看门狗止损）`;
        const switched = await failoverToNextBackup(idleReason);
        if (switched) return switched;
        throw new Error(`${idleReason}，且无可用备用模型，已终止并上升。`);
      }
      if (lastState === 'unknown') return await escalateOnUnknown(problem);
      return reconciling(problem, {
        unknownCount: 0,
        ...(attempt.lastProgressAt !== undefined ? { lastProgressAt: attempt.lastProgressAt } : {}),
        ...(attempt.lastProgressSignature !== undefined ? { lastProgressSignature: attempt.lastProgressSignature } : {}),
      });
    }
    let receipt = raw as StageReceipt;
    if (receipt.verdict === 'passed' && node?.branches && !branchTarget(node, receipt.deliveryPath)) {
      receipt = { ...receipt, verdict: 'needs_user_input', items: ['请确认当前任务适用的业务分支。'],
        impact: '当前回执未提供可识别的分流依据，后续节点暂停。' };
    }
    if (node?.t3.singleAgentPolicy && await readFile(join(worktree, policyFile), 'utf8') !== singleAgentSettings) {
      throw new Error('执行期间单 Agent 策略发生变化。');
    }
    const currentStatus = () => runGit(worktree, ['status', '--porcelain', '--untracked-files=all', '--', '.',
      ':(exclude)' + inputName, ':(exclude)' + outputName,
      ':(exclude).DS_Store', ':(exclude)**/.DS_Store', ':(exclude)Thumbs.db',
      ':(exclude)__pycache__/**', ':(exclude).pytest_cache/**',
      ':(exclude).tsbuildinfo', ':(exclude)**/*.tsbuildinfo',
      ...(node?.t3.singleAgentPolicy ? [':(exclude)' + policyFile] : [])], { signal });
    const head = await runGit(worktree, ['rev-parse', 'HEAD'], { signal });
    const dirtyStatus = await currentStatus();
    if (dirtyStatus || (!writesCommit && head !== base)) {
      const reasons: string[] = [];
      if (dirtyStatus) {
        const files = dirtyStatus.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const preview = files.slice(0, 10).join(', ');
        const suffix = files.length > 10 ? ` 等共 ${files.length} 项` : '';
        reasons.push(`脏文件：${preview}${suffix}`);
      }
      if (!writesCommit && head !== base) {
        reasons.push(`只读阶段 HEAD 漂移：${base.slice(0, 10)} -> ${head.slice(0, 10)}`);
      }
      throw new Error(`阶段结束时隔离工作树含非预期改动（${reasons.join('；')}）。`);
    }
    const activeT3 = t3Chain[activeBackupIndex];
    if (activeT3?.quotaTier) {
      await recordQuotaUsage({
        tier: activeT3.quotaTier,
        model: activeT3.model,
        provider: activeT3.instance,
        stage,
        taskId: claim.taskId,
      }).catch(() => {});
    }
    const output: JsonObject = { receipt: receipt as unknown as JsonObject,
      threadId: attempt.threadId!, projectId: attempt.projectId!,
      ...(activeT3 ? {
        executionRoute: {
          provider: activeT3.instance,
          model: activeT3.model,
          options: resolveT3ThreadOptions(activeT3, overrideEffort) as unknown as JsonObject,
          backupIndex: activeBackupIndex,
          ...(attempt.backupHistory?.length ? { backupHistory: attempt.backupHistory as unknown as JsonObject[] } : {}),
        },
      } : {}),
      ...(snapshot ? { stageHistory: upstreams as unknown as JsonObject } : {}) };
    if (receipt.verdict === 'needs_user_input') {
      return { ...output, deliveryAttempt: { ...attempt, status: 'waiting_for_user' } };
    }
    const persistVerifiedBeforeCleanup = async (finalOutput: JsonObject) => {
      await options.tasks.saveDeliveryCheckpoint(claim, {
        ...prior,
        deliveryAttempt: attempt,
        verifiedOutput: finalOutput,
        verifiedInputDigest: inputDigest,
      });
    };
    if (receipt.verdict === 'failed') {
      await persistVerifiedBeforeCleanup(output);
      if (shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
      return output;
    }
    if (receipt.verdict === 'needs_rework') {
      await persistVerifiedBeforeCleanup(output);
      if (shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
      return output;
    }
    if (writesCommit) {
      if (head !== receipt.candidateSha || head === base) throw new Error('开发、红队或融合回执必须指向本阶段实际产生的候选提交。');
      const changedFiles = await assertCommittedCodeChanges(worktree, base, head, input.allowedPaths, { signal }, true, isSelfRepo);
      assertPathGuard(changedFiles, effectivePathGuard);
      const checks = node?.provider.verifyChecks ?? [];
      const checksPassed = checks.length ? await runCodeVerificationChecks({ repoRoot, worktreePath: worktree,
        baseSha: base, checks, signal, ...(options.checkRunner ? { checkRunner: options.checkRunner } : {}) }) : [];
      if (checks.length && (await currentStatus() || await runGit(worktree, ['rev-parse', 'HEAD'], { signal }) !== head)) {
        throw new Error('宿主检查改变了候选提交或工作树，拒绝交付。');
      }
      output.codeVerification = { commitSha: head, changedFiles, checksPassed };
    }
    let finalOutput: JsonObject = output;
    if (snapshot ? claim.key === snapshot.deliveryStep : stage === 'accept') {
      const commitSha = stage === 'quick' ? receipt.candidateSha! : candidateSha!;
      const reviewOutcomes = snapshot?.nodes.filter(node => node.provider.protocol === 2)
        .map(node => upstreams[node.key]?.reviewOutcome).filter(outcome => outcome?.targetCommitSha === commitSha) ?? [];
      const codeArtifacts: JsonObject = { commitSha };
      if (reviewOutcomes.length) {
        codeArtifacts.reviewReadyToMerge = reviewOutcomes.every(outcome => outcome?.readyToMerge === true);
        codeArtifacts.p0Count = reviewOutcomes.reduce((count, outcome) => count + (outcome?.p0Findings.length ?? 0), 0);
      }
      const artifactId = deterministicDeliveryArtifactId(claim.taskId, claim.version, claim.key, attempt.id);
      const content = JSON.stringify({ taskId: claim.taskId, version: claim.version, workflow: snapshot?.key ?? CODE_DELIVERY,
        ...(snapshot ? { snapshotId: snapshot.id } : {}), candidateSha: commitSha,
        stages: { ...upstreams, [claim.key]: receipt } }, null, 2);
      const contentSha = createHash('sha256').update(content).digest('hex');
      const artifactPath = join(options.artifactDir, artifactId + '.json');
      await writeDeterministicArtifactAtomically(artifactPath, artifactId, content, contentSha);
      finalOutput = { ...output, ...(snapshot ? { codeArtifacts } : {}), artifactId, sha256: contentSha,
        bytes: Buffer.byteLength(content) };
    }
    // 红军 P1-1 防御：必须在 cleanupDeliveryWorktree 销毁唯一回执文件之前把已验证输出落入 DB checkpoint
    await persistVerifiedBeforeCleanup(finalOutput);
    if (shouldCleanupWorktree) await cleanupDeliveryWorktree(repoRoot, worktree);
    return finalOutput;
    } finally {
      if (runtimeSlot) {
        await releaseRuntimeSlot(runtimeSlot).catch(() => {});
      }
    }
  }]));
}
