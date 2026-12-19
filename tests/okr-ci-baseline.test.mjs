import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  analyzeRerunAttempts,
  collectBaseline,
  diffMs,
  loadWorkflowDefinitions,
  parseArgs,
  parseIncludedResponse,
  parseLinkHeader,
  parseWorkflowDefinition,
  percentileNearestRank,
  sanitizeErrorText,
  summarizeDurations,
  summarizeOutcomes,
} from '../scripts/okr-ci-baseline.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('nearest-rank percentiles and duration summaries use sorted millisecond samples', () => {
  const values = [500, 100, 400, 200, 300];
  assert.equal(percentileNearestRank(values, 50), 300);
  assert.equal(percentileNearestRank(values, 95), 500);
  assert.equal(percentileNearestRank([40, 10, 30, 20], 50), 20);
  assert.equal(percentileNearestRank([40, 10, 30, 20], 95), 40);
  assert.equal(percentileNearestRank([], 95), null);

  assert.deepEqual(summarizeDurations(values), {
    sampleCount: 5,
    minMs: 100,
    p50Ms: 300,
    p95Ms: 500,
    maxMs: 500,
    meanMs: 300,
  });
  assert.deepEqual(summarizeDurations([null, undefined, Number.NaN, -1]), {
    sampleCount: 0,
    minMs: null,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    meanMs: null,
  });
});

