#!/usr/bin/env node
/**
 * KR3.2 离线统一验收套件：副作用账本、安全门禁、恢复、Trace 脱敏与回放/trace-to-eval。
 *
 * 约束：
 * - 仅使用 Node 内置模块（node:* / 相对路径）；
 * - 绝不联网、不调用付费模型、不读写用户真实状态；
 * - 每个维度独立子进程执行，TAP 输出逐行解析，退出后释放内存；
 * - skipped / todo / cancelled 必须计入失败分母，并使维度失败（防止通过跳过逃逸）；
 * - 任何子进程失败、超时、零测试或清理残留都会使整体以非零码退出。
 *
 * 用法：
 *   node scripts/okr-ledger-trace-baseline.mjs [--json] [--self-test] [--out <path>]
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const SCHEMA_VERSION = 1;
const SUITE_ID = 'kr3.2-ledger-trace-baseline';

/**
 * 六个验收维度。每个 run 都是一条真实、可复核的离线 Node 测试命令。
 * 说明：
 * - `file` 是仓库相对路径；
 * - `pattern` 是 Node --test-name-pattern 的精确可读子串；
 * - 同一测试若支撑多个维度，会分别在各维度真实运行并计入该维度（不跨维度伪造）。
 */
export const DIMENSIONS = [
  {
    key: 'ledger',
    label: '副作用账本',
    rationale: '验证 ≤5 表约束、操作预留/迁移、防重复写、桌面操作持久化与陈旧账本清理。',
    runs: [
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'state-kernel enforces',
        coverage: 'state-kernel 五表上限、side-effect ledger、re-entrant HITL 与防重复/防漂移既有集成断言。',
        entrypoints: ['mcp/shared/state-kernel.mjs'],
      },
      {
        file: 'mcp/computer_use/test/safety-guard-and-trace.test.mjs',
        pattern: 'reserveDesktopOperation',
        coverage: '桌面操作预留与 ledger 绑定持久化。',
        entrypoints: ['mcp/shared/state-kernel.mjs', 'mcp/computer_use'],
      },
    ],
  },
  {
    key: 'approval',
    label: '审批',
    rationale: '验证 HITL 单守门人、批准/拒绝、票据一次消费、篡改拒绝与过期清理。',
    runs: [
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'aap hub exposes compact',
        coverage: 'Hub 单守门人 HITL、批准后原样携票一次通过、篡改/过期拒绝及策略联动。',
        entrypoints: ['mcp/shared/state-kernel.mjs', 'mcp/hub.mjs'],
      },
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'Top-10 #1/#5/#8/#10',
        coverage: 'stale ledger sweep 对过期审批/隐式操作与显式操作的区分处理。',
        entrypoints: ['mcp/shared/state-kernel.mjs'],
      },
    ],
  },
  {
    key: 'policyDenial',
    label: '策略拒绝',
    rationale: '验证策略门禁对高危动作、自定义 deny、正则校验与策略拒绝结果。',
    runs: [
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'built-in gates',
        coverage: '内置 observation/高危动作门禁与自定义 deny 规则。',
        entrypoints: ['mcp/shared/state-kernel.mjs', 'mcp/hub.mjs'],
      },
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'state-kernel P0/P1',
        coverage: 'POLICY_DENIED、regex 校验与快照/拒绝门禁的 P0/P1 回归。',
        entrypoints: ['mcp/shared/state-kernel.mjs'],
      },
    ],
  },
  {
    key: 'crashRecovery',
    label: '崩溃恢复',
    rationale: '验证损坏库隔离、busy 不误隔离、历史 schema 恢复、跨进程死锁回收与租约 TOCTOU 防护。',
    runs: [
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'state-kernel P0/P1',
        coverage: 'pre-DDL SCHEMA_TOO_NEW、损坏库隔离、busy 不误隔离。',
        entrypoints: ['mcp/shared/state-kernel.mjs'],
      },
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'state-kernel historical schema',
        coverage: '历史 schema 无损升级与备份恢复。',
        entrypoints: ['mcp/shared/state-kernel.mjs'],
      },
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'cross-process lease enforces',
        coverage: '跨进程文件租约互斥与死 PID 锁自动回收。',
        entrypoints: ['mcp/shared/cross-process-lease.mjs'],
      },
      {
        file: 'mcp/shared/exoskeleton.test.mjs',
        pattern: 'Corner-case audit Wave 1',
        coverage: 'lease TOCTOU 防护、续约占锁与空锁宽限期。',
        entrypoints: ['mcp/shared/cross-process-lease.mjs', 'mcp/shared/artifact-gc.mjs'],
      },
    ],
  },
  {
    key: 'traceRedaction',
    label: 'Trace 脱敏',
    rationale: '验证 Trace 参数递归脱敏、凭据/路径/邮箱等敏感字段清除及 trace-to-eval 的 URL/文本脱敏。',
    runs: [
      {
        file: 'mcp/shared/trace-engine.test.mjs',
        pattern: 'sanitizeTraceArgs|trace-engine P1 fixes|redact',
        coverage: 'Trace 参数递归脱敏、P1 全面脱敏与敏感值不落盘。',
        entrypoints: ['mcp/shared/trace-engine.mjs', 'mcp/shared/trace-index.mjs'],
      },
      {
        file: 'tests/okr-ledger-trace-baseline.test.mjs',
        pattern: 'trace-to-eval redacts',
        coverage: 'trace-to-eval 文本/URL 脱敏与零第三方依赖约束。',
        entrypoints: ['mcp/browser_task/benchmarks/trace-to-eval.mjs'],
      },
    ],
  },
  {
    key: 'traceReplayOrTraceToEval',
    label: 'Trace 回放或 trace-to-eval',
    rationale: '验证 Trace 查询/分析/建议与离线回放路径，以及 trace-to-eval 分类、脱敏回放夹具生成。',
    runs: [
      {
        file: 'mcp/shared/trace-engine.test.mjs',
        pattern: 'trace suggestion',
        coverage: 'Trace 引擎查询/分析、建议回放与索引离线路径。',
        entrypoints: ['mcp/shared/trace-engine.mjs', 'mcp/shared/trace-suggestion.mjs', 'mcp/shared/trace-index.mjs'],
      },
      {
        file: 'tests/trace-version-and-optimizations.test.ts',
        pattern: 'trace analyze|trace suggest|empty CLI trace report',
        coverage: 'CLI trace analyze/suggest 离线输出与回放建议。',
        entrypoints: ['src/cli/index.ts', 'mcp/shared/trace-engine.mjs'],
      },
      {
        file: 'tests/okr-ledger-trace-baseline.test.mjs',
        pattern: 'trace-to-eval classifies',
        coverage: 'trace-to-eval 原始事件解析、失败原型分类与脱敏回放夹具。',
        entrypoints: ['mcp/browser_task/benchmarks/trace-to-eval.mjs'],
      },
    ],
  },
];

