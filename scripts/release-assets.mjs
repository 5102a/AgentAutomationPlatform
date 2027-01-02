// Pure preflight decisions. No network or publication on import.
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyBundle } from './aap-bundle.mjs';

export function verifiedRun(runs, sha) {
  const run = runs.filter(item => item.event === 'push' && item.head_branch === 'main' && item.head_sha === sha)
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (!run || run.status !== 'completed' || run.conclusion !== 'success') throw new Error('Missing successful main CI for tag commit');
  return run.id;
}

export function requireJobs(jobs) {
  for (const name of ['Build, Harness & Tests (Node 22)', 'Build, Harness & Tests (Node 24)',
    'macOS desktop helper build & cargo tests', 'Windows process tree and update regressions']) {
    const job = jobs.find(item => item.name === name);
    if (job?.conclusion !== 'success') throw new Error('Missing successful job: ' + name);
  }
}

export function pendingAssets(local, remote) {
  const pending = [];
  for (const [name, digest] of local) {
    const asset = remote.find(item => item.name === name);
    if (!asset) pending.push(name);
    else if (asset.state !== 'uploaded' || asset.digest !== 'sha256:' + digest) {
      throw new Error('Refusing to replace or assume the contents of ' + name);
    }
  }
  return pending;
}

export async function planAssets(dir, tag, sha, remote) {
  const { manifest } = await verifyBundle(dir, { release: tag, gitSha: sha });
  const c = manifest.components;
  const entries = [c.cli, ...Object.values(c.mcp), ...Object.values(c.extension), ...Object.values(c.skill)];
  const local = new Map(entries.map(item => [item.asset, item.sha256]));
  if (local.size !== entries.length) throw new Error('Duplicate release asset name');
  local.set('release-manifest.json', createHash('sha256').update(await readFile(join(dir, 'release-manifest.json'))).digest('hex'));
  if ((await readdir(dir)).some(name => !local.has(name))) throw new Error('Unexpected release artifact');
  return pendingAssets(local, remote);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, file] = process.argv.slice(2);
  const data = JSON.parse(await readFile(file, 'utf8'));
  const { TAG, COMMIT } = process.env;
  if (mode === 'run') console.log(verifiedRun(data.workflow_runs, COMMIT));
  else if (mode === 'jobs') requireJobs(data.jobs);
  else if (mode === 'assets') {
    for (const name of await planAssets('dist-release', TAG, COMMIT, data)) console.log('dist-release/' + name);
  } else throw new Error('Unknown release check');
}
