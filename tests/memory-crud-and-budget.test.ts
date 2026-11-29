import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveAapDataDir,
  resolveDreamDir,
  resolveMemoryArchiveDir,
  resolveMemoryFile,
  resolveSkillsStagingDir,
} from '../src/cli/aap-home.ts';
import {
  addMemory,
  effectiveMemoryKind,
  effectiveMemoryStatus,
  effectiveMemoryTier,
  getMemory,
  getMemoryStats,
  listMemories,
  matchRelevantMemories,
  MAX_ENTRIES_PER_SCOPE,
  memoryRetentionScore,
  pruneMemories,
  recordMemoryOutcome,
  removeMemory,
  supersedeMemory,
  updateMemory,
} from '../src/cli/memory-store.ts';

test('AAP 统一本机资产目录解析收敛到 AAP_DATA_DIR / AAP_HOME 且不落消费者目录', () => {
  const env = { AAP_DATA_DIR: join(tmpdir(), 'aap-managed-root-test') };
  const root = resolveAapDataDir(env);
  assert.equal(resolveMemoryFile(env), join(root, 'memory', 'entries.json'));
  assert.equal(resolveMemoryArchiveDir(env), join(root, 'memory', 'archive'));
  assert.equal(resolveDreamDir(env), join(root, 'dream'));
  assert.equal(resolveSkillsStagingDir(env), join(root, 'skills'));
});

test('aap memory v1 向下兼容、完整 CRUD、血缘失效与归档回滚', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-mem-crud-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  try {
    // 1. 模拟旧版 schemaVersion: 1 文件，确认无缝读取
    const memFile = resolveMemoryFile(env);
    await addMemory({ pattern: '初始化占位', guidance: '稍后覆盖', scope: 'proj-x' }, env);
    await writeFile(memFile, JSON.stringify({
      schemaVersion: 1,
      entries: [{
        id: 'mem_legacy01',
        scope: 'proj-x',
        pattern: '旧版数据库迁移',
        guidance: '只追加不修改旧迁移',
        tags: ['db'],
        hitCount: 3,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
    }), 'utf8');

    const legacy = await getMemory('mem_legacy01', env);
    assert.ok(legacy);
    assert.equal(effectiveMemoryKind(legacy), 'guidance');
    assert.equal(effectiveMemoryTier(legacy), 'working');
    assert.equal(effectiveMemoryStatus(legacy), 'active');

    // 2. 新增 negative_constraint 默认自动归入 pinned 层并携带血缘，且可原子替代旧条目
    const constraint = await addMemory({
      pattern: '禁止修改已发布迁移',
      guidance: '严禁改动 001..018 迁移文件，必须只追加新号',
      scope: 'proj-x',
      kind: 'negative_constraint',
      lineage: { sourceTaskId: 'task-100', approvalId: 'appr-200' },
      supersedesId: 'mem_legacy01',
      tags: ['migration'],
    }, env);
    assert.equal(effectiveMemoryTier(constraint), 'pinned');
    assert.equal(constraint.lineage?.approvalId, 'appr-200');

    // 旧条目已失效：默认 list 与 search 均不返回
    const activeOnly = await listMemories({ scope: 'proj-x', env });
    assert.equal(activeOnly.some(e => e.id === 'mem_legacy01'), false);
    const allEntries = await listMemories({ scope: 'proj-x', includeSuperseded: true, env });
    assert.equal(allEntries.find(e => e.id === 'mem_legacy01')?.supersededBy, constraint.id);

    // 3. update 与 supersede
    const updated = await updateMemory(constraint.id, {
      guidance: '严禁改动 001..019 迁移文件，必须只追加新号',
      tags: ['migration', 'postgres'],
    }, env);
    assert.ok(updated);
    assert.match(updated.guidance, /001\.\.019/);

    const sup = await supersedeMemory(constraint.id, 'manual-review', env);
    assert.equal(sup?.status, 'superseded');
    assert.equal(sup?.supersededBy, 'manual-review');

    // 4. remove 自动归档到 AAP 托管的 archive/ 目录
    const removed = await removeMemory(constraint.id, env);
    assert.equal(removed, true);
    assert.equal(await getMemory(constraint.id, env), null);
    const archives = await readdir(resolveMemoryArchiveDir(env));
    assert.ok(archives.some(name => name.includes('-remove-')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('分层优先级 + 单作用域存储预算 + 注入字符预算 + 衰减排序', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-mem-budget-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  try {
    // 1. pinned 铁律即便遇到负反馈也不被 prune 噪声规则误杀
    const pinned = await addMemory({
      pattern: 'Windows 无黑框隐藏链',
      guidance: '后台命令必须走 pythonw.exe scripts/windows.pyw 且设 windowsHide: true',
      scope: 'aap',
      kind: 'negative_constraint',
      tier: 'pinned',
      tags: ['windows'],
    }, env);
    const noisy = await addMemory({
      pattern: '临时猜想 Windows 弹窗',
      guidance: '随便用 cmd /c 启动',
      scope: 'aap',
      tier: 'ephemeral',
      tags: ['windows'],
    }, env);
    await recordMemoryOutcome([pinned.id, noisy.id], false, env);
    await recordMemoryOutcome([pinned.id, noisy.id], false, env);

    const pruned = await pruneMemories({ env });
    assert.equal(pruned.removedIds.includes(noisy.id), true);
    assert.equal(pruned.removedIds.includes(pinned.id), false);

    // 2. 注入字符预算：限制 maxChars=140 时只保留最高分条目，避免撑爆上下文
    const longGuidance = '详细排查步骤：'.repeat(30);
    await addMemory({
      pattern: 'Windows 进程清理',
      guidance: longGuidance,
      scope: 'aap',
      tier: 'working',
      tags: ['windows'],
    }, env);
    const recalled = await matchRelevantMemories('Windows 隐藏链 进程清理', {
      scope: 'aap',
      limit: 5,
      maxChars: 140,
      env,
    });
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0]?.id, pinned.id);

    // 3. 衰减排序：同质量下，ephemeral 过期条目得分显著低于新鲜条目
    const now = Date.parse('2026-11-30T00:00:00.000Z');
    const freshScore = memoryRetentionScore({
      ...noisy,
      tier: 'ephemeral',
      failureHits: 0,
      updatedAt: '2026-11-29T00:00:00.000Z',
    }, now);
    const staleScore = memoryRetentionScore({
      ...noisy,
      tier: 'ephemeral',
      failureHits: 0,
      updatedAt: '2026-10-01T00:00:00.000Z',
    }, now);
    assert.ok(freshScore > staleScore * 5);

    // 4. 单作用域存储预算裁剪：超过 MAX_ENTRIES_PER_SCOPE 时自动归档最低分条目且保留 pinned
    for (let i = 0; i < MAX_ENTRIES_PER_SCOPE + 5; i += 1) {
      await addMemory({
        pattern: `批量场景-${i}`,
        guidance: `普通临时经验-${i}`,
        scope: 'aap',
        tier: 'ephemeral',
      }, env);
    }
    const afterBudget = await listMemories({ scope: 'aap', env });
    assert.ok(afterBudget.length <= MAX_ENTRIES_PER_SCOPE);
    assert.equal(afterBudget.some(e => e.id === pinned.id), true);

    const stats = await getMemoryStats(env);
    assert.equal(stats.budget.maxEntriesPerScope, MAX_ENTRIES_PER_SCOPE);
    assert.ok(stats.byTier.pinned >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
