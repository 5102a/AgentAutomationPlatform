import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const event = { addListener() {} };

function harness({ sendCommand, tabId = 11, windowId = 2 }) {
  const sent = [];
  const replies = [];
  const port = { postMessage: reply => replies.push(reply) };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async () => ({ id: tabId, windowId }),
      remove: async () => {},
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method, params) => {
        sent.push({ target, method, params });
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page', type: 'page' } };
        return sendCommand(method, params);
      },
    },
    windows: { getLastFocused: async () => ({ id: windowId }) },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  return { sent, replies, port, chrome };
}

async function boot(h, extra = {}) {
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  return runInNewContext(source + '\nnative = port; respond;', { chrome: h.chrome, port: h.port, ...extra });
}

test('screenshot nudges a compositor frame and restores the layout metrics afterwards', async () => {
  const h = harness({
    sendCommand: (method, params) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280.4, clientHeight: 720.2 }, cssDevicePixelRatio: 2 };
      }
      if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Emulation.clearDeviceMetricsOverride') return {};
      if (method === 'Page.captureScreenshot') return { data: 'ZnJhbWU=' };
      return {};
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'shot', op: 'open' });
  await respond(h.port, { id: 2, task: 'shot', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });

  assert.equal(h.replies[1]?.error, undefined, 'screenshot must succeed');
  const overrides = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride');
  const clears = h.sent.filter(item => item.method === 'Emulation.clearDeviceMetricsOverride');
  assert.equal(overrides.length, 1, 'un-emulated tab nudges once with integer metrics and clears override after');
  assert.equal(overrides[0].params.width, 1281, 'nudge must use rounded integer width + 1 so CDP accepts it');
  assert.equal(overrides[0].params.height, 720);
  assert.equal(overrides[0].params.deviceScaleFactor, 2);
  assert.equal(overrides[0].params.mobile, false);
  assert.equal(clears.length, 1, 'un-emulated tab must clearDeviceMetricsOverride instead of locking viewport');

  // When an explicit viewport override IS active, restore must preserve that exact override
  await respond(h.port, {
    id: 3,
    task: 'shot',
    op: 'command',
    method: 'Emulation.setDeviceMetricsOverride',
    params: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  });
  await respond(h.port, { id: 4, task: 'shot', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });
  const overridesAfter = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(overridesAfter.length, overrides.length + 1, 'phone screenshots must never mutate responsive breakpoints');
  assert.equal(h.replies.at(-1)?.error, undefined);
  assert.equal(h.sent.at(-1).method, 'Page.captureScreenshot');
  assert.deepEqual({ ...overridesAfter.at(-1).params }, { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
});

test('a failed nudge never fails the screenshot itself', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') throw new Error('No viewport yet');
      if (method === 'Page.captureScreenshot') return { data: 'ZmFsbGJhY2s=' };
      return {};
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'shot2', op: 'open' });
  await respond(h.port, { id: 2, task: 'shot2', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });
  assert.equal(h.replies[1]?.error, undefined);
  assert.deepEqual(h.replies[1]?.result, { data: 'ZmFsbGJhY2s=' });
  assert.equal(h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride').length, 0);
});

test('clipped screenshots skip the frame nudge so the crop stays exact', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
      if (method === 'Page.captureScreenshot') return { data: 'Y3JvcA==' };
      return {};
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'clip', op: 'open' });
  await respond(h.port, {
    id: 2, task: 'clip', op: 'command', method: 'Page.captureScreenshot',
    params: { format: 'png', clip: { x: 0, y: 0, width: 100, height: 100, scale: 1 } },
  });
  assert.equal(h.replies[1]?.error, undefined);
  assert.equal(h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride').length, 0);
});

test('task tabs keep focus emulation and an active lifecycle without stealing the window', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') return {};
      return {};
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'bg', op: 'open' });
  const methods = h.sent.map(item => item.method);
  assert.ok(methods.includes('Emulation.setFocusEmulationEnabled'), 'focus emulation keeps page timers running in the background');
  assert.ok(methods.includes('Page.setWebLifecycleState'), 'active lifecycle prevents freezing');
  assert.ok(!methods.includes('Page.bringToFront'), 'the task must never steal focus from the user');
});

