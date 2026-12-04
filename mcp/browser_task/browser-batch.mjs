import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { browserTargetIdentity } from './stagehand/facade/target-identity.js';

const selector = z.string().trim().min(1).max(300);
const timeoutMs = z.number().int().min(100).max(20_000);
export const browserBatchSteps = z.array(z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('click'), selector, waitForNavigation: z.boolean().optional() }),
  z.strictObject({ op: z.literal('fill'), selector, value: z.string().max(4000) }),
  z.strictObject({ op: z.literal('select'), selector, value: z.string().max(300) }),
  z.strictObject({ op: z.literal('read'), selector, text: z.string().max(1000).optional() }),
])).min(1).max(20);

export const browserBatchTimeout = timeoutMs.optional().describe('Total timeout in milliseconds, including navigation (default 15000).');

function inspectOrSet({ step, origin, probe }) {
  if (location.origin !== origin) return { status: 'outside' };
  let matches;
  try { matches = document.querySelectorAll(step.selector); }
  catch { return { status: 'invalid' }; }
  if (!matches.length) return { status: 'missing' };
  if (matches.length !== 1) return { status: 'ambiguous' };
  const el = matches[0];
  const style = getComputedStyle(el);
  if (style.visibility !== 'visible' || el.getClientRects().length === 0) return { status: 'missing' };

  if (step.op === 'read') {
    const text = (el.innerText ?? el.textContent ?? '').trim();
    if (step.text !== undefined && text !== step.text) return { status: 'missing' };
    return { status: 'ok', text: text.slice(0, 2000) };
  }
  if (el.matches(':disabled,[readonly]') || el.closest('[inert],[aria-disabled="true"]')) return { status: 'blocked' };
  let prototype;
  if (step.op === 'select' && el instanceof HTMLSelectElement && !el.multiple) {
    const option = [...el.options].find(o => o.value === step.value && !o.disabled && !o.closest('optgroup[disabled]'));
    if (!option) return { status: 'missing' };
    prototype = HTMLSelectElement.prototype;
  } else if (step.op === 'fill' && el instanceof HTMLTextAreaElement) {
    prototype = HTMLTextAreaElement.prototype;
  } else if (step.op === 'fill' && el instanceof HTMLInputElement && /^(text|search|email|tel|url|password)$/.test(el.type)) {
    prototype = HTMLInputElement.prototype;
  } else {
    return { status: 'blocked' };
  }
  if (probe) return { status: 'ok' };
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, step.value);
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { status: 'ok' };
}

const stepErrors = {
  ambiguous: 'BATCH_TARGET_AMBIGUOUS: More than one element matches the CSS selector.',
  blocked: 'BATCH_TARGET_BLOCKED: The target is disabled, covered, or unsupported for this action.',
  invalid: 'BATCH_INVALID_SELECTOR: Provide a valid CSS selector.',
  outside: 'BATCH_ORIGIN_CHANGED: The page left the start URL origin.',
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

export async function runBrowserBatch(page, steps, startUrl, signal, { onStep } = {}) {
  const origin = new URL(startUrl).origin;
  const output = [];
  let mutated = false;
  let dispatchUncertain = false;
  let index = 0;
  try {
    for (const step of steps) {
      const beforeUrl = page.url();
      let probe = false;
      while (true) {
        signal.throwIfAborted();
        const canDispatch = step.op !== 'read' && !probe;
        let result;
        try {
          result = await withBatchDeadline(signal, async () => step.op === 'click'
            ? { status: await page.evaluate(browserTargetIdentity, { selector: step.selector, origin, op: probe ? 'check' : 'click' }) }
            : await page.evaluate(inspectOrSet, { step, origin, probe }));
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
          if (step.waitForNavigation) {
            dispatchUncertain = true;
            while (page.url() === beforeUrl) await delay(20, undefined, { signal });
            if (new URL(page.url()).origin !== origin) throw new Error(stepErrors.outside);
            dispatchUncertain = false;
          }
          const stepOut = { op: step.op, ...(step.op === 'read' && { text: result.text }) };
          output.push(stepOut);
          await onStep?.({ stepIndex: index + 1, step, ok: true, ...(step.op === 'read' ? { text: result.text } : {}) });
          index += 1;
          break;
        }
        if (result.status !== 'missing') throw new Error(stepErrors[result.status] ?? 'BATCH_STEP_FAILED: Browser step failed.');
        // A pending readiness check cannot send a write when the deadline passes.
        probe = step.op !== 'read';
        await delay(20, undefined, { signal });
      }
    }
    const url = page.url();
    if (new URL(url).origin !== origin) throw new Error(stepErrors.outside);
    return { steps: output, url };
  } catch (error) {
    const detail = signal.aborted ? 'BATCH_TIMEOUT_OR_CANCELLED: Batch stopped before verification.' : error.message;
    if (index < steps.length) {
      await onStep?.({ stepIndex: index + 1, step: steps[index], ok: false, error: detail }).catch?.(() => {});
    }
    throw Object.assign(new Error(detail), {
      dispatchUncertain,
      batch: {
        completedSteps: index,
        ...(index < steps.length && { failedStep: index + 1 }),
        effect: mutated ? 'unknown' : 'not_dispatched',
      },
    });
  }
}
