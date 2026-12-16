import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { checkProgress, prepareProgress, readProgress } from './browser-progress.mjs';
import { z } from 'zod';
import {
  applyPromptCacheBreakpoints,
  compactBrowserMessages,
  computeToolResultStateHash,
  detectLoopStagnation,
  runInProcessBrowserAgent,
  tryCoerceConcisePlainFinalText,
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
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 200, cache_read_input_tokens: 120 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c_1', name: 'mcp__stagehand__audit', input: {} } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } })}\n\n`);
      res.end();
      return;
    }
    const finalJson = JSON.stringify({ completed: true, answer: { defects: ['low-contrast'] }, sources: ['https://example.test/'] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 240, cache_read_input_tokens: 180 } } })}\n\n`);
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
    model: 'claude-sonnet-4-5',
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

async function runSnapshotLoop(t, { capture, budgetMs, progressCheck, snapshots = ['Same', 'Same', 'Same'], vary = false, fail = false, tool = 'snapshot', deadlineAt, signal } = {}) {
  const mcpServer = new McpServer({ name: 'test-loop-guard', version: '1.0.0' });
  mcpServer.registerTool(tool, { description: 'snap', inputSchema: { full: z.boolean().optional() } }, async () => ({
    isError: fail,
    content: [{ type: 'text', text: 'URL: https://example.test/\n[0-1] button ' + snapshots[turn - 1] }],
  }));
  let turn = 0;
  let sawLoopGuard = false;
  const gateway = createServer(async (req, res) => {
    turn += 1;
    const body = JSON.parse(await new Response(req).text());
    capture?.messages.push(body.messages);
    if (JSON.stringify(body.messages).includes('[LOOP GUARD:')) sawLoopGuard = true;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const draft = snapshots[turn - 1] === null;
    if (turn <= snapshots.length && !draft) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 50 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu_${turn}`, name: 'mcp__stagehand__' + tool, input: vary ? { full: turn % 2 === 1 } : {} } })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
      return;
    }
    const done = draft ? 'still computing' : JSON.stringify({ completed: true, answer: 'recovered', sources: ['https://example.test/'] });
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
    allowedTools: ['mcp__stagehand__' + tool],
    progressCheck,
    budgetMs,
    deadlineAt,
    maxTurns: 6,
    signal: signal ?? AbortSignal.timeout(10_000),
  });
  assert.equal(outcome.subtype, 'success');
  if (capture) {
    const { timings, ...stable } = outcome;
    capture.outcome = stable;
  }
  return sawLoopGuard;
}

test('runInProcessBrowserAgent injects LOOP GUARD nudge after 3 consecutive repeated tool calls', async t => {
  assert.equal(await runSnapshotLoop(t), true);
});

function progressReply(advanced, noise, blocked = false, state = released.state) {
  return {
    calls: 1, elapsed_ms: 10, cost_usd: 0.01, known_cost_usd: 0.01, needs_review: false,
    items: [{
      id: prepareProgress(state).items[0].id, status: 'ok', advice: 'assist', needs_review: false,
      receipts: [{ status: 'ok', wave: 1, elapsed_ms: 9, cost_usd: 0.01 }],
      results: Object.entries({ advanced, noise, blocked }).map(([id, answer]) => ({
        id, answer, model: 'mock-v1', confidence: 0.95, p_yes: answer ? 0.95 : 0.05, wave: 1, status: 'ok', needs_review: false,
      })),
    }],
  };
}

test('progress requires unambiguous counterevidence and a complete single-batch receipt', () => {
  assert.equal(readProgress({ structuredContent: progressReply(true, false) }, released.state), 'progress');
  assert.equal(readProgress(progressReply(false, true), released.state), 'stalled');
  assert.equal(readProgress(progressReply(true, false), 'different evidence'), 'review');
  for (const reply of [null, {}, progressReply(true, true), progressReply(false, false), progressReply(true, false, true)]) {
    assert.equal(readProgress(reply, released.state), 'review');
  }
  for (const corrupt of [
    b => { b.needs_review = true; },
    b => { b.cost_usd = null; },
    b => { b.items[0].receipts[0].status = 'timeout'; },
    b => { b.items[0].results[0].confidence = 0.79; },
    b => { b.items[0].results[0].p_yes = 0.1; },
    b => { b.items[0].results[0].id = 'noise'; },
    b => { b.items[0].results[1].model = 'other'; },
    b => { b.items[0].results.forEach(r => { r.model = ''; }); },
    b => { b.items[0].results[2].needs_review = true; },
  ]) {
    const batch = progressReply(true, false);
    corrupt(batch);
    assert.equal(readProgress(batch, released.state), 'review');
  }
  for (const state of ['  ', 'x'.repeat(1201), {}]) assert.throws(() => prepareProgress(state));
});

