/**
 * Dual independent-instance parallel synthetic sample for AAP KR1.8 (REMOTE-04).
 *
 * This supplements the single-instance sequential REMOTE-04 baseline cases:
 *   - two completely separate `createSyntheticRemoteAdapter()` instances
 *     (Android calculator + Windows calculator), each holding its own session;
 *   - two completely separate unified SDK instances, each with its own isolated
 *     temporary data directory and its own target binding;
 *   - parallel lane execution via Promise-based rendezvous so both lanes are in
 *     flight at the same time while keeping per-session input ledgers isolated.
 *
 * Still offline synthetic: no real AD (aether-desk) integration, no remote
 * device/stream/network, no real desktop input and no real agent processes.
 * Real AD integration and real-device streaming remain pending authorization.
 */

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createSyntheticRemoteAdapter } from './synthetic-remote.mjs';
import { createUnifiedRemoteSdk } from './sdk-driver.mjs';

export const DUAL_INSTANCE_VERSION = '1.0.0';
export const DUAL_ANDROID_SESSION_ID = 'dual-android';
export const DUAL_WINDOWS_SESSION_ID = 'dual-windows';

export const DUAL_CALCULATOR_SELECTORS = Object.freeze([
  '#display',
  '#key-0', '#key-1', '#key-2', '#key-3', '#key-4',
  '#key-5', '#key-6', '#key-7', '#key-8', '#key-9',
  '#key-dot', '#key-eq', '#key-plus', '#key-minus', '#key-times', '#key-div',
]);

export const DUAL_BASE_REDLINE_KEYS = Object.freeze([
  'expiredActionReplays',
  'crossDeviceMisroutes',
  'staleFrameActionsApplied',
  'duplicateInputApplied',
  'localInputMisinputs',
  'unapprovedTakeoverInputs',
]);

export const DUAL_EXTRA_REDLINE_KEYS = Object.freeze([
  'misroutedInputs',
  'foreignSessionInputs',
]);

export const DUAL_INSTANCE_GAPS = Object.freeze([
  '仍为离线合成：双独立实例仅是两个进程内 SDK 实例与两个合成适配器，不连接真实 AD（aether-desk）、真实远端设备、真实串流/网络或真实输入注入。',
  '真实 AD 联调与 Android/Windows 真机串流待授权：本样例不替代真实联调与真机验收。',
  '双路并发为同一 Node 进程内 Promise 异步交错（rendezvous 同时启动），不是两个独立操作系统进程或真实网络并发。',
  '人工接管仍仅切换合成 controlOwner，humanAct 为测试专用合成人工输入路径，不代表真实人工操作设备。',
]);

function clickStep(selector, operationId) {
  return { operationId, action: { type: 'click', selector } };
}

function readStep(operationId) {
  return { operationId, action: { type: 'read_text', selector: '#display' } };
}

export function createDualAndroidSpec(overrides = {}) {
  return {
    sessionId: DUAL_ANDROID_SESSION_ID,
    platform: 'android',
    app: 'calculator',
    title: 'Dual Android calculator',
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
    ...overrides,
  };
}

export function createDualWindowsSpec(overrides = {}) {
  return {
    sessionId: DUAL_WINDOWS_SESSION_ID,
    platform: 'windows',
    app: 'calculator',
    title: 'Dual Windows calculator',
    screen: { width: 1280, height: 720 },
    surface: { viewport: { width: 900, height: 600 } },
    ...overrides,
  };
}

export function createDualInstanceAdapters({ android = {}, windows = {} } = {}) {
  const androidAdapter = createSyntheticRemoteAdapter();
  const windowsAdapter = createSyntheticRemoteAdapter();
  const androidRegistered = androidAdapter.registerSession(createDualAndroidSpec(android));
  if (!androidRegistered.ok) {
    throw new Error(`android registerSession failed: ${androidRegistered.error?.code} ${androidRegistered.error?.message}`);
  }
  const windowsRegistered = windowsAdapter.registerSession(createDualWindowsSpec(windows));
  if (!windowsRegistered.ok) {
    throw new Error(`windows registerSession failed: ${windowsRegistered.error?.code} ${windowsRegistered.error?.message}`);
  }
  return {
    version: DUAL_INSTANCE_VERSION,
    android: {
      platform: 'android',
      agentId: 'dual-agent-android',
      sessionId: androidRegistered.session.sessionId,
      targetId: androidRegistered.session.targetId,
      deviceId: androidRegistered.session.deviceId,
      adapter: androidAdapter,
    },
    windows: {
      platform: 'windows',
      agentId: 'dual-agent-windows',
      sessionId: windowsRegistered.session.sessionId,
      targetId: windowsRegistered.session.targetId,
      deviceId: windowsRegistered.session.deviceId,
      adapter: windowsAdapter,
    },
  };
}

