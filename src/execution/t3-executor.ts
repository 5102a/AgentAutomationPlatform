import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { sanitizedSandboxEnv, type ProxySessionHandle, type ProxyTelemetry } from './llm-proxy.ts';
import { assertRoleHarness, type RoleModelPolicy, type RsiRole } from './tcb-policy.ts';

// The only model the RSI executors may use, in the bare form shared by the
// cross-executor contract, T3 and real CLI output. Anything else must fail
// loudly; there is no model or provider fallback.
export const DEEPSEEK_MODEL = 'deepseek-v4.1-flash';

// Pi/OMP only accept provider-qualified model ids, so their argv carries this
// exact form. The contract, T3 and Claude/Codex keep the bare model.
const QUALIFIED_DEEPSEEK_MODEL = `opendesign-go/${DEEPSEEK_MODEL}`;

// Fixed local harness allowlist. No other harness and no model fallback.
export const SUPPORTED_HARNESSES = ['claude-code', 'codex', 'pi', 'omp'] as const;
export type HarnessId = typeof SUPPORTED_HARNESSES[number];

// Registered reasoning tiers for the T3 adapter. 'high' stays the default so the
// historical contract and every existing receipt keep their meaning; the wider
// set exists so a caller with an explicit intent (e.g. bootstrapping on 'medium')
// can ask for a tier by name. Anything outside the set is rejected, never clamped.
export const T3_EFFORT_TIERS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type T3EffortTier = typeof T3_EFFORT_TIERS[number];
export const DEFAULT_T3_EFFORT: T3EffortTier = 'high';

function resolveT3Effort(effort: string | undefined): T3EffortTier {
  if (effort === undefined) return DEFAULT_T3_EFFORT;
  if (!(T3_EFFORT_TIERS as readonly string[]).includes(effort)) {
    throw new Error(`T3 思考强度只允许 ${T3_EFFORT_TIERS.join(' / ')}，实际为 ${effort}。`);
  }
  return effort as T3EffortTier;
}

export interface HarnessSpec {
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort?: string;
  // Role-level model policy targets; absent means the legacy single-model contract.
  readonly role?: RsiRole;
}

export function assertHarness(spec: HarnessSpec): void {
  if (!SUPPORTED_HARNESSES.includes(spec.harness)) {
    throw new Error('不支持的本地执行 harness。');
  }
  if (spec.model !== DEEPSEEK_MODEL) {
    throw new Error(`执行 harness 必须显式使用 ${DEEPSEEK_MODEL}，禁止模型回退。`);
  }
}

// Normal, fixed invocation per harness. The prompt stays one argv element and is
// never interpreted as a command. Claude/Codex keep their configured profile and
// pin the bare contract model. Pi/OMP require the provider-qualified form in argv,
// even though the contract stays bare. OMP is run non-interactively, so --print is
// mandatory.
export function harnessCommand(spec: HarnessSpec, prompt: string): string[] {
  assertHarness(spec);
  return commandFor(spec, prompt);
}

// The fixed argv shape without the single-model assertion. Role-bound executors
// validate the policy first, then reuse the same argv contract.
function commandFor(spec: HarnessSpec, prompt: string): string[] {
  const qualified = spec.model === DEEPSEEK_MODEL ? QUALIFIED_DEEPSEEK_MODEL : spec.model;
  switch (spec.harness) {
    case 'claude-code':
      return ['claude', '--model', spec.model, '--print', '--permission-mode', 'acceptEdits', prompt];
    case 'codex':
      return ['codex', 'exec', '--model', spec.model, prompt];
    case 'pi':
      return ['pi', '--model', qualified, '--print', prompt];
    case 'omp':
      return ['omp', '--model', qualified, '--print', prompt];
    default:
      throw new Error('不支持的本地执行 harness。');
  }
}

// Injected restricted argv runner. It receives a full argv (program included),
// never a shell string. Test doubles implement this interface.
export interface RunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
}

export type RunCommand = (argv: readonly string[], options: RunOptions) => Promise<string>;

export type ExecutionState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

const telemetry: Readonly<Record<string, ExecutionState>> = {
  queued: 'queued',
  pending: 'queued',
  starting: 'running',
  waiting: 'running',
  running: 'running',
  // Herdr agent_status values. A live agent is running, never completed; only an
  // explicit done may be promoted to completed. Unknown stays unknown.
  idle: 'running',
  working: 'running',
  blocked: 'running',
  done: 'completed',
  completed: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
};

