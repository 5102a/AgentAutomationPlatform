import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { compactBrowserMessages, runInProcessBrowserAgent } from './browser-agent-loop.mjs';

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

test('runInProcessBrowserAgent upgrades max_tokens to 4096 once when final JSON hits max_tokens', async t => {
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
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1536 } })}\n\n`);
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
  assert.deepEqual(seenMaxTokens, [1536, 4096]);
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
