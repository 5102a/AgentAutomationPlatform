import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEEPSEEK_MODEL, type HarnessSpec } from '../src/execution/t3-executor.ts';
import {
  TCB_IMMUTABLE_PATHS, assertRoleHarness, canAutoApproveWithCritic,
  defaultRoleModelPolicy, isMutableHarnessPath, isTcbProtected,
  shouldTriggerStopBreaker, type RoleBinding,
} from '../src/execution/tcb-policy.ts';


/* ------------------------------------------------------------------ policy */

test('默认单模型策略走 Mode A 且 Critic 不能自动放行', () => {
  const policy = defaultRoleModelPolicy('opendesign-go');
  assert.equal(policy.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(policy), false);
  assert.equal(policy.stopAfterConsecutiveFailures, 3);
  for (const role of ['digester', 'proposer', 'task-agent', 'critic'] as const) {
    assert.equal(policy.roles[role].harness, 'claude-code');
    assert.equal(policy.roles[role].model, DEEPSEEK_MODEL);
    assert.equal(policy.roles[role].provider, 'opendesign-go');
    assert.equal(policy.roles[role].effort, 'high');
    assert.equal(policy.roles[role].costMultiplier, 1);
  }
  assert.throws(() => defaultRoleModelPolicy(''), /provider/);
  assert.throws(
    () => defaultRoleModelPolicy('opendesign-go', {
      critic: { harness: 'claude-code', model: '', provider: 'p' },
    }),
    /模型/,
  );
});

test('异构 Proposer/Task Agent 且 Critic 异构才进入 Mode B', () => {
  const proposer: RoleBinding = { harness: 'codex', model: 'strong-proposer', provider: 'vendor-b', effort: 'high' };
  const taskAgent: RoleBinding = { harness: 'codex', model: 'strong-task', provider: 'vendor-b' };
  const critic: RoleBinding = { harness: 'claude-code', model: 'critic-model', provider: 'vendor-c' };
  const policy = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': taskAgent, critic,
  });
  assert.equal(policy.mode, 'mode-b');
  assert.equal(canAutoApproveWithCritic(policy), true);

  // Same model but a different provider still counts as heterogeneous.
  const byProvider = defaultRoleModelPolicy('opendesign-go', {
    proposer,
    'task-agent': { ...taskAgent, model: proposer.model, provider: 'vendor-d' },
    critic,
  });
  assert.equal(byProvider.mode, 'mode-b');

  // A critic on the proposer's model is never independent.
  const sameCritic = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': taskAgent,
    critic: { ...critic, model: proposer.model },
  });
  assert.equal(sameCritic.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(sameCritic), false);

  // A strong model shared by proposer and task agent is the same source: Mode A.
  const sameSource = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': { ...taskAgent, model: proposer.model }, critic,
  });
  assert.equal(sameSource.mode, 'mode-a');

  // Changing only the critic keeps the proposer/task-agent homogeneous.
  const flat = defaultRoleModelPolicy('opendesign-go', { critic });
  assert.equal(flat.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(flat), false);
});

test('assertRoleHarness 拦截任何模型、provider 与思考强度偏差', () => {
  const policy = defaultRoleModelPolicy('opendesign-go');
  const spec: HarnessSpec = { harness: 'claude-code', model: DEEPSEEK_MODEL, effort: 'high' };
  assert.doesNotThrow(() => assertRoleHarness('task-agent', spec, policy, 'opendesign-go'));
  // No effort means the policy default is applied, not a downgrade.
  assert.doesNotThrow(() =>
    assertRoleHarness('task-agent', { harness: 'claude-code', model: DEEPSEEK_MODEL }, policy));
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, model: 'gpt-5' }, policy), /模型/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, harness: 'omp' }, policy), /harness/);
  assert.throws(() => assertRoleHarness('task-agent', spec, policy, 'other-provider'), /provider/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, effort: 'low' }, policy), /思考强度/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, model: 'gpt-5' }, policy, 'other'), /模型/);
});

