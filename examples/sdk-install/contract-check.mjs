/**
 * AAP SDK 安装后契约/兼容检查样例（HOST-SAFE-01，离线、合成驱动）。
 *
 * 在已安装 `agent-automation-platform` 的项目中运行：读取已安装包内的冻结契约夹具
 * （contract-v1.json / contract-v2-breaking.json），通过公共入口 `agent-automation-platform/sdk`
 * 实际校准当前运行时表面，然后输出：
 * - 已安装包版本与契约版本；
 * - 旧版 v1.0.0 调用方兼容判定与冻结 v1 表面检查；
 * - 声明不兼容的 v2.0.0 破坏性契约是否在升级前被检测并阻断（major_mismatch + 缺失表面）。
 * 本样例只做检测，不安装 v2，也不实现 v2 API。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as sdkEntry from 'agent-automation-platform/sdk';

const {
  SDK_CONTRACT_VERSION,
  SDK_VERSION,
  checkCallerCompatibility,
  createAapSdk,
  createSyntheticFixtureDriver,
} = sdkEntry;

async function readInstalledSurface(dataDir, pkgDir, contractV1) {
  const driver = createSyntheticFixtureDriver();
  const sdk = createAapSdk({ driver, dataDir });
  const observedErrors = new Set();
  const observedEvents = new Set();
  const collect = result => {
    if (result?.error?.code) observedErrors.add(result.error.code);
    return result;
  };
  try {
    const target = driver.addTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      title: 'Contract Note',
      fields: { '#note': 'v1', '#counter': 0 },
    });
    const caps = await sdk.capabilities({ domain: 'browser', goal: 'installed contract surface check' });
    assert.equal(caps.ok, true);
    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    assert.equal(bound.ok, true);
    const writeRes = await sdk.execute(bound.bindingId, {
      operationId: 'contract-write-1',
      action: { type: 'set_text', selector: '#note', value: 'v2' },
    });
    assert.equal(writeRes.ok, true);
    const readback = await sdk.readResult({ operationId: 'contract-write-1' });
    assert.equal(readback.ok, true);

    collect(await sdk.execute(bound.bindingId, {
      operationId: 'contract-write-1',
      action: { type: 'set_text', selector: '#note', value: 'replay' },
    }));
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'contract-denied-1',
      action: { type: 'set_text', selector: '#secret', value: 'x' },
    }));
    collect(await sdk.listTargets({ domain: 'invalid-domain' }));
    collect(await sdk.readResult('contract-missing-1'));
    driver.loseNextReceipt({ mode: 'unknown' });
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'contract-unknown-1',
      action: { type: 'set_text', selector: '#note', value: 'unknown' },
    }));
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'contract-unknown-1',
      action: { type: 'set_text', selector: '#note', value: 'retry' },
    }));
    driver.holdNextAction({ delayMs: 5_000 });
    const holding = driver.waitForEvent('action_holding');
    const pendingCancel = sdk.execute(bound.bindingId, {
      operationId: 'contract-cancel-1',
      action: { type: 'set_text', selector: '#note', value: 'late' },
    });
    await holding;
    await sdk.cancel({ operationId: 'contract-cancel-1' });
    collect(await pendingCancel);
    collect(await sdk.execute(bound.bindingId, {
      operationId: 'contract-stopped-1',
      action: { type: 'read_text', selector: '#note' },
    }));
    const lostTarget = driver.addTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      title: 'Contract Lost',
      fields: { '#note': 'OLD' },
    });
    const boundLost = await sdk.bindTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      targetId: lostTarget.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    driver.closeTarget(lostTarget.targetId);
    collect(await sdk.execute(boundLost.bindingId, {
      operationId: 'contract-lost-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    collect(await sdk.execute(boundLost.bindingId, {
      operationId: 'contract-lost-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    const replacement = driver.addTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      title: 'Contract Lost',
      fields: { '#note': 'NEW' },
    });
    const boundReplacement = await sdk.bindTarget({
      domain: 'browser',
      app: 'sdk-install-contract',
      targetId: replacement.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    collect(await sdk.execute(boundReplacement.bindingId, {
      operationId: 'contract-lost-1',
      action: { type: 'set_text', selector: '#note', value: 'X' },
    }));
    for (const event of sdk.events()) observedEvents.add(event.type);

    const packageJson = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
    const indexSource = await readFile(path.join(pkgDir, 'sdk', 'index.mjs'), 'utf8');
    const leaseSource = await readFile(path.join(pkgDir, 'mcp', 'shared', 'cross-process-lease.mjs'), 'utf8');
    const stateKernelSource = await readFile(path.join(pkgDir, 'mcp', 'shared', 'state-kernel.mjs'), 'utf8');
    const implementationSource = `${indexSource}\n${leaseSource}\n${stateKernelSource}`;
    const surface = {
      packageExports: Object.keys(packageJson.exports || {}),
      entryExports: Object.keys(sdkEntry),
      sdkMethods: Object.keys(sdk),
      capabilityFields: Object.keys(caps),
      bindingFields: Object.keys(bound),
      executeResultFields: Object.keys(writeRes),
      readbackEnvelopeFields: Object.keys(readback),
      operationFields: Object.keys(readback.operation),
      domains: Object.keys(caps.domains),
      actionTypes: [...new Set(caps.operations.map(op => op.type))],
      syntheticDriverMethods: Object.keys(driver),
      errorCodes: contractV1.surface.errorCodes.filter(code => observedErrors.has(code) || implementationSource.includes(`'${code}'`)),
      eventTypes: contractV1.surface.eventTypes.filter(type => observedEvents.has(type)),
    };
    return {
      packageJson,
      surface,
      capabilitiesContractVersion: caps.contractVersion,
      observed: {
        errorCodes: [...observedErrors].sort(),
        eventTypes: [...observedEvents].sort(),
      },
    };
  } finally {
    await sdk.close().catch(() => {});
  }
}

export async function runContractCheck({ dataDir } = {}) {
  const require = createRequire(import.meta.url);
  const pkgDir = path.dirname(require.resolve('agent-automation-platform/package.json'));
  const compatModule = await import(pathToFileURL(path.join(pkgDir, 'sdk', 'compat', 'compat.mjs')).href);
  const { checkContractSurface } = compatModule;
  const contractV1 = JSON.parse(await readFile(path.join(pkgDir, 'sdk', 'compat', 'contract-v1.json'), 'utf8'));
  const contractV2 = JSON.parse(await readFile(path.join(pkgDir, 'sdk', 'compat', 'contract-v2-breaking.json'), 'utf8'));
  const ownedDir = dataDir ? null : await mkdtemp(path.join(tmpdir(), 'aap-sdk-install-contract-'));
  const dir = dataDir || ownedDir;
  try {
    const { packageJson, surface, capabilitiesContractVersion, observed } = await readInstalledSurface(dir, pkgDir, contractV1);
    const v1Compatibility = checkCallerCompatibility(contractV1.contractVersion);
    const v1Surface = checkContractSurface(contractV1, surface);
    const v2Compatibility = checkCallerCompatibility(contractV2.contractVersion);
    const v2Surface = checkContractSurface(contractV2, surface);
    return {
      ok: true,
      sample: 'sdk-install-contract-check',
      packageName: packageJson.name,
      packageVersion: packageJson.version,
      sdkVersion: SDK_VERSION,
      sdkContractVersion: SDK_CONTRACT_VERSION,
      capabilitiesContractVersion,
      v1ContractVersion: contractV1.contractVersion,
      v1Compatibility,
      v1Surface,
      v2ContractVersion: contractV2.contractVersion,
      v2Compatibility,
      v2Surface,
      v2Blocked: v2Compatibility.compatible === false && v2Surface.ok === false,
      v2BreakingChanges: Array.isArray(contractV2.breakingChanges) ? contractV2.breakingChanges : [],
      observed,
      surface,
    };
  } finally {
    if (ownedDir) await rm(ownedDir, { recursive: true, force: true });
  }
}

const isMain = Boolean(process.argv[1])
  && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  runContractCheck()
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2));
      process.exitCode = 1;
    });
}
