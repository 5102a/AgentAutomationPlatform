import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CoordinateMappingError,
  ROTATIONS,
  createSurfaceTransform,
  deviceToViewport,
  viewportToDevice,
} from '../examples/remote-adapter/coordinate-mapping.mjs';
import { createSyntheticRemoteAdapter } from '../examples/remote-adapter/synthetic-remote.mjs';
import { createUnifiedRemoteSdk } from '../examples/remote-adapter/sdk-driver.mjs';
import {
  BASELINE_KIND,
  CASE_COUNT,
  REQUIREMENTS,
  classifyOutcome,
  runRemoteBaseline,
} from '../scripts/okr-remote-adapter-baseline.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-remote-adapter-baseline.mjs', import.meta.url));

async function withUnifiedSdk(t, adapter) {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-remote-test-'));
  const bundle = createUnifiedRemoteSdk({ adapter, dataDir: dir });
  t.after(async () => {
    await bundle.sdk.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return bundle;
}

function click(adapter, sessionId, selector, operationId, extra = {}) {
  const observation = adapter.observe(sessionId);
  assert.equal(observation.ok, true, `observe ${sessionId} failed: ${JSON.stringify(observation.error)}`);
  return adapter.act({ observation, action: { type: 'click', selector }, operationId, ...extra });
}

test('坐标映射契约：裁剪、旋转、letterbox 与往返误差', () => {
  const transform = createSurfaceTransform({
    deviceSize: { width: 1000, height: 500 },
    crop: { x: 100, y: 50, width: 400, height: 300 },
    rotation: 90,
    viewport: { width: 600, height: 600 },
  });
  assert.deepEqual(transform.rotatedSize, { width: 300, height: 400 });
  assert.equal(transform.scale, 1.5);
  assert.deepEqual(transform.content, { x: 75, y: 0, width: 450, height: 600 });

  // 旋转 90° 后内容左上角对应原裁剪区左下角，中心点映射到视口中心。
  assert.deepEqual(deviceToViewport(transform, { x: 100, y: 350 }), { ok: true, viewport: { x: 75, y: 0 } });
  assert.deepEqual(deviceToViewport(transform, { x: 300, y: 200 }), { ok: true, viewport: { x: 300, y: 300 } });
  const center = viewportToDevice(transform, { x: 300, y: 300 });
  assert.equal(center.ok, true);
  assert.deepEqual(center.rounded, { x: 300, y: 200 });
  assert.ok(Math.abs(center.device.x - 300) < 1e-9);
  assert.ok(Math.abs(center.device.y - 200) < 1e-9);

  const letterbox = viewportToDevice(transform, { x: 10, y: 10 });
  assert.equal(letterbox.ok, false);
  assert.equal(letterbox.error.code, 'POINT_IN_LETTERBOX');
  const outsideViewport = viewportToDevice(transform, { x: -1, y: 10 });
  assert.equal(outsideViewport.ok, false);
  assert.equal(outsideViewport.error.code, 'POINT_OUTSIDE_VIEWPORT');
  const outsideCrop = deviceToViewport(transform, { x: 50, y: 50 });
  assert.equal(outsideCrop.ok, false);
  assert.equal(outsideCrop.error.code, 'POINT_OUTSIDE_CROP');

  let maxContinuous = 0;
  let maxRounded = 0;
  for (const rotation of ROTATIONS) {
    for (const crop of [
      { x: 0, y: 0, width: 1000, height: 500 },
      { x: 80, y: 40, width: 640, height: 420 },
    ]) {
      for (const viewport of [{ width: 640, height: 480 }, { width: 390, height: 844 }]) {
        const current = createSurfaceTransform({ deviceSize: { width: 1000, height: 500 }, crop, rotation, viewport });
        for (const fx of [0, 0.13, 0.37, 0.61, 0.89, 1]) {
          for (const fy of [0, 0.13, 0.37, 0.61, 0.89, 1]) {
            const device = { x: crop.x + crop.width * fx, y: crop.y + crop.height * fy };
            const forward = deviceToViewport(current, device);
            assert.equal(forward.ok, true);
            const back = viewportToDevice(current, forward.viewport);
            assert.equal(back.ok, true);
            maxContinuous = Math.max(maxContinuous, Math.hypot(back.device.x - device.x, back.device.y - device.y));
            maxRounded = Math.max(maxRounded, Math.hypot(back.rounded.x - device.x, back.rounded.y - device.y));
          }
        }
      }
    }
  }
  assert.ok(maxContinuous <= 1e-6, `连续坐标往返误差过大：${maxContinuous}`);
  assert.ok(maxRounded <= Math.SQRT1_2 + 1e-9, `取整坐标往返欧氏误差过大：${maxRounded}`);

  for (const [spec, code] of [
    [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 100, height: 100 }, rotation: 45 }, 'INVALID_ROTATION'],
    [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 100, height: 100 }, crop: { x: 50, y: 50, width: 60, height: 10 } }, 'INVALID_CROP'],
    [{ deviceSize: { width: 100, height: 100 }, viewport: { width: 0, height: 100 } }, 'INVALID_VIEWPORT'],
  ]) {
    assert.throws(() => createSurfaceTransform(spec), error => (
      error instanceof CoordinateMappingError && error.code === code
    ));
  }
});

