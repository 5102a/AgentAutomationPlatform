import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const scriptPath = new URL('../scripts/okr-agent-acceptance-baseline.mjs', import.meta.url);
const scriptFile = fileURLToPath(scriptPath);

type EvidenceFlags = {
  modelReceiptConsistent: boolean;
  executionReport: boolean;
  commandAndExitCode: boolean;
  independentReviewReceipt: boolean;
  evidencePathOrHash: boolean;
};

type TaskInput = {
  taskId?: string;
  category?: string;
  firstRoundExecutionOutcome: string;
  reviewVerdict: string;
  reworkRounds: number;
  retryAttempts: number;
  hadTimeout?: boolean;
  evidence?: Partial<EvidenceFlags>;
};

type BaselineModule = {
  FIXED_COHORT_SIZE: number;
  REQUIRED_EVIDENCE_FIELDS: readonly string[];
  validateSourceSnapshots(item34: unknown, work: unknown): unknown;
  selectFixedCohort(item34: unknown, work: unknown, options?: { cohortSize?: number }): {
    selected: Array<{ familyKey: string; category: string; isReview: boolean; firstDispatch: { dispatchId: string } }>;
    excludedWorking: Array<{ dispatchId: string }>;
    excludedReview: Array<{ familyKey: string }>;
    totalSettledLinks: number;
  };
  evaluateTaskAcceptance(task: TaskInput): { firstPassAccepted: boolean; failureReasons: string[] };
  evaluateEvidenceCompleteness(evidence: unknown): {
    completeCount: number;
    totalRequired: number;
    complete: boolean;
    missingFields: string[];
  };
  computeAcceptanceMetrics(tasks: TaskInput[], options?: { expectedDenominator?: number }): {
    a0: { numerator: number; denominator: number; rate: number; percent: number };
    evidenceCompleteness: {
      fieldsComplete: number;
      fieldsTotal: number;
      fieldRate: number;
      fieldPercent: number;
      tasksComplete: number;
      tasksTotal: number;
      taskRate: number;
      taskPercent: number;
      meetsQ1Target100Percent: boolean;
      missingByField: Record<string, { count: number; taskIds: string[] }>;
    };
    targets: {
      q3FixedMinRate: number;
      q3BlindMinRate: number;
      yearEndFixedMinRate: number;
      yearEndBlindMinRate: number;
    };
    byCategory: Record<string, { total: number; firstPassAccepted: number; a0Rate: number }>;
  };
  runSelfTest(): { ok: boolean; total: number; passed: number; failed: number };
  parseArgs(argv: string[]): { json: boolean; out: string | null; selfTest: boolean; help: boolean; item34Path: string; workPath: string };
};

async function loadModule(): Promise<BaselineModule> {
  return await import(scriptPath.href) as BaselineModule;
}

function allEvidenceTrue(): EvidenceFlags {
  return {
    modelReceiptConsistent: true,
    executionReport: true,
    commandAndExitCode: true,
    independentReviewReceipt: true,
    evidencePathOrHash: true,
  };
}

type FixtureLink = {
  kind: 'dispatch';
  ref: string;
  state: string;
  startedAt: number;
  settledAt: number | null;
  title: string;
  agent: string;
  latest: string | null;
  report: { subject: string; body: string };
};

/**
 * 合法合成快照：link 形态、work 佐证、事件覆盖与 nextCursor 一致性全部满足 fail-closed 校验。
 * 事件按 startedAt 升序，保证时间线单调且每条 link 都有事件覆盖。
 */
function makeFixtureLinks(): FixtureLink[] {
  const rows: Array<[string, string, number, string]> = [
    ['ctx_000000000001', 'failed', 1000, 'AAP-OKR-T1-01 执行任务 1'],
    ['ctx_000000000002', 'completed', 2000, 'AAP-OKR-T2-01 工具基线 2'],
    ['ctx_000000000003', 'failed', 1500, 'AAP-OKR-T3-01 独立复核'],
    ['ctx_000000000004', 'completed', 2500, 'AAP-OKR-T4-01 独立复核'],
    ['ctx_000000000005', 'completed', 3500, 'AAP-OKR-T5-01 独立复核'],
    ['ctx_000000000006', 'working', 4000, 'AAP-OKR-T6-01 在制任务'],
  ];
  return rows.map(([ref, state, startedAt, title]) => ({
    kind: 'dispatch' as const,
    ref,
    state,
    startedAt,
    settledAt: state === 'working' ? null : startedAt + 10,
    title,
    agent: 'codex',
    latest: null,
    report: { subject: title, body: 'ok' },
  }));
}

