import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nativeFiles, readState, writeState } from './stagehand-native-state.mjs';

test('native browser pairing is isolated by provider and cannot be overwritten by a new approval', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-native-pairing-'));
  try {
    const config = path.join(dir, 'local.json');
    const ai = nativeFiles(config, 'ai');
    const other = nativeFiles(config, 'another');
    assert.notEqual(ai.pairing, other.pairing);
    assert.throws(() => nativeFiles(config, '../different-provider'), /Invalid Stagehand provider/);
    assert.equal(await readState(ai.pairing), null);

    const original = { version: 1, provider: 'ai', profile: 'Profile 1', instance: 'first', token: 'test-token' };
    await writeState(ai.pairing, original, true);
    await assert.rejects(writeState(ai.pairing, { ...original, instance: 'second' }, true), { code: 'EEXIST' });
    assert.deepEqual(await readState(ai.pairing), original);
    await writeState(ai.endpoint, { port: 10240 });
    await writeState(ai.endpoint, { port: 10241 });
    assert.deepEqual(await readState(ai.endpoint), { port: 10241 });
    assert.equal(await readState(other.pairing), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
