import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  evaluateRegularGate, loadRegistryForCli, parseCliArgs, regularSeed, summarizeGroups, validateBenchmarkRegistry,
} from './benchmarks/run.mjs';
import { selectRegularSuite } from './benchmarks/regular-rotation.mjs';

const load = (...args) => loadRegistryForCli(parseCliArgs(args));
const ids = reg => reg.tasks.map(t => t.id);
const read = async file => JSON.parse(await readFile(new URL('./benchmarks/'+file, import.meta.url),'utf8'));

test('regular modes preserve the original suite, add mobile and never consume holdouts', async () => {
  const original = await read('tasks.json');
  const legacy = await load('--regular','legacy');
  assert.deepEqual(legacy.tasks,original.tasks);
  const fixed = await load('--regular','fixed');
  assert.deepEqual(fixed.tasks.slice(0,66),original.tasks);
  const all = await load('--regular','all');
  assert.equal(fixed.tasks.length,75);
  const reserve=await read('regular-reserve.json');
  assert.equal(all.tasks.length,fixed.tasks.length+reserve.tasks.length);
  assert.deepEqual(fixed.rotation.mobile,all.rotation.mobile);
  assert.equal(new Set(all.tasks.filter(t=>t.mobileScenario).map(t=>t.mobileScenario)).size,9);
  assert.equal(validateBenchmarkRegistry(all).ok,true);
  assert.equal((await load('--ids','R05')).rotation.mode,'all');
  await assert.rejects(load('--regular','bogus'),/Unknown/);
  await assert.rejects(load('--regular','all','--tasks','x'),/cannot be combined/);
  assert.throws(()=>parseCliArgs(['--seed']),/Missing value/);
});

test('rolling selection is replayable, rotates every Monday UTC and preserves all slots',async()=>{
  assert.equal(regularSeed(Date.UTC(2026,11,21)),String(Number(regularSeed(Date.UTC(2026,11,20,23,59)))+1));
  const defaults=await load();
  assert.equal(defaults.rotation.mode,'rolling');
  const used=new Set(), retired=new Set();
  const reserve=await read('regular-reserve.json');
  let last;
  for(let n=0;n<reserve.tasks.length;n++){
    const r=await load('--seed',String(n));
    assert.deepEqual(ids(r),ids(await load('--seed',String(n))));
    assert.equal(r.tasks.length,75);
    assert.equal(r.rotation.retired.length,reserve.windowSize);
    assert.equal(r.rotation.added.length,reserve.windowSize);
    assert.equal(r.rotation.mobile.length,9);
    assert.ok(r.tasks.some(t=>t.expect?.errorCode==='USER_ACCESS_REQUIRED'));
    const check=validateBenchmarkRegistry(r);
    assert.ok(check.ok,check.errors.join('; '));
    assert.deepEqual(check.matrixCoverage,{coveredSlots:57,totalSlots:57,missingSlots:[]});
    if(last) assert.equal(last.filter(id=>!ids(r).includes(id)).length,2);
    last=ids(r);
    for(const id of r.rotation.added) used.add(id);
    for(const id of r.rotation.retired) retired.add(id);
  }
  assert.equal(used.size,reserve.tasks.length);
  assert.equal(retired.size,reserve.tasks.length);
});

test('replacement candidates cannot evict protection or change coverage class', async()=>{
  const base=await read('tasks.json'), mobile=await read('mobile-web-tasks.json'), reserve=await read('regular-reserve.json');
  const original=base.tasks.find(t=>t.id===reserve.tasks[0].replaces);
  const select=()=>selectRegularSuite({base,mobile,reserve,seed:'demo'});
  original.pinned=true;
  assert.throws(select,/Invalid regular/);
  delete original.pinned;
  original.gate='safety';
  assert.throws(select,/Invalid regular/);
  delete original.gate;
  reserve.tasks[0].mode='changed';
  assert.throws(select,/Invalid regular/);
});

test('new tasks retain first-attempt requirements without diluting historical timing gates',()=>{
  const result=(id,ms,ok=true)=>({id,ok,attempts:[{ok,elapsedMs:ms,modelRequests:1}],endToEndMs:ms});
  const baseline={tasks:{old:{bestElapsedMs:20,firstAttemptMs:20,endToEndMs:20}}};
  const policy={minJitterAllowanceMs:0,minEfficiencyRatio:0.8};
  const selection={mobile:['phone'],added:['fresh']};
  const gate=(...rows)=>evaluateRegularGate(rows,baseline,{},policy,selection);
  const measured=gate(result('old',21),result('phone',3000));
  assert.equal(measured.passed,true);
  assert.deepEqual(measured.pendingBaseline,['phone']);
  assert.equal(measured.historical.firstAttemptP95Ms,21);
  assert.ok(gate(result('old',300),result('phone',5)).reasons.includes('first_attempt_p95'));
  assert.ok(gate(result('old',21),result('phone',5,false)).reasons.includes('first_attempt_rate'));
  assert.ok(gate(result('unknown',21),result('phone',5)).reasons.includes('missing_baseline'));
  const groups=summarizeGroups([result('old',20),result('phone',30),result('fresh',100,false)],selection);
  assert.equal(groups.mobile.modelRequests,1);
  assert.deepEqual(groups.newWeb.failedIds,['fresh']);
});

test('declared pending baseline tasks remain pending while historical, empty, and unknown gaps fail closed', async () => {
  const reg = await load('--regular', 'fixed');
  const baseline = await read('baseline.json');
  const policy = { minJitterAllowanceMs: 0, minEfficiencyRatio: 0.8 };
  const result = (id, ms) => ({ id, ok: true, attempts: [{ ok: true, elapsedMs: ms, modelRequests: 1 }], endToEndMs: ms });
  const rows = reg.tasks.map(task => result(task.id, baseline.tasks[task.id]?.bestElapsedMs ?? 1000));
  const pendingIds = reg.tasks.filter(task => task.baselinePending === true).map(task => task.id);
  const gate = (base, ...results) => evaluateRegularGate(results, base, {}, policy, reg.rotation, pendingIds);
  assert.deepEqual(pendingIds, ['F66']);
  const measured = gate(baseline, ...rows);
  assert.equal(Object.hasOwn(baseline.tasks, 'F66'), false);
  assert.equal(measured.passed, true);
  assert.ok(measured.pendingBaseline.includes('F66'));
  for (const id of ['M01', 'M02', 'M03', 'M04', 'M05', 'M06', 'M07', 'M08', 'M09']) {
    assert.ok(measured.pendingBaseline.includes(id));
  }
  assert.equal(measured.baselineCompared, 65);
  assert.ok(measured.historical.firstAttemptP95Ms > 0);
  const missingF01 = { ...baseline, tasks: { ...baseline.tasks } };
  delete missingF01.tasks.F01;
  const f01Gap = gate(missingF01, ...rows);
  assert.equal(f01Gap.passed, false);
  assert.ok(f01Gap.reasons.includes('missing_baseline'));
  assert.equal(f01Gap.pendingBaseline.includes('F01'), false);
  const emptyGap = gate({ ...baseline, tasks: {} }, ...rows.filter(row => row.id !== 'F66'));
  assert.equal(emptyGap.passed, false);
  assert.ok(emptyGap.reasons.includes('missing_baseline'));
  const unknown = gate(baseline, ...rows, result('unknown', 1000));
  assert.equal(unknown.passed, false);
  assert.ok(unknown.reasons.includes('missing_baseline'));
});
