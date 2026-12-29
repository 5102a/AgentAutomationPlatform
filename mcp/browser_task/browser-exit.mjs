import path from 'node:path';
import { tmpdir } from 'node:os';

// stagehand-win runs in a disposable stdio process. Capture the actual local
// Chrome handle before Stagehand starts so PID recycling is never evidence.
let launchedBrowser;
export function observeBrowserSpawn(command, args, child, env = process.env) {
  if (!env.BENCH_CHROME_DATA || !env.BENCH_CHROME || !child?.pid || !Array.isArray(args)) return;
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (normalize(command) !== normalize(env.BENCH_CHROME)) return;
  const stagehand = args.includes('--user-data-dir=' + env.BENCH_CHROME_DATA)
    && args.some(arg => arg.startsWith('--remote-debugging-port='));
  const pipe = args.includes('--remote-debugging-pipe') && args.some(arg =>
    arg.startsWith('--user-data-dir=' + path.join(tmpdir(), 'playwright_chromiumdev_profile-')));
  if (!stagehand && !pipe) return;
  launchedBrowser = child;
  // Chrome helpers can inherit the pipes and delay Node's close event after the browser has exited.
  if (pipe && child.stdio) child.once('exit', () => {
    const drain = setTimeout(() => {
      for (const stream of child.stdio) stream?.destroy();
    }, 250);
    drain.unref();
    child.once('close', () => clearTimeout(drain));
  });
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = exited => {
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

export async function closeLaunchedBrowser(resources, child = launchedBrowser, timeoutMs = 2000) {
  let race = false, forced = false;
  // Only the worker's own disposable Chrome may be stopped if graceful shutdown stalls.
  const guard = child && process.platform !== 'win32' && setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) forced = child.kill('SIGKILL');
  }, 4000);
  try {
    await resources.browser.close();
  } catch (error) {
    // Stagehand sends Browser.close, then calls taskkill /T while Chrome is
    // exiting. A failing taskkill alone proves neither success nor failure.
    if (child && error.code === 255 && error.message === 'taskkill exited with code 255') {
      race = true;
    } else if (resources.laneRelay) {
      await resources.laneRelay.closeBrowser();
    } else {
      throw error;
    }
  } finally {
    clearTimeout(guard);
  }
  if (child && !await waitForExit(child, timeoutMs)) {
    throw new Error('Chrome exit not confirmed for the owned browser process.');
  }
  return { status: 'closed', ...(child && { processExited: true }), ...(forced && { forced }), ...(race && { reconciled: 'taskkill_exit_255' }) };
}
