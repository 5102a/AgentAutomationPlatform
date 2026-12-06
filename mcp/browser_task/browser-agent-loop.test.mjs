import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  applyPromptCacheBreakpoints,
  compactBrowserMessages,
  computeToolResultStateHash,
  detectLoopStagnation,
  runInProcessBrowserAgent,
} from './browser-agent-loop.mjs';

test('compactBrowserMessages folds initial snapshot and older tool snapshots while preserving the latest two', () => {
  const bigInitial = JSON.stringify({ startUrl: 'https://example.test/0', goal: 'read' })
    + '\n\n[INITIAL PAGE SNAPSHOT ALREADY LOADED AT https://example.test/0]\n'
    + '[0-1] button Start\n'.repeat(60);
  const bigSnap = (n) => `Executed 1/1 action(s).\nURL: https://example.test/page-${n}\n\n` + '[0-1] button Item\n'.repeat(60);
  const messages = [
    { role: 'user', content: bigInitial },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: bigSnap(1) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [
      { type: 'text', text: bigSnap(2) },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'img1' } },
    ] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: [
      { type: 'text', text: bigSnap(3) },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'img2' } },
    ] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't4', content: [
      { type: 'text', text: bigSnap(4) },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'img3' } },
    ] }] },
  ];

  const compacted = compactBrowserMessages(messages);
  // 首轮初始快照与较早的 t1/t2 被折叠，最新 t3/t4 保留完整内容
  assert.match(compacted[0].content, /Folded/);
  assert.match(compacted[0].content, /"goal":"read"/);
  assert.match(compacted[1].content[0].content, /Earlier page snapshot folded/);
  assert.match(compacted[2].content[0].content[0].text, /Earlier page snapshot folded/);
  assert.equal(compacted[3].content[0].content[0].text, bigSnap(3));
  assert.equal(compacted[4].content[0].content[0].text, bigSnap(4));
  // 第 1 张图被折叠，第 2、3 张保留
  assert.equal(compacted[2].content[0].content[1].type, 'text');
  assert.equal(compacted[3].content[0].content[1].type, 'image');
  assert.equal(compacted[4].content[0].content[1].type, 'image');
});

test('compactBrowserMessages with foldStride=3 preserves prompt prefix stability between compaction epochs', () => {
  const bigSnap = (n) => `Executed 1/1 action(s).\nURL: https://example.test/p-${n}\n\n` + '[0-1] button Item\n'.repeat(60);
  const makeMsgs = (count) => [
    { role: 'user', content: 'start goal' },
    ...Array.from({ length: count }, (_, i) => ({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: bigSnap(i) }],
    })),
  ];
  // With maxSnapshots=3, foldStride=3:
  // 4 or 5 snapshots -> excess 1 or 2 -> fold 0 (prefix unchanged!)
  const c5 = compactBrowserMessages(makeMsgs(5), { maxSnapshots: 3, foldStride: 3 });
  assert.equal(c5[1].content[0].content, bigSnap(0));
  // 6, 7 snapshots -> excess 3, 4 -> both fold exactly 3 snapshots (turns 6 & 7 share identical folded prefix!)
  const c6 = compactBrowserMessages(makeMsgs(6), { maxSnapshots: 3, foldStride: 3 });
  const c7 = compactBrowserMessages(makeMsgs(7), { maxSnapshots: 3, foldStride: 3 });
  assert.match(c6[1].content[0].content, /Earlier page snapshot folded/);
  assert.match(c6[3].content[0].content, /Earlier page snapshot folded/);
  assert.equal(c6[4].content[0].content, bigSnap(3));
  assert.equal(c7[4].content[0].content, bigSnap(3));
});

