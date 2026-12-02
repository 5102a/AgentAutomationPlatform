import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearAapRuntimeVersionCache, getCachedAapRuntimeVersion, resolveAapRuntimeVersion } from './aap-version.mjs';
import { resolveSharedGatewayAuthToken } from './gateway-auth.mjs';
import { readTailJsonlEntries } from './trace-index.mjs';
import { buildFrameDurations, resolveUniformSpeed } from './video-encoder.mjs';

test('readTailJsonlEntries reads tail window in reverse order and skips truncated first line', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-shared-tail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const indexFile = path.join(dir, 'index.jsonl');
  const lines = [];
  for (let i = 1; i <= 40; i++) {
    lines.push(JSON.stringify({ traceId: `t-${i}`, tool: i % 2 === 0 ? 'desktop_task' : 'desktop_inspect', ok: i % 5 !== 0, pad: 'x'.repeat(80) }));
  }
  await writeFile(indexFile, lines.join('\n') + '\n', 'utf8');

  // Force tail window smaller than file size so startOffset > 0 path is exercised
  const res = await readTailJsonlEntries(indexFile, {
    limit: 5,
    maxTailBytes: 1800,
    filter: item => item.tool === 'desktop_task',
  });
  assert.equal(res.entries.length, 5);
  assert.deepEqual(res.entries.map(x => x.traceId), ['t-40', 't-38', 't-36', 't-34', 't-32']);
  assert.ok(res.total >= 5);

  const missing = await readTailJsonlEntries(path.join(dir, 'missing.jsonl'));
  assert.deepEqual(missing, { total: 0, entries: [] });
});

test('resolveSharedGatewayAuthToken resolves env, config, and allowEmptyAuth cleanly', async () => {
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { gatewayAuthToken: 'cfg-token' },
      env: { MY_TOKEN: 'env-token' },
      envKeys: ['MY_TOKEN'],
    }),
    'env-token',
  );
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { gatewayAuthToken: 'cfg-token' },
      env: {},
      envKeys: ['MY_TOKEN'],
    }),
    'cfg-token',
  );
  assert.equal(
    await resolveSharedGatewayAuthToken({
      config: { allowEmptyAuth: true, gatewayUrl: 'http://127.0.0.1:18082/v1/messages' },
      env: {},
      requireGatewayUrlForEmptyAuth: true,
    }),
    '',
  );
  await assert.rejects(
    () => resolveSharedGatewayAuthToken({ config: {}, env: {}, missingMessage: 'MISSING_CRED' }),
    /MISSING_CRED/,
  );
});

test('video-encoder uniform speed and frame durations stay deterministic', () => {
  const frames = [
    { file: 'a.jpg', timestampMs: 0 },
    { file: 'b.jpg', timestampMs: 12_000 },
    { file: 'c.jpg', timestampMs: 22_000 },
  ];
  assert.equal(resolveUniformSpeed(frames, 'auto'), 2);
  const { timed, effectiveSpeed } = buildFrameDurations(frames, 'auto');
  assert.equal(effectiveSpeed, 2);
  assert.equal(timed.length, 3);
  assert.equal(timed[0].durMs, 6000);
  assert.equal(timed[1].durMs, 5000);
  assert.equal(timed[2].durMs, 400);
});

test('resolveAapRuntimeVersion resolves env > state.json > package.json and caches cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-ver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  await writeFile(stateFile, JSON.stringify({
    current: {
      release: 'v0.1.76',
      gitSha: 'abcdef1234567890',
      components: {
        cli: '0.1.76',
        mcp: { aap_browser_use: '1.4.30' },
        extension: { stagehand: '1.2.6' },
      },
    },
  }), 'utf8');

  const fromState = resolveAapRuntimeVersion({ component: 'aap_browser_use', stateFile, env: {} });
  assert.equal(fromState.aapVersion, 'v0.1.76');
  assert.equal(fromState.componentVersion, '1.4.30');
  assert.equal(fromState.extensionVersion, '1.2.6');
  assert.equal(fromState.gitSha, 'abcdef123456');
  assert.equal(fromState.platform, process.platform);

  const fromEnv = resolveAapRuntimeVersion({
    component: 'aap_browser_use',
    stateFile,
    env: { AAP_RELEASE: '0.2.0', AAP_RELEASE_SHA: '1122334455667788' },
  });
  assert.equal(fromEnv.aapVersion, 'v0.2.0');
  assert.equal(fromEnv.gitSha, '112233445566');

  clearAapRuntimeVersionCache();
  const cached1 = getCachedAapRuntimeVersion({ component: 'aap_browser_use', stateFile });
  const cached2 = getCachedAapRuntimeVersion({ component: 'aap_browser_use', stateFile });
  assert.equal(cached1, cached2);

  // Verify AAP_HOME points directly to the AAP data directory (<AAP_HOME>/updates/state.json)
  // without double-appending .local/share/aap, and AAP_UPDATE_HOME points to updates/.
  const aapHomeDir = path.join(dir, 'custom-aap-home');
  const updatesDir = path.join(aapHomeDir, 'updates');
  await mkdir(updatesDir, { recursive: true });
  await writeFile(path.join(updatesDir, 'state.json'), JSON.stringify({
    current: {
      release: 'v0.1.77',
      gitSha: 'fedcba9876543210',
      components: {
        cli: '0.1.77',
        mcp: { aap_browser_use: '1.4.31' },
        extension: { stagehand: '1.2.5' },
      },
    },
  }), 'utf8');
  const fromAapHome = resolveAapRuntimeVersion({ component: 'aap_browser_use', env: { AAP_HOME: aapHomeDir } });
  assert.equal(fromAapHome.aapVersion, 'v0.1.77');
  assert.equal(fromAapHome.componentVersion, '1.4.31');
  assert.equal(fromAapHome.extensionVersion, '1.2.5');
  assert.equal(fromAapHome.gitSha, 'fedcba987654');

  const fromUpdateHome = resolveAapRuntimeVersion({ component: 'aap_browser_use', env: { AAP_UPDATE_HOME: updatesDir } });
  assert.equal(fromUpdateHome.aapVersion, 'v0.1.77');
  assert.equal(fromUpdateHome.gitSha, 'fedcba987654');
});
