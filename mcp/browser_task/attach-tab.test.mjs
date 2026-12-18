import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  assertAttachTabStartUrlCompatible,
  classifyTabAttachability,
  normalizeAttachTab,
  resolveAttachTabTarget,
  selectMatchingBrowserTabs,
} from './attach-tab.mjs';

const browserTaskDir = fileURLToPath(new URL('./', import.meta.url));
const serverEntry = path.join(browserTaskDir, 'server.mjs');

test('attach-tab normalization & attachability classification', () => {
  assert.equal(normalizeAttachTab(undefined), null);
  assert.equal(normalizeAttachTab(null), null);
  assert.equal(normalizeAttachTab(false), null);
  assert.deepEqual(normalizeAttachTab(42), { tabId: 42 });
  assert.deepEqual(normalizeAttachTab('active'), { active: true });
  assert.deepEqual(normalizeAttachTab(' ACTIVE '), { active: true });
  assert.deepEqual(
    normalizeAttachTab({ urlContains: 'form', titleContains: 'Apply', windowId: 3 }),
    { urlContains: 'form', titleContains: 'Apply', windowId: 3 },
  );

  assert.throws(() => normalizeAttachTab(-1), /INVALID_ATTACH_TAB/);
  assert.throws(() => normalizeAttachTab('latest'), /INVALID_ATTACH_TAB/);
  assert.throws(() => normalizeAttachTab({}), /INVALID_ATTACH_TAB/);
  assert.throws(() => normalizeAttachTab({ active: false }), /INVALID_ATTACH_TAB/);
  assert.throws(() => normalizeAttachTab({ tabId: 1, badKey: true }), /INVALID_ATTACH_TAB/);

  assert.deepEqual(classifyTabAttachability({ id: 1, url: 'https://app.example.test/form' }), { attachable: true, reason: null });
  assert.deepEqual(classifyTabAttachability({ id: 2, url: 'chrome://extensions' }), { attachable: false, reason: 'non_http_url' });
  assert.deepEqual(classifyTabAttachability({ id: 3, url: 'https://chromewebstore.google.com/detail/abc' }), { attachable: false, reason: 'chrome_web_store_restricted' });
});

