import { computeNormalizedSemanticHash } from '../shared/pulse-contract.mjs';

export const SNAPSHOT_DELTA_HEADER_RE = /^\[SNAPSHOT DELTA #(\d+) vs Anchor #(\d+)\b/m;

/**
 * Classifies a formatted snapshot or tool output snippet as a star-diff delta
 * (referencing a prior Full Anchor) or a standalone Full snapshot.
 */
export function detectSnapshotMeta(text) {
  if (typeof text !== 'string' || !text) {
    return { kind: 'full', deltaIndex: 0, anchorSeq: null };
  }
  const match = SNAPSHOT_DELTA_HEADER_RE.exec(text);
  if (!match) {
    return { kind: 'full', deltaIndex: 0, anchorSeq: null };
  }
  return {
    kind: 'delta',
    deltaIndex: Number(match[1]) || 1,
    anchorSeq: Number(match[2]) || 0,
  };
}

/**
 * Computes how many leading snapshot entries may be folded safely while keeping
 * `maxSnapshots` recent entries AND ensuring the earliest retained snapshot is
 * always a `'full'` anchor (never leaving an orphan delta without its base anchor).
 */
export function resolveSafeSnapshotFoldCount(snapshotMetas = [], {
  maxSnapshots = 2,
  foldStride = 1,
} = {}) {
  const total = Array.isArray(snapshotMetas) ? snapshotMetas.length : 0;
  const keepCount = Math.max(1, Number(maxSnapshots) || 1);
  if (total <= keepCount) return 0;

  const rawFold = Math.max(0, total - keepCount);
  const stride = Math.max(1, Math.floor(Number(foldStride) || 1));
  let foldCount = stride > 1 ? Math.floor(rawFold / stride) * stride : rawFold;
  if (foldCount >= total) foldCount = total - 1;

  while (foldCount > 0 && foldCount < total && snapshotMetas[foldCount]?.kind === 'delta') {
    foldCount -= 1;
  }
  return Math.max(0, foldCount);
}

function isHeadingOrContextLine(line) {
  return /^\s*(?:\[\d+(?:-\d+)*\]\s*)?(?:heading|navigation|main|banner|dialog|alertdialog|form|table|region)\b/i.test(line);
}

/**
 * Computes a direct line-level star diff between an anchor snapshot (`anchorLines`)
 * and the current snapshot (`currentLines`), capturing local context headings.
 */
function computeStarDiff(anchorLines, currentLines) {
  const anchorSet = new Set(anchorLines);
  const currentSet = new Set(currentLines);
  const anchorCounts = new Map();
  for (const line of anchorLines) {
    anchorCounts.set(line, (anchorCounts.get(line) || 0) + 1);
  }
  const currentCounts = new Map();
  for (const line of currentLines) {
    currentCounts.set(line, (currentCounts.get(line) || 0) + 1);
  }

  const added = [];
  const addedSeen = new Map();
  let lastHeading = '';
  let unchanged = 0;

  for (let i = 0; i < currentLines.length; i += 1) {
    const line = currentLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isHeadingOrContextLine(trimmed)) lastHeading = trimmed.slice(0, 120);

    const aCount = anchorCounts.get(line) || 0;
    const seen = (addedSeen.get(line) || 0) + 1;
    addedSeen.set(line, seen);
    if (!anchorSet.has(line) || seen > aCount) {
      added.push({
        line,
        context: lastHeading && lastHeading !== trimmed ? lastHeading : '',
      });
    } else {
      unchanged += 1;
    }
  }

  const removed = [];
  const removedSeen = new Map();
  for (let i = 0; i < anchorLines.length; i += 1) {
    const line = anchorLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cCount = currentCounts.get(line) || 0;
    const seen = (removedSeen.get(line) || 0) + 1;
    removedSeen.set(line, seen);
    if (!currentSet.has(line) || seen > cCount) {
      removed.push(trimmed);
    }
  }

  return { added, removed, unchanged };
}

/**
 * Stateful session helper implementing the `1 Full + <= 2 Deltas` non-recursive
 * star-diff protocol with automatic reset to a Full Anchor on navigation or >=30% drift.
 */
