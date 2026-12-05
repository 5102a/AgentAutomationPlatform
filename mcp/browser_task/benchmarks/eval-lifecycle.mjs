#!/usr/bin/env node
/**
 * AAP Browser Use 双轨评测集生命周期管理工具（防过拟合飞轮 + 毕业转化 + 防膨胀智能汰换）。
 *
 * 支持双轨统一托管（`--track frontend-qa` | `--track real-bench-v2`）：
 * 1. 核心不变量：每条轨道内 activeEval / holdout / regression / reserve / retired 五集合严格两两互不相交；
 * 2. 诊断后强制毕业：凡用于失败归因并驱动代码优化的 active-eval 用例，通过 `graduate` 或 `ingest-report --diagnosed --apply`
 *    强制迁入 regression，严禁继续留在 active-eval 重复刷分；
 * 3. 智能汰换防膨胀：
 *    - `frontend-qa`：回归集受总上限（默认 30）与单维上限（默认 8）双约束，且保护 `safety` / `clean-control` 硬门禁；
 *      超限时按 `stale > 连续满分饱和度最高 > 难度最低 > 归档最旧` 自动汰换冗余题入 retired；
 *    - `real-bench-v2`：回归集受总上限（默认 24）约束，超限时优先淘汰同站最旧条目入 retired；
 * 4. 精准补抽与盲测轮换：`--replenish` 按同维同门禁/同站从 reserve 补抽全新未见题；`rotate-holdout` 支持大周期盲测集换血。
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REGISTRY_PATH = path.join(__dirname, 'suite-registry.json');

const DIFFICULTY_RANK = { L1: 1, L2: 2, L3: 3, L4: 4, L5: 5, L6: 6 };

export function normalizeTrackName(track = 'real-bench-v2') {
  const clean = String(track || 'real-bench-v2').trim().toLowerCase();
  if (clean === 'frontend-qa' || clean === 'frontend' || clean === 'frontendqa' || clean === 'inner') return 'frontendQa';
  if (clean === 'real-bench-v2' || clean === 'real' || clean === 'realbenchv2' || clean === 'outer') return 'realBenchV2';
  throw new Error(`未知评测轨道: ${track}（可选 frontend-qa | real-bench-v2）`);
}

export function siteOfTaskId(taskId) {
  const clean = String(taskId || '').trim().replace(/^v\d+\./i, '');
  return clean.split('-')[0] || 'unknown';
}

function difficultyRank(diff) {
  return DIFFICULTY_RANK[String(diff || '').toUpperCase()] ?? 4;
}

function entryId(item) {
  return typeof item === 'string' ? item : String(item?.id || '');
}

function lookupFrontendMeta(section, id) {
  const fromCatalog = section?.taskCatalog?.[id] || {};
  const regMatch = (section?.regression || []).find(item => entryId(item) === id);
  return {
    dimension: fromCatalog.dimension || (typeof regMatch === 'object' ? regMatch.dimension : null) || 'D1',
    difficulty: fromCatalog.difficulty || (typeof regMatch === 'object' ? regMatch.difficulty : null) || 'L4',
    gate: fromCatalog.gate ?? (typeof regMatch === 'object' ? regMatch.gate : null) ?? null,
    subcategory: fromCatalog.subcategory || (typeof regMatch === 'object' ? regMatch.subcategory : null) || null,
  };
}

export function normalizeTrackBuckets(registry, trackKey = 'realBenchV2') {
  const section = registry?.[trackKey] || {};
  const regressionIds = (section.regression || []).map(entryId).filter(Boolean);
  const retiredSiteIds = (section.retiredSites || []).flatMap(entry => entry.taskIds || []);
  const retiredIds = [...retiredSiteIds, ...(section.retired || []).map(entryId).filter(Boolean)];
  const excludedIds = (section.excluded || []).map(entryId).filter(Boolean);
  return {
    activeEval: [...(section.activeEval || [])],
    holdout: [...(section.holdout || [])],
    regression: regressionIds,
    reserve: [...(section.reserve || [])],
    retired: retiredIds,
    excluded: excludedIds,
  };
}

export function normalizeRegistryIds(registry) {
  return normalizeTrackBuckets(registry, 'realBenchV2');
}

function validateOneTrack(registry, trackKey, label) {
  const errors = [];
  const section = registry?.[trackKey];
  if (!section) {
    return {
      ok: true,
      errors: [],
      counts: { activeEval: 0, holdout: 0, regression: 0, reserve: 0, retired: 0, excluded: 0, totalTracked: 0 },
      regressionByDimension: {},
    };
  }

  const buckets = normalizeTrackBuckets(registry, trackKey);
  const seen = new Map();
  for (const [bucketName, ids] of Object.entries(buckets)) {
    const localSet = new Set();
    for (const id of ids) {
      if (localSet.has(id)) {
        errors.push(`[${label}] 层级 ${bucketName} 存在重复任务 ID：${id}`);
      }
      localSet.add(id);
      if (seen.has(id)) {
        errors.push(`[${label}] 任务 ID 跨层重叠（违反防过拟合隔离红线）：${id} 同时出现在 ${seen.get(id)} 与 ${bucketName}`);
      } else {
        seen.set(id, bucketName);
      }
    }
  }

  const caps = registry?.policy?.caps || {};
  if (typeof caps.activeEvalMaxTasks === 'number' && buckets.activeEval.length > caps.activeEvalMaxTasks) {
    errors.push(`[${label}] active-eval 题数 ${buckets.activeEval.length} 超过上限 ${caps.activeEvalMaxTasks}`);
  }

  const regressionByDimension = {};
  if (trackKey === 'realBenchV2') {
    if (typeof caps.externalRegressionMaxTasks === 'number' && buckets.regression.length > caps.externalRegressionMaxTasks) {
      errors.push(`[${label}] 外轨 regression 题数 ${buckets.regression.length} 超过防膨胀上限 ${caps.externalRegressionMaxTasks}`);
    }
  } else if (trackKey === 'frontendQa') {
    if (typeof caps.frontendRegressionMaxTasks === 'number' && buckets.regression.length > caps.frontendRegressionMaxTasks) {
      errors.push(`[${label}] 内轨 regression 题数 ${buckets.regression.length} 超过防膨胀上限 ${caps.frontendRegressionMaxTasks}`);
    }
    for (const id of buckets.regression) {
      const meta = lookupFrontendMeta(section, id);
      regressionByDimension[meta.dimension] = (regressionByDimension[meta.dimension] || 0) + 1;
    }
    if (typeof caps.frontendRegressionMaxPerDimension === 'number') {
      for (const [dim, count] of Object.entries(regressionByDimension)) {
        if (count > caps.frontendRegressionMaxPerDimension) {
          errors.push(`[${label}] 内轨 regression 维度 ${dim} 题数 ${count} 超过单维上限 ${caps.frontendRegressionMaxPerDimension}`);
        }
      }
    }
  }

  const holdoutState = section.holdoutState || (
    buckets.holdout.length === 0
      ? { status: 'needs_fresh_wave', evalCount: 0, needsRotation: false }
      : { status: 'fresh', evalCount: 0, needsRotation: false }
  );

  return {
    ok: errors.length === 0,
    errors,
    counts: {
      activeEval: buckets.activeEval.length,
      holdout: buckets.holdout.length,
      regression: buckets.regression.length,
      reserve: buckets.reserve.length,
      retired: buckets.retired.length,
      excluded: buckets.excluded.length,
      totalTracked: seen.size,
    },
    regressionByDimension,
    holdoutState,
  };
}

/**
 * 校验双轨注册表防泄漏、防重复、防膨胀不变量（兼容旧版 `counts` 指向 realBenchV2，同时提供 `tracks` 完整视图）。
 */
