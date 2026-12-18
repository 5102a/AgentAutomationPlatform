import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { reviewAudit } from './review-audit.mjs';

// Use the serialized function as the browser would. Keep page fixtures local.
function fixture() {
  const rows = [];
  function add(name, x) {
    const row = { textContent: name, getAttribute: () => null };
    const rect = { x, y: 20, width: 40, height: 20 };
    const el = {
      localName: 'button', textContent: '查看', parentElement: row, rect,
      get previousElementSibling() { return rows[rows.indexOf(el) - 1]; },
      getBoundingClientRect: () => rect,
      getAttribute: () => null,
      closest: css => css.includes('li,') ? row : null,
      matches: css => css.startsWith('button') || css === '*',
    };
    rows.push(el);
    return el;
  }
  const first = add('private-A', 10);
  add('private-B', 70);
  const document = {
    getElementById: () => null,
    getElementsByTagName: () => rows,
    elementFromPoint: () => first,
    querySelectorAll: css => css === '#first' ? rows.slice(0, 1) : css === '#last' ? rows.slice(-1) : [],
  };
  const page = { document, matchMedia: () => ({ matches: false }), location: { href: 'https://example.test/?secret' },
    innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    getComputedStyle: () => ({ visibility: 'visible', padding: '2px' }) };
  const run = options => runInNewContext('(' + reviewAudit + ')(options)', { ...page, options });
  return { rows, first, add, page, run };
}

test('review follows record identity after reorder and never closes on ambiguity or disappearance', () => {
  const { rows, first, run, add } = fixture();
  const baseline = run({ op: 'bind', marks: [{ id: 'a', selector: '#first', expected: { minWidth: 60 } }] });
  assert.doesNotMatch(JSON.stringify(baseline), /private|secret/);
  const verify = () => run({ ...baseline, op: 'verify' });
  assert.equal(verify().issues[0].status, 'open');
  rows.reverse();
  first.rect.x = 90;
  first.rect.width = 80;
  assert.equal(verify().issues[0].status, 'resolved');
  assert.equal(verify().issues[0].comparison.before.width, 40);
  assert.equal(verify().issues[0].comparison.after.width, 80);
  assert.equal(verify().issues[0].comparison.passed, true);
  assert.equal(verify().marks[0].box.x, 90);
  add('private-A', 110);
  assert.equal(verify().issues[0].status, 'needs_review');
  rows.splice(1);
  assert.equal(verify().issues[0].status, 'needs_review');
  assert.equal(verify().marks.length, 0);
});

test('review requires objective expectations, same context and no preview', () => {
  const { page, run } = fixture();
  const baseline = run({ op: 'bind', marks: [
    { id: 'h', points: [{ x: 20, y: 20 }], label: '改进视觉层次' },
    { id: 'p', selector: '#first', expected: { width: 40 } },
    { id: 'u', selector: '#missing' },
  ] });
  assert.equal(baseline.marks[2].missing, true);
  assert.equal(baseline.marks[2].selector, undefined);
  const verify = () => run({ ...baseline, op: 'verify' }).issues;
  assert.deepEqual(Array.from(verify(), i => i.status), ['needs_review', 'resolved', 'needs_review']);
  page.innerWidth = 900;
  assert.equal(verify()[1].reason, 'context_changed');
  page.innerWidth = 800;
  page.document.getElementById = () => ({});
  assert.equal(verify()[1].reason, 'preview_active');
  page.location.href += '#another';
  assert.equal(verify()[1].reason, 'route_changed');
});

test('review measures gaps and filters sensitive audit fields', () => {
  const { first, run } = fixture();
  const report = run({ op: 'measure', selectors: ['#first', '#last'] });
  const gap = report.marks.find(m => m.id === 'gap-x-0');
  assert.equal(gap.kind, 'doubleArrow');
  assert.equal(gap.label, '20 px');
  assert.equal(gap.points[0].x, 50);
  assert.equal(gap.points[1].x, 70);
  assert.equal(report.marks.find(m => m.id === 'align-y-0').dash, true);
  assert.equal(report.marks.find(m => m.id === 'width-0').box.width, 40);
  assert.equal(report.alignment[0].gapX, 20);
  assert.equal(report.alignment[0].centerY, 0);
  assert.equal(report.measurements[0].styles.padding, '2px');
  const audit = { issues: { a11yIssues: [
    { selector: '#first', rect: first.rect, text: 'private', kind: 'small-touch-target' },
  ] } };
  const baseline = run({ op: 'audit', audit });
  assert.doesNotMatch(JSON.stringify(baseline), /private/);
  first.rect.height = 32;
  assert.equal(run({ ...baseline, op: 'verify' }).issues[0].status, 'resolved');
  assert.throws(() => run({ op: 'preview', selector: '#first', styles: { color: 'url(https://example.org)' } }), /Unsupported/);
});

