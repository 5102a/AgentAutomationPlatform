import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  renderStatusDagSnapshot,
  renderStepDag,
  renderTaskTreeDag,
  selectFocusTasks,
  statusIcon,
  type DagTaskStep,
  type DagTaskSummary,
  type DagTaskTreeView,
  type StatusDagSnapshot,
} from '../src/cli/dag.ts';

function step(
  id: string,
  key: string,
  status: string,
  upstreamIds: readonly string[] = [],
  extra: Partial<DagTaskStep> = {},
): DagTaskStep {
  return {
    id,
    key,
    status,
    version: 1,
    attempt: 1,
    error: null,
    upstreamIds,
    ...extra,
  };
}

function taskSummary(
  id: string,
  status: string,
  updatedAt: string,
  overrides: Partial<DagTaskSummary> = {},
): DagTaskSummary {
  return {
    id,
    title: `任务 ${id.slice(0, 6)}`,
    workflow: 'local.jsonl-summary.v1',
    status,
    version: 1,
    updatedAt,
    ...overrides,
  };
}

test('renderStepDag：线性步骤链紧凑单行渲染并标注重试次数与失败原因', () => {
  const steps: DagTaskStep[] = [
    step('s1', 'parse', 'done'),
    step('s2', 'summarize', 'running', ['s1'], { attempt: 2 }),
    step('s3', 'verify', 'queued', ['s2']),
    // 旧版本与 superseded 节点必须被自动过滤
    step('old1', 'legacy', 'failed', [], { version: 0, error: '旧版错误' }),
    step('sup1', 'replaced', 'superseded', []),
  ];
  const lines = renderStepDag(steps, { version: 1, indent: '  ' });
  assert.deepEqual(lines, ['  parse [✓] ──▶ summarize [● #2] ──▶ verify [○]']);

  const failedLines = renderStepDag([
    step('s1', 'parse', 'done'),
    step('s2', 'verify', 'failed', ['s1'], { error: '校验失败：\n缺少摘要字段' }),
  ], { version: 1, indent: '  ' });
  assert.equal(failedLines[0], '  parse [✓] ──▶ verify [✗]');
  assert.match(failedLines[1]!, /✗ verify: 校验失败： 缺少摘要字段/);
});

test('renderStepDag：分叉与汇聚 DAG 按拓扑分层展示并显式标出上游边', () => {
  const diamond: DagTaskStep[] = [
    step('s0', 'prepare', 'done'),
    step('s1', 'branch-a', 'done', ['s0']),
    step('s2', 'branch-b', 'running', ['s0'], { attempt: 3 }),
    step('s3', 'merge', 'queued', ['s1', 's2']),
  ];
  const lines = renderStepDag(diamond, { version: 1 });
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /^L0\s+✓ prepare$/);
  assert.match(lines[1]!, /^L1\s+✓ branch-a\s+◀─ prepare$/);
  assert.match(lines[2]!, /^\s+● branch-b\s+#3\s+◀─ prepare$/);
  assert.match(lines[3]!, /^L2\s+○ merge\s+◀─ branch-a, branch-b$/);
});

test('renderStepDag：遇到异常环依赖时安全收敛且不死循环', () => {
  const cyclic: DagTaskStep[] = [
    step('a', 'step-a', 'queued', ['b']),
    step('b', 'step-b', 'queued', ['a']),
  ];
  const lines = renderStepDag(cyclic, { version: 1 });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /step-a/);
  assert.match(lines[1]!, /step-b/);
});