const released = { source: 'synthetic', approvedForExport: true, turn: 3, before: '40%', after: '60%', state: 'Goal: finish. 20%, 40%, 60%.' };
const growing = ['20%', '40%', '60%'];

test('a single approved comparison can correct both guard directions without forwarding the tool transcript', async t => {
  const calls = [];
  const progressCheck = {
    turn: 3,
    evidence: () => ({ ...released, ignored: 'private' }),
    decisionBatch: args => { calls.push(args); return progressReply(true, false); },
  };
  assert.equal(await runSnapshotLoop(t, { snapshots: growing }), true);
  assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck }), false);
  assert.deepEqual(calls, [prepareProgress(released.state)]);
  const noisy = { snapshots: ['clock 1', 'clock 2', 'clock 3'], vary: true };
  assert.equal(await runSnapshotLoop(t, noisy), false);
  progressCheck.evidence = () => ({ ...released, before: 'clock 2', after: 'clock 3', state: 'Goal: finish. Only clock 2 to clock 3.' });
  progressCheck.decisionBatch = args => { calls.push(args); return progressReply(false, true, false, args.items[0].state); };
  assert.equal(await runSnapshotLoop(t, { ...noisy, progressCheck }), true);
  assert.equal(calls.length, 2);
});

test('shadow ablation preserves the baseline transcript and outcome in both directions', async t => {
  const clock = { ...released, before: 'clock 2', after: 'clock 3', state: 'Pending, clock 2 to clock 3.' };
  for (const [options, summary, expected] of [
    [{ snapshots: growing }, released, { baseline: 'exact_repeat', candidate: null, change: 'remove', verdict: 'progress' }],
    [{ snapshots: ['clock 1', 'clock 2', 'clock 3'], vary: true }, clock,
      { baseline: null, candidate: 'observation_noise', change: 'add', verdict: 'stalled' }],
  ]) {
    const baseline = { messages: [] };
    const shadow = { messages: [] };
    const records = [];
    const calls = [];
    const progressCheck = {
      mode: 'shadow', turn: 3, evidence: () => summary,
      decisionBatch: args => {
        calls.push(args);
        return progressReply(summary === released, summary === clock, false, summary.state);
      },
      onShadow: async record => { records.push(record); throw new Error('observer failure'); },
    };
    const original = await runSnapshotLoop(t, { ...options, capture: baseline });
    assert.equal(await runSnapshotLoop(t, { ...options, capture: shadow, progressCheck }), original);
    assert.deepEqual(shadow, baseline);
    assert.deepEqual(records, [{ turn: 3, ...expected, risk: 'none' }]);
    assert.deepEqual(calls, [prepareProgress(summary.state)]);
  }
});

test('shadow skips disabled or risky checks and withholds ambiguous decisions', async t => {
  const records = [];
  let calls = 0;
  let evidenceCalls = 0;
  const progressCheck = {
    mode: 'shadow', turn: 3, onShadow: record => records.push(record),
    evidence: () => { evidenceCalls++; return released; },
    decisionBatch: () => { calls++; return progressReply(true, true); },
  };
  for (const patch of [{ mode: undefined }, { mode: 'Shadow' }, { mode: null }, { onShadow: undefined }]) {
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck: { ...progressCheck, ...patch } }), true);
  }
  assert.deepEqual(records, []);
  for (const [options, risk] of [
    [{ snapshots: ['[ACCESS_GATE_DETECTED: private]', '40%', '60%'] }, 'guarded'],
    [{ snapshots: ['20%', '40%', '40%'] }, 'guarded'],
    [{ deadlineAt: Date.now() + 5000 }, 'review'],
    [{ progressCheck: { ...progressCheck, evidence: () => ({ ...released, approvedForExport: false }) } }, 'review'],
    [{ progressCheck: { ...progressCheck, evidence: () => ({ ...released, before: '20%' }) } }, 'review'],
    [{}, 'review'],
  ]) {
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck, ...options }), true);
    assert.deepEqual(records.splice(0), [{ turn: 3, baseline: 'exact_repeat', candidate: 'exact_repeat',
      change: 'keep', verdict: 'review', risk }]);
  }
  assert.equal(evidenceCalls, 1);
  assert.equal(calls, 1);
});

