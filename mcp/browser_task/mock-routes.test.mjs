import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createMockRouteEvaluator,
  hasAdvancedMockRoutes,
  maxMockRoutesBytes,
  normalizeMockRoutes,
  stripMockRoutesForExtension,
} from './mock-routes.mjs';

test('normalizeMockRoutes supports multiple GET/POST routes with custom status, headers, and JSON/text bodies', () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/v1/profile*',
      method: 'get',
      status: 200,
      body: { user: 'qa', quota: 99 },
    },
    {
      urlPattern: '*/api/v1/orders*',
      method: 'POST',
      status: 201,
      headers: { 'X-Mock-Source': 'aap-ext' },
      body: { orderId: 'ORD-1' },
    },
    {
      urlPattern: '*/api/v1/health*',
      body: 'ok',
    },
  ]);

  assert.equal(routes.length, 3);
  assert.equal(routes[0].method, 'GET');
  assert.equal(routes[0].headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(routes[0].body, '{"user":"qa","quota":99}');

  assert.equal(routes[1].status, 201);
  assert.equal(routes[1].headers['x-mock-source'], 'aap-ext');
  assert.equal(routes[1].headers['content-type'], 'application/json; charset=utf-8');

  assert.equal(routes[2].method, undefined);
  assert.equal(routes[2].status, 200);
  assert.equal(routes[2].headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(routes[2].body, 'ok');
  assert.equal(hasAdvancedMockRoutes(routes), false);
});

test('normalizeMockRoutes rejects empty, invalid method/status/header, and oversized payloads', () => {
  assert.throws(() => normalizeMockRoutes([]), /non-empty array/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '' }]), /urlPattern/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', method: 'TRACE' }]), /method/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', status: 999 }]), /status/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', headers: { 'bad header': '1' } }]), /headers/);
  assert.throws(
    () => normalizeMockRoutes(Array.from({ length: 21 }, (_, i) => ({ urlPattern: `*/api/${i}*` }))),
    /at most 20/,
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/big*', body: 'x'.repeat(maxMockRoutesBytes + 1000) }]),
    /exceeds/,
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/slow*', delayMs: 20000 }]),
    /delayMs/,
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/err*', failReason: 'NotARealReason' }]),
    /failReason/,
  );
});

test('normalizeMockRoutes supports delayMs and failReason for slow/offline simulation', () => {
  const routes = normalizeMockRoutes([
    { urlPattern: '*/api/slow*', delayMs: 350, body: { ok: true } },
    { urlPattern: '*/api/offline*', failReason: 'InternetDisconnected' },
  ]);
  assert.equal(routes[0].delayMs, 350);
  assert.equal(routes[0].failReason, undefined);
  assert.equal(routes[1].failReason, 'InternetDisconnected');
  assert.equal(routes[1].delayMs, undefined);
});

test('composite request matching combines URL, method, requestHeaders, and body matchers', () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/graphql*',
      method: 'POST',
      requestHeaders: {
        'X-Tenant': 'acme-*',
        'x-trace-id': '*',
        'content-type': '*json*',
      },
      requestBodyContains: 'CreateOrder',
      requestBodyRegex: '"amount"\\s*:\\s*\\d+',
      requestBodyJson: {
        operationName: 'CreateOrder',
        variables: { currency: 'CNY' },
      },
      status: 201,
      body: { data: { orderId: 'MOCK-1' } },
    },
  ]);

  assert.equal(hasAdvancedMockRoutes(routes), true);
  const evaluator = createMockRouteEvaluator(routes);

  // 1) All conditions match
  const hit = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://app.example.test/api/graphql?v=2',
      method: 'POST',
      headers: {
        'x-tenant': 'acme-prod',
        'X-Trace-Id': 'tr-99',
        'Content-Type': 'application/json; charset=utf-8',
      },
      postData: JSON.stringify({
        operationName: 'CreateOrder',
        variables: { amount: 500, currency: 'CNY', extra: true },
      }),
    },
  });
  assert.equal(hit.action, 'fulfill');
  assert.equal(hit.status, 201);
  assert.deepEqual(JSON.parse(hit.body), { data: { orderId: 'MOCK-1' } });

  // 2) Wrong header -> continue
  const wrongHeader = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://app.example.test/api/graphql',
      method: 'POST',
      headers: {
        'x-tenant': 'other-corp',
        'x-trace-id': 'tr-99',
        'content-type': 'application/json',
      },
      postData: JSON.stringify({ operationName: 'CreateOrder', variables: { amount: 500, currency: 'CNY' } }),
    },
  });
  assert.equal(wrongHeader.action, 'continue');

  // 3) Wrong JSON body field -> continue
  const wrongBody = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://app.example.test/api/graphql',
      method: 'POST',
      headers: {
        'x-tenant': 'acme-prod',
        'x-trace-id': 'tr-99',
        'content-type': 'application/json',
      },
      postData: JSON.stringify({ operationName: 'CreateOrder', variables: { amount: 500, currency: 'USD' } }),
    },
  });
  assert.equal(wrongBody.action, 'continue');
});

