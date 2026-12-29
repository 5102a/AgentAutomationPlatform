import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ANNOTATE_CONTAINER_ID, SEVERITY_STYLES } from './annotate.mjs';
import { GUIDE_CONTAINER_ID, GUIDE_STYLE_THEME } from './guide-overlay.mjs';
import {
  MOBILE_390,
  annotateEnv,
  auditEnv,
  guideEnv,
} from './web03-viewport-fixtures.mjs';

// WEB-03 viewport re-verification matrix: DPR 1.5/2/3, scroll/zoom reopen,
// synthetic modal/overlay occlusion and a 390px mobile viewport. Every fixture
// is a headless DOM/hit-test synthetic; no real browser, extension, profile,
// desktop or network is used. Native system dialogs cannot be driven headless
// and are represented by synthetic dialog/overlay fixtures.

const inBounds = (rect, minX, minY, maxX, maxY, label) => {
  assert.ok(rect.x >= minX && rect.x + rect.width <= maxX,
    `${label} x ${rect.x}..${rect.x + rect.width} must stay within ${minX}..${maxX}`);
  assert.ok(rect.y >= minY && rect.y + rect.height <= maxY,
    `${label} y ${rect.y}..${rect.y + rect.height} must stay within ${minY}..${maxY}`);
};

test('WEB-03 viewport 1: DPR 1.5/2/3 keep CSS-pixel annotation geometry inside a 390px mobile viewport', () => {
  const labels = [];
  for (const dpr of [1.5, 2, 3]) {
    const env = annotateEnv({
      innerWidth: MOBILE_390.width, innerHeight: MOBILE_390.height, dpr,
      visualViewport: { width: MOBILE_390.width, height: MOBILE_390.height, scale: 1, offsetLeft: 0, offsetTop: 0 },
    });
    env.addTarget('#edge', { left: 300, top: 752, width: 80, height: 36 });
    env.addTarget('#top', { left: 12, top: 16, width: 120, height: 44 });
    const result = env.render({
      containerId: ANNOTATE_CONTAINER_ID,
      styles: SEVERITY_STYLES,
      items: [
        { selector: '#edge', label: '右下方高缩放标注标签', severity: 'bug' },
        { selector: '#top', label: '顶部高缩放标注标签', severity: 'warning' },
      ],
    });
    assert.equal(result.placed.length, 2);
    assert.equal(result.missing.length, 0);
    assert.deepEqual({ ...result.placed[0].rect }, { x: 300, y: 752, width: 80, height: 36 });
    const root = env.byId.get(ANNOTATE_CONTAINER_ID);
    assert.equal(root.style.width, '390px', `DPR ${dpr} must not multiply canvas width`);
    assert.equal(root.style.height, '844px', `DPR ${dpr} must not multiply canvas height`);
    for (const item of result.placed) {
      inBounds(item.labelRect, 4, 4, 386, 840, `DPR ${dpr} label`);
      assert.equal(item.labelOverlapped, false, `DPR ${dpr} labels must not overlap`);
    }
    const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'bug');
    assert.equal(boxEl.style.left, '298px');
    assert.equal(boxEl.style.top, '750px');
    labels.push(Array.from(result.placed, item => ({ rect: { ...item.rect }, labelRect: { ...item.labelRect } })));
  }
  assert.deepEqual(labels[0], labels[1], 'DPR 2 must match DPR 1.5 geometry');
  assert.deepEqual(labels[1], labels[2], 'DPR 3 must match DPR 2 geometry');
});

test('WEB-03 viewport 2: zoomed visual viewport re-clamps labels and follows the bound node across scroll and zoom', () => {
  const env = annotateEnv({
    innerWidth: 390, innerHeight: 844, dpr: 3,
    visualViewport: { width: 195, height: 422, scale: 2, offsetLeft: 80, offsetTop: 120 },
  });
  const target = env.addTarget('#zoom', { left: 120, top: 160, width: 60, height: 30 });
  const result = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#zoom', label: '捏合缩放后的标注', severity: 'warning' }],
  });
  assert.equal(result.placed.length, 1);
  const root = env.byId.get(ANNOTATE_CONTAINER_ID);
  inBounds(result.placed[0].labelRect, 84, 124, 271, 538, 'zoom 2 label');

  env.window.visualViewport.offsetLeft = 140;
  env.window.visualViewport.offsetTop = 200;
  target.state.rect = { left: 180, top: 220, width: 60, height: 30 };
  root.__aapRefresh();
  assert.deepEqual({ ...result.placed[0].rect }, { x: 180, y: 220, width: 60, height: 30 });
  inBounds(result.placed[0].labelRect, 144, 204, 331, 618, 'scrolled zoom label');
  const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'warning');
  assert.equal(boxEl.style.left, '178px');
  assert.equal(boxEl.style.top, '218px');

  env.window.visualViewport.scale = 1;
  env.window.visualViewport.width = 390;
  env.window.visualViewport.height = 844;
  env.window.visualViewport.offsetLeft = 0;
  env.window.visualViewport.offsetTop = 0;
  target.state.rect = { left: 20, top: 30, width: 60, height: 30 };
  root.__aapRefresh();
  assert.deepEqual({ ...result.placed[0].rect }, { x: 20, y: 30, width: 60, height: 30 });
  inBounds(result.placed[0].labelRect, 4, 4, 386, 840, 'restored scale label');
  env.clear();
  assert.equal(env.listeners.size, 0, 'clear must detach zoom/scroll listeners');
});

