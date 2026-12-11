import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GATEWAY_URL,
  DEFAULT_MODEL,
  buildBaseEnv,
  compactSnapshot,
  estimateTaskBudget,
  parseBrowserTaskOutput,
  resolveDefaultChrome,
  resolveGatewayConfig,
  resolveSafeTmpDir,
  resolveSubprocessCommand,
} from './platform.mjs';
import { buildHeadlessChromeArgs, restartProfileWithSessionCookies } from './headless-profile.mjs';
import { assertAllowedPage, isAllowedPageUrl, selectSession } from './session-routing.mjs';
import { posixNativeMessagingDirs } from './stagehand-native-state.mjs';

test('buildBaseEnv strips model/proxy secrets on all platforms and isolates Windows vars to win32', () => {
  const source = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/Users/dev',
    ANTHROPIC_AUTH_TOKEN: 'secret-token',
    OPENAI_API_KEY: 'secret-openai',
    HTTPS_PROXY: 'http://proxy:8080',
  };

  for (const platform of ['darwin', 'linux']) {
    const env = buildBaseEnv(source, platform);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
    assert.equal(env.PATH, '/usr/local/bin:/usr/bin');
    assert.equal(env.ComSpec, undefined);
    assert.equal(env.PATHEXT, undefined);
  }

  const winEnv = buildBaseEnv({ Path: 'C:\\Tools', ANTHROPIC_API_KEY: 'secret' }, 'win32');
  assert.equal(winEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(winEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winEnv.Path, 'C:\\Windows\\System32;C:\\Tools');
});

test('resolveSubprocessCommand runs directly on darwin/linux and wraps with pythonw on win32', () => {
  const darwin = resolveSubprocessCommand('/usr/bin/node', ['server.mjs'], { platform: 'darwin' });
  assert.deepEqual(darwin, { command: '/usr/bin/node', args: ['server.mjs'] });

  const linux = resolveSubprocessCommand('/usr/bin/node', ['server.mjs'], { platform: 'linux' });
  assert.deepEqual(linux, { command: '/usr/bin/node', args: ['server.mjs'] });

  const win = resolveSubprocessCommand('node.exe', ['server.mjs'], {
    platform: 'win32',
    pythonw: 'C:\\Python\\pythonw.exe',
    bridge: 'C:\\aap\\mcp\\stdio.pyw',
  });
  assert.deepEqual(win, {
    command: 'C:\\Python\\pythonw.exe',
    args: ['C:\\aap\\mcp\\stdio.pyw', 'node.exe', 'server.mjs'],
  });

  assert.throws(
    () => resolveSubprocessCommand('node.exe', ['server.mjs'], {
      platform: 'win32',
      bridge: 'C:\\stdio.pyw',
      env: {},
    }),
    /pythonw/,
  );
});

