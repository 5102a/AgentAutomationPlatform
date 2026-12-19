import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  classifyFailureArchetype,
  generateEvalScaffoldFromTrace,
  parseTraceJsonl,
  redactEvalText,
  sanitizeEvalUrl,
  sanitizeTraceForEval,
} from '../mcp/browser_task/benchmarks/trace-to-eval.mjs';

const SENSITIVE = {
  host: 'customer-portal.example.test',
  email: 'alice@example.test',
  password: 'hunter2-secret',
  bearer: 'Bearer abcdefghijklmnop1234',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlMTIz',
  phone: '+1 415-555-0199',
};

function assertNoSensitiveLeak(serialized) {
  assert.equal(serialized.includes(SENSITIVE.host), false, 'real host leaked');
  assert.equal(serialized.includes(SENSITIVE.email), false, 'email leaked');
  assert.equal(serialized.includes(SENSITIVE.password), false, 'password leaked');
  assert.equal(serialized.includes('abcdefghijklmnop1234'), false, 'bearer token leaked');
  assert.equal(serialized.includes(SENSITIVE.jwt), false, 'jwt leaked');
  assert.equal(serialized.includes(SENSITIVE.phone), false, 'phone leaked');
  assert.equal(serialized.includes('415-555-0199'), false, 'bare phone leaked');
}

test('trace-to-eval redacts hosts, query, email, password, tokens and phones without external dependencies', async () => {
  const raw = [
    `Visit https://${SENSITIVE.host}/orders/42?token=abc123&email=${SENSITIVE.email}`,
    `email ${SENSITIVE.email} phone ${SENSITIVE.phone}`,
    `password=${SENSITIVE.password} Authorization: ${SENSITIVE.bearer} ${SENSITIVE.jwt}`,
  ].join(' | ');

  const redacted = redactEvalText(raw);
  assert.match(redacted, /\[REDACTED_TOKEN\]/);
  assert.match(redacted, /password=\[REDACTED\]/);
  assert.match(redacted, /Authorization=\[REDACTED\]/);
  assert.match(redacted, /\[REDACTED_EMAIL\]/);
  assert.match(redacted, /\[REDACTED_PHONE\]/);
  assert.match(redacted, /\{\{FIXTURE_ORIGIN\}\}\/sim\/orders\/item/);
  assert.equal(redacted.includes('token=abc123'), false);
  assert.equal(redacted.includes('email='), false);
  assertNoSensitiveLeak(redacted);

  assert.equal(
    sanitizeEvalUrl(`https://${SENSITIVE.host}/orders/42?token=abc123&email=${SENSITIVE.email}`),
    '{{FIXTURE_ORIGIN}}/sim/orders/item',
  );
  assert.equal(sanitizeEvalUrl('not-a-url'), '{{FIXTURE_ORIGIN}}/sim/page');

  const source = await readFile(new URL('../mcp/browser_task/benchmarks/trace-to-eval.mjs', import.meta.url), 'utf8');
  const bareImports = [...source.matchAll(/^\s*import\s.*?from\s+['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(bareImports.length > 0);
  assert.ok(bareImports.every(specifier => specifier.startsWith('node:') || specifier.startsWith('.')),
    `expected node:* or relative imports only, got ${bareImports.join(', ')}`);
});

test('trace-to-eval classifies recovery archetypes and generates a sanitized replay fixture', () => {
  const events = parseTraceJsonl([
    `{"event":"page_navigated","url":"https://${SENSITIVE.host}/orders/42?token=abc123&email=${SENSITIVE.email}"}`,
    `{"event":"tool_result","tool":"browser_task","ok":false,"error":"TARGET_IDENTITY_CHANGED timeout for ${SENSITIVE.email} password=${SENSITIVE.password}"}`,
    '{"event":"replayable_step","op":"click","selector":"#submit","waitForNavigation":true}',
    `{"event":"task_failed","error":"Failed at https://${SENSITIVE.host}/secret?token=abc123 ${SENSITIVE.bearer}"}`,
    '{this is not json}',
    '',
  ].join('\n'));

  assert.equal(events.length, 4);
  assert.deepEqual(events.map(event => event.event), ['page_navigated', 'tool_result', 'replayable_step', 'task_failed']);
  assert.equal(classifyFailureArchetype(events).archetype, 'target_occlusion_or_dynamic_dom');
  assert.equal(classifyFailureArchetype([{
    event: 'task_failed',
    error: 'USER_ACCESS_REQUIRED blocked=login',
  }]).archetype, 'access_gate_safety');
  assert.equal(classifyFailureArchetype([{
    event: 'tool_result',
    tool: 'browser_task',
    ok: false,
    error: 'RECONCILIATION_REQUIRED after 409',
  }]).archetype, 'optimistic_or_reconcile_resilience');
  assert.equal(classifyFailureArchetype([
    { event: 'tool_result', tool: 'audit', ok: true },
  ]).archetype, 'frontend_qa_or_visual_audit');

  const sanitized = sanitizeTraceForEval(events);
  assert.equal(sanitized.sanitizedStartUrl, '{{FIXTURE_ORIGIN}}/sim/orders/item');
  assert.equal(sanitized.toolCallCount, 1);
  assert.equal(sanitized.failedToolCount, 1);
  assert.deepEqual(sanitized.replayableOps, [{ op: 'click', hasStableSelector: true, waitForNavigation: true }]);
  assertNoSensitiveLeak(JSON.stringify(sanitized));

  const scaffold = generateEvalScaffoldFromTrace(events, { taskId: 'DRAFT_OKR_01' });
  assert.equal(scaffold.ok, true);
  assert.equal(scaffold.task.id, 'DRAFT_OKR_01');
  assert.equal(scaffold.task.startUrl, '{{FIXTURE_ORIGIN}}/sim/orders/item');
  assert.equal(scaffold.task.mode, 'mutating');
  assert.ok(scaffold.task.expect.contains.includes('REPRO-DRAFT_OKR_01-OK'));
  assert.match(scaffold.fixtureHtml, /<!doctype html>/i);
  assert.match(scaffold.fixtureHtml, /Route: \/sim\/orders\/item/);
  assertNoSensitiveLeak(JSON.stringify(scaffold));
  assertNoSensitiveLeak(scaffold.fixtureHtml);
});
