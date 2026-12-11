import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeProviderHeaderStore } from '../shared/header-profiles.mjs';
import { normalizeLaneHeaders, normalizeLaneUrlPrefixes, resolveLaneHeaders, resolveLaneHeadersWithProfiles } from './lane-headers.mjs';

test('scoped lane prefixes are canonical, explicit, and require headers', () => {
  const laneHeaders = { 'x-lane': 'test' };
  const presets = { test: { headers: laneHeaders, urlPrefixes: ['https://B.test:443/api/', 'http://a.test'] } };
  assert.deepEqual(resolveLaneHeaders(presets, { lanePreset: 'test' }).urlPrefixes, ['http://a.test/', 'https://b.test/api/']);
  assert.deepEqual(resolveLaneHeaders(presets, {
    lanePreset: 'test', laneUrlPrefixes: ['https://target.test/', 'https://target.test'],
  }).urlPrefixes, ['https://target.test/']);
  assert.throws(() => resolveLaneHeaders({}, { laneUrlPrefixes: ['https://b.test/'] }), /require lane headers/);
  for (const invalid of [[], ['*'], ['https://user:secret@b.test/'], ['https://b.test/?q=secret'],
    ['https://b.test/#secret'], [' https://b.test/'], ['https://b.test\\/api/'], ['ftp://b.test/']]) {
    assert.throws(() => normalizeLaneUrlPrefixes(invalid), error => !error.message.includes('secret'));
  }
});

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

test('resolveLaneHeadersWithProfiles reads per-provider Header Profiles, merges overrides, and preserves local.json fallback', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-lane-prof-'));
  const configFile = path.join(dir, 'local.json');
  try {
    await writeProviderHeaderStore(configFile, 'work', {
      activeProfile: null,
      profiles: [
        {
          name: 'staging-order',
          enabled: true,
          headers: [
            { name: 'X-Canary-Env', value: 'staging_v1', enabled: true },
            { name: 'X-Off', value: 'ignored', enabled: false },
          ],
        },
      ],
    });
    const resolved = await resolveLaneHeadersWithProfiles({
      configFile,
      browserProviders: [{ name: 'work', enabled: true }],
      legacyLanePresets: { legacy: { headers: { 'x-legacy': '1' } } },
      lanePreset: 'staging-order',
      laneHeaders: { 'x-extra': 'yes' },
    });
    assert.equal(resolved.provider, 'work');
    assert.equal(resolved.lanePreset, 'staging-order');
    assert.deepEqual(resolved.headers, { 'x-extra': 'yes', 'x-canary-env': 'staging_v1' });

    const legacy = await resolveLaneHeadersWithProfiles({
      configFile,
      browserProviders: [{ name: 'work', enabled: true }],
      legacyLanePresets: { legacy: { headers: { 'x-legacy': '1' } } },
      lanePreset: 'legacy',
    });
    assert.deepEqual(legacy.headers, { 'x-legacy': '1' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
