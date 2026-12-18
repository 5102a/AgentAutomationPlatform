import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const browserTaskDir = fileURLToPath(new URL('./', import.meta.url));
const serverEntry = path.join(browserTaskDir, 'server.mjs');

async function startMockGateway() {
  let mode = 'ok';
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
    const tabMatch = /\[TAB=(\d+)\s+GOTO=(\d+)\s+URL=([^\]]+)\]/.exec(promptText);
    const payload = mode === 'fail'
      ? { completed: false, answer: 'Upload still in progress (simulated failure)' }
      : {
          completed: true,
          answer: tabMatch
            ? { tab: Number(tabMatch[1]), gotoCount: Number(tabMatch[2]), url: tabMatch[3] }
            : 'done',
          sources: tabMatch ? [tabMatch[3]] : [],
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_test_' + Date.now(),
      type: 'message',
      role: 'assistant',
      model: body.model || 'claude-sonnet-4-5',
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 40 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/messages`,
    setMode(next) { mode = next; },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

test('browser_task resident tab sessions: default 180s TTL, custom TTL, zero-reload reuse, failure preservation, explicit close, and Fail-Closed guards', { timeout: 60_000 }, async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-bt-session-'));
  const gateway = await startMockGateway();
  const configFile = path.join(workDir, 'local.json');
  const hookFile = path.join(workDir, 'mock-native-hook.mjs');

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
        origins: ['https://studio.example.test'],
      },
      {
        name: 'other',
        displayName: 'Other Chrome',
        transport: 'stagehand-native',
        profileDirectoryName: 'Profile 2',
        enabled: true,
        origins: ['https://other.example.test'],
      },
    ],
  }));

  await writeFile(hookFile, `
import { registerHooks } from 'node:module';

const mockClientCode = \`
let nextTabSeq = 0;
export async function probeNativeProvider() {
  return { reachable: true, reason: 'ready' };
}
export async function notifyNativeProviderHeaderSync() {
  return { synced: true, pushed: true };
}
export async function listNativeBrowserTabs() {
  return { ok: true, provider: 'work', focusedWindowId: 1, tabs: [] };
}
export async function readNativeBinding(config) {
  return { version: 1, provider: config.name, profile: config.profileDirectoryName, instance: '00000000-0000-4000-8000-000000000001', token: 'a'.repeat(64) };
}
export async function connectStagehandNative(config) {
  const tabSeq = ++nextTabSeq;
  let currentUrl = 'about:blank';
  let gotoCount = 0;
  let closed = false;
  const page = {
    url: () => currentUrl,
    isClosed: () => currentUrl.endsWith('/lost') && tabSeq === 3 || currentUrl.endsWith('/lost-direct'),
    goto: async url => {
      gotoCount += 1;
      currentUrl = url;
      return { status: 200 };
    },
    waitForLoadState: async () => {},
    sendCDP: async () => ({}),
    evaluate: async (fn, args) => {
      if (fn.name === 'controlInPage') return { seq: 0 };
      if (args?.step) return { status: 'missing' };
      if (typeof fn === 'string') {
        return { currentUrl, readyState: 'complete', hasMainContent: true };
      }
      const src = String(fn);
      if (src.includes('location.href')) return currentUrl;
      return {};
    },
    snapshot: async () => ({
      xpathMap: {},
      urlMap: {},
      formattedTree: '[TAB=' + tabSeq + ' GOTO=' + gotoCount + ' URL=' + currentUrl + ']\\\\n[0-1] button Upload 43%',
    }),
  };
  return {
    page,
    isTransportClosed: () => (closed ? 'closed' : null),
    getDiagnostics: async () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] }),
    finish: async (keepOpen = false) => {
      closed = true;
      return { status: keepOpen ? 'kept' : 'closed' };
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

  const leaseNotifications = [];
  const client = new Client({ name: 'bt-session-test', version: '1.0.0' });
  client.fallbackNotificationHandler = async notification => {
    if (notification?.method === 'notifications/aap/session_lease') {
      leaseNotifications.push(notification.params);
    }
  };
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
      AAP_MCP_SUPERVISED: '1',
    },
  });

  t.after(async () => {
    await client.close().catch(() => {});
    await gateway.close().catch(() => {});
    await rm(workDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {});
  });

  await client.connect(transport);
  const call = (args) => client.callTool({ name: 'browser_task', arguments: args });

  // 1) 显式 keepSession: true 未传 sessionTtlMs -> 默认保留 180s (180000ms)
  const r1 = await call({
    startUrl: 'https://studio.example.test/upload',
    goal: '检查上传页面状态',
    keepSession: true,
  });
  assert.equal(r1.isError, undefined, r1.content?.[0]?.text);
  const sc1 = r1.structuredContent;
  assert.ok(sc1.sessionId?.startsWith('tab_'));
  assert.equal(sc1.sessionTtlMs, 180_000);
  assert.ok(typeof sc1.sessionExpiresAt === 'string' && !Number.isNaN(Date.parse(sc1.sessionExpiresAt)));
  assert.equal(sc1.tabCleanup?.status, 'kept_alive');
  assert.equal(sc1.tabCleanup?.idleTtlMs, 180_000);
  assert.deepEqual(sc1.answer, { tab: 1, gotoCount: 1, url: 'https://studio.example.test/upload' });

  // 2) 复用 sessionId 且省略 startUrl -> 零开页、零重导航，默认继续保活并沿用 180s
  const r2 = await call({
    sessionId: sc1.sessionId,
    goal: '继续查看上传进度',
  });
  assert.equal(r2.isError, undefined, r2.content?.[0]?.text);
  const sc2 = r2.structuredContent;
  assert.equal(sc2.sessionId, sc1.sessionId);
  assert.equal(sc2.sessionReused, true);
  assert.equal(sc2.sessionTtlMs, 180_000);
  assert.equal(sc2.tabCleanup?.status, 'kept_alive');
  assert.deepEqual(sc2.answer, { tab: 1, gotoCount: 1, url: 'https://studio.example.test/upload' });

  // 3) 复用并动态延长自定义 TTL 至 1800s (30 分钟)
  const r3 = await call({
    sessionId: sc1.sessionId,
    goal: '延长常驻时间等待大视频上传',
    sessionTtlMs: 1_800_000,
  });
  assert.equal(r3.isError, undefined, r3.content?.[0]?.text);
  const sc3 = r3.structuredContent;
  assert.equal(sc3.sessionId, sc1.sessionId);
  assert.equal(sc3.sessionReused, true);
  assert.equal(sc3.sessionTtlMs, 1_800_000);
  assert.equal(sc3.tabCleanup?.idleTtlMs, 1_800_000);
  assert.deepEqual(sc3.answer, { tab: 1, gotoCount: 1, url: 'https://studio.example.test/upload' });

  // 4) 失败/未完成时保留常驻 Tab 不被误关，且回执附带 sessionId 可立刻续跑
  gateway.setMode('fail');
  const rFail = await call({
    sessionId: sc1.sessionId,
    goal: '等待上传到 100%',
  });
  assert.equal(rFail.isError, true);
  assert.equal(rFail.structuredContent?.sessionId, sc1.sessionId);
  assert.equal(rFail.structuredContent?.sessionTtlMs, 1_800_000);
  assert.equal(rFail.structuredContent?.tabCleanup?.status, 'kept_alive');
  gateway.setMode('ok');

  // 5) 冲突校验：跨 provider / mockRoutes / parallel 复用均 Fail-Closed 且不误杀常驻 Tab
  const badProvider = await call({
    sessionId: sc1.sessionId,
    provider: 'other',
    goal: '跨账号测试',
  });
  assert.equal(badProvider.isError, true);
  assert.equal(badProvider.structuredContent?.error?.code, 'SESSION_REUSE_OPTION_CONFLICT');

  const badMock = await call({
    sessionId: sc1.sessionId,
    mockRoutes: [{ urlPattern: '*/api/*', status: 200, body: '{}' }],
    goal: '注入 mock 测试',
  });
  assert.equal(badMock.isError, true);
  assert.equal(badMock.structuredContent?.error?.code, 'SESSION_REUSE_OPTION_CONFLICT');

  const badParallel = await call({
    sessionId: sc1.sessionId,
    mode: 'readonly',
    parallel: { instances: 2, strategy: 'race' },
    goal: '并发复用测试',
  });
  assert.equal(badParallel.isError, true);
  assert.equal(badParallel.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');

  // 6) 最后一步传 keepSession: false -> 在同一 Tab 完成并立即关闭回收
  const rClose = await call({
    sessionId: sc1.sessionId,
    goal: '完成操作并关闭标签页',
    keepSession: false,
  });
  assert.equal(rClose.isError, undefined, rClose.content?.[0]?.text);
  assert.equal(rClose.structuredContent?.sessionReused, true);
  assert.equal(rClose.structuredContent?.sessionId, undefined);
  assert.equal(rClose.structuredContent?.tabCleanup?.status, 'closed');
  assert.deepEqual(rClose.structuredContent?.answer, { tab: 1, gotoCount: 1, url: 'https://studio.example.test/upload' });

  // 7) 关闭后再次复用必须返回 TAB_SESSION_EXPIRED
  const rExpired = await call({
    sessionId: sc1.sessionId,
    goal: '尝试复用已关闭会话',
  });
  assert.equal(rExpired.isError, true);
  assert.equal(rExpired.structuredContent?.error?.code, 'TAB_SESSION_EXPIRED');

  // 8) 仅传自定义 sessionTtlMs（不显式传 keepSession）自动开启保活
  const rAutoKeep = await call({
    startUrl: 'https://studio.example.test/video/1',
    goal: '仅传自定义常驻时长 600s',
    sessionTtlMs: 600_000,
  });
  assert.equal(rAutoKeep.isError, undefined, rAutoKeep.content?.[0]?.text);
  assert.ok(rAutoKeep.structuredContent?.sessionId?.startsWith('tab_'));
  assert.equal(rAutoKeep.structuredContent?.sessionTtlMs, 600_000);
  assert.equal(rAutoKeep.structuredContent?.tabCleanup?.status, 'kept_alive');
  assert.deepEqual(rAutoKeep.structuredContent?.answer, { tab: 2, gotoCount: 1, url: 'https://studio.example.test/video/1' });

  // 显式关闭第二个会话
  await call({ sessionId: rAutoKeep.structuredContent.sessionId, goal: '收尾关闭', keepSession: false });
  assert.ok(leaseNotifications.some(n => n.activeCount === 1 && n.maxExpiresAt > Date.now() + 500_000),
    'server.mjs must emit notifications/aap/session_lease when supervised');
  assert.equal(leaseNotifications.at(-1)?.activeCount, 0,
    'final session_lease notification after closing all tabs must report activeCount=0');

  const startUrl = 'https://studio.example.test/lost';
  const read = { startUrl, mode: 'readonly', goal: '读取状态', keepSession: true };
  const old = (await call(read)).structuredContent;
  assert.ok(old.sessionId, JSON.stringify(old));
  const sessionId = old.sessionId;
  for (const unsafe of [{ mode: 'auto' }, { provider: 'other' }, { startUrl: undefined }]) {
    const denied = await call({ ...read, sessionId, ...unsafe });
    assert.equal(denied.structuredContent?.error?.code, 'TAB_SESSION_EXPIRED');
  }
  const fresh = (await call({ ...read, sessionId })).structuredContent;
  assert.equal(fresh.sessionRecovery?.reason, 'transport_closed', JSON.stringify(fresh));
  assert.notEqual(fresh.sessionId, sessionId);
  assert.equal(fresh.sessionReused, undefined);
  assert.equal((await call({ ...read, sessionId })).structuredContent.error.code, 'TAB_SESSION_EXPIRED');

  const directUrl = 'https://studio.example.test/lost-direct';
  const expired = (await call({ ...read, startUrl: directUrl })).structuredContent;
  const batch = args => client.callTool({ name: 'browser_batch', arguments: args });
  const direct = await batch({ sessionId: expired.sessionId, startUrl: directUrl, steps: [{ op: 'wait', ms: 50 }] });
  assert.equal(direct.structuredContent?.sessionRecovery?.reason, 'transport_closed', JSON.stringify(direct));
  const missing = await batch({ sessionId: fresh.sessionId, steps: [{ op: 'extract', selector: '#missing' }] });
  assert.equal(missing.structuredContent?.code, 'BATCH_TARGET_MISSING', JSON.stringify(missing));
  assert.equal(missing.structuredContent?.effect, 'not_dispatched');
  assert.equal(missing.structuredContent?.completedSteps, 0);

  // 9) 其他互斥/必填参数校验
  const missingBoth = await call({ goal: '缺少 startUrl 和 sessionId' });
  assert.equal(missingBoth.isError, true);
  assert.equal(missingBoth.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');

  const keepConflict = await call({
    startUrl: 'https://studio.example.test/upload',
    goal: 'keepOpen 与 keepSession 冲突',
    keepOpen: true,
    keepSession: true,
  });
  assert.equal(keepConflict.isError, true);
  assert.equal(keepConflict.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');

  const dryRunConflict = await call({
    startUrl: 'https://studio.example.test/upload',
    goal: 'dryRun 与 sessionTtlMs 冲突',
    dryRun: true,
    sessionTtlMs: 300_000,
  });
  assert.equal(dryRunConflict.isError, true);
  assert.equal(dryRunConflict.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE');
});
