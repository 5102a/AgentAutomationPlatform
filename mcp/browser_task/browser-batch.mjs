import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { extractInteractiveMapInPage } from './browser-interactive-map.mjs';
import { browserTargetIdentity } from './stagehand/facade/target-identity.js';

const selector = z.string().trim().min(1).max(300);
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
  waitForNavigation: z.boolean().optional(),
}).refine(requireLocator, locatorRefineMsg);

const fillStep = z.strictObject({
  op: z.literal('fill'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  value: z.string().max(4000),
}).refine(requireLocator, locatorRefineMsg);

const selectStep = z.strictObject({
  op: z.literal('select'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  value: z.string().max(300),
}).refine(requireLocator, locatorRefineMsg);

const readStep = z.strictObject({
  op: z.literal('read'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  text: z.string().max(1000).optional(),
  contains: z.string().min(1).max(1000).optional(),
}).refine(requireLocator, locatorRefineMsg);

const checkStep = z.strictObject({
  op: z.literal('check'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  checked: z.boolean(),
}).refine(requireLocator, locatorRefineMsg);

const pressStep = z.strictObject({
  op: z.literal('press'),
  key: z.string().trim().min(1).max(40),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  waitForNavigation: z.boolean().optional(),
});

const hoverStep = z.strictObject({
  op: z.literal('hover'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
}).refine(requireLocator, locatorRefineMsg);

const scrollStep = z.strictObject({
  op: z.literal('scroll'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
  deltaX: z.number().min(-10_000).max(10_000).optional(),
  deltaY: z.number().min(-10_000).max(10_000).optional(),
  intoView: z.boolean().optional(),
});

const extractStep = z.strictObject({
  op: z.literal('extract'),
  selector,
  attr: z.string().trim().min(1).max(80).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  all: z.boolean().optional(),
});

const waitStep = z.strictObject({
  op: z.literal('wait'),
  selector: selector.optional(),
  target: semanticTargetSchema.optional(),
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
])).min(1).max(20);

export const browserBatchTimeout = timeoutMs.optional().describe('Total timeout in milliseconds, including navigation (default 15000).');

const READ_ONLY_OPS = new Set(['read', 'extract', 'wait', 'scroll', 'hover', 'goto']);

/**
 * 判断一批 browser_batch 步骤是否包含可能产生页面写副作用的步骤。
 */
export function isMutatingBrowserBatchSteps(steps) {
  return Array.isArray(steps) && steps.some(step => step && !READ_ONLY_OPS.has(step.op));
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

/**
 * 在页面内执行单个确定性声明式步骤：支持 CSS + 语义双定位退避、contenteditable 写入、
 * check / press / hover / scroll / extract / wait / click。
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

  const normalize = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const isVisible = el => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    return el.getClientRects().length > 0;
  };
  const escapeAttr = val => String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const cssEscape = val => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    ? CSS.escape(val)
    : String(val).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`);

  const buildQuickSelector = el => {
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-qa', 'id', 'name', 'aria-label', 'placeholder']) {
      const val = attr === 'id' ? el.id : el.getAttribute(attr);
      if (!val || val.length > 100) continue;
      const candidate = attr === 'id' ? `#${cssEscape(val)}` : `${tag}[${attr}="${escapeAttr(val)}"]`;
      try {
        if (document.querySelectorAll(candidate).length === 1) return candidate;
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
      const parts = labelledBy.split(/\s+/).map(id => normalize(document.getElementById(id)?.textContent)).filter(Boolean);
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

  const resolveBySemantic = target => {
    const query = 'a[href],button,input:not([type="hidden"]),textarea,select,[contenteditable="true"],[contenteditable=""],[role],label,h1,h2,h3,h4,p,span,div,li,td,th,output';
    const candidates = Array.from(document.querySelectorAll(query));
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
    // 如果存在父子同时命中，优先保留最具体的叶子元素
    const filtered = matched.filter(el => !matched.some(other => other !== el && el.contains(other)));
    if (!filtered.length) return { status: 'missing' };
    if (filtered.length > 1) return { status: 'ambiguous' };
    return {
      status: 'ok',
      el: filtered[0],
      matchedBy: 'semantic',
      resolvedSelector: buildQuickSelector(filtered[0]),
    };
  };

  const resolveSingleTarget = () => {
    if (step.selector) {
      let matches;
      try { matches = document.querySelectorAll(step.selector); }
      catch { return { status: 'invalid' }; }
      if (matches.length === 1) {
        const el = matches[0];
        if (isVisible(el)) return { status: 'ok', el, matchedBy: 'selector' };
      } else if (matches.length > 1) {
        if (!step.target) return { status: 'ambiguous' };
      }
    }
    if (step.target) {
      return resolveBySemantic(step.target);
    }
    return { status: 'missing' };
  };

  // --- extract: 批量多元素结构化抽取（零 LLM） ---
  if (step.op === 'extract') {
    let nodes;
    try { nodes = Array.from(document.querySelectorAll(step.selector)); }
    catch { return { status: 'invalid' }; }
    const visible = nodes.filter(isVisible);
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
      if (el instanceof HTMLAnchorElement && el.href) entry.href = el.href;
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
      const bodyText = document.body?.innerText || '';
      if (!bodyText.includes(step.text)) return { status: 'missing' };
    }
    if (step.settled && typeof document.getAnimations === 'function') {
      const busy = document.getAnimations().some(anim => {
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
      window.scrollBy({ left: step.deltaX ?? 0, top: step.deltaY ?? 600, behavior: 'instant' });
    }
    return { status: 'ok' };
  }

  // --- press: 无目标时发给当前聚焦元素 ---
  let resolved;
  if (step.op === 'press' && !step.selector && !step.target) {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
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
    // 按浏览器规范沿祖先链派发不冒泡的 pointerenter / mouseenter（覆盖父容器监听的 HoverCard/Tooltip）
    const chain = [];
    for (let cur = el; cur && cur.nodeType === 1 && cur !== document.documentElement; cur = cur.parentElement) {
      chain.unshift(cur);
    }
    for (const ancestor of chain) {
      ancestor.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false }));
      ancestor.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
    }
    el.dispatchEvent(new PointerEvent('pointerover', opts));
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new PointerEvent('pointermove', opts));
    el.dispatchEvent(new MouseEvent('mousemove', opts));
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

  // --- click（语义定位或跨源放行场景） ---
  if (step.op === 'click') {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return { status: 'blocked' };
    if (el.matches('input[type="file"]')) return { status: 'blocked' };
    const link = el.closest('a[href]');
    const submit = el.closest('button[type="submit"],button:not([type]),input[type="submit"],input[type="image"]');
    const form = submit?.form;
    const targetAttr = link?.target || (form && (submit.getAttribute('formtarget') ?? form.target))
      || ((link || form) && document.querySelector('base[target]')?.target);
    const action = link?.href || (form && (submit.hasAttribute('formaction') ? submit.formAction : form.action));
    if ((targetAttr && targetAttr.toLowerCase() !== '_self') || link?.hasAttribute('download')) return { status: 'blocked' };
    if (action && !originAllowed(action)) return { status: 'outside' };
    if (probe) return { status: 'ok', ...fallbackMeta };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.click();
    return { status: 'ok', ...fallbackMeta };
  }

  // --- check ---
  if (step.op === 'check') {
    const desired = Boolean(step.checked);
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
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
    const downNotCancelled = el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    if (mainKey === 'Enter' && !ctrlKey && !metaKey && !altKey && downNotCancelled) {
      if (el instanceof HTMLButtonElement || (el instanceof HTMLInputElement && /^(submit|button)$/i.test(el.type))) {
        el.click();
      } else if (el.form && typeof el.form.requestSubmit === 'function') {
        el.form.requestSubmit();
      }
    }
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    return { status: 'ok', ...fallbackMeta };
  }

  // --- fill（含现代 contenteditable 与扩展 input 类型） ---
  if (step.op === 'fill' && el.isContentEditable) {
    if (probe) return { status: 'ok', ...fallbackMeta };
    el.focus?.();
    el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: step.value, inputType: 'insertReplacementText' }));
    el.textContent = step.value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: step.value, inputType: 'insertReplacementText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { status: 'ok', ...fallbackMeta };
  }

  let prototype;
  if (step.op === 'select' && el instanceof HTMLSelectElement && !el.multiple) {
    const option = [...el.options].find(
      o => !o.disabled && !o.closest('optgroup[disabled]')
        && (o.value === step.value || normalize(o.textContent) === step.value),
    );
    if (!option) return { status: 'missing' };
    prototype = HTMLSelectElement.prototype;
    if (probe) return { status: 'ok', ...fallbackMeta };
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, option.value);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { status: 'ok', ...fallbackMeta };
  } else if (step.op === 'fill' && el instanceof HTMLTextAreaElement) {
    prototype = HTMLTextAreaElement.prototype;
  } else if (step.op === 'fill' && el instanceof HTMLInputElement && /^(text|search|email|tel|url|password|number|date|datetime-local|time|month|week)$/.test(el.type)) {
    prototype = HTMLInputElement.prototype;
  } else {
    return { status: 'blocked' };
  }
  if (probe) return { status: 'ok', ...fallbackMeta };
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, step.value);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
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
  // 调用方主动取消时立即退出；但定位超时（TimeoutError）恰恰是最需要断点现场的页面漂移场景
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
  { onStep, allowCrossOrigin = false, allowedOrigins = null } = {},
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
      const useLegacyClick = step.op === 'click' && Boolean(step.selector) && !step.target && !allowCrossOrigin;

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
        if (result.status !== 'missing') throw new Error(stepErrors[result.status] ?? 'BATCH_STEP_FAILED: Browser step failed.');
        // A pending readiness check cannot send a write when the deadline passes.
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
