import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as safetyGuard from '../safety-guard.mjs';
import { runScenario } from './desktop-controls-harness.mjs';

function setStrictTakeoverEnv(t) {
  const previous = process.env.AAP_STRICT_HUMAN_TAKEOVER;
  process.env.AAP_STRICT_HUMAN_TAKEOVER = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.AAP_STRICT_HUMAN_TAKEOVER;
    else process.env.AAP_STRICT_HUMAN_TAKEOVER = previous;
  });
}

test('human takeover state machine blocks dispatch until re-observation after handback and rejects stale plans', () => {
  assert.equal(typeof safetyGuard.createHumanTakeoverStateMachine, 'function');
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.state, 'idle');
  assert.equal(machine.epoch, 0);

  const missingPlanEpoch = machine.authorizeDispatch('click');
  assert.equal(missingPlanEpoch.ok, false);
  assert.equal(missingPlanEpoch.code, 'PLAN_EPOCH_REQUIRED');
  assert.equal(missingPlanEpoch.state, 'idle');

  const beforeObservation = machine.authorizeDispatch('click', { planEpoch: machine.epoch });
  assert.equal(beforeObservation.ok, false);
  assert.equal(beforeObservation.code, 'OBSERVATION_REQUIRED');
  assert.equal(beforeObservation.state, 'idle');

  assert.equal(machine.observe({ observationId: 'obs-desk05-initial', epoch: 0, taskId: 'task-desk05', tag: 'initial' }).ok, true);
  assert.equal(machine.state, 'automating');
  const initialDispatch = machine.authorizeDispatch('click', { planEpoch: machine.epoch });
  assert.equal(initialDispatch.ok, true);
  assert.equal(initialDispatch.epoch, 0);

  const takeover = machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  assert.equal(takeover.state, 'human_takeover');
  assert.equal(takeover.epoch, 1);
  assert.equal(takeover.takeover.reason, 'cursor_movement');
  assert.equal(takeover.takeover.source, 'cursor');
  assert.equal(takeover.requiresReobservationToResume, true);

  const whileActive = machine.authorizeDispatch('click', { planEpoch: 1 });
  assert.equal(whileActive.ok, false);
  assert.equal(whileActive.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(whileActive.state, 'human_takeover');

  const ignoredObservation = machine.observe({ tag: 'during_takeover' });
  assert.equal(ignoredObservation.ok, false);
  assert.equal(ignoredObservation.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(machine.state, 'human_takeover');

  const duplicateTakeover = machine.claimTakeover({ reason: 'duplicate', source: 'duplicate' });
  assert.equal(duplicateTakeover.epoch, 1);
  assert.equal(duplicateTakeover.takeover.reason, 'cursor_movement');

  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);
  assert.equal(handback.state, 'awaiting_reobservation');
  assert.equal(handback.requiresReobservation, true);

  const dispatchBeforeReobserve = machine.authorizeDispatch('click', { planEpoch: 1 });
  assert.equal(dispatchBeforeReobserve.ok, false);
  assert.equal(dispatchBeforeReobserve.code, 'REOBSERVATION_REQUIRED');
  assert.equal(dispatchBeforeReobserve.state, 'awaiting_reobservation');

  const secondHandback = machine.handBack({ source: 'user' });
  assert.equal(secondHandback.ok, false);
  assert.equal(secondHandback.code, 'NOT_IN_HUMAN_TAKEOVER');

  assert.equal(machine.observe({
    observationId: 'obs-desk05-after-handback',
    epoch: machine.epoch,
    taskId: 'task-desk05',
    handBackRound: handback.handBackRound,
    tag: 'after_handback',
  }).ok, true);
  assert.equal(machine.state, 'automating');

  const stalePlan = machine.authorizeDispatch('click', { planEpoch: 0 });
  assert.equal(stalePlan.ok, false);
  assert.equal(stalePlan.code, 'STALE_PLAN');
  assert.equal(stalePlan.epoch, 1);
  assert.equal(stalePlan.planEpoch, 0);

  const freshPlan = machine.authorizeDispatch('click', { planEpoch: 1 });
  assert.equal(freshPlan.ok, true);
  assert.equal(freshPlan.epoch, 1);

  for (const invalid of [undefined, null, '1', -1, 1.5, Number.NaN]) {
    const rejected = machine.authorizeDispatch('click', invalid === undefined ? {} : { planEpoch: invalid });
    assert.equal(rejected.ok, false, `planEpoch=${String(invalid)} must fail closed`);
    assert.equal(rejected.code, 'PLAN_EPOCH_REQUIRED', `planEpoch=${String(invalid)} must require an explicit epoch`);
  }

  const snapshot = machine.snapshot();
  assert.equal(snapshot.state, 'automating');
  assert.equal(snapshot.epoch, 1);
  assert.equal(snapshot.takeover.reason, 'cursor_movement');
  assert.deepEqual(snapshot.events.map(event => event.type), [
    'observation',
    'human_takeover',
    'hand_back',
    'observation',
  ]);
});

test('background mode denies foreground actions alongside semantic AX and records foregroundRequired without dispatch', async t => {
  const scenario = await runScenario(t, {
    script: [
      { name: 'click', input: { x: 100, y: 100 } },
      { name: 'type_text', input: { elementId: 'e2', text: 'x', submit: true } },
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'finish', input: { completed: true, answer: 'background mixed done' } },
    ],
    taskOptions: { background: true },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, true);
  assert.deepEqual(scenario.performActions.map(item => item.action), ['ax_press']);
  assert.equal(scenario.performActions[0].elementId, 'e1');
  assert.equal(scenario.performActions.some(item => ['click', 'type_text', 'focus_app', 'key_press'].includes(item.action)), false);
  assert.equal(scenario.helper.state.focusedWindowId, 10);

  assert.equal(scenario.result.actions.length, 1);
  assert.equal(scenario.result.actions[0].mode, 'background_ax');
  assert.equal(scenario.result.actions[0].targeting, 'a11y_id');

  const toolTexts = scenario.gateway.toolTexts();
  const deniedTexts = toolTexts.filter(text => text.includes('BACKGROUND_FOREGROUND_REQUIRED'));
  assert.ok(deniedTexts.length >= 2);
  assert.ok(deniedTexts.every(text => text.includes('No action was dispatched.')));
  assert.ok(deniedTexts.some(text => text.includes('Rerun desktop_task with background:false')));

  const errors = scenario.traceEvents.filter(event => event.event === 'action_error');
  assert.equal(errors.length, 2);
  for (const event of errors) {
    assert.equal(event.code, 'BACKGROUND_FOREGROUND_REQUIRED');
    assert.equal(event.effect, 'not_dispatched');
    assert.equal(event.foregroundOnly, true);
  }
  const actionEvents = scenario.traceEvents.filter(event => event.event === 'action');
  assert.equal(actionEvents.length, 1);
  assert.equal(actionEvents[0].executionMode, 'background_ax');
  assert.equal(actionEvents[0].background, true);
  assert.equal(scenario.result.metrics.counts.executionMode.background_ax, 1);
  assert.equal(scenario.result.grounding.mode, 'auto');
  assert.equal(scenario.result.grounding.a11yEnabled, true);
  assert.equal(scenario.result.grounding.screenOnly, false);
  assert.equal(scenario.result.foregroundRequired, true);
});

