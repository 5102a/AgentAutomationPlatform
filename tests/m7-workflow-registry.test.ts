import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import { jsonlWorkflow } from '../src/local/workflow.ts';
import { CODE_REVIEW_WORKFLOW_ID, codeReviewWorkflow } from '../src/orchestration/code-workflow.ts';
import { LEAD_ORCHESTRATE_WORKFLOW_ID, leadOrchestrateWorkflow } from '../src/orchestration/lead.ts';
import {
  BUILTIN_WORKFLOW_CAPABILITIES,
  assertSubtaskWorkflowKeys,
  builtinWorkflowEntry,
  createPgRerunWithRegistry,
  createWorkflowRegistry,
  declaredRerunWorkflowKeys,
  declaredSubtaskWorkflowKeys,
  registeredRerunWorkflowKeys,
  type RegisteredWorkflow,
  type WorkflowRegistry,
} from '../src/orchestration/workflow-registry.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRerun } from '../src/postgres/rerun.ts';
import { PgTasks, TaskConflict, type Workflow } from '../src/postgres/tasks.ts';
import { DEFAULT_CODE_REVIEW_WORKFLOW_ID, PgTraceTree } from '../src/postgres/trace-tree.ts';

/**
 * M7 Wave 1A：`WorkflowRegistry` 是「有哪些工作流、能不能重跑、能不能当子任务」的
 * 唯一真相源，同时 `src/postgres` 不再反向依赖 `src/orchestration`。
 *
 * 本套件分三块：
 * 1. 注册表本身的语义（重复键拒绝、能力位筛选、条目自洽）；
 * 2. 新增工作流后**不改存储层**即可重跑（真实 PostgreSQL）；
 * 3. 静态架构红线：`src/postgres/*.ts` 零 `../orchestration/` import，且评审工作流
 *    键在两处一致。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';
const root = fileURLToPath(new URL('../', import.meta.url));

const jsonl: Workflow = jsonlWorkflow();

/** 用真实内置条目组装一份与生产同形的注册表（不含 HTTP 边界字段的取舍）。 */
function builtinRegistry(extra: readonly RegisteredWorkflow[] = []): WorkflowRegistry {
  return createWorkflowRegistry([
    builtinWorkflowEntry({
      flow: jsonlWorkflow(),
      title: '本地 JSON 行汇总',
      inputSchema: { type: 'object' },
      accepts: () => true,
    }),
    builtinWorkflowEntry({
      flow: leadOrchestrateWorkflow(),
      title: '主 Agent 树状编排',
      inputSchema: { type: 'object' },
      accepts: () => true,
    }),
    builtinWorkflowEntry({
      flow: codeReviewWorkflow(),
      title: '只读交叉评审',
      inputSchema: { type: 'object' },
      accepts: () => true,
    }),
    ...extra,
  ]);
}

// ---------------------------------------------------------------------------
// 1. 注册表语义
// ---------------------------------------------------------------------------

test('createWorkflowRegistry 拒绝重复 key，并要求 key 与 flow.key 一致', () => {
  const entry = builtinWorkflowEntry({
    flow: jsonlWorkflow(),
    title: '本地 JSON 行汇总',
    inputSchema: { type: 'object' },
    accepts: () => true,
  });
  assert.equal(createWorkflowRegistry([entry]).size, 1);
  assert.throws(() => createWorkflowRegistry([entry, entry]), /重复注册/);
  // 少一层防护就会让下游随机拿到其中一份。
  assert.throws(
    () => createWorkflowRegistry([{ ...entry, key: 'local.other.v1' }]),
    /与注册键不一致/,
  );
  assert.throws(
    () => createWorkflowRegistry([{ ...entry, key: '' }]),
    /缺少有效的 key/,
  );
});

test('按能力位精准筛选：supportsRerun / subtaskEligible 各走各的集合', () => {
  const registry = builtinRegistry();
  // 可重跑：本地汇总、LLM 摘要、编排。不可重跑：代码与评审、ACP。
  assert.ok(registry.resolveForRerun('local.jsonl-summary.v1'));
  assert.ok(registry.resolveForRerun('agent.lead-orchestrate.v1'));
  assert.equal(registry.resolveForRerun('agent.code-review.v1'), null, '评审工作流不支持自动重跑');
  assert.equal(registry.resolveForRerun('mv.excerpt.v1'), null, 'ACP 短片不支持自动重跑');
  assert.equal(registry.resolveForRerun('no.such.workflow.v1'), null);

  // 可作子任务：本地汇总、代码、评审。不可作子任务：编排自身（防无限委派）、ACP。
  assert.ok(registry.resolveForSubtask('local.jsonl-summary.v1'));
  assert.ok(registry.resolveForSubtask('agent.code-review.v1'));
  assert.equal(registry.resolveForSubtask('agent.lead-orchestrate.v1'), null, '编排不能嵌套成子任务');
  assert.equal(registry.resolveForSubtask('mv.excerpt.v1'), null);

  // get/list 与能力位一致。
  assert.equal(registry.list().length, 3);
  assert.equal(registry.get('agent.code-review.v1')?.title, '只读交叉评审');
  assert.equal(registry.get('missing.v1'), null);
});

