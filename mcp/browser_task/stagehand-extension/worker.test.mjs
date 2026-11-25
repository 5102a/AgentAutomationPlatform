import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('task opens in an inactive tab and filters front activation', async () => {
  const created = [];
  const commands = [];
  const replies = [];
  const event = { addListener() {} };
  const port = { postMessage: reply => replies.push(reply) };
  let window = { id: 3 };
  const chrome = {
    tabs: {
      onCreated: event, onRemoved: event,
      create: async options => {
        created.push(options);
        return { id: 7, windowId: 3 };
      },
    },
    debugger: {
      onEvent: event, onDetach: event,
      attach: async () => {},
      sendCommand: async (_target, method) => {
        commands.push(method);
        return { targetInfo: { targetId: 'page', type: 'page' } };
      },
    },
    windows: {
      getLastFocused: async () => window,
      update: () => assert.fail('The task must not activate a window'),
    },
    runtime: { onMessage: event, onInstalled: event, onStartup: event },
    alarms: { onAlarm: event, create() {} },
  };
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const respond = runInNewContext(source + '\nnative = port; respond;', { chrome, port });
  await respond(port, { id: 1, task: 'tab', op: 'open', background: false });
  await respond(port, { id: 2, task: 'tab', op: 'command', method: 'Page.bringToFront' });
  assert.equal(created[0]?.active, false);
  assert.equal(created[0]?.windowId, 3);
  assert.deepEqual(commands, ['Target.getTargetInfo']);
  assert.equal(replies[1]?.error, undefined);
  assert.equal(replies[1]?.id, 2);
  window = undefined;
  await respond(port, { id: 3, task: 'no-window', op: 'open' });
  assert.match(replies[2]?.error, /existing Chrome window/);
  assert.equal(created.length, 1);
});
