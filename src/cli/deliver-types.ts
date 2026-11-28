/**
 * `aap deliver` 的共享契约：DAG 计划、节点结果、集成合流结果与执行回执。
 *
 * 本模块只做类型与重试契约的单一来源，**不引入任何其它 deliver-* 模块**，
 * 因此 `deliver-engine` / `deliver-report` / `deliver-integrate` 都可以安全依赖它，
 * 不会形成循环导入。
 */

/** 自动重试次数上限：任何节点最多尝试 1 + 3 = 4 轮。 */
export const MAX_DELIVER_RETRIES = 3;

/**
 * 校验并归一化重试次数（0..3 的整数）。
 *
 * 只在字段**出现**时校验：显式给了 `null` 或非法值一律抛错（宁可在开跑前失败，
 * 也不要静默降级成 0 次重试让用户以为已经配置生效）；未出现返回 undefined。
 */
export function normalizeRetries(raw: unknown, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_DELIVER_RETRIES) {
    throw new Error(`${label} 必须是 0..${MAX_DELIVER_RETRIES} 的整数，收到：${JSON.stringify(raw)}`);
  }
  return raw;
}

export interface DeliverNodeSpec {
  readonly id: string;
  readonly title?: string;
  readonly goal: string;
  readonly workflow?: string;
  readonly dependsOn?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly acceptance?: readonly string[];
  readonly timeoutMs?: number;
  readonly inheritBaseFrom?: string;
  /** 该节点失败后自动重试的次数上限（0..3，缺省沿用 plan.defaultRetries，再缺省 0）。 */
  readonly retries?: number;
}

export interface DeliverPlan {
  readonly title: string;
  readonly goal?: string;
  readonly repository?: string;
  readonly baseCommit?: string;
  readonly concurrency?: number;
  readonly finalVerify?: readonly string[];
  /** 所有节点共享的默认自动重试次数（0..3，缺省 0）。 */
  readonly defaultRetries?: number;
  readonly nodes: readonly DeliverNodeSpec[];
}

export interface DeliverNodeResult {
  readonly id: string;
  readonly title: string;
  readonly status: 'delivered' | 'review' | 'failed' | 'rejected' | 'skipped' | 'dry-run' | 'error';
  readonly ok: boolean;
  readonly workflow?: string;
  readonly taskId?: string;
  readonly candidateSha?: string;
  readonly changedFiles?: readonly string[];
  readonly summary?: string;
  readonly durationMs: number;
  readonly autoAccepted?: boolean;
  readonly error?: string;
  /** 本次未派单，直接复用上一轮 `--resume-from` 结果中的交付物。 */
  readonly resumed?: boolean;
  /** 实际尝试次数：1 表示首次成功。`skipped` / `dry-run` 本次未派单故不出现；`--resume-from` 复用节点保留上一轮数字。 */
  readonly attempts?: number;
}

export interface VerifyCommandResult {
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly outputTail: string;
}

export interface IntegrationResult {
  readonly attempted: boolean;
  readonly ok: boolean;
  readonly baseCommit: string;
  readonly integrationSha?: string;
  readonly targetBranch?: string;
  readonly mergedNodes: readonly { readonly id: string; readonly candidateSha: string }[];
  readonly verifyResults: readonly VerifyCommandResult[];
  readonly error?: string;
}

export interface DeliverExecutionResult {
  readonly title: string;
  readonly repository: string;
  readonly repoRoot: string;
  readonly baseCommit: string | null;
  readonly dryRun: boolean;
  readonly ok: boolean;
  readonly totalDurationMs: number;
  readonly order: readonly string[];
  readonly nodes: readonly DeliverNodeResult[];
  readonly integration?: IntegrationResult;
  /** 本次从 `--resume-from` 上一轮结果中直接复用、未重新派单的节点 ID（拓扑序）。 */
  readonly resumedNodes?: readonly string[];
  /** 本次是否开启收口后自动提炼经验（默认 true，`--no-learn` 为 false）。 */
  readonly learnEnabled: boolean;
  readonly learnedMemories?: number;
}
