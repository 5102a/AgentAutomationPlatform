import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createAapSdk, createSyntheticFixtureDriver, SDK_VERSION } from '../sdk/index.mjs';

async function withSdk(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, driver, sdk };
}

async function buildRuntimeSurface(dir, contractV1) {
  const indexSource = readFileSync(new URL('../sdk/index.mjs', import.meta.url), 'utf8');
  const leaseSource = readFileSync(new URL('../mcp/shared/cross-process-lease.mjs', import.meta.url), 'utf8');
  const stateKernelSource = readFileSync(new URL('../mcp/shared/state-kernel.mjs', import.meta.url), 'utf8');
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const entry = await import('agent-automation-platform/sdk');
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir: dir });
  try {
    const observedErrorCodes = new Set();
    const observedEventTypes = new Set();
    const collect = result => {
      if (result?.error?.code) observedErrorCodes.add(result.error.code);
      return result;
    };
    const target = driver.addTarget({ domain: 'browser', app: 'compat-app', title: 'Compat', fields: { '#note': 'v1', '#counter': 0 } });
    const caps = await sdk.capabilities({ domain: 'browser', goal: 'compat surface check' });
    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'compat-app',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    const writeRes = await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-write-1',
      action: { type: 'set_text', selector: '#note', value: 'v2' },
    });
    const readback = await sdk.readResult('compat-surface-write-1');

    // Runtime calibration: observe representative refusal, unknown-effect
    // reconciliation, cancellation, target-loss and rebind paths from actual
    // behavior instead of trusting comments or arbitrary source literals.
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-write-1',
      action: { type: 'set_text', selector: '#note', value: 'replay' },
    }));
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-denied-1',
      action: { type: 'set_text', selector: '#secret', value: 'x' },
    }));
    collect(await sdk.listTargets({ domain: 'invalid-domain' }));
    collect(await sdk.readResult('compat-surface-missing-1'));
    driver.loseNextReceipt({ mode: 'unknown' });
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-unknown-1',
      action: { type: 'set_text', selector: '#note', value: 'unknown' },
    }));
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-unknown-1',
      action: { type: 'set_text', selector: '#note', value: 'retry' },
    }));
    driver.holdNextAction({ delayMs: 5_000 });
    const holding = driver.waitForEvent('action_holding');
    const pendingCancel = sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-cancel-1',
      action: { type: 'set_text', selector: '#note', value: 'late' },
    });
    await holding;
    await sdk.cancel({ operationId: 'compat-surface-cancel-1' });
    collect(await pendingCancel);
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'compat-surface-stopped-1',
      action: { type: 'read_text', selector: '#note' },
    }));
    const lostTarget = driver.addTarget({ domain: 'browser', app: 'compat-app', title: 'CompatLoss', fields: { '#note': 'OLD' } });
    const boundLost = await sdk.bindTarget({
      domain: 'browser',
      app: 'compat-app',
      targetId: lostTarget.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    driver.closeTarget(lostTarget.targetId);
    const replacementTarget = driver.addTarget({ domain: 'browser', app: 'compat-app', title: 'CompatLoss', fields: { '#note': 'NEW' } });
    collect(await sdk.execute(boundLost.bindingId, {
      operationId: 'compat-surface-loss-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    collect(await sdk.execute(boundLost.bindingId, {
      operationId: 'compat-surface-loss-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    const boundReplacement = await sdk.bindTarget({
      domain: 'browser',
      app: 'compat-app',
      targetId: replacementTarget.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    collect(await sdk.execute(boundReplacement.bindingId, {
      operationId: 'compat-surface-loss-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    for (const event of sdk.events()) observedEventTypes.add(event.type);

    const implementationSource = `${indexSource}\n${leaseSource}\n${stateKernelSource}`;
    const surface = {
      packageExports: Object.keys(packageJson.exports),
      entryExports: Object.keys(entry),
      sdkMethods: Object.keys(sdk),
      capabilityFields: Object.keys(caps),
      bindingFields: Object.keys(bound),
      executeResultFields: Object.keys(writeRes),
      readbackEnvelopeFields: Object.keys(readback),
      operationFields: Object.keys(readback.operation),
      domains: Object.keys(caps.domains),
      actionTypes: [...new Set(caps.operations.map(op => op.type))],
      syntheticDriverMethods: Object.keys(driver),
      errorCodes: contractV1.surface.errorCodes.filter(code => observedErrorCodes.has(code) || implementationSource.includes(`'${code}'`)),
      eventTypes: contractV1.surface.eventTypes.filter(type => observedEventTypes.has(type)),
    };
    return {
      surface,
      entry,
      capsContractVersion: caps.contractVersion,
      sdkContractVersion: sdk.contractVersion,
      sdkVersion: SDK_VERSION,
      observedErrorCodes: [...observedErrorCodes].sort(),
      observedEventTypes: [...observedEventTypes].sort(),
    };
  } finally {
    await sdk.close().catch(() => {});
  }
}

test('SDK public API covers capabilities, bind, harmless action, readback, and stop', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-api-');
  assert.match(SDK_VERSION, /^\d+\.\d+\.\d+$/);

  const target = driver.addTarget({
    domain: 'browser',
    app: 'demo-app',
    title: 'Demo',
    position: { x: 10, y: 20, width: 800, height: 600 },
    fields: { '#note': 'initial', '#counter': 0 },
    focused: true,
  });

  const caps = await sdk.capabilities({ domain: 'browser', goal: 'read a note from the fixture' });
  assert.equal(caps.ok, true);
  assert.equal(caps.driver.synthetic, true);
  assert.ok(caps.platform.os);
  assert.ok(Array.isArray(caps.limitations) && caps.limitations.length > 0);
  assert.ok(caps.operations.some(op => op.domain === 'browser' && op.type === 'set_text' && op.readOnly === false));
  assert.ok(caps.operations.some(op => op.domain === 'browser' && op.type === 'read_text' && op.readOnly === true));
  assert.equal(caps.route.domain, 'browser');
  assert.ok(['core', 'full'].includes(caps.route.toolset));
  assert.ok(Array.isArray(caps.hub.tools) && caps.hub.tools.includes('aap_discover'));

  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'demo-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note', '#counter'],
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.state, 'bound');
  assert.equal(bound.target.targetId, target.targetId);
  assert.equal(bound.target.instanceToken, target.instanceToken);
  assert.deepEqual(bound.scope, { read: ['#note'], write: ['#note', '#counter'] });
  assert.match(bound.identityHash, /^[a-f0-9]{64}$/);
  assert.ok(bound.device && bound.device.id && bound.device.screen);

  const readRes = await sdk.execute(bound.bindingId, {
    operationId: 'op-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readRes.ok, true);
  assert.equal(readRes.result.value, 'initial');
  assert.equal(readRes.state, 'completed');
  assert.equal(readRes.completed, true);
  assert.equal(readRes.effect, 'not_dispatched');

  const writeRes = await sdk.execute(bound.bindingId, {
    operationId: 'op-write-1',
    action: { type: 'set_text', selector: '#note', value: 'hello' },
  });
  assert.equal(writeRes.ok, true);
  assert.equal(writeRes.result.before, 'initial');
  assert.equal(writeRes.result.after, 'hello');
  assert.equal(writeRes.state, 'applied');
  assert.equal(writeRes.effect, 'applied');
  assert.equal(writeRes.targetId, target.targetId);
  assert.ok(writeRes.traceId);

  const readback = await sdk.readResult({ operationId: 'op-write-1' });
  assert.equal(readback.ok, true);
  assert.equal(readback.operation.completed, true);
  assert.equal(readback.operation.unconfirmed, false);
  assert.equal(readback.operation.result.after, 'hello');
  assert.equal(readback.operation.ledger.state, 'applied');
  assert.equal(readback.operation.ledger.effect, 'applied');
  assert.equal(readback.operation.ledger.target, target.targetId);
  assert.equal(readback.operation.traceId, writeRes.traceId);
  assert.equal(readback.operation.hubTraceId, writeRes.hubTraceId);
  assert.ok(Array.isArray(readback.operation.events) && readback.operation.events.length > 0);

  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'hello');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const denied = await sdk.execute(bound.bindingId, {
    operationId: 'op-denied',
    action: { type: 'set_text', selector: '#secret', value: 'x' },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'SCOPE_DENIED');
  assert.equal(denied.effect, 'not_dispatched');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const replay = await sdk.execute(bound.bindingId, {
    operationId: 'op-write-1',
    action: { type: 'set_text', selector: '#note', value: 'again' },
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  driver.holdNextAction({ delayMs: 5_000 });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'op-held',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await holding;
  const cancelled = await sdk.cancel({ bindingId: bound.bindingId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.stopped, true);
  assert.equal(cancelled.inFlight, 0);
  assert.equal(cancelled.dispatchedAfterCancel, 0);
  const heldRes = await pending;
  assert.equal(heldRes.ok, false);
  assert.equal(heldRes.error.code, 'TASK_CANCELLED');
  assert.equal(heldRes.effect, 'not_dispatched');
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'hello');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const afterStop = await sdk.execute(bound.bindingId, {
    operationId: 'op-after-stop',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(afterStop.ok, false);
  assert.equal(afterStop.error.code, 'BINDING_STOPPED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const heldRead = await sdk.readResult('op-held');
  assert.equal(heldRead.ok, true);
  assert.equal(heldRead.operation.state, 'cancelled');
  assert.equal(heldRead.operation.completed, false);
  assert.equal(heldRead.operation.unconfirmed, false);
  assert.equal(heldRead.operation.effect, 'not_dispatched');

  const stoppedBinding = sdk.getBinding(bound.bindingId);
  assert.equal(stoppedBinding.ok, true);
  assert.equal(stoppedBinding.binding.state, 'stopped');
});

test('SDK target isolation: same-name tabs, focus swap, close and recreate never miswrite', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-isolation-');
  const position = { x: 100, y: 100, width: 640, height: 480 };
  const first = driver.addTarget({
    domain: 'browser',
    app: 'notes',
    title: 'Note',
    position,
    fields: { '#note': 'A0', '#counter': 0 },
  });
  const second = driver.addTarget({
    domain: 'browser',
    app: 'notes',
    title: 'Note',
    position,
    fields: { '#note': 'B0', '#counter': 0 },
  });
  assert.notEqual(first.targetId, second.targetId);
  assert.equal(first.title, second.title);
  assert.deepEqual(first.position, second.position);

  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'notes',
    targetId: first.targetId,
    readScope: ['*'],
    writeScope: ['#note', '#counter'],
  });
  assert.equal(bound.ok, true);

  driver.focusTarget(second.targetId);
  const afterFocus = sdk.getBinding(bound.bindingId);
  assert.equal(afterFocus.ok, true);
  assert.equal(afterFocus.binding.state, 'bound');
  assert.equal(afterFocus.binding.identityHash, bound.identityHash);
  const ambiguous = await sdk.bindTarget({
    domain: 'browser',
    app: 'notes',
    selector: { title: 'Note', position },
    writeScope: ['#note'],
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'TARGET_AMBIGUOUS');
  assert.equal(ambiguous.error.candidates.length, 2);
  assert.deepEqual(new Set(ambiguous.error.candidates.map(item => item.targetId)), new Set([first.targetId, second.targetId]));

  const before = {
    first: driver.getTargetState(first.targetId),
    second: driver.getTargetState(second.targetId),
  };
  assert.equal(before.first.fields['#note'], 'A0');
  assert.equal(before.second.fields['#note'], 'B0');

  const focusSwap = await sdk.execute(bound.bindingId, {
    operationId: 'iso-write-a',
    action: { type: 'set_text', selector: '#note', value: 'A1' },
  });
  assert.equal(focusSwap.ok, true);
  assert.equal(focusSwap.targetId, first.targetId);
  assert.equal(driver.getTargetState(first.targetId).fields['#note'], 'A1');
  assert.equal(driver.getTargetState(first.targetId).writeCount, 1);
  assert.equal(driver.getTargetState(second.targetId).fields['#note'], 'B0');
  assert.equal(driver.getTargetState(second.targetId).writeCount, 0);

  driver.closeTarget(first.targetId);
  const replacement = driver.addTarget({
    domain: 'browser',
    app: 'notes',
    title: 'Note',
    position,
    fields: { '#note': 'C0', '#counter': 0 },
  });
  assert.notEqual(replacement.targetId, first.targetId);
  assert.notEqual(replacement.targetId, second.targetId);
  assert.equal(replacement.title, first.title);
  assert.deepEqual(replacement.position, first.position);

  const lost = await sdk.execute(bound.bindingId, {
    operationId: 'iso-write-old',
    action: { type: 'set_text', selector: '#note', value: 'WRONG' },
  });
  assert.equal(lost.ok, false);
  assert.equal(lost.error.code, 'TARGET_UNAVAILABLE');
  assert.equal(lost.error.requiresRebind, true);
  assert.equal(lost.requiresRebind, true);
  assert.equal(lost.effect, 'not_dispatched');

  const refusedAfterLoss = await sdk.execute(bound.bindingId, {
    operationId: 'iso-write-old-2',
    action: { type: 'set_text', selector: '#note', value: 'WRONG-2' },
  });
  assert.equal(refusedAfterLoss.ok, false);
  assert.equal(refusedAfterLoss.error.code, 'REBIND_REQUIRED');
  assert.equal(refusedAfterLoss.requiresRebind, true);
  assert.equal(refusedAfterLoss.effect, 'not_dispatched');
  const refusedRead = await sdk.readResult('iso-write-old-2');
  assert.equal(refusedRead.ok, false);
  assert.equal(refusedRead.error.code, 'OPERATION_NOT_FOUND');
  assert.ok(sdk.events({ operationId: 'iso-write-old-2' }).some(event => event.type === 'operation_refused' && event.code === 'REBIND_REQUIRED'));

  const after = {
    first: driver.getTargetState(first.targetId),
    second: driver.getTargetState(second.targetId),
    replacement: driver.getTargetState(replacement.targetId),
  };
  assert.equal(after.first.exists, false);
  assert.equal(after.first.writeCount, 1);
  assert.equal(after.second.fields['#note'], 'B0');
  assert.equal(after.second.writeCount, 0);
  assert.equal(after.replacement.fields['#note'], 'C0');
  assert.equal(after.replacement.writeCount, 0);

  const bindingAfter = sdk.getBinding(bound.bindingId);
  assert.equal(bindingAfter.ok, true);
  assert.equal(bindingAfter.binding.state, 'rebind_required');

  const events = sdk.events({ bindingId: bound.bindingId });
  const types = events.map(event => event.type);
  assert.ok(types.includes('operation_completed'));
  assert.ok(types.includes('target_lost'));
  const lostEvent = events.find(event => event.type === 'target_lost');
  assert.equal(lostEvent.targetId, first.targetId);
  assert.ok(types.indexOf('operation_completed') < types.indexOf('target_lost'));

  const rebind = await sdk.bindTarget({
    domain: 'browser',
    app: 'notes',
    targetId: replacement.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  assert.equal(rebind.ok, true);
  assert.notEqual(rebind.bindingId, bound.bindingId);
  assert.notEqual(rebind.identityHash, bound.identityHash);
  const writeNew = await sdk.execute(rebind.bindingId, {
    operationId: 'iso-write-new',
    action: { type: 'set_text', selector: '#note', value: 'C1' },
  });
  assert.equal(writeNew.ok, true);
  assert.equal(driver.getTargetState(replacement.targetId).fields['#note'], 'C1');
  assert.equal(driver.getTargetState(second.targetId).writeCount, 0);

  const driverEvents = driver.events();
  assert.ok(driverEvents.some(event => event.type === 'focus_changed' && event.targetId === second.targetId));
  assert.ok(driverEvents.some(event => event.type === 'target_closed' && event.targetId === first.targetId));
  assert.equal(driverEvents.filter(event => event.type === 'action_requested' && event.operationId === 'iso-write-old').length, 0);
  assert.equal(driverEvents.filter(event => event.type === 'write_applied' && event.operationId === 'iso-write-old').length, 0);
});

test('SDK stops in-flight action when bound target closes and never writes to replacement', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-inflight-');
  const position = { x: 40, y: 60, width: 500, height: 400 };
  const original = driver.addTarget({
    domain: 'browser',
    app: 'notes',
    title: 'Same',
    position,
    fields: { '#note': 'OLD' },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'notes',
    targetId: original.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  assert.equal(bound.ok, true);

  driver.holdNextAction({ delayMs: 5_000 });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'inflight-close',
    action: { type: 'set_text', selector: '#note', value: 'LATE' },
  });
  await holding;
  driver.closeTarget(original.targetId);
  const replacement = driver.addTarget({
    domain: 'browser',
    app: 'notes',
    title: 'Same',
    position,
    fields: { '#note': 'NEW0' },
  });

  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'TARGET_UNAVAILABLE');
  assert.equal(res.effect, 'not_dispatched');
  assert.equal(driver.getTargetState(original.targetId).exists, false);
  assert.equal(driver.getTargetState(original.targetId).writeCount, 0);
  assert.equal(driver.getTargetState(replacement.targetId).fields['#note'], 'NEW0');
  assert.equal(driver.getTargetState(replacement.targetId).writeCount, 0);
  assert.equal(sdk.getBinding(bound.bindingId).binding.state, 'rebind_required');

  const events = sdk.events({ operationId: 'inflight-close' });
  assert.ok(events.some(event => event.type === 'target_lost'));
  assert.equal(events.filter(event => event.type === 'operation_completed' && event.effect === 'applied').length, 0);

  const readback = await sdk.readResult('inflight-close');
  assert.equal(readback.ok, true);
  assert.equal(readback.operation.completed, false);
  assert.equal(readback.operation.unconfirmed, false);
  assert.equal(readback.operation.effect, 'not_dispatched');
  assert.equal(readback.operation.error.code, 'TARGET_UNAVAILABLE');
});

test('SDK host domain binds a synthetic host target and executes harmless actions', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-host-');
  const host = driver.addTarget({
    domain: 'host',
    app: 'synthetic-host',
    title: 'Local host',
    fields: { '#env': 'ok', '#clicks': 0 },
  });
  const bound = await sdk.bindTarget({
    domain: 'host',
    app: 'synthetic-host',
    targetId: host.targetId,
    readScope: ['#env'],
    writeScope: ['#clicks'],
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.target.domain, 'host');
  const read = await sdk.execute(bound.bindingId, {
    operationId: 'host-read-1',
    action: { type: 'read_text', selector: '#env' },
  });
  assert.equal(read.ok, true);
  assert.equal(read.result.value, 'ok');
  const click = await sdk.execute(bound.bindingId, {
    operationId: 'host-click-1',
    action: { type: 'click', selector: '#clicks' },
  });
  assert.equal(click.ok, true);
  assert.equal(click.result.before, 0);
  assert.equal(click.result.after, 1);
  assert.equal(driver.getTargetState(host.targetId).fields['#clicks'], 1);
});

test('SDK desktop domain binds by identity and ignores focus swap between same-name windows', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-desktop-');
  const position = { x: 0, y: 0, width: 420, height: 320 };
  const windowA = driver.addTarget({
    domain: 'desktop',
    app: 'notes.exe',
    title: 'Untitled',
    position,
    fields: { '#body': 'W1' },
  });
  const windowB = driver.addTarget({
    domain: 'desktop',
    app: 'notes.exe',
    title: 'Untitled',
    position,
    fields: { '#body': 'W2' },
    focused: true,
  });
  const bound = await sdk.bindTarget({
    domain: 'desktop',
    app: 'notes.exe',
    targetId: windowA.targetId,
    readScope: ['#body'],
    writeScope: ['#body'],
  });
  assert.equal(bound.ok, true);
  const res = await sdk.execute(bound.bindingId, {
    operationId: 'desktop-write-1',
    action: { type: 'set_text', selector: '#body', value: 'W1-new' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.result.after, 'W1-new');
  assert.equal(driver.getTargetState(windowA.targetId).fields['#body'], 'W1-new');
  assert.equal(driver.getTargetState(windowB.targetId).fields['#body'], 'W2');
  assert.equal(driver.getTargetState(windowB.targetId).writeCount, 0);
});

test('SDK-04 pause and retry after applied receipt loss: replay is refused once and a new operation succeeds', async t => {
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-retry-applied-');
  const target = driver.addTarget({
    domain: 'browser',
    app: 'retry-app',
    title: 'Retry',
    fields: { '#note': 'initial', '#counter': 0 },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'retry-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note', '#counter'],
  });
  assert.equal(bound.ok, true);

  driver.holdNextAction({ delayMs: 40 });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'retry-applied-1',
    action: { type: 'set_text', selector: '#note', value: 'first' },
  });
  await holding;
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'initial');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  const applied = await pending;
  assert.equal(applied.ok, true);
  assert.equal(applied.state, 'applied');
  assert.equal(applied.effect, 'applied');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const replay = await sdk.execute(bound.bindingId, {
    operationId: 'retry-applied-1',
    action: { type: 'set_text', selector: '#note', value: 'second' },
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(replay.state, 'applied');
  assert.equal(replay.effect, 'not_dispatched');
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'first');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.ok(sdk.events({ operationId: 'retry-applied-1' }).some(event => event.type === 'operation_refused' && event.code === 'OPERATION_ALREADY_APPLIED'));

  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => { await sdk2.close().catch(() => {}); });
  const ledgerReadback = await sdk2.readResult('retry-applied-1');
  assert.equal(ledgerReadback.ok, true);
  assert.equal(ledgerReadback.operation.state, 'applied');
  assert.equal(ledgerReadback.operation.effect, 'applied');
  assert.equal(ledgerReadback.operation.completed, true);
  assert.equal(ledgerReadback.operation.unconfirmed, false);
  assert.equal(ledgerReadback.operation.targetId, target.targetId);
  assert.equal(ledgerReadback.operation.ledger.state, 'applied');
  const bound2 = await sdk2.bindTarget({
    domain: 'browser',
    app: 'retry-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note', '#counter'],
  });
  assert.equal(bound2.ok, true);
  assert.equal(bound2.identityHash, bound.identityHash);
  const replay2 = await sdk2.execute(bound2.bindingId, {
    operationId: 'retry-applied-1',
    action: { type: 'set_text', selector: '#note', value: 'second' },
  });
  assert.equal(replay2.ok, false);
  assert.equal(replay2.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'first');

  const fresh = await sdk2.execute(bound2.bindingId, {
    operationId: 'retry-applied-2',
    action: { type: 'set_text', selector: '#note', value: 'second' },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.state, 'applied');
  assert.equal(fresh.result.before, 'first');
  assert.equal(fresh.result.after, 'second');
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'second');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 2);
  const writeEvents = driver.events().filter(event => event.type === 'write_applied');
  assert.equal(writeEvents.filter(event => event.operationId === 'retry-applied-1').length, 1);
  assert.equal(writeEvents.filter(event => event.operationId === 'retry-applied-2').length, 1);
  await sdk2.close().catch(() => {});
});

test('SDK-04 unknown write result keeps unconfirmed state and blocks duplicate side effects until reconciled', async t => {
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-unknown-');
  const target = driver.addTarget({
    domain: 'browser',
    app: 'unknown-app',
    title: 'Unknown',
    fields: { '#note': 'initial' },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'unknown-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  driver.loseNextReceipt({ mode: 'unknown' });
  const lost = await sdk.execute(bound.bindingId, {
    operationId: 'unknown-write-1',
    action: { type: 'set_text', selector: '#note', value: 'applied-once' },
  });
  assert.equal(lost.ok, false);
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.effect, 'unknown');
  assert.equal(lost.completed, false);
  assert.equal(lost.unconfirmed, true);
  assert.equal(lost.error.code, 'EFFECT_UNKNOWN');
  assert.equal(lost.ledger.state, 'unknown');
  assert.equal(lost.ledger.effect, 'unknown');
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'applied-once');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.ok(driver.events().some(event => event.type === 'receipt_lost' && event.operationId === 'unknown-write-1'));
  assert.ok(sdk.events({ operationId: 'unknown-write-1' }).some(event => event.type === 'operation_failed' && event.effect === 'unknown'));

  const retry = await sdk.execute(bound.bindingId, {
    operationId: 'unknown-write-1',
    action: { type: 'set_text', selector: '#note', value: 'duplicate' },
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(retry.state, 'unknown');
  assert.equal(retry.effect, 'not_dispatched');
  assert.equal(retry.completed, false);
  assert.equal(retry.unconfirmed, true);
  assert.equal(retry.ledger.state, 'unknown');
  assert.equal(retry.ledger.effect, 'unknown');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.ok(sdk.events({ operationId: 'unknown-write-1' }).some(event => event.type === 'operation_refused' && event.code === 'RECONCILIATION_REQUIRED'));

  const readback = await sdk.readResult('unknown-write-1');
  assert.equal(readback.ok, true);
  assert.equal(readback.operation.state, 'unknown');
  assert.equal(readback.operation.effect, 'unknown');
  assert.equal(readback.operation.completed, false);
  assert.equal(readback.operation.unconfirmed, true);
  assert.equal(readback.operation.error.code, 'EFFECT_UNKNOWN');

  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => { await sdk2.close().catch(() => {}); });
  const ledgerReadback = await sdk2.readResult('unknown-write-1');
  assert.equal(ledgerReadback.ok, true);
  assert.equal(ledgerReadback.operation.state, 'unknown');
  assert.equal(ledgerReadback.operation.effect, 'unknown');
  assert.equal(ledgerReadback.operation.completed, false);
  assert.equal(ledgerReadback.operation.unconfirmed, true);
  const bound2 = await sdk2.bindTarget({
    domain: 'browser',
    app: 'unknown-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  const retry2 = await sdk2.execute(bound2.bindingId, {
    operationId: 'unknown-write-1',
    action: { type: 'set_text', selector: '#note', value: 'duplicate' },
  });
  assert.equal(retry2.ok, false);
  assert.equal(retry2.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(retry2.unconfirmed, true);
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  const reconcileRead = await sdk2.execute(bound2.bindingId, {
    operationId: 'unknown-reconcile-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(reconcileRead.ok, true);
  assert.equal(reconcileRead.result.value, 'applied-once');
  const recover = await sdk2.execute(bound2.bindingId, {
    operationId: 'unknown-recover-write-1',
    action: { type: 'set_text', selector: '#note', value: 'after-reconcile' },
  });
  assert.equal(recover.ok, true);
  assert.equal(recover.result.before, 'applied-once');
  assert.equal(recover.result.after, 'after-reconcile');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 2);

  const stillUnknown = await sdk2.readResult('unknown-write-1');
  assert.equal(stillUnknown.operation.state, 'unknown');
  assert.equal(stillUnknown.operation.unconfirmed, true);
  const replayAgain = await sdk2.execute(bound2.bindingId, {
    operationId: 'unknown-write-1',
    action: { type: 'set_text', selector: '#note', value: 'duplicate-again' },
  });
  assert.equal(replayAgain.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 2);
  assert.equal(driver.events().filter(event => event.type === 'write_applied' && event.operationId === 'unknown-write-1').length, 1);
  await sdk2.close().catch(() => {});
});

test('SDK-04 driver exception after write records unknown effect and refuses duplicate retry', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-receipt-throw-');
  const target = driver.addTarget({
    domain: 'desktop',
    app: 'throw-app',
    title: 'Throw',
    fields: { '#body': 'before' },
  });
  const bound = await sdk.bindTarget({
    domain: 'desktop',
    app: 'throw-app',
    targetId: target.targetId,
    readScope: ['#body'],
    writeScope: ['#body'],
  });
  driver.loseNextReceipt({ mode: 'throw' });
  const lost = await sdk.execute(bound.bindingId, {
    operationId: 'throw-write-1',
    action: { type: 'set_text', selector: '#body', value: 'after' },
  });
  assert.equal(lost.ok, false);
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.effect, 'unknown');
  assert.equal(lost.unconfirmed, true);
  assert.equal(lost.error.code, 'EFFECT_UNKNOWN');
  assert.equal(driver.getTargetState(target.targetId).fields['#body'], 'after');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  const retry = await sdk.execute(bound.bindingId, {
    operationId: 'throw-write-1',
    action: { type: 'set_text', selector: '#body', value: 'again' },
  });
  assert.equal(retry.ok, false);
  assert.equal(retry.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(retry.unconfirmed, true);
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  const fresh = await sdk.execute(bound.bindingId, {
    operationId: 'throw-write-2',
    action: { type: 'set_text', selector: '#body', value: 'fresh' },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.result.before, 'after');
  assert.equal(fresh.result.after, 'fresh');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 2);
});

test('SDK-04 cancel by operationId keeps deterministic retry rules across stop, rebind and replay', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-cancel-retry-');
  const target = driver.addTarget({
    domain: 'browser',
    app: 'cancel-app',
    title: 'Cancel',
    fields: { '#note': 'initial' },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'cancel-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  driver.holdNextAction({ delayMs: 5_000 });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'cancel-write-1',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await holding;
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  const cancelled = await sdk.cancel({ operationId: 'cancel-write-1' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.stopped, true);
  assert.deepEqual(cancelled.cancelledOperations, ['cancel-write-1']);
  assert.equal(cancelled.inFlight, 0);
  assert.equal(cancelled.dispatchedAfterCancel, 0);
  assert.equal(cancelled.writesAfterCancel, 0);
  const heldRes = await pending;
  assert.equal(heldRes.ok, false);
  assert.equal(heldRes.error.code, 'TASK_CANCELLED');
  assert.equal(heldRes.effect, 'not_dispatched');
  assert.equal(heldRes.state, 'cancelled');
  assert.equal(heldRes.unconfirmed, false);
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'initial');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  assert.equal(driver.events().filter(event => event.type === 'write_applied' && event.operationId === 'cancel-write-1').length, 0);
  assert.equal(sdk.getBinding(bound.bindingId).binding.state, 'stopped');

  const stoppedRetry = await sdk.execute(bound.bindingId, {
    operationId: 'cancel-write-1',
    action: { type: 'set_text', selector: '#note', value: 'retried' },
  });
  assert.equal(stoppedRetry.ok, false);
  assert.equal(stoppedRetry.error.code, 'BINDING_STOPPED');
  assert.equal(stoppedRetry.effect, 'not_dispatched');
  assert.ok(sdk.events({ operationId: 'cancel-write-1' }).some(event => event.type === 'operation_refused' && event.code === 'BINDING_STOPPED'));
  const cancelledReadback = await sdk.readResult('cancel-write-1');
  assert.equal(cancelledReadback.operation.state, 'cancelled');
  assert.equal(cancelledReadback.operation.effect, 'not_dispatched');
  assert.equal(cancelledReadback.operation.completed, false);
  assert.equal(cancelledReadback.operation.unconfirmed, false);

  const rebound = await sdk.bindTarget({
    domain: 'browser',
    app: 'cancel-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  assert.equal(rebound.ok, true);
  assert.notEqual(rebound.bindingId, bound.bindingId);
  assert.equal(rebound.identityHash, bound.identityHash);
  const retried = await sdk.execute(rebound.bindingId, {
    operationId: 'cancel-write-1',
    action: { type: 'set_text', selector: '#note', value: 'retried' },
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.state, 'applied');
  assert.equal(retried.effect, 'applied');
  assert.equal(retried.result.before, 'initial');
  assert.equal(retried.result.after, 'retried');
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'retried');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  const replay = await sdk.execute(rebound.bindingId, {
    operationId: 'cancel-write-1',
    action: { type: 'set_text', selector: '#note', value: 'again' },
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
});

test('SDK-04 close during in-flight action settles as cancelled with zero miswrites', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-close-inflight-');
  const target = driver.addTarget({
    domain: 'browser',
    app: 'close-app',
    title: 'Close',
    fields: { '#note': 'initial' },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'close-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  driver.holdNextAction({ delayMs: 5_000 });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'close-write-1',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await holding;
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  await sdk.close();
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'TASK_CANCELLED');
  assert.equal(res.effect, 'not_dispatched');
  assert.equal(res.state, 'cancelled');
  assert.equal(res.completed, false);
  assert.equal(res.unconfirmed, false);
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'initial');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  assert.equal(driver.events().filter(event => event.type === 'write_applied' && event.operationId === 'close-write-1').length, 0);
  assert.equal(sdk.getBinding(bound.bindingId).binding.state, 'stopped');
  const ops = sdk.listOperations({ bindingId: bound.bindingId });
  assert.equal(ops.operations.length, 1);
  assert.equal(ops.operations[0].state, 'cancelled');
  assert.equal(ops.operations[0].effect, 'not_dispatched');
  assert.ok(sdk.events({ operationId: 'close-write-1' }).some(event => event.type === 'operation_cancelled'));
  assert.equal(sdk.events({ operationId: 'close-write-1' }).filter(event => event.type === 'operation_completed' && event.effect === 'applied').length, 0);
});

test('SDK-04 retry after target loss stays deterministic: REBIND_REQUIRED, OPERATION_BINDING_MISMATCH, then new operation', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-loss-retry-');
  const original = driver.addTarget({
    domain: 'browser',
    app: 'loss-app',
    title: 'Loss',
    fields: { '#note': 'OLD' },
  });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'loss-app',
    targetId: original.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  driver.closeTarget(original.targetId);
  const replacement = driver.addTarget({
    domain: 'browser',
    app: 'loss-app',
    title: 'Loss',
    fields: { '#note': 'NEW' },
  });
  const lost = await sdk.execute(bound.bindingId, {
    operationId: 'loss-write-1',
    action: { type: 'set_text', selector: '#note', value: 'WRONG' },
  });
  assert.equal(lost.ok, false);
  assert.equal(lost.error.code, 'TARGET_UNAVAILABLE');
  assert.equal(lost.effect, 'not_dispatched');
  assert.equal(lost.requiresRebind, true);
  assert.equal(sdk.getBinding(bound.bindingId).binding.state, 'rebind_required');
  const refused = await sdk.execute(bound.bindingId, {
    operationId: 'loss-write-1',
    action: { type: 'set_text', selector: '#note', value: 'WRONG' },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'REBIND_REQUIRED');
  assert.equal(refused.requiresRebind, true);
  assert.equal(refused.effect, 'not_dispatched');
  assert.ok(sdk.events({ operationId: 'loss-write-1' }).some(event => event.type === 'operation_refused' && event.code === 'REBIND_REQUIRED'));
  const originalReadback = await sdk.readResult('loss-write-1');
  assert.equal(originalReadback.ok, true);
  assert.equal(originalReadback.operation.state, 'failed');
  assert.equal(originalReadback.operation.error.code, 'TARGET_UNAVAILABLE');
  assert.equal(originalReadback.operation.effect, 'not_dispatched');

  const rebound = await sdk.bindTarget({
    domain: 'browser',
    app: 'loss-app',
    targetId: replacement.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  assert.equal(rebound.ok, true);
  assert.notEqual(rebound.identityHash, bound.identityHash);
  const mismatch = await sdk.execute(rebound.bindingId, {
    operationId: 'loss-write-1',
    action: { type: 'set_text', selector: '#note', value: 'WRONG' },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'OPERATION_BINDING_MISMATCH');
  assert.equal(mismatch.effect, 'not_dispatched');
  assert.equal(mismatch.ledger.target, original.targetId);
  assert.ok(sdk.events({ operationId: 'loss-write-1' }).some(event => event.type === 'operation_refused' && event.code === 'OPERATION_BINDING_MISMATCH'));
  assert.equal(driver.getTargetState(replacement.targetId).writeCount, 0);
  assert.equal(driver.getTargetState(replacement.targetId).fields['#note'], 'NEW');
  assert.equal(driver.getTargetState(original.targetId).writeCount, 0);

  const fresh = await sdk.execute(rebound.bindingId, {
    operationId: 'loss-write-2',
    action: { type: 'set_text', selector: '#note', value: 'RIGHT' },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.result.before, 'NEW');
  assert.equal(fresh.result.after, 'RIGHT');
  assert.equal(driver.getTargetState(replacement.targetId).writeCount, 1);
  assert.equal(driver.getTargetState(replacement.targetId).fields['#note'], 'RIGHT');
});

test('SDK-05 compatibility: frozen v1 contract, legacy caller and AD samples stay compatible with current SDK', async t => {
  const compat = await import('../sdk/compat/compat.mjs');
  const contractV1 = JSON.parse(readFileSync(new URL('../sdk/compat/contract-v1.json', import.meta.url), 'utf8'));
  const docsSource = readFileSync(new URL('../docs/sdk.md', import.meta.url), 'utf8');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-compat-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  assert.equal(compat.SDK_CONTRACT_VERSION, '1.1.0');
  assert.equal(contractV1.contractVersion, '1.0.0');
  assert.deepEqual(compat.checkCallerCompatibility('1.0.0'), {
    ok: true,
    compatible: true,
    callerContractVersion: '1.0.0',
    sdkContractVersion: '1.1.0',
    reason: 'compatible',
  });
  assert.equal(compat.checkCallerCompatibility('1.0.0', '1.4.0').compatible, true);
  assert.equal(compat.checkCallerCompatibility('1.0.0', '2.0.0').compatible, false);
  assert.equal(compat.checkCallerCompatibility('1.0.0', '2.0.0').reason, 'major_mismatch');
  assert.equal(compat.checkCallerCompatibility('2.0.0').compatible, false);
  assert.equal(compat.checkCallerCompatibility('1.2.0', '1.1.0').reason, 'caller_requires_newer_minor');
  assert.equal(compat.checkCallerCompatibility('not-a-version').ok, false);
  assert.equal(compat.checkCallerCompatibility('not-a-version').reason, 'invalid_contract_version');

  const legacyModule = await import('../sdk/compat/legacy-caller-v1.mjs');
  const adModule = await import('../sdk/compat/ad-adapter-sample-v1.mjs');
  const legacy = await legacyModule.runLegacyCaller({ dataDir: join(dir, 'legacy') });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.sample, 'legacy-caller-v1');
  assert.equal(legacy.writeCount, 1);
  assert.equal(legacy.checks.replay, 'OPERATION_ALREADY_APPLIED');
  assert.equal(legacy.checks.scopeDenied, 'SCOPE_DENIED');
  assert.equal(legacy.checks.stop, 'stopped');
  assert.equal(legacy.checks.afterStop, 'BINDING_STOPPED');
  const ad = await adModule.runAdAdapterSample({ dataDir: join(dir, 'ad') });
  assert.equal(ad.ok, true);
  assert.equal(ad.sample, 'ad-adapter-sample-v1');
  assert.equal(ad.writeCount, 1);
  assert.equal(ad.checks.frame, 'frame-000');
  assert.equal(ad.checks.afterStop, 'BINDING_STOPPED');

  const runtime = await buildRuntimeSurface(join(dir, 'surface'), contractV1);
  assert.equal(runtime.capsContractVersion, compat.SDK_CONTRACT_VERSION);
  assert.equal(runtime.sdkContractVersion, compat.SDK_CONTRACT_VERSION);
  assert.match(runtime.sdkVersion, new RegExp(contractV1.package.sdkVersionPattern));
  assert.equal(runtime.entry.SDK_CONTRACT_VERSION, compat.SDK_CONTRACT_VERSION);
  assert.equal(typeof runtime.entry.checkCallerCompatibility, 'function');
  assert.equal(runtime.entry.checkCallerCompatibility('1.0.0').compatible, true);
  for (const code of [
    'INVALID_DOMAIN',
    'SCOPE_DENIED',
    'OPERATION_ALREADY_APPLIED',
    'OPERATION_BINDING_MISMATCH',
    'RECONCILIATION_REQUIRED',
    'TARGET_UNAVAILABLE',
    'REBIND_REQUIRED',
    'TASK_CANCELLED',
    'EFFECT_UNKNOWN',
    'BINDING_STOPPED',
    'OPERATION_NOT_FOUND',
  ]) {
    assert.ok(runtime.observedErrorCodes.includes(code), `runtime calibration must observe error code ${code}`);
  }
  assert.deepEqual(runtime.observedEventTypes, [...contractV1.surface.eventTypes].sort());
  const surfaceCheck = compat.checkContractSurface(contractV1, runtime.surface);
  assert.deepEqual(surfaceCheck.issues, []);
  assert.equal(surfaceCheck.ok, true);
  const malformed = compat.checkContractSurface({ surface: {} }, runtime.surface);
  assert.equal(malformed.ok, false);
  assert.ok(malformed.issues.includes('contract.schemaVersion'));
  assert.ok(malformed.issues.includes('contract.contractVersion'));
  assert.ok(malformed.issues.includes('contract.package'));
  assert.ok(malformed.issues.includes('contract.surface.sdkMethods'));
  const missingGroups = compat.checkContractSurface({
    schemaVersion: 1,
    contractVersion: '1.0.0',
    package: contractV1.package,
    surface: { sdkMethods: contractV1.surface.sdkMethods },
  }, runtime.surface);
  assert.equal(missingGroups.ok, false);
  assert.ok(missingGroups.issues.includes('contract.surface.errorCodes'));
  assert.ok(missingGroups.issues.includes('contract.surface.eventTypes'));
  const partialAllowed = compat.checkContractSurface({
    ...contractV1,
    declaredIncompatible: true,
    surface: { sdkMethods: ['execute'] },
  }, runtime.surface);
  assert.equal(partialAllowed.ok, true);
  assert.deepEqual(partialAllowed.issues, []);
  for (const code of contractV1.surface.errorCodes) {
    assert.ok(docsSource.includes(code), `docs/sdk.md must document error code ${code}`);
  }
  for (const type of contractV1.surface.eventTypes) {
    assert.ok(docsSource.includes(type), `docs/sdk.md must document event type ${type}`);
  }
});

test('SDK-05 compatibility: declared incompatible v2 contract is rejected before upgrade', async t => {
  const compat = await import('../sdk/compat/compat.mjs');
  const contractV1 = JSON.parse(readFileSync(new URL('../sdk/compat/contract-v1.json', import.meta.url), 'utf8'));
  const contractV2 = JSON.parse(readFileSync(new URL('../sdk/compat/contract-v2-breaking.json', import.meta.url), 'utf8'));
  assert.equal(contractV2.declaredIncompatible, true);
  assert.equal(contractV2.contractVersion, '2.0.0');
  const versionCheck = compat.checkCallerCompatibility(contractV2.contractVersion);
  assert.equal(versionCheck.ok, true);
  assert.equal(versionCheck.compatible, false);
  assert.equal(versionCheck.reason, 'major_mismatch');
  const entry = await import('agent-automation-platform/sdk');
  assert.equal(entry.checkCallerCompatibility(contractV2.contractVersion).compatible, false);

  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-compat-v2-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const runtime = await buildRuntimeSurface(dir, contractV1);
  assert.equal(contractV2.surfaceCompleteness, 'partial-breaking-deltas-only');
  const surfaceCheck = compat.checkContractSurface(contractV2, runtime.surface);
  assert.equal(surfaceCheck.ok, false);
  assert.ok(surfaceCheck.issues.includes('entryExports.createAapSdkV2'));
  assert.ok(surfaceCheck.issues.includes('sdkMethods.executeAction'));
  assert.ok(surfaceCheck.issues.includes('capabilityFields.budget'));
  assert.ok(surfaceCheck.issues.includes('errorCodes.OP_DUPLICATE'));
  assert.ok(!surfaceCheck.issues.includes('contract.surface.bindingFields'));
  assert.ok(!surfaceCheck.issues.includes('contract.surface.eventTypes'));
  const undeclaredCheck = compat.checkContractSurface({ ...contractV2, declaredIncompatible: false }, runtime.surface);
  assert.equal(undeclaredCheck.ok, false);
  assert.ok(undeclaredCheck.issues.includes('contract.surface.bindingFields'));
  assert.ok(undeclaredCheck.issues.includes('contract.surface.eventTypes'));
  assert.equal(compat.checkContractSurface(contractV1, runtime.surface).ok, true);
});

test('SDK-03 single write path: fingerprint, approval scope, executor and trace fields bind one executor/target/operation', async t => {
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-write-path-');
  const position = { x: 10, y: 10, width: 300, height: 200 };
  const left = driver.addTarget({ domain: 'browser', app: 'path-app', title: 'Same', position, fields: { '#note': 'L' } });
  const right = driver.addTarget({ domain: 'browser', app: 'path-app', title: 'Same', position, fields: { '#note': 'R' } });
  const boundLeft = await sdk.bindTarget({ domain: 'browser', app: 'path-app', targetId: left.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const boundRight = await sdk.bindTarget({ domain: 'browser', app: 'path-app', targetId: right.targetId, readScope: ['#note'], writeScope: ['#note'] });

  const writeLeft = await sdk.execute(boundLeft.bindingId, {
    operationId: 'path-write-left',
    action: { type: 'set_text', selector: '#note', value: 'X' },
  });
  assert.equal(writeLeft.ok, true);
  assert.match(writeLeft.actionFingerprint, /^fp_[a-f0-9]{32}$/);
  assert.match(writeLeft.intentKey, /^[a-f0-9]{32}$/);
  assert.match(writeLeft.executorId, /^sdk_[0-9a-f-]{36}$/);
  assert.equal(writeLeft.approvalScope.bindingId, boundLeft.bindingId);
  assert.equal(writeLeft.approvalScope.targetId, left.targetId);
  assert.equal(writeLeft.approvalScope.instanceToken, left.instanceToken);
  assert.deepEqual(writeLeft.approvalScope.writeScope, ['#note']);
  assert.equal(driver.getTargetState(left.targetId).fields['#note'], 'X');
  assert.equal(driver.getTargetState(right.targetId).fields['#note'], 'R');
  assert.equal(driver.getTargetState(right.targetId).writeCount, 0);

  // Same action on the same-name twin produces a different fingerprint (target + instance bound).
  const writeRight = await sdk.execute(boundRight.bindingId, {
    operationId: 'path-write-right',
    action: { type: 'set_text', selector: '#note', value: 'X' },
  });
  assert.equal(writeRight.ok, true);
  assert.notEqual(writeRight.actionFingerprint, writeLeft.actionFingerprint);
  assert.notEqual(writeRight.intentKey, writeLeft.intentKey);
  assert.equal(driver.getTargetState(right.targetId).fields['#note'], 'X');
  assert.equal(driver.getTargetState(left.targetId).writeCount, 1);
  assert.equal(driver.getTargetState(right.targetId).writeCount, 1);

  // Recreated same-name target gets a new instance token and fingerprint.
  driver.closeTarget(left.targetId);
  const recreated = driver.addTarget({ domain: 'browser', app: 'path-app', title: 'Same', position, fields: { '#note': 'L2' } });
  const boundRecreated = await sdk.bindTarget({ domain: 'browser', app: 'path-app', targetId: recreated.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const writeRecreated = await sdk.execute(boundRecreated.bindingId, {
    operationId: 'path-write-recreated',
    action: { type: 'set_text', selector: '#note', value: 'X' },
  });
  assert.equal(writeRecreated.ok, true);
  assert.notEqual(writeRecreated.actionFingerprint, writeLeft.actionFingerprint);
  assert.equal(writeRecreated.approvalScope.instanceToken, recreated.instanceToken);
  assert.equal(driver.getTargetState(recreated.targetId).fields['#note'], 'X');

  // Trace and event carry the same binding/operation/fingerprint/executor fields.
  const events = sdk.events({ operationId: 'path-write-left' });
  const dispatched = events.find(event => event.type === 'operation_dispatched');
  assert.equal(dispatched.actionFingerprint, writeLeft.actionFingerprint);
  assert.equal(dispatched.intentKey, writeLeft.intentKey);
  assert.equal(dispatched.approvalScope.targetId, left.targetId);
  const traceFile = join(dir, 'traces', 'hub', `${writeLeft.traceId}.jsonl`);
  const traceLines = readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const requested = traceLines.find(entry => entry.event === 'sdk_operation_requested');
  assert.equal(requested.executorId, writeLeft.executorId);
  assert.equal(requested.actionFingerprint, writeLeft.actionFingerprint);
  assert.equal(requested.targetInstanceToken, left.instanceToken);
  const traceDispatched = traceLines.find(entry => entry.event === 'operation_dispatched');
  assert.equal(traceDispatched.actionFingerprint, writeLeft.actionFingerprint);
  assert.equal(traceDispatched.executorId, writeLeft.executorId);
  assert.equal(traceDispatched.approvalScope.bindingId, boundLeft.bindingId);

  // Readback exposes the same identity fields.
  const readback = await sdk.readResult('path-write-left');
  assert.equal(readback.operation.actionFingerprint, writeLeft.actionFingerprint);
  assert.equal(readback.operation.intentKey, writeLeft.intentKey);
  assert.equal(readback.operation.executorId, writeLeft.executorId);
  assert.equal(readback.operation.approvalScope.targetId, left.targetId);
});

test('SDK-03 invalid or conflicting execute inputs are rejected without dispatch (top-level and nested)', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-invalid-input-');
  const target = driver.addTarget({ domain: 'browser', app: 'invalid-app', title: 'Invalid', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'invalid-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const before = driver.events().length;

  const topExtra = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-top-extra',
    action: { type: 'set_text', selector: '#note', value: 'X' },
    retry: true,
  });
  assert.equal(topExtra.ok, false);
  assert.equal(topExtra.error.code, 'INVALID_ARGS');
  assert.equal(topExtra.effect, 'not_dispatched');
  assert.ok(topExtra.error.message.includes('retry'));

  const nestedExtra = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-nested-extra',
    action: { type: 'set_text', selector: '#note', value: 'X', force: true },
  });
  assert.equal(nestedExtra.ok, false);
  assert.equal(nestedExtra.error.code, 'INVALID_ACTION');

  const clickWithValue = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-click-value',
    action: { type: 'click', selector: '#note', value: 'X' },
  });
  assert.equal(clickWithValue.ok, false);
  assert.equal(clickWithValue.error.code, 'INVALID_ACTION');

  const numericSelector = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-numeric-selector',
    action: { type: 'click', selector: 42 },
  });
  assert.equal(numericSelector.ok, false);
  assert.equal(numericSelector.error.code, 'INVALID_ACTION');

  const arrayAction = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-array-action',
    action: [{ type: 'click', selector: '#note' }],
  });
  assert.equal(arrayAction.ok, false);
  assert.equal(arrayAction.error.code, 'INVALID_ACTION');

  const badTimeout = await sdk.execute(bound.bindingId, {
    operationId: 'invalid-timeout',
    action: { type: 'read_text', selector: '#note' },
    waitTimeoutMs: 'soon',
  });
  assert.equal(badTimeout.ok, false);
  assert.equal(badTimeout.error.code, 'INVALID_ARGS');

  const nonObjectRequest = await sdk.execute(bound.bindingId, 'not-an-object');
  assert.equal(nonObjectRequest.ok, false);
  assert.equal(nonObjectRequest.error.code, 'INVALID_ARGS');

  assert.equal(driver.events().length, before);
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'init');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
  assert.equal((await sdk.readResult('invalid-top-extra')).error.code, 'OPERATION_NOT_FOUND');
});

test('SDK-04 cancel after write with lost receipt enters read-only reconciliation: new operationId, fresh binding and second SDK entry are all blocked', async t => {
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-cancel-after-write-');
  const target = driver.addTarget({ domain: 'browser', app: 'after-write', title: 'AfterWrite', fields: { '#note': 'initial' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'after-write', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  driver.holdNextAction({ delayMs: 5_000, when: 'after_write' });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'after-write-1',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  await holding;
  // Write already landed before cancel; receipt is withheld.
  assert.equal(driver.getTargetState(target.targetId).fields['#note'], 'applied-then-lost');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  const cancelled = await sdk.cancel({ operationId: 'after-write-1' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.stopped, true);
  assert.equal(cancelled.writesAfterCancel, 0);
  const lost = await pending;
  assert.equal(lost.ok, false);
  assert.equal(lost.state, 'unknown');
  assert.equal(lost.effect, 'unknown');
  assert.equal(lost.unconfirmed, true);
  assert.equal(lost.error.code, 'EFFECT_UNKNOWN');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.ok(sdk.events({ operationId: 'after-write-1' }).some(event => event.type === 'operation_failed' && event.effect === 'unknown'));

  // Same operationId replay on a fresh binding is still refused by the ledger.
  const rebound = await sdk.bindTarget({ domain: 'browser', app: 'after-write', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const sameOpReplay = await sdk.execute(rebound.bindingId, {
    operationId: 'after-write-1',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  assert.equal(sameOpReplay.ok, false);
  assert.equal(sameOpReplay.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(sameOpReplay.effect, 'not_dispatched');
  assert.equal(sameOpReplay.unconfirmed, true);

  // New operationId for the same unresolved write intent is blocked too.
  const newOpSameIntent = await sdk.execute(rebound.bindingId, {
    operationId: 'after-write-2',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  assert.equal(newOpSameIntent.ok, false);
  assert.equal(newOpSameIntent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(newOpSameIntent.effect, 'not_dispatched');
  assert.equal(newOpSameIntent.unconfirmed, true);
  assert.equal(newOpSameIntent.writeLock.status, 'unresolved');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  // Another SDK entry point sharing the data dir is blocked as well.
  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => { await sdk2.close().catch(() => {}); });
  const bound2 = await sdk2.bindTarget({ domain: 'browser', app: 'after-write', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const crossEntry = await sdk2.execute(bound2.bindingId, {
    operationId: 'after-write-3',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  assert.equal(crossEntry.ok, false);
  assert.equal(crossEntry.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);

  // Readback confirms the write applied: no resend, even under a new operationId or new binding.
  const readback = await sdk2.execute(bound2.bindingId, {
    operationId: 'after-write-read',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.ok, true);
  assert.equal(readback.result.value, 'applied-then-lost');
  assert.equal(readback.reconciled.length, 1);
  assert.equal(readback.reconciled[0].operationId, 'after-write-1');
  assert.equal(readback.reconciled[0].decision, 'applied');
  const resendNewOp = await sdk2.execute(bound2.bindingId, {
    operationId: 'after-write-4',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  assert.equal(resendNewOp.ok, false);
  assert.equal(resendNewOp.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(resendNewOp.state, 'applied');
  assert.equal(resendNewOp.unconfirmed, false);
  const resendOldBinding = await sdk.execute(rebound.bindingId, {
    operationId: 'after-write-5',
    action: { type: 'set_text', selector: '#note', value: 'applied-then-lost' },
  });
  assert.equal(resendOldBinding.ok, false);
  assert.equal(resendOldBinding.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  assert.equal(driver.events().filter(event => event.type === 'write_applied' && event.operationId === 'after-write-1').length, 1);

  const status = await sdk2.readResult('after-write-1');
  assert.equal(status.operation.state, 'unknown');
  assert.equal(status.operation.unconfirmed, true);
  assert.equal(status.operation.reconciliation.status, 'reconciled_applied');
  assert.equal(status.operation.reconciliation.requiresReadback, false);

  // A genuinely different write intent on the same target still works after reconciliation.
  const otherWrite = await sdk2.execute(bound2.bindingId, {
    operationId: 'after-write-6',
    action: { type: 'set_text', selector: '#note', value: 'next' },
  });
  assert.equal(otherWrite.ok, true);
  assert.equal(otherWrite.result.before, 'applied-then-lost');
  assert.equal(otherWrite.result.after, 'next');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 2);
});

test('SDK-04 unknown write confirmed not applied by readback requires re-authorization on a fresh binding', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-not-applied-'));
  const base = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const driver = {
    name: 'unknown-without-write',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    holdNextAction: args => base.holdNextAction(args),
    waitForEvent: (type, opts) => base.waitForEvent(type, opts),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost before the write was applied.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'not-applied', title: 'NotApplied', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'not-applied', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const unknown = await sdk.execute(bound.bindingId, {
    operationId: 'not-applied-1',
    action: { type: 'set_text', selector: '#note', value: 'target-value' },
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.effect, 'unknown');
  assert.equal(unknown.unconfirmed, true);
  assert.equal(base.getTargetState(target.targetId).fields['#note'], 'original');
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);

  // Still unresolved: a new operationId for the same intent is blocked before any readback.
  const beforeRead = await sdk.execute(bound.bindingId, {
    operationId: 'not-applied-2',
    action: { type: 'set_text', selector: '#note', value: 'target-value' },
  });
  assert.equal(beforeRead.ok, false);
  assert.equal(beforeRead.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);

  // Readback confirms the write never landed: lock moves to needs_reauthorization, not applied.
  const readback = await sdk.execute(bound.bindingId, {
    operationId: 'not-applied-read',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.ok, true);
  assert.equal(readback.result.value, 'original');
  assert.equal(readback.reconciled.length, 1);
  assert.equal(readback.reconciled[0].decision, 'not_dispatched');
  assert.equal(readback.reconciled[0].status, 'needs_reauthorization');
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);

  // Old binding cannot reuse the intent; it must re-authorize via a fresh binding.
  const blockedOld = await sdk.execute(bound.bindingId, {
    operationId: 'not-applied-3',
    action: { type: 'set_text', selector: '#note', value: 'target-value' },
  });
  assert.equal(blockedOld.ok, false);
  assert.equal(blockedOld.error.code, 'REAUTHORIZATION_REQUIRED');
  assert.equal(blockedOld.error.requiresReauthorization, true);
  assert.equal(blockedOld.effect, 'not_dispatched');
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);

  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'not-applied', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const reauthorized = await sdk.execute(fresh.bindingId, {
    operationId: 'not-applied-4',
    action: { type: 'set_text', selector: '#note', value: 'target-value' },
  });
  assert.equal(reauthorized.ok, true);
  assert.equal(reauthorized.state, 'applied');
  assert.equal(reauthorized.approvalScope.reauthorizedFrom, bound.bindingId);
  assert.equal(base.getTargetState(target.targetId).fields['#note'], 'target-value');
  assert.equal(base.getTargetState(target.targetId).writeCount, 1);
  const staleReadback = await sdk.readResult('not-applied-1');
  assert.equal(staleReadback.operation.state, 'unknown');
  assert.equal(staleReadback.operation.unconfirmed, true);
});

// ---------------------------------------------------------------------------
// R2 硬回归：D1 并发双入口写意图锁复核、D2 锁文件严格 fail-closed、
// D3 needs_reauthorization 租约内原子消费与 operationId 绑定、D4 EFFECT_UNKNOWN
// 优先于取消降级、D5 原型链动作类型防护、P3-c/e/h 同步收口。
// ---------------------------------------------------------------------------

test('SDK-03 R2-D1: second SDK entry that passed its early lock check waits on the target lease and is blocked after the first write lost its receipt', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r2-d1-'));
  const base = createSyntheticFixtureDriver();
  let inspectCalls = 0;
  let releaseSecondCheck = null;
  let secondCheckHit = null;
  let firstEntered = null;
  const secondCheckSeen = new Promise(resolve => { secondCheckHit = resolve; });
  const firstInside = new Promise(resolve => { firstEntered = resolve; });
  const driver = {
    name: 'd1-race-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    events: () => base.events(),
    inspectTarget: async args => {
      inspectCalls += 1;
      // Call 1-2: bindTarget; call 3: second execute's pre-lease check; call 4-5: first execute.
      if (inspectCalls === 3) {
        secondCheckHit();
        await new Promise(resolve => { releaseSecondCheck = resolve; });
      }
      return base.inspectTarget(args);
    },
    performAction: async args => {
      if (args.operationId === 'd1-first-1') {
        await base.performAction(args);
        firstEntered();
        // Hold the target lease with the armed unresolved lock while the
        // second entry waits for it, then lose the receipt.
        await new Promise(resolve => setTimeout(resolve, 250));
        return {
          ok: false,
          effect: 'unknown',
          error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost after the write was applied.' },
        };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await sdk2.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'd1-app', title: 'D1', fields: { '#note': 'init' } });
  const bound1 = await sdk.bindTarget({ domain: 'browser', app: 'd1-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const bound2 = await sdk2.bindTarget({ domain: 'browser', app: 'd1-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });

  // Second entry starts first, passes its early lock check while no lock exists,
  // then pauses before lease acquisition. First entry writes, arms the lock
  // inside the lease and keeps the lease while losing its receipt; the second
  // entry then waits on the lease and must be blocked by the in-lease re-check.
  const second = sdk2.execute(bound2.bindingId, {
    operationId: 'd1-second-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
    waitTimeoutMs: 5_000,
  });
  await secondCheckSeen;
  const first = sdk.execute(bound1.bindingId, {
    operationId: 'd1-first-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
    waitTimeoutMs: 5_000,
  });
  await firstInside;
  releaseSecondCheck();
  const firstRes = await first;
  assert.equal(firstRes.ok, false);
  assert.equal(firstRes.state, 'unknown');
  assert.equal(firstRes.effect, 'unknown');
  assert.equal(firstRes.unconfirmed, true);
  assert.equal(firstRes.error.code, 'EFFECT_UNKNOWN');
  const secondRes = await second;
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.effect, 'not_dispatched');
  assert.equal(secondRes.unconfirmed, true);
  assert.equal(secondRes.error.code, 'RECONCILIATION_REQUIRED');
  const targetWrites = base.events().filter(event => event.type === 'write_applied');
  assert.equal(targetWrites.length, 1, 'only the first write may reach the target');
  assert.equal(base.getTargetState(target.targetId).writeCount, 1);
  assert.equal(base.getTargetState(target.targetId).fields['#note'], 'v1');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir).catch(() => [])).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1);
  const lockDoc = JSON.parse(readFileSync(join(locksDir, lockFiles[0]), 'utf8'));
  assert.equal(lockDoc.status, 'unresolved');
  assert.equal(lockDoc.operationId, 'd1-first-1');
});

test('SDK-03 R2-D2: write lock files fail closed on corrupt JSON, tampered intentKey or invalid status and are never overwritten or silently ignored', async t => {
  const fs = await import('node:fs/promises');
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-r2-d2-');
  const target = driver.addTarget({ domain: 'browser', app: 'd2-app', title: 'D2', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'd2-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  // Obtain this intent's real key from a legitimate write on a twin target with an identical identity.
  const twin = driver.addTarget({ domain: 'browser', app: 'd2-app', title: 'D2', fields: { '#note': 'init' } });
  const boundTwin = await sdk.bindTarget({ domain: 'browser', app: 'd2-app', targetId: twin.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const seed = await sdk.execute(boundTwin.bindingId, {
    operationId: 'd2-seed-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(seed.ok, true);
  // Intent key includes targetId + instanceToken so derive it for the main target by hashing as the SDK does.
  const { createHash } = await import('node:crypto');
  const identityHash = bound.identityHash;
  const actionFingerprint = `fp_${createHash('sha256').update(JSON.stringify({
    domain: 'browser',
    targetId: target.targetId,
    instanceToken: target.instanceToken,
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  }), 'utf8').digest('hex').slice(0, 32)}`;
  const intentKey = createHash('sha256').update(JSON.stringify({ identityHash, actionFingerprint }), 'utf8').digest('hex').slice(0, 32);
  const locksDir = join(dir, 'sdk', 'write-locks');
  await fs.mkdir(locksDir, { recursive: true });
  const lockPath = join(locksDir, `${intentKey}.json`);

  const expectFailClosed = async (rawContent, label) => {
    await fs.writeFile(lockPath, rawContent, 'utf8');
    const res = await sdk.execute(bound.bindingId, {
      operationId: `d2-${label}-1`,
      action: { type: 'set_text', selector: '#note', value: 'v1' },
    });
    assert.equal(res.ok, false, `corrupt lock ${label} must not dispatch`);
    assert.equal(res.effect, 'not_dispatched');
    assert.equal(res.unconfirmed, true);
    assert.equal(res.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(await fs.readFile(lockPath, 'utf8'), rawContent, `corrupt lock ${label} must not be overwritten`);
    assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
    const readback = await sdk.readResult(seed.operationId);
    assert.equal(readback.ok, true);
    // listWriteLocks visibility: corrupt/invalid lock files must not be silently dropped.
    assert.ok(Array.isArray(readback.operation.invalidWriteLocks), 'readResult must expose invalid write-lock entries');
    assert.ok(readback.operation.invalidWriteLocks.some(entry => entry.intentKey === intentKey), `corrupt lock ${label} must be surfaced`);
  };

  await expectFailClosed('{not-json', 'broken-json');
  const validBase = {
    intentKey,
    status: 'unresolved',
    operationId: 'd2-tampered',
    bindingId: bound.bindingId,
    identityHash,
    targetId: target.targetId,
    instanceToken: target.instanceToken,
    domain: 'browser',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
    actionFingerprint,
    approvalScope: { bindingId: bound.bindingId, identityHash, domain: 'browser', app: 'd2-app', targetId: target.targetId, instanceToken: target.instanceToken, writeScope: ['#note'], readScope: ['#note'] },
    selector: '#note',
    beforeKnown: true,
    beforeValue: 'init',
    expectedAfter: 'v1',
    executorId: 'sdk_external',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await expectFailClosed(JSON.stringify({ ...validBase, intentKey: 'f'.repeat(32) }), 'tampered-intent-key');
  await expectFailClosed(JSON.stringify({ ...validBase, status: 'forged_ok' }), 'invalid-status');
  await expectFailClosed(JSON.stringify({ ...validBase, actionFingerprint: 'not-a-fingerprint' }), 'bad-fingerprint');
  // Valid unresolved lock from another executor blocks and is preserved as-is.
  const validRaw = JSON.stringify(validBase);
  await fs.writeFile(lockPath, validRaw, 'utf8');
  const blocked = await sdk.execute(bound.bindingId, {
    operationId: 'd2-valid-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked.unconfirmed, true);
  assert.equal(await fs.readFile(lockPath, 'utf8'), validRaw);
  await fs.rm(lockPath, { force: true });
  const afterCleanup = await sdk.execute(bound.bindingId, {
    operationId: 'd2-clean-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(afterCleanup.ok, true);
  assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
});

test('SDK-03 R2-D3: reauthorization is consumed inside the lease only after reservation, bound to one operationId, and a second concurrent op with the same binding is blocked', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r2-d3-'));
  const base = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const driver = {
    name: 'unknown-without-write-d3',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    holdNextAction: args => base.holdNextAction(args),
    waitForEvent: (type, opts) => base.waitForEvent(type, opts),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost before the write was applied.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await sdk2.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'd3-app', title: 'D3', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const unknown = await sdk.execute(bound.bindingId, {
    operationId: 'd3-first-1',
    action: { type: 'set_text', selector: '#note', value: 'target-value' },
  });
  assert.equal(unknown.effect, 'unknown');
  const readback = await sdk.execute(bound.bindingId, {
    operationId: 'd3-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.ok, true);
  assert.equal(readback.reconciled[0].status, 'needs_reauthorization');

  // The fresh binding is created before any execute; the lock must NOT flip to reauthorized until a write is actually reserved inside the lease.
  // P1-1/P2-6: zero artificial delay, true Promise.all concurrency across two
  // distinct fresh bindings on two SDK instances sharing one dataDir.
  const freshA = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const freshB = await sdk2.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const [resA, resB] = await Promise.all([
    sdk.execute(freshA.bindingId, {
      operationId: 'd3-reauth-A',
      action: { type: 'set_text', selector: '#note', value: 'target-value' },
      waitTimeoutMs: 5_000,
    }),
    sdk2.execute(freshB.bindingId, {
      operationId: 'd3-reauth-B',
      action: { type: 'set_text', selector: '#note', value: 'target-value' },
      waitTimeoutMs: 5_000,
    }),
  ]);
  const winners = [resA, resB].filter(r => r.ok);
  const losers = [resA, resB].filter(r => !r.ok);
  assert.equal(winners.length, 1, 'exactly one dual-binding reauthorized write may apply');
  assert.equal(winners[0].state, 'applied');
  assert.equal(losers.length, 1);
  assert.equal(losers[0].effect, 'not_dispatched');
  assert.equal(losers[0].error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(base.getTargetState(target.targetId).writeCount, 1);
  const loserLedger = await sdk2.readResult(losers[0].operationId);
  assert.equal(loserLedger.operation.state, 'rejected');
  assert.equal(loserLedger.operation.effect, 'not_dispatched');
  assert.equal(loserLedger.operation.ledger.state, 'rejected');
  assert.equal(loserLedger.operation.ledger.effect, 'not_dispatched');

  // Same new binding, two concurrent operationIds: only one may apply.
  dropNextAsUnknown = true;
  const freshC = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const stage1 = await sdk.execute(freshC.bindingId, {
    operationId: 'd3-second-unknown-1',
    action: { type: 'set_text', selector: '#note', value: 'second-value' },
  });
  assert.equal(stage1.effect, 'unknown');
  const stageRead = await sdk.execute(freshC.bindingId, {
    operationId: 'd3-second-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(stageRead.reconciled[0].status, 'needs_reauthorization');
  const freshD = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const boundD2 = await sdk2.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const [sameA, sameB] = await Promise.all([
    sdk.execute(freshD.bindingId, {
      operationId: 'd3-samebinding-A',
      action: { type: 'set_text', selector: '#note', value: 'second-value' },
      waitTimeoutMs: 5_000,
    }),
    sdk2.execute(boundD2.bindingId, {
      operationId: 'd3-samebinding-B',
      action: { type: 'set_text', selector: '#note', value: 'second-value' },
      waitTimeoutMs: 5_000,
    }),
  ]);
  assert.equal([sameA, sameB].filter(r => r.ok).length, 1);
  assert.equal([sameA, sameB].filter(r => !r.ok).length, 1);
  const sameLoser = [sameA, sameB].find(r => !r.ok);
  assert.equal(sameLoser.effect, 'not_dispatched');
  assert.equal(base.getTargetState(target.targetId).writeCount, 2);

  // Same binding, two concurrent opIds via two SDK instances with the SAME binding: use sdk2 boundD2 twice? Binding is per-SDK so re-run with a fresh intent.
  dropNextAsUnknown = true;
  const stage2 = await sdk.execute(freshD.bindingId, {
    operationId: 'd3-third-unknown-1',
    action: { type: 'set_text', selector: '#note', value: 'third-value' },
  });
  assert.equal(stage2.effect, 'unknown');
  const stage2Read = await sdk.execute(freshD.bindingId, {
    operationId: 'd3-third-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(stage2Read.reconciled[0].status, 'needs_reauthorization');
  // P1-1/P2-6: true zero-delay 3-way Promise.all on the SAME fresh binding
  // (three distinct operationIds) — only one write may land.
  const freshE = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const [resPairA, resPairB, resPairC] = await Promise.all([
    sdk.execute(freshE.bindingId, {
      operationId: 'd3-pair-A',
      action: { type: 'set_text', selector: '#note', value: 'third-value' },
      waitTimeoutMs: 5_000,
    }),
    sdk.execute(freshE.bindingId, {
      operationId: 'd3-pair-B',
      action: { type: 'set_text', selector: '#note', value: 'third-value' },
      waitTimeoutMs: 5_000,
    }),
    sdk.execute(freshE.bindingId, {
      operationId: 'd3-pair-C',
      action: { type: 'set_text', selector: '#note', value: 'third-value' },
      waitTimeoutMs: 5_000,
    }),
  ]);
  const triple = [resPairA, resPairB, resPairC];
  assert.equal(triple.filter(r => r.ok).length, 1, 'exactly one of three concurrent ops may apply');
  assert.equal(triple.filter(r => !r.ok).length, 2, 'the other two must be blocked');
  for (const blocked of triple.filter(r => !r.ok)) {
    assert.equal(blocked.effect, 'not_dispatched');
    assert.equal(blocked.error.code, 'OPERATION_ALREADY_APPLIED');
    assert.equal(blocked.error.corruptLock, false);
    assert.equal(blocked.ledger.state, 'rejected');
    assert.equal(blocked.ledger.effect, 'not_dispatched');
    const readbackBlocked = await sdk.readResult(blocked.operationId);
    assert.equal(readbackBlocked.operation.state, 'rejected');
    assert.equal(readbackBlocked.operation.effect, 'not_dispatched');
    assert.equal(readbackBlocked.operation.ledger.state, 'rejected');
    // Replaying a blocked opId must not report a stuck dispatching row.
    const replayBlocked = await sdk.execute(freshE.bindingId, {
      operationId: blocked.operationId,
      action: { type: 'set_text', selector: '#note', value: 'third-value' },
    });
    assert.equal(replayBlocked.ok, false);
    assert.equal(replayBlocked.effect, 'not_dispatched');
    const replayReadback = await sdk.readResult(blocked.operationId);
    assert.equal(replayReadback.operation.state, 'rejected');
    assert.equal(replayReadback.operation.ledger.state, 'rejected');
    assert.equal(replayReadback.operation.ledger.effect, 'not_dispatched');
  }
  assert.equal(base.getTargetState(target.targetId).writeCount, 3);

  // Applied operation does not leak lock state: a later fresh binding b3 can still authorize the intent.
  dropNextAsUnknown = true;
  const stage3 = await sdk.execute(freshE.bindingId, {
    operationId: 'd3-fourth-unknown-1',
    action: { type: 'set_text', selector: '#note', value: 'fourth-value' },
  });
  assert.equal(stage3.effect, 'unknown');
  const stage3Read = await sdk.execute(freshE.bindingId, {
    operationId: 'd3-fourth-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(stage3Read.reconciled[0].status, 'needs_reauthorization');
  const b3 = await sdk.bindTarget({ domain: 'browser', app: 'd3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const applied3 = await sdk.execute(b3.bindingId, {
    operationId: 'd3-fifth-op-1',
    action: { type: 'set_text', selector: '#note', value: 'fourth-value' },
  });
  assert.equal(applied3.ok, true);
  assert.equal(applied3.state, 'applied');
  assert.equal(applied3.approvalScope.reauthorizedFrom, freshE.bindingId);
  assert.equal(base.getTargetState(target.targetId).writeCount, 4);
});

test('SDK-04 R2-D4: custom driver waiting until abort then throwing EFFECT_UNKNOWN keeps unknown state and unresolved disk lock', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r2-d4-'));
  const base = createSyntheticFixtureDriver();
  let release = null;
  const waitForAbort = new Promise(resolve => { release = resolve; });
  const driver = {
    name: 'abort-then-effect-unknown',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    performAction: async args => {
      if (args.action.type === 'set_text' && args.operationId === 'd4-write-1') {
        await new Promise(resolve => {
          args.signal.addEventListener('abort', resolve, { once: true });
          release(resolve);
        });
        throw Object.assign(new Error('Write applied before cancellation but receipt lost.'), { code: 'EFFECT_UNKNOWN', effect: 'unknown' });
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'desktop', app: 'd4-app', title: 'D4', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'desktop', app: 'd4-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const pending = sdk.execute(bound.bindingId, {
    operationId: 'd4-write-1',
    action: { type: 'set_text', selector: '#note', value: 'late' },
  });
  await waitForAbort;
  const cancelled = await sdk.cancel({ operationId: 'd4-write-1' });
  assert.equal(cancelled.ok, true);
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.state, 'unknown');
  assert.equal(res.effect, 'unknown');
  assert.equal(res.unconfirmed, true);
  assert.equal(res.error.code, 'EFFECT_UNKNOWN');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir).catch(() => [])).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1, 'unknown write must keep its unresolved disk lock');
  const lockDoc = JSON.parse(readFileSync(join(locksDir, lockFiles[0]), 'utf8'));
  assert.equal(lockDoc.status, 'unresolved');
  assert.equal(lockDoc.operationId, 'd4-write-1');
  const readback = await sdk.readResult('d4-write-1');
  assert.equal(readback.operation.state, 'unknown');
  assert.equal(readback.operation.unconfirmed, true);
});

test('SDK-03 R2-D5: prototype-chain action types are rejected as INVALID_ACTION without throwing', async t => {
  const { driver, sdk } = await withSdk(t, 'aap-sdk-r2-d5-');
  const target = driver.addTarget({ domain: 'browser', app: 'd5-app', title: 'D5', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'd5-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  for (const type of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    const res = await sdk.execute(bound.bindingId, {
      operationId: `d5-${type}`,
      action: { type, selector: '#note' },
    });
    assert.equal(res.ok, false, `type ${type} must be rejected`);
    assert.equal(res.error.code, 'INVALID_ACTION');
    assert.equal(res.effect, 'not_dispatched');
  }
  const direct = await driver.performAction({
    domain: 'browser',
    targetId: target.targetId,
    action: { type: 'toString', selector: '#note' },
    operationId: 'd5-driver-1',
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.effect, 'not_dispatched');
  assert.equal(direct.error.code, 'INVALID_ACTION');
  assert.equal(driver.getTargetState(target.targetId).writeCount, 0);
});

test('SDK-02 R2-P3h: 3x6 entry capability matrix (SDK/CLI/MCP x observe/batch/goal/annotate/cancel/query) declares only real coverage and honest gaps', async () => {
  const matrixModule = await import('../sdk/index.mjs');
  const matrix = matrixModule.ENTRY_CAPABILITY_MATRIX;
  assert.ok(matrix && typeof matrix === 'object');
  assert.deepEqual(matrix.entries, ['sdk', 'cli', 'mcp']);
  assert.deepEqual(matrix.capabilities, ['observe', 'batch', 'goal', 'annotate', 'cancel', 'query']);
  assert.equal(matrix.cells.length, 18);
  assert.equal(matrix.contractVersion, '1.1.0');
  const seen = new Set();
  for (const cell of matrix.cells) {
    assert.ok(matrix.entries.includes(cell.entry));
    assert.ok(matrix.capabilities.includes(cell.capability));
    assert.ok(['covered', 'partial', 'missing'].includes(cell.status), `cell ${cell.entry}/${cell.capability} status must be honest`);
    assert.ok(typeof cell.evidence === 'string' && cell.evidence.length > 0);
    seen.add(`${cell.entry}/${cell.capability}`);
  }
  assert.equal(seen.size, 18);
  const count = status => matrix.cells.filter(cell => cell.status === status).length;
  assert.equal(count('covered') + count('partial') + count('missing'), 18);
  // No pretending: CLI and MCP cannot mark goal/annotate/observe/batch via SDK-level synthetic proof as covered without evidence.
  const cellOf = (entry, capability) => matrix.cells.find(cell => cell.entry === entry && cell.capability === capability);
  assert.equal(cellOf('sdk', 'observe').status, 'covered');
  assert.equal(cellOf('sdk', 'batch').status, 'partial');
  assert.equal(cellOf('sdk', 'cancel').status, 'covered');
  assert.equal(cellOf('sdk', 'query').status, 'covered');
  assert.ok(['partial', 'missing'].includes(cellOf('sdk', 'goal').status));
  assert.ok(['partial', 'missing'].includes(cellOf('sdk', 'annotate').status));
  // Honest gaps: real-driver parity across CLI/MCP is not claimed as offline-covered.
  assert.ok(['partial', 'missing'].includes(cellOf('cli', 'observe').status));
  assert.ok(['partial', 'missing'].includes(cellOf('mcp', 'observe').status));
  // P3-2: matrix evidence must cite real HUB_TOOLS names and real cancel evidence path.
  const hubSource = readFileSync(new URL('../mcp/hub.mjs', import.meta.url), 'utf8');
  const observeCell = cellOf('mcp', 'observe');
  assert.ok(!observeCell.evidence.includes('desktop_windows'), 'mcp observe evidence must not name a non-HUB tool');
  assert.ok(observeCell.evidence.includes('desktop_inspect') && observeCell.evidence.includes('aap_discover'));
  assert.ok(cellOf('mcp', 'cancel').evidence.includes('mcp/hub.mjs'));
  assert.ok(hubSource.includes("notifications/cancelled"));
});

// ---------------------------------------------------------------------------
// R3 硬回归：P1-1 无人工延时真并发多写、P1-2 阻断操作账本终态、
// P1-3/P1-4 锁文件状态证据与重授权强一致、P1-5 通配符写范围、
// P2-1 持久单调序号、P2-2 取消回退 needs_reauthorization、P2-3 删锁前核验、
// P2-4 unknown 优先取消、P2-5 阻断语义标注。
// ---------------------------------------------------------------------------

test('SDK-03 R3-P1-3/P1-4: tampered lock status evidence, enum fields and reauthorized consistency fail closed as corruptLock', async t => {
  const fs = await import('node:fs/promises');
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-r3-p13-');
  const target = driver.addTarget({ domain: 'browser', app: 'r3-app', title: 'R3', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'r3-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  // Derive intent key from a real applied write on a twin target with identical identity shape? Use a real unknown write instead.
  driver.loseNextReceipt({ mode: 'unknown' });
  const unknown = await sdk.execute(bound.bindingId, {
    operationId: 'r3-seed-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(unknown.effect, 'unknown');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir)).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1);
  const lockPath = join(locksDir, lockFiles[0]);
  const original = JSON.parse(readFileSync(lockPath, 'utf8'));
  const expectCorrupt = async (mutate, label) => {
    const tampered = { ...original };
    mutate(tampered);
    await fs.writeFile(lockPath, JSON.stringify(tampered), 'utf8');
    const res = await sdk.execute(bound.bindingId, {
      operationId: `r3-tamper-${label}`,
      action: { type: 'set_text', selector: '#note', value: 'v1' },
    });
    assert.equal(res.ok, false, `tampered ${label} must block`);
    assert.equal(res.error.code, 'RECONCILIATION_REQUIRED', `tampered ${label} must reconcile`);
    assert.equal(res.error.corruptLock, true, `tampered ${label} must be corruptLock`);
    assert.equal(res.effect, 'not_dispatched');
    assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  };
  await expectCorrupt(doc => { doc.status = 'needs_reauthorization'; }, 'forged-needs-reauth-no-evidence');
  await expectCorrupt(doc => { doc.status = 'needs_reauthorization'; doc.resolution = { decision: 'applied' }; doc.reauthorizationSeq = 5; }, 'forged-needs-reauth-wrong-decision');
  await expectCorrupt(doc => { doc.status = 'needs_reauthorization'; doc.resolution = { decision: 'not_dispatched' }; doc.reauthorizationSeq = 0; }, 'forged-needs-reauth-zero-seq');
  await expectCorrupt(doc => { doc.status = 'reconciled_applied'; doc.resolution = { decision: 'not_dispatched' }; }, 'forged-reconciled-wrong-decision');
  await expectCorrupt(doc => { doc.domain = 'mars'; }, 'invalid-domain');
  await expectCorrupt(doc => { doc.action = { ...doc.action, type: 'toString' }; }, 'proto-action-type');
  await expectCorrupt(doc => { doc.approvalScope = { ...doc.approvalScope, domain: 'desktop' }; }, 'scope-domain-mismatch');
  await expectCorrupt(doc => { doc.createdAt = -1; }, 'negative-createdAt');
  await expectCorrupt(doc => { delete doc.updatedAt; }, 'missing-updatedAt');
  await expectCorrupt(doc => {
    doc.status = 'reauthorized';
    doc.reauthorizedFrom = original.bindingId;
    doc.reauthorizedBindingId = 'bind_fresh';
    doc.reauthorizedOperationId = 'r3-op-x';
    doc.reauthorizedBy = { bindingId: 'bind_other', operationId: 'r3-op-x', executorId: 'sdk_x', bindingSeq: 9, at: Date.now() };
  }, 'reauthorized-binding-mismatch');
  await expectCorrupt(doc => {
    doc.status = 'reauthorized';
    doc.reauthorizedFrom = original.bindingId;
    doc.reauthorizedBindingId = 'bind_fresh';
    doc.reauthorizedOperationId = 'r3-op-x';
    doc.reauthorizedBy = { bindingId: 'bind_fresh', operationId: 'r3-op-y', executorId: 'sdk_x', bindingSeq: 9, at: Date.now() };
  }, 'reauthorized-operation-mismatch');
  await expectCorrupt(doc => {
    doc.status = 'reauthorized';
    doc.reauthorizedFrom = '';
    doc.reauthorizedBindingId = 'bind_fresh';
    doc.reauthorizedOperationId = 'r3-op-x';
    doc.reauthorizedBy = { bindingId: 'bind_fresh', operationId: 'r3-op-x', executorId: 'sdk_x', bindingSeq: 9, at: Date.now() };
  }, 'reauthorized-empty-from');
  // P3-1: non-plain corrupt document (JSON array) must not leak through writeLock.
  await fs.writeFile(lockPath, '[]', 'utf8');
  const arrRes = await sdk.execute(bound.bindingId, {
    operationId: 'r3-tamper-array',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(arrRes.ok, false);
  assert.equal(arrRes.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(arrRes.error.corruptLock, true);
  assert.equal(arrRes.writeLock, undefined);
  await fs.rm(lockPath, { force: true });
});

test('SDK-03 R3-P1-5: wildcard writeScope ["*"] authorizes the write lock end to end (unknown -> readback -> reauth)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r3-p15-'));
  const base = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const driver = {
    name: 'wildcard-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'wild-app', title: 'Wild', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'wild-app', targetId: target.targetId, readScope: ['*'], writeScope: ['*'] });
  const unknown = await sdk.execute(bound.bindingId, {
    operationId: 'wild-1',
    action: { type: 'set_text', selector: '#note', value: 'wild-value' },
  });
  assert.equal(unknown.effect, 'unknown');
  const readback = await sdk.execute(bound.bindingId, {
    operationId: 'wild-read',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.reconciled[0].status, 'needs_reauthorization');
  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'wild-app', targetId: target.targetId, readScope: ['*'], writeScope: ['*'] });
  const applied = await sdk.execute(fresh.bindingId, {
    operationId: 'wild-2',
    action: { type: 'set_text', selector: '#note', value: 'wild-value' },
  });
  assert.equal(applied.ok, true, `wildcard reauth must not fail as invalid_approvalScope: ${JSON.stringify(applied.error)}`);
  assert.equal(applied.state, 'applied');
  assert.equal(base.getTargetState(target.targetId).fields['#note'], 'wild-value');
  assert.equal(base.getTargetState(target.targetId).writeCount, 1);
});

test('SDK-03 R3-P2-2/P2-3: cancelled reauthorized write restores needs_reauthorization and never deletes a corrupt lock', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r3-p22-'));
  const base = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const driver = {
    name: 'cancel-reauth-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    holdNextAction: args => base.holdNextAction(args),
    waitForEvent: (type, opts) => base.waitForEvent(type, opts),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'p22-app', title: 'P22', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'p22-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  await sdk.execute(bound.bindingId, {
    operationId: 'p22-unknown-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  const readback = await sdk.execute(bound.bindingId, {
    operationId: 'p22-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.reconciled[0].status, 'needs_reauthorization');
  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'p22-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  driver.holdNextAction({ delayMs: 5_000, when: 'before_write' });
  const holding = driver.waitForEvent('action_holding');
  const pending = sdk.execute(fresh.bindingId, {
    operationId: 'p22-reauth-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  await holding;
  await sdk.cancel({ operationId: 'p22-reauth-1' });
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, 'TASK_CANCELLED');
  assert.equal(cancelled.effect, 'not_dispatched');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir).catch(() => [])).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1, 'cancelled reauthorized write must keep a lock');
  const lockDoc = JSON.parse(readFileSync(join(locksDir, lockFiles[0]), 'utf8'));
  assert.equal(lockDoc.status, 'needs_reauthorization');
  assert.equal(lockDoc.resolution.decision, 'not_dispatched');
  assert.ok(Number.isSafeInteger(lockDoc.reauthorizationSeq) && lockDoc.reauthorizationSeq > 0);
  assert.equal(lockDoc.reauthorizedBy, undefined);
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);

  // P2-3: a lock corrupted mid-write must not be silently deleted on success.
  driver.holdNextAction({ delayMs: 5_000, when: 'before_write' });
  const holding2 = driver.waitForEvent('action_holding');
  const fresh2 = await sdk.bindTarget({ domain: 'browser', app: 'p22-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const pending2 = sdk.execute(fresh2.bindingId, {
    operationId: 'p22-reauth-2',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  await holding2;
  // Corrupt the lock file while the write is held inside the lease.
  const lockPath2 = join(locksDir, lockFiles[0]);
  await fs.writeFile(lockPath2, '{broken-json', 'utf8');
  await sdk.cancel({ operationId: 'p22-reauth-2' });
  const res2 = await pending2;
  assert.equal(res2.ok, false);
  assert.equal(await fs.readFile(lockPath2, 'utf8'), '{broken-json', 'corrupt lock evidence must be preserved');
});

test('SDK-04 R3-P2-4: mixed TASK_CANCELLED + effect unknown keeps unknown state, unconfirmed and unresolved lock', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r3-p24-'));
  const base = createSyntheticFixtureDriver();
  const driver = {
    name: 'mixed-error-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    performAction: async args => {
      if (args.action.type !== 'read_text') {
        return { ok: false, effect: 'unknown', error: { code: 'TASK_CANCELLED', message: 'Cancelled after partial write.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'p24-app', title: 'P24', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'p24-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const res = await sdk.execute(bound.bindingId, {
    operationId: 'p24-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'unknown');
  assert.equal(res.effect, 'unknown');
  assert.equal(res.unconfirmed, true);
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir).catch(() => [])).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1);
  assert.equal(JSON.parse(readFileSync(join(locksDir, lockFiles[0]), 'utf8')).status, 'unresolved');
});

test('SDK-03 R3-P2-1: binding/reauthorization sequences come from SQLite kv_meta and stay monotonic across instances', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r3-p21-'));
  const driver = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const basePerform = driver.performAction;
  const proxyDriver = {
    name: 'p21-driver',
    synthetic: true,
    capabilities: () => driver.capabilities(),
    getDevice: () => driver.getDevice(),
    listTargets: args => driver.listTargets(args),
    inspectTarget: args => driver.inspectTarget(args),
    events: () => driver.events(),
    addTarget: args => driver.addTarget(args),
    getTargetState: id => driver.getTargetState(id),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost before write.' } };
      }
      return await basePerform(args);
    },
  };
  const sdk = createAapSdk({ driver: proxyDriver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = driver.addTarget({ domain: 'browser', app: 'p21-app', title: 'P21', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'p21-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  await sdk.execute(bound.bindingId, {
    operationId: 'p21-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  await sdk.execute(bound.bindingId, {
    operationId: 'p21-read',
    action: { type: 'read_text', selector: '#note' },
  });
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir)).filter(name => name.endsWith('.json'));
  const lock = JSON.parse(readFileSync(join(locksDir, lockFiles[0]), 'utf8'));
  assert.ok(Number.isSafeInteger(lock.reauthorizationSeq) && lock.reauthorizationSeq > 0);
  // A second instance binding after the lock must sort strictly after reauthorizationSeq.
  const sdk2 = createAapSdk({ driver, dataDir: dir });
  t.after(async () => { await sdk2.close().catch(() => {}); });
  const fresh = await sdk2.bindTarget({ domain: 'browser', app: 'p21-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const applied = await sdk2.execute(fresh.bindingId, {
    operationId: 'p21-2',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(applied.ok, true, `second-instance reauth must succeed: ${JSON.stringify(applied.error)}`);
  // Verify counter persisted in kv_meta (no new table/column).
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dir, 'state', 'aap.db'));
  const row = db.prepare('SELECT value_json FROM kv_meta WHERE key = ?').get('sdk_monotonic_seq');
  db.close();
  assert.ok(row, 'kv_meta must hold sdk_monotonic_seq');
  assert.ok(JSON.parse(row.value_json) >= lock.reauthorizationSeq + 1);
});

test('SDK-03 R3-P2-5: healthy reconciled_applied blocks with OPERATION_ALREADY_APPLIED and corruptLock false', async t => {
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-r3-p25-');
  const target = driver.addTarget({ domain: 'browser', app: 'p25-app', title: 'P25', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'p25-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  driver.loseNextReceipt({ mode: 'unknown' });
  await sdk.execute(bound.bindingId, {
    operationId: 'p25-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  // Confirmed applied -> reconciled_applied lock.
  const readback = await sdk.execute(bound.bindingId, {
    operationId: 'p25-read',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(readback.reconciled[0].status, 'reconciled_applied');
  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'p25-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const blocked = await sdk.execute(fresh.bindingId, {
    operationId: 'p25-2',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(blocked.error.corruptLock, false);
  assert.equal(blocked.state, 'applied');
  assert.equal(blocked.unconfirmed, false);

});

test('SDK-03 R3-P2-5: reauthorized_by_other is RECONCILIATION_REQUIRED with state rejected (never OPERATION_ALREADY_APPLIED)', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r3-p25b-'));
  const base = createSyntheticFixtureDriver();
  let dropNextAsUnknown = true;
  const driver = {
    name: 'p25b-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    performAction: async args => {
      if (dropNextAsUnknown && args.action.type !== 'read_text') {
        dropNextAsUnknown = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost before write.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const target = base.addTarget({ domain: 'browser', app: 'p25b-app', title: 'P25b', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'p25b-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  await sdk.execute(bound.bindingId, {
    operationId: 'p25b-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  const b2Read = await sdk.execute(bound.bindingId, {
    operationId: 'p25b-read',
    action: { type: 'read_text', selector: '#note' },
  });
  assert.equal(b2Read.reconciled[0].status, 'needs_reauthorization');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockFiles = (await fs.readdir(locksDir)).filter(name => name.endsWith('.json'));
  assert.equal(lockFiles.length, 1);
  const lockPath = join(locksDir, lockFiles[0]);
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const forgedReauth = {
    ...lock,
    status: 'reauthorized',
    reauthorizedFrom: lock.bindingId,
    reauthorizedBindingId: 'bind_someone_else',
    reauthorizedOperationId: 'p25b-other-op',
    reauthorizedBy: { bindingId: 'bind_someone_else', operationId: 'p25b-other-op', executorId: 'sdk_other', bindingSeq: lock.reauthorizationSeq + 1, at: Date.now() },
    updatedAt: Date.now(),
  };
  await fs.writeFile(lockPath, JSON.stringify(forgedReauth), 'utf8');
  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'p25b-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const otherRes = await sdk.execute(fresh.bindingId, {
    operationId: 'p25b-2',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(otherRes.ok, false);
  assert.equal(otherRes.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(otherRes.state, 'rejected');
  assert.notEqual(otherRes.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(otherRes.effect, 'not_dispatched');
  assert.equal(base.getTargetState(target.targetId).writeCount, 0);
});

// ---------------------------------------------------------------------------
// R4 硬回归：P1-N1 state-kernel 单调序号 fail-closed、P2-A 锁证据统一为 unknown、
// P2-B 写锁/授权范围纵深校验、P3-N2 顶层 state 与账本一致、P3-N3 原 opId 对账脉络、
// P3-N4 EFFECT_UNKNOWN 省略 effect、P3-N5 identityHash 失配优先 corrupt。
// ---------------------------------------------------------------------------

function makeSdkProbe(t, dir, { dropUnknown = false } = {}) {
  const base = createSyntheticFixtureDriver();
  let drop = dropUnknown;
  const setDrop = value => { drop = Boolean(value); };
  const driver = {
    name: 'r4-probe-driver',
    synthetic: true,
    capabilities: () => base.capabilities(),
    getDevice: () => base.getDevice(),
    listTargets: args => base.listTargets(args),
    inspectTarget: args => base.inspectTarget(args),
    events: () => base.events(),
    addTarget: args => base.addTarget(args),
    getTargetState: id => base.getTargetState(id),
    holdNextAction: args => base.holdNextAction(args),
    waitForEvent: (type, opts) => base.waitForEvent(type, opts),
    performAction: async args => {
      if (drop && args.action.type !== 'read_text') {
        drop = false;
        return { ok: false, effect: 'unknown', error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost.' } };
      }
      return await base.performAction(args);
    },
  };
  const sdk = createAapSdk({ driver, dataDir: dir });
  t.after(async () => {
    await sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { base, driver, sdk, setDrop };
}

test('SDK-03 R4-P1-N1: corrupt kv_meta monotonic sequence fails closed as RECONCILIATION_REQUIRED instead of resetting to 1', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r4-p1n1-'));
  const { base, sdk } = makeSdkProbe(t, dir);
  const target = base.addTarget({ domain: 'browser', app: 'r4-app', title: 'R4', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'r4-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  // Confirm sdk/index.mjs has no direct node:sqlite/DatabaseSync bypass.
  const sdkSource = readFileSync(new URL('../sdk/index.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(sdkSource, /node:sqlite|DatabaseSync/);

  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(dir, 'state', 'aap.db');
  for (const bad of ['not-json', '0', '-3', 'null', '{}', '"5"', '1e30']) {
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO kv_meta(key, value_json, updated_at) VALUES ('sdk_monotonic_seq', ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
      .run(bad, Date.now());
    db.close();
    const bindRes = await sdk.bindTarget({ domain: 'browser', app: 'r4-app', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
    assert.equal(bindRes.ok, false, `corrupt seq ${bad} must block bind`);
    assert.equal(bindRes.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(bindRes.error.corruptLock, true);
    assert.equal(bindRes.error.reason, 'MONOTONIC_SEQ_CORRUPT');
    const beforeWrites = base.getTargetState(target.targetId).writeCount;
    const execRes = await sdk.execute(bound.bindingId, {
      operationId: `r4-seq-${bad.replace(/[^a-z0-9]/gi, '')}`,
      action: { type: 'set_text', selector: '#note', value: 'v1' },
    });
    assert.equal(execRes.ok, true, `write path with bound seq must stay usable: ${JSON.stringify(execRes.error)}`);
    assert.equal(base.getTargetState(target.targetId).writeCount, beforeWrites + 1);
  }
  const check = new DatabaseSync(dbPath);
  const stored = check.prepare("SELECT value_json FROM kv_meta WHERE key = 'sdk_monotonic_seq'").get().value_json;
  check.close();
  assert.equal(stored, '1e30', 'corrupt stored value must be left untouched, never silently reset to 1');
});

test('SDK-03 R4-P2-A: cancelled/failed write whose lock is absent, corrupt or reassigned moves to unknown with cleanup_refused audit', async t => {
  const fs = await import('node:fs/promises');
  const cases = [
    { name: 'absent', mutate: async lockPath => { await fs.rm(lockPath, { force: true }); }, reason: 'lock_missing_during_write', preserved: null },
    { name: 'corrupt', mutate: async lockPath => { await fs.writeFile(lockPath, '{broken', 'utf8'); }, reason: 'invalid' },
    {
      name: 'reassigned',
      mutate: async lockPath => {
        const doc = JSON.parse(readFileSync(lockPath, 'utf8'));
        await fs.writeFile(lockPath, JSON.stringify({ ...doc, operationId: 'other-op' }), 'utf8');
      },
      reason: 'owned_by_other_operation',
    },
  ];
  for (const item of cases) {
    const dir = await mkdtemp(join(tmpdir(), `aap-sdk-r4-p2a-${item.name}-`));
    const { base, driver, sdk } = makeSdkProbe(t, dir);
    const target = base.addTarget({ domain: 'browser', app: 'r4-p2a', title: 'P2A', fields: { '#note': 'orig' } });
    const bound = await sdk.bindTarget({ domain: 'browser', app: 'r4-p2a', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
    driver.holdNextAction({ delayMs: 5_000, when: 'before_write' });
    const holding = driver.waitForEvent('action_holding');
    const pending = sdk.execute(bound.bindingId, {
      operationId: `p2a-${item.name}-1`,
      action: { type: 'set_text', selector: '#note', value: 'v1' },
    });
    await holding;
    const locksDir = join(dir, 'sdk', 'write-locks');
    const lockFiles = (await fs.readdir(locksDir)).filter(name => name.endsWith('.json'));
    assert.equal(lockFiles.length, 1);
    const lockPath = join(locksDir, lockFiles[0]);
    await item.mutate(lockPath);
    await sdk.cancel({ operationId: `p2a-${item.name}-1` });
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.state, 'unknown', `${item.name}: state must be unknown`);
    assert.equal(res.effect, 'unknown');
    assert.equal(res.unconfirmed, true);
    assert.equal(res.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(res.error.corruptLock, true);
    if (item.name === 'absent') {
      assert.ok(!/owned_by_other_operation/.test(String(res.error.reason)), `absent must not be reported as owned_by_other_operation (got ${res.error.reason})`);
      assert.ok(String(res.error.reason).includes('lock_missing_during_write'), `absent must report lock_missing_during_write (got ${res.error.reason})`);
    }
    if (item.name === 'corrupt') assert.match(String(res.error.reason), /json_syntax_error|invalid/);
    if (item.name === 'reassigned') assert.ok(String(res.error.reason).startsWith('owned_by_other_operation'), `reassigned must report owner (got ${res.error.reason})`);
    assert.equal(res.ledger.state, 'unknown');
    assert.equal(res.ledger.effect, 'unknown');
    assert.ok(sdk.events({ operationId: `p2a-${item.name}-1` }).some(event => event.type === 'write_lock_cleanup_refused'));
    if (item.name === 'corrupt') {
      assert.equal(await fs.readFile(lockPath, 'utf8'), '{broken', 'corrupt lock evidence must be preserved');
    }
  }
});

test('SDK-03 R4-P2-B: write-lock and approval-scope validation rejects read actions, bad action keys, updatedAt<createdAt, wildcard blank selector and partial reauth fields', async t => {
  const fs = await import('node:fs/promises');
  const { dir, driver, sdk } = await withSdk(t, 'aap-sdk-r4-p2b-');
  const target = driver.addTarget({ domain: 'browser', app: 'r4-p2b', title: 'P2B', fields: { '#note': 'init' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'r4-p2b', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  driver.loseNextReceipt({ mode: 'unknown' });
  const seed = await sdk.execute(bound.bindingId, { operationId: 'p2b-seed-1', action: { type: 'set_text', selector: '#note', value: 'v1' } });
  assert.equal(seed.effect, 'unknown');
  const locksDir = join(dir, 'sdk', 'write-locks');
  const lockPath = join(locksDir, (await fs.readdir(locksDir)).find(name => name.endsWith('.json')));
  const original = JSON.parse(readFileSync(lockPath, 'utf8'));
  const expectCorrupt = async (mutate, label) => {
    const tampered = JSON.parse(JSON.stringify(original));
    mutate(tampered);
    await fs.writeFile(lockPath, JSON.stringify(tampered), 'utf8');
    const res = await sdk.execute(bound.bindingId, {
      operationId: `p2b-${label}`,
      action: { type: 'set_text', selector: '#note', value: 'v1' },
    });
    assert.equal(res.ok, false, `${label} must be blocked`);
    assert.equal(res.error.code, 'RECONCILIATION_REQUIRED');
    assert.equal(res.error.corruptLock, true, `${label} must be corruptLock`);
    assert.equal(res.effect, 'not_dispatched');
    assert.equal(driver.getTargetState(target.targetId).writeCount, 1);
  };
  await expectCorrupt(doc => { doc.action = { type: 'read_text', selector: '#note' }; }, 'read-action');
  await expectCorrupt(doc => { doc.action.extra = 'x'; }, 'extra-action-key');
  await expectCorrupt(doc => { delete doc.action.value; }, 'missing-action-key');
  await expectCorrupt(doc => { doc.updatedAt = doc.createdAt - 1; }, 'updatedAt-before-createdAt');
  await expectCorrupt(doc => { doc.selector = '  '; doc.action.selector = '  '; doc.approvalScope.writeScope = ['*']; }, 'wildcard-blank-selector');
  await expectCorrupt(doc => { doc.approvalScope.bindingId = 'bind_other'; }, 'scope-binding-mismatch');
  await expectCorrupt(doc => { doc.approvalScope.writeScope = ['#note', '']; }, 'scope-empty-string');
  await expectCorrupt(doc => { doc.approvalScope.readScope = ['#note', 5]; }, 'scope-non-string');
  await expectCorrupt(doc => { doc.reauthorizedFrom = 'bind_x'; }, 'partial-reauth-on-unresolved');
  await expectCorrupt(doc => { doc.status = 'needs_reauthorization'; doc.resolution = { decision: 'not_dispatched' }; doc.reauthorizationSeq = 1; doc.reauthorizedBy = { bindingId: 'b' }; }, 'partial-reauth-on-needs-reauth');
  await expectCorrupt(doc => { doc.status = 'reconciled_applied'; doc.resolution = { decision: 'applied' }; doc.reauthorizedBindingId = 'bind_x'; }, 'partial-reauth-on-reconciled');
  await expectCorrupt(doc => {
    doc.status = 'reauthorized';
    doc.reauthorizationSeq = 1;
    doc.reauthorizedFrom = 'bind_other_not_lock_binding';
    doc.reauthorizedBindingId = 'bind_fresh';
    doc.reauthorizedOperationId = 'r4-op-x';
    doc.reauthorizedBy = { bindingId: 'bind_fresh', operationId: 'r4-op-x', executorId: 'sdk_x', bindingSeq: 9, at: Date.now() };
  }, 'reauthorized-from-not-lock-binding');
  await expectCorrupt(doc => {
    doc.status = 'reauthorized';
    doc.reauthorizationSeq = 10;
    doc.reauthorizedFrom = doc.bindingId;
    doc.reauthorizedBindingId = 'bind_fresh';
    doc.reauthorizedOperationId = 'r4-op-x';
    doc.reauthorizedBy = { bindingId: 'bind_fresh', operationId: 'r4-op-x', executorId: 'sdk_x', bindingSeq: 10, at: Date.now() };
  }, 'reauthorized-bindingSeq-not-advancing');
  await fs.rm(lockPath, { force: true });
});

test('SDK-03/04 R4-P3: ledger state sync, original opId reconciliation trail, EFFECT_UNKNOWN default and identity mismatch corruption', async t => {
  const fs = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'aap-sdk-r4-p3-'));
  const { base, driver, sdk, setDrop } = makeSdkProbe(t, dir, { dropUnknown: true });
  const target = base.addTarget({ domain: 'browser', app: 'r4-p3', title: 'P3', fields: { '#note': 'original' } });
  const bound = await sdk.bindTarget({ domain: 'browser', app: 'r4-p3', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const unknown = await sdk.execute(bound.bindingId, { operationId: 'p3-unknown-1', action: { type: 'set_text', selector: '#note', value: 'v1' } });
  assert.equal(unknown.effect, 'unknown');
  const readback = await sdk.execute(bound.bindingId, { operationId: 'p3-read-1', action: { type: 'read_text', selector: '#note' } });
  assert.equal(readback.reconciled[0].status, 'needs_reauthorization');
  const fresh = await sdk.bindTarget({ domain: 'browser', app: 'r4-p3', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const reauth = await sdk.execute(fresh.bindingId, { operationId: 'p3-reauth-1', action: { type: 'set_text', selector: '#note', value: 'v1' } });
  assert.equal(reauth.ok, true);
  // P3-N3: the original unknown opId still surfaces the reconciliation trail.
  const orig = await sdk.readResult('p3-unknown-1');
  assert.ok(orig.operation.reconciliation, 'original opId must keep reconciliation trail');
  assert.equal(orig.operation.reconciliation.status, 'reconciled_applied');
  const applied = await sdk.readResult('p3-reauth-1');
  assert.equal(applied.operation.reconciliation.status, 'reconciled_applied');
  // P3-N2: an early-blocked operation has no ledger row, while a reserved
  // lease-blocked operation finalises ledger.state='rejected' and must not
  // report a contradictory top-level state.
  const earlyBlocked = await sdk.execute(fresh.bindingId, {
    operationId: 'p3-blocked-1',
    action: { type: 'set_text', selector: '#note', value: 'v1' },
  });
  assert.equal(earlyBlocked.ok, false);
  assert.equal(earlyBlocked.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(earlyBlocked.ledger, null);

  // A true lease-stage block: two concurrent writes of a new intent on the same
  // fresh binding; the loser reserves, waits on the lease, then finds the winner's lock.
  const fresh2 = await sdk.bindTarget({ domain: 'browser', app: 'r4-p3', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  setDrop(true);
  const stageUnknown = await sdk.execute(fresh2.bindingId, { operationId: 'p3-stage-unknown', action: { type: 'set_text', selector: '#note', value: 'v2' } });
  assert.equal(stageUnknown.effect, 'unknown');
  await sdk.execute(fresh2.bindingId, { operationId: 'p3-stage-read', action: { type: 'read_text', selector: '#note' } });
  const fresh3 = await sdk.bindTarget({ domain: 'browser', app: 'r4-p3', targetId: target.targetId, readScope: ['#note'], writeScope: ['#note'] });
  driver.holdNextAction({ delayMs: 120, when: 'before_write' });
  const [c1, c2] = await Promise.all([
    sdk.execute(fresh3.bindingId, { operationId: 'p3-race-A', action: { type: 'set_text', selector: '#note', value: 'v2' }, waitTimeoutMs: 5_000 }),
    sdk.execute(fresh3.bindingId, { operationId: 'p3-race-B', action: { type: 'set_text', selector: '#note', value: 'v2' }, waitTimeoutMs: 5_000 }),
  ]);
  assert.equal([c1, c2].filter(r => r.ok).length, 1);
  const reservedLoser = [c1, c2].find(r => !r.ok);
  assert.equal(reservedLoser.error.code, 'OPERATION_ALREADY_APPLIED');
  assert.equal(reservedLoser.effect, 'not_dispatched');
  assert.ok(reservedLoser.ledger, 'lease-stage blocked op must have a ledger row');
  assert.equal(reservedLoser.ledger.state, 'rejected');
  assert.equal(reservedLoser.state, reservedLoser.ledger.state);

  // P3-N4: driver returning { ok:false, error:{ code:'EFFECT_UNKNOWN' } } omitting effect is unknown.
  const dir2 = await mkdtemp(join(tmpdir(), 'aap-sdk-r4-p3n4-'));
  const base2 = createSyntheticFixtureDriver();
  const driver2 = {
    name: 'no-effect-driver',
    synthetic: true,
    capabilities: () => base2.capabilities(),
    getDevice: () => base2.getDevice(),
    listTargets: args => base2.listTargets(args),
    inspectTarget: args => base2.inspectTarget(args),
    events: () => base2.events(),
    performAction: async args => (args.action.type !== 'read_text'
      ? { ok: false, error: { code: 'EFFECT_UNKNOWN', message: 'Receipt lost without effect.' } }
      : await base2.performAction(args)),
  };
  const sdk2 = createAapSdk({ driver: driver2, dataDir: dir2 });
  t.after(async () => { await sdk2.close().catch(() => {}); await rm(dir2, { recursive: true, force: true }); });
  const target2 = base2.addTarget({ domain: 'browser', app: 'r4-p3n4', title: 'P3N4', fields: { '#note': 'orig' } });
  const bound2 = await sdk2.bindTarget({ domain: 'browser', app: 'r4-p3n4', targetId: target2.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const resN4 = await sdk2.execute(bound2.bindingId, { operationId: 'n4-1', action: { type: 'set_text', selector: '#note', value: 'v' } });
  assert.equal(resN4.state, 'unknown');
  assert.equal(resN4.effect, 'unknown');
  assert.equal(resN4.unconfirmed, true);
  const locksDir2 = join(dir2, 'sdk', 'write-locks');
  const lockFiles2 = (await fs.readdir(locksDir2)).filter(name => name.endsWith('.json'));
  assert.equal(JSON.parse(readFileSync(join(locksDir2, lockFiles2[0]), 'utf8')).status, 'unresolved');

  // P3-N5: reconciled_applied lock with a mismatched identityHash is corrupt, not alreadyApplied.
  const dir3 = await mkdtemp(join(tmpdir(), 'aap-sdk-r4-p3n5-'));
  const { base: base3, sdk: sdk3 } = makeSdkProbe(t, dir3, { dropUnknown: true });
  const target3 = base3.addTarget({ domain: 'browser', app: 'r4-p3n5', title: 'P3N5', fields: { '#note': 'v' } });
  const bound3 = await sdk3.bindTarget({ domain: 'browser', app: 'r4-p3n5', targetId: target3.targetId, readScope: ['#note'], writeScope: ['#note'] });
  // Seed an unknown write and confirm applied by readback -> healthy reconciled_applied lock.
  const unknown3 = await sdk3.execute(bound3.bindingId, { operationId: 'n5-seed', action: { type: 'set_text', selector: '#note', value: 'v' } });
  assert.equal(unknown3.effect, 'unknown');
  const read3 = await sdk3.execute(bound3.bindingId, { operationId: 'n5-read', action: { type: 'read_text', selector: '#note' } });
  assert.equal(read3.reconciled[0].status, 'reconciled_applied');
  const locksDir3 = join(dir3, 'sdk', 'write-locks');
  const lockPath3 = join(locksDir3, (await fs.readdir(locksDir3)).find(name => name.endsWith('.json')));
  const lock3 = JSON.parse(readFileSync(lockPath3, 'utf8'));
  assert.equal(lock3.status, 'reconciled_applied');
  const forged = { ...lock3, identityHash: '0'.repeat(64), approvalScope: { ...lock3.approvalScope, identityHash: '0'.repeat(64) } };
  await fs.writeFile(lockPath3, JSON.stringify(forged), 'utf8');
  const freshN5 = await sdk3.bindTarget({ domain: 'browser', app: 'r4-p3n5', targetId: target3.targetId, readScope: ['#note'], writeScope: ['#note'] });
  const blocked3 = await sdk3.execute(freshN5.bindingId, { operationId: 'n5-2', action: { type: 'set_text', selector: '#note', value: 'v' } });
  assert.equal(blocked3.ok, false);
  assert.equal(blocked3.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(blocked3.error.corruptLock, true);
  assert.equal(blocked3.effect, 'not_dispatched');
});
