import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  invalidateStaleExtensionServiceWorker,
  resolveUpdateExtensionDir,
} from './headless-profile.mjs';
import { extensionIdFromManifestKey } from './stagehand-native-state.mjs';

const TEST_MANIFEST_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAmx7emTTWwfAVg7WIbdLUBMhaHsofJsbdYS1aZnT5AOKVb9ARKMy54P9ikAo3MDX9DRfnPW1+NoqX6/Gu/pQ8qe4X27P0PaDUjMY2fC/E1P2Mu6CadQbRShomNNTYj/YjVgPeH28s5Us0wHnBIjmlwJwaTyv4kQ9HYwwyq+FvSeqi403Q9bJVT+tQxAN6wtV9XTs+nJ2MYvP//bj50kwWRWK44RK4O/iRFVUAzxN+xxycuySw0HWA+Y/Bd/SttTUe/Y9Vye2Bkt7qLVtmYzor9azYjnMgslnlWdJoAARcH4JuUO2al+5VnARrFk+q6gtKa8B+MwJOymerl7rlV6OJEQIDAQAB';

test('resolveUpdateExtensionDir honors AAP_UPDATE_HOME, AAP_DATA_DIR, and AAP_HOME', () => {
  const fromUpdateHome = resolveUpdateExtensionDir({ AAP_UPDATE_HOME: '/tmp/custom-updates' });
  assert.equal(fromUpdateHome, path.join(path.resolve('/tmp/custom-updates'), 'extensions', 'stagehand', 'current'));

  const fromDataDir = resolveUpdateExtensionDir({ AAP_DATA_DIR: '/tmp/custom-aap-data' });
  assert.equal(fromDataDir, path.join(path.resolve('/tmp/custom-aap-data'), 'updates', 'extensions', 'stagehand', 'current'));

  const fromAapHome = resolveUpdateExtensionDir({ AAP_HOME: '/tmp/custom-aap-home' });
  assert.equal(fromAapHome, path.join(path.resolve('/tmp/custom-aap-home'), 'updates', 'extensions', 'stagehand', 'current'));
});

test('invalidateStaleExtensionServiceWorker clears stale Service Worker cache on upgrade while preserving cookies and pairing storage', async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'aap-headless-sw-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const extId = extensionIdFromManifestKey(TEST_MANIFEST_KEY);
  const extDir = path.join(workDir, 'ext-current');
  const userDataDir = path.join(workDir, 'user-data');
  const defaultDir = path.join(userDataDir, 'Default');
  const swDir = path.join(defaultDir, 'Service Worker', 'ScriptCache');
  const localExtSettingsDir = path.join(defaultDir, 'Local Extension Settings', extId);
  const cookiesFile = path.join(defaultDir, 'Cookies');
  const prefsPath = path.join(defaultDir, 'Preferences');

  await mkdir(extDir, { recursive: true });
  await mkdir(swDir, { recursive: true });
  await mkdir(localExtSettingsDir, { recursive: true });

  await writeFile(path.join(extDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'AAP Stagehand Runtime',
    version: '1.2.6',
    key: TEST_MANIFEST_KEY,
  }));
  await writeFile(path.join(extDir, 'worker.js'), '// v1.2.6 worker\n');
  await writeFile(path.join(swDir, 'cached-script'), 'old-v1.2.5-worker');
  await writeFile(path.join(localExtSettingsDir, '000003.log'), 'paired-identity-token');
  await writeFile(cookiesFile, 'sqlite-cookies-data');
  await writeFile(prefsPath, JSON.stringify({
    extensions: {
      settings: {
        [extId]: {
          location: 8,
          path: extDir,
          has_started_service_worker: true,
          service_worker_registration_info: { version: '1.2.5' },
        },
      },
    },
  }));

  // 1) Preferences has 1.2.5 while disk has 1.2.6 -> must invalidate Service Worker cache
  const res1 = await invalidateStaleExtensionServiceWorker({
    userDataDir,
    extensionDir: extDir,
    prevState: null,
  });
  assert.equal(res1.invalidated, true);
  assert.equal(res1.extensionVersion, '1.2.6');
  assert.equal(res1.previousSwVersion, '1.2.5');
  assert.equal(existsSync(path.join(defaultDir, 'Service Worker')), false, 'stale Service Worker dir must be removed');
  assert.equal(existsSync(cookiesFile), true, 'Cookies must be preserved');
  assert.equal(existsSync(path.join(localExtSettingsDir, '000003.log')), true, 'Local Extension Settings (pairing identity) must be preserved');

  const updatedPrefs = JSON.parse(await readFile(prefsPath, 'utf8'));
  assert.equal(updatedPrefs.extensions.settings[extId].service_worker_registration_info, undefined);
  assert.equal(updatedPrefs.extensions.settings[extId].has_started_service_worker, false);

  // 2) Same version + same worker.js sha -> no-op when force=false
  await mkdir(swDir, { recursive: true });
  await writeFile(path.join(swDir, 'fresh-script'), 'v1.2.6-worker');
  updatedPrefs.extensions.settings[extId].service_worker_registration_info = { version: '1.2.6' };
  updatedPrefs.extensions.settings[extId].has_started_service_worker = true;
  await writeFile(prefsPath, JSON.stringify(updatedPrefs));

  const res2 = await invalidateStaleExtensionServiceWorker({
    userDataDir,
    extensionDir: extDir,
    prevState: {
      extensionVersion: res1.extensionVersion,
      extensionWorkerSha256: res1.extensionWorkerSha256,
    },
    force: false,
  });
  assert.equal(res2.invalidated, false);
  assert.equal(existsSync(path.join(swDir, 'fresh-script')), true);

  // 3) Same version but worker.js content changed -> must invalidate
  await writeFile(path.join(extDir, 'worker.js'), '// v1.2.6 patched worker\n');
  const res3 = await invalidateStaleExtensionServiceWorker({
    userDataDir,
    extensionDir: extDir,
    prevState: {
      extensionVersion: res1.extensionVersion,
      extensionWorkerSha256: res1.extensionWorkerSha256,
    },
    force: false,
  });
  assert.equal(res3.invalidated, true);
  assert.equal(existsSync(path.join(defaultDir, 'Service Worker')), false);

  // 4) force=true invalidates even when unchanged
  await mkdir(swDir, { recursive: true });
  const res4 = await invalidateStaleExtensionServiceWorker({
    userDataDir,
    extensionDir: extDir,
    prevState: {
      extensionVersion: res3.extensionVersion,
      extensionWorkerSha256: res3.extensionWorkerSha256,
    },
    force: true,
  });
  assert.equal(res4.invalidated, true);
  assert.equal(existsSync(path.join(defaultDir, 'Service Worker')), false);
});
