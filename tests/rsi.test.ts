import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { decideRsi, nextRsiStage, readRsi } from '../src/rsi/store.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
test('阶段仅在精确候选通过独立评测并获批准后推进', {skip: !url}, async () => {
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
    assert.equal(await decideRsi(pool,stage,candidate,true),false);
    assert.equal(nextRsiStage((await readRsi(pool))[0]),undefined);
    await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$1 WHERE stage=$2",[candidate,stage]);
    assert.equal(await decideRsi(pool,stage,base,true),false);
    assert.equal(nextRsiStage((await readRsi(pool))[0]),undefined);
    const outcomes = await Promise.all([decideRsi(pool,stage,candidate,true),decideRsi(pool,stage,candidate,false)]);
    assert.equal(outcomes.filter(Boolean).length,1);
    const verified = (await readRsi(pool))[0];
    const next = nextRsiStage(verified);
    assert.equal(next?.id, verified.state === 'approved' ? '02-drain-backlog' : undefined);
    assert.equal(await decideRsi(pool,stage,candidate,verified.state === 'approved'),true);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
