/**
 * 确定性配方（Recipe）占位符提取、Trace → Recipe 编译器与回放断言引擎。
 * 纯 node:* 零外部依赖，供 mcp/shared/state-kernel.mjs、mcp/hub.mjs 与 src/cli/commands/recipe.ts 共用。
 */

import { createHash } from 'node:crypto';

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const HAS_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/;
const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_?token|refresh_?token|id_?token|auth_?token|csrf_?token|xsrf_?token|api_?key|key|secret|client_?secret|password|passwd|pwd|auth|authorization|code|sig|signature|session|session_?id|sid|cookie|jwt|ticket|credential)$/i;
const DYNAMIC_CLASS_OR_ID_RE = /(?:^|[\s>+~.#_-])(?:(?:css|sc)-[a-z0-9]{4,}(?=$|[\s>+~.#:\[])|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}(?=$|[\s>+~.#:\[])|[a-z]+[:_-]\d{4,}(?=$|[\s>+~.#:\[]))/i;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_OR_HEX_ID_RE = /^(?:\d{2,}|[0-9a-f]{12,})$/i;

/**
 * 将 URL 路径中的动态 ID（纯数字 / UUID / 长十六进制串）泛化为 :id 模板，
 * 供同构 Recipe 骨架归并，避免同一页面族按不同单号重复产出变体。
 */
export function normalizeRouteTemplate(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const segments = parsed.pathname.split('/').map(seg => {
      if (!seg) return '';
      let decoded = seg;
      try { decoded = decodeURIComponent(seg); } catch {}
      if (HAS_PLACEHOLDER_RE.test(decoded)) return ':param';
      if (UUID_SEGMENT_RE.test(seg) || NUMERIC_OR_HEX_ID_RE.test(seg)) return ':id';
      return seg;
    });
    const normalizedPath = segments.join('/').replace(/\/+$/, '') || '/';
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return '';
  }
}

/**
 * 推导 Recipe 的归属域/站点 origin（Browser 取首个 URL 的 origin，Desktop 取主目标应用名）。
 */
export function inferRecipeOrigin(domain, steps, explicitOrigin = '') {
  const cleanExplicit = String(explicitOrigin || '').trim();
  if (cleanExplicit) {
    if (domain === 'browser' && /^https?:\/\//i.test(cleanExplicit)) {
      try { return new URL(cleanExplicit).origin; } catch {}
    }
    return cleanExplicit.slice(0, 160);
  }
  const list = Array.isArray(steps) ? steps : [];
  if (domain === 'browser') {
    for (const s of list) {
      if (s && typeof s.url === 'string') {
        try {
          const u = new URL(s.url.replace(PLACEHOLDER_RE, 'placeholder'));
          if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
        } catch {}
      }
    }
    return '';
  }
  const apps = new Set();
  for (const s of list) {
    if (s && typeof s.appName === 'string' && s.appName.trim()) apps.add(s.appName.trim());
  }
  return apps.size > 0 ? [...apps][0].slice(0, 120) : '';
}

/**
 * 计算去参数化的同构骨架指纹（domain + origin + 泛化路由 + 步骤核心动作骨架），
 * 用于防变体爆炸的相似配方合并与去重提示。
 */
export function computeRecipeSkeleton(domain, steps, { origin: explicitOrigin } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const origin = inferRecipeOrigin(domain, list, explicitOrigin);
  const skeletonSteps = list.map(step => {
    if (!step || typeof step !== 'object') return null;
    if (domain === 'browser') {
      const op = String(step.op || '');
      if (op === 'goto') {
        return { op, route: normalizeRouteTemplate(String(step.url || '').replace(PLACEHOLDER_RE, '00')) || ':url' };
      }
      return {
        op,
        ...(step.frame ? { frame: String(step.frame) } : {}),
        ...(step.selector ? { selector: String(step.selector) } : {}),
        ...(step.target?.role ? { role: String(step.target.role) } : {}),
        ...(step.target?.name ? { name: String(step.target.name) } : {}),
        ...(step.targetSelector ? { targetSelector: String(step.targetSelector) } : {}),
        ...(step.action ? { action: String(step.action) } : {}),
        ...(step.key ? { key: String(step.key) } : {}),
        ...(op === 'eval_action' && typeof step.code === 'string'
          ? { codeHash: createHash('sha256').update(step.code.replace(/\s+/g, ' ').trim(), 'utf8').digest('hex').slice(0, 12) }
          : {}),
      };
    }
    return {
      action: String(step.action || ''),
      ...(step.appName ? { appName: String(step.appName) } : {}),
      ...(step.elementId ? { elementId: String(step.elementId) } : {}),
      ...(Array.isArray(step.keys) ? { keys: step.keys } : {}),
      ...(step.key ? { key: String(step.key) } : {}),
    };
  }).filter(Boolean);

  const canonical = JSON.stringify({ domain, origin, steps: skeletonSteps });
  const skeletonHash = `sk_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
  return { origin, skeletonHash };
}

/**
 * 评估 Recipe 编译与入库质量（0-100 分），兼顾稳定性、粒度合理性与断言完备性。
 */
export function assessRecipeQuality({ domain = 'browser', steps = [], assertions = [], warnings = [] } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const asserts = Array.isArray(assertions) ? assertions : [];
  const issues = [...(Array.isArray(warnings) ? warnings : [])];
  let score = 100;

  if (list.length === 0) {
    return { score: 0, promotionEligible: false, issues: ['Recipe contains no executable steps.'] };
  }
  const effectiveSteps = domain === 'browser' ? list.filter(s => s?.op !== 'goto') : list;
  if (effectiveSteps.length === 0) {
    return { score: 15, promotionEligible: false, issues: ['Recipe only navigates without interactive or extraction steps.'] };
  }
  if (effectiveSteps.length > 15) {
    score -= 15;
    issues.push(`Recipe has ${effectiveSteps.length} steps (>15); prefer splitting into single-site atomic sub-workflows for better reusability.`);
  }
  if (asserts.length === 0) {
    score -= 20;
    issues.push('Missing post-execution assertions; add url_prefix/step_text_non_empty/all_steps_ok to prevent silent drift.');
  }

  let fragileSteps = 0;
  const seenOrigins = new Set();
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    if (domain === 'browser') {
      if (s.op === 'goto' && typeof s.url === 'string') {
        try { seenOrigins.add(new URL(s.url.replace(PLACEHOLDER_RE, 'placeholder')).origin); } catch {}
      }
      if (typeof s.selector === 'string' && DYNAMIC_CLASS_OR_ID_RE.test(s.selector) && !s.target) {
        fragileSteps += 1;
      }
    } else {
      if (!s.elementId && typeof s.x === 'number' && typeof s.y === 'number' && s.coordinateSpace !== 'normalized') {
        fragileSteps += 1;
      }
    }
  }
  if (fragileSteps > 0) {
    score -= Math.min(35, fragileSteps * 15);
    issues.push(`${fragileSteps} step(s) rely on fragile dynamic selectors or unnormalized coordinates without semantic fallback.`);
  }
  if (domain === 'browser' && seenOrigins.size > 2) {
    score -= 15;
    issues.push(`Recipe spans ${seenOrigins.size} origins; consider keeping recipes scoped to one site/app for composability.`);
  }
  score = Math.max(0, Math.min(100, score));
  const promotionEligible = score >= 60 && effectiveSteps.length >= 1 && effectiveSteps.length <= 20;
  return { score, promotionEligible, issues };
}

/**
 * 将 URL 脱敏为可回放的安全地址：保留 origin + pathname，仅移除明显敏感的 query 参数。
 */
export function sanitizeReplayUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const kept = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!SENSITIVE_QUERY_KEY_RE.test(k)) kept.append(k, v);
    }
    const qs = kept.toString();
    return `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return '';
  }
}

