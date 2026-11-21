import {
  DEEPSEEK_MODEL, matchesWorkOrder,
  type AgentExecutor, type CancelReceipt, type ExecutionIdentity, type HarnessSpec,
  type InspectReceipt, type StartReceipt, type WorkOrder,
} from './executor.ts';
import type {
  GrantRequest, LedgerOperation, LedgerReceipt, LedgerRequest,
} from '../postgres/ledger.ts';

// The ledger settles from the exact external request that was dispatched. The
// receipt must carry that request id so a stale or foreign receipt cannot be
// applied to another dispatch of the same work order.
export interface SettleRequest extends LedgerReceipt {
  readonly externalRequestId: string;
}

// Subset of PgLedger used by the executor. Keeping it explicit prevents the
// execution path from reaching unrelated ledger or business capabilities.
export interface ExecutionLedger {
  openBudget(account: string, capMinor: number): Promise<unknown>;
  grant(request: GrantRequest): Promise<unknown>;
  reserve(request: LedgerRequest): Promise<LedgerOperation>;
  dispatch(key: string, externalRequestId: string): Promise<{
    operation: LedgerOperation;
    dispatched: boolean;
  }>;
  operation(key: string): Promise<LedgerOperation | null>;
  markUnknown(key: string, reason: string): Promise<LedgerOperation>;
  settle(key: string, receipt: SettleRequest): Promise<LedgerOperation>;
}

export interface LedgerBinding extends LedgerRequest {
  // Deterministic id of the single submission for this work order.
  readonly externalRequestId: string;
}

export interface LedgerExecutorConfig {
  readonly executor: AgentExecutor;
  readonly ledger: ExecutionLedger;
  // Null for historical stages, which keep their original reconciliation path.
  readonly binding: (order: WorkOrder) => Promise<LedgerBinding | null>;
  readonly expectedProvider?: string;
  // The exact model the settled session must prove. Defaults to DEEPSEEK_MODEL.
  readonly expectedModel?: string;
}

function identityAccepted(
  identity: ExecutionIdentity | undefined,
  order: WorkOrder,
  expectedProvider: string | undefined,
  expectedModel: string,
) {
  // A session without provider identity cannot prove the work order, model or
  // entry point, so it is never settled.
  return identity !== undefined &&
    matchesWorkOrder(identity, order) &&
    (!order.continuation || Boolean(identity.runId)) &&
    identity.title === order.title &&
    identity.model === expectedModel &&
    (expectedProvider === undefined || identity.provider === expectedProvider);
}

// An existing session reconciled through inspect can only be reused or held as
// unknown. It never becomes a fresh dispatch, so start never resends a request
// that may already have reached the provider.
function startReceiptFrom(order: WorkOrder, receipt: InspectReceipt): StartReceipt {
  const projectId = receipt.identity?.projectId ?? order.projectId;
  if (receipt.status === 'unknown' || !receipt.sessionId) {
    return {
      status: 'unknown',
      reason: receipt.reason ?? '未能唯一确认派单会话，保留现场。',
      ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(receipt.identity ? { identity: receipt.identity } : {}),
    };
  }
  return {
    status: 'reused',
    sessionId: receipt.sessionId,
    ...(projectId ? { projectId } : {}),
    ...(receipt.identity ? { identity: receipt.identity } : {}),
  };
}

/**
 * Wrap an AgentExecutor with the transactional ledger for stages that require it.
 *
 * One integer execution unit is reserved and dispatched before the provider is
 * called. A persisted or uncertain request is only inspected, never re-sent.
 * Follow-up turns settle by run id because they share the original session id.
 */
