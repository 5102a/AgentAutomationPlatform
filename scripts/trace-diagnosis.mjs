// Default command only replays synthetic receipts. Online runs require an injected MCP client.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { classifyFailureReason } from '../mcp/shared/trace-engine.mjs';
import { diagnoseFailure } from '../mcp/shared/trace-suggestion.mjs';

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
  return {
    eligible: eligible.length, covered: covered.length, correct, wrong: covered.length - correct,
    missed: eligible.filter(row => row.expected !== 'review').length - correct,
    review: eligible.length - covered.length,
    ms: +rows.reduce((sum, row) => sum + row.ms[method], 0).toFixed(3),
  };
}

export async function evaluate(split, { chooseOne, record } = {}) {
  const saved = chooseOne ? null : (await fixture('trace-decisions'))[split];
  const rows = [];
  for (const { id, sample, expected } of samples[split]) {
    const prior = saved?.find(row => row.id === id);
    const row = { id, expected, ms: {} };
    const invoke = async (args, signal) => {
      assert.ok(!row.call && expected !== 'skip');
      const hash = digest(args);
      if (saved) {
        assert.equal(hash, prior.call.hash);
        row.call = prior.call;
        const { index, confidence, needs_review, probabilities } = row.call;
        return { structuredContent: {
          choice: args.options[index], confidence, needs_review,
          probabilities: probabilities && Object.fromEntries(args.options.map((o, i) => [o, probabilities[i]])),
        } };
      }
      const reply = await chooseOne(args, signal);
      const { choice, confidence, needs_review, cost_usd, elapsed_ms, probabilities } = reply.structuredContent ?? {};
      row.call = { hash, index: args.options.indexOf(choice), confidence, needs_review, cost_usd, elapsed_ms,
        probabilities: probabilities && args.options.map(o => probabilities[o]) };
      return reply;
    };
    for (const method of ['baseline', 'rules', 'assisted']) {
      const start = performance.now();
      const result = method === 'baseline' ? baseline(sample)
        : await diagnoseFailure(sample, { approved: method === 'assisted', chooseOne: invoke });
      row.ms[method] = saved ? prior.ms[method] : +(performance.now() - start).toFixed(4);
      row[method] = result.outcome;
      if (method === 'assisted') {
        await record?.(row);
        assert.ok(!['unavailable', 'timeout'].includes(result.reason), id + ': check usage before continuing');
      }
      assert.equal(row[method] === 'skip', expected === 'skip');
    }
    if (row.call) {
      assert.ok(Number.isFinite(row.call.cost_usd) && row.call.cost_usd >= 0 && row.call.index >= 0, id);
    }
    if (saved) assert.deepEqual(row, prior);
    rows.push(row);
  }
  const calls = rows.filter(row => row.call);
  return {
    baseline: summarize(rows, 'baseline'), rules: summarize(rows, 'rules'), assisted: summarize(rows, 'assisted'),
    calls: calls.length, usd: +calls.reduce((sum, row) => sum + row.call.cost_usd, 0).toFixed(12),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const split of Object.keys(samples)) console.log(split, await evaluate(split));
}
