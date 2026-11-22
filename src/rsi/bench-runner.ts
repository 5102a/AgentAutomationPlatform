import {
  canonicalJson, evaluateTaskIsolated, prepareTaskSandbox, safeSystemEnv, sha256Hex, verifyBenchManifest,
} from './bench-sandbox.ts';
import {
  BENCH_SUITES, COMPUTE_TIERS, MAX_NON_PG_CONCURRENCY, MAX_PG_CONCURRENCY,
} from './bench-types.ts';
import type {
  BenchConcurrencyConfig, BenchManifest, BenchSuite, BenchTaskMetrics, BenchTaskSpec, ComputeTier,
  TaskResourceKind,
} from './bench-types.ts';
import type { BenchRunRecord, BenchRunStatus, RecordBenchRunInput } from './experiments.ts';
import { sanitizedSandboxEnv } from './llm-proxy.ts';
import type { ProxySessionHandle, ProxyTelemetry } from './llm-proxy.ts';
import type { HarnessScopeLayer } from './policy.ts';

/**
 * 异步分题盲测调度器（v7-A）。
 *
 * 每题独立：准备沙箱 → 单题一次性 Proxy → 冻结 Task-Agent → 关闭 Proxy 冻结
 * 权威遥测 → 宿主机独占打分 → 落盘 → 清理。已 completed 的题目按持久化结果
 * 复用，所以中止或崩溃后可以断点续跑；收到中止信号只停止派发新题。
 */

export interface ConcurrencyGate {
  readonly pgConcurrency: number;
  readonly nonPgConcurrency: number;
  run<T>(resource: TaskResourceKind, job: () => Promise<T>): Promise<T>;
}

export function assertConcurrencyConfig(config: BenchConcurrencyConfig): void {
  const { pgConcurrency, nonPgConcurrency } = config ?? ({} as BenchConcurrencyConfig);
  if (!Number.isSafeInteger(pgConcurrency) || pgConcurrency < 1 || pgConcurrency > MAX_PG_CONCURRENCY) {
    throw new Error(`pgConcurrency 必须是 1 到 ${MAX_PG_CONCURRENCY} 的整数，上限受便携 PG 的 max_connections 约束。`);
  }
  if (!Number.isSafeInteger(nonPgConcurrency) || nonPgConcurrency < 1 || nonPgConcurrency > MAX_NON_PG_CONCURRENCY) {
    throw new Error(`nonPgConcurrency 必须是 1 到 ${MAX_NON_PG_CONCURRENCY} 的整数，受上游 LLM RPM 约束。`);
  }
}

interface Semaphore {
  acquire(): Promise<void>;
  release(): void;
}

function createSemaphore(limit: number): Semaphore {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire() {
      if (active < limit) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise<void>(resolveWait => waiters.push(resolveWait));
    },
    release() {
      // 有人排队就把名额直接交给队首，active 不变；否则释放名额。
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    },
  };
}

/** pg 与 non-pg 各一个独立信号量，先进先出排队；两条车道互不占用名额。 */
export function createConcurrencyGate(config: BenchConcurrencyConfig): ConcurrencyGate {
  assertConcurrencyConfig(config);
  const lanes: Record<TaskResourceKind, Semaphore> = {
    pg: createSemaphore(config.pgConcurrency),
    'non-pg': createSemaphore(config.nonPgConcurrency),
  };
  return {
    pgConcurrency: config.pgConcurrency,
    nonPgConcurrency: config.nonPgConcurrency,
    async run<T>(resource: TaskResourceKind, job: () => Promise<T>): Promise<T> {
      const lane = lanes[resource];
      if (!lane) throw new Error(`未知的资源类型：${String(resource)}`);
      await lane.acquire();
      try {
        return await job();
      } finally {
        lane.release();
      }
    },
  };
}

