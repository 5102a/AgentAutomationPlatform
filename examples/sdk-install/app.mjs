/**
 * AAP SDK 独立项目离线安装样例调用方（HOST-SAFE-01，离线、合成驱动）。
 *
 * 由 `scripts/okr-sdk-install-sample.mjs` 复制到空临时项目中运行，只通过包名
 * `agent-automation-platform/sdk` 消费公共入口：能力发现 -> 显式目标绑定 ->
 * 执行（读/写/点击）-> 账本读回 -> 停止绑定（断开）-> 关闭 SDK。
 * 同时可在仓库内直接运行（依赖 package.json 自引用导出）。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { createAapSdk, createSyntheticFixtureDriver, SDK_VERSION } from 'agent-automation-platform/sdk';

function parseDataDir(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--data-dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--data-dir requires a path');
      return { explicit: true, dir: path.resolve(value) };
    }
  }
  return { explicit: false, dir: null };
}

export async function runIndependentApp({ dataDir } = {}) {
  const ownedDir = dataDir ? null : await mkdtemp(path.join(tmpdir(), 'aap-sdk-install-app-'));
  const dir = dataDir || ownedDir;
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir: dir });
  try {
    const target = driver.addTarget({
      domain: 'browser',
      app: 'sdk-install-demo',
      title: 'Install Sample Note',
      position: { x: 24, y: 48, width: 800, height: 600 },
      fields: { '#note': 'initial', '#counter': 0 },
    });

    const caps = await sdk.capabilities({ domain: 'browser', goal: 'independent project reads and writes a note' });
    assert.equal(caps.ok, true);
    assert.equal(caps.driver.synthetic, true);
    assert.equal(caps.sdkVersion, SDK_VERSION);
    assert.equal(typeof caps.contractVersion, 'string');
    assert.equal(caps.contractVersion, sdk.contractVersion);
    assert.ok(Array.isArray(caps.operations) && caps.operations.some(op => op.domain === 'browser' && op.type === 'read_text'));
    assert.ok(caps.operations.some(op => op.domain === 'browser' && op.type === 'set_text'));
    assert.ok(caps.operations.some(op => op.domain === 'browser' && op.type === 'click'));
    assert.ok(Array.isArray(caps.hub.tools) && caps.hub.tools.includes('aap_discover'));

    const listed = await sdk.listTargets({ domain: 'browser' });
    assert.equal(listed.ok, true);
    assert.ok(listed.targets.some(item => item.targetId === target.targetId));

    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'sdk-install-demo',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.state, 'bound');
    assert.equal(bound.target.targetId, target.targetId);
    assert.match(bound.identityHash, /^[a-f0-9]{64}$/);

    const readRes = await sdk.execute(bound.bindingId, {
      operationId: 'install-read-1',
      action: { type: 'read_text', selector: '#note' },
    });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.state, 'completed');
    assert.equal(readRes.effect, 'not_dispatched');
    assert.equal(readRes.result.value, 'initial');

    const writeRes = await sdk.execute(bound.bindingId, {
      operationId: 'install-write-1',
      action: { type: 'set_text', selector: '#note', value: 'installed' },
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.state, 'applied');
    assert.equal(writeRes.effect, 'applied');
    assert.equal(writeRes.result.before, 'initial');
    assert.equal(writeRes.result.after, 'installed');

    const clickRes = await sdk.execute(bound.bindingId, {
      operationId: 'install-click-1',
      action: { type: 'click', selector: '#counter' },
    });
    assert.equal(clickRes.ok, true);
    assert.equal(clickRes.state, 'applied');
    assert.equal(clickRes.result.before, 0);
    assert.equal(clickRes.result.after, 1);

    const readback = await sdk.readResult({ operationId: 'install-write-1' });
    assert.equal(readback.ok, true);
    assert.equal(readback.operation.completed, true);
    assert.equal(readback.operation.unconfirmed, false);
    assert.equal(readback.operation.result.after, 'installed');
    assert.equal(readback.operation.ledger.state, 'applied');
    assert.equal(readback.operation.ledger.effect, 'applied');

    const events = sdk.events({ bindingId: bound.bindingId });
    assert.ok(events.some(event => event.type === 'binding_created'));
    assert.ok(events.some(event => event.type === 'operation_completed'));

    const stopped = await sdk.cancel({ bindingId: bound.bindingId });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.inFlight, 0);
    assert.equal(stopped.dispatchedAfterCancel, 0);

    const afterStop = await sdk.execute(bound.bindingId, {
      operationId: 'install-after-stop-1',
      action: { type: 'read_text', selector: '#note' },
    });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.error.code, 'BINDING_STOPPED');
    assert.equal(afterStop.effect, 'not_dispatched');
    assert.equal(sdk.getBinding(bound.bindingId).binding.state, 'stopped');

    const state = driver.getTargetState(target.targetId);
    assert.equal(state.fields['#note'], 'installed');
    assert.equal(state.fields['#counter'], 1);
    assert.equal(state.writeCount, 2);

    await sdk.close();
    return {
      ok: true,
      sample: 'sdk-install-independent-app',
      sdkVersion: SDK_VERSION,
      contractVersion: caps.contractVersion,
      operationIds: ['install-read-1', 'install-write-1', 'install-click-1', 'install-after-stop-1'],
      targetId: target.targetId,
      writeCount: state.writeCount,
      checks: {
        capabilities: true,
        listTargets: true,
        bind: true,
        read: true,
        write: true,
        click: true,
        readback: true,
        events: true,
        stop: true,
        afterStop: true,
        closed: true,
      },
    };
  } finally {
    await sdk.close().catch(() => {});
    if (ownedDir) await rm(ownedDir, { recursive: true, force: true });
  }
}

const isMain = Boolean(process.argv[1])
  && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const parsed = parseDataDir(process.argv.slice(2));
  runIndependentApp(parsed.dir ? { dataDir: parsed.dir } : {})
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2));
      process.exitCode = 1;
    });
}