test('ambiguity at capture survives removal of one duplicate', () => {
  const { run, rows, add } = fixture();
  add('private-A', 110);
  const baseline = run({ op: 'bind', marks: [{ id: 'a', selector: '#first', expected: { width: 40 } }] });
  assert.equal(baseline.issues[0].target.ambiguous, true);
  rows.shift();
  assert.equal(run({ ...baseline, op: 'verify' }).issues[0].status, 'needs_review');
});

test('review reports visible state evidence separately and avoids guessing errors from alerts', () => {
  const { page, first, run } = fixture();
  first.localName = 'div';
  first.textContent = 'private-A';
  first.querySelectorAll = () => [];
  first.querySelector = () => null;
  first.matches = css => css === '[role=alert]' || css.includes('[data-state=empty]');
  page.document.querySelectorAll = css =>
    css.startsWith('[data-state=empty]') || css.startsWith('[role=alert]') ? [first] : [];
  const report = run({ op: 'audit' });
  assert.equal(report.states.length, 2);
  assert.equal(report.issues.length, 1);
  assert.equal(report.issues[0].rule, 'empty-feedback');
  assert.equal(report.issues[0].judgment, 'human');
  assert.equal(report.issues[0].status, 'needs_review');
  assert.doesNotMatch(JSON.stringify(report), /private/);
  const checked = run({ op: 'verify', issues: report.issues });
  assert.equal(checked.issues[0].comparison.passed, null);
});


test('mobile review verifies phone signals and rechecks fixes after layout viewport changes', () => {
  const { page, first, run } = fixture();
  const viewport = { width: 390, height: 844, mobile: true, mobilePlatform: 'ios', deviceScaleFactor: 3 };
  const root = { localName: 'html', scrollWidth: 1020, clientWidth: 980,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 980, height: 300 }),
    getAttribute: () => null, closest: () => null, matches: css => css === 'html' };
  Object.assign(page, { innerWidth: 980, devicePixelRatio: 3,
    screen: { width: 390, height: 844, orientation: { type: 'portrait-primary' } },
    visualViewport: { width: 980, height: 2120, scale: 390 / 980, offsetLeft: 0, offsetTop: 0 },
    navigator: { userAgent: 'iPhone Mobile private', maxTouchPoints: 5 },
    matchMedia: query => ({ matches: query === '(pointer: coarse)' }) });
  page.document.getElementsByTagName = tag => tag === 'html' ? [root] : [first];
  page.document.querySelectorAll = css => css === 'html' ? [root]
    : css === 'button,a[href],input,select,textarea,[role=button]' ? [first] : [];
  first.contains = el => el === first;
  const before = run({ op: 'audit', viewport });
  assert.equal(before.context.mobileVerified, true);
  assert.equal(before.context.visualViewport.width, 980);
  assert.equal(before.context.screen.width, 390);
  assert.equal(before.context.orientation, 'portrait-primary');
  assert.equal(before.context.maxTouchPoints, 5);
  assert.doesNotMatch(JSON.stringify(before), /private/);
  assert.deepEqual(Array.from(before.issues, i => i.rule), ['mobile-viewport','responsive-width','small-touch-target']);
  page.innerWidth = root.clientWidth = root.scrollWidth = 390;
  first.rect.height = 36;
  page.document.querySelector = () => ({ content: 'width=device-width, initial-scale=1, private' });
  const fixed = run({ ...before, op: 'verify', viewport });
  assert.equal(fixed.context.metaViewport.initialScale, 1);
  assert.ok(fixed.issues.every(i => i.status === 'resolved'));
  assert.doesNotMatch(JSON.stringify(fixed), /private/);
  assert.ok(run({ ...before, op: 'verify' }).issues.every(i => i.status === 'needs_review'));
  assert.throws(() => run({ op: 'audit', viewport: { ...viewport, mobilePlatform: 'android' } }), /phone UA/);
  page.navigator.maxTouchPoints = 0;
  assert.throws(() => run({ op: 'audit', viewport }), /touch emulation/);
});
