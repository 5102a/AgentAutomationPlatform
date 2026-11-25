import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GATEWAY_URL,
  DEFAULT_MODEL,
  buildBaseEnv,
  estimateTaskBudget,
  resolveDefaultChrome,
  resolveDefaultClaude,
  resolveGatewayConfig,
  resolveSubprocessCommand,
} from './platform.mjs';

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
    () => resolveSubprocessCommand('node.exe', ['server.mjs'], { platform: 'win32', bridge: 'C:\\stdio.pyw' }),
    /pythonw/,
  );
});

test('resolveDefaultChrome and resolveDefaultClaude detect macOS and Linux paths', () => {
  assert.equal(
    resolveDefaultChrome('darwin', p => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  );
  assert.equal(
    resolveDefaultChrome('linux', p => p === '/usr/bin/google-chrome-stable'),
    '/usr/bin/google-chrome-stable',
  );
  assert.equal(
    resolveDefaultClaude({ PATH: '/usr/bin' }, 'darwin', p => p === '/Users/dev/.local/bin/claude', '/Users/dev'),
    '/Users/dev/.local/bin/claude',
  );
});

test('resolveGatewayConfig preserves AsterGate defaults and supports custom gateway overrides', () => {
  assert.deepEqual(resolveGatewayConfig({}), {
    model: DEFAULT_MODEL,
    gatewayUrl: DEFAULT_GATEWAY_URL,
    route: 'anthropic-compat/' + DEFAULT_MODEL,
  });
  assert.deepEqual(
    resolveGatewayConfig({ gatewayUrl: 'https://api.example.com/v1/messages', model: 'claude-sonnet-4-5' }),
    {
      model: 'claude-sonnet-4-5',
      gatewayUrl: 'https://api.example.com/v1/messages',
      route: 'claude-sonnet-4-5',
    },
  );
  assert.throws(
    () => resolveGatewayConfig({ gatewayUrl: 'http://user:pass@127.0.0.1:18082/v1/messages' }),
    /credentials/,
  );
});

test('estimateTaskBudget scales timeout and idle watchdog by task complexity', () => {
  const simple = estimateTaskBudget({ goal: 'Read the page title and H1 text.' });
  assert.equal(simple.complexity, 'simple');
  assert.equal(simple.budgetMs, 45_000);
  assert.equal(simple.idleTimeoutMs, 25_000);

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