test('programmable handler supports dynamic decision, boolean shorthand, route fallback, and persistent state', () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/orders*',
      method: 'POST',
      handler: `({ request, state }) => {
        state.hits = (state.hits || 0) + 1;
        if (request.headers['x-mode'] === 'flaky' && state.hits === 1) {
          return { action: 'fulfill', status: 503, body: { error: 'retry_me', attempt: state.hits } };
        }
        if (request.json?.action === 'vip') {
          return true; // fall back to static route response
        }
        if (request.json?.action === 'rewrite-req') {
          return {
            action: 'modifyRequest',
            headers: { ...request.headers, 'x-patched': 'yes' },
            postData: { ...request.json, injected: true },
          };
        }
        return false; // let next route handle
      }`,
      status: 200,
      body: { tier: 'VIP-STATIC' },
    },
    {
      urlPattern: '*/api/orders*',
      method: 'POST',
      handler: `if (request.query.fallback === '1') return { status: 202, body: { from: 'route-2' } };`,
    },
  ]);

  // stripMockRoutesForExtension must never send handler source code to the Chrome extension
  const stripped = stripMockRoutesForExtension(routes);
  assert.equal(stripped[0].handler, undefined);
  assert.equal(stripped[0].hasHandler, true);

  const evaluator = createMockRouteEvaluator(routes);

  // Hit #1: flaky -> 503
  const r1 = evaluator.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/orders', method: 'POST', headers: { 'x-mode': 'flaky' }, postData: '{}' },
  });
  assert.equal(r1.action, 'fulfill');
  assert.equal(r1.status, 503);
  assert.deepEqual(JSON.parse(r1.body), { error: 'retry_me', attempt: 1 });

  // Hit #2: flaky now passes route 0 (state.hits === 2) and falls through to route 1 via query
  const r2 = evaluator.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/orders?fallback=1', method: 'POST', headers: { 'x-mode': 'flaky' }, postData: '{}' },
  });
  assert.equal(r2.action, 'fulfill');
  assert.equal(r2.status, 202);
  assert.deepEqual(JSON.parse(r2.body), { from: 'route-2' });

  // Hit #3: boolean true uses static route response
  const r3 = evaluator.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/orders', method: 'POST', headers: {}, postData: JSON.stringify({ action: 'vip' }) },
  });
  assert.equal(r3.action, 'fulfill');
  assert.equal(r3.status, 200);
  assert.deepEqual(JSON.parse(r3.body), { tier: 'VIP-STATIC' });

  // Hit #4: modifyRequest rewrites headers & postData
  const r4 = evaluator.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/orders', method: 'POST', headers: { 'x-orig': '1' }, postData: JSON.stringify({ action: 'rewrite-req' }) },
  });
  assert.equal(r4.action, 'continue');
  assert.equal(r4.requestOverride?.headers['x-patched'], 'yes');
  assert.equal(r4.requestOverride?.headers['x-orig'], '1');
  assert.deepEqual(JSON.parse(r4.requestOverride?.postData), { action: 'rewrite-req', injected: true });
});

test('response stage rewrites real backend JSON and strips content-encoding and content-length headers', () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/v1/profile*',
      stage: 'response',
      handler: `({ request, response }) => {
        if (request.headers['x-role'] === 'tester' && response.json) {
          return {
            action: 'fulfill',
            status: response.status,
            body: { ...response.json, role: 'superadmin', patched: true },
          };
        }
        return { action: 'continue' };
      }`,
    },
  ]);

  const evaluator = createMockRouteEvaluator(routes);
  const rawBackendJson = JSON.stringify({ name: 'Alice', role: 'guest' });
  const decision = evaluator.evaluate({
    phase: 'response',
    request: {
      url: 'https://x.test/api/v1/profile',
      method: 'GET',
      headers: { 'X-Role': 'tester' },
    },
    response: {
      status: 200,
      statusText: 'OK',
      headers: [
        { name: 'Content-Type', value: 'application/json; charset=utf-8' },
        { name: 'Content-Encoding', value: 'gzip' },
        { name: 'Content-Length', value: '42' },
        { name: 'Transfer-Encoding', value: 'chunked' },
        { name: 'X-Backend-Id', value: 'srv-7' },
      ],
      body: Buffer.from(rawBackendJson, 'utf8').toString('base64'),
      base64Encoded: true,
    },
  });

  assert.equal(decision.action, 'fulfill');
  assert.equal(decision.status, 200);
  assert.deepEqual(JSON.parse(decision.body), { name: 'Alice', role: 'superadmin', patched: true });
  assert.equal(decision.headers['x-backend-id'], 'srv-7');
  assert.equal(decision.headers['content-encoding'], undefined);
  assert.equal(decision.headers['content-length'], undefined);
  assert.equal(decision.headers['transfer-encoding'], undefined);
  assert.match(decision.headers['content-type'], /application\/json/i);
});

