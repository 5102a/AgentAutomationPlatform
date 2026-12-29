import { withActionCursor } from './stagehand/facade/action-visual.js';
import { dispatchTouchAction } from './touch-input.mjs';
import { pageControl } from './control.mjs';
import { addAbortListener } from 'node:events';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { extractInteractiveMapInPage } from './browser-interactive-map.mjs';
import {
  QUERY_ALL_DEEP_HELPER_SOURCE,
  compileSafeUserScript,
  evaluateExpressionWithTimeout,
  sanitizeProbeOutput,
} from './browser-readonly-probe.mjs';
import { dispatchPointerAction, isCoordinatePointerOp } from './pointer-actions.mjs';
import { isAllowedPageUrl } from './session-routing.mjs';
import { isContextNotReadyError } from './stagehand-navigation-heal.mjs';

const selector = z.string().trim().min(1).max(300);
const frameSelector = z.string().trim().min(1).max(300).optional();
const stepTimeoutMs = z.number().int().min(100).max(30_000).optional();
const timeoutMs = z.number().int().min(100).max(120_000);
const httpUrlSchema = z.string().trim().min(1).max(2048).refine(raw => {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}, { message: 'Requires a valid http(s) URL.' });

export const semanticTargetSchema = z.strictObject({
  role: z.string().trim().min(1).max(60).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  text: z.string().trim().min(1).max(200).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  placeholder: z.string().trim().min(1).max(200).optional(),
  exact: z.boolean().optional(),
}).refine(
  t => Boolean(t.role || t.name || t.text || t.label || t.placeholder),
  { message: 'Semantic target requires at least one of role, name, text, label, or placeholder.' },
);

const requireLocator = step => Boolean(step.selector || step.target);
const locatorRefineMsg = { message: 'Step requires selector, target, or both.' };