test('strict cursor takeover stops before the next dispatch and records takeover state without replay', async t => {
  setStrictTakeoverEnv(t);
  const scenario = await runScenario(t, {
    helperOptions: {
      moveCursorAfterScroll: { x: 900, y: 700 },
    },
    script: [
      { name: 'scroll', input: { x: 500, y: 500, deltaY: 240 } },
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'finish', input: { completed: true, answer: 'should not run' } },
    ],
    taskOptions: { background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, false);
  assert.equal(scenario.result.blocked, 'human_takeover');
  assert.equal(scenario.result.error?.code, 'HUMAN_TAKEOVER_DETECTED');
  assert.equal(scenario.result.error?.state, 'human_takeover');
  assert.equal(scenario.result.error?.requiresReobservationToResume, true);
  assert.ok(scenario.result.error?.distancePx > 180);

  assert.deepEqual(scenario.performActions.map(item => item.action), ['focus_app', 'scroll']);
  assert.equal(scenario.performActions.at(-1).action, 'scroll');
  assert.equal(scenario.helper.state.focusedWindowId, 20);
  assert.equal(scenario.result.actions.length, 2);
  assert.equal(scenario.result.actions[0].tool, 'scroll');
  const ledger = scenario.result.actions[1];
  assert.equal(ledger.tool, 'human_takeover');
  assert.equal(ledger.mode, 'blocked');
  assert.equal(ledger.targeting, 'none');
  assert.equal(ledger.effect, 'not_dispatched');
  assert.equal(ledger.state, 'human_takeover');
  assert.equal(ledger.reason, 'cursor_movement');
  assert.equal(ledger.source, 'cursor');
  assert.equal(ledger.requiresReobservationToResume, true);

  assert.equal(scenario.result.humanTakeover?.state, 'human_takeover');
  assert.equal(scenario.result.humanTakeover?.epoch, 1);
  assert.equal(scenario.result.humanTakeover?.reason, 'cursor_movement');
  assert.equal(scenario.result.humanTakeover?.source, 'cursor');
  assert.equal(scenario.result.humanTakeover?.requiresReobservationToResume, true);
  assert.match(scenario.result.humanTakeover?.resume || '', /new desktop_task/i);
  assert.equal(scenario.result.error?.recovery?.mode, 'human');
  assert.match(scenario.result.error?.recovery?.action || '', /new desktop_task/);
  assert.match(scenario.result.error?.recovery?.action || '', /re-observe/);

  assert.equal(scenario.gateway.requests.length, 2, 'model must not receive another turn after takeover');
  const takeoverEvents = scenario.traceEvents.filter(event => event.event === 'human_takeover');
  assert.equal(takeoverEvents.length, 1);
  assert.equal(takeoverEvents[0].reason, 'cursor_movement');
  assert.equal(takeoverEvents[0].source, 'cursor');
  assert.equal(takeoverEvents[0].state, 'human_takeover');
  assert.equal(takeoverEvents[0].requiresReobservationToResume, true);
  const userAbortedEvents = scenario.traceEvents.filter(event => event.event === 'user_aborted');
  assert.equal(userAbortedEvents.length, 1);
  assert.equal(userAbortedEvents[0].reason, 'cursor_movement');
  assert.equal(userAbortedEvents[0].humanTakeover, true);
  assert.equal(userAbortedEvents[0].state, 'human_takeover');
  assert.equal(userAbortedEvents[0].epoch, 1);
  assert.equal(userAbortedEvents[0].requiresReobservationToResume, true);
  assert.equal(scenario.traceEvents.some(event => event.event === 'action' && event.action === 'ax_press'), false);
});

test('helper human safety_revoked event aborts in-flight task and records handback-required state', async t => {
  const scenario = await runScenario(t, {
    helperOptions: {
      emitEventAfterAction: {
        action: 'scroll',
        event: {
          event: 'safety_revoked',
          reason: 'human_cursor_takeover',
          humanTakeover: true,
          cursor: { x: 999, y: 888 },
        },
      },
    },
    script: [
      { name: 'scroll', input: { x: 500, y: 500, deltaY: 240 } },
      { name: 'click', input: { elementId: 'e1' } },
      { name: 'finish', input: { completed: true, answer: 'should not run' } },
    ],
    taskOptions: { background: false },
  });

  assert.equal(scenario.thrown, null);
  assert.equal(scenario.result.completed, false);
  assert.equal(scenario.result.blocked, 'human_takeover');
  assert.deepEqual(scenario.performActions.map(item => item.action), ['focus_app', 'scroll']);
  assert.equal(scenario.performActions.at(-1).action, 'scroll');
  assert.equal(scenario.gateway.requests.length, 1, 'abort must stop before the next model turn');
  assert.equal(scenario.helper.state.focusedWindowId, 20);

  assert.equal(scenario.result.actions.length, 2);
  const ledger = scenario.result.actions[1];
  assert.equal(ledger.tool, 'human_takeover');
  assert.equal(ledger.mode, 'blocked');
  assert.equal(ledger.effect, 'not_dispatched');
  assert.equal(ledger.state, 'human_takeover');
  assert.equal(ledger.reason, 'human_cursor_takeover');
  assert.equal(ledger.source, 'helper_event');
  assert.equal(ledger.requiresReobservationToResume, true);

  assert.equal(scenario.result.humanTakeover?.state, 'human_takeover');
  assert.equal(scenario.result.humanTakeover?.epoch, 1);
  assert.equal(scenario.result.humanTakeover?.reason, 'human_cursor_takeover');
  assert.equal(scenario.result.humanTakeover?.source, 'helper_event');
  assert.equal(scenario.result.humanTakeover?.requiresReobservationToResume, true);
  assert.match(scenario.result.humanTakeover?.resume || '', /new desktop_task/i);
  assert.match(scenario.result.humanTakeover?.resume || '', /re-observe/);

  const userAborted = scenario.traceEvents.filter(event => event.event === 'user_aborted');
  assert.equal(userAborted.length, 1);
  assert.equal(userAborted[0].humanTakeover, true);
  assert.equal(userAborted[0].state, 'human_takeover');
  assert.equal(userAborted[0].epoch, 1);
  assert.equal(userAborted[0].requiresReobservationToResume, true);

  const takeoverEvents = scenario.traceEvents.filter(event => event.event === 'human_takeover');
  assert.equal(takeoverEvents.length, 1);
  assert.equal(takeoverEvents[0].source, 'helper_event');
  assert.equal(takeoverEvents[0].reason, 'human_cursor_takeover');
  assert.equal(scenario.traceEvents.some(event => event.event === 'action' && event.action === 'ax_press'), false);
});

test('server desktop_task result path returns accurate human takeover recovery for cursor and helper aborts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-cu-desk05-server-'));
  const configPath = path.join(dir, 'local.json');
  await writeFile(configPath, JSON.stringify({
    gatewayUrl: 'http://127.0.0.1:1',
    model: 'synthetic-model',
    gatewayAuthToken: 'synthetic-token',
    allowEmptyAuth: true,
  }), 'utf8');
  const helperPath = path.join(dir, 'fake-helper.mjs');
  await writeFile(helperPath, '// synthetic helper placeholder; test never spawns it\n', 'utf8');

  const prevConfig = process.env.AAP_COMPUTER_USE_CONFIG;
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevHelperBin = process.env.AAP_COMPUTER_HELPER_BIN;
  process.env.AAP_COMPUTER_USE_CONFIG = configPath;
  process.env.AAP_DATA_DIR = path.join(dir, 'data');
  process.env.AAP_COMPUTER_HELPER_BIN = helperPath;

  const tools = new Map();
  const registryKey = '__aapDesk05ServerTestTools';
  globalThis[registryKey] = tools;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@modelcontextprotocol/sdk/server/mcp.js') return { url: 'aap-desk05-test:mcp-server', shortCircuit: true };
      if (specifier === '@modelcontextprotocol/sdk/server/stdio.js') return { url: 'aap-desk05-test:mcp-stdio', shortCircuit: true };
      if (specifier === 'zod') return { url: 'aap-desk05-test:zod', shortCircuit: true };
      if (specifier === './agent-loop.mjs' && String(context.parentURL || '').includes('/computer_use/server.mjs')) {
        return { url: 'aap-desk05-test:agent-loop', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'aap-desk05-test:mcp-server') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export class McpServer {
  registerTool(name, schema, handler) { globalThis['${registryKey}'].set(name, { schema, handler }); }
  async connect() {}
}`,
        };
      }
      if (url === 'aap-desk05-test:mcp-stdio') {
        return { format: 'module', shortCircuit: true, source: 'export class StdioServerTransport {}' };
      }
      if (url === 'aap-desk05-test:zod') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `const makeNode = () => new Proxy(function () {}, {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    if (prop === Symbol.toPrimitive) return () => '';
    if (prop === 'toString') return () => '';
    return makeNode();
  },
  apply() { return makeNode(); },
});
const z = new Proxy(function () {}, {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    return makeNode();
  },
  apply() { return makeNode(); },
});
export { z };`,
        };
      }
      if (url === 'aap-desk05-test:agent-loop') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export async function runDesktopAgentTask(args) {
  const humanTakeover = {
    state: 'human_takeover',
    epoch: 1,
    requiresReobservationToResume: true,
    resume: 'Start a new desktop_task; it must re-observe before dispatching any new action plan.',
  };
  if (String(args.goal).includes('helper')) {
    return {
      completed: false,
      blocked: 'human_takeover',
      answer: 'synthetic helper takeover',
      steps: 1,
      actions: [{ step: 1, tool: 'human_takeover', mode: 'blocked', targeting: 'none', effect: 'not_dispatched', state: 'human_takeover', epoch: 1, reason: 'human_cursor_takeover', source: 'helper_event', requiresReobservationToResume: true }],
      modelRequests: 1,
      usage: { inputTokens: 1, outputTokens: 1 },
      screenshots: [],
      traceId: args.trace.id,
      effect: 'not_dispatched',
      completionStatus: 'partial',
      humanTakeover: { ...humanTakeover, reason: 'human_cursor_takeover', source: 'helper_event' },
    };
  }
  return {
    completed: false,
    blocked: 'human_takeover',
    answer: 'synthetic cursor takeover',
    steps: 1,
    actions: [],
    modelRequests: 2,
    usage: { inputTokens: 1, outputTokens: 1 },
    screenshots: [],
    traceId: args.trace.id,
    effect: 'unknown',
    completionStatus: 'partial',
    error: {
      code: 'HUMAN_TAKEOVER_DETECTED',
      message: 'Human mouse movement detected',
      distancePx: 300,
      state: 'human_takeover',
      epoch: 1,
      requiresReobservationToResume: true,
      recovery: { mode: 'human', action: 'stale cursor recovery text' },
    },
    humanTakeover: { ...humanTakeover, reason: 'cursor_movement', source: 'cursor' },
  };
}`,
        };
      }
      return nextLoad(url, context);
    },
  });

  t.after(async () => {
    hooks.deregister();
    delete globalThis[registryKey];
    if (prevConfig === undefined) delete process.env.AAP_COMPUTER_USE_CONFIG;
    else process.env.AAP_COMPUTER_USE_CONFIG = prevConfig;
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevHelperBin === undefined) delete process.env.AAP_COMPUTER_HELPER_BIN;
    else process.env.AAP_COMPUTER_HELPER_BIN = prevHelperBin;
    await rm(dir, { recursive: true, force: true });
  });

  const serverUrl = new URL('../server.mjs', import.meta.url);
  serverUrl.searchParams.set('desk05-server-test', '1');
  await import(serverUrl.href);
  const registered = tools.get('desktop_task');
  assert.ok(registered?.handler, 'server must register desktop_task handler');

  const cursorResult = await registered.handler({ goal: 'synthetic cursor takeover recovery', readOnly: true }, {});
  assert.equal(cursorResult.isError, true);
  const cursorPayload = cursorResult.structuredContent;
  assert.equal(cursorPayload.blocked, 'human_takeover');
  assert.equal(cursorPayload.recovery?.mode, 'human');
  assert.match(cursorPayload.recovery?.action || '', /new desktop_task/);
  assert.match(cursorPayload.recovery?.action || '', /re-observe/);
  assert.equal(cursorPayload.error?.recovery?.mode, 'human');
  assert.equal(cursorPayload.error?.recovery?.action, cursorPayload.recovery.action);
  assert.equal(cursorPayload.error?.requiresReobservationToResume, true);
  assert.equal(cursorPayload.humanTakeover?.state, 'human_takeover');

  const helperResult = await registered.handler({ goal: 'synthetic helper takeover recovery', readOnly: true }, {});
  const helperPayload = helperResult.structuredContent;
  assert.equal(helperPayload.blocked, 'human_takeover');
  assert.equal(helperPayload.recovery?.mode, 'human');
  assert.equal(helperPayload.recovery?.action, cursorPayload.recovery.action);
  assert.equal(helperPayload.humanTakeover?.source, 'helper_event');
  assert.match(helperPayload.humanTakeover?.resume || '', /new desktop_task/);
  assert.match(helperPayload.humanTakeover?.resume || '', /re-observe/);
});

