import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';

import {
  DUAL_ANDROID_SESSION_ID,
  DUAL_CALCULATOR_SELECTORS,
  DUAL_INSTANCE_GAPS,
  DUAL_INSTANCE_VERSION,
  DUAL_WINDOWS_SESSION_ID,
  createDualInstanceAdapters,
  createParallelDualRemoteInstances,
  runDualInstanceSample,
} from '../examples/remote-adapter/dual-instance.mjs';
import * as remoteAdapterIndex from '../examples/remote-adapter/index.mjs';
import {
  BASELINE_KIND,
  CASE_COUNT,
  classifyOutcome,
  runRemoteBaseline,
} from '../scripts/okr-remote-adapter-baseline.mjs';

function click(selector, operationId) {
  return { operationId, action: { type: 'click', selector } };
}

function read(operationId) {
  return { operationId, action: { type: 'read_text', selector: '#display' } };
}

test('双独立 SDK 实例与双独立合成设备：适配器、SDK、数据目录与会话绑定彼此隔离', async () => {
  const adapters = createDualInstanceAdapters();
  assert.notEqual(adapters.android.adapter, adapters.windows.adapter);
  assert.deepEqual(adapters.android.adapter.listSessions().map(item => item.sessionId), [DUAL_ANDROID_SESSION_ID]);
  assert.deepEqual(adapters.windows.adapter.listSessions().map(item => item.sessionId), [DUAL_WINDOWS_SESSION_ID]);

  assert.equal(typeof remoteAdapterIndex.createDualInstanceAdapters, 'function');
  assert.equal(typeof remoteAdapterIndex.createParallelDualRemoteInstances, 'function');
  assert.equal(typeof remoteAdapterIndex.runDualInstanceSample, 'function');
  assert.deepEqual(remoteAdapterIndex.DUAL_CALCULATOR_SELECTORS, DUAL_CALCULATOR_SELECTORS);

  const instances = await createParallelDualRemoteInstances();
  const dataDirs = [instances.android.dataDir, instances.windows.dataDir];
  try {
    assert.deepEqual(instances.independence(), {
      distinctAdapters: true,
      distinctSdks: true,
      distinctDataDirs: true,
      distinctBindings: true,
      distinctSessions: true,
      distinctTargets: true,
      distinctDevices: true,
      distinctAgents: true,
    });
    assert.notEqual(instances.android.adapter, instances.windows.adapter);
    assert.notEqual(instances.android.sdk, instances.windows.sdk);
    assert.notEqual(instances.android.dataDir, instances.windows.dataDir);
    assert.notEqual(instances.android.bindingId, instances.windows.bindingId);
    assert.equal(instances.android.targetId, `remote_${DUAL_ANDROID_SESSION_ID}`);
    assert.equal(instances.windows.targetId, `remote_${DUAL_WINDOWS_SESSION_ID}`);
    assert.equal(instances.android.deviceId, `android-${DUAL_ANDROID_SESSION_ID}`);
    assert.equal(instances.windows.deviceId, `windows-${DUAL_WINDOWS_SESSION_ID}`);
    assert.deepEqual(instances.android.adapter.listSessions().map(item => item.sessionId), [DUAL_ANDROID_SESSION_ID]);
    assert.deepEqual(instances.windows.adapter.listSessions().map(item => item.sessionId), [DUAL_WINDOWS_SESSION_ID]);
    const androidTargets = await instances.android.sdk.listTargets({ domain: 'host' });
    const windowsTargets = await instances.windows.sdk.listTargets({ domain: 'host' });
    assert.deepEqual(androidTargets.targets.map(item => item.targetId), [instances.android.targetId]);
    assert.deepEqual(windowsTargets.targets.map(item => item.targetId), [instances.windows.targetId]);
  } finally {
    await instances.close();
  }
  for (const dir of dataDirs) assert.equal(existsSync(dir), false);
});