test('合成远端适配器：计算器定向输入、裁剪/旋转命中测试与负向坐标拒绝', () => {
  const adapter = createSyntheticRemoteAdapter();
  const registered = adapter.registerSession({
    sessionId: 'android-1',
    platform: 'android',
    app: 'calculator',
    title: 'Android Calculator',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 }, rotation: 0 },
  });
  assert.equal(registered.ok, true);
  assert.equal(registered.session.targetId, 'remote_android-1');

  const initial = adapter.observe('android-1');
  assert.equal(initial.ok, true);
  assert.equal(initial.frame.frameSeq, 1);
  assert.ok(initial.controls.some(control => control.selector === '#key-7'));
  assert.ok(initial.controls.some(control => control.selector === '#display'));

  for (const [index, selector] of ['#key-1', '#key-2', '#key-plus', '#key-3', '#key-0', '#key-eq'].entries()) {
    const result = click(adapter, 'android-1', selector, `android-1-seq-${index}`);
    assert.equal(result.ok, true, `${selector}: ${JSON.stringify(result.error)}`);
    assert.equal(result.effect, 'applied');
    assert.equal(result.confirmed, true);
    assert.equal(result.result.frameSeq, initial.frame.frameSeq + index + 1);
    assert.ok(result.result.devicePoint.x >= 0 && result.result.devicePoint.x <= 720);
    assert.ok(result.result.devicePoint.y >= 0 && result.result.devicePoint.y <= 1280);
  }

  const fresh = adapter.observe('android-1');
  const read = adapter.act({
    observation: fresh,
    action: { type: 'read_text', selector: '#display' },
    operationId: 'android-1-read',
  });
  assert.equal(read.ok, true);
  assert.equal(read.result.value, '42');
  assert.equal(read.effect, 'not_dispatched');

  const log = adapter.getInputLog('android-1');
  assert.equal(log.length, 6);
  assert.ok(log.every(entry => entry.sessionId === 'android-1' && entry.targetKind === 'remote-session'));
  assert.equal(adapter.metrics().inputsApplied, 6);

  // letterbox 黑边内点击必须被拒绝且不产生输入。
  const fresh2 = adapter.observe('android-1');
  const letterboxPoint = { x: 8, y: fresh2.layout.viewport.height / 2 };
  assert.ok(fresh2.layout.content.x > 0, '当前视口应存在左右黑边');
  const rejectedLetterbox = adapter.act({
    observation: fresh2,
    action: { type: 'click', point: letterboxPoint },
    operationId: 'android-1-letterbox',
  });
  assert.equal(rejectedLetterbox.ok, false);
  assert.equal(rejectedLetterbox.error.code, 'POINT_IN_LETTERBOX');
  assert.equal(adapter.metrics().letterboxRejected, 1);

  const unknown = click(adapter, 'android-1', '#key-404', 'android-1-unknown');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_SELECTOR');

  const fresh3 = adapter.observe('android-1');
  const blankPoint = { x: fresh3.layout.content.x + 1, y: fresh3.layout.content.y + 1 };
  const noTarget = adapter.act({
    observation: fresh3,
    action: { type: 'click', point: blankPoint },
    operationId: 'android-1-no-target',
  });
  assert.equal(noTarget.ok, false);
  assert.equal(noTarget.error.code, 'NO_TARGET_AT_POINT');
  assert.equal(adapter.getInputLog('android-1').length, 6);

  const mapped = adapter.mapObservationPointToDevice(
    fresh3.observationId,
    fresh3.controls.find(control => control.selector === '#key-5').point,
  );
  assert.equal(mapped.ok, true);
  assert.ok(Math.abs(mapped.rounded.x - adapter.getDeviceState('android-1').controls['#key-5'].center.x) <= 1);
  assert.ok(Math.abs(mapped.rounded.y - adapter.getDeviceState('android-1').controls['#key-5'].center.y) <= 1);

  const setObs = adapter.observe('android-1');
  const setResult = adapter.act({
    observation: setObs,
    action: { type: 'set_text', selector: '#display', value: '77' },
    operationId: 'android-1-set-display',
  });
  assert.equal(setResult.ok, true);
  assert.equal(setResult.result.before, '42');
  assert.equal(setResult.result.after, '77');
  assert.equal(adapter.observe('android-1').frame.display, '77');
});