test('runInProcessBrowserAgent upgrades max_tokens to 8192 once when final JSON hits max_tokens', async t => {
  const mcpServer = new McpServer({ name: 'test-stagehand-mt', version: '1.0.0' });
  mcpServer.registerTool('snapshot', { description: 'noop', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '' }] }));
  const seenMaxTokens = [];
  const gateway = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    seenMaxTokens.push(body.max_tokens);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (seenMaxTokens.length === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '{"completed":true,"answer":"trun' } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 4096 } })}\n\n`);
      res.end();
      return;
    }
    const full = JSON.stringify({ completed: true, answer: 'complete-large-json', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: full } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const outcome = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'read',
    allowedTools: [],
    maxTurns: 3,
    signal: AbortSignal.timeout(5_000),
  });
  assert.deepEqual(seenMaxTokens, [4096, 8192]);
  assert.equal(outcome.subtype, 'success');
  assert.equal(JSON.parse(outcome.result).answer, 'complete-large-json');
});

test('runInProcessBrowserAgent executes SSE tool loop over InMemoryTransport and returns structured JSON', async t => {
  const mcpServer = new McpServer({ name: 'test-stagehand', version: '1.0.0' });
  const seenCalls = [];
  mcpServer.registerTool('snapshot', {
    description: 'Take page snapshot',
    inputSchema: { full: z.boolean().optional() },
  }, async ({ full = false }) => {
    seenCalls.push({ tool: 'snapshot', full });
    return { content: [{ type: 'text', text: 'URL: https://example.test/\n\n[0-1] heading Welcome' }] };
  });

  let reqCount = 0;
  const gateway = createServer(async (req, res) => {
    reqCount += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqCount === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'test-model', usage: { input_tokens: 100 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__stagehand__snapshot', input: {} } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"full":true}' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } })}\n\n`);
      res.end();
      return;
    }
    const finalJson = JSON.stringify({ completed: true, answer: 'Welcome', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'test-model', usage: { input_tokens: 150 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: finalJson } })}\n\n`);
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const toolEvents = [];
  const outcome = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'test-model',
    systemPrompt: 'sys',
    initialPrompt: 'read page',
    allowedTools: ['mcp__stagehand__snapshot'],
    maxTurns: 5,
    signal: AbortSignal.timeout(5_000),
    onToolUse: call => toolEvents.push(`use:${call.name}`),
    onToolResult: (call, isErr) => toolEvents.push(`res:${call.name}:${isErr}`),
  });

  assert.equal(outcome.subtype, 'success');
  assert.equal(outcome.turns, 2);
  assert.deepEqual(outcome.usage, { input_tokens: 250, output_tokens: 50 });
  assert.deepEqual(seenCalls, [{ tool: 'snapshot', full: true }]);
  assert.deepEqual(toolEvents, ['use:mcp__stagehand__snapshot', 'res:mcp__stagehand__snapshot:false']);
  assert.equal(JSON.parse(outcome.result).answer, 'Welcome');
});

test('compactBrowserMessages preserves initial referenceImages while folding initial snapshot and older tool screenshots', () => {
  const bigInitial = JSON.stringify({ startUrl: 'https://example.test/0', goal: 'diff mockup' })
    + '\n\n[INITIAL PAGE SNAPSHOT ALREADY LOADED AT https://example.test/0]\n'
    + '[0-1] button Start\n'.repeat(60);
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: bigInitial },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'REF_MOCKUP' } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'URL: https://example.test/1\n' + 'x'.repeat(800) }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 's1' } }] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'URL: https://example.test/2\n' + 'y'.repeat(800) }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 's2' } }] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: [{ type: 'text', text: 'URL: https://example.test/3\n' + 'z'.repeat(800) }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 's3' } }] }] },
  ];

  const compacted = compactBrowserMessages(messages, { maxImages: 2 });
  assert.match(compacted[0].content[0].text, /Folded/);
  // 首轮参考图永不被折叠
  assert.equal(compacted[0].content[1].type, 'image');
  assert.equal(compacted[0].content[1].source.data, 'REF_MOCKUP');
  // 历史工具图仅保留最近 2 张
  assert.equal(compacted[1].content[0].content[1].type, 'text');
  assert.equal(compacted[2].content[0].content[1].type, 'image');
  assert.equal(compacted[3].content[0].content[1].type, 'image');
});

test('runInProcessBrowserAgent runs end-to-end with initialImages and cache_read_input_tokens over Anthropic messages gateway', async t => {
  const mcpServer = new McpServer({ name: 'test-stagehand-refimg', version: '1.0.0' });
  mcpServer.registerTool('audit', { description: 'audit page', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ summary: { contrastIssueCount: 1 } }) }],
  }));

  let turn = 0;
  let firstReqBody = null;
  const gateway = createServer(async (req, res) => {
    turn += 1;
    const reqBody = JSON.parse(await new Response(req).text());
    if (turn === 1) firstReqBody = reqBody;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (turn === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'deepseek-v4.1-flash', usage: { input_tokens: 200, cache_read_input_tokens: 120 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c_1', name: 'mcp__stagehand__audit', input: {} } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } })}\n\n`);
      res.end();
      return;
    }
    const finalJson = JSON.stringify({ completed: true, answer: { defects: ['low-contrast'] }, sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'deepseek-v4.1-flash', usage: { input_tokens: 240, cache_read_input_tokens: 180 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: finalJson } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const outcome = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'sk-demo',
    model: 'deepseek-v4.1-flash',
    initialImages: [{ label: 'mockup.png', mimeType: 'image/png', data: 'QUJD' }],
    systemPrompt: 'sys',
    initialPrompt: 'compare against mockup',
    allowedTools: ['mcp__stagehand__audit'],
    maxTurns: 4,
    signal: AbortSignal.timeout(5_000),
  });

  assert.equal(outcome.subtype, 'success');
  assert.deepEqual(firstReqBody.thinking, { type: 'disabled' });
  assert.ok(firstReqBody.messages.some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(p => p.type === 'image' && p.source?.data === 'QUJD')));
  assert.equal(outcome.usage.input_tokens, 440);
  assert.equal(outcome.usage.output_tokens, 70);
  assert.equal(outcome.usage.cache_read_input_tokens, 300);
});