test('selectMatchingBrowserTabs handles exact tabId, active, url/title matching, AAP exclusion, ambiguity and conflicts', () => {
  const tabs = [
    {
      provider: 'work',
      tabId: 10,
      windowId: 1,
      index: 0,
      active: false,
      inFocusedWindow: true,
      title: 'Draft Form',
      url: 'https://app.example.test/draft-form?id=1',
      groupId: 77,
      groupTitle: 'MyWork',
      inAapGroup: false,
      attachedByAap: false,
      debuggerAttached: false,
      attachable: true,
    },
    {
      provider: 'work',
      tabId: 11,
      windowId: 1,
      index: 1,
      active: true,
      inFocusedWindow: true,
      title: 'Active Order Page',
      url: 'https://app.example.test/orders/99',
      groupId: -1,
      inAapGroup: false,
      attachedByAap: false,
      debuggerAttached: false,
      attachable: true,
    },
    {
      provider: 'work',
      tabId: 12,
      windowId: 1,
      index: 2,
      active: false,
      inFocusedWindow: true,
      title: 'AAP Internal Tab',
      url: 'https://app.example.test/draft-form?id=aap',
      groupId: 88,
      groupTitle: 'AAP',
      inAapGroup: true,
      attachedByAap: false,
      debuggerAttached: false,
      attachable: true,
    },
    {
      provider: 'work',
      tabId: 13,
      windowId: 1,
      index: 3,
      active: false,
      inFocusedWindow: true,
      title: 'Extensions',
      url: 'chrome://extensions',
      groupId: -1,
      inAapGroup: false,
      attachedByAap: false,
      debuggerAttached: false,
      attachable: false,
      unattachableReason: 'non_http_url',
    },
    {
      provider: 'work',
      tabId: 14,
      windowId: 1,
      index: 4,
      active: false,
      inFocusedWindow: true,
      title: 'DevTools Open',
      url: 'https://app.example.test/debug',
      groupId: -1,
      inAapGroup: false,
      attachedByAap: false,
      debuggerAttached: true,
      attachable: false,
      unattachableReason: 'debugger_attached',
    },
  ];

  // Exact tabId
  const byId = selectMatchingBrowserTabs(tabs, 10);
  assert.equal(byId.ok, true);
  assert.equal(byId.tab.tabId, 10);

  // Active tab
  const byActive = selectMatchingBrowserTabs(tabs, 'active');
  assert.equal(byActive.ok, true);
  assert.equal(byActive.tab.tabId, 11);

  // urlContains automatically skips AAP group tab (12) so only user tab (10) matches
  const byUrl = selectMatchingBrowserTabs(tabs, { urlContains: 'draft-form' });
  assert.equal(byUrl.ok, true);
  assert.equal(byUrl.tab.tabId, 10);

  // Ambiguous match returns ATTACH_TAB_AMBIGUOUS with candidates
  const amb = selectMatchingBrowserTabs(tabs, { urlContains: 'app.example.test' });
  assert.equal(amb.ok, false);
  assert.equal(amb.code, 'ATTACH_TAB_AMBIGUOUS');
  assert.equal(amb.candidates.length, 2);

  // Restricted URL rejected
  const restricted = selectMatchingBrowserTabs(tabs, 13);
  assert.equal(restricted.ok, false);
  assert.equal(restricted.code, 'ATTACH_TAB_UNSUPPORTED');

  // Debugger already attached rejected
  const busy = selectMatchingBrowserTabs(tabs, 14);
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'ATTACH_TAB_BUSY');

  // Missing tab returns candidates
  const missing = selectMatchingBrowserTabs(tabs, 999);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'ATTACH_TAB_NOT_FOUND');
  assert.ok(missing.candidates.length >= 2);
});

test('resolveAttachTabTarget resolves across online profiles and guards startUrl origin mismatch', async () => {
  const providers = [
    { name: 'work', transport: 'stagehand-native', default: true, enabled: true, origins: ['https://app.example.test'] },
    { name: 'personal', transport: 'stagehand-native', enabled: true, origins: ['https://shop.example.test'] },
  ];
  const tabsByProvider = {
    work: [
      { tabId: 21, windowId: 1, index: 0, active: true, inFocusedWindow: true, title: 'Work Draft', url: 'https://app.example.test/form?draft=1', inAapGroup: false, attachedByAap: false, debuggerAttached: false, attachable: true },
    ],
    personal: [
      { tabId: 35, windowId: 2, index: 0, active: true, inFocusedWindow: false, title: 'Cart', url: 'https://shop.example.test/cart', inAapGroup: false, attachedByAap: false, debuggerAttached: false, attachable: true },
    ],
  };

  const resolved = await resolveAttachTabTarget({
    attachTab: { urlContains: 'shop.example.test/cart' },
    providers,
    probeProvider: async () => true,
    listTabsForProvider: async p => ({ tabs: tabsByProvider[p.name] }),
  });
  assert.equal(resolved.selected.name, 'personal');
  assert.equal(resolved.attachTab.tabId, 35);
  assert.equal(resolved.liveUrl, 'https://shop.example.test/cart');

  assert.doesNotThrow(() => assertAttachTabStartUrlCompatible('https://app.example.test/form?draft=1', 'https://app.example.test/form', 21));
  assert.throws(
    () => assertAttachTabStartUrlCompatible('https://app.example.test/form?draft=1', 'https://other.example.test/form', 21),
    err => err?.code === 'ATTACH_TAB_URL_MISMATCH',
  );
});