/**
 * 扫描配方步骤中的所有 {{param}} 占位符，生成去重有序的 requiredParams 与合并后的 paramsSchema。
 */
export function extractRecipePlaceholders(steps, existingSchema = {}) {
  const seen = new Set();
  const ordered = [];
  const walk = node => {
    if (typeof node === 'string') {
      for (const match of node.matchAll(PLACEHOLDER_RE)) {
        const key = match[1];
        if (!seen.has(key)) {
          seen.add(key);
          ordered.push(key);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const val of Object.values(node)) walk(val);
    }
  };
  walk(steps);

  const existingProps = (existingSchema && typeof existingSchema === 'object' && existingSchema.properties && typeof existingSchema.properties === 'object')
    ? existingSchema.properties
    : {};
  const properties = { ...existingProps };
  for (const key of ordered) {
    if (!properties[key]) {
      properties[key] = { type: 'string' };
    }
  }
  const paramsSchema = ordered.length > 0 || Object.keys(properties).length > 0
    ? {
        type: 'object',
        ...(ordered.length > 0 ? { required: ordered } : {}),
        properties,
      }
    : {};
  return { requiredParams: ordered, paramsSchema };
}

function toSafeParamName(raw, fallback) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (!cleaned || /^\d/.test(cleaned)) return fallback;
  return cleaned;
}

