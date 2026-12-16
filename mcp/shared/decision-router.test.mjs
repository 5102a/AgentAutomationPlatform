import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  BROWSER_CORE_TOOL_NAMES,
  DESKTOP_CORE_TOOL_NAMES,
  classifyTaskRoute,
  matchWarmRecipe,
  runDecisionGate,
} from './decision-router.mjs';
import {
  applyPromptCacheBreakpoints,
  callModelMessages,
  convertAnthropicRequestToOpenAi,
  detectGatewayProtocol,
  sanitizeToolInputKeys,
  warmGatewayConnection,
} from './messages-client.mjs';
import {
  normalizeMessagesEndpoint,
  resolveSharedGatewayConfig,
  resolveTaskModelProfile,
} from './gateway-auth.mjs';
import { openStateKernel } from './state-kernel.mjs';

test('classifyTaskRoute selects core vs full toolset purely by capability intent', () => {
  const coreBrowser = classifyTaskRoute({
    domain: 'browser',
    goal: 'Open dashboard, filter pending items, fill form and click submit.',
    speedTier: 'fast',
  });
  assert.equal(coreBrowser.toolset, 'core');
  assert.equal(coreBrowser.compactPrompt, true);
  assert.ok(BROWSER_CORE_TOOL_NAMES.includes('mcp__stagehand__run'));

  const qaBrowser = classifyTaskRoute({
    domain: 'browser',
    goal: 'Run visual QA audit, check contrast ratio, and annotate 3 layout bugs.',
    speedTier: 'auto',
  });
  assert.equal(qaBrowser.toolset, 'full');
  assert.equal(qaBrowser.compactPrompt, false);

  const coreDesktop = classifyTaskRoute({
    domain: 'desktop',
    goal: 'Set Ticket Title to Bug-01, check Urgent, and click Submit.',
    groundingMode: 'auto',
    speedTier: 'auto',
  });
  assert.equal(coreDesktop.toolset, 'core');
  assert.equal(coreDesktop.compactPrompt, true);
  assert.equal(coreDesktop.skipFollowupImages, true);
  assert.ok(DESKTOP_CORE_TOOL_NAMES.includes('act_batch'));
  assert.ok(DESKTOP_CORE_TOOL_NAMES.includes('list_windows'));
  assert.ok(DESKTOP_CORE_TOOL_NAMES.includes('focus_app'));

  const dlBrowser = classifyTaskRoute({
    domain: 'browser',
    goal: 'Download the exported report and inspect the diagnostics.',
    speedTier: 'auto',
  });
  assert.equal(dlBrowser.toolset, 'full');

  const diagBrowser = classifyTaskRoute({
    domain: 'browser',
    goal: 'Click Run Diagnostics and inspect console errors, failed 500 requests, and exceptions.',
    speedTier: 'fast',
  });
  assert.equal(diagBrowser.toolset, 'full');

  const canvasDesktop = classifyTaskRoute({
    domain: 'desktop',
    goal: 'Draw a triangle on the canvas using drag_path and verify stroke count.',
    groundingMode: 'vision',
  });
  assert.equal(canvasDesktop.toolset, 'full');
  assert.equal(canvasDesktop.skipFollowupImages, false);
});

test('matchWarmRecipe matches active verified recipes by origin/app and goal without matching archived or broken ones', () => {
  const kernel = openStateKernel({ dbPath: ':memory:' });
  try {
    kernel.saveRecipe({
      name: 'broken-rec',
      domain: 'browser',
      origin: 'https://shop.test',
      description: 'Submit daily report',
      steps: [{ op: 'click', selector: '#go' }],
      verified: true,
    });
    kernel.recordRecipeOutcome('broken-rec', { ok: false });

    kernel.saveRecipe({
      name: 'good-rec',
      domain: 'browser',
      origin: 'https://portal.test',
      description: 'Submit daily report',
      steps: [{ op: 'click', selector: '#submit' }],
      verified: true,
    });
    kernel.recordRecipeOutcome('good-rec', { ok: true });

    const hit = matchWarmRecipe({
      kernel,
      domain: 'browser',
      target: 'https://portal.test/orders/new',
      goal: 'submit daily report',
    });
    assert.equal(hit?.name, 'good-rec');

    const miss = matchWarmRecipe({
      kernel,
      domain: 'browser',
      target: 'https://other.test/orders',
      goal: 'submit daily report',
    });
    assert.equal(miss, null);
  } finally {
    kernel.close();
  }
});