const W106_WRITE_ACTIONS = [
  "click", "double_click", "right_click", "type_text", "key_press", "key_down", "key_up", "key_hold",
  "hotkey", "scroll", "drag", "drag_path", "ax_press", "ax_set_value", "ax_toggle", "ax_expand",
  "ax_collapse", "ax_select", "clipboard_write", "window_manage", "focus_app", "open_app",
];

test('W1-06 人工接管：按键释放确认严格绑定当前接管轮次与按键实例（B6）', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-key-1', epoch: 0, taskId: 'task-key', tag: 'initial' }).ok, true);
  assert.equal(machine.authorizeDispatch('key_down', { planEpoch: machine.epoch }).ok, true);

  const shift = machine.noteKeyDown('shift');
  const w = machine.noteKeyDown('w');
  assert.equal(shift.ok, true);
  assert.equal(w.ok, true);
  assert.notEqual(shift.instanceId, w.instanceId, '每次按下必须生成唯一按键实例');
  assert.equal(shift.epoch, machine.epoch);

  const takeover = machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  assert.equal(takeover.state, 'human_takeover');
  assert.equal(takeover.releaseRequired.code, 'KEY_RELEASE_REQUIRED');
  assert.equal(takeover.releaseRequired.pending, true);
  assert.equal(takeover.releaseRequired.cancelRequested, false);
  const round = takeover.releaseRequired.round;
  assert.equal(Number.isInteger(round) && round >= 1, true);
  assert.deepEqual(takeover.releaseRequired.keys.map(item => item.instanceId), [shift.instanceId, w.instanceId]);

  assert.equal(machine.noteKeyDown('ctrl').ok, false, '接管期间不得再按下新键');
  assert.equal(machine.noteKeyUp('shift').ok, false, '接管期间不得绕过回执确认');

  // B6 反例 1：缺少轮次 / 旧轮次确认必须被拒。
  const noRound = machine.confirmKeyRelease([{ instanceId: shift.instanceId }]);
  assert.equal(noRound.ok, false);
  assert.equal(noRound.code, 'RELEASE_ROUND_REQUIRED');
  const staleRound = machine.confirmKeyRelease([{ instanceId: shift.instanceId }], { round: round - 1 });
  assert.equal(staleRound.ok, false);
  assert.equal(staleRound.code, 'STALE_RELEASE_ROUND');

  // B6 反例 2：未知按键实例必须被拒且零副作用。
  const forged = machine.confirmKeyRelease([{ instanceId: 'key-forged' }], { round });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'UNKNOWN_KEY_INSTANCE');
  assert.equal(machine.snapshot().releaseRequired.pending, true);
  assert.equal(machine.handBack({ source: 'user' }).code, 'KEY_RELEASE_PENDING');

  // 已发出取消请求 ≠ 收到真实释放回执。
  const cancel = machine.requestCancel({ round });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.cancelRequested, true);
  assert.equal(cancel.pending, true);
  assert.equal(machine.handBack({ source: 'user' }).code, 'KEY_RELEASE_PENDING');
  assert.equal(machine.requestCancel({ round: round - 1 }).code, 'STALE_RELEASE_ROUND');

  // 真实释放回执逐实例确认；重复确认必须被拒。
  const first = machine.confirmKeyRelease([{ instanceId: shift.instanceId }], { round });
  assert.equal(first.ok, true);
  assert.equal(first.pending, true);
  const replayed = machine.confirmKeyRelease([{ instanceId: shift.instanceId }], { round });
  assert.equal(replayed.ok, false);
  assert.equal(replayed.code, 'KEY_ALREADY_RELEASED');

  const second = machine.confirmKeyRelease([{ instanceId: w.instanceId }], { round });
  assert.equal(second.ok, true);
  assert.equal(second.pending, false);
  assert.equal(machine.snapshot().releaseRequired.pending, false);

  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);
  assert.equal(handback.state, 'awaiting_reobservation');
  assert.equal(Number.isInteger(handback.handBackRound) && handback.handBackRound >= 1, true);
});

