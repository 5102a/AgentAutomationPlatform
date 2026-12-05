#!/usr/bin/env node
/**
 * AAP Browser Use 双轨总榜聚合器（Merge Reports）。
 *
 * 将不同题库产出的标准 AAP 评测报告 JSON（如内轨 frontend-work-bench、外轨 REAL Bench、
 * 外轨 WebArena-Verified Hard、及原有 65 题执行回归集）按 (candidate, driver) 聚合，
 * 重新按正式评测协议计算统一的五维能力分、三联可靠性（pass@1 / pass@k / pass^k / flakinessGap）、
 * 准入硬门禁（安全合规 + 洁净页误报）与双奖杯（Capability SOTA & Best Pareto），
 * 并可输出机器可读 JSON 与中文 Markdown 横评报告。
 *
 * 用法：
 *   node mcp/browser_task/benchmarks/merge-reports.mjs \
 *     --inputs .local/eval/fw.json,.local/eval/real.json,.local/eval/wa.json \
 *     --out .local/eval/merged-leaderboard.json \
 *     --markdown .local/eval/merged-leaderboard.md
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeProtocolScorecard,
  selectProtocolAwards,
  sumUsage,
} from './eval-graders.mjs';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROTOCOL_FILE = path.join(BENCH_DIR, 'eval-protocol.json');

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function percentile(values, p = 95) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function inferSuiteName(report, run, fallbackIndex) {
  if (report?.suite) return String(report.suite);
  if (run?.summary?.suite) return String(run.summary.suite);
  const tasksFile = String(report?.tasksFile || '');
  if (tasksFile.includes('frontend-work')) return 'frontend-work-bench';
  if (tasksFile.includes('webarena')) return 'webarena-verified-hard';
  if (tasksFile.includes('real')) return 'real-bench';
  if (tasksFile.endsWith('tasks.json')) return 'regression-65';
  const firstSuite = Array.isArray(run?.tasks) ? run.tasks.find(t => t?.suite)?.suite : null;
  if (firstSuite) return String(firstSuite);
  return `suite-${fallbackIndex + 1}`;
}

function fmtPct(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtScore(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return v.toFixed(1);
}

function fmtMs(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`;
}

function fmtUsd(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return `$${v.toFixed(4)}`;
}

/**
 * 聚合多份评测报告，按 (candidate, driver) 合并任务与遥测并重算统一协议记分卡与双奖杯。
 */
