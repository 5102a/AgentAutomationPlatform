import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Check } from 'typebox/value';
import { uuid } from './contracts.ts';

export type ArtifactExtension = 'mp4' | 'json';

export function artifactName(id: string, extension: ArtifactExtension = 'mp4') {
  if (!Check(uuid, id)) throw new Error('无效的产物 ID。');
  return `${id}.${extension}`;
}

// The persisted task workflow decides the deliverable format. Unknown/legacy
// tasks keep the historical ACP .mp4 path instead of probing the directory.
export function artifactExtension(workflow: string): ArtifactExtension {
  return workflow === 'local.jsonl-summary.v1' ? 'json' : 'mp4';
}

export async function fileSha256(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

// Callers that know the task workflow pass the fixed extension so the route can
// never pick an unrelated same-id file. Without an extension the historical
// .mp4-first lookup remains available for legacy callers and old tasks.
export async function artifactFile(dir: string, id: string, extension?: ArtifactExtension) {
  if (!Check(uuid, id)) return null;
  const extensions = extension ? [extension] : (['mp4', 'json'] as const);
  for (const candidate of extensions) {
    const name = artifactName(id, candidate);
    const path = join(dir, name);
    if (await stat(path).then(file => file.isFile(), () => false)) {
      return { path, name, extension: candidate };
    }
  }
  return null;
}
