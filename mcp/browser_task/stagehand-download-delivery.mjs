import { access, copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeDownloadFilename(name, fallback = 'download') {
  const base = path.basename(String(name || '').trim()).replace(/[\0<>:"/\\|?*]+/g, '_').trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base;
}

export async function allocateUniquePath(targetDir, preferredName) {
  const safeName = sanitizeDownloadFilename(preferredName);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let index = 0; index < 1000; index += 1) {
    const candidateName = index === 0 ? safeName : `${stem} (${index})${ext}`;
    const candidatePath = path.join(targetDir, candidateName);
    if (!await fileExists(candidatePath)) return candidatePath;
  }
  throw new Error('Could not allocate a unique download filename.');
}

/**
 * 将 Chrome 落盘到默认下载目录的文件原子搬运到任务指定的 downloadDir。
 * - 已在目标目录内时原地保留，不做冗余 IO；
 * - 目标同名文件已存在时自动追加 " (n)" 后缀，绝不覆盖已有文件；
 * - 跨分区遇到 EXDEV 时退化为 copyFile + unlink。
 */
export async function deliverDownloadedFile(sourcePath, targetDir, preferredName) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
    throw new Error('sourcePath must be an absolute path.');
  }
  if (typeof targetDir !== 'string' || !path.isAbsolute(targetDir)) {
    throw new Error('targetDir must be an absolute path.');
  }
  const normalizedSource = path.resolve(sourcePath);
  const normalizedDir = path.resolve(targetDir);
  await mkdir(normalizedDir, { recursive: true });

  if (path.dirname(normalizedSource).toLowerCase() === normalizedDir.toLowerCase()) {
    const info = await stat(normalizedSource);
    return { path: normalizedSource, bytes: info.size, moved: false };
  }

  const fileName = preferredName || path.basename(normalizedSource);
  const destPath = await allocateUniquePath(normalizedDir, fileName);
  try {
    await rename(normalizedSource, destPath);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    await copyFile(normalizedSource, destPath);
    await unlink(normalizedSource).catch(() => {});
  }
  const info = await stat(destPath);
  return { path: destPath, bytes: info.size, moved: true };
}
