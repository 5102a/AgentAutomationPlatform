import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearAapRuntimeVersionCache, getCachedAapRuntimeVersion, resolveAapRuntimeVersion } from './aap-version.mjs';
import { resolveSharedGatewayAuthToken } from './gateway-auth.mjs';
import { readTailJsonlEntries } from './trace-index.mjs';
import { buildFrameDurations, resolveUniformSpeed } from './video-encoder.mjs';
import { callAnthropicMessages, destroySharedMessageAgents } from './messages-client.mjs';
import { pruneExpiredArtifacts } from './artifact-gc.mjs';

test('readTailJsonlEntries reads tail window in reverse order and skips truncated first line', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-shared-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const indexFile = path.join(dir, 'index.jsonl');
  const lines = [];
  for (let i = 1; i <= 40; i++) {
    lines.push(JSON.stringify({ traceId: `t-${i}`, tool: i % 2 === 0 ? 'desktop_task' : 'desktop_inspect', ok: i % 5 !== 0, pad: 'x'.repeat(80) }));
  }
  await writeFile(indexFile, lines.join('\n') + '\n', 'utf8');

  // Force tail window smaller than file size so startOffset > 0 path is exercised
  const res = await readTailJsonlEntries(indexFile, {
    limit: 5,
    maxTailBytes: 1800,
    filter: item => item.tool === 'desktop_task',
  });
  assert.equal(res.entries.length, 5);
  assert.deepEqual(res.entries.map(x => x.traceId), ['t-40', 't-38', 't-36', 't-34', 't-32']);
  assert.ok(res.total >= 5);

  const missing = await readTailJsonlEntries(path.join(dir, 'missing.jsonl'));
  assert.deepEqual(missing, { total: 0, entries: [] });
});

test('resolveSharedGatewayAuthToken resolves env, config, and allowEmptyAuth cleanly', async () => {
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { gatewayAuthToken: 'cfg-token' },
      env: { MY_TOKEN: 'env-token' },
      envKeys: ['MY_TOKEN'],
    }),
    'env-token',
  );
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { gatewayAuthToken: 'cfg-token' },
      env: {},
      envKeys: ['MY_TOKEN'],
    }),
    'cfg-token',
  );
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { allowEmptyAuth: true, gatewayUrl: 'http://127.0.0.1:18082/v1/messages' },
      env: {},
      requireGatewayUrlForEmptyAuth: true,
    }),
    '',
  );
  await assert.rejects(
    () => resolveSharedGatewayAuthToken({ config: {}, env: {}, missingMessage: 'MISSING_CRED' }),
    /MISSING_CRED/,
  );
});

test('video-encoder uniform speed and frame durations stay deterministic', () => {
  const frames = [
    { file: 'a.jpg', timestampMs: 0 },
    { file: 'b.jpg', timestampMs: 12_000 },
    { file: 'c.jpg', timestampMs: 22_000 },
  ];
  assert.equal(resolveUniformSpeed(frames, 'auto'), 2);
  const { timed, effectiveSpeed } = buildFrameDurations(frames, 'auto');
  assert.equal(effectiveSpeed, 2);
  assert.equal(timed.length, 3);
  assert.equal(timed[0].durMs, 6000);
  assert.equal(timed[1].durMs, 5000);
  assert.equal(timed[2].durMs, 400);
});

test('resolveAapRuntimeVersion resolves env > state.json > package.json and caches cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-ver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    current: {
      release: 'v0.1.76',
      gitSha: 'abcdef1234567890',
      components: {
        cli: '0.1.76',
        mcp: { aap_browser_use: '1.4.30' },
        extension: { stagehand: '1.2.6' },
      },
    },
  }), 'utf8');

  const fromState = resolveAapRuntimeVersion({ component: 'aap_browser_use', stateFile, env: {} });
  assert.equal(fromState.aapVersion, 'v0.1.76');
  assert.equal(fromState.componentVersion, '1.4.30');
  assert.equal(fromState.extensionVersion, '1.2.6');
  assert.equal(fromState.gitSha, 'abcdef123456');
  assert.equal(fromState.platform, process.platform);

  const fromEnv = resolveAapRuntimeVersion({
    component: 'aap_browser_use',
    stateFile,
    env: { AAP_RELEASE: '0.2.0', AAP_RELEASE_SHA: '1122334455667788' },
  });
  assert.equal(fromEnv.aapVersion, 'v0.2.0');
  assert.equal(fromEnv.gitSha, '112233445566');

  clearAapRuntimeVersionCache();
  const cached1 = getCachedAapRuntimeVersion({ component: 'aap_browser_use', stateFile });
  const cached2 = getCachedAapRuntimeVersion({ component: 'aap_browser_use', stateFile });
  assert.equal(cached1, cached2);

  // Verify AAP_DATA_DIR points directly to the AAP data directory (<AAP_DATA_DIR>/updates/state.json)
  // without double-appending .local/share/aap, and AAP_UPDATE_HOME points to updates/.
  const aapDataDir = path.join(dir, 'custom-aap-data');
  const updatesDir = path.join(aapDataDir, 'updates');
  await mkdir(updatesDir, { recursive: true });
  await writeFile(path.join(updatesDir, 'state.json'), JSON.stringify({
    current: {
      release: 'v0.1.77',
      gitSha: 'fedcba9876543210',
      components: {
        cli: '0.1.77',
        mcp: { aap_browser_use: '1.4.31' },
        extension: { stagehand: '1.2.5' },
      },
    },
  }), 'utf8');
  const fromAapDataDir = resolveAapRuntimeVersion({ component: 'aap_browser_use', env: { AAP_DATA_DIR: aapDataDir } });
  assert.equal(fromAapDataDir.aapVersion, 'v0.1.77');
  assert.equal(fromAapDataDir.componentVersion, '1.4.31');
  assert.equal(fromAapDataDir.extensionVersion, '1.2.5');
  assert.equal(fromAapDataDir.gitSha, 'fedcba987654');

  const fromUpdateHome = resolveAapRuntimeVersion({ component: 'aap_browser_use', env: { AAP_UPDATE_HOME: updatesDir } });
  assert.equal(fromUpdateHome.aapVersion, 'v0.1.77');
  assert.equal(fromUpdateHome.gitSha, 'fedcba987654');
});