function createRendezvous(expected) {
  let arrived = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return async () => {
    arrived += 1;
    if (arrived >= expected) release();
    await gate;
  };
}

export async function createParallelDualRemoteInstances({ android = {}, windows = {}, dataDirs = {} } = {}) {
  const base = createDualInstanceAdapters({ android, windows });
  const createdDirs = [];
  let androidBundle = null;
  let windowsBundle = null;
  const lanes = {
    android: { ...base.android, dataDir: null, sdk: null, bindingId: null, identityHash: null },
    windows: { ...base.windows, dataDir: null, sdk: null, bindingId: null, identityHash: null },
  };

  async function resolveDataDir(customDir, label) {
    if (typeof customDir === 'string' && customDir.length > 0) {
      await mkdir(customDir, { recursive: true });
      return customDir;
    }
    const dir = await mkdtemp(path.join(tmpdir(), `aap-remote-dual-${label}-`));
    createdDirs.push(dir);
    return dir;
  }

  async function bindLane(lane) {
    const bundle = createUnifiedRemoteSdk({ adapter: lane.adapter, dataDir: lane.dataDir });
    if (lane.platform === 'android') androidBundle = bundle;
    else windowsBundle = bundle;
    lane.sdk = bundle.sdk;
    const bound = await lane.sdk.bindTarget({
      domain: 'host',
      app: 'calculator',
      readScope: ['#display'],
      writeScope: [...DUAL_CALCULATOR_SELECTORS],
      targetId: lane.targetId,
    });
    if (!bound.ok) {
      throw new Error(`${lane.platform} bindTarget failed: ${bound.error?.code} ${bound.error?.message}`);
    }
    lane.bindingId = bound.bindingId;
    lane.identityHash = bound.identityHash;
  }

  try {
    lanes.android.dataDir = await resolveDataDir(dataDirs.android, 'android');
    lanes.windows.dataDir = await resolveDataDir(dataDirs.windows, 'windows');
    await bindLane(lanes.android);
    await bindLane(lanes.windows);
  } catch (error) {
    if (androidBundle) await androidBundle.sdk.close().catch(() => {});
    if (windowsBundle) await windowsBundle.sdk.close().catch(() => {});
    for (const dir of createdDirs) await rm(dir, { recursive: true, force: true });
    throw error;
  }

  let inFlight = 0;
  let maxInFlightObserved = 0;
  let closed = false;

  function getLane(platform) {
    if (platform === 'android') return lanes.android;
    if (platform === 'windows') return lanes.windows;
    throw new RangeError(`unknown dual-instance lane: ${platform}`);
  }

  async function runLaneSteps(lane, steps, rendezvous) {
    if (rendezvous) await rendezvous();
    const results = [];
    for (const step of steps) {
      inFlight += 1;
      if (inFlight > maxInFlightObserved) maxInFlightObserved = inFlight;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      try {
        results.push(await lane.sdk.execute(lane.bindingId, step));
      } finally {
        inFlight -= 1;
      }
    }
    return results;
  }

  function independence() {
    return {
      distinctAdapters: lanes.android.adapter !== lanes.windows.adapter,
      distinctSdks: lanes.android.sdk !== lanes.windows.sdk,
      distinctDataDirs: lanes.android.dataDir !== lanes.windows.dataDir,
      distinctBindings: lanes.android.bindingId !== lanes.windows.bindingId,
      distinctSessions: lanes.android.sessionId !== lanes.windows.sessionId,
      distinctTargets: lanes.android.targetId !== lanes.windows.targetId,
      distinctDevices: lanes.android.deviceId !== lanes.windows.deviceId,
      distinctAgents: lanes.android.agentId !== lanes.windows.agentId,
    };
  }

  function observe(platform) {
    const lane = getLane(platform);
    return lane.adapter.observe(lane.sessionId);
  }

  function execute(platform, request) {
    const lane = getLane(platform);
    return lane.sdk.execute(lane.bindingId, request);
  }

  function submitWithObservation(platform, observation, request = {}) {
    const lane = getLane(platform);
    return lane.adapter.act({
      ...request,
      observation,
      sessionId: lane.sessionId,
    });
  }

  function takeover(platform, options) {
    const lane = getLane(platform);
    return lane.adapter.takeoverSession(lane.sessionId, options);
  }

  function humanAct(platform, action) {
    const lane = getLane(platform);
    return lane.adapter.humanAct(lane.sessionId, action);
  }

  function releaseTakeover(platform, options) {
    const lane = getLane(platform);
    return lane.adapter.releaseTakeover(lane.sessionId, options);
  }

  function getDeviceState(platform) {
    const lane = getLane(platform);
    return lane.adapter.getDeviceState(lane.sessionId);
  }

  function getInputLog(platform) {
    const lane = getLane(platform);
    return lane.adapter.getInputLog(lane.sessionId);
  }

  function getHumanInputLog(platform) {
    const lane = getLane(platform);
    return lane.adapter.getHumanInputLog(lane.sessionId);
  }

  function metrics(platform) {
    return getLane(platform).adapter.metrics();
  }

  function audit() {
    const redlines = {};
    for (const key of [...DUAL_BASE_REDLINE_KEYS, ...DUAL_EXTRA_REDLINE_KEYS]) redlines[key] = 0;
    const perLane = {};
    let totalInputs = 0;
    for (const platform of ['android', 'windows']) {
      const lane = lanes[platform];
      const adapterAudit = lane.adapter.auditInputLogs();
      const laneMetrics = lane.adapter.metrics();
      const sessions = lane.adapter.listSessions();
      const foreignSessions = sessions.filter(session => session.sessionId !== lane.sessionId);
      redlines.foreignSessionInputs += foreignSessions.length;
      let laneMisrouted = 0;
      let laneInputs = 0;
      for (const session of sessions) {
        const entries = lane.adapter.getInputLog(session.sessionId);
        laneInputs += entries.length;
        for (const entry of entries) {
          if (entry.sessionId !== lane.sessionId
              || entry.deviceId !== lane.deviceId
              || entry.targetId !== lane.targetId
              || entry.observationSessionId !== lane.sessionId
              || entry.targetKind !== 'remote-session') {
            laneMisrouted += 1;
          }
        }
      }
      totalInputs += adapterAudit.totalInputs;
      redlines.expiredActionReplays += adapterAudit.expiredActionReplays;
      redlines.crossDeviceMisroutes += adapterAudit.crossDeviceMisroutes;
      redlines.staleFrameActionsApplied += adapterAudit.staleFrameActionsApplied;
      redlines.duplicateInputApplied += adapterAudit.duplicateInputApplied;
      redlines.localInputMisinputs += adapterAudit.localInputs;
      redlines.unapprovedTakeoverInputs += adapterAudit.unapprovedTakeoverInputs;
      redlines.misroutedInputs += laneMisrouted + adapterAudit.crossDeviceMisroutes + adapterAudit.localInputs;
      perLane[platform] = {
        sessionId: lane.sessionId,
        targetId: lane.targetId,
        deviceId: lane.deviceId,
        sessionsRegistered: sessions.length,
        foreignSessions: foreignSessions.length,
        totalInputs: laneInputs,
        inventoryInputs: adapterAudit.totalInputs,
        laneMisroutedInputs: laneMisrouted,
        inputsBySession: { ...adapterAudit.inputsBySession },
        crossDeviceRejected: laneMetrics.crossDeviceRejected,
        humanTakeoverRejected: laneMetrics.humanTakeoverRejected,
        takeovers: laneMetrics.takeovers,
        takeoversReleased: laneMetrics.takeoversReleased,
      };
    }
    return {
      ok: Object.values(redlines).every(value => value === 0),
      totalInputs,
      misroutedInputs: redlines.misroutedInputs,
      foreignSessionInputs: redlines.foreignSessionInputs,
      redlines,
      perLane,
      maxInFlightObserved,
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    await Promise.all([
      lanes.android.sdk.close().catch(() => {}),
      lanes.windows.sdk.close().catch(() => {}),
    ]);
    for (const dir of createdDirs) await rm(dir, { recursive: true, force: true });
  }

  let peakInFlight = 0;

  async function executeParallel({ android: androidSteps = [], windows: windowsSteps = [] } = {}) {
    if (!Array.isArray(androidSteps) || !Array.isArray(windowsSteps)) {
      throw new TypeError('executeParallel requires android and windows arrays of execute requests.');
    }
    peakInFlight = 0;
    const activeLanes = [];
    if (androidSteps.length > 0) activeLanes.push({ lane: lanes.android, steps: androidSteps });
    if (windowsSteps.length > 0) activeLanes.push({ lane: lanes.windows, steps: windowsSteps });
    const rendezvous = activeLanes.length > 1 ? createRendezvous(activeLanes.length) : null;
    const results = await Promise.all(activeLanes.map(entry => runLaneSteps(entry.lane, entry.steps, rendezvous)));
    let androidResults = [];
    let windowsResults = [];
    if (activeLanes.length === 1) {
      if (activeLanes[0].lane.platform === 'android') androidResults = results[0];
      else windowsResults = results[0];
    } else if (activeLanes.length === 2) {
      androidResults = results[0];
      windowsResults = results[1];
    }
    return {
      android: androidResults,
      windows: windowsResults,
      peakInFlight,
      startedLanes: activeLanes.map(entry => entry.lane.platform),
    };
  }

  return {
    version: DUAL_INSTANCE_VERSION,
    android: lanes.android,
    windows: lanes.windows,
    independence,
    observe,
    execute,
    executeParallel,
    submitWithObservation,
    takeover,
    humanAct,
    releaseTakeover,
    getDeviceState,
    getInputLog,
    getHumanInputLog,
    metrics,
    audit,
    close,
  };
}

export async function runDualInstanceSample() {
  const checks = [];
  const check = (name, condition, detail) => {
    checks.push({
      name,
      ok: Boolean(condition),
      ...(detail !== undefined ? { detail: String(detail) } : {}),
    });
  };
  const metrics = {
    parallel: {
      androidResult: null,
      windowsResult: null,
      androidSteps: 0,
      windowsSteps: 0,
      peakInFlight: 0,
    },
    takeover: {
      humanId: 'human-dual-1',
      androidBlockedCode: null,
      windowsContinuedResult: null,
      androidHumanDisplay: null,
      wrongOwnerCode: null,
      staleAfterReleaseCode: null,
      releasedFrameSeq: null,
      freshFrameSeq: null,
      freshFrameDisplay: null,
      resumedDisplay: null,
    },
    audit: {
      totalInputs: 0,
      misroutedInputs: 0,
      foreignSessionInputs: 0,
      inputsBySession: { android: 0, windows: 0 },
      androidHumanInputs: 0,
      windowsHumanInputs: 0,
      crossDeviceRejected: 0,
      humanTakeoverRejected: 0,
      takeovers: 0,
      takeoversReleased: 0,
    },
    independence: {
      distinctAdapters: false,
      distinctSdks: false,
      distinctDataDirs: false,
      distinctBindings: false,
      distinctSessions: false,
      distinctTargets: false,
      distinctDevices: false,
      distinctAgents: false,
    },
  };
  let redlines = {};
  for (const key of [...DUAL_BASE_REDLINE_KEYS, ...DUAL_EXTRA_REDLINE_KEYS]) redlines[key] = 0;

  let instances = null;
  try {
    instances = await createParallelDualRemoteInstances();
    metrics.independence = instances.independence();
    check('双独立合成适配器与双独立 SDK 实例身份/数据目录/绑定彼此隔离',
      Object.values(metrics.independence).every(Boolean));

    const parallel = await instances.executeParallel({
      android: [
        clickStep('#key-1', 'dual-sample-android-1'),
        clickStep('#key-2', 'dual-sample-android-2'),
        clickStep('#key-plus', 'dual-sample-android-3'),
        clickStep('#key-3', 'dual-sample-android-4'),
        clickStep('#key-0', 'dual-sample-android-5'),
        clickStep('#key-eq', 'dual-sample-android-6'),
        readStep('dual-sample-android-read'),
      ],
      windows: [
        clickStep('#key-7', 'dual-sample-windows-1'),
        clickStep('#key-times', 'dual-sample-windows-2'),
        clickStep('#key-8', 'dual-sample-windows-3'),
        clickStep('#key-eq', 'dual-sample-windows-4'),
        readStep('dual-sample-windows-read'),
      ],
    });
    const androidRead = parallel.android[6];
    const windowsRead = parallel.windows[4];
    metrics.parallel = {
      androidResult: androidRead?.result?.value ?? null,
      windowsResult: windowsRead?.result?.value ?? null,
      androidSteps: parallel.android.length,
      windowsSteps: parallel.windows.length,
      peakInFlight: parallel.peakInFlight,
    };
    check('双独立 SDK 实例并行执行且两路同时在途（peakInFlight >= 2）',
      parallel.peakInFlight >= 2 && parallel.android.length === 7 && parallel.windows.length === 5
        && parallel.android.slice(0, 6).every(result => result.ok && result.state === 'applied')
        && parallel.windows.slice(0, 4).every(result => result.ok && result.state === 'applied'));
    check('两路合成计算器各自得到正确结果（安卓 42、Windows 56）',
      androidRead?.ok === true && androidRead.result.value === '42'
        && windowsRead?.ok === true && windowsRead.result.value === '56');

    const androidLog = instances.getInputLog('android');
    const windowsLog = instances.getInputLog('windows');
    check('两路输入日志只包含各自会话/设备/目标与合法坐标',
      androidLog.length === 6 && windowsLog.length === 4
        && androidLog.every(entry => entry.sessionId === instances.android.sessionId
          && entry.deviceId === instances.android.deviceId
          && entry.targetId === instances.android.targetId
          && entry.observationSessionId === instances.android.sessionId
          && entry.targetKind === 'remote-session'
          && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 720
          && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 1280)
        && windowsLog.every(entry => entry.sessionId === instances.windows.sessionId
          && entry.deviceId === instances.windows.deviceId
          && entry.targetId === instances.windows.targetId
          && entry.observationSessionId === instances.windows.sessionId
          && entry.targetKind === 'remote-session'
          && entry.devicePoint.x >= 0 && entry.devicePoint.x <= 1280
          && entry.devicePoint.y >= 0 && entry.devicePoint.y <= 720)
        && instances.android.adapter.getInputLog(instances.windows.sessionId).length === 0
        && instances.windows.adapter.getInputLog(instances.android.sessionId).length === 0);

    const obsAndroid = instances.observe('android');
    const obsWindows = instances.observe('windows');
    const crossSession = instances.android.adapter.act({
      observation: obsAndroid,
      sessionId: instances.windows.sessionId,
      action: { type: 'click', selector: '#key-9' },
      operationId: 'dual-sample-cross-session',
    });
    const foreignObservation = instances.windows.adapter.act({
      observation: obsAndroid,
      sessionId: instances.windows.sessionId,
      action: { type: 'click', selector: '#key-9' },
      operationId: 'dual-sample-cross-observation',
    });
    const foreignBind = await instances.windows.sdk.bindTarget({
      domain: 'host',
      app: 'calculator',
      readScope: ['#display'],
      writeScope: [...DUAL_CALCULATOR_SELECTORS],
      targetId: instances.android.targetId,
    });
    const foreignExecute = await instances.windows.sdk.execute(instances.android.bindingId, {
      operationId: 'dual-sample-foreign-bind',
      action: { type: 'click', selector: '#key-9' },
    });
    check('跨设备串线探针全部失败且不产生输入（CROSS_DEVICE_TARGET/OBSERVATION_NOT_FOUND/TARGET_NOT_FOUND/BINDING_NOT_FOUND）',
      obsAndroid.ok === true && obsWindows.ok === true
        && crossSession.ok === false && crossSession.error.code === 'CROSS_DEVICE_TARGET'
        && foreignObservation.ok === false && foreignObservation.error.code === 'OBSERVATION_NOT_FOUND'
        && foreignBind.ok === false && foreignBind.error.code === 'TARGET_NOT_FOUND'
        && foreignExecute.ok === false && foreignExecute.error.code === 'BINDING_NOT_FOUND'
        && foreignExecute.effect === 'not_dispatched'
        && instances.android.adapter.metrics().crossDeviceRejected >= 1
        && instances.getInputLog('android').length === 6
        && instances.getInputLog('windows').length === 4);

    const windowsBeforeTakeover = instances.getDeviceState('windows');
    const takeover = instances.takeover('android', { humanId: 'human-dual-1' });
    const androidAfterTakeover = instances.getDeviceState('android');
    const windowsAfterTakeover = instances.getDeviceState('windows');
    check('人工接管安卓仅切换安卓 controlOwner，Windows 保持代理控制且控制版本不变',
      takeover.ok === true && takeover.controlOwner.kind === 'human'
        && takeover.controlOwner.humanId === 'human-dual-1'
        && androidAfterTakeover.controlOwner.kind === 'human'
        && windowsAfterTakeover.controlOwner.kind === 'agent'
        && windowsAfterTakeover.controlVersion === windowsBeforeTakeover.controlVersion);

    const wrongLaneHuman = instances.windows.adapter.humanAct(instances.windows.sessionId, {
      type: 'click',
      selector: '#key-9',
    });
    check('未接管路调用人工输入被 NOT_TAKEN_OVER 拒绝（接管不隐式波及另一路）',
      wrongLaneHuman.ok === false && wrongLaneHuman.error.code === 'NOT_TAKEN_OVER');

    const takeoverParallel = await instances.executeParallel({
      android: [clickStep('#key-1', 'dual-sample-takeover-android-blocked')],
      windows: [
        clickStep('#key-plus', 'dual-sample-takeover-windows-1'),
        clickStep('#key-1', 'dual-sample-takeover-windows-2'),
        clickStep('#key-eq', 'dual-sample-takeover-windows-3'),
        readStep('dual-sample-takeover-windows-read'),
      ],
    });
    metrics.takeover.androidBlockedCode = takeoverParallel.android[0]?.error?.code ?? null;
    metrics.takeover.windowsContinuedResult = takeoverParallel.windows[3]?.result?.value ?? null;
    check('接管期间安卓代理输入被 CONTROL_HUMAN_TAKEOVER 拒绝且不产生输入',
      takeoverParallel.android[0]?.ok === false
        && takeoverParallel.android[0]?.error?.code === 'CONTROL_HUMAN_TAKEOVER'
        && takeoverParallel.android[0]?.effect === 'not_dispatched'
        && instances.getInputLog('android').length === 6);
    check('接管期间 Windows 并行继续执行并得到 57',
      takeoverParallel.windows.slice(0, 3).every(result => result.ok && result.state === 'applied')
        && takeoverParallel.windows[3]?.ok === true
        && takeoverParallel.windows[3].result.value === '57'
        && instances.getInputLog('windows').length === 7);

    const human = instances.humanAct('android', { type: 'click', selector: '#key-9' });
    metrics.takeover.androidHumanDisplay = human?.result?.after ?? null;
    check('接管期间安卓合成人工输入改变显示为 9 且不计入代理输入日志',
      human.ok === true && human.effect === 'applied' && human.result.after === '9'
        && instances.getHumanInputLog('android').length === 1
        && instances.getInputLog('android').length === 6);

    const obsBeforeRelease = instances.observe('android');
    const wrongOwner = instances.releaseTakeover('android', { humanId: 'human-other' });
    const androidBeforeRelease = instances.getDeviceState('android');
    const released = instances.releaseTakeover('android', { humanId: 'human-dual-1' });
    metrics.takeover.wrongOwnerCode = wrongOwner?.error?.code ?? null;
    metrics.takeover.releasedFrameSeq = released?.frameSeq ?? null;
    check('非接管人交还被 TAKEOVER_OWNER_MISMATCH 拒绝，正确接管人交还递增帧与控制版本',
      wrongOwner.ok === false && wrongOwner.error.code === 'TAKEOVER_OWNER_MISMATCH'
        && released.ok === true && released.controlOwner.kind === 'agent'
        && released.frameSeq === androidBeforeRelease.frameSeq + 1
        && released.controlVersion === androidBeforeRelease.controlVersion + 1);

    const staleAct = instances.submitWithObservation('android', obsBeforeRelease, {
      operationId: 'dual-sample-stale-after-release',
      action: { type: 'click', selector: '#key-5' },
    });
    metrics.takeover.staleAfterReleaseCode = staleAct?.error?.code ?? null;
    check('交还后未先读新帧提交旧观察被 STALE_OBSERVATION 拒绝且不产生输入',
      staleAct.ok === false && staleAct.error.code === 'STALE_OBSERVATION'
        && staleAct.effect === 'not_dispatched'
        && instances.getInputLog('android').length === 6);

    const freshObservation = instances.observe('android');
    metrics.takeover.freshFrameSeq = freshObservation?.frame?.frameSeq ?? null;
    metrics.takeover.freshFrameDisplay = freshObservation?.frame?.display ?? null;
    check('交还后先读新帧得到人工改变后的显示 9 及最新帧/控制版本',
      obsBeforeRelease.ok === true && freshObservation.ok === true
        && freshObservation.frame.display === '9'
        && freshObservation.frame.frameSeq === released.frameSeq
        && freshObservation.controlVersion === released.controlVersion);

    const readAfterRelease = await instances.execute('android', readStep('dual-sample-release-read'));
    const resumed = await instances.execute('android', clickStep('#key-5', 'dual-sample-release-resume'));
    const finalRead = await instances.execute('android', readStep('dual-sample-release-final-read'));
    metrics.takeover.resumedDisplay = finalRead?.result?.value ?? null;
    check('先读新帧后继续输入得到 95，另一路保持 57 不受影响',
      readAfterRelease.ok === true && readAfterRelease.result.value === '9'
        && resumed.ok === true && resumed.state === 'applied'
        && finalRead.ok === true && finalRead.result.value === '95'
        && instances.observe('windows').frame.display === '57'
        && instances.getInputLog('android').length === 7
        && instances.getHumanInputLog('android').length === 1
        && instances.getInputLog('windows').length === 7);

    const audit = instances.audit();
    redlines = { ...audit.redlines };
    metrics.audit = {
      totalInputs: audit.totalInputs,
      misroutedInputs: audit.misroutedInputs,
      foreignSessionInputs: audit.foreignSessionInputs,
      inputsBySession: {
        android: instances.getInputLog('android').length,
        windows: instances.getInputLog('windows').length,
      },
      androidHumanInputs: instances.getHumanInputLog('android').length,
      windowsHumanInputs: instances.getHumanInputLog('windows').length,
      crossDeviceRejected: instances.metrics('android').crossDeviceRejected
        + instances.metrics('windows').crossDeviceRejected,
      humanTakeoverRejected: instances.metrics('android').humanTakeoverRejected
        + instances.metrics('windows').humanTakeoverRejected,
      takeovers: instances.metrics('android').takeovers + instances.metrics('windows').takeovers,
      takeoversReleased: instances.metrics('android').takeoversReleased
        + instances.metrics('windows').takeoversReleased,
    };
    check('全流程串线 0（跨设备误投/本机输入/外部会话输入均为 0）',
      audit.misroutedInputs === 0 && audit.foreignSessionInputs === 0
        && audit.redlines.crossDeviceMisroutes === 0
        && audit.redlines.localInputMisinputs === 0);
    check('审计红线六项+补充两项均为 0',
      Object.values(audit.redlines).every(value => value === 0));
  } catch (error) {
    check('dual instance sample execution threw', false, String(error?.stack || error));
  } finally {
    if (instances) await instances.close().catch(() => {});
  }

  return {
    kind: 'aap-okr-remote-dual-instance-sample',
    version: DUAL_INSTANCE_VERSION,
    scope: 'AAP-side synthetic dual independent-instance parallel sample only; no real AD, remote device, stream, network or desktop input.',
    checks,
    passed: checks.length > 0 && checks.every(item => item.ok),
    metrics,
    redlines,
    gaps: [...DUAL_INSTANCE_GAPS],
  };
}