test('screenshot nudge passes deviceScaleFactor=0 when CDP omits cssDevicePixelRatio and compensates scrollbar width', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') {
        // Real Chromium Page.getLayoutMetrics does NOT include cssDevicePixelRatio
        return { cssVisualViewport: { clientWidth: 1905, clientHeight: 889, zoom: 1 } };
      }
      if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Emulation.clearDeviceMetricsOverride') return {};
      if (method === 'Page.captureScreenshot') return { data: 'aGlkcGk=' };
      return {};
    },
  });
  h.chrome.tabs.get = async () => ({ id: 11, windowId: 2, active: false, width: 1920, height: 889 });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'hidpi', op: 'open' });
  await respond(h.port, { id: 2, task: 'hidpi', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });

  assert.equal(h.replies[1]?.error, undefined);
  const overrides = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].params.deviceScaleFactor, 0, '0 disables DPR override so HiDPI (200%/150%) native DPR is preserved');
  assert.equal(overrides[0].params.width, 1921, '15px vertical scrollbar gap is compensated back to tab width before +1px nudge');
});

test('active visible foreground tab skips device metrics nudge to prevent flicker and +1px distortion', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1920, clientHeight: 889, zoom: 1 } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'Zmc=' };
      return {};
    },
  });
  h.chrome.tabs.get = async () => ({ id: 11, windowId: 2, active: true, width: 1920, height: 889 });
  h.chrome.windows.get = async () => ({ id: 2, state: 'normal' });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'fg', op: 'open', foreground: true });
  await respond(h.port, { id: 2, task: 'fg', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });

  assert.equal(h.replies[1]?.error, undefined);
  assert.equal(h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride').length, 0);
});

test('active screencast recording skips device metrics nudge on background tabs to prevent flicker and resolution jumps', async () => {
  const h = harness({
    sendCommand: (method) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720, zoom: 1 } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'cmVj' };
      return {};
    },
  });
  h.chrome.tabs.get = async () => ({ id: 11, windowId: 2, active: false, width: 1920, height: 889 });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'rec-tab', op: 'open' });
  await respond(h.port, {
    id: 2,
    task: 'rec-tab',
    op: 'command',
    method: 'Emulation.setDeviceMetricsOverride',
    params: { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
  });
  await respond(h.port, { id: 3, task: 'rec-tab', op: 'start_recording', quality: 96, maxWidth: 2560, maxHeight: 1440 });
  const scStart = h.sent.find(item => item.method === 'Page.startScreencast');
  assert.equal(scStart?.params?.quality, 96, 'start_recording forwards custom screencast JPEG quality');
  assert.equal(scStart?.params?.maxWidth, 2560, 'start_recording forwards custom screencast maxWidth');
  assert.equal(scStart?.params?.maxHeight, 1440, 'start_recording forwards custom screencast maxHeight');
  const overridesBeforeShot = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride').length;

  await respond(h.port, { id: 4, task: 'rec-tab', op: 'command', method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 78 } });
  assert.equal(h.replies[3]?.error, undefined);
  assert.equal(
    h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride').length,
    overridesBeforeShot,
    'recording tab must never mutate Emulation.setDeviceMetricsOverride (+1px) during Page.captureScreenshot',
  );
  assert.equal(
    h.sent.filter(item => item.method === 'Emulation.clearDeviceMetricsOverride').length,
    0,
    'recording tab must never clear active device metrics override during Page.captureScreenshot',
  );

  // After stopping recording, background screenshot nudge resumes and preserves the saved viewport override
  await respond(h.port, { id: 5, task: 'rec-tab', op: 'stop_recording' });
  await respond(h.port, { id: 6, task: 'rec-tab', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });
  const overridesAfterStop = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(overridesAfterStop.length, overridesBeforeShot + 2, 'stopped background tab resumes +1px nudge and exact restore');
  assert.equal(overridesAfterStop.at(-2).params.width, 1281);
  assert.deepEqual({ ...overridesAfterStop.at(-1).params }, { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
});

test('task tab phone identity uses fixed presets and keeps arbitrary UA overrides blocked', async () => {
  const h = harness({ sendCommand: () => ({}) });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'phone', op: 'open' });
  const send = (id, preset, method = 'Emulation.setAAPMobilePlatform') =>
    respond(h.port, { id, task: 'phone', op: 'command', method, params: { preset, userAgent: 'untrusted' } });
  await send(2, 'android');
  await send(3, 'ios');
  await send(4, 'reset');
  await send(5, 'custom');
  await send(6, 'android', 'Emulation.setUserAgentOverride');
  const uas = h.sent.filter(s => s.method === 'Emulation.setUserAgentOverride').map(s => s.params);
  assert.equal(uas.length, 3);
  assert.match(uas[0].userAgent, /Android.+Mobile/);
  assert.equal(uas[0].userAgentMetadata.mobile, true);
  assert.match(uas[1].userAgent, /iPhone/);
  assert.equal(uas[2].userAgent, '');
  assert.match(h.replies[4].error, /Unknown mobile/);
  assert.match(h.replies[5].error, /Command unavailable/);
});