test('dynamic stop warning bars dispatch, including evidence that crosses the threshold', async t => {
  let calls = 0;
  let evidenceCalls = 0;
  const progressCheck = {
    turn: 3, evidence: () => { evidenceCalls++; return released; },
    decisionBatch: () => { calls++; return progressReply(true, false); },
  };
  const records = [];
  for (const check of [progressCheck, { ...progressCheck, mode: 'shadow', onShadow: record => records.push(record) }]) {
    const capture = { messages: [] };
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck: check, capture,
      budgetMs: 300_000, deadlineAt: Date.now() + 60_000 }), true);
    assert.match(capture.messages.at(-1).at(-1).content[0].content, /TIME BUDGET WARNING/);
  }
  assert.equal(evidenceCalls, 0);
  assert.equal(records[0].risk, 'review');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  progressCheck.evidence = () => { evidenceCalls++; now += 2000; return released; };
  const context = { turn: 3, deadlineAt: now + 72_000, warnThresholdMs: 66_000, previous: '40%', current: '60%' };
  assert.equal(await checkProgress(progressCheck, context), 'review');
  assert.equal(evidenceCalls, 1);
  assert.equal(calls, 0);
});

test('shadow never waits for evidence or dispatch, starts no late request and honors abort', { timeout: 3000 }, async t => {
  for (const holdEvidence of [true, false]) {
    const controller = new AbortController();
    const pending = Promise.withResolvers();
    const observed = Promise.withResolvers();
    let calls = 0;
    const progressCheck = {
      mode: 'shadow', turn: 3, onShadow: observed.resolve,
      evidence: () => holdEvidence ? pending.promise : released,
      decisionBatch: () => { calls++; return pending.promise; },
    };
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck, signal: controller.signal }), true);
    if (holdEvidence) pending.resolve(released);
    else controller.abort(new Error('private'));
    assert.deepEqual(await observed.promise, { turn: 3, baseline: 'exact_repeat', candidate: 'exact_repeat',
      change: 'keep', verdict: 'review', risk: 'review' });
    assert.equal(calls, holdEvidence ? 0 : 1);
  }
});

test('unchanged observations, access gates, failed calls, non-snapshots and unapproved summaries never dispatch', async t => {
  let calls = 0;
  let evidenceCalls = 0;
  const progressCheck = { turn: 3, evidence: () => { evidenceCalls++; return released; }, decisionBatch: () => { calls++; } };
  for (const options of [{ snapshots: ['1', '2', '2'] }, { fail: true }, { tool: 'run' },
    { snapshots: ['[ACCESS_GATE_DETECTED: mfa]', '40%', '60%'] }, { deadlineAt: Date.now() + 2_000 }]) {
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck, ...options }), true);
  }
  assert.equal(evidenceCalls, 0);
  assert.equal(calls, 0);
  for (const patch of [{ source: 'raw' }, { approvedForExport: false }, { turn: 2 }, { state: '' }, { before: '20%' }, { after: '70%' },
    { state: 'Goal: finish. 20%, 60%, 40%.' }, { state: 'Goal: finish. 40%, 60%, 40%.' }]) {
    progressCheck.evidence = () => ({ ...released, ...patch });
    assert.equal(await runSnapshotLoop(t, { snapshots: growing, progressCheck }), true);
  }
  assert.equal(calls, 0);
});

test('a draft between snapshots breaks the consecutive evidence window', async t => {
  let evidenceCalls = 0;
  let decisions = 0;
  const progressCheck = {
    turn: 4,
    evidence: () => { evidenceCalls++; return { ...released, turn: 4 }; },
    decisionBatch: () => { decisions++; return progressReply(true, false); },
  };
  assert.equal(await runSnapshotLoop(t, { snapshots: ['20%', '40%', null, '60%'], progressCheck }), true);
  assert.equal(evidenceCalls, 0);
  assert.equal(decisions, 0);
});

