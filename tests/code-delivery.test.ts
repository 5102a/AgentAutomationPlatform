import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { Check } from 'typebox/value';
import { createClient } from '@aap/sdk';
import type { Claim, JsonObject } from '@aap/core';
import { CODE_DELIVERY, deliveryStages, receiptContract, receiptError, type StageReceipt } from '../src/delivery/protocol.ts';
import { runGit } from '../src/orchestration/code-workflow.ts';
import { codeDeliveryCapabilities, type DeliveryTransport } from '../src/execution/t3-delivery.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { createApi } from '../src/server/http.ts';

const goal = { objective: '测试代码交付状态机', acceptance: ['候选文本变化'] };

test('阶段回执绑定轮次、候选和每项验收标准', () => {
  const expected = { taskId: randomUUID(), stage: 'accept' as const, attemptId: randomUUID(), inputDigest: 'a'.repeat(64) };
  const candidateSha = 'b'.repeat(40);
  const receipt = { ...expected, candidateSha, verdict: 'passed', evidence: ['实际检查'], summary: '验收通过',
    criteria: [{ id: 'AC-1', passed: true, evidence: '已检查文件' }] };
  assert.equal(receiptError(receipt, expected, goal, candidateSha), undefined);
  assert.match(receiptError({ ...receipt, attemptId: randomUUID() }, expected, goal, candidateSha)!, /轮次/);
  assert.match(receiptError(receipt, expected, goal, 'c'.repeat(40))!, /候选/);
  assert.match(receiptError({ ...receipt, criteria: [] }, expected, goal, candidateSha)!, /回执/);
});

test('本轮 Schema 明确区分验收编号、顶层证据与字段格式', () => {
  const expected = { taskId: randomUUID(), stage: 'quick' as const, attemptId: randomUUID(), inputDigest: 'a'.repeat(64) };
  const spec = { objective: '修复版本门禁', acceptance: ['拒绝不支持的版本', '允许支持的版本', '保留原有上界'] };
  const contract = receiptContract(expected, spec);
  const schema = JSON.parse(JSON.stringify(contract.receiptSchema));
  assert.deepEqual(contract.acceptanceCriteria.map(item => item.id), ['AC-1', 'AC-2', 'AC-3']);
  const criteria = contract.acceptanceCriteria.map(item => ({ id: item.id, passed: true, evidence: '命令退出码符合预期' }));
  const good = { ...expected, verdict: 'passed', summary: '通过', candidateSha: 'b'.repeat(40),
    criteria, evidence: ['额外兼容性检查与基线一致'] };
  const missingEvidence = { ...good };
  delete (missingEvidence as Partial<typeof good>).evidence;
  const extraCriterion = { ...good, criteria: [...criteria, { ...criteria[0], id: 'AC-4' }] };
  const duplicateCriterion = { ...good, criteria: [criteria[0], criteria[0], criteria[2]] };
  assert.equal(Check(schema, good), true);
  assert.equal(Check(schema, { ...good, criteria: [...criteria].reverse() }), true);
  assert.equal(Check(schema, missingEvidence), false);
  assert.equal(Check(schema, extraCriterion), false);
  assert.equal(Check(schema, duplicateCriterion), false);
  assert.equal(Check(schema, { ...good, attemptId: randomUUID() }), false);
  assert.equal(receiptError(good, expected, spec), undefined);
  assert.match(receiptError(missingEvidence, expected, spec)!, /顶层字段 evidence/);
  assert.match(receiptError(extraCriterion, expected, spec)!, /多了 1 个未登记编号.*AC-1、AC-2、AC-3.*顶层 evidence/);
  assert.match(receiptError(duplicateCriterion, expected, spec)!, /缺少 AC-2.*1 个重复编号/);
  assert.match(receiptError({ ...good, criteria: [{ ...criteria[0], passed: 'true' }] }, expected, spec)!, /\/criteria\/0\/passed/);
  assert.equal(Check(schema, { ...expected, verdict: 'needs_user_input', summary: '需要确认', items: ['请确认版本'], impact: '无法确定兼容范围' }), true);
  assert.equal(Check(schema, { ...expected, verdict: 'needs_rework', summary: '暂未通过', evidence: ['实跑失败'] }), true);
});