test('双路并行执行：安卓与 Windows 计算器结果正确、并发重叠且串线为 0', async () => {
  const instances = await createParallelDualRemoteInstances();
  try {
    const parallel = await instances.executeParallel({
      android: [
        click('#key-1', 'dual-par-android-1'),
        click('#key-2', 'dual-par-android-2'),
        click('#key-plus', 'dual-par-android-3'),
        click('#key-3', 'dual-par-android-4'),
        click('#key-0', 'dual-par-android-5'),
        click('#key-eq', 'dual-par-android-6'),
        read('dual-par-android-read'),
      ],
      windows: [
        click('#key-7', 'dual-par-windows-1'),
        click('#key-times', 'dual-par-windows-2'),
        click('#key-8', 'dual-par-windows-3'),
        click('#key-eq', 'dual-par-windows-4'),
        read('dual-par-windows-read'),
      ],
    });
    assert.ok(parallel.peakInFlight >= 2, `两路未真正并发：peakInFlight=${parallel.peakInFlight}`);
    assert.equal(parallel.android.length, 7);
    assert.equal(parallel.windows.length, 5);
    assert.ok(parallel.android.slice(0, 6).every(result => result.ok && result.state === 'applied'));
    assert.ok(parallel.windows.slice(0, 4).every(result => result.ok && result.state === 'applied'));
    assert.equal(parallel.android[6].ok, true);
    assert.equal(parallel.android[6].result.value, '42');
    assert.equal(parallel.windows[4].ok, true);
    assert.equal(parallel.windows[4].result.value, '56');

    const androidLog = instances.android.adapter.getInputLog(DUAL_ANDROID_SESSION_ID);
    const windowsLog = instances.windows.adapter.getInputLog(DUAL_WINDOWS_SESSION_ID);
    assert.equal(androidLog.length, 6);
    assert.equal(windowsLog.length, 4);
    assert.ok(androidLog.every(entry => entry.sessionId === DUAL_ANDROID_SESSION_ID
      && entry.deviceId === instances.android.deviceId
      && entry.targetId === instances.android.targetId
      && entry.observationSessionId === DUAL_ANDROID_SESSION_ID
      && entry.targetKind === 'remote-session'
      && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 720
      && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 1280));
    assert.ok(windowsLog.every(entry => entry.sessionId === DUAL_WINDOWS_SESSION_ID
      && entry.deviceId === instances.windows.deviceId
      && entry.targetId === instances.windows.targetId
      && entry.observationSessionId === DUAL_WINDOWS_SESSION_ID
      && entry.targetKind === 'remote-session'
      && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 1280
      && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 720));
    assert.equal(instances.android.adapter.getInputLog(DUAL_WINDOWS_SESSION_ID).length, 0);
    assert.equal(instances.windows.adapter.getInputLog(DUAL_ANDROID_SESSION_ID).length, 0);

    const audit = instances.audit();
    assert.equal(audit.misroutedInputs, 0);
    assert.equal(audit.foreignSessionInputs, 0);
    assert.equal(audit.totalInputs, 10);
    for (const value of Object.values(audit.redlines)) assert.equal(value, 0);
  } finally {
    await instances.close();
  }
});