// Unknown telemetry is reported as unknown; it is never guessed into success.
export function telemetryState(raw: string): ExecutionState {
  return telemetry[raw.trim().toLowerCase()] ?? 'unknown';
}

export interface WorkOrder {
  readonly id: string;
  readonly stage: string;
  readonly title: string;
  readonly label: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly continuation?: { readonly sessionId: string; readonly title: string };
}

export interface ExecutionIdentity {
  readonly workOrderId: string;
  readonly stage: string;
  readonly title: string;
  readonly label: string;
  readonly sessionId: string;
  readonly model: string;
  readonly provider: string;
  readonly projectId?: string;
  readonly runId?: string;
}

export interface StartReceipt {
  readonly status: 'started' | 'reused' | 'unknown';
  readonly reason?: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly identity?: ExecutionIdentity;
}

export interface InspectReceipt {
  readonly status: ExecutionState;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly rawStatus?: string;
  readonly link?: string;
  readonly identity?: ExecutionIdentity;
  readonly telemetry?: ExecutionTelemetry;
}

// Authoritative accounting for one headless run. It is a projection of the TCB
// proxy's telemetry, never a guess from the harness's own output.
export interface ExecutionTelemetry {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly effectiveCost: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly wallMs: number;
  readonly telemetryValid: boolean;
}

export type CancelReceipt =
  | { readonly status: 'cancelled'; readonly sessionId: string }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'unknown'; readonly reason: string; readonly sessionId?: string };

export interface AgentExecutor {
  readonly id: string;
  start(order: WorkOrder, spec: HarnessSpec): Promise<StartReceipt>;
  inspect(order: WorkOrder): Promise<InspectReceipt>;
  cancel(order: WorkOrder): Promise<CancelReceipt>;
}

export function matchesWorkOrder(identity: ExecutionIdentity | undefined, order: WorkOrder): boolean {
  return identity !== undefined &&
    identity.workOrderId === order.id &&
    identity.stage === order.stage &&
    identity.label === order.label;
}

// Reconcile an external receipt against the session id persisted by the Runner.
// A different live session is not silently accepted for the same work order.
export async function reconcileSession(
  executor: AgentExecutor,
  order: WorkOrder,
): Promise<InspectReceipt> {
  const receipt = await executor.inspect(order);
  if (order.sessionId && receipt.sessionId && receipt.sessionId !== order.sessionId) {
    return {
      status: 'unknown',
      reason: '外部会话与持久记录不一致，保留现场以供核对。',
      sessionId: receipt.sessionId,
    };
  }
  return receipt;
}

export interface HeadlessConfig {
  readonly run: RunCommand;
  readonly harness: HarnessId;
  readonly model?: string;
  // Role-level policy. When present, the role binding is authoritative and the
  // legacy single-model assertHarness path is not used.
  readonly policy?: RoleModelPolicy;
  readonly role?: RsiRole;
  // Provider of the external harness, used only for the role binding check.
  readonly provider?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
  // Absolute marker path owned by the caller. Writing it releases the Win32
  // process tree through scripts/windows.pyw; the executor never guesses.
  readonly cancelMarkerPath?: (order: WorkOrder) => string;
  // Starts the TCB local LLM proxy for one work order. The sandbox receives only
  // the loopback URL and the one-shot session token.
  readonly proxyFactory?: (order: WorkOrder) => Promise<ProxySessionHandle>;
}

// The harness output does not expose a turn or tool-call count, so those fields
// are derived only from authoritative proxy traffic.
function executionTelemetry(
  proxied: ProxyTelemetry | undefined,
  steps: number,
): ExecutionTelemetry {
  if (!proxied) {
    // Without the TCB proxy there is no authoritative usage or cost evidence.
    return {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      effectiveCost: 0,
      steps,
      toolCalls: 0,
      wallMs: 0,
      telemetryValid: false,
    };
  }
  return {
    uncachedInputTokens: proxied.uncachedInputTokens,
    cachedInputTokens: proxied.cachedInputTokens,
    outputTokens: proxied.outputTokens,
    effectiveCost: proxied.effectiveCost,
    steps,
    toolCalls: 0,
    wallMs: proxied.wallMs,
    telemetryValid: proxied.telemetryValid,
  };
}

