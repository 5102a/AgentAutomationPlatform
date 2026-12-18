import path from 'node:path';

// stagehand-win runs in a disposable stdio process. Capture the actual local
// Chrome handle before Stagehand starts so PID recycling is never evidence.
let launchedBrowser;
export function observeBrowserSpawn(command, args, child, env = process.env) {
  if (!env.BENCH_CHROME_DATA || !env.BENCH_CHROME || !child?.pid || !Array.isArray(args)) return;
  const normalize = value => path.win32.resolve(value).toLowerCase();
  if (normalize(command) !== normalize(env.BENCH_CHROME)
      || !args.includes('--user-data-dir=' + env.BENCH_CHROME_DATA)
      || !args.some(arg => arg.startsWith('--remote-debugging-port='))) return;
  launchedBrowser = child;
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
  let race = false;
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
  }
  if (child && !await waitForExit(child, timeoutMs)) {
    throw new Error('Chrome exit not confirmed for the owned browser process.');
  }
  return { status: 'closed', ...(child && { processExited: true }), ...(race && { reconciled: 'taskkill_exit_255' }) };
}