export function createLedgerExecutor(config: LedgerExecutorConfig): AgentExecutor {
  const { executor, ledger } = config;
  const expectedModel = config.expectedModel ?? DEEPSEEK_MODEL;

  async function note(binding: LedgerBinding, reason: string) {
    await ledger.markUnknown(binding.key, reason).catch(() => undefined);
  }

  async function settle(binding: LedgerBinding, receiptId: string) {
    return ledger.settle(binding.key, {
      externalRequestId: binding.externalRequestId,
      receiptId,
      outcome: 'succeeded',
      amountMinor: binding.amountMinor,
    });
  }

  // Inspect the one existing external request. This is the only path allowed
  // once a dispatch is durable, unknown, revoked or over budget.
  async function reconcile(order: WorkOrder, binding: LedgerBinding, view?: InspectReceipt): Promise<InspectReceipt> {
    const receipt = view ?? await executor.inspect(order);
    if (receipt.status === 'unknown' || !receipt.sessionId) return receipt;
    if (!identityAccepted(receipt.identity, order, config.expectedProvider, expectedModel)) {
      const reason = '外部会话身份、模型或执行入口与工作单不符';
      await note(binding, reason);
      return { ...receipt, status: 'unknown', reason };
    }
    await settle(binding, receipt.identity?.runId ?? receipt.sessionId);
    return receipt;
  }

  return {
    id: `ledger:${executor.id}`,

    async start(order: WorkOrder, spec: HarnessSpec): Promise<StartReceipt> {
      let binding: LedgerBinding | null;
      try {
        binding = await config.binding(order);
      } catch {
        return { status: 'unknown', reason: '无法绑定工作单账本，保留现场。' };
      }
      if (!binding) return executor.start(order, spec);
      const { externalRequestId, ...request } = binding;

      try {
        await ledger.openBudget(request.budgetAccount, request.amountMinor);
        await ledger.grant({
          authorizationId: request.authorizationId,
          subject: request.subject,
          action: request.action,
          scope: request.scope,
          budgetAccount: request.budgetAccount,
        });
        await ledger.reserve(request);
      } catch {
        // Revocation, an exhausted cap or a conflicting binding must not reach
        // the provider. Reconcile the one existing request instead.
        const existing = await ledger.operation(request.key).catch(() => null);
        if (existing) return startReceiptFrom(order, await reconcile(order, binding));
        return { status: 'unknown', reason: '账本拒绝派单，保留现场。' };
      }

      let dispatched: { operation: LedgerOperation; dispatched: boolean };
      try {
        dispatched = await ledger.dispatch(request.key, externalRequestId);
      } catch {
        const existing = await ledger.operation(request.key).catch(() => null);
        if (existing) return startReceiptFrom(order, await reconcile(order, binding));
        return { status: 'unknown', reason: '派单账本记录失败，保留现场。' };
      }
      // dispatching, unknown or already accepted means the provider may have
      // seen this request: inspect only, never call start again.
      if (!dispatched.dispatched) return startReceiptFrom(order, await reconcile(order, binding));

      let receipt: StartReceipt;
      try {
        receipt = await executor.start(order, spec);
      } catch {
        // The provider may have received the prompt, so never echo the raw
        // exception: it can carry the full prompt or credentials.
        const reason = '派单结果未知，保留现场。';
        await note(binding, reason);
        return { status: 'unknown', reason };
      }
      if (receipt.status === 'unknown' || !receipt.sessionId) {
        await note(binding, receipt.reason ?? '未收到唯一派单会话');
        return receipt;
      }
      // A start receipt may build its identity from configuration (T3 does), so
      // it cannot prove the real model or provider. Inspect the actual session
      // with the real project/session ids before settling.
      const projectId = receipt.projectId ?? order.projectId;
      let observed: InspectReceipt;
      try {
        observed = await executor.inspect({
          ...order,
          ...(projectId ? { projectId } : {}),
          sessionId: receipt.sessionId,
        });
      } catch {
        const reason = '无法核对派单会话，保留现场。';
        await note(binding, reason);
        return {
          ...receipt,
          status: 'unknown',
          reason,
          ...(projectId ? { projectId } : {}),
        };
      }
      if (
        observed.status === 'unknown' ||
        observed.sessionId !== receipt.sessionId ||
        !identityAccepted(observed.identity, order, config.expectedProvider, expectedModel)
      ) {
        const reason = observed.status === 'unknown'
          ? observed.reason ?? '未能唯一确认派单会话，保留现场。'
          : '会话身份、模型或执行入口与工作单不符';
        await note(binding, reason);
        return {
          ...receipt,
          status: 'unknown',
          reason,
          ...(projectId ? { projectId } : {}),
          ...(observed.identity ? { identity: observed.identity } : {}),
        };
      }
      try {
        await settle(binding, observed.identity?.runId ?? receipt.sessionId);
      } catch {
        // The real session exists but the execution unit is not settled. Keep
        // the reservation and let the next inspect converge it.
        const reason = '已确认会话但执行单位结算失败，保留占用待对账。';
        await note(binding, reason);
        return {
          ...receipt,
          status: 'unknown',
          reason,
          ...(projectId ? { projectId } : {}),
          ...(observed.identity ? { identity: observed.identity } : {}),
        };
      }
      return {
        ...receipt,
        ...(projectId ? { projectId } : {}),
        ...(observed.identity ? { identity: observed.identity } : {}),
      };
    },

    async inspect(order: WorkOrder): Promise<InspectReceipt> {
      let binding: LedgerBinding | null;
      try {
        binding = await config.binding(order);
      } catch {
        return { status: 'unknown', reason: '无法绑定工作单账本，保留现场。' };
      }
      if (!binding) return executor.inspect(order);
      const operation = await ledger.operation(binding.key);
      if (!operation) {
        return { status: 'unknown', reason: '账本中没有该工作单的派单记录，保留现场。' };
      }
      if (operation.status === 'reserved') {
        return { status: 'unknown', reason: '派单尚未发出，等待原请求继续。' };
      }
      return reconcile(order, binding);
    },

    cancel(order: WorkOrder): Promise<CancelReceipt> {
      // Cancellation does not create a new execution unit. It only inspects or
      // stops the existing provider session.
      return executor.cancel(order);
    },
  };
}
