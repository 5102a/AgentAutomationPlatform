import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { getCachedAapRuntimeVersion } from '../shared/aap-version.mjs';
import {
  diagnoseSingleTrace,
  summarizeTraceEvents as sharedSummarizeTraceEvents,
} from '../shared/trace-engine.mjs';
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
  return sharedSummarizeTraceEvents(events, { domain: 'desktop' });
}

export async function createDesktopTrace(traceRoot, meta = {}) {
  const id = `cu_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const file = path.join(traceRoot, `${id}.jsonl`);
  const recordedEvents = [];
  const versionFields = { ...desktopTraceVersionFields(meta), ...meta };
  let indexed = false;
  let stampedFirstEvent = true;

  const startEntry = await appendTraceEvent(file, {
    event: 'trace_started',
    domain: 'desktop',
    ...versionFields,
  });
  recordedEvents.push(startEntry);

  return {
    id,
    file,
    markIndexed: () => { indexed = true; },
    isIndexed: () => indexed,
    async record(event, data = {}) {
      const shouldStamp = !stampedFirstEvent;
      stampedFirstEvent = true;
      const entry = await appendTraceEvent(file, {
        event,
        ...(shouldStamp ? versionFields : {}),
        ...data,
      });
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
  const summary = summarizeTraceEvents(allEvents);
  return {
    traceId,
    totalEvents,
    summary,
    diagnosis: diagnoseSingleTrace(allEvents, summary),
    events: allEvents.slice(-capped),
  };
}