test('builtinWorkflowEntry 对未登记能力位的键 fail-closed', () => {
  assert.throws(
    () => builtinWorkflowEntry({
      flow: { key: 'plugin.demo.v1', steps: [], deliveryStep: 'verify' } as Workflow,
      title: '插件',
      inputSchema: { type: 'object' },
      accepts: () => true,
    }),
    /未在 BUILTIN_WORKFLOW_CAPABILITIES 登记能力位/,
  );
});

test('能力表与真实自注册工厂、子任务白名单三方一致', () => {
  // 声明「可重跑」的内置工作流，其工厂必须已随模块加载自注册。
  assert.deepEqual(registeredRerunWorkflowKeys(), declaredRerunWorkflowKeys());
  // 声明「可作子任务」的集合必须与 lead 的白名单逐项相同（顺序无关）。
  assert.deepEqual(declaredSubtaskWorkflowKeys(), [
    'agent.code-review.v1',
    'agent.code-worktree.v1',
    'local.jsonl-summary.v1',
    'local.llm-brief.v1',
    'local.llm-tournament.v1',
  ]);
  // 能力位与语义一眼可核：编排自身不可当子任务。
  assert.equal(BUILTIN_WORKFLOW_CAPABILITIES['agent.lead-orchestrate.v1'].subtaskEligible, false);
  assert.equal(BUILTIN_WORKFLOW_CAPABILITIES['local.jsonl-summary.v1'].supportsRerun, true);
});

test('不可重跑的工作流不能登记重跑工厂（存储层护栏不被绕过）', () => {
  assert.throws(
    () => PgRerun.registerRerunWorkflow('mv.excerpt.v1', () => jsonlWorkflow()),
    /不支持自动重跑/,
  );
  assert.throws(() => PgRerun.registerRerunWorkflow('', () => jsonlWorkflow()), /key 不能为空/);
});

test('两份能力位清单由同一筛选路径产出：排序一致，且各自只含本能力位为真的键', () => {
  const declared = Object.entries(BUILTIN_WORKFLOW_CAPABILITIES);
  const rerun = declaredRerunWorkflowKeys();
  const subtask = declaredSubtaskWorkflowKeys();
  // 排序口径统一（此前两份清单各写一遍 sort，任一处漏写都不会被测试发现）。
  assert.deepEqual(rerun, [...rerun].sort());
  assert.deepEqual(subtask, [...subtask].sort());
  for (const key of rerun) assert.equal(BUILTIN_WORKFLOW_CAPABILITIES[key as keyof typeof BUILTIN_WORKFLOW_CAPABILITIES].supportsRerun, true, key);
  for (const key of subtask) assert.equal(BUILTIN_WORKFLOW_CAPABILITIES[key as keyof typeof BUILTIN_WORKFLOW_CAPABILITIES].subtaskEligible, true, key);
  // 布尔与集合的等价关系：既不漏键，也不多键。
  assert.deepEqual(
    rerun,
    declared.filter(([, capabilities]) => capabilities.supportsRerun).map(([key]) => key).sort(),
  );
  assert.deepEqual(
    subtask,
    declared.filter(([, capabilities]) => capabilities.subtaskEligible).map(([key]) => key).sort(),
  );
});

test('assertSubtaskWorkflowKeys 三个分支（缺、多、两者都有）的错误文案都没有空片段', () => {
  const declared = declaredSubtaskWorkflowKeys();
  // 完全一致：不抛错，且顺序无关。
  assert.doesNotThrow(() => assertSubtaskWorkflowKeys([...declared].reverse()));

  // 只有「缺少」一侧时，文案里不得出现「多出」或孤立的分隔符。
  const missingOnly = declared.slice(1);
  assert.throws(
    () => assertSubtaskWorkflowKeys(missingOnly),
    error => error instanceof Error
      && error.message.includes(`缺少 ${declared[0]}`)
      && !error.message.includes('多出')
      && !error.message.includes('；'),
  );

  // 只有「多出」一侧时，同样不得出现「缺少」或孤立的分隔符。
  assert.throws(
    () => assertSubtaskWorkflowKeys([...declared, 'plugin.extra.v1']),
    error => error instanceof Error
      && error.message.includes('多出 plugin.extra.v1')
      && !error.message.includes('缺少')
      && !error.message.includes('；'),
  );

  // 两侧都有：两段以「；」连接，且各自内容完整。
  assert.throws(
    () => assertSubtaskWorkflowKeys([...declared.slice(1), 'plugin.extra.v1']),
    error => error instanceof Error
      && error.message.includes(`缺少 ${declared[0]}`)
      && error.message.includes('多出 plugin.extra.v1')
      && error.message.includes(`${declared[0]}；多出`),
  );
});

