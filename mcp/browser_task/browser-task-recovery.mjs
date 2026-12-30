import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { getCachedAapRuntimeVersion } from '../shared/aap-version.mjs';
import { acquireCrossProcessLease, resolveAapLeasesDir } from '../shared/cross-process-lease.mjs';
import { openStateKernel, resolveStateDbPath } from '../shared/state-kernel.mjs';
import { diagnoseSingleTrace, summarizeTraceEvents } from '../shared/trace-engine.mjs';
import { appendTraceEvent, appendTraceIndex, readTailJsonlEntries, readTraceEvents } from '../shared/trace-index.mjs';

let configuredTraceMeta = { component: 'aap_browser_use' };

export function configureBrowserTraceMeta(meta = {}) {
  configuredTraceMeta = { component: 'aap_browser_use', ...meta };
}

function browserTraceVersionFields(overrides = {}) {
  const runtime = getCachedAapRuntimeVersion(configuredTraceMeta);
  return {
    aapVersion: overrides.aapVersion ?? runtime.aapVersion,
    ...(overrides.componentVersion ?? runtime.componentVersion
      ? { componentVersion: overrides.componentVersion ?? runtime.componentVersion }
      : {}),
    ...(overrides.extensionVersion ?? runtime.extensionVersion
      ? { extensionVersion: overrides.extensionVersion ?? runtime.extensionVersion }
      : {}),
    ...(overrides.gitSha ?? runtime.gitSha ? { gitSha: overrides.gitSha ?? runtime.gitSha } : {}),
    platform: overrides.platform ?? runtime.platform,
  };
}

// Diagnostic codes only. Never infer approval, dispatch state or safe replay from page text.
export function browserExecutionErrorCode(message) {
  return /^(BROWSER_CONTROL_(?:RECONCILE_REQUIRED|IDENTITY_OR_AUTH_CHANGED|UNAVAILABLE|TAKEOVER|STOPPED)|SNAPSHOT_CHANGED|NAVIGATION_FAILED|NAVIGATION_TIMEOUT|WAIT_TIMEOUT|INVALID_WAIT_SELECTOR|BATCH_ORIGIN_CHANGED)(?::|$)/.exec(message)?.[1];
}

export function browserFailure(code, stage, message, mode, action, effect = 'not_dispatched') {
  return { code, stage, message, effect, recovery: { mode, action } };
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function safeTraceUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return { origin: url.origin, pathId: hash(url.pathname).slice(0, 16) };
  } catch {
    return undefined;
  }
}

export async function createBrowserTrace(root, meta = {}) {
  const id = randomUUID();
  const file = path.join(root, 'traces', `${id}.jsonl`);
  let indexed = false;
  const recordedEvents = [];
  const record = async (event, fields = {}) => {
    const entry = await appendTraceEvent(file, { event, ...fields });
    recordedEvents.push(entry);
    return entry;
  };
  await record('trace_started', { ...browserTraceVersionFields(meta), ...meta });
  return {
    id,
    record,
    summarize(overrideTotalMs) {
      const summary = summarizeTraceEvents(recordedEvents, { domain: 'browser' });
      if (typeof overrideTotalMs === 'number') summary.totalMs = Math.round(overrideTotalMs);
      return summary;
    },
    markIndexed: () => { indexed = true; },
    isIndexed: () => indexed,
  };
}

export async function readBrowserTrace(root, id) {
  const file = path.join(root, 'traces', `${id}.jsonl`);
  const { events } = await readTraceEvents(file);
  if (events.length === 0) {
    // 区分“文件不存在”与空文件，保持找不到 trace 时报错语义
    const { stat } = await import('node:fs/promises');
    await stat(file);
  }
  return events;
}

export function summarizeBrowserTrace(events) {
  const summary = summarizeTraceEvents(events, { domain: 'browser' });
  return { summary, diagnosis: diagnoseSingleTrace(events, summary) };
}

export async function appendBrowserTraceIndex(root, entry) {
  const file = path.join(root, 'traces', 'index.jsonl');
  await appendTraceIndex(file, { domain: 'browser', ...browserTraceVersionFields(entry), ...entry });
}

export async function listBrowserTraces(root, { limit = 30, tool, onlyFailed = false } = {}) {
  const file = path.join(root, 'traces', 'index.jsonl');
  const { entries } = await readTailJsonlEntries(file, {
    limit,
    filter: item => {
      if (tool && item.tool !== tool) return false;
      if (onlyFailed && item.ok !== false) return false;
      return true;
    },
  });
  return entries;
}

function resolveStateOptions(root, options = {}) {
  const stateEnv = options.env ?? { AAP_DATA_DIR: root };
  return {
    dbPath: options.dbPath ?? resolveStateDbPath(stateEnv),
    leasesDir: options.leasesDir ?? resolveAapLeasesDir(stateEnv),
    env: stateEnv,
  };
}

function stateToEffect(state) {
  if (state === 'applied' || state === 'returned') return 'applied';
  if (state === 'not_dispatched') return 'not_dispatched';
  return 'unknown';
}

