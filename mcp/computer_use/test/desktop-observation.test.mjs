import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VERIFICATION_STATES } from '../../shared/pulse-contract.mjs';
import {
  formatAuxiliaryRoiNote,
  formatAxVerificationBanner,
  selectObserveStrategy,
  verifyDesktopAxOutcome,
} from '../desktop-observation.mjs';
import { normalizeDesktopActionItem } from '../agent-loop.mjs';
import { pruneMessageImages } from '../vlm-client.mjs';

test('selectObserveStrategy negotiates observe_fused only when helper advertises it and no ROI/fast-path applies', () => {
  assert.equal(selectObserveStrategy({
    helperCapabilities: { observeFused: true },
    hasRegion: false,
    allowA11y: true,
    skipCachedEmptyA11y: false,
    hasVerifyResult: false,
  }), 'observe_fused');

  // macOS / Linux / legacy helpers without observeFused gracefully stay sequential
  assert.equal(selectObserveStrategy({ helperCapabilities: {} }), 'sequential');
  assert.equal(selectObserveStrategy({ helperCapabilities: { observeFused: true }, hasRegion: true }), 'sequential');
  assert.equal(selectObserveStrategy({ helperCapabilities: { observeFused: true }, hasVerifyResult: true }), 'sequential');
  assert.equal(selectObserveStrategy({ helperCapabilities: { observeFused: true }, allowA11y: false }), 'sequential');
});

test('formatAuxiliaryRoiNote emits read-only reference coordinates anchored to 0..1000 main view', () => {
  const note = formatAuxiliaryRoiNote({ x: 120, y: 240, width: 300, height: 180 });
  assert.match(note, /REFERENCE ONLY/);
  assert.match(note, /x=120\.\.420, y=240\.\.420/);
  assert.match(note, /MAIN VIEW 0\.\.1000/);
});

test('verifyDesktopAxOutcome checks ax_set_value rollback and ax_press toggle/navigation state changes', () => {
  const beforeEl = { id: 'e3', role: 'text_field', title: 'Username', value: '' };
  const verifiedSet = verifyDesktopAxOutcome({
    action: 'ax_set_value',
    elementId: 'e3',
    beforeEl,
    expectedText: 'alice',
    afterA11y: { elements: [{ id: 'e3', role: 'text_field', title: 'Username', value: 'alice' }] },
  });
  assert.equal(verifiedSet.state, VERIFICATION_STATES.VERIFIED);
  assert.match(formatAxVerificationBanner(verifiedSet), /\[AX VERIFIED:/);

  const rolledBack = verifyDesktopAxOutcome({
    action: 'ax_set_value',
    elementId: 'e3',
    beforeEl,
    expectedText: 'alice',
    afterA11y: { elements: [{ id: 'e3', role: 'text_field', title: 'Username', value: '' }] },
  });
  assert.equal(rolledBack.state, VERIFICATION_STATES.FAILED);
  assert.match(formatAxVerificationBanner(rolledBack), /\[AX CONTRADICTED:/);

  const toggled = verifyDesktopAxOutcome({
    action: 'ax_press',
    elementId: 'e5',
    beforeEl: { id: 'e5', role: 'check_box', title: 'Auto Save', toggleState: 'off' },
    afterA11y: { elements: [{ id: 'e5', role: 'check_box', title: 'Auto Save', toggleState: 'on' }] },
  });
  assert.equal(toggled.state, VERIFICATION_STATES.VERIFIED);
  assert.match(toggled.summary, /toggleState:off->on/);
});

test('normalizeDesktopActionItem normalizes cross-model tool argument aliases safely', () => {
  assert.deepEqual(
    normalizeDesktopActionItem({ op: 'Click', element_id: 'e12', x: '420', y: '310' }),
    { op: 'Click', element_id: 'e12', type: 'click', elementId: 'e12', x: 420, y: 310 },
  );
  assert.deepEqual(
    normalizeDesktopActionItem({ action: 'click', coordinate: [250, 680], elementId: 'undefined' }),
    { action: 'click', coordinate: [250, 680], type: 'click', x: 250, y: 680 },
  );
  assert.deepEqual(
    normalizeDesktopActionItem({ type: 'type_text', id: 'e4', value: 'hello', key: 'Enter' }),
    { type: 'type_text', id: 'e4', value: 'hello', key: 'Enter', elementId: 'e4', text: 'hello', keys: ['Enter'] },
  );
  assert.deepEqual(
    normalizeDesktopActionItem({ type: 'ax_toggle', targetId: 'e9', target_state: 'OFF' }),
    { type: 'ax_toggle', targetId: 'e9', target_state: 'OFF', elementId: 'e9', targetState: 'off' },
  );
  assert.deepEqual(
    normalizeDesktopActionItem({ type: 'click', 'elementId shapes:': 'e16' }),
    { type: 'click', 'elementId shapes:': 'e16', elementId: 'e16' },
  );
  assert.deepEqual(
    normalizeDesktopActionItem({ type: 'click', 'elementId shaped': 'e18' }),
    { type: 'click', 'elementId shaped': 'e18', elementId: 'e18' },
  );
});

test('pruneMessageImages folds images in KV-cache strides when foldStride > 1', () => {
  const mkMsg = n => ({
    role: 'user',
    content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: `img${n}` } }],
  });
  const three = [mkMsg(1), mkMsg(2), mkMsg(3)];
  assert.equal(pruneMessageImages(three, 2, { foldStride: 2 }), three);
  const four = [mkMsg(1), mkMsg(2), mkMsg(3), mkMsg(4)];
  const prunedStride2 = pruneMessageImages(four, 2, { foldStride: 2 });
  assert.equal(prunedStride2[0].content[0].type, 'text');
  assert.equal(prunedStride2[1].content[0].type, 'text');
  assert.equal(prunedStride2[2].content[0].type, 'image');
  assert.equal(prunedStride2[3].content[0].type, 'image');
  const prunedStride1 = pruneMessageImages(three, 2);
  assert.equal(prunedStride1[0].content[0].type, 'text');
  assert.equal(prunedStride1[1].content[0].type, 'image');
  assert.equal(prunedStride1[2].content[0].type, 'image');
});