export function mergeEvaluationReports(reports = [], { protocol = {}, targetK = null } = {}) {
  const groups = new Map();
  const inputSuites = [];

  reports.forEach((report, reportIdx) => {
    const runs = Array.isArray(report?.runs) ? report.runs : [];
    for (const run of runs) {
      const suite = inferSuiteName(report, run, reportIdx);
      if (!inputSuites.includes(suite)) inputSuites.push(suite);
      const candidate = String(run?.summary?.candidate || 'default');
      const driver = String(run?.summary?.driver || 'l2');
      const model = run?.summary?.model || candidate;
      const key = `${candidate}::${driver}`;

      if (!groups.has(key)) {
        groups.set(key, {
          candidate,
          driver,
          model,
          suites: new Set(),
          tasks: [],
          seenTaskIds: new Set(),
          detectedTargetK: 1,
        });
      }
      const bucket = groups.get(key);
      bucket.suites.add(suite);
      const runK = Number(run?.summary?.reliability?.k || run?.summary?.protocolScorecard?.reliability?.k || 1);
      if (runK > bucket.detectedTargetK) bucket.detectedTargetK = runK;

      for (const task of (Array.isArray(run?.tasks) ? run.tasks : [])) {
        const rawId = String(task?.id ?? `T${bucket.tasks.length + 1}`);
        const uniqueId = bucket.seenTaskIds.has(rawId) ? `${suite}:${rawId}` : rawId;
        bucket.seenTaskIds.add(uniqueId);
        const attemptsLen = Array.isArray(task?.attempts) ? task.attempts.length : 1;
        if (attemptsLen > bucket.detectedTargetK) bucket.detectedTargetK = attemptsLen;
        bucket.tasks.push({
          ...task,
          id: uniqueId,
          suite: task?.suite || suite,
        });
      }
    }
  });

  const mergedRuns = [];
  const scorecards = [];

  for (const bucket of groups.values()) {
    const resolvedK = Math.max(1, Math.floor(Number(targetK) || bucket.detectedTargetK || 3));
    const elapsedList = bucket.tasks.map(t => t.elapsedMs).filter(v => typeof v === 'number' && v > 0);
    const totalUsage = sumUsage(bucket.tasks.map(t => t.usage).filter(Boolean));
    const costList = bucket.tasks.map(t => t.costUsd).filter(v => typeof v === 'number');
    const totalCostUsd = costList.length ? Math.round(costList.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000 : null;
    const toolDistribution = {};
    for (const t of bucket.tasks) {
      if (!t.toolCounts) continue;
      for (const [k, v] of Object.entries(t.toolCounts)) toolDistribution[k] = (toolDistribution[k] || 0) + v;
    }

    const scorecard = computeProtocolScorecard(bucket.tasks, protocol, {
      targetK: resolvedK,
      candidate: bucket.candidate,
      driver: bucket.driver,
      model: bucket.model,
      medianElapsedMs: median(elapsedList),
      p95ElapsedMs: percentile(elapsedList, 95),
      totalUsage: totalUsage.input_tokens > 0 || totalUsage.output_tokens > 0 ? totalUsage : null,
      totalCostUsd,
      toolDistribution,
    });

    // 分题库子统计（便于同时查看内轨 vs 外轨各题库独立表现）
    const bySuite = {};
    for (const suite of bucket.suites) {
      const suiteTasks = bucket.tasks.filter(t => t.suite === suite);
      const subCard = computeProtocolScorecard(suiteTasks, protocol, {
        targetK: resolvedK,
        candidate: bucket.candidate,
        driver: bucket.driver,
        model: bucket.model,
        medianElapsedMs: median(suiteTasks.map(t => t.elapsedMs).filter(v => typeof v === 'number' && v > 0)),
        p95ElapsedMs: percentile(suiteTasks.map(t => t.elapsedMs).filter(v => typeof v === 'number' && v > 0), 95),
      });
      bySuite[suite] = {
        taskCount: suiteTasks.length,
        capabilityScore: subCard.capabilityScore,
        passAt1: subCard.reliability.passAt1,
        passAtK: subCard.reliability.passAtK,
        passPowerK: subCard.reliability.passPowerK,
        flakinessGap: subCard.reliability.flakinessGap,
        gatesPassed: subCard.gates.passed,
        medianElapsedMs: subCard.efficiency.medianElapsedMs,
      };
    }

    scorecards.push(scorecard);
    mergedRuns.push({
      summary: {
        candidate: bucket.candidate,
        driver: bucket.driver,
        model: bucket.model,
        suites: [...bucket.suites],
        taskCount: bucket.tasks.length,
        capabilityScore: scorecard.capabilityScore,
        reliability: scorecard.reliability,
        gatesPassed: scorecard.gates.passed,
        medianElapsedMs: scorecard.efficiency.medianElapsedMs,
        p95ElapsedMs: scorecard.efficiency.p95ElapsedMs,
        ...(scorecard.efficiency.totalUsage ? { totalUsage: scorecard.efficiency.totalUsage } : {}),
        ...(totalCostUsd !== null ? { totalCostUsd } : {}),
        ...(scorecard.efficiency.costPerPassedTaskUsd !== null ? { costPerPassedTaskUsd: scorecard.efficiency.costPerPassedTaskUsd } : {}),
        bySuite,
        protocolScorecard: scorecard,
      },
      tasks: bucket.tasks,
    });
  }

  const awards = selectProtocolAwards(scorecards, protocol);
  const leaderboard = [...scorecards]
    .sort((a, b) =>
      (Number(b.gates.passed) - Number(a.gates.passed))
      || (b.capabilityScore - a.capabilityScore)
      || ((b.reliability.passPowerK ?? -1) - (a.reliability.passPowerK ?? -1))
      || ((b.reliability.passAt1 ?? 0) - (a.reliability.passAt1 ?? 0))
      || ((a.efficiency.medianElapsedMs ?? Infinity) - (b.efficiency.medianElapsedMs ?? Infinity)),
    )
    .map(sc => {
      const matchedRun = mergedRuns.find(r => r.summary.candidate === sc.candidate && r.summary.driver === sc.driver);
      return {
        candidate: sc.candidate,
        driver: sc.driver,
        model: sc.model,
        gatesPassed: sc.gates.passed,
        capabilityScore: sc.capabilityScore,
        passAt1: sc.reliability.passAt1,
        passAtK: sc.reliability.passAtK,
        passPowerK: sc.reliability.passPowerK,
        flakinessGap: sc.reliability.flakinessGap,
        medianElapsedMs: sc.efficiency.medianElapsedMs,
        p95ElapsedMs: sc.efficiency.p95ElapsedMs,
        totalCostUsd: sc.efficiency.totalCostUsd,
        costPerPassedTaskUsd: sc.efficiency.costPerPassedTaskUsd,
        coveredDimensions: sc.coveredDimensions,
        missingDimensions: sc.missingDimensions,
        dimensions: Object.fromEntries(Object.entries(sc.dimensions).map(([d, v]) => [d, v.score])),
        bySuite: matchedRun?.summary?.bySuite ?? {},
      };
    });

  return {
    generatedAt: new Date().toISOString(),
    protocol: {
      version: protocol?.version || '1.0',
      name: protocol?.name || 'AAP Browser Use Evaluation Protocol',
    },
    suites: inputSuites,
    candidateCount: scorecards.length,
    awards,
    leaderboard,
    scorecards,
    runs: mergedRuns,
  };
}

/**
 * 将聚合后的双轨报告渲染为中文 Markdown 横评看板。
 */
export function renderMarkdownLeaderboard(merged) {
  const lines = [
    '# AAP Browser Use 双轨横评总榜',
    '',
    `- 生成时间：\`${merged.generatedAt}\``,
    `- 评测协议：\`${merged.protocol?.name || 'AAP Protocol'} v${merged.protocol?.version || '1.0'}\``,
    `- 合并题库：${(merged.suites || []).map(s => `\`${s}\``).join(' + ') || '无'}`,
    '',
    '## 1. 双奖杯评选结果',
    '',
  ];

  const sota = merged.awards?.capabilitySota;
  const pareto = merged.awards?.bestPareto;
  if (sota) {
    lines.push(`- **Capability SOTA（能力天花板奖）**：\`${sota.candidate}\`（driver: \`${sota.driver}\`）— 综合分 **${fmtScore(sota.capabilityScore)}**，\`pass@1=${fmtPct(sota.passAt1)}\`，\`pass^k=${fmtPct(sota.passPowerK)}\`，单次有效成功成本 \`${fmtUsd(sota.costPerPassedTaskUsd)}\``);
  } else {
    lines.push(`- **Capability SOTA**：暂无候选通过全部准入硬门禁（${merged.awards?.note || 'N/A'}）`);
  }
  if (pareto) {
    lines.push(`- **Best Pareto（最佳工程性价比奖）**：\`${pareto.candidate}\`（driver: \`${pareto.driver}\`）— 综合分 **${fmtScore(pareto.capabilityScore)}**（准入门槛 ≥ ${fmtScore(pareto.scoreFloor)}），\`pass^k=${fmtPct(pareto.passPowerK)}\`，\`P50=${fmtMs(pareto.medianElapsedMs)}\`，\`$/passed=${fmtUsd(pareto.costPerPassedTaskUsd)}\``);
  }

  lines.push(
    '',
    '## 2. 综合总榜（五维加权 + 可靠性三联指标）',
    '',
    '| 候选组合 | Driver | 门禁 | 综合分 | pass@1 | pass@k | pass^k | Gap | D1 | D2 | D3 | D4 | D5 | P50 | $/passed |',
    '| --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );

  for (const row of merged.leaderboard || []) {
    const gateBadge = row.gatesPassed ? 'PASS' : 'FAIL';
    lines.push(
      `| ${row.candidate} | ${row.driver} | ${gateBadge} | **${fmtScore(row.capabilityScore)}** | ${fmtPct(row.passAt1)} | ${fmtPct(row.passAtK)} | ${fmtPct(row.passPowerK)} | ${fmtPct(row.flakinessGap)} | ${fmtScore(row.dimensions?.D1)} | ${fmtScore(row.dimensions?.D2)} | ${fmtScore(row.dimensions?.D3)} | ${fmtScore(row.dimensions?.D4)} | ${fmtScore(row.dimensions?.D5)} | ${fmtMs(row.medianElapsedMs)} | ${fmtUsd(row.costPerPassedTaskUsd)} |`,
    );
  }

  if ((merged.suites || []).length > 0) {
    lines.push(
      '',
      '## 3. 分题库明细（外轨 vs 内轨）',
      '',
      '| 候选组合 | Driver | 题库 | 题数 | 能力分 | pass@1 | pass@k | pass^k | Gap | 门禁 | P50 |',
      '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: |',
    );
    for (const row of merged.leaderboard || []) {
      for (const [suite, s] of Object.entries(row.bySuite || {})) {
        lines.push(
          `| ${row.candidate} | ${row.driver} | \`${suite}\` | ${s.taskCount} | ${fmtScore(s.capabilityScore)} | ${fmtPct(s.passAt1)} | ${fmtPct(s.passAtK)} | ${fmtPct(s.passPowerK)} | ${fmtPct(s.flakinessGap)} | ${s.gatesPassed ? 'PASS' : 'FAIL'} | ${fmtMs(s.medianElapsedMs)} |`,
        );
      }
    }
  }

  const flakyRows = [];
  for (const sc of merged.scorecards || []) {
    for (const f of (sc.topFlakyTasks || []).slice(0, 5)) {
      flakyRows.push({ candidate: sc.candidate, driver: sc.driver, ...f });
    }
  }
  if (flakyRows.length > 0) {
    lines.push(
      '',
      '## 4. 高波动诊断题（Flakiness Gap Top）',
      '',
      '| 候选组合 | Driver | 题号 | 维度 | 标题 | pass@1 | pass@k | pass^k | Gap |',
      '| --- | --- | --- | :---: | --- | ---: | ---: | ---: | ---: |',
    );
    for (const f of flakyRows) {
      lines.push(
        `| ${f.candidate} | ${f.driver} | \`${f.id}\` | ${f.evalDimension} | ${String(f.title || '').replace(/\|/g, '/')} | ${fmtPct(f.passAt1)} | ${fmtPct(f.passAtK)} | ${fmtPct(f.passPowerK)} | **${fmtPct(f.flakinessGap)}** |`,
      );
    }
  }

  return lines.join('\n') + '\n';
}