test('resolveDefaultChrome detects macOS, Linux, and Windows paths', () => {
  assert.equal(
    resolveDefaultChrome('darwin', p => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(
    resolveDefaultChrome('linux', p => p === '/usr/bin/google-chrome-stable'),
    '/usr/bin/google-chrome-stable',
  );
  assert.equal(
    resolveDefaultChrome(
      'linux',
      p => p === '/home/dev/.cache/ms-playwright/chromium-1237/chrome-linux64/chrome' || p === '/usr/bin/chromium',
      {},
      '/home/dev',
      () => ['chromium-1208', 'chromium-1237'],
    ),
    '/home/dev/.cache/ms-playwright/chromium-1237/chrome-linux64/chrome',
  );
  assert.equal(
    resolveDefaultChrome(
      'win32',
      p => p === 'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
      { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
    ),
    'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
  );
  assert.equal(
    resolveDefaultChrome('win32', p => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', {}),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  );
});

test('resolveGatewayConfig uses standard Anthropic defaults and supports env/local overrides', () => {
  const cleanEnv = {};
  const defaults = resolveGatewayConfig({}, cleanEnv);
  assert.equal(defaults.model, DEFAULT_MODEL);
  assert.equal(defaults.gatewayUrl, DEFAULT_GATEWAY_URL);
  assert.equal(defaults.route, DEFAULT_MODEL);
  assert.equal(defaults.configured, false);

  const fromAnthropicEnv = resolveGatewayConfig({}, {
    ANTHROPIC_BASE_URL: 'https://proxy.example.com',
    ANTHROPIC_MODEL: 'claude-haiku-4-5',
    ANTHROPIC_API_KEY: 'sk-test',
  });
  assert.equal(fromAnthropicEnv.gatewayUrl, 'https://proxy.example.com/v1/messages');
  assert.equal(fromAnthropicEnv.model, 'claude-haiku-4-5');
  assert.equal(fromAnthropicEnv.configured, true);

  // Explicit local.json overrides ambient ANTHROPIC_* env, while AAP_* env overrides local.json
  const fromLocal = resolveGatewayConfig(
    { gatewayUrl: 'http://127.0.0.1:9000/v1/messages', model: 'local-fast-model' },
    { ANTHROPIC_BASE_URL: 'https://proxy.example.com', ANTHROPIC_MODEL: 'claude-haiku-4-5' },
  );
  assert.equal(fromLocal.gatewayUrl, 'http://127.0.0.1:9000/v1/messages');
  assert.equal(fromLocal.model, 'local-fast-model');

  const fromAapEnv = resolveGatewayConfig(
    { gatewayUrl: 'http://127.0.0.1:9000/v1/messages', model: 'local-fast-model' },
    { AAP_GATEWAY_URL: 'https://api.example.com/v1', AAP_MODEL: 'custom-model' },
  );
  assert.equal(fromAapEnv.gatewayUrl, 'https://api.example.com/v1/messages');
  assert.equal(fromAapEnv.model, 'custom-model');

  assert.throws(
    () => resolveGatewayConfig({ gatewayUrl: 'http://user:pass@127.0.0.1:9000/v1/messages' }, cleanEnv),
    /credentials/,
  );
});

test('estimateTaskBudget scales timeout and idle watchdog by task complexity', () => {
  const simple = estimateTaskBudget({ goal: 'Read the page title and H1 text.' });
  assert.equal(simple.complexity, 'simple');
  assert.equal(simple.budgetMs, 65_000);
  assert.equal(simple.idleTimeoutMs, 30_000);

  const standard = estimateTaskBudget({ goal: 'Fill the input with Hello and click Submit.' });
  assert.equal(standard.complexity, 'standard');
  assert.ok(standard.budgetMs > simple.budgetMs);

  const complex = estimateTaskBudget({
    goal: '1) 依次填写表单并筛选 2) 执行 UI 验收检查布局溢出 3) 用 annotate 标注所有 Bug 并输出高清截图',
  });
  assert.equal(complex.complexity, 'complex');
  assert.ok(complex.budgetMs > standard.budgetMs);
  assert.ok(complex.budgetMs <= 300_000);

  const explicit = estimateTaskBudget({ goal: 'anything', timeoutMs: 60_000 });
  assert.equal(explicit.complexity, 'explicit');
  assert.equal(explicit.budgetMs, 60_000);
});

test('compactSnapshot prunes empty structural wrappers, preserves interactive IDs, and bounds size', () => {
  const raw = [
    'RootWebArea "Demo"',
    '  generic',
    '    none',
    '      StaticText:',
    '  generic',
    '    [1-2] button: Submit   Now',
    '  presentation',
    '    generic',
    '',
    '  heading: Title',
  ].join('\n');

  const compact = compactSnapshot(raw);
  assert.ok(compact.includes('[1-2] button: Submit Now'));
  assert.ok(compact.includes('heading: Title'));
  assert.ok(!compact.includes('none'));
  assert.ok(!compact.includes('presentation'));
  assert.ok(!compact.includes('StaticText:'));

  const huge = Array.from({ length: 400 }, (_, i) => `  [1-${i}] button: Action ${i}`).join('\n');
  const bounded = compactSnapshot(huge, { maxChars: 600 });
  assert.ok(bounded.length <= 600);
  assert.match(bounded, /\[snapshot truncated:/);

  // React/Tailwind SPA noise reduction: collapses nested label-less [id] div wrappers,
  // removes zero-width StaticText, deduplicates redundant text inside labeled buttons,
  // while keeping [id] div directly wrapping clickable StaticText.
  const spaTree = [
    '[0-1] RootWebArea: App',
    '  [0-2] div',
    '    [0-3] div',
    '      [0-4] div',
    '        [0-5] StaticText: \u200b',
    '        [0-6] button: Vintage Bites Rating 3.59 American',
    '          [0-7] image: Vintage Bites',
    '          [0-8] div',
    '            [0-9] paragraph',
    '              [0-10] StaticText: Vintage Bites',
    '            [0-11] paragraph',
    '              [0-12] StaticText: American',
    '        [0-13] div',
    '          [0-14] StaticText: Compose',
  ].join('\n');
  const spaCompact = compactSnapshot(spaTree);
  assert.match(spaCompact, /\[0-6\] button: Vintage Bites Rating 3\.59 American/);
  assert.doesNotMatch(spaCompact, /\[0-2\] div|\[0-3\] div|\[0-4\] div|\[0-5\] StaticText|\[0-7\] image|\[0-10\] StaticText|\[0-12\] StaticText/);
  assert.match(spaCompact, /\[0-13\] div/);
  assert.match(spaCompact, /\[0-14\] StaticText: Compose/);
});

test('parseBrowserTaskOutput parses plain, fenced, prose-wrapped, and double-encoded JSON outputs', () => {
  const isHttp = u => /^https?:\/\//.test(u);

  const fenced = parseBrowserTaskOutput(
    'Here is the result:\n```json\n{"answer":"DONE","sources":["https://a.test/","bad"],"findings":[{"severity":"bug","label":"Broken price","detail":"Shows NaN"}]}\n```',
    isHttp,
  );
  assert.equal(fenced.answer, 'DONE');
  assert.deepEqual(fenced.sources, ['https://a.test/']);
  assert.deepEqual(fenced.findings, [{ severity: 'bug', label: 'Broken price', detail: 'Shows NaN' }]);

  const nested = parseBrowserTaskOutput(
    JSON.stringify({ answer: JSON.stringify({ answer: 'OK', findings: [{ severity: 'warning', label: 'Overflow' }] }) }),
    isHttp,
  );
  assert.equal(nested.answer, 'OK');
  assert.deepEqual(nested.findings, [{ severity: 'warning', label: 'Overflow' }]);

  const proseWithBraces = parseBrowserTaskOutput(
    'Summary: {"answer":"42","sources":["http://127.0.0.1/"]} trailing note {ignored}',
    isHttp,
  );
  assert.equal(proseWithBraces.answer, '42');
  assert.deepEqual(proseWithBraces.sources, ['http://127.0.0.1/']);

  // Access gate normalization: synonyms, nested answer.blocked, boolean blocked, and completed:false gate signals
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: false, blocked: 'MFA', answer: 'Need OTP' })).blocked, 'mfa');
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: false, blocked: 'SSO + MFA', answer: 'Need SSO' })).blocked, 'mfa');
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: false, blocked: true, reason: 'Cloudflare CAPTCHA challenge', answer: 'Blocked' })).blocked, 'captcha');
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: false, answer: { blocked: 'permission', message: '403 Forbidden' } })).blocked, 'permission');
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: false, answer: { status: 'USER_ACCESS_REQUIRED', reason: '需要输入动态口令验证码' } })).blocked, 'mfa');
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: true, answer: { status: 'USER_ACCESS_REQUIRED', reason: 'Mid-flow SSO + MFA required' } })).blocked, 'mfa');
  // Unescaped inner ASCII quotes inside Chinese JSON string values are safely repaired
  const unescapedJson = '```json\n{"completed":true,"answer":{"winner":"B","rationale":"最直观的"拼装感"对比"主指标"清晰"},"sources":["http://127.0.0.1/"]}\n```';
  const repaired = parseBrowserTaskOutput(unescapedJson, isHttp);
  assert.equal(repaired.completed, true);
  assert.equal(repaired.answer?.winner, 'B');
  // Normal completed task mentioning login/MFA text must NOT false-trigger blocked
  assert.equal(parseBrowserTaskOutput(JSON.stringify({ completed: true, answer: 'Page mentions SSO login and MFA settings' })).blocked, undefined);
});