export type TaskAgentExecutor = (input: {
  task: BenchTaskSpec;
  sandboxDir: string;
  computeTier: ComputeTier;
  env: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<{ metrics: BenchTaskMetrics }>;

// 每题签发一次性 Proxy；调度器在单题结束后立即 close()，避免串台。
export type BenchProxyFactory = (task: BenchTaskSpec) => Promise<ProxySessionHandle>;

// PgRsiExperiments 的结构子集，便于单测注入内存实现。
export interface BenchRunStore {
  listBenchRuns(candidateId: string, suite?: BenchSuite): Promise<BenchRunRecord[]>;
  upsertBenchRun(input: RecordBenchRunInput): Promise<BenchRunRecord>;
}

export interface TaskRunResult {
  readonly taskId: string;
  readonly suite: BenchSuite;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly passed: boolean | null;
  readonly reused: boolean; // true 表示直接复用了已持久化的 completed 结果
  readonly metrics: BenchTaskMetrics | null;
  readonly telemetryValid: boolean;
  readonly failClosed: boolean; // 遥测无效：成本证据不可信，上层必须拒收
  readonly summary: string;
  readonly mountedPaths: readonly string[];
}

export interface SuiteRunResult {
  readonly suite: BenchSuite;
  readonly benchVersion: string;
  readonly computeTier: ComputeTier;
  readonly runIndex: 1 | 2 | 3 | 4;
  readonly results: readonly TaskRunResult[];
  readonly completedCount: number;
  readonly aborted: boolean;
  readonly telemetryAllValid: boolean;
}

export interface RunBenchSuiteInput {
  readonly benchRoot: string;
  readonly manifest: BenchManifest;
  readonly suite: BenchSuite;
  readonly tasks: readonly BenchTaskSpec[];
  readonly harnessRoot: string;
  readonly scopeLayer: HarnessScopeLayer;
  readonly computeTier: ComputeTier;
  readonly runIndex: 1 | 2 | 3 | 4;
  readonly concurrency: BenchConcurrencyConfig;
  readonly executeTask: TaskAgentExecutor;
  readonly proxyFactory?: BenchProxyFactory;
  // 提供 store 时必须同时提供 experimentId 与 candidateId（落盘与续跑的主键）。
  readonly store?: BenchRunStore;
  readonly experimentId?: string;
  readonly candidateId?: string;
  readonly signal?: AbortSignal;
  // 沙箱环境的来源变量，默认 process.env；敏感变量一律被剥离。
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  // 中止后等待在途题目收尾的最长时间，默认 5000ms，需小于 windows.pyw 的停机窗口。
  readonly abortGraceMs?: number;
}

const METRIC_NUMBERS = [
  'uncachedInputTokens', 'cachedInputTokens', 'outputTokens', 'effectiveCost', 'steps', 'toolCalls', 'wallMs',
] as const;

// 严格读取指标：缺字段、负数、非有限数都视为不可用，绝不猜测补零。
export function readBenchMetrics(value: unknown): BenchTaskMetrics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  for (const key of METRIC_NUMBERS) {
    const item = raw[key];
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) return undefined;
  }
  if (typeof raw.telemetryValid !== 'boolean') return undefined;
  return {
    uncachedInputTokens: raw.uncachedInputTokens as number,
    cachedInputTokens: raw.cachedInputTokens as number,
    outputTokens: raw.outputTokens as number,
    effectiveCost: raw.effectiveCost as number,
    steps: raw.steps as number,
    toolCalls: raw.toolCalls as number,
    wallMs: raw.wallMs as number,
    telemetryValid: raw.telemetryValid,
  };
}

const INVALID_METRICS: BenchTaskMetrics = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  effectiveCost: 0,
  steps: 0,
  toolCalls: 0,
  wallMs: 0,
  telemetryValid: false,
};

// 有 Proxy 时 token 与成本只认 Proxy 的权威遥测；步数与工具调用来自执行器自报。
// 任何一方遥测无效、或执行器没给出可读指标，都 fail-closed 标为无效。
function freezeMetrics(
  reported: BenchTaskMetrics | undefined,
  proxy: ProxyTelemetry | undefined,
  wallMs: number,
): BenchTaskMetrics {
  const base = reported ?? INVALID_METRICS;
  if (!proxy) return { ...base, wallMs, telemetryValid: base.telemetryValid };
  return {
    uncachedInputTokens: proxy.uncachedInputTokens,
    cachedInputTokens: proxy.cachedInputTokens,
    outputTokens: proxy.outputTokens,
    effectiveCost: proxy.effectiveCost,
    steps: base.steps,
    toolCalls: base.toolCalls,
    wallMs,
    telemetryValid: proxy.telemetryValid && base.telemetryValid,
  };
}

