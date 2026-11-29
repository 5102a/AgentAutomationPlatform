import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveDreamDir,
  resolveSkillsStagingDir,
  resolveTracesDir,
} from '../src/cli/aap-home.ts';
import {
  approveDreamDraft,
  editDreamDraft,
  getDreamDraft,
  getDreamRun,
  installDreamSkillDraft,
  listDreamDrafts,
  listDreamRuns,
  MAX_DRAFTS_PER_RUN,
  readDreamState,
  rejectDreamDraft,
  removeDreamDraft,
  runDreamConsolidation,
} from '../src/cli/dream-engine.ts';
import {
  addMemory,
  effectiveMemoryKind,
  effectiveMemoryTier,
  listMemories,
  recordMemoryHits,
  recordMemoryOutcome,
} from '../src/cli/memory-store.ts';
import { runCli } from '../src/cli/index.ts';

test('AutoDream 极度克制准入、先做减法、预算封顶与零污染消费者目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-dream-core-'));
  const consumerRepo = await mkdtemp(join(tmpdir(), 'aap-consumer-repo-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  try {
    // 1. 写入噪声条目（2 次失败 0 次成功）——应被 AutoDream 先做减法淘汰
    const noisy = await addMemory({
      pattern: '错误部署方式',
      guidance: '直接杀进程不清理锁',
      scope: 'demo',
      tier: 'ephemeral',
    }, env);
    await recordMemoryOutcome([noisy.id], false, env);
    await recordMemoryOutcome([noisy.id], false, env);

    // 2. 写入低实证条目（仅命中 1 次）——克制门禁应拒绝生成草案
    const weak = await addMemory({
      pattern: '偶发小技巧',
      guidance: '只试过一次的临时做法',
      scope: 'demo',
      tier: 'working',
    }, env);
    await recordMemoryHits([weak.id], env);
    await recordMemoryOutcome([weak.id], true, env);

    // 3. 写入 4 条语义各不相同的高实证条目（命中>=3 且成功率 100%），验证单次 maxDraftsPerRun=2 预算封顶
    const distinctCases = [
      { pattern: '数据库只追加迁移规范', guidance: '新增 SQL 文件并登记到 migrate.ts 末尾，禁止改动历史迁移摘要' },
      { pattern: '浏览器表单提交前先等待网络空闲', guidance: '调用 browser_inspect 确认目标按钮可交互后再触发点击' },
      { pattern: '桌面高分屏坐标校准流程', guidance: '截图后按逻辑像素比例换算点击坐标，避免偏移' },
      { pattern: '不可变发行包回滚预检清单', guidance: '先校验目标版本 SHA256 与迁移兼容性再执行指针切换' },
    ];
    for (const item of distinctCases) {
      const strong = await addMemory({
        pattern: item.pattern,
        guidance: item.guidance,
        scope: 'demo',
        tier: 'working',
      }, env);
      for (let h = 0; h < 3; h += 1) {
        await recordMemoryHits([strong.id], env);
        await recordMemoryOutcome([strong.id], true, env);
      }
    }

    const receipt = await runDreamConsolidation({ scope: 'demo', maxDrafts: 2, env });
    assert.equal(receipt.prunedCount, 1, '应先淘汰噪声条目');
    assert.equal(receipt.createdDraftIds.length, 2, '受单次预算限制最多创建 2 条草案');
    assert.equal(receipt.skippedByBudget, 2, '其余 2 条应记入 skippedByBudget');
    assert.equal(receipt.budget.maxDraftsPerRun, 2);
    assert.ok(receipt.budget.maxDraftsPerRun <= MAX_DRAFTS_PER_RUN);

    // 回执与状态全部落在 AAP_DATA_DIR/dream/，消费者目录完全无文件
    const savedRun = await getDreamRun(receipt.runId, env);
    assert.ok(savedRun);
    const state = await readDreamState(env);
    assert.equal(state.lastRunId, receipt.runId);
    assert.equal(state.totalRuns, 1);
    assert.equal(existsSync(join(consumerRepo, '.aap')), false);
    assert.equal(existsSync(resolveDreamDir(env)), true);

    // 4. 未批准的草案不允许安装到用户 Skill 目录
    const draftId = receipt.createdDraftIds[0]!;
    const userSkillDir = join(dir, 'user-client-skills');
    await assert.rejects(
      installDreamSkillDraft(draftId, { targetDir: userSkillDir, env }),
      /审核批准后再安装/,
    );

    // 5. edit + approve：母本落盘到 AAP 托管的 skills/，不碰用户 Skill 目录
    const edited = await editDreamDraft(draftId, { title: '修订后的标准 SOP' }, env);
    assert.equal(edited?.title, '修订后的标准 SOP');

    const approved = await approveDreamDraft(draftId, { note: '验收通过', env });
    assert.equal(approved.status, 'approved');
    assert.ok(approved.stagedSkillPath?.startsWith(resolveSkillsStagingDir(env)));
    assert.equal(existsSync(approved.stagedSkillPath!), true);
    assert.equal(existsSync(userSkillDir), false, 'approve 阶段不得写入用户客户端目录');

    // 6. 显式 install 才安装到目标用户 Skill 目录
    const installed = await installDreamSkillDraft(draftId, { targetDir: userSkillDir, env });
    assert.equal(installed.draft.status, 'installed');
    assert.equal(existsSync(installed.installedFile), true);
    const skillText = await readFile(installed.installedFile, 'utf8');
    assert.match(skillText, /## 执行指引/);

    // 7. reject + remove CRUD
    const secondDraftId = receipt.createdDraftIds[1]!;
    const rejected = await rejectDreamDraft(secondDraftId, { note: '暂不需要', env });
    assert.equal(rejected.status, 'rejected');
    assert.equal(await removeDreamDraft(secondDraftId, env), true);
    assert.equal(await getDreamDraft(secondDraftId, env), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(consumerRepo, { recursive: true, force: true });
  }
});

test('AutoDream 聚类 Dev Trace 高频失败并晋升为 pinned negative_constraint，且支持 CLI 全链路', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-dream-trace-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  try {
    const devDir = join(resolveTracesDir(env), 'dev');
    await mkdir(devDir, { recursive: true });
    for (let i = 1; i <= 3; i += 1) {
      await writeFile(join(devDir, `trace-${i}.json`), JSON.stringify({
        status: 'failed',
        scope: 'billing',
        error: 'ECONNREFUSED 127.0.0.1:5432 迁移前未启动便携 PG',
        createdAt: new Date().toISOString(),
      }), 'utf8');
    }

    const out: string[] = [];
    const codeRun = await runCli(['dream', 'run', '--scope', 'billing', '--json'], {
      env,
      stdout: { write: (s: string) => { out.push(s); return true; } },
      stderr: { write: () => true },
    });
    assert.equal(codeRun, 0);
    const runResult = JSON.parse(out.join('')) as { createdDraftIds: string[]; scannedTraces: number };
    assert.equal(runResult.scannedTraces, 3);
    assert.equal(runResult.createdDraftIds.length, 1);

    const draftId = runResult.createdDraftIds[0]!;
    const approved = await approveDreamDraft(draftId, { env });
    assert.equal(approved.kind, 'memory_promotion');

    const memories = await listMemories({ scope: 'billing', env });
    assert.equal(memories.length, 1);
    assert.equal(effectiveMemoryKind(memories[0]!), 'negative_constraint');
    assert.equal(effectiveMemoryTier(memories[0]!), 'pinned');

    const runs = await listDreamRuns({ env });
    assert.equal(runs.length, 1);
    const allDrafts = await listDreamDrafts({ status: 'approved', env });
    assert.equal(allDrafts.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