test('failure preserves the guard without retry and parent cancellation interrupts a hanging callback', async t => {
  let calls = 0;
  const progressCheck = {
    turn: 3, evidence: () => released,
    decisionBatch: () => { calls++; throw new Error('transport'); },
  };
  assert.equal(await runSnapshotLoop(t, { snapshots: [...growing, '80%'], progressCheck }), true);
  assert.equal(calls, 1);
  const controller = new AbortController();
  progressCheck.decisionBatch = () => {
    controller.abort(new Error('cancel task'));
    return new Promise(() => {});
  };
  await assert.rejects(runSnapshotLoop(t, { snapshots: growing, progressCheck, signal: controller.signal }), /cancel task/);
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

test('computeToolResultStateHash tracks semanticHash across Snapshot Deltas and multi-tool turns skip trailing mutations after early stop', async t => {
  const h1 = computeToolResultStateHash([{
    is_error: false,
    content: 'Executed 1/1 action(s).\nURL: https://app.test/\n\n[SNAPSHOT DELTA #1 vs Anchor #1 | hash=abcdef1234567890 | +1/-0 lines]\n  + [0-9] text "ok"',
  }]);
  const h2 = computeToolResultStateHash([{
    is_error: false,
    content: 'Executed 1/1 action(s).\nURL: https://app.test/\n\n[SNAPSHOT DELTA #2 vs Anchor #1 | hash=abcdef1234567890 | +2/-0 lines]\n  + [0-9] text "ok"',
  }]);
  assert.equal(h1, h2, 'same semanticHash in Snapshot Delta must produce identical stagnation hash');

  const mcpServer = new McpServer({ name: 'test-multi-stop', version: '1.0.0' });
  const dispatched = [];
  mcpServer.registerTool('run', { description: 'run', inputSchema: {} }, async input => {
    dispatched.push(input);
    return {
      isError: true,
      content: [{ type: 'text', text: 'POINT_APPROVAL_REQUIRED (0 actions dispatched): Confirm action' }],
    };
  });

  const seenToolResults = [];
  let reqs = 0;
  const gateway = createServer(async (req, res) => {
    reqs += 1;
    const body = JSON.parse(await new Response(req).text());
    if (reqs === 2) seenToolResults.push(...body.messages.at(-1).content);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqs === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-1' }] } } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_2', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-2' }] } } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } })}\n\n`);
      res.end();
      return;
    }
    const done = JSON.stringify({ completed: false, answer: 'paused', sources: [] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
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
    systemPrompt: 'sys',
    initialPrompt: 'test',
    allowedTools: ['mcp__stagehand__run'],
    maxTurns: 3,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(out.subtype, 'success');
  assert.equal(dispatched.length, 1, 'second mutating tool_use in same turn must not dispatch after POINT_APPROVAL_REQUIRED');
  assert.equal(seenToolResults.length, 2);
  assert.equal(seenToolResults[1].tool_use_id, 'tu_2');
  assert.equal(seenToolResults[1].is_error, true);
  assert.match(String(seenToolResults[1].content), /SKIPPED_AFTER_EARLY_STOP/);
});

test('runInProcessBrowserAgent exits in 1 LLM turn when tool returns localFinish verified receipt', async t => {
  const mcpServer = new McpServer({ name: 'test-local-finish', version: '1.0.0' });
  mcpServer.registerTool('run', { description: 'run', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: '[LOCAL VERIFY PASSED] Executed 2/2 action(s).' }],
    structuredContent: { localFinish: { completed: true, answer: { status: 'Submitted' }, sources: ['https://app.test/done'] } },
  }));

  let reqs = 0;
  const gateway = createServer(async (req, res) => {
    reqs += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 15 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_lf', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-1' }], verify: [{ text: 'Submitted' }], finishAnswer: { status: 'Submitted' } } } })}\n\n`);
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } })}\n\n`);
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
    initialPrompt: 'test',
    allowedTools: ['mcp__stagehand__run'],
    maxTurns: 4,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(out.subtype, 'success');
  assert.equal(out.requests, 1, 'localFinish must eliminate the extra LLM confirmation turn');
  assert.equal(out.verifiedLocally, true);
  assert.deepEqual(JSON.parse(out.result), { completed: true, answer: { status: 'Submitted' }, sources: ['https://app.test/done'] });
});