function inferBrowserFieldParamName(selector, fieldHint, fallbackPrefix) {
  if (fieldHint) return toSafeParamName(fieldHint, fallbackPrefix);
  const sel = String(selector || '');
  const attrMatch = /\[(?:name|data-testid|data-test|aria-label|placeholder)=["']([^"']+)["']\]/i.exec(sel);
  if (attrMatch) return toSafeParamName(attrMatch[1], fallbackPrefix);
  const idMatch = /#([a-zA-Z][a-zA-Z0-9_-]{1,31})/.exec(sel);
  if (idMatch) return toSafeParamName(idMatch[1], fallbackPrefix);
  return fallbackPrefix;
}

function allocateUniqueParam(base, usedCounts) {
  const count = (usedCounts.get(base) ?? 0) + 1;
  usedCounts.set(base, count);
  return count === 1 ? base : `${base}_${count}`;
}

function normalizeCoordsToWindow(x, y, bounds) {
  if (
    !bounds
    || typeof bounds.width !== 'number'
    || typeof bounds.height !== 'number'
    || bounds.width <= 0
    || bounds.height <= 0
  ) {
    return null;
  }
  const relX = ((x - (bounds.x ?? 0)) / bounds.width) * 1000;
  const relY = ((y - (bounds.y ?? 0)) / bounds.height) * 1000;
  if (relX < 0 || relX > 1000 || relY < 0 || relY > 1000) return null;
  return {
    x: Math.round(relX * 10) / 10,
    y: Math.round(relY * 10) / 10,
    coordinateSpace: 'normalized',
  };
}

/**
 * 从脱敏 Trace 事件流提炼完整可回放配方产物（steps + startUrl + paramsSchema + assertions + warnings）。
 */