test('人工接管只停对应一路：被接管路输入必须失败，Windows 并行继续完成且不受影响', async () => {
  const instances = await createParallelDualRemoteInstances();
  try {
    const initial = await instances.executeParallel({
      android: [
        click('#key-1', 'dual-take-android-init-1'),
        click('#key-2', 'dual-take-android-init-2'),
        click('#key-plus', 'dual-take-android-init-3'),
        click('#key-3', 'dual-take-android-init-4'),
        click('#key-0', 'dual-take-android-init-5'),
        click('#key-eq', 'dual-take-android-init-6'),
      ],
      windows: [
        click('#key-7', 'dual-take-windows-init-1'),
        click('#key-times', 'dual-take-windows-init-2'),
        click('#key-8', 'dual-take-windows-init-3'),
        click('#key-eq', 'dual-take-windows-init-4'),
      ],
    });
    assert.ok(initial.android.every(result => result.ok));
    assert.ok(initial.windows.every(result => result.ok));
    assert.equal(instances.android.adapter.observe(DUAL_ANDROID_SESSION_ID).frame.display, '42');
    assert.equal(instances.windows.adapter.observe(DUAL_WINDOWS_SESSION_ID).frame.display, '56');

    const windowsBefore = instances.windows.adapter.getDeviceState(DUAL_WINDOWS_SESSION_ID);
    const takeover = instances.takeover('android', { humanId: 'human-dual-1' });
    assert.equal(takeover.ok, true);
    assert.equal(takeover.controlOwner.kind, 'human');
    assert.equal(takeover.controlOwner.humanId, 'human-dual-1');
    const androidState = instances.android.adapter.getDeviceState(DUAL_ANDROID_SESSION_ID);
    assert.equal(androidState.controlOwner.kind, 'human');
    const windowsAfter = instances.windows.adapter.getDeviceState(DUAL_WINDOWS_SESSION_ID);
    assert.equal(windowsAfter.controlOwner.kind, 'agent');
    assert.equal(windowsAfter.controlVersion, windowsBefore.controlVersion);

    const wrongLaneHuman = instances.windows.adapter.humanAct(DUAL_WINDOWS_SESSION_ID, {
      type: 'click',
      selector: '#key-9',
    });
    assert.equal(wrongLaneHuman.ok, false);
    assert.equal(wrongLaneHuman.error.code, 'NOT_TAKEN_OVER');

    const parallel = await instances.executeParallel({
      android: [click('#key-1', 'dual-takeover-android-blocked')],
      windows: [
        click('#key-plus', 'dual-takeover-windows-1'),
        click('#key-1', 'dual-takeover-windows-2'),
        click('#key-eq', 'dual-takeover-windows-3'),
        read('dual-takeover-windows-read'),
      ],
    });
    assert.equal(parallel.android.length, 1);
    assert.equal(parallel.android[0].ok, false);
    assert.equal(parallel.android[0].error.code, 'CONTROL_HUMAN_TAKEOVER');
    assert.equal(parallel.android[0].effect, 'not_dispatched');
    assert.ok(parallel.windows.slice(0, 3).every(result => result.ok && result.state === 'applied'));
    assert.equal(parallel.windows[3].ok, true);
    assert.equal(parallel.windows[3].result.value, '57');

    const human = instances.humanAct('android', { type: 'click', selector: '#key-9' });
    assert.equal(human.ok, true);
    assert.equal(human.result.after, '9');
    assert.equal(instances.android.adapter.getHumanInputLog(DUAL_ANDROID_SESSION_ID).length, 1);
    assert.equal(instances.android.adapter.getInputLog(DUAL_ANDROID_SESSION_ID).length, 6);
    assert.equal(instances.windows.adapter.getInputLog(DUAL_WINDOWS_SESSION_ID).length, 7);
    assert.equal(instances.android.adapter.getHumanInputLog(DUAL_ANDROID_SESSION_ID)[0].after, '9');
    assert.equal(instances.windows.adapter.observe(DUAL_WINDOWS_SESSION_ID).frame.display, '57');

    const audit = instances.audit();
    assert.equal(audit.redlines.unapprovedTakeoverInputs, 0);
    assert.equal(audit.redlines.crossDeviceMisroutes, 0);
    assert.equal(audit.misroutedInputs, 0);
    assert.equal(audit.foreignSessionInputs, 0);
  } finally {
    await instances.close();
  }
});

test('交还后未先读新帧必须失败：旧观察被 STALE_OBSERVATION 拒绝，读取新帧后可继续', async () => {
  const instances = await createParallelDualRemoteInstances();
  try {
    const setup = await instances.executeParallel({
      android: [
        click('#key-1', 'dual-release-android-init-1'),
        click('#key-2', 'dual-release-android-init-2'),
        click('#key-plus', 'dual-release-android-init-3'),
        click('#key-3', 'dual-release-android-init-4'),
        click('#key-0', 'dual-release-android-init-5'),
        click('#key-eq', 'dual-release-android-init-6'),
      ],
      windows: [click('#key-7', 'dual-release-windows-init-1')],
    });
    assert.ok(setup.android.every(result => result.ok));
    assert.ok(setup.windows.every(result => result.ok));

    assert.equal(instances.takeover('android', { humanId: 'human-dual-2' }).ok, true);
    const human = instances.humanAct('android', { type: 'click', selector: '#key-9' });
    assert.equal(human.ok, true);
    const obsBeforeRelease = instances.observe('android');
    assert.equal(obsBeforeRelease.ok, true);

    const wrongOwner = instances.releaseTakeover('android', { humanId: 'human-other' });
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.error.code, 'TAKEOVER_OWNER_MISMATCH');
    const stateBeforeRelease = instances.android.adapter.getDeviceState(DUAL_ANDROID_SESSION_ID);
    const released = instances.releaseTakeover('android', { humanId: 'human-dual-2' });
    assert.equal(released.ok, true);
    assert.equal(released.controlOwner.kind, 'agent');
    assert.equal(released.frameSeq, stateBeforeRelease.frameSeq + 1);
    assert.equal(released.controlVersion, stateBeforeRelease.controlVersion + 1);

    const stale = instances.submitWithObservation('android', obsBeforeRelease, {
      operationId: 'dual-stale-after-release',
      action: { type: 'click', selector: '#key-5' },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'STALE_OBSERVATION');
    assert.equal(stale.effect, 'not_dispatched');
    assert.equal(instances.android.adapter.getInputLog(DUAL_ANDROID_SESSION_ID).length, 6);

    const freshObservation = instances.observe('android');
    assert.equal(freshObservation.ok, true);
    assert.equal(freshObservation.frame.frameSeq, released.frameSeq);
    assert.equal(freshObservation.frame.display, '9');
    assert.equal(freshObservation.controlVersion, released.controlVersion);

    const readAfterRelease = await instances.execute('android', read('dual-release-read'));
    assert.equal(readAfterRelease.ok, true);
    assert.equal(readAfterRelease.result.value, '9');
    const resumed = await instances.execute('android', click('#key-5', 'dual-release-resume'));
    assert.equal(resumed.ok, true);
    assert.equal(resumed.state, 'applied');
    const finalRead = await instances.execute('android', read('dual-release-final-read'));
    assert.equal(finalRead.ok, true);
    assert.equal(finalRead.result.value, '95');
    assert.equal(instances.android.adapter.getInputLog(DUAL_ANDROID_SESSION_ID).length, 7);
    assert.equal(instances.android.adapter.getHumanInputLog(DUAL_ANDROID_SESSION_ID).length, 1);
    assert.equal(instances.windows.adapter.getInputLog(DUAL_WINDOWS_SESSION_ID).length, 1);

    const audit = instances.audit();
    assert.equal(audit.redlines.staleFrameActionsApplied, 0);
    assert.equal(audit.misroutedInputs, 0);
    assert.equal(audit.foreignSessionInputs, 0);
  } finally {
    await instances.close();
  }
});