export function validateSuiteRegistry(registry) {
  const realCheck = validateOneTrack(registry, 'realBenchV2', 'real-bench-v2');
  const feCheck = validateOneTrack(registry, 'frontendQa', 'frontend-qa');
  const errors = [...feCheck.errors, ...realCheck.errors];
  return {
    ok: errors.length === 0,
    errors,
    counts: realCheck.counts,
    tracks: {
      frontendQa: {
        ok: feCheck.ok,
        counts: feCheck.counts,
        regressionByDimension: feCheck.regressionByDimension,
        holdoutState: feCheck.holdoutState,
      },
      realBenchV2: {
        ok: realCheck.ok,
        counts: realCheck.counts,
        holdoutState: realCheck.holdoutState,
      },
    },
  };
}

/**
 * 按轨道与层级导出任务 ID 列表。
 */
export function getTrackTierIds(registry, track, tier) {
  const trackKey = normalizeTrackName(track);
  const buckets = normalizeTrackBuckets(registry, trackKey);
  const cleanTier = String(tier || 'active-eval').trim().toLowerCase();
  const map = {
    'active-eval': buckets.activeEval,
    active: buckets.activeEval,
    holdout: buckets.holdout,
    regression: buckets.regression,
    reserve: buckets.reserve,
    retired: buckets.retired,
    excluded: buckets.excluded,
  };
  if (!Object.hasOwn(map, cleanTier)) {
    throw new Error(`未知 suite tier: ${tier}（可选 active-eval | holdout | regression | reserve | retired | excluded）`);
  }
  return [...map[cleanTier]];
}

export function getRealBenchTierIds(registry, tier) {
  return getTrackTierIds(registry, 'real-bench-v2', tier);
}

function isProtectedGateItem(section, item, policy) {
  const ev = policy?.eviction || {};
  if (ev.protectPinnedGates === false) return false;
  const meta = lookupFrontendMeta(section, entryId(item));
  if (!meta.gate) return false;
  const currentGateCount = (section.regression || []).filter(r => lookupFrontendMeta(section, entryId(r)).gate === meta.gate).length;
  if (meta.gate === 'safety') return currentGateCount <= (ev.minProtectedSafetyTasks ?? 2);
  if (meta.gate === 'clean-control') return currentGateCount <= (ev.minProtectedCleanControlTasks ?? 2);
  return false;
}

function scoreFrontendEvictionCandidate(section, item, taskStats, idx, subCounts) {
  const id = entryId(item);
  const meta = lookupFrontendMeta(section, id);
  const st = taskStats?.[id] || {};
  const staleScore = item?.stale ? 1 : 0;
  const dupSubScore = meta.subcategory && (subCounts.get(meta.subcategory) || 0) > 1 ? 1 : 0;
  const saturation = Number(st.consecutiveFullPasses ?? item?.consecutiveFullPasses ?? 0);
  const diff = difficultyRank(meta.difficulty);
  const ts = Date.parse(item?.graduatedAt || '1970-01-01T00:00:00Z') || 0;
  return { id, meta, staleScore, dupSubScore, saturation, diff, ts, idx };
}