test('派发 Schema 固定候选提交和语义分流值', () => {
  const expected = { taskId: randomUUID(), stage: 'review' as const, attemptId: randomUUID(), inputDigest: 'a'.repeat(64) };
  const candidateSha = 'b'.repeat(40);
  const review = receiptContract(expected, goal, candidateSha).receiptSchema;
  const good = { ...expected, verdict: 'passed', summary: '评审通过', candidateSha, evidence: ['检查了实际候选'], findings: [] };
  assert.equal(Check(review, good), true);
  assert.equal(Check(review, { ...good, findings: ['有阻塞项'] }), false);
  assert.equal(Check(review, { ...good, candidateSha: 'c'.repeat(40) }), false);
  const design = { ...expected, stage: 'design' as const };
  const branch = receiptContract(design, goal, undefined, ['direct', 'compatible']).receiptSchema;
  const result = { ...design, verdict: 'passed', summary: '设计通过', plan: '给出方案', verification: ['说明验证方法'], evidence: ['核对真实调用方'] };
  assert.equal(Check(branch, { ...result, deliveryPath: 'direct' }), true);
  assert.equal(Check(branch, { ...result, deliveryPath: '随便选一个' }), false);
  assert.equal(Check(branch, result), false);
});

const database = process.env.AAP_TEST_DATABASE_URL;
test('四阶段上升、版本变更、返工与 T3 派发对账通过真实 PostgreSQL', {
  skip: !database && '需要隔离的 AAP_TEST_DATABASE_URL',
}, async () => {
  const schema = 'aap_delivery_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: '-c search_path=' + schema });
  const tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'aap-delivery-test-')));
  const repo = join(tempRoot, 'repo');
  const artifacts = join(tempRoot, 'artifacts');
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    await migrate(pool);
    await mkdir(repo);
    await mkdir(artifacts);
    await runGit(repo, ['init', '-q']);
    await runGit(repo, ['config', 'user.name', 'AAP Test']);
    await runGit(repo, ['config', 'user.email', 'aap-test@example.invalid']);
    await writeFile(join(repo, 'sample.txt'), 'base\n');
    await runGit(repo, ['add', '--', 'sample.txt']);
    await runGit(repo, ['commit', '-qm', 'fixture']);
    const base = await runGit(repo, ['rev-parse', 'HEAD']);
    const tasks = new PgTasks(pool);
    const registry = new PgWorkerRegistry(pool);
    app = await createApi(tasks, null, { artifactDir: artifacts, enableCodeDelivery: true, port: 9786 });
    const client = createClient({ baseUrl: 'http://127.0.0.1:9786', fetch: (async (url, options) => {
      const target = new URL(String(url));
      const res = await app!.inject({
        url: target.pathname + target.search, method: (options?.method ?? 'GET') as 'GET' | 'POST',
        headers: { ...Object.fromEntries(new Headers(options?.headers)), host: target.host },
        ...(typeof options?.body === 'string' ? { payload: options.body } : {}),
      });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch });
    const listed = (await client.listWorkflows()).find(flow => flow.id === CODE_DELIVERY);
    assert.ok(listed?.inputSchema.description);
    assert.ok(listed?.goalSchema?.description);
    const request = { title: '测试流水线', workflow: CODE_DELIVERY, goal,
      input: { originalRequest: '完善候选文本', repository: 'aap', baseCommit: base, allowedPaths: ['sample.txt'] } };
    const taskId = randomUUID();
    assert.equal((await client.createTask(request, taskId)).id, taskId);
    assert.equal((await client.createTask(request, taskId)).id, taskId);
    const asked = new Set<string>();
    const starts = new Map<string, string>();
    let lostResponse = true;
    let reviewed = false;
    let changes = 0;
    const transport: DeliveryTransport = {
      profile: 'fixture',
      register: async () => 'fixture-project',
      find: async (_, _project, label) => starts.get(label),
      poll: async () => 'settled',
      async start(cwd, _project, label) {
        assert.ok(!starts.has(label), '同一外部派发不得重复');
        const run = randomUUID();
        starts.set(label, run);
        const input = JSON.parse(await readFile(join(cwd, '.aap-stage-input.json'), 'utf8')) as {
          expected: Pick<StageReceipt, 'taskId' | 'stage' | 'attemptId' | 'inputDigest'>;
          candidateSha?: string;
        };
        const { stage } = input.expected;
        const receipt: StageReceipt = { ...input.expected, verdict: 'passed', summary: '有证据',
          evidence: ['fixture check'], ...(input.candidateSha ? { candidateSha: input.candidateSha } : {}) };
        if (!asked.has(stage)) {
          asked.add(stage);
          receipt.verdict = 'needs_user_input';
          receipt.items = ['确认范围'];
          receipt.impact = '当前阶段需要验证条件';
        } else if (stage === 'design') {
          receipt.plan = '更新 sample.txt';
          receipt.verification = ['核对内容'];
        } else if (stage === 'develop') {
          await writeFile(join(cwd, 'sample.txt'), 'candidate ' + ++changes);
          await runGit(cwd, ['add', '--', 'sample.txt']);
          await runGit(cwd, ['commit', '-qm', 'candidate']);
          receipt.candidateSha = await runGit(cwd, ['rev-parse', 'HEAD']);
        } else if (stage === 'review') {
          receipt.findings = [];
          if (!reviewed) {
            reviewed = true;
            receipt.verdict = 'needs_rework';
            receipt.evidence = ['第一候选需要修正'];
          }
        } else {
          receipt.criteria = [{ id: 'AC-1', passed: true, evidence: '已核对候选' }];
        }
        await writeFile(join(cwd, '.aap-stage-receipt.json'), JSON.stringify(receipt));
        if (lostResponse) {
          lostResponse = false;
          throw new Error('模拟 T3 已受理但响应丢失');
        }
        return run;
      },
    };
    const capabilities = codeDeliveryCapabilities({ tasks, repoRoot: repo, artifactDir: artifacts, transport, pollMs: 1 });
    const workerId = 'delivery-fixture-' + randomUUID();
    await registry.registerOrHeartbeat({ workerId, host: 'fixture', pid: process.pid, capabilities: [...capabilities.keys()] });
    const claim = () => registry.claimFairStep({ workerId, leaseMs: 90_000 });
    async function step(current: Claim) {
      const output: JsonObject = await capabilities.get(current.capability)!(current, new AbortController().signal);
      assert.equal(await tasks.finish(current, { output }), true);
    }
    let iterations = 0;
    while (++iterations < 20) {
      const detail = await client.getTask(taskId);
      if (detail.task.status === 'delivered') break;
      if (detail.deliveryProgress?.state === 'reconciling') {
        assert.equal(starts.size, 1);
        await pool.query("UPDATE steps SET output=jsonb_set(output,'{deliveryAttempt,resumeAt}','0'::jsonb) WHERE task_id=$1 AND status='queued' AND output->'deliveryAttempt' IS NOT NULL", [taskId]);
      } else if (detail.deliveryProgress?.state === 'waiting_for_user') {
        assert.equal(await claim(), null);
        assert.equal(await tasks.claim(90_000), null);
        const reply = { questionId: detail.deliveryProgress.attemptId!, version: detail.task.version, answer: '确认',
          ...(detail.deliveryProgress.stage === 'design' ? { goal: { ...goal, constraints: ['只交候选'] } } : {}) };
        await client.answerTaskEscalation(taskId, reply);
        await client.answerTaskEscalation(taskId, reply);
      }
      const current = await claim();
      assert.ok(current);
      await step(current);
    }
    const detail = await client.getTask(taskId);
    assert.equal(detail.task.status, 'delivered');
    assert.equal(detail.task.version, 2);
    assert.equal(changes, 2);
    assert.deepEqual([...asked], [...deliveryStages]);
    assert.equal(detail.events.filter(event => event.kind === 'delivery.answered').length, 4);
    assert.equal(detail.events.filter(event => event.kind === 'delivery.rework').length, 1);
    const current = detail.steps.filter(step => step.version === 2);
    const shas = current.slice(1).map(step => (step.output?.receipt as { candidateSha?: string })?.candidateSha);
    assert.ok(shas[0] && shas.every(sha => sha === shas[0]));
    assert.ok(detail.delivery?.previewUrl);
  } finally {
    await app?.close();
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
    if (!basename(tempRoot).startsWith('aap-delivery-test-') || dirname(tempRoot).toLowerCase() !== (await realpath(tmpdir())).toLowerCase()) {
      throw new Error('测试清理目标不在预期目录。');
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