test('renderTaskTreeDag：多级委派树与步骤 DAG 嵌套对齐展示', () => {
  const tree: DagTaskTreeView = {
    task: taskSummary('11111111-1111-4111-8111-111111111111', 'running', '2026-11-24T10:00:00Z', {
      workflow: 'agent.lead-orchestrate.v1',
      title: '发布前检查编排',
    }),
    totalTasks: 3,
    maxDepth: 1,
    root: {
      task: taskSummary('11111111-1111-4111-8111-111111111111', 'running', '2026-11-24T10:00:00Z', {
        workflow: 'agent.lead-orchestrate.v1',
        title: '发布前检查编排',
      }),
      delivery: null,
      steps: [
        step('r1', 'plan', 'done'),
        step('r2', 'dispatch', 'running', ['r1']),
        step('r3', 'collect', 'queued', ['r2']),
      ],
      dependencies: [],
      delegation: null,
      children: [
        {
          task: taskSummary('22222222-2222-4222-8222-222222222222', 'delivered', '2026-11-24T09:59:00Z', {
            title: '日志聚合',
          }),
          delivery: null,
          steps: [
            step('c1', 'parse', 'done'),
            step('c2', 'summarize', 'done', ['c1']),
          ],
          dependencies: [],
          delegation: {
            key: 'logs',
            parentVersion: 1,
            childTaskId: '22222222-2222-4222-8222-222222222222',
          },
          children: [],
        },
        {
          task: taskSummary('33333333-3333-4333-8333-333333333333', 'review', '2026-11-24T10:00:05Z', {
            workflow: 'local.llm-brief.v1',
            title: '风险简报',
          }),
          delivery: null,
          steps: [
            step('d1', 'draft', 'done'),
            step('d2', 'audit', 'done', ['d1']),
          ],
          dependencies: [
            {
              taskId: '22222222-2222-4222-8222-222222222222',
              version: 1,
            },
          ],
          delegation: {
            key: 'brief',
            parentVersion: 1,
            childTaskId: '33333333-3333-4333-8333-333333333333',
          },
          children: [],
        },
      ],
    },
  };

  const rendered = renderTaskTreeDag(tree, { indent: '  ' }).join('\n');
  assert.match(rendered, /● 11111111 \[running v1\] agent\.lead-orchestrate\.v1 · 发布前检查编排/);
  assert.match(rendered, /plan \[✓\] ──▶ dispatch \[●\] ──▶ collect \[○\]/);
  assert.match(rendered, /├─ ✓ \[logs\] 22222222 \[delivered v1\]/);
  assert.match(rendered, /└─ ◉ \[brief\] 33333333 \[review v1\].*◀─ 222222@v1/);
});

test('selectFocusTasks：默认活跃优先，无活跃任务时回退最近任务', () => {
  const tasks = [
    taskSummary('done-old', 'delivered', '2026-11-24T08:00:00Z'),
    taskSummary('done-new', 'delivered', '2026-11-24T09:00:00Z'),
    taskSummary('queued-1', 'queued', '2026-11-24T08:30:00Z'),
    taskSummary('running-1', 'running', '2026-11-24T08:10:00Z'),
    taskSummary('review-1', 'review', '2026-11-24T08:20:00Z'),
  ];

  // 有活跃任务时只返回活跃任务并按 running > review > queued 排序
  assert.deepEqual(
    selectFocusTasks(tasks, { limit: 5 }).map(t => t.id),
    ['running-1', 'review-1', 'queued-1'],
  );

  // includeAll 包含非活跃任务并受 limit 截断
  assert.deepEqual(
    selectFocusTasks(tasks, { limit: 4, includeAll: true }).map(t => t.id),
    ['running-1', 'review-1', 'queued-1', 'done-new'],
  );

  // 无活跃任务时回退到最近任务，不留空屏
  const finishedOnly = tasks.slice(0, 2);
  assert.deepEqual(
    selectFocusTasks(finishedOnly, { limit: 5 }).map(t => t.id),
    ['done-new', 'done-old'],
  );
});

