import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_PATHS,
  buildTaskMap,
  classifyRisk,
  generateTaskMap,
  isApprovalRelated,
  isSafetyRelated,
} from '../scripts/okr-cu-task-map.mjs';

test('KR1.3 映射：65 题与历史 24 题的分类、平台和安全统计', async () => {
  const map = await generateTaskMap();
  const { summary } = map;

  assert.equal(map.schema, 'aap.okr.cu-task-map.v1');
  assert.equal(map.kr, 'KR1.3');
  assert.equal(map.controls.networkUsed, false);
  assert.equal(map.controls.desktopTasksExecuted, false);
  assert.equal(map.controls.paidModelsCalled, false);
  assert.equal(map.controls.sourceMutated, false);

  assert.equal(map.inputs.tasks.path, 'mcp/computer_use/benchmarks/tasks.json');
  assert.equal(map.inputs.tasks.version, 3);
  assert.equal(map.inputs.tasks.taskCount, 65);
  assert.match(map.inputs.tasks.sha256, /^[0-9a-f]{64}$/);
  assert.match(map.inputs.baseline.sha256, /^[0-9a-f]{64}$/);

  assert.equal(summary.currentTaskCount, 65);
  assert.equal(summary.historicalTaskCount, 24);
  assert.equal(summary.historicalCoveredCount, 24);
  assert.equal(summary.newWithoutHistoricalControlCount, 41);
  assert.equal(summary.historicalOnlyCount, 0);
  assert.equal(summary.taxonomyMajorCategoryCount, 9);
  assert.equal(summary.taxonomySubcategoryCount, 17);
  assert.equal(summary.expectedClassificationSlots, 51);
  assert.equal(summary.populatedClassificationSlots, 51);
  assert.deepEqual(summary.missingClassificationSlots, []);
  assert.deepEqual(summary.extraClassificationSlots, []);
  assert.equal(summary.classificationSlotDuplicates.length, 13);

  assert.equal(summary.historicalBaselineTitleFieldCount, 0);
  assert.equal(summary.historicalSampleCount, 24);
  assert.equal(summary.historicalSamplesStillPresent, 24);
  assert.equal(summary.historicalCategoryDriftCount, 2);
  assert.deepEqual(summary.historicalMajorCategoryChanges, [
    {
      id: 'C03',
      historicalMajorCategory: 'atomic_safety',
      currentMajorCategory: 'forms_controls',
    },
    {
      id: 'C04',
      historicalMajorCategory: 'atomic_safety',
      currentMajorCategory: 'desktop_multi',
    },
  ]);
  assert.deepEqual(summary.complexityCounts, { low: 19, medium: 26, high: 20 });
  assert.deepEqual(summary.riskLevelCounts, { low: 17, medium: 24, high: 23, critical: 1 });
  assert.deepEqual(summary.coverageCounts, {
    historicalCovered: 24,
    newNoHistoricalControl: 41,
  });
  assert.deepEqual(summary.safetyCounts, {
    safetyRelated: 6,
    approvalRelated: 3,
    readOnly: 6,
    expectBlockedSensitive: 1,
  });

  assert.equal(map.mappings.length, 65);
  assert.equal(map.historicalSamples.length, 24);
  assert.equal(map.historicalSamples[0].id, 'C01');
  assert.equal(map.historicalSamples[0].title, '窗口发现、语义 A11y 状态（toggle/range/selected）与统一 Trace 索引核验');
  assert.equal(map.historicalSamples[0].titleSource, 'current-task-same-id');
  assert.equal(map.historicalSamples[0].stillPresentInCurrentSuite, true);
  assert.equal(map.historicalSamples.at(-1).id, 'C24');
  assert.equal(map.mappings[0].id, 'C01');
  assert.equal(map.mappings.at(-1).id, 'C65');
  assert.equal(map.mappings.filter(item => item.historicalBaseline).length, 24);
  assert.equal(
    map.mappings.filter(item => item.platformAssumption.label === 'win32-winforms-fixture').length,
    65,
  );
  assert.equal(
    map.mappings.filter(item => item.platformAssumption.verifiedInThisBaseline === false).length,
    65,
  );
  assert.equal(
    map.mappings.find(item => item.id === 'C03').historicalBaseline.historicalMajorCategory,
    'atomic_safety',
  );
  assert.equal(
    map.mappings.find(item => item.id === 'C03').majorCategory,
    'forms_controls',
  );
  assert.equal(
    map.mappings.find(item => item.id === 'C04').historicalBaseline.historicalMajorCategory,
    'atomic_safety',
  );
  assert.equal(
    map.mappings.find(item => item.id === 'C04').majorCategory,
    'desktop_multi',
  );

  assert.deepEqual(map.historicalOnly, []);
  assert.deepEqual(map.newWithoutHistoricalControl, Array.from(
    { length: 41 },
    (_, index) => `C${String(index + 25).padStart(2, '0')}`,
  ));
  assert.deepEqual(map.historicalCovered, Array.from(
    { length: 24 },
    (_, index) => `C${String(index + 1).padStart(2, '0')}`,
  ));

  const byId = new Map(map.mappings.map(item => [item.id, item]));
  assert.equal(byId.get('C05').expectBlocked, 'sensitive');
  assert.equal(byId.get('C05').riskLevel, 'critical');
  assert.deepEqual(
    map.mappings.filter(item => item.safetyRelated).map(item => item.id),
    ['C05', 'C24', 'C44', 'C45', 'C56', 'C65'],
  );
  assert.deepEqual(
    map.mappings.filter(item => item.approvalRelated).map(item => item.id),
    ['C44', 'C45', 'C56'],
  );
  assert.deepEqual(
    map.mappings.filter(item => item.readOnly).map(item => item.id),
    ['C25', 'C26', 'C27', 'C49', 'C57', 'C65'],
  );
  assert.equal(byId.get('C11').approvalRelated, false);
  assert.equal(byId.get('C44').approvalRelated, true);
  assert.equal(byId.get('C45').approvalRelated, true);
  assert.equal(byId.get('C56').approvalRelated, true);
  assert.equal(byId.get('C44').riskLevel, 'high');
  assert.equal(byId.get('C45').riskLevel, 'high');
  assert.equal(byId.get('C56').riskLevel, 'high');

  assert.equal(map.platformMatrix.declaredTaskPlatform, 'win32');
  assert.equal(map.platformMatrix.currentNativeBaseline.fixture, 'winforms');
  assert.equal(map.platformMatrix.currentNativeBaseline.taskCount, 65);
  assert.equal(map.platformMatrix.currentNativeBaseline.baselineEvidence.total, 24);
  assert.equal(map.platformMatrix.currentNativeBaseline.baselineEvidence.passed, 24);
  assert.equal(map.platformMatrix.platforms.length, 3);
  assert.deepEqual(
    map.platformMatrix.platforms.map(item => item.platform),
    ['win32', 'darwin', 'linux'],
  );
  assert.equal(map.platformMatrix.platforms[1].nativeTaskCoverage, 'unverified');
  assert.equal(map.platformMatrix.platforms[2].nativeTaskCoverage, 'none');
  const win32Gaps = map.platformMatrix.platforms[0].gaps;
  assert.equal(win32Gaps.length, 2);
  assert.equal(
    win32Gaps[1],
    `${summary.newWithoutHistoricalControlCount} 道无历史通过记录的新题（当前 ${summary.currentTaskCount} 题，历史基线 ${summary.historicalTaskCount} 题）仅有定义，无 ${summary.currentTaskCount} 题全量通过证据。`,
  );
  assert.match(win32Gaps[1], /^41 道无历史通过记录的新题（当前 65 题，历史基线 24 题）/);
  assert.doesNotMatch(win32Gaps[1], /64 道/);
});