/**
 * Headless executor for one role. It keeps the fixed argv contract, validates the
 * role binding before anything runs, routes every model call through the TCB
 * proxy and reports the proxy's authoritative telemetry. Cancellation is a marker
 * file, which lets the Windows tree runner end the whole process tree.
 */
export function createHeadlessExecutor(config: HeadlessConfig): AgentExecutor {
  const model = config.model ?? DEEPSEEK_MODEL;
  if (!SUPPORTED_HARNESSES.includes(config.harness)) {
    throw new Error('不支持的本地执行 harness。');
  }
  if (config.policy) {
    if (!config.role) throw new Error('角色模型策略必须同时指明执行角色。');
    if (!config.policy.roles[config.role]) {
      throw new Error(`角色 ${config.role} 未绑定模型策略，拒绝执行。`);
    }
  } else {
    assertHarness({ harness: config.harness, model });
  }
  const sessionId = (order: WorkOrder) => `headless-${order.id}`;
  const runs = new Map<string, ExecutionTelemetry>();
  const proxies = new Map<string, ProxySessionHandle>();

  return {
    id: 'headless',

    async start(order, spec): Promise<StartReceipt> {
      const role = spec.role ?? config.role;
      if (config.policy) {
        if (!role) throw new Error('角色模型策略必须同时指明执行角色。');
        assertRoleHarness(role, spec, config.policy, config.provider);
      } else {
        assertHarness(spec);
      }
      if (spec.harness !== config.harness) throw new Error('无头执行 harness 与配置不符。');

      const proxy = config.proxyFactory ? await config.proxyFactory(order) : undefined;
      if (proxy) proxies.set(order.id, proxy);
      const env = proxy
        ? sanitizedSandboxEnv(config.env ?? {}, proxy)
        : config.env;
      let proxied: ProxyTelemetry | undefined;
      let steps = 0;
      try {
        await config.run(commandFor(spec, order.prompt), {
          cwd: order.cwd,
          ...(env ? { env } : {}),
          timeout: config.timeout ?? 30000,
        });
        proxied = proxy?.telemetry();
        // One upstream request is one observed model turn; nothing else is claimed.
        steps = proxied?.requests ?? 0;
      } finally {
        if (proxy) {
          await proxy.close().catch(() => undefined);
          proxies.delete(order.id);
        }
      }
      runs.set(order.id, executionTelemetry(proxied, steps));
      return {
        status: 'started',
        sessionId: sessionId(order),
        identity: {
          workOrderId: order.id,
          stage: order.stage,
          title: order.title,
          label: order.label,
          sessionId: sessionId(order),
          model: spec.model,
          provider: config.provider ?? config.harness,
        },
      };
    },

    async inspect(order) {
      const telemetry = runs.get(order.id);
      return {
        status: 'unknown',
        reason: '无头 harness 为一次性 argv 执行，没有可观测会话状态。',
        ...(telemetry ? { telemetry } : {}),
      };
    },

    async cancel(order): Promise<CancelReceipt> {
      const path = config.cancelMarkerPath?.(order);
      if (!path) {
        return { status: 'unsupported', reason: '无头执行未配置取消标记，没有取消入口。' };
      }
      if (!isAbsolute(path)) {
        return { status: 'unknown', reason: '取消标记必须是绝对路径，取消未执行。' };
      }
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, 'cancel\n', 'utf8');
      } catch {
        return { status: 'unknown', reason: '写入取消标记失败，取消结果未知。' };
      }
      // The proxy token dies with the run, so a cancelled order cannot keep billing.
      proxies.get(order.id)?.revoke();
      proxies.delete(order.id);
      return { status: 'cancelled', sessionId: sessionId(order) };
    },
  };
}

export interface LocalConfig {
  readonly run: RunCommand;
  readonly harness: HarnessId;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
}