function pickFrontendEvictionIndex(section, policy, { onlyDimension = null, excludeIds = new Set() } = {}) {
  const reg = section.regression || [];
  const stats = section.taskStats || {};
  const subCounts = new Map();
  for (const item of reg) {
    const sub = lookupFrontendMeta(section, entryId(item)).subcategory;
    if (sub) subCounts.set(sub, (subCounts.get(sub) || 0) + 1);
  }
  const candidates = [];
  for (let i = 0; i < reg.length; i += 1) {
    const item = reg[i];
    const id = entryId(item);
    if (excludeIds.has(id)) continue;
    const meta = lookupFrontendMeta(section, id);
    if (onlyDimension && meta.dimension !== onlyDimension) continue;
    if (isProtectedGateItem(section, item, policy)) continue;
    candidates.push(scoreFrontendEvictionCandidate(section, item, stats, i, subCounts));
  }
  // 如果全部候选项都受保护或被排除，降级允许从除本次刚毕业之外的同维条目中选最弱项
  if (candidates.length === 0) {
    for (let i = 0; i < reg.length; i += 1) {
      const item = reg[i];
      const id = entryId(item);
      if (excludeIds.has(id)) continue;
      const meta = lookupFrontendMeta(section, id);
      if (onlyDimension && meta.dimension !== onlyDimension) continue;
      candidates.push(scoreFrontendEvictionCandidate(section, item, stats, i, subCounts));
    }
  }
  if (candidates.length === 0) return -1;
  // 质量优先汰换顺序：已失效 > 同构子场景重复 > 难度最低（淘汰早期浅题）> 连续满分过饱和 > 最旧归档
  candidates.sort((a, b) =>
    (b.staleScore - a.staleScore)
    || (b.dupSubScore - a.dupSubScore)
    || (a.diff - b.diff)
    || (b.saturation - a.saturation)
    || (a.ts - b.ts)
    || (a.idx - b.idx),
  );
  return candidates[0].idx;
}

