import { observeBrowserSpawn } from './browser-exit.mjs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (process.platform === 'win32' && command === 'taskkill'
      && process.env.BROWSER_TASK_PYTHONW && process.env.BROWSER_TASK_BRIDGE) {
    return spawn(process.env.BROWSER_TASK_PYTHONW, [
      process.env.BROWSER_TASK_BRIDGE,
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ...args,
    ], { ...options, windowsHide: true });
  }
  const child = spawn(command, args, { ...options, windowsHide: true });
  if (process.platform === 'win32') observeBrowserSpawn(command, args, child);
  return child;
};
syncBuiltinESMExports();
await (process.argv.includes('--aap-read-only')
  ? import('./browser-read-only.mjs')
  : import('./stagehand/facade/stdio-server.js'));
