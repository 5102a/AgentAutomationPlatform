import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMockRoutes } from './mock-routes.mjs';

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
});

test('normalizeMockRoutes rejects empty, invalid method/status/header, and oversized payloads', () => {
  assert.throws(() => normalizeMockRoutes([]), /non-empty array/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '' }]), /urlPattern/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', method: 'TRACE' }]), /method/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', status: 999 }]), /status/);
  assert.throws(() => normalizeMockRoutes([{ urlPattern: '*/a*', headers: { 'bad header': '1' } }]), /headers/);
  assert.throws(
    () => normalizeMockRoutes(Array.from({ length: 21 }, (_, i) => ({ urlPattern: `*/api/${i}*` }))),
    /at most 20/
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/big*', body: 'x'.repeat(70000) }]),
    /exceeds/
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/slow*', delayMs: 20000 }]),
    /delayMs/
  );
  assert.throws(
    () => normalizeMockRoutes([{ urlPattern: '*/err*', failReason: 'NotARealReason' }]),
    /failReason/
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
