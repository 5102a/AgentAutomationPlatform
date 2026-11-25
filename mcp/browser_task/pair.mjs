import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { resolveDefaultChrome } from './platform.mjs';
import { connectStagehandProfile, profileBinding, saveStagehandBinding } from './stagehand-profile.mjs';

const configFile = process.env.AAP_BROWSER_TASK_CONFIG || path.join(homedir(), '.local', 'share', 'aap', 'mcp', 'browser_task', 'local.json');
const local = JSON.parse(await readFile(configFile, 'utf8'));
const provider = local.browserProviders?.find(item => item.name === process.argv[2] && item.enabled !== false);
if (!provider) throw new Error('Pass the name of an enabled browser provider.');
const chromeExecutable = local.chromeExecutable || resolveDefaultChrome();
if (!chromeExecutable) throw new Error('Chrome executable not found. Configure chromeExecutable in local.json.');
const config = {
  ...provider, chromeExecutable, tokenFile: path.resolve(path.dirname(configFile), provider.tokenFile),
};
const binding = await profileBinding(config);
let session;
try {
  console.log('Waiting for one approval in Chrome: ' + config.name);
  session = await connectStagehandProfile(config, undefined, { signal: AbortSignal.timeout(240_000) });
  await session.finish();
  session = await connectStagehandProfile({ ...config, background: true }, binding.token);
  if ((await session.finish()).status !== 'closed') throw new Error('Could not confirm closure of the verification tab.');
  await saveStagehandBinding(binding);
  console.log('Stagehand paired with ' + config.name + ' (' + config.profileDirectoryName + ').');
} finally {
  await session?.finish();
}
