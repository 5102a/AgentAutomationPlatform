import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { getCachedAapRuntimeVersion } from '../shared/aap-version.mjs';
import { readTailJsonlEntries } from '../shared/trace-index.mjs';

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

export function browserFailure(code, stage, message, mode, action, effect = 'not_dispatched') {
  return { code, stage, message, effect, recovery: { mode, action } };
}

export function safeTraceUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    return { origin: url.origin, pathId: hash(url.pathname).slice(0, 16) };
  } catch {
    return undefined;
  }
}

// 操作恢复账本专用：带 fsync，保证崩溃后写状态一致性
async function appendDurable(file, entry) {
  const handle = await open(file, 'a', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// 普通轨迹与索引写入：免 fsync，避免 Windows NTFS 上每步多耗 5-20ms
async function appendTraceLine(file, entry) {
  await appendFile(file, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export async function createBrowserTrace(root, meta = {}) {
  const id = randomUUID();
  const directory = path.join(root, 'traces');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, id + '.jsonl');
  let indexed = false;
  const record = (event, fields = {}) => appendTraceLine(file, { event, ...fields });
  await record('trace_started', { ...browserTraceVersionFields(meta), ...meta });
  return {
    id,
    record,
    markIndexed: () => { indexed = true; },
    isIndexed: () => indexed,
  };
}

export async function readBrowserTrace(root, id) {
  const raw = await readFile(path.join(root, 'traces', id + '.jsonl'), 'utf8');
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const events = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      // 忽略异常断电导致的残缺单行，避免整个 Trace 读取接口瘫痪
    }
  }
  return events;
}

export async function appendBrowserTraceIndex(root, entry) {
  const directory = path.join(root, 'traces');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'index.jsonl');
  await appendTraceLine(file, { ...browserTraceVersionFields(entry), ...entry });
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

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function lastOperationEntry(file) {
  try {
    const raw = (await readFile(file, 'utf8')).trim();
    if (!raw) return undefined;
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const tail = lines.at(-1);
    try {
      return JSON.parse(tail);
    } catch {
      // 尾行截断意味着崩溃可能发生在持久化 dispatching 期间，绝不能当未派发，保守进入对账态
      let prevBinding;
      for (let i = lines.length - 2; i >= 0; i -= 1) {
        try {
          const prev = JSON.parse(lines[i]);
          if (prev?.binding) { prevBinding = prev.binding; break; }
        } catch {}
      }
      return { state: 'dispatching', ...(prevBinding ? { binding: prevBinding } : {}), corruptTail: true };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function openBrowserOperation(root, { goal, startUrl, session, provider, operation, laneHeaders, laneUrlPrefixes, selectedSession }, trace) {
  const target = [startUrl, session ?? 'auto', provider ?? null];
  const key = hash(operation ? ['declared', operation.id] : ['implicit', goal, ...target]);
  const lane = laneHeaders && ['lane', selectedSession ? [selectedSession.name, selectedSession.profileDirectoryName] : 'isolated', laneHeaders, ...(laneUrlPrefixes ? [laneUrlPrefixes] : [])];
  const binding = hash(operation ? [...target, goal, operation.statusUrl ?? null, ...(lane ? [lane] : [])] : target);
  const directory = path.join(root, 'operations');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, key + '.jsonl');
  const lock = file + '.lock';
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await readFile(lock, 'utf8').then(JSON.parse).catch(() => null);
    let stopped = false;
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0); } catch (probe) { stopped = probe.code === 'ESRCH'; }
    }
    const failure = browserFailure(stopped ? 'OPERATION_INTERRUPTED' : 'OPERATION_BUSY', 'dispatch',
      stopped ? 'The MCP process stopped while it owned this operation.' : 'Another request owns this operation.',
      stopped ? 'human' : 'agent',
      stopped ? 'Inspect the original trace and verify the operation with the business system before clearing the stale local lock.'
        : 'Wait for the existing owner to finish, then check the original trace before retrying.', 'unknown');
    const last = stopped && operation ? await lastOperationEntry(file).catch(() => null) : null;
    const reconcileInterrupted = last?.binding === binding && ['applied', 'dispatching', 'cleanup_unverified'].includes(last.state);
    return { error: { ...failure, previousTraceId: owner?.traceId }, reconcileInterrupted };
  }
  const close = () => unlink(lock);
  try {
    // The exclusive lock file represents ownership; an interrupted task need not keep its handle open.
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, traceId: trace.id }));
      await handle.sync();
    } finally {
      await handle.close();
    }
    let last = await lastOperationEntry(file);
    if (last && last.binding !== binding) {
      await close();
      return { error: browserFailure('OPERATION_ID_CONFLICT', 'dispatch', 'This operation ID is bound to a different browser target or status URL.',
        'human', 'Check the operation identity and its original status URL before changing either.') };
    }
    const set = async (state, fields = {}) => {
      const entry = { state, binding, traceId: trace.id, ...fields };
      await appendDurable(file, entry);
      last = entry;
    };
    return { last: () => last, set, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function readOperationStatus(operation, signal, laneHeaders, { retries = 2 } = {}) {
  // 对账端点是"暂时连不上"还是"连上了但状态未定"，语义完全不同：
  // 前者重试几次通常就恢复，后者才需要升级人工。此前两者都返回 unknown，
  // 于是网络抖动一次就把任务推给人工，而它本来完全可以自愈。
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
    // signal 可能不存在（独立对账调用、测试、恢复路径）。直接把它塞进
    // AbortSignal.any 会抛 TypeError，再被下面的 catch 吞成 STATUS_UNREACHABLE——
    // 表现为"对账端点永远连不上"，比真正的网络故障更难排查。
    const signals = [AbortSignal.timeout(5000)];
    if (signal instanceof AbortSignal) signals.unshift(signal);
    const response = await fetch(operation.statusUrl, {
      method: 'GET', redirect: 'error', cache: 'no-store',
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
