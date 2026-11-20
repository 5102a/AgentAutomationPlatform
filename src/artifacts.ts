import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Check } from 'typebox/value';
import { uuid } from './contracts.ts';

export function artifactName(id: string) {
  if (!Check(uuid, id)) throw new Error('无效的产物 ID。');
  return `${id}.mp4`;
}

export async function fileSha256(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}