test('WEB-03 viewport 3: modal top-layer overlays at 390px DPR 3 hide anchors that leave the visual viewport', () => {
  const env = annotateEnv({
    innerWidth: 390, innerHeight: 844, dpr: 3, modalOpen: true,
    visualViewport: { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 },
  });
  env.addTarget('#modal-cta', { left: 300, top: 420, width: 70, height: 36 });
  const annotated = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [{ selector: '#modal-cta', label: '合成弹窗内的目标', severity: 'info' }],
  });
  const annotationRoot = env.byId.get(ANNOTATE_CONTAINER_ID);
  assert.ok(env.modal.children.includes(annotationRoot), 'annotation overlay mounts in the synthetic modal host');
  assert.equal(annotationRoot.popoverShown, true);
  assert.equal(annotationRoot.style.width, '390px');
  assert.deepEqual({ ...annotated.placed[0].rect }, { x: 300, y: 420, width: 70, height: 36 });
  inBounds(annotated.placed[0].labelRect, 4, 4, 386, 840, 'modal annotation label');

  const guide = guideEnv({
    innerWidth: 390, innerHeight: 844, modalOpen: true,
    visualViewport: { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 },
  });
  let anchorRect = { left: 300, top: 700, right: 360, bottom: 740, width: 60, height: 40 };
  const anchor = {
    isConnected: true, matches: () => true, checkVisibility: () => true, scrollIntoView() {},
    getBoundingClientRect: () => anchorRect,
  };
  guide.targets.set('#anchor', anchor);
  const first = guide.render({
    containerId: GUIDE_CONTAINER_ID,
    themes: GUIDE_STYLE_THEME,
    interactiveNext: true,
    markers: [{ selector: '#anchor', step: '1', title: '移动端引导' }],
  });
  assert.equal(first.count, 1);
  const guideRoot = guide.byId.get(GUIDE_CONTAINER_ID);
  assert.ok(guide.modal.children.includes(guideRoot), 'guide overlay mounts in the synthetic modal host');
  assert.equal(guideRoot.popoverShown, true);
  assert.equal(guide.nodes.frame.style.display, 'block');
  assert.equal(guide.nodes.frame.style.left, '296px');
  assert.equal(guide.nodes.frame.style.top, '696px');
  const cardLeft = parseInt(guide.nodes.card.style.left, 10);
  const cardTop = parseInt(guide.nodes.card.style.top, 10);
  assert.ok(cardLeft >= 10 && cardLeft + 239 <= 380, `guide card x ${cardLeft}`);
  assert.ok(cardTop >= 10 && cardTop + 124 <= 834, `guide card y ${cardTop}`);

  guide.window.visualViewport.offsetTop = 800;
  guide.window.visualViewport.offsetLeft = 100;
  guide.listeners.get('raf')?.();
  assert.equal(guide.nodes.frame.style.display, 'none', 'anchor outside the zoomed visual viewport must hide');
  assert.equal(guide.nodes.missing.style.display, 'block');

  guide.window.visualViewport.offsetTop = 0;
  guide.window.visualViewport.offsetLeft = 0;
  guide.listeners.get('raf')?.();
  assert.equal(guide.nodes.frame.style.display, 'block', 'reopening the same viewport restores the frame');
  assert.equal(guide.nodes.frame.style.left, '296px');
  assert.equal(guide.nodes.frame.style.top, '696px');
  assert.equal(guide.nodes.missing.style.display, 'none');
  assert.equal(parseInt(guide.nodes.card.style.left, 10), cardLeft);
  assert.equal(parseInt(guide.nodes.card.style.top, 10), cardTop);
  guide.clear();
  assert.equal(guideRoot.removed, true);
});