// ---------------------------------------------------------------------------
// 2. 新增工作流不必改存储层即可重跑（真实 PostgreSQL）
// ---------------------------------------------------------------------------

interface Fixture {
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly schema: string;
  readonly tasks: PgTasks;
  readonly artifactDir: string;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m7reg_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  await migrate(pool);
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-m7reg-'));
  return {
    admin, pool, schema, artifactDir,
    tasks: new PgTasks(pool),
    async close() {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
      await rm(artifactDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

test('注册一个全新工作流后，PgRerun 不改存储层即可自动重跑它', { skip }, async () => {
  const f = await fixture();
  const customKey = 'local.custom-rerunable.v1';
  // 与 jsonl 同构但换个键与能力位不同的自定义工作流：存储层完全不知道它存在。
  const custom: Workflow = {
    key: customKey,
    steps: [
      { key: 'parse', capability: 'local.parse-jsonl', needs: [] },
      { key: 'summarize', capability: 'local.write-summary', needs: ['parse'] },
      { key: 'verify', capability: 'local.verify-summary', needs: ['parse', 'summarize'] },
    ],
    deliveryStep: 'verify',
  };
  try {
    const registry = createWorkflowRegistry([
      {
        key: customKey,
        title: '自定义可重跑工作流',
        inputSchema: { type: 'object' },
        flow: custom,
        accepts: () => true,
        supportsRerun: true,
        subtaskEligible: false,
      },
    ]);
    // 只把注册表交给装配函数，`src/postgres/rerun.ts` 一行未改。
    const rerun = createPgRerunWithRegistry(f.pool, f.tasks, registry);

    const upstream = randomUUID();
    await f.tasks.submit(upstream, { title: '上游', input: { lines: ['{"a":1}'] } }, custom);
    const downstream = randomUUID();
    await f.tasks.submit(downstream, { title: '下游', input: { lines: ['{"b":2}'] } }, custom);
    await f.tasks.bind(downstream, 1, [{ taskId: upstream, version: 1 }]);
    await f.tasks.replan(upstream, 1, custom, previous => previous);

    const outcome = await rerun.recomputeDownstream(upstream, 1);
    assert.deepEqual(outcome.rerun.map(item => item.taskId), [downstream]);
    assert.equal(outcome.rerun[0].toVersion, 2);
    assert.deepEqual(await f.tasks.dependencies(downstream, 2), [{ taskId: upstream, version: 2 }]);
  } finally {
    await f.close();
  }
});

test('未注册的工作流重跑 fail-closed；不支持重跑的工作流被能力位挡住', { skip }, async () => {
  const f = await fixture();
  const customKey = 'local.registered-but-not-rerun.v1';
  const custom: Workflow = {
    key: customKey,
    steps: [
      { key: 'parse', capability: 'local.parse-jsonl', needs: [] },
      { key: 'summarize', capability: 'local.write-summary', needs: ['parse'] },
      { key: 'verify', capability: 'local.verify-summary', needs: ['parse', 'summarize'] },
    ],
    deliveryStep: 'verify',
  };
  try {
    const registry = createWorkflowRegistry([{
      key: customKey,
      title: '登记了但不能重跑',
      inputSchema: { type: 'object' },
      flow: custom,
      accepts: () => true,
      supportsRerun: false,
      subtaskEligible: true,
    }]);
    const rerun = createPgRerunWithRegistry(f.pool, f.tasks, registry);
    // 子任务能力位与重跑能力位互不影响。
    assert.ok(registry.resolveForSubtask(customKey));
    assert.equal(registry.resolveForRerun(customKey), null);

    const upstream = randomUUID();
    await f.tasks.submit(upstream, { title: '上游', input: { lines: ['{"a":1}'] } }, custom);
    const downstream = randomUUID();
    await f.tasks.submit(downstream, { title: '下游', input: { lines: ['{"b":2}'] } }, custom);
    await f.tasks.bind(downstream, 1, [{ taskId: upstream, version: 1 }]);
    await f.tasks.replan(upstream, 1, custom, previous => previous);

    await assert.rejects(rerun.recomputeDownstream(upstream, 1), /未登记自动重跑规则/);

    // 完全不注入解析器的 PgRerun 对未知工作流同样 fail-closed。
    const bare = new PgRerun(f.pool, f.tasks);
    await assert.rejects(
      bare.recomputeDownstream(upstream, 1),
      error => error instanceof TaskConflict && /未登记自动重跑规则/.test(error.message),
    );
  } finally {
    await f.close();
  }
});

test('解析器返回与键不一致的工作流时拒绝重跑，不改语义', { skip }, async () => {
  const f = await fixture();
  try {
    const upstream = randomUUID();
    await f.tasks.submit(upstream, { title: 'A', input: { lines: ['{"a":1}'] } }, jsonl);
    const downstream = randomUUID();
    await f.tasks.submit(downstream, { title: 'B', input: { lines: ['{"b":2}'] } }, jsonl);
    await f.tasks.bind(downstream, 1, [{ taskId: upstream, version: 1 }]);
    await f.tasks.replan(upstream, 1, jsonl, previous => previous);

    // 解析器把 jsonl 的键换成另一个工作流：重跑会把任务换成另一套步骤却不改持久化键。
    const liar = new PgRerun(f.pool, f.tasks, { resolveWorkflow: () => leadOrchestrateWorkflow() });
    await assert.rejects(liar.recomputeDownstream(upstream, 1), /自相矛盾/);
    assert.equal((await f.tasks.snapshot(downstream)).task.version, 1, '下游版本不得被推进');
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 静态架构红线
// ---------------------------------------------------------------------------

/** 递归列出某目录下的 .ts 文件（相对仓库根）。 */
async function tsFilesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await tsFilesUnder(full));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

test('架构红线：src/postgres 的任一文件都不得 import ../orchestration/', async () => {
  const dir = join(root, 'src', 'postgres');
  const files = await tsFilesUnder(dir);
  assert.ok(files.length > 0, '应当找到 src/postgres 下的源文件');
  const offenders: string[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    // 同时拦住静态 import / export ... from / require 与动态 import()。
    if (/(?:from|require\s*\()\s*['"][^'"]*orchestration\//.test(text)
      || /import\s*\(\s*['"][^'"]*orchestration\//.test(text)) {
      offenders.push(relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], `以下存储层文件反向依赖编排层：${offenders.join('、')}`);
});

test('架构红线：src/postgres 也不得 import ../local/ 与 ../plugins/', async () => {
  const files = await tsFilesUnder(join(root, 'src', 'postgres'));
  const offenders: string[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    if (/(?:from|require\s*\()\s*['"][^'"]*\/(?:local|plugins)\//.test(text)
      || /import\s*\(\s*['"][^'"]*\/(?:local|plugins)\//.test(text)) {
      offenders.push(relative(root, file));
    }
  }
  assert.deepEqual(offenders, [], `存储层不应依赖领域实现：${offenders.join('、')}`);
});

test('DEFAULT_CODE_REVIEW_WORKFLOW_ID 与 CODE_REVIEW_WORKFLOW_ID 恒等（防漂移）', () => {
  assert.equal(DEFAULT_CODE_REVIEW_WORKFLOW_ID, CODE_REVIEW_WORKFLOW_ID);
  // 交叉核对编排层的真实工作流定义与 lead 常量，避免只比两个字符串常量。
  assert.equal(codeReviewWorkflow().key, CODE_REVIEW_WORKFLOW_ID);
  assert.notEqual(DEFAULT_CODE_REVIEW_WORKFLOW_ID, LEAD_ORCHESTRATE_WORKFLOW_ID);
});

test('PgTraceTree 可用 reviewWorkflowId 注入替代键，且默认值不变', () => {
  const pool = { connect: () => { throw new Error('本用例不连库'); } } as unknown as pg.Pool;
  const fallback = new PgTraceTree(pool);
  assert.equal(fallback.reviewWorkflowId, DEFAULT_CODE_REVIEW_WORKFLOW_ID);
  const injected = new PgTraceTree(pool, { reviewWorkflowId: 'test.review.v1' });
  assert.equal(injected.reviewWorkflowId, 'test.review.v1');
  assert.throws(
    () => new PgTraceTree(pool, { reviewWorkflowId: '  ' }),
    /reviewWorkflowId 必须是非空字符串/,
  );
});
