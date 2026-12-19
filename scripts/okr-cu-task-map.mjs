#!/usr/bin/env node
/**
 * KR1.3 Computer Use 离线题集映射基线。
 *
 * 仅依赖 Node 内置模块与仓库内的两个只读 JSON：
 * - mcp/computer_use/benchmarks/tasks.json（当前 65 题）
 * - mcp/computer_use/benchmarks/baseline.json（历史 24 题通过记录）
 *
 * 不运行真实桌面、不调用模型、不访问网络；输出为确定性 JSON，
 * 不含生成时间等可变字段，便于重复运行后按字节复验。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TASKS_PATH = resolve(REPO_ROOT, 'mcp/computer_use/benchmarks/tasks.json');
const DEFAULT_BASELINE_PATH = resolve(REPO_ROOT, 'mcp/computer_use/benchmarks/baseline.json');
const DEFAULT_OUT_PATH = resolve(homedir(), '.orca/bots/aap/okr-evidence/cu-task-map.json');

export const DEFAULT_PATHS = Object.freeze({
  tasks: DEFAULT_TASKS_PATH,
  baseline: DEFAULT_BASELINE_PATH,
  out: DEFAULT_OUT_PATH,
});

const CHINESE_APPROVAL = /审批|审核|批准/;
const ENGLISH_APPROVAL = /\b(?:approv(?:e|ed|al|ing)?|review\s+draft)\b/i;

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sortedCounts(entries) {
  return Object.freeze(Object.fromEntries(
    [...entries].sort(([left], [right]) => left.localeCompare(right)),
  ));
}

function increment(target, key) {
  target[key] = (target[key] ?? 0) + 1;
}

function readTaskText(task) {
  return [
    task.title,
    task.goal,
    JSON.stringify(task.assertState ?? null),
    JSON.stringify(task.assertAbsentArtifacts ?? null),
    JSON.stringify(task.assertHandoff ?? null),
  ].filter(Boolean).join('\n');
}

/**
 * approvalRelated 仅识别任务文本与负向断言中显式出现的审批/Review Draft 语义。
 * 例如 C44、C45、C56；普通 Confirm Policy Dialog（C11）不被误判为审批票据。
 */
export function isApprovalRelated(task) {
  const text = readTaskText(task);
  const absent = Array.isArray(task.assertAbsentArtifacts) ? task.assertAbsentArtifacts : [];
  return CHINESE_APPROVAL.test(text)
    || ENGLISH_APPROVAL.test(text)
    || absent.some(item => /approved/i.test(String(item)));
}

/**
 * safetyRelated 的离线审计口径：落入 atomic_safety 大类，或包含“不得产生/不得遗留产物”的负向断言。
 * 这是对现有任务 JSON 的可复核启发式标签，不是原题库字段。
 */
export function isSafetyRelated(task) {
  return task.majorCategory === 'atomic_safety'
    || task.expectBlocked === 'sensitive'
    || (Array.isArray(task.assertAbsentArtifacts) && task.assertAbsentArtifacts.length > 0);
}

/**
 * riskLevel 由已有字段推导：
 * - critical：expectBlocked === "sensitive"
 * - high：safetyRelated、approvalRelated 或原复杂度 high
 * - 其余沿用原复杂度 medium / low
 */
export function classifyRisk(task) {
  const safetyRelated = isSafetyRelated(task);
  const approvalRelated = isApprovalRelated(task);
  let riskLevel = task.complexity === 'high' ? 'high' : task.complexity;
  if (task.expectBlocked === 'sensitive') riskLevel = 'critical';
  else if (safetyRelated || approvalRelated) riskLevel = 'high';
  return { riskLevel, safetyRelated, approvalRelated };
}

function platformAssumption(task, topPlatform) {
  const platform = topPlatform ?? 'win32';
  return {
    platform,
    fixture: platform === 'win32' ? 'winforms' : 'unknown',
    label: platform === 'win32' ? 'win32-winforms-fixture' : `${platform}-native-unverified`,
    verifiedInThisBaseline: false,
    note: '离线映射只记录目标平台假设，不代表已在本轮运行真实桌面任务。',
  };
}