export function createSnapshotDeltaTracker({
  maxDeltasPerAnchor = 2,
  maxDiffRatio = 0.30,
  minLinesForDelta = 12,
  minCharsForDelta = 500,
} = {}) {
  let anchorUrl = null;
  let anchorLines = null;
  let anchorSeq = 0;
  let deltasSinceAnchor = 0;
  let seq = 0;

  return {
    reset() {
      anchorUrl = null;
      anchorLines = null;
      deltasSinceAnchor = 0;
    },

    present({
      url = '',
      formattedBody = '',
      full = false,
      forceFull = false,
      overlayBlock = '',
    } = {}) {
      seq += 1;
      const semanticHash = computeNormalizedSemanticHash({ url, body: formattedBody });
      const lines = String(formattedBody).split(/\r?\n/u);
      const nonEmptyLines = lines.filter(l => l.trim().length > 0);

      const mustEmitFull = Boolean(
        full
        || forceFull
        || !anchorLines
        || anchorUrl !== url
        || deltasSinceAnchor >= maxDeltasPerAnchor
        || nonEmptyLines.length < minLinesForDelta
        || formattedBody.length < minCharsForDelta,
      );

      if (mustEmitFull) {
        anchorUrl = url;
        anchorLines = nonEmptyLines;
        anchorSeq = seq;
        deltasSinceAnchor = 0;
        return {
          kind: 'full',
          text: formattedBody,
          anchorSeq,
          deltaIndex: 0,
          semanticHash,
          savedChars: 0,
          diffRatio: 1,
        };
      }

      const { added, removed, unchanged } = computeStarDiff(anchorLines, nonEmptyLines);
      const denom = Math.max(1, Math.max(anchorLines.length, nonEmptyLines.length));
      const diffRatio = (added.length + removed.length) / denom;
      if (diffRatio >= maxDiffRatio) {
        anchorUrl = url;
        anchorLines = nonEmptyLines;
        anchorSeq = seq;
        deltasSinceAnchor = 0;
        return {
          kind: 'full',
          text: formattedBody,
          anchorSeq,
          deltaIndex: 0,
          semanticHash,
          savedChars: 0,
          diffRatio,
        };
      }

      const nextDelta = deltasSinceAnchor + 1;
      const sections = [
        `[SNAPSHOT DELTA #${nextDelta} vs Anchor #${anchorSeq} | hash=${semanticHash} | +${added.length}/-${removed.length} lines, ${unchanged} unchanged — IDs from Anchor #${anchorSeq} remain valid unless listed under REMOVED]`,
      ];
      if (typeof overlayBlock === 'string' && overlayBlock.trim()) {
        sections.push(`[ACTIVE OVERLAY]\n${overlayBlock.trim()}`);
      }
      if (added.length > 0) {
        const addedLines = [];
        let activeCtx = '';
        for (const item of added.slice(0, 80)) {
          if (item.context && item.context !== activeCtx) {
            activeCtx = item.context;
            addedLines.push(`  @ ${activeCtx}`);
          }
          addedLines.push(`  + ${item.line.trim()}`);
        }
        if (added.length > 80) addedLines.push(`  ... (+${added.length - 80} more added lines)`);
        sections.push(`[ADDED / UPDATED]\n${addedLines.join('\n')}`);
      } else {
        sections.push('[ADDED / UPDATED]\n  (none)');
      }
      if (removed.length > 0) {
        const removedLines = removed.slice(0, 40).map(ln => `  - ${ln}`);
        if (removed.length > 40) removedLines.push(`  ... (-${removed.length - 40} more removed lines)`);
        sections.push(`[REMOVED]\n${removedLines.join('\n')}`);
      }

      const deltaText = sections.join('\n');
      if (deltaText.length >= formattedBody.length * 0.85) {
        anchorUrl = url;
        anchorLines = nonEmptyLines;
        anchorSeq = seq;
        deltasSinceAnchor = 0;
        return {
          kind: 'full',
          text: formattedBody,
          anchorSeq,
          deltaIndex: 0,
          semanticHash,
          savedChars: 0,
          diffRatio,
        };
      }

      deltasSinceAnchor = nextDelta;
      return {
        kind: 'delta',
        text: deltaText,
        anchorSeq,
        deltaIndex: nextDelta,
        semanticHash,
        savedChars: Math.max(0, formattedBody.length - deltaText.length),
        diffRatio,
      };
    },
  };
}
