/**
 * Frozen contract v1.0.0 legacy caller sample (offline, HOST-SAFE-01).
 *
 * Written against the documented public SDK surface frozen in
 * sdk/compat/contract-v1.json (frozen from commit 424d212). Do not update this
 * sample for additive changes inside contract major 1.x; it must keep running
 * unchanged. Breaking contract changes require a new sample and migration notes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAapSdk, createSyntheticFixtureDriver, SDK_VERSION } from 'agent-automation-platform/sdk';

export async function runLegacyCaller({ dataDir } = {}) {
  const ownedDir = dataDir ? null : await mkdtemp(join(tmpdir(), 'aap-sdk-legacy-'));
  const dir = dataDir || ownedDir;
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir: dir });
  try {
    const target = driver.addTarget({
      domain: 'browser',
      app: 'legacy-notes',
      title: 'Legacy Note',
      position: { x: 20, y: 30, width: 640, height: 480 },
      fields: { '#note': 'v1-initial', '#counter': 0 },
    });
    const caps = await sdk.capabilities({ domain: 'browser', goal: 'legacy caller reads and writes a note' });
    assert.equal(caps.ok, true);
    assert.equal(caps.driver.synthetic, true);
    assert.ok(caps.operations.some(op => op.domain === 'browser' && op.type === 'set_text'));
    assert.ok(Array.isArray(caps.hub.tools) && caps.hub.tools.includes('aap_discover'));

    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'legacy-notes',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.state, 'bound');
    assert.match(bound.identityHash, /^[a-f0-9]{64}$/);
    assert.ok(bound.device.id && bound.device.screen);

    const readRes = await sdk.execute(bound.bindingId, {
      operationId: 'legacy-read-1',
      action: { type: 'read_text', selector: '#note' },
    });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.state, 'completed');
    assert.equal(readRes.effect, 'not_dispatched');
    assert.equal(readRes.result.value, 'v1-initial');

    const writeRes = await sdk.execute(bound.bindingId, {
      operationId: 'legacy-write-1',
      action: { type: 'set_text', selector: '#note', value: 'v1-updated' },
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.state, 'applied');
    assert.equal(writeRes.effect, 'applied');
    assert.equal(writeRes.result.before, 'v1-initial');
    assert.equal(writeRes.result.after, 'v1-updated');

    const readback = await sdk.readResult({ operationId: 'legacy-write-1' });
    assert.equal(readback.ok, true);
    assert.equal(readback.operation.completed, true);
    assert.equal(readback.operation.unconfirmed, false);
    assert.equal(readback.operation.result.after, 'v1-updated');
    assert.equal(readback.operation.ledger.state, 'applied');

    const replay = await sdk.execute(bound.bindingId, {
      operationId: 'legacy-write-1',
      action: { type: 'set_text', selector: '#note', value: 'v1-replay' },
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.error.code, 'OPERATION_ALREADY_APPLIED');

    const denied = await sdk.execute(bound.bindingId, {
      operationId: 'legacy-denied',
      action: { type: 'set_text', selector: '#secret', value: 'nope' },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'SCOPE_DENIED');
    assert.equal(denied.effect, 'not_dispatched');

    const stopped = await sdk.cancel({ bindingId: bound.bindingId });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.state, 'stopped');

    const afterStop = await sdk.execute(bound.bindingId, {
      operationId: 'legacy-after-stop',
      action: { type: 'read_text', selector: '#note' },
    });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.error.code, 'BINDING_STOPPED');

    const state = driver.getTargetState(target.targetId);
    assert.equal(state.fields['#note'], 'v1-updated');
    assert.equal(state.writeCount, 1);

    return {
      ok: true,
      sample: 'legacy-caller-v1',
      contractVersion: '1.0.0',
      sdkVersion: SDK_VERSION,
      operationIds: ['legacy-read-1', 'legacy-write-1', 'legacy-denied', 'legacy-after-stop'],
      targetId: target.targetId,
      writeCount: state.writeCount,
      checks: {
        capabilities: caps.ok,
        bind: bound.ok,
        read: readRes.state,
        write: writeRes.state,
        readback: readback.operation.ledger.state,
        replay: replay.error.code,
        scopeDenied: denied.error.code,
        stop: stopped.state,
        afterStop: afterStop.error.code,
      },
    };
  } finally {
    await sdk.close().catch(() => {});
    if (ownedDir) await rm(ownedDir, { recursive: true, force: true });
  }
}

const isMain = Boolean(process.argv[1])
  && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  runLegacyCaller()
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