const clickStep = z.strictObject({
  op: z.literal('click'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  waitForNavigation: z.boolean().optional(),
  timeoutMs: stepTimeoutMs,
}).refine(requireLocator, locatorRefineMsg);

const fillStep = z.strictObject({
  op: z.literal('fill'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  value: z.string().max(4000),
  timeoutMs: stepTimeoutMs,
}).refine(requireLocator, locatorRefineMsg);

const selectStep = z.strictObject({
  op: z.literal('select'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  value: z.string().max(300),
  timeoutMs: stepTimeoutMs,
}).refine(requireLocator, locatorRefineMsg);

const readStep = z.strictObject({
  op: z.literal('read'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  text: z.string().max(1000).optional(),
  contains: z.string().min(1).max(1000).optional(),
  timeoutMs: stepTimeoutMs,
}).refine(requireLocator, locatorRefineMsg);

const checkStep = z.strictObject({
  op: z.literal('check'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  checked: z.boolean(),
  timeoutMs: stepTimeoutMs,
}).refine(requireLocator, locatorRefineMsg);

const pressStep = z.strictObject({
  op: z.literal('press'),
  key: z.string().min(1).max(40).refine(k => k === ' ' || k.trim().length > 0, {
    message: 'press step requires a non-empty key.',
  }),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  waitForNavigation: z.boolean().optional(),
});

const hoverStep = z.strictObject({
  op: z.literal('hover'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
}).refine(requireLocator, locatorRefineMsg);

const scrollStep = z.strictObject({
  op: z.literal('scroll'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  deltaX: z.number().min(-10_000).max(10_000).optional(),
  deltaY: z.number().min(-10_000).max(10_000).optional(),
  intoView: z.boolean().optional(),
});

const extractStep = z.strictObject({
  op: z.literal('extract'),
  selector,
  frame: frameSelector,
  attr: z.string().trim().min(1).max(80).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  all: z.boolean().optional(),
  optional: z.boolean().optional(),
  timeoutMs: stepTimeoutMs,
});

const waitStep = z.strictObject({
  op: z.literal('wait'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  text: z.string().trim().min(1).max(300).optional(),
  settled: z.boolean().optional(),
  ms: z.number().int().min(50).max(15_000).optional(),
  timeoutMs: z.number().int().min(200).max(20_000).optional(),
}).refine(
  w => Boolean(w.selector || w.target || w.text || w.settled || w.ms),
  { message: 'wait step requires at least one of selector, target, text, settled, or ms.' },
);

const gotoStep = z.strictObject({
  op: z.literal('goto'),
  url: httpUrlSchema,
  waitUntil: z.enum(['load', 'domcontentloaded']).optional(),
});

const dragStep = z.strictObject({
  op: z.literal('drag'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  targetSelector: selector.optional(),
  targetTarget: semanticTargetSchema.optional(),
  frame: frameSelector,
}).refine(
  s => Boolean((s.selector || s.target) && (s.targetSelector || s.targetTarget)),
  { message: 'drag step requires source (selector/target) and destination (targetSelector/targetTarget).' },
);

const uploadStep = z.strictObject({
  op: z.literal('upload'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  files: z.array(z.string().trim().min(1).max(512)).min(1).max(10),
}).refine(requireLocator, locatorRefineMsg);

const dialogStep = z.strictObject({
  op: z.literal('dialog'),
  action: z.enum(['accept', 'dismiss']),
  promptText: z.string().max(1000).optional(),
});

const tabStep = z.strictObject({
  op: z.literal('tab'),
  action: z.enum(['list', 'open', 'switch']),
  tabId: z.number().int().positive().optional(),
  url: httpUrlSchema.optional(),
}).refine(
  s => (s.action === 'list')
    || (s.action === 'open' && Boolean(s.url))
    || (s.action === 'switch' && Number.isInteger(s.tabId)),
  { message: 'tab step requires http(s) url for action="open" or tabId for action="switch".' },
);

const evalActionStep = z.strictObject({
  op: z.literal('eval_action'),
  code: z.string().trim().min(1).max(4096),
  frame: frameSelector,
  timeoutMs: z.number().int().min(100).max(10_000).optional(),
});

const touchPoint = z.strictObject({
  x: z.number().min(0).max(10_000),
  y: z.number().min(0).max(10_000),
});
const tapSelectorStep = z.strictObject({ op: z.literal('tap'), selector });
const tapPointStep = touchPoint.extend({ op: z.literal('tap') });
const swipeStep = z.strictObject({
  op: z.literal('swipe'),
  from: touchPoint,
  to: touchPoint,
  durationMs: z.number().int().min(50).max(3000).optional(),
}).refine(({ from, to }) => Math.hypot(from.x - to.x, from.y - to.y) >= 24, {
  message: 'Swipe distance must be at least 24 CSS pixels to avoid interpreting it as a tap.',
});

const pointerClickStep = z.strictObject({
  op: z.literal('pointer_click'),
  x: z.number().min(0).max(10_000),
  y: z.number().min(0).max(10_000),
  button: z.enum(['left', 'right', 'middle']).optional(),
  clickCount: z.number().int().min(1).max(3).optional(),
});

const pointerDragStep = z.strictObject({
  op: z.literal('pointer_drag'),
  fromX: z.number().min(0).max(10_000),
  fromY: z.number().min(0).max(10_000),
  toX: z.number().min(0).max(10_000),
  toY: z.number().min(0).max(10_000),
  steps: z.number().int().min(2).max(40).optional(),
  button: z.enum(['left', 'right']).optional(),
});

const pointerWheelStep = z.strictObject({
  op: z.literal('pointer_wheel'),
  x: z.number().min(0).max(10_000),
  y: z.number().min(0).max(10_000),
  deltaX: z.number().min(-10_000).max(10_000).optional(),
  deltaY: z.number().min(-10_000).max(10_000).optional(),
});

export const browserBatchSteps = z.array(z.union([
  clickStep,
  fillStep,
  selectStep,
  readStep,
  checkStep,
  pressStep,
  hoverStep,
  scrollStep,
  extractStep,
  waitStep,
  gotoStep,
  dragStep,
  uploadStep,
  dialogStep,
  tabStep,
  evalActionStep,
  tapSelectorStep,
  tapPointStep,
  swipeStep,
  pointerClickStep,
  pointerDragStep,
  pointerWheelStep,
])).min(1).max(20);

export const browserBatchTimeout = timeoutMs.optional().describe('Total timeout in milliseconds, including navigation (default 15000).');

const READ_ONLY_OPS = new Set(['read', 'extract', 'wait', 'scroll', 'hover', 'goto', 'dialog', 'pointer_wheel']);

/**
 * 判断一批 browser_batch 步骤是否包含可能产生页面或后端写副作用的步骤。
 */
export function isMutatingBrowserBatchSteps(steps) {
  if (!Array.isArray(steps)) return false;
  return steps.some(step => {
    if (!step) return false;
    if (step.op === 'tab') return step.action !== 'list';
    return !READ_ONLY_OPS.has(step.op);
  });
}

const FORBIDDEN_EVAL_ACTION_PATTERNS = [
  { re: /\bdocument\s*\.\s*cookie\b/i, reason: 'document.cookie access is forbidden in eval_action.' },
  { re: /\b(?:localStorage|sessionStorage|indexedDB)\b/i, reason: 'Direct storage token access is forbidden in eval_action.' },
  { re: /\bwindow\s*\.\s*open\b/, reason: 'window.open is forbidden in eval_action (use tab step instead).' },
  { re: /\blocation\s*\.\s*(?:assign|replace|reload)\b/, reason: 'Navigation via location.assign/replace/reload is forbidden in eval_action (use goto step).' },
  { re: /\b(?:window|top|parent|self|document|globalThis)?\s*\.?\s*location\s*(?:\.\s*href)?\s*=(?!=)/, reason: 'Direct location assignment is forbidden in eval_action (use goto step).' },
  { re: /\b(?:eval|Function)\s*\(/, reason: 'Nested dynamic code evaluation is forbidden in eval_action.' },
];

export function validateEvalActionCode(code) {
  const source = typeof code === 'string' ? code.trim() : '';
  if (!source) throw new Error('BATCH_EVAL_INVALID: eval_action requires non-empty JavaScript code.');
  if (source.length > 4096) throw new Error('BATCH_EVAL_INVALID: eval_action code exceeds 4096 chars.');
  for (const rule of FORBIDDEN_EVAL_ACTION_PATTERNS) {
    if (rule.re.test(source)) {
      throw new Error(`BATCH_EVAL_BLOCKED: ${rule.reason}`);
    }
  }
  return source;
}

function buildEvalActionExpression(code, { frame = '' } = {}) {
  const cleanSource = validateEvalActionCode(code);
  const compiled = compileSafeUserScript(cleanSource, { errorCode: 'BATCH_EVAL_INVALID', autoReturnLastExpr: false });
  return `(async () => {
    ${QUERY_ALL_DEEP_HELPER_SOURCE}
    let targetDoc = globalThis.document;
    const requestedFrame = ${JSON.stringify(String(frame || ''))};
    if (requestedFrame) {
      const frameEl = _queryAllInRoot(globalThis.document, requestedFrame, 1)[0];
      if (!frameEl || String(frameEl.tagName || '').toLowerCase() !== 'iframe') {
        throw new Error('BATCH_FRAME_MISSING: No iframe matched selector ' + requestedFrame);
      }
      let frameDoc = null;
      try { frameDoc = frameEl.contentDocument; } catch {}
      if (!frameDoc) throw new Error('BATCH_FRAME_CROSS_ORIGIN: Cannot access cross-origin iframe.');
      targetDoc = frameDoc;
    }
    const _proxyCache = new WeakMap();
    const _rawMap = new WeakMap();
    const _unwrap = v => (v && typeof v === 'object' ? (_rawMap.get(v) ?? v) : v);
    const _isNodeLike = v => Boolean(v && typeof v === 'object' && typeof v.nodeType === 'number');
    const _isDomCollection = v => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const tag = Object.prototype.toString.call(v);
      return tag === '[object NodeList]' || tag === '[object HTMLCollection]' || tag === '[object NamedNodeMap]';
    };
    let safeDoc;
    const _wrapNode = val => {
      if (!val || typeof val !== 'object') return val;
      if (val === targetDoc) return safeDoc;
      if (_proxyCache.has(val)) return _proxyCache.get(val);
      if (_isNodeLike(val)) {
        const proxy = new Proxy(val, {
          get(target, prop) {
            if (prop === 'ownerDocument') return safeDoc;
            if (prop === 'defaultView' || prop === 'contentWindow' || prop === 'contentDocument') return undefined;
            const inner = Reflect.get(target, prop, target);
            if (typeof inner === 'function') {
              return (...args) => _wrapNode(inner.apply(target, args.map(_unwrap)));
            }
            return _wrapNode(inner);
          },
          set(target, prop, value) {
            return Reflect.set(target, prop, _unwrap(value), target);
          },
        });
        _proxyCache.set(val, proxy);
        _rawMap.set(proxy, val);
        return proxy;
      }
      if (_isDomCollection(val)) {
        const proxy = new Proxy(val, {
          get(target, prop) {
            if (prop === Symbol.iterator) {
              return function* () {
                for (let i = 0; i < target.length; i += 1) yield _wrapNode(target[i]);
              };
            }
            const inner = Reflect.get(target, prop, target);
            if (typeof inner === 'function') {
              return (...args) => _wrapNode(inner.apply(target, args.map(_unwrap)));
            }
            return _wrapNode(inner);
          },
        });
        _proxyCache.set(val, proxy);
        _rawMap.set(proxy, val);
        return proxy;
      }
      return val;
    };
    safeDoc = new Proxy(targetDoc, {
      get(target, prop) {
        if (prop === 'cookie') return '';
        if (prop === 'defaultView') return undefined;
        const val = Reflect.get(target, prop, target);
        if (typeof val === 'function') {
          return (...args) => _wrapNode(val.apply(target, args.map(_unwrap)));
        }
        return _wrapNode(val);
      },
      set(target, prop, value) {
        if (prop === 'cookie') return false;
        return Reflect.set(target, prop, _unwrap(value), target);
      },
    });
    _rawMap.set(safeDoc, targetDoc);
    const _safeGetComputedStyle = (el, pseudo) => {
      const hostWin = targetDoc.defaultView || globalThis;
      return hostWin.getComputedStyle(_unwrap(el), pseudo);
    };
    const _rawLoc = targetDoc.location || globalThis.location || {};
    const safeLocation = Object.freeze({
      href: String(_rawLoc.href || ''),
      origin: String(_rawLoc.origin || ''),
      pathname: String(_rawLoc.pathname || ''),
      search: String(_rawLoc.search || ''),
      hash: String(_rawLoc.hash || ''),
    });
    const helpers = Object.freeze({
      doc: safeDoc,
      queryDeep: sel => _wrapNode(_queryAllInRoot(targetDoc, sel, 1)[0] ?? null),
      queryAllDeep: (sel, limit = 100) => _queryAllInRoot(targetDoc, sel, Math.max(1, Math.min(200, Number(limit) || 100))).map(_wrapNode),
      text: el => {
        const raw = _unwrap(el);
        return String(raw?.innerText ?? raw?.textContent ?? '').replace(/\\s+/g, ' ').trim();
      },
    });
    const __run = (async function(
      document, window, globalThis, self, top, parent, frames, location, Function,
      localStorage, sessionStorage, indexedDB, open, getComputedStyle,
    ) {
      'use strict';
      const __userRunner = ${compiled.wrapped};
      const __userVal = await __userRunner(helpers);
      return typeof __userVal === 'function' ? await __userVal(helpers) : __userVal;
    });
    return await __run(
      safeDoc,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      safeLocation,
      undefined,
      undefined,
      undefined,
      undefined,
      () => { throw new Error('BATCH_EVAL_BLOCKED: window.open is forbidden.'); },
      _safeGetComputedStyle,
    );
  })()`;
}

function buildUploadLocatorExpression({ selector: sel, target, frame }) {
  return `(() => {
    ${QUERY_ALL_DEEP_HELPER_SOURCE}
    let doc = document;
    const fSel = ${JSON.stringify(String(frame || ''))};
    if (fSel) {
      const f = _queryAllInRoot(document, fSel, 1)[0];
      if (!f || !f.contentDocument) return null;
      doc = f.contentDocument;
    }
    const selStr = ${JSON.stringify(String(sel || ''))};
    let el = selStr ? _queryAllInRoot(doc, selStr, 1)[0] : null;
    if (!el && ${JSON.stringify(Boolean(target))}) {
      const t = ${JSON.stringify(target || null)};
      const norm = v => String(v || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const inputs = _queryAllInRoot(doc, 'input[type="file"]', 50);
      el = inputs.find(inp => {
        const lbl = Array.from(inp.labels || []).map(l => l.textContent).join(' ');
        const hay = norm((inp.getAttribute('aria-label') || '') + ' ' + lbl + ' ' + (inp.getAttribute('name') || ''));
        const needle = norm(t?.name || t?.label || t?.text || '');
        return !needle || hay.includes(needle);
      }) || (inputs.length === 1 ? inputs[0] : null);
    }
    if (!el) return null;
    if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file') return el;
    const nested = _queryAllInRoot(el, 'input[type="file"]', 1)[0];
    return nested || null;
  })()`;
}

/**
 * 在页面内执行单个确定性声明式步骤：支持 Shadow DOM（`>>>`）与同源 Iframe（`frame`）穿透、
 * CSS + 语义双定位退避、contenteditable 写入、check / press / hover / scroll / extract / wait / click / drag。
 */
function inspectOrSet({ step, probe }, pointAt) {
  const originAllowed = rawUrl => {
    const parsed = URL.parse(rawUrl, location.href);
    return Boolean(parsed && /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password);
  };

  if (!originAllowed(location.href)) return { status: 'outside' };

  const nextScrollAncestor = node => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode?.();
      if (root && root.nodeType === 11 && root.host) return root.host;
    } catch {}
    return null;
  };
  const captureHiddenScrollGuards = node => {
    const guards = [];
    if (!node || node.nodeType !== 1) return guards;
    const seen = new Set();
    const collectInDoc = (startNode, doc, win) => {
      if (!doc || !win || typeof win.getComputedStyle !== 'function') return;
      const recordNode = cur => {
        if (!cur || cur.nodeType !== 1 || seen.has(cur)) return;
        seen.add(cur);
        let cs = null;
        try { cs = win.getComputedStyle(cur); } catch {}
        if (!cs) return;
        let lockX = cs.overflowX === 'hidden';
        let lockY = cs.overflowY === 'hidden';
        if (cur === doc.scrollingElement && doc.body && cur !== doc.body) {
          try {
            const bcs = win.getComputedStyle(doc.body);
            if (cs.overflowX === 'visible' && bcs?.overflowX === 'hidden') lockX = true;
            if (cs.overflowY === 'visible' && bcs?.overflowY === 'hidden') lockY = true;
          } catch {}
        }
        if (lockX || lockY) {
          guards.push({ node: cur, lockX, lockY, left: Number(cur.scrollLeft) || 0, top: Number(cur.scrollTop) || 0 });
        }
      };
      let cur = nextScrollAncestor(startNode);
      while (cur) { recordNode(cur); cur = nextScrollAncestor(cur); }
      if (doc.scrollingElement) recordNode(doc.scrollingElement);
      if (doc.documentElement) recordNode(doc.documentElement);
      if (doc.body) recordNode(doc.body);
    };
    const doc = node.ownerDocument || document;
    const win = doc.defaultView || window;
    collectInDoc(node, doc, win);
    try {
      let curWin = win;
      while (curWin && curWin !== curWin.parent && curWin.frameElement) {
        const fe = curWin.frameElement;
        const pDoc = fe.ownerDocument;
        const pWin = pDoc?.defaultView;
        if (!pDoc || !pWin) break;
        collectInDoc(fe, pDoc, pWin);
        curWin = pWin;
      }
    } catch {}
    return guards;
  };
  const restoreHiddenScrollGuards = guards => {
    for (const g of guards) {
      try {
        if (g.lockX && (Number(g.node.scrollLeft) || 0) !== g.left) g.node.scrollLeft = g.left;
        if (g.lockY && (Number(g.node.scrollTop) || 0) !== g.top) g.node.scrollTop = g.top;
      } catch {}
    }
  };
  const focusSafe = node => {
    if (!node || typeof node.focus !== 'function') return;
    const guards = captureHiddenScrollGuards(node);
    try {
      try { node.focus({ preventScroll: true }); }
      catch { node.focus(); }
    } finally {
      restoreHiddenScrollGuards(guards);
    }
  };
  const scrollIntoViewSafe = (node, block = 'center') => {
    if (!node || typeof node.scrollIntoView !== 'function') return;
    const doc = node.ownerDocument || document;
    const win = doc.defaultView || window;
    const axisVisible = (start, end, size, boundStart, boundEnd) => (
      size <= (boundEnd - boundStart)
        ? (start >= boundStart - 1 && end <= boundEnd + 1)
        : (start <= boundStart + 1 && end >= boundEnd - 1)
    );
    if (win && typeof node.getBoundingClientRect === 'function') {
      const r = node.getBoundingClientRect();
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 0;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 0;
      if (r && r.width > 0 && r.height > 0 && vw > 0 && vh > 0
          && axisVisible(r.left, r.right, r.width, 0, vw)
          && axisVisible(r.top, r.bottom, r.height, 0, vh)) {
        let clippedByScroller = false;
        if (typeof win.getComputedStyle === 'function') {
          let cur = nextScrollAncestor(node);
          while (cur && cur !== doc.body && cur !== doc.documentElement) {
            let cs = null;
            try { cs = win.getComputedStyle(cur); } catch {}
            if (cs) {
              const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1;
              const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1;
              if ((canY || canX) && typeof cur.getBoundingClientRect === 'function') {
                const cr = cur.getBoundingClientRect();
                if ((canY && !axisVisible(r.top, r.bottom, r.height, cr.top, cr.bottom))
                    || (canX && !axisVisible(r.left, r.right, r.width, cr.left, cr.right))) {
                  clippedByScroller = true;
                  break;
                }
              }
            }
            cur = nextScrollAncestor(cur);
          }
        }
        if (!clippedByScroller) return;
      }
    }
    const guards = captureHiddenScrollGuards(node);
    try {
      node.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
    } finally {
      restoreHiddenScrollGuards(guards);
    }
  };

  const splitDeep = sel => String(sel || '').split(/\s*>>>\s*/).map(s => s.trim()).filter(Boolean);
  const queryAllDeep = (root, sel, { pierceAlways = false } = {}) => {
    const parts = splitDeep(sel);
    if (!parts.length || !root) return { ok: false, nodes: [] };
    if (parts.length > 1) {
      let roots = [root];
      let out = [];
      for (let i = 0; i < parts.length; i++) {
        const next = [];
        for (const r of roots) {
          let matches;
          try { matches = Array.from(r.querySelectorAll(parts[i])); }
          catch { return { ok: false, nodes: [] }; }
          for (const el of matches) {
            if (i === parts.length - 1) out.push(el);
            else if (el.shadowRoot) next.push(el.shadowRoot);
          }
        }
        roots = next;
        if (i < parts.length - 1 && !roots.length) return { ok: true, nodes: [] };
      }
      return { ok: true, nodes: out };
    }
    let direct;
    try { direct = Array.from(root.querySelectorAll(parts[0])); }
    catch { return { ok: false, nodes: [] }; }
    if (direct.length > 0 && !pierceAlways) return { ok: true, nodes: direct };
    const out = [...direct];
    const seen = new Set(direct);
    const walkShadow = node => {
      let all = [];
      try { all = Array.from(node.querySelectorAll('*')); } catch {}
      for (const el of all) {
        if (!el.shadowRoot) continue;
        try {
          for (const m of el.shadowRoot.querySelectorAll(parts[0])) {
            if (!seen.has(m)) { seen.add(m); out.push(m); }
          }
        } catch {}
        walkShadow(el.shadowRoot);
      }
    };
    walkShadow(root);
    return { ok: true, nodes: out };
  };

  // 同源 Iframe 解析
  let targetDoc = document;
  let targetWin = window;
  if (step.frame) {
    const fRes = queryAllDeep(document, step.frame);
    if (!fRes.ok) return { status: 'invalid' };
    if (!fRes.nodes.length) return { status: 'missing' };
    if (fRes.nodes.length > 1) return { status: 'ambiguous' };
    const frameEl = fRes.nodes[0];
    if (String(frameEl.tagName || '').toLowerCase() !== 'iframe') return { status: 'blocked' };
    try {
      targetDoc = frameEl.contentDocument;
      targetWin = frameEl.contentWindow || window;
    } catch {
      return { status: 'outside' };
    }
    if (!targetDoc) return { status: 'outside' };
  }

  const normalize = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    const style = targetWin.getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    return el.getClientRects().length > 0;
  };
  const escapeAttr = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const cssEscape = val => (typeof targetWin.CSS !== 'undefined' && typeof targetWin.CSS.escape === 'function')
    ? targetWin.CSS.escape(val)
    : String(val).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);

  const buildQuickSelector = el => {
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'id', 'name', 'aria-label', 'placeholder']) {
      const val = attr === 'id' ? el.id : el.getAttribute(attr);
      if (!val || val.length > 100) continue;
      const candidate = attr === 'id' ? `#${cssEscape(val)}` : `${tag}[${attr}="${escapeAttr(val)}"]`;
      try {
        if (targetDoc.querySelectorAll(candidate).length === 1) return candidate;
      } catch {}
    }
    return undefined;
  };

  const inferRole = el => {
    const explicit = normalize(el.getAttribute('role')).toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  };

  const readLabel = el => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\s+/).map(id => normalize(targetDoc.getElementById(id)?.textContent)).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    if (el.labels?.length) {
      return Array.from(el.labels).map(lbl => normalize(lbl.textContent)).filter(Boolean).join(' ');
    }
    const parentLabel = el.closest?.('label');
    return parentLabel ? normalize(parentLabel.textContent) : '';
  };

  const textMatches = (actual, expected, exact) => {
    const a = normalize(actual).toLowerCase();
    const b = normalize(expected).toLowerCase();
    if (!b) return true;
    return exact ? a === b : a.includes(b);
  };

  const summarizeCandidates = nodes => nodes.slice(0, 4).map((el, i) => {
    const tag = String(el?.tagName || '').toLowerCase();
    const id = el?.id ? `#${String(el.id).slice(0, 40)}` : '';
    const nameAttr = el?.getAttribute?.('name');
    const name = nameAttr ? `[name="${String(nameAttr).slice(0, 32)}"]` : '';
    const text = normalize(el?.innerText ?? el?.textContent ?? el?.getAttribute?.('aria-label') ?? '').slice(0, 40);
    return `[${i + 1}] ${tag}${id}${name}${text ? ` "${text}"` : ''}`;
  });

  const INTERACTIVE_SEMANTIC_SEL = 'a[href],button,input:not([type="hidden"]),textarea,select,[contenteditable="true"],[contenteditable=""],[draggable="true"],[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[role="slider"],[role="spinbutton"]';
  const ALL_SEMANTIC_SEL = `${INTERACTIVE_SEMANTIC_SEL},[role],label,h1,h2,h3,h4,p,span,div,li,td,th,output`;

  const matchesSemanticTarget = (el, target) => {
    const exact = Boolean(target.exact);
    const wantedRole = target.role ? target.role.toLowerCase() : null;
    if (wantedRole && inferRole(el) !== wantedRole) return false;
    const ariaLabel = normalize(el.getAttribute('aria-label'));
    const label = readLabel(el);
    const placeholder = normalize(el.getAttribute('placeholder'));
    const title = normalize(el.getAttribute('title'));
    const text = normalize(el.innerText ?? el.textContent ?? '');
    const accessibleName = ariaLabel || label || placeholder || text || title;
    if (target.name && !textMatches(accessibleName, target.name, exact)) return false;
    if (target.text && !textMatches(text, target.text, exact)) return false;
    if (target.label && !textMatches(label || ariaLabel, target.label, exact)) return false;
    if (target.placeholder && !textMatches(placeholder, target.placeholder, exact)) return false;
    return true;
  };

  const resolveBySemantic = (target, scopedCandidates = null) => {
    const candidates = Array.isArray(scopedCandidates)
      ? scopedCandidates
      : queryAllDeep(targetDoc, ALL_SEMANTIC_SEL, { pierceAlways: true }).nodes;
    const matched = [];
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (!matchesSemanticTarget(el, target)) continue;
      matched.push(el);
      if (matched.length >= 500) break;
    }
    // 先剔除包含子匹配节点的祖先容器（避免深层嵌套 div 挤占名额或误报歧义）
    let filtered = matched.filter(el => !matched.some(other => other !== el && el.contains(other)));
    if (filtered.length > 1 && step.op !== 'read' && step.op !== 'wait') {
      const interactive = filtered.filter(el => {
        try { return typeof el.matches === 'function' && el.matches(INTERACTIVE_SEMANTIC_SEL); } catch { return false; }
      });
      if (interactive.length > 0 && interactive.length < filtered.length) {
        filtered = interactive;
      }
    }
    if (!filtered.length) return { status: 'missing' };
    if (filtered.length > 1) return { status: 'ambiguous', matchCount: filtered.length, candidates: summarizeCandidates(filtered) };
    return {
      status: 'ok',
      el: filtered[0],
      matchedBy: 'semantic',
      resolvedSelector: buildQuickSelector(filtered[0]),
    };
  };

  const resolveLocatorPair = (sel, tgt) => {
    const mismatchStatus = step.op === 'wait' ? 'missing' : 'stale';
    if (sel) {
      const qRes = queryAllDeep(targetDoc, sel);
      if (!qRes.ok) return { status: 'invalid' };
      const matches = qRes.nodes;
      const visibleMatches = matches.filter(isVisible);
      if (!tgt) {
        if (visibleMatches.length === 1) return { status: 'ok', el: visibleMatches[0], matchedBy: 'selector' };
        if (visibleMatches.length > 1) {
          return { status: 'ambiguous', matchCount: visibleMatches.length, candidates: summarizeCandidates(visibleMatches) };
        }
        return { status: 'missing' };
      }
      if (visibleMatches.length === 0) {
        // Selector still matches a hidden/changed node: fail closed instead of rebinding elsewhere.
        if (matches.length > 0) return { status: mismatchStatus };
        // Selector disappeared completely: explicit semantic re-location is allowed and reported as drift.
        return resolveBySemantic(tgt);
      }
      if (visibleMatches.length === 1) {
        if (matchesSemanticTarget(visibleMatches[0], tgt)) {
          return { status: 'ok', el: visibleMatches[0], matchedBy: 'selector' };
        }
        return { status: mismatchStatus };
      }
      // Multiple visible selector matches: narrow within them using the semantic target.
      const narrowed = resolveBySemantic(tgt, visibleMatches);
      if (narrowed.status === 'ok') {
        return {
          status: 'ok',
          el: narrowed.el,
          matchedBy: 'selector',
          ...(narrowed.resolvedSelector ? { resolvedSelector: narrowed.resolvedSelector } : {}),
        };
      }
      if (narrowed.status === 'ambiguous') return narrowed;
      return { status: mismatchStatus };
    }
    if (tgt) {
      return resolveBySemantic(tgt);
    }
    return { status: 'missing' };
  };

  const resolveSingleTarget = () => resolveLocatorPair(step.selector, step.target);

  // --- locate probe（供拟人演示模式在派发动作前解析视口几何坐标，零写副作用） ---
  if (probe === 'locate' || probe === 'tap') {
    const computeGeometry = node => {
      if (!node || node.nodeType !== 1 || typeof node.getBoundingClientRect !== 'function') return null;
      const doc = node.ownerDocument || targetDoc;
      const win = doc.defaultView || targetWin;
      const r = node.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      let vx = r.left + r.width / 2;
      let vy = r.top + r.height / 2;
      try {
        let curWin = win;
        while (curWin && curWin !== window && curWin.frameElement) {
          const fr = curWin.frameElement.getBoundingClientRect();
          vx += fr.left;
          vy += fr.top;
          curWin = curWin.parent;
        }
      } catch {}
      const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
      const marginY = Math.min(80, Math.round(vh * 0.12));
      const inViewport = probe === 'tap' ? vx >= 0 && vx < vw && vy >= 0 && vy < vh
        : vy >= marginY && vy <= vh - marginY && vx >= 8 && vx <= vw - 8;
      const neededDeltaY = inViewport ? 0 : Math.round(vy - vh * 0.45);
      let hitSelf = false;
      if (inViewport) {
        try {
          let hit = doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          while (hit?.shadowRoot) {
            const inner = hit.shadowRoot.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!inner || inner === hit) break;
            hit = inner;
          }
          if (hit) {
            const lbl = hit.closest?.('label');
            hitSelf = Boolean(node.contains(hit) || (probe !== 'tap' && hit.contains(node)) || (lbl && lbl.control === node));
          }
        } catch {}
      }
      const isPassword = node.tagName === 'INPUT' && String(node.type || '').toLowerCase() === 'password';
      return {
        x: Math.round(vx),
        y: Math.round(vy),
        inViewport,
        neededDeltaY,
        hitSelf,
        isPassword,
        isContentEditable: Boolean(node.isContentEditable),
        tag: String(node.tagName || '').toLowerCase(),
      };
    };
    if (step.op === 'drag') {
      const src = resolveLocatorPair(step.selector, step.target);
      if (src.status !== 'ok') return src;
      const dst = resolveLocatorPair(step.targetSelector, step.targetTarget);
      if (dst.status !== 'ok') return dst;
      return {
        status: 'ok',
        src: computeGeometry(src.el),
        dst: computeGeometry(dst.el),
      };
    }
    if (step.op === 'press' && !step.selector && !step.target) {
      const active = targetDoc.activeElement instanceof targetWin.HTMLElement ? targetDoc.activeElement : targetDoc.body;
      return { status: 'ok', geo: computeGeometry(active) };
    }
    const loc = resolveSingleTarget();
    if (loc.status !== 'ok') return loc;
    const el = loc.el;
    const blocksReadonly = step.op === 'fill' || step.op === 'select';
    if (['click', 'fill', 'select', 'check', 'press'].includes(step.op)) {
      if (el.matches(blocksReadonly ? ':disabled,[readonly]' : ':disabled') || el.closest('[inert],[aria-disabled="true"]')) {
        return { status: 'blocked' };
      }
    }
    if (step.op === 'click') {
      if (!(el instanceof targetWin.HTMLElement) && !(el instanceof targetWin.SVGElement)) return { status: 'blocked' };
      if (el.matches('input[type="file"]')) return { status: 'blocked' };
      const link = el.closest('a[href]');
      const submit = el.closest('button[type="submit"],button:not([type]),input[type="submit"],input[type="image"]');
      const form = submit?.form;
      const targetAttr = link?.target || (form && (submit.getAttribute('formtarget') ?? form.target))
        || ((link || form) && targetDoc.querySelector('base[target]')?.target);
      const action = link?.href || (form && (submit.hasAttribute('formaction') ? submit.formAction : form.action));
      if ((targetAttr && targetAttr.toLowerCase() !== '_self') || link?.hasAttribute('download')) return { status: 'blocked' };
      if (action) {
        let actionUrl = null;
        try { actionUrl = new URL(action, location.href); } catch {}
        if (!actionUrl) return { status: 'blocked' };
        if (actionUrl.protocol === 'http:' || actionUrl.protocol === 'https:') {
          if (!originAllowed(actionUrl.href)) return { status: 'outside' };
        } else if (actionUrl.protocol !== 'javascript:') {
          return { status: 'blocked' };
        }
      }
    }
    if (probe === 'tap') scrollIntoViewSafe(el);
    return {
      status: 'ok',
      geo: computeGeometry(el),
      ...(loc.matchedBy === 'semantic' ? { matchedBy: 'semantic', ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}) } : {}),
    };
  }

  // --- clear_focus probe（拟人 fill 聚焦并清空输入框，再由 CDP 逐字输入） ---
  if (probe === 'clear_focus') {
    const loc = resolveSingleTarget();
    if (loc.status !== 'ok') return loc;
    const el = loc.el;
    focusSafe(el);
    if (el.isContentEditable) {
      try {
        const sel = targetWin.getSelection?.();
        if (sel && typeof targetDoc.createRange === 'function') {
          const range = targetDoc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
          targetDoc.execCommand?.('delete', false);
        }
      } catch {}
    } else if (el instanceof targetWin.HTMLTextAreaElement || el instanceof targetWin.HTMLInputElement) {
      const proto = el instanceof targetWin.HTMLTextAreaElement
        ? targetWin.HTMLTextAreaElement.prototype
        : targetWin.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') desc.set.call(el, '');
      else el.value = '';
      const Ev = targetWin.Event || Event;
      el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
    }
    return { status: 'ok' };
  }

  // --- sync_fill probe（拟人逐字输入完成后校验最终值并确保触发 change） ---
  if (probe === 'sync_fill') {
    const loc = resolveSingleTarget();
    if (loc.status !== 'ok') return loc;
    const el = loc.el;
    const Ev = targetWin.Event || Event;
    if (el.isContentEditable) {
      const cur = (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
      const exp = String(step.value ?? '').replace(/\s+/g, ' ').trim();
      if (exp && !cur.includes(exp)) {
        const InputEv = targetWin.InputEvent || InputEvent;
        el.textContent = step.value;
        el.dispatchEvent(new InputEv('input', { bubbles: true, composed: true, data: step.value, inputType: 'insertText' }));
      }
      el.dispatchEvent(new Ev('change', { bubbles: true }));
      return { status: 'ok', ...(loc.matchedBy === 'semantic' ? { matchedBy: 'semantic', ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}) } : {}) };
    }
    if (el instanceof targetWin.HTMLTextAreaElement || el instanceof targetWin.HTMLInputElement) {
      if (el.value !== step.value) {
        const proto = el instanceof targetWin.HTMLTextAreaElement
          ? targetWin.HTMLTextAreaElement.prototype
          : targetWin.HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && typeof desc.set === 'function') desc.set.call(el, step.value);
        else el.value = step.value;
        el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Ev('change', { bubbles: true }));
      return { status: 'ok', ...(loc.matchedBy === 'semantic' ? { matchedBy: 'semantic', ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}) } : {}) };
    }
    return { status: 'ok' };
  }

  // --- extract: 批量多元素结构化抽取（支持 Shadow DOM & Iframe，零 LLM） ---
  if (step.op === 'extract') {
    const qRes = queryAllDeep(targetDoc, step.selector);
    if (!qRes.ok) return { status: 'invalid' };
    const visible = qRes.nodes.filter(isVisible);
    if (!visible.length) return { status: 'missing' };
    const maxItems = step.all === false ? 1 : (step.limit ?? 30);
    const items = visible.slice(0, maxItems).map(el => {
      const text = normalize(el.innerText ?? el.textContent ?? '').slice(0, 1000);
      const isPassword = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
      if (step.attr) {
        if (isPassword && step.attr.toLowerCase() === 'value') {
          return { text, attr: '[REDACTED]' };
        }
        const rawAttr = step.attr === 'value' && 'value' in el
          ? String(el.value ?? '')
          : (el.getAttribute(step.attr) ?? '');
        return { text, attr: rawAttr.slice(0, 1000) };
      }
      const entry = { text };
      if (el instanceof targetWin.HTMLAnchorElement && el.href) entry.href = el.href;
      if ('value' in el && typeof el.value === 'string' && el.value && !isPassword) {
        entry.value = el.value.slice(0, 500);
      }
      return entry;
    });
    return { status: 'ok', items, totalMatches: visible.length };
  }

  const collectDeepText = root => {
    const parts = [];
    const seen = new Set();
    const walk = node => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      const bodyOrRoot = node === targetDoc ? (targetDoc.body || targetDoc.documentElement) : node;
      if (bodyOrRoot) {
        const txt = bodyOrRoot.innerText ?? bodyOrRoot.textContent ?? '';
        if (txt) parts.push(txt);
      }
      let all = [];
      try { all = Array.from(node.querySelectorAll('*')); } catch {}
      for (const el of all) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return parts.join('\n');
  };

  // --- wait: 条件等待（文本 / 元素 / 动画稳定，文本穿透 Open Shadow DOM） ---
  if (step.op === 'wait') {
    if (step.selector || step.target) {
      const resolved = resolveSingleTarget();
      if (resolved.status !== 'ok') return resolved;
    }
    if (step.text) {
      const bodyText = collectDeepText(targetDoc);
      if (!bodyText.includes(step.text)) return { status: 'missing' };
    }
    if (step.settled && typeof targetDoc.getAnimations === 'function') {
      const busy = targetDoc.getAnimations().some(anim => {
        if (anim.playState !== 'running') return false;
        const timing = anim.effect?.getComputedTiming?.();
        return timing && Number.isFinite(timing.endTime) && timing.endTime > 0 && timing.endTime < 5000;
      });
      if (busy) return { status: 'missing' };
    }
    return { status: 'ok' };
  }

  // --- scroll: 无目标时滚动窗口 ---
  if (step.op === 'scroll' && !step.selector && !step.target) {
    if (!probe) {
      targetWin.scrollBy({ left: step.deltaX ?? 0, top: step.deltaY ?? 600, behavior: 'instant' });
    }
    return { status: 'ok' };
  }

  // --- drag: HTML5 Drag&Drop + Pointer/Mouse 双通道拖拽 ---
  if (step.op === 'drag') {
    const src = resolveLocatorPair(step.selector, step.target);
    if (src.status !== 'ok') return src;
    const dst = resolveLocatorPair(step.targetSelector, step.targetTarget);
    if (dst.status !== 'ok') return dst;
    const srcEl = src.el;
    const dstEl = dst.el;
    if (srcEl.matches(':disabled,[readonly]') || srcEl.closest('[inert],[aria-disabled="true"]')) {
      return { status: 'blocked' };
    }
    if (probe) return { status: 'ok' };
    scrollIntoViewSafe(srcEl);
    const sBox = srcEl.getBoundingClientRect();
    const sx = sBox.left + sBox.width / 2;
    const sy = sBox.top + sBox.height / 2;
    const PointerEv = targetWin.PointerEvent || PointerEvent;
    const MouseEv = targetWin.MouseEvent || MouseEvent;
    const DragEv = targetWin.DragEvent || DragEvent;
    const DataTransferCtor = targetWin.DataTransfer || DataTransfer;
    let dt = null;
    try { dt = new DataTransferCtor(); } catch {}

    // 先在源元素可见时派发按下与 dragstart，再仅当目标在视口外时滚动目标，避免二次 scrollIntoView 把源元素滚出视口
    pointAt?.(srcEl, 'move');
    srcEl.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, buttons: 1 }));
    srcEl.dispatchEvent(new MouseEv('mousedown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, buttons: 1 }));
    try {
      srcEl.dispatchEvent(new DragEv('dragstart', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, dataTransfer: dt }));
    } catch {}
    let dBox = dstEl.getBoundingClientRect();
    const inViewport = dBox.bottom > 0 && dBox.top < (targetWin.innerHeight || 800) && dBox.right > 0 && dBox.left < (targetWin.innerWidth || 1280);
    if (!inViewport) {
      scrollIntoViewSafe(dstEl, 'nearest');
      dBox = dstEl.getBoundingClientRect();
    }
    const tx = dBox.left + dBox.width / 2;
    const ty = dBox.top + dBox.height / 2;
    pointAt?.(dstEl, 'drag');
    const mx = (sx + tx) / 2;
    const my = (sy + ty) / 2;
    targetDoc.dispatchEvent(new PointerEv('pointermove', { bubbles: true, cancelable: true, clientX: mx, clientY: my, buttons: 1 }));
    targetDoc.dispatchEvent(new MouseEv('mousemove', { bubbles: true, cancelable: true, clientX: mx, clientY: my, buttons: 1 }));
    dstEl.dispatchEvent(new PointerEv('pointermove', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 1 }));
    dstEl.dispatchEvent(new MouseEv('mousemove', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 1 }));
    try {
      dstEl.dispatchEvent(new DragEv('dragenter', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt }));
      dstEl.dispatchEvent(new DragEv('dragover', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt }));
      dstEl.dispatchEvent(new DragEv('drop', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt }));
      srcEl.dispatchEvent(new DragEv('dragend', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer: dt }));
    } catch {}
    dstEl.dispatchEvent(new PointerEv('pointerup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 0 }));
    dstEl.dispatchEvent(new MouseEv('mouseup', { bubbles: true, cancelable: true, clientX: tx, clientY: ty, buttons: 0 }));
    return { status: 'ok' };
  }

  // --- press: 无目标时发给当前聚焦元素 ---
  let resolved;
  if (step.op === 'press' && !step.selector && !step.target) {
    const active = targetDoc.activeElement instanceof targetWin.HTMLElement ? targetDoc.activeElement : targetDoc.body;
    resolved = { status: 'ok', el: active, matchedBy: 'active' };
  } else {
    resolved = resolveSingleTarget();
    if (resolved.status !== 'ok') return resolved;
  }
  const el = resolved.el;
  const fallbackMeta = resolved.matchedBy === 'semantic'
    ? { matchedBy: 'semantic', ...(resolved.resolvedSelector ? { resolvedSelector: resolved.resolvedSelector } : {}) }
    : {};

  // --- read ---
  if (step.op === 'read') {
    const text = normalize(el.innerText ?? el.textContent ?? '');
    if (step.text !== undefined && text !== step.text) return { status: 'missing' };
    if (step.contains !== undefined && !text.includes(step.contains)) return { status: 'missing' };
    return { status: 'ok', text: text.slice(0, 2000), ...fallbackMeta };
  }

  // --- hover ---
  if (step.op === 'hover') {
    if (probe) return { status: 'ok', ...fallbackMeta };
    scrollIntoViewSafe(el);
    const box = el.getBoundingClientRect();
    pointAt?.(el, 'hover');
    const opts = { bubbles: true, cancelable: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    const PointerEv = targetWin.PointerEvent || PointerEvent;
    const MouseEv = targetWin.MouseEvent || MouseEvent;
    const chain = [];
    for (let cur = el; cur && cur.nodeType === 1 && cur !== targetDoc.documentElement; cur = cur.parentElement) {
      chain.unshift(cur);
    }
    for (const ancestor of chain) {
      ancestor.dispatchEvent(new PointerEv('pointerenter', { ...opts, bubbles: false }));
      ancestor.dispatchEvent(new MouseEv('mouseenter', { ...opts, bubbles: false }));
    }
    el.dispatchEvent(new PointerEv('pointerover', opts));
    el.dispatchEvent(new MouseEv('mouseover', opts));
    el.dispatchEvent(new PointerEv('pointermove', opts));
    el.dispatchEvent(new MouseEv('mousemove', opts));
    return { status: 'ok', ...fallbackMeta };
  }

  // --- scroll（带目标容器） ---
  if (step.op === 'scroll') {
    if (probe) return { status: 'ok', ...fallbackMeta };
    if (step.intoView !== false) {
      scrollIntoViewSafe(el);
    }
    pointAt?.(el, 'scroll');
    if (step.deltaX || step.deltaY) {
      el.scrollBy({ left: step.deltaX ?? 0, top: step.deltaY ?? 0, behavior: 'instant' });
    }
    return { status: 'ok', ...fallbackMeta };
  }

  // 后续均为写操作，统一校验禁用态；[readonly] 仅拦截 fill/select，允许 click/press 激活日期选择器等只读触发框
  const blocksReadonly = step.op === 'fill' || step.op === 'select';
  if (el.matches(blocksReadonly ? ':disabled,[readonly]' : ':disabled') || el.closest('[inert],[aria-disabled="true"]')) {
    return { status: 'blocked' };
  }

  // --- click（支持 Shadow DOM、Iframe、语义定位与跨源放行） ---
  if (step.op === 'click') {
    if (!(el instanceof targetWin.HTMLElement) && !(el instanceof targetWin.SVGElement)) return { status: 'blocked' };
    if (el.matches('input[type="file"]')) return { status: 'blocked' };
    const link = el.closest('a[href]');
    const submit = el.closest('button[type="submit"],button:not([type]),input[type="submit"],input[type="image"]');
    const form = submit?.form;
    const targetAttr = link?.target || (form && (submit.getAttribute('formtarget') ?? form.target))
      || ((link || form) && targetDoc.querySelector('base[target]')?.target);
    const action = link?.href || (form && (submit.hasAttribute('formaction') ? submit.formAction : form.action));
    if ((targetAttr && targetAttr.toLowerCase() !== '_self') || link?.hasAttribute('download')) return { status: 'blocked' };
    if (action) {
      let actionUrl = null;
      try { actionUrl = new URL(action, location.href); } catch {}
      if (!actionUrl) return { status: 'blocked' };
      if (actionUrl.protocol === 'http:' || actionUrl.protocol === 'https:') {
        if (!originAllowed(actionUrl.href)) return { status: 'outside' };
      } else if (actionUrl.protocol !== 'javascript:') {
        return { status: 'blocked' };
      }
    }
    if (probe) return { status: 'ok', ...fallbackMeta };
    const hiddenGuards = captureHiddenScrollGuards(el);
    try {
      scrollIntoViewSafe(el);
      const box = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      pointAt?.(el, 'click');
      const downOpts = { bubbles: true, cancelable: true, composed: true, view: targetWin, button: 0, buttons: 1, clientX: cx, clientY: cy };
      const upOpts = { bubbles: true, cancelable: true, composed: true, view: targetWin, button: 0, buttons: 0, clientX: cx, clientY: cy };
      if (typeof targetWin.PointerEvent === 'function') {
        el.dispatchEvent(new targetWin.PointerEvent('pointerdown', { ...downOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      if (typeof targetWin.MouseEvent === 'function') {
        el.dispatchEvent(new targetWin.MouseEvent('mousedown', downOpts));
      }
      if (typeof targetWin.PointerEvent === 'function') {
        el.dispatchEvent(new targetWin.PointerEvent('pointerup', { ...upOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      if (typeof targetWin.MouseEvent === 'function') {
        el.dispatchEvent(new targetWin.MouseEvent('mouseup', upOpts));
      }
      if (typeof el.click === 'function') {
        el.click();
      } else if (typeof targetWin.MouseEvent === 'function') {
        el.dispatchEvent(new targetWin.MouseEvent('click', upOpts));
      }
    } finally {
      restoreHiddenScrollGuards(hiddenGuards);
    }
    return { status: 'ok', ...fallbackMeta };
  }

  // --- check ---
  if (step.op === 'check') {
    const desired = Boolean(step.checked);
    const triggerCheckClick = node => {
      pointAt?.(node, 'check');
      if (typeof node.click === 'function') node.click();
      else if (typeof targetWin.MouseEvent === 'function') node.dispatchEvent(new targetWin.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: targetWin }));
    };
    if (el instanceof targetWin.HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      if (probe) return { status: 'ok', ...fallbackMeta };
      if (el.checked !== desired) {
        const hiddenGuards = captureHiddenScrollGuards(el);
        try {
          scrollIntoViewSafe(el);
          triggerCheckClick(el);
        } finally {
          restoreHiddenScrollGuards(hiddenGuards);
        }
      }
      const actualChecked = Boolean(el.checked);
      if (actualChecked !== desired) {
        return { status: 'check_mismatch', checked: actualChecked, expected: desired, ...fallbackMeta };
      }
      return { status: 'ok', checked: actualChecked, ...fallbackMeta };
    }
    const role = inferRole(el);
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      if (probe) return { status: 'ok', ...fallbackMeta };
      const cur = el.getAttribute('aria-checked') === 'true';
      if (cur !== desired) {
        const hiddenGuards = captureHiddenScrollGuards(el);
        try {
          scrollIntoViewSafe(el);
          triggerCheckClick(el);
        } finally {
          restoreHiddenScrollGuards(hiddenGuards);
        }
      }
      const next = el.getAttribute('aria-checked') === 'true';
      if (next !== desired) {
        return { status: 'check_mismatch', checked: next, expected: desired, ...fallbackMeta };
      }
      return { status: 'ok', checked: next, ...fallbackMeta };
    }
    return { status: 'blocked' };
  }

  // --- press（支持空格 ' '、单键与组合修饰键，如 Control++ / Control+k / Meta+Shift+p） ---
  if (step.op === 'press') {
    if (probe) return { status: 'ok', ...fallbackMeta };
    focusSafe(el);
    if (el !== targetDoc.body) pointAt?.(el, 'press');
    const rawKey = String(step.key || '');
    let ctrlKey = false;
    let metaKey = false;
    let shiftKey = false;
    let altKey = false;
    let mainKey = rawKey;
    if (rawKey.length > 1 && rawKey.includes('+')) {
      const tokens = [];
      let buf = '';
      for (let ti = 0; ti < rawKey.length; ti += 1) {
        const ch = rawKey[ti];
        if (ch === '+' && buf.length > 0) {
          tokens.push(buf);
          buf = '';
        } else {
          buf += ch;
        }
      }
      if (buf.length > 0) tokens.push(buf);
      if (tokens.length > 1) {
        const nonModifiers = [];
        for (const rawPart of tokens) {
          const part = rawPart === ' ' ? ' ' : rawPart.trim();
          const low = part.toLowerCase();
          if (low === 'control' || low === 'ctrl') ctrlKey = true;
          else if (low === 'meta' || low === 'cmd' || low === 'command') metaKey = true;
          else if (low === 'shift') shiftKey = true;
          else if (low === 'alt' || low === 'option') altKey = true;
          else if (part) nonModifiers.push(part);
        }
        mainKey = nonModifiers.length > 0 ? nonModifiers[nonModifiers.length - 1] : tokens[tokens.length - 1];
      }
    }
    if (mainKey === 'Space') mainKey = ' ';
    const keyCode = mainKey === ' '
      ? 'Space'
      : (/^[a-zA-Z]$/.test(mainKey)
        ? `Key${mainKey.toUpperCase()}`
        : (/^[0-9]$/.test(mainKey) ? `Digit${mainKey}` : mainKey));
    const opts = {
      key: mainKey,
      code: keyCode,
      ctrlKey,
      metaKey,
      shiftKey,
      altKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    const KeyboardEv = targetWin.KeyboardEvent || KeyboardEvent;
    const downNotCancelled = el.dispatchEvent(new KeyboardEv('keydown', opts));
    el.dispatchEvent(new KeyboardEv('keypress', opts));
    if (mainKey === 'Enter' && !ctrlKey && !metaKey && !altKey && downNotCancelled) {
      if (el instanceof targetWin.HTMLButtonElement || (el instanceof targetWin.HTMLInputElement && /^(submit|button)$/i.test(el.type))) {
        el.click();
      } else if (el.form && typeof el.form.requestSubmit === 'function') {
        el.form.requestSubmit();
      }
    }
    el.dispatchEvent(new KeyboardEv('keyup', opts));
    return { status: 'ok', ...fallbackMeta };
  }

  // --- fill（含现代 contenteditable 与扩展 input 类型） ---
  if (step.op === 'fill' && el.isContentEditable) {
    if (probe) return { status: 'ok', ...fallbackMeta };
    focusSafe(el);
    pointAt?.(el, 'fill');
    const InputEv = targetWin.InputEvent || InputEvent;
    const Ev = targetWin.Event || Event;
    el.dispatchEvent(new InputEv('beforeinput', { bubbles: true, cancelable: true, data: step.value, inputType: 'insertReplacementText' }));
    el.textContent = step.value;
    el.dispatchEvent(new InputEv('input', { bubbles: true, composed: true, data: step.value, inputType: 'insertReplacementText' }));
    el.dispatchEvent(new Ev('change', { bubbles: true }));
    return { status: 'ok', ...fallbackMeta };
  }

  let prototype;
  if (step.op === 'select' && el instanceof targetWin.HTMLSelectElement && !el.multiple) {
    const option = [...el.options].find(
      o => !o.disabled && !o.closest('optgroup[disabled]')
        && (o.value === step.value || normalize(o.textContent) === step.value),
    );
    if (!option) return { status: 'missing' };
    prototype = targetWin.HTMLSelectElement.prototype;
    if (probe) return { status: 'ok', ...fallbackMeta };
    pointAt?.(el, 'select');
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, option.value);
    const Ev = targetWin.Event || Event;
    el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Ev('change', { bubbles: true }));
    return { status: 'ok', ...fallbackMeta };
  } else if (step.op === 'fill' && el instanceof targetWin.HTMLTextAreaElement) {
    prototype = targetWin.HTMLTextAreaElement.prototype;
  } else if (step.op === 'fill' && el instanceof targetWin.HTMLInputElement && /^(text|search|email|tel|url|password|number|date|datetime-local|time|month|week)$/.test(el.type)) {
    prototype = targetWin.HTMLInputElement.prototype;
  } else {
    return { status: 'blocked' };
  }
  if (probe) return { status: 'ok', ...fallbackMeta };
  const Ev = targetWin.Event || Event;
  pointAt?.(el, 'fill');
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, step.value);
  el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Ev('change', { bubbles: true }));
  return { status: 'ok', ...fallbackMeta };
}

const dispatchWithCursor = withActionCursor(inspectOrSet);

// Only locally constructed locator failures can authorize fallback. Page text is untrusted.
class BatchStepError extends Error {
  constructor(code, message) {
    super(code + ': ' + message);
    this.code = code;
  }
}

const stepErrors = {
  ambiguous: 'BATCH_TARGET_AMBIGUOUS: More than one element matches the target locator.',
  blocked: 'BATCH_TARGET_BLOCKED: The target is disabled, covered, or unsupported for this action.',
  invalid: 'BATCH_INVALID_SELECTOR: Provide a valid CSS selector.',
  outside: 'BATCH_ORIGIN_CHANGED: Expected an HTTP(S) page without embedded credentials.',
  stale: 'BATCH_TARGET_CHANGED: The target changed before the action.',
};

export async function withBatchDeadline(signal, command) {
  signal.throwIfAborted();
  const abort = Promise.withResolvers();
  const listener = addAbortListener(signal, () => abort.reject(signal.reason));
  try {
    return await Promise.race([command(), abort.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

function createTimeoutAbort(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(Object.assign(new Error(`Timed out after ${ms}ms`), { name: 'TimeoutError' })),
    ms,
  );
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

async function captureFailureContext(page, signal) {
  if (!page || typeof page.evaluate !== 'function') return undefined;
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return undefined;
  const timeout = createTimeoutAbort(350);
  try {
    const snap = await withBatchDeadline(
      timeout.signal,
      () => page.evaluate(extractInteractiveMapInPage, { maxElements: 25 }),
    );
    if (snap && typeof snap === 'object' && Array.isArray(snap.elements)) {
      return {
        url: snap.url,
        title: snap.title,
        totalVisibleCandidates: snap.totalVisibleCandidates,
        interactiveElements: snap.elements,
      };
    }
  } catch {}
  finally {
    timeout.clear();
  }
  return undefined;
}

export async function runBrowserBatch(
  page,
  steps,
  startUrl,
  signal,
  { onStep, session = null, humanize = null, recording = null, showCursor = recording?.getState?.()?.showCursor !== false } = {},
) {
  const control = pageControl(page);
  if (control) signal = AbortSignal.any([signal, control.stopSignal]);
  const activeHumanize = humanize?.config?.enabled ? humanize : null;
  if (!isAllowedPageUrl(startUrl)) throw new Error(stepErrors.outside);
  const output = [];
  const driftDetected = [];
  const knownTabUrls = new Map();
  let mutated = false;
  let dispatchUncertain = false;
  let index = 0;
  let stepStartedAt = performance.now();
  const inferStepTargeting = (step, matchedBy) => {
    if (!step || typeof step !== 'object') return 'none';
    if (isCoordinatePointerOp(step.op) || step.op === 'swipe' || (step.op === 'tap' && !step.selector)) return 'raw_coord';
    if (matchedBy === 'semantic' || step.target || step.selector) return 'a11y_id';
    return 'none';
  };
  const emitStep = async payload => {
    if (!onStep) return;
    await onStep({
      ...payload,
      durationMs: Math.max(0, Math.round(performance.now() - stepStartedAt)),
      targeting: inferStepTargeting(payload?.step, payload?.matchedBy),
    });
  };
  const readLivePageUrl = async () => {
    if (typeof page.evaluate !== 'function') return page.url();
    try {
      const live = await withBatchDeadline(signal, () => page.evaluate(() => String(location.href || '')));
      return typeof live === 'string' && live ? live : page.url();
    } catch (err) {
      if (signal.aborted) throw err;
      return page.url();
    }
  };

  try {
    for (const step of steps) {
      stepStartedAt = performance.now();
      await control?.check();
      // --- goto: 跨页/受控导航原语 ---
      if (step.op === 'goto') {
        if (!isAllowedPageUrl(step.url)) {
          throw new Error(stepErrors.outside);
        }
        if (typeof page.goto !== 'function') {
          throw new Error('BATCH_GOTO_UNSUPPORTED: Current browser page adapter does not support goto.');
        }
        if (recording?.isActive?.()) await recording.captureKeyframe(page, 'pre', { op: 'goto' }).catch(() => {});
        await withBatchDeadline(signal, () => page.goto(step.url, {
          waitUntil: step.waitUntil || 'domcontentloaded',
        }));
        if (recording?.isActive?.()) await recording.captureKeyframe(page, 'post', { op: 'goto' }).catch(() => {});
        const landedUrl = page.url();
        if (!isAllowedPageUrl(landedUrl)) {
          throw new Error(stepErrors.outside);
        }
        const stepOut = { op: 'goto', url: landedUrl };
        output.push(stepOut);
        await emitStep({ stepIndex: index + 1, step, ok: true, url: landedUrl });
        index += 1;
        continue;
      }

      // --- dialog: 预设下一次原生 alert/confirm/prompt 处理器 ---
      if (step.op === 'dialog') {
        if (!session?.setNextDialog) {
          throw new Error('BATCH_DIALOG_UNSUPPORTED: Native dialog control requires a paired Stagehand session.');
        }
        const res = await withBatchDeadline(signal, () => session.setNextDialog({
          action: step.action,
          ...(step.promptText !== undefined ? { promptText: step.promptText } : {}),
        }));
        const stepOut = { op: 'dialog', action: step.action, nextDialog: res?.nextDialog ?? { action: step.action } };
        output.push(stepOut);
        await emitStep({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- tab: 多标签页 list / open / switch ---
      if (step.op === 'tab') {
        if (step.action === 'list') {
          if (!session?.listTabs) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
          const res = await withBatchDeadline(signal, () => session.listTabs());
          for (const item of res?.tabs ?? []) {
            if (item && Number.isInteger(item.tabId) && typeof item.url === 'string' && item.url) {
              knownTabUrls.set(item.tabId, item.url);
            }
          }
          output.push({ op: 'tab', action: 'list', tabs: res?.tabs ?? [] });
          await emitStep({ stepIndex: index + 1, step, ok: true });
          index += 1;
          continue;
        }
        if (step.action === 'open') {
          if (!session?.openTab) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
          if (!isAllowedPageUrl(step.url)) {
            throw new Error(stepErrors.outside);
          }
          const open = () => session.openTab(step.url);
          const created = await withBatchDeadline(signal, () => control ? control.switchTarget(open) : open());
          if (Number.isInteger(created?.tabId)) {
            knownTabUrls.set(created.tabId, created?.url || step.url);
          }
          mutated = true;
          output.push({ op: 'tab', action: 'open', tabId: created?.tabId, url: created?.url || step.url });
          await emitStep({ stepIndex: index + 1, step, ok: true, url: created?.url || step.url });
          index += 1;
          continue;
        }
        if (!session?.switchTab) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
        // 切换前先核查目标 Tab URL 是否允许，避免切换到越界源或特权协议页面
        let preCheckedUrl = knownTabUrls.get(step.tabId);
        if (preCheckedUrl === undefined && typeof session.listTabs === 'function') {
          const listed = await withBatchDeadline(signal, () => session.listTabs()).catch(() => null);
          const matchedTab = listed?.tabs?.find?.(t => t?.tabId === step.tabId);
          if (matchedTab && typeof matchedTab.url === 'string' && matchedTab.url) {
            preCheckedUrl = matchedTab.url;
            knownTabUrls.set(step.tabId, preCheckedUrl);
          }
        }
        if (preCheckedUrl && preCheckedUrl !== 'about:blank' && !isAllowedPageUrl(preCheckedUrl)) {
          throw new Error(stepErrors.outside);
        }
        const switchTab = () => session.switchTab(step.tabId);
        const switched = await withBatchDeadline(signal, () => control ? control.switchTarget(switchTab) : switchTab());
        const switchedUrl = switched?.url || await readLivePageUrl();
        if (switchedUrl && switchedUrl !== 'about:blank' && !isAllowedPageUrl(switchedUrl)) {
          throw new Error(stepErrors.outside);
        }
        mutated = true;
        output.push({ op: 'tab', action: 'switch', tabId: switched?.tabId ?? step.tabId, url: switchedUrl });
        await emitStep({ stepIndex: index + 1, step, ok: true, url: switchedUrl });
        index += 1;
        continue;
      }

      // --- upload: 通过 CDP DOM.setFileInputFiles 确定性注入本地文件（支持 Shadow DOM & Iframe） ---
      if (step.op === 'upload') {
        for (const f of step.files) {
          if (!path.isAbsolute(f)) throw new Error(`BATCH_UPLOAD_INVALID: Upload file path must be absolute (${f}).`);
          await access(f).catch(() => { throw new Error(`BATCH_UPLOAD_MISSING_FILE: Upload file does not exist (${f}).`); });
        }
        if (typeof page.sendCDP !== 'function') {
          throw new Error('BATCH_UPLOAD_UNSUPPORTED: File upload requires CDP sendCDP support.');
        }
        const evalRes = await withBatchDeadline(signal, () => page.sendCDP('Runtime.evaluate', {
          expression: buildUploadLocatorExpression({ selector: step.selector, target: step.target, frame: step.frame }),
          returnByValue: false,
        }));
        const objectId = evalRes?.result?.objectId;
        if (!objectId) {
          throw new Error('BATCH_UPLOAD_TARGET_MISSING: Could not find a matching <input type="file"> element.');
        }
        mutated = true;
        try {
          await withBatchDeadline(signal, () => page.sendCDP('DOM.setFileInputFiles', { files: step.files, objectId }));
          await page.sendCDP('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: 'function() { this.dispatchEvent(new Event("input", { bubbles: true, composed: true })); this.dispatchEvent(new Event("change", { bubbles: true })); }',
          }).catch(() => {});
        } finally {
          await page.sendCDP('Runtime.releaseObject', { objectId }).catch(() => {});
        }
        output.push({ op: 'upload', fileCount: step.files.length });
        await emitStep({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- eval_action: 受控前端交互逃生舱（绕过页面 CSP，受 CDP 副作用闸门与凭证屏蔽约束） ---
      if (step.op === 'eval_action') {
        const expression = buildEvalActionExpression(step.code, { frame: step.frame });
        const evalTimeout = Math.max(200, Math.min(10_000, step.timeoutMs ?? 3_000));
        mutated = true;
        let rawVal;
        if (typeof page.sendCDP === 'function') {
          const res = await withBatchDeadline(signal, () => page.sendCDP('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
            timeout: evalTimeout,
          }));
          if (res?.exceptionDetails) {
            const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval_action failed.';
            throw new BatchStepError('BATCH_EVAL_FAILED', String(desc).slice(0, 300));
          }
          rawVal = res?.result?.value;
        } else {
          rawVal = await withBatchDeadline(signal, () => evaluateExpressionWithTimeout(page, expression, evalTimeout, 'BATCH_EVAL_TIMEOUT'));
        }
        const sanitized = sanitizeProbeOutput(rawVal, { maxBytes: 16_384 });
        const landedUrl = await readLivePageUrl();
        if (landedUrl && landedUrl !== 'about:blank' && !isAllowedPageUrl(landedUrl)) {
          throw new Error(stepErrors.outside);
        }
        output.push({
          op: 'eval_action',
          ...(sanitized.value !== undefined ? { result: sanitized.value } : {}),
          ...(sanitized.truncated ? { truncated: true } : {}),
        });
        await emitStep({ stepIndex: index + 1, step, ok: true, url: landedUrl });
        index += 1;
        continue;
      }

      if (step.op === 'tap' || step.op === 'swipe') {
        if (recording?.isActive?.()) await recording.captureKeyframe(page, 'pre', { op: step.op }).catch(() => {});
        const locate = step.selector ? async () => {
          const result = await page.evaluate(inspectOrSet, {
            step: { op: 'click', selector: step.selector }, probe: 'tap',
          });
          if (result.status === 'missing') throw new BatchStepError('BATCH_TARGET_MISSING', 'No visible element matches the tap selector.');
          if (result.status !== 'ok' || !result.geo?.hitSelf) {
            const [code, message] = (stepErrors[result.status] ?? stepErrors.blocked).split(': ');
            throw new BatchStepError(code, message);
          }
          return { x: result.geo.x, y: result.geo.y };
        } : undefined;
        const receipt = await withBatchDeadline(signal, () => dispatchTouchAction(page, step, {
          signal, humanize: activeHumanize, locate, showCursor,
          onDispatch() { mutated = dispatchUncertain = true; },
        }));
        dispatchUncertain = false;
        if (recording?.isActive?.()) await recording.captureKeyframe(page, 'post', { op: step.op }).catch(() => {});
        output.push(receipt);
        await emitStep({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- pointer_click / pointer_drag / pointer_wheel: 坐标级 CDP 指针交互（Canvas/SVG/列宽/划词） ---
      if (isCoordinatePointerOp(step.op)) {
        if (step.op !== 'pointer_wheel') mutated = true;
        if (recording?.isActive?.()) {
          await recording.captureKeyframe(page, 'pre', { op: step.op }).catch(() => {});
        }
        const receipt = await withBatchDeadline(signal, () => dispatchPointerAction(page, step, { signal, humanize: activeHumanize, showCursor }));
        if (recording?.isActive?.()) {
          await delay(60, undefined, { signal }).catch(() => {});
          await recording.captureKeyframe(page, 'post', { op: step.op }).catch(() => {});
        }
        output.push(receipt);
        await emitStep({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- 拟人演示模式分支：平滑滚动、曲线拖拽、曲线光标点击/悬停、逐字自然打字 ---
      if (activeHumanize && ['scroll', 'click', 'hover', 'fill', 'select', 'check', 'press', 'drag'].includes(step.op)) {
        if (step.op === 'scroll' && activeHumanize.config.scrolling) {
          if (step.selector || step.target) {
            const locRes = await withBatchDeadline(signal, () => page.evaluate(inspectOrSet, {
              step,
              probe: 'locate',
            })).catch(() => null);
            if (locRes?.status === 'ok' && locRes.geo) {
              if (recording?.isActive?.()) await recording.captureKeyframe(page, 'pre', { op: 'scroll' }).catch(() => {});
              if (step.intoView !== false && !locRes.geo.inViewport && Math.abs(locRes.geo.neededDeltaY) >= 24) {
                await withBatchDeadline(signal, () => activeHumanize.smoothScroll({ deltaY: locRes.geo.neededDeltaY }));
              }
              if (step.deltaX || step.deltaY) {
                await withBatchDeadline(signal, () => activeHumanize.smoothScroll({
                  selector: step.selector,
                  frame: step.frame,
                  deltaX: step.deltaX ?? 0,
                  deltaY: step.deltaY ?? 0,
                }));
              }
              await activeHumanize.postActionPause(0.7);
              if (recording?.isActive?.()) await recording.captureKeyframe(page, 'post', { op: 'scroll' }).catch(() => {});
              output.push({ op: 'scroll' });
              await emitStep({ stepIndex: index + 1, step, ok: true });
              index += 1;
              continue;
            }
          } else {
            if (recording?.isActive?.()) await recording.captureKeyframe(page, 'pre', { op: 'scroll' }).catch(() => {});
            await withBatchDeadline(signal, () => activeHumanize.smoothScroll({
              deltaX: step.deltaX ?? 0,
              deltaY: step.deltaY ?? 600,
            }));
            await activeHumanize.postActionPause(0.7);
            if (recording?.isActive?.()) await recording.captureKeyframe(page, 'post', { op: 'scroll' }).catch(() => {});
            output.push({ op: 'scroll' });
            await emitStep({ stepIndex: index + 1, step, ok: true });
            index += 1;
            continue;
          }
        }

        const beforeUrlHuman = step.waitForNavigation ? await readLivePageUrl() : page.url();
        const locateTarget = () => withBatchDeadline(signal, () => page.evaluate(inspectOrSet, {
          step,
          probe: 'locate',
        }));
        let loc = await locateTarget().catch(() => null);
        // 短暂等待动态元素出现
        if (loc?.status === 'missing') {
          const waitUntilTs = performance.now() + 1_200;
          while (loc?.status === 'missing' && performance.now() < waitUntilTs) {
            await delay(40, undefined, { signal });
            loc = await locateTarget().catch(() => null);
          }
        }

        if (loc?.status === 'ok') {
          if (step.op === 'drag' && activeHumanize.config.cursor && loc.src && loc.dst) {
            if (!loc.src.inViewport && activeHumanize.config.scrolling && Math.abs(loc.src.neededDeltaY) >= 24) {
              await withBatchDeadline(signal, () => activeHumanize.smoothScroll({ deltaY: loc.src.neededDeltaY }));
              loc = (await locateTarget().catch(() => loc)) || loc;
            }
            if (recording?.isActive?.()) await recording.captureKeyframe(page, 'pre', { op: 'drag' }).catch(() => {});
            mutated = true;
            await withBatchDeadline(signal, () => activeHumanize.dragPath(
              { x: loc.src.x, y: loc.src.y },
              { x: loc.dst.x, y: loc.dst.y },
            ));
            // 兼容监听原生 HTML5 DragEvent 的页面：若源节点未被 pointer drag 移除则补发一次 DragEvent
            await control?.check();
            await page.evaluate(inspectOrSet, {
              step,
              probe: false,
            }).catch(() => {});
            if (recording?.isActive?.()) {
              await delay(60, undefined, { signal }).catch(() => {});
              await recording.captureKeyframe(page, 'post', { op: 'drag' }).catch(() => {});
            }
            await activeHumanize.postActionPause();
            output.push({ op: 'drag' });
            await emitStep({ stepIndex: index + 1, step, ok: true });
            index += 1;
            continue;
          }

          if (loc.geo) {
            if (!loc.geo.inViewport && activeHumanize.config.scrolling && Math.abs(loc.geo.neededDeltaY) >= 24) {
              await withBatchDeadline(signal, () => activeHumanize.smoothScroll({ deltaY: loc.geo.neededDeltaY }));
              loc = (await locateTarget().catch(() => loc)) || loc;
            }
            const geo = loc.geo;
            const moveLabel = step.op === 'click' ? 'LEFT CLICK'
              : step.op === 'hover' ? 'HOVER'
              : step.op === 'fill' ? 'INPUT'
              : step.op === 'select' ? 'SELECT'
              : step.op === 'check' ? 'CHECK'
              : step.op === 'press' ? `KEY: ${step.key || ''}`.trim()
              : step.op.toUpperCase();
            if (activeHumanize.config.cursor && geo) {
              await withBatchDeadline(signal, () => activeHumanize.moveTo(geo.x, geo.y, {
                label: moveLabel,
                pauseBeforeClick: step.op !== 'hover',
              }));
            }
            if (recording?.isActive?.()) {
              await recording.captureKeyframe(page, 'pre', { op: step.op }).catch(() => {});
            }

            // 1) click：目标可命中且支持 CDP 时直接用拟人真实鼠标按下/松开（防双点！）
            if (step.op === 'click' && geo?.hitSelf && typeof page.sendCDP === 'function') {
              mutated = true;
              await withBatchDeadline(signal, () => activeHumanize.pressAndReleaseAt(geo.x, geo.y, { op: 'click', button: 'left', clickCount: 1 }));
              if (step.waitForNavigation) {
                dispatchUncertain = true;
                let currentNavUrl = await readLivePageUrl();
                while (currentNavUrl === beforeUrlHuman) {
                  await delay(20, undefined, { signal });
                  currentNavUrl = await readLivePageUrl();
                }
                if (!isAllowedPageUrl(currentNavUrl)) {
                  throw new Error(stepErrors.outside);
                }
                dispatchUncertain = false;
              }
              if (recording?.isActive?.()) {
                await delay(60, undefined, { signal }).catch(() => {});
                await recording.captureKeyframe(page, 'post', { op: 'click' }).catch(() => {});
              }
              await activeHumanize.postActionPause();
              const stepOut = {
                op: 'click',
                ...(loc.matchedBy === 'semantic' ? { matchedBy: 'semantic' } : {}),
                ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}),
              };
              if (loc.matchedBy === 'semantic' && step.selector) {
                driftDetected.push({
                  stepIndex: index + 1,
                  op: 'click',
                  oldSelector: step.selector,
                  ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}),
                });
              }
              output.push(stepOut);
              await emitStep({
                stepIndex: index + 1,
                step,
                ok: true,
                ...(loc.matchedBy ? { matchedBy: loc.matchedBy } : {}),
                ...(loc.resolvedSelector ? { resolvedSelector: loc.resolvedSelector } : {}),
              });
              index += 1;
              continue;
            }

            // 2) fill：点击聚焦 → 清空 → 拟人逐字输入 → 同步校验与 change 事件
            if (step.op === 'fill' && activeHumanize.config.typing && typeof page.sendCDP === 'function' && step.value.length > 0) {
              mutated = true;
              if (geo) {
                await withBatchDeadline(signal, () => activeHumanize.pressAndReleaseAt(geo.x, geo.y, { op: 'fill', button: 'left', clickCount: 1 }));
              }
              await control?.check();
              await withBatchDeadline(signal, () => page.evaluate(inspectOrSet, {
                step,
                probe: 'clear_focus',
              }));
              await withBatchDeadline(signal, () => activeHumanize.typeViaCdp(step.value, {
                isSecret: Boolean(geo?.isPassword),
                op: 'fill',
              }));
              await control?.check();
              const syncRes = await withBatchDeadline(signal, () => page.evaluate(inspectOrSet, {
                step,
                probe: 'sync_fill',
              }));
              if (recording?.isActive?.()) {
                await delay(60, undefined, { signal }).catch(() => {});
                await recording.captureKeyframe(page, 'post', { op: 'fill' }).catch(() => {});
              }
              await activeHumanize.postActionPause();
              const stepOut = {
                op: 'fill',
                ...(syncRes?.matchedBy === 'semantic' ? { matchedBy: 'semantic' } : {}),
                ...(syncRes?.resolvedSelector ? { resolvedSelector: syncRes.resolvedSelector } : {}),
              };
              if (syncRes?.matchedBy === 'semantic' && step.selector) {
                driftDetected.push({
                  stepIndex: index + 1,
                  op: 'fill',
                  oldSelector: step.selector,
                  ...(syncRes?.resolvedSelector ? { resolvedSelector: syncRes.resolvedSelector } : {}),
                });
              }
              output.push(stepOut);
              await emitStep({
                stepIndex: index + 1,
                step,
                ok: true,
                ...(syncRes?.matchedBy ? { matchedBy: syncRes.matchedBy } : {}),
                ...(syncRes?.resolvedSelector ? { resolvedSelector: syncRes.resolvedSelector } : {}),
              });
              index += 1;
              continue;
            }

            // 3) press：更新按键 HUD；select / check：仅提示语义动作（避免触发原生 OS 下拉菜单或重复翻转复选框），状态变更由 inspectOrSet 确定性执行
            if (step.op === 'press') {
              await activeHumanize.showKeyPress(step.key);
            } else if ((step.op === 'select' || step.op === 'check') && geo) {
              await withBatchDeadline(signal, () => activeHumanize.pulseAt(geo.x, geo.y, { op: step.op })).catch(() => {});
            }
          }
        }
      }

      const showWait = step.op === 'wait' ? activeHumanize?.showWait : null;
      // --- wait(ms): 纯定时暂停 ---
      if (step.op === 'wait' && step.ms && !step.selector && !step.target && !step.text && !step.settled) {
        await showWait?.(true);
        try {
          await delay(step.ms, undefined, { signal });
        } finally {
          await showWait?.(false);
        }
        output.push({ op: 'wait' });
        await emitStep({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      const beforeUrl = step.waitForNavigation ? await readLivePageUrl() : page.url();
      const stepTimeout = step.timeoutMs ? createTimeoutAbort(step.timeoutMs) : null;
      const stepSignal = stepTimeout ? AbortSignal.any([signal, stepTimeout.signal]) : signal;
      let probe = false;
      const isReadOnlyStep = READ_ONLY_OPS.has(step.op);
      // 缺目标快速止损：首步 1.2s、extract 默认 3.5s（optional=true 时 1.5s 返回空列表）、其余非等待步 8s，
      // 彻底避免非首步找不到元素时死等满 15s 整批超时并报误导性的 BATCH_TIMEOUT_OR_CANCELLED。
      const expectsAsyncRead = step.op === 'read' && Boolean(step.text || step.contains);
      const fastMissingMs = step.op === 'wait' || expectsAsyncRead
        ? 0
        : (step.timeoutMs
            ? step.timeoutMs
            : (step.op === 'extract'
                ? (step.optional ? 1_500 : (index === 0 && !mutated ? 1_200 : 3_500))
                : (index === 0 && !mutated ? 1_200 : 8_000)));
      let firstMissingAt = 0;
      let ctxRetryCount = 0;

      try {
      await showWait?.(true);
      while (true) {
        if (stepTimeout?.signal.aborted && !signal.aborted) {
          if (firstMissingAt > 0) {
            if (step.op === 'extract' && step.optional === true) {
              output.push({ op: 'extract', items: [], totalMatches: 0 });
              await emitStep({ stepIndex: index + 1, step, ok: true, itemsCount: 0 });
              index += 1;
              break;
            }
            throw new BatchStepError('BATCH_TARGET_MISSING', 'No visible element matches the target locator on the current page. Re-inspect the page or update the selector/target before retrying.');
          }
          throw new BatchStepError('BATCH_STEP_TIMEOUT', `Step ${index + 1} (${step.op}) timed out after ${step.timeoutMs}ms.`);
        }
        stepSignal.throwIfAborted();
        const canDispatch = !isReadOnlyStep && !probe;
        if (canDispatch) await control?.check();
        let result;
        try {
          const visualize = showCursor && !activeHumanize && !probe && (canDispatch || step.op === 'hover' || step.op === 'scroll');
          result = await withBatchDeadline(stepSignal, () => page.evaluate(visualize ? dispatchWithCursor : inspectOrSet, { step, probe }));
        } catch (evalErr) {
          if (stepTimeout?.signal.aborted && !signal.aborted) {
            if (firstMissingAt > 0) {
              if (step.op === 'extract' && step.optional === true) {
                output.push({ op: 'extract', items: [], totalMatches: 0 });
                await emitStep({ stepIndex: index + 1, step, ok: true, itemsCount: 0 });
                index += 1;
                break;
              }
              throw new BatchStepError('BATCH_TARGET_MISSING', 'No visible element matches the target locator on the current page. Re-inspect the page or update the selector/target before retrying.');
            }
            if (canDispatch && !probe) mutated = dispatchUncertain = true;
            throw new BatchStepError('BATCH_STEP_TIMEOUT', `Step ${index + 1} (${step.op}) timed out after ${step.timeoutMs}ms.`);
          }
          if (stepSignal.aborted || signal.aborted || evalErr?.name === 'TimeoutError' || evalErr?.name === 'AbortError') {
            if (canDispatch && !probe) mutated = dispatchUncertain = true;
            throw evalErr;
          }
          if ((!canDispatch || isReadOnlyStep) && isContextNotReadyError(evalErr) && ctxRetryCount < 3) {
            ctxRetryCount += 1;
            await delay(100 * ctxRetryCount, undefined, { signal: stepSignal });
            continue;
          }
          if (canDispatch) mutated = dispatchUncertain = true;
          const rawErr = String(evalErr?.message || '').replace(/\s+/g, ' ').trim().slice(0, 140);
          throw new Error(`BATCH_PAGE_CONTEXT: Browser command ended without a confirmed result${rawErr ? ` (${rawErr})` : ''}.`);
        }
        if (!result?.status) {
          if (canDispatch) mutated = dispatchUncertain = true;
          throw new Error('BATCH_PAGE_CONTEXT: Browser command ended without a confirmed result.');
        }
        if (result.status === 'ok') {
          if (probe) {
            probe = false;
            continue;
          }
          if (canDispatch) mutated = true;
          if (step.op === 'wait' && step.ms) {
            await delay(step.ms, undefined, { signal: stepSignal });
          }
          if (step.waitForNavigation) {
            dispatchUncertain = true;
            let currentNavUrl = await readLivePageUrl();
            while (currentNavUrl === beforeUrl) {
              await delay(20, undefined, { signal });
              currentNavUrl = await readLivePageUrl();
            }
            if (!isAllowedPageUrl(currentNavUrl)) {
              throw new Error(stepErrors.outside);
            }
            dispatchUncertain = false;
          }
          const stepOut = {
            op: step.op,
            ...(step.op === 'read' && { text: result.text }),
            ...(step.op === 'extract' && { items: result.items, totalMatches: result.totalMatches }),
            ...(step.op === 'check' && typeof result.checked === 'boolean' ? { checked: result.checked, verified: result.checked === Boolean(step.checked) } : {}),
            ...(result.matchedBy === 'semantic' ? { matchedBy: 'semantic' } : {}),
            ...(result.resolvedSelector ? { resolvedSelector: result.resolvedSelector } : {}),
          };
          if (result.matchedBy === 'semantic' && step.selector) {
            driftDetected.push({
              stepIndex: index + 1,
              op: step.op,
              oldSelector: step.selector,
              ...(result.resolvedSelector ? { resolvedSelector: result.resolvedSelector } : {}),
            });
          }
          output.push(stepOut);
          await emitStep({
            stepIndex: index + 1,
            step,
            ok: true,
            ...(step.op === 'read' ? { text: result.text } : {}),
            ...(step.op === 'extract' ? { itemsCount: result.items?.length ?? 0 } : {}),
            ...(result.matchedBy ? { matchedBy: result.matchedBy } : {}),
            ...(result.resolvedSelector ? { resolvedSelector: result.resolvedSelector } : {}),
          });
          if (activeHumanize && ['click', 'fill', 'select', 'check', 'press', 'hover', 'scroll', 'drag'].includes(step.op)) {
            if (recording?.isActive?.()) {
              await delay(60, undefined, { signal }).catch(() => {});
              await recording.captureKeyframe(page, 'post', { op: step.op }).catch(() => {});
            }
            await activeHumanize.postActionPause();
          }
          index += 1;
          break;
        }
        if (result.status !== 'missing') {
          if (result.status === 'check_mismatch') {
            if (canDispatch) mutated = true;
            throw new BatchStepError('BATCH_VERIFY_FAILED', `Checkbox/switch state remained ${String(result.checked)} instead of expected ${String(result.expected)}.`);
          }
          if (result.status === 'ambiguous') {
            let matchCount = result.matchCount;
            let candidates = Array.isArray(result.candidates) ? result.candidates : null;
            if (!candidates && step.selector && typeof page.evaluate === 'function') {
              const probeRes = await page.evaluate(sel => {
                try {
                  const nodes = Array.from(document.querySelectorAll(sel));
                  const norm = t => String(t ?? '').replace(/\s+/g, ' ').trim();
                  return {
                    matchCount: nodes.length,
                    candidates: nodes.slice(0, 4).map((el, i) => {
                      const tag = String(el?.tagName || '').toLowerCase();
                      const id = el?.id ? `#${String(el.id).slice(0, 40)}` : '';
                      const nameAttr = el?.getAttribute?.('name');
                      const name = nameAttr ? `[name="${String(nameAttr).slice(0, 32)}"]` : '';
                      const text = norm(el?.innerText ?? el?.textContent ?? el?.getAttribute?.('aria-label') ?? '').slice(0, 40);
                      return `[${i + 1}] ${tag}${id}${name}${text ? ` "${text}"` : ''}`;
                    }),
                  };
                } catch { return null; }
              }, step.selector).catch(() => null);
              if (probeRes?.candidates?.length) {
                matchCount = probeRes.matchCount;
                candidates = probeRes.candidates;
              }
            }
            if (candidates && candidates.length > 0) {
              throw new BatchStepError('BATCH_TARGET_AMBIGUOUS', `${matchCount ?? candidates.length} elements match the target locator. Candidates: ${candidates.join('; ')}. Narrow the selector or add target.`);
            }
          }
          if (Object.hasOwn(stepErrors, result.status)) {
            const [code, message] = stepErrors[result.status].split(': ');
            throw new BatchStepError(code, message);
          }
          throw new BatchStepError('BATCH_STEP_FAILED', 'Browser step failed.');
        }
        if (fastMissingMs > 0) {
          if (!firstMissingAt) firstMissingAt = performance.now();
          else if (performance.now() - firstMissingAt >= fastMissingMs) {
            if (step.op === 'extract' && step.optional === true) {
              output.push({ op: 'extract', items: [], totalMatches: 0 });
              await emitStep({ stepIndex: index + 1, step, ok: true, itemsCount: 0 });
              index += 1;
              break;
            }
            throw new BatchStepError('BATCH_TARGET_MISSING', 'No visible element matches the target locator on the current page. Re-inspect the page or update the selector/target before retrying.');
          }
        }
        probe = !isReadOnlyStep;
        try {
          await delay(20, undefined, { signal: stepSignal });
        } catch (delayErr) {
          if (stepTimeout?.signal.aborted && !signal.aborted) continue;
          throw delayErr;
        }
      }
      } finally {
        stepTimeout?.clear();
        await showWait?.(false);
      }
    }

    const url = await readLivePageUrl();
    if (!isAllowedPageUrl(url)) throw new Error(stepErrors.outside);
    return {
      steps: output,
      url,
      ...(driftDetected.length > 0 ? { driftDetected } : {}),
    };
  } catch (error) {
    const detail = control?.stopSignal.aborted ? 'BROWSER_CONTROL_STOPPED' : signal.aborted ? 'BATCH_TIMEOUT_OR_CANCELLED: Batch stopped before verification.' : error.message;
    const failureContext = !dispatchUncertain ? await captureFailureContext(page, signal) : undefined;
    if (index < steps.length) {
      await emitStep({
        stepIndex: index + 1,
        step: steps[index],
        ok: false,
        error: detail,
      }).catch?.(() => {});
    }
    throw Object.assign(new Error(detail), {
      code: control?.stopSignal.aborted ? 'BROWSER_CONTROL_STOPPED'
        : signal.aborted ? 'BATCH_TIMEOUT_OR_CANCELLED'
        : error instanceof BatchStepError ? error.code : undefined,
      dispatchUncertain,
      batch: {
        completedSteps: index,
        ...(index < steps.length && { failedStep: index + 1 }),
        effect: mutated ? 'unknown' : 'not_dispatched',
        ...(failureContext ? { failureContext } : {}),
      },
    });
  }
}