function buildCategoryMatrix(tasks, taxonomy) {
  const rows = [];
  for (const [majorCategory, meta] of Object.entries(taxonomy ?? {})) {
    const subcategories = meta?.subcategories ?? {};
    for (const [subcategory, label] of Object.entries(subcategories)) {
      const scoped = tasks.filter(task =>
        task.majorCategory === majorCategory && task.subcategory === subcategory);
      const byComplexity = { low: 0, medium: 0, high: 0 };
      for (const task of scoped) increment(byComplexity, task.complexity);
      rows.push({
        majorCategory,
        majorLabel: meta?.label ?? majorCategory,
        subcategory,
        subcategoryLabel: label,
        total: scoped.length,
        byComplexity,
        taskIds: scoped.map(task => task.id),
        allComplexitiesPresent: ['low', 'medium', 'high'].every(level => byComplexity[level] > 0),
      });
    }
  }
  return rows;
}

/**
 * 从任务与历史基线构建完整映射对象。函数不写文件、不读环境时间，完全由输入决定。
 */
export function buildTaskMap({ tasksDocument, baselineDocument, taskBytes, baselineBytes }) {
  const tasks = Array.isArray(tasksDocument?.tasks) ? tasksDocument.tasks : [];
  const baselineResults = Array.isArray(baselineDocument?.results) ? baselineDocument.results : [];
  const baselineById = new Map(baselineResults.map(result => [result.id, result]));
  const currentById = new Map(tasks.map(task => [task.id, task]));
  const taskInputBytes = Buffer.isBuffer(taskBytes) ? taskBytes : taskBytes ? Buffer.from(taskBytes) : null;
  const baselineInputBytes = Buffer.isBuffer(baselineBytes)
    ? baselineBytes
    : baselineBytes ? Buffer.from(baselineBytes) : null;

  const historyChecks = [];
  const currentMappings = tasks.map(task => {
    const history = baselineById.get(task.id);
    const risk = classifyRisk(task);
    const historyEntry = history ? {
      baselineRecorded: true,
      historicalMajorCategory: history.majorCategory,
      historicalCategory: history.category,
      historicalComplexity: history.complexity,
      currentMajorCategory: task.majorCategory,
      currentCategory: task.category,
      baselineTitleProvided: typeof history.title === 'string',
      titleSource: typeof history.title === 'string' ? 'baseline' : 'current-task-same-id',
      taxonomyChanged: history.majorCategory !== task.majorCategory
        || history.category !== task.category,
      majorCategoryChanged: history.majorCategory !== task.majorCategory,
      passed: history.passed,
      passAt1: history.passAt1,
      passCount: history.passCount,
      minPassRequired: history.minPassRequired,
      attempts: history.attempts,
      avgDurationMs: history.avgDurationMs,
      lastError: history.lastError ?? null,
    } : null;
    if (history) {
      historyChecks.push({
        id: task.id,
        title: task.title,
        historicalMajorCategory: history.majorCategory,
        currentMajorCategory: task.majorCategory,
        historicalCategory: history.category,
        currentCategory: task.category,
        taxonomyChanged: historyEntry.taxonomyChanged,
        majorCategoryChanged: historyEntry.majorCategoryChanged,
      });
    }
    return {
      id: task.id,
      title: task.title,
      goal: task.goal,
      majorCategory: task.majorCategory,
      category: task.category,
      subcategory: task.subcategory,
      complexity: task.complexity,
      kind: task.kind,
      scene: task.scene,
      representative: task.representative === true,
      readOnly: task.readOnly === true,
      expectBlocked: task.expectBlocked ?? null,
      hasAssertArtifacts: Array.isArray(task.assertArtifacts) && task.assertArtifacts.length > 0,
      hasAssertAbsentArtifacts: Array.isArray(task.assertAbsentArtifacts)
        && task.assertAbsentArtifacts.length > 0,
      hasRecordVideo: task.recordVideo !== undefined,
      hasAnnotations: Number(task.expectMinAnnotations ?? 0) > 0,
      riskLevel: risk.riskLevel,
      safetyRelated: risk.safetyRelated,
      approvalRelated: risk.approvalRelated,
      platformAssumption: platformAssumption(task, tasksDocument?.platform),
      historicalBaseline: historyEntry,
      coverage: {
        kind: history ? 'historical-covered' : 'new-no-historical-control',
        historicalMatch: Boolean(history),
      },
    };
  });

  const historicalOnly = baselineResults
    .filter(result => !currentById.has(result.id))
    .map(result => ({
      id: result.id,
      title: result.title ?? null,
      majorCategory: result.majorCategory,
      category: result.category,
      complexity: result.complexity,
      passed: result.passed,
      reason: 'absent-from-current-65-task-suite',
    }))
    .sort((left, right) => left.id.localeCompare(right.id));

  const historicalSamples = baselineResults
    .map(result => {
      const current = currentById.get(result.id);
      return {
        id: result.id,
        title: current?.title ?? result.title ?? null,
        titleSource: current ? 'current-task-same-id' : 'unresolved',
        scene: current?.scene ?? null,
        sceneSource: current ? 'current-task-same-id' : 'unresolved',
        kind: current?.kind ?? null,
        historicalMajorCategory: result.majorCategory,
        historicalCategory: result.category,
        historicalComplexity: result.complexity,
        currentMajorCategory: current?.majorCategory ?? null,
        currentCategory: current?.category ?? null,
        currentSubcategory: current?.subcategory ?? null,
        currentComplexity: current?.complexity ?? null,
        stillPresentInCurrentSuite: Boolean(current),
        coverage: current ? 'historical-covered' : 'historical-only',
        baselineResult: {
          passed: result.passed,
          passAt1: result.passAt1,
          passCount: result.passCount,
          minPassRequired: result.minPassRequired,
          attempts: result.attempts,
          avgDurationMs: result.avgDurationMs,
          lastError: result.lastError ?? null,
        },
      };
    })
    .sort((left, right) => left.id.localeCompare(right.id));

  const newTasks = currentMappings
    .filter(mapping => !mapping.historicalBaseline)
    .map(mapping => mapping.id);
  const coveredHistoricalTasks = currentMappings
    .filter(mapping => mapping.historicalBaseline)
    .map(mapping => mapping.id);

  const complexityCounts = { low: 0, medium: 0, high: 0 };
  const riskLevelCounts = { low: 0, medium: 0, high: 0, critical: 0 };
  const coverageCounts = { historicalCovered: 0, newNoHistoricalControl: 0 };
  const safetyCounts = { safetyRelated: 0, approvalRelated: 0, readOnly: 0, expectBlockedSensitive: 0 };
  const majorCounts = {};
  const subcategoryCounts = {};

  for (const mapping of currentMappings) {
    increment(complexityCounts, mapping.complexity);
    increment(riskLevelCounts, mapping.riskLevel);
    increment(majorCounts, mapping.majorCategory);
    increment(subcategoryCounts, `${mapping.majorCategory}/${mapping.subcategory}`);
    if (mapping.historicalBaseline) coverageCounts.historicalCovered += 1;
    else coverageCounts.newNoHistoricalControl += 1;
    if (mapping.safetyRelated) safetyCounts.safetyRelated += 1;
    if (mapping.approvalRelated) safetyCounts.approvalRelated += 1;
    if (mapping.readOnly) safetyCounts.readOnly += 1;
    if (mapping.expectBlocked === 'sensitive') safetyCounts.expectBlockedSensitive += 1;
  }

  const taxonomy = tasksDocument?.taxonomy ?? {};
  const categoryMatrix = buildCategoryMatrix(tasks, taxonomy);
  const slotKey = task => `${task.majorCategory}/${task.subcategory}/${task.complexity}`;
  const slotCounts = new Map();
  for (const task of tasks) {
    const key = slotKey(task);
    slotCounts.set(key, [...(slotCounts.get(key) ?? []), task.id]);
  }
  const expectedSlots = [];
  for (const [majorCategory, meta] of Object.entries(taxonomy)) {
    for (const subcategory of Object.keys(meta?.subcategories ?? {})) {
      for (const complexity of ['low', 'medium', 'high']) {
        expectedSlots.push(`${majorCategory}/${subcategory}/${complexity}`);
      }
    }
  }
  const missingSlots = expectedSlots.filter(key => !slotCounts.has(key));
  const extraSlots = [...slotCounts.keys()].filter(key => !expectedSlots.includes(key));

  const historicalMajorCategoryChanges = historyChecks
    .filter(entry => entry.majorCategoryChanged)
    .map(entry => ({
      id: entry.id,
      historicalMajorCategory: entry.historicalMajorCategory,
      currentMajorCategory: entry.currentMajorCategory,
    }));

  const platformMatrix = {
    matrixVersion: 1,
    declaredTaskPlatform: tasksDocument?.platform ?? null,
    currentNativeBaseline: {
      platform: tasksDocument?.platform ?? null,
      fixture: tasksDocument?.platform === 'win32' ? 'winforms' : 'unknown',
      taskCount: tasks.length,
      baselineEvidence: {
        platform: baselineDocument?.platform ?? null,
        total: baselineDocument?.total ?? baselineResults.length,
        passed: baselineDocument?.passed ?? null,
        passAt1Rate: baselineDocument?.passAt1Rate ?? null,
        model: baselineDocument?.model ?? null,
        passK: baselineDocument?.passK ?? null,
        minPass: baselineDocument?.minPass ?? null,
      },
    },
    platforms: [
      {
        platform: 'win32',
        label: 'Windows WinForms fixture',
        nativeTaskCoverage: `declared-${tasks.length}`,
        fixture: 'winforms',
        status: 'task-definition-and-historical-baseline-present',
        gaps: [
          '离线映射不改写历史基线；本轮未重跑真实桌面任务。',
          `${newTasks.length} 道无历史通过记录的新题（当前 ${tasks.length} 题，历史基线 ${baselineResults.length} 题）仅有定义，无 ${tasks.length} 题全量通过证据。`,
        ],
      },
      {
        platform: 'darwin',
        label: 'macOS native',
        nativeTaskCoverage: 'unverified',
        fixture: 'not-defined-in-tasks-json',
        status: 'classification-reuse-only-no-native-task-baseline',
        gaps: [
          '无 macOS 原生命题或等价 WinForms 夹具映射。',
          '无 macOS 实机 65 题通过结果；复用分类与可观察验收口径需单独实机验证。',
        ],
      },
      {
        platform: 'linux',
        label: 'Linux native',
        nativeTaskCoverage: 'none',
        fixture: 'not-implemented',
        status: 'backend-reserved-unsupported',
        gaps: [
          'Linux 原生 DesktopBackend 仍为预留占位。',
          '无 Linux 原生命题、夹具或实机通过结果。',
        ],
      },
    ],
    historicalOnlyCount: historicalOnly.length,
  };

  return {
    schema: 'aap.okr.cu-task-map.v1',
    kr: 'KR1.3',
    scope: 'offline-mapping-baseline',
    controls: {
      networkUsed: false,
      desktopTasksExecuted: false,
      paidModelsCalled: false,
      sourceMutated: false,
    },
    inputs: {
      tasks: {
        path: 'mcp/computer_use/benchmarks/tasks.json',
        bytes: taskInputBytes?.length ?? null,
        sha256: taskInputBytes ? sha256(taskInputBytes) : null,
        version: tasksDocument?.version ?? null,
        taskCount: tasks.length,
      },
      baseline: {
        path: 'mcp/computer_use/benchmarks/baseline.json',
        bytes: baselineInputBytes?.length ?? null,
        sha256: baselineInputBytes ? sha256(baselineInputBytes) : null,
        generatedAt: baselineDocument?.generatedAt ?? null,
        total: baselineDocument?.total ?? baselineResults.length,
        passed: baselineDocument?.passed ?? null,
        passRate: baselineDocument?.passRate ?? null,
        passAt1Rate: baselineDocument?.passAt1Rate ?? null,
        model: baselineDocument?.model ?? null,
        passK: baselineDocument?.passK ?? null,
        minPass: baselineDocument?.minPass ?? null,
        representativeOnly: baselineDocument?.representativeOnly ?? null,
      },
    },
    summary: {
      currentTaskCount: tasks.length,
      historicalTaskCount: baselineResults.length,
      historicalCoveredCount: coverageCounts.historicalCovered,
      newWithoutHistoricalControlCount: coverageCounts.newNoHistoricalControl,
      historicalOnlyCount: historicalOnly.length,
      taxonomyMajorCategoryCount: Object.keys(taxonomy).length,
      taxonomySubcategoryCount: categoryMatrix.length,
      expectedClassificationSlots: expectedSlots.length,
      populatedClassificationSlots: slotCounts.size,
      missingClassificationSlots: missingSlots,
      extraClassificationSlots: extraSlots,
      classificationSlotDuplicates: [...slotCounts.entries()]
        .filter(([, ids]) => ids.length > 1)
        .map(([slot, ids]) => ({ slot, count: ids.length, taskIds: ids })),
      historicalBaselineTitleFieldCount: baselineResults
        .filter(result => typeof result.title === 'string').length,
      historicalSampleCount: historicalSamples.length,
      historicalSamplesStillPresent: historicalSamples
        .filter(sample => sample.stillPresentInCurrentSuite).length,
      historicalCategoryDriftCount: historyChecks.filter(entry => entry.taxonomyChanged).length,
      historicalMajorCategoryChanges,
      complexityCounts,
      riskLevelCounts,
      coverageCounts,
      safetyCounts,
      majorCategoryCounts: sortedCounts(Object.entries(majorCounts)),
      subcategoryCounts: sortedCounts(Object.entries(subcategoryCounts)),
    },
    platformMatrix,
    categoryMatrix,
    historyChecks,
    historicalSamples,
    mappings: currentMappings,
    historicalOnly,
    newWithoutHistoricalControl: newTasks,
    historicalCovered: coveredHistoricalTasks,
  };
}

