import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeLaneHeaders, resolveLaneHeaders } from './lane-headers.mjs';

test('lane headers normalize one or multiple entries and only override matching preset values', () => {
  const presets = { story: { provider: 'ai-test', headers: { 'X-Lane': 'original', 'X-Keep': 'kept' } } };
  const baseline = JSON.stringify(presets);
  assert.deepEqual(resolveLaneHeaders(presets, {}), {});
  assert.deepEqual(resolveLaneHeaders(undefined, { laneHeaders: { 'X-Only': 'transient' } }).headers, { 'x-only': 'transient' });
  const resolved = resolveLaneHeaders(presets, {
    lanePreset: 'story',
    laneHeaders: { 'x-LaNe': 'temporary', 'X-New': 'new' },
  });
  assert.equal(resolved.provider, 'ai-test');
  assert.deepEqual(resolved.headers, { 'x-keep': 'kept', 'x-lane': 'temporary', 'x-new': 'new' });
  assert.deepEqual(Object.keys(resolved.headers), ['x-keep', 'x-lane', 'x-new']);
  assert.ok(Object.isFrozen(resolved.headers));
  assert.equal(JSON.stringify(presets), baseline);
});

test('lane headers reject unsafe, malformed, duplicate and oversized input without revealing values', () => {
  const secret = 'example-secret';
  for (const value of [
    [], null, {}, { 'X-Lane': 1 }, { 'X-Lane\n': secret }, { 'X-Lane': secret + '\r\n' },
    { 'X-Lane': ' ' + secret }, { 'x-lane': 'one', 'X-LANE': secret },
    { Authorization: secret }, { Cookie: secret }, { Host: secret }, { 'Proxy-Authorization': secret },
    { Accept: secret }, { 'X-Http-Method-Override': secret }, { 'SEC-Fetch-Site': secret },
    JSON.parse('{"__proto__":"example-secret"}'),
    Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['x-lane-' + i, secret.repeat(75)])),
  ]) {
    assert.throws(() => normalizeLaneHeaders(value), error => !error.message.includes(secret));
  }
  assert.throws(() => resolveLaneHeaders({}, { lanePreset: 'unknown' }), /unavailable/);
  assert.throws(() => resolveLaneHeaders({ story: { headers: { 'x-lane': secret }, hosts: [] } }, { lanePreset: 'story' }), /may specify a provider/);
});