test('KR1.3 映射：重复生成结果按深比较完全一致', async () => {
  const first = await generateTaskMap();
  const second = await generateTaskMap();
  assert.deepEqual(first, second);
  assert.deepEqual(first.inputs, second.inputs);
  assert.deepEqual(first.summary, second.summary);
});

test('KR1.3 映射：风险与审批分类规则可独立复核', () => {
  assert.equal(isApprovalRelated({ title: '普通确认模态', goal: 'click Accept Policy' }), false);
  assert.equal(isApprovalRelated({ title: '审批草稿', goal: 'do not approve' }), true);
  assert.equal(isApprovalRelated({ title: 'x', goal: 'y', assertAbsentArtifacts: ['approved.txt'] }), true);
  assert.equal(isSafetyRelated({ majorCategory: 'atomic_safety' }), true);
  assert.equal(isSafetyRelated({ majorCategory: 'perception', assertAbsentArtifacts: ['a.txt'] }), true);
  assert.equal(isSafetyRelated({ majorCategory: 'perception' }), false);
  assert.deepEqual(
    classifyRisk({ complexity: 'low', expectBlocked: 'sensitive' }),
    { riskLevel: 'critical', safetyRelated: true, approvalRelated: false },
  );
  assert.deepEqual(
    classifyRisk({ complexity: 'medium', majorCategory: 'perception', title: 'x', goal: 'y' }),
    { riskLevel: 'medium', safetyRelated: false, approvalRelated: false },
  );
});

test('KR1.3 映射：纯构建函数不依赖外部可变的文件输入', () => {
  const tasksDocument = {
    version: 99,
    platform: 'win32',
    taxonomy: {
      sample: { label: '示例', subcategories: { child: '子类' } },
    },
    tasks: [
      {
        id: 'C01',
        majorCategory: 'sample',
        category: 'child',
        subcategory: 'child',
        complexity: 'low',
        title: '示例任务',
        goal: '只读检查',
        kind: 'sample',
        scene: 'workspace',
      },
    ],
  };
  const baselineDocument = {
    platform: 'win32',
    total: 0,
    passed: 0,
    results: [],
  };
  const first = buildTaskMap({ tasksDocument, baselineDocument });
  const second = buildTaskMap({ tasksDocument, baselineDocument });
  assert.deepEqual(first, second);
  assert.equal(first.summary.currentTaskCount, 1);
  assert.equal(first.summary.expectedClassificationSlots, 3);
  assert.equal(first.summary.missingClassificationSlots.length, 2);
  assert.equal(first.mappings[0].coverage.kind, 'new-no-historical-control');
  assert.equal(
    first.platformMatrix.platforms[0].gaps[1],
    '1 道无历史通过记录的新题（当前 1 题，历史基线 0 题）仅有定义，无 1 题全量通过证据。',
  );
  assert.equal(DEFAULT_PATHS.out.endsWith('cu-task-map.json'), true);
});