export function pathExistsSync(target) {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}

/**
 * 解析 Node TAP 输出。
 * 以 TAP 顶层摘要（# tests/# pass/# fail/# cancelled/# skipped/# todo）为权威分母；
 * 同时提取根测试明细，避免把 `1..0` 或无匹配 pattern 时的合成/空输出误当作有效覆盖。
 */
export function parseTapOutput(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const summary = {
    tests: null,
    pass: null,
    fail: null,
    cancelled: null,
    skipped: null,
    todo: null,
    suites: null,
    durationMs: null,
  };
  const planMatches = [];
  const details = [];
  let sawSubtestHeading = false;
  let sawSyntheticFileMarker = false;
  let subtestName = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const plan = line.match(/^(\d+)\.\.(\d+)\s*$/);
    if (plan) {
      planMatches.push({ from: Number(plan[1]), to: Number(plan[2]) });
      continue;
    }
    const summaryMatch = line.match(/^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/);
    if (summaryMatch) {
      const [, key, value] = summaryMatch;
      const numeric = Number(value);
      if (key === 'duration_ms') summary.durationMs = numeric;
      else summary[key] = numeric;
      continue;
    }
    if (/^#\s+Subtest:\s*/.test(line)) {
      sawSubtestHeading = true;
      subtestName = line.replace(/^#\s+Subtest:\s*/, '').trim();
      if (/\.[cm]?[jt]s$/i.test(subtestName)) {
        sawSyntheticFileMarker = true;
      }
      continue;
    }
    const detail = line.match(/^(ok|not ok)\s+(\d+)\s+-\s+(.*)$/);
    if (detail) {
      const [, verdict, number, tail] = detail;
      let name = tail;
      let directive = null;
      const directiveMatch = tail.match(/\s+#\s+(SKIP|TODO)(?:\s+(.*))?$/i);
      if (directiveMatch) {
        directive = directiveMatch[1].toUpperCase();
        name = tail.slice(0, directiveMatch.index).trim();
      }
      details.push({
        verdict,
        number: Number(number),
        name,
        directive,
        skipped: directive === 'SKIP',
        todo: directive === 'TODO',
        subtestName,
      });
      subtestName = null;
    }
  }

  // 仅保留与顶层计划一致的根测试明细；嵌套缩进行不会匹配 detail 正则。
  const detailCount = details.length;
  const planZero = planMatches.some(p => p.to === 0 && p.from === 1);
  const summaryTests = summary.tests ?? 0;
  const summaryTotal = (summary.pass ?? 0) + (summary.fail ?? 0) + (summary.skipped ?? 0)
    + (summary.todo ?? 0) + (summary.cancelled ?? 0);

  // 当 Node 收到只剩空壳文件（例如 pattern 未命中）时，某些平台/版本会合成
  // 一个以测试文件路径命名的顶层节点，并输出 `# tests 1`。把这种节点识别为
  // 零真实测试，而不是把它当作覆盖。使用 subtest 标题判断，而不是只看 `1..0`
  // 或 `tests === 0`。
  const syntheticDetail = details.some(d =>
    /\.[cm]?[jt]s$/i.test(d.subtestName || '') && d.name === d.subtestName);
  sawSyntheticFileMarker = sawSyntheticFileMarker || syntheticDetail;
  const zeroOrSynthetic =
    planZero ||
    sawSyntheticFileMarker ||
    summaryTests === 0 ||
    summaryTotal === 0 ||
    detailCount === 0;

  const counts = {
    tests: summaryTests,
    passed: summary.pass ?? 0,
    fail: summary.fail ?? 0,
    skipped: summary.skipped ?? 0,
    todo: summary.todo ?? 0,
    cancelled: summary.cancelled ?? 0,
    failureDenominator: summaryTests > 0 ? summaryTests : summaryTotal,
    plan: planMatches.at(-1) ?? null,
    detailCount,
    zeroOrSynthetic,
    sawSubtestHeading,
    summaryTotal,
  };

  // 若摘要行缺失但明细存在，用明细回退计算，仍然保留 zeroOrSynthetic 检查。
  if (summary.tests === null && detailCount > 0) {
    counts.tests = detailCount;
    counts.passed = details.filter(d => d.verdict === 'ok' && !d.skipped && !d.todo).length;
    counts.fail = details.filter(d => d.verdict === 'not ok').length;
    counts.skipped = details.filter(d => d.skipped).length;
    counts.todo = details.filter(d => d.todo).length;
    counts.failureDenominator = detailCount;
  }

  if (syntheticDetail || planZero) {
    counts.tests = 0;
    counts.passed = 0;
    counts.fail = 0;
    counts.skipped = 0;
    counts.todo = 0;
    counts.cancelled = 0;
    counts.failureDenominator = 0;
  }

  return {
    counts,
    summary,
    details,
    planMatches,
    zeroOrSynthetic,
    rawLineCount: lines.length,
  };
}

/**
 * 把一次测试执行结果转换为可判定对象。
 * 任一：非零退出、超时、spawn 错误、fail>0、skipped/todo/cancelled>0、tests=0/合成、明细为空 → ok=false。
 */
export function evaluateRun(run, parsed, meta = {}) {
  const counts = parsed?.counts ?? {};
  const exitCode = typeof meta.exitCode === 'number' ? meta.exitCode : null;
  const timedOut = Boolean(meta.timedOut);
  const spawnError = meta.spawnError ? String(meta.spawnError) : null;
  const reasons = [];

  if (spawnError) reasons.push(`spawn_error: ${spawnError}`);
  if (timedOut) reasons.push('timeout');
  if (exitCode === null) reasons.push('missing_exit_code');
  else if (exitCode !== 0) reasons.push(`nonzero_exit: ${exitCode}`);
  if ((counts.fail ?? 0) > 0) reasons.push(`failed_tests: ${counts.fail}`);
  if ((counts.skipped ?? 0) > 0) reasons.push(`skipped_tests_in_failure_denominator: ${counts.skipped}`);
  if ((counts.todo ?? 0) > 0) reasons.push(`todo_tests_in_failure_denominator: ${counts.todo}`);
  if ((counts.cancelled ?? 0) > 0) reasons.push(`cancelled_tests_in_failure_denominator: ${counts.cancelled}`);
  if ((counts.tests ?? 0) === 0) reasons.push('zero_tests');
  if ((counts.failureDenominator ?? 0) === 0) reasons.push('zero_failure_denominator');
  if (parsed?.zeroOrSynthetic) reasons.push('zero_or_synthetic_test_node');
  if ((counts.detailCount ?? 0) === 0) reasons.push('no_root_test_details');
  if (parsed?.details?.some(d => d.directive && /^SKIP|^TODO/i.test(d.directive))
    || parsed?.details?.some(d => /\bSKIP\b|\bTODO\b/i.test(d.name))) {
    // Directive counts are primarily taken from summary; this guards malformed
    // summary rows that omit a directive present in test details.
    const directiveSkipped = parsed.details.filter(d => d.skipped).length;
    const directiveTodo = parsed.details.filter(d => d.todo).length;
    if (directiveSkipped > 0 && counts.skipped === 0) reasons.push(`skipped_test_details_not_in_summary: ${directiveSkipped}`);
    if (directiveTodo > 0 && counts.todo === 0) reasons.push(`todo_test_details_not_in_summary: ${directiveTodo}`);
  }

  const ok = reasons.length === 0;
  return {
    ...run,
    ok,
    status: ok ? 'passed' : (spawnError ? 'spawn-error' : timedOut ? 'timeout'
      : (counts.tests ?? 0) === 0 || parsed?.zeroOrSynthetic || (counts.detailCount ?? 0) === 0 ? 'zero-tests'
        : 'failed'),
    exitCode,
    timedOut,
    spawnError,
    signal: meta.signal ?? null,
    durationMs: meta.durationMs ?? null,
    tests: counts.tests ?? 0,
    passed: counts.passed ?? 0,
    fail: counts.fail ?? 0,
    skipped: counts.skipped ?? 0,
    todo: counts.todo ?? 0,
    cancelled: counts.cancelled ?? 0,
    failureDenominator: counts.failureDenominator ?? 0,
    testDetails: parsed?.details ?? [],
    tap: {
      tests: counts.tests ?? 0,
      pass: counts.passed ?? 0,
      fail: counts.fail ?? 0,
      skipped: counts.skipped ?? 0,
      todo: counts.todo ?? 0,
      cancelled: counts.cancelled ?? 0,
      plan: counts.plan,
      detailCount: counts.detailCount ?? 0,
      zeroOrSynthetic: Boolean(parsed?.zeroOrSynthetic),
    },
    failureReasons: reasons,
  };
}

/**
 * 清理结果检查：目标路径仍存在即记为残留并判失败。
 */
export function evaluateCleanup(target, residuePaths = [], removeError = null) {
  const normalized = [...new Set((residuePaths || []).filter(Boolean))];
  if (pathExistsSync(target)) normalized.unshift(target);
  const uniqueResidue = [...new Set(normalized)];
  let error = null;
  if (removeError) error = String(removeError?.message || removeError);
  return {
    tempRoot: target,
    removed: uniqueResidue.length === 0,
    residueCount: uniqueResidue.length,
    residuePaths: uniqueResidue.slice(0, 20),
    error,
    ok: uniqueResidue.length === 0 && !error,
  };
}

export function buildTotals(dimensions) {
  const totals = {
    dimensions: dimensions.length,
    tests: 0,
    passed: 0,
    fail: 0,
    skipped: 0,
    todo: 0,
    cancelled: 0,
    failureDenominator: 0,
  };
  for (const dimension of dimensions) {
    for (const key of ['tests', 'passed', 'fail', 'skipped', 'todo', 'cancelled', 'failureDenominator']) {
      totals[key] += Number(dimension[key] || 0);
    }
  }
  return totals;
}

export function decideOverall(dimensions, cleanup, selfTestResult = null) {
  const reasons = [];
  if (!Array.isArray(dimensions) || dimensions.length === 0) reasons.push('no_dimensions');
  for (const dimension of dimensions || []) {
    if (!dimension.ok) reasons.push(`dimension_failed: ${dimension.key || 'unknown'}`);
    if (!dimension.runs || dimension.runs.length === 0) reasons.push(`dimension_no_runs: ${dimension.key || 'unknown'}`);
    if ((dimension.tests || 0) === 0) reasons.push(`dimension_zero_tests: ${dimension.key || 'unknown'}`);
  }
  if (!cleanup?.ok) reasons.push('cleanup_residue');
  if (selfTestResult && !selfTestResult.ok) reasons.push('self_test_failed');
  return { ok: reasons.length === 0, reasons };
}

function nodeTestArgs(file, pattern, major) {
  const args = ['--test'];
  if (major >= 24) args.push('--test-isolation=none');
  args.push('--test-reporter=tap');
  if (pattern) args.push(`--test-name-pattern=${pattern}`);
  args.push(file);
  return args;
}

function runOneTest(run, env, timeoutMs = 120_000) {
  const started = Date.now();
  const major = Number.parseInt(process.versions.node.split('.')[0], 10) || 0;
  const args = nodeTestArgs(run.file, run.pattern, major);
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;
  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  const parsed = parseTapOutput(stdout || stderr);
  const evaluated = evaluateRun(run, parsed, {
    exitCode: typeof res.status === 'number' ? res.status : null,
    signal: res.signal ?? null,
    timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
    spawnError: res.error && res.error.code !== 'ETIMEDOUT' ? res.error.message : null,
    durationMs,
  });
  const compactOutputTail = (stdout || stderr).slice(-4000);
  return {
    ...evaluated,
    args,
    command: `node ${args.join(' ')}`,
    stderrTail: stderr.slice(-2000),
    stdoutTail: compactOutputTail,
  };
}

export async function runBaseline(options = {}) {
  const startedAt = new Date().toISOString();
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-okr-ledger-trace-'));
  const tempHome = join(tempRoot, 'home');
  const tempState = join(tempRoot, 'state');
  const tempData = join(tempRoot, 'data');
  await mkdir(tempHome, { recursive: true });
  await mkdir(tempState, { recursive: true });
  await mkdir(tempData, { recursive: true });

  const env = {
    ...process.env,
    TMP: tempRoot,
    TEMP: tempRoot,
    TMPDIR: tempRoot,
    AAP_DATA_DIR: tempData,
  };
  // 关键：不要注入指向固定路径的 AAP_STATE_DB / AAP_BROWSER_TASK_CONFIG /
  // AAP_COMPUTER_USE_CONFIG。测试会用自己的 AAP_DATA_DIR 隔离数据；这些更高优先级
  // 的覆盖变量若继承下来，会让测试绕过自己的临时目录并造成跨用例状态串扰。
  delete env.AAP_STATE_DB;
  delete env.AAP_BROWSER_TASK_CONFIG;
  delete env.AAP_COMPUTER_USE_CONFIG;

  const dimensionResults = [];
  const runs = [];
  let cleanup = null;
  let removeError = null;
  try {
    for (const dimension of DIMENSIONS) {
      const dimRuns = [];
      for (const runSpec of dimension.runs) {
        const result = runOneTest(runSpec, env, options.timeoutMs ?? 120_000);
        dimRuns.push(result);
        runs.push(result);
      }
      const dimTests = dimRuns.reduce((sum, r) => sum + r.tests, 0);
      const dimPassed = dimRuns.reduce((sum, r) => sum + r.passed, 0);
      const dimFail = dimRuns.reduce((sum, r) => sum + r.fail, 0);
      const dimSkipped = dimRuns.reduce((sum, r) => sum + r.skipped, 0);
      const dimTodo = dimRuns.reduce((sum, r) => sum + r.todo, 0);
      const dimCancelled = dimRuns.reduce((sum, r) => sum + r.cancelled, 0);
      const dimDenominator = dimRuns.reduce((sum, r) => sum + r.failureDenominator, 0);
      const escapeCount = dimSkipped + dimTodo + dimCancelled;
      const dimOk = dimRuns.length > 0
        && dimRuns.every(r => r.ok)
        && dimTests > 0
        && dimFail === 0
        && escapeCount === 0
        && dimDenominator === dimTests;
      dimensionResults.push({
        key: dimension.key,
        label: dimension.label,
        rationale: dimension.rationale,
        ok: dimOk,
        status: dimOk ? 'passed' : (dimTests === 0 ? 'zero-tests' : escapeCount > 0 ? 'escaped' : 'failed'),
        tests: dimTests,
        passed: dimPassed,
        fail: dimFail,
        skipped: dimSkipped,
        todo: dimTodo,
        cancelled: dimCancelled,
        failureDenominator: dimDenominator,
        escapeCount,
        exitCode: dimRuns.every(r => r.exitCode === 0) ? 0 : (dimRuns.find(r => r.exitCode !== 0)?.exitCode ?? 1),
        coverageEvidence: dimension.runs.map((spec, index) => ({
          file: spec.file,
          pattern: spec.pattern,
          coverage: spec.coverage,
          entrypoints: spec.entrypoints,
          invoked: dimRuns[index].command,
          testNames: dimRuns[index].testDetails.map(d => d.name),
          exitCode: dimRuns[index].exitCode,
          tests: dimRuns[index].tests,
          passed: dimRuns[index].passed,
          fail: dimRuns[index].fail,
          skipped: dimRuns[index].skipped,
          todo: dimRuns[index].todo,
          cancelled: dimRuns[index].cancelled,
          failureDenominator: dimRuns[index].failureDenominator,
        })),
        runs: dimRuns,
      });
    }
  } finally {
    try {
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      removeError = error;
    }
    cleanup = evaluateCleanup(tempRoot, [], removeError);
  }

  const totals = buildTotals(dimensionResults);
  const decision = decideOverall(dimensionResults, cleanup);
  const report = {
    schemaVersion: SCHEMA_VERSION,
    suiteId: SUITE_ID,
    generatedAt: startedAt,
    finishedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    offline: true,
    networkCalls: 0,
    paidModelCalls: 0,
    ok: decision.ok,
    exitCode: decision.ok ? 0 : 1,
    failureReasons: decision.reasons,
    acceptanceDimensions: dimensionResults,
    totals,
    runs,
    cleanup,
    residualRisks: [
      '离线基线仅验证本地确定性逻辑与夹具，不等同于真实浏览器、桌面、模型或外部服务端到端验收。',
      '当前环境未安装根 node_modules（缺少 typescript 等开发依赖）时，不纳入依赖第三方包的测试；这些测试需在安装依赖后另行验证。',
      'mcp/shared/exoskeleton.test.mjs 全量包含需要第三方包与稳定超时环境的用例，本基线只运行已确认可离线、无第三方依赖的精确子集。',
    ],
    notes: [
      '每个维度都要求 tests > 0、failureDenominator === tests、fail/skipped/todo/cancelled 均为 0、退出码为 0。',
      'skipped/todo/cancelled 显式计入失败分母，任意一个大于 0 即触发整体非零退出，防止通过跳过逃逸。',
      '临时目录仅位于系统临时目录下独立 aap-okr-ledger-trace-* 根目录；清理后仍存在任何项即记录 residue 并失败。',
    ],
  };
  return report;
}

/**
 * 自检：不运行外部测试，仅用合成 TAP/结果验证防逃逸逻辑。
 */
export function runSelfTest() {
  const cases = [];
  const record = (name, ok, detail) => cases.push({ name, ok: Boolean(ok), detail });

  const passTap = [
    'TAP version 13',
    '# Subtest: alpha passes',
    'ok 1 - alpha passes',
    '  ---',
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ].join('\n');
  const passParsed = parseTapOutput(passTap);
  record('parse passing TAP counts', passParsed.counts.tests === 1 && passParsed.counts.passed === 1 && passParsed.counts.failureDenominator === 1);
  record('evaluate passing run', evaluateRun({}, passParsed, { exitCode: 0 }).ok === true);

  const escapedTap = [
    'TAP version 13',
    '# Subtest: alpha passes',
    'ok 1 - alpha passes',
    '# Subtest: beta skipped',
    'ok 2 - beta skipped # SKIP because',
    '# Subtest: gamma todo',
    'ok 3 - gamma todo # TODO later',
    '1..3',
    '# tests 3',
    '# pass 1',
    '# fail 0',
    '# cancelled 1',
    '# skipped 1',
    '# todo 1',
  ].join('\n');
  const escapedParsed = parseTapOutput(escapedTap);
  const escapedEval = evaluateRun({}, escapedParsed, { exitCode: 0 });
  record('skipped/todo/cancelled count in denominator', escapedParsed.counts.failureDenominator === 3 && escapedParsed.counts.skipped === 1 && escapedParsed.counts.todo === 1 && escapedParsed.counts.cancelled === 1);
  record('skipped/todo/cancelled force failure', escapedEval.ok === false && escapedEval.failureReasons.some(r => r.includes('skipped_tests_in_failure_denominator')) && escapedEval.failureReasons.some(r => r.includes('todo_tests_in_failure_denominator')) && escapedEval.failureReasons.some(r => r.includes('cancelled_tests_in_failure_denominator')));

  const failTap = passTap.replace('# fail 0', '# fail 1').replace('# pass 1', '# pass 0').replace('ok 1 - alpha passes', 'not ok 1 - alpha fails');
  const failEval = evaluateRun({}, parseTapOutput(failTap), { exitCode: 1 });
  record('failed test forces failure', failEval.ok === false && failEval.failureReasons.some(r => r.includes('failed_tests')));

  const zeroTap = 'TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  const zeroParsed = parseTapOutput(zeroTap);
  record('zero TAP is rejected', evaluateRun({}, zeroParsed, { exitCode: 0 }).ok === false && zeroParsed.zeroOrSynthetic === true);

  const syntheticTap = 'TAP version 13\n# Subtest: tests/demo.test.mjs\nok 1 - tests/demo.test.mjs\n1..1\n# tests 1\n# pass 1\n# fail 0\n';
  const syntheticParsed = parseTapOutput(syntheticTap);
  record('synthetic file test node is rejected', evaluateRun({}, syntheticParsed, { exitCode: 0 }).ok === false);
  record('synthetic file node is normalized to zero tests', syntheticParsed.counts.tests === 0 && syntheticParsed.counts.failureDenominator === 0);

  const skippedDetailsTap = [
    'TAP version 13',
    '# Subtest: beta skipped',
    'ok 2 - beta skipped # SKIP because',
    '1..2',
    '# tests 2',
    '# pass 2',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ].join('\n');
  record('SKIP in details cannot be hidden by summary', evaluateRun({}, parseTapOutput(skippedDetailsTap), { exitCode: 0 }).ok === false);

  record('nonzero exit forces failure', evaluateRun({}, passParsed, { exitCode: 2 }).ok === false);
  record('timeout forces failure', evaluateRun({}, passParsed, { exitCode: 0, timedOut: true }).ok === false);
  record('spawn error forces failure', evaluateRun({}, passParsed, { exitCode: null, spawnError: 'ENOENT' }).ok === false);

  const fakeRoot = join(tmpdir(), `aap-okr-self-test-${process.pid}-${Date.now()}`);
  const clean = evaluateCleanup(fakeRoot, [], null);
  record('absent temp root is clean', clean.ok === true && clean.residueCount === 0);
  const dirty = evaluateCleanup(fakeRoot, [join(fakeRoot, 'leftover.txt')], null);
  record('residue forces failure', dirty.ok === false && dirty.residueCount === 1);

  const syntheticDimensions = [
    { key: 'a', ok: true, tests: 1, runs: [1] },
    { key: 'b', ok: true, tests: 1, runs: [1] },
  ];
  record('all dimensions and clean cleanup pass', decideOverall(syntheticDimensions, clean).ok === true);
  record('failed dimension fails overall', decideOverall([{ key: 'a', ok: false, tests: 1, runs: [1] }], clean).ok === false);
  record('cleanup residue fails overall', decideOverall(syntheticDimensions, dirty).ok === false);

  const ok = cases.every(c => c.ok);
  return {
    ok,
    total: cases.length,
    passed: cases.filter(c => c.ok).length,
    failed: cases.filter(c => !c.ok).length,
    cases,
  };
}

function parseCliArgs(argv) {
  const options = { json: false, selfTest: false, out: null, timeoutMs: 120_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out 需要文件路径');
      options.out = value;
      i += 1;
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function printHumanSummary(report) {
  console.log(`KR3.2 离线验收基线: ${report.ok ? 'PASS' : 'FAIL'} (exit ${report.exitCode})`);
  console.log(`维度 ${report.totals.dimensions} | 测试 ${report.totals.tests} | 通过 ${report.totals.passed} | 失败 ${report.totals.fail} | 跳过 ${report.totals.skipped} | todo ${report.totals.todo} | cancelled ${report.totals.cancelled} | 分母 ${report.totals.failureDenominator}`);
  for (const d of report.acceptanceDimensions) {
    console.log(`- ${d.key} [${d.status}] tests=${d.tests} pass?=${d.tests - d.fail - d.skipped - d.todo - d.cancelled} fail=${d.fail} skipped=${d.skipped} todo=${d.todo} cancelled=${d.cancelled} denom=${d.failureDenominator} exit=${d.exitCode}`);
  }
  if (report.cleanup) console.log(`cleanup: removed=${report.cleanup.removed} residue=${report.cleanup.residueCount}`);
  if (!report.ok) console.log(`failureReasons: ${report.failureReasons.join('; ')}`);
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log('用法: node scripts/okr-ledger-trace-baseline.mjs [--json] [--self-test] [--out <path>]');
    return;
  }

  if (options.selfTest) {
    const selfTest = runSelfTest();
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      suiteId: `${SUITE_ID}-self-test`,
      generatedAt: new Date().toISOString(),
      ok: selfTest.ok,
      exitCode: selfTest.ok ? 0 : 1,
      selfTest,
    };
    if (options.json) console.log(JSON.stringify(payload, null, 2));
    else console.log(`self-test: ${selfTest.ok ? 'PASS' : 'FAIL'} (${selfTest.passed}/${selfTest.total})`);
    if (options.out) {
      await mkdir(dirname(resolve(options.out)), { recursive: true });
      await writeFile(resolve(options.out), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
    process.exitCode = selfTest.ok ? 0 : 1;
    return;
  }

  const report = await runBaseline({ timeoutMs: options.timeoutMs });
  if (options.out) {
    await mkdir(dirname(resolve(options.out)), { recursive: true });
    await writeFile(resolve(options.out), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printHumanSummary(report);
  process.exitCode = report.ok ? 0 : 1;
}

const isEntryPoint = (() => {
  try {
    return process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  main().catch(error => {
    console.error(`KR3.2 基线运行异常: ${error?.stack || error}`);
    process.exitCode = 1;
  });
}
