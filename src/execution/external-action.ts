import { createHash } from 'node:crypto';
import type {
  LedgerOperation,
  LedgerReceipt,
  LedgerRequest,
} from '../postgres/ledger.ts';

export type ExternalActionDomain = 'acp' | 'webhook' | 'generic';

export type ExternalActionMode = 'dry-run' | 'live';

export interface ExternalActionRequest {
  key: string;
  externalRequestId: string;
  authorizationId: string;
  subject: string;
  taskId: string;
  domain: ExternalActionDomain;
  action: string;
  scope: string;
  budgetAccount: string;
  amountMinor: number;
  approvalId?: string;
  payload: Record<string, unknown>;
}

export interface ExternalDispatchResult {
  status: 'succeeded' | 'failed' | 'unknown';
  receiptId?: string;
  settledMinor?: number;
  reason?: string;
  raw?: Record<string, unknown>;
}

export interface ExternalInspectResult {
  status: 'succeeded' | 'failed' | 'pending' | 'unknown';
  receiptId?: string;
  settledMinor?: number;
  reason?: string;
}

export interface ExternalActionAdapter {
  readonly id: string;
  readonly domain: ExternalActionDomain;
  readonly mode: ExternalActionMode;
  validate(request: ExternalActionRequest): void;
  dispatch(request: ExternalActionRequest): Promise<ExternalDispatchResult>;
  inspect(externalRequestId: string, request: ExternalActionRequest): Promise<ExternalInspectResult>;
}

export interface ApprovalGate {
  assertApproved(approvalId: string, expectedTaskId: string): Promise<void>;
}

/**
 * Subset of PgLedger required by the guarded external action state machine.
 * Optional release hooks preserve structural compatibility with PgLedger
 * (which exposes releaseUnsent) as well as lightweight ledger doubles.
 */
export interface ExternalLedgerSubset {
  reserve(request: LedgerRequest): Promise<LedgerOperation>;
  dispatch(
    idempotencyKey: string,
    externalRequestId: string,
  ): Promise<{ operation: LedgerOperation; dispatched: boolean }>;
  operation(idempotencyKey: string): Promise<LedgerOperation | null>;
  markUnknown(idempotencyKey: string, reason: string): Promise<LedgerOperation>;
  settle(idempotencyKey: string, receipt: LedgerReceipt): Promise<LedgerOperation>;
  releaseUnsent?(idempotencyKey: string): Promise<LedgerOperation>;
  release?(idempotencyKey: string): Promise<LedgerOperation>;
}

export type ExternalActionOutcomeStatus =
  | 'succeeded'
  | 'failed'
  | 'unknown'
  | 'blocked_unapproved'
  | 'blocked_ledger';

export interface ExternalActionOutcome {
  status: ExternalActionOutcomeStatus;
  operationKey: string;
  externalRequestId: string;
  receiptId?: string;
  mode: ExternalActionMode;
  reason?: string;
  reused: boolean;
}

export interface GuardedExternalExecutorConfig {
  readonly ledger: ExternalLedgerSubset;
  readonly adapter: ExternalActionAdapter;
  readonly approvalGate?: ApprovalGate;
  readonly requireApproval?: boolean;
}

export interface GuardedExternalExecutor {
  execute(request: ExternalActionRequest): Promise<ExternalActionOutcome>;
  reconcile(request: ExternalActionRequest): Promise<ExternalActionOutcome>;
}

export interface AcpAuthorityAdapterOptions {
  readonly mode?: ExternalActionMode;
  readonly allowedActions?: readonly string[];
  readonly authorityEndpoint?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class ExternalActionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalActionValidationError';
  }
}

export const DEFAULT_ACP_ALLOWED_ACTIONS = [
  'acp.confirm-cut',
  'acp.publish-release',
  'acp.settle-payment',
] as const;