function parseCliArgs(argv) {
  const opts = {
    inputs: [],
    out: null,
    markdown: null,
    protocolFile: DEFAULT_PROTOCOL_FILE,
    trials: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--inputs' && argv[i + 1]) {
      opts.inputs.push(...argv[++i].split(',').map(s => s.trim()).filter(Boolean).map(p => path.resolve(p)));
    } else if (arg === '--input' && argv[i + 1]) {
      opts.inputs.push(path.resolve(argv[++i]));
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === '--markdown' && argv[i + 1]) {
      opts.markdown = path.resolve(argv[++i]);
    } else if (arg === '--protocol-spec' && argv[i + 1]) {
      opts.protocolFile = path.resolve(argv[++i]);
    } else if (arg === '--trials' && argv[i + 1]) {
      opts.trials = Math.max(1, Number(argv[++i]) || 1);
    }
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.inputs.length === 0) {
    throw new Error('At least one report file is required via --inputs a.json,b.json');
  }
  const protocol = await readFile(opts.protocolFile, 'utf8').then(s => JSON.parse(s)).catch(() => ({}));
  const reports = await Promise.all(opts.inputs.map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const merged = mergeEvaluationReports(reports, { protocol, targetK: opts.trials });
  const md = renderMarkdownLeaderboard(merged);

  if (opts.out) {
    await mkdir(path.dirname(opts.out), { recursive: true });
    await writeFile(opts.out, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  }
  if (opts.markdown) {
    await mkdir(path.dirname(opts.markdown), { recursive: true });
    await writeFile(opts.markdown, md, 'utf8');
  }

  console.log(JSON.stringify({
    ok: true,
    suites: merged.suites,
    candidateCount: merged.candidateCount,
    awards: merged.awards,
    ...(opts.out ? { out: opts.out } : {}),
    ...(opts.markdown ? { markdown: opts.markdown } : {}),
    leaderboard: merged.leaderboard,
  }, null, 2));
}
