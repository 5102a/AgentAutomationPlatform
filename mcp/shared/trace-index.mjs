import { open, stat } from 'node:fs/promises';

const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;

/**
 * 以 O(1) 尾部窗口读取 JSONL 索引文件，避免随着长期运行 index.jsonl 膨胀而全量读取解析。
 * 返回按时间倒序（最新在前）的匹配条目与总数统计。
 */
export async function readTailJsonlEntries(filePath, {
  limit = 30,
  maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
  filter = () => true,
} = {}) {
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
  const startOffset = fileSize - bytesToRead;
  const buf = Buffer.allocUnsafe(bytesToRead);
  const handle = await open(filePath, 'r');
  try {
    await handle.read(buf, 0, bytesToRead, startOffset);
  } finally {
    await handle.close();
  }

  let raw = buf.toString('utf8');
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
  const capped = Math.max(1, Math.min(200, Number(limit) || 30));
  return {
    total: matched.length,
    entries: matched.slice(0, capped),
  };
}
