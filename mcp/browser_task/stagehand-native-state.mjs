import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const nativeHostName = 'com.aap.stagehand';
export function nativeFiles(configFile, provider) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(provider)) throw new Error('Invalid Stagehand provider name.');
  const prefix = path.join(path.dirname(configFile), 'stagehand-native-' + provider);
  return { pairing: prefix + '.json', endpoint: prefix + '.endpoint.json' };
}
export async function readState(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('Invalid Stagehand state file: ' + path.basename(filename));
    throw error;
  }
}
export async function writeState(filename, data, exclusive = false) {
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    if (exclusive) await link(temp, filename);
    else await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
}