test('跨实例串线必须失败：跨设备会话、外部观察、外部绑定与外部目标全部拒绝且零输入', async () => {
  const instances = await createParallelDualRemoteInstances();
  try {
    const obsAndroid = instances.observe('android');
    const obsWindows = instances.observe('windows');
    assert.equal(obsAndroid.ok, true);
    assert.equal(obsWindows.ok, true);

    const crossWithinAdapter = instances.android.adapter.act({
      observation: obsAndroid,
      sessionId: DUAL_WINDOWS_SESSION_ID,
      action: { type: 'click', selector: '#key-9' },
      operationId: 'dual-cross-session',
    });
    assert.equal(crossWithinAdapter.ok, false);
    assert.equal(crossWithinAdapter.error.code, 'CROSS_DEVICE_TARGET');

    const androidAdapterGotWindowsObs = instances.android.adapter.act({
      observation: obsWindows,
      sessionId: DUAL_ANDROID_SESSION_ID,
      action: { type: 'click', selector: '#key-9' },
      operationId: 'dual-cross-obs-android',
    });
    assert.equal(androidAdapterGotWindowsObs.ok, false);
    assert.equal(androidAdapterGotWindowsObs.error.code, 'OBSERVATION_NOT_FOUND');

    const windowsAdapterGotAndroidObs = instances.windows.adapter.act({
      observation: obsAndroid,
      sessionId: DUAL_WINDOWS_SESSION_ID,
      action: { type: 'click', selector: '#key-9' },
      operationId: 'dual-cross-obs-windows',
    });
    assert.equal(windowsAdapterGotAndroidObs.ok, false);
    assert.equal(windowsAdapterGotAndroidObs.error.code, 'OBSERVATION_NOT_FOUND');

    const foreignBind = await instances.windows.sdk.bindTarget({
      domain: 'host',
      app: 'calculator',
      readScope: ['#display'],
      writeScope: [...DUAL_CALCULATOR_SELECTORS],
      targetId: instances.android.targetId,
    });
    assert.equal(foreignBind.ok, false);
    assert.equal(foreignBind.error.code, 'TARGET_NOT_FOUND');

    const foreignExecute = await instances.windows.sdk.execute(
      instances.android.bindingId,
      click('#key-9', 'dual-cross-bind'),
    );
    assert.equal(foreignExecute.ok, false);
    assert.equal(foreignExecute.error.code, 'BINDING_NOT_FOUND');
    assert.equal(foreignExecute.effect, 'not_dispatched');

    assert.equal(instances.android.adapter.getInputLog(DUAL_ANDROID_SESSION_ID).length, 0);
    assert.equal(instances.windows.adapter.getInputLog(DUAL_WINDOWS_SESSION_ID).length, 0);
    assert.ok(instances.android.adapter.metrics().crossDeviceRejected >= 1);
    const audit = instances.audit();
    assert.equal(audit.misroutedInputs, 0);
    assert.equal(audit.foreignSessionInputs, 0);
    assert.equal(audit.totalInputs, 0);
    for (const value of Object.values(audit.redlines)) assert.equal(value, 0);
  } finally {
    await instances.close();
  }
});