test('outcome summary keeps failures and cancellations in the denominator and lists skipped separately', () => {
  const summary = summarizeOutcomes([
    { conclusion: 'success' },
    { conclusion: 'success' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
    { conclusion: 'skipped' },
  ]);
  assert.equal(summary.sampleCount, 5);
  assert.equal(summary.successCount, 2);
  assert.equal(summary.failureCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.skippedCount, 1);
  assert.equal(summary.otherCount, 0);
  assert.equal(summary.outcomeDenominator, 4);
  assert.equal(summary.successRate, 0.5);
  assert.equal(summary.failureRate, 0.25);
  assert.equal(summary.cancelledRate, 0.25);
  assert.equal(summary.skippedRate, 0.2);
  assert.deepEqual(summary.conclusions, {
    cancelled: 1,
    failure: 1,
    skipped: 1,
    success: 2,
  });
});

test('included response parsing extracts status, headers, link pagination, and JSON body', () => {
  const stdout = [
    'HTTP/2.0 200 OK',
    'content-type: application/json; charset=utf-8',
    'link: <https://api.github.com/repos/o/r/actions/runs?page=2>; rel="next", <https://api.github.com/repos/o/r/actions/runs?page=2>; rel="last"',
    'x-ratelimit-limit: 5000',
    'x-ratelimit-remaining: 4999',
    'x-ratelimit-reset: 1700000000',
    '',
    '{"total_count":1,"workflow_runs":[]}',
  ].join('\r\n');
  const parsed = parseIncludedResponse(stdout);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(parsed.link.next, 'https://api.github.com/repos/o/r/actions/runs?page=2');
  assert.equal(parsed.link.last, 'https://api.github.com/repos/o/r/actions/runs?page=2');
  assert.equal(parsed.body.total_count, 1);
  assert.deepEqual(parseLinkHeader('<https://api.github.com/a?page=1>; rel="prev"'), {
    prev: 'https://api.github.com/a?page=1',
  });
});

test('static workflow parser lists jobs, steps, matrix, events, and resolves anchors', () => {
  const source = `
name: Fixture CI
run-name: fixture-\${{ github.run_number }}
on:
  push:
  pull_request:
permissions:
  contents: read
jobs:
  verify:
    name: Verify \${{ matrix.node }}
    runs-on: ubuntu-latest
    timeout-minutes: 12
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24]
    steps:
      - uses: actions/checkout@v4
      - name: Run checks
        run: |
          echo one
          echo two
  reusable:
    uses: ./.github/workflows/other.yml
`;
  const parsed = parseWorkflowDefinition('.github/workflows/fixture.yml', source);
  assert.equal(parsed.name, 'Fixture CI');
  assert.equal(parsed.runName, 'fixture-${{ github.run_number }}');
  assert.deepEqual(parsed.events, ['push', 'pull_request']);
  assert.equal(parsed.jobCount, 2);
  assert.equal(parsed.jobs[0].id, 'verify');
  assert.equal(parsed.jobs[0].name, 'Verify ${{ matrix.node }}');
  assert.equal(parsed.jobs[0].timeoutMinutes, 12);
  assert.deepEqual(parsed.jobs[0].strategy.matrix.node, [22, 24]);
  assert.equal(parsed.jobs[0].stepCount, 2);
  assert.equal(parsed.jobs[0].steps[0].uses, 'actions/checkout@v4');
  assert.equal(parsed.jobs[0].steps[1].hasRun, true);
  assert.equal(parsed.jobs[1].uses, './.github/workflows/other.yml');

  const anchored = parseWorkflowDefinition('.github/workflows/anchored.yml', `
name: Anchored
on: push
jobs:
  a:
    runs-on: &runner ubuntu-24.04
    steps:
      - &checkout
        uses: actions/checkout@v4
  b:
    runs-on: *runner
    steps:
      - *checkout
`);
  assert.deepEqual(anchored.jobs[0].runsOn, ['ubuntu-24.04']);
  assert.deepEqual(anchored.jobs[1].runsOn, ['ubuntu-24.04']);
  assert.equal(anchored.jobs[1].steps[0].uses, 'actions/checkout@v4');
});

test('loadWorkflowDefinitions maps static workflows to API metadata without network access', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'aap-okr-workflows-'));
  try {
    await mkdir(join(temp, '.github', 'workflows'), { recursive: true });
    await writeFile(join(temp, '.github', 'workflows', 'ci.yml'), `
name: Fixture CI
on: push
jobs:
  build:
    name: Build
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`, 'utf8');
    const result = await loadWorkflowDefinitions({
      repoRoot: temp,
      apiWorkflows: [{ id: 7, name: 'API CI', path: '.github/workflows/ci.yml@main', state: 'active' }],
    });
    assert.equal(result.workflowCount, 1);
    assert.equal(result.jobCount, 1);
    assert.equal(result.workflows[0].name, 'Fixture CI');
    assert.equal(result.workflows[0].jobs[0].id, 'build');
    assert.deepEqual(result.workflows[0].api, {
      id: 7,
      name: 'API CI',
      path: '.github/workflows/ci.yml@main',
      state: 'active',
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('rerun analysis identifies recovered flaky candidates and repeated failures', () => {
  const run = { id: 42, runAttempt: 2 };
  const analysis = analyzeRerunAttempts(run, [
    {
      attempt: 1,
      jobs: [
        { name: 'verify', conclusion: 'failure', started_at: '2026-12-19T00:00:00Z', completed_at: '2026-12-19T00:01:00Z', runner_name: 'runner-1' },
        { name: 'gate', conclusion: 'success', started_at: '2026-12-19T00:01:00Z', completed_at: '2026-12-19T00:01:10Z', runner_name: 'runner-2' },
        { name: 'stable-failure', conclusion: 'failure', started_at: '2026-12-19T00:00:00Z', completed_at: '2026-12-19T00:00:05Z', runner_name: 'runner-3' },
      ],
    },
    {
      attempt: 2,
      jobs: [
        { name: 'verify', conclusion: 'success', started_at: '2026-12-19T00:02:00Z', completed_at: '2026-12-19T00:03:00Z', runner_name: 'runner-4' },
        { name: 'gate', conclusion: 'failure', started_at: '2026-12-19T00:02:00Z', completed_at: '2026-12-19T00:02:20Z', runner_name: 'runner-5' },
        { name: 'stable-failure', conclusion: 'failure', started_at: '2026-12-19T00:02:00Z', completed_at: '2026-12-19T00:02:05Z', runner_name: 'runner-6' },
      ],
    },
  ]);
  assert.equal(analysis.flakyCandidate, true);
  assert.deepEqual(analysis.recoveredJobs, ['verify']);
  assert.deepEqual(analysis.changedJobs, ['gate', 'verify']);
  assert.deepEqual(analysis.failedAgainJobs, ['stable-failure']);
  assert.equal(analysis.jobs.verify.history[0].durationMs, 60_000);
  assert.equal(analysis.jobs.verify.flakyCandidate, true);
  assert.equal(analysis.jobs.gate.flakyCandidate, false);
  assert.equal(analysis.jobs.gate.changed, true);
  assert.equal(analysis.jobs['stable-failure'].failedAgain, true);
});

test('sanitizeErrorText redacts token-like values and bearer headers', () => {
  const secretToken = ['gh', 'p_', 'a'.repeat(30)].join('');
  const cleaned = sanitizeErrorText(`token=supersecret123 AUTHORIZATION: Bearer abcdefghijklmnop ${secretToken}`);
  assert.equal(cleaned.includes('supersecret123'), false);
  assert.equal(cleaned.includes('abcdefghijklmnop'), false);
  assert.equal(cleaned.includes(secretToken), false);
  assert.match(cleaned, /\[REDACTED\]/);
});

test('parseArgs defaults to 100 completed runs and accepts limit and no-proxy', () => {
  assert.deepEqual(parseArgs([]), {
    repo: '5102a/AgentAutomationPlatform',
    limit: 100,
    output: null,
    noProxy: false,
    concurrency: 6,
    help: false,
  });
  const parsed = parseArgs(['--limit=25', '--no-proxy', '--output', 'out.json']);
  assert.equal(parsed.limit, 25);
  assert.equal(parsed.noProxy, true);
  assert.equal(parsed.output, 'out.json');
});

function createFakeClient() {
  const requests = [];
  let sequence = 0;
  const respond = (purpose, body, extra = {}) => {
    sequence += 1;
    const rateLimit = { limit: 5000, used: 100 + sequence, remaining: 4900 - sequence, resetEpochSeconds: 1_800_000_000, resetAt: '2027-01-15T08:00:00.000Z', resource: 'core' };
    const meta = {
      sequence,
      purpose,
      endpoint: extra.endpoint ?? 'GET /fake',
      page: extra.page ?? null,
      runId: extra.runId ?? null,
      attempt: extra.attempt ?? null,
      status: 200,
      returnedCount: null,
      totalCount: null,
      link: { next: null, prev: null, last: null, nextPage: null, lastPage: null },
      rateLimit,
      requestId: `req-${sequence}`,
    };
    requests.push(meta);
    return { status: 200, headers: {}, body, link: { next: null, prev: null, last: null }, meta };
  };

  const run101 = {
    id: 101,
    workflow_id: 446791427,
    path: '.github/workflows/ci.yml',
    name: 'CI',
    run_number: 1,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    event: 'push',
    head_sha: 'a'.repeat(40),
    head_branch: 'main',
    created_at: '2026-12-19T00:00:00Z',
    run_started_at: '2026-12-19T00:00:10Z',
    updated_at: '2026-12-19T00:01:50Z',
    html_url: 'https://github.com/5102a/AgentAutomationPlatform/actions/runs/101',
  };
  const run102 = {
    id: 102,
    workflow_id: 446791427,
    path: '.github/workflows/ci.yml',
    name: 'CI',
    run_number: 2,
    run_attempt: 2,
    previous_attempt_url: 'https://api.github.com/repos/5102a/AgentAutomationPlatform/actions/runs/102/attempts/1',
    status: 'completed',
    conclusion: 'failure',
    event: 'pull_request',
    head_sha: 'b'.repeat(40),
    head_branch: 'feature',
    created_at: '2026-12-19T00:10:00Z',
    run_started_at: '2026-12-19T00:10:10Z',
    updated_at: '2026-12-19T00:12:10Z',
    html_url: 'https://github.com/5102a/AgentAutomationPlatform/actions/runs/102',
  };
  const run103 = {
    id: 103,
    workflow_id: 431131660,
    path: '.github/workflows/release.yml',
    name: 'AAP Release',
    run_number: 3,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'cancelled',
    event: 'push',
    head_sha: 'c'.repeat(40),
    head_branch: 'main',
    created_at: '2026-12-19T00:20:00Z',
    run_started_at: '2026-12-19T00:20:05Z',
    updated_at: '2026-12-19T00:20:55Z',
    html_url: 'https://github.com/5102a/AgentAutomationPlatform/actions/runs/103',
  };
  const job = (id, runId, name, conclusion, start, end, runner, attempt = 1) => ({
    id,
    run_id: runId,
    run_attempt: attempt,
    name,
    status: 'completed',
    conclusion,
    started_at: start,
    completed_at: end,
    runner_name: runner,
    labels: ['ubuntu-latest'],
  });
  const latestJobs = {
    101: [
      job(1, 101, 'Build, Harness & Tests (Node 22)', 'success', '2026-12-19T00:00:10Z', '2026-12-19T00:01:10Z', 'runner-101-a'),
      job(2, 101, 'Build, Harness & Tests (Node 24)', 'success', '2026-12-19T00:00:10Z', '2026-12-19T00:01:20Z', 'runner-101-b'),
      job(3, 101, 'Windows process tree and update regressions', 'success', '2026-12-19T00:00:10Z', '2026-12-19T00:01:00Z', 'runner-101-c'),
      job(4, 101, 'CI Complete', 'skipped', null, null, null),
    ],
    102: [
      job(11, 102, 'Build, Harness & Tests (Node 22)', 'success', '2026-12-19T00:10:10Z', '2026-12-19T00:11:11Z', 'runner-102-a', 2),
      job(12, 102, 'Build, Harness & Tests (Node 24)', 'failure', '2026-12-19T00:10:10Z', '2026-12-19T00:11:15Z', 'runner-102-b', 2),
      job(13, 102, 'Windows process tree and update regressions', 'success', '2026-12-19T00:10:10Z', '2026-12-19T00:11:00Z', 'runner-102-c', 2),
      job(14, 102, "github.event_name == 'pull_request' && 'CI Complete' || 'CI summary (non-PR)'", 'skipped', null, null, null, 2),
    ],
    103: [
      job(21, 103, 'verify', 'cancelled', '2026-12-19T00:20:05Z', '2026-12-19T00:20:55Z', 'runner-103-a'),
      job(22, 103, 'publish', 'skipped', null, null, null),
    ],
  };
  const attempt1Jobs = [
    job(9, 102, 'Build, Harness & Tests (Node 22)', 'failure', '2026-12-19T00:10:10Z', '2026-12-19T00:11:09Z', 'runner-102-old-a', 1),
    job(10, 102, 'Build, Harness & Tests (Node 24)', 'success', '2026-12-19T00:10:10Z', '2026-12-19T00:11:14Z', 'runner-102-old-b', 1),
    job(15, 102, 'Windows process tree and update regressions', 'success', '2026-12-19T00:10:10Z', '2026-12-19T00:11:00Z', 'runner-102-old-c', 1),
    job(16, 102, "github.event_name == 'pull_request' && 'CI Complete' || 'CI summary (non-PR)'", 'skipped', null, null, null, 1),
  ];

  async function request(endpoint, options = {}) {
    if (endpoint === 'repos/5102a/AgentAutomationPlatform') {
      return respond('repository', {
        full_name: '5102a/AgentAutomationPlatform',
        default_branch: 'main',
        html_url: 'https://github.com/5102a/AgentAutomationPlatform',
        private: false,
      });
    }
    if (endpoint === 'repos/5102a/AgentAutomationPlatform/commits/main') {
      return respond('commit', {
        sha: 'a'.repeat(40),
        html_url: `https://github.com/5102a/AgentAutomationPlatform/commit/${'a'.repeat(40)}`,
        commit: { message: 'fixture commit\n\nbody', committer: { date: '2026-12-18T00:00:00Z' } },
      });
    }
    if (endpoint === 'repos/5102a/AgentAutomationPlatform/actions/workflows') {
      return respond('workflows', {
        workflows: [
          { id: 446791427, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
          { id: 431131660, name: 'AAP Release', path: '.github/workflows/release.yml', state: 'active' },
        ],
      });
    }
    if (endpoint === 'repos/5102a/AgentAutomationPlatform/actions/runs') {
      return respond('workflow_runs', { total_count: 168, workflow_runs: [run101, run102, run103] }, { page: options.page });
    }
    const jobsMatch = /^repos\/5102a\/AgentAutomationPlatform\/actions\/runs\/(\d+)\/jobs$/.exec(endpoint);
    if (jobsMatch) {
      const runId = Number(jobsMatch[1]);
      const bodyJobs = latestJobs[runId] ?? [];
      return respond('jobs', { total_count: bodyJobs.length, jobs: bodyJobs }, { runId, page: options.page });
    }
    const attemptMatch = /^repos\/5102a\/AgentAutomationPlatform\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(endpoint);
    if (attemptMatch) {
      const runId = Number(attemptMatch[1]);
      const attempt = Number(attemptMatch[2]);
      const bodyJobs = runId === 102 && attempt === 1 ? attempt1Jobs : [];
      return respond('rerun_attempt_jobs', { total_count: bodyJobs.length, jobs: bodyJobs }, { runId, attempt, page: options.page });
    }
    if (endpoint === 'rate_limit') {
      return respond('rate_limit', { resources: { core: { limit: 5000, used: 100, remaining: 4900, reset: 1_800_000_000, resource: 'core' } } });
    }
    throw new Error(`unexpected fixture endpoint: ${endpoint}`);
  }

  return { request, requests };
}

test('collectBaseline computes workflow/job percentiles, outcome denominators, rerun candidates, and unknown metrics from fixed fixture', async () => {
  const client = createFakeClient();
  const result = await collectBaseline({
    repo: '5102a/AgentAutomationPlatform',
    limit: 100,
    perPage: 100,
    concurrency: 2,
    repoRoot,
    client,
    now: (() => {
      const times = ['2026-12-19T01:00:00.000Z', '2026-12-19T01:00:05.000Z'];
      let index = 0;
      return () => new Date(times[Math.min(index++, times.length - 1)]);
    })(),
  });

  assert.equal(result.kind, 'okr-ci-baseline');
  assert.equal(result.kr, 'KR3.4');
  assert.equal(result.repository.fullName, '5102a/AgentAutomationPlatform');
  assert.equal(result.commit.sha, 'a'.repeat(40));
  assert.equal(result.commit.message, 'fixture commit');
  assert.equal(result.collectedAt, '2026-12-19T01:00:00.000Z');
  assert.equal(result.collectionFinishedAt, '2026-12-19T01:00:05.000Z');

  assert.equal(result.summary.completedWorkflowRunsSampled, 3);
  assert.equal(result.summary.jobSamples, 10);
  assert.equal(result.summary.sampledTotalAvailable, 168);
  assert.equal(result.summary.sampleTruncated, true);
  assert.equal(result.summary.workflowOutcomes.successCount, 1);
  assert.equal(result.summary.workflowOutcomes.failureCount, 1);
  assert.equal(result.summary.workflowOutcomes.cancelledCount, 1);
  assert.equal(result.summary.workflowOutcomes.skippedCount, 0);
  assert.equal(result.summary.workflowOutcomes.outcomeDenominator, 3);
  assert.equal(result.summary.jobOutcomes.sampleCount, 10);
  assert.equal(result.summary.jobOutcomes.successCount, 5);
  assert.equal(result.summary.jobOutcomes.failureCount, 1);
  assert.equal(result.summary.jobOutcomes.cancelledCount, 1);
  assert.equal(result.summary.jobOutcomes.skippedCount, 3);
  assert.equal(result.summary.jobOutcomes.outcomeDenominator, 7);
  assert.equal(result.summary.jobOutcomes.successRate, 0.714286);
  assert.equal(result.summary.jobOutcomes.skippedRate, 0.3);

  const ci = result.workflows.find(item => item.name === 'CI');
  assert.ok(ci);
  assert.equal(ci.sampleCount, 2);
  assert.equal(ci.outcomes.successCount, 1);
  assert.equal(ci.outcomes.failureCount, 1);
  assert.equal(ci.outcomes.outcomeDenominator, 2);
  assert.equal(ci.durationMs.p50Ms, 100_000);
  assert.equal(ci.durationMs.p95Ms, 120_000);
  assert.equal(ci.durationMs.maxMs, 120_000);

  const release = result.workflows.find(item => item.name === 'AAP Release');
  assert.ok(release);
  assert.equal(release.sampleCount, 1);
  assert.equal(release.outcomes.cancelledCount, 1);
  assert.equal(release.outcomes.outcomeDenominator, 1);
  assert.equal(release.durationMs.p50Ms, 50_000);

  const node22 = result.jobs.find(item => item.jobName === 'Build, Harness & Tests (Node 22)');
  assert.ok(node22);
  assert.equal(node22.sampleCount, 2);
  assert.equal(node22.outcomes.successCount, 2);
  assert.equal(node22.durationMs.p50Ms, 60_000);
  assert.equal(node22.durationMs.p95Ms, 61_000);
  assert.equal(node22.durationMs.maxMs, 61_000);
  assert.equal(node22.staticJobId, 'verify');
  assert.equal(node22.rerun.flakyCandidateCount, 1);
  assert.equal(node22.rerun.recoveredCount, 1);

  const node24 = result.jobs.find(item => item.jobName === 'Build, Harness & Tests (Node 24)');
  assert.ok(node24);
  assert.equal(node24.outcomes.successCount, 1);
  assert.equal(node24.outcomes.failureCount, 1);
  assert.equal(node24.outcomes.outcomeDenominator, 2);
  assert.equal(node24.durationMs.p50Ms, 65_000);
  assert.equal(node24.durationMs.p95Ms, 70_000);
  assert.equal(node24.rerun.changedCount, 1);
  assert.equal(node24.rerun.flakyCandidateCount, 0);

  const complete = result.jobs.find(item => item.jobName === 'CI Complete');
  assert.ok(complete);
  assert.equal(complete.sampleCount, 2);
  assert.deepEqual(complete.apiJobNamesObserved, [
    'CI Complete',
    "github.event_name == 'pull_request' && 'CI Complete' || 'CI summary (non-PR)'",
  ]);
  assert.equal(complete.outcomes.skippedCount, 2);
  assert.equal(complete.outcomes.outcomeDenominator, 0);
  assert.equal(complete.durationMs.sampleCount, 0);
  assert.equal(complete.durationMs.p50Ms, null);
  assert.equal(complete.runner.runnerNameMissingCount, 2);

  assert.equal(result.reruns.detectedRunCount, 1);
  assert.equal(result.reruns.analyzedRunCount, 1);
  assert.equal(result.reruns.flakyCandidateRunCount, 1);
  assert.equal(result.reruns.recoveredJobCount, 1);
  assert.equal(result.reruns.runs[0].runId, 102);
  assert.equal(result.reruns.runs[0].runAttempt, 2);
  assert.deepEqual(result.reruns.runs[0].recoveredJobs, ['Build, Harness & Tests (Node 22)']);
  assert.equal(result.reruns.runs[0].jobAttempts['Build, Harness & Tests (Node 22)'].history[0].conclusion, 'failure');
  assert.equal(result.reruns.runs[0].jobAttempts['Build, Harness & Tests (Node 22)'].history[1].conclusion, 'success');

  assert.equal(result.api.pagination.workflowRuns.pagesFetched, 1);
  assert.equal(result.api.pagination.workflowRuns.fetchedCount, 3);
  assert.equal(result.api.pagination.workflowRuns.totalCount, 168);
  assert.equal(result.api.pagination.workflowRuns.truncated, true);
  assert.equal(result.api.pagination.jobs.jobsFetched, 10);
  assert.equal(result.api.pagination.reruns.attemptFetches, 1);
  assert.equal(result.api.rateLimit.final.remaining, 4900);
  assert.equal(result.api.rateLimit.minRemainingObserved, 4891);
  assert.equal(result.dataQuality.status, 'complete');
  assert.deepEqual(result.dataQuality.warnings, []);

  assert.equal(result.unavailableMetrics.cacheHitRate, 'unknown');
  assert.equal(result.unavailableMetrics.testCount, 'unknown');
  assert.equal(result.unavailableMetrics.flakyRootCause, 'unknown');
  assert.match(result.unavailableMetricReasons.cacheHitRate, /cache hit/i);

  assert.equal(result.definitions.workflowCount, 4);
  assert.equal(result.definitions.jobCount, 10);
  const ciDefinition = result.definitions.workflows.find(item => item.file === '.github/workflows/ci.yml');
  assert.ok(ciDefinition);
  assert.equal(ciDefinition.observed.sampledRunCount, 2);

  const serialized = JSON.stringify(result);
  assert.equal(/\b(?:ghp_|github_pat_|sk-ant-)/.test(serialized), false);
  assert.equal(serialized.includes('supersecret'), false);
});
