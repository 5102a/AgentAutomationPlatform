import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildBaseEnv, resolveDefaultChrome, resolveSubprocessCommand } from '../platform.mjs';
import { chromeLocalStatePaths } from '../stagehand-native-state.mjs';
import { startBrowserFixture } from './browser-fixture.mjs';

const mcp = fileURLToPath(new URL('../', import.meta.url));

async function waitFor(check, description, timeout = 22_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail(description);
}

function resolveWindowsPythonw() {
  const fromEnv = (process.env.AAP_PYTHONW ?? '').trim();
  if (fromEnv && path.isAbsolute(fromEnv) && existsSync(fromEnv)) return fromEnv;
  if (process.platform !== 'win32') return fromEnv || undefined;
  try {
    const out = execFileSync('where.exe', ['pythonw.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    for (const line of out.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
  } catch {}
  for (const [bin, args] of [['python', ['-c', 'import sys; print(sys.executable)']], ['py', ['-3', '-c', 'import sys; print(sys.executable)']]]) {
    try {
      const exe = execFileSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }).split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
      const sibling = exe && path.join(path.dirname(exe), 'pythonw.exe');
      if (sibling && path.isAbsolute(sibling) && existsSync(sibling)) return sibling;
    } catch {}
  }
  return fromEnv || undefined;
}