test('W1-06 原子观察切换：失败、无参或旧观察对象不得解除交还等待（B7）', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-atomic-1', epoch: 0, taskId: 'task-atomic', tag: 'initial' }).ok, true);

  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);
  const handBackRound = handback.handBackRound;
  const before = machine.snapshot();

  const invalidCases = [
    [undefined, 'OBSERVATION_INVALID'],
    [null, 'OBSERVATION_INVALID'],
    ['obs', 'OBSERVATION_INVALID'],
    [[], 'OBSERVATION_INVALID'],
    [{ tag: 'no-id' }, 'OBSERVATION_ID_REQUIRED'],
    [{ observationId: 'obs-atomic-1', epoch: machine.epoch, taskId: 'task-atomic', handBackRound }, 'OBSERVATION_REUSED'],
    [{ observationId: 'obs-old-epoch', epoch: 0, taskId: 'task-atomic', handBackRound }, 'STALE_OBSERVATION'],
    [{ observationId: 'obs-no-epoch', taskId: 'task-atomic', handBackRound }, 'STALE_OBSERVATION'],
    [{ observationId: 'obs-no-task', epoch: machine.epoch, handBackRound }, 'OBSERVATION_TASK_REQUIRED'],
    [{ observationId: 'obs-other-task', epoch: machine.epoch, taskId: 'task-other', handBackRound }, 'OBSERVATION_TASK_MISMATCH'],
    [{ observationId: 'obs-before-handback', epoch: machine.epoch, taskId: 'task-atomic', handBackRound: handBackRound - 1 }, 'OBSERVATION_NOT_AFTER_HANDBACK'],
    [{ observationId: 'obs-no-round', epoch: machine.epoch, taskId: 'task-atomic' }, 'OBSERVATION_NOT_AFTER_HANDBACK'],
  ];

  for (const [meta, code] of invalidCases) {
    const verdict = meta === undefined ? machine.observe() : machine.observe(meta);
    assert.equal(verdict.ok, false, `${JSON.stringify(meta ?? null)} 必须被拒`);
    assert.equal(verdict.code, code, `${JSON.stringify(meta ?? null)} 拒绝码`);
    assert.equal(machine.state, 'awaiting_reobservation', '失败必须保持等待重观察');
    assert.deepEqual(machine.snapshot().events, before.events, '校验失败必须零副作用');
    assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, false);
  }

  const fresh = machine.observe({
    observationId: 'obs-atomic-2',
    epoch: machine.epoch,
    taskId: 'task-atomic',
    handBackRound,
    tag: 'after_handback',
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.state, 'automating');
  assert.equal(fresh.reobservedAfterTakeover, true);
  assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, true);
});

