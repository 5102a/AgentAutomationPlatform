import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatHeaderExport, parseCurlHeaders, parseHeaderInput, shouldActivateNewProfile } from '../browser_task/stagehand-extension/header-io.mjs';
import {
  HEADER_PROFILES_SCHEMA,
  applyHeaderProfilesImport,
  classifyHeaderName,
  exportHeaderProfilesJson,
  exportProfileAsCurl,
  getEffectiveManualHeaders,
  headerProfilesPath,
  normalizeHeaderStore,
  parseHeaderProfilesImport,
  readProviderHeaderStore,
  resolveLanePresetAcrossProviders,
  summarizeHeaderStoreForMcp,
  writeProviderHeaderStore,
} from './header-profiles.mjs';

test('per-provider header store persists atomically and isolates Chrome profiles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hdr-'));
  const configFile = path.join(dir, 'local.json');
  try {
    const empty = await readProviderHeaderStore(configFile, 'work');
    assert.equal(empty.profiles.length, 0);
    assert.equal(empty.activeProfileId, null);
    assert.equal(empty.masterEnabled, true);

    const savedWork = await writeProviderHeaderStore(configFile, 'work', {
      masterEnabled: true,
      activeProfile: 'staging-order',
      profiles: [
        {
          name: 'staging-order',
          enabled: true,
          headers: [
            { name: 'X-Canary-Env', value: 'staging_v1', enabled: true },
            { name: 'X-Debug', value: '1', enabled: false },
          ],
        },
      ],
    });
    assert.equal(savedWork.provider, 'work');
    assert.ok(savedWork.activeProfileId);
    assert.match(headerProfilesPath(configFile, 'work'), /stagehand-native-work\.headers\.json$/);

    // 另一 Chrome Profile 完全独立，不串数据
    const qaStore = await readProviderHeaderStore(configFile, 'qa');
    assert.equal(qaStore.profiles.length, 0);

    const loadedWork = await readProviderHeaderStore(configFile, 'work');
    assert.equal(loadedWork.profiles.length, 1);
    assert.equal(loadedWork.profiles[0].name, 'staging-order');
    assert.deepEqual(getEffectiveManualHeaders(loadedWork), [{ name: 'x-canary-env', value: 'staging_v1' }]);

    // 切换到空配置或关一键总开关时均零注入
    assert.deepEqual(getEffectiveManualHeaders({ ...loadedWork, activeProfileId: null }), []);
    assert.deepEqual(getEffectiveManualHeaders({ ...loadedWork, masterEnabled: false }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('JSON export/import supports standard v1, redaction, merge/replace, and local.json lanePresets compatibility', () => {
  const store = normalizeHeaderStore({
    provider: 'work',
    activeProfile: 'dev',
    profiles: [
      {
        name: 'dev',
        enabled: true,
        headers: [
          { name: 'x-lane', value: 'dev-1', enabled: true },
          { name: 'Authorization', value: 'Bearer secret-token', enabled: true },
          { name: 'x-off', value: '0', enabled: false },
        ],
      },
      {
        name: 'gray',
        enabled: false,
        headers: [{ name: 'x-gray', value: 'beta', enabled: true }],
      },
    ],
  });

  const exportedAll = exportHeaderProfilesJson(store, { scope: 'all', redactSensitive: true });
  assert.equal(exportedAll.schema, HEADER_PROFILES_SCHEMA);
  assert.equal(exportedAll.version, 1);
  assert.equal(exportedAll.activeProfile, 'dev');
  assert.equal(exportedAll.profiles.length, 2);
  assert.equal(exportedAll.profiles[0].id, undefined);
  assert.equal(exportedAll.profiles[0].headers[1].value, '<REDACTED>');

  for (const strategy of ['merge', 'replace']) {
    const restored = applyHeaderProfilesImport(store, parseHeaderProfilesImport(exportedAll), { strategy }).store;
    assert.equal(restored.profiles[0].headers[1].value, 'Bearer secret-token');
    const fresh = applyHeaderProfilesImport({}, parseHeaderProfilesImport(exportedAll), { strategy }).store;
    assert.deepEqual(fresh.profiles[0].headers.map(h => h.name), ['x-lane', 'x-off']);
  }

  const exportedSingle = exportHeaderProfilesJson(store, { scope: 'single', profileName: 'gray', redactSensitive: false });
  assert.equal(exportedSingle.profiles.length, 1);
  assert.equal(exportedSingle.profiles[0].name, 'gray');

  // 合并导入（同名更新，保留其它）
  const parsedStandard = parseHeaderProfilesImport(JSON.stringify({
    schema: HEADER_PROFILES_SCHEMA,
    version: 1,
    profiles: [
      { name: 'dev', enabled: true, headers: [{ name: 'x-lane', value: 'dev-2', enabled: true }] },
      { name: 'staging', enabled: true, headers: [{ name: 'x-env', value: 'staging', enabled: true }] },
    ],
  }));
  const merged = applyHeaderProfilesImport(store, parsedStandard, { strategy: 'merge' });
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.total, 3);
  assert.equal(merged.store.profiles.find(p => p.name === 'dev').headers[0].value, 'dev-2');
  assert.ok(merged.store.profiles.find(p => p.name === 'gray'));

  // 兼容 local.json lanePresets 字典格式 + 覆盖导入
  const parsedLegacy = parseHeaderProfilesImport({
    lanePresets: {
      legacyCanary: { headers: { 'x-canary': 'yes' } },
    },
  });
  const replaced = applyHeaderProfilesImport(merged.store, parsedLegacy, { strategy: 'replace' });
  assert.equal(replaced.total, 1);
  assert.equal(replaced.store.profiles[0].name, 'legacyCanary');
  assert.equal(replaced.store.profiles[0].headers[0].name, 'x-canary');
});

test('plain header lines preserve literal values and share cURL filtering and de-duplication', () => {
  const entries = parseCurlHeaders([
    '', '  x-use-ppe: 1', 'x-tt-env: old', 'X-TT-ENV: ppe_demo  ',
    'x-request-id: #demo', 'x-ignore-cache: 1', '', 'x-url: https://example.test:8443/a',
    "x-note: -H 'x-other: no'", 'bad line', 'https://example.test', 'Host: blocked', 'user-agent: test',
  ].join('\r\n'));
  assert.deepEqual(entries.filter(h => h.recommended).map(h => [h.name, h.value]), [
    ['x-use-ppe', '1'], ['X-TT-ENV', 'ppe_demo'], ['x-request-id', '#demo'], ['x-ignore-cache', '1'],
    ['x-url', 'https://example.test:8443/a'], ['x-note', "-H 'x-other: no'"],
  ]);
  assert.equal(entries.find(h => h.lower === 'host')?.forbidden, true);
  assert.equal(entries.find(h => h.lower === 'user-agent')?.isNoise, true);
  assert.deepEqual(parseCurlHeaders('https://example.test'), []);
  assert.deepEqual(parseCurlHeaders("curl https://example.test --data 'x-fake: 1'"), []);
});

test('cURL import only reads top-level header arguments and preserves quoted values', () => {
  const body = "curl https://example.test --data-raw 'text -H \"x-ghost: from-body\"'";
  assert.deepEqual(parseCurlHeaders(body), []);
  assert.throws(() => parseHeaderInput(body));
  const cmd = body + " --header='x-real: A^\"B' -H 'x-name: it'\\''s'";
  for (const entries of [parseCurlHeaders(cmd), parseHeaderInput(cmd).headers]) {
    assert.deepEqual(entries.map(h => h.value), ['A^"B', "it's"]);
  }
  assert.equal(parseHeaderInput('curl.exe ^"https://example.test^" ^\r\n -H ^"x-key: win^"').headers[0].value, 'win');
});

test('cURL parser extracts headers across Bash/Windows formats and filters browser noise', () => {
  const bashCurl = `curl 'https://erp.example.com/api/orders' \\
    -H 'x-canary-env: staging_checkout_v4' \\
    --header "x-use-staging: 1" \\
    -H $'x-note: hello' \\
    -H 'user-agent: Mozilla/5.0' \\
    -H 'sec-ch-ua: "Chromium"' \\
    -H 'host: evil.example'`;
  const parsed = parseCurlHeaders(bashCurl);
  const byName = new Map(parsed.map(x => [x.lower, x]));
  assert.equal(byName.get('x-canary-env')?.value, 'staging_checkout_v4');
  assert.equal(byName.get('x-canary-env')?.recommended, true);
  assert.equal(byName.get('x-use-staging')?.value, '1');
  assert.equal(byName.get('x-note')?.value, 'hello');
  assert.equal(byName.get('user-agent')?.isNoise, true);
  assert.equal(byName.get('user-agent')?.recommended, false);
  assert.equal(byName.get('sec-ch-ua')?.isNoise, true);
  assert.equal(byName.get('host')?.forbidden, true);

  const exported = exportProfileAsCurl({
    headers: [
      { name: 'x-canary-env', value: "stage'test", enabled: true },
      { name: 'x-disabled', value: '0', enabled: false },
    ],
  });
  assert.equal(exported, `-H 'x-canary-env: stage'\\''test'`);

  const exportedWithUrl = exportProfileAsCurl({
    headers: [{ name: 'x-lane', value: 'dev', enabled: true }],
  }, { url: 'https://api.example.com/v1' });
  assert.match(exportedWithUrl, /^curl 'https:\/\/api\.example\.com\/v1' \\\n  -H 'x-lane: dev'$/);
});

test('header validation rejects protocol headers and MCP resolution enforces provider scoping and redaction', async () => {
  assert.equal(classifyHeaderName('Host').forbidden, true);
  assert.equal(classifyHeaderName('Content-Length').forbidden, true);
  assert.equal(classifyHeaderName('Authorization').sensitive, true);
  assert.equal(classifyHeaderName('Authorization').mcpReserved, true);
  assert.equal(classifyHeaderName('x-lane').valid, true);
  assert.equal(classifyHeaderName('x-lane').mcpReserved, false);

  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hdr-res-'));
  const configFile = path.join(dir, 'local.json');
  try {
    await writeProviderHeaderStore(configFile, 'work', {
      activeProfile: null, // 空配置！不影响 MCP 显式引用已开启的 Profile
      profiles: [
        {
          name: 'boe-order',
          enabled: true,
          headers: [
            { name: 'x-lane', value: 'work-boe', enabled: true },
            { name: 'Authorization', value: 'Bearer secret', enabled: true },
            { name: 'x-off', value: 'ignored', enabled: false },
          ],
        },
        {
          name: 'paused-lane',
          enabled: false,
          headers: [{ name: 'x-lane', value: 'paused', enabled: true }],
        },
        {
          name: 'shared-name',
          enabled: true,
          headers: [{ name: 'x-lane', value: 'from-work', enabled: true }],
        },
      ],
    });
    await writeProviderHeaderStore(configFile, 'qa', {
      profiles: [
        {
          name: 'shared-name',
          enabled: true,
          headers: [{ name: 'x-lane', value: 'from-qa', enabled: true }],
        },
      ],
    });
    const browserProviders = [{ name: 'work' }, { name: 'qa' }];

    // 1. 唯一命中 + 自动跳过敏感保留头 + 即便手动选了空配置或关总开关依然生效
    const hit = await resolveLanePresetAcrossProviders({
      configFile,
      browserProviders,
      lanePreset: 'boe-order',
    });
    assert.equal(hit.source, 'header-profile');
    assert.equal(hit.provider, 'work');
    assert.deepEqual(hit.headers, { 'x-lane': 'work-boe' });
    assert.deepEqual(hit.skippedReserved, ['authorization']);

    // 2. 不再存在 Profile 级停用拦截，MCP 显式引用始终读取已开启的单条 Header
    const pausedHit = await resolveLanePresetAcrossProviders({
      configFile,
      browserProviders,
      lanePreset: 'paused-lane',
    });
    assert.equal(pausedHit.provider, 'work');
    assert.deepEqual(pausedHit.headers, { 'x-lane': 'paused' });

    // 3. 多 Chrome Profile 重名且未指定 provider 时明确报错
    await assert.rejects(
      () => resolveLanePresetAcrossProviders({ configFile, browserProviders, lanePreset: 'shared-name' }),
      /multiple Chrome profiles/,
    );

    // 4. 指定 provider 时精准命中该 Chrome Profile
    const qaHit = await resolveLanePresetAcrossProviders({
      configFile,
      browserProviders,
      provider: 'qa',
      lanePreset: 'shared-name',
    });
    assert.equal(qaHit.provider, 'qa');
    assert.deepEqual(qaHit.headers, { 'x-lane': 'from-qa' });

    const windowProviders = [{ name: 'work' }, { name: 'qa', explicitOnly: true }];
    const automatic = await resolveLanePresetAcrossProviders({
      configFile, browserProviders: windowProviders, lanePreset: 'shared-name', preferredProvider: 'qa',
    });
    assert.equal(automatic.provider, 'work');
    const named = await resolveLanePresetAcrossProviders({
      configFile, browserProviders: windowProviders, lanePreset: 'shared-name', provider: 'qa',
    });
    assert.equal(named.provider, 'qa');
    await assert.rejects(() => resolveLanePresetAcrossProviders({
      configFile, browserProviders: windowProviders, lanePreset: 'static-window',
      legacyLanePresets: { 'static-window': { provider: 'qa', headers: { 'x-lane': 'qa' } } },
    }), /Specify provider/);

    // 5. MCP 摘要自动脱敏敏感头
    const summary = summarizeHeaderStoreForMcp(await readProviderHeaderStore(configFile, 'work'), 'work');
    const authEntry = summary.profiles[0].headers.find(h => h.name === 'Authorization');
    assert.equal(authEntry.value, '<REDACTED>');
    assert.equal(authEntry.sensitive, true);
    assert.equal(authEntry.manualOnly, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new profile imports never implicitly activate a saved profile or sensitive header', () => {
  const backup = parseHeaderInput({ profiles: [{ name: 'private', headers: { 'x-test': '1' } }], activeProfile: null });
  assert.equal(shouldActivateNewProfile(backup, backup.profiles[0].headers), false);
  const lines = parseHeaderInput('x-test: 1\nAuthorization: example');
  assert.equal(shouldActivateNewProfile(lines, lines.headers), false);
  assert.equal(shouldActivateNewProfile(lines, [lines.headers[0]]), true);
});

test('unified header I/O round trips K-V, cURL and profile JSON without losing literal values', () => {
  const headers = [
    { name: 'x-request-id', value: '#demo' },
    { name: 'x-note', value: "it's 12:05" },
    { name: 'x-off', value: 'omit', enabled: false },
  ];
  const data = { profiles: [{ name: 'demo', headers }], activeProfile: 'demo' };
  for (const format of ['kv', 'curl']) {
    const parsed = parseHeaderInput(formatHeaderExport(data, format));
    assert.equal(parsed.format, format);
    assert.deepEqual(parsed.headers.map(h => h.value), ['#demo', "it's 12:05"]);
  }
  const restored = parseHeaderInput(formatHeaderExport(data, 'json'));
  assert.equal(restored.activeProfile, 'demo');
  assert.equal(restored.profiles[0].headers[2].enabled, false);
  assert.equal(parseHeaderInput('{"x-tt-env":"demo","x-use-ppe":1}').headers[1].value, '1');
  assert.equal(parseHeaderInput({ name: 'one', headers: { 'x-test': 'abc' } }).profiles[0].name, 'one');
  assert.equal(parseHeaderInput({ lanePresets: { team: { headers: { 'x-a': 'a' } } } }).profiles[0].name, 'team');
  for (const input of ['{broken\nx-test: fallback', '[]', 'not headers', {}, { 'x-a': 'b\r\nx-forged: 1' },
    { profiles: [{ name: 'same', headers }, { name: 'Same', headers }] }, { profiles: [{ name: 'empty' }] }]) {
    assert.throws(() => parseHeaderInput(input));
  }
});
