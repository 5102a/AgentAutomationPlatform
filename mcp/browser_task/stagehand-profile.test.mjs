import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasStagehandBinding, profileBinding, saveStagehandBinding } from './stagehand-profile.mjs';

test('a saved Stagehand binding is scoped to one provider, profile, and extension credential', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-stagehand-binding-'));
  try {
    const tokenFile = path.join(dir, 'credential');
    const token = 'test-credential-never-in-binding';
    const config = { name: 'ai', profileDirectoryName: 'Profile 1', tokenFile };
    await writeFile(tokenFile, token);
    assert.equal(await hasStagehandBinding(config), false);
    const binding = await profileBinding(config);
    await saveStagehandBinding(binding);
    assert.equal((await readFile(binding.file, 'utf8')).includes(token), false);
    assert.equal(await hasStagehandBinding(config), true);
    await assert.rejects(hasStagehandBinding({ ...config, name: 'other' }), /Pair the registered provider/);
    await assert.rejects(hasStagehandBinding({ ...config, profileDirectoryName: 'Default' }), /Pair the registered provider/);
    await writeFile(tokenFile, 'another-credential-after-rotation');
    await assert.rejects(hasStagehandBinding(config), /Pair the registered provider/);
    await saveStagehandBinding(await profileBinding(config));
    assert.equal(await hasStagehandBinding(config), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