test('runInProcessBrowserAgent switches to resolveEscalationTarget after consecutive error turns', async t => {
  const mcpServer = new McpServer({ name: 'test-esc', version: '1.0.0' });
  mcpServer.registerTool('snapshot', { description: 'snap', inputSchema: {} }, async () => ({
    isError: true,
    content: [{ type: 'text', text: 'STALE_TARGET' }],
  }));
  mcpServer.registerTool('query', { description: 'query', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: 'OK' }],
  }));

  const seenCalls = [];
  const gateway = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    seenCalls.push({ url: req.url, model: body.model, toolsCount: (body.tools || []).length });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (seenCalls.length <= 2) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: body.model, usage: { input_tokens: 10 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu_${seenCalls.length}`, name: 'mcp__stagehand__snapshot', input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } })}\n\n`);
      res.end();
      return;
    }
    const done = JSON.stringify({ completed: true, answer: 'escalated ok', sources: [] });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: body.model, usage: { input_tokens: 10 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: done } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const port = gateway.address().port;

  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${port}/fast/v1/messages`,
    authToken: 'tok-fast',
    model: 'fast-model',
    resolveEscalationTarget: async () => ({
      gatewayUrl: `http://127.0.0.1:${port}/strong/v1/messages`,
      authToken: 'tok-strong',
      model: 'strong-model',
    }),
    systemPrompt: 'sys',
    initialPrompt: 'test',
    allowedTools: ['mcp__stagehand__snapshot'],
    fallbackTools: ['mcp__stagehand__snapshot', 'mcp__stagehand__query'],
    maxTurns: 5,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(out.subtype, 'success');
  assert.equal(seenCalls.length, 3);
  assert.equal(seenCalls[0].model, 'fast-model');
  assert.equal(seenCalls[2].model, 'strong-model');
  assert.equal(seenCalls[2].url, '/strong/v1/messages');
  assert.equal(seenCalls[2].toolsCount, 2);
});

test('browser keeps the proven compatible parameter set within a task after opaque HTTP 400', async t => {
  const mcpServer = new McpServer({ name: 'test-fallback', version: '1' });
  mcpServer.registerTool('snapshot', { inputSchema: {} }, async () => ({ content: [] }));
  const attempts = [];
  let accepted = 0;
  const gateway = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    attempts.push(Boolean(body.thinking));
    res.setHeader('content-type', 'application/json');
    if (body.thinking) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { message: 'Unsupported parameter' } }));
    }
    const text = ++accepted === 1 ? 'Reading done.' : '{"completed":true,"answer":"ok"}';
    res.end(JSON.stringify({ model: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());
  const result = await runInProcessBrowserAgent({
    mcpServer, gatewayUrl: 'http://127.0.0.1:' + gateway.address().port + '/v1/messages',
    authToken: 'test', model: 'm', systemPrompt: 'test', initialPrompt: 'read',
    maxTurns: 3, allowedTools: [], signal: AbortSignal.timeout(5000),
  });
  assert.deepEqual(attempts, [true, false, false]);
  assert.equal(result.requests, attempts.length);
  assert.equal(result.timings.durationsMs.length, attempts.length);
  assert.equal(JSON.parse(result.result).answer, 'ok');
});

test('Top-10 #2: concise plain acknowledgement after read-only tool coerces locally without Turn-3 JSON repair and records ttfbMs', async t => {
  assert.ok(tryCoerceConcisePlainFinalText({ finalText: 'OK', executedTools: new Set(['screenshot']), lastObservedUrl: 'https://example.test/', hasMutated: false }));
  assert.equal(tryCoerceConcisePlainFinalText({ finalText: 'Draft notes: partial', executedTools: new Set(['run']), hasMutated: true }), null);
  assert.equal(tryCoerceConcisePlainFinalText({ finalText: 'OK', executedTools: new Set(), hasMutated: false }), null);

  const mcpServer = new McpServer({ name: 'test-coerce-ok', version: '1.0.0' });
  mcpServer.registerTool('screenshot', { description: 'shot', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ path: '/tmp/shot.png', url: 'https://example.test/page' }) }],
  }));

  let reqs = 0;
  const gateway = createServer(async (req, res) => {
    reqs += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqs === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 12 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_shot', name: 'mcp__stagehand__screenshot', input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
      return;
    }
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 15 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`);
    res.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const modelTurns = [];
  const out = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'm',
    systemPrompt: 'sys',
    initialPrompt: 'capture screenshot',
    allowedTools: ['mcp__stagehand__screenshot'],
    maxTurns: 4,
    onModelTurn: entry => { modelTurns.push(entry); },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(reqs, 2, 'concise "OK" after screenshot must coerce locally without Turn-3 JSON repair');
  assert.equal(out.subtype, 'success');
  assert.equal(out.localCoercedFinal, true);
  assert.equal(JSON.parse(out.result).completed, true);
  assert.equal(modelTurns.length, 2);
  assert.equal(typeof modelTurns[0].ttfbMs, 'number');
});