test('runInProcessBrowserAgent injects LOOP GUARD nudge after 3 consecutive repeated tool calls', async t => {
  const mcpServer = new McpServer({ name: 'test-loop-guard', version: '1.0.0' });
  mcpServer.registerTool('snapshot', { description: 'snap', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: 'URL: https://example.test/\n[0-1] button Same' }],
  }));
  let turn = 0;
  let sawLoopGuard = false;
  const gateway = createServer(async (req, res) => {
    turn += 1;
    const body = JSON.parse(await new Response(req).text());
    if (JSON.stringify(body.messages).includes('[LOOP GUARD:')) sawLoopGuard = true;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (turn <= 3) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 50 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu_${turn}`, name: 'mcp__stagehand__snapshot', input: {} } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
      return;
    }
    const done = JSON.stringify({ completed: true, answer: 'recovered', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 50 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: done } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const outcome = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'test loop',
    allowedTools: ['mcp__stagehand__snapshot'],
    maxTurns: 6,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(outcome.subtype, 'success');
  assert.equal(sawLoopGuard, true);
});

test('detectLoopStagnation catches A<->B oscillation, 3-step cycles, and semantic state stagnation while allowing progress', () => {
  assert.equal(detectLoopStagnation({ recentCallSigs: ['a', 'b', 'c'], recentStateHashes: ['h1', 'h2', 'h3'], consecutiveErrorTurns: 0 }), null);

  const exact = detectLoopStagnation({ recentCallSigs: ['x', 'a', 'a', 'a'] });
  assert.equal(exact?.kind, 'exact_repeat');

  const osc2 = detectLoopStagnation({ recentCallSigs: ['open', 'close', 'open', 'close'] });
  assert.equal(osc2?.kind, 'oscillation');

  const osc3 = detectLoopStagnation({ recentCallSigs: ['s1', 's2', 's3', 's1', 's2', 's3'] });
  assert.equal(osc3?.kind, 'oscillation');

  const stagnant = detectLoopStagnation({
    recentCallSigs: ['click:1', 'click:2', 'scroll:3', 'click:4'],
    recentStateHashes: ['same', 'same', 'same', 'same'],
  });
  assert.equal(stagnant?.kind, 'state_stagnation');

  const h1 = computeToolResultStateHash([{ content: '[TIME BUDGET WARNING: ~15s remaining]\nExecuted 1/1 action(s).\nURL: https://example.test/a\n\n[0-1] button Save' }]);
  const h2 = computeToolResultStateHash([{ content: 'Executed 2/2 action(s).\nURL: https://example.test/a\n\n[0-1] button Save' }]);
  const h3 = computeToolResultStateHash([{ content: 'Executed 1/1 action(s).\nURL: https://example.test/b\n\n[0-1] button Done' }]);
  assert.ok(h1 && h1 === h2, 'same page state with different timing banners should hash identically');
  assert.notEqual(h1, h3, 'changed URL/DOM should produce a different state hash');
});

test('compactBrowserMessages preserves high-signal state banners and headings when folding older snapshots', () => {
  const errSnap = 'Executed 1/1 action(s).\n[NEW FAILED REQUEST: HTTP 422 https://example.test/api/save]\n[STATE DELTA — ALERT/STATUS: "Quota conflict"]\nURL: https://example.test/step-1\n\n[0-1] heading Storage Quota\n' + '[0-2] button Row\n'.repeat(55);
  const laterSnap = n => `Executed 1/1 action(s).\nURL: https://example.test/step-${n}\n\n` + '[0-1] button Next\n'.repeat(55);
  const messages = [
    { role: 'user', content: 'multi-route audit' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: errSnap }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: laterSnap(2) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: laterSnap(3) }] },
  ];
  const compacted = compactBrowserMessages(messages, { maxSnapshots: 2, foldStride: 1 });
  const foldedText = compacted[1].content[0].content;
  assert.match(foldedText, /Earlier page snapshot folded/);
  assert.match(foldedText, /NEW FAILED REQUEST: HTTP 422/);
  assert.match(foldedText, /STATE DELTA — ALERT\/STATUS/);
  assert.match(foldedText, /heading Storage Quota/);
});