interface TaskOutcome {
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly passed: boolean | null;
  readonly metrics: BenchTaskMetrics | null;
  readonly summary: string;
  readonly mountedPaths: readonly string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runRecordId(candidateId: string, suite: BenchSuite, taskId: string, version: string,
  tier: ComputeTier, runIndex: number): string {
  const key = [candidateId, suite, taskId, version, tier, String(runIndex)].join('\u0000');
  return `bench-${sha256Hex(key).slice(0, 40)}`;
}

function resultOf(task: BenchTaskSpec, outcome: TaskOutcome, reused: boolean): TaskRunResult {
  const telemetryValid = outcome.metrics?.telemetryValid === true;
  return {
    taskId: task.id,
    suite: task.suite,
    status: outcome.status,
    passed: outcome.passed,
    reused,
    metrics: outcome.metrics,
    telemetryValid,
    failClosed: !telemetryValid,
    summary: outcome.summary,
    mountedPaths: outcome.mountedPaths,
  };
}

/**
 * 运行一个套件。已持久化为 completed 的题目直接复用；其余按资源车道排队执行。
 * signal 触发后不再派发新题，在途题目收到同一信号并在 abortGraceMs 内收尾，
 * 随后立即返回已有进度。
 */
export async function runBenchSuite(input: RunBenchSuiteInput): Promise<SuiteRunResult> {
  if (!BENCH_SUITES.includes(input.suite)) throw new Error('评测套件非法。');
  if (!COMPUTE_TIERS.includes(input.computeTier)) throw new Error('计算档位只能是 1.0x 或 1.5x。');
  if (![1, 2, 3, 4].includes(input.runIndex)) throw new Error('运行序号只能是 1 到 4。');
  if (input.scopeLayer !== 'general' && input.scopeLayer !== 'repo-aap') {
    throw new Error('作用域层必须是 general 或 repo-aap。');
  }
  const gate = createConcurrencyGate(input.concurrency);
  const store = input.store;
  const experimentId = input.experimentId ?? '';
  const candidateId = input.candidateId ?? '';
  if (store && (experimentId.trim() === '' || candidateId.trim() === '')) {
    throw new Error('提供 store 时必须同时提供 experimentId 与 candidateId。');
  }

  // 每次都重新校验题库，并要求调用方持有的清单与磁盘一致，防止中途被换题。
  const verified = await verifyBenchManifest(input.benchRoot);
  if (canonicalJson(verified.manifest) !== canonicalJson(input.manifest)) {
    throw new Error('调用方清单与题库实际清单不一致，拒绝评测。');
  }
  const version = verified.manifest.version;
  const specs: BenchTaskSpec[] = [];
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (seen.has(task.id)) throw new Error(`题目重复：${task.id}`);
    seen.add(task.id);
    const official = verified.manifest.tasks.find(item => item.id === task.id);
    if (!official) throw new Error(`题目不在清单内：${task.id}`);
    if (canonicalJson(official) !== canonicalJson(task)) throw new Error(`题目 ${task.id} 与清单登记不一致。`);
    if (official.suite !== input.suite) throw new Error(`题目 ${task.id} 不属于套件 ${input.suite}。`);
    specs.push(official);
  }

  const results = new Map<string, TaskRunResult>();
  if (store) {
    for (const row of await store.listBenchRuns(candidateId, input.suite)) {
      if (row.suite !== input.suite || row.benchVersion !== version || row.computeTier !== input.computeTier ||
          row.runIndex !== input.runIndex || row.status !== 'completed' || typeof row.passed !== 'boolean') {
        continue;
      }
      const task = specs.find(item => item.id === row.taskId);
      if (!task) continue;
      const persisted = row.metrics ?? {};
      results.set(task.id, resultOf(task, {
        status: 'completed',
        passed: row.passed,
        metrics: readBenchMetrics(persisted) ?? null,
        summary: typeof persisted.summary === 'string' ? persisted.summary : '',
        mountedPaths: [],
      }, true));
    }
  }

  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener('abort', forwardAbort, { once: true });
  const signal = controller.signal;
  let fatal: { error: unknown } | undefined;

  const persist = async (task: BenchTaskSpec, outcome: TaskOutcome): Promise<void> => {
    if (!store) return;
    const status: BenchRunStatus = outcome.status;
    const metrics = outcome.metrics
      ? { ...outcome.metrics, failClosed: !outcome.metrics.telemetryValid, summary: outcome.summary }
      : { failClosed: true, summary: outcome.summary };
    await store.upsertBenchRun({
      id: runRecordId(candidateId, input.suite, task.id, version, input.computeTier, input.runIndex),
      experimentId,
      candidateId,
      suite: input.suite,
      taskId: task.id,
      benchVersion: version,
      computeTier: input.computeTier,
      runIndex: input.runIndex,
      status,
      ...(outcome.passed !== null ? { passed: outcome.passed } : {}),
      metrics,
    });
  };

