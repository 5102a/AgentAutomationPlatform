import { lstat, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  resolveBrowserConfigPath,
  resolveBrowserTracesDir,
  resolveComputerConfigPath,
  resolveComputerTracesDir,
  resolveHubTracesDir,
  resolveRuntimeTracesDir,
} from './aap-paths.mjs';
import { readTailJsonlEntries } from './trace-index.mjs';
import { atomicWriteText } from './atomic-fs.mjs';
import { acquireCrossProcessLease } from './cross-process-lease.mjs';

/**
 * 生成 Browser / Desktop 共用的默认滚动 GC 目标配置（单一权威来源，供 doctor 与两端 MCP 复用）。
 */
export function buildDefaultGcTargets({
  browserRoot,
  computerRoot,
  hubTracesDir,
  runtimeTracesDir,
  includeTmp = false,
  env,
} = {}) {
  const effectiveBrowserRoot = browserRoot ?? (env ? path.dirname(resolveBrowserConfigPath(env)) : undefined);
  const effectiveComputerRoot = computerRoot ?? (env ? path.dirname(resolveComputerConfigPath(env)) : undefined);
  const effectiveBrowserTracesDir = browserRoot
    ? path.join(browserRoot, 'browser-recovery', 'traces')
    : (env ? resolveBrowserTracesDir(env) : undefined);
  const effectiveComputerTracesDir = computerRoot
    ? path.join(computerRoot, 'traces')
    : (env ? resolveComputerTracesDir(env) : undefined);
  const effectiveHubTracesDir = hubTracesDir ?? (env ? resolveHubTracesDir(env) : undefined);
  const effectiveRuntimeTracesDir = runtimeTracesDir ?? (env ? resolveRuntimeTracesDir(env) : undefined);

  const targets = [];
  if (effectiveBrowserRoot) {
    targets.push(
      { dir: path.join(effectiveBrowserRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: path.join(effectiveBrowserRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: path.join(effectiveBrowserRoot, 'screenshots'), prefixes: ['review-'], extensions: ['.json', '.md'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 64 * 1024 * 1024 },
      { dir: path.join(effectiveBrowserRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: effectiveBrowserTracesDir, extensions: ['.jsonl'], excludeNames: ['index.jsonl'], prioritizeFailures: true, maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    );
  }
  if (effectiveComputerRoot) {
    targets.push(
      { dir: path.join(effectiveComputerRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: path.join(effectiveComputerRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: path.join(effectiveComputerRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: effectiveComputerTracesDir, extensions: ['.jsonl'], excludeNames: ['index.jsonl'], prioritizeFailures: true, maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    );
  }
  if (effectiveHubTracesDir) {
    targets.push(
      { dir: effectiveHubTracesDir, extensions: ['.jsonl'], excludeNames: ['index.jsonl'], prioritizeFailures: true, maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 800, maxBytes: 150 * 1024 * 1024 },
    );
  }
  if (effectiveRuntimeTracesDir) {
    targets.push(
      { dir: effectiveRuntimeTracesDir, extensions: ['.jsonl'], excludeNames: ['events.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 100, maxBytes: 50 * 1024 * 1024 },
    );
  }
  if (includeTmp) {
    targets.push({ dir: tmpdir(), prefixes: ['local-browser-task-'], maxAgeMs: 6 * 3600 * 1000 });
  }
  return targets;
}

const MAX_DIR_DEPTH = 32;

async function estimateEntryBytes(fullPath, info, depth = 0) {
  if (!info || info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.size || 0;
  if (depth >= MAX_DIR_DEPTH) return 0;
  let total = 0;
  const children = await readdir(fullPath, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    if (child.isSymbolicLink()) continue;
    const childPath = path.join(fullPath, child.name);
    const childInfo = await lstat(childPath).catch(() => null);
    if (!childInfo || childInfo.isSymbolicLink()) continue;
    total += childInfo.isDirectory()
      ? await estimateEntryBytes(childPath, childInfo, depth + 1)
      : (childInfo.size || 0);
  }
  return total;
}

/**
 * 过期与超配额产物滚动清理（截图、录屏及帧目录、MCP 轨迹明细、遗留任务工作目录）：
 * - 支持 TTL（maxAgeMs）、条目上限（maxFiles）与字节上限（maxBytes）三锁控制；
 * - 严格按 prefixes / extensions / excludeNames 过滤，绝不误删白名单文件；
 * - 按最旧 mtime 优先淘汰，适合启动延迟与常驻空闲周期巡检。
 */
export async function pruneExpiredArtifacts({
  targets = [],
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
  maxDelete = 2000,
  dryRun = false,
  nowMs = Date.now(),
} = {}) {
  let deleted = 0;
  let freedBytes = 0;
  const deletedPaths = [];

  for (const target of targets) {
    if (deleted >= maxDelete) break;
    const dir = target?.dir;
    if (typeof dir !== 'string' || !dir) continue;
    const prefixes = Array.isArray(target.prefixes) ? target.prefixes : null;
    const extensions = Array.isArray(target.extensions) ? target.extensions : null;
    const excludeNames = new Set(Array.isArray(target.excludeNames) ? target.excludeNames : []);
    const ageLimit = Number.isFinite(target.maxAgeMs) ? target.maxAgeMs : maxAgeMs;
    const maxBytes = Number.isFinite(target.maxBytes) && target.maxBytes > 0 ? target.maxBytes : null;
    const maxFiles = Number.isFinite(target.maxFiles) && target.maxFiles > 0 ? target.maxFiles : null;

    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const matched = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (excludeNames.has(name)) continue;
      if (prefixes && !prefixes.some(prefix => name.startsWith(prefix))) continue;
      if (extensions && !extensions.some(ext => name.endsWith(ext))) continue;
      const fullPath = path.join(dir, name);
      const info = await lstat(fullPath).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      const bytes = (maxBytes !== null || dryRun) ? await estimateEntryBytes(fullPath, info) : (info.size || 0);
      matched.push({ fullPath, mtimeMs: info.mtimeMs, bytes, rmFailed: false });
    }

    // 最旧优先排序
    matched.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const remaining = [];

    // 1. 先按 TTL 淘汰
    for (const item of matched) {
      if (deleted < maxDelete && nowMs - item.mtimeMs >= ageLimit) {
        let removed = true;
        if (!dryRun) {
          try {
            await rm(item.fullPath, { recursive: true, force: true });
          } catch {
            removed = false;
          }
        }
        if (removed) {
          deleted += 1;
          freedBytes += item.bytes;
          deletedPaths.push(item.fullPath);
        } else {
          item.rmFailed = true;
          remaining.push(item);
        }
      } else {
        remaining.push(item);
      }
    }

    // 2. TTL 为硬上限。容量不足时优先淘汰普通记录，同级仍按时间排序。
    let totalBytes = remaining.reduce((sum, item) => sum + item.bytes, 0);
    let keptCount = remaining.length;
    if (target.prioritizeFailures && ((maxFiles && keptCount > maxFiles) || (maxBytes && totalBytes > maxBytes))) {
      const index = path.join(dir, 'index.jsonl');
      const info = await lstat(index).catch(() => null);
      if (info?.isFile()) {
        const present = new Set(remaining.map(item => path.basename(item.fullPath)));
        const workflows = new Map();
        const { entries } = await readTailJsonlEntries(index, {
          limit: 500, maxTailBytes: 4 * 1024 * 1024,
          filter: row => {
            if (row.ok !== true || row.status && row.status !== 'ok'
                || row.completionStatus && row.completionStatus !== 'verified' || /unknown|pending|uncertain/i.test(row.effect)) return true;
            if (row.recipeName || !/^[a-f0-9]{64}$/.test(row.workflowHash)) return false;
            const target = row.targetApp || row.focusedApp || row.url?.origin || row.origin;
            if (!target) return false;
            const key = JSON.stringify([row.domain, row.tool, target, row.workflowHash]);
            const group = workflows.get(key) ?? { runs: new Set() };
            const name = row.traceId + '.jsonl';
            if (!group.sample && present.has(name)) group.sample = name;
            group.runs.add(/^browser_implicit:/.test(row.operationId) ? row.traceId : row.operationId || row.traceId);
            workflows.set(key, group);
            return false;
          },
        }).catch(() => ({ entries: [] }));
        const priority = new Map(entries.map(row => [row.traceId + '.jsonl',
          /unknown|pending|uncertain/i.test(row.effect) || row.completionStatus && row.completionStatus !== 'verified' ? 3 : 1]));
        // Reserve at most 5% within the existing hard caps, one recent sample per frequent workflow.
        let slots = Math.min(25, Math.floor((maxFiles ?? keptCount) / 20));
        for (const { runs, sample } of workflows.values()) {
          if (!slots) break;
          if (runs.size < 3 || !sample || priority.has(sample)) continue;
          priority.set(sample, 2);
          slots--;
        }
        const rank = item => priority.get(path.basename(item.fullPath)) ?? 0;
        remaining.sort((a, b) => rank(a) - rank(b));
      }
    }
    for (const item of remaining) {
      if (deleted >= maxDelete) break;
      if (item.rmFailed) continue;
      const overFiles = maxFiles !== null && keptCount > maxFiles;
      const overBytes = maxBytes !== null && totalBytes > maxBytes;
      if (!overFiles && !overBytes) break;
      let removed = true;
      if (!dryRun) {
        try {
          await rm(item.fullPath, { recursive: true, force: true });
        } catch {
          removed = false;
        }
      }
      if (removed) {
        deleted += 1;
        keptCount -= 1;
        totalBytes -= item.bytes;
        freedBytes += item.bytes;
        deletedPaths.push(item.fullPath);
      }
    }
  }

  return { deleted, freedBytes, deletedPaths };
}

/**
 * 流式分块读取 JSONL 尾部最近 keepLines 条非空行并统计总行数，避免全量读盘 OOM 及静默清零。
 */
async function readJsonlTailLinesChunked(filePath, keepCount) {
  const CHUNK_SIZE = 64 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const decoder = new StringDecoder('utf8');
  const ring = [];
  let totalLines = 0;
  let carry = '';

  const pushLine = rawLine => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    totalLines += 1;
    ring.push(rawLine.replace(/\r$/, ''));
    if (ring.length > keepCount) ring.shift();
  };

  const fh = await open(filePath, 'r');
  try {
    let offset = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK_SIZE, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      carry += decoder.write(buf.subarray(0, bytesRead));
      let nl;
      while ((nl = carry.indexOf('\n')) !== -1) {
        pushLine(carry.slice(0, nl));
        carry = carry.slice(nl + 1);
      }
    }
    carry += decoder.end();
    if (carry.length > 0) pushLine(carry);
  } finally {
    await fh.close();
  }
  return { totalLines, kept: ring };
}

/**
 * 原子轮转超大 JSONL 索引文件（如 index.jsonl / history.jsonl），仅保留最近 keepLines 行，防止长期 OOM。
 */
export async function rotateJsonlIfOversized(filePath, {
  maxBytes = 10 * 1024 * 1024,
  keepLines = 5000,
  dryRun = false,
  env = process.env,
} = {}) {
  const preInfo = await lstat(filePath).catch(() => null);
  if (!preInfo || !preInfo.isFile() || preInfo.isSymbolicLink() || preInfo.size <= maxBytes) {
    return { rotated: false, beforeBytes: preInfo?.size ?? 0, afterBytes: preInfo?.size ?? 0 };
  }
  let lease = null;
  if (!dryRun) {
    try {
      lease = await acquireCrossProcessLease({
        scope: 'jsonl_rotate',
        key: path.resolve(filePath),
        purpose: 'rotate_oversized_jsonl',
        ttlMs: 30_000,
        waitTimeoutMs: 0,
        env,
      });
    } catch (err) {
      if (err?.code === 'RESOURCE_LEASE_BUSY') {
        return { rotated: false, skipped: 'busy', beforeBytes: preInfo.size, afterBytes: preInfo.size };
      }
      throw err;
    }
  }
  try {
    const info = await lstat(filePath).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size <= maxBytes) {
      return { rotated: false, beforeBytes: info?.size ?? 0, afterBytes: info?.size ?? 0 };
    }
    const keepCount = Math.max(1, Number(keepLines) || 5000);
    let totalLines;
    let kept;
    try {
      ({ totalLines, kept } = await readJsonlTailLinesChunked(filePath, keepCount));
    } catch (err) {
      return {
        rotated: false,
        beforeBytes: info.size,
        afterBytes: info.size,
        error: String(err?.message || err),
      };
    }
    if (info.size > 0 && kept.length === 0) {
      return {
        rotated: false,
        beforeBytes: info.size,
        afterBytes: info.size,
        error: 'Refusing to truncate non-empty JSONL file with zero parsed lines.',
      };
    }
    const nextText = `${kept.join('\n')}\n`;
    const afterBytes = Buffer.byteLength(nextText, 'utf8');
    if (!dryRun) {
      await atomicWriteText(filePath, nextText, { backupLastGood: false });
    }
    return { rotated: true, beforeBytes: info.size, afterBytes, droppedLines: Math.max(0, totalLines - kept.length) };
  } finally {
    await lease?.release().catch(() => {});
  }
}