async function startMockGateway() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const userMsg = body.messages?.[0]?.content;
    const promptText = typeof userMsg === 'string'
      ? userMsg
      : Array.isArray(userMsg)
        ? userMsg.map(p => p?.text || '').join('\n')
        : '';
    const match = /\[USER_TAB=(\d+)\s+GOTO=(\d+)\s+DRAFT=([^\]]+)\]/.exec(promptText);
    const payload = {
      completed: true,
      answer: match
        ? { tabId: Number(match[1]), gotoCount: Number(match[2]), draftValue: match[3] }
        : 'done',
      sources: ['https://app.example.test/form?draft=half-filled'],
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_attach_' + Date.now(),
      type: 'message',
      role: 'assistant',
      model: body.model || 'claude-sonnet-4-5',
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 90, output_tokens: 35 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/messages`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

test('MCP browser_tabs & attachTab across browser_task, browser_extract, browser_inspect, and browser_batch operate in-place with zero reload and detach cleanly', { timeout: 60_000 }, async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-attach-tab-'));
  const gateway = await startMockGateway();
  const configFile = path.join(workDir, 'local.json');
  const hookFile = path.join(workDir, 'mock-attach-hook.mjs');

  await writeFile(configFile, JSON.stringify({
    gatewayUrl: gateway.url,
    model: 'claude-sonnet-4-5',
    allowEmptyAuth: true,
    browserProviders: [
      {
        name: 'work',
        displayName: 'Work Chrome',
        transport: 'stagehand-native',
        profileDirectoryName: 'Profile 1',
        default: true,
        enabled: true,
        origins: ['https://app.example.test'],
      },
    ],
  }));

  await writeFile(hookFile, `
import { registerHooks } from 'node:module';

const mockClientCode = \`
const OPEN_TABS = [
  {
    tabId: 42,
    windowId: 1,
    index: 2,
    active: true,
    pinned: false,
    inFocusedWindow: true,
    title: 'Application Form (Draft)',
    url: 'https://app.example.test/form?draft=half-filled',
    groupId: 9,
    groupTitle: 'UserGroup',
    inAapGroup: false,
    attachedByAap: false,
    debuggerAttached: false,
    attachable: true,
  },
  {
    tabId: 43,
    windowId: 1,
    index: 3,
    active: false,
    pinned: false,
    inFocusedWindow: true,
    title: 'Internal AAP Tab',
    url: 'https://app.example.test/aap-bg',
    groupId: 10,
    groupTitle: 'AAP',
    inAapGroup: true,
    attachedByAap: false,
    debuggerAttached: false,
    attachable: true,
  },
];

export async function probeNativeProvider() {
  return { reachable: true, reason: 'ready' };
}
export async function notifyNativeProviderHeaderSync() {
  return { synced: true, pushed: true };
}
export async function readNativeBinding(config) {
  return { version: 1, provider: config.name, profile: config.profileDirectoryName, instance: '00000000-0000-4000-8000-000000000001', token: 'a'.repeat(64) };
}
export async function listNativeBrowserTabs() {
  return { ok: true, provider: 'work', focusedWindowId: 1, tabs: OPEN_TABS };
}
export async function connectStagehandNative(config) {
  const isAttach = Boolean(config.attachTab);
  const tabMeta = isAttach ? OPEN_TABS.find(t => t.tabId === config.attachTab.tabId) : null;
  let currentUrl = isAttach ? (tabMeta?.url || 'https://app.example.test/form?draft=half-filled') : 'about:blank';
  let gotoCount = 0;
  let closed = false;
  let draftValue = 'Alice_already_filled';
  const page = {
    url: () => currentUrl,
    goto: async url => {
      gotoCount += 1;
      currentUrl = url;
      return { status: 200 };
    },
    waitForLoadState: async () => {},
    sendCDP: async (method) => {
      if (method === 'Page.captureScreenshot') {
        // 1x1 PNG
        return { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
      }
      return {};
    },
    evaluate: async (fn, arg) => {
      if (fn.name === 'controlInPage') return { seq: 0 };
      if (typeof fn === 'string') {
        return { currentUrl, readyState: 'complete', hasMainContent: true };
      }
      const src = String(fn);
      if (src.includes('location.href') && !src.includes('totalTextChars')) return currentUrl;
      if (src.includes('totalTextChars')) {
        return {
          title: 'Application Form (Draft)',
          url: currentUrl,
          text: 'Draft field: ' + draftValue + ' | goto=' + gotoCount,
          truncated: false,
          totalTextChars: 40,
          matches: {},
        };
      }
      if (src.includes('accessGate') && src.includes('alerts')) {
        return { alerts: [], dialogs: [] };
      }
      if (arg && typeof arg === 'object' && arg.op === 'read') {
        return { ok: true, matched: 1, text: draftValue, value: draftValue };
      }
      if (src.includes('querySelectorAll') && src.includes('innerText')) {
        return { ok: true, value: draftValue, text: draftValue };
      }
      return { ok: true, currentUrl, draftValue };
    },
    snapshot: async () => ({
      xpathMap: {},
      urlMap: {},
      formattedTree: '[USER_TAB=' + (tabMeta?.tabId ?? 0) + ' GOTO=' + gotoCount + ' DRAFT=' + draftValue + ']\\\\n[0-1] textbox Name val="' + draftValue + '"',
    }),
  };
  return {
    page,
    userOwned: isAttach,
    attachedTab: isAttach ? { ...tabMeta, userOwned: true } : null,
    isTransportClosed: () => (closed ? 'closed' : null),
    getDiagnostics: async () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] }),
    finish: async (keepOpen = false) => {
      closed = true;
      return { status: isAttach ? 'detached' : (keepOpen ? 'kept' : 'closed') };
    },
  };
}
\`;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('browser_task')) {
      return {
        url: 'data:text/javascript;charset=utf-8,' + encodeURIComponent(mockClientCode),
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});
`);

  const client = new Client({ name: 'attach-tab-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', pathToFileURL(hookFile).href, serverEntry],
    cwd: browserTaskDir,
    stderr: 'pipe',
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_BROWSER_TASK_CONFIG: configFile,
      AAP_GATEWAY_AUTH_TOKEN: '',
    },
  });

  t.after(async () => {
    await client.close().catch(() => {});
    await gateway.close().catch(() => {});
    await rm(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {});
  });

  await client.connect(transport);

  // 1) browser_tabs excludes AAP group by default and includes it when includeAapGroup=true
  const listed = await client.callTool({ name: 'browser_tabs', arguments: {} });
  assert.equal(listed.isError, undefined, listed.content?.[0]?.text);
  assert.equal(listed.structuredContent.count, 1);
  assert.equal(listed.structuredContent.tabs[0].tabId, 42);
  assert.equal(listed.structuredContent.tabs[0].groupTitle, 'UserGroup');

  const listedAll = await client.callTool({ name: 'browser_tabs', arguments: { includeAapGroup: true } });
  assert.equal(listedAll.structuredContent.count, 2);

  // 2) browser_task with attachTab by exact tabId and NO startUrl -> 0 goto reload, detached cleanly
  const r1 = await client.callTool({
    name: 'browser_task',
    arguments: {
      goal: '继续填写当前表单剩余字段',
      attachTab: 42,
    },
  });
  assert.equal(r1.isError, undefined, r1.content?.[0]?.text);
  assert.deepEqual(r1.structuredContent.answer, { tabId: 42, gotoCount: 0, draftValue: 'Alice_already_filled' });
  assert.equal(r1.structuredContent.tabCleanup?.status, 'detached');
  assert.equal(r1.structuredContent.attachedTab?.tabId, 42);
  assert.equal(r1.structuredContent.attachedTab?.userOwned, true);

  // 3) browser_task with attachTab="active" + keepSession=true -> follow-up sessionId -> keepSession=false detaches (never closes!)
  const r2 = await client.callTool({
    name: 'browser_task',
    arguments: {
      goal: '检查已填表单并保持会话',
      attachTab: 'active',
      keepSession: true,
    },
  });
  assert.equal(r2.isError, undefined, r2.content?.[0]?.text);
  const keptSessionId = r2.structuredContent.sessionId;
  assert.ok(keptSessionId?.startsWith('tab_'));
  assert.equal(r2.structuredContent.tabCleanup?.status, 'kept_alive');

  const r3 = await client.callTool({
    name: 'browser_task',
    arguments: {
      goal: '完成最后一步并释放附着',
      sessionId: keptSessionId,
      keepSession: false,
    },
  });
  assert.equal(r3.isError, undefined, r3.content?.[0]?.text);
  assert.equal(r3.structuredContent.tabCleanup?.status, 'detached');
  assert.equal(r3.structuredContent.answer.gotoCount, 0);

  // 4) browser_task with attachTab + mismatched startUrl fails closed with ATTACH_TAB_URL_MISMATCH
  const mismatch = await client.callTool({
    name: 'browser_task',
    arguments: {
      goal: '检查表单',
      attachTab: 42,
      startUrl: 'https://other.example.test/page',
    },
  });
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.structuredContent?.error?.code, 'ATTACH_TAB_URL_MISMATCH');

  // 5) Conflict guards: attachTab + isolated / attachTab + parallel > 1
  const isoErr = await client.callTool({
    name: 'browser_task',
    arguments: { goal: '读页面', attachTab: 42, session: 'isolated' },
  });
  assert.equal(isoErr.isError, true);
  assert.equal(isoErr.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');

  const parErr = await client.callTool({
    name: 'browser_task',
    arguments: { goal: '读页面', attachTab: 42, mode: 'readonly', parallel: { instances: 2, strategy: 'verify' } },
  });
  assert.equal(parErr.isError, true);
  assert.equal(parErr.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');

  // 6) browser_extract with attachTab={ urlContains } operates in-place with gotoMs=0 and detaches
  const ext = await client.callTool({
    name: 'browser_extract',
    arguments: { attachTab: { urlContains: 'draft=half-filled' } },
  });
  assert.equal(ext.isError, undefined, ext.content?.[0]?.text);
  assert.match(ext.structuredContent.text, /Alice_already_filled/);
  assert.match(ext.structuredContent.text, /goto=0/);
  assert.equal(ext.structuredContent.attachedTab?.tabId, 42);
  assert.equal(ext.structuredContent.tabCleanup?.status, 'detached');

  // 7) browser_inspect with attachTab operates in-place and detaches
  const insp = await client.callTool({
    name: 'browser_inspect',
    arguments: { attachTab: { titleContains: 'Application Form' }, captureScreenshot: false },
  });
  assert.equal(insp.isError, undefined, insp.content?.[0]?.text);
  assert.equal(insp.structuredContent.url, 'https://app.example.test/form?draft=half-filled');
  assert.equal(insp.structuredContent.attachedTab?.tabId, 42);
  assert.equal(insp.structuredContent.tabCleanup?.status, 'detached');

  // 8) browser_batch with attachTab + clearOriginStorage is rejected; normal attachTab runs in-place
  const clearErr = await client.callTool({
    name: 'browser_batch',
    arguments: {
      attachTab: 42,
      clearOriginStorage: true,
      steps: [{ op: 'wait', ms: 50 }],
    },
  });
  assert.equal(clearErr.isError, true);
  assert.equal(clearErr.structuredContent?.code, 'INVALID_EXECUTION_SCOPE');

  const batchOk = await client.callTool({
    name: 'browser_batch',
    arguments: {
      attachTab: 42,
      steps: [{ op: 'wait', ms: 50 }],
    },
  });
  assert.equal(batchOk.isError, undefined, batchOk.content?.[0]?.text);
  assert.equal(batchOk.structuredContent.attachedTab?.tabId, 42);
  assert.equal(batchOk.structuredContent.tabCleanup?.status, 'detached');
  assert.equal(batchOk.structuredContent.timings?.gotoMs, 0);
});