test('renderStatusDagSnapshot：覆盖空态、待验收提示、watch 底栏与刷新报错降级', () => {
  assert.equal(statusIcon('running'), '●');
  assert.equal(statusIcon('review'), '◉');
  assert.equal(statusIcon('unknown-status'), '?');

  const emptySnapshot: StatusDagSnapshot = {
    apiUrl: 'http://127.0.0.1:8786',
    sampledAt: '2026-11-24T12:34:56.000Z',
    health: { ok: true, release: null },
    release: { release: null },
    observability: {
      tasks: { total: 0, byStatus: { queued: 0, running: 0, review: 0, delivered: 0, rejected: 0, failed: 0 } },
    },
    inbox: {
      totalPending: 1,
      pendingApprovals: [],
      pendingReviews: [{ id: 'abcdef12-0000-4000-8000-000000000000', title: '待验收交付' }],
    },
    entries: [],
    totalListedTasks: 0,
  };

  const rendered = renderStatusDagSnapshot(emptySnapshot, {
    watch: true,
    intervalMs: 1000,
    lastError: '连接超时',
  });
  assert.match(rendered, /AAP 状态观测\s+http:\/\/127\.0\.0\.1:8786\s+\[健康\]\s+发行 dev/);
  assert.match(rendered, /待我决定: 1 项（待审批 0 \/ 待验收 1）/);
  assert.match(rendered, /待验收: abcdef12:待验收交付/);
  assert.match(rendered, /当前无任务/);
  assert.match(rendered, /⚠ 最近一次刷新失败：连接超时/);
  assert.match(rendered, /刷新于 12:34:56\s+间隔 1000ms.*Ctrl-C 退出/);
});

test('Workflow 实例总览按类型分组，每张任务单一行展示当前版本的全部阶段', () => {
  const time = '2026-11-25T09:01:00.000Z';
  const snapshot: StatusDagSnapshot = {
    apiUrl: 'http://127.0.0.1:8786',
    sampledAt: time,
    health: { ok: true, release: null },
    release: { release: null },
    observability: { tasks: { total: 3, byStatus: { running: 1, failed: 1, review: 1 } } },
    inbox: null,
    totalListedTasks: 3,
    entries: [
      {
        task: taskSummary('aaaaaaaa-1', 'running', time, { title: '汇总 A', version: 2 }),
        steps: [
          step('old', 'old-stage', 'failed'),
          step('s1', 'parse', 'done', [], { version: 2 }),
          step('s2', 'summarize', 'running', ['s1'], { version: 2 }),
          step('s3', 'compare', 'running', ['s1'], { version: 2 }),
          step('s4', 'verify', 'queued', ['s2', 's3'], { version: 2, attempt: 0 }),
        ],
      },
      {
        task: taskSummary('bbbbbbbb-1', 'review', time, { title: '评审 B', workflow: 'agent.code-review.v1' }),
        steps: [step('s5', 'review', 'done')],
      },
      {
        task: taskSummary('cccccccc-1', 'failed', time, { title: '汇总 C' }),
        steps: [
          step('s6', 'parse', 'done'),
          step('s7', 'summarize', 'failed', ['s6'], { error: '执行失败' }),
          step('s8', 'verify', 'failed', ['s7'], { attempt: 0, error: '未执行' }),
        ],
      },
    ],
  };

  const rendered = renderStatusDagSnapshot(snapshot);
  assert.match(rendered, /Workflow 实例（展示 3\/3）/);
  assert.match(rendered, /local\.jsonl-summary\.v1\n    ├─ aaaaaaaa 汇总 A    ✓ parse  ● summarize  ● compare  ○ verify\n    └─ cccccccc 汇总 C    ✓ parse  ✗ summarize  ○ verify  · 失败/);
  assert.match(rendered, /agent\.code-review\.v1\n    └─ bbbbbbbb 评审 B    ✓ review  · 待验收/);
  assert.doesNotMatch(rendered, /old-stage|执行失败|任务 DAG/);
});