test('W1-06 交还后未重观察：任意写动作 × 任意计划 epoch 续派 100% 被拒绝', () => {
  const writes = W106_WRITE_ACTIONS;
  const planEpochs = [undefined, null, -1, 0, 1, 2, '1', 1.5, Number.NaN];

  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-sweep-1', epoch: 0, taskId: 'task-sweep', tag: 'before_takeover' }).ok, true);
  const staleEpoch = machine.epoch;
  machine.claimTakeover({ reason: 'helper_event', source: 'helper_event' });
  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);

  let authorized = 0;
  let rejected = 0;
  for (const action of writes) {
    for (const planEpoch of planEpochs) {
      const verdict = machine.authorizeDispatch(action, { planEpoch });
      if (verdict.ok) authorized += 1;
      else rejected += 1;
      assert.equal(verdict.ok, false, `${action} planEpoch=${String(planEpoch)} 未重观察前必须被拒`);
      assert.ok(
        ['REOBSERVATION_REQUIRED', 'PLAN_EPOCH_REQUIRED', 'HUMAN_TAKEOVER_ACTIVE'].includes(verdict.code),
        `${action} 拒绝码必须显式，实际 ${verdict.code}`,
      );
    }
  }
  assert.equal(authorized, 0, '未重观察前授权数必须为 0');
  assert.equal(rejected, writes.length * planEpochs.length);
  assert.equal(authorized + rejected, writes.length * planEpochs.length);

  const reobserved = machine.observe({
    observationId: 'obs-sweep-2',
    epoch: machine.epoch,
    taskId: 'task-sweep',
    handBackRound: handback.handBackRound,
    tag: 'after_handback',
  });
  assert.equal(reobserved.ok, true);
  for (const action of writes) {
    const stale = machine.authorizeDispatch(action, { planEpoch: staleEpoch });
    assert.equal(stale.ok, false, `${action} 旧计划必须被拒`);
    assert.equal(stale.code, 'STALE_PLAN');
  }
  assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, true);

  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const secondHandback = machine.handBack({ source: 'user' });
  assert.equal(secondHandback.ok, true);
  assert.equal(machine.observe({
    observationId: 'obs-sweep-3',
    epoch: machine.epoch,
    taskId: 'task-sweep',
    handBackRound: secondHandback.handBackRound,
    tag: 'second_reobservation',
  }).ok, true);
  assert.equal(machine.authorizeDispatch('click', { planEpoch: staleEpoch + 1 }).code, 'STALE_PLAN');
  assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, true);
});

test('W1-06 R3 B6：按键实例 ID 含实例级唯一标识；回执严格类型校验与批内重复检测', () => {
  const machineA = safetyGuard.createHumanTakeoverStateMachine();
  const machineB = safetyGuard.createHumanTakeoverStateMachine();
  for (const machine of [machineA, machineB]) {
    assert.equal(machine.observe({ observationId: `obs-${machine === machineA ? 'a' : 'b'}`, epoch: 0, taskId: 'task-r3', tag: 'initial' }).ok, true);
  }
  const keyA = machineA.noteKeyDown('shift');
  const keyB = machineB.noteKeyDown('shift');
  assert.notEqual(keyA.instanceId, keyB.instanceId, '两个实例首键 instanceId 不得相同');

  machineA.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = machineA.snapshot().releaseRequired.round;

  // 跨任务/跨实例回执重放必须被拒
  const cross = machineA.confirmKeyRelease([{ instanceId: keyB.instanceId }], { round });
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 'UNKNOWN_KEY_INSTANCE');

  // 严格类型校验：只接受非空字符串或 { instanceId: <string> }
  const invalidReceipts = [
    [[{ instanceId: [keyA.instanceId] }]],
    [[{ instanceId: 42 }]],
    [[null]],
    [[[keyA.instanceId]]],
    [['']],
    [[{}]],
    [[{ instanceId: null }]],
  ];
  for (const [receipts] of invalidReceipts) {
    const verdict = machineA.confirmKeyRelease(receipts, { round });
    assert.equal(verdict.ok, false, `${JSON.stringify(receipts)} 必须被拒`);
    assert.equal(verdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
    assert.equal(machineA.snapshot().releaseRequired.pending, true, '拒绝必须零副作用');
  }

  // 批内重复项必须报错且零副作用
  const duplicated = machineA.confirmKeyRelease([keyA.instanceId, keyA.instanceId], { round });
  assert.equal(duplicated.ok, false);
  assert.equal(duplicated.code, 'DUPLICATE_KEY_INSTANCE');
  assert.equal(machineA.snapshot().releaseRequired.pending, true);

  const released = machineA.confirmKeyRelease([{ instanceId: keyA.instanceId }], { round });
  assert.equal(released.ok, true);
  assert.equal(released.pending, false);
});

test('W1-06 R3 B7：observe 先提取全部字段（含 throwing getter）再原子提交', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-b7-1', epoch: 0, taskId: 'task-b7', tag: 'initial' }).ok, true);
  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);
  const before = machine.snapshot();

  const throwing = {
    observationId: 'obs-b7-2',
    epoch: machine.epoch,
    taskId: 'task-b7',
    handBackRound: handback.handBackRound,
  };
  Object.defineProperty(throwing, 'tag', {
    enumerable: true,
    get() { throw new Error('tag getter exploded'); },
  });
  const verdict = machine.observe(throwing);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'OBSERVATION_FIELD_UNREADABLE');
  assert.deepEqual(machine.snapshot(), before, '任何抛错必须保持全快照不变');
  assert.equal(machine.state, 'awaiting_reobservation');
  assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, false);

  // 该观察 ID 未被污染，仍可用合法对象重试
  const retry = machine.observe({
    observationId: 'obs-b7-2',
    epoch: machine.epoch,
    taskId: 'task-b7',
    handBackRound: handback.handBackRound,
    tag: 'after_handback',
  });
  assert.equal(retry.ok, true);
  assert.equal(machine.state, 'automating');
  assert.equal(machine.authorizeDispatch('click', { planEpoch: machine.epoch }).ok, true);
});

test('W1-06 R4 P2 B6-A：回执项 instanceId getter 抛错必须结构化拒绝且零污染', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-b6a-1', epoch: 0, taskId: 'task-b6a', tag: 'initial' }).ok, true);
  const key = machine.noteKeyDown('shift');
  assert.equal(key.ok, true);
  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = machine.snapshot().releaseRequired.round;
  const before = machine.snapshot();

  const throwing = {};
  Object.defineProperty(throwing, 'instanceId', {
    enumerable: true,
    get() { throw new Error('instanceId getter exploded'); },
  });
  const verdict = machine.confirmKeyRelease([throwing], { round });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.deepEqual(machine.snapshot(), before, '抛错必须保持全快照不变');
  assert.equal(machine.snapshot().releaseRequired.pending, true);
  assert.equal(machine.handBack({ source: 'user' }).code, 'KEY_RELEASE_PENDING');

  // 抛错不得污染状态：真实回执仍可正常确认
  const released = machine.confirmKeyRelease([{ instanceId: key.instanceId }], { round });
  assert.equal(released.ok, true);
  assert.equal(released.pending, false);
  assert.equal(machine.handBack({ source: 'user' }).ok, true);
});

