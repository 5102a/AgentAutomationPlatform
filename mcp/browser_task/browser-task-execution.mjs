import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireCrossProcessLease } from '../shared/cross-process-lease.mjs';
import { evaluatePolicyGate, resolveStateDbPath, sanitizeReplayUrl } from '../shared/state-kernel.mjs';
import {
  appendBrowserTraceIndex, browserExecutionErrorCode, browserFailure, createBrowserTrace, openBrowserOperation, readOperationStatus, safeTraceUrl,
} from './browser-task-recovery.mjs';
import { guardBrowserTools } from './browser-task-guard.mjs';

export function failedBrowserTask(error, traceId, fields = {}) {
  const structuredContent = { ...fields, traceId, error, ...(fields.operationId && error.effect && { effect: error.effect }) };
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

export async function runBrowserTaskWithinDeadline(root, run, args, signal, budget, stateOptions = {}) {
  const budgetCtrl = new AbortController();
  const budgetTimer = setTimeout(
    () => budgetCtrl.abort(Object.assign(new Error('Task budget exceeded.'), { name: 'TimeoutError' })),
    budget.budgetMs,
  );
  const budgetSignal = budgetCtrl.signal;
  const deadline = AbortSignal.any([signal, budgetSignal]);
  const status = {};
  let onAbort;
  const runPromise = runCheckedBrowserTask(root, (trace, guard, authContext) => run(trace, guard, deadline, authContext), args, deadline, status, stateOptions);
  const cancelled = new Promise(resolve => {
    onAbort = () => {
      // 先固定首次中断的来源。宽限期内预算也可能到期，副作用则要在返回时再判断。
      const isCallerCancel = !budgetSignal.aborted;
      status.abortFailure = () => {
        const unknown = status.mayHaveEffect?.() ?? true;
        const canReconcile = Boolean(args.operation?.statusUrl);
        return unknown
          ? { ...browserFailure('RECONCILIATION_REQUIRED', 'reconcile', 'The deadline ended with a possibly dispatched operation. Cleanup is continuing.',
            canReconcile ? 'agent' : 'human', canReconcile
              ? 'Use the same operation ID to reconcile after cleanup releases the operation lease.'
              : 'Inspect the original trace and verify the business record before repeating this operation.', 'unknown'), reason: 'CLEANUP_NOT_CONFIRMED' }
          : isCallerCancel
            ? browserFailure('TASK_CANCELLED', 'browser', 'The browser task was cancelled by the caller before any write was dispatched.',
              'agent', 'Retry only if the caller still requires this task.')
            : browserFailure('TASK_TIMEOUT_OR_CANCELLED', 'browser', 'The browser task reached its deadline or was cancelled before any write was dispatched.',
              'agent', 'Inspect the trace and retry after the page is reachable.');
      };
      const finishCancelled = () => {
        resolve(failedBrowserTask(status.abortFailure(), status.traceId, {
          ...(status.operationId && { operationId: status.operationId }),
          tabCleanup: { status: 'pending' }, budget,
        }));
      };
      // 给内层 catch 留短宽限，让已分类的根因错误与 CDP 零写证明优先返回，避免死线瞬间竞态吞错
      Promise.race([
        runPromise.catch(() => null),
        new Promise(r => setTimeout(() => r(null), 800)),
      ]).then(settled => {
        if (settled && settled.isError) resolve(settled);
        else finishCancelled();
      });
    };
    if (deadline.aborted) onAbort();
    else deadline.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([runPromise, cancelled]);
  } finally {
    clearTimeout(budgetTimer);
    deadline.removeEventListener('abort', onAbort);
  }
}

export async function runCheckedBrowserTask(root, run, args, signal, status = {}, stateOptions = {}) {
  const { operation, startUrl, laneHeaders, laneUrlPrefixes } = args;
  const statusUrl = operation?.statusUrl && URL.parse(operation.statusUrl)?.href;
  const statusHeaders = !laneUrlPrefixes || (statusUrl && laneUrlPrefixes.some(prefix => statusUrl.startsWith(prefix)))
    ? laneHeaders : undefined;
  status.operationId = operation?.id;
  const fail = error => {
    finalResult = failedBrowserTask(error, trace?.id, status.operationId && { operationId: status.operationId });
    return finalResult;
  };
  let trace;
  let ledger;
  let guard;
  let originLease;
  let finalResult;
  const startedAtPerf = performance.now();
  let unresolvedPrior = true;
  let ledgerRead = false;
  status.mayHaveEffect = () => {
    if (!ledgerRead) return Boolean(guard?.dispatched());
    return unresolvedPrior || Boolean(guard?.dispatched());
  };
  try {
    const traceMeta = stateOptions.traceMeta && typeof stateOptions.traceMeta === 'object' ? stateOptions.traceMeta : {};
    trace = await createBrowserTrace(root, { tool: 'browser_task', ...traceMeta });
    status.traceId = trace.id;
    await trace.record('task_started', { url: safeTraceUrl(startUrl), replayUrl: sanitizeReplayUrl(startUrl), session: args.session ?? 'auto', operationId: operation?.id, ...(args.dryRun ? { dryRun: true } : {}), ...traceMeta });
    if (operation?.statusUrl) {
      const parsedStatus = new URL(operation.statusUrl);
      if (parsedStatus.origin !== new URL(startUrl).origin || parsedStatus.username || parsedStatus.password || parsedStatus.hash) {
        return fail(browserFailure('STATUS_URL_INVALID', 'input', 'The status URL must belong to the start page origin and contain no credentials or fragment.',
          'agent', 'Use the authoritative GET endpoint for this operation on the same origin.'));
      }
    }
    const isUnlockedReadOnly = (args.mode === 'readonly' || args.guideMode === 'copilot') && !operation;
    const isDryRunPreview = args.dryRun === true;
    let authContext = null;
    if (!isUnlockedReadOnly && !args.dryRun && stateOptions.enforcePolicy) {
      const stateEnv = stateOptions.env ?? { AAP_DATA_DIR: root };
      const dbPath = stateOptions.dbPath ?? resolveStateDbPath(stateEnv);
      const gate = evaluatePolicyGate({
        domain: 'browser',
        text: args.goal,
        goal: args.goal,
        target: startUrl,
        operationId: operation?.id,
        approvalId: args.approvalId,
        actionSummary: `高危浏览器操作: ${args.goal}`,
        env: stateEnv,
        dbPath,
      });
      if (!gate.allowed) {
        await trace.record('policy_gate', {
          blocked: true,
          decision: gate.approvalRequired ? 'require_approval' : 'deny',
          code: gate.approvalRequired ? 'APPROVAL_REQUIRED' : gate.code,
          operationId: gate.operationId,
          approvalId: gate.approvalId,
          ...(gate.grantScope ? { hasGrantScope: true } : {}),
        }).catch(() => {});
        if (gate.approvalRequired) {
          const payload = {
            status: 'approval_required',
            traceId: trace.id,
            operationId: gate.operationId,
            approvalId: gate.approvalId,
            actionHash: gate.actionHash,
            ...(gate.grantScope ? { grantScope: gate.grantScope } : {}),
            ...(gate.grantScopeSummary ? { grantScopeSummary: gate.grantScopeSummary } : {}),
            riskLevel: gate.riskLevel,
            requiresHumanChannel: gate.requiresHumanChannel,
            matchedRule: gate.matchedRule,
            message: gate.message,
          };
          finalResult = { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
          return finalResult;
        }
        return fail(browserFailure(
          gate.code,
          'policy',
          gate.message,
          'human',
          'Obtain a fresh approval via aap_resume or local CLI and retry with the new approvalId.',
        ));
      }
      if (gate.approvalId || gate.grantScope) {
        authContext = {
          operationId: gate.operationId,
          approvalId: gate.approvalId,
          approvalKind: gate.approvalKind || '',
          grantScope: gate.grantScope ?? null,
        };
        await trace.record('policy_gate_authorized', {
          operationId: gate.operationId,
          approvalId: gate.approvalId,
          approvalKind: gate.approvalKind || '',
          hasWriteGate: Boolean(gate.grantScope?.allowedWrites?.length),
          hasActionGate: Boolean(gate.grantScope?.allowedActions?.length),
          extraOriginsCount: gate.grantScope?.allowExtraOrigins?.length ?? 0,
        }).catch(() => {});
      }
    }
    signal.throwIfAborted();
    ledger = (isUnlockedReadOnly || isDryRunPreview)
      ? { last: () => undefined, set: async () => {}, close: async () => {} }
      : await openBrowserOperation(root, args, trace, stateOptions);
    status.operationId = ledger.operationId ?? operation?.id;
    const reconcile = async ({ allowRelease = true } = {}) => {
      if (!operation?.statusUrl) return { state: 'unknown', reason: 'AUTHORITATIVE_STATUS_REQUIRED' };
      const opStatus = await readOperationStatus(operation, signal, statusHeaders);
      await trace.record('reconciled', opStatus);
      if (opStatus.state === 'applied' || (allowRelease && opStatus.state === 'not_applied')) {
        await ledger.set(opStatus.state === 'applied' ? 'applied' : 'not_dispatched');
      }
      return opStatus;
    };
    const unresolved = async (opStatus = operation?.statusUrl ? undefined : { reason: 'AUTHORITATIVE_STATUS_REQUIRED' }, fields) => {
      const human = !operation?.statusUrl || ['STATUS_HTTP_400', 'STATUS_HTTP_401', 'STATUS_HTTP_403',
        'STATUS_HTTP_404', 'STATUS_FORMAT_INVALID', 'STATUS_ID_OR_STATE_MISMATCH', 'CLEANUP_NOT_CONFIRMED'].includes(opStatus?.reason);
      const cause = fields?.cause;
      const error = browserFailure('RECONCILIATION_REQUIRED', 'reconcile',
        'A write may have reached the site. The outcome is unconfirmed and another write is blocked.',
        human ? 'human' : 'agent',
        human ? 'Verify this operation in the business system. Keep the original operation and trace IDs for manual reconciliation.'
          : 'Call browser_task with the same goal, target and operation ID. It will query authoritative status first. Escalate if it stays unknown.',
        'unknown');
      const detail = {
        ...error,
        reason: opStatus?.reason ?? (opStatus ? 'STATUS_UNKNOWN' : 'DISPATCH_UNCONFIRMED'),
        ...(cause && { cause }),
        previousTraceId: ledger.last()?.traceId,
      };
      await trace.record('recovery_required', { operationId: status.operationId, effect: detail.effect, code: detail.code, mode: detail.recovery.mode, reason: detail.reason, ...(cause?.code ? { causeCode: cause.code } : {}) }).catch(() => {});
      const { cause: _ignoredCause, ...restFields } = fields ?? {};
      finalResult = failedBrowserTask(detail, trace.id, { ...restFields, operationId: status.operationId });
      return finalResult;
    };
    const reconciled = output => {
      const structuredContent = { ...output?.structuredContent, traceId: trace.id, operationId: ledger.operationId,
        effect: 'applied', reconciled: true };
      structuredContent.answer ??= 'Authoritative status confirmed that the operation was applied.';
      finalResult = { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...(output?.content.slice(1) ?? [])] };
      return finalResult;
    };
    if (ledger.error) {
      if (ledger.reconcileInterrupted && operation?.statusUrl) {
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
    if (last?.state === 'applied') {
      await trace.record('replay_prevented', { state: 'applied', previousTraceId: last.traceId });
      return reconciled();
    }
    if (unresolvedPrior) {
      const needsCleanup = last.state === 'cleanup_unverified';
      const opStatus = await reconcile({ allowRelease: !needsCleanup });
      if (opStatus.state === 'applied') return reconciled();
      if (needsCleanup) return await unresolved({ reason: 'CLEANUP_NOT_CONFIRMED' });
      if (opStatus.state !== 'not_applied') return await unresolved(opStatus);
      unresolvedPrior = false;
    }
    const current = ledger.last();
    if (current?.state === 'unknown' || current?.effect === 'unknown') {
      // An unknown outcome is never silently replayed into applied; a trusted same-origin
      // statusUrl is queried first, and only an authoritative "not_applied" unlocks the retry.
      if (!operation?.statusUrl) {
        await trace.record('replay_prevented', { state: 'unknown', previousTraceId: current.traceId });
        return await unresolved({ reason: 'PRIOR_OUTCOME_UNKNOWN' });
      }
      const proof = await readOperationStatus(operation, signal, statusHeaders);
      await trace.record('reconciled', proof);
      if (proof.state === 'applied') {
        await ledger.set('applied');
        return reconciled();
      }
      if (proof.state !== 'not_applied') {
        await trace.record('replay_prevented', { state: 'unknown', previousTraceId: current.traceId, reason: proof.reason });
        return await unresolved({ reason: proof.reason ?? 'PRIOR_OUTCOME_UNKNOWN' });
      }
      await ledger.set('not_dispatched');
    }
    signal.throwIfAborted();
    // browser_task 已有 openBrowserOperation 针对 operationId/业务目标的精确防双写账本锁；
    // 默认不套粗粒度整源锁，但支持通过 acquireOriginLease / args.serializeRouteWrites / AAP_SERIALIZE_ROUTE_WRITES=1
    // 启用同 Profile 同路由（origin+pathname）级细粒度写串行隔离，避免共享登录态下多 Agent 写冲突。
    const leaseEnvCheck = stateOptions.env ?? process.env;
    const shouldAcquireOriginLease = (
      stateOptions.acquireOriginLease === true
      || args.serializeRouteWrites === true
      || leaseEnvCheck?.AAP_SERIALIZE_ROUTE_WRITES === '1'
    )
      && !isUnlockedReadOnly
      && !args.dryRun
      && args.session !== 'isolated'
      && !stateOptions.replicaId;
    if (shouldAcquireOriginLease) {
      let startTarget = null;
      try {
        const parsed = new URL(startUrl);
        startTarget = `${parsed.origin}${parsed.pathname}`;
      } catch {}
      if (startTarget) {
        const providerKey = args.provider || 'default';
        const leaseEnv = stateOptions.env ?? { ...process.env, AAP_DATA_DIR: root };
        try {
          originLease = await acquireCrossProcessLease({
            scope: 'browser-route',
            key: `${providerKey}:${startTarget}`,
            purpose: `browser_task:${startTarget}`,
            ttlMs: 90_000,
            waitTimeoutMs: 15_000,
            signal,
            env: leaseEnv,
          });
          if (originLease.waitedMs > 50) {
            await trace.record('origin_lease_waited', {
              provider: providerKey,
              target: startTarget,
              waitedMs: originLease.waitedMs,
            }).catch(() => {});
          }
        } catch (leaseErr) {
          if (['LEASE_TIMEOUT', 'LEASE_BUSY', 'RESOURCE_LEASE_BUSY', 'RESOURCE_LEASE_INTERRUPTED'].includes(leaseErr?.code)) {
            return fail(browserFailure(
              'BROWSER_ORIGIN_BUSY',
              'browser',
              `Another agent is currently mutating ${startTarget} on profile "${providerKey}".`,
              'agent',
              'Wait briefly and retry once the concurrent write finishes.',
            ));
          }
          throw leaseErr;
        }
      }
    }
    guard = guardBrowserTools(trace, ledger, operation, signal, statusHeaders, { readOnlyMode: args.mode === 'readonly' || args.guideMode === 'copilot' });
    const result = await run(trace, guard, authContext);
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
    const isCleanAccessGate = Boolean(
      result.isError
      && result.structuredContent?.error?.code === 'USER_ACCESS_REQUIRED'
      && !guard.uncertain()
      && result.structuredContent?.tabCleanup?.status !== 'unverified',
    );
    if (isCleanAccessGate) {
      // 流程中（例如点击提交/发布后）弹出 SSO/登录/MFA/CAPTCHA 门禁时，前置动作已完成且无不确定写，
      // 必须原样向调用方暴露 USER_ACCESS_REQUIRED(mode=human)，不能覆盖成 RECONCILIATION_REQUIRED。
      // 无显式 operation 时将隐式账本标记为 returned，允许人工通过门禁后继续重试；有显式 operation 时保留账本对账保护。
      if (!operation && guard.dispatched()) await ledger.set('returned');
      if (operation) {
        const structuredContent = {
          ...result.structuredContent,
          operationId: operation.id,
          ...(guard.dispatched() ? { priorDispatch: true } : {}),
        };
        finalResult = {
          isError: true,
          structuredContent,
          content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
        };
        return finalResult;
      }
      return result;
    }
    const originalError = result.structuredContent?.error;
    const networkProof = result.structuredContent?.networkWriteProof;
    // 协议层精确副作用边界：无显式 operation 且被动 CDP 网络监控证明期间零写请求、零 WS 写帧、零下载时，
    // 说明前端点击/切换未产生远端副作用，直接透传原始根因并释放隐式账本，避免假性 RECONCILIATION_REQUIRED 吞错。
    const hasProvenZeroRemoteWrites = Boolean(
      result.isError
      && guard.dispatched()
      && !operation
      && !guard.uncertain()
      && !result.structuredContent?.dispatch?.dispatchUncertain
      && !deliveryError
      && result.structuredContent?.tabCleanup?.status !== 'unverified'
      && networkProof?.observed === true
      && networkProof.mutatingRequestCount === 0
      && networkProof.wsMutationCount === 0
      && networkProof.downloadCount === 0,
    );
    if (hasProvenZeroRemoteWrites) {
      await ledger.set('returned');
      await trace.record('reconciliation_bypassed_zero_remote_writes', {
        originalCode: originalError?.code,
        networkWriteProof: networkProof,
      }).catch(() => {});
      return result;
    }
    if (guard.uncertain() || (result.isError && guard.dispatched())) {
      const { tabCleanup, budget, downloadArtifacts } = result.structuredContent ?? {};
      // A resumed operation already proved non-delivery before dispatch. If the
      // new observation failed, check once more without unlocking or replaying.
      if (last?.state === 'dispatching' && operation?.statusUrl && !signal.aborted
        && tabCleanup?.status === 'closed' && (originalError?.code === 'BROWSER_EXECUTION_FAILED'
          || (originalError?.code && originalError.code === browserExecutionErrorCode(originalError.message)))) {
        const proof = await reconcile({ allowRelease: false });
        if (proof.state === 'applied') return reconciled();
      }
      const cause = originalError && typeof originalError === 'object'
        ? {
            code: originalError.code,
            stage: originalError.stage,
            message: String(originalError.message || '').slice(0, 260),
          }
        : undefined;
      return await unresolved(undefined, {
        tabCleanup,
        budget,
        ...(cause && { cause }),
        ...(originalError && { originalError }),
        ...(deliveryError && { deliveryError }),
        ...(downloadArtifacts?.length > 0 && { downloadArtifacts }),
      });
    }
    if (result.isError) return result;
    if (isDryRunPreview || result.structuredContent?.status === 'approval_required') {
      return result;
    }
    if (operation && guard.dispatched()) {
      if (operation.statusUrl) {
        const opStatus = await reconcile();
        if (opStatus.state === 'applied') return reconciled(result);
        if (opStatus.state === 'unknown') return await unresolved(opStatus);
        return fail(browserFailure('OPERATION_NOT_APPLIED', 'reconcile', 'Authoritative status confirms the operation did not take effect.',
          'agent', 'Review the trace and retry the original browser_task using the same operation ID if the action is still required.'));
      }
      await ledger.set('applied');
      const structuredContent = { ...result.structuredContent, traceId: trace.id, operationId: operation.id, effect: 'applied' };
      finalResult = { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...(result.content.slice(1) ?? [])] };
      return finalResult;
    }
    if (operation) return fail(browserFailure('OPERATION_NOT_DISPATCHED', 'dispatch', 'The requested business operation did not reach the browser action boundary.',
      'agent', 'Review the trace and use an alternate observed route to the same business target.'));
    if (guard.dispatched()) {
      await ledger.set('returned');
      const structuredContent = { ...result.structuredContent, operationId: ledger.operationId };
      finalResult = { ...result, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...(result.content?.slice(1) ?? [])] };
      return finalResult;
    }
    return result;
  } catch (error) {
    // throwIfAborted() 原样抛出 signal.reason，其名称、错误码和消息都可能由调用方指定。
    if (signal.aborted && status.abortFailure && error === signal.reason) return fail(status.abortFailure());
    const detail = String(error?.message ?? error ?? '').trim().slice(0, 300);
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    // 派发之后，底层可能用 AbortError 包装中断原因。确认副作用前，禁止直接重试。
    if (signal.aborted && status.abortFailure && status.mayHaveEffect()) {
      return fail({ ...status.abortFailure(), ...(code && { cause: { code } }) });
    }
    if (signal.aborted && !status.mayHaveEffect()) {
      if (code && code !== 'ABORT_ERR') {
        return fail(browserFailure(code, 'browser', detail,
          'agent', 'Inspect the trace for the failing step, then retry the same task if the action is still required.'));
      }
      if (detail && !/^This operation was aborted|AbortError$/i.test(detail)) {
        return fail(browserFailure('BROWSER_TASK_FAILED', 'browser', detail,
          'agent', 'Inspect the trace for the failing step, then retry the same task if the action is still required.'));
      }
      if (status.abortFailure) return fail(status.abortFailure());
      const isCallerCancel = signal.reason?.name !== 'TimeoutError';
      return fail(browserFailure(
        isCallerCancel ? 'TASK_CANCELLED' : 'TASK_TIMEOUT_OR_CANCELLED',
        'browser',
        isCallerCancel ? 'The browser task was cancelled by the caller before dispatch.' : 'The browser task stopped before dispatch.',
        'agent',
        isCallerCancel ? 'Retry only if the caller still requires this task.' : 'Inspect the trace and retry after the page is reachable.',
      ));
    }
    const looksLikeStateStore = /sqlite|state.?kernel|lease|recovery state|EACCES|EPERM|EBUSY/i.test(detail);
    if (!looksLikeStateStore && detail) {
      const mayHaveEffect = Boolean(status.mayHaveEffect?.() || guard?.dispatched?.());
      return fail(browserFailure(code ?? 'BROWSER_TASK_FAILED', 'browser',
        detail,
        mayHaveEffect ? 'human' : 'agent',
        mayHaveEffect
          ? 'Verify the target state in the site before retrying the task, because an earlier action may have taken effect.'
          : 'Inspect the trace for the failing step, then retry the same task if the action is still required.',
        mayHaveEffect ? 'unknown' : undefined));
    }
    return fail(browserFailure('RECOVERY_STATE_UNAVAILABLE', 'journal',
      detail
        ? `The browser operation state store or lease could not be safely accessed. (${detail})`
        : 'The browser operation state store or lease could not be safely accessed.',
      'human', 'Run aap doctor --fix to check state/aap.db and leases before retrying the action.', 'unknown'));
  } finally {
    await guard?.settled();
    if (ledger && !ledger.error && !unresolvedPrior && guard && !guard.dispatched() && ledger.last?.()?.state === 'dispatching') {
      await ledger.set?.('not_dispatched').catch(() => {});
    }
    await ledger?.close?.().catch(() => {});
    await originLease?.release?.().catch(() => {});
    await trace?.record('request_finished').catch(() => {});
    if (trace && !trace.isIndexed?.()) {
      const sc = finalResult?.structuredContent;
      const isApprovalBlocked = sc?.status === 'approval_required';
      const ok = Boolean(finalResult && !finalResult.isError && !isApprovalBlocked);
      const errObj = sc?.error;
      const abortCode = signal.aborted
        ? status.abortFailure?.().code ?? (signal.reason?.name === 'TimeoutError' ? 'TASK_TIMEOUT_OR_CANCELLED' : 'TASK_CANCELLED')
        : undefined;
      const errCode = isApprovalBlocked
        ? 'APPROVAL_REQUIRED'
        : (!ok ? (errObj?.code || abortCode || 'BROWSER_TASK_FAILED') : undefined);
      const errSummary = isApprovalBlocked
        ? String(sc?.message || 'Action requires human approval.').slice(0, 180)
        : (!ok && errObj?.message
            ? String(errObj.message).replace(/\s+/g, ' ').trim().slice(0, 180)
            : undefined);
      const elapsedMs = Math.round(performance.now() - startedAtPerf);
      const summary = trace.summarize?.(elapsedMs);
      const traceMeta = stateOptions.traceMeta && typeof stateOptions.traceMeta === 'object' ? stateOptions.traceMeta : {};
      await appendBrowserTraceIndex(root, {
        traceId: trace.id,
        ...traceMeta,
        tool: 'browser_task',
        workflowGoal: args.goal,
        ok,
        ...(isApprovalBlocked ? { status: 'blocked', stopReason: 'approval_required' } : {}),
        elapsedMs,
        provider: args.provider ?? args.session ?? 'auto',
        url: safeTraceUrl(startUrl),
        ...(args.model && !trace.executionMetrics?.model ? { model: args.model } : {}),
        ...trace.executionMetrics,
        ...(status.operationId || sc?.operationId ? { operationId: status.operationId || sc?.operationId } : {}),
        ...(errObj?.reason && { reason: errObj.reason }),
        ...(sc?.effect || errObj?.effect ? { effect: sc?.effect || errObj.effect } : {}),
        ...(summary ? {
          breakdownMs: summary.breakdownMs,
          tokens: summary.usage,
          anomalyTags: summary.anomalyTags,
        } : {}),
        ...(errCode ? { errorCode: errCode } : {}),
        ...(errSummary ? { errorSummary: errSummary } : {}),
      }).catch(() => {});
      trace.markIndexed?.();
    }
  }
}