function makeFixtureItem34(links: FixtureLink[] = makeFixtureLinks()) {
  const ordered = [...links].sort((a, b) => a.startedAt - b.startedAt);
  const events = ordered.map((link, index) => ({
    id: `e${index + 1}`,
    kind: 'linked',
    at: link.startedAt,
    data: { links: [`dispatch:${link.ref}`] },
  }));
  const lastEventId = events[events.length - 1].id;
  return {
    ok: true,
    result: {
      item: { uid: 'item34', lastEventId, links },
      events,
      nextCursor: lastEventId,
    },
  };
}

function makeFixtureWork(links: FixtureLink[] = makeFixtureLinks()) {
  return {
    ok: true,
    result: {
      items: links.map(link => ({
        id: link.ref,
        dispatchId: link.ref,
        state: link.state,
        title: link.title,
        startedAt: link.startedAt,
        agent: link.agent,
        workspace: 'ws',
      })),
    },
  };
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptFile, ...args], { windowsHide: true });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

test('evaluateTaskAcceptance treats rework, retries, failures, timeouts, and unreviewed work as first-pass failures', async () => {
  const mod = await loadModule();

  assert.deepEqual(
    mod.evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 0,
      retryAttempts: 0,
      hadTimeout: false,
    }),
    { firstPassAccepted: true, failureReasons: [] },
  );

  assert.equal(
    mod.evaluateTaskAcceptance({
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'unconditional_pass',
      reworkRounds: 0,
      retryAttempts: 0,
    }).firstPassAccepted,
    true,
  );

  const reworked = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reworkRounds: 1,
    retryAttempts: 0,
  });
  assert.equal(reworked.firstPassAccepted, false);
  assert.deepEqual(reworked.failureReasons, ['rework_1']);

  const retried = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'passed',
    reworkRounds: 0,
    retryAttempts: 2,
  });
  assert.equal(retried.firstPassAccepted, false);
  assert.deepEqual(retried.failureReasons, ['retried_2']);

  const conditional = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'conditional_pass',
    reworkRounds: 0,
    retryAttempts: 0,
  });
  assert.equal(conditional.firstPassAccepted, false);
  assert.deepEqual(conditional.failureReasons, ['review_conditional_pass']);

  const timedOut = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'timed_out',
    reviewVerdict: 'not_reviewed',
    reworkRounds: 0,
    retryAttempts: 0,
    hadTimeout: true,
  });
  assert.equal(timedOut.firstPassAccepted, false);
  assert.ok(timedOut.failureReasons.includes('first_round_timed_out'));
  assert.ok(timedOut.failureReasons.includes('timeout'));
  assert.ok(timedOut.failureReasons.includes('review_not_reviewed'));

  const unreviewed = mod.evaluateTaskAcceptance({
    firstRoundExecutionOutcome: 'succeeded',
    reviewVerdict: 'not_independently_reviewed',
    reworkRounds: 0,
    retryAttempts: 0,
  });
  assert.equal(unreviewed.firstPassAccepted, false);
  assert.deepEqual(unreviewed.failureReasons, ['review_not_independently_reviewed']);
});

