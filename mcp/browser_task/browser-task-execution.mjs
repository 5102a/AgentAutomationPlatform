import {
  browserFailure, createBrowserTrace, openBrowserOperation, readOperationStatus, safeTraceUrl,
} from './browser-task-recovery.mjs';
import { guardBrowserTools } from './browser-task-guard.mjs';

export function failedBrowserTask(error, traceId, fields = {}) {
  const structuredContent = { ...fields, traceId, error };
  return { isError: true, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

export async function runBrowserTaskWithinDeadline(root, run, args, signal, budget) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(budget.budgetMs)]);
  const status = {};
  let onAbort;
  const cancelled = new Promise(resolve => {
    onAbort = () => {
      const unknown = status.mayHaveEffect?.() ?? true;
      const canReconcile = Boolean(args.operation?.statusUrl);
      const failure = unknown
        ? browserFailure('RECONCILIATION_REQUIRED', 'reconcile', 'The deadline ended with a possibly dispatched operation. Cleanup is continuing.',
          canReconcile ? 'agent' : 'human', canReconcile
            ? 'Use the same operation ID to reconcile after cleanup releases the operation lock.'
            : 'Inspect the original trace and verify the business record before repeating this operation.', 'unknown')
        : browserFailure('TASK_TIMEOUT_OR_CANCELLED', 'browser', 'The browser task reached its deadline or was cancelled before any write was dispatched.',
          'agent', 'Inspect the trace and retry after the page is reachable.');
      resolve(failedBrowserTask(failure, status.traceId, {
        ...(args.operation && { operationId: args.operation.id }),
        tabCleanup: { status: 'pending' }, budget,
      }));
    };
    if (deadline.aborted) onAbort();
    else deadline.addEventListener('abort', onAbort, { once: true });
  });
  try {
    if (deadline.aborted) return await cancelled;
    return await Promise.race([runCheckedBrowserTask(root, (trace, guard) => run(trace, guard, deadline), args, deadline, status), cancelled]);
  } finally {
    deadline.removeEventListener('abort', onAbort);
  }
}