test('AAP Browser Use anonymous browser MCP end to end', { timeout: 240_000 }, async t => {
  const chrome = process.env.AAP_BROWSER_E2E_CHROME || resolveDefaultChrome();
  const pythonw = resolveWindowsPythonw();
  assert.ok(chrome && existsSync(chrome), 'Install Chrome/Chromium or set AAP_BROWSER_E2E_CHROME.');
  if (process.platform === 'win32') {
    assert.ok(pythonw && path.isAbsolute(pythonw) && existsSync(pythonw), 'Install Python (pythonw.exe) or set AAP_PYTHONW to pythonw.exe.');
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'aap-browser-mcp-e2e-'));
  const configFile = path.join(dir, 'config.json');
  const fixture = await startBrowserFixture();
  let client;
  t.after(async () => {
    await client?.close();
    await fixture.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    assert.deepEqual(fixture.errors, [], fixture.errors.join('\n'));
  });
  const profileEnv = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: path.join(dir, '.config') };
  const [chromeState] = chromeLocalStatePaths(process.platform, dir, profileEnv);
  await mkdir(path.dirname(chromeState), { recursive: true });
  await writeFile(chromeState, JSON.stringify({ profile: { info_cache: {
    'Profile 11': { name: 'Work' },
    'Profile 12': {},
    'Default': { name: 'Personal' },
    'Guest Profile': { name: 'Guest' },
  } } }));
  await writeFile(configFile, JSON.stringify({
    chromeExecutable: chrome, pythonw, browserProviders: [],
    gatewayUrl: fixture.origin + '/v1/messages', allowEmptyAuth: true,
    lanePresets: { test: { provider: 'unused-profile', headers: { 'X-AAP-Test-Lane': 'preset', 'X-AAP-Test-Keep': 'keep' } } },
  }));
  const connect = async (extraEnv = {}) => {
    const entry = resolveSubprocessCommand(process.execPath, [path.join(mcp, 'aap-browser.mjs')], {
      pythonw, bridge: path.join(mcp, '..', 'stdio.pyw'),
    });
    const env = { ...buildBaseEnv(), ...extraEnv, AAP_DATA_DIR: dir, AAP_BROWSER_TASK_CONFIG: configFile, AAP_GATEWAY_AUTH_TOKEN: '' };
    client = new Client({ name: 'aap-qa-e2e', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      ...entry, cwd: mcp, stderr: 'ignore',
      env,
    }));
  };
  await connect(profileEnv);

  const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 100_000 });
  const task = (name, goal, options = {}) => call('browser_task', {
    goal, startUrl: fixture.origin + '/' + name, session: 'isolated', ...options,
  });
  const operation = name => ({ id: name, statusUrl: fixture.origin + '/' + name + '/status' });
  const trace = async id => (await call('browser_trace', { traceId: id })).structuredContent.events;
  const checkSuccess = (result, label) => {
    assert.ok(!result.isError, label + ': ' + result.content[0]?.text);
    const value = result.structuredContent;
    t.diagnostic(label + ' ' + JSON.stringify({
      elapsedMs: value.elapsedMs, modelRequests: value.modelRequests, actions: value.browserActions,
      tokens: value.usage && { input: value.usage.input_tokens, output: value.usage.output_tokens },
      route: value.parallel?.route, replicas: value.parallel?.replicas.map(r => r.status),
    }));
    return value;
  };

  await t.test('public discovery reports unregistered Chrome profiles without granting browser access', async () => {
    const originalConfig = await readFile(configFile);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(),
      ['browser_batch', 'browser_extract', 'browser_guide', 'browser_headers', 'browser_inspect', 'browser_profiles', 'browser_tabs', 'browser_task', 'browser_trace']);
    const profiles = checkSuccess(await call('browser_profiles'), 'profiles');
    assert.deepEqual(profiles.providers, []);
    assert.deepEqual(profiles.discoveredProfiles, [
      { profileDirectoryName: 'Default', displayName: 'Personal' },
      { profileDirectoryName: 'Profile 11', displayName: 'Work' },
      { profileDirectoryName: 'Profile 12', displayName: 'Profile 12' },
    ]);
    const batch = await call('browser_batch', {
      provider: 'Profile 11',
      startUrl: fixture.origin + '/simple',
      steps: [{ op: 'read', selector: 'h1' }],
    });
    assert.equal(batch.isError, true);
    assert.equal(batch.structuredContent.effect, 'not_dispatched');
    assert.match(batch.content[0].text, /No registered browser provider/);
    assert.deepEqual(fixture.route('simple').events, []);
    assert.deepEqual(await readFile(configFile), originalConfig);
  });
  await client.close();
  await connect();

  await t.test('explicit read replicas reject options that would be silently discarded', async () => {
    for (const [option, value] of Object.entries({ foreground: true, recordVideo: true, guideMode: 'copilot', downloadDir: path.join(dir, 'downloads') })) {
      const result = await task('simple', 'Read the fixture', {
        mode: 'readonly', parallel: { instances: 2, strategy: 'race' }, [option]: value,
      });
      assert.equal(result.structuredContent?.error?.code, 'INVALID_EXECUTION_SCOPE', option);
      assert.match(result.structuredContent.error.message, new RegExp(option));
    }
  });

  await t.test('lane headers cover isolated navigation, cross-site resources and parallel reads without changing the config', async () => {
    const originalConfig = await readFile(configFile);
    const conflict = await task('lane-serial', 'Read the threshold.', {
      session: 'existing', lanePreset: 'test', provider: 'other-profile',
    });
    assert.equal(conflict.structuredContent.error.code, 'LANE_PROVIDER_CONFLICT');
    assert.deepEqual(fixture.route('lane-serial').events, []);
    const results = await Promise.all([
      task('lane-serial', 'Read the threshold.', { lanePreset: 'test', laneHeaders: { 'x-aap-test-lane': 'temporary' } }),
      task('lane-parallel', 'Read the threshold.', { parallel: { instances: 2 }, laneHeaders: { 'X-AAP-Test-Lane': 'replica' } }),
      task('lane-default', 'Read the threshold.'),
    ]);
    for (const [i, name] of ['lane-serial', 'lane-parallel', 'lane-default'].entries()) {
      const result = checkSuccess(results[i], name);
      assert.equal(result.answer, 184);
      assert.equal(result.tabCleanup.status, 'closed', name + ' did not return a close receipt');
      if (process.platform === 'win32' && !result.parallel) {
        assert.equal(result.tabCleanup.processExited, true, name + ' missing owned Chrome exit evidence');
      }
      const { events } = fixture.route(name);
      for (const action of ['entry', 'redirect', 'frame', 'resource', 'worker-script', 'worker-fetch']) {
        assert.ok(events.some(event => event.action === action), name + ' missing request: ' + action);
      }
      assert.deepEqual(events.filter(event => !event.matched), [], name);
    }
    assert.deepEqual(await readFile(configFile), originalConfig);
  });

  await t.test('isolated Service Workers activate and send requests with task-scoped headers', async () => {
    for (const [name, options] of [
      ['lane-sw', { laneHeaders: { 'X-AAP-Test-Lane': 'service' } }],
      ['lane-sw-default', {}],
    ]) {
      const result = checkSuccess(await task(name + '/', 'Read the threshold after the Service Worker activates.', options), name);
      assert.equal(result.answer, 184);
      assert.equal(result.tabCleanup.status, 'closed', name + ' did not return a close receipt');
      const { events } = fixture.route(name);
      await waitFor(() => events.some(event => event.action === 'activated'), 'The page did not report Service Worker activation.');
      assert.deepEqual(events.map(event => event.action), ['entry', 'sw.js', 'probe', 'activated']);
      // The registration script loads before the Service Worker target is available.
      assert.deepEqual(events.filter(event => !event.matched && !(options.laneHeaders && event.action === 'sw.js')), []);
    }
  });

  await t.test('runs simple, standard and complex browser QA tasks concurrently', async () => {
    const [simple, standard, complex] = (await Promise.all([
      task('simple', 'Read the threshold.'),
      task('filter', 'Fill the inventory filter and select the category. Report the matching item count.'),
      task('qa', 'Navigate to the shipment details, then inspect each visible detail and take a screenshot for visual QA. Report the shipment code and screenshot evidence.'),
    ])).map((result, i) => checkSuccess(result, ['simple', 'standard', 'complex'][i]));
    assert.equal(simple.budget.complexity, 'simple');
    assert.equal(simple.answer, 184);
    assert.equal(simple.browserActions, 0);
    assert.equal(standard.budget.complexity, 'standard');
    assert.deepEqual(standard.answer, { items: 7, category: 'In stock' });
    assert.equal(standard.browserActions, 1);
    assert.equal(complex.budget.complexity, 'complex');
    assert.deepEqual(complex.answer, { shipment: 'BX-184', screenshotVerified: true });
    assert.ok(complex.sources.includes(fixture.origin + '/qa/detail'));
    assert.deepEqual(fixture.route('qa').events, ['GET detail']);
    assert.ok((await trace(complex.traceId)).some(event => event.event === 'tool_result' && event.tool === 'screenshot' && event.ok));
  });

  await t.test('race starts three browsers and releases both stalled replicas', async () => {
    const race = checkSuccess(await task('race', 'Read the threshold.', { parallel: { instances: 3, strategy: 'race' } }), 'race');
    assert.equal(race.answer, 184);
    assert.equal(fixture.route('race').peak, 3);
    assert.deepEqual(race.parallel.replicas.map(replica => replica.status).sort(), ['cancelled', 'cancelled', 'succeeded']);
    await waitFor(() => fixture.route('race').held === 0, 'The cancelled browsers left HTTP connections open.');
  });

  await t.test('verify returns a majority and rejects total disagreement', async () => {
    const verified = checkSuccess(await task('verify', 'Read the threshold.', {
      parallel: { instances: 3, strategy: 'verify' },
    }), 'verify');
    assert.equal(verified.answer, 184);
    assert.equal(verified.parallel.matchingReplicas.length, 2);
    assert.equal(fixture.route('verify').attempts, 0, 'Anonymous read replicas must block page-initiated POSTs.');
    const different = await task('disagree', 'Read the threshold.', { parallel: { instances: 3, strategy: 'verify' } });
    assert.equal(different.isError, true);
    assert.equal(different.structuredContent.error.code, 'READ_REPLICA_FAILED');
    assert.deepEqual(different.structuredContent.parallel.replicas.map(replica => replica.answer).sort(), [184, 185, 186]);
  });

  await t.test('auto hedges a stalled startup and closes unused replicas', async () => {
    const value = checkSuccess(await task('auto', 'Read the threshold.', { parallel: { instances: 3, strategy: 'auto' } }), 'auto');
    assert.equal(value.answer, 184);
    assert.equal(value.parallel.route, 'hedge');
    const backup = value.parallel.replicas[1];
    assert.equal(backup.trigger, 'stall');
    assert.equal(value.parallel.replicas[0].status, 'cancelled');
    assert.equal(value.parallel.replicas.filter(replica => replica.status === 'succeeded').length, 1);
    assert.ok(['skipped', 'cancelled', 'succeeded'].includes(value.parallel.replicas[2].status));
    await waitFor(() => fixture.route('auto').held === 0, 'The original stalled browser was not closed.');
  });

  await t.test('mixed QA verifies anonymous preparation and dispatches one protected write', async () => {
    const mixed = checkSuccess(await task('mixed', 'Submit the shipment confirmation once.', {
      parallel: { instances: 2, strategy: 'auto', readOnlyGoal: 'Read the threshold only.' },
      operation: operation('mixed'),
    }), 'mixed');
    assert.equal(mixed.parallel.execution, 'single');
    assert.equal(mixed.parallel.matchingReplicas.length, 2);
    assert.equal(mixed.effect, 'applied');
    assert.deepEqual(fixture.route('mixed').events, ['POST commit', 'GET status']);
    const events = await trace(mixed.traceId);
    assert.ok(events.some(event => event.error === 'WRITE_BATCH_REQUIRES_SINGLE_ACTION' && event.event === 'tool_rejected'));
    assert.equal(events.filter(event => event.event === 'dispatch_intent_persisted').length, 1);
  });

  await t.test('reused record node cannot write to a different business record', async () => {
    const result = await task('identity', 'Fill the note for Record A.');
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'TARGET_IDENTITY_CHANGED');
    assert.equal(result.structuredContent.error.effect, 'not_dispatched');
    assert.equal(fixture.route('identity').attempts, 0);
  });

  await t.test('missing receipts lock both operations and reconcile safely across a real MCP restart', async () => {
    const names = ['lost-applied', 'lost-missed'];
    const submit = name => task(name, 'Submit the shipment confirmation once.', { operation: operation(name), timeoutMs: 15_000 });
    const writes = Promise.all(names.map(submit));
    await waitFor(() => names.every(name => fixture.route(name).attempts === 1), 'Both writes must reach the fixture before their deadline.', 12_000);
    for (const busy of await Promise.all(names.map(submit))) {
      assert.equal(busy.structuredContent.error?.code, 'OPERATION_BUSY', busy.content[0]?.text);
    }
    const first = await writes;
    for (const [i, result] of first.entries()) {
      assert.equal(result.structuredContent.error.code, 'RECONCILIATION_REQUIRED', result.content[0]?.text);
      assert.ok(['pending', 'closed'].includes(result.structuredContent.tabCleanup.status), result.content[0]?.text);
      assert.equal(fixture.route(names[i]).attempts, 1);
      assert.deepEqual(fixture.route(names[i]).events, ['POST commit']);
    }
    await Promise.all(first.map(result => waitFor(async () =>
      (await trace(result.structuredContent.traceId)).some(event => event.event === 'request_finished'), 'Browser cleanup did not finish.')));
    await client.close();
    await connect();
    const receipts = await Promise.all(names.map(submit));
    for (const [i, result] of receipts.entries()) {
      if (result.isError) {
        const events = await trace(result.structuredContent.traceId);
        t.diagnostic(JSON.stringify({ route: names[i], events: fixture.route(names[i]).events,
          failures: events.filter(ev => ev.error || ev.ok === false || ev.event === 'tool_interrupted')
            .map(({ event, error, detail }) => ({ event, error, detail })) }));
      }
    }
    const [applied, retried] = receipts.map((result, i) => checkSuccess(result, names[i]));
    assert.equal(applied.effect, 'applied');
    assert.equal(retried.effect, 'applied');
    assert.deepEqual(fixture.route('lost-applied').events, ['POST commit', 'GET status']);
    assert.deepEqual(fixture.route('lost-missed').events, ['POST commit', 'GET status', 'POST commit', 'GET status']);
    for (const [i, name] of names.entries()) {
      assert.equal(fixture.route(name).writes, 1);
      assert.ok((await trace(first[i].structuredContent.traceId)).some(event => event.event === 'dispatch_intent_persisted'));
    }
  });

  await t.test('browser_headers manages per-profile Header Profiles with toggles, empty config, header lines, JSON and cURL import/export', async () => {
    const up = checkSuccess(await call('browser_headers', {
      op: 'upsert',
      provider: 'work',
      name: 'staging-order',
      headers: [
        { name: 'X-Canary-Env', value: 'staging_v1', enabled: true },
        { name: 'X-Debug', value: '1', enabled: true },
      ],
      activateForManualTabs: true,
    }), 'upsert');
    assert.equal(up.profile, 'staging-order');
    assert.equal(up.summary.activeProfile, 'staging-order');

    const togHdr = checkSuccess(await call('browser_headers', {
      op: 'toggle_header',
      provider: 'work',
      name: 'staging-order',
      headerName: 'x-debug',
      enabled: false,
    }), 'toggle_header');
    assert.equal(togHdr.summary.profiles[0].enabledHeaderCount, 1);

    const expCurl = checkSuccess(await call('browser_headers', {
      op: 'export_curl',
      provider: 'work',
      name: 'staging-order',
    }), 'export_curl');
    assert.equal(expCurl.curl, "-H 'X-Canary-Env: staging_v1'");

    const emptyActive = checkSuccess(await call('browser_headers', {
      op: 'set_manual_active',
      provider: 'work',
      name: null,
    }), 'set_manual_active empty');
    assert.equal(emptyActive.activeProfile, null);

    const expJson = checkSuccess(await call('browser_headers', {
      op: 'export_json',
      provider: 'work',
      scope: 'all',
    }), 'export_json');
    assert.equal(expJson.data.schema, 'aap.header-profiles');
    assert.equal(expJson.data.profiles.length, 1);

    const impCurl = checkSuccess(await call('browser_headers', {
      op: 'import_curl',
      provider: 'work',
      name: 'from-curl',
      curl: "curl 'https://api.example.test' -H 'x-canary: yes' -H 'user-agent: Mozilla'",
    }), 'import_curl');
    assert.deepEqual(impCurl.importedHeaders, ['x-canary']);

    const impLines = checkSuccess(await call('browser_headers', {
      op: 'import_curl',
      provider: 'work',
      name: 'from-curl',
      curl: 'x-use-ppe: 1\nx-tt-env: ppe_demo\nx-request-id: #demo\nx-ignore-cache: 1',
    }), 'import header lines');
    assert.deepEqual(impLines.importedHeaders, ['x-use-ppe', 'x-tt-env', 'x-request-id', 'x-ignore-cache']);
    assert.equal(impLines.summary.activeProfile, null);

    const impJson = checkSuccess(await call('browser_headers', {
      op: 'import_json',
      provider: 'qa',
      strategy: 'replace',
      json: expJson.json,
    }), 'import_json to isolated provider');
    assert.equal(impJson.provider, 'qa');
    assert.equal(impJson.total, 1);

    // Confirm work and qa buckets remain independent
    const listedWork = checkSuccess(await call('browser_headers', { op: 'list', provider: 'work' }), 'list work');
    const listedQa = checkSuccess(await call('browser_headers', { op: 'list', provider: 'qa' }), 'list qa');
    assert.equal(listedWork.providers[0].profileCount, 2);
    const imported = listedWork.providers[0].profiles.find(p => p.name === 'from-curl');
    assert.equal(imported.headerCount, 5);
    assert.equal(imported.headers.find(h => h.name === 'x-request-id').value, '#demo');
    assert.equal(listedQa.providers[0].profileCount, 1);

    const io = async args => checkSuccess(await call('browser_headers', { provider: 'work', ...args }), 'headers ' + args.op);
    const name = 'unified';
    const kv = await io({ op: 'import', name, input: 'x-request-id: #demo\nx-tt-env: ppe_test' });
    assert.equal(kv.format, 'kv');
    const flat = await io({ op: 'import', name, input: { 'x-use-ppe': 1, Authorization: 'fixture-secret' } });
    assert.equal(flat.format, 'json');
    const curl = await io({ op: 'import', name, input: "curl https://example.test -H 'X-TT-ENV: ppe_new' -H 'User-Agent: ignored'" });
    assert.equal(curl.format, 'curl');
    assert.equal(curl.skippedCount, 1);
    const defaultExport = await io({ op: 'export', name });
    assert.equal(defaultExport.format, 'kv');
    assert.equal(defaultExport.text, 'x-request-id: #demo\nx-tt-env: ppe_new\nx-use-ppe: 1\nAuthorization: <REDACTED>');
    await io({ op: 'toggle_header', name, headerName: 'x-use-ppe', enabled: false });
    for (const format of ['kv', 'curl', 'json']) {
      const out = await io({ op: 'export', format, name });
      assert.match(out.text, /<REDACTED>/);
      assert.doesNotMatch(out.text, /fixture-secret/);
      assert.equal(out.text.includes('x-use-ppe'), format === 'json');
      if (format === 'curl') assert.match(out.text, /-H 'x-request-id: #demo'/);
    }
    assert.match((await io({ op: 'export', name, redactSensitive: false })).text, /fixture-secret/);
    assert.doesNotMatch((await io({ op: 'export_curl', name })).curl, /fixture-secret/);
    for (const args of [
      { op: 'import', input: defaultExport.text },
      { op: 'import_curl', curl: "-H 'Authorization: <REDACTED>' -H 'x-tt-env: ppe_new'" },
    ]) {
      const result = await io({ ...args, name });
      assert.ok(!result.importedHeaders.includes('Authorization'));
      assert.match((await io({ op: 'export', name, redactSensitive: false })).text, /fixture-secret/);
    }
    await io({ op: 'toggle_header', name, headerName: 'x-use-ppe', enabled: false });
    const all = await io({ op: 'export', format: 'json', scope: 'all' });
    assert.equal(JSON.parse(all.text).profiles.length, 3);
    const restored = await io({ op: 'import', provider: 'qa', strategy: 'replace', input: all.text });
    assert.equal(restored.total, 3);
    assert.equal(restored.summary.profiles.find(p => p.name === name).enabledHeaderCount, 2);
    for (const args of [
      { op: 'import', input: '{bad\nx-tt-env: no', strategy: 'replace' },
      { op: 'import', input: 'x-tt-env: no', strategy: 'replace' },
      { op: 'export', format: 'curl', scope: 'all' },
    ]) assert.equal((await call('browser_headers', { provider: 'work', ...args })).isError, true);
    assert.equal((await io({ op: 'export', format: 'json', scope: 'all' })).text, all.text);
  });
});