export function compileRecipeArtifactFromTraceEvents(events, { domain = 'desktop' } = {}) {
  const list = Array.isArray(events) ? events : [];
  const steps = [];
  const assertions = [];
  const warnings = [];
  const paramDescriptions = {};

  if (domain === 'desktop') {
    const DESKTOP_BATCH_ACTIONS = new Set([
      'click', 'double_click', 'right_click', 'move', 'drag', 'scroll',
      'type_text', 'hotkey', 'key_hold', 'ax_press', 'ax_set_value',
      'focus_app', 'open_app', 'clipboard_read', 'clipboard_write',
      'move_window', 'resize_window', 'wait', 'wait_for_settle',
    ]);
    const DESKTOP_AX_ACTIONS = new Set(['ax_press', 'ax_set_value']);
    const DESKTOP_COORD_REQUIRED_ACTIONS = new Set(['click', 'double_click', 'right_click', 'move', 'drag']);
    const rawDesktopSteps = [];
    const seenApps = new Set();
    const skippedUnsupportedActions = new Set();
    let typeCount = 0;
    let setValCount = 0;
    let clipboardWriteCount = 0;
    let rawCoordSteps = 0;

    for (const ev of list) {
      if (ev?.event !== 'action' && ev?.event !== 'batch_step' && ev?.event !== 'atomic_action') continue;
      if (ev.ok === false) continue;
      const rawAction = ev.action;
      if (!rawAction || rawAction === 'wait_for_visual') continue;
      if (rawAction === 'key_press' && typeof ev.key === 'string' && ev.key.trim()) {
        rawDesktopSteps.push({ ...ev, action: 'hotkey', keys: [ev.key.trim()], key: undefined });
        continue;
      }
      if (!DESKTOP_BATCH_ACTIONS.has(rawAction)) {
        skippedUnsupportedActions.add(String(rawAction));
        continue;
      }
      if (rawAction === 'type_text') typeCount += 1;
      if (rawAction === 'ax_set_value') setValCount += 1;
      if (rawAction === 'clipboard_write') clipboardWriteCount += 1;
      rawDesktopSteps.push(ev);
    }

    let typeSeq = 0;
    let setValSeq = 0;
    let clipboardWriteSeq = 0;
    for (const ev of rawDesktopSteps) {
      const action = ev.action;
      const step = { action };
      const isAxAction = DESKTOP_AX_ACTIONS.has(action);
      const hasStartCoords = !isAxAction && typeof ev.x === 'number' && typeof ev.y === 'number';
      const hasEndCoords = !isAxAction && typeof ev.endX === 'number' && typeof ev.endY === 'number';
      if (isAxAction && ev.elementId) {
        step.elementId = ev.elementId;
      }
      if (DESKTOP_COORD_REQUIRED_ACTIONS.has(action) && (!hasStartCoords || (action === 'drag' && !hasEndCoords))) {
        warnings.push(`Skipped desktop ${action} step missing replayable screen/window coordinates.`);
        continue;
      }
      if (hasStartCoords && hasEndCoords) {
        if (ev.coordinateSpace === 'normalized') {
          step.x = ev.x;
          step.y = ev.y;
          step.endX = ev.endX;
          step.endY = ev.endY;
          step.coordinateSpace = 'normalized';
        } else {
          const normalizedStart = normalizeCoordsToWindow(ev.x, ev.y, ev.windowBounds);
          const normalizedEnd = normalizeCoordsToWindow(ev.endX, ev.endY, ev.windowBounds);
          if (normalizedStart && normalizedEnd) {
            step.x = normalizedStart.x;
            step.y = normalizedStart.y;
            step.endX = normalizedEnd.x;
            step.endY = normalizedEnd.y;
            step.coordinateSpace = 'normalized';
          } else {
            step.x = ev.x;
            step.y = ev.y;
            step.endX = ev.endX;
            step.endY = ev.endY;
            rawCoordSteps += 1;
          }
        }
      } else if (hasStartCoords) {
        if (ev.coordinateSpace === 'normalized') {
          step.x = ev.x;
          step.y = ev.y;
          step.coordinateSpace = 'normalized';
        } else {
          const normalized = normalizeCoordsToWindow(ev.x, ev.y, ev.windowBounds);
          if (normalized) {
            step.x = normalized.x;
            step.y = normalized.y;
            step.coordinateSpace = 'normalized';
          } else {
            step.x = ev.x;
            step.y = ev.y;
            rawCoordSteps += 1;
          }
        }
      } else if (hasEndCoords) {
        if (ev.coordinateSpace === 'normalized') {
          step.endX = ev.endX;
          step.endY = ev.endY;
          step.coordinateSpace = 'normalized';
        } else {
          const normalizedEnd = normalizeCoordsToWindow(ev.endX, ev.endY, ev.windowBounds);
          if (normalizedEnd) {
            step.endX = normalizedEnd.x;
            step.endY = normalizedEnd.y;
            step.coordinateSpace = 'normalized';
          } else {
            step.endX = ev.endX;
            step.endY = ev.endY;
            rawCoordSteps += 1;
          }
        }
      }
      if (action === 'resize_window') {
        if (typeof ev.width === 'number' && Number.isFinite(ev.width) && ev.width > 0) step.width = Math.round(ev.width);
        if (typeof ev.height === 'number' && Number.isFinite(ev.height) && ev.height > 0) step.height = Math.round(ev.height);
      }
      if (Array.isArray(ev.keys) && action === 'hotkey') step.keys = ev.keys;
      if (ev.key && action === 'key_hold') step.key = ev.key;
      if (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) && (action === 'key_hold' || action === 'wait' || action === 'wait_for_settle')) {
        step.durationMs = Math.max(50, Math.min(15_000, Math.round(ev.durationMs)));
      }
      if (ev.useScanCode === true && (action === 'key_hold' || action === 'hotkey')) step.useScanCode = true;
      if (typeof ev.deltaY === 'number' && action === 'scroll') step.deltaY = ev.deltaY;
      if (ev.appName) {
        step.appName = ev.appName;
        seenApps.add(ev.appName);
      }
      if (action === 'type_text') {
        typeSeq += 1;
        const paramName = typeCount <= 1 ? 'text' : `text_${typeSeq}`;
        step.text = `{{${paramName}}}`;
        paramDescriptions[paramName] = ev.fieldHint ? `Input text for ${ev.fieldHint}` : `Desktop text input #${typeSeq}`;
      }
      if (action === 'ax_set_value') {
        setValSeq += 1;
        const paramName = setValCount <= 1 ? 'value' : `value_${setValSeq}`;
        step.text = `{{${paramName}}}`;
        paramDescriptions[paramName] = ev.elementId ? `Value for control ${ev.elementId}` : `Desktop control value #${setValSeq}`;
      }
      if (action === 'clipboard_write') {
        clipboardWriteSeq += 1;
        const paramName = clipboardWriteCount <= 1 ? 'clipboard_text' : `clipboard_text_${clipboardWriteSeq}`;
        step.text = `{{${paramName}}}`;
        paramDescriptions[paramName] = `Clipboard text #${clipboardWriteSeq}`;
      }
      steps.push(step);
    }

    if (skippedUnsupportedActions.size > 0) {
      warnings.push(`Skipped desktop action(s) not supported by deterministic desktop_batch replay: ${[...skippedUnsupportedActions].join(', ')}.`);
    }
    if (rawCoordSteps > 0) {
      warnings.push(`${rawCoordSteps} step(s) rely on raw screen coordinates without elementId or window bounds; replay may be sensitive to resolution changes.`);
    }
    if (steps.length > 0) {
      assertions.push({ type: 'all_steps_ok' });
      assertions.push({ type: 'min_steps', count: steps.length });
      if (seenApps.size === 1) {
        assertions.push({ type: 'target_app', appName: [...seenApps][0] });
      }
    }
    const { requiredParams, paramsSchema } = extractRecipePlaceholders(steps, {
      properties: Object.fromEntries(
        Object.entries(paramDescriptions).map(([k, desc]) => [k, { type: 'string', description: desc }]),
      ),
    });
    const { origin, skeletonHash } = computeRecipeSkeleton('desktop', steps);
    const quality = assessRecipeQuality({ domain: 'desktop', steps, assertions, warnings });
    return { domain: 'desktop', ...(origin ? { origin } : {}), skeletonHash, quality, steps, assertions, requiredParams, paramsSchema, warnings };
  }

  // Browser domain
  let startUrl = '';
  let lastUrl = '';
  const usedParamCounts = new Map();
  let lastReadStepIndex = -1;
  let lastExtractStepIndex = -1;
  const BROWSER_REPLAYABLE_OPS = new Set([
    'click', 'fill', 'select', 'read', 'check', 'press', 'hover', 'scroll', 'extract', 'wait', 'drag', 'upload', 'dialog', 'tab', 'eval_action',
    'pointer_click', 'pointer_drag', 'pointer_wheel',
  ]);
  const POINTER_NO_LOCATOR_OPS = new Set([
    'press', 'scroll', 'wait', 'dialog', 'tab', 'eval_action', 'pointer_click', 'pointer_drag', 'pointer_wheel',
  ]);

  const sanitizeSemanticTarget = raw => {
    if (!raw || typeof raw !== 'object') return undefined;
    const cleaned = {};
    for (const key of ['role', 'name', 'text', 'label', 'placeholder']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) {
        cleaned[key] = raw[key].trim().slice(0, 160);
      }
    }
    if (raw.exact === true) cleaned.exact = true;
    return Object.keys(cleaned).length > 0 ? cleaned : undefined;
  };

  const recordUrl = raw => {
    const clean = sanitizeReplayUrl(raw);
    if (!clean) return;
    if (!startUrl) startUrl = clean;
    lastUrl = clean;
  };

  const appendBrowserStep = (spec, ev) => {
    if (!spec || !spec.op) return;
    if (spec.op === 'goto' && typeof spec.url === 'string') {
      const clean = sanitizeReplayUrl(spec.url);
      if (!clean) return;
      if (!startUrl && steps.length === 0) {
        startUrl = clean;
        steps.push({ op: 'goto', url: clean });
      } else if (clean !== lastUrl) {
        steps.push({ op: 'goto', url: clean });
      }
      lastUrl = clean;
      return;
    }
    if (!BROWSER_REPLAYABLE_OPS.has(spec.op)) return;
    const preferredSelector = typeof ev.resolvedSelector === 'string' && ev.resolvedSelector.trim()
      ? ev.resolvedSelector.trim()
      : (typeof spec.selector === 'string' && spec.selector.trim() ? spec.selector.trim() : undefined);
    const target = sanitizeSemanticTarget(spec.target || ev.target);
    const locatorRequired = !POINTER_NO_LOCATOR_OPS.has(spec.op);
    if (locatorRequired && !preferredSelector && !target) return;
    if (spec.op === 'extract' && !preferredSelector) return;

    const step = { op: spec.op };
    if (typeof spec.frame === 'string' && spec.frame.trim()) step.frame = spec.frame.trim();
    if (preferredSelector) step.selector = preferredSelector;
    if (target) step.target = target;
    if (spec.op === 'pointer_click') {
      if (typeof spec.x !== 'number' || !Number.isFinite(spec.x) || typeof spec.y !== 'number' || !Number.isFinite(spec.y)) return;
      step.x = spec.x;
      step.y = spec.y;
      if (spec.button === 'left' || spec.button === 'right' || spec.button === 'middle') step.button = spec.button;
      if (Number.isInteger(spec.clickCount) && spec.clickCount >= 1 && spec.clickCount <= 3) step.clickCount = spec.clickCount;
    }
    if (spec.op === 'pointer_drag') {
      if (
        typeof spec.fromX !== 'number' || !Number.isFinite(spec.fromX)
        || typeof spec.fromY !== 'number' || !Number.isFinite(spec.fromY)
        || typeof spec.toX !== 'number' || !Number.isFinite(spec.toX)
        || typeof spec.toY !== 'number' || !Number.isFinite(spec.toY)
      ) return;
      step.fromX = spec.fromX;
      step.fromY = spec.fromY;
      step.toX = spec.toX;
      step.toY = spec.toY;
      if (Number.isInteger(spec.steps) && spec.steps >= 2 && spec.steps <= 40) step.steps = spec.steps;
      if (spec.button === 'left' || spec.button === 'right') step.button = spec.button;
    }
    if (spec.op === 'pointer_wheel') {
      if (typeof spec.x !== 'number' || !Number.isFinite(spec.x) || typeof spec.y !== 'number' || !Number.isFinite(spec.y)) return;
      step.x = spec.x;
      step.y = spec.y;
      if (typeof spec.deltaX === 'number' && Number.isFinite(spec.deltaX)) step.deltaX = spec.deltaX;
      if (typeof spec.deltaY === 'number' && Number.isFinite(spec.deltaY)) step.deltaY = spec.deltaY;
    }
    if (spec.op === 'drag') {
      if (typeof spec.targetSelector === 'string' && spec.targetSelector.trim()) step.targetSelector = spec.targetSelector.trim();
      const targetTarget = sanitizeSemanticTarget(spec.targetTarget);
      if (targetTarget) step.targetTarget = targetTarget;
      if (!step.targetSelector && !step.targetTarget) return;
    }
    if (spec.op === 'eval_action') {
      if (typeof spec.code !== 'string' || !spec.code.trim()) return;
      step.code = spec.code;
    }
    if (startUrl && steps.length === 0) {
      steps.push({ op: 'goto', url: startUrl });
    }
    if (spec.op === 'upload') {
      const paramName = allocateUniqueParam('upload_file', usedParamCounts);
      step.files = [`{{${paramName}}}`];
      paramDescriptions[paramName] = `Absolute file path to upload via ${preferredSelector || 'file input'}`;
    }
    if (spec.op === 'dialog') {
      step.action = spec.action === 'dismiss' ? 'dismiss' : 'accept';
      if (typeof spec.promptText === 'string' && spec.promptText.length > 0) {
        const paramName = allocateUniqueParam('dialog_text', usedParamCounts);
        step.promptText = `{{${paramName}}}`;
        paramDescriptions[paramName] = 'Prompt text for native dialog';
      }
    }
    if (spec.op === 'tab') {
      step.action = spec.action || 'list';
      if (typeof spec.url === 'string') {
        const cleanTabUrl = sanitizeReplayUrl(spec.url);
        if (cleanTabUrl) step.url = cleanTabUrl;
      }
      if (Number.isInteger(spec.tabId)) step.tabId = spec.tabId;
    }
    if ((spec.op === 'click' || spec.op === 'press') && spec.waitForNavigation) {
      step.waitForNavigation = true;
    }
    if (spec.op === 'fill' || spec.op === 'select') {
      const existingTemplate = typeof spec.value === 'string' && HAS_PLACEHOLDER_RE.test(spec.value) ? spec.value : null;
      if (existingTemplate) {
        step.value = existingTemplate;
      } else {
        const hint = ev.fieldHint || spec.fieldHint || target?.name || target?.label || target?.placeholder;
        const base = inferBrowserFieldParamName(preferredSelector || '', hint, spec.op === 'select' ? 'option' : 'input');
        const paramName = allocateUniqueParam(base, usedParamCounts);
        step.value = `{{${paramName}}}`;
        paramDescriptions[paramName] = `${spec.op} value for ${hint || preferredSelector || 'field'}`;
      }
    }
    if (spec.op === 'check' && typeof spec.checked === 'boolean') {
      step.checked = spec.checked;
    }
    if (spec.op === 'press' && typeof spec.key === 'string' && spec.key.trim()) {
      step.key = spec.key.trim();
    }
    if (spec.op === 'scroll') {
      if (typeof spec.deltaX === 'number') step.deltaX = spec.deltaX;
      if (typeof spec.deltaY === 'number') step.deltaY = spec.deltaY;
      if (typeof spec.intoView === 'boolean') step.intoView = spec.intoView;
    }
    if (spec.op === 'wait') {
      if (typeof spec.text === 'string' && spec.text.trim()) step.text = spec.text.trim();
      if (spec.settled === true) step.settled = true;
      if (typeof spec.ms === 'number') step.ms = spec.ms;
    }
    if (spec.op === 'extract') {
      if (typeof spec.attr === 'string' && spec.attr.trim()) step.attr = spec.attr.trim();
      if (typeof spec.limit === 'number') step.limit = spec.limit;
      if (typeof spec.all === 'boolean') step.all = spec.all;
      lastExtractStepIndex = steps.length;
    }
    if (spec.op === 'read') {
      if (typeof spec.text === 'string' && spec.text.trim()) step.text = spec.text.trim();
      if (typeof spec.contains === 'string' && spec.contains.trim()) step.contains = spec.contains.trim();
      lastReadStepIndex = steps.length;
    }
    steps.push(step);
  };

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.event === 'page_navigated' && typeof ev.url === 'string') {
      const clean = sanitizeReplayUrl(ev.url);
      if (clean) {
        if (!startUrl && steps.length === 0) {
          startUrl = clean;
          steps.push({ op: 'goto', url: clean });
        } else if (clean !== lastUrl) {
          if (steps.length === 0) {
            startUrl = clean;
            steps.push({ op: 'goto', url: clean });
          } else {
            const prev = steps[steps.length - 1];
            if (prev && (prev.op === 'click' || prev.op === 'press')) prev.waitForNavigation = true;
          }
        }
        lastUrl = clean;
      }
      continue;
    }

    if ((ev.event === 'task_started' || ev.event === 'browser_ready') && typeof ev.replayUrl === 'string') {
      recordUrl(ev.replayUrl);
      continue;
    }

    if (ev.event === 'batch_step' && ev.ok !== false) {
      const spec = ev.stepSpec && typeof ev.stepSpec === 'object' ? ev.stepSpec : null;
      appendBrowserStep(spec, ev);
      continue;
    }

    if (ev.event === 'replayable_step' && ev.ok !== false) {
      appendBrowserStep(ev, ev);
    }
  }

  // 如果只有 startUrl（一个 goto）没有后续交互步骤，不能构成可执行 browser_batch
  const nonGotoSteps = steps.filter(s => s.op !== 'goto');
  if (nonGotoSteps.length === 0) {
    warnings.push('No replayable click/fill/select/read/extract steps with locators were found in this browser trace.');
    return { domain: 'browser', ...(startUrl ? { startUrl } : {}), steps: [], assertions: [], requiredParams: [], paramsSchema: {}, warnings };
  }
  if (startUrl && steps[0]?.op !== 'goto') {
    steps.unshift({ op: 'goto', url: startUrl });
    if (lastReadStepIndex >= 0) lastReadStepIndex += 1;
    if (lastExtractStepIndex >= 0) lastExtractStepIndex += 1;
  }

  // 补齐最小断言：url_prefix 截取到路由模板首个动态参数段之前的公共安全前缀，stepIndex/min_steps 直接对齐编译输出的 steps
  if (lastUrl) {
    const route = normalizeRouteTemplate(lastUrl);
    if (route) {
      try {
        const u = new URL(route);
        const safeSegs = [];
        for (const seg of u.pathname.split('/')) {
          if (seg === ':id' || seg === ':param') break;
          safeSegs.push(seg);
        }
        const prefixPath = safeSegs.join('/').replace(/\/+$/, '');
        assertions.push({ type: 'url_prefix', value: prefixPath ? `${u.origin}${prefixPath}` : u.origin });
      } catch {}
    }
  }
  assertions.push({ type: 'min_steps', count: steps.length });
  if (lastReadStepIndex >= 0) {
    assertions.push({ type: 'step_text_non_empty', stepIndex: lastReadStepIndex });
  }
  if (lastExtractStepIndex >= 0) {
    assertions.push({ type: 'step_items_non_empty', stepIndex: lastExtractStepIndex });
  }

  const { requiredParams, paramsSchema } = extractRecipePlaceholders(steps, {
    properties: Object.fromEntries(
      Object.entries(paramDescriptions).map(([k, desc]) => [k, { type: 'string', description: desc }]),
    ),
  });
  const { origin, skeletonHash } = computeRecipeSkeleton('browser', steps, { origin: startUrl });
  const quality = assessRecipeQuality({ domain: 'browser', steps, assertions, warnings });
  return {
    domain: 'browser',
    ...(startUrl ? { startUrl } : {}),
    ...(origin ? { origin } : {}),
    skeletonHash,
    quality,
    steps,
    assertions,
    requiredParams,
    paramsSchema,
    warnings,
  };
}

