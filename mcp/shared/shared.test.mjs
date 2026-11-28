import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