test('runDecisionGate supports external decision endpoint, fast LM fallback, and strict confidence gating', async t => {
  let reqCount = 0;
  const server = http.createServer(async (req, res) => {
    reqCount += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url === '/decision-low') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choice: body.options[0], confidence: 0.42 }));
      return;
    }
    if (req.url === '/decision-ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choice: body.options[1], confidence: 0.96 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_dec',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: '{"answer":"yes","confidence":0.93}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 20, output_tokens: 8 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const { port } = server.address();

  const okExt = await runDecisionGate({
    kind: 'choose_one',
    state: 'Title=A',
    question: 'Pick button',
    options: ['Cancel', 'Submit'],
    env: { AAP_DECISION_URL: `http://127.0.0.1:${port}/decision-ok` },
  });
  assert.equal(okExt.ok, true);
  assert.equal(okExt.choice, 'Submit');
  assert.equal(okExt.needsReview, false);

  const lowExt = await runDecisionGate({
    kind: 'choose_one',
    state: 'Ambiguous',
    question: 'Pick button',
    options: ['Cancel', 'Submit'],
    env: { AAP_DECISION_URL: `http://127.0.0.1:${port}/decision-low` },
  });
  assert.equal(lowExt.ok, true);
  assert.equal(lowExt.needsReview, true);

  const lmGate = await runDecisionGate({
    kind: 'decide_yes_no',
    state: 'Status shows Submitted',
    proposition: 'The form has been submitted',
    config: { gatewayUrl: `http://127.0.0.1:${port}/v1/messages`, allowEmptyAuth: true, model: 'test-fast' },
    env: {},
  });
  assert.equal(lmGate.ok, true);
  assert.equal(lmGate.source, 'fast_lm_gate');
  assert.equal(lmGate.choice, 'yes');
  assert.equal(lmGate.needsReview, false);
  assert.equal(reqCount, 3);
});

test('applyPromptCacheBreakpoints and warmGatewayConnection keep shared contract clean', async () => {
  const cached = applyPromptCacheBreakpoints({
    systemPrompt: 'X'.repeat(300),
    anthropicTools: [{ name: 'a' }, { name: 'b' }],
    messages: [{ role: 'user', content: 'hi' }],
    enablePromptCache: true,
  });
  assert.deepEqual(cached.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(cached.tools[1].cache_control, { type: 'ephemeral' });

  // Loopback warmGatewayConnection skips without making a socket request or throwing
  await assert.doesNotReject(() => warmGatewayConnection('http://127.0.0.1:9/v1/messages'));
});

test('OpenAI / OpenRouter protocol adapter preserves /chat/completions, vision parts, tool roundtrip, and SSE parsing', async t => {
  assert.equal(normalizeMessagesEndpoint('https://openrouter.ai/api/v1/chat/completions'), 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(detectGatewayProtocol('https://openrouter.ai/api/v1/chat/completions'), 'openai');
  assert.equal(detectGatewayProtocol('http://127.0.0.1:18080/v1/messages'), 'anthropic');
  assert.equal(detectGatewayProtocol('http://127.0.0.1:18080/v1/custom', 'openai'), 'openai');

  const payload = convertAnthropicRequestToOpenAi({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'google/gemini-2.5-flash',
    system: [{ type: 'text', text: 'System instruction' }],
    tools: [{ name: 'click', description: 'Click target', input_schema: { type: 'object', properties: { id: { type: 'string' } } } }],
    thinking: { type: 'disabled' },
    providerSort: 'latency',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: 'Click button' },
      ],
    }],
  });
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[1].content[0].type, 'image_url');
  assert.equal(payload.messages[1].content[0].image_url.url, 'data:image/png;base64,AAAA');
  assert.deepEqual(payload.reasoning, { enabled: false });
  assert.deepEqual(payload.provider, { sort: 'latency' });
  assert.equal(payload.tools[0].function.name, 'click');

  const localGatewayPayload = convertAnthropicRequestToOpenAi({
    url: 'http://127.0.0.1:18080/v1/chat/completions',
    model: 'google/gemini-3.5-flash-lite',
    system: 'Sys',
    thinking: { type: 'disabled' },
    providerSort: 'latency',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(localGatewayPayload.reasoning, { enabled: false });
  assert.deepEqual(localGatewayPayload.provider, { sort: 'latency' });

  const seenBodies = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seenBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model: 'fast-oa', choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'click', arguments: '{"id":' } }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"e9"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 80 } } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const { port } = server.address();

  const out = await callModelMessages({
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    authToken: 'test-tok',
    model: 'fast-oa',
    system: 'Sys',
    tools: [{ name: 'click', description: 'Click', input_schema: { type: 'object', properties: { id: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } }, { type: 'text', text: 'Go' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c0', name: 'click', input: { id: 'e1' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c0', content: [{ type: 'text', text: 'Done' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'CCCC' } }] }] },
    ],
    stream: true,
    maxRetries: 0,
  });
  assert.equal(out.body.stop_reason, 'tool_use');
  assert.deepEqual(out.body.content, [{ type: 'tool_use', id: 'call_1', name: 'click', input: { id: 'e9' } }]);
  assert.equal(out.body.usage.cache_read_input_tokens, 80);
  assert.equal(seenBodies[0].messages.some(m => m.role === 'tool' && m.tool_call_id === 'c0'), true);
});

