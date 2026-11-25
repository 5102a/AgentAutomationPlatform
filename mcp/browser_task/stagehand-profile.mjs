import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile as read, rename as move, rm as remove, writeFile as write } from 'node:fs/promises';
import { createRequire, Module } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
export const pairedStagehandVersion = '3.7.4';

export async function profileBinding(config) {
  if (!/^Profile \d+$|^Default$/.test(config.profileDirectoryName)) throw new Error('Invalid Chrome profile directory.');
  const token = (await read(config.tokenFile, 'utf8')).trim();
  if (!/^[a-zA-Z0-9_-]{20,160}$/.test(token)) throw new Error('Browser extension pairing token is missing or invalid.');
  const file = config.tokenFile + '.stagehand.json';
  const record = {
    version: 1, provider: config.name, profile: config.profileDirectoryName,
    credentialHash: createHash('sha256').update(token).digest('hex'),
  };
  return { token, file, record };
}

export async function hasStagehandBinding(config) {
  const { file, record } = await profileBinding(config);
  const saved = await read(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!saved) return false;
  const binding = JSON.parse(saved);
  if (Object.keys(record).some(key => binding[key] !== record[key])) {
    throw new Error('The Stagehand profile or extension credential changed. Pair the registered provider again.');
  }
  return true;
}

export async function saveStagehandBinding({ file, record }) {
  const pending = file + '.' + randomUUID() + '.tmp';
  try {
    await write(pending, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
    await move(pending, file);
  } finally {
    await remove(pending, { force: true });
  }
}

let Relay;
function loadRelay() {
  if (Relay) return Relay;
  const playwright = createRequire(require.resolve('@playwright/mcp/package.json'));
  const core = playwright.resolve('playwright-core/package.json');
  const filename = path.join(path.dirname(core), 'lib', 'coreBundle.js');
  const source = readFileSync(filename, 'utf8');
  // shortcut: the pinned Playwright MCP relay is private, replace when it exports the extension transport.
  if (require('@playwright/mcp/package.json').version !== '0.0.86'
      || require(core).version !== '1.66.0-alpha-2026-11-18'
      || !source.includes('var init_cdpRelay = __esm(') || !source.includes('CDPRelayServer = class')) {
    throw new Error('Unsupported Playwright extension transport version.');
  }
  const bundle = new Module(filename);
  bundle.filename = filename;
  bundle.paths = Module._nodeModulePaths(path.dirname(filename));
  bundle._compile(source + '\ninit_cdpRelay(); module.exports.AapExtensionRelay = CDPRelayServer;\n', filename);
  return Relay = bundle.exports.AapExtensionRelay;
}

export async function createStagehandRuntime(cdpUrl) {
  const { Stagehand } = await import('@aap/stagehand-paired');
  return new Stagehand({
    env: 'LOCAL', disablePino: true, verbose: 0, disableAPI: true,
    llmClient: { modelName: 'deepseek-v4.1-flash', async createChatCompletion() { throw new Error('Use the AAP agent model for inference.'); } },
    localBrowserLaunchOptions: { cdpUrl: cdpUrl },
  });
}

export async function connectStagehandProfile(config, token, { signal = AbortSignal.timeout(25_000) } = {}) {
  const Transport = loadRelay();
  const relay = new Transport('chrome', config.chromeExecutable, undefined, config.profileDirectoryName, config.background);
  relay._token = token;
  const forward = relay._handleCDPCommand.bind(relay);
  const tabs = () => [...(relay._browser?._tabSessions.values() ?? [])];
  let approvalTabId;
  if (!token) {
    const accept = relay._handleExtensionConnection.bind(relay);
    relay._handleExtensionConnection = socket => {
      const existing = relay._browser;
      accept(socket);
      if (existing || !relay._browser) return;
      const model = relay._browser;
      const onEvent = model._onExtensionEvent.bind(model);
      model._onExtensionEvent = event => {
        if (event.method === 'chrome.tabs.onCreated') {
          const [tab] = event.params;
          if ([tab.url, tab.pendingUrl].some(value => {
            try {
              const url = new URL(value);
              return url.origin === 'null' && url.protocol === 'chrome-extension:'
                && url.host === 'mmlmfjhmonkocbjadbfplnigmagldckm' && url.pathname === '/connect.html'
                && url.searchParams.get('mcpRelayUrl') === relay.extensionEndpoint();
            } catch { return false; }
          })) approvalTabId = tab.id;
        }
        onEvent(event);
      };
    };
  }
  relay._handleCDPCommand = (method, params, session) => {
    if (method === 'Browser.close') return {};
    if (!session && method === 'Target.setDiscoverTargets') return {};
    if (!session && method === 'Target.getTargets') return { targetInfos: tabs().map(tab => tab.targetInfo).filter(Boolean) };
    if (!session && method === 'Target.attachToTarget') {
      const existing = tabs().find(tab => tab.targetInfo?.targetId === params?.targetId);
      if (!existing) throw new Error('Target is outside this browser task.');
      return { sessionId: existing.sessionId };
    }
    return forward(method, params, session);
  };
  let stage;
  let verifiedTab = false;
  let cleanup;
  const finish = (keepOpen = false) => cleanup ??= (async () => {
    const owned = tabs();
    try {
      if (!token) {
        if (approvalTabId === undefined) return { status: 'not-opened' };
        await relay._browser._extension.send('chrome.tabs.remove', [approvalTabId]);
        return { status: 'closed' };
      }
      if (!owned.length) return { status: 'not-opened' };
      if (!verifiedTab) return { status: 'unverified' };
      if (keepOpen) return { status: 'kept' };
      for (const tab of owned.reverse()) {
        const result = await forward('Target.closeTarget', { targetId: tab.targetInfo?.targetId });
        if (!result?.success) return { status: 'unverified' };
      }
      return { status: 'closed' };
    } catch {
      return { status: 'unverified' };
    } finally {
      relay.stop();
      await stage?.close().catch(() => {});
    }
  })();
  let cancel;
  try {
    signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    await Promise.race([(async () => {
      await relay.start();
      signal.throwIfAborted();
      const endpoint = new URL(relay.cdpEndpoint());
      if (endpoint.protocol !== 'ws:' || !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
        throw new Error('The browser extension relay must listen on loopback.');
      }
      await relay.establishExtensionConnection((token ? 'AAP Stagehand' : 'AAP Stagehand 配对') + ' (' + config.name + ')');
      signal.throwIfAborted();
      if (!token) return;
      stage = await createStagehandRuntime(endpoint.href);
      await stage.init();
    })(), aborted]);
    if (!token) return { finish };
    const pages = stage.context.pages();
    if (pages.length !== 1 || tabs().length !== 1 || pages[0].url() !== 'about:blank') {
      throw new Error('The browser extension did not allocate a fresh task tab.');
    }
    verifiedTab = true;
    return { page: pages[0], finish };
  } catch (error) {
    await finish();
    const message = String(error.message || error);
    throw new Error((token ? message.replaceAll(token, '[redacted]') : message).replace(/chrome-extension:\/\/\S+/g, '[pairing page]'));
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}
