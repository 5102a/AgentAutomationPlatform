import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  REQUIRED_EVIDENCE_FIELDS,
  buildReport,
  computeTrace,
  parseArgs,
  renderMarkdown,
  validateSnapshot,
  validateState,
} from '../scripts/okr-acceptance-trace-baseline.mjs';

const execFileAsync = promisify(execFile);
const scriptFile = fileURLToPath(new URL('../scripts/okr-acceptance-trace-baseline.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const snapshotFile = join(repoRoot, 'docs', 'okr', 'acceptance-trace-snapshot.json');
const stateFile = join(repoRoot, 'docs', 'okr', 'acceptance-trace-state.json');
const docFile = join(repoRoot, 'docs', 'AAP-MAINLINE-20261220.md');

async function loadFixtures() {
  const snapshot = JSON.parse(await readFile(snapshotFile, 'utf8'));
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  return { snapshot, state };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makePassedItem(state, id, overrides = {}) {
  const items = clone(state.items);
  const index = items.findIndex(item => item.id === id);
  assert.notEqual(index, -1, `missing fixture item ${id}`);
  items[index] = {
    ...items[index],
    status: 'passed',
    statusDetail: '正向对照：真实运行通过',
    runMode: 'real',
    authorization: 'not_required',
    evidence: ['real-run-receipt.json'],
    evidenceChecklist: {
      requirement: true,
      execution: true,
      targetVerification: true,
      independentReview: true,
      evidenceReference: true,
    },
    firstPass: true,
    rework: 0,
    gaps: [],
    nextStep: '无',
    ...overrides,
  };
  return { ...clone(state), items };
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptFile, ...args], {
      cwd: repoRoot,
      windowsHide: true,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('snapshot fixture freezes 16 KRs x 26 acceptance items and matches the mainline doc sha256', async () => {
  const { snapshot } = await loadFixtures();
  const docBytes = await readFile(docFile);
  const { createHash } = await import('node:crypto');
  const docSha = createHash('sha256').update(docBytes).digest('hex');

  assert.equal(snapshot.schemaVersion, 'aap-acceptance-trace-snapshot/v1');
  assert.equal(snapshot.source.path, 'docs/AAP-MAINLINE-20261220.md');
  assert.equal(snapshot.source.commitShort, 'f63838c');
  assert.equal(snapshot.source.sha256, docSha);
  assert.equal(snapshot.counts.krs, 16);
  assert.equal(snapshot.counts.acceptanceItems, 26);
  assert.equal(snapshot.counts.primaryKrs, 8);
  assert.equal(snapshot.counts.crossCuttingKrs, 8);
  assert.equal(snapshot.counts.categories, 5);

  validateSnapshot(snapshot);

  assert.equal(snapshot.krs.length, 16);
  assert.equal(snapshot.acceptanceItems.length, 26);
  assert.equal(new Set(snapshot.krs.map(kr => kr.id)).size, 16);
  assert.equal(new Set(snapshot.acceptanceItems.map(item => item.id)).size, 26);
  for (const item of snapshot.acceptanceItems) {
    const owner = snapshot.krs.find(kr => kr.id === item.primaryKr);
    assert.ok(owner, `primary KR missing for ${item.id}`);
    assert.equal(owner.role, 'primary');
    assert.ok(owner.items.includes(item.id));
  }
  // 主责 KR 集合必须完整覆盖 26 项，无重复归属
  const owned = snapshot.krs.filter(kr => kr.role === 'primary').flatMap(kr => kr.items);
  assert.equal(owned.length, 26);
  assert.equal(new Set(owned).size, 26);
});

test('repo state fixture produces an offline/synthetic ledger with zero real passes and honest statistics', async () => {
  const { snapshot, state } = await loadFixtures();
  const report = buildReport({ snapshot, state });

  assert.equal(report.ok, true);
  assert.equal(report.counts.krs, 16);
  assert.equal(report.counts.acceptanceItems, 26);
  assert.deepEqual(REQUIRED_EVIDENCE_FIELDS, [
    'requirement',
    'execution',
    'targetVerification',
    'independentReview',
    'evidenceReference',
  ]);

  assert.deepEqual(report.statusCounts, { passed: 0, not_passed: 26 });
  assert.equal(report.realPass.passed, 0);
  assert.equal(report.realPass.total, 26);
  assert.equal(report.realPass.rate, 0);
  assert.equal(report.realPass.percent, 0);

  assert.equal(report.firstPass.firstPass, 0);
  assert.equal(report.firstPass.total, 26);
  assert.equal(report.firstPass.percent, 0);

  // 23 项各有 1 轮既有离线/合成复核整改（SDK 5 + LIVE 5 + REMOTE 4 + DESK 3 + WEB 6）
  assert.equal(report.rework.itemsWithRework, 23);
  assert.equal(report.rework.totalRounds, 23);
  assert.equal(report.rework.maxPerItem, 1);

  assert.equal(report.evidenceCompleteness.fieldsComplete, 98);
  assert.equal(report.evidenceCompleteness.fieldsTotal, 130);
  assert.equal(report.evidenceCompleteness.fieldPercent, 75.38);
  assert.equal(report.evidenceCompleteness.itemsComplete, 0);
  assert.equal(report.evidenceCompleteness.itemsTotal, 26);
  assert.equal(report.evidenceCompleteness.missingByField.targetVerification.count, 26);
  assert.equal(report.evidenceCompleteness.missingByField.execution.count, 3);
  assert.equal(report.evidenceCompleteness.missingByField.independentReview.count, 3);

  assert.deepEqual(report.runModeCounts, { not_run: 3, offline: 20, synthetic: 3, real: 0 });
  assert.equal(report.authorization.pendingCount, 15);
  assert.equal(report.authorization.grantedCount, 0);

  assert.equal(report.krTable.length, 16);
  assert.equal(report.acceptanceTable.length, 26);
  assert.equal(report.matrix.itemIds.length, 26);
  assert.equal(report.matrix.rows.length, 16);
  const allowedRelations = new Set(['primary', 'cross_cutting', 'not_applicable']);
  for (const row of report.matrix.rows) {
    assert.equal(row.relations.length, 26);
    assert.ok(row.relations.every(relation => allowedRelations.has(relation)));
    const kr = snapshot.krs.find(candidate => candidate.id === row.krId);
    const primaryCount = row.relations.filter(relation => relation === 'primary').length;
    const crossCount = row.relations.filter(relation => relation === 'cross_cutting').length;
    if (kr.role === 'primary') {
      assert.equal(primaryCount, kr.items.length);
      assert.equal(crossCount, 0);
    } else {
      assert.equal(primaryCount, 0);
      assert.equal(crossCount, kr.items.length);
    }
  }
  // 主责矩阵单元格总数与 26 项一一对应，避免重复计数
  const primaryCells = report.matrix.rows.flatMap(row => row.relations).filter(relation => relation === 'primary');
  assert.equal(primaryCells.length, 26);

  assert.equal(report.disclosure.offlineOrSyntheticOnly, true);
  assert.match(report.disclosure.statement, /真实/);
  assert.match(report.disclosure.statement, /item 120/);
  assert.ok(report.disclosure.statement.includes('不代表真实首试'));
});

test('positive control: a fully evidenced real pass is accepted and counted exactly once', async () => {
  const { snapshot, state } = await loadFixtures();
  const passed = makePassedItem(state, 'SDK-01');
  const report = buildReport({ snapshot, state: passed });
  assert.equal(report.statusCounts.passed, 1);
  assert.equal(report.statusCounts.not_passed, 25);
  assert.equal(report.realPass.passed, 1);
  assert.equal(report.realPass.percent, 3.85);
  assert.equal(report.firstPass.firstPass, 1);
  assert.equal(report.firstPass.percent, 3.85);
  // SDK-01 原清单仅缺 targetVerification，通过后 +1 字段
  assert.equal(report.evidenceCompleteness.fieldsComplete, 99);
  assert.equal(report.evidenceCompleteness.itemsComplete, 1);
  assert.equal(report.evidenceCompleteness.fieldPercent, 76.15);
  assert.equal(report.runModeCounts.real, 1);

  // 再次确认 passed 只能被计数一次（防止重复累加）
  const sdk01 = report.acceptanceTable.filter(row => row.id === 'SDK-01');
  assert.equal(sdk01.length, 1);
  assert.equal(sdk01[0].status, 'passed');
  const kr15 = report.krTable.find(kr => kr.id === 'KR1.5');
  assert.equal(kr15.stats.passed, 1);
});

test('CLI positive path writes deterministic JSON evidence and exits 0; unknown args exit 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const outA = join(dir, 'a.json');
    const outB = join(dir, 'b.json');
    const first = await runCli(['--out', outA]);
    assert.equal(first.code, 0, first.stderr);
    const second = await runCli(['--out', outB]);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(await exists(outA), true);
    const textA = await readFile(outA, 'utf8');
    const textB = await readFile(outB, 'utf8');
    assert.equal(textA, textB, '基线输出必须确定性可复现');
    const payload = JSON.parse(textA);
    assert.equal(payload.ok, true);
    assert.equal(payload.snapshot.source.commitShort, 'f63838c');
    assert.equal(payload.snapshot.docSha256Verified, true);
    assert.equal(payload.snapshot.docContentVerified, true);
    assert.equal(payload.statusCounts.passed, 0);
    assert.equal(payload.acceptanceTable.length, 26);

    const badArgs = await runCli(['--unknown-flag']);
    assert.equal(badArgs.code, 2);
    assert.deepEqual(parseArgs(['--out', 'x.json']), {
      help: false,
      json: false,
      out: 'x.json',
      snapshot: null,
      state: null,
      doc: null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('negative: missing required fields fail closed with non-zero exit and no evidence written', async () => {
  const { snapshot, state } = await loadFixtures();
  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    for (const field of ['status', 'evidence', 'firstPass', 'rework', 'gaps']) {
      const broken = clone(state);
      delete broken.items[0][field];
      assert.throws(() => validateState(broken, snapshot), error => {
        assert.match(String(error.message), new RegExp(field));
        return true;
      }, `deleting ${field} must fail closed`);

      const statePath = join(dir, `missing-${field}.json`);
      const outPath = join(dir, `out-missing-${field}.json`);
      await writeFile(statePath, JSON.stringify(broken), 'utf8');
      const result = await runCli(['--state', statePath, '--out', outPath]);
      assert.notEqual(result.code, 0, `missing ${field} must exit non-zero`);
      assert.equal(await exists(outPath), false, 'fail-closed must not write evidence file');
    }

    const missingChecklistField = clone(state);
    delete missingChecklistField.items[1].evidenceChecklist.execution;
    assert.throws(() => validateState(missingChecklistField, snapshot), /evidenceChecklist|execution/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('negative: fake passes are rejected (not-run, offline/synthetic, pending authorization, no evidence, incomplete checklist)', async () => {
  const { snapshot, state } = await loadFixtures();
  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const cases = [
      { name: 'not-run item marked passed', overrides: { runMode: 'not_run' }, pattern: /未运行/ },
      { name: 'offline item marked passed', overrides: { runMode: 'offline' }, pattern: /离线|合成/ },
      { name: 'synthetic item marked passed', overrides: { runMode: 'synthetic' }, pattern: /离线|合成/ },
      { name: 'pending authorization marked passed', overrides: { authorization: 'pending' }, pattern: /授权/ },
      { name: 'passed without evidence refs', overrides: { evidence: [] }, pattern: /证据/ },
      {
        name: 'passed with incomplete evidence checklist',
        overrides: { evidenceChecklist: {
          requirement: true,
          execution: true,
          targetVerification: false,
          independentReview: true,
          evidenceReference: true,
        } },
        pattern: /targetVerification|证据清单/,
      },
      { name: 'firstPass true with rework', overrides: { firstPass: true, rework: 1 }, pattern: /首试|firstPass|返工/ },
    ];

    for (const scenario of cases) {
      const broken = makePassedItem(state, 'SDK-01', scenario.overrides);
      assert.throws(() => validateState(broken, snapshot), error => {
        assert.match(String(error.message), scenario.pattern, `${scenario.name} message was: ${error.message}`);
        return true;
      }, scenario.name);
    }

    // firstPass=true 但 status=not_passed 也是伪通过
    const firstPassOnNotPassed = clone(state);
    firstPassOnNotPassed.items[0].firstPass = true;
    assert.throws(() => validateState(firstPassOnNotPassed, snapshot), /firstPass|首试/);

    // 逐条 CLI fail-closed：无论哪种伪通过，退出码非 0 且不落盘
    const statePath = join(dir, 'fake-pass.json');
    await writeFile(statePath, JSON.stringify(makePassedItem(state, 'SDK-01', { runMode: 'not_run' })), 'utf8');
    const outPath = join(dir, 'out-fake-pass.json');
    const result = await runCli(['--state', statePath, '--out', outPath]);
    assert.equal(result.code, 1);
    assert.equal(await exists(outPath), false);
    assert.equal(result.stdout.includes('"ok": true'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('negative: duplicate counting and incomplete coverage are rejected', async () => {
  const { snapshot, state } = await loadFixtures();

  const duplicated = clone(state);
  duplicated.items.push(clone(duplicated.items[0]));
  assert.throws(() => validateState(duplicated, snapshot), /重复|duplicate/i);

  const duplicateReplace = clone(state);
  duplicateReplace.items[1] = clone(duplicateReplace.items[0]);
  assert.throws(() => validateState(duplicateReplace, snapshot), /重复|duplicate|SDK-02/i);

  const incomplete = clone(state);
  incomplete.items.pop();
  assert.throws(() => validateState(incomplete, snapshot), /26|覆盖|缺失|SDK|REMOTE-04/i);

  const unknownItem = clone(state);
  unknownItem.items.push({ ...clone(unknownItem.items[0]), id: 'FAKE-99' });
  assert.throws(() => validateState(unknownItem, snapshot), /FAKE-99|未知|重复/);

  const badRework = clone(state);
  badRework.items[0].rework = -1;
  assert.throws(() => validateState(badRework, snapshot), /rework|返工/);

  const fractionalRework = clone(state);
  fractionalRework.items[0].rework = 1.5;
  assert.throws(() => validateState(fractionalRework, snapshot), /rework|返工/);

  const duplicateKr = clone(snapshot);
  duplicateKr.krs[1].id = duplicateKr.krs[0].id;
  assert.throws(() => validateSnapshot(duplicateKr), /重复|KR/);

  const shortSnapshot = clone(snapshot);
  shortSnapshot.acceptanceItems.pop();
  assert.throws(() => validateSnapshot(shortSnapshot), /26|验收/);
});

test('negative: tampered snapshot sha256 or doc content fails closed via CLI', async () => {
  const { snapshot } = await loadFixtures();
  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const tampered = clone(snapshot);
    tampered.source.sha256 = '0'.repeat(64);
    const tamperedPath = join(dir, 'tampered-snapshot.json');
    await writeFile(tamperedPath, JSON.stringify(tampered), 'utf8');
    const outA = join(dir, 'out-a.json');
    const resultA = await runCli(['--snapshot', tamperedPath, '--out', outA]);
    assert.equal(resultA.code, 1);
    assert.equal(await exists(outA), false);
    assert.match(resultA.stderr, /sha256|哈希|快照/);

    const docCopy = join(dir, 'doc.md');
    await writeFile(docCopy, 'tampered mainline doc\n', 'utf8');
    const outB = join(dir, 'out-b.json');
    const resultB = await runCli(['--doc', docCopy, '--out', outB]);
    assert.equal(resultB.code, 1);
    assert.equal(await exists(outB), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('negative: duplicate item references inside a KR are rejected; cross-KR references count once globally', async () => {
  const { snapshot, state } = await loadFixtures();
  const duplicated = clone(snapshot);
  const kr21 = duplicated.krs.find(kr => kr.id === 'KR2.1');
  kr21.items = ['WEB-07', 'WEB-07', 'DESK-04', 'SDK-02'];
  assert.throws(() => validateSnapshot(duplicated), /KR2\.1.*重复|重复.*KR2\.1/);

  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const snapshotPath = join(dir, 'duplicated-kr-items.json');
    await writeFile(snapshotPath, JSON.stringify(duplicated), 'utf8');
    const outPath = join(dir, 'out.json');
    const result = await runCli(['--snapshot', snapshotPath, '--out', outPath]);
    assert.equal(result.code, 1);
    assert.equal(await exists(outPath), false);
    assert.match(result.stderr, /KR2\.1|重复/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 同一验收项可被主责 KR 与贯穿 KR 同时引用：全局只计一次，KR 行内各自只计一次
  const report = buildReport({ snapshot, state });
  assert.equal(report.realPass.total, 26);
  assert.equal(report.evidenceCompleteness.fieldsTotal, 130);
  assert.equal(report.krTable.reduce((total, kr) => total + kr.stats.items, 0), 56);
  assert.deepEqual(
    report.krTable.filter(kr => kr.items.includes('SDK-01')).map(kr => kr.id),
    ['KR1.5', 'KR2.3', 'KR3.1'],
  );
  for (const kr of report.krTable) {
    assert.equal(new Set(kr.items).size, kr.items.length, `${kr.id} items must stay unique`);
  }
  const kr21Row = report.krTable.find(kr => kr.id === 'KR2.1');
  assert.deepEqual(kr21Row.items, ['WEB-07', 'DESK-04', 'SDK-02']);
  assert.equal(kr21Row.stats.items, 3);
  assert.equal(kr21Row.stats.reworkRounds, 3);
  assert.equal(kr21Row.stats.evidenceFieldsTotal, 15);
  const matrixKr21 = report.matrix.rows.find(row => row.krId === 'KR2.1');
  assert.equal(matrixKr21.relations.filter(relation => relation === 'cross_cutting').length, 3);
});

test('negative: tampered snapshot body or source commit fails closed even when sha256 is unchanged', async () => {
  const { snapshot } = await loadFixtures();
  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const bodyTampered = clone(snapshot);
    bodyTampered.krs.find(kr => kr.id === 'KR2.1').criteria = '被篡改的达标条件';
    validateSnapshot(bodyTampered);
    const krPath = join(dir, 'tampered-kr-body.json');
    await writeFile(krPath, JSON.stringify(bodyTampered), 'utf8');
    const outKr = join(dir, 'out-kr.json');
    const krResult = await runCli(['--snapshot', krPath, '--out', outKr]);
    assert.equal(krResult.code, 1);
    assert.equal(await exists(outKr), false);
    assert.match(krResult.stderr, /正文|内容|不一致|主线文档/);

    const itemTampered = clone(snapshot);
    itemTampered.acceptanceItems[0].passCriteria = '被篡改的通过标准';
    validateSnapshot(itemTampered);
    const itemPath = join(dir, 'tampered-item-body.json');
    await writeFile(itemPath, JSON.stringify(itemTampered), 'utf8');
    const outItem = join(dir, 'out-item.json');
    const itemResult = await runCli(['--snapshot', itemPath, '--out', outItem]);
    assert.equal(itemResult.code, 1);
    assert.equal(await exists(outItem), false);
    assert.match(itemResult.stderr, /正文|内容|不一致|主线文档/);

    const badCommit = clone(snapshot);
    badCommit.source.commit = '1'.repeat(40);
    assert.throws(() => validateSnapshot(badCommit), /commit|提交/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('negative: state snapshotId binding is enforced', async () => {
  const { snapshot, state } = await loadFixtures();
  const missingField = clone(state);
  delete missingField.basis.mainlineSnapshotId;
  assert.throws(() => validateState(missingField, snapshot), /snapshotId|绑定/);

  const mismatched = clone(state);
  mismatched.basis.mainlineSnapshotId = 'AAP-MAINLINE-20261220-acceptance-trace-v0';
  assert.throws(() => validateState(mismatched, snapshot), /snapshotId|不一致/);

  const missingBasis = clone(state);
  delete missingBasis.basis;
  assert.throws(() => validateState(missingBasis, snapshot), /basis|snapshotId|绑定/);

  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const statePath = join(dir, 'mismatched-state.json');
    await writeFile(statePath, JSON.stringify(mismatched), 'utf8');
    const outPath = join(dir, 'out.json');
    const result = await runCli(['--state', statePath, '--out', outPath]);
    assert.equal(result.code, 1);
    assert.equal(await exists(outPath), false);
    assert.match(result.stderr, /snapshotId|绑定|不一致/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('markdown report lists 16 KRs, 26 items and the honest disclosure', async () => {
  const { snapshot, state } = await loadFixtures();
  const report = computeTrace(snapshot, state);
  const markdown = renderMarkdown(report);
  assert.match(markdown, /AAP KR3\.1 26 项验收逐项追踪台账/);
  assert.match(markdown, /16 KR/);
  assert.match(markdown, /26 项/);
  for (const kr of snapshot.krs) assert.match(markdown, new RegExp(kr.id.replace('.', '\\.')));
  for (const item of snapshot.acceptanceItems) assert.match(markdown, new RegExp(item.id));
  assert.match(markdown, /真实首试/);
  assert.match(markdown, /item 120/);
  assert.match(markdown, /0\s*\/\s*26/);
});

function forgeRealPass(state, id, overrides = {}) {
  const items = clone(state.items);
  const index = items.findIndex(item => item.id === id);
  assert.notEqual(index, -1, `missing fixture item ${id}`);
  items[index] = {
    ...items[index],
    status: 'passed',
    runMode: 'real',
    authorization: 'granted',
    evidenceChecklist: {
      requirement: true,
      execution: true,
      targetVerification: true,
      independentReview: true,
      evidenceReference: true,
    },
    firstPass: true,
    rework: 0,
    gaps: [],
    ...overrides,
  };
  return { ...clone(state), items };
}

test('negative: 5 维证据清单逐维缺失都不得计为真实通过', async () => {
  const { snapshot, state } = await loadFixtures();
  const allTrue = {
    requirement: true,
    execution: true,
    targetVerification: true,
    independentReview: true,
    evidenceReference: true,
  };
  for (const field of REQUIRED_EVIDENCE_FIELDS) {
    const broken = makePassedItem(state, 'SDK-01', { evidenceChecklist: { ...allTrue, [field]: false } });
    assert.throws(() => validateState(broken, snapshot), error => {
      assert.match(String(error.message), new RegExp(field));
      assert.match(String(error.message), /伪通过/);
      return true;
    }, `passed with ${field}=false must fail closed`);
  }
});

test('negative: 离线/合成/未运行自述证据伪标 runMode=real 通过必须被拒绝', async () => {
  const { snapshot, state } = await loadFixtures();

  // 诚实真实通过仍被接受（防过拒）
  assert.doesNotThrow(() => validateState(makePassedItem(state, 'SDK-01'), snapshot));
  // 冻结状态里的离线/合成/未运行项不得因改标 runMode=real 而通过
  for (const id of ['SDK-01', 'DESK-01', 'WEB-01']) {
    const forged = forgeRealPass(state, id);
    assert.throws(() => validateState(forged, snapshot), error => {
      assert.match(String(error.message), new RegExp(id));
      assert.match(String(error.message), /伪通过/);
      assert.match(String(error.message), /runMode=real/);
      return true;
    }, `${id} 伪标 real 必须 fail-closed`);
  }
  // 显式自述 runMode=synthetic 的通过项同样被拒
  const selfDeclared = makePassedItem(state, 'SDK-02', { statusDetail: '复算通过（runMode=synthetic 合成基线）' });
  assert.throws(() => validateState(selfDeclared, snapshot), /伪通过/);
  // 未通过项不受影响（冻结状态本就含离线/合成自述）
  assert.doesNotThrow(() => validateState(state, snapshot));

  const dir = await mkdtemp(join(tmpdir(), 'aap-acceptance-trace-'));
  try {
    const statePath = join(dir, 'forged-real-pass.json');
    const outPath = join(dir, 'out-forged.json');
    await writeFile(statePath, JSON.stringify(forgeRealPass(state, 'DESK-01')), 'utf8');
    const result = await runCli(['--state', statePath, '--out', outPath]);
    assert.equal(result.code, 1);
    assert.equal(await exists(outPath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function forgeRealPassKeepingText(state, id, { clearNextStep = false } = {}) {
  const items = clone(state.items);
  const index = items.findIndex(item => item.id === id);
  assert.notEqual(index, -1, `missing fixture item ${id}`);
  items[index] = {
    ...items[index],
    status: 'passed',
    runMode: 'real',
    authorization: 'granted',
    evidenceChecklist: {
      requirement: true,
      execution: true,
      targetVerification: true,
      independentReview: true,
      evidenceReference: true,
    },
    firstPass: true,
    rework: 0,
  };
  if (clearNextStep) {
    items[index].nextStep = '无';
    items[index].gaps = [];
  }
  return { ...clone(state), items };
}

test('negative: 冻结状态全部 26 项伪标 runMode=real 通过必须 26/26 被拒', async () => {
  const { snapshot, state } = await loadFixtures();
  assert.equal(state.items.length, 26);
  const accepted = [];
  for (const item of state.items) {
    for (const clearNextStep of [false, true]) {
      const forged = forgeRealPassKeepingText(state, item.id, { clearNextStep });
      try {
        validateState(forged, snapshot);
        accepted.push(`${item.id}${clearNextStep ? '(nextStep=无)' : ''}`);
      } catch (error) {
        assert.match(String(error.message), /伪通过/);
        assert.match(String(error.message), new RegExp(item.id));
      }
    }
  }
  assert.deepEqual(accepted, [], `伪标 real 放行项：${accepted.join(', ')}`);
  // 诚实真实通过仍被接受（防过拒）
  assert.doesNotThrow(() => validateState(makePassedItem(state, 'SDK-01'), snapshot));
});

test('negative: 对抗变体（JSON/英文/中文离线合成未运行表述）逐字段全部被拒', async () => {
  const { snapshot, state } = await loadFixtures();
  const variants = [
    '{"runMode":"offline"}',
    '{"runMode":"synthetic"}',
    'offline-only',
    'offline check',
    'not run',
    'synthetic-driver',
    'synthetic',
    'mock-only',
    'pending_user',
    '离线已本地验收待合并',
    '合成时钟停止延迟 0ms',
    '未运行',
    '待真机验证',
    '无真实运行证据',
    '未做',
  ];
  const fields = ['statusDetail', 'nextStep', 'evidence', 'gaps'];
  const accepted = [];
  for (const text of variants) {
    for (const field of fields) {
      const forged = makePassedItem(state, 'SDK-01');
      const target = forged.items.find(item => item.id === 'SDK-01');
      if (field === 'evidence') target.evidence = [...target.evidence, text];
      else if (field === 'gaps') target.gaps = [text];
      else target[field] = text;
      try {
        validateState(forged, snapshot);
        accepted.push(`${field}<-${text}`);
      } catch (error) {
        assert.match(String(error.message), /伪通过/);
      }
    }
  }
  assert.deepEqual(accepted, [], `对抗变体放行：${accepted.join(' ; ')}`);
});
