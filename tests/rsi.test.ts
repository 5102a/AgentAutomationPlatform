import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { promoteRsi, nextRsiStage, readRsi } from '../src/rsi/store.ts';
import { aapPhase02Brief, aapPhase03Brief, aapPhase04Brief, aapPhase05Brief, stages } from '../src/rsi/plan.ts';

const url = process.env.AAP_TEST_DATABASE_URL;

test('第二阶段工作单已注册且约束为只读小实现', () => {
  assert.equal(stages.find(stage => stage.id === '04-aap-phase-02')?.id, '04-aap-phase-02');
  assert.equal(new Set(stages.map(stage => stage.id)).size, stages.length);
  for (const rule of ['禁止', 'Shell', 'Read/Edit/Write', '循环', '陈旧']) {
    assert.ok(aapPhase02Brief.includes(rule), rule);
  }
  assert.ok(aapPhase02Brief.includes('第二阶段'));
  assert.ok(!aapPhase02Brief.includes('01-cursor-query'));
});

test('第三阶段工作单已注册且只描述执行契约', () => {
  assert.deepEqual(stages.slice(-5).map(stage => stage.id),
    ['03-aap-phase-01', '04-aap-phase-02', '05-aap-phase-03', '06-aap-phase-04', '07-aap-phase-05']);
  for (const rule of ['禁止', 'Shell', 'Read/Edit/Write', 'Claude Code', 'DeepSeek', 'Herdr', '幂等', '隐藏', '监督进程']) {
    assert.ok(aapPhase03Brief.includes(rule), rule);
  }
  assert.ok(aapPhase03Brief.includes('第三阶段'));
  assert.ok(aapPhase03Brief.includes('ExecutionBackend'));
  assert.ok(!aapPhase03Brief.includes('01-cursor-query'));
});

test('第四阶段工作单已注册且只描述权限预算与对账', () => {
  assert.ok(stages.some(stage => stage.id === '06-aap-phase-04'));
  for (const rule of ['第四阶段', '决策权限', '预算', '结算', '幂等', '撤权', '对账', 'ACP', '授权', '禁止', 'Shell', 'Read/Edit/Write']) {
    assert.ok(aapPhase04Brief.includes(rule), rule);
  }
  assert.ok(!aapPhase04Brief.includes('01-cursor-query'));
});

test('第五阶段工作单已注册且只描述真实 Trace 自迭代与独立评测', () => {
  assert.equal(stages.at(-1)?.id, '07-aap-phase-05');
  for (const rule of ['第五阶段', 'Trace', '去重', 'DeepSeek', 'Git', '隔离', '独立评测', '可信', '基线', '候选', '回执',
    '晋级', '失败', '重启', '对账', '第四阶段', '禁止', 'Shell', '网络', 'MCP', '凭据', 'Read/Edit/Write']) {
    assert.ok(aapPhase05Brief.includes(rule), rule);
  }
  assert.ok(!aapPhase05Brief.includes('01-cursor-query'));
});

test('阶段三通过后按描述符推进到第四、第五阶段，之后不再派单', () => {
  const previous = { stage: '05-aap-phase-03', state: 'approved', candidate_sha: 'c'.repeat(40) } as unknown as Parameters<typeof nextRsiStage>[0];
  assert.equal(nextRsiStage(previous)?.id, '06-aap-phase-04');
  const fourth = { stage: '06-aap-phase-04', state: 'approved', candidate_sha: 'd'.repeat(40) } as unknown as Parameters<typeof nextRsiStage>[0];
  assert.equal(nextRsiStage(fourth)?.id, '07-aap-phase-05');
  const fifth = { stage: '07-aap-phase-05', state: 'approved', candidate_sha: 'e'.repeat(40) } as unknown as Parameters<typeof nextRsiStage>[0];
  assert.equal(nextRsiStage(fifth), undefined);
});

test('阶段仅在精确候选通过独立评测后自动推进', {skip: !url}, async () => {
  const schema = 'aap_rsi_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({connectionString:url});
  const pool = new pg.Pool({connectionString:url, options:'-c search_path=' + schema});
  const stage = '01-cursor-query';
  const base = 'a'.repeat(40);
  const candidate = 'b'.repeat(40);
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(pool);
    await pool.query('INSERT INTO rsi_stages(stage,base_sha,trace) VALUES ($1,$2,$3)', [stage,base,{}]);
    assert.equal(await promoteRsi(pool,stage,candidate),false);
    assert.equal(nextRsiStage((await readRsi(pool))[0]),undefined);
    await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$1 WHERE stage=$2",[candidate,stage]);
    assert.equal(await promoteRsi(pool,stage,candidate),false);
    await pool.query("UPDATE rsi_stages SET evidence=$2 WHERE stage=$1",[stage,{checks:{cursorQueries:1}}]);
    assert.equal(await promoteRsi(pool,stage,base),false);
    assert.equal(nextRsiStage((await readRsi(pool))[0]),undefined);
    const outcomes = await Promise.all([promoteRsi(pool,stage,candidate),promoteRsi(pool,stage,candidate)]);
    assert.equal(outcomes.filter(Boolean).length,1);
    const verified = (await readRsi(pool))[0];
    const next = nextRsiStage(verified);
    assert.equal(next?.id,'02-drain-backlog');
    assert.equal(verified.evidence?.promotion,'automatic');
    assert.equal(await promoteRsi(pool,stage,candidate),false);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