// Restricted argv execution for the four local harnesses. The runtime injects the
// transport, so no shell string is ever built and the prompt stays one argv element.
// Local execution has no observable session, so inspect reports unknown instead of
// manufacturing success from an empty run.
export function createLocalExecutor(config: LocalConfig): AgentExecutor {
  const model = config.model ?? DEEPSEEK_MODEL;
  assertHarness({ harness: config.harness, model });
  const sessionId = `local-${config.harness}`;
  return {
    id: sessionId,
    async start(order, spec) {
      assertHarness(spec);
      if (spec.harness !== config.harness) throw new Error('本地执行 harness 与配置不符。');
      await config.run(harnessCommand({ harness: spec.harness, model }, order.prompt), {
        cwd: order.cwd,
        ...(config.env ? { env: config.env } : {}),
        timeout: config.timeout ?? 30000,
      });
      return {
        status: 'started',
        sessionId,
        identity: {
          workOrderId: order.id,
          stage: order.stage,
          title: order.title,
          label: order.label,
          sessionId,
          model,
          provider: config.harness,
        },
      };
    },
    async inspect() {
      return { status: 'unknown', reason: '本地 harness 为一次性 argv 执行，没有可观测会话状态。' };
    },
    async cancel() {
      return { status: 'unsupported', reason: '本地 harness 为一次性 argv 执行，没有取消入口。' };
    },
  };
}

interface T3Thread {
  threadId: string;
  title: string;
  status: string;
  model: string;
  providerInstanceId: string;
  link?: string;
}

export interface T3Config {
  readonly run: RunCommand;
  readonly executable: string;
  readonly cli: string;
  readonly provider: string;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
  // Persist the project id before a session is created, so a restart never
  // manufactures a second project for the same work order.
  readonly onProject?: (order: WorkOrder, projectId: string) => Promise<void>;
  readonly canContinue?: (order: WorkOrder) => Promise<boolean>;
}