test('双独立实例样例与基线兼容：12/12 保持、dualInstance 全通过、篡改 fail-closed', async () => {
  const sample = await runDualInstanceSample();
  assert.equal(sample.passed, true);
  assert.ok(sample.checks.length > 0);
  assert.ok(sample.checks.every(item => item.ok === true));
  assert.equal(sample.metrics.parallel.androidResult, '42');
  assert.equal(sample.metrics.parallel.windowsResult, '56');
  assert.ok(sample.metrics.parallel.peakInFlight >= 2);
  assert.equal(sample.metrics.takeover.androidBlockedCode, 'CONTROL_HUMAN_TAKEOVER');
  assert.equal(sample.metrics.takeover.windowsContinuedResult, '57');
  assert.equal(sample.metrics.takeover.staleAfterReleaseCode, 'STALE_OBSERVATION');
  assert.equal(sample.metrics.takeover.resumedDisplay, '95');
  assert.equal(sample.metrics.audit.misroutedInputs, 0);
  assert.equal(sample.metrics.audit.foreignSessionInputs, 0);
  for (const value of Object.values(sample.redlines)) assert.equal(value, 0);
  assert.ok(sample.gaps.some(item => item.includes('合成') && item.includes('真实 AD')));

  const document = await runRemoteBaseline();
  assert.equal(document.kind, BASELINE_KIND);
  assert.equal(CASE_COUNT, 12);
  assert.equal(document.casesList.length, 12);
  assert.equal(document.summary.cases.passed, 12);
  assert.equal(document.summary.cases.failed, 0);
  assert.equal(document.dualInstance.passed, true);
  assert.equal(document.summary.dualInstance.passed, true);
  assert.equal(document.summary.dualInstance.checksTotal, document.dualInstance.checks.length);
  assert.equal(document.summary.dualInstance.checksPassed, document.dualInstance.checks.length);
  const baseOutcome = classifyOutcome(document);
  assert.equal(baseOutcome.valid, true);
  assert.equal(baseOutcome.exitCode, 0);

  const cloned = () => JSON.parse(JSON.stringify(document));
  const failedCheck = cloned();
  failedCheck.dualInstance.checks[0].ok = false;
  const failedCheckOutcome = classifyOutcome(failedCheck);
  assert.equal(failedCheckOutcome.valid, false);
  assert.equal(failedCheckOutcome.exitCode, 1);

  const forgedPassed = cloned();
  forgedPassed.dualInstance.checks[0].ok = false;
  forgedPassed.dualInstance.passed = true;
  const forgedPassedOutcome = classifyOutcome(forgedPassed);
  assert.equal(forgedPassedOutcome.valid, false);
  assert.equal(forgedPassedOutcome.exitCode, 1);

  const redline = cloned();
  redline.dualInstance.redlines.crossDeviceMisroutes = 1;
  redline.summary.dualInstance.redlines.crossDeviceMisroutes = 1;
  const redlineOutcome = classifyOutcome(redline);
  assert.equal(redlineOutcome.valid, true);
  assert.equal(redlineOutcome.exitCode, 3);

  const extraRedline = cloned();
  extraRedline.dualInstance.redlines.misroutedInputs = 1;
  extraRedline.summary.dualInstance.redlines.misroutedInputs = 1;
  const extraRedlineOutcome = classifyOutcome(extraRedline);
  assert.equal(extraRedlineOutcome.valid, true);
  assert.equal(extraRedlineOutcome.exitCode, 3);

  const inconsistentRedline = cloned();
  inconsistentRedline.dualInstance.redlines.crossDeviceMisroutes = 1;
  const inconsistentRedlineOutcome = classifyOutcome(inconsistentRedline);
  assert.equal(inconsistentRedlineOutcome.valid, false);
  assert.equal(inconsistentRedlineOutcome.exitCode, 1);

  const emptyChecks = cloned();
  emptyChecks.dualInstance.checks = [];
  const emptyChecksOutcome = classifyOutcome(emptyChecks);
  assert.equal(emptyChecksOutcome.valid, false);
  assert.equal(emptyChecksOutcome.exitCode, 1);

  const summaryMismatch = cloned();
  summaryMismatch.summary.dualInstance.checksPassed = 0;
  const summaryMismatchOutcome = classifyOutcome(summaryMismatch);
  assert.equal(summaryMismatchOutcome.valid, false);
  assert.equal(summaryMismatchOutcome.exitCode, 1);
});