  const runOne = async (task: BenchTaskSpec): Promise<void> => {
    let sandbox: Awaited<ReturnType<typeof prepareTaskSandbox>> | undefined;
    let proxy: ProxySessionHandle | undefined;
    try {
      let outcome: TaskOutcome;
      let mountedPaths: readonly string[] = [];
      try {
        sandbox = await prepareTaskSandbox({
          benchRoot: input.benchRoot,
          task,
          harnessRoot: input.harnessRoot,
          scopeLayer: input.scopeLayer,
        });
        mountedPaths = sandbox.mountedPaths;
        const baseEnv = input.baseEnv ?? process.env;
        let env: Record<string, string>;
        if (input.proxyFactory) {
          proxy = await input.proxyFactory(task);
          env = sanitizedSandboxEnv(baseEnv, proxy);
        } else {
          env = safeSystemEnv(baseEnv);
        }

        let reported: BenchTaskMetrics | undefined;
        let failure: string | undefined;
        const started = Date.now();
        try {
          const output = await input.executeTask({
            task,
            sandboxDir: sandbox.sandboxDir,
            computeTier: input.computeTier,
            env,
            signal,
          });
          reported = readBenchMetrics(output?.metrics);
        } catch (error) {
          failure = messageOf(error);
        }
        const wallMs = Date.now() - started;

        // 立即关闭 Proxy 冻结权威遥测，之后的打分阶段不再有任何模型出口。
        let frozen: ProxyTelemetry | undefined;
        if (proxy) {
          try {
            await proxy.close();
          } catch {
            // 关闭失败也要读遥测；吊销标记已先于关闭设置。
          }
          frozen = proxy.telemetry();
        }
        const metrics = freezeMetrics(reported, frozen, wallMs);

        if (signal.aborted) {
          outcome = { status: 'cancelled', passed: null, metrics, summary: '收到中止信号，本题未完成。', mountedPaths };
        } else if (failure !== undefined) {
          outcome = { status: 'failed', passed: false, metrics, summary: `Task-Agent 执行失败：${failure}`, mountedPaths };
        } else {
          const verdict = await evaluateTaskIsolated({
            benchRoot: input.benchRoot,
            task,
            sandboxDir: sandbox.sandboxDir,
          });
          const summary = metrics.telemetryValid ? verdict.summary : `${verdict.summary}（遥测无效，fail-closed）`;
          outcome = { status: 'completed', passed: verdict.passed, metrics, summary, mountedPaths };
        }
      } catch (error) {
        outcome = {
          status: 'failed',
          passed: false,
          metrics: null,
          summary: `评测基础设施失败：${messageOf(error)}`,
          mountedPaths,
        };
      }
      await persist(task, outcome);
      results.set(task.id, resultOf(task, outcome, false));
    } finally {
      if (proxy) await proxy.close().catch(() => undefined);
      if (sandbox) await sandbox.cleanup().catch(() => undefined);
    }
  };

  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let startGrace: (() => void) | undefined;
  try {
    const jobs = specs.filter(task => !results.has(task.id)).map(task =>
      gate.run(task.resource, async () => {
        if (signal.aborted) return; // 中止后不再派发新题
        try {
          await runOne(task);
        } catch (error) {
          // 落盘失败这类硬错误无法继续保证续跑语义：停止派发并在收尾后抛出。
          fatal ??= { error };
          controller.abort();
        }
      }));
    const settled = Promise.all(jobs);
    if (input.signal) {
      const graceMs = input.abortGraceMs ?? 5000;
      const grace = new Promise<void>(resolveGrace => {
        startGrace = () => {
          graceTimer = setTimeout(resolveGrace, graceMs);
        };
        if (input.signal!.aborted) startGrace();
        else input.signal!.addEventListener('abort', startGrace, { once: true });
      });
      await Promise.race([settled, grace]);
    } else {
      await settled;
    }
  } finally {
    clearTimeout(graceTimer);
    if (startGrace) input.signal?.removeEventListener('abort', startGrace);
    input.signal?.removeEventListener('abort', forwardAbort);
  }
  if (fatal) throw (fatal as { error: unknown }).error;

  const ordered = specs.flatMap(task => {
    const result = results.get(task.id);
    return result ? [result] : [];
  });
  const completedCount = ordered.filter(result => result.status === 'completed').length;
  return {
    suite: input.suite,
    benchVersion: version,
    computeTier: input.computeTier,
    runIndex: input.runIndex,
    results: ordered,
    completedCount,
    aborted: input.signal?.aborted === true && completedCount < specs.length,
    telemetryAllValid: ordered.length > 0 && ordered.every(result => result.telemetryValid),
  };
}
