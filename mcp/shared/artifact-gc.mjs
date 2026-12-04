import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { atomicWriteText } from './atomic-fs.mjs';

/**
 * 生成 Browser / Desktop 共用的默认滚动 GC 目标配置（单一权威来源，供 doctor 与两端 MCP 复用）。
 */
export function buildDefaultGcTargets({ browserRoot, computerRoot, hubTracesDir, runtimeTracesDir, includeTmp = false } = {}) {
  const targets = [];
  if (browserRoot) {
    targets.push(
      { dir: path.join(browserRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: path.join(browserRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: path.join(browserRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: path.join(browserRoot, 'browser-recovery', 'traces'), extensions: ['.jsonl'], excludeNames: ['index.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    );
  }
  if (computerRoot) {
    targets.push(
      { dir: path.join(computerRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: path.join(computerRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: path.join(computerRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: path.join(computerRoot, 'traces'), extensions: ['.jsonl'], excludeNames: ['index.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    );
  }
  if (hubTracesDir) {
    targets.push(
      { dir: hubTracesDir, extensions: ['.jsonl'], excludeNames: ['index.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 800, maxBytes: 150 * 1024 * 1024 },
    );
  }
  if (runtimeTracesDir) {
    targets.push(
      { dir: runtimeTracesDir, extensions: ['.jsonl'], excludeNames: ['events.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 100, maxBytes: 50 * 1024 * 1024 },
    );
  }
  if (includeTmp) {
    targets.push({ dir: tmpdir(), prefixes: ['local-browser-task-'], maxAgeMs: 6 * 3600 * 1000 });
  }
  return targets;
}

async function estimateEntryBytes(fullPath, info) {
  if (!info.isDirectory()) return info.size || 0;
  let total = 0;
  const children = await readdir(fullPath, { withFileTypes: true }).catch(() => []);
  for (const child of children) {
    const childPath = path.join(fullPath, child.name);
    const childInfo = await stat(childPath).catch(() => null);
    if (!childInfo) continue;
    total += childInfo.isDirectory() ? await estimateEntryBytes(childPath, childInfo) : (childInfo.size || 0);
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
      const name = entry.name;
      if (excludeNames.has(name)) continue;
      if (prefixes && !prefixes.some(prefix => name.startsWith(prefix))) continue;
      if (extensions && !extensions.some(ext => name.endsWith(ext))) continue;
      const fullPath = path.join(dir, name);
      const info = await stat(fullPath).catch(() => null);
      if (!info) continue;
      const bytes = (maxBytes !== null || dryRun) ? await estimateEntryBytes(fullPath, info) : (info.size || 0);
      matched.push({ fullPath, mtimeMs: info.mtimeMs, bytes });
    }

    // 最旧优先排序
    matched.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const remaining = [];

    // 1. 先按 TTL 淘汰
    for (const item of matched) {
      if (deleted < maxDelete && nowMs - item.mtimeMs >= ageLimit) {
        if (!dryRun) await rm(item.fullPath, { recursive: true, force: true }).catch(() => {});
        deleted += 1;
        freedBytes += item.bytes;
        deletedPaths.push(item.fullPath);
      } else {
        remaining.push(item);
      }
    }

    // 2. 再按条目数和字节上限从最旧开始淘汰
    let totalBytes = remaining.reduce((sum, item) => sum + item.bytes, 0);
    let keptCount = remaining.length;
    for (const item of remaining) {
      if (deleted >= maxDelete) break;
      const overFiles = maxFiles !== null && keptCount > maxFiles;
      const overBytes = maxBytes !== null && totalBytes > maxBytes;
      if (!overFiles && !overBytes) break;
      if (!dryRun) await rm(item.fullPath, { recursive: true, force: true }).catch(() => {});
      deleted += 1;
      keptCount -= 1;
      totalBytes -= item.bytes;
      freedBytes += item.bytes;
      deletedPaths.push(item.fullPath);
    }
  }

  return { deleted, freedBytes, deletedPaths };
}

/**
 * 原子轮转超大 JSONL 索引文件（如 index.jsonl / history.jsonl），仅保留最近 keepLines 行，防止长期 OOM。
 */
export async function rotateJsonlIfOversized(filePath, {
  maxBytes = 10 * 1024 * 1024,
  keepLines = 5000,
  dryRun = false,
} = {}) {
  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile() || info.size <= maxBytes) {
    return { rotated: false, beforeBytes: info?.size ?? 0, afterBytes: info?.size ?? 0 };
  }
  const raw = await readFile(filePath, 'utf8').catch(() => '');
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const kept = lines.slice(-Math.max(1, keepLines));
  const nextText = kept.length > 0 ? `${kept.join('\n')}\n` : '';
  const afterBytes = Buffer.byteLength(nextText, 'utf8');
  if (!dryRun) {
    await atomicWriteText(filePath, nextText, { backupLastGood: false });
  }
  return { rotated: true, beforeBytes: info.size, afterBytes, droppedLines: Math.max(0, lines.length - kept.length) };
}