test('evaluateEvidenceCompleteness detects every missing or non-boolean-true required field', async () => {
  const mod = await loadModule();

  assert.deepEqual(mod.evaluateEvidenceCompleteness(allEvidenceTrue()), {
    completeCount: 5,
    totalRequired: 5,
    complete: true,
    missingFields: [],
  });

  const partial = mod.evaluateEvidenceCompleteness({
    modelReceiptConsistent: false,
    executionReport: true,
    commandAndExitCode: 'true' as unknown as boolean,
    independentReviewReceipt: true,
    evidencePathOrHash: false,
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.completeCount, 2);
  assert.deepEqual(partial.missingFields, [
    'modelReceiptConsistent',
    'commandAndExitCode',
    'evidencePathOrHash',
  ]);

  const missingObj = mod.evaluateEvidenceCompleteness(null);
  assert.equal(missingObj.complete, false);
  assert.equal(missingObj.completeCount, 0);
  assert.equal(missingObj.missingFields.length, mod.REQUIRED_EVIDENCE_FIELDS.length);
});

test('computeAcceptanceMetrics keeps failures, timeouts, and missing evidence in fixed denominator', async () => {
  const mod = await loadModule();
  const tasks: TaskInput[] = [
    // 4 clean first-pass accepts (complete evidence)
    ...Array.from({ length: 4 }, (_, i) => ({
      taskId: `pass-${i}`,
      category: 'tooling',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: 0,
      retryAttempts: 0,
      evidence: allEvidenceTrue(),
    })),
    // 6 reworked/retried (must NOT count in numerator even with final passed verdict)
    ...Array.from({ length: 6 }, (_, i) => ({
      taskId: `rework-${i}`,
      category: 'execution',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'passed',
      reworkRounds: i < 3 ? 1 : 0,
      retryAttempts: i >= 3 ? 1 : 0,
      evidence: {
        ...allEvidenceTrue(),
        modelReceiptConsistent: false,
      },
    })),
    // 5 failed or timed out (stay in denominator)
    ...Array.from({ length: 5 }, (_, i) => ({
      taskId: `fail-${i}`,
      category: 'execution',
      firstRoundExecutionOutcome: i === 0 ? 'timed_out' : 'failed',
      reviewVerdict: 'not_reviewed',
      reworkRounds: 0,
      retryAttempts: 0,
      hadTimeout: i === 0,
      evidence: {
        modelReceiptConsistent: false,
        executionReport: false,
        commandAndExitCode: false,
        independentReviewReceipt: false,
        evidencePathOrHash: false,
      },
    })),
    // 5 unreviewed succeeded
    ...Array.from({ length: 5 }, (_, i) => ({
      taskId: `unrev-${i}`,
      category: 'independent_review',
      firstRoundExecutionOutcome: 'succeeded',
      reviewVerdict: 'not_independently_reviewed',
      reworkRounds: 0,
      retryAttempts: 0,
      evidence: {
        ...allEvidenceTrue(),
        independentReviewReceipt: false,
      },
    })),
  ];

  const metrics = mod.computeAcceptanceMetrics(tasks, { expectedDenominator: 20 });
  assert.equal(metrics.a0.numerator, 4);
  assert.equal(metrics.a0.denominator, 20);
  assert.equal(metrics.a0.rate, 0.2);
  assert.equal(metrics.a0.percent, 20);
  assert.equal(metrics.evidenceCompleteness.fieldsComplete, 20 + 24 + 0 + 20);
  assert.equal(metrics.evidenceCompleteness.fieldsTotal, 100);
  assert.equal(metrics.evidenceCompleteness.fieldRate, 0.64);
  assert.equal(metrics.evidenceCompleteness.tasksComplete, 4);
  assert.equal(metrics.evidenceCompleteness.meetsQ1Target100Percent, false);
  assert.equal(metrics.evidenceCompleteness.missingByField.modelReceiptConsistent.count, 11);
  assert.equal(metrics.evidenceCompleteness.missingByField.independentReviewReceipt.count, 10);
  assert.equal(metrics.targets.q3FixedMinRate, 0.8);
  assert.equal(metrics.targets.yearEndFixedMinRate, 0.9);
  assert.equal(metrics.byCategory.tooling.firstPassAccepted, 4);
  assert.equal(metrics.byCategory.execution.total, 11);
  assert.equal(metrics.byCategory.execution.firstPassAccepted, 0);
});

test('validateSourceSnapshots and computeAcceptanceMetrics fail closed on empty or malformed inputs', async () => {
  const mod = await loadModule();
  const links = makeFixtureLinks();
  const item34 = makeFixtureItem34(links);
  const work = makeFixtureWork(links);

  // 合法合成快照必须通过校验（负向断言才有意义）
  assert.ok(mod.validateSourceSnapshots(item34, work));

  assert.throws(() => mod.validateSourceSnapshots(null, null), /item34/);
  assert.throws(() => mod.validateSourceSnapshots({ result: item34.result }, work), /ok=true/);
  assert.throws(
    () => mod.validateSourceSnapshots({ ...item34, result: { ...item34.result, item: { ...item34.result.item, links: [] } } }, work),
    /links 缺失或为空/,
  );
  assert.throws(
    () => mod.validateSourceSnapshots({ ...item34, result: { ...item34.result, events: [] } }, work),
    /events 缺失或为空/,
  );
  assert.throws(
    () => mod.validateSourceSnapshots(item34, { ok: true, result: { items: [] } }),
    /work\.result\.items/,
  );
  assert.throws(() => mod.validateSourceSnapshots(item34, { result: { items: work.result.items } }), /ok=true/);
  assert.throws(
    () => mod.validateSourceSnapshots(
      { ...item34, result: { ...item34.result, item: { ...item34.result.item, links: [{ ...links[0], ref: 'ctx_1' }] } } },
      work,
    ),
    /有效 ref/,
  );
  // 合成/未知 link：既无事件引用也无 work 佐证
  const syntheticLink: FixtureLink = {
    ...links[0],
    ref: 'ctx_ffffffffffff',
    title: 'AAP-OKR-T9-01 合成任务',
    startedAt: 5000,
    settledAt: 5010,
  };
  assert.throws(
    () => mod.validateSourceSnapshots(
      { ...item34, result: { ...item34.result, item: { ...item34.result.item, links: [...links, syntheticLink] } } },
      work,
    ),
    /未被任何事件或 work 记录佐证/,
  );
  assert.throws(() => mod.computeAcceptanceMetrics([]), /分母不可为 0/);
  assert.throws(() => mod.computeAcceptanceMetrics([{ firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'passed', reworkRounds: 0, retryAttempts: 0 }], { expectedDenominator: 20 }), /固定口径/);
  assert.throws(() => mod.computeAcceptanceMetrics([{ firstRoundExecutionOutcome: 'succeeded', reviewVerdict: 'passed', reworkRounds: 0, retryAttempts: 0 }], { expectedDenominator: 0 }), /正整数/);
});

test('selectFixedCohort excludes working dispatches and fills remaining quota chronologically without outcome peeking', async () => {
  const mod = await loadModule();
  const links = makeFixtureLinks();
  const selected = mod.selectFixedCohort(makeFixtureItem34(links), makeFixtureWork(links), { cohortSize: 4 });
  assert.equal(selected.selected.length, 4);
  assert.deepEqual(selected.excludedWorking.map(x => x.dispatchId), ['ctx_000000000006']);
  assert.deepEqual(selected.excludedReview.map(x => x.familyKey), ['REV-T5-01']);
  assert.deepEqual(
    selected.selected.map(x => x.firstDispatch.dispatchId),
    ['ctx_000000000001', 'ctx_000000000003', 'ctx_000000000002', 'ctx_000000000004'],
  );
  // 家族、类别与复核标记均由源快照派生，而非按 dispatch id 硬编码
  assert.deepEqual(
    selected.selected.map(x => ({ familyKey: x.familyKey, isReview: x.isReview, category: x.category })),
    [
      { familyKey: 'AAP-OKR-T1-01', isReview: false, category: 'execution' },
      { familyKey: 'REV-T3-01', isReview: true, category: 'independent_review' },
      { familyKey: 'AAP-OKR-T2-01', isReview: false, category: 'tooling' },
      { familyKey: 'REV-T4-01', isReview: true, category: 'independent_review' },
    ],
  );
});

test('runSelfTest passes and CLI fails closed on missing, malformed, empty, or synthetic source files', async () => {
  const mod = await loadModule();
  const selfTest = mod.runSelfTest();
  assert.equal(selfTest.ok, true);
  assert.equal(selfTest.failed, 0);

  const links = makeFixtureLinks();
  const item34 = makeFixtureItem34(links);
  const work = makeFixtureWork(links);

  const dir = await mkdtemp(join(tmpdir(), 'aap-okr-accept-test-'));
  try {
    const write = async (name: string, value: unknown) => {
      const file = join(dir, name);
      await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
      return file;
    };
    const badFile = await write('bad.json', '{not-json');
    const goodItem34 = await write('item34.json', item34);
    const goodWork = await write('work.json', work);
    const emptyEvents = await write('empty-events.json', { ...item34, result: { ...item34.result, events: [] } });
    const emptyWorkItems = await write('empty-work.json', { ok: true, result: { items: [] } });
    const emptyLinks = await write('empty-links.json', {
      ...item34,
      result: { ...item34.result, item: { ...item34.result.item, links: [] } },
    });
    const syntheticLinks = await write('synthetic-links.json', {
      ...item34,
      result: {
        ...item34.result,
        item: {
          ...item34.result.item,
          links: [
            ...links,
            { ...links[0], ref: 'ctx_ffffffffffff', title: 'AAP-OKR-T9-01 合成任务', startedAt: 5000, settledAt: 5010 },
          ],
        },
      },
    });
    const outPath = join(dir, 'out.json');

    const negativeCases: Array<[string, string, string]> = [
      ['畸形 JSON', badFile, badFile],
      ['缺失文件', join(dir, 'missing.json'), goodWork],
      ['events 为空', emptyEvents, goodWork],
      ['work.result.items 为空', goodItem34, emptyWorkItems],
      ['links 为空', emptyLinks, goodWork],
      ['合成未知 links', syntheticLinks, goodWork],
    ];

    for (const [label, item34Path, workPath] of negativeCases) {
      const result = await runCli(['--json', '--out', outPath, '--item34', item34Path, '--work', workPath]);
      assert.notEqual(result.code, 0, `${label}：应非零退出`);
      assert.equal(result.stdout.trim(), '', `${label}：stdout 必须为空`);
      assert.ok(result.stderr.includes('okr-agent-acceptance-baseline'), `${label}：stderr 应给出诊断`);
      await assert.rejects(access(outPath), `${label}：不得产出证据文件`);
    }

    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptFile, '--self-test', '--json'],
      { windowsHide: true },
    );
    const parsed = JSON.parse(stdout) as { ok: boolean; passed: number; total: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.passed, parsed.total);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
