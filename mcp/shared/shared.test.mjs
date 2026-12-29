import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearAapRuntimeVersionCache, getCachedAapRuntimeVersion, resolveAapRuntimeVersion } from './aap-version.mjs';
import { resolveSharedGatewayAuthToken } from './gateway-auth.mjs';
import { readTailJsonlEntries } from './trace-index.mjs';
import { buildFrameDurations, compactFrameTimeline, resolveUniformSpeed } from './video-encoder.mjs';
import { callAnthropicMessages, callOpenAiChatMessages, destroySharedMessageAgents } from './messages-client.mjs';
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

test('resolveSharedGatewayAuthToken resolves env, config, and allowEmptyAuth cleanly', async t => {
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
      env: { ANTHROPIC_API_KEY: 'ambient-key' },
      envKeys: ['MY_TOKEN'],
    }),
    'cfg-token',
  );
  // 零配置开箱体验：当 local.json 未配凭据时直接回退标准 ANTHROPIC_API_KEY
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: {},
      env: { ANTHROPIC_API_KEY: 'sk-ant-standard' },
      envKeys: ['AAP_GATEWAY_AUTH_TOKEN'],
    }),
    'sk-ant-standard',
  );
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { allowEmptyAuth: true, gatewayUrl: 'http://127.0.0.1:9000/v1/messages' },
      env: {},
      requireGatewayUrlForEmptyAuth: true,
    }),
    '',
  );
  await assert.rejects(
    () => resolveSharedGatewayAuthToken({ config: {}, env: {}, missingMessage: 'MISSING_CRED' }),
    /MISSING_CRED/,
  );

  const credDir = await mkdtemp(path.join(tmpdir(), 'aap-cred-'));
  t.after(() => rm(credDir, { recursive: true, force: true }));
  const credFile = path.join(credDir, 'gateway-credentials.json');
  await writeFile(credFile, JSON.stringify({ api_key: 'ag_test_top_level' }), 'utf8');
  assert.equal(
    await resolveSharedGatewayAuthToken({ config: { credentialSettings: credFile }, env: {} }),
    'ag_test_top_level',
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

test('compactFrameTimeline and maxIdleGapMs preserve action buffers and process checkpoints while smoothly compressing 41s LLM-thinking pauses', () => {
  const frames = [
    // 12s head wait with opening screen + blinking-cursor micro-jitter (< 300B delta on ~80KB frames)
    { file: 'h0.jpg', timestampMs: 0, bytes: 80_000 },
    { file: 'h1.jpg', timestampMs: 3_000, bytes: 80_120 },
    { file: 'h2.jpg', timestampMs: 6_500, bytes: 79_980 },
    { file: 'h3.jpg', timestampMs: 10_000, bytes: 80_090 },
    // Active burst 1: 12s..17s (real UI changes)
    { file: 'a1.jpg', timestampMs: 12_000, bytes: 85_000 },
    { file: 'a2.jpg', timestampMs: 13_500, bytes: 92_000 },
    { file: 'a3.jpg', timestampMs: 15_000, bytes: 98_000 },
    { file: 'a4.jpg', timestampMs: 17_000, bytes: 103_000 },
    // 10s mid-task LLM thinking pause with 6 nearly-static frames (tests checkpoint sampling + excess folding)
    { file: 'm1.jpg', timestampMs: 18_800, bytes: 103_150 },
    { file: 'm2.jpg', timestampMs: 20_200, bytes: 103_040 },
    { file: 'm3.jpg', timestampMs: 21_800, bytes: 102_990 },
    { file: 'm4.jpg', timestampMs: 23_200, bytes: 103_110 },
    { file: 'm5.jpg', timestampMs: 24_600, bytes: 103_020 },
    { file: 'm6.jpg', timestampMs: 25_600, bytes: 103_090 },
    // Active burst 2: 27s..29.5s + post-action async animation until 31.2s
    { file: 'b1.jpg', timestampMs: 27_000, bytes: 112_000 },
    { file: 'b2.jpg', timestampMs: 28_500, bytes: 118_000 },
    { file: 'b3.jpg', timestampMs: 29_500, bytes: 125_000 },
    { file: 'anim1.jpg', timestampMs: 30_400, bytes: 131_000 },
    { file: 'anim2.jpg', timestampMs: 31_200, bytes: 137_000 },
    // 9.8s dead tail while LLM writes final summary
    { file: 't1.jpg', timestampMs: 34_500, bytes: 137_100 },
    { file: 't2.jpg', timestampMs: 38_000, bytes: 136_950 },
    { file: 't3.jpg', timestampMs: 41_000, bytes: 137_080 },
  ];
  const markers = [
    { tag: 'start', timestampMs: 0 },
    { tag: 'pre', op: 'click', timestampMs: 12_000 },
    { tag: 'post', op: 'fill', timestampMs: 17_000 },
    { tag: 'pre', op: 'click', timestampMs: 27_000 },
    { tag: 'post', op: 'click', timestampMs: 29_500 },
    { tag: 'end', timestampMs: 41_000 },
  ];

  const compacted = compactFrameTimeline(frames, { markers, trimIdle: true, maxIdleGapMs: 1500 });
  assert.equal(compacted.usedMarkers, true);
  assert.ok(compacted.trimmedHeadMs >= 10_000, `expected >=10s head compressed, got ${compacted.trimmedHeadMs}`);
  assert.ok(compacted.trimmedTailMs >= 8_000, `expected >=8s tail compressed, got ${compacted.trimmedTailMs}`);
  assert.ok(compacted.compressedIdleMs >= 26_000, `expected >=26s total idle compressed, got ${compacted.compressedIdleMs}`);
  assert.equal(compacted.compressedIdleZones, 3, 'head, mid, and tail thinking stretches should each be compressed');
  // Opening frame, intermediate thinking checkpoints, post-action animation, and final frame are ALL kept (not deleted!)
  assert.ok(compacted.frames.some(f => f.file === 'h0.jpg'), 'opening frame must be preserved so viewer sees initial state');
  const keptMid = compacted.frames.filter(f => f.file.startsWith('m'));
  assert.equal(keptMid.length, 3, 'mid-task thinking stretch must keep 3 evenly spaced process checkpoints');
  assert.ok(compacted.droppedIdleFrames >= 3, 'excess redundant frames beyond checkpoints should be folded');
  assert.ok(compacted.frames.some(f => f.file === 'anim2.jpg'), 'genuine post-action animation must be preserved');
  assert.ok(compacted.frames.some(f => f.file === 't3.jpg'), 'final frame must be preserved with calm ending settle');

  // Auto speed on compressed <18s clip stays 1x so actions never look abnormally fast
  const { timed, effectiveSpeed } = buildFrameDurations(compacted.frames, 'auto', { minFrameMs: 20, maxIdleGapMs: 1500 });
  assert.equal(effectiveSpeed, 1, 'compacted clip under 18s must stay at natural 1x speed');
  const totalMs = timed.reduce((s, x) => s + x.durMs, 0);
  assert.ok(totalMs >= 12_000 && totalMs <= 16_000, `41s recording should compress smoothly to ~14s buffered clip, got ${totalMs}ms`);
  // Action burst 1 protected edge (a3->a4 = 2000ms) stays full 2000ms (not clipped down to 1500ms!)
  const a3Idx = compacted.frames.findIndex(f => f.file === 'a3.jpg');
  assert.equal(timed[a3Idx].durMs, 2000, 'protected action interval must keep exact original 2000ms pacing');
  // Final frame gets comfortable ~1100ms hold instead of abrupt cut
  assert.ok(timed.at(-1).durMs >= 900, `final frame hold must be >=900ms, got ${timed.at(-1).durMs}`);
  // Head thinking buffer is compressed to ~1.5s rather than erased to 0
  const a1Idx = compacted.frames.findIndex(f => f.file === 'a1.jpg');
  const headDur = timed.slice(0, a1Idx).reduce((s, x) => s + x.durMs, 0);
  assert.ok(headDur >= 1300 && headDur <= 1600, `head thinking buffer should compress to ~1.5s, got ${headDur}ms`);

  // No-marker fallback (e.g. manual mode or desktop_task) also compresses head/mid/tail static stretches while keeping checkpoints
  const noMarker = compactFrameTimeline(frames, { markers: [], trimIdle: true, maxIdleGapMs: 1500 });
  assert.equal(noMarker.usedMarkers, false);
  assert.ok(noMarker.trimmedHeadMs >= 10_000);
  assert.ok(noMarker.trimmedTailMs >= 8_000);
  assert.ok(noMarker.frames.some(f => f.file === 'h0.jpg'));
  assert.ok(noMarker.frames.filter(f => f.file.startsWith('m')).length === 3);

  // Late async API result arriving 6.5s after final action is NEVER chopped off, and cumulative streaming during wait is preserved
  const asyncFrames = [
    { file: 'p0.jpg', timestampMs: 1000, bytes: 100_000 },
    { file: 'p1.jpg', timestampMs: 1400, bytes: 106_000 },
    // Slow streaming update during a 7s quiet zone (+500B per step -> +1600B cumulative at p4)
    { file: 'p2.jpg', timestampMs: 3200, bytes: 106_500 },
    { file: 'p3.jpg', timestampMs: 4200, bytes: 107_000 },
    { file: 'p4.jpg', timestampMs: 5200, bytes: 107_600 },
    { file: 'p5.jpg', timestampMs: 8500, bytes: 112_000 },
    // Late async toast arrives 6.5s after last action (8500 -> 15000)
    { file: 'wait.jpg', timestampMs: 11_800, bytes: 112_050 },
    { file: 'late-toast.jpg', timestampMs: 15_000, bytes: 120_500 },
    { file: 'tail.jpg', timestampMs: 28_000, bytes: 120_550 },
  ];
  const asyncMarkers = [
    { tag: 'post', op: 'click', timestampMs: 1400 },
    { tag: 'post', op: 'click', timestampMs: 8500 },
  ];
  const asyncCompacted = compactFrameTimeline(asyncFrames, { markers: asyncMarkers, trimIdle: true, maxIdleGapMs: 1500 });
  assert.ok(asyncCompacted.frames.some(f => f.file === 'p4.jpg'), 'cumulative progressive delta during wait must be kept');
  assert.ok(asyncCompacted.frames.some(f => f.file === 'late-toast.jpg'), 'late async result 6.5s after last action must still be preserved');
  assert.ok(asyncCompacted.frames.some(f => f.file === 'tail.jpg'), 'trailing settle anchor must be kept');
  assert.ok(asyncCompacted.compressedIdleMs >= 14_000, `long wait + tail summary should compress cleanly, got ${asyncCompacted.compressedIdleMs}`);

  // Explicit opt-out keeps full raw frames untouched
  const raw = compactFrameTimeline(frames, { markers, trimIdle: false });
  assert.equal(raw.frames.length, frames.length);
  assert.equal(raw.compressedIdleMs, 0);
  const capZero = compactFrameTimeline(frames, { markers, trimIdle: true, maxIdleGapMs: 0 });
  assert.equal(capZero.frames.length, frames.length);
  assert.equal(capZero.compressedIdleMs, 0);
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


test('gateway SSE error frames reject only their own request without injecting a socket error', async t => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"error","error":{"type":"api_error","message":"upstream stream interrupted"}}\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });
  const port = server.address().port;
  const errors = [];
  let observed = 0;
  const requests = channel('http.client.request.start');
  const observe = ({ request }) => {
    if (request.host === '127.0.0.1' && request.getHeader('host') === '127.0.0.1:' + port) {
      observed++;
      request.socket.once('error', err => errors.push(err.message));
    }
  };
  requests.subscribe(observe);
  t.after(() => requests.unsubscribe(observe));
  await Promise.all([callAnthropicMessages, callOpenAiChatMessages].map(call =>
    assert.rejects(call({
      url: 'http://127.0.0.1:' + port + '/v1/messages',
      model: 'demo', messages: [{ role: 'user', content: 'hi' }],
      stream: true, maxRetries: 0, signal: AbortSignal.timeout(3000),
    }), /Model stream error: upstream stream interrupted/)));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observed, 2);
  assert.deepEqual(errors, []);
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

