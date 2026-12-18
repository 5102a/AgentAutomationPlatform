import vm from 'node:vm';
import { narratePairedAction, registerPairedGuideTool } from './paired-guide.mjs';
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

function guidePage() {
  const nodes = {};
  const window = { innerWidth: 320, innerHeight: 480 };
  const document = {
    getElementById: id => document.body.root?.id === id ? document.body.root : null,
    body: { appendChild(node) { this.root = node; } },
    createElement: () => ({
      style: {}, offsetWidth: 239, offsetHeight: 124,
      appendChild() {}, remove() { document.body.root = null; },
      setAttribute(name, value) { if (name === 'data-aap-guide') nodes[value] = this; },
      addEventListener(name, fn) { this[name] = fn; },
    }),
  };
  const inPage = fn => vm.runInNewContext('(' + fn.toString() + ')', { window, document });
  return { nodes, window, document, inPage };
}

test('copilot card avoids a bottom-right target and only Next advances the guide', () => {
  const { nodes, window, document, inPage } = guidePage();
  const result = inPage(renderGuideInPage)({
    containerId: GUIDE_CONTAINER_ID, themes: GUIDE_STYLE_THEME, interactiveNext: true,
    markers: [{ box: { x: 264, y: 410, width: 46, height: 40 }, step: '12', title: '收藏' }],
  });
  assert.equal(result.count, 1);
  assert.match(nodes.spotlight.style.maskComposite, /^subtract/);
  assert.ok(parseInt(nodes.card.style.left) + 239 <= 310);
  assert.ok(parseInt(nodes.card.style.top) + 124 < 410);
  assert.equal(nodes.step.textContent, '12');
  assert.equal(window.__aapGuideNextClicked, false);
  nodes.next.click({ stopPropagation() {} });
  assert.equal(window.__aapGuideNextClicked, true);
  inPage(clearGuideInPage)(GUIDE_CONTAINER_ID);
  assert.equal(document.body.root, null);
  assert.equal(window.__aapGuideNextClicked, false);
});

test('selector follows its node after protected scrolling and keeps Next after removal', () => {
  const { nodes, window, document, inPage } = guidePage();
  let tick, scrolls = 0, top = 700;
  const guard = { nodeType: 1, scrollTop: 17 };
  const target = {
    parentElement: guard, isConnected: true, matches: s => s === '#item',
    getBoundingClientRect: () => ({ left: 20, right: 50, width: 30, top, bottom: top + 30, height: 30 }),
    scrollIntoView() { scrolls++; guard.scrollTop = 200; top = 50; },
  };
  window.getComputedStyle = () => ({ overflowY: 'hidden' });
  window.requestAnimationFrame = fn => { tick = fn; return 1; };
  window.cancelAnimationFrame = () => { tick = null; };
  document.querySelector = () => target;
  inPage(renderGuideInPage)({
    containerId: GUIDE_CONTAINER_ID, themes: GUIDE_STYLE_THEME, interactiveNext: true,
    markers: [{ selector: '#item', title: '查看' }], banner: '查看项目',
  });
  document.body.root.isConnected = true;
  assert.equal(guard.scrollTop, 17);
  assert.equal(nodes.frame.style.top, '46px');
  top = 190;
  tick();
  assert.equal(nodes.frame.style.top, '186px');
  assert.match(nodes.spotlight.style.mask, /186px/);
  assert.equal(scrolls, 1);
  target.isConnected = false;
  tick();
  for (const part of ['frame', 'spotlight', 'banner', 'header']) assert.equal(nodes[part].style.display, 'none');
  assert.equal(nodes.missing.style.display, 'block');
  nodes.next.click({ stopPropagation() {} });
  assert.equal(window.__aapGuideNextClicked, true);
  inPage(clearGuideInPage)(GUIDE_CONTAINER_ID);
  assert.equal(tick, null);
});

test('coordinate-only frames retire on scroll and narration alone expires', () => {
  const { nodes, window, document, inPage } = guidePage();
  const listeners = new Map();
  window.addEventListener = (type, fn) => listeners.set(type, fn);
  window.removeEventListener = type => listeners.delete(type);
  let expire;
  window.setTimeout = fn => { expire = fn; return 1; };
  window.clearTimeout = () => { expire = null; };
  const params = { containerId: GUIDE_CONTAINER_ID, themes: GUIDE_STYLE_THEME,
    markers: [{ box: { x: 20, y: 35, width: 100, height: 40 } }] };
  inPage(renderGuideInPage)(params);
  assert.equal(expire, undefined);
  listeners.get('scroll')();
  assert.equal(nodes.frame.style.display, 'none');
  inPage(renderGuideInPage)({ ...params, narrate: true });
  expire();
  assert.equal(document.body.root, null);
  assert.equal(listeners.size, 0);
  assert.equal(expire, null);
});

test('narration clears an unresolved step and does not copy input into the card', async () => {
  const calls = [];
  const page = { evaluate: async (fn, args) => {
    calls.push({ fn, args });
    if (fn.name === 'resolveXPathGeometryInPage' && args.xpath === '/input') return { x: 10, y: 10, width: 60, height: 22 };
  } };
  await narratePairedAction(page, '/input', { op: 'fill', value: 'private-value' }, 1);
  assert.equal(calls.at(-1).args.narrate, true);
  assert.equal(JSON.stringify(calls).includes('private-value'), false);
  await narratePairedAction(page, '/missing', { op: 'click' }, 2);
  assert.equal(calls.at(-1).fn, clearGuideInPage);
});

test('timed-out manual steps clear the guide without claiming progress', async () => {
  let run, cleared;
  registerPairedGuideTool({
    server: { registerTool(name, schema, fn) { run = fn; } },
    handle: fn => fn, getLatest: () => null, recording: { isActive: () => false },
    takeSnapshot: async () => ({ url: 'about:blank', formattedTree: 'snapshot' }),
    toolTimings: [], text: s => s,
  });
  const page = { url: () => 'about:blank', evaluate: async fn => {
    if (fn === renderGuideInPage) return { count: 0 };
    if (fn === clearGuideInPage) cleared = true;
    if (fn === waitForUserActionInPage) {
      await new Promise(resolve => setTimeout(resolve, 510));
      return { reason: 'timeout' };
    }
  } };
  const result = await run(page, { action: 'step', waitMode: 'manual', timeoutMs: 500 });
  assert.match(result, /timed out/);
  assert.doesNotMatch(result, /advanced/);
  assert.equal(cleared, true);
});
