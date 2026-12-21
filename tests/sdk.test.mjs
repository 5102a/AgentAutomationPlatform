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