test('Mode A 连续失败三次触发 STOP 熔断，Mode B 不触发', () => {
  assert.equal(shouldTriggerStopBreaker('mode-a', 0), false);
  assert.equal(shouldTriggerStopBreaker('mode-a', 2), false);
  assert.equal(shouldTriggerStopBreaker('mode-a', 3), true);
  assert.equal(shouldTriggerStopBreaker('mode-a', 4), true);
  assert.equal(shouldTriggerStopBreaker('mode-a', 3, 5), false);
  assert.equal(shouldTriggerStopBreaker('mode-b', 3), false);
});

/* ------------------------------------------------------------ TCB red lines */

test('TCB 红线覆盖全部受保护文件与越界路径', () => {
  for (const path of TCB_IMMUTABLE_PATHS) {
    assert.equal(isTcbProtected(path), true, path);
  }
  assert.equal(isTcbProtected('src/execution/t3-executor.ts'), true);
  assert.equal(isTcbProtected('src/postgres/ledger.ts'), true);
  for (const path of [
    'scripts/check-migration-safety.mjs',
    'src/postgres/workers.ts',
    'src/execution/tcb-policy.ts',
  ]) {
    assert.equal(isTcbProtected(path), true, path);
  }
  assert.equal(isTcbProtected('migrations/0001_initial.sql'), true);
  assert.equal(isTcbProtected('migrations/'), true);
  assert.equal(isTcbProtected('.claude/settings.json'), true);
  for (const path of TCB_IMMUTABLE_PATHS) {
    if (path.endsWith('/')) continue;
    // 清单里每一条都必须逐条为真：清单与判定函数不能各说各话。
    assert.equal(isTcbProtected(path), true, `${path} 必须在 TCB 内`);
  }
  // 同目录的其它编排模块没有被连带保护（它们不在信任边界上）。
  assert.equal(isTcbProtected('src/orchestration/lead.ts'), false);
  // Case-insensitive on Windows.
  assert.equal(isTcbProtected('SRC/EXECUTION/T3-Executor.ts'), true);
  // Escapes and absolute forms are all protected.
  for (const path of [
    '../etc/passwd', 'src/../../x', 'C:/Windows/system32', 'c:/temp/x',
    '\\\\server\\share', 'src\\execution\\t3-executor.ts', '/etc/hosts', '', '.', './src/execution/tcb-policy.ts',
  ]) {
    assert.equal(isTcbProtected(path), true, path);
  }
  // Similar-looking but different paths are not TCB.
  assert.equal(isTcbProtected('src/rsi/experiments-extra.ts'), false);
  assert.equal(isTcbProtected('src/rsi/policy.md'), false);
  assert.equal(isTcbProtected('docs/README.md'), false);
});

test('可变层作用域严格隔离 general / repo-aap / uig / business', () => {
  assert.equal(isMutableHarnessPath('harness/general/prompts/a.md', 'general'), true);
  assert.equal(isMutableHarnessPath('harness/general/a.md', 'repo-aap'), false);
  assert.equal(isMutableHarnessPath('harness/repo-aap/a.md', 'repo-aap'), true);
  assert.equal(isMutableHarnessPath('.agents/skills/add-workflow/SKILL.md', 'repo-aap'), true);
  assert.equal(isMutableHarnessPath('.agents/skills/add-workflow/SKILL.md', 'general'), false);
  assert.equal(isMutableHarnessPath('harness/repo-aap/a.md', 'general'), false);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'uig'), true);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'general'), false);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'repo-aap'), false);
  assert.equal(isMutableHarnessPath('harness/business/prompts/brief.md', 'business'), true);
  assert.equal(isMutableHarnessPath('harness/business/prompts/brief.md', 'uig'), false);
  // Never a TCB path, whatever the layer.
  for (const layer of ['general', 'repo-aap', 'uig', 'business'] as const) {
    assert.equal(isMutableHarnessPath('src/execution/tcb-policy.ts', layer), false);
    assert.equal(isMutableHarnessPath('src/execution/t3-executor.ts', layer), false);
    assert.equal(isMutableHarnessPath('src/execution/external-action.ts', layer), false);
    assert.equal(isMutableHarnessPath('../harness/general/a.md', layer), false);
    assert.equal(isMutableHarnessPath('harness/general/../repo-aap/a.md', layer), false);
    assert.equal(isMutableHarnessPath('C:/harness/general/a.md', layer), false);
    assert.equal(isMutableHarnessPath('harness\\general\\a.md', layer), false);
  }
});
