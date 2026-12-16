import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactBrowserMessages } from './browser-agent-loop.mjs';
import {
  SNAPSHOT_DELTA_HEADER_RE,
  createSnapshotDeltaTracker,
  detectSnapshotMeta,
  resolveSafeSnapshotFoldCount,
} from './snapshot-delta.mjs';

function makeSnapshotBody(linesCount, prefix = 'Row', changedIdx = -1, changedLabel = 'Updated') {
  const rows = [];
  for (let i = 1; i <= linesCount; i += 1) {
    const label = i === changedIdx ? changedLabel : `${prefix} item number ${i} with sample controls`;
    rows.push(`[0-${i}] button "${label}"`);
  }
  return `[0-0] main "Main"\n  ${rows.join('\n  ')}`;
}

test('resolveSafeSnapshotFoldCount guarantees zero orphan deltas across exhaustive 1-Full+2-Delta sequences', () => {
  // Generate all valid sequences of length 1..11 where each item is 'full' or 'delta'
  // (constrained to index 0 === 'full' and at most 2 consecutive 'delta' items).
  let checked = 0;
  function dfs(seq, consecutiveDeltas, maxLen) {
    if (seq.length > 0 && seq.length === maxLen) {
      checked += 1;
      for (const maxSnapshots of [1, 2, 3]) {
        for (const foldStride of [1, 2, 3]) {
          const metas = seq.map(kind => ({ kind }));
          const foldCount = resolveSafeSnapshotFoldCount(metas, { maxSnapshots, foldStride });
          assert.ok(foldCount >= 0 && foldCount <= seq.length);
          const remaining = seq.slice(foldCount);
          if (remaining.length > 0) {
            assert.equal(remaining[0], 'full', `orphan delta exposed: seq=${seq.join(',')} fold=${foldCount}`);
          }
        }
      }
      return;
    }
    dfs([...seq, 'full'], 0, maxLen);
    if (seq.length > 0 && consecutiveDeltas < 2) {
      dfs([...seq, 'delta'], consecutiveDeltas + 1, maxLen);
    }
  }
  for (let len = 1; len <= 11; len += 1) dfs([], 0, len);
  assert.ok(checked > 500);
});

test('createSnapshotDeltaTracker computes star diffs D1 and D2 directly against F0 and resets on drift or URL change', () => {
  const tracker = createSnapshotDeltaTracker();
  const baseBody = makeSnapshotBody(20);

  const f0 = tracker.present({ url: 'https://app.test/list', formattedBody: baseBody });
  assert.equal(f0.kind, 'full');
  assert.equal(f0.anchorSeq, 1);

  // D1 alters line 5
  const s1Body = makeSnapshotBody(20, 'Row', 5, 'Edited Five');
  const d1 = tracker.present({ url: 'https://app.test/list', formattedBody: s1Body });
  assert.equal(d1.kind, 'delta');
  assert.equal(d1.deltaIndex, 1);
  assert.equal(d1.anchorSeq, 1);
  assert.match(d1.text, SNAPSHOT_DELTA_HEADER_RE);
  assert.match(d1.text, /\+ .*Edited Five/);
  assert.ok(d1.savedChars > 0);

  // D2 reverts line 5 and edits line 12 -> computed directly against F0 (NOT D1), so Edited Five is NOT in REMOVED!
  const s2Body = makeSnapshotBody(20, 'Row', 12, 'Edited Twelve');
  const d2 = tracker.present({ url: 'https://app.test/list', formattedBody: s2Body });
  assert.equal(d2.kind, 'delta');
  assert.equal(d2.deltaIndex, 2);
  assert.equal(d2.anchorSeq, 1);
  assert.doesNotMatch(d2.text, /Edited Five/, 'D2 must diff directly against F0 without chaining through D1');
  assert.match(d2.text, /Edited Twelve/);

  // 3rd update after 2 deltas automatically resets to a new Full Anchor (#4)
  const f3 = tracker.present({ url: 'https://app.test/list', formattedBody: s2Body });
  assert.equal(f3.kind, 'full');
  assert.equal(f3.anchorSeq, 4);

  // >= 30% drift immediately resets to Full
  const majorChange = makeSnapshotBody(20, 'CompletelyDifferentPrefix');
  const drifted = tracker.present({ url: 'https://app.test/list', formattedBody: majorChange });
  assert.equal(drifted.kind, 'full');

  // Small delta followed by URL change resets to Full
  const smallD = tracker.present({ url: 'https://app.test/list', formattedBody: makeSnapshotBody(20, 'CompletelyDifferentPrefix', 2, 'Minor') });
  assert.equal(smallD.kind, 'delta');
  const nav = tracker.present({ url: 'https://app.test/other', formattedBody: makeSnapshotBody(20, 'CompletelyDifferentPrefix', 2, 'Minor') });
  assert.equal(nav.kind, 'full');
});

test('compactBrowserMessages never folds a Full Anchor while retaining its dependent Delta', () => {
  const tracker = createSnapshotDeltaTracker();
  const baseBody = makeSnapshotBody(20);
  const f0 = tracker.present({ url: 'https://app.test/form', formattedBody: baseBody });
  const d1 = tracker.present({ url: 'https://app.test/form', formattedBody: makeSnapshotBody(20, 'Row', 3, 'Changed 3') });
  const d2 = tracker.present({ url: 'https://app.test/form', formattedBody: makeSnapshotBody(20, 'Row', 4, 'Changed 4') });

  assert.equal(detectSnapshotMeta(`URL: https://app.test/form\n\n${d1.text}`).kind, 'delta');

  const messages = [
    { role: 'user', content: 'Fill form' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__stagehand__snapshot', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: `URL: https://app.test/form\n\n${f0.text}` }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'mcp__stagehand__run', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: `Executed 1/1 action(s).\nURL: https://app.test/form\n\n${d1.text}` }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'mcp__stagehand__run', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: `Executed 1/1 action(s).\nURL: https://app.test/form\n\n${d2.text}` }] },
  ];

  // With maxSnapshots = 2, raw cutoff is index 1 (D1). Safe folding must pull back to 0 so F0 stays intact!
  const compacted = compactBrowserMessages(messages, { maxSnapshots: 2, foldStride: 1 });
  const firstSnapText = compacted[2].content[0].content;
  assert.doesNotMatch(firstSnapText, /\[Earlier page snapshot folded/);
  assert.match(firstSnapText, /\[0-1\] button/);
});