test('callAnthropicMessages parses SSE streams and retries transient 429 responses', async t => {
  let attempts = 0;
  const server = createServer(async (req, res) => {
    attempts += 1;
    await new Response(req).text();
    if (attempts === 1) {
      res.writeHead(429, { 'retry-after': '0' }).end('rate limited');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'demo', usage: { input_tokens: 42 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } })}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  let progressTicks = 0;
  const { body } = await callAnthropicMessages({
    url: `http://127.0.0.1:${server.address().port}/v1/messages`,
    model: 'demo',
    messages: [{ role: 'user', content: 'hi' }],
    onProgress: () => { progressTicks += 1; },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(attempts, 2);
  assert.equal(body.model, 'demo');
  assert.equal(body.content[0].text, 'hello');
  assert.deepEqual(body.usage, { input_tokens: 42, output_tokens: 7 });
  assert.ok(progressTicks >= 3);
});

test('pruneExpiredArtifacts deletes only expired entries matching prefix/extension filters', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-artifact-gc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldShot = path.join(dir, 'old.png');
  const freshShot = path.join(dir, 'fresh.png');
  const oldKeep = path.join(dir, 'keep.json');
  await writeFile(oldShot, 'x');
  await writeFile(freshShot, 'y');
  await writeFile(oldKeep, 'z');
  const oldDate = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  await utimes(oldShot, oldDate, oldDate);
  await utimes(oldKeep, oldDate, oldDate);

  const res = await pruneExpiredArtifacts({
    targets: [{ dir, extensions: ['.png'], maxAgeMs: 3 * 24 * 3600 * 1000 }],
  });
  assert.equal(res.deleted, 1);
  const remaining = (await readdir(dir)).sort();
  assert.deepEqual(remaining, ['fresh.png', 'keep.json']);
});

test('callAnthropicMessages retries abrupt ECONNRESET and captures input_tokens from message_delta', async t => {
  let attempts = 0;
  const server = createServer(async (req, res) => {
    attempts += 1;
    if (attempts === 1) {
      req.socket.destroy();
      return;
    }
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'demo', usage: { input_tokens: 0 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'recovered' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 512, output_tokens: 19 } })}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  const { body } = await callAnthropicMessages({
    url: `http://127.0.0.1:${server.address().port}/v1/messages`,
    model: 'demo',
    messages: [{ role: 'user', content: 'hi' }],
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(attempts, 2);
  assert.equal(body.content[0].text, 'recovered');
  assert.equal(body.usage.input_tokens, 512);
  assert.equal(body.usage.output_tokens, 19);
});

test('messages-client rejects malformed tool_use JSON on content_block_stop and incomplete SSE without stop_reason', async t => {
  // 1. content_block_stop with invalid JSON throws retryable UPSTREAM_STREAM_TRUNCATED and retries
  let attempts = 0;
  const server = createServer(async (req, res) => {
    attempts += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'demo', usage: { input_tokens: 10 } } })}\n\n`);
    if (attempts === 1) {
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'click', input: {} } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }
    if (attempts === 2) {
      // Incomplete text SSE without message_stop or stop_reason -> must throw UPSTREAM_STREAM_TRUNCATED instead of faking end_turn
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}\n\n`);
      res.end();
      return;
    }
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'complete' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  const { body } = await callAnthropicMessages({
    url: `HTTP://127.0.0.1:${server.address().port}/v1/messages`,
    model: 'demo',
    messages: [{ role: 'user', content: 'hi' }],
    maxRetries: 2,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(attempts, 3);
  assert.equal(body.content[0].text, 'complete');
  assert.equal(body.complete, true);

  // Unsupported URL protocol rejects cleanly
  await assert.rejects(
    () => callAnthropicMessages({ url: 'ftp://127.0.0.1/v1/messages', model: 'demo', messages: [] }),
    /Unsupported messages gateway URL protocol/,
  );
});

test('messages-client aborts non-2xx response that closes prematurely or stalls', async t => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'text/plain', 'content-length': '1000' });
    res.write('partial error');
    setTimeout(() => req.socket.destroy(), 40);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  await assert.rejects(
    () => callAnthropicMessages({
      url: `http://127.0.0.1:${server.address().port}/v1/messages`,
      model: 'demo',
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
      idleTimeoutMs: 1_000,
      signal: AbortSignal.timeout(3_000),
    }),
    err => err?.status === 500 || err?.code === 'ECONNRESET',
  );
});

test('messages-client retries mid-stream SSE idle stalls after message_start', async t => {
  let attempts = 0;
  const server = createServer(async (req, res) => {
    attempts += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'demo', usage: { input_tokens: 10 } } })}\n\n`);
    if (attempts === 1) {
      // Stall mid-stream after message_start; must be retried on a fresh connection
      return;
    }
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'retried-after-stall' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  const { body } = await callAnthropicMessages({
    url: `http://127.0.0.1:${server.address().port}/v1/messages`,
    model: 'demo',
    messages: [{ role: 'user', content: 'hi' }],
    idleTimeoutMs: 180,
    maxRetries: 1,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(attempts, 2);
  assert.equal(body.content[0].text, 'retried-after-stall');
});