test('applyPromptCacheBreakpoints marks system, last tool, and penultimate user block; runInProcessBrowserAgent falls back cleanly on HTTP 400 cache_control rejection', async t => {
  const longSys = 'S'.repeat(300);
  const tools = [{ name: 't1', description: 'a', input_schema: {} }, { name: 't2', description: 'b', input_schema: {} }];
  const msgs = [
    { role: 'user', content: 'initial goal' },
    { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] },
  ];
  const cached = applyPromptCacheBreakpoints({ systemPrompt: longSys, anthropicTools: tools, messages: msgs, enablePromptCache: true });
  assert.deepEqual(cached.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(cached.tools[0].cache_control, undefined);
  assert.deepEqual(cached.tools[1].cache_control, { type: 'ephemeral' });
  assert.equal(cached.messages, msgs, 'default mode keeps messages untouched for automatic prefix KV cache stability');

  const cachedWithMsg = applyPromptCacheBreakpoints({ systemPrompt: longSys, anthropicTools: tools, messages: msgs, enablePromptCache: true, cacheMessageBreakpoint: true });
  assert.deepEqual(cachedWithMsg.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(msgs[0].content, 'initial goal', 'must not mutate input messages');

  // Gateway rejecting cache_control with HTTP 400 triggers automatic single fallback without cache_control
  const mcpServer = new McpServer({ name: 'test-cache-fallback', version: '1.0.0' });
  mcpServer.registerTool('snapshot', { description: 'snap', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  let attempts = 0;
  const gateway = createServer(async (req, res) => {
    attempts += 1;
    const raw = await new Response(req).text();
    if (raw.includes('cache_control')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Unsupported field: cache_control' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const done = JSON.stringify({ completed: true, answer: 'fallback-ok', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 20 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: done } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: longSys,
    initialPrompt: 'read',
    allowedTools: ['mcp__stagehand__snapshot'],
    maxTurns: 2,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(out.subtype, 'success');
  assert.equal(JSON.parse(out.result).answer, 'fallback-ok');
  assert.equal(attempts, 2);
});

test('runInProcessBrowserAgent nudges once for compact JSON when assistant ends with scratchpad prose only', async t => {
  const mcpServer = new McpServer({ name: 'test-json-finalize', version: '1.0.0' });
  mcpServer.registerTool('snapshot', { description: 'snap', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  let reqs = 0;
  const gateway = createServer(async (req, res) => {
    reqs += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text = reqs === 1
      ? 'Page 1 + Page 2 counts verified: alice=2, bob=2.'
      : JSON.stringify({ completed: true, answer: ['alice', 'bob'], sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 15 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'count',
    allowedTools: [],
    maxTurns: 4,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(reqs, 2);
  assert.equal(out.subtype, 'success');
  assert.deepEqual(JSON.parse(out.result).answer, ['alice', 'bob']);
});

test('runInProcessBrowserAgent upgrades max_tokens to 8192 when gateway truncates SSE without message_stop and normalizes tool prefix drift', async t => {
  const mcpServer = new McpServer({ name: 'test-stagehand-trunc', version: '1.0.0' });
  const called = [];
  mcpServer.registerTool('snapshot', { description: 'snap', inputSchema: {} }, async () => {
    called.push('snapshot');
    return { content: [{ type: 'text', text: 'URL: https://example.test/\n[0-1] heading OK' }] };
  });

  const seenMaxTokens = [];
  const gateway = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    seenMaxTokens.push(body.max_tokens);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // First 3 attempts at 4096 simulate a gateway closing right after content_block_stop without stop_reason
    if (body.max_tokens === 4096) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '{"partial":' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.end();
      return;
    }
    if (called.length === 0) {
      // Simulate minor single-underscore drift (mcp__stagehand_snapshot instead of mcp__stagehand__snapshot)
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__stagehand_snapshot', input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } })}\n\n`);
      res.end();
      return;
    }
    const done = JSON.stringify({ completed: true, answer: 'upgraded-and-normalized', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: done } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'read',
    allowedTools: ['mcp__stagehand__snapshot'],
    maxTurns: 4,
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(seenMaxTokens.includes(4096));
  assert.ok(seenMaxTokens.includes(8192));
  assert.deepEqual(called, ['snapshot']);
  assert.equal(out.subtype, 'success');
  assert.equal(JSON.parse(out.result).answer, 'upgraded-and-normalized');
});

test('runInProcessBrowserAgent injects universal TIME BUDGET WARNING on non-snapshot tools when deadline is near', async t => {
  const mcpServer = new McpServer({ name: 'test-budget-warn', version: '1.0.0' });
  mcpServer.registerTool('devtools', { description: 'dt', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: '{"applied":{"viewport":"reset"}}' }],
  }));

  const seenUserMessages = [];
  let reqs = 0;
  const gateway = createServer(async (req, res) => {
    reqs += 1;
    const body = JSON.parse(await new Response(req).text());
    seenUserMessages.push(body.messages);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqs === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_dt', name: 'mcp__stagehand__devtools', input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
      return;
    }
    const done = JSON.stringify({ completed: true, answer: 'wrapped-up', sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: done } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'audit',
    allowedTools: ['mcp__stagehand__devtools'],
    maxTurns: 3,
    deadlineAt: Date.now() + 12_000,
    budgetMs: 120_000,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(out.subtype, 'success');
  const secondTurnToolResult = seenUserMessages[1].at(-1)?.content?.[0]?.content;
  assert.match(String(secondTurnToolResult), /\[TIME BUDGET WARNING: ~\d+s remaining/);
});