test('trace evidence GC evicts success first but still caps unresolved failures', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-priority-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = [{ traceId: 'failure', ok: false }, { traceId: 'pending', ok: true, effect: 'UNKNOWN' }, { traceId: 'success', ok: true }];
  await writeFile(path.join(dir, 'index.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  for (const row of rows) await writeFile(path.join(dir, row.traceId + '.jsonl'), 'x');
  const targets = [{ dir, excludeNames: ['index.jsonl'], maxFiles: 1, prioritizeFailures: true }];
  const result = await pruneExpiredArtifacts({ targets });
  assert.equal(result.deleted, 2);
  assert.equal(path.basename(result.deletedPaths[0]), 'success.jsonl');
});

test('GC keeps one surviving frequent recipe below unresolved evidence within the file cap', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-gc-recipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 3 }, (_, i) => ({ traceId: 'sample_0' + i, ok: true,
    workflowHash: 'a'.repeat(64), tool: 'browser_task', origin: 'https://a.test' }));
  rows.push(...Array.from({ length: 20 }, (_, i) => ({ traceId: 'failed_' + i, ok: false })));
  rows.push({ traceId: 'pending_0', effect: 'unknown', ok: true });
  await writeFile(path.join(dir, 'index.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  for (const row of rows) await writeFile(path.join(dir, row.traceId + '.jsonl'), 'x');
  const targets = [{ dir, excludeNames: ['index.jsonl'], maxFiles: 20, prioritizeFailures: true }];
  const result = await pruneExpiredArtifacts({ targets });
  assert.equal(result.deleted, 4);
  const files = await readdir(dir);
  assert.deepEqual(files.filter(name => name.startsWith('sample')), ['sample_02.jsonl']);
  assert.ok(files.includes('pending_0.jsonl'));
});
