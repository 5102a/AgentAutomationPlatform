/**
 * Frozen contract v1.0.0 AD-style adapter sample (offline, HOST-SAFE-01).
 *
 * Models how a downstream adapter (for example an AD remote-session bridge)
 * consumes only the documented v1 public SDK surface: discover capabilities,
 * bind an explicit target identity, read, act, read back, stop and close.
 * The fixture target is synthetic and never touches a real device or session.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAapSdk, createSyntheticFixtureDriver, SDK_VERSION } from 'agent-automation-platform/sdk';

export async function runAdAdapterSample({ dataDir } = {}) {
  const ownedDir = dataDir ? null : await mkdtemp(join(tmpdir(), 'aap-sdk-ad-'));
  const dir = dataDir || ownedDir;
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir: dir });
  try {
    const sessionTarget = driver.addTarget({
      domain: 'desktop',
      app: 'ad-remote-session',
      title: 'AD Remote Session',
      position: { x: 0, y: 0, width: 1280, height: 720 },
      fields: { '#scene': 'frame-000', '#inputCount': 0 },
    });
    const caps = await sdk.capabilities({ domain: 'desktop', goal: 'adapter inspects a remote session frame and sends one input' });
    assert.equal(caps.ok, true);
    assert.equal(caps.route.domain, 'desktop');
    assert.ok(caps.operations.some(op => op.domain === 'desktop' && op.type === 'click' && op.readOnly === false));

    const bound = await sdk.bindTarget({
      domain: 'desktop',
      app: 'ad-remote-session',
      targetId: sessionTarget.targetId,
      readScope: ['#scene'],
      writeScope: ['#inputCount'],
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.state, 'bound');
    assert.equal(bound.target.targetId, sessionTarget.targetId);
    assert.match(bound.identityHash, /^[a-f0-9]{64}$/);

    const frame = await sdk.execute(bound.bindingId, {
      operationId: 'ad-read-frame-1',
      action: { type: 'read_text', selector: '#scene' },
    });
    assert.equal(frame.ok, true);
    assert.equal(frame.result.value, 'frame-000');

    const input = await sdk.execute(bound.bindingId, {
      operationId: 'ad-input-click-1',
      action: { type: 'click', selector: '#inputCount' },
    });
    assert.equal(input.ok, true);
    assert.equal(input.state, 'applied');
    assert.equal(input.result.before, 0);
    assert.equal(input.result.after, 1);

    const readback = await sdk.readResult({ operationId: 'ad-input-click-1' });
    assert.equal(readback.ok, true);
    assert.equal(readback.operation.completed, true);
    assert.equal(readback.operation.unconfirmed, false);
    assert.equal(readback.operation.ledger.effect, 'applied');

    const stopped = await sdk.cancel({ bindingId: bound.bindingId });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);

    const afterStop = await sdk.execute(bound.bindingId, {
      operationId: 'ad-after-stop-1',
      action: { type: 'read_text', selector: '#scene' },
    });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.error.code, 'BINDING_STOPPED');

    const state = driver.getTargetState(sessionTarget.targetId);
    assert.equal(state.fields['#inputCount'], 1);
    assert.equal(state.writeCount, 1);

    return {
      ok: true,
      sample: 'ad-adapter-sample-v1',
      contractVersion: '1.0.0',
      sdkVersion: SDK_VERSION,
      operationIds: ['ad-read-frame-1', 'ad-input-click-1', 'ad-after-stop-1'],
      targetId: sessionTarget.targetId,
      writeCount: state.writeCount,
      checks: {
        capabilities: caps.ok,
        route: caps.route.domain,
        bind: bound.ok,
        frame: frame.result.value,
        input: input.state,
        readback: readback.operation.ledger.effect,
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
  runAdAdapterSample()
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
