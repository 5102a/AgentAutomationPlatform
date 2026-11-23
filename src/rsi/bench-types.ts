// v7-A 盲测基准的强类型契约。四层题库、Overlay 协议、资源并发配置与宿主机独占
// 回执都在这里定义，沙箱与调度器只依赖这些类型，不各自约定形状。

// dev 供 Digester/Proposer 可见；anchor 用于换代锚定；holdout 与 ood 是盲测，
// 明细只能留在宿主机，对外只给低比特判决。
export type BenchSuite = 'dev' | 'anchor' | 'holdout' | 'ood';
export type ComputeTier = '1.0x' | '1.5x';
// pg 题会占用便携 PG 的连接（上限由便携 PG 的 max_connections 决定）；
// non-pg 题只受上游 LLM RPM 约束。
export type TaskResourceKind = 'pg' | 'non-pg';

export const BENCH_SUITES: readonly BenchSuite[] = ['dev', 'anchor', 'holdout', 'ood'];
export const COMPUTE_TIERS: readonly ComputeTier[] = ['1.0x', '1.5x'];
export const DEFAULT_TASK_TIMEOUT_MS = 90000;
// 便携 PG 的 max_connections 已可配置（AAP_PG_MAX_CONNECTIONS，默认 200），
// 且每道 PG 题使用独立 schema / 独立库，因此上限提高到 16 路。
// 这是**上限**不是默认值：不传 concurrency 时仍按 1 路保守起步。
export const MAX_PG_CONCURRENCY = 16;
// 受上游 LLM 并发池约束（DeepSeek V4.1 Flash 多账号池总计 90 并发：50 Max + 4×10），
// non-PG 题上限设为 90；常规推荐跑 50..72 路留余量，上限放开不等于默认放开（默认仍从 1 起步）。
export const MAX_NON_PG_CONCURRENCY = 90;

export interface BenchTaskSpec {
  readonly id: string;
  readonly suite: BenchSuite;
  readonly domain: 'aap-internal' | 'external-ood';
  readonly resource: TaskResourceKind;
  // 相对题库根的去 Git 历史快照目录。
  readonly snapshotRelPath: string;
  // 相对题库根的独立断言脚本。严禁拷入沙箱。
  readonly verifierRelPath: string;
  // AAP 仓内历史快照依赖锁（pnpm-lock.yaml，LF 归一化）的 SHA-256。
  readonly lockSha256?: string;
  // 发给冻结 Task-Agent 的任务说明，不含断言实现。
  readonly prompt: string;
  // 单题超时，默认 90000。
  readonly timeoutMs?: number;
  // 基线健康探针用的参考解（目录覆盖或 JSON 文件映射）。严禁拷入沙箱。
  readonly referencePatchRelPath?: string;
}

export interface BenchManifest {
  readonly version: string; // benchVersion
  readonly epochId: string;
  readonly createdAt: string;
  readonly tasks: readonly BenchTaskSpec[];
  // 题库目录内全部文件（manifest.json 除外）的 SHA-256 清单。
  readonly files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
}

export interface BenchTaskMetrics {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly effectiveCost: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly wallMs: number;
  readonly telemetryValid: boolean;
}

// 宿主机独占回执：断言脚本只能把判决写进宿主机私有路径，绝不读取候选 stdout。
export interface HostExclusiveVerdict {
  readonly taskId: string;
  readonly passed: boolean;
  readonly checkedAt: string;
  readonly summary: string;
}

export interface BenchConcurrencyConfig {
  readonly pgConcurrency: number; // 整数，必须 >= 1 且 <= MAX_PG_CONCURRENCY
  readonly nonPgConcurrency: number; // 整数，必须 >= 1 且 <= MAX_NON_PG_CONCURRENCY
}
