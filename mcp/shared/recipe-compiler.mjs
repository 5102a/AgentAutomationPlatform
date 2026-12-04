/**
 * 确定性配方（Recipe）占位符提取、Trace → Recipe 编译器与回放断言引擎。
 * 纯 node:* 零外部依赖，供 mcp/shared/state-kernel.mjs、mcp/hub.mjs 与 src/cli/commands/recipe.ts 共用。
 */

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|refresh_token|id_token|api_?key|key|secret|password|passwd|pwd|auth|authorization|code|sig|signature|session|sid|cookie|jwt|ticket|credential)$/i;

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
    const rawDesktopSteps = [];
    const seenApps = new Set();
    let typeCount = 0;
    let setValCount = 0;
    let rawCoordSteps = 0;

    for (const ev of list) {
      if (ev?.event !== 'action' && ev?.event !== 'batch_step' && ev?.event !== 'atomic_action') continue;
      if (ev.ok === false) continue;
      const action = ev.action;
      if (!action || ['wait_for_visual'].includes(action)) continue;
      if (action === 'type_text') typeCount += 1;
      if (action === 'ax_set_value') setValCount += 1;
      rawDesktopSteps.push(ev);
    }

    let typeSeq = 0;
    let setValSeq = 0;
    for (const ev of rawDesktopSteps) {
      const action = ev.action;
      const step = { action };
      if (ev.elementId) {
        step.elementId = ev.elementId;
      } else if (typeof ev.x === 'number' && typeof ev.y === 'number') {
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
      }
      if (typeof ev.endX === 'number' && typeof ev.endY === 'number') {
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
          }
        }
      }
      if (Array.isArray(ev.keys)) step.keys = ev.keys;
      if (ev.key) step.key = ev.key;
      if (typeof ev.durationMs === 'number' && (action === 'key_hold' || action === 'wait')) step.durationMs = ev.durationMs;
      if (ev.useScanCode === true) step.useScanCode = true;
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
      steps.push(step);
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
    return { domain: 'desktop', steps, assertions, requiredParams, paramsSchema, warnings };
  }

  // Browser domain
  let startUrl = '';
  let lastUrl = '';
  const usedParamCounts = new Map();
  let lastReadStepIndex = -1;
  let lastReadText = '';

  const recordUrl = raw => {
    const clean = sanitizeReplayUrl(raw);
    if (!clean) return;
    if (!startUrl) startUrl = clean;
    lastUrl = clean;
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
            // 导航后的跨页记录供最终 URL 断言使用；若前一步是 click 则自动补 waitForNavigation
            const prev = steps[steps.length - 1];
            if (prev && prev.op === 'click') prev.waitForNavigation = true;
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
      if (!spec || !spec.op) continue;
      if (spec.op === 'goto' && typeof spec.url === 'string') {
        const clean = sanitizeReplayUrl(spec.url);
        if (clean && steps.length === 0) {
          startUrl = clean;
          lastUrl = clean;
          steps.push({ op: 'goto', url: clean });
        }
        continue;
      }
      if (!['click', 'fill', 'select', 'read'].includes(spec.op) || typeof spec.selector !== 'string') continue;
      const step = { op: spec.op, selector: spec.selector };
      if (spec.op === 'click' && spec.waitForNavigation) step.waitForNavigation = true;
      if (spec.op === 'fill' || spec.op === 'select') {
        const existingTemplate = typeof spec.value === 'string' && PLACEHOLDER_RE.test(spec.value) ? spec.value : null;
        if (existingTemplate) {
          step.value = existingTemplate;
        } else {
          const base = inferBrowserFieldParamName(spec.selector, ev.fieldHint || spec.fieldHint, spec.op === 'select' ? 'option' : 'input');
          const paramName = allocateUniqueParam(base, usedParamCounts);
          step.value = `{{${paramName}}}`;
          paramDescriptions[paramName] = `${spec.op} value for ${spec.selector}`;
        }
      }
      if (spec.op === 'read') {
        if (typeof spec.text === 'string' && spec.text.trim()) {
          step.text = spec.text.trim();
        }
        lastReadStepIndex = steps.length;
        if (typeof ev.readText === 'string' && ev.readText.trim()) {
          lastReadText = ev.readText.trim().slice(0, 120);
        }
      }
      steps.push(step);
      continue;
    }

    if (ev.event === 'replayable_step' && ev.ok !== false) {
      if (ev.op === 'goto' && typeof ev.url === 'string') {
        const clean = sanitizeReplayUrl(ev.url);
        if (clean) {
          if (steps.length === 0) {
            startUrl = clean;
            steps.push({ op: 'goto', url: clean });
          }
          lastUrl = clean;
        }
        continue;
      }
      if (!['click', 'fill', 'select', 'read'].includes(ev.op) || typeof ev.selector !== 'string' || !ev.selector.trim()) {
        continue;
      }
      if (startUrl && steps.length === 0) {
        steps.push({ op: 'goto', url: startUrl });
      }
      const step = { op: ev.op, selector: ev.selector.trim() };
      if (ev.op === 'click' && ev.waitForNavigation) step.waitForNavigation = true;
      if (ev.op === 'fill' || ev.op === 'select') {
        const base = inferBrowserFieldParamName(ev.selector, ev.fieldHint, ev.op === 'select' ? 'option' : 'input');
        const paramName = allocateUniqueParam(base, usedParamCounts);
        step.value = `{{${paramName}}}`;
        paramDescriptions[paramName] = `${ev.op} value for ${ev.fieldHint || ev.selector}`;
      }
      if (ev.op === 'read') {
        lastReadStepIndex = steps.length;
        if (typeof ev.readText === 'string' && ev.readText.trim()) {
          lastReadText = ev.readText.trim().slice(0, 120);
        }
      }
      steps.push(step);
    }
  }

  // 如果只有 startUrl（一个 goto）没有后续交互步骤，不能构成可执行 browser_batch
  const nonGotoSteps = steps.filter(s => s.op !== 'goto');
  if (nonGotoSteps.length === 0) {
    warnings.push('No replayable click/fill/select/read steps with unique CSS selectors were found in this browser trace.');
    return { domain: 'browser', ...(startUrl ? { startUrl } : {}), steps: [], assertions: [], requiredParams: [], paramsSchema: {}, warnings };
  }
  if (startUrl && steps[0]?.op !== 'goto') {
    steps.unshift({ op: 'goto', url: startUrl });
    if (lastReadStepIndex >= 0) lastReadStepIndex += 1;
  }

  // 补齐最小断言
  if (lastUrl) {
    try {
      const u = new URL(lastUrl);
      assertions.push({ type: 'url_prefix', value: `${u.origin}${u.pathname}` });
    } catch {}
  }
  assertions.push({ type: 'min_steps', count: nonGotoSteps.length });
  if (lastReadStepIndex >= 0) {
    const batchIdx = steps[0]?.op === 'goto' ? lastReadStepIndex - 1 : lastReadStepIndex;
    if (batchIdx >= 0) {
      assertions.push(lastReadText
        ? { type: 'step_text_non_empty', stepIndex: batchIdx }
        : { type: 'step_text_non_empty', stepIndex: batchIdx });
    }
  }

  const { requiredParams, paramsSchema } = extractRecipePlaceholders(steps, {
    properties: Object.fromEntries(
      Object.entries(paramDescriptions).map(([k, desc]) => [k, { type: 'string', description: desc }]),
    ),
  });
  return {
    domain: 'browser',
    ...(startUrl ? { startUrl } : {}),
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
