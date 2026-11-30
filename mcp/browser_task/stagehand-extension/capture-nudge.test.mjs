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
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 }, cssDevicePixelRatio: 2 };
      }
      if (method === 'Emulation.setDeviceMetricsOverride') return {};
      if (method === 'Page.captureScreenshot') return { data: 'ZnJhbWU=' };
      return {};
    },
  });
  const respond = await boot(h);
  await respond(h.port, { id: 1, task: 'shot', op: 'open' });
  await respond(h.port, { id: 2, task: 'shot', op: 'command', method: 'Page.captureScreenshot', params: { format: 'png' } });

  assert.equal(h.replies[1]?.error, undefined, 'screenshot must succeed');
  const overrides = h.sent.filter(item => item.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(overrides.length, 2, 'expected one nudge and one restore');
  assert.equal(overrides[0].params.width, 1281, 'nudge must change the width so the compositor redraws');
  assert.equal(overrides[0].params.height, 720);
  assert.equal(overrides[0].params.deviceScaleFactor, 2);
  assert.equal(overrides[1].params.width, 1280, 'layout must be restored exactly');
  assert.equal(overrides[1].params.height, 720);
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