test('multi-gateway cascade config and OpenRouter Decisions protocol gate cleanly', async t => {
  const gwCfg = resolveSharedGatewayConfig({
    env: {
      AAP_GATEWAY_URL: 'https://fast.example.test/v1/messages',
      AAP_FAST_MODEL: 'fast-v1',
      AAP_FAST_GATEWAY_URL: 'http://127.0.0.1:18080/v1/messages',
      AAP_ESCALATION_MODEL: 'strong-v2',
      AAP_ESCALATION_GATEWAY_URL: 'https://openrouter.ai/api/v1/chat/completions',
      AAP_OPENROUTER_PROVIDER_SORT: 'latency',
    },
  });
  const prof = resolveTaskModelProfile({ gatewayConfig: gwCfg, speedTier: 'fast' });
  assert.equal(prof.model, 'fast-v1');
  assert.equal(prof.gatewayUrl, 'http://127.0.0.1:18080/v1/messages');
  assert.equal(prof.providerSort, 'latency');
  assert.equal(prof.escalation?.model, 'strong-v2');
  assert.equal(prof.escalation?.gatewayUrl, 'https://openrouter.ai/api/v1/chat/completions');

  const decServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(body.questions.decision.type, 'noul');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answers: { decision: { type: 'noul', noul: 0.94 } } }));
  });
  await new Promise(resolve => decServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => decServer.close(() => resolve())));
  const decOut = await runDecisionGate({
    kind: 'decide_yes_no',
    state: 'Panel shows Connected',
    proposition: 'Target panel is connected',
    env: {
      AAP_DECISION_URL: `http://127.0.0.1:${decServer.address().port}/api/alpha/decisions`,
      AAP_DECISION_MODEL: 'liquid/d1.3-ultra',
    },
  });
  assert.equal(decOut.ok, true);
  assert.equal(decOut.source, 'openrouter_decisions');
  assert.equal(decOut.choice, 'yes');
  assert.equal(decOut.needsReview, false);
});

test('sanitizeToolInputKeys removes invisible Unicode chars and trailing punctuation without clobbering valid keys', () => {
  const cleaned = sanitizeToolInputKeys({
    actions: [
      { type: 'click', 'elementId\u200e': 'e5', 'axAction\u200e': 'toggle' },
      { type: 'click', 'elementId: ': 'e6', 'elementId?': 'e7' },
      { type: 'click', elementId: 'e8', 'elementId\u200e': 'e99' },
    ],
    headers: { 'X-Custom-Header': 'val' },
  });
  assert.deepEqual(cleaned.actions[0], { type: 'click', elementId: 'e5', axAction: 'toggle' });
  assert.equal(cleaned.actions[1].elementId, 'e6');
  assert.equal(cleaned.actions[2].elementId, 'e8');
  assert.deepEqual(cleaned.headers, { 'X-Custom-Header': 'val' });
});
