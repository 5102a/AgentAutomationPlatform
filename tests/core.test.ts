import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSteps } from '@aap/core';
import { chooseRange } from '../src/mv/source.ts';

test('plans have separately addressable steps and reject forward or cyclic dependencies', () => {
  const steps = planSteps([
    { key: 'data', capability: 'select', needs: [] },
    { key: 'clip', capability: 'render', needs: ['data'] },
    { key: 'qc', capability: 'verify', needs: ['data', 'clip'] },
  ]);
  assert.deepEqual(steps[2].upstreams, [steps[0].id, steps[1].id]);
  assert.throws(() => planSteps([
    { key: 'a', capability: 'select', needs: ['b'] },
    { key: 'b', capability: 'render', needs: ['a'] },
  ]), /尚未定义/);
});

test('a new target can change the selected whole-verse range', () => {
  const ranges = [
    { id: 'invalid', start: 0, end: 8, lineCount: 1 },
    { id: 'first', start: 40.083, end: 67.85, lineCount: 4 },
    { id: 'second', start: 133.5, end: 154.267, lineCount: 3 },
  ];
  assert.equal(chooseRange(ranges, 30).id, 'first');
  assert.equal(chooseRange(ranges, 21).id, 'second');
  assert.throws(() => chooseRange(ranges.slice(0, 1), 30), /没有/);
});
