import assert from 'node:assert/strict';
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

  const beforeObservation = machine.authorizeDispatch('click');
  assert.equal(beforeObservation.ok, false);
  assert.equal(beforeObservation.code, 'OBSERVATION_REQUIRED');
  assert.equal(beforeObservation.state, 'idle');

  assert.equal(machine.observe({ tag: 'initial' }).ok, true);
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

  assert.equal(machine.observe({ tag: 'after_handback' }).ok, true);
  assert.equal(machine.state, 'automating');

  const stalePlan = machine.authorizeDispatch('click', { planEpoch: 0 });
  assert.equal(stalePlan.ok, false);
  assert.equal(stalePlan.code, 'STALE_PLAN');
  assert.equal(stalePlan.epoch, 1);
  assert.equal(stalePlan.planEpoch, 0);

  const freshPlan = machine.authorizeDispatch('click', { planEpoch: 1 });
  assert.equal(freshPlan.ok, true);
  assert.equal(freshPlan.epoch, 1);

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

  assert.equal(scenario.gateway.requests.length, 2, 'model must not receive another turn after takeover');
  const takeoverEvents = scenario.traceEvents.filter(event => event.event === 'human_takeover');
  assert.equal(takeoverEvents.length, 1);
  assert.equal(takeoverEvents[0].reason, 'cursor_movement');
  assert.equal(takeoverEvents[0].source, 'cursor');
  assert.equal(takeoverEvents[0].state, 'human_takeover');
  assert.equal(takeoverEvents[0].requiresReobservationToResume, true);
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