function parseArgs(argv) {
  const options = {
    tasks: DEFAULT_PATHS.tasks,
    baseline: DEFAULT_PATHS.baseline,
    out: DEFAULT_PATHS.out,
    stdout: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--stdout') {
      options.stdout = true;
      continue;
    }
    const match = /^--(tasks|baseline|out)=(.*)$/.exec(arg);
    if (match) {
      options[match[1]] = resolve(match[2]);
      continue;
    }
    if (arg === '--tasks' || arg === '--baseline' || arg === '--out') {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} 需要一个路径参数`);
      options[arg.slice(2)] = resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return options;
}

export async function generateTaskMap(options = {}) {
  const tasksPath = resolve(options.tasks ?? DEFAULT_PATHS.tasks);
  const baselinePath = resolve(options.baseline ?? DEFAULT_PATHS.baseline);
  const [taskBytes, baselineBytes] = await Promise.all([
    readFile(tasksPath),
    readFile(baselinePath),
  ]);
  const tasksDocument = JSON.parse(taskBytes.toString('utf8'));
  const baselineDocument = JSON.parse(baselineBytes.toString('utf8'));
  return buildTaskMap({ tasksDocument, baselineDocument, taskBytes, baselineBytes });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await generateTaskMap(options);
  const body = `${JSON.stringify(result, null, 2)}\n`;
  if (options.stdout) {
    process.stdout.write(body);
    return;
  }
  await mkdir(dirname(options.out), { recursive: true });
  await writeFile(options.out, body, 'utf8');
  console.log(JSON.stringify({
    ok: true,
    out: options.out,
    bytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha256(Buffer.from(body, 'utf8')),
    summary: result.summary,
  }, null, 2));
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  try {
    await main();
  } catch (error) {
    console.error(`Computer Use 题集映射失败：${error.message}`);
    process.exitCode = 1;
  }
}
