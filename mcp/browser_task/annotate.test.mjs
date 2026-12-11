import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANNOTATE_CONTAINER_ID, clearAnnotationsInPage } from './annotate.mjs';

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