const projectPattern = /(?:Added|Existing) project ([0-9a-f-]{36})/i;
const uuidPattern = /\b([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i;

// Thin adapter over the existing T3 Code CLI surface. The RSI Runner keeps the
// stage gate, isolated Git worktree and persistent DB state machine; this adapter
// only normalises project registration, thread start/list and honest cancel.
export function createT3Executor(config: T3Config): AgentExecutor {
  if (config.model !== undefined && config.model !== DEEPSEEK_MODEL) {
    throw new Error(`T3 执行器只允许 ${DEEPSEEK_MODEL}，禁止模型回退。`);
  }
  const model = DEEPSEEK_MODEL;
  const base = [config.executable, config.cli];
  const call = (args: readonly string[], cwd: string) => config.run([...base, ...args], {
    cwd,
    ...(config.env ? { env: config.env } : {}),
    timeout: config.timeout ?? 30000,
  });

  const identity = (order: WorkOrder, threadId: string, projectId?: string): ExecutionIdentity => ({
    workOrderId: order.id,
    stage: order.stage,
    title: order.title,
    label: order.label,
    sessionId: threadId,
    model,
    provider: config.provider,
    ...(projectId ? { projectId } : {}),
  });

  // Identity of an observed thread carries the thread's real model/provider, so the
  // Runner's gate can reject a mismatching external receipt instead of trusting config.
  const observed = (order: WorkOrder, thread: T3Thread, projectId?: string): ExecutionIdentity => ({
    ...identity(order, thread.threadId, projectId),
    title: thread.title,
    model: thread.model,
    provider: thread.providerInstanceId,
  });

  const threads = async (projectId: string, cwd: string) =>
    JSON.parse(await call(['thread', 'list', '--json', '--project', projectId], cwd)) as T3Thread[];

  async function continuationView(order: WorkOrder) {
    const source = order.continuation!;
    const unknown: InspectReceipt = { status: 'unknown', sessionId: source.sessionId,
      reason: '未能确认此工单的同会话运行，保留现场对账。' };
    if (!order.projectId || (order.sessionId && order.sessionId !== source.sessionId)) return { receipt: unknown };
    const { thread, messages } = JSON.parse(await call([
      'thread', 'show', '--json', '--messages', '20', source.sessionId,
    ], order.cwd)) as {
      thread?: T3Thread & { projectId?: string; latestRunId?: string };
      messages?: { role: string; runId: string; text: string }[];
    };
    if (!thread || thread.threadId !== source.sessionId || thread.projectId !== order.projectId ||
        thread.title !== source.title || thread.model !== model || thread.providerInstanceId !== config.provider ||
        !Array.isArray(messages)) return { receipt: unknown };
    const marker = `AAP work order: ${order.id}\n`;
    const sent = messages.filter(message => message.role === 'user' && message.text.startsWith(marker));
    const runId = thread.latestRunId;
    if (sent.length === 1 && runId && sent[0].runId === runId) return {
      receipt: {
        status: telemetryState(thread.status), sessionId: source.sessionId, rawStatus: thread.status,
        identity: { ...identity(order, source.sessionId, order.projectId), runId },
      } satisfies InspectReceipt,
    };
    return { receipt: unknown, canSend: sent.length === 0 && telemetryState(thread.status) === 'completed', marker };
  }

  return {
    id: 't3',
    async start(order, spec) {
      assertHarness(spec);
      if (spec.harness !== 'claude-code') throw new Error('T3 适配器只承载 Claude Code harness。');
      // Resolve once, before any side effect: an unregistered tier must fail here
      // rather than after a project has been registered or a session started.
      const effort = resolveT3Effort(spec.effort);
      if (order.continuation) {
        const { receipt, canSend, marker } = await continuationView(order);
        const bound = { projectId: order.projectId, sessionId: order.continuation.sessionId };
        if (receipt.identity && receipt.status !== 'unknown') return { ...bound, status: 'reused', identity: receipt.identity };
        if (!canSend || !await config.canContinue?.(order)) {
          return { ...bound, status: 'unknown', reason: '无法核对原 High 会话与隔离工作树，续派暂停。' };
        }
        await call(['thread', 'send', '--json', bound.sessionId, marker + order.prompt], order.cwd);
        return { ...bound, status: 'started' };
      }
      let projectId = order.projectId;
      if (!projectId) {
        const registered = await call(['project', 'add', '--title', order.title, order.cwd], order.cwd);
        projectId = projectPattern.exec(registered)?.[1] ?? uuidPattern.exec(registered)?.[1];
        if (!projectId) return { status: 'unknown', reason: '没有收到 T3 项目标识' };
        await config.onProject?.(order, projectId);
      }
      if (order.sessionId) {
        // Restart adoption: inspect the recorded session, never dispatch a second one.
        const list = await threads(projectId, order.cwd);
        const matches = list.filter(thread => thread.threadId === order.sessionId);
        if (matches.length !== 1) {
          return {
            status: 'unknown',
            projectId,
            sessionId: order.sessionId,
            reason: '未能唯一确认原 T3 会话，保留现场不重派。',
          };
        }
        const thread = matches[0];
        // Adoption still has to prove it is the same work order on the exact model.
        if (thread.title !== order.title || thread.model !== model || thread.providerInstanceId !== config.provider) {
          return {
            status: 'unknown',
            projectId,
            sessionId: thread.threadId,
            reason: '原 T3 会话的标题、模型或执行入口与工作单不符。',
          };
        }
        return {
          status: 'reused',
          projectId,
          sessionId: thread.threadId,
          identity: observed(order, thread, projectId),
        };
      }
      const launch = JSON.parse(await call([
        'thread', 'start', '--json', '--title', order.title,
        '--provider', config.provider, '--model', model,
        '--option', `effort=${effort}`, projectId, order.prompt,
      ], order.cwd)) as { threadId?: unknown };
      if (typeof launch.threadId !== 'string') throw new Error('未收到 T3 会话标识');
      return {
        status: 'started',
        projectId,
        sessionId: launch.threadId,
        identity: identity(order, launch.threadId, projectId),
      };
    },
    async inspect(order) {
      if (order.continuation) return (await continuationView(order)).receipt;
      if (!order.projectId) {
        return { status: 'unknown', reason: '缺少 T3 项目标识，无法对账原会话。' };
      }
      const list = await threads(order.projectId, order.cwd);
      const matches = list.filter(thread => order.sessionId
        ? thread.threadId === order.sessionId
        : thread.title === order.title);
      if (matches.length !== 1) {
        return { status: 'unknown', reason: '未能唯一确认派单回执，保留现场以供核对。' };
      }
      const thread = matches[0];
      return {
        status: telemetryState(thread.status),
        sessionId: thread.threadId,
        rawStatus: thread.status,
        ...(thread.link ? { link: thread.link } : {}),
        identity: observed(order, thread, order.projectId),
      };
    },
    async cancel(order) {
      if (!order.sessionId) {
        return { status: 'unsupported', reason: 'T3 会话缺少标识，无法执行取消。' };
      }
      // T3 Code exposes no public cancel entry. Do not report a cancellation that
      // did not happen; the Runner must keep reconciling the old session.
      return { status: 'unsupported', reason: 'T3 Code 没有公开取消入口，保留原会话对账。' };
    },
  };
}


const SAFE_ENV_NAMES = new Set([
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'SYSTEMDRIVE', 'WINDIR', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]);

export function safeSystemEnv(
  base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SAFE_ENV_NAMES.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}
