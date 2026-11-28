import assert from 'node:assert/strict';
import test from 'node:test';
import { browserTaskSystemPrompt } from './browser-task-prompt.mjs';
import {
  GUIDE_CONTAINER_ID,
  GUIDE_STYLE_THEME,
  clearGuideInPage,
  renderGuideInPage,
  waitForUserActionInPage,
} from './guide-overlay.mjs';

test('guide-overlay exports valid theme and functions', () => {
  assert.equal(GUIDE_CONTAINER_ID, '__aap_live_guide_root');
  assert.ok(GUIDE_STYLE_THEME.action.border);
  assert.ok(GUIDE_STYLE_THEME.focus.border);
  assert.ok(GUIDE_STYLE_THEME.warning.border);
  assert.ok(GUIDE_STYLE_THEME.ok.border);
  assert.equal(typeof renderGuideInPage, 'function');
  assert.equal(typeof clearGuideInPage, 'function');
  assert.equal(typeof waitForUserActionInPage, 'function');
});

test('browserTaskSystemPrompt adapts for narrate and copilot guideMode', () => {
  const copilot = browserTaskSystemPrompt({ paired: true, preflight: true, readOnlyMode: true, guideMode: 'copilot' });
  assert.ok(copilot.includes('HUMAN-IN-THE-LOOP COPILOT MODE'));
  assert.ok(copilot.includes('guide({ action: "step"'));

  const narrate = browserTaskSystemPrompt({ paired: true, preflight: true, guideMode: 'narrate' });
  assert.ok(narrate.includes('NARRATED ONBOARDING MODE'));
});
