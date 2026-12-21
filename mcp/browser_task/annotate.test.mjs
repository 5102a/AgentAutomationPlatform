import vm from 'node:vm';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANNOTATE_CONTAINER_ID, clearAnnotationsInPage, renderAnnotationsInPage, SEVERITY_STYLES } from './annotate.mjs';

test('clearAnnotationsInPage removes the temporary annotation overlay and restores clean page DOM', () => {
  let removed = false;
  const fakeNode = { remove() { removed = true; } };
  const prevDoc = globalThis.document;
  globalThis.document = {
    getElementById(id) {
      return id === ANNOTATE_CONTAINER_ID ? fakeNode : null;
    },
  };
  try {
    clearAnnotationsInPage(ANNOTATE_CONTAINER_ID);
    assert.equal(removed, true);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('all four annotation labels keep numbered dots and measured bounds on a narrow screen', () => {
  const make = () => ({
    style: {}, children: [], append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) { this[name] = value; }, offsetWidth: 161, offsetHeight: 31,
  });
  const document = { body: make(), createElement: make, getElementById: () => null };
  const render = vm.runInNewContext('(' + renderAnnotationsInPage.toString() + ')', {
    document, window: { innerWidth: 320, innerHeight: 640 },
  });
  const items = ['bug', 'warning', 'ok', 'info'].map((severity, i) => ({
    severity, label: '窄屏文字可读性检查', box: { x: 270, y: 60 + 140 * i, width: 40, height: 30 },
  }));
  const { placed } = render({ containerId: ANNOTATE_CONTAINER_ID, items, styles: SEVERITY_STYLES });
  const labels = document.body.children[0].children.filter(node => node['data-aap-label']);
  assert.equal(labels.length, items.length);
  for (const [i, label] of labels.entries()) {
    const { x, width } = placed[i].labelRect;
    assert.equal(width, 161);
    assert.ok(x + width <= 316);
    assert.equal(label.style.background, '#fff');
    assert.equal(label.children[0].textContent, String(i + 1));
    assert.equal(label.children[0].style.background, SEVERITY_STYLES[items[i].severity].badge);
    assert.equal(label.children[0].style.alignItems, 'center');
    assert.equal(label.children[0].style.justifyContent, 'center');
  }
});
