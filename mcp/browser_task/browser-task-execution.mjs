import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  appendBrowserTraceIndex, browserFailure, createBrowserTrace, openBrowserOperation, readOperationStatus, safeTraceUrl,
} from './browser-task-recovery.mjs';
import { guardBrowserTools } from './browser-task-guard.mjs';

export function failedBrowserTask(error, traceId, fields = {}) {
  const structuredContent = { ...fields, traceId, error };
  return { isError: true, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
}

export async function verifyDownloadArtifacts(directory, downloads, startedAt, signal) {
  if (downloads.some(item => item.state === 'canceled')) return false;
  const pending = downloads.map(item => item.suggestedFilename);
  const deadline = performance.now() + 2_000;
  do {
    signal.throwIfAborted();
    const entries = await readdir(directory, { withFileTypes: true });
    const files = await Promise.all(entries.filter(entry => entry.isFile() && !entry.name.endsWith('.crdownload'))
      .map(async entry => ({ name: entry.name, mtime: (await stat(path.join(directory, entry.name)).catch(() => null))?.mtimeMs })));
    const available = new Set(files.filter(file => file.mtime >= startedAt).map(file => file.name));
    const unmatched = pending.filter(name => {
      if (typeof name !== 'string' || !name || /[\\/]/.test(name)) return true;
      const sameName = [...available].find(file => file === name)
        ?? [...available].find(file => file.replace(/ \(\d+\)(?=\.[^.]+$|$)/, '') === name);
      if (!sameName) return true;
      available.delete(sameName);
      return false;
    });
    if (!unmatched.length) return true;
    if (performance.now() >= deadline) return false;
    await delay(200, undefined, { signal });
  } while (true);
}

export async function runBrowserTaskWithinDeadline(root, run, args, signal, budget) {
  const budgetSignal = AbortSignal.timeout(budget.budgetMs);
  const deadline = AbortSignal.any([signal, budgetSignal]);
  const status = {};
  let onAbort;
  const cancelled = new Promise(resolve => {
    onAbort = () => {
      const unknown = status.mayHaveEffect?.() ?? true;
      const canReconcile = Boolean(args.operation?.statusUrl);
      const isCallerCancel = Boolean(signal?.aborted && !budgetSignal.aborted);
      const failure = unknown
        ? browserFailure('RECONCILIATION_REQUIRED', 'reconcile', 'The deadline ended with a possibly dispatched operation. Cleanup is continuing.',
          canReconcile ? 'agent' : 'human', canReconcile
            ? 'Use the same operation ID to reconcile after cleanup releases the operation lock.'
            : 'Inspect the original trace and verify the business record before repeating this operation.', 'unknown')
        : isCallerCancel
          ? browserFailure('TASK_CANCELLED', 'browser', 'The browser task was cancelled by the caller before any write was dispatched.',
            'agent', 'Retry only if the caller still requires this task.')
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

  /**
   * 死线到点后，先给内层一点时间把自己的真实原因交出来。
   *
   * 这里此前是直接 Promise.race：deadline 一响，cancelled 立刻 resolve，
   * 于是内层精心分类的错误（watchdog 的 "stalled (no progress for Ns)"、
   * 基础设施的 TASK_TAB_DETACHED、网关不通等）全部被一句
   * "reached its deadline or was cancelled" 盖掉。
   *
   * 基准里 12 个失败任务全报这一句、elapsedMs 精确等于预算，
   * 就是被这里吃掉的——排查时完全看不出到底是卡在哪一步。
   *
   * abort 事件是同步派发的，内层的 catch 通常在一个事件循环内就能跑完；
   * 给 1.5 秒足够它构造结构化错误并返回，同时不会让调用方多等。
   */
  const runPromise = runCheckedBrowserTask(root, (trace, guard) => run(trace, guard, deadline), args, deadline, status);
  try {
    if (deadline.aborted) {
      const settled = await Promise.race([
        runPromise.catch(() => null),
        new Promise(resolve => setTimeout(() => resolve(null), 1500)),
      ]);
      // 内层若给出了结构化错误，用它；否则退回通用的超时文案。
      if (settled && settled.isError) return settled;
      return await cancelled;
    }
    return await Promise.race([runPromise, cancelled]);
  } finally {
    deadline.removeEventListener('abort', onAbort);
  }
}

export async function runCheckedBrowserTask(root, run, args, signal, status = {}) {
  const { operation, startUrl, laneHeaders, laneUrlPrefixes } = args;
  const statusUrl = operation?.statusUrl && URL.parse(operation.statusUrl)?.href;
  const statusHeaders = !laneUrlPrefixes || (statusUrl && laneUrlPrefixes.some(prefix => statusUrl.startsWith(prefix)))
    ? laneHeaders : undefined;
  const fail = error => {
    finalResult = failedBrowserTask(error, trace?.id, operation && { operationId: operation.id });
    return finalResult;
  };
  let trace;
  let ledger;
  let guard;
  let finalResult;
  const startedAtPerf = performance.now();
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
      finalResult = failedBrowserTask(detail, trace.id, { ...fields, operationId: operation?.id });
      return finalResult;
    };
    const reconciled = output => {
      const structuredContent = { ...output?.structuredContent, traceId: trace.id, operationId: operation.id,
        effect: 'applied', reconciled: true };
      structuredContent.answer ??= 'Authoritative status confirmed that the operation was applied.';
      finalResult = { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...(output?.content.slice(1) ?? [])] };
      return finalResult;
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
    finalResult = result;
    await guard.settled();
    const deliveryError = ['DOWNLOAD_ARTIFACT_UNVERIFIED', 'DOWNLOAD_REDIRECT_BLOCKED'].includes(result.structuredContent?.error?.code)
      ? result.structuredContent.error : undefined;
    if (ledger.last()?.state === 'applied' && operation) {
      if (deliveryError) return fail({ ...deliveryError, effect: 'applied' });
      return reconciled(result.isError ? undefined : result);
    }
    if (guard.dispatched() && result.structuredContent?.tabCleanup?.status === 'unverified') {
      await ledger.set('cleanup_unverified');
      return await unresolved({ reason: 'CLEANUP_NOT_CONFIRMED' }, { tabCleanup: { status: 'unverified' } });
    }
    if (guard.uncertain() || (result.isError && guard.dispatched())) {
      const { tabCleanup, budget, downloadArtifacts } = result.structuredContent ?? {};
      return await unresolved(undefined, { tabCleanup, budget, ...(deliveryError && { deliveryError }), ...(downloadArtifacts?.length > 0 && { downloadArtifacts }) });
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
    const detail = String(error?.message ?? error ?? '').trim().slice(0, 300);
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    /**
     * abort 时也要先看内层给的错误码。
     *
     * 这里此前是"只要 signal.aborted 且没有副作用，就一律返回
     * TASK_TIMEOUT_OR_CANCELLED"。于是 watchdog 丢出来的
     * "Browser task stalled (no progress for 40s)"、扩展不可应答、
     * 网关不通这些已经分类好的原因，全部被一句
     * "stopped before dispatch" 盖掉——排查时看不出卡在哪一步。
     *
     * 现在只有在内层没给出任何具体原因时，才退化成通用超时文案。
     * 有具体错误码/信息就原样透传，那是调用方唯一能据此判断的依据。
     */
    if (signal.aborted && !status.mayHaveEffect()) {
      if (code && code !== 'ABORT_ERR') {
        return fail(browserFailure(code, 'browser', detail,
          'agent', 'Inspect the trace for the failing step, then retry the same task if the action is still required.'));
      }
      if (detail && !/^This operation was aborted|AbortError$/i.test(detail)) {
        return fail(browserFailure('BROWSER_TASK_FAILED', 'browser', detail,
          'agent', 'Inspect the trace for the failing step, then retry the same task if the action is still required.'));
      }
      const isCallerCancel = signal.aborted && signal.reason?.name !== 'TimeoutError';
      return fail(browserFailure(
        isCallerCancel ? 'TASK_CANCELLED' : 'TASK_TIMEOUT_OR_CANCELLED',
        'browser',
        isCallerCancel ? 'The browser task was cancelled by the caller before dispatch.' : 'The browser task stopped before dispatch.',
        'agent',
        isCallerCancel ? 'Retry only if the caller still requires this task.' : 'Inspect the trace and retry after the page is reachable.',
      ));
    }
    // 这里曾把所有异常统一报成"恢复日志打不开"，真实原因被整个吞掉：
    // 压测里任务 A19 就是这么失败的——真正的问题是页面操作超时，
    // 调用方却被告知去检查日志权限，方向完全错了。
    // 现在把原始错误带出来，只在确实无法归类时才退化成笼统描述。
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
    // 仅在本次调用未遗留前序未决写操作、且本次确实未派发任何写动作时，清理意外残留的 dispatching 态
    if (ledger && !ledger.error && !unresolvedPrior && guard && !guard.dispatched() && ledger.last?.()?.state === 'dispatching') {
      await ledger.set?.('not_dispatched').catch(() => {});
    }
    await ledger?.close?.().catch(() => {});
    await trace?.record('request_finished').catch(() => {});
    // 兜底写入统一索引，避免早退、并发中止或恢复层拦截导致明细文件与 index.jsonl 脱节
    if (trace && !trace.isIndexed?.()) {
      const ok = Boolean(finalResult && !finalResult.isError);
      const errObj = finalResult?.structuredContent?.error;
      const isCallerCancel = signal.aborted && signal.reason?.name !== 'TimeoutError';
      const errCode = !ok ? (errObj?.code || (signal.aborted ? (isCallerCancel ? 'TASK_CANCELLED' : 'TASK_TIMEOUT_OR_CANCELLED') : 'BROWSER_TASK_FAILED')) : undefined;
      const errSummary = !ok && errObj?.message
        ? String(errObj.message).replace(/\s+/g, ' ').trim().slice(0, 180)
        : undefined;
      await appendBrowserTraceIndex(root, {
        traceId: trace.id,
        tool: 'browser_task',
        ok,
        elapsedMs: Math.round(performance.now() - startedAtPerf),
        provider: args.provider ?? args.session ?? 'auto',
        url: safeTraceUrl(startUrl),
        ...(errCode ? { errorCode: errCode } : {}),
        ...(errSummary ? { errorSummary: errSummary } : {}),
      }).catch(() => {});
      trace.markIndexed?.();
    }
  }
}
