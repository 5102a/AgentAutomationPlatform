/**
 * Self-contained page pulse instrumentation serialized into browser pages via `page.evaluate`.
 * Zero external imports or outer closures allowed inside `installPagePulseInPage` / `readPagePulseInPage`.
 */

export function installPagePulseInPage() {
  const key = '__aapPulse';
  const existing = globalThis[key];
  if (existing && existing.installed) return { installed: true, alreadyInstalled: true };

  const state = {
    installed: true,
    mutationCount: 0,
    lastMutationAt: performance.now(),
    seq: 0,
    transients: [],
    observer: null,
  };

  const recordTransient = (kind, rawText) => {
    const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (clean.length < 2 || clean.length > 180) return;
    const prev = state.transients[state.transients.length - 1];
    if (prev && prev.kind === kind && prev.text === clean) return;
    state.seq += 1;
    state.transients.push({ seq: state.seq, kind, text: clean, at: Math.round(performance.now()) });
    while (state.transients.length > 12) state.transients.shift();
  };

  const inspectCandidate = node => {
    if (!node || node.nodeType !== 1) return;
    const role = typeof node.getAttribute === 'function'
      ? (node.getAttribute('role') || (node.hasAttribute('aria-live') ? 'live' : ''))
      : '';
    const cls = typeof node.className === 'string' ? node.className : '';
    if (role === 'alert' || role === 'status' || role === 'live' || /(?:toast|snackbar|notification|banner)/i.test(cls)) {
      recordTransient(role || 'toast', node.textContent || '');
    }
  };

  const root = document.documentElement || document.body;
  if (root && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(records => {
      // Strictly O(1)/bounded work inside MutationObserver: never call getBoundingClientRect/getComputedStyle here.
      state.mutationCount += records.length;
      state.lastMutationAt = performance.now();
      let inspected = 0;
      for (let i = 0; i < records.length && inspected < 8; i += 1) {
        const rec = records[i];
        const added = rec.addedNodes;
        if (added && added.length) {
          for (let j = 0; j < added.length && inspected < 8; j += 1) {
            inspectCandidate(added[j]);
            inspected += 1;
          }
        } else if (rec.type === 'characterData' && rec.target?.parentElement) {
          inspectCandidate(rec.target.parentElement);
          inspected += 1;
        }
      }
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'aria-expanded', 'aria-checked', 'aria-selected', 'open', 'disabled', 'class'],
    });
    state.observer = observer;
  }

  globalThis[key] = state;
  return { installed: true, alreadyInstalled: false };
}

export function readPagePulseInPage(sinceSeq = 0) {
  const state = globalThis.__aapPulse;
  const busyNodes = typeof document !== 'undefined' && document.querySelectorAll
    ? document.querySelectorAll('[aria-busy="true"], [role="progressbar"]')
    : [];
  let busyCount = 0;
  for (let i = 0; i < busyNodes.length && busyCount < 10; i += 1) {
    busyCount += 1;
  }

  let finiteAnimations = 0;
  if (typeof document !== 'undefined' && typeof document.getAnimations === 'function') {
    try {
      const anims = document.getAnimations();
      for (let i = 0; i < anims.length; i += 1) {
        const anim = anims[i];
        if (anim?.playState !== 'running') continue;
        const targetEl = anim.effect?.target;
        if (targetEl && (targetEl.tagName === 'AAP-VISUAL'
          || (typeof targetEl.closest === 'function' && targetEl.closest('aap-visual'))
          || String(targetEl.id || '').startsWith('__browser_task_'))) {
          continue;
        }
        const timing = anim.effect?.getComputedTiming?.();
        if (timing && Number.isFinite(timing.endTime) && timing.endTime > 0 && timing.endTime < 5000) {
          finiteAnimations += 1;
        }
      }
    } catch {}
  }

  if (!state || !state.installed) {
    return {
      installed: false,
      mutationCount: 0,
      quietMs: 0,
      busyCount,
      finiteAnimations,
      transients: [],
      lastSeq: sinceSeq || 0,
    };
  }

  const floorSeq = Number(sinceSeq) || 0;
  const transients = state.transients.filter(item => item.seq > floorSeq);
  return {
    installed: true,
    mutationCount: state.mutationCount,
    quietMs: Math.max(0, Math.round(performance.now() - state.lastMutationAt)),
    busyCount,
    finiteAnimations,
    transients,
    lastSeq: state.seq,
  };
}

export function formatTransientEventsBanner(transients = [], { maxItems = 3 } = {}) {
  if (!Array.isArray(transients) || transients.length === 0) return '';
  const slice = transients.slice(-Math.max(1, maxItems));
  return slice
    .map(t => `[TRANSIENT EVENT: ${t.kind || 'status'} "${String(t.text || '').replace(/\s+/g, ' ').trim().slice(0, 160)}"]\n`)
    .join('');
}