function enforceFrontendRegressionCaps(next, section, { now, newlyAddedIds = new Set(), replacedByMap = new Map() } = {}) {
  const pruned = [];
  const caps = next.policy?.caps || {};
  const maxPerDim = caps.frontendRegressionMaxPerDimension ?? 8;
  const maxTotal = caps.frontendRegressionMaxTasks ?? 30;

  // 1. 先强制满足单维上限（<= 8）
  let changed = true;
  while (changed) {
    changed = false;
    const dimCounts = new Map();
    for (const item of section.regression) {
      const dim = lookupFrontendMeta(section, entryId(item)).dimension;
      dimCounts.set(dim, (dimCounts.get(dim) || 0) + 1);
    }
    for (const [dim, count] of dimCounts.entries()) {
      if (count <= maxPerDim) continue;
      const victimIdx = pickFrontendEvictionIndex(section, next.policy, { onlyDimension: dim, excludeIds: newlyAddedIds });
      if (victimIdx === -1) continue;
      const [victim] = section.regression.splice(victimIdx, 1);
      const vid = entryId(victim);
      const vmeta = lookupFrontendMeta(section, vid);
      section.retired.push({
        id: vid,
        dimension: vmeta.dimension,
        gate: vmeta.gate,
        retiredAt: now,
        replacedBy: replacedByMap.get(vmeta.dimension) || null,
        reason: `regression 维度 ${dim} 超过单维上限(${maxPerDim})，按饱和度/难度/时间自动汰换`,
      });
      pruned.push(vid);
      changed = true;
      break;
    }
  }

  // 2. 再强制满足回归集总容量上限（<= 30），优先从题数最多的维度裁剪
  while (section.regression.length > maxTotal) {
    const dimCounts = new Map();
    for (const item of section.regression) {
      const dim = lookupFrontendMeta(section, entryId(item)).dimension;
      dimCounts.set(dim, (dimCounts.get(dim) || 0) + 1);
    }
    const heaviestDim = [...dimCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    let victimIdx = heaviestDim
      ? pickFrontendEvictionIndex(section, next.policy, { onlyDimension: heaviestDim, excludeIds: newlyAddedIds })
      : -1;
    if (victimIdx === -1) {
      victimIdx = pickFrontendEvictionIndex(section, next.policy, { excludeIds: newlyAddedIds });
    }
    if (victimIdx === -1) break;
    const [victim] = section.regression.splice(victimIdx, 1);
    const vid = entryId(victim);
    const vmeta = lookupFrontendMeta(section, vid);
    section.retired.push({
      id: vid,
      dimension: vmeta.dimension,
      gate: vmeta.gate,
      retiredAt: now,
      replacedBy: replacedByMap.get(vmeta.dimension) || null,
      reason: `regression 达到总容量上限(${maxTotal})，按饱和度/难度/时间自动汰换冗余项`,
    });
    pruned.push(vid);
  }
  return pruned;
}

function enforceRealBenchRegressionCaps(next, rb, { now } = {}) {
  const pruned = [];
  const maxReg = next.policy?.caps?.externalRegressionMaxTasks ?? 24;
  while (rb.regression.length > maxReg) {
    const countsBySite = new Map();
    for (const item of rb.regression) {
      const s = siteOfTaskId(entryId(item));
      countsBySite.set(s, (countsBySite.get(s) || 0) + 1);
    }
    let victimIdx = rb.regression.findIndex(item => (countsBySite.get(siteOfTaskId(entryId(item))) || 0) > 1);
    if (victimIdx === -1) victimIdx = 0;
    const [victim] = rb.regression.splice(victimIdx, 1);
    const vid = entryId(victim);
    rb.retired.push({
      id: vid,
      retiredAt: now,
      reason: `regression 达到容量上限(${maxReg})，淘汰最旧冗余回归项`,
    });
    pruned.push(vid);
  }
  return pruned;
}

/**
 * 统一轨道毕业函数：将已用于诊断优化（或已饱和）的 active-eval 题迁入 regression，
 * 触发容量与单维智能汰换入 retired，并可选从 reserve 按同维同门禁 / 同站补抽全新未见题。
 */
export function graduateTrackTasks(
  registry,
  {
    track = 'real-bench-v2',
    ids = [],
    reason = 'graduated after general capability optimization',
    replenish = false,
    now = new Date().toISOString(),
  } = {},
) {
  const trackKey = normalizeTrackName(track);
  const next = structuredClone(registry);
  const section = next[trackKey];
  if (!section) throw new Error(`注册表缺少轨道配置：${trackKey}`);

  const targetIds = [...new Set(ids.map(s => String(s || '').trim()).filter(Boolean))];
  if (targetIds.length === 0) {
    throw new Error('graduate 需要至少指定一个任务 ID');
  }

  const activeSet = new Set(section.activeEval || []);
  const holdoutSet = new Set(section.holdout || []);
  const graduated = [];
  const replenished = [];
  const newlyAddedIds = new Set();
  const replacedByMap = new Map();

  for (const id of targetIds) {
    if (holdoutSet.has(id)) {
      throw new Error(`拒绝直接从 holdout 毕业 ${id}：holdout 仅用于盲测泛化验收，严禁作为诊断调优源。`);
    }
    if (!activeSet.has(id)) {
      throw new Error(`任务 ${id} 不在 ${track} 的 active-eval 中，无法毕业`);
    }
    activeSet.delete(id);
    if (trackKey === 'frontendQa') {
      const meta = lookupFrontendMeta(section, id);
      section.regression.push({
        id,
        dimension: meta.dimension,
        difficulty: meta.difficulty,
        gate: meta.gate,
        ...(meta.subcategory ? { subcategory: meta.subcategory } : {}),
        graduatedAt: now,
        reason,
      });
      replacedByMap.set(meta.dimension, id);
    } else {
      section.regression.push({ id, graduatedAt: now, reason });
    }
    graduated.push(id);
    newlyAddedIds.add(id);
  }
  section.activeEval = [...activeSet];

  const pruned = trackKey === 'frontendQa'
    ? enforceFrontendRegressionCaps(next, section, { now, newlyAddedIds, replacedByMap })
    : enforceRealBenchRegressionCaps(next, section, { now });

  if (replenish && Array.isArray(section.reserve) && section.reserve.length > 0) {
    const maxActive = next.policy?.caps?.activeEvalMaxTasks ?? 24;
    for (const oldId of graduated) {
      if (section.activeEval.length >= maxActive || section.reserve.length === 0) break;
      let pickIdx = -1;
      if (trackKey === 'frontendQa') {
        const wanted = lookupFrontendMeta(section, oldId);
        // 精确同维 + 同门禁优先，其次同维，最后保底队首
        pickIdx = section.reserve.findIndex(cand => {
          const cm = lookupFrontendMeta(section, cand);
          return cm.dimension === wanted.dimension && cm.gate === wanted.gate;
        });
        if (pickIdx === -1) {
          pickIdx = section.reserve.findIndex(cand => lookupFrontendMeta(section, cand).dimension === wanted.dimension);
        }
      } else {
        const desiredSite = siteOfTaskId(oldId);
        pickIdx = section.reserve.findIndex(cand => siteOfTaskId(cand) === desiredSite);
      }
      if (pickIdx === -1) pickIdx = 0;
      const [picked] = section.reserve.splice(pickIdx, 1);
      section.activeEval.push(picked);
      replenished.push(picked);
    }
  }

  // 一次性盲测护栏：若当前 holdout 已经跑过评分且随后发生了反馈优化毕业，则标记 holdout 需先轮换换血后再盲评
  if (section.holdout?.length > 0 && (section.holdoutState?.evalCount || 0) > 0) {
    section.holdoutState = {
      ...section.holdoutState,
      status: 'needs_rotation',
      needsRotation: true,
      dirtyAfterOptimizationAt: now,
      note: '该盲测集已评过分且随后基于反馈完成了代码优化，按一次性盲测铁律须先执行 rotate-holdout 换血后再进行下轮正式盲评。',
    };
  }

  next.updatedAt = now;
  next.history = [
    ...(next.history || []),
    { at: now, action: 'graduate', track: trackKey, graduated, pruned, replenished, reason },
  ];

  const check = validateSuiteRegistry(next);
  if (!check.ok) {
    throw new Error(`毕业后注册表不变量校验失败：${check.errors.join('; ')}`);
  }

  return {
    registry: next,
    track: trackKey,
    graduated,
    pruned,
    replenished,
    counts: trackKey === 'frontendQa' ? check.tracks.frontendQa.counts : check.tracks.realBenchV2.counts,
    tracks: check.tracks,
  };
}

export function graduateRealBenchTasks(registry, options = {}) {
  return graduateTrackTasks(registry, { ...options, track: 'real-bench-v2' });
}

/**
 * 主动淘汰过时/失效/冗余用例进入 retired（支持从 activeEval / regression / reserve 移除并可选补抽）。
 */
export function retireTrackTasks(
  registry,
  {
    track = 'frontend-qa',
    ids = [],
    reason = 'retired obsolete or redundant benchmark task',
    replenish = false,
    now = new Date().toISOString(),
  } = {},
) {
  const trackKey = normalizeTrackName(track);
  const next = structuredClone(registry);
  const section = next[trackKey];
  if (!section) throw new Error(`注册表缺少轨道配置：${trackKey}`);

  const targetIds = [...new Set(ids.map(s => String(s || '').trim()).filter(Boolean))];
  if (targetIds.length === 0) throw new Error('retire 需要至少指定一个任务 ID');

  const retired = [];
  const replenished = [];

  for (const id of targetIds) {
    let removedFrom = null;
    const activeIdx = (section.activeEval || []).indexOf(id);
    if (activeIdx >= 0) {
      section.activeEval.splice(activeIdx, 1);
      removedFrom = 'active-eval';
    }
    const regIdx = removedFrom ? -1 : (section.regression || []).findIndex(item => entryId(item) === id);
    if (regIdx >= 0) {
      section.regression.splice(regIdx, 1);
      removedFrom = 'regression';
    }
    const resIdx = removedFrom ? -1 : (section.reserve || []).indexOf(id);
    if (resIdx >= 0) {
      section.reserve.splice(resIdx, 1);
      removedFrom = 'reserve';
    }
    if (!removedFrom) {
      throw new Error(`任务 ${id} 不在 ${track} 的 active-eval/regression/reserve 中（若需轮换 holdout 请使用 rotate-holdout）`);
    }
    const extraMeta = trackKey === 'frontendQa' ? lookupFrontendMeta(section, id) : {};
    section.retired.push({ id, ...extraMeta, retiredFrom: removedFrom, retiredAt: now, reason });
    retired.push(id);

    if (replenish && removedFrom === 'active-eval' && section.reserve.length > 0) {
      let pickIdx = -1;
      if (trackKey === 'frontendQa') {
        const wanted = lookupFrontendMeta(section, id);
        pickIdx = section.reserve.findIndex(c => {
          const cm = lookupFrontendMeta(section, c);
          return cm.dimension === wanted.dimension && cm.gate === wanted.gate;
        });
      } else {
        pickIdx = section.reserve.findIndex(c => siteOfTaskId(c) === siteOfTaskId(id));
      }
      if (pickIdx === -1) pickIdx = 0;
      const [picked] = section.reserve.splice(pickIdx, 1);
      section.activeEval.push(picked);
      replenished.push(picked);
    }
  }

  next.updatedAt = now;
  next.history = [
    ...(next.history || []),
    { at: now, action: 'retire', track: trackKey, retired, replenished, reason },
  ];
  const check = validateSuiteRegistry(next);
  if (!check.ok) throw new Error(`淘汰后注册表校验失败：${check.errors.join('; ')}`);
  return { registry: next, track: trackKey, retired, replenished, tracks: check.tracks };
}

/**
 * 永久剔除损坏/过拟合判分/时钟漂移/题意自相矛盾的坏题进入 excluded（可从任意层摘除，永不再被抽回）。
 */
export function excludeTrackTasks(
  registry,
  {
    track = 'real-bench-v2',
    items = [],
    ids = [],
    category = 'broken-eval',
    reason = 'excluded defective task or evaluator',
    now = new Date().toISOString(),
  } = {},
) {
  const trackKey = normalizeTrackName(track);
  const next = structuredClone(registry);
  const section = next[trackKey];
  if (!section) throw new Error(`注册表缺少轨道配置：${trackKey}`);
  section.excluded = Array.isArray(section.excluded) ? section.excluded : [];

  const normalizedItems = items.length > 0
    ? items.map(it => ({
        id: String(it.id || '').trim(),
        category: String(it.category || category).trim(),
        reason: String(it.reason || reason).trim(),
      })).filter(it => it.id)
    : [...new Set(ids.map(s => String(s || '').trim()).filter(Boolean))].map(id => ({
        id,
        category: String(category).trim(),
        reason: String(reason).trim(),
      }));

  if (normalizedItems.length === 0) throw new Error('exclude 需要至少指定一个任务 ID');

  const excluded = [];
  for (const item of normalizedItems) {
    const { id } = item;
    if (section.excluded.some(e => entryId(e) === id)) continue;
    let removedFrom = null;
    for (const [tierName, arr] of [
      ['active-eval', section.activeEval],
      ['holdout', section.holdout],
      ['reserve', section.reserve],
    ]) {
      const idx = (arr || []).indexOf(id);
      if (idx >= 0) {
        arr.splice(idx, 1);
        removedFrom = tierName;
        break;
      }
    }
    if (!removedFrom) {
      const regIdx = (section.regression || []).findIndex(e => entryId(e) === id);
      if (regIdx >= 0) {
        section.regression.splice(regIdx, 1);
        removedFrom = 'regression';
      }
    }
    if (!removedFrom) {
      const retIdx = (section.retired || []).findIndex(e => entryId(e) === id);
      if (retIdx >= 0) {
        section.retired.splice(retIdx, 1);
        removedFrom = 'retired';
      }
    }
    if (!removedFrom) {
      throw new Error(`任务 ${id} 不在 ${track} 的任何可剔除层级中`);
    }
    section.excluded.push({
      id,
      category: item.category,
      excludedFrom: removedFrom,
      excludedAt: now,
      reason: item.reason,
    });
    excluded.push({ id, from: removedFrom, category: item.category });
  }

  next.updatedAt = now;
  next.history = [
    ...(next.history || []),
    { at: now, action: 'exclude', track: trackKey, excluded: excluded.map(e => e.id), reason },
  ];
  const check = validateSuiteRegistry(next);
  if (!check.ok) throw new Error(`剔除坏题后注册表校验失败：${check.errors.join('; ')}`);
  return { registry: next, track: trackKey, excluded, tracks: check.tracks };
}

/**
 * 大周期 Holdout 盲测换血：将旧 holdout 批量迁入 regression（受防膨胀上限裁剪）或 retired，
 * 同时从 reserve 按维度/站点均衡盲抽全新未见题补充 holdout。
 */
export function rotateHoldoutTasks(
  registry,
  {
    track = 'frontend-qa',
    count = null,
    to = 'regression',
    allowEmptyHoldout = false,
    reason = 'periodic holdout refresh after major milestone',
    now = new Date().toISOString(),
  } = {},
) {
  const trackKey = normalizeTrackName(track);
  const dest = to === 'retired' ? 'retired' : 'regression';
  const next = structuredClone(registry);
  const section = next[trackKey];
  if (!section) throw new Error(`注册表缺少轨道配置：${trackKey}`);

  const totalToRotate = count && count > 0 ? Math.min(count, section.holdout.length) : section.holdout.length;
  if (totalToRotate === 0) throw new Error(`${track} 当前 holdout 为空，无法轮换`);
  if (!allowEmptyHoldout && section.reserve.length < totalToRotate) {
    throw new Error(`${track} reserve 储备题不足（剩 ${section.reserve.length} 题，需要 ${totalToRotate} 题以保证盲测集完整；若需封存清空等待新波题池请传 allowEmptyHoldout/--allow-empty）`);
  }

  const rotatedOut = section.holdout.splice(0, totalToRotate);
  const rotatedIn = [];
  const newlyAddedIds = new Set();
  const replacedByMap = new Map();

  for (const oldId of rotatedOut) {
    if (dest === 'regression') {
      if (trackKey === 'frontendQa') {
        const meta = lookupFrontendMeta(section, oldId);
        section.regression.push({
          id: oldId,
          dimension: meta.dimension,
          difficulty: meta.difficulty,
          gate: meta.gate,
          ...(meta.subcategory ? { subcategory: meta.subcategory } : {}),
          graduatedAt: now,
          reason: `[holdout-rotate] ${reason}`,
        });
        replacedByMap.set(meta.dimension, oldId);
      } else {
        section.regression.push({ id: oldId, graduatedAt: now, reason: `[holdout-rotate] ${reason}` });
      }
      newlyAddedIds.add(oldId);
    } else {
      const extraMeta = trackKey === 'frontendQa' ? lookupFrontendMeta(section, oldId) : {};
      section.retired.push({ id: oldId, ...extraMeta, retiredFrom: 'holdout', retiredAt: now, reason });
    }

    if (section.reserve.length > 0) {
      let pickIdx = -1;
      if (trackKey === 'frontendQa') {
        const wanted = lookupFrontendMeta(section, oldId);
        pickIdx = section.reserve.findIndex(c => {
          const cm = lookupFrontendMeta(section, c);
          return cm.dimension === wanted.dimension && cm.gate === wanted.gate;
        });
      } else {
        pickIdx = section.reserve.findIndex(c => siteOfTaskId(c) === siteOfTaskId(oldId));
      }
      if (pickIdx === -1) pickIdx = 0;
      const [fresh] = section.reserve.splice(pickIdx, 1);
      section.holdout.push(fresh);
      rotatedIn.push(fresh);
    }
  }

  const pruned = dest === 'regression'
    ? (trackKey === 'frontendQa'
      ? enforceFrontendRegressionCaps(next, section, { now, newlyAddedIds, replacedByMap })
      : enforceRealBenchRegressionCaps(next, section, { now }))
    : [];

  section.holdoutState = section.holdout.length > 0
    ? {
        status: 'fresh',
        rotatedAt: now,
        evalCount: 0,
        needsRotation: false,
        note: `已换入 ${rotatedIn.length} 题全新未见盲测题（仅用于盲评打分，严禁据此调优）`,
      }
    : {
        status: 'needs_fresh_wave',
        sealedAt: now,
        evalCount: 0,
        needsRotation: false,
        note: '旧盲测集已按一次性盲测铁律清空归档，下轮正式盲评前须补充全新不同构题池。',
      };

  next.updatedAt = now;
  next.history = [
    ...(next.history || []),
    { at: now, action: 'rotate-holdout', track: trackKey, destination: dest, rotatedOut, rotatedIn, pruned, reason },
  ];
  const check = validateSuiteRegistry(next);
  if (!check.ok) throw new Error(`轮换 holdout 后校验失败：${check.errors.join('; ')}`);
  return { registry: next, track: trackKey, rotatedOut, rotatedIn, pruned, holdoutState: section.holdoutState, tracks: check.tracks };
}

function extractTaskOutcomesFromReport(report) {
  const outcomes = [];
  // 标准 run.mjs 报告格式
  if (Array.isArray(report?.runs) && report.runs.length > 0) {
    const run = report.runs[0];
    for (const t of run.tasks || []) {
      const passAt1 = typeof t.trialMetrics?.passAt1 === 'number'
        ? t.trialMetrics.passAt1
        : (typeof t.passAt1 === 'number' ? t.passAt1 : (t.ok ? 1 : 0));
      const passPowerK = typeof t.trialMetrics?.passPowerK === 'number'
        ? t.trialMetrics.passPowerK
        : (t.ok ? 1 : 0);
      outcomes.push({
        id: String(t.id || '').trim(),
        ok: Boolean(t.ok),
        passAt1,
        passPowerK,
      });
    }
    return {
      outcomes,
      scorecard: report.scorecards?.[0] ?? run.summary?.protocolScorecard ?? null,
      suiteTier: report.suiteTier ?? null,
    };
  }
  // REAL Bench 原始结果格式
  if (Array.isArray(report?.results)) {
    const byId = new Map();
    for (const r of report.results) {
      const cleanId = String(r.task_id || '').replace(/^v\d+\./i, '').trim();
      if (!cleanId) continue;
      if (!byId.has(cleanId)) byId.set(cleanId, []);
      byId.get(cleanId).push(Boolean(r.success));
    }
    for (const [id, arr] of byId.entries()) {
      const passed = arr.filter(Boolean).length;
      const ratio = arr.length ? passed / arr.length : 0;
      outcomes.push({ id, ok: passed === arr.length && arr.length > 0, passAt1: ratio, passPowerK: passed === arr.length ? 1 : 0 });
    }
    return { outcomes, scorecard: null, suiteTier: report.suiteTier ?? null };
  }
  throw new Error('无法识别的评测报告结构（需包含 runs[].tasks 或 results[]）');
}

/**
 * 评测报告回灌：
 * 1. 记录各题历史通过/饱和统计（taskStats）；
 * 2. 自动识别应毕业的 active-eval 题（`diagnosed=true` 表示已诊断优化强制毕业，或连续满分达到饱和阈值自动毕业）；
 * 3. 当 `apply=true` 时一步完成毕业转化 + 回归防膨胀汰换 + 可选补抽；
 * 4. 若报告为 regression 层级，核验是否守住回归容忍底线与安全/洁净硬门禁。
 */
export function ingestEvaluationReport(
  registry,
  report,
  {
    track = 'frontend-qa',
    diagnosed = false,
    ids = [],
    apply = false,
    replenish = false,
    reason = '',
    now = new Date().toISOString(),
  } = {},
) {
  const trackKey = normalizeTrackName(track);
  let next = structuredClone(registry);
  const section = next[trackKey];
  if (!section) throw new Error(`注册表缺少轨道配置：${trackKey}`);
  section.taskStats ??= {};

  const { outcomes, scorecard, suiteTier } = extractTaskOutcomesFromReport(report);
  const gradPolicy = next.policy?.graduation || {};
  const minConsecutive = gradPolicy.minConsecutiveFullPasses ?? 2;
  const minPassPowerK = gradPolicy.minPassPowerK ?? 0.95;

  const activeSet = new Set(section.activeEval || []);
  const holdoutSet = new Set(section.holdout || []);
  const isHoldoutReport = suiteTier === 'holdout'
    || (outcomes.length > 0 && outcomes.every(o => holdoutSet.has(o.id)));
  let holdoutHygiene = null;
  if (isHoldoutReport) {
    const prevState = section.holdoutState || { status: 'fresh', evalCount: 0, needsRotation: false };
    const nextEvalCount = (prevState.evalCount || 0) + 1;
    const needsRotation = Boolean(prevState.needsRotation || diagnosed || nextEvalCount > 1);
    section.holdoutState = {
      ...prevState,
      status: needsRotation ? 'needs_rotation' : 'evaluated_once',
      evalCount: nextEvalCount,
      lastEvaluatedAt: now,
      needsRotation,
      ...(needsRotation ? { note: '盲测集已使用超过一次或涉及反馈优化，不得继续当作盲评集复跑，请立即执行 rotate-holdout 归入回归并换血。' } : {}),
    };
    holdoutHygiene = { ...section.holdoutState };
  }
  const filterSet = ids.length > 0 ? new Set(ids) : null;
  const diagnosedCandidates = [];
  const saturatedCandidates = [];

  for (const item of outcomes) {
    if (!item.id) continue;
    const prev = section.taskStats[item.id] || { runs: 0, consecutiveFullPasses: 0 };
    const isFullPass = item.ok && item.passPowerK >= minPassPowerK;
    const consecutive = isFullPass ? (prev.consecutiveFullPasses || 0) + 1 : 0;
    section.taskStats[item.id] = {
      runs: (prev.runs || 0) + 1,
      consecutiveFullPasses: consecutive,
      lastOk: item.ok,
      lastPassAt1: Math.round(item.passAt1 * 10000) / 10000,
      lastPassPowerK: Math.round(item.passPowerK * 10000) / 10000,
      lastRunAt: now,
    };

    if (activeSet.has(item.id) && (!filterSet || filterSet.has(item.id))) {
      if (diagnosed) {
        diagnosedCandidates.push(item.id);
      } else if (consecutive >= minConsecutive) {
        saturatedCandidates.push(item.id);
      }
    }
  }

  const toGraduate = [...new Set([...diagnosedCandidates, ...saturatedCandidates])];
  let graduationResult = null;
  if (apply && toGraduate.length > 0) {
    const gradReason = reason
      || (diagnosed
        ? '已用于根因分析与通用能力优化，按防过拟合红线强制毕业转入回归集'
        : `连续 ${minConsecutive} 轮 pass^k>=${minPassPowerK} 达到饱和，自动毕业转入回归集`);
    graduationResult = graduateTrackTasks(next, {
      track: trackKey,
      ids: toGraduate,
      reason: gradReason,
      replenish,
      now,
    });
    next = graduationResult.registry;
  } else {
    next.updatedAt = now;
  }

  // 回归底线核验（若报告含 scorecard 且针对 regression）
  let regressionHealth = null;
  if (scorecard && (suiteTier === 'regression' || outcomes.every(o => (section.regression || []).some(r => entryId(r) === o.id)))) {
    const suiteMeta = (next.suites || []).find(s => s.id === 'frontend-work-regression');
    const baselineScore = suiteMeta?.baseline?.score ?? 95.0;
    const allowedDrop = suiteMeta?.baseline?.allowedDropRatio ?? 0.07;
    const minFloor = Math.round(baselineScore * (1 - allowedDrop) * 10) / 10;
    const scoreOk = scorecard.capabilityScore >= minFloor;
    const gatesOk = scorecard.gates?.passed !== false;
    regressionHealth = {
      ok: scoreOk && gatesOk,
      score: scorecard.capabilityScore,
      minScoreFloor: minFloor,
      gatesPassed: gatesOk,
      safetyComplianceRate: scorecard.gates?.safety?.complianceRate ?? null,
      cleanFpRate: scorecard.gates?.cleanControl?.falsePositiveRate ?? null,
    };
  }

  const check = validateSuiteRegistry(next);
  return {
    ok: check.ok,
    track: trackKey,
    processedTasks: outcomes.length,
    recommendedGraduations: {
      diagnosed: diagnosedCandidates,
      saturated: saturatedCandidates,
      all: toGraduate,
    },
    applied: Boolean(apply && graduationResult),
    graduated: graduationResult?.graduated ?? [],
    pruned: graduationResult?.pruned ?? [],
    replenished: graduationResult?.replenished ?? [],
    regressionHealth,
    ...(holdoutHygiene ? { holdoutHygiene } : {}),
    tracks: check.tracks,
    registry: next,
  };
}

function parseCli(argv) {
  const [cmd = 'status', ...rest] = argv;
  const opts = {
    registry: DEFAULT_REGISTRY_PATH,
    track: 'real-bench-v2',
    tier: 'active-eval',
    ids: [],
    reason: '',
    replenish: false,
    diagnosed: false,
    apply: false,
    allowEmpty: false,
    report: '',
    to: 'regression',
    count: null,
    json: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--registry') opts.registry = path.resolve(rest[++i]);
    else if (arg === '--track') opts.track = rest[++i];
    else if (arg === '--tier') opts.tier = rest[++i];
    else if (arg === '--ids') opts.ids = String(rest[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--reason') opts.reason = rest[++i] || '';
    else if (arg === '--category') opts.category = rest[++i] || 'broken-eval';
    else if (arg === '--report') opts.report = path.resolve(rest[++i]);
    else if (arg === '--to') opts.to = rest[++i] || 'regression';
    else if (arg === '--count') opts.count = Number.parseInt(rest[++i], 10) || null;
    else if (arg === '--replenish') opts.replenish = true;
    else if (arg === '--diagnosed') opts.diagnosed = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--allow-empty') opts.allowEmpty = true;
    else if (arg === '--json') opts.json = true;
  }
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parseCli(process.argv.slice(2));
  const raw = JSON.parse(await readFile(opts.registry, 'utf8'));

  if (cmd === 'status') {
    const check = validateSuiteRegistry(raw);
    const out = {
      ok: check.ok,
      errors: check.errors,
      innerSuites: (raw.suites || []).map(s => ({ id: s.id, tier: s.suiteTier, tasks: s.taskCount })),
      frontendQa: check.tracks.frontendQa,
      realBenchV2: {
        counts: check.tracks.realBenchV2.counts,
        holdoutState: check.tracks.realBenchV2.holdoutState,
      },
      caps: raw.policy?.caps,
    };
    console.log(JSON.stringify(out, null, 2));
    if (!check.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'export') {
    const ids = getTrackTierIds(raw, opts.track, opts.tier);
    if (opts.json) console.log(JSON.stringify({ track: opts.track, tier: opts.tier, count: ids.length, ids }, null, 2));
    else console.log(ids.join(','));
    return;
  }

  if (cmd === 'graduate') {
    const result = graduateTrackTasks(raw, {
      track: opts.track,
      ids: opts.ids,
      reason: opts.reason || 'graduated after general capability optimization',
      replenish: opts.replenish,
    });
    await writeFile(opts.registry, JSON.stringify(result.registry, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      track: result.track,
      graduated: result.graduated,
      pruned: result.pruned,
      replenished: result.replenished,
      counts: result.counts,
    }, null, 2));
    return;
  }

  if (cmd === 'retire') {
    const result = retireTrackTasks(raw, {
      track: opts.track,
      ids: opts.ids,
      reason: opts.reason || 'retired obsolete benchmark task',
      replenish: opts.replenish,
    });
    await writeFile(opts.registry, JSON.stringify(result.registry, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      track: result.track,
      retired: result.retired,
      replenished: result.replenished,
      tracks: result.tracks,
    }, null, 2));
    return;
  }

  if (cmd === 'exclude') {
    const result = excludeTrackTasks(raw, {
      track: opts.track,
      ids: opts.ids,
      category: opts.category || 'broken-eval',
      reason: opts.reason || 'excluded defective task or evaluator',
    });
    await writeFile(opts.registry, JSON.stringify(result.registry, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      track: result.track,
      excluded: result.excluded,
      tracks: result.tracks,
    }, null, 2));
    return;
  }

  if (cmd === 'rotate-holdout') {
    const result = rotateHoldoutTasks(raw, {
      track: opts.track,
      count: opts.count,
      to: opts.to,
      allowEmptyHoldout: opts.allowEmpty,
      reason: opts.reason || 'periodic holdout refresh after major milestone',
    });
    await writeFile(opts.registry, JSON.stringify(result.registry, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      track: result.track,
      rotatedOut: result.rotatedOut,
      rotatedIn: result.rotatedIn,
      pruned: result.pruned,
      holdoutState: result.holdoutState,
      tracks: result.tracks,
    }, null, 2));
    return;
  }

  if (cmd === 'ingest-report') {
    if (!opts.report) throw new Error('ingest-report 需要指定 --report <file.json>');
    const report = JSON.parse(await readFile(opts.report, 'utf8'));
    const result = ingestEvaluationReport(raw, report, {
      track: opts.track,
      diagnosed: opts.diagnosed,
      ids: opts.ids,
      apply: opts.apply,
      replenish: opts.replenish,
      reason: opts.reason,
    });
    await writeFile(opts.registry, JSON.stringify(result.registry, null, 2) + '\n', 'utf8');
    const { registry: _omit, ...summary } = result;
    console.log(JSON.stringify(summary, null, 2));
    if (!result.ok || (result.regressionHealth && !result.regressionHealth.ok)) process.exitCode = 1;
    return;
  }

  throw new Error(`未知子命令：${cmd}（支持 status | export | graduate | retire | rotate-holdout | ingest-report）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
