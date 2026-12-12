// Default command only replays synthetic receipts. Online runs require an injected MCP client.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { classifyFailureReason } from '../mcp/shared/trace-engine.mjs';
import { diagnoseFailure, failureQuestion, prepareFailure, readDecision } from '../mcp/shared/trace-suggestion.mjs';

const fixture = async name => JSON.parse(await readFile(new URL('../tests/fixtures/' + name + '.json', import.meta.url), 'utf8'));
const samples = await fixture('trace-diagnosis');
const digest = args => createHash('sha256').update(JSON.stringify(args)).digest('hex');

function baseline({ status, errorCode, observation }) {
  const category = classifyFailureReason(errorCode ? errorCode + ': ' + observation : observation);
  return { outcome: status === 'failed' && !errorCode && category === 'execution_error' ? 'review' : 'skip' };
}

function summarize(rows, method) {
  const eligible = rows.filter(row => row.expected !== 'skip');
  const covered = eligible.filter(row => ['occlusion', 'mismatch'].includes(row[method]));
  const correct = covered.filter(row => row[method] === row.expected).length;
  const ms = rows[0].ms && rows.reduce((sum, row) => sum + row.ms[method], 0);
  assert.ok(ms === undefined || Number.isFinite(ms));
  return {
    eligible: eligible.length, covered: covered.length, correct, wrong: covered.length - correct,
    missed: eligible.filter(row => row.expected !== 'review').length - correct,
    review: eligible.length - covered.length,
    ...(ms !== undefined && { ms: +ms.toFixed(3) }),
  };
}

const methods = ['baseline', 'rules', 'assisted'];
const outcomes = ['skip', 'review', 'occlusion', 'mismatch'];

function unique(rows) {
  assert.ok(Array.isArray(rows) && rows.length);
  const byId = new Map();
  for (const row of rows) {
    assert.ok(typeof row.id === 'string' && row.id.trim() && !byId.has(row.id), 'Invalid or duplicate ID');
    byId.set(row.id, row);
  }
  return byId;
}

function checkCases(cases) {
  unique(cases);
  for (const { expected, sample } of cases) {
    assert.ok(outcomes.includes(expected));
    assert.equal(prepareFailure(sample).outcome === 'skip', expected === 'skip');
  }
}

function asReply({ index, confidence, needs_review, probabilities, cost_usd, elapsed_ms }) {
  const { options } = failureQuestion;
  assert.ok(Number.isInteger(index) && index >= 0 && index < options.length);
  assert.ok(probabilities === undefined || (Array.isArray(probabilities) && probabilities.length === options.length));
  return { structuredContent: {
    choice: options[index], confidence, needs_review, cost_usd, elapsed_ms,
    probabilities: probabilities && Object.fromEntries(options.map((o, i) => [o, probabilities[i]])),
  } };
}

function paidDecision(reply) {
  const call = readDecision(reply);
  assert.ok(Number.isFinite(call.cost_usd) && Number.isSafeInteger(call.elapsed_ms));
  assert.ok(call.needs_review || call.confidence >= 0.8);
  return Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined));
}

function totals(rows) {
  const report = {};
  for (const method of methods) {
    report[method] = summarize(rows, method);
  }
  const calls = rows.filter(row => row.call);
  const usd = calls.reduce((sum, row) => sum + row.call.cost_usd, 0);
  assert.ok(Number.isFinite(usd));
  return { ...report, calls: calls.length, usd: +usd.toFixed(12) };
}

// Validate even receipts that current rules no longer need. Historical timings stay separate.
export async function replay(cases, receipts, expectedSha256) {
  // Bind the full historical ledger before selecting responses eligible for reuse.
  assert.equal(digest([cases, receipts]), expectedSha256, 'Frozen samples or receipts changed');
  checkCases(cases);
  const saved = unique(receipts);
  assert.equal(saved.size, cases.length);
  const rows = [];
  for (const { id, expected, sample } of cases) {
    const prior = saved.get(id);
    assert.ok(prior && prior.expected === expected && prior.baseline === baseline(sample).outcome, id);
    for (const method of methods) {
      assert.ok(outcomes.includes(prior[method]) && (prior[method] === 'skip') === (expected === 'skip'), id);
      assert.ok(Number.isFinite(prior.ms[method]) && prior.ms[method] >= 0, id);
    }
    const { request, outcome } = prepareFailure(sample);
    const row = { expected, baseline: prior.baseline, rules: outcome, assisted: outcome };
    if (prior.call !== undefined) {
      assert.ok(prior.rules === 'review' && prior.call.hash === digest({ state: sample.observation, ...failureQuestion }), id);
      const reply = asReply(prior.call);
      const checked = paidDecision(reply);
      assert.deepEqual({ hash: prior.call.hash, ...checked }, prior.call);
      if (request) {
        assert.equal(digest(request.arguments), prior.call.hash);
        const result = await diagnoseFailure(sample, { approved: true, chooseOne: () => reply });
        assert.equal(result.outcome, prior.assisted);
        row.assisted = result.outcome;
        row.call = checked;
      }
    } else {
      assert.ok(!request && prior.rules === prior.assisted, id);
    }
    rows.push(row);
  }
  const { calls, usd, ...current } = totals(rows);
  return { ...current, reusedCalls: calls, reusedReceiptUsd: usd, original: totals(receipts) };
}

export async function evaluate(split, { chooseOne, record } = {}) {
  unique(Object.values(samples).flat());
  const cases = samples[split];
  if (!chooseOne) {
    const receipts = await fixture('trace-decisions');
    assert.deepEqual(Object.keys(receipts).sort(), Object.keys(samples).sort());
    unique(Object.values(receipts).flat());
    const pins = await fixture('trace-replay-sha256');
    return replay(cases, receipts[split], pins[split]);
  }
  checkCases(cases);
  const rows = [];
  for (const { id, sample, expected } of cases) {
    const row = { id, expected, ms: {} };
    const invoke = async (args, signal) => {
      assert.ok(!row.call && expected !== 'skip');
      const hash = digest(args);
      const checked = paidDecision(await chooseOne(args, signal));
      row.call = { hash, ...checked };
      return asReply(checked);
    };
    for (const method of methods) {
      const start = performance.now();
      const result = method === 'baseline' ? baseline(sample)
        : await diagnoseFailure(sample, { approved: method === 'assisted', chooseOne: invoke });
      row.ms[method] = +(performance.now() - start).toFixed(4);
      row[method] = result.outcome;
      assert.ok(!['unavailable', 'timeout'].includes(result.reason), id + ': check usage before continuing');
      assert.equal(row[method] === 'skip', expected === 'skip');
    }
    await record?.(structuredClone(row));
    rows.push(row);
  }
  return totals(rows);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const split of Object.keys(samples)) console.log(split, await evaluate(split));
}