test('renderStatusDagSnapshot：聚焦任务时展示 Trace、步骤耗时与内部 T3 Agent 状态', () => {
  const rootId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const snapshot: StatusDagSnapshot = {
    apiUrl: 'http://127.0.0.1:8786',
    sampledAt: '2026-11-25T09:01:00.000Z',
    health: { ok: true, release: null },
    release: { release: null },
    observability: { tasks: { total: 1, byStatus: { running: 1 } } },
    inbox: { totalPending: 0, pendingApprovals: [], pendingReviews: [] },
    totalListedTasks: 1,
    focusedTaskId: rootId,
    entries: [{
      task: taskSummary(rootId, 'running', '2026-11-25T09:01:00.000Z', {
        workflow: 'agent.code-worktree.v1',
        title: '受控编码优化展示',
      }),
      steps: [
        step('s1', 'prepare', 'done', []),
        step('s2', 'execute', 'running', ['s1'], { attempt: 2 }),
        step('s3', 'verify', 'queued', ['s1', 's2']),
      ],
      trace: {
        rootTaskId: rootId,
        nodes: [{
          taskId: rootId,
          parentTaskId: null,
          depth: 0,
          title: '受控编码优化展示',
          workflow: 'agent.code-worktree.v1',
          status: 'running',
          version: 1,
          goal: null,
          delivery: null,
          stepCount: 3,
          eventCount: 5,
          createdAt: '2026-11-25T09:00:00.000Z',
          updatedAt: '2026-11-25T09:01:00.000Z',
          routing: { profile: 'deep', rule: 'code', decisionDigest: 'abc', totalCostMinor: 100, totalSteps: 3 },
          codeArtifacts: { commitSha: 'abcdef1234567890', branch: 'aap/code/demo', reviewReadyToMerge: true, p0Count: 0 },
          approvals: [],
          operationKeys: [],
          agentState: {
            executor: 't3',
            phase: 'code-worktree',
            status: 'running',
            sessionId: 'thr_live_9876543210',
            projectId: 'proj_1',
            harness: 'claude-code',
            model: 'deepseek-v4.1-flash',
            effort: 'medium',
            detail: '正在隔离工作树执行补丁',
            startedAt: '2026-11-25T09:00:15.000Z',
            updatedAt: '2026-11-25T09:00:55.000Z',
          },
          execution: {
            totalDurationMs: 1250,
            retryCount: 1,
            deferCount: 0,
            failedStepCount: 0,
            actualLlmCost: 0.02,
            totalTokens: 2400,
            steps: [
              { stepId: 's1', key: 'prepare', attempt: 1, status: 'completed', durationMs: 1250, error: null },
              { stepId: 's2', key: 'execute', attempt: 2, status: 'running', durationMs: null, error: null },
            ],
          },
        }],
        externalReceipts: [],
        costSummary: {
          estimatedRoutingCostMinor: 100,
          ledgerReservedMinor: 0,
          ledgerSettledMinor: 0,
          externalOperationCount: 0,
          approvalCount: 0,
          pendingApprovalCount: 0,
        },
        executionSummary: {
          totalDurationMs: 1250,
          retryCount: 1,
          deferCount: 0,
          failedStepCount: 0,
          actualLlmCost: 0.02,
          totalTokens: 2400,
        },
        truncated: false,
        gaps: [],
      },
    }],
  };

  const rendered = renderStatusDagSnapshot(snapshot);
  assert.match(rendered, /执行: 耗时 1\.3s · 重试 1\/延期 0 · LLM 0\.02 \(2400 tok\) · 路由 deep/);
  assert.match(rendered, /代码: aap\/code\/demo @abcdef1 · 评审 放行\(P0=0\)/);
  assert.match(rendered, /Agent: t3 \[● running\] code-worktree · 已运行 45\.0s/);
  assert.match(rendered, /模型 claude-code\/deepseek-v4\.1-flash\(medium\) · session thr_live_98765/);
  assert.match(rendered, /详情 正在隔离工作树执行补丁/);
  assert.match(rendered, /L0\s+✓ prepare\s+\(1\.3s\)/);
});
