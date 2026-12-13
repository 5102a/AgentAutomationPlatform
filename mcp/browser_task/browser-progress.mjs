import { createHash } from 'node:crypto';

// Host-only experiment. Never derive external evidence from the page, task or tool arguments.
export function prepareProgress(state) {
  if (typeof state !== 'string' || !state.trim() || state.trim().length > 1200) {
    throw new TypeError('Expected a short approved progress summary');
  }
  const questions = [
    { id: 'advanced', proposition: 'Compared to earlier observations, a concrete step toward the stated goal was completed or more work was verified, even if the whole task is unfinished.' },
    { id: 'noise', proposition: 'The evidence shows no goal-related change across observations. Repeated pending states or cosmetic changes alone count as unchanged.' },
    { id: 'blocked', proposition: 'There is an explicit external blocker such as required approval, a contradiction, or no comparable observations. Unchanged or pending status alone is not a blocker.' },
  ];
  const digest = createHash('sha256').update(JSON.stringify([state.trim(), questions])).digest('hex');
  return { items: [{ id: 'p_' + digest.slice(0, 30), state: state.trim(), questions }], parallelism: 3 };
}

export function readProgress(reply, state) {
  let expected;
  try {
    expected = prepareProgress(state).items[0].id;
  } catch {
    return 'review';
  }
  const batch = reply?.structuredContent ?? reply;
  if (reply?.isError || batch?.needs_review !== false || batch.calls !== 1
      || !Array.isArray(batch.items) || batch.items.length !== 1) return 'review';
  const item = batch.items[0];
  if (item?.id !== expected || item.status !== 'ok' || item.advice !== 'assist'
      || item.needs_review !== false || !Array.isArray(item.receipts) || item.receipts.length !== 1
      || !Array.isArray(item.results) || item.results.length !== 3) return 'review';
  const receipt = item.receipts[0];
  if (receipt?.status !== 'ok' || receipt.wave !== 1 || (receipt.http_status !== undefined && receipt.http_status !== 200)
      || !Number.isFinite(receipt.cost_usd) || receipt.cost_usd < 0
      || receipt.cost_usd !== batch.cost_usd || batch.known_cost_usd !== batch.cost_usd
      || !Number.isInteger(receipt.elapsed_ms) || receipt.elapsed_ms < 0
      || !Number.isInteger(batch.elapsed_ms) || batch.elapsed_ms < 0) return 'review';
  const model = item.results[0]?.model;
  if (typeof model !== 'string' || !model.trim()) return 'review';
  const answers = new Map();
  for (const result of item.results) {
    if (result?.status !== 'ok' || result.model !== model
        || !['advanced', 'noise', 'blocked'].includes(result.id) || answers.has(result.id)
        || result.needs_review !== false || result.wave !== 1
        || !Number.isFinite(result.confidence) || result.confidence < 0.8 || result.confidence > 1
        || !Number.isFinite(result.p_yes) || result.p_yes < 0 || result.p_yes > 1
        || result.p_yes === 0.5 || result.answer !== (result.p_yes > 0.5)) return 'review';
    answers.set(result.id, result.answer);
  }
  if (answers.get('blocked') !== false) return 'review';
  if (answers.get('advanced') === true && answers.get('noise') === false) return 'progress';
  if (answers.get('advanced') === false && answers.get('noise') === true) return 'stalled';
  return 'review';
}

// Supplying an observer without an explicit shadow mode must never enable live hints.
export function progressMode(check) {
  if (!check || typeof check !== 'object') return null;
  if (check.mode === 'shadow' && typeof check.onShadow === 'function') return 'shadow';
  return check.mode === undefined && !('onShadow' in check) ? 'active' : null;
}

// Only the host knows the goal and may release a separately prepared, per-turn summary.
// The counter-question and local state check require no retries or additional observations.
export async function checkProgress(check, { turn, deadlineAt, signal, previous, current, window, warnThresholdMs = 25_000 }) {
  const timeoutMs = 5_000;
  const permitted = () => progressMode(check) === (window ? 'shadow' : 'active') && !window?.closed
    && (!Number.isFinite(deadlineAt) || deadlineAt - Date.now() > warnThresholdMs + timeoutMs);
  if (!permitted() || signal?.aborted) return 'review';
  const timeout = AbortSignal.timeout(timeoutMs);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let cancel;
  try {
    const cancelled = new Promise(resolve => {
      cancel = () => resolve(null);
      bounded.addEventListener('abort', cancel, { once: true });
    });
    if (typeof check.decisionBatch !== 'function') return 'review';
    const evidence = await Promise.race([check.evidence({ turn, signal: bounded }), cancelled]);
    if (bounded.aborted || evidence?.turn !== turn || evidence.approvedForExport !== true
        || !['synthetic', 'redacted'].includes(evidence.source)) return 'review';
    const { state, before, after } = evidence;
    const args = prepareProgress(state);
    const unique = (text, part) => text.includes(part) && text.indexOf(part) === text.lastIndexOf(part);
    if (![before, after].every(part => typeof part === 'string' && part.trim() && unique(state, part))
        || state.indexOf(before) + before.length > state.indexOf(after)
        || !unique(previous, before) || previous.includes(after)
        || !unique(current, after) || current.includes(before)) return 'review';
    // A late shadow summary cannot start a request after the task has returned.
    if (!permitted() || bounded.aborted) return 'review';
    const reply = await Promise.race([check.decisionBatch(args, { signal: bounded }), cancelled]);
    return bounded.aborted ? 'review' : readProgress(reply, state);
  } catch {
    return 'review';
  } finally {
    bounded.removeEventListener('abort', cancel);
    signal?.throwIfAborted();
  }
}

export function progressHint(baseline, verdict) {
  if (verdict === 'progress' && baseline === 'exact_repeat') return null;
  if (verdict === 'stalled' && !baseline) return 'observation_noise';
  return baseline;
}

// Keep the comparison off the execution path. Report only guard names and fixed labels.
// The host owns accounting and any outstanding request, including cancellation.
export async function shadowProgress(check, context, { eligible, baseline, canAdd }) {
  let verdict = 'review';
  if (eligible && !context.window.closed) {
    try {
      verdict = await checkProgress(check, context);
    } catch {
      // Parent cancellation after dispatch is a non-decision, never a retry.
    }
  }
  const candidate = baseline || canAdd ? progressHint(baseline, verdict) : null;
  await check.onShadow({
    turn: context.turn, baseline, candidate,
    change: candidate === baseline ? 'keep' : candidate ? 'add' : 'remove',
    verdict,
    risk: !eligible ? 'guarded' : verdict === 'review' ? 'review' : 'none',
  });
}
