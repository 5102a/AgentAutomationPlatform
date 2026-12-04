import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { getCachedAapRuntimeVersion } from '../shared/aap-version.mjs';
import { appendTraceEvent, appendTraceIndex, readTailJsonlEntries, readTraceEvents } from '../shared/trace-index.mjs';

const VALID_TRACE_ID = /^[a-zA-Z0-9_-]{8,80}$/;

let configuredDesktopTraceMeta = { component: 'aap_computer_use' };

export function configureDesktopTraceMeta(meta = {}) {
  configuredDesktopTraceMeta = { component: 'aap_computer_use', ...meta };
}

function desktopTraceVersionFields(overrides = {}) {
  const runtime = getCachedAapRuntimeVersion(configuredDesktopTraceMeta);
  return {
    aapVersion: overrides.aapVersion ?? runtime.aapVersion,
    ...(overrides.componentVersion ?? runtime.componentVersion
      ? { componentVersion: overrides.componentVersion ?? runtime.componentVersion }
      : {}),
    ...(overrides.gitSha ?? runtime.gitSha ? { gitSha: overrides.gitSha ?? runtime.gitSha } : {}),
    platform: overrides.platform ?? runtime.platform,
  };
}

/**
 * 从脱敏事件流实时聚合耗时拆解、步骤次数、定位命中方式与最慢步骤（Top 3），
 * 覆盖 desktop_task / desktop_batch / desktop_act 事件。
 */
export function summarizeTraceEvents(events) {
  const actionsByType = {};
  const targeting = { a11yId: 0, ocrId: 0, rawCoord: 0, none: 0 };
  const fidelity = { fast: 0, balanced: 0, high: 0 };
  let modelRequests = 0;
  let observeCount = 0;
  let actionCount = 0;
  let errorCount = 0;
  let noChangeCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  let modelMs = 0;
  let observeMs = 0;
  let a11yMs = 0;
  let captureMs = 0;
  let actionMs = 0;
  let settleMs = 0;
  let waitMs = 0;

  const timedEntries = [];

  for (const ev of events) {
    const dur = typeof ev.durationMs === 'number' ? ev.durationMs : (typeof ev.elapsedMs === 'number' ? ev.elapsedMs : 0);
    if (ev.event === 'model_turn') {
      modelRequests += 1;
      modelMs += dur;
      inputTokens += ev.inputTokens ?? 0;
      outputTokens += ev.outputTokens ?? 0;
      timedEntries.push({ event: 'model_turn', turn: ev.turn, durationMs: dur });
    } else if (ev.event === 'observe') {
      observeCount += 1;
      observeMs += dur;
      a11yMs += ev.a11yMs ?? 0;
      captureMs += ev.captureMs ?? 0;
      if (ev.fidelityTier && fidelity[ev.fidelityTier] !== undefined) {
        fidelity[ev.fidelityTier] += 1;
      }
      timedEntries.push({ event: 'observe', tag: ev.tag, durationMs: dur, fidelityTier: ev.fidelityTier });
    } else if (ev.event === 'action' || ev.event === 'batch_step' || ev.event === 'atomic_action') {
      actionCount += 1;
      const actName = ev.action || 'unknown';
      actionsByType[actName] = (actionsByType[actName] ?? 0) + 1;
      if (actName === 'wait') {
        waitMs += dur;
      } else {
        actionMs += dur;
      }
      if (ev.targeting === 'a11y_id') targeting.a11yId += 1;
      else if (ev.targeting === 'ocr_id') targeting.ocrId += 1;
      else if (ev.targeting === 'raw_coord') targeting.rawCoord += 1;
      else targeting.none += 1;
      if (ev.ok === false) errorCount += 1;
      timedEntries.push({ event: ev.event, step: ev.step, action: actName, durationMs: dur, targeting: ev.targeting });
    } else if (ev.event === 'wait_for_settle') {
      settleMs += dur;
      if (ev.sawChange === false || String(ev.note || '').includes('sawChange=false')) noChangeCount += 1;
      timedEntries.push({ event: 'wait_for_settle', step: ev.step, durationMs: dur });
    } else if (ev.event === 'action_error' || ev.event === 'guard_blocked' || ev.event === 'task_failed' || ev.event === 'atomic_action_error') {
      errorCount += 1;
    }
  }

  let totalMs = 0;
  if (events.length >= 2) {
    const firstTs = Date.parse(events[0].ts);
    const lastTs = Date.parse(events[events.length - 1].ts);
    if (Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs) {
      totalMs = lastTs - firstTs;
    }
  }
  const summaryEv = [...events].reverse().find(e => e.event === 'task_summary');
  if (typeof summaryEv?.totalMs === 'number') totalMs = summaryEv.totalMs;

  const slowestSteps = timedEntries
    .filter(e => e.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 3);

  return {
    totalMs: Math.round(totalMs),
    breakdownMs: {
      modelMs: Math.round(modelMs),
      observeMs: Math.round(observeMs),
      a11yMs: Math.round(a11yMs),
      captureMs: Math.round(captureMs),
      actionMs: Math.round(actionMs),
      settleMs: Math.round(settleMs),
      waitMs: Math.round(waitMs),
    },
    counts: {
      modelRequests,
      observeCount,
      actionCount,
      actionsByType,
      targeting,
      fidelity,
      errorCount,
      noChangeCount,
    },
    usage: { inputTokens, outputTokens },
    slowestSteps,
  };
}

export async function createDesktopTrace(traceRoot, meta = {}) {
  const id = `cu_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const file = path.join(traceRoot, `${id}.jsonl`);
  const recordedEvents = [];
  const versionFields = { ...desktopTraceVersionFields(meta), ...meta };
  let indexed = false;
  let stampedFirstEvent = false;

  return {
    id,
    file,
    markIndexed: () => { indexed = true; },
    isIndexed: () => indexed,
    async record(event, data = {}) {
      const entry = await appendTraceEvent(file, {
        event,
        ...(!stampedFirstEvent ? versionFields : {}),
        ...data,
      });
      stampedFirstEvent = true;
      recordedEvents.push(entry);
    },
    summarize(overrideTotalMs) {
      const summary = summarizeTraceEvents(recordedEvents);
      if (typeof overrideTotalMs === 'number') summary.totalMs = Math.round(overrideTotalMs);
      return summary;
    },
  };
}

export async function appendDesktopTraceIndex(traceRoot, entry) {
  const indexPath = path.join(traceRoot, 'index.jsonl');
  await appendTraceIndex(indexPath, { domain: 'desktop', ...desktopTraceVersionFields(entry), ...entry });
}

export async function listDesktopTraces(traceRoot, { limit = 20, tool, onlyFailed = false } = {}) {
  const indexPath = path.join(traceRoot, 'index.jsonl');
  const { total, entries } = await readTailJsonlEntries(indexPath, {
    limit,
    filter: item => {
      if (tool && item.tool !== tool) return false;
      if (onlyFailed && item.ok !== false) return false;
      return true;
    },
  });
  return {
    indexPath,
    total,
    traces: entries,
  };
}

export async function readDesktopTrace(traceRoot, traceId, limit = 100) {
  if (!VALID_TRACE_ID.test(traceId)) {
    throw new Error('Invalid traceId format.');
  }
  const file = path.join(traceRoot, `${traceId}.jsonl`);
  await stat(file);
  const { totalEvents, events: allEvents } = await readTraceEvents(file);
  const capped = Math.max(1, Math.min(limit, 500));
  return {
    traceId,
    totalEvents,
    summary: summarizeTraceEvents(allEvents),
    events: allEvents.slice(-capped),
  };
}
