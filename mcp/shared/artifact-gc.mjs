import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * 轻量过期临时产物清理（截图、录屏临时帧目录、遗留任务工作目录）：
 * - 严格按前缀/目录白名单过滤，绝不误删非目标文件；
 * - 单次有条目上限且吞掉单条 IO 误差，适合服务启动时后台异步执行。
 */
export async function pruneExpiredArtifacts({
  targets = [],
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
  maxDelete = 200,
  nowMs = Date.now(),
} = {}) {
  let deleted = 0;
  for (const target of targets) {
    if (deleted >= maxDelete) break;
    const dir = target?.dir;
    if (typeof dir !== 'string' || !dir) continue;
    const prefixes = Array.isArray(target.prefixes) ? target.prefixes : null;
    const extensions = Array.isArray(target.extensions) ? target.extensions : null;
    const ageLimit = Number.isFinite(target.maxAgeMs) ? target.maxAgeMs : maxAgeMs;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (deleted >= maxDelete) break;
      const name = entry.name;
      if (prefixes && !prefixes.some(prefix => name.startsWith(prefix))) continue;
      if (extensions && !extensions.some(ext => name.endsWith(ext))) continue;
      const fullPath = path.join(dir, name);
      const info = await stat(fullPath).catch(() => null);
      if (!info) continue;
      if (nowMs - info.mtimeMs < ageLimit) continue;
      await rm(fullPath, { recursive: true, force: true }).catch(() => {});
      deleted += 1;
    }
  }
  return { deleted };
}
