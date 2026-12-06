import { addAbortListener } from 'node:events';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { extractInteractiveMapInPage } from './browser-interactive-map.mjs';
import { sanitizeProbeOutput } from './browser-readonly-probe.mjs';
import { dispatchPointerAction, isCoordinatePointerOp } from './pointer-actions.mjs';
import { browserTargetIdentity } from './stagehand/facade/target-identity.js';

const selector = z.string().trim().min(1).max(300);
const frameSelector = z.string().trim().min(1).max(300).optional();
const timeoutMs = z.number().int().min(100).max(20_000);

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
}).refine(requireLocator, locatorRefineMsg);

const fillStep = z.strictObject({
  op: z.literal('fill'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  value: z.string().max(4000),
}).refine(requireLocator, locatorRefineMsg);

const selectStep = z.strictObject({
  op: z.literal('select'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  value: z.string().max(300),
}).refine(requireLocator, locatorRefineMsg);

const readStep = z.strictObject({
  op: z.literal('read'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  text: z.string().max(1000).optional(),
  contains: z.string().min(1).max(1000).optional(),
}).refine(requireLocator, locatorRefineMsg);

const checkStep = z.strictObject({
  op: z.literal('check'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  frame: frameSelector,
  checked: z.boolean(),
}).refine(requireLocator, locatorRefineMsg);

const pressStep = z.strictObject({
  op: z.literal('press'),
  key: z.string().trim().min(1).max(40),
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
  url: z.string().trim().min(1).max(2048).refine(raw => {
    try {
      const u = new URL(raw);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, { message: 'goto step requires a valid http(s) URL.' }),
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
  url: z.string().trim().min(1).max(2048).optional(),
}).refine(
  s => (s.action === 'list')
    || (s.action === 'open' && Boolean(s.url))
    || (s.action === 'switch' && Number.isInteger(s.tabId)),
  { message: 'tab step requires url for action="open" or tabId for action="switch".' },
);

const evalActionStep = z.strictObject({
  op: z.literal('eval_action'),
  code: z.string().trim().min(1).max(4096),
  frame: frameSelector,
  timeoutMs: z.number().int().min(100).max(10_000).optional(),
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

function isOriginAllowed(urlStr, origin, allowCrossOrigin, allowedOrigins) {
  let targetOrigin;
  try {
    targetOrigin = new URL(urlStr).origin;
  } catch {
    return false;
  }
  if (!allowCrossOrigin) return targetOrigin === origin;
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return true;
  return allowedOrigins.includes('*') || allowedOrigins.includes(targetOrigin);
}

const FORBIDDEN_EVAL_ACTION_PATTERNS = [
  { re: /\bdocument\s*\.\s*cookie\b/i, reason: 'document.cookie access is forbidden in eval_action.' },
  { re: /\b(?:localStorage|sessionStorage|indexedDB)\b/i, reason: 'Direct storage token access is forbidden in eval_action.' },
  { re: /\bwindow\s*\.\s*open\b/, reason: 'window.open is forbidden in eval_action (use tab step instead).' },
  { re: /\blocation\s*\.\s*(?:assign|replace)\b/, reason: 'Cross-origin redirects via location.assign/replace are forbidden in eval_action (use goto step).' },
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
  const wrappedUser = /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|^(?:async\s+)?function\b/.test(cleanSource)
    ? `(${cleanSource})`
    : `((helpers) => {\n${cleanSource}\n})`;
  return `(async () => {
    const _splitDeep = sel => String(sel || '').split(/\\s*>>>\\s*/).map(s => s.trim()).filter(Boolean);
    const _queryAllInRoot = (root, sel, limit = 100) => {
      const parts = _splitDeep(sel);
      if (!parts.length) return [];
      const out = [];
      const seen = new Set();
      const push = el => { if (el && !seen.has(el) && out.length < limit) { seen.add(el); out.push(el); } };
      if (parts.length > 1) {
        let roots = [root];
        for (let i = 0; i < parts.length; i++) {
          const next = [];
          for (const r of roots) {
            let matches = [];
            try { matches = Array.from(r.querySelectorAll(parts[i])); } catch {}
            for (const el of matches) {
              if (i === parts.length - 1) push(el);
              else if (el.shadowRoot) next.push(el.shadowRoot);
            }
          }
          roots = next;
          if (!roots.length) break;
        }
        return out;
      }
      const walk = node => {
        if (!node || out.length >= limit) return;
        try { for (const el of node.querySelectorAll(parts[0])) { push(el); if (out.length >= limit) return; } } catch {}
        try { for (const el of node.querySelectorAll('*')) { if (el.shadowRoot) walk(el.shadowRoot); if (out.length >= limit) return; } } catch {}
      };
      walk(root);
      return out;
    };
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
    const safeDoc = new Proxy(targetDoc, {
      get(target, prop) {
        if (prop === 'cookie') return '';
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const helpers = Object.freeze({
      doc: safeDoc,
      queryDeep: sel => _queryAllInRoot(targetDoc, sel, 1)[0] ?? null,
      queryAllDeep: (sel, limit = 100) => _queryAllInRoot(targetDoc, sel, Math.max(1, Math.min(200, Number(limit) || 100))),
      text: el => String(el?.innerText ?? el?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    });
    const __run = (function(document, localStorage, sessionStorage, indexedDB, open) {
      'use strict';
      const userFn = ${wrappedUser};
      return userFn(helpers);
    });
    return await __run(safeDoc, undefined, undefined, undefined, () => { throw new Error('BATCH_EVAL_BLOCKED: window.open is forbidden.'); });
  })()`;
}

function buildUploadLocatorExpression({ selector: sel, target, frame }) {
  return `(() => {
    const _splitDeep = s => String(s || '').split(/\\s*>>>\\s*/).map(x => x.trim()).filter(Boolean);
    const _queryAll = (root, s) => {
      const parts = _splitDeep(s);
      if (!parts.length) return [];
      const out = [];
      const seen = new Set();
      const push = el => { if (el && !seen.has(el)) { seen.add(el); out.push(el); } };
      if (parts.length > 1) {
        let roots = [root];
        for (let i = 0; i < parts.length; i++) {
          const next = [];
          for (const r of roots) {
            let matches = [];
            try { matches = Array.from(r.querySelectorAll(parts[i])); } catch {}
            for (const el of matches) {
              if (i === parts.length - 1) push(el);
              else if (el.shadowRoot) next.push(el.shadowRoot);
            }
          }
          roots = next;
          if (!roots.length) break;
        }
        return out;
      }
      const walk = node => {
        if (!node) return;
        try { for (const el of node.querySelectorAll(parts[0])) push(el); } catch {}
        try { for (const el of node.querySelectorAll('*')) { if (el.shadowRoot) walk(el.shadowRoot); } } catch {}
      };
      walk(root);
      return out;
    };
    let doc = document;
    const fSel = ${JSON.stringify(String(frame || ''))};
    if (fSel) {
      const f = _queryAll(document, fSel)[0];
      if (!f || !f.contentDocument) return null;
      doc = f.contentDocument;
    }
    const selStr = ${JSON.stringify(String(sel || ''))};
    let el = selStr ? _queryAll(doc, selStr)[0] : null;
    if (!el && ${JSON.stringify(Boolean(target))}) {
      const t = ${JSON.stringify(target || null)};
      const norm = v => String(v || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const inputs = _queryAll(doc, 'input[type="file"]');
      el = inputs.find(inp => {
        const lbl = Array.from(inp.labels || []).map(l => l.textContent).join(' ');
        const hay = norm((inp.getAttribute('aria-label') || '') + ' ' + lbl + ' ' + (inp.getAttribute('name') || ''));
        const needle = norm(t?.name || t?.label || t?.text || '');
        return !needle || hay.includes(needle);
      }) || (inputs.length === 1 ? inputs[0] : null);
    }
    if (!el) return null;
    if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file') return el;
    const nested = _queryAll(el, 'input[type="file"]')[0];
    return nested || null;
  })()`;
}

/**
 * 在页面内执行单个确定性声明式步骤：支持 Shadow DOM（`>>>`）与同源 Iframe（`frame`）穿透、
 * CSS + 语义双定位退避、contenteditable 写入、check / press / hover / scroll / extract / wait / click / drag。
 */
function inspectOrSet({ step, origin, probe, allowCrossOrigin = false, allowedOrigins = null }) {
  const originAllowed = rawUrl => {
    let targetOrigin;
    try { targetOrigin = new URL(rawUrl, location.href).origin; }
    catch { return false; }
    if (!allowCrossOrigin) return targetOrigin === origin;
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return true;
    return allowedOrigins.includes('*') || allowedOrigins.includes(targetOrigin);
  };

  if (!originAllowed(location.href)) return { status: 'outside' };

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

  const resolveBySemantic = target => {
    const query = 'a[href],button,input:not([type="hidden"]),textarea,select,[contenteditable="true"],[contenteditable=""],[draggable="true"],[role],label,h1,h2,h3,h4,p,span,div,li,td,th,output';
    const qRes = queryAllDeep(targetDoc, query, { pierceAlways: true });
    const candidates = qRes.nodes;
    const exact = Boolean(target.exact);
    const wantedRole = target.role ? target.role.toLowerCase() : null;
    const matched = [];
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const role = inferRole(el);
      if (wantedRole && role !== wantedRole) continue;
      const ariaLabel = normalize(el.getAttribute('aria-label'));
      const label = readLabel(el);
      const placeholder = normalize(el.getAttribute('placeholder'));
      const title = normalize(el.getAttribute('title'));
      const text = normalize(el.innerText ?? el.textContent ?? '');
      const accessibleName = ariaLabel || label || placeholder || text || title;

      if (target.name && !textMatches(accessibleName, target.name, exact)) continue;
      if (target.text && !textMatches(text, target.text, exact)) continue;
      if (target.label && !textMatches(label || ariaLabel, target.label, exact)) continue;
      if (target.placeholder && !textMatches(placeholder, target.placeholder, exact)) continue;
      matched.push(el);
      if (matched.length > 8) break;
    }
    const filtered = matched.filter(el => !matched.some(other => other !== el && el.contains(other)));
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
    if (sel) {
      const qRes = queryAllDeep(targetDoc, sel);
      if (!qRes.ok) return { status: 'invalid' };
      const matches = qRes.nodes;
      if (matches.length === 1) {
        const el = matches[0];
        if (isVisible(el)) return { status: 'ok', el, matchedBy: 'selector' };
      } else if (matches.length > 1) {
        if (!tgt) return { status: 'ambiguous', matchCount: matches.length, candidates: summarizeCandidates(matches) };
      }
    }
    if (tgt) {
      return resolveBySemantic(tgt);
    }
    return { status: 'missing' };
  };

  const resolveSingleTarget = () => resolveLocatorPair(step.selector, step.target);

  // --- extract: 批量多元素结构化抽取（支持 Shadow DOM & Iframe，零 LLM） ---
  if (step.op === 'extract') {
    const qRes = queryAllDeep(targetDoc, step.selector);
    if (!qRes.ok) return { status: 'invalid' };
    const visible = qRes.nodes.filter(isVisible);
    if (!visible.length) return { status: 'missing' };
    const maxItems = step.all === false ? 1 : (step.limit ?? 30);
    const items = visible.slice(0, maxItems).map(el => {
      const text = normalize(el.innerText ?? el.textContent ?? '').slice(0, 1000);
      if (step.attr) {
        const rawAttr = step.attr === 'value' && 'value' in el
          ? String(el.value ?? '')
          : (el.getAttribute(step.attr) ?? '');
        return { text, attr: rawAttr.slice(0, 1000) };
      }
      const entry = { text };
      if (el instanceof targetWin.HTMLAnchorElement && el.href) entry.href = el.href;
      if ('value' in el && typeof el.value === 'string' && el.value && el.type !== 'password') {
        entry.value = el.value.slice(0, 500);
      }
      return entry;
    });
    return { status: 'ok', items, totalMatches: visible.length };
  }

  // --- wait: 条件等待（文本 / 元素 / 动画稳定） ---
  if (step.op === 'wait') {
    if (step.selector || step.target) {
      const resolved = resolveSingleTarget();
      if (resolved.status !== 'ok') return { status: resolved.status };
    }
    if (step.text) {
      const bodyText = targetDoc.body?.innerText || '';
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
    if (src.status !== 'ok') return { status: src.status };
    const dst = resolveLocatorPair(step.targetSelector, step.targetTarget);
    if (dst.status !== 'ok') return { status: dst.status };
    const srcEl = src.el;
    const dstEl = dst.el;
    if (srcEl.matches(':disabled,[readonly]') || srcEl.closest('[inert],[aria-disabled="true"]')) {
      return { status: 'blocked' };
    }
    if (probe) return { status: 'ok' };
    srcEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    dstEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const sBox = srcEl.getBoundingClientRect();
    const dBox = dstEl.getBoundingClientRect();
    const sx = sBox.left + sBox.width / 2;
    const sy = sBox.top + sBox.height / 2;
    const tx = dBox.left + dBox.width / 2;
    const ty = dBox.top + dBox.height / 2;
    const mx = (sx + tx) / 2;
    const my = (sy + ty) / 2;
    const PointerEv = targetWin.PointerEvent || PointerEvent;
    const MouseEv = targetWin.MouseEvent || MouseEvent;
    const DragEv = targetWin.DragEvent || DragEvent;
    const DataTransferCtor = targetWin.DataTransfer || DataTransfer;
    let dt = null;
    try { dt = new DataTransferCtor(); } catch {}

    srcEl.dispatchEvent(new PointerEv('pointerdown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, buttons: 1 }));
    srcEl.dispatchEvent(new MouseEv('mousedown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, buttons: 1 }));
    try {
      srcEl.dispatchEvent(new DragEv('dragstart', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, dataTransfer: dt }));
    } catch {}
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
    if (resolved.status !== 'ok') return { status: resolved.status };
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
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const box = el.getBoundingClientRect();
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
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    }
    if (step.deltaX || step.deltaY) {
      el.scrollBy({ left: step.deltaX ?? 0, top: step.deltaY ?? 0, behavior: 'instant' });
    }
    return { status: 'ok', ...fallbackMeta };
  }

  // 后续均为写操作，统一校验禁用态
  if (el.matches(':disabled,[readonly]') || el.closest('[inert],[aria-disabled="true"]')) {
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
    if (action && !originAllowed(action)) return { status: 'outside' };
    if (probe) return { status: 'ok', ...fallbackMeta };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const box = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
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
    el.click();
    return { status: 'ok', ...fallbackMeta };
  }

  // --- check ---
  if (step.op === 'check') {
    const desired = Boolean(step.checked);
    if (el instanceof targetWin.HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      if (probe) return { status: 'ok', ...fallbackMeta };
      if (el.checked !== desired) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.click();
      }
      return { status: 'ok', checked: Boolean(el.checked), ...fallbackMeta };
    }
    const role = inferRole(el);
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      if (probe) return { status: 'ok', ...fallbackMeta };
      const cur = el.getAttribute('aria-checked') === 'true';
      if (cur !== desired) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.click();
      }
      const next = el.getAttribute('aria-checked') === 'true';
      return { status: 'ok', checked: next, ...fallbackMeta };
    }
    return { status: 'blocked' };
  }

  // --- press（支持单键与组合修饰键，如 Control+k / Ctrl+z / Meta+Shift+p） ---
  if (step.op === 'press') {
    if (probe) return { status: 'ok', ...fallbackMeta };
    el.focus?.();
    const parts = String(step.key || '').split('+').map(p => p.trim()).filter(Boolean);
    let ctrlKey = false;
    let metaKey = false;
    let shiftKey = false;
    let altKey = false;
    let mainKey = step.key;
    if (parts.length > 1) {
      const nonModifiers = [];
      for (const part of parts) {
        const low = part.toLowerCase();
        if (low === 'control' || low === 'ctrl') ctrlKey = true;
        else if (low === 'meta' || low === 'cmd' || low === 'command') metaKey = true;
        else if (low === 'shift') shiftKey = true;
        else if (low === 'alt' || low === 'option') altKey = true;
        else nonModifiers.push(part);
      }
      mainKey = nonModifiers.length > 0 ? nonModifiers[nonModifiers.length - 1] : parts[parts.length - 1];
    }
    const keyCode = /^[a-zA-Z]$/.test(mainKey)
      ? `Key${mainKey.toUpperCase()}`
      : (/^[0-9]$/.test(mainKey) ? `Digit${mainKey}` : mainKey);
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
    el.focus?.();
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
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, step.value);
  el.dispatchEvent(new Ev('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Ev('change', { bubbles: true }));
  return { status: 'ok', ...fallbackMeta };
}

const stepErrors = {
  ambiguous: 'BATCH_TARGET_AMBIGUOUS: More than one element matches the target locator.',
  blocked: 'BATCH_TARGET_BLOCKED: The target is disabled, covered, or unsupported for this action.',
  invalid: 'BATCH_INVALID_SELECTOR: Provide a valid CSS selector.',
  outside: 'BATCH_ORIGIN_CHANGED: The page left the allowed origin.',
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

async function captureFailureContext(page, signal) {
  if (!page || typeof page.evaluate !== 'function') return undefined;
  if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return undefined;
  try {
    const snap = await withBatchDeadline(
      AbortSignal.timeout(350),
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
  return undefined;
}

export async function runBrowserBatch(
  page,
  steps,
  startUrl,
  signal,
  { onStep, allowCrossOrigin = false, allowedOrigins = null, session = null } = {},
) {
  const origin = new URL(startUrl).origin;
  const output = [];
  const driftDetected = [];
  let mutated = false;
  let dispatchUncertain = false;
  let index = 0;

  try {
    for (const step of steps) {
      // --- goto: 跨页/受控导航原语 ---
      if (step.op === 'goto') {
        if (!isOriginAllowed(step.url, origin, allowCrossOrigin, allowedOrigins)) {
          throw new Error(stepErrors.outside);
        }
        if (typeof page.goto !== 'function') {
          throw new Error('BATCH_GOTO_UNSUPPORTED: Current browser page adapter does not support goto.');
        }
        await withBatchDeadline(signal, () => page.goto(step.url, {
          waitUntil: step.waitUntil || 'domcontentloaded',
        }));
        const landedUrl = page.url();
        if (!isOriginAllowed(landedUrl, origin, allowCrossOrigin, allowedOrigins)) {
          throw new Error(stepErrors.outside);
        }
        const stepOut = { op: 'goto', url: landedUrl };
        output.push(stepOut);
        await onStep?.({ stepIndex: index + 1, step, ok: true, url: landedUrl });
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
        await onStep?.({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- tab: 多标签页 list / open / switch ---
      if (step.op === 'tab') {
        if (step.action === 'list') {
          if (!session?.listTabs) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
          const res = await withBatchDeadline(signal, () => session.listTabs());
          output.push({ op: 'tab', action: 'list', tabs: res?.tabs ?? [] });
          await onStep?.({ stepIndex: index + 1, step, ok: true });
          index += 1;
          continue;
        }
        if (step.action === 'open') {
          if (!session?.openTab) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
          if (!isOriginAllowed(step.url, origin, allowCrossOrigin, allowedOrigins)) {
            throw new Error(stepErrors.outside);
          }
          const created = await withBatchDeadline(signal, () => session.openTab(step.url));
          mutated = true;
          output.push({ op: 'tab', action: 'open', tabId: created?.tabId, url: created?.url || step.url });
          await onStep?.({ stepIndex: index + 1, step, ok: true, url: created?.url || step.url });
          index += 1;
          continue;
        }
        if (!session?.switchTab) throw new Error('BATCH_TAB_UNSUPPORTED: Tab control requires a paired Stagehand session.');
        const switched = await withBatchDeadline(signal, () => session.switchTab(step.tabId));
        const switchedUrl = switched?.url || page.url();
        if (switchedUrl && /^https?:\/\//i.test(switchedUrl) && !isOriginAllowed(switchedUrl, origin, allowCrossOrigin, allowedOrigins)) {
          throw new Error(stepErrors.outside);
        }
        mutated = true;
        output.push({ op: 'tab', action: 'switch', tabId: switched?.tabId ?? step.tabId, url: switchedUrl });
        await onStep?.({ stepIndex: index + 1, step, ok: true, url: switchedUrl });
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
        await withBatchDeadline(signal, () => page.sendCDP('DOM.setFileInputFiles', { files: step.files, objectId }));
        await page.sendCDP('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function() { this.dispatchEvent(new Event("input", { bubbles: true, composed: true })); this.dispatchEvent(new Event("change", { bubbles: true })); }',
        }).catch(() => {});
        output.push({ op: 'upload', fileCount: step.files.length });
        await onStep?.({ stepIndex: index + 1, step, ok: true });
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
            throw new Error(`BATCH_EVAL_FAILED: ${String(desc).slice(0, 300)}`);
          }
          rawVal = res?.result?.value;
        } else {
          rawVal = await withBatchDeadline(signal, () => page.evaluate(expr => (0, eval)(expr), expression));
        }
        const sanitized = sanitizeProbeOutput(rawVal, { maxBytes: 16_384 });
        const landedUrl = page.url();
        if (landedUrl && /^https?:\/\//i.test(landedUrl) && !isOriginAllowed(landedUrl, origin, allowCrossOrigin, allowedOrigins)) {
          throw new Error(stepErrors.outside);
        }
        output.push({
          op: 'eval_action',
          ...(sanitized.value !== undefined ? { result: sanitized.value } : {}),
          ...(sanitized.truncated ? { truncated: true } : {}),
        });
        await onStep?.({ stepIndex: index + 1, step, ok: true, url: landedUrl });
        index += 1;
        continue;
      }

      // --- pointer_click / pointer_drag / pointer_wheel: 坐标级 CDP 指针交互（Canvas/SVG/列宽/划词） ---
      if (isCoordinatePointerOp(step.op)) {
        if (step.op !== 'pointer_wheel') mutated = true;
        const receipt = await withBatchDeadline(signal, () => dispatchPointerAction(page, step, { signal }));
        output.push(receipt);
        await onStep?.({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      // --- wait(ms): 纯定时暂停（无需评估 DOM） ---
      if (step.op === 'wait' && step.ms && !step.selector && !step.target && !step.text && !step.settled) {
        await delay(step.ms, undefined, { signal });
        output.push({ op: 'wait' });
        await onStep?.({ stepIndex: index + 1, step, ok: true });
        index += 1;
        continue;
      }

      const beforeUrl = page.url();
      const stepSignal = step.op === 'wait' && step.timeoutMs
        ? AbortSignal.any([signal, AbortSignal.timeout(step.timeoutMs)])
        : signal;
      let probe = false;
      const isReadOnlyStep = READ_ONLY_OPS.has(step.op);
      const hasDeepOrFrame = Boolean(step.frame || (typeof step.selector === 'string' && step.selector.includes('>>>')));
      const useLegacyClick = step.op === 'click' && Boolean(step.selector) && !step.target && !allowCrossOrigin && !hasDeepOrFrame;
      // 尚未触发任何动作/导航的首步（含无等待条件的首步 read/extract/check）若持续找不到目标，快速止损返回明确错误，
      // 避免无谓死等满 5s 才报误导性的 BATCH_TIMEOUT_OR_CANCELLED（带 text/contains 异步等待断言的 read 与 wait 保持原等待语义）。
      const expectsAsyncRead = step.op === 'read' && Boolean(step.text || step.contains);
      const fastMissingMs = (index === 0 && !mutated && step.op !== 'wait' && !expectsAsyncRead) ? 1_200 : 0;
      let firstMissingAt = 0;

      while (true) {
        stepSignal.throwIfAborted();
        const canDispatch = !isReadOnlyStep && !probe;
        let result;
        try {
          result = await withBatchDeadline(stepSignal, async () => useLegacyClick
            ? { status: await page.evaluate(browserTargetIdentity, { selector: step.selector, origin, op: probe ? 'check' : 'click' }) }
            : await page.evaluate(inspectOrSet, {
                step,
                origin,
                probe,
                ...(allowCrossOrigin ? { allowCrossOrigin: true } : {}),
                ...(Array.isArray(allowedOrigins) ? { allowedOrigins } : {}),
              }));
        } catch {
          if (canDispatch) mutated = dispatchUncertain = true;
          throw new Error('BATCH_PAGE_CONTEXT: Browser command ended without a confirmed result.');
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
            while (page.url() === beforeUrl) await delay(20, undefined, { signal });
            if (!isOriginAllowed(page.url(), origin, allowCrossOrigin, allowedOrigins)) {
              throw new Error(stepErrors.outside);
            }
            dispatchUncertain = false;
          }
          const stepOut = {
            op: step.op,
            ...(step.op === 'read' && { text: result.text }),
            ...(step.op === 'extract' && { items: result.items, totalMatches: result.totalMatches }),
            ...(step.op === 'check' && typeof result.checked === 'boolean' ? { checked: result.checked } : {}),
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
          await onStep?.({
            stepIndex: index + 1,
            step,
            ok: true,
            ...(step.op === 'read' ? { text: result.text } : {}),
            ...(step.op === 'extract' ? { itemsCount: result.items?.length ?? 0 } : {}),
            ...(result.matchedBy ? { matchedBy: result.matchedBy } : {}),
            ...(result.resolvedSelector ? { resolvedSelector: result.resolvedSelector } : {}),
          });
          index += 1;
          break;
        }
        if (result.status !== 'missing') {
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
              throw new Error(`BATCH_TARGET_AMBIGUOUS: ${matchCount ?? candidates.length} elements match the target locator. Candidates: ${candidates.join('; ')}. Narrow the selector or add target.`);
            }
          }
          throw new Error(stepErrors[result.status] ?? 'BATCH_STEP_FAILED: Browser step failed.');
        }
        if (fastMissingMs > 0) {
          if (!firstMissingAt) firstMissingAt = performance.now();
          else if (performance.now() - firstMissingAt >= fastMissingMs) {
            throw new Error('BATCH_TARGET_MISSING: No visible element matches the target locator on the current page. Use run({ actions }) with snapshot [id]s instead.');
          }
        }
        probe = !isReadOnlyStep;
        await delay(20, undefined, { signal: stepSignal });
      }
    }

    const url = page.url();
    if (!isOriginAllowed(url, origin, allowCrossOrigin, allowedOrigins)) throw new Error(stepErrors.outside);
    return {
      steps: output,
      url,
      ...(driftDetected.length > 0 ? { driftDetected } : {}),
    };
  } catch (error) {
    const detail = signal.aborted ? 'BATCH_TIMEOUT_OR_CANCELLED: Batch stopped before verification.' : error.message;
    const failureContext = !dispatchUncertain ? await captureFailureContext(page, signal) : undefined;
    if (index < steps.length) {
      await onStep?.({
        stepIndex: index + 1,
        step: steps[index],
        ok: false,
        error: detail,
      }).catch?.(() => {});
    }
    throw Object.assign(new Error(detail), {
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