const MAX_REASON_LENGTH = 1800;

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ExternalActionValidationError(`${label}必须为非空字符串。`);
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function truncateReason(reason: string): string {
  if (reason.length <= MAX_REASON_LENGTH) return reason;
  return `${reason.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return truncateReason(error.message.trim());
  }
  return fallback;
}

function assertBaseRequestContract(
  request: ExternalActionRequest,
  adapter: ExternalActionAdapter,
): void {
  if (request.domain !== adapter.domain) {
    throw new ExternalActionValidationError(
      `请求域 ${request.domain} 与适配器域 ${adapter.domain} 不匹配。`,
    );
  }
  nonEmptyString(request.key, '幂等键 key');
  nonEmptyString(request.externalRequestId, '外部请求 externalRequestId');
  nonEmptyString(request.authorizationId, '授权 authorizationId');
  nonEmptyString(request.subject, '主体 subject');
  nonEmptyString(request.taskId, '任务 taskId');
  nonEmptyString(request.action, '动作 action');
  nonEmptyString(request.scope, '范围 scope');
  nonEmptyString(request.budgetAccount, '预算账户 budgetAccount');
  if (
    typeof request.amountMinor !== 'number' ||
    !Number.isSafeInteger(request.amountMinor) ||
    request.amountMinor < 1
  ) {
    throw new ExternalActionValidationError('金额 amountMinor 必须为正安全整数。');
  }
  if (!isPlainRecord(request.payload)) {
    throw new ExternalActionValidationError('请求 payload 必须为对象。');
  }
}

function hasDispatchedRecord(operation: LedgerOperation): boolean {
  if (operation.externalRequestId === null) return false;
  return (
    operation.status === 'dispatching' ||
    operation.status === 'unknown' ||
    operation.status === 'succeeded' ||
    operation.status === 'released'
  );
}

function toLedgerRequest(request: ExternalActionRequest): LedgerRequest {
  return {
    key: request.key,
    authorizationId: request.authorizationId,
    subject: request.subject,
    action: request.action,
    scope: request.scope,
    budgetAccount: request.budgetAccount,
    amountMinor: request.amountMinor,
  };
}

/**
 * Create a guarded external side-effect executor enforcing:
 * 1. Adapter contract pre-validation
 * 2. Mandatory human approval gate (default enabled) before touching ledger or adapter
 * 3. Four-step ledger state machine (reserve -> dispatch -> external call -> settle/markUnknown)
 * 4. Read-only idempotent reconciliation without ever re-dispatching a persisted request
 */
export function createGuardedExternalExecutor(
  config: GuardedExternalExecutorConfig,
): GuardedExternalExecutor {
  const { ledger, adapter, approvalGate } = config;
  const requireApproval = config.requireApproval !== false;

  async function safeMarkUnknown(operationKey: string, reason: string): Promise<void> {
    await ledger.markUnknown(operationKey, truncateReason(reason)).catch(() => undefined);
  }

  async function settleResult(
    operationKey: string,
    externalRequestId: string,
    reservedAmountMinor: number,
    outcome: 'succeeded' | 'failed',
    receiptId: string | undefined,
    settledMinor: number | undefined,
    reason: string | undefined,
    reused: boolean,
  ): Promise<ExternalActionOutcome> {
    if (typeof receiptId !== 'string' || receiptId.trim().length === 0) {
      const missingReason = '外部系统未提供有效回执 receiptId，保留账本占用待对账。';
      await safeMarkUnknown(operationKey, missingReason);
      return {
        status: 'unknown',
        operationKey,
        externalRequestId,
        mode: adapter.mode,
        reason: missingReason,
        reused,
      };
    }

    if (outcome === 'failed') {
      if (settledMinor !== undefined && settledMinor !== 0) {
        const billedFailReason = '外部失败回执包含非零扣费金额，禁止释放预留，保留现场待核查。';
        await safeMarkUnknown(operationKey, billedFailReason);
        return {
          status: 'unknown',
          operationKey,
          externalRequestId,
          receiptId,
          mode: adapter.mode,
          reason: billedFailReason,
          reused,
        };
      }
      try {
        await ledger.settle(operationKey, {
          receiptId,
          externalRequestId,
          outcome: 'failed',
          amountMinor: 0,
        });
      } catch (error) {
        const settleError = errorMessage(error, '账本失败释放收敛异常，保留占用待核查。');
        await safeMarkUnknown(operationKey, settleError);
        return {
          status: 'unknown',
          operationKey,
          externalRequestId,
          receiptId,
          mode: adapter.mode,
          reason: settleError,
          reused,
        };
      }
      return {
        status: 'failed',
        operationKey,
        externalRequestId,
        receiptId,
        mode: adapter.mode,
        ...(reason ? { reason } : {}),
        reused,
      };
    }

    const amountMinor = settledMinor ?? reservedAmountMinor;
    if (!isSafeNonNegativeInt(amountMinor) || amountMinor > reservedAmountMinor) {
      const amountReason = '外部结算金额非法或超过预留额度，保留现场待核查。';
      await safeMarkUnknown(operationKey, amountReason);
      return {
        status: 'unknown',
        operationKey,
        externalRequestId,
        receiptId,
        mode: adapter.mode,
        reason: amountReason,
        reused,
      };
    }

    try {
      await ledger.settle(operationKey, {
        receiptId,
        externalRequestId,
        outcome: 'succeeded',
        amountMinor,
      });
    } catch (error) {
      const settleError = errorMessage(error, '账本成功结算收敛异常，保留占用待核查。');
      await safeMarkUnknown(operationKey, settleError);
      return {
        status: 'unknown',
        operationKey,
        externalRequestId,
        receiptId,
        mode: adapter.mode,
        reason: settleError,
        reused,
      };
    }

    return {
      status: 'succeeded',
      operationKey,
      externalRequestId,
      receiptId,
      mode: adapter.mode,
      ...(reason ? { reason } : {}),
      reused,
    };
  }

  async function reconcileOperation(
    request: ExternalActionRequest,
    existing: LedgerOperation,
  ): Promise<ExternalActionOutcome> {
    const boundExternalId = existing.externalRequestId ?? request.externalRequestId;

    if (existing.status === 'succeeded') {
      return {
        status: 'succeeded',
        operationKey: existing.key,
        externalRequestId: boundExternalId,
        ...(existing.receiptId ? { receiptId: existing.receiptId } : {}),
        mode: adapter.mode,
        ...(existing.reason ? { reason: existing.reason } : {}),
        reused: true,
      };
    }

    if (existing.status === 'released') {
      return {
        status: existing.externalRequestId ? 'failed' : 'blocked_ledger',
        operationKey: existing.key,
        externalRequestId: boundExternalId,
        ...(existing.receiptId ? { receiptId: existing.receiptId } : {}),
        mode: adapter.mode,
        ...(existing.reason ? { reason: existing.reason } : {}),
        reused: existing.externalRequestId !== null,
      };
    }

    if (existing.status === 'reserved' || existing.externalRequestId === null) {
      return {
        status: 'unknown',
        operationKey: existing.key,
        externalRequestId: request.externalRequestId,
        mode: adapter.mode,
        reason: '操作仅完成预留尚未派发，不能进入外部只读对账。',
        reused: false,
      };
    }

    let inspected: ExternalInspectResult;
    try {
      inspected = await adapter.inspect(existing.externalRequestId, request);
    } catch (error) {
      const reason = errorMessage(error, '外部只读对账失败，保留账本占用待后续重试。');
      await safeMarkUnknown(existing.key, reason);
      return {
        status: 'unknown',
        operationKey: existing.key,
        externalRequestId: existing.externalRequestId,
        mode: adapter.mode,
        reason,
        reused: true,
      };
    }

    if (inspected.status === 'pending' || inspected.status === 'unknown') {
      const reason = truncateReason(
        inspected.reason ??
          (inspected.status === 'pending'
            ? '外部操作仍在处理中，保留账本占用等待终态回执。'
            : '外部对账返回未知状态，保留账本占用待继续对账。'),
      );
      if (existing.status === 'dispatching') {
        await safeMarkUnknown(existing.key, reason);
      }
      return {
        status: 'unknown',
        operationKey: existing.key,
        externalRequestId: existing.externalRequestId,
        ...(inspected.receiptId ? { receiptId: inspected.receiptId } : {}),
        mode: adapter.mode,
        reason,
        reused: true,
      };
    }

    return settleResult(
      existing.key,
      existing.externalRequestId,
      existing.amountMinor,
      inspected.status,
      inspected.receiptId,
      inspected.settledMinor,
      inspected.reason,
      true,
    );
  }

  async function reconcile(request: ExternalActionRequest): Promise<ExternalActionOutcome> {
    assertBaseRequestContract(request, adapter);
    adapter.validate(request);

    const existing = await ledger.operation(request.key);
    if (!existing) {
      return {
        status: 'blocked_ledger',
        operationKey: request.key,
        externalRequestId: request.externalRequestId,
        mode: adapter.mode,
        reason: '账本中不存在该操作记录，无法对账。',
        reused: false,
      };
    }
    return reconcileOperation(request, existing);
  }

  async function execute(request: ExternalActionRequest): Promise<ExternalActionOutcome> {
    // 1. Contract & parameter pre-validation
    assertBaseRequestContract(request, adapter);
    adapter.validate(request);

    // 2. Hard human approval gate (zero ledger touch & zero external dispatch on rejection)
    if (requireApproval) {
      if (typeof request.approvalId !== 'string' || request.approvalId.trim().length === 0) {
        return {
          status: 'blocked_unapproved',
          operationKey: request.key,
          externalRequestId: request.externalRequestId,
          mode: adapter.mode,
          reason: '缺少人工审批编号（approvalId），拒绝执行外部副作用。',
          reused: false,
        };
      }
      if (!approvalGate) {
        return {
          status: 'blocked_unapproved',
          operationKey: request.key,
          externalRequestId: request.externalRequestId,
          mode: adapter.mode,
          reason: '未配置审批门禁（approvalGate），拒绝执行外部副作用。',
          reused: false,
        };
      }
      try {
        await approvalGate.assertApproved(request.approvalId, request.taskId);
      } catch (error) {
        return {
          status: 'blocked_unapproved',
          operationKey: request.key,
          externalRequestId: request.externalRequestId,
          mode: adapter.mode,
          reason: errorMessage(error, '人工审批校验未通过，拒绝执行外部副作用。'),
          reused: false,
        };
      }
    }

    // 3. Four-step ledger state machine
    // Step A: Reserve budget & verify authorization
    let reservedOperation: LedgerOperation;
    try {
      reservedOperation = await ledger.reserve(toLedgerRequest(request));
    } catch (error) {
      const existing = await ledger.operation(request.key).catch(() => null);
      if (existing && hasDispatchedRecord(existing)) {
        return reconcileOperation(request, existing);
      }
      return {
        status: 'blocked_ledger',
        operationKey: request.key,
        externalRequestId: request.externalRequestId,
        mode: adapter.mode,
        reason: errorMessage(error, '账本预留失败，拒绝派发外部副作用。'),
        reused: false,
      };
    }

    // Step B: Record durable dispatch intent before touching external system
    let dispatchTransition: { operation: LedgerOperation; dispatched: boolean };
    try {
      dispatchTransition = await ledger.dispatch(request.key, request.externalRequestId);
    } catch (error) {
      const existing = await ledger.operation(request.key).catch(() => null);
      if (existing && hasDispatchedRecord(existing)) {
        return reconcileOperation(request, existing);
      }
      return {
        status: 'blocked_ledger',
        operationKey: request.key,
        externalRequestId: request.externalRequestId,
        mode: adapter.mode,
        reason: errorMessage(error, '账本派发登账失败，阻止外部副作用发出。'),
        reused: false,
      };
    }

    // Already persisted as dispatching/unknown/succeeded: never re-dispatch, reconcile only.
    if (!dispatchTransition.dispatched) {
      return reconcileOperation(request, dispatchTransition.operation);
    }

    // Step C: First and only dispatch to external system
    let dispatched: ExternalDispatchResult;
    try {
      dispatched = await adapter.dispatch(request);
    } catch (error) {
      const reason = errorMessage(error, '外部派发发生异常，结果未知，保留现场待对账。');
      await safeMarkUnknown(request.key, reason);
      return {
        status: 'unknown',
        operationKey: request.key,
        externalRequestId: request.externalRequestId,
        mode: adapter.mode,
        reason,
        reused: false,
      };
    }

    if (dispatched.status === 'unknown') {
      const reason = truncateReason(
        dispatched.reason ?? '外部系统返回未知状态，保留现场待对账。',
      );
      await safeMarkUnknown(request.key, reason);
      return {
        status: 'unknown',
        operationKey: request.key,
        externalRequestId: request.externalRequestId,
        ...(dispatched.receiptId ? { receiptId: dispatched.receiptId } : {}),
        mode: adapter.mode,
        reason,
        reused: false,
      };
    }

    // Step D: Authoritative settlement on definitive succeeded/failed receipt
    return settleResult(
      request.key,
      request.externalRequestId,
      dispatchTransition.operation.amountMinor || reservedOperation.amountMinor,
      dispatched.status,
      dispatched.receiptId,
      dispatched.settledMinor,
      dispatched.reason,
      false,
    );
  }

  return {
    execute,
    reconcile,
  };
}

function validateAuthorityEndpoint(endpoint: string | undefined): string {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw new ExternalActionValidationError(
      'ACP live 模式必须显式提供合法的 authorityEndpoint（https:// 或 http://127.0.0.1）。',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new ExternalActionValidationError(
      `ACP authorityEndpoint 不是合法 URL：${endpoint}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new ExternalActionValidationError(
      'ACP authorityEndpoint 禁止内嵌用户名或密码。',
    );
  }
  const isHttps = parsed.protocol === 'https:' && parsed.hostname.length > 0;
  const isLoopbackHttp =
    parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  if (!isHttps && !isLoopbackHttp) {
    throw new ExternalActionValidationError(
      'ACP live 模式仅允许 https:// 或本机回环 http://127.0.0.1 端点。',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

function deterministicDryRunReceipt(
  externalRequestId: string,
  request: ExternalActionRequest,
): string {
  const canonical = JSON.stringify({
    key: request.key,
    externalRequestId,
    action: request.action,
    scope: request.scope,
    amountMinor: request.amountMinor,
    assetId: request.payload.assetId,
    artifactSha256: request.payload.artifactSha256,
  });
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `dryrun:${digest.slice(0, 16)}`;
}

function parseSettledMinor(value: unknown): { valid: boolean; amount?: number } {
  if (value === undefined || value === null) return { valid: true };
  if (isSafeNonNegativeInt(value)) return { valid: true, amount: value };
  return { valid: false };
}

function buildTimeoutSignal(timeoutMs: number | undefined): AbortSignal | undefined {
  if (timeoutMs === undefined) return undefined;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new ExternalActionValidationError('timeoutMs 必须为正数。');
  }
  return AbortSignal.timeout(timeoutMs);
}

/**
 * Controlled adapter for authoritative ACP actions (cut confirmation, release publishing,
 * payment settlement). Defaults to deterministic dry-run sandbox mode with zero network I/O.
 */
export function createAcpAuthorityAdapter(
  options?: AcpAuthorityAdapterOptions,
): ExternalActionAdapter {
  const mode: ExternalActionMode = options?.mode ?? 'dry-run';
  if (mode !== 'dry-run' && mode !== 'live') {
    throw new ExternalActionValidationError(`不支持的外部动作模式：${String(mode)}`);
  }

  const rawActions = options?.allowedActions ?? DEFAULT_ACP_ALLOWED_ACTIONS;
  const allowedActionSet = new Set(
    rawActions.filter((action): action is string => typeof action === 'string' && action.trim().length > 0),
  );
  if (allowedActionSet.size === 0) {
    throw new ExternalActionValidationError('ACP 动作白名单 allowedActions 不能为空。');
  }

  const liveConfig =
    mode === 'live'
      ? (() => {
          const endpoint = validateAuthorityEndpoint(options?.authorityEndpoint);
          const fetchFn = options?.fetchImpl ?? globalThis.fetch;
          if (typeof fetchFn !== 'function') {
            throw new ExternalActionValidationError('ACP live 模式缺少可用的 fetch 实现。');
          }
          return { endpoint, fetchFn };
        })()
      : null;
  const timeoutMs = options?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new ExternalActionValidationError('timeoutMs 必须为正数。');
  }

  function validate(request: ExternalActionRequest): void {
    if (request.domain !== 'acp') {
      throw new ExternalActionValidationError(
        `ACP 适配器仅受理 domain='acp' 的请求，实际收到：${request.domain}`,
      );
    }
    if (!allowedActionSet.has(request.action)) {
      throw new ExternalActionValidationError(
        `动作 ${request.action} 不在受控 ACP 白名单内。`,
      );
    }
    nonEmptyString(request.key, '幂等键 key');
    nonEmptyString(request.externalRequestId, '外部请求 externalRequestId');
    nonEmptyString(request.authorizationId, '授权 authorizationId');
    nonEmptyString(request.subject, '主体 subject');
    nonEmptyString(request.taskId, '任务 taskId');
    nonEmptyString(request.scope, '范围 scope');
    nonEmptyString(request.budgetAccount, '预算账户 budgetAccount');
    if (
      typeof request.amountMinor !== 'number' ||
      !Number.isSafeInteger(request.amountMinor) ||
      request.amountMinor < 1
    ) {
      throw new ExternalActionValidationError('金额 amountMinor 必须为正安全整数。');
    }
    if (!isPlainRecord(request.payload)) {
      throw new ExternalActionValidationError('ACP 请求 payload 必须为对象。');
    }
    nonEmptyString(request.payload.assetId, 'payload.assetId');
    nonEmptyString(request.payload.artifactSha256, 'payload.artifactSha256');
  }

  async function dispatch(request: ExternalActionRequest): Promise<ExternalDispatchResult> {
    validate(request);

    if (!liveConfig) {
      const receiptId = deterministicDryRunReceipt(request.externalRequestId, request);
      return {
        status: 'succeeded',
        receiptId,
        settledMinor: request.amountMinor,
        reason: 'dry-run 沙箱模拟派发完成，未发起真实外部调用。',
        raw: {
          mode: 'dry-run',
          action: request.action,
          assetId: request.payload.assetId,
          artifactSha256: request.payload.artifactSha256,
        },
      };
    }

    const endpoint = `${liveConfig.endpoint}/actions/${encodeURIComponent(request.action)}`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
      'Idempotency-Key': request.externalRequestId,
      'X-Operation-Key': request.key,
    };
    if (request.approvalId) {
      headers['X-Approval-Id'] = request.approvalId;
    }

    let response: Response;
    try {
      const signal = buildTimeoutSignal(timeoutMs);
      response = await liveConfig.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          key: request.key,
          externalRequestId: request.externalRequestId,
          authorizationId: request.authorizationId,
          subject: request.subject,
          taskId: request.taskId,
          domain: request.domain,
          action: request.action,
          scope: request.scope,
          budgetAccount: request.budgetAccount,
          amountMinor: request.amountMinor,
          ...(request.approvalId ? { approvalId: request.approvalId } : {}),
          payload: request.payload,
        }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      return {
        status: 'unknown',
        reason: errorMessage(error, 'ACP 权威接口网络异常或超时，按 unknown 处理。'),
      };
    }

    if (!response.ok) {
      return {
        status: 'unknown',
        reason: `ACP 权威接口返回非 2xx 状态码 ${response.status}，按 unknown 处理。`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return {
        status: 'unknown',
        reason: 'ACP 权威接口返回无法解析的 JSON 响应，按 unknown 处理。',
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        status: 'unknown',
        reason: 'ACP 权威接口响应结构非法，按 unknown 处理。',
      };
    }

    const status = parsed.status;
    const receiptId =
      typeof parsed.receiptId === 'string' && parsed.receiptId.trim().length > 0
        ? parsed.receiptId
        : undefined;
    const reason = typeof parsed.reason === 'string' ? truncateReason(parsed.reason) : undefined;
    const settled = parseSettledMinor(parsed.settledMinor);

    if ((status === 'succeeded' || status === 'failed') && receiptId && settled.valid) {
      return {
        status,
        receiptId,
        ...(settled.amount !== undefined ? { settledMinor: settled.amount } : {}),
        ...(reason ? { reason } : {}),
        raw: parsed,
      };
    }

    return {
      status: 'unknown',
      ...(receiptId ? { receiptId } : {}),
      reason: reason ?? 'ACP 权威接口未返回带有效回执的终态，按 unknown 处理。',
      raw: parsed,
    };
  }

  async function inspect(
    externalRequestId: string,
    request: ExternalActionRequest,
  ): Promise<ExternalInspectResult> {
    validate(request);
    nonEmptyString(externalRequestId, '外部请求 externalRequestId');

    if (!liveConfig) {
      return {
        status: 'succeeded',
        receiptId: deterministicDryRunReceipt(externalRequestId, request),
        settledMinor: request.amountMinor,
        reason: 'dry-run 沙箱模拟对账完成。',
      };
    }

    const endpoint = `${liveConfig.endpoint}/requests/${encodeURIComponent(externalRequestId)}`;
    let response: Response;
    try {
      const signal = buildTimeoutSignal(timeoutMs);
      response = await liveConfig.fetchFn(endpoint, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'Idempotency-Key': externalRequestId,
          'X-Operation-Key': request.key,
        },
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      return {
        status: 'unknown',
        reason: errorMessage(error, 'ACP 对账接口网络异常或超时，按 unknown 处理。'),
      };
    }

    if (!response.ok) {
      return {
        status: 'unknown',
        reason: `ACP 对账接口返回非 2xx 状态码 ${response.status}，按 unknown 处理。`,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return {
        status: 'unknown',
        reason: 'ACP 对账接口返回无法解析的 JSON 响应，按 unknown 处理。',
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        status: 'unknown',
        reason: 'ACP 对账接口响应结构非法，按 unknown 处理。',
      };
    }

    const status = parsed.status;
    const receiptId =
      typeof parsed.receiptId === 'string' && parsed.receiptId.trim().length > 0
        ? parsed.receiptId
        : undefined;
    const reason = typeof parsed.reason === 'string' ? truncateReason(parsed.reason) : undefined;
    const settled = parseSettledMinor(parsed.settledMinor);

    if (status === 'pending') {
      return {
        status: 'pending',
        ...(reason ? { reason } : {}),
      };
    }

    if ((status === 'succeeded' || status === 'failed') && receiptId && settled.valid) {
      return {
        status,
        receiptId,
        ...(settled.amount !== undefined ? { settledMinor: settled.amount } : {}),
        ...(reason ? { reason } : {}),
      };
    }

    return {
      status: 'unknown',
      ...(receiptId ? { receiptId } : {}),
      reason: reason ?? 'ACP 对账接口未返回有效终态，按 unknown 处理。',
    };
  }

  return {
    id: `acp-authority:${mode}`,
    domain: 'acp',
    mode,
    validate,
    dispatch,
    inspect,
  };
}