export async function runCheckedBrowserTask(root, run, args, signal, status = {}) {
  const { operation, startUrl, laneHeaders, laneUrlPrefixes } = args;
  const statusUrl = operation?.statusUrl && URL.parse(operation.statusUrl)?.href;
  const statusHeaders = !laneUrlPrefixes || (statusUrl && laneUrlPrefixes.some(prefix => statusUrl.startsWith(prefix)))
    ? laneHeaders : undefined;
  const fail = error => failedBrowserTask(error, trace?.id, operation && { operationId: operation.id });
  let trace;
  let ledger;
  let guard;
  // 这个标志回答的是"上一条同名操作是否可能已经落地"，而不是
  // "本次调用是否可能写了东西"。它在读到 ledger 之前无从判断，
  // 所以先给 true（保守），到第 107 行按真实状态覆盖。
  //
  // 但"保守"不能无限延伸：如果超时发生在读 ledger 之前（例如打开浏览器
  // 阶段就超了），本次调用一个动作都没派发过，此时把它报成
  // RECONCILIATION_REQUIRED（"可能有写操作到达站点，需人工核对"）
  // 会把调用方引向完全不存在的问题。真实压测里 A14/A20 就这样被误判——
  // 它们只是筛选点击，写请求还被 mock 拦着。
  let unresolvedPrior = true;
  let ledgerRead = false;
  status.mayHaveEffect = () => {
    // 读到 ledger 之前：本次调用若还没创建 guard，就是一个动作都没派发过，
    // 此时宣称"可能有写操作到达站点"会把调用方引向不存在的问题。
    // 只有在读 ledger 之后，unresolvedPrior 才有意义。
    if (!ledgerRead) return Boolean(guard?.dispatched());
    return unresolvedPrior || Boolean(guard?.dispatched());
  };
  try {
    trace = await createBrowserTrace(root);
    status.traceId = trace.id;
    await trace.record('task_started', { url: safeTraceUrl(startUrl), session: args.session ?? 'auto', operationId: operation?.id });
    if (operation) {
      const status = new URL(operation.statusUrl);
      if (status.origin !== new URL(startUrl).origin || status.username || status.password || status.hash) {
        return fail(browserFailure('STATUS_URL_INVALID', 'input', 'The status URL must belong to the start page origin and contain no credentials or fragment.',
          'agent', 'Use the authoritative GET endpoint for this operation on the same origin.'));
      }
    }
    signal.throwIfAborted();
    const isUnlockedReadOnly = (args.mode === 'readonly' || args.guideMode === 'copilot') && !operation;
    ledger = isUnlockedReadOnly
      ? { last: () => undefined, set: async () => {}, close: async () => {} }
      : await openBrowserOperation(root, args, trace);
    const reconcile = async ({ allowRelease = true } = {}) => {
      if (!operation) return { state: 'unknown', reason: 'AUTHORITATIVE_STATUS_REQUIRED' };
      const status = await readOperationStatus(operation, signal, statusHeaders);
      await trace.record('reconciled', status);
      if (status.state === 'applied' || (allowRelease && status.state === 'not_applied')) {
        await ledger.set(status.state === 'applied' ? 'applied' : 'not_dispatched');
      }
      return status;
    };
    const unresolved = async (status = operation ? undefined : { reason: 'AUTHORITATIVE_STATUS_REQUIRED' }, fields) => {
      const human = !operation || ['STATUS_HTTP_400', 'STATUS_HTTP_401', 'STATUS_HTTP_403',
        'STATUS_HTTP_404', 'STATUS_FORMAT_INVALID', 'STATUS_ID_OR_STATE_MISMATCH', 'CLEANUP_NOT_CONFIRMED'].includes(status?.reason);
      const error = browserFailure('RECONCILIATION_REQUIRED', 'reconcile',
        'A write may have reached the site. The outcome is unconfirmed and another write is blocked.',
        human ? 'human' : 'agent',
        human ? 'Verify this operation in the business system. Keep the original operation and trace IDs for manual reconciliation.'
          : 'Call browser_task with the same goal, target and operation ID. It will query authoritative status first. Escalate if it stays unknown.',
        'unknown');
      const detail = { ...error, ...(status?.reason && { reason: status.reason }), previousTraceId: ledger.last()?.traceId };
      await trace.record('recovery_required', { code: detail.code, mode: detail.recovery.mode, reason: detail.reason }).catch(() => {});
      return failedBrowserTask(detail, trace.id, { ...fields, operationId: operation?.id });
    };
    const reconciled = output => {
      const structuredContent = { ...output?.structuredContent, traceId: trace.id, operationId: operation.id,
        effect: 'applied', reconciled: true };
      structuredContent.answer ??= 'Authoritative status confirmed that the operation was applied.';
      return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...(output?.content.slice(1) ?? [])] };
    };
    if (ledger.error) {
      if (ledger.reconcileInterrupted) {
        const proof = await readOperationStatus(operation, signal, statusHeaders);
        await trace.record('interrupted_operation_checked', proof);
        if (proof.state === 'applied') return reconciled();
        return fail({ ...ledger.error, reason: proof.reason ?? 'CLEANUP_NOT_CONFIRMED' });
      }
      return fail(ledger.error);
    }
    const last = ledger.last();
    unresolvedPrior = ['dispatching', 'cleanup_unverified'].includes(last?.state);
    ledgerRead = true;
    if (last?.state === 'applied' && operation) {
      await trace.record('replay_prevented', { state: 'applied', previousTraceId: last.traceId });
      return reconciled();
    }
    if (unresolvedPrior) {
      const needsCleanup = last.state === 'cleanup_unverified';
      const status = await reconcile({ allowRelease: !needsCleanup });
      if (status.state === 'applied') return reconciled();
      if (needsCleanup) return await unresolved({ reason: 'CLEANUP_NOT_CONFIRMED' });
      if (status.state !== 'not_applied') return await unresolved(status);
      unresolvedPrior = false;
    }
    signal.throwIfAborted();
    guard = guardBrowserTools(trace, ledger, operation, signal, statusHeaders, { readOnlyMode: args.mode === 'readonly' || args.guideMode === 'copilot' });
    const result = await run(trace, guard);
    await guard.settled();
    if (ledger.last()?.state === 'applied' && operation) return reconciled(result.isError ? undefined : result);
    if (guard.dispatched() && result.structuredContent?.tabCleanup?.status === 'unverified') {
      await ledger.set('cleanup_unverified');
      return await unresolved({ reason: 'CLEANUP_NOT_CONFIRMED' }, { tabCleanup: { status: 'unverified' } });
    }
    if (guard.uncertain() || (result.isError && guard.dispatched())) {
      const { tabCleanup, budget } = result.structuredContent ?? {};
      return await unresolved(undefined, { tabCleanup, budget });
    }
    if (result.isError) return result;
    if (operation && guard.dispatched()) {
      const status = await reconcile();
      if (status.state === 'applied') return reconciled(result);
      if (status.state === 'unknown') return await unresolved(status);
      return fail(browserFailure('OPERATION_NOT_APPLIED', 'reconcile', 'Authoritative status confirms the operation did not take effect.',
        'agent', 'Review the trace and retry the original browser_task using the same operation ID if the action is still required.'));
    }
    if (operation) return fail(browserFailure('OPERATION_NOT_DISPATCHED', 'dispatch', 'The requested business operation did not reach the browser action boundary.',
      'agent', 'Review the trace and use an alternate observed route to the same business target.'));
    if (guard.dispatched()) await ledger.set('returned');
    return result;
  } catch (error) {
    if (signal.aborted && !status.mayHaveEffect()) {
      return fail(browserFailure('TASK_TIMEOUT_OR_CANCELLED', 'browser', 'The browser task stopped before dispatch.',
        'agent', 'Inspect the trace and retry after the page is reachable.'));
    }
    // 这里曾把所有异常统一报成"恢复日志打不开"，真实原因被整个吞掉：
    // 压测里任务 A19 就是这么失败的——真正的问题是页面操作超时，
    // 调用方却被告知去检查日志权限，方向完全错了。
    // 现在把原始错误带出来，只在确实无法归类时才退化成笼统描述。
    const detail = String(error?.message ?? error ?? '').trim().slice(0, 300);
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    const looksLikeJournal = /journal|ledger|recovery state|EACCES|EPERM|EBUSY/i.test(detail);
    if (!looksLikeJournal && detail) {
      return fail(browserFailure(code ?? 'BROWSER_TASK_FAILED', 'browser',
        detail,
        'agent', 'Inspect the trace for the failing step, then retry the same task if the action is still required.'));
    }
    return fail(browserFailure('RECOVERY_STATE_UNAVAILABLE', 'journal',
      detail
        ? `The browser recovery journal could not be safely opened or updated. (${detail})`
        : 'The browser recovery journal could not be safely opened or updated.',
      'human', 'Check local journal access and the last trace before retrying the action.', 'unknown'));
  } finally {
    await guard?.settled();
    await ledger?.close?.().catch(() => {});
    await trace?.record('request_finished').catch(() => {});
  }
}