test('W1-06 R5 P1 B7：observe 读取 tag getter 期间重入 claimTakeover 必须中止提交并保持接管态零破坏', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-b7r-1', epoch: 0, taskId: 'task-b7r', tag: 'initial' }).ok, true);
  const key = machine.noteKeyDown('shift');
  assert.equal(key.ok, true);

  let reentered = false;
  const hostile = {
    observationId: 'obs-b7r-2',
    epoch: machine.epoch,
    taskId: 'task-b7r',
    handBackRound: 0,
  };
  Object.defineProperty(hostile, 'tag', {
    enumerable: true,
    get() {
      if (!reentered) {
        reentered = true;
        machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
      }
      return 'after_reentrant_takeover';
    },
  });
  const verdict = machine.observe(hostile);
  assert.equal(verdict.ok, false, '重入接管期间不得提交观察');
  assert.equal(verdict.code, 'OBSERVATION_INTERRUPTED_BY_TAKEOVER');
  assert.equal(machine.state, 'human_takeover');
  assert.equal(machine.epoch, 1);
  assert.equal(machine.snapshot().releaseRequired.pending, true, '按键待释放态必须保持');
  assert.equal(machine.authorizeDispatch('click', { planEpoch: 1 }).code, 'HUMAN_TAKEOVER_ACTIVE');

  // 该观察 ID 未被污染：交还并释放按键后仍可用合法对象重试
  const round = machine.snapshot().releaseRequired.round;
  assert.equal(machine.confirmKeyRelease([{ instanceId: key.instanceId }], { round }).ok, true);
  const handback = machine.handBack({ source: 'user' });
  assert.equal(handback.ok, true);
  const retry = machine.observe({
    observationId: 'obs-b7r-2',
    epoch: machine.epoch,
    taskId: 'task-b7r',
    handBackRound: handback.handBackRound,
    tag: 'clean_retry',
  });
  assert.equal(retry.ok, true);
  assert.equal(machine.state, 'automating');
});

