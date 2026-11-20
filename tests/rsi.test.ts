import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { promoteRsi, nextRsiStage, readRsi } from '../src/rsi/store.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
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