/**
 * 确定性配方回放后置断言校验引擎（零模型、纯函数）。
 */
export function evaluateRecipeAssertions(assertions, context = {}) {
  const list = Array.isArray(assertions) ? assertions : [];
  if (list.length === 0) return { ok: true, passedCount: 0, failed: [] };

  const failed = [];
  let passedCount = 0;

  for (const assertion of list) {
    if (!assertion || typeof assertion !== 'object') continue;
    const type = assertion.type;
    if (type === 'url_prefix') {
      const actual = String(context.url || '');
      const expected = String(assertion.value || '');
      if (expected && actual.startsWith(expected)) passedCount += 1;
      else failed.push({ assertion, actual, reason: `Expected URL to start with "${expected}", got "${actual}"` });
      continue;
    }
    if (type === 'url_includes') {
      const actual = String(context.url || '');
      const expected = String(assertion.value || '');
      if (expected && actual.includes(expected)) passedCount += 1;
      else failed.push({ assertion, actual, reason: `Expected URL to include "${expected}", got "${actual}"` });
      continue;
    }
    if (type === 'min_steps') {
      const actual = Number(context.completedSteps ?? context.steps?.length ?? context.receipts?.length ?? 0);
      const expected = Number(assertion.count ?? 1);
      if (actual >= expected) passedCount += 1;
      else failed.push({ assertion, actual, reason: `Expected at least ${expected} completed steps, got ${actual}` });
      continue;
    }
    if (type === 'step_text_non_empty' || type === 'step_text_includes' || type === 'step_text_equals') {
      const idx = Number.isInteger(assertion.stepIndex) ? assertion.stepIndex : 0;
      const stepRes = Array.isArray(context.steps) ? context.steps[idx] : undefined;
      const actual = String(stepRes?.text ?? '');
      if (type === 'step_text_non_empty') {
        if (actual.trim().length > 0) passedCount += 1;
        else failed.push({ assertion, actual, reason: `Expected non-empty text at step[${idx}]` });
      } else if (type === 'step_text_includes') {
        const expected = String(assertion.value ?? '');
        if (actual.includes(expected)) passedCount += 1;
        else failed.push({ assertion, actual, reason: `Expected step[${idx}] text to include "${expected}"` });
      } else {
        const expected = String(assertion.value ?? '');
        if (actual === expected) passedCount += 1;
        else failed.push({ assertion, actual, reason: `Expected step[${idx}] text to equal "${expected}"` });
      }
      continue;
    }
    if (type === 'step_items_non_empty') {
      const idx = Number.isInteger(assertion.stepIndex) ? assertion.stepIndex : 0;
      const stepRes = Array.isArray(context.steps) ? context.steps[idx] : undefined;
      const items = Array.isArray(stepRes?.items) ? stepRes.items : [];
      if (items.length > 0) passedCount += 1;
      else failed.push({ assertion, actual: items.length, reason: `Expected non-empty extracted items at step[${idx}]` });
      continue;
    }
    if (type === 'all_steps_ok') {
      const receipts = Array.isArray(context.receipts) ? context.receipts : [];
      const bad = receipts.find(r => r && r.ok === false);
      if (!bad) passedCount += 1;
      else failed.push({ assertion, actual: bad, reason: `Desktop step ${bad.step} failed (${bad.code || bad.error || 'unknown'})` });
      continue;
    }
    if (type === 'target_app') {
      const expected = String(assertion.appName || '').toLowerCase();
      const actual = String(context.targetApp || '').toLowerCase();
      // 仅当调用方传入了 targetApp 或 receipts 携带 appName 时检查不一致
      if (!expected || !actual || actual.includes(expected) || expected.includes(actual)) {
        passedCount += 1;
      } else {
        failed.push({ assertion, actual: context.targetApp, reason: `Expected targetApp matching "${assertion.appName}", got "${context.targetApp}"` });
      }
      continue;
    }
    if (type === 'receipt_text_includes') {
      const receipts = Array.isArray(context.receipts) ? context.receipts : [];
      const expected = String(assertion.value ?? '');
      const matched = receipts.some(r => typeof r?.text === 'string' && r.text.includes(expected));
      if (matched) passedCount += 1;
      else failed.push({ assertion, actual: receipts.map(r => r?.text).filter(Boolean), reason: `No desktop receipt text included "${expected}"` });
      continue;
    }
  }

  return { ok: failed.length === 0, passedCount, failed };
}