test('resolveSafeTmpDir and buildBaseEnv shorten overly long POSIX TMPDIR for Chromium sockets', () => {
  const longTmp = '/home/user/.t3/userdata/antigravity-tmp/ac0a3dfd6ddd/run-6eKyxM';
  assert.equal(resolveSafeTmpDir('linux', { TMPDIR: longTmp }, p => p === '/tmp'), '/tmp');
  assert.equal(resolveSafeTmpDir('linux', { TMPDIR: '/var/tmp' }, p => p === '/tmp'), '/var/tmp');
  assert.equal(resolveSafeTmpDir('win32', { TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp' }), 'C:\\Users\\dev\\AppData\\Local\\Temp');
  assert.equal(resolveSafeTmpDir('win32', { TMP: 'D:\\Temp' }), 'D:\\Temp');

  const env = buildBaseEnv({ PATH: '/usr/bin', TMPDIR: longTmp }, 'linux');
  if (process.platform !== 'win32') {
    assert.equal(env.TMPDIR, '/tmp');
  }
});

test('buildHeadlessChromeArgs and Linux NativeMessagingDirs support persistent headless extension profiles', () => {
  const linuxArgs = buildHeadlessChromeArgs({
    extensionDir: '/opt/aap/ext',
    userDataDir: '/opt/aap/profile/user-data',
    remoteDebugPort: 9222,
    platform: 'linux',
  });
  assert.ok(linuxArgs.includes('--headless=new'));
  assert.ok(linuxArgs.includes('--no-sandbox'));
  assert.ok(linuxArgs.includes('--disable-dev-shm-usage'));
  assert.ok(linuxArgs.includes('--user-data-dir=/opt/aap/profile/user-data'));
  assert.ok(linuxArgs.includes('--load-extension=/opt/aap/ext'));
  assert.ok(linuxArgs.includes('--remote-debugging-port=9222'));

  const winArgs = buildHeadlessChromeArgs({
    extensionDir: 'C:\\aap\\ext',
    userDataDir: 'C:\\aap\\profile\\user-data',
    platform: 'win32',
  });
  assert.ok(winArgs.includes('--headless=new'));
  assert.ok(!winArgs.includes('--disable-dev-shm-usage'));
  assert.ok(winArgs.includes('--user-data-dir=C:\\aap\\profile\\user-data'));

  const dirs = posixNativeMessagingDirs('linux', '/home/dev');
  assert.ok(dirs.includes('/home/dev/.config/chromium/NativeMessagingHosts'));
  assert.ok(dirs.includes('/home/dev/.config/google-chrome-for-testing/NativeMessagingHosts'));
});

test('restartProfileWithSessionCookies preserves only session cookies across restart and tolerates offline profiles', async () => {
  const order = [];
  let reimported = null;
  const onlineRes = await restartProfileWithSessionCookies('work-profile', {
    provider: { name: 'work-profile' },
    isOnline: async () => true,
    exportCookies: async () => {
      order.push('export');
      return [
        { name: 'session_token', value: 'tok1', domain: '.app.example.com', session: true },
        { name: 'persistent_id', value: 'p1', domain: '.app.example.com', session: false, expires: 1999999999 },
      ];
    },
    stop: async () => { order.push('stop'); },
    start: async () => { order.push('start'); return { ok: true, name: 'work-profile', pid: 101, port: 23456 }; },
    importCookies: async cookies => {
      order.push('import');
      reimported = cookies;
      return { imported: cookies.length, total: cookies.length };
    },
  });
  assert.deepEqual(order, ['export', 'stop', 'start', 'import']);
  assert.deepEqual(reimported.map(c => c.name), ['session_token']);
  assert.equal(onlineRes.preservedSessionCookies, 1);
  assert.equal(onlineRes.restoredSessionCookies, 1);

  // 离线状态不阻断重启
  const offlineOrder = [];
  const offlineRes = await restartProfileWithSessionCookies('qa-profile', {
    provider: { name: 'qa-profile' },
    isOnline: async () => false,
    exportCookies: async () => { throw new Error('should not export when offline'); },
    stop: async () => { offlineOrder.push('stop'); },
    start: async () => { offlineOrder.push('start'); return { ok: true, name: 'qa-profile', pid: 102, port: 23457 }; },
    importCookies: async () => { throw new Error('should not import when none preserved'); },
  });
  assert.deepEqual(offlineOrder, ['stop', 'start']);
  assert.equal(offlineRes.preservedSessionCookies, 0);
  assert.equal(offlineRes.restoredSessionCookies, 0);
});

test('session-routing supports same-root subdomains, explicit authOrigins, and diagnostic error messages', () => {
  const providers = [
    {
      name: 'work-profile',
      enabled: true,
      default: true,
      origins: ['https://app.acme.test'],
      authOrigins: ['https://sso.identity-provider.test'],
    },
    { name: 'strict-profile', enabled: true, allowSubdomains: false, origins: [] },
  ];
  const workSession = selectSession('https://app.acme.test/drive/home/', 'existing', 'work-profile', providers);
  assert.equal(isAllowedPageUrl('https://tenant-a.acme.test/drive/home/', workSession.origins), true);
  assert.equal(isAllowedPageUrl('https://sso.identity-provider.test/oauth', workSession.origins), true);
  assert.equal(isAllowedPageUrl('https://evil.example.com/', workSession.origins), false);
  assert.throws(
    () => assertAllowedPage('https://evil.example.com/phish', workSession.origins),
    /actual=https:\/\/evil\.example\.com.*allowed=/,
  );

  // 显式关闭同根域自动通配时仅放行精确 origin
  const strictSession = selectSession('https://portal.example.org/docs', 'existing', 'strict-profile', providers);
  assert.equal(isAllowedPageUrl('https://portal.example.org/other', strictSession.origins), true);
  assert.equal(isAllowedPageUrl('https://sub.example.org/', strictSession.origins), false);
  assert.equal(isAllowedPageUrl('https://other-site.org/', strictSession.origins), false);
});


