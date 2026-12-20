import assert from 'node:assert/strict';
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