test('WEB-03 viewport 4: offscreen or scrolled-away targets are incomparable and never reported fixed', () => {
  const outsideVisual = auditEnv({
    width: 1180, height: 820,
    visualViewport: { width: 400, height: 300, scale: 2, offsetLeft: 800, offsetTop: 600 },
  });
  const base = outsideVisual.run({
    op: 'bind',
    marks: [{ id: 'offscreen', selector: '#cta', expected: { minWidth: 100 } }],
  });
  let issue = outsideVisual.run({ ...base, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_outside_viewport');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);
  assert.equal(issue.comparison.after, null, 'unobservable frames must not compute a matched actual value');
  assert.equal(issue.comparison.before.width, 120);

  // Partially intersecting visualViewport with the centre hit point outside.
  const partial = auditEnv({
    width: 1440, height: 900,
    visualViewport: { width: 400, height: 300, scale: 2, offsetLeft: 800, offsetTop: 600 },
  });
  partial.setTargetRect({ x: 700, y: 620, width: 140, height: 24 });
  const partialBase = partial.run({
    op: 'bind',
    marks: [{ id: 'partial', selector: '#cta', expected: { minWidth: 100 } }],
  });
  issue = partial.run({ ...partialBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_outside_viewport');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);
  assert.equal(issue.comparison.after, null, 'partial overlap with centre outside must not compute an actual value');

  // Inside the viewport but with an empty hit-test list: fail closed as occluded.
  const emptyHits = auditEnv({ width: 1180, height: 820 });
  const emptyHitsBase = emptyHits.run({
    op: 'bind',
    marks: [{ id: 'empty-hits', selector: '#cta', expected: { minWidth: 100 } }],
  });
  emptyHits.setHits([]);
  issue = emptyHits.run({ ...emptyHitsBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_occluded');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);
  assert.equal(issue.comparison.after, null, 'empty hit list must not compute a matched actual value');

  const outsideLayout = auditEnv({ width: 1440, height: 900 });
  outsideLayout.setTargetRect({ x: 1600, y: 40, width: 120, height: 24 });
  outsideLayout.setHits([]);
  const layoutBase = outsideLayout.run({
    op: 'bind',
    marks: [{ id: 'outside', selector: '#cta', expected: { minWidth: 100 } }],
  });
  issue = outsideLayout.run({ ...layoutBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_outside_viewport');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);

  const scrolled = auditEnv({ width: 1180, height: 820 });
  const scrollBase = scrolled.run({
    op: 'bind',
    marks: [{ id: 'scrolled', selector: '#cta', expected: { minWidth: 100 } }],
  });
  scrolled.page.scrollY = 400;
  scrolled.setTargetRect({ x: 10, y: -380, width: 120, height: 24 });
  scrolled.setHits([]);
  issue = scrolled.run({ ...scrollBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_outside_viewport');
  assert.equal(issue.comparison.passed, null);
  scrolled.page.scrollY = 0;
  scrolled.setTargetRect({ x: 10, y: 20, width: 120, height: 24 });
  scrolled.setHits([scrolled.first]);
  issue = scrolled.run({ ...scrollBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'resolved');
  assert.equal(issue.reason, null);

  const positive = auditEnv({ width: 1180, height: 820 });
  const positiveBase = positive.run({
    op: 'bind',
    marks: [{ id: 'visible', selector: '#cta', expected: { minWidth: 100 } }],
  });
  issue = positive.run({ ...positiveBase, op: 'verify' }).issues[0];
  assert.equal(issue.status, 'resolved');
  assert.equal(issue.reason, null);
  assert.equal(issue.comparison.passed, true);
});

test('WEB-03 viewport 5: synthetic overlay occlusion at 390px DPR 3 is target_occluded while AAP overlay layers are ignored', () => {
  const viewport = { ...MOBILE_390, width: 390, height: 844, mobile: true, deviceScaleFactor: 3 };
  const env = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
  const base = env.run({
    op: 'bind', viewport,
    marks: [{ id: 'cta', selector: '#cta', expected: { minWidth: 100 } }],
  });
  assert.equal(base.context.mobileVerified, true);
  assert.equal(base.context.dpr, 3);

  const overlay = {
    localName: 'div', id: 'cookie-banner', textContent: 'Accept cookies',
    contains: node => node === overlay, getAttribute: () => null,
  };
  env.setHits([overlay, env.first]);
  let issue = env.run({ ...base, op: 'verify', viewport }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_occluded');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);

  env.page.modalOpen = true;
  env.setHits(null);
  issue = env.run({ ...base, op: 'verify', viewport }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'target_occluded');
  assert.equal(issue.comparison.passed, null);
  env.page.modalOpen = false;

  for (const overlayId of ['__aap_ui_annotations', '__aap_live_guide_root', 'aap-review-ink']) {
    env.setHits([{ localName: 'div', id: overlayId, contains: () => false, getAttribute: () => null }, env.first]);
    issue = env.run({ ...base, op: 'verify', viewport }).issues[0];
    assert.equal(issue.status, 'resolved', `${overlayId} must not count as user-facing occlusion`);
    assert.equal(issue.reason, null);
  }

  env.setHits([env.first, overlay]);
  issue = env.run({ ...base, op: 'verify', viewport }).issues[0];
  assert.equal(issue.status, 'resolved', 'target above an overlay in hit order stays comparable');

  env.setHits(null);
  issue = env.run({ ...base, op: 'verify', viewport }).issues[0];
  assert.equal(issue.status, 'resolved');
});

test('WEB-03 viewport 6: DPR, zoom, device mode, width and scroll changes only resolve when the original state reopens', () => {
  const env = auditEnv({
    width: 390, height: 844, dpr: 1.5,
    visualViewport: { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 },
  });
  const base = env.run({
    op: 'bind',
    marks: [{ id: 'narrow', selector: '#cta', expected: { minWidth: 100 } }],
  });
  const verify = () => env.run({ ...base, op: 'verify' }).issues[0];
  assert.equal(verify().status, 'resolved');

  env.page.devicePixelRatio = 2;
  let issue = verify();
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'context_changed');
  assert.equal(issue.comparison.comparable, false);
  assert.equal(issue.comparison.passed, null);
  env.page.devicePixelRatio = 3;
  assert.equal(verify().reason, 'context_changed');
  env.page.devicePixelRatio = 1.5;
  assert.equal(verify().status, 'resolved');

  env.page.visualViewport = { width: 260, height: 562, scale: 1.5, offsetLeft: 40, offsetTop: 30 };
  issue = verify();
  assert.equal(issue.reason, 'context_changed');
  assert.equal(issue.comparison.passed, null);
  env.page.visualViewport = { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 };
  assert.equal(verify().status, 'resolved');

  env.page.innerWidth = 430;
  assert.equal(verify().reason, 'context_changed');
  env.page.innerWidth = 390;
  assert.equal(verify().status, 'resolved');

  env.page.scrollY = 12;
  env.setTargetRect({ x: 10, y: 8, width: 120, height: 24 });
  issue = verify();
  assert.equal(issue.status, 'resolved');
  assert.equal(issue.comparison.comparable, true);
  env.page.scrollY = 0;
  env.setTargetRect({ x: 10, y: 20, width: 120, height: 24 });
  issue = verify();
  assert.equal(issue.status, 'resolved');
  assert.equal(issue.comparison.comparable, true);

  const mobileEnv = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
  const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'android', deviceScaleFactor: 3 };
  const mobileBase = mobileEnv.run({
    op: 'bind', viewport,
    marks: [{ id: 'mobile', selector: '#cta', expected: { minWidth: 100 } }],
  });
  assert.equal(mobileBase.context.mobileVerified, true);
  assert.equal(mobileEnv.run({ ...mobileBase, op: 'verify', viewport }).issues[0].status, 'resolved');

  mobileEnv.page.devicePixelRatio = 2;
  issue = mobileEnv.run({ ...mobileBase, op: 'verify', viewport: { ...viewport, deviceScaleFactor: 2 } }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'context_changed');
  assert.equal(issue.comparison.passed, null);
  mobileEnv.page.devicePixelRatio = 3;

  issue = mobileEnv.run({ ...mobileBase, op: 'verify', viewport: { ...viewport, mobile: false } }).issues[0];
  assert.equal(issue.status, 'needs_review');
  assert.equal(issue.reason, 'context_changed');
  assert.equal(issue.comparison.passed, null);
  assert.equal(mobileEnv.run({ ...mobileBase, op: 'verify', viewport }).issues[0].status, 'resolved');
});

test('WEB-03 viewport 7: hidden, removed, missing and ambiguous targets fail closed at 390px DPR 3', () => {
  const env = annotateEnv({
    innerWidth: 390, innerHeight: 844, dpr: 3,
    visualViewport: { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 },
  });
  env.addTarget('#visible', { left: 20, top: 30, width: 100, height: 40 });
  env.addTarget('#vis-hidden', { left: 20, top: 100, width: 100, height: 40 }, { visibility: 'hidden', opacity: '1', display: 'block' });
  env.addTarget('#opacity-zero', { left: 20, top: 170, width: 100, height: 40 }, { visibility: 'visible', opacity: '0', display: 'block' });
  env.addTarget('#display-none', { left: 20, top: 240, width: 100, height: 40 }, { visibility: 'visible', opacity: '1', display: 'none' });
  env.addTarget('#zero-rect', { left: 20, top: 310, width: 0, height: 40 });
  const rendered = env.render({
    containerId: ANNOTATE_CONTAINER_ID,
    styles: SEVERITY_STYLES,
    items: [
      { selector: '#visible', label: '可见目标', severity: 'bug' },
      { selector: '#vis-hidden', label: 'visibility', severity: 'warning' },
      { selector: '#opacity-zero', label: 'opacity', severity: 'ok' },
      { selector: '#display-none', label: 'display', severity: 'info' },
      { selector: '#zero-rect', label: 'zero', severity: 'bug' },
      { selector: '#missing', label: '缺失', severity: 'bug' },
      { box: { x: 10, y: 10, width: 0, height: 20 }, label: '无效框', severity: 'bug' },
    ],
  });
  assert.equal(rendered.placed.length, 1);
  assert.deepEqual(Array.from(rendered.missing, item => [item.index, item.reason]), [
    [2, 'target_hidden'],
    [3, 'target_hidden'],
    [4, 'target_hidden'],
    [5, 'target_hidden'],
    [6, 'target_not_found'],
    [7, 'invalid_box'],
  ]);

  const bound = env.targets.get('#visible');
  bound.el.computedStyle = { visibility: 'hidden', opacity: '1', display: 'block' };
  env.addTarget('#visible', { left: 260, top: 500, width: 100, height: 40 });
  const root = env.byId.get(ANNOTATE_CONTAINER_ID);
  root.__aapRefresh();
  assert.equal(rendered.placed[0].missing, true, 'hidden bound target becomes missing');
  const boxEl = root.children.find(node => node.attrs['data-aap-severity'] === 'bug');
  assert.equal(boxEl.style.display, 'none');
  bound.el.computedStyle = { visibility: 'visible', opacity: '1', display: 'block' };
  bound.state.rect = { left: 40, top: 60, width: 100, height: 40 };
  root.__aapRefresh();
  assert.ok(!rendered.placed[0].missing);
  assert.deepEqual({ ...rendered.placed[0].rect }, { x: 40, y: 60, width: 100, height: 40 });

  const audit = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
  const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'android', deviceScaleFactor: 3 };
  const base = audit.run({
    op: 'bind', viewport,
    marks: [
      { id: 'hidden', selector: '#cta', expected: { minWidth: 100 } },
      { id: 'gone', selector: '#missing', expected: { minWidth: 100 } },
    ],
  });
  assert.equal(base.issues[1].status, 'needs_review');
  assert.equal(base.issues[1].reason, 'target_unavailable');
  assert.equal(base.marks[1].missing, true);

  const verifyHidden = () => audit.run({ ...base, op: 'verify', viewport }).issues;
  audit.first.checkVisibility = () => false;
  let issues = verifyHidden();
  assert.equal(issues[0].status, 'needs_review');
  assert.equal(issues[0].reason, 'target_missing_hidden_or_ambiguous');
  assert.equal(issues[0].comparison.comparable, false);
  assert.equal(issues[0].comparison.passed, null);
  audit.first.checkVisibility = () => true;

  audit.setTargetRect({ x: 10, y: 20, width: 0, height: 24 });
  issues = verifyHidden();
  assert.equal(issues[0].reason, 'target_missing_hidden_or_ambiguous');
  assert.equal(issues[0].comparison.passed, null);
  audit.setTargetRect({ x: 10, y: 20, width: 120, height: 24 });
  assert.equal(verifyHidden()[0].status, 'resolved');

  audit.rows.shift();
  issues = verifyHidden();
  assert.equal(issues[0].status, 'needs_review');
  assert.equal(issues[0].reason, 'target_missing_hidden_or_ambiguous');
  assert.equal(issues[1].status, 'needs_review');
  assert.equal(issues[1].reason, 'target_missing_hidden_or_ambiguous');

  const ambiguous = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
  const dup = ambiguous.add('row-1');
  const dupBase = ambiguous.run({
    op: 'bind', viewport,
    marks: [{ id: 'dup', selector: '#cta', expected: { minWidth: 100 } }],
  });
  assert.equal(dupBase.issues[0].target.ambiguous, true);
  assert.equal(dupBase.issues[0].status, 'needs_review');
  assert.equal(dupBase.issues[0].reason, 'ambiguous_identity');
  ambiguous.rows.splice(ambiguous.rows.indexOf(dup), 1);
  const dupVerify = ambiguous.run({ ...dupBase, op: 'verify', viewport }).issues[0];
  assert.equal(dupVerify.status, 'needs_review');
  assert.equal(dupVerify.reason, 'target_missing_hidden_or_ambiguous');
  assert.equal(dupVerify.comparison.passed, null);
});

test('WEB-03 viewport 8: direct browser_inspect reports partial annotationsMissing at 390px DPR 3 and still fails closed when none render', async t => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-web03-viewport-'));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = tempRoot;
  process.env.AAP_STATE_DB = path.join(tempRoot, 'state', 'aap.db');
  t.after(async () => {
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    delete globalThis.__aapWeb03ViewportSessionFactory;
    await rm(tempRoot, { recursive: true, force: true });
  });
  const origin = 'https://example.test';
  let screenshotCalls = 0;
  let cleared = 0;
  let renderResult = {
    placed: [{ index: 1, severity: 'bug', label: '可见目标', rect: { x: 20, y: 30, width: 100, height: 40 }, labelRect: { x: 20, y: -39, width: 160, height: 31 }, labelOverlapped: false }],
    missing: [
      { index: 2, label: '隐藏目标', reason: 'target_hidden' },
      { index: 3, label: '缺失目标', reason: 'target_not_found' },
    ],
  };
  globalThis.__aapWeb03ViewportSessionFactory = () => ({
    page: {
      url: () => origin + '/page',
      goto: async () => ({ status: 200 }),
      evaluate: async (fn) => {
        if (typeof fn === 'string') {
          return { currentUrl: origin + '/page', readyState: 'complete', hasMainContent: true };
        }
        if (fn?.name === 'renderAnnotationsInPage') return renderResult;
        if (fn?.name === 'clearAnnotationsInPage') { cleared += 1; return undefined; }
        return {};
      },
      snapshot: async () => ({ formattedTree: '[0-1] button' }),
      sendCDP: async method => {
        if (method === 'Page.captureScreenshot') screenshotCalls += 1;
        return { data: Buffer.from('fake-png').toString('base64') };
      },
    },
    getDiagnostics: async () => ({}),
    finish: async () => ({ status: 'closed' }),
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('direct-tools.mjs')) {
        const source = [
          'export async function probeNativeProvider() { return { reachable: true }; }',
          'export async function notifyNativeProviderHeaderSync() { return { synced: false, reason: "mock" }; }',
          'export async function listNativeBrowserTabs() { return { ok: true, provider: "web03-viewport-test", focusedWindowId: 1, tabs: [] }; }',
          'export async function connectStagehandNative() { return globalThis.__aapWeb03ViewportSessionFactory(); }',
        ].join('\n');
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let registerDirectBrowserTools;
  try {
    ({ registerDirectBrowserTools } = await import('./direct-tools.mjs?web03-viewport=1'));
  } finally {
    hooks.deregister();
  }
  const { z } = await import('zod');
  const tools = new Map();
  registerDirectBrowserTools({
    server: { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) },
    config: {
      browserProviders: [{ name: 'web03-viewport-test', transport: 'stagehand-native', default: true, enabled: true, origins: [origin] }],
    },
    configFile: path.join(tempRoot, 'local.json'),
    recoveryRoot: path.join(tempRoot, 'recovery'),
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: z.url({ protocol: /^https?$/ }),
      mockRouteSchema: z.object({}),
      viewportSchema: z.object({}),
      clipRectSchema: z.object({}),
      colorSchemeSchema: z.enum(['light', 'dark']),
    },
    compactDiagnostics: d => d,
    summarizeDiagnosticsCounts: () => null,
  });
  const inspect = tools.get('browser_inspect').handler;
  const partial = await inspect({
    startUrl: origin + '/page',
    captureScreenshot: true,
    annotations: [
      { selector: '#visible', label: '可见目标', severity: 'bug' },
      { selector: '#hidden', label: '隐藏目标' },
      { selector: '#missing', label: '缺失目标' },
    ],
  }, { signal: new AbortController().signal });
  assert.notEqual(partial.isError, true, 'partial annotations must return a receipt');
  const receipt = JSON.parse(partial.content[0].text);
  assert.deepEqual(receipt.annotationsMissing, [
    { index: 2, label: '隐藏目标', reason: 'target_hidden' },
    { index: 3, label: '缺失目标', reason: 'target_not_found' },
  ]);
  assert.equal(receipt.screenshot.annotations.length, 1);
  assert.equal(receipt.screenshot.annotations[0].label, '可见目标');
  assert.deepEqual(receipt.screenshot.annotationsMissing, receipt.annotationsMissing);
  assert.equal(screenshotCalls, 1);
  assert.ok(cleared >= 1, 'partial annotations clean up the overlay after capture');

  renderResult = {
    placed: [],
    missing: [
      { index: 1, label: '隐藏目标', reason: 'target_hidden' },
      { index: 2, label: '缺失目标', reason: 'target_not_found' },
    ],
  };
  const empty = await inspect({
    startUrl: origin + '/page',
    captureScreenshot: true,
    annotations: [
      { selector: '#hidden', label: '隐藏目标' },
      { selector: '#missing', label: '缺失目标' },
    ],
  }, { signal: new AbortController().signal });
  assert.equal(empty.isError, true, 'all-missing annotations must fail closed');
  assert.match(empty.content[0].text, /No annotation targets were visible in the viewport/);
  assert.match(empty.content[0].text, /target_hidden/);
  assert.match(empty.content[0].text, /target_not_found/);
  assert.equal(screenshotCalls, 1, 'all-missing annotations must not capture a screenshot');
});

test('WEB-03 viewport 9: the 16-scenario incomparable screenshot matrix reports zero false resolutions', () => {
  const desktop = () => {
    const env = auditEnv({ width: 390, height: 844, dpr: 1.5 });
    const base = env.run({
      op: 'bind',
      marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
    });
    return { env, base, verify: () => env.run({ ...base, op: 'verify' }).issues[0] };
  };
  const mobile = () => {
    const env = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
    const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'android', deviceScaleFactor: 3 };
    const base = env.run({
      op: 'bind', viewport,
      marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
    });
    return { env, viewport, base, verify: v => env.run({ ...base, op: 'verify', viewport: v || viewport }).issues[0] };
  };
  const overlay = { localName: 'div', id: 'sheet', contains: n => n === overlay, getAttribute: () => null };
  const scenarios = [
    ['outside visual viewport', () => {
      const m = mobile();
      m.env.page.visualViewport = { width: 200, height: 200, scale: 2, offsetLeft: 0, offsetTop: 500 };
      return m.verify();
    }],
    ['outside layout viewport', () => {
      const d = desktop();
      d.env.setTargetRect({ x: 700, y: 20, width: 120, height: 24 });
      d.env.setHits([]);
      return d.verify();
    }],
    ['partially intersecting with centre outside', () => {
      const env = auditEnv({
        width: 390, height: 844, dpr: 1.5,
        visualViewport: { width: 200, height: 300, scale: 2, offsetLeft: 100, offsetTop: 0 },
      });
      const base = env.run({
        op: 'bind',
        marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
      });
      return env.run({ ...base, op: 'verify' }).issues[0];
    }],
    ['in-viewport empty hit list', () => {
      const d = desktop();
      d.env.setHits([]);
      return d.verify();
    }],
    ['scrolled out of view', () => {
      const d = desktop();
      d.env.page.scrollY = 500;
      d.env.setTargetRect({ x: 10, y: -480, width: 120, height: 24 });
      d.env.setHits([]);
      return d.verify();
    }],
    ['synthetic overlay at centre', () => {
      const m = mobile();
      m.env.setHits([overlay, m.env.first]);
      return m.verify();
    }],
    ['synthetic modal at centre', () => {
      const m = mobile();
      m.env.page.modalOpen = true;
      return m.verify();
    }],
    ['DPR changed', () => {
      const m = mobile();
      m.env.page.devicePixelRatio = 2;
      return m.verify({ ...m.viewport, deviceScaleFactor: 2 });
    }],
    ['pinch zoom changed', () => {
      const d = desktop();
      d.env.page.visualViewport = { width: 260, height: 562, scale: 1.5, offsetLeft: 0, offsetTop: 0 };
      return d.verify();
    }],
    ['width changed', () => {
      const d = desktop();
      d.env.page.innerWidth = 430;
      return d.verify();
    }],
    ['device mode changed', () => {
      const m = mobile();
      return m.verify({ ...m.viewport, mobile: false });
    }],
    ['visibility check false', () => {
      const m = mobile();
      m.env.first.checkVisibility = () => false;
      return m.verify();
    }],
    ['zero-size rect', () => {
      const m = mobile();
      m.env.setTargetRect({ x: 10, y: 20, width: 0, height: 24 });
      return m.verify();
    }],
    ['target removed', () => {
      const m = mobile();
      m.env.rows.shift();
      return m.verify();
    }],
    ['route changed', () => {
      const m = mobile();
      m.env.page.location.href = 'https://example.test/other';
      return m.verify();
    }],
    ['preview active', () => {
      const m = mobile();
      m.env.page.document.getElementById = () => ({ matches: () => true });
      return m.verify();
    }],
  ];
  let misreports = 0;
  for (const [name, scenario] of scenarios) {
    const issue = scenario();
    if (issue.status !== 'needs_review' || issue.comparison.passed !== null || issue.comparison.comparable !== false) {
      misreports += 1;
      assert.fail(`${name}: expected needs_review/incomparable, got ${issue.status}/${issue.reason}/${JSON.stringify(issue.comparison)}`);
    }
  }
  assert.equal(misreports, 0);
  const control = desktop();
  const resolved = control.verify();
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.comparison.passed, true);
  assert.equal(resolved.comparison.comparable, true);
});

test('WEB-03 viewport 10: 9 组视口/主题/DPR/滚动位/目标身份/只截图反例全部不可比且零误判，桌面/窄屏/移动分列不混算', () => {
  const bindOne = (env, extra = {}) => env.run({
    op: 'bind',
    marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
    ...extra,
  });
  const expectIncomparable = (issue, reason, label) => {
    assert.equal(issue.status, 'needs_review', `${label}: must not be reported resolved`);
    if (reason) assert.equal(issue.reason, reason, label);
    assert.equal(issue.comparison.comparable, false, `${label}: comparable must be false`);
    assert.equal(issue.comparison.passed, null, `${label}: passed must be null`);
  };

  // 1) 前后视口尺寸不一致（桌面 1440 → 1280）
  const vp = auditEnv({ width: 1440, height: 900 });
  const vpBase = bindOne(vp);
  vp.page.innerWidth = 1280;
  expectIncomparable(vp.run({ ...vpBase, op: 'verify' }).issues[0], 'context_changed', 'viewport size drift');

  // 2) 前后可视视口缩放/偏移不一致
  const zoom = auditEnv({ width: 1440, height: 900 });
  const zoomBase = bindOne(zoom);
  zoom.page.visualViewport = { width: 720, height: 450, scale: 2, offsetLeft: 0, offsetTop: 0 };
  expectIncomparable(zoom.run({ ...zoomBase, op: 'verify' }).issues[0], 'context_changed', 'visual viewport drift');

  // 3) 主题漂移（浅色 → 深色）
  const theme = auditEnv({ width: 1440, height: 900, dark: false });
  const themeBase = bindOne(theme);
  theme.page.matchMedia = query => ({ matches: query === '(prefers-color-scheme: dark)' });
  expectIncomparable(theme.run({ ...themeBase, op: 'verify' }).issues[0], 'context_changed', 'theme drift');

  // 4) DPR 漂移（1 → 2）
  const dpr = auditEnv({ width: 1440, height: 900, dpr: 1 });
  const dprBase = bindOne(dpr);
  dpr.page.devicePixelRatio = 2;
  expectIncomparable(dpr.run({ ...dprBase, op: 'verify' }).issues[0], 'context_changed', 'DPR drift');

  // 5) 滚动位漂移导致目标离开可见视口（保留 viewport 6 中「同屏可见滚动」可比的既有约定）
  const scroll = auditEnv({ width: 1440, height: 900 });
  const scrollBase = bindOne(scroll);
  scroll.page.scrollY = 600;
  scroll.setTargetRect({ x: 10, y: -560, width: 120, height: 24 });
  scroll.setHits([]);
  expectIncomparable(scroll.run({ ...scrollBase, op: 'verify' }).issues[0], 'target_outside_viewport', 'scroll drift offscreen');

  // 6) 目标元素身份漂移（同名节点重复出现 → 歧义）
  const identity = auditEnv({ width: 1440, height: 900 });
  const identityBase = bindOne(identity);
  identity.add('row-1', '确认');
  expectIncomparable(identity.run({ ...identityBase, op: 'verify' }).issues[0], 'target_missing_hidden_or_ambiguous', 'target identity ambiguous');

  // 7) 目标元素被替换/移除
  const removed = auditEnv({ width: 1440, height: 900 });
  const removedBase = bindOne(removed);
  removed.rows.shift();
  expectIncomparable(removed.run({ ...removedBase, op: 'verify' }).issues[0], 'target_missing_hidden_or_ambiguous', 'target removed');

  // 8) 只截图未核终态：无客观预期的人工判断项 / 冻结截图项均不得判已修好
  const human = auditEnv({ width: 1440, height: 900 });
  const humanBase = human.run({ op: 'bind', marks: [{ id: 'h', selector: '#cta', label: '仅凭截图人工确认' }] });
  const humanIssue = human.run({ ...humanBase, op: 'verify' }).issues[0];
  assert.equal(humanIssue.judgment, 'human');
  assert.equal(humanIssue.status, 'needs_review');
  assert.equal(humanIssue.comparison.passed, null);
  assert.equal(humanIssue.comparison.comparable, false);
  const frozen = auditEnv({ width: 1440, height: 900 });
  const frozenBase = frozen.run({
    op: 'bind',
    marks: [{ id: 'f', domBinding: false, box: { x: 10, y: 20, width: 120, height: 24 }, expected: { minWidth: 100 } }],
  });
  expectIncomparable(frozen.run({ ...frozenBase, op: 'verify' }).issues[0], 'target_missing_hidden_or_ambiguous', 'frozen screenshot-only');

  // 9) 移动/桌面模式与窄屏/桌面口径不一致（不可跨口径判修好）
  const mobile = auditEnv({ width: 390, height: 844, dpr: 3, mobile: true });
  const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'android', deviceScaleFactor: 3 };
  const mobileBase = bindOne(mobile, { viewport });
  expectIncomparable(mobile.run({ ...mobileBase, op: 'verify', viewport: { ...viewport, mobile: false } }).issues[0], 'context_changed', 'mobile mode drift');
  const desktop = auditEnv({ width: 1440, height: 900 });
  const desktopBase = bindOne(desktop);
  desktop.page.innerWidth = 800;
  desktop.page.innerHeight = 600;
  desktop.page.visualViewport = { width: 800, height: 600, scale: 1, offsetLeft: 0, offsetTop: 0 };
  desktop.setTargetRect({ x: 10, y: 20, width: 120, height: 24 });
  desktop.setHits([desktop.first]);
  const narrowed = desktop.run({ ...desktopBase, op: 'verify' }).issues[0];
  expectIncomparable(narrowed, 'context_changed', 'desktop narrowed to narrow viewport');

  // 视口分列口径：桌面 / 窄屏 / 移动模拟严格分列，不混算
  assert.equal(auditEnv({ width: 1440, height: 900 }).run({ op: 'audit' }).context.viewportClass, 'desktop');
  assert.equal(auditEnv({ width: 360, height: 780 }).run({ op: 'audit' }).context.viewportClass, 'narrow');
  assert.equal(mobile.run({ op: 'audit', viewport }).context.viewportClass, 'mobile-emulated');
  assert.equal(mobile.run({ op: 'audit', viewport }).context.mobileVerified, true);
  assert.equal(auditEnv({ width: 1440, height: 900 }).run({ op: 'audit' }).context.mobileVerified, false);

  // 正对照：同状态复验仍可 resolved
  const control = auditEnv({ width: 1440, height: 900 });
  const controlBase = bindOne(control);
  const fixed = control.run({ ...controlBase, op: 'verify' }).issues[0];
  assert.equal(fixed.status, 'resolved');
  assert.equal(fixed.comparison.passed, true);
});

test('WEB-03 viewport 11: unknown viewport class and one-sided visualViewport are never comparable and never resolve', () => {
  const env = auditEnv({ width: 1440, height: 900 });
  const base = env.run({
    op: 'bind',
    marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
  });
  // 1) innerWidth 非法 → viewportClass 必须为 unknown，且不可比
  env.page.innerWidth = Number.NaN;
  const unknown = env.run({ ...base, op: 'verify' }).issues[0];
  assert.equal(unknown.verificationContext.viewportClass, 'unknown');
  assert.equal(unknown.status, 'needs_review');
  assert.equal(unknown.reason, 'context_changed');
  assert.equal(unknown.comparison.comparable, false);
  assert.equal(unknown.comparison.passed, null);
  // 2) visualViewport 单侧缺失（after 缺失）→ 不可比
  const env2 = auditEnv({ width: 1440, height: 900 });
  const base2 = env2.run({
    op: 'bind',
    marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }],
  });
  env2.page.visualViewport = undefined;
  const missing = env2.run({ ...base2, op: 'verify' }).issues[0];
  assert.equal(missing.status, 'needs_review');
  assert.equal(missing.reason, 'context_changed');
  assert.equal(missing.comparison.passed, null);
  // 3) 正对照：桌面可分辨且 resolved
  const ok = auditEnv({ width: 1440, height: 900 });
  const okBase = ok.run({ op: 'bind', marks: [{ id: 'm', selector: '#cta', expected: { minWidth: 100 } }] });
  assert.equal(ok.run({ ...okBase, op: 'verify' }).issues[0].status, 'resolved');
});