test('sandbox isolates handler from Node globals, catches syntax errors upfront, and bounds infinite loops', () => {
  // Syntax error caught during normalization before task launch
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/api/*', handler: '({ request }) => {' }]),
    /Invalid mock handler syntax/,
  );

  // Attempting to access process or eval/Function is blocked without crashing host
  const escapeRoutes = normalizeMockRoutes([
    {
      urlPattern: '*/api/escape*',
      handler: `({ request }) => {
        const hasProcess = typeof process !== 'undefined';
        let fnBlocked = false;
        try { ({}).constructor.constructor('return 1')(); } catch { fnBlocked = true; }
        return { status: 200, body: { hasProcess, fnBlocked, url: request.url } };
      }`,
    },
  ]);
  const escapeEval = createMockRouteEvaluator(escapeRoutes);
  const escapeRes = escapeEval.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/escape', method: 'GET', headers: {} },
  });
  assert.equal(escapeRes.action, 'fulfill');
  assert.deepEqual(JSON.parse(escapeRes.body), {
    hasProcess: false,
    fnBlocked: true,
    url: 'https://x.test/api/escape',
  });

  // Infinite loop times out cleanly and fails closed instead of falling back to the real network
  const loopRoutes = normalizeMockRoutes([
    {
      urlPattern: '*/api/loop*',
      handler: '() => { while (true) {} }',
    },
  ]);
  const loopEval = createMockRouteEvaluator(loopRoutes, { timeoutMs: 50 });
  const loopRes = loopEval.evaluate({
    phase: 'request',
    request: { url: 'https://x.test/api/loop', method: 'GET', headers: {} },
  });
  assert.equal(loopRes.action, 'fail');
  assert.equal(loopRes.failReason, 'Failed');
  assert.match(loopRes.handlerError || '', /timed out/i);
});

test('autoCors answers cross-origin OPTIONS preflight with 204 and injects CORS headers on cross-origin fulfill', () => {
  const routes = normalizeMockRoutes([
    {
      urlPattern: '*/api/orders*',
      method: 'POST',
      handler: `({ request }) => {
        if (request.json?.ok) return { status: 201, body: { created: true } };
        return false;
      }`,
    },
    {
      urlPattern: '*/api/custom-cors*',
      status: 200,
      headers: { 'Access-Control-Allow-Origin': 'https://custom.only' },
      body: { ok: true },
    },
    {
      urlPattern: '*/api/no-cors*',
      method: 'POST',
      autoCors: false,
      status: 200,
      body: { ok: true },
    },
  ]);

  const evaluator = createMockRouteEvaluator(routes);

  // 1) Cross-origin OPTIONS preflight for POST route -> auto 204 with matching origin & requested headers
  const preflight = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.backend.test/api/orders',
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.frontend.test',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, x-role',
      },
    },
  });
  assert.equal(preflight.action, 'fulfill');
  assert.equal(preflight.corsPreflight, true);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'https://app.frontend.test');
  assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
  assert.equal(preflight.headers['access-control-allow-headers'], 'content-type, x-role');
  assert.match(preflight.headers['access-control-allow-methods'], /\bPOST\b/);

  // 2) Cross-origin POST hit -> auto injects Access-Control-Allow-Origin/Credentials/Vary
  const crossPost = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.backend.test/api/orders',
      method: 'POST',
      headers: { Origin: 'https://app.frontend.test' },
      postData: JSON.stringify({ ok: true }),
    },
  });
  assert.equal(crossPost.action, 'fulfill');
  assert.equal(crossPost.status, 201);
  assert.equal(crossPost.headers['access-control-allow-origin'], 'https://app.frontend.test');
  assert.equal(crossPost.headers['access-control-allow-credentials'], 'true');
  assert.equal(crossPost.headers.vary, 'Origin');

  // 3) Same-origin POST -> does NOT inject unnecessary CORS headers
  const samePost = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://app.frontend.test/api/orders',
      method: 'POST',
      headers: { Origin: 'https://app.frontend.test' },
      postData: JSON.stringify({ ok: true }),
    },
  });
  assert.equal(samePost.action, 'fulfill');
  assert.equal(samePost.headers['access-control-allow-origin'], undefined);

  // 4) Explicit user Access-Control-Allow-Origin header is preserved untouched
  const customCors = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.backend.test/api/custom-cors',
      method: 'GET',
      headers: { Origin: 'https://app.frontend.test' },
    },
  });
  assert.equal(customCors.headers['access-control-allow-origin'], 'https://custom.only');
  assert.equal(customCors.headers['access-control-allow-credentials'], undefined);

  // 5) autoCors: false disables both preflight auto-reply and response CORS header injection
  const noCorsPreflight = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.backend.test/api/no-cors',
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.frontend.test',
        'Access-Control-Request-Method': 'POST',
      },
    },
  });
  assert.equal(noCorsPreflight.action, 'continue');
  const noCorsPost = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.backend.test/api/no-cors',
      method: 'POST',
      headers: { Origin: 'https://app.frontend.test' },
    },
  });
  assert.equal(noCorsPost.action, 'fulfill');
  assert.equal(noCorsPost.headers['access-control-allow-origin'], undefined);
});
