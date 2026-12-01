import { createHash } from 'node:crypto';

/**
 * `aap deliver` 的共享契约：DAG 计划、节点结果、集成合流结果与执行回执。
 *
 * 本模块只做类型与重试契约的单一来源，**不引入任何其它 deliver-* 模块**，
 * 因此 `deliver-engine` / `deliver-report` / `deliver-integrate` 都可以安全依赖它，
 * 不会形成循环导入。
 */

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableCanonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`).join(',')}}`;
}

/**
 * 计算单个交付节点的规范化契约指纹（SHA-256）：
 * 绑定仓库标识、基线提交及节点核心规范，防止 `--resume-from` 跨仓库、跨基线或改写 goal 后错误复用旧产物。
 */
export function computeDeliverNodeSpecDigest(input: {
  readonly repository: string;
  readonly baseCommit: string | null;
  readonly node: Pick<
    DeliverNodeSpec,
    'id' | 'goal' | 'workflow' | 'dependsOn' | 'allowedPaths' | 'acceptance' | 'inheritBaseFrom'
  >;
}): string {
  const payload = {
    repository: input.repository.trim().toLowerCase(),
    baseCommit: input.baseCommit ? input.baseCommit.trim().toLowerCase() : null,
    id: input.node.id.trim(),
    goal: input.node.goal.trim(),
    workflow: input.node.workflow?.trim() ?? null,
    dependsOn: [...(input.node.dependsOn ?? [])].map(s => s.trim()).sort(),
    allowedPaths: [...(input.node.allowedPaths ?? [])].map(s => s.trim()).sort(),
    acceptance: [...(input.node.acceptance ?? [])].map(s => s.trim()),
    inheritBaseFrom: input.node.inheritBaseFrom?.trim() ?? null,
  };
  return createHash('sha256').update(stableCanonicalJson(payload)).digest('hex');
}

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

/**
 * 校验并归一化失败升档工作流列表（例如 DeepSeek 快修失败后自动升档至标准/蜂群交付）。
 * 仅在字段出现时校验：显式给非数组、空串元素或超长列表一律抛错。
 */
export function normalizeEscalationWorkflows(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`${label} 必须是工作流 ID 字符串数组，收到：${JSON.stringify(raw)}`);
  }
  if (raw.length > MAX_DELIVER_RETRIES) {
    throw new Error(`${label} 最多允许 ${MAX_DELIVER_RETRIES} 级升档，收到 ${raw.length} 项。`);
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${label} 的每一项必须是非空工作流 ID 字符串。`);
    }
    normalized.push(item.trim());
  }
  return normalized.length > 0 ? normalized : undefined;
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
  /** 该节点失败重试时的阶梯升档工作流列表（第 2 次尝试取 [0]，第 3 次取 [1]，以此类推）。 */
  readonly escalationWorkflows?: readonly string[];
  /** 是否在执行该节点时从动态槽位池申请独占端口/测试库/浏览器 Profile。 */
  readonly needsRuntimeSlot?: boolean;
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
  /** 所有节点共享的默认失败升档工作流阶梯。 */
  readonly defaultEscalationWorkflows?: readonly string[];
  /** 开启后，--integrate 阶段通过持久化合流队列串行基于最新 HEAD 自动 Rebase 合入，避免多并发需求 CAS 撞车。 */
  readonly mergeQueue?: boolean;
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
  /** 若触发了阶梯升档重试，记录每次尝试实际使用的工作流轨迹。 */
  readonly escalatedWorkflows?: readonly string[];
  /** 节点契约规范指纹（SHA-256），供 `--resume-from` 严格核验，杜绝跨仓库/跨基线/改 goal 冒充复用。 */
  readonly specDigest?: string;
}

/** `--resume-from` 加载出的节点复用元数据（含来源仓库与基线信息）。 */
export interface ResumeNodeEntry {
  readonly node: DeliverNodeResult;
  readonly sourceRepository?: string;
  readonly sourceRepoRoot?: string;
  readonly sourceBaseCommit?: string | null;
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
  /** 合流冲突或 finalVerify 失败时是否已原子回滚至合流前基线（零半成品污染）。 */
  readonly rolledBack?: boolean;
  /** 分支 ref 已安全原子推进，但主工作区存在并发未提交改动而跳过覆盖时的非致命提示。 */
  readonly warning?: string;
  /** 若经持久化合流队列执行，记录对应的队列条目 ID。 */
  readonly mergeQueueItemId?: string;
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