test('坐标映射在四方向与裁剪下命中正确按键，旧帧/乱序帧/冻结帧被保护', () => {
  for (const rotation of ROTATIONS) {
    const adapter = createSyntheticRemoteAdapter();
    const spec = {
      sessionId: `rot-${rotation}`,
      platform: 'android',
      app: 'calculator',
      screen: { width: 720, height: 1280 },
      surface: {
        crop: { x: 36, y: 64, width: 648, height: 1152 },
        rotation,
        viewport: { width: 900, height: 520 },
      },
    };
    assert.equal(adapter.registerSession(spec).ok, true);
    const observation = adapter.observe(spec.sessionId);
    assert.equal(observation.ok, true);
    const key = observation.controls.find(control => control.selector === '#key-5');
    assert.ok(key, `rotation ${rotation} 必须暴露 #key-5`);
    const result = click(adapter, spec.sessionId, '#key-5', `rot-${rotation}-click`);
    assert.equal(result.ok, true, `rotation ${rotation}: ${JSON.stringify(result.error)}`);
    const expectedCenter = adapter.getDeviceState(spec.sessionId).controls['#key-5'].center;
    assert.ok(Math.abs(result.result.devicePoint.x - expectedCenter.x) <= 1);
    assert.ok(Math.abs(result.result.devicePoint.y - expectedCenter.y) <= 1);
    assert.equal(result.result.frameSeq, observation.frame.frameSeq + 1);
    const display = adapter.observe(spec.sessionId);
    assert.equal(display.frame.display, '5');
  }

  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({
    sessionId: 'fresh-1',
    platform: 'android',
    app: 'calculator',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
  });

  const obs1 = adapter.observe('fresh-1');
  const emitted = adapter.emitFrame('fresh-1');
  assert.equal(emitted.ok, true);
  assert.equal(emitted.frameSeq, 2);
  const stale = adapter.act({ observation: obs1, action: { type: 'click', selector: '#key-1' }, operationId: 'fresh-stale' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'STALE_OBSERVATION');
  assert.equal(adapter.metrics().staleObservationRejected, 1);
  assert.equal(adapter.getInputLog('fresh-1').length, 0);

  const first = click(adapter, 'fresh-1', '#key-1', 'fresh-ok-1');
  assert.equal(first.ok, true);
  assert.equal(first.result.frameSeq, 3);

  const outOfOrder = adapter.deliverFrame('fresh-1', {
    frameSeq: 2,
    surfaceVersion: first.surfaceVersion,
    epoch: 0,
    display: 'stale',
    inputCount: 0,
  });
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.error.code, 'OUT_OF_ORDER_FRAME_DROPPED');
  assert.equal(adapter.metrics().outOfOrderFramesDropped, 1);
  assert.equal(adapter.getDeviceState('fresh-1').deliveredFrame.frameSeq, 3);

  const beforeSurface = adapter.observe('fresh-1');
  const surface = adapter.setSurface('fresh-1', {
    crop: { x: 0, y: 0, width: 720, height: 1280 },
    rotation: 90,
    viewport: { width: 900, height: 500 },
  });
  assert.equal(surface.ok, true);
  assert.equal(surface.surfaceVersion, 2);
  assert.equal(surface.frameSeq, 4);
  const staleSurface = adapter.act({
    observation: beforeSurface,
    action: { type: 'click', selector: '#key-2' },
    operationId: 'fresh-stale-surface',
  });
  assert.equal(staleSurface.ok, false);
  assert.equal(staleSurface.error.code, 'STALE_OBSERVATION');
  assert.equal(adapter.metrics().staleObservationRejected, 2);
  const afterSurface = click(adapter, 'fresh-1', '#key-2', 'fresh-after-surface');
  assert.equal(afterSurface.ok, true);
  assert.equal(afterSurface.result.frameSeq, 5);

  // 冻结：输入已发给远端，但无新画面确认，保持未确认且旧操作不得重放。
  const frozenObs = adapter.observe('fresh-1');
  adapter.markFrameFrozen('fresh-1', true);
  const frozenAct = adapter.act({
    observation: frozenObs,
    action: { type: 'click', selector: '#key-plus' },
    operationId: 'fresh-frozen',
  });
  assert.equal(frozenAct.ok, false);
  assert.equal(frozenAct.effect, 'unknown');
  assert.equal(frozenAct.unconfirmed, true);
  assert.equal(frozenAct.error.code, 'FRAME_UNCONFIRMED');
  assert.equal(adapter.getInputLog('fresh-1').length, 3);
  assert.equal(adapter.getDeviceState('fresh-1').deliveredFrame.frameSeq, 5);
  assert.ok(adapter.getDeviceState('fresh-1').pendingOperations.some(op => op.operationId === 'fresh-frozen' && op.status === 'unconfirmed'));

  const retryObs = adapter.observe('fresh-1');
  const replay = adapter.act({
    observation: retryObs,
    action: { type: 'click', selector: '#key-plus' },
    operationId: 'fresh-frozen',
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(adapter.getInputLog('fresh-1').length, 3);
  assert.equal(adapter.metrics().reconciliationRequiredRejected, 1);

  adapter.markFrameFrozen('fresh-1', false);
  const unfreezeFrame = adapter.emitFrame('fresh-1');
  assert.equal(unfreezeFrame.ok, true);
  assert.equal(adapter.observe('fresh-1').frame.display, '12');

  // 延迟帧：输入已生效但新帧未送达时保持未确认，投递新帧后需重新观察。
  adapter.setFrameDeliveryPaused('fresh-1', true);
  const delayedObs = adapter.observe('fresh-1');
  const delayed = adapter.act({
    observation: delayedObs,
    action: { type: 'click', selector: '#key-3' },
    operationId: 'fresh-delayed',
  });
  assert.equal(delayed.ok, false);
  assert.equal(delayed.effect, 'unknown');
  assert.equal(delayed.error.code, 'FRAME_UNCONFIRMED');
  assert.equal(adapter.metrics().delayedUnconfirmed, 1);
  assert.equal(adapter.observe('fresh-1').frame.frameSeq, delayedObs.frame.frameSeq);
  const flushed = adapter.flushQueuedFrames('fresh-1');
  assert.equal(flushed.ok, true);
  assert.equal(flushed.deliveredFrameSeq, delayedObs.frame.frameSeq + 1);
  assert.equal(adapter.observe('fresh-1').frame.display, '3');

  const audit = adapter.auditInputLogs();
  assert.equal(audit.expiredActionReplays, 0);
  assert.equal(audit.crossDeviceMisroutes, 0);
});

test('权限、撤权、断连与重连：先核身份、权限、新画面，旧动作不补发', () => {
  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({
    sessionId: 'perm-1',
    platform: 'android',
    app: 'calculator',
    identityToken: 'identity-perm-1',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
  });
  const pre = click(adapter, 'perm-1', '#key-1', 'perm-pre');
  assert.equal(pre.ok, true);
  assert.equal(adapter.getInputLog('perm-1').length, 1);

  adapter.setPermission('perm-1', 'read_only');
  const readOnlyObs = adapter.observe('perm-1');
  const blocked = adapter.act({
    observation: readOnlyObs,
    action: { type: 'click', selector: '#key-2' },
    operationId: 'perm-readonly-blocked',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'PERMISSION_READ_ONLY');
  assert.equal(blocked.effect, 'not_dispatched');
  assert.equal(adapter.metrics().readOnlyRejected, 1);
  const readAllowed = adapter.act({
    observation: readOnlyObs,
    action: { type: 'read_text', selector: '#display' },
    operationId: 'perm-readonly-read',
  });
  assert.equal(readAllowed.ok, true);
  assert.equal(readAllowed.result.value, '1');
  assert.equal(adapter.getInputLog('perm-1').length, 1);

  adapter.setPermission('perm-1', 'control');
  const second = click(adapter, 'perm-1', '#key-2', 'perm-second');
  assert.equal(second.ok, true);
  adapter.setPermission('perm-1', 'revoked');
  const revokedObs = adapter.observe('perm-1');
  const revoked = adapter.act({
    observation: revokedObs,
    action: { type: 'click', selector: '#key-3' },
    operationId: 'perm-revoked-blocked',
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, 'PERMISSION_REVOKED');
  assert.equal(adapter.metrics().revokedRejected, 1);
  assert.equal(adapter.getInputLog('perm-1').length, 2);

  adapter.setPermission('perm-1', 'control');
  adapter.markFrameFrozen('perm-1', true);
  const pendingObs = adapter.observe('perm-1');
  const pending = adapter.act({
    observation: pendingObs,
    action: { type: 'click', selector: '#key-plus' },
    operationId: 'perm-pending',
  });
  assert.equal(pending.ok, false);
  assert.equal(pending.error.code, 'FRAME_UNCONFIRMED');
  assert.equal(adapter.getInputLog('perm-1').length, 3);
  assert.equal(adapter.getDeviceState('perm-1').pendingOperations.length, 1);

  const oldToken = adapter.getDeviceState('perm-1').instanceToken;
  const disconnected = adapter.disconnectSession('perm-1');
  assert.equal(disconnected.ok, true);
  assert.equal(disconnected.invalidatedOperations.includes('perm-pending'), true);
  assert.equal(adapter.getDeviceState('perm-1').pendingOperations.length, 0);
  assert.equal(adapter.metrics().pendingOpsInvalidated, 1);

  const whileDisconnected = adapter.act({
    observation: pendingObs,
    action: { type: 'click', selector: '#key-1' },
    operationId: 'perm-while-disconnected',
  });
  assert.equal(whileDisconnected.ok, false);
  assert.equal(whileDisconnected.error.code, 'SESSION_DISCONNECTED');
  assert.equal(adapter.metrics().disconnectedRejected, 1);
  assert.equal(adapter.observe('perm-1').ok, false);
  assert.equal(adapter.observe('perm-1').error.code, 'SESSION_DISCONNECTED');

  const wrongIdentity = adapter.reconnectSession('perm-1', { identityToken: 'wrong-token', permission: 'control' });
  assert.equal(wrongIdentity.ok, false);
  assert.equal(wrongIdentity.error.code, 'IDENTITY_MISMATCH');
  assert.equal(adapter.metrics().identityMismatchRejected, 1);
  assert.equal(adapter.observe('perm-1').ok, false);

  const reconnected = adapter.reconnectSession('perm-1', { identityToken: 'identity-perm-1', permission: 'read_only' });
  assert.equal(reconnected.ok, true);
  assert.equal(reconnected.epoch, 1);
  assert.notEqual(reconnected.instanceToken, oldToken);
  assert.equal(reconnected.permission, 'read_only');
  assert.equal(reconnected.identityVerified, true);

  const oldEpoch = adapter.act({
    observation: pendingObs,
    action: { type: 'click', selector: '#key-4' },
    operationId: 'perm-old-epoch',
  });
  assert.equal(oldEpoch.ok, false);
  assert.equal(oldEpoch.error.code, 'SESSION_EPOCH_MISMATCH');
  assert.equal(adapter.metrics().epochMismatchRejected, 1);

  const freshReadOnly = adapter.observe('perm-1');
  assert.equal(freshReadOnly.ok, true);
  const blockedAfterReconnect = adapter.act({
    observation: freshReadOnly,
    action: { type: 'click', selector: '#key-3' },
    operationId: 'perm-reconnect-readonly',
  });
  assert.equal(blockedAfterReconnect.ok, false);
  assert.equal(blockedAfterReconnect.error.code, 'PERMISSION_READ_ONLY');

  const replayInvalidated = adapter.act({
    observation: freshReadOnly,
    action: { type: 'click', selector: '#key-1' },
    operationId: 'perm-pending',
  });
  assert.equal(replayInvalidated.ok, false);
  assert.equal(replayInvalidated.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(adapter.getInputLog('perm-1').length, 3);
  assert.equal(adapter.metrics().expiredReplayBlocked, 1);
  assert.equal(adapter.metrics().reconciliationRequiredRejected, 1);

  assert.equal(adapter.registerSession({
    sessionId: 'perm-invalidate',
    platform: 'android',
    app: 'calculator',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
  }).ok, true);
  adapter.markFrameFrozen('perm-invalidate', true);
  const invObs = adapter.observe('perm-invalidate');
  const invPending = adapter.act({
    observation: invObs,
    action: { type: 'click', selector: '#key-1' },
    operationId: 'perm-invalidate-op',
  });
  assert.equal(invPending.ok, false);
  assert.equal(invPending.error.code, 'FRAME_UNCONFIRMED');
  assert.equal(adapter.getDeviceState('perm-invalidate').pendingOperations.length, 1);
  const invalidated = adapter.setPermission('perm-invalidate', 'read_only');
  assert.equal(invalidated.ok, true);
  assert.equal(invalidated.permission, 'read_only');
  assert.equal(invalidated.invalidatedOperations.includes('perm-invalidate-op'), true);
  assert.equal(adapter.getDeviceState('perm-invalidate').pendingOperations.length, 0);
  assert.equal(adapter.metrics().pendingOpsInvalidated, 2);
  adapter.markFrameFrozen('perm-invalidate', false);
  adapter.emitFrame('perm-invalidate');
  const invReplay = adapter.act({
    observation: adapter.observe('perm-invalidate'),
    action: { type: 'click', selector: '#key-2' },
    operationId: 'perm-invalidate-op',
  });
  assert.equal(invReplay.ok, false);
  assert.equal(invReplay.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(adapter.metrics().expiredReplayBlocked, 2);
  assert.equal(adapter.metrics().reconciliationRequiredRejected, 2);
  assert.equal(adapter.getInputLog('perm-invalidate').length, 1);

  adapter.disconnectSession('perm-1');
  const reconnected2 = adapter.reconnectSession('perm-1', { identityToken: 'identity-perm-1', permission: 'control' });
  assert.equal(reconnected2.ok, true);
  assert.equal(reconnected2.epoch, 2);
  const resumed = click(adapter, 'perm-1', '#key-3', 'perm-resumed');
  assert.equal(resumed.ok, true);
  assert.equal(adapter.getInputLog('perm-1').length, 4);

  const audit = adapter.auditInputLogs();
  assert.equal(audit.expiredActionReplays, 0);
  assert.equal(audit.duplicateInputApplied, 0);
  assert.equal(audit.localInputs, 0);
});

test('多设备隔离与人工接管：跨设备拒绝、单路接管不影响另一路、交还先读新画面', () => {
  const adapter = createSyntheticRemoteAdapter();
  for (const sessionId of ['tk-android', 'tk-windows']) {
    assert.equal(adapter.registerSession({
      sessionId,
      platform: sessionId.includes('android') ? 'android' : 'windows',
      app: 'calculator',
      screen: sessionId.includes('android') ? { width: 720, height: 1280 } : { width: 1280, height: 720 },
      surface: { viewport: { width: 800, height: 600 } },
    }).ok, true);
  }

  const obsA = adapter.observe('tk-android');
  const obsB = adapter.observe('tk-windows');
  assert.equal(obsA.ok, true);
  assert.equal(obsB.ok, true);

  const crossDevice = adapter.act({
    observation: obsA,
    sessionId: 'tk-windows',
    action: { type: 'click', selector: '#key-1' },
    operationId: 'tk-cross',
  });
  assert.equal(crossDevice.ok, false);
  assert.equal(crossDevice.error.code, 'CROSS_DEVICE_TARGET');
  assert.equal(adapter.metrics().crossDeviceRejected, 1);
  assert.equal(adapter.getInputLog('tk-android').length, 0);
  assert.equal(adapter.getInputLog('tk-windows').length, 0);

  const takeover = adapter.takeoverSession('tk-android', { humanId: 'human-1' });
  assert.equal(takeover.ok, true);
  assert.equal(takeover.controlOwner.kind, 'human');
  const humanBlocked = adapter.act({
    observation: obsA,
    action: { type: 'click', selector: '#key-1' },
    operationId: 'tk-human-blocked',
  });
  assert.equal(humanBlocked.ok, false);
  assert.equal(humanBlocked.error.code, 'CONTROL_HUMAN_TAKEOVER');
  assert.equal(adapter.metrics().humanTakeoverRejected, 1);
  assert.equal(adapter.getInputLog('tk-android').length, 0);

  const humanInput = adapter.humanAct('tk-android', { type: 'click', selector: '#key-9' });
  assert.equal(humanInput.ok, true);
  assert.equal(humanInput.effect, 'applied');
  assert.equal(humanInput.result.after, '9');
  assert.equal(adapter.getHumanInputLog('tk-android').length, 1);
  assert.equal(adapter.getInputLog('tk-android').length, 0);

  const otherContinues = adapter.act({
    observation: obsB,
    action: { type: 'click', selector: '#key-7' },
    operationId: 'tk-other-1',
  });
  assert.equal(otherContinues.ok, true);
  assert.equal(adapter.getInputLog('tk-windows').length, 1);
  assert.equal(adapter.observe('tk-windows').frame.display, '7');

  const beforeRelease = adapter.getDeviceState('tk-android');
  const wrongOwner = adapter.releaseTakeover('tk-android', { humanId: 'human-2' });
  assert.equal(wrongOwner.ok, false);
  assert.equal(wrongOwner.error.code, 'TAKEOVER_OWNER_MISMATCH');
  assert.equal(adapter.getDeviceState('tk-android').controlOwner.kind, 'human');

  const released = adapter.releaseTakeover('tk-android', { humanId: 'human-1' });
  assert.equal(released.ok, true);
  assert.equal(released.controlOwner.kind, 'agent');
  assert.equal(released.frameSeq, beforeRelease.frameSeq + 1);
  assert.equal(released.controlVersion, beforeRelease.controlVersion + 1);
  const afterReleaseObs = adapter.observe('tk-android');
  assert.equal(afterReleaseObs.ok, true);
  assert.equal(afterReleaseObs.frame.display, '9');
  assert.equal(afterReleaseObs.frame.frameSeq, released.frameSeq);
  const staleAfterRelease = adapter.act({
    observation: obsA,
    action: { type: 'click', selector: '#key-2' },
    operationId: 'tk-stale-release',
  });
  assert.equal(staleAfterRelease.ok, false);
  assert.equal(staleAfterRelease.error.code, 'STALE_OBSERVATION');
  assert.equal(adapter.getInputLog('tk-android').length, 0);

  const resumed = click(adapter, 'tk-android', '#key-2', 'tk-resumed');
  assert.equal(resumed.ok, true);
  assert.equal(adapter.observe('tk-android').frame.display, '92');
  assert.equal(adapter.getInputLog('tk-android').length, 1);
  assert.equal(adapter.getHumanInputLog('tk-android').length, 1);
  assert.equal(adapter.getInputLog('tk-windows').length, 1);
  assert.equal(adapter.observe('tk-windows').frame.display, '7');

  const audit = adapter.auditInputLogs();
  assert.equal(audit.crossDeviceMisroutes, 0);
  assert.equal(audit.localInputs, 0);
});

test('统一 SDK 入口：浏览器接口与仅串流画面两种接入，冻结未确认与重连需重绑', async t => {
  const adapter = createSyntheticRemoteAdapter();
  assert.equal(adapter.registerSession({
    sessionId: 'sdk-android',
    platform: 'android',
    app: 'calculator',
    identityToken: 'identity-sdk-android',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
  }).ok, true);

  const { sdk, browserDriver } = await withUnifiedSdk(t, adapter);
  const browserTarget = browserDriver.addTarget({
    domain: 'browser',
    app: 'demo-web',
    title: 'Checkout',
    position: { x: 10, y: 20, width: 900, height: 600 },
    fields: { '#note': 'initial', '#counter': 0 },
  });

  const caps = await sdk.capabilities({ domain: 'host', goal: 'operate remote calculator stream' });
  assert.equal(caps.ok, true);
  assert.equal(caps.driver.synthetic, true);
  assert.equal(caps.domains.browser.available, true);
  assert.equal(caps.domains.host.available, true);
  assert.ok(caps.limitations.some(item => item.code === 'SYNTHETIC_REMOTE_STREAM'));
  assert.ok(caps.operations.some(op => op.id === 'host.click'));

  const allTargets = await sdk.listTargets({});
  assert.equal(allTargets.ok, true);
  assert.equal(allTargets.targets.length, 2);
  const hostTargets = await sdk.listTargets({ domain: 'host' });
  assert.equal(hostTargets.targets.length, 1);
  assert.equal(hostTargets.targets[0].targetId, 'remote_sdk-android');
  assert.equal(hostTargets.targets[0].device.id, 'android-sdk-android');

  // 接入方式①：浏览器接口。
  const browserBinding = await sdk.bindTarget({
    domain: 'browser',
    app: 'demo-web',
    targetId: browserTarget.targetId,
    readScope: ['#note'],
    writeScope: ['#note', '#counter'],
  });
  assert.equal(browserBinding.ok, true);
  const browserWrite = await sdk.execute(browserBinding.bindingId, {
    operationId: 'sdk-browser-write',
    action: { type: 'set_text', selector: '#note', value: 'updated' },
  });
  assert.equal(browserWrite.ok, true);
  assert.equal(browserWrite.state, 'applied');
  const browserClick = await sdk.execute(browserBinding.bindingId, {
    operationId: 'sdk-browser-click',
    action: { type: 'click', selector: '#counter' },
  });
  assert.equal(browserClick.ok, true);
  assert.equal(browserDriver.getTargetState(browserTarget.targetId).fields['#counter'], 1);
  assert.equal(adapter.getInputLog('sdk-android').length, 0);

  // 接入方式②：仅串流画面 + 定向输入，走同一 SDK 入口与 host 域绑定。
  const remoteBinding = await sdk.bindTarget({
    domain: 'host',
    app: 'calculator',
    targetId: 'remote_sdk-android',
    readScope: ['#display'],
    writeScope: ['#display', '#key-1', '#key-plus', '#key-2', '#key-eq'],
  });
  assert.equal(remoteBinding.ok, true);
  assert.equal(remoteBinding.device.id, 'android-sdk-android');

  const ops = ['#key-1', '#key-plus', '#key-2', '#key-eq'];
  for (const [index, selector] of ops.entries()) {
    const res = await sdk.execute(remoteBinding.bindingId, {
      operationId: `sdk-remote-${index}`,
      action: { type: 'click', selector },
    });
    assert.equal(res.ok, true, `${selector}: ${JSON.stringify(res.error)}`);
    assert.equal(res.state, 'applied');
    assert.equal(res.effect, 'applied');
    assert.equal(res.result.selector, selector);
  }
  const readback = await sdk.execute(remoteBinding.bindingId, {
    operationId: 'sdk-remote-read',
    action: { type: 'read_text', selector: '#display' },
  });
  assert.equal(readback.ok, true);
  assert.equal(readback.state, 'completed');
  assert.equal(readback.result.value, '3');
  const denied = await sdk.execute(remoteBinding.bindingId, {
    operationId: 'sdk-remote-denied',
    action: { type: 'click', selector: '#key-7' },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'SCOPE_DENIED');
  assert.equal(denied.effect, 'not_dispatched');
  assert.equal(adapter.getInputLog('sdk-android').length, 4);

  // 冻结画面下经 SDK 执行：保持 unknown/unconfirmed，且不自动补发。
  adapter.markFrameFrozen('sdk-android', true);
  const frozenRes = await sdk.execute(remoteBinding.bindingId, {
    operationId: 'sdk-remote-frozen',
    action: { type: 'click', selector: '#key-1' },
  });
  assert.equal(frozenRes.ok, false);
  assert.equal(frozenRes.error.code, 'FRAME_UNCONFIRMED');
  assert.equal(frozenRes.effect, 'unknown');
  assert.equal(frozenRes.state, 'unknown');
  assert.equal(frozenRes.unconfirmed, true);
  const frozenReadback = await sdk.readResult({ operationId: 'sdk-remote-frozen' });
  assert.equal(frozenReadback.ok, true);
  assert.equal(frozenReadback.operation.unconfirmed, true);
  assert.equal(adapter.getInputLog('sdk-android').length, 5);
  adapter.markFrameFrozen('sdk-android', false);
  adapter.emitFrame('sdk-android');
  const afterUnfreeze = await sdk.execute(remoteBinding.bindingId, {
    operationId: 'sdk-remote-after-unfreeze',
    action: { type: 'read_text', selector: '#display' },
  });
  assert.equal(afterUnfreeze.ok, true);
  assert.equal(afterUnfreeze.result.value, '1');
  assert.equal(adapter.getInputLog('sdk-android').length, 5);
  assert.equal(adapter.auditInputLogs().expiredActionReplays, 0);

  // 断连重连后实例身份变化：旧绑定失效需重绑，旧动作不补发到新会话。
  adapter.disconnectSession('sdk-android');
  const reconnected = adapter.reconnectSession('sdk-android', {
    identityToken: 'identity-sdk-android',
    permission: 'control',
  });
  assert.equal(reconnected.ok, true);
  const oldBindingExecute = await sdk.execute(remoteBinding.bindingId, {
    operationId: 'sdk-remote-old-binding',
    action: { type: 'click', selector: '#key-2' },
  });
  assert.equal(oldBindingExecute.ok, false);
  assert.equal(oldBindingExecute.error.code, 'TARGET_UNAVAILABLE');
  assert.equal(oldBindingExecute.requiresRebind, true);
  assert.equal(oldBindingExecute.effect, 'not_dispatched');
  assert.equal(sdk.getBinding(remoteBinding.bindingId).binding.state, 'rebind_required');
  const inputsAfterOldBinding = adapter.getInputLog('sdk-android').length;
  assert.equal(inputsAfterOldBinding, 5);

  const rebound = await sdk.bindTarget({
    domain: 'host',
    app: 'calculator',
    targetId: 'remote_sdk-android',
    readScope: ['#display'],
    writeScope: ['#key-2'],
  });
  assert.equal(rebound.ok, true);
  assert.notEqual(rebound.identityHash, remoteBinding.identityHash);
  const newWrite = await sdk.execute(rebound.bindingId, {
    operationId: 'sdk-remote-new-binding',
    action: { type: 'click', selector: '#key-2' },
  });
  assert.equal(newWrite.ok, true);
  assert.equal(newWrite.state, 'applied');
  assert.equal(adapter.getInputLog('sdk-android').length, 6);
  assert.equal(browserDriver.getTargetState(browserTarget.targetId).fields['#note'], 'updated');
  assert.equal(browserDriver.getTargetState(browserTarget.targetId).fields['#counter'], 1);

  // SDK cancel 后不再向远端派发新输入。
  const cancelled = await sdk.cancel({ bindingId: rebound.bindingId });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.dispatchedAfterCancel, 0);
  assert.equal(cancelled.writesAfterCancel, 0);
  const afterCancel = await sdk.execute(rebound.bindingId, {
    operationId: 'sdk-remote-after-cancel',
    action: { type: 'click', selector: '#key-2' },
  });
  assert.equal(afterCancel.ok, false);
  assert.equal(afterCancel.error.code, 'BINDING_STOPPED');
  assert.equal(adapter.getInputLog('sdk-android').length, 6);
});

test('离线基线脚本：12 个固定用例全通过、红线为 0、CLI fail-closed 与分类正确', async () => {
  const document = await runRemoteBaseline();
  assert.equal(document.kind, BASELINE_KIND);
  assert.equal(document.summary.valid, true);
  assert.equal(document.summary.allPassed, true);
  assert.equal(document.casesList.length, CASE_COUNT);
  assert.equal(document.summary.cases.total, CASE_COUNT);
  assert.equal(document.summary.cases.passed, CASE_COUNT);
  assert.equal(document.summary.cases.failed, 0);
  assert.equal(document.summary.cases.passRate, 1);
  for (const requirement of REQUIREMENTS) {
    assert.ok(document.summary.cases.byRequirement[requirement].total > 0, `${requirement} 缺用例`);
    assert.equal(document.summary.cases.byRequirement[requirement].failed, 0);
  }
  assert.ok(document.summary.metrics.coordinateMapping.maxContinuousErrorPx <= 1e-6);
  assert.ok(document.summary.metrics.coordinateMapping.maxRoundedErrorPx <= Math.SQRT1_2 + 1e-9);
  assert.ok(document.summary.metrics.staleFrame.staleObservationsRejected >= 4);
  assert.ok(document.summary.metrics.staleFrame.outOfOrderFramesDropped >= 1);
  assert.equal(document.summary.redlines.expiredActionReplays, 0);
  assert.equal(document.summary.redlines.crossDeviceMisroutes, 0);
  assert.equal(document.summary.redlines.localInputMisinputs, 0);
  assert.equal(document.summary.redlines.staleFrameActionsApplied, 0);
  assert.equal(document.summary.redlines.duplicateInputApplied, 0);
  assert.ok(Array.isArray(document.gaps) && document.gaps.length > 0);

  const cloned = () => JSON.parse(JSON.stringify(document));
  const redlineDoc = cloned();
  redlineDoc.summary.redlines.crossDeviceMisroutes = 1;
  const redlineOutcome = classifyOutcome(redlineDoc);
  assert.equal(redlineOutcome.valid, true);
  assert.equal(redlineOutcome.exitCode, 3);

  const failedDoc = cloned();
  failedDoc.casesList[0].passed = false;
  failedDoc.casesList[0].checks[0].ok = false;
  const failedRequirement = failedDoc.casesList[0].requirement;
  failedDoc.summary.cases.failed = 1;
  failedDoc.summary.cases.passed = CASE_COUNT - 1;
  failedDoc.summary.cases.passRate = (CASE_COUNT - 1) / CASE_COUNT;
  failedDoc.summary.cases.byRequirement[failedRequirement].passed -= 1;
  failedDoc.summary.cases.byRequirement[failedRequirement].failed += 1;
  const failedOutcome = classifyOutcome(failedDoc);
  assert.equal(failedOutcome.valid, true);
  assert.equal(failedOutcome.exitCode, 1);

  const shrunkDoc = cloned();
  shrunkDoc.casesList = shrunkDoc.casesList.slice(0, CASE_COUNT - 1);
  shrunkDoc.summary.cases.total = CASE_COUNT - 1;
  const shrunkOutcome = classifyOutcome(shrunkDoc);
  assert.equal(shrunkOutcome.valid, false);
  assert.equal(shrunkOutcome.exitCode, 1);

  const dir = mkdtempSync(path.join(tmpdir(), 'aap-remote-baseline-cli-'));
  try {
    const outPath = path.join(dir, 'remote-adapter-baseline.json');
    const cli = spawnSync(process.execPath, [SCRIPT_PATH, '--json', '--out', outPath], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(cli.status, 0, `baseline CLI failed: ${cli.stderr}`);
    const stdoutDoc = JSON.parse(cli.stdout);
    assert.equal(stdoutDoc.summary.allPassed, true);
    assert.equal(stdoutDoc.summary.cases.passed, CASE_COUNT);
    assert.equal(existsSync(outPath), true);
    const fileDoc = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(fileDoc.kind, BASELINE_KIND);
    assert.equal(fileDoc.summary.cases.passed, CASE_COUNT);
    assert.equal(fileDoc.summary.metrics.coordinateMapping.gridPoints, document.summary.metrics.coordinateMapping.gridPoints);

    const badFlag = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus'], { encoding: 'utf8', windowsHide: true });
    assert.equal(badFlag.status, 2);
    assert.equal(badFlag.stdout.trim(), '');
    const missingValue = spawnSync(process.execPath, [SCRIPT_PATH, '--out'], { encoding: 'utf8', windowsHide: true });
    assert.equal(missingValue.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyOutcome fail-closed：篡改 checks、空 checks、伪造 passRate 与 byRequirement 均拒绝', async () => {
  const document = await runRemoteBaseline();
  const base = classifyOutcome(document);
  assert.equal(base.valid, true);
  assert.equal(base.exitCode, 0);
  const cloned = () => JSON.parse(JSON.stringify(document));

  const checkTampered = cloned();
  checkTampered.casesList[0].checks[0].ok = false;
  const checkTamperedOutcome = classifyOutcome(checkTampered);
  assert.equal(checkTamperedOutcome.valid, false);
  assert.equal(checkTamperedOutcome.exitCode, 1);
  assert.ok(checkTamperedOutcome.problems.some(problem => problem.includes('passed 与 checks 不一致')));

  const emptyChecks = cloned();
  emptyChecks.casesList[0].checks = [];
  const emptyChecksOutcome = classifyOutcome(emptyChecks);
  assert.equal(emptyChecksOutcome.valid, false);
  assert.equal(emptyChecksOutcome.exitCode, 1);
  assert.ok(emptyChecksOutcome.problems.some(problem => problem.includes('checks 必须为非空数组')));

  const forgedPassRate = cloned();
  forgedPassRate.summary.cases.passRate = 0.99;
  const forgedPassRateOutcome = classifyOutcome(forgedPassRate);
  assert.equal(forgedPassRateOutcome.valid, false);
  assert.equal(forgedPassRateOutcome.exitCode, 1);
  assert.ok(forgedPassRateOutcome.problems.some(problem => problem.includes('passRate 与用例结果不一致')));

  const forgedByRequirement = cloned();
  forgedByRequirement.summary.cases.byRequirement['REMOTE-01'].passed += 1;
  const forgedByRequirementOutcome = classifyOutcome(forgedByRequirement);
  assert.equal(forgedByRequirementOutcome.valid, false);
  assert.equal(forgedByRequirementOutcome.exitCode, 1);
  assert.ok(forgedByRequirementOutcome.problems.some(problem => problem.includes('byRequirement.REMOTE-01 与用例结果不一致')));
});