export async function openBrowserOperation(
  root,
  { goal, startUrl, session, provider, operation, laneHeaders, laneUrlPrefixes, selectedSession },
  trace,
  options = {},
) {
  const target = [startUrl, session ?? 'auto', provider ?? null];
  const operationId = operation ? operation.id : `browser_implicit:${hash([goal, ...target]).slice(0, 24)}`;
  const lane = laneHeaders && [
    'lane',
    selectedSession ? [selectedSession.name, selectedSession.profileDirectoryName] : 'isolated',
    laneHeaders,
    ...(laneUrlPrefixes ? [laneUrlPrefixes] : []),
  ];
  const binding = hash(operation ? [...target, goal, operation.statusUrl ?? null, ...(lane ? [lane] : [])] : target);
  const { dbPath, leasesDir, env } = resolveStateOptions(root, options);

  let lease;
  try {
    lease = await acquireCrossProcessLease({
      dir: leasesDir,
      scope: 'browser-op',
      key: operationId,
      purpose: operation ? `browser_task:${operation.id}` : 'browser_task',
      meta: { traceId: trace.id },
      ttlMs: 120_000,
      waitTimeoutMs: 0,
      reclaimStale: false,
      env,
    });
  } catch (err) {
    if (err?.code !== 'RESOURCE_LEASE_BUSY' && err?.code !== 'RESOURCE_LEASE_INTERRUPTED') throw err;
    const stopped = err.code === 'RESOURCE_LEASE_INTERRUPTED';
    const failure = browserFailure(
      stopped ? 'OPERATION_INTERRUPTED' : 'OPERATION_BUSY',
      'dispatch',
      stopped ? 'The MCP process stopped while it owned this operation.' : 'Another request owns this operation.',
      stopped ? 'human' : 'agent',
      stopped
        ? 'Inspect the original trace and verify the operation with the business system before clearing the stale local lease.'
        : 'Wait for the existing owner to finish, then check the original trace before retrying.',
      'unknown',
    );
    let reconcileInterrupted = false;
    if (stopped && operation) {
      let probeKernel = null;
      try {
        probeKernel = openStateKernel({ dbPath });
        const existing = probeKernel.getOperation(operationId);
        reconcileInterrupted = Boolean(
          existing
          && (!existing.bindingHash || existing.bindingHash === binding)
          && ['applied', 'dispatching', 'cleanup_unverified'].includes(existing.state),
        );
      } catch {
        reconcileInterrupted = false;
      } finally {
        probeKernel?.close();
      }
    }
    const clearStaleLease = stopped && err.lockPath
      ? () => rm(err.lockPath, { force: true }).catch(() => {})
      : undefined;
    return {
      operationId,
      error: { ...failure, previousTraceId: err.owner?.meta?.traceId },
      reconcileInterrupted,
      clearStaleLease,
    };
  }

  let kernel = null;
  const close = async () => {
    kernel?.close();
    kernel = null;
    await lease.release();
  };

  try {
    kernel = openStateKernel({ dbPath });
    const existing = kernel.getOperation(operationId);
    if (existing && existing.bindingHash && existing.bindingHash !== binding) {
      await close();
      return {
        operationId,
        error: browserFailure(
          'OPERATION_ID_CONFLICT',
          'dispatch',
          'This operation ID is bound to a different browser target or status URL.',
          'human',
          'Check the operation identity and its original status URL before changing either.',
        ),
      };
    }

    let last = existing
      ? {
          state: existing.state,
          binding: existing.bindingHash || binding,
          traceId: existing.traceId,
          effect: existing.effect,
          lateReplies: existing.lateReplies,
        }
      : undefined;

    const set = async (state, fields = {}) => {
      const updated = kernel.upsertOperation({
        operationId,
        domain: 'browser',
        target: startUrl,
        bindingHash: binding,
        state,
        effect: fields.effect ?? stateToEffect(state),
        traceId: trace.id,
        lateReply: fields.lateReply ?? null,
      });
      last = {
        state: updated.state,
        binding: updated.bindingHash || binding,
        traceId: updated.traceId,
        effect: updated.effect,
        lateReplies: updated.lateReplies,
        ...fields,
      };
    };

    return {
      operationId,
      last: () => last,
      set,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function readOperationStatus(operation, signal, laneHeaders, { retries = 2 } = {}) {
  if (!operation?.statusUrl) {
    return { state: 'unknown', reason: 'AUTHORITATIVE_STATUS_REQUIRED' };
  }
  let attempt = 0;
  for (;;) {
    const result = await readOperationStatusOnce(operation, signal, laneHeaders);
    const transient = result.reason === 'STATUS_UNREACHABLE' || /^STATUS_HTTP_5\d\d$/.test(result.reason ?? '');
    if (!transient || attempt >= retries) return result;
    signal?.throwIfAborted?.();
    attempt += 1;
    await new Promise(resolve => setTimeout(resolve, 400 * attempt));
  }
}

/** 是否可以重试同一个 operation 状态查询（用于上游决定"再试一次"还是"升级人工"）。 */
export function isTransientStatusReason(reason) {
  return reason === 'STATUS_UNREACHABLE' || /^STATUS_HTTP_5\d\d$/.test(reason ?? '');
}

async function readOperationStatusOnce(operation, signal, laneHeaders) {
  try {
    const signals = [AbortSignal.timeout(5000)];
    if (signal instanceof AbortSignal) signals.unshift(signal);
    const response = await fetch(operation.statusUrl, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      headers: { ...laneHeaders, accept: 'application/json' },
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { state: 'unknown', reason: 'STATUS_HTTP_' + response.status };
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      await response.body?.cancel().catch(() => {});
      return { state: 'unknown', reason: 'STATUS_FORMAT_INVALID' };
    }
    const { operationId, state } = await response.json();
    if (operationId !== operation.id || !['applied', 'not_applied', 'unknown'].includes(state)) {
      return { state: 'unknown', reason: 'STATUS_ID_OR_STATE_MISMATCH' };
    }
    return { state, ...(state === 'unknown' && { reason: 'STATUS_NOT_FINAL' }) };
  } catch {
    return { state: 'unknown', reason: 'STATUS_UNREACHABLE' };
  }
}