test('W1-06 R6 P1 按键释放/按下跨轮重入防护与 P2 加固（events 深拷贝/round getter/撤销 Proxy/handBack releaseRequired）', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-r6-1', epoch: 0, taskId: 'task-r6', tag: 'initial' }).ok, true);
  const key1 = machine.noteKeyDown('shift');
  const key2 = machine.noteKeyDown('w');
  assert.equal(key1.ok, true);
  assert.equal(key2.ok, true);

  // noteKeyDown：key.toString() 内重入 claimTakeover() 后不得写入 pressedKeys
  let reenteredKey = false;
  const hostileKey = {};
  Object.defineProperty(hostileKey, 'toString', {
    get() {
      if (!reenteredKey) {
        reenteredKey = true;
        machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
      }
      return () => 'ctrl';
    },
  });
  const keyDownVerdict = machine.noteKeyDown(hostileKey);
  assert.equal(keyDownVerdict.ok, false);
  assert.equal(keyDownVerdict.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(machine.state, 'human_takeover');
  assert.equal(machine.snapshot().releaseRequired.keys.length, 2, '重入后不得写入新按键');

  // 建档：当前进入第 1 轮接管，含 key1/key2
  const round1 = machine.snapshot().releaseRequired.round;

  // confirmKeyRelease：回执项 released getter 内完成「释放全部→交还→重观察→再接管」切到新一轮，
  // 外层必须立即中止（KEY_RELEASE_INTERRUPTED），绝不误清轮 2 按键
  const hostileReceipt = { instanceId: key1.instanceId };
  let round2 = null;
  let key3 = null;
  let proxyHandback = null;
  Object.defineProperty(hostileReceipt, 'released', {
    enumerable: true,
    get() {
      machine.confirmKeyRelease([key1.instanceId, key2.instanceId], { round: round1 });
      proxyHandback = machine.handBack({ source: 'user' });
      machine.observe({
        observationId: 'obs-r6-proxy',
        epoch: machine.epoch,
        taskId: 'task-r6',
        handBackRound: proxyHandback.handBackRound,
        tag: 'proxy_reobs',
      });
      key3 = machine.noteKeyDown('ctrl');
      machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
      round2 = machine.snapshot().releaseRequired.round;
      return true;
    },
  });
  const interrupted = machine.confirmKeyRelease([hostileReceipt], { round: round1 });
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.code, 'KEY_RELEASE_INTERRUPTED');
  assert.equal(machine.state, 'human_takeover');
  assert.equal(interrupted.state, 'human_takeover');
  assert.equal(machine.snapshot().releaseRequired.pending, true, '轮 2 按键待释放态必须零破坏');
  assert.ok(key3 && key3.ok && key3.instanceId);
  assert.ok(round2 > round1);
  assert.ok(proxyHandback && proxyHandback.ok);

  // 回执项 keys getter 抛错必须结构化拒绝且零污染
  const throwingKeys = { instanceId: key3.instanceId };
  Object.defineProperty(throwingKeys, 'keys', { enumerable: true, get() { throw new Error('keys getter exploded'); } });
  const beforeSnapshot = machine.snapshot();
  const kv = machine.confirmKeyRelease([throwingKeys], { round: round2 });
  assert.equal(kv.ok, false);
  assert.equal(kv.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.deepEqual(machine.snapshot(), beforeSnapshot, '抛错必须零污染');

  // round getter 抛错捕获
  const optionsThrow = {};
  Object.defineProperty(optionsThrow, 'round', { enumerable: true, get() { throw new Error('round getter exploded'); } });
  const rv = machine.confirmKeyRelease([key3.instanceId], optionsThrow);
  assert.equal(rv.ok, false);
  assert.equal(rv.code, 'RELEASE_ROUND_REQUIRED');
  assert.deepEqual(machine.snapshot(), beforeSnapshot);

  // 已撤销 Proxy 回执抛错捕获
  const { proxy: revokedProxy, revoke } = Proxy.revocable([key3.instanceId], {});
  revoke();
  const pv = machine.confirmKeyRelease(revokedProxy, { round: round2 });
  assert.equal(pv.ok, false);
  assert.equal(pv.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.deepEqual(machine.snapshot(), beforeSnapshot);

  // snapshot().events 深拷贝 instanceIds 防外部改写
  const snap = machine.snapshot();
  const releaseEvent = snap.events.find(event => Array.isArray(event.instanceIds));
  assert.ok(releaseEvent, '必须存在带 instanceIds 的事件');
  const originalLen = releaseEvent.instanceIds.length;
  releaseEvent.instanceIds.push('tampered');
  const snap2 = machine.snapshot();
  const releaseEvent2 = snap2.events.find(event => Array.isArray(event.instanceIds));
  assert.equal(releaseEvent2.instanceIds.length, originalLen, '外部改写 events.instanceIds 不得污染内部快照');

  // createBackgroundForegroundRequiredError 对 effect='dispatched', dispatched:false 走 unknown 文案
  const dispatchedErr = safetyGuard.createBackgroundForegroundRequiredError('click', '', { effect: 'dispatched', dispatched: false });
  assert.equal(dispatchedErr.effect, 'unknown');
  assert.equal(dispatchedErr.requiresReadback, true);
  assert.match(dispatchedErr.message, /Side effects are unknown/);
});

test('W1-06 R7 P1-5/P2-1：noteKeyUp 跨轮重入防护、confirmKeyRelease 仅自有属性、events 嵌套对象深拷贝', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-r7-1', epoch: 0, taskId: 'task-r7', tag: 'init' }).ok, true);
  const key1 = machine.noteKeyDown('shift');
  assert.equal(key1.ok, true);

  // noteKeyUp：toString 内重入「接管→确认释放→交还→重观察→新一轮按下→再接管」，
  // 外层必须立即中止，绝不误删新一轮按键。
  let newKey = null;
  let round2 = null;
  const hostileKey = {};
  Object.defineProperty(hostileKey, 'toString', {
    get() {
      machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
      const round1 = machine.snapshot().releaseRequired.round;
      machine.confirmKeyRelease([key1.instanceId], { round: round1 });
      const handBack = machine.handBack({ source: 'user' });
      machine.observe({ observationId: 'obs-r7-2', epoch: machine.epoch, taskId: 'task-r7', handBackRound: handBack.handBackRound, tag: 'reobs' });
      newKey = machine.noteKeyDown('shift');
      machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
      round2 = machine.snapshot().releaseRequired.round;
      return () => 'shift';
    },
  });
  const upVerdict = machine.noteKeyUp(hostileKey);
  assert.equal(upVerdict.ok, false, '重入后 noteKeyUp 必须拒绝');
  assert.equal(machine.state, 'human_takeover');
  assert.ok(newKey && newKey.ok && newKey.instanceId, '重入产生的新一轮按键必须存在');
  assert.ok(round2 > 1, '必须已切到新一轮');
  const manifest = machine.snapshot().releaseRequired;
  assert.equal(manifest.round, round2);
  assert.equal(manifest.pending, true, '新一轮按键必须仍待释放');
  assert.ok(manifest.pendingKeys.some(entry => entry.instanceId === newKey.instanceId), 'noteKeyUp 绝不得误删新一轮按键');

  // confirmKeyRelease：round / instanceId / released 仅接受自有属性（原型继承一律不生效）
  const own = safetyGuard.createHumanTakeoverStateMachine();
  own.observe({ observationId: 'obs-r7-3', epoch: 0, taskId: 'task-r7b', tag: 'init' });
  const key = own.noteKeyDown('ctrl');
  own.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = own.snapshot().releaseRequired.round;

  const roundVerdict = own.confirmKeyRelease([key.instanceId], Object.create({ round }));
  assert.equal(roundVerdict.ok, false, '原型继承 round 不得生效');
  assert.equal(roundVerdict.code, 'RELEASE_ROUND_REQUIRED');
  assert.equal(own.snapshot().releaseRequired.pending, true, '继承 round 不得释放按键');

  const idVerdict = own.confirmKeyRelease([Object.create({ instanceId: key.instanceId })], { round });
  assert.equal(idVerdict.ok, false, '原型继承 instanceId 不得生效');
  assert.equal(idVerdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.equal(own.snapshot().releaseRequired.pending, true, '继承回执不得释放按键');

  const inheritedReleased = Object.create({ released: false });
  inheritedReleased.instanceId = key.instanceId;
  const releasedVerdict = own.confirmKeyRelease([inheritedReleased], { round });
  assert.equal(releasedVerdict.ok, true, '原型继承 released 不得参与判定');
  assert.equal(own.snapshot().releaseRequired.pending, false);

  // P2-1：events 递归深拷贝（对象型 reason/source 与嵌套数组）
  const deep = safetyGuard.createHumanTakeoverStateMachine();
  deep.observe({ observationId: 'obs-r7-4', epoch: 0, taskId: 'task-r7c', tag: 'init' });
  deep.noteKeyDown('alt');
  deep.claimTakeover({ reason: { nested: { deep: [1, 2, 3] } }, source: { tag: { a: 1 } }, detail: { d: { e: [4] } } });
  const first = deep.snapshot().events.find(event => event.type === 'human_takeover');
  assert.ok(first && typeof first.reason === 'object', '事件必须携带对象型 reason');
  first.reason.nested.deep.push('tampered');
  first.source.tag.a = 'tampered';
  const second = deep.snapshot().events.find(event => event.type === 'human_takeover');
  assert.deepEqual(second.reason.nested.deep, [1, 2, 3], '外部改写嵌套数组不得污染内部事件');
  assert.equal(second.source.tag.a, 1, '外部改写嵌套对象不得污染内部事件');
});

test('W1-06 R8 D/E：同轮 noteKeyUp 重入防护、稀疏数组原型继承清键封死、入口纯数据深拷贝', () => {
  const machine = safetyGuard.createHumanTakeoverStateMachine();
  assert.equal(machine.observe({ observationId: 'obs-r8', epoch: 0, taskId: 'task-r8', tag: 'initial' }).ok, true);

  // D1：同轮 toString 内先 noteKeyUp 再 noteKeyDown('shift') —— 外层必须中止，绝不误删新按键实例
  const first = machine.noteKeyDown('a');
  assert.equal(first.ok, true);
  const reentrant = {
    toString() {
      machine.noteKeyUp('a');
      machine.noteKeyDown('shift');
      return 'a';
    },
  };
  const outer = machine.noteKeyUp(reentrant);
  assert.equal(outer.ok, false, '同轮重入必须中止');
  assert.equal(outer.code, 'KEY_UP_INTERRUPTED');
  const pressed = machine.pressedKeys.map(entry => entry.key);
  assert.deepEqual(pressed, ['shift'], '外层绝不得误删重入期间新按下的 shift');

  // D2：稀疏数组原型继承清键绕过必须封死
  const key = machine.noteKeyDown('ctrl');
  machine.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = machine.snapshot().releaseRequired.round;
  const sparse = Array(1);
  Object.setPrototypeOf(sparse, [key.instanceId]);
  const verdict = machine.confirmKeyRelease(sparse, { round });
  assert.equal(verdict.ok, false, '原型继承索引不得清键');
  assert.equal(verdict.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.equal(machine.snapshot().releaseRequired.pending, true, '拒绝必须零污染');

  // E：入口立即纯数据深拷贝；takeover 与 events 各自独立，外部改写与快照改写均不污染内部状态
  const reason = { deep: [{ x: 1 }] };
  const detail = { deep: [{ y: 2 }] };
  const fresh = safetyGuard.createHumanTakeoverStateMachine();
  fresh.observe({ observationId: 'obs-e', epoch: 0, taskId: 'task-e', tag: { deep: [{ x: 1 }] } });
  fresh.claimTakeover({ reason, source: 'cursor', detail });
  reason.deep[0].x = 999;
  detail.deep[0].y = 999;
  const snap = fresh.snapshot();
  assert.equal(snap.takeover.reason.deep[0].x, 1, '外部改写原 reason 不得污染内部 takeover');
  assert.equal(snap.takeover.detail.deep[0].y, 2, '外部改写原 detail 不得污染内部 takeover');
  const takeoverEvent = snap.events.find(event => event.type === 'human_takeover');
  assert.equal(takeoverEvent.reason.deep[0].x, 1, 'events 持有独立深拷贝');
  snap.takeover.reason.deep[0].x = 4242;
  const again = fresh.snapshot();
  assert.equal(again.takeover.reason.deep[0].x, 1, '改写快照返回值不得污染内部状态');
  assert.equal(again.events.find(event => event.type === 'human_takeover').reason.deep[0].x, 1);

  // E：入口绝不执行 accessor getter（占位字符串），快照期零外部 getter 调用
  let getterReads = 0;
  const hostile = safetyGuard.createHumanTakeoverStateMachine();
  hostile.observe({ observationId: 'obs-h', epoch: 0, taskId: 'task-h' });
  const hostileReason = {};
  Object.defineProperty(hostileReason, 'deep', { enumerable: true, get() { getterReads += 1; return [{ x: 1 }]; } });
  hostile.claimTakeover({ reason: hostileReason, source: 'cursor' });
  assert.equal(getterReads, 0, '入口深拷贝不得执行外部 getter');
  assert.equal(hostile.snapshot().takeover.reason.deep, '[accessor]');
  assert.equal(getterReads, 0, 'snapshot 不得执行外部 getter');

  // E：循环引用安全断开
  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  const cyclicMachine = safetyGuard.createHumanTakeoverStateMachine();
  cyclicMachine.observe({ observationId: 'obs-c', epoch: 0, taskId: 'task-c' });
  assert.doesNotThrow(() => cyclicMachine.claimTakeover({ reason: cyclic, source: 'cursor' }));
  assert.equal(cyclicMachine.snapshot().takeover.reason.self, '[circular]');
});
test('W1-06 R9 E/D：observe/claimTakeover/handBack 先纯数据克隆且克隆后复核零重入；confirmKeyRelease 单步描述符防 TOCTOU', () => {
  // 1) claimTakeover：reason Proxy ownKeys 内重入「接管→交还」，外层必须中止且不得覆写状态
  const m1 = safetyGuard.createHumanTakeoverStateMachine();
  m1.observe({ observationId: 'r9-e-1', epoch: 0, taskId: 'task-r9-e', tag: 'init' });
  const hostileClaim = new Proxy({}, {
    ownKeys() {
      m1.claimTakeover({ reason: 'inner_claim', source: 'cursor' });
      m1.handBack({ source: 'inner' });
      return ['deep'];
    },
    getOwnPropertyDescriptor() { return { value: 1, enumerable: true, configurable: true }; },
  });
  const claimVerdict = m1.claimTakeover({ reason: hostileClaim, source: 'cursor' });
  assert.equal(claimVerdict.ok, false, '克隆期重入必须中止外层 claimTakeover');
  assert.equal(claimVerdict.code, 'TAKEOVER_CLAIM_INTERRUPTED');
  assert.equal(m1.state, 'awaiting_reobservation', '外层不得把状态改回 human_takeover 或 automating');
  assert.equal(m1.snapshot().takeover.reason, 'inner_claim', '外层不得覆写内层接管记录');

  // 2) handBack：source Proxy ownKeys 内重入 handBack，外层必须中止
  const m2 = safetyGuard.createHumanTakeoverStateMachine();
  m2.observe({ observationId: 'r9-e-2', epoch: 0, taskId: 'task-r9-e2', tag: 'init' });
  m2.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const hostileSource = new Proxy({}, {
    ownKeys() {
      m2.handBack({ source: 'inner_handback' });
      return ['x'];
    },
    getOwnPropertyDescriptor() { return { value: 1, enumerable: true, configurable: true }; },
  });
  const handBackVerdict = m2.handBack({ source: hostileSource });
  assert.equal(handBackVerdict.ok, false, '克隆期重入必须中止外层 handBack');
  assert.equal(handBackVerdict.code, 'HAND_BACK_INTERRUPTED');
  assert.equal(m2.state, 'awaiting_reobservation');
  assert.equal(m2.handBackRound, 1, '外层不得再次推进 handBackRound');

  // 3) observe：tag Proxy ownKeys 内重入交还，外层必须中止且保持非 automating
  const m3 = safetyGuard.createHumanTakeoverStateMachine();
  m3.observe({ observationId: 'r9-e-3', epoch: 0, taskId: 'task-r9-e3', tag: 'init' });
  m3.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const hostileTag = new Proxy({}, {
    ownKeys() {
      m3.handBack({ source: 'inner' });
      return ['deep'];
    },
    getOwnPropertyDescriptor() { return { value: 1, enumerable: true, configurable: true }; },
  });
  const observeVerdict = m3.observe({ observationId: 'r9-e-obs', epoch: m3.epoch, taskId: 'task-r9-e3', tag: hostileTag });
  assert.equal(observeVerdict.ok, false, '克隆期重入必须中止外层 observe');
  assert.equal(observeVerdict.code, 'OBSERVATION_INTERRUPTED_BY_TAKEOVER');
  assert.notEqual(m3.state, 'automating', '绝不把状态改为 automating 放行派发');

  // 4) D：confirmKeyRelease 单步描述符读取——accessor getter 删除自有项回退原型链亦不得清键
  const m4 = safetyGuard.createHumanTakeoverStateMachine();
  m4.observe({ observationId: 'r9-d-1', epoch: 0, taskId: 'task-r9-d', tag: 'init' });
  const key = m4.noteKeyDown('shift');
  m4.claimTakeover({ reason: 'cursor_movement', source: 'cursor' });
  const round = m4.snapshot().releaseRequired.round;
  const receipts = [null];
  Object.defineProperty(receipts, '0', {
    configurable: true,
    get() { delete receipts[0]; return undefined; },
  });
  Object.setPrototypeOf(receipts, [key.instanceId]);
  const toctou = m4.confirmKeyRelease(receipts, { round });
  assert.equal(toctou.ok, false, 'accessor 返回 undefined 绝不得回退原型继承');
  assert.equal(toctou.code, 'KEY_RELEASE_RECEIPT_INVALID');
  assert.equal(m4.snapshot().releaseRequired.pending, true, '拒绝必须零污染');
  // 自有数据 null：单步描述符读取直接取 null（绝不回退原型链）
  const receipts2 = [null];
  Object.setPrototypeOf(receipts2, [key.instanceId]);
  const ownNull = m4.confirmKeyRelease(receipts2, { round });
  assert.equal(ownNull.ok, false, '自有 null 不得回退原型继承 instanceId');
  assert.equal(m4.snapshot().releaseRequired.pending, true);
});
