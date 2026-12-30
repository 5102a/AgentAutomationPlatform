import { appendFile, lstat, mkdir, open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { compileRecipeArtifactFromTraceEvents } from './recipe-compiler.mjs';
import path from 'node:path';
import { readJsonlTolerant } from './atomic-fs.mjs';

const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;

/**
 * 统一脱敏轨迹事件追加（免 fsync，统一写 ts 字段）。
 */
export async function appendTraceEvent(filePath, entry) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const record = { ts: new Date().toISOString(), ...entry };
  await appendFile(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return record;
}

// Indexing and promotion must agree on which evidence is replayable.
export async function readRecipeEvidence(file, domain) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 512 * 1024) return null;
  const { events, corruptLines } = await readTraceEvents(file);
  if (corruptLines || events.some(ev => ev.ok === false || ev.dryRun)) return null;
  const artifact = compileRecipeArtifactFromTraceEvents(events, { domain });
  return artifact.steps.length && artifact.skeletonHash && artifact.quality?.promotionEligible ? artifact : null;
}

/**
 * 统一跨端索引追加（Browser / Desktop 共用同一契约：ts, traceId, domain, tool, ok, elapsedMs, aapVersion...）。
 */
export async function appendTraceIndex(indexPath, { workflowGoal, ...entry }) {
  if (entry.domain !== 'hub' && entry.ok && !entry.recipeName && /^(browser|desktop)_(task|batch)$/.test(entry.tool)
      && /^[a-zA-Z0-9_-]{8,80}$/.test(entry.traceId)) {
    // 只从完整的小轨迹取可回放骨架。缺证仍写索引，不晋升。
    try {
      const file = path.join(path.dirname(indexPath), entry.traceId + '.jsonl');
      const artifact = await readRecipeEvidence(file, entry.domain);
      if (artifact) {
        const coords = artifact.steps.map(s => [s.x, s.y, s.endX, s.endY]);
        const workflowHash = createHash('sha256').update(JSON.stringify([artifact.skeletonHash, coords, workflowGoal ?? entry.goal])).digest('hex');
        entry = { ...entry, workflowHash };
      }
    } catch { /* best effort, never block the index write */ }
  }
  await mkdir(path.dirname(indexPath), { recursive: true, mode: 0o700 });
  const record = { ts: new Date().toISOString(), ...entry };
  await appendFile(indexPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  return record;
}

/**
 * 容错读取单条轨迹文件（跳过断电半写行，绝不因尾行截断瘫痪）。
 */
export async function readTraceEvents(filePath, { limit } = {}) {
  const { entries, corruptLines } = await readJsonlTolerant(filePath);
  const events = typeof limit === 'number' && limit > 0 ? entries.slice(-limit) : entries;
  return { totalEvents: entries.length, events, corruptLines };
}

/**
 * 以 O(1) 尾部窗口读取 JSONL 索引文件，避免随着长期运行 index.jsonl 膨胀而全量读取解析。
 * 返回按时间倒序（最新在前）的匹配条目与总数统计。
 */
export async function readTailJsonlEntries(filePath, {
  limit = 30,
  maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
  filter = () => true,
} = {}) {
  let raw = '';
  let startOffset = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fileSize;
    try {
      const info = await stat(filePath);
      fileSize = info.size;
    } catch (err) {
      if (err?.code === 'ENOENT') return { total: 0, entries: [] };
      throw err;
    }
    if (fileSize === 0) return { total: 0, entries: [] };

    const bytesToRead = Math.min(fileSize, maxTailBytes);
    startOffset = fileSize - bytesToRead;
    const buf = Buffer.alloc(bytesToRead);
    const handle = await open(filePath, 'r');
    let totalRead = 0;
    try {
      while (totalRead < bytesToRead) {
        const { bytesRead } = await handle.read(buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
    } finally {
      await handle.close();
    }
    // 文件在 stat 与 read 之间被并发轮转截断时重试一次，避免返回空结果或读取脏堆内存
    if (totalRead === 0 && startOffset > 0 && attempt === 0) {
      continue;
    }
    raw = buf.subarray(0, totalRead).toString('utf8');
    break;
  }
  // 若从文件中间开始读，丢弃首行可能截断的不完整 JSON 片段
  if (startOffset > 0) {
    const firstNl = raw.indexOf('\n');
    raw = firstNl >= 0 ? raw.slice(firstNl + 1) : '';
  }

  const matched = [];
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      if (filter(item)) matched.push(item);
    } catch {
      // 跳过损坏行
    }
  }
  const capped = Math.max(1, Math.min(500, Number(limit) || 30));
  return {
    total: matched.length,
    entries: matched.slice(0, capped),
  };
}