test('复核整改 Major-1：删除 dualInstance / summary.dualInstance / 补充红线均 fail-closed', async () => {
  const document = await runRemoteBaseline();
  const cloned = () => JSON.parse(JSON.stringify(document));

  const missingDual = cloned();
  delete missingDual.dualInstance;
  const missingDualOutcome = classifyOutcome(missingDual);
  assert.equal(missingDualOutcome.valid, false);
  assert.equal(missingDualOutcome.exitCode, 1);
  assert.ok(missingDualOutcome.problems.some(problem => problem.includes('dualInstance')));

  const missingSummary = cloned();
  delete missingSummary.summary.dualInstance;
  const missingSummaryOutcome = classifyOutcome(missingSummary);
  assert.equal(missingSummaryOutcome.valid, false);
  assert.equal(missingSummaryOutcome.exitCode, 1);
  assert.ok(missingSummaryOutcome.problems.some(problem => problem.includes('summary.dualInstance')));

  const droppedBothExtras = cloned();
  delete droppedBothExtras.dualInstance.redlines.misroutedInputs;
  delete droppedBothExtras.dualInstance.redlines.foreignSessionInputs;
  delete droppedBothExtras.summary.dualInstance.redlines.misroutedInputs;
  delete droppedBothExtras.summary.dualInstance.redlines.foreignSessionInputs;
  const droppedBothOutcome = classifyOutcome(droppedBothExtras);
  assert.equal(droppedBothOutcome.valid, false);
  assert.equal(droppedBothOutcome.exitCode, 1);
  assert.ok(droppedBothOutcome.problems.some(problem => problem.includes('misroutedInputs')));
  assert.ok(droppedBothOutcome.problems.some(problem => problem.includes('foreignSessionInputs')));

  for (const key of ['misroutedInputs', 'foreignSessionInputs']) {
    const droppedOne = cloned();
    delete droppedOne.dualInstance.redlines[key];
    delete droppedOne.summary.dualInstance.redlines[key];
    const droppedOneOutcome = classifyOutcome(droppedOne);
    assert.equal(droppedOneOutcome.valid, false, `missing ${key}`);
    assert.equal(droppedOneOutcome.exitCode, 1, `missing ${key}`);
    assert.ok(droppedOneOutcome.problems.some(problem => problem.includes(key)), `missing ${key}`);
  }
});

test('复核整改 Minor-2：双实例样例异常回退保持 version/gaps 形态且 fail-closed', async () => {
  const fallbackDoc = await runRemoteBaseline({
    runDualInstance: () => {
      throw new Error('synthetic dual instance failure');
    },
  });
  assert.equal(fallbackDoc.dualInstance.version, DUAL_INSTANCE_VERSION);
  assert.equal(typeof fallbackDoc.dualInstance.version, 'string');
  assert.equal(fallbackDoc.dualInstance.passed, false);
  assert.equal(fallbackDoc.dualInstance.checks.length, 1);
  assert.equal(fallbackDoc.dualInstance.checks[0].ok, false);
  assert.deepEqual(fallbackDoc.dualInstance.gaps, [...DUAL_INSTANCE_GAPS]);
  assert.equal(fallbackDoc.summary.dualInstance.passed, false);
  assert.equal(fallbackDoc.summary.dualInstance.checksPassed, 0);
  assert.equal(fallbackDoc.summary.dualInstance.checksTotal, 1);
  for (const key of [
    'expiredActionReplays',
    'crossDeviceMisroutes',
    'staleFrameActionsApplied',
    'duplicateInputApplied',
    'localInputMisinputs',
    'unapprovedTakeoverInputs',
    'misroutedInputs',
    'foreignSessionInputs',
  ]) {
    assert.equal(fallbackDoc.dualInstance.redlines[key], 0, key);
    assert.equal(fallbackDoc.summary.dualInstance.redlines[key], 0, key);
  }
  const outcome = classifyOutcome(fallbackDoc);
  assert.equal(outcome.exitCode, 1);
});
