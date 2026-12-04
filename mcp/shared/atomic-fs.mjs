import { randomUUID } from 'node:crypto';
import { appendFile, copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const WIN_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithWinRetry(src, dest, maxAttempts = 5) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      if (process.platform === 'win32' && WIN_RETRY_CODES.has(err?.code) && i + 1 < maxAttempts) {
        await sleep(25 * (2 ** i));
        continue;
      }
      throw err;
    }
  }
}

/**
 * 统一原子写盘原语：
 * tmp(wx, 0o600) → write → fsync → rename（含 Windows 重试）；
 * 若 backupLastGood=true，在覆写已存在文件前保留 <file>.last-good，用于损坏自愈。
 */
export async function atomicWriteText(targetPath, content, { backupLastGood = false, mode = 0o600 } = {}) {
  const abs = path.resolve(targetPath);
  const dir = path.dirname(abs);
  await mkdir(dir, { recursive: true });
  if (backupLastGood) {
    await copyFile(abs, `${abs}.last-good`).catch(() => {});
  }
  const tmp = path.join(dir, `.${path.basename(abs)}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`);
  const fh = await open(tmp, 'wx', mode);
  try {
    await fh.writeFile(content, 'utf8');
    await fh.sync().catch(() => {});
  } finally {
    await fh.close();
  }
  try {
    await renameWithWinRetry(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function atomicWriteJson(targetPath, data, { backupLastGood = true, pretty = true } = {}) {
  const text = pretty ? `${JSON.stringify(data, null, 2)}\n` : `${JSON.stringify(data)}\n`;
  await atomicWriteText(targetPath, text, { backupLastGood });
}

/**
 * 确定性损坏隔离：重命名为 <file>.corrupt.<ts>.<rand> 并追加 .quarantine.jsonl 审计记录。
 */
export async function quarantineCorruptFile(filePath, { reason = 'corrupt', quarantineLogDir } = {}) {
  const abs = path.resolve(filePath);
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15) + 'Z';
  const corruptPath = `${abs}.corrupt.${stamp}.${randomUUID().slice(0, 4)}`;
  try {
    await renameWithWinRetry(abs, corruptPath);
  } catch {
    return null;
  }
  if (quarantineLogDir) {
    await mkdir(quarantineLogDir, { recursive: true }).catch(() => {});
    const logLine = `${JSON.stringify({ ts: new Date().toISOString(), original: abs, quarantined: corruptPath, reason })}\n`;
    await appendFile(path.join(quarantineLogDir, '.quarantine.jsonl'), logLine, 'utf8').catch(() => {});
  }
  return corruptPath;
}

/**
 * 读取支持 N-1 / N+1 双向热回滚兼容的版本化 JSON：
 * - 缺省视为 { schemaVersion: 1, minReaderVersion: 1 }；
 * - 若 minReaderVersion > maxSupportedVersion：返回 { ok: false, code: 'SCHEMA_TOO_NEW' }，绝不静默清零；
 * - 若 JSON 损坏且存在 .last-good 且允许回退：隔离原文件并自动恢复 .last-good。
 */
export async function readVersionedJson(filePath, {
  maxSupportedVersion = 1,
  quarantineOnCorrupt = false,
  quarantineLogDir,
  fallbackLastGood = true,
} = {}) {
  const abs = path.resolve(filePath);
  const parseAndCheck = raw => {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root JSON value must be an object');
    }
    const schemaVersion = typeof parsed.schemaVersion === 'number' && Number.isInteger(parsed.schemaVersion)
      ? parsed.schemaVersion
      : 1;
    const minReaderVersion = typeof parsed.minReaderVersion === 'number' && Number.isInteger(parsed.minReaderVersion)
      ? parsed.minReaderVersion
      : 1;
    if (minReaderVersion > maxSupportedVersion) {
      return {
        ok: false,
        code: 'SCHEMA_TOO_NEW',
        schemaVersion,
        minReaderVersion,
        error: `File requires reader >= v${minReaderVersion}, current runtime supports <= v${maxSupportedVersion}.`,
      };
    }
    return {
      ok: true,
      data: parsed,
      schemaVersion,
      minReaderVersion,
      forwardCompatMode: schemaVersion > maxSupportedVersion,
    };
  };

  let raw;
  try {
    raw = await readFile(abs, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, missing: true, data: null, schemaVersion: 1, minReaderVersion: 1, forwardCompatMode: false };
    throw err;
  }

  try {
    return parseAndCheck(raw);
  } catch (parseErr) {
    const quarantinedPath = quarantineOnCorrupt
      ? await quarantineCorruptFile(abs, { reason: String(parseErr?.message || parseErr), quarantineLogDir })
      : null;
    if (fallbackLastGood) {
      const backupRaw = await readFile(`${abs}.last-good`, 'utf8').catch(() => null);
      if (backupRaw !== null) {
        try {
          const recovered = parseAndCheck(backupRaw);
          if (recovered.ok) {
            return { ...recovered, recoveredFromLastGood: true, quarantinedPath };
          }
        } catch {}
      }
    }
    return {
      ok: false,
      code: 'CORRUPT_JSON',
      error: String(parseErr?.message || parseErr),
      quarantinedPath,
    };
  }
}

/**
 * 保留未知字段与高版本号的合并写回辅助：
 * 在 N+1 回滚到 N 时，绝不把高版本 schemaVersion 降级，也不抹杀未知字段。
 */
export function mergePreservingEnvelope(existingRaw, patch, { currentSchemaVersion = 1, minReaderVersion = 1 } = {}) {
  const base = existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw) ? existingRaw : {};
  const existingSchema = typeof base.schemaVersion === 'number' ? base.schemaVersion : currentSchemaVersion;
  const existingMin = typeof base.minReaderVersion === 'number' ? base.minReaderVersion : minReaderVersion;
  return {
    ...base,
    ...patch,
    schemaVersion: Math.max(existingSchema, currentSchemaVersion),
    minReaderVersion: Math.max(existingMin, minReaderVersion),
  };
}

/**
 * 逐行容错读取 JSONL，跳过损坏/半写行并统计跳过次数。
 */
export async function readJsonlTolerant(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { entries: [], corruptLines: 0, lastLineCorrupt: false };
    throw err;
  }
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  const entries = [];
  let corruptLines = 0;
  let lastLineCorrupt = false;
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') entries.push(parsed);
      else {
        corruptLines += 1;
        if (i === lines.length - 1) lastLineCorrupt = true;
      }
    } catch {
      corruptLines += 1;
      if (i === lines.length - 1) lastLineCorrupt = true;
    }
  }
  return { entries, corruptLines, lastLineCorrupt };
}
