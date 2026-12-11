function canonicalAnswer(value) {
  if (typeof value === 'string') {
    const trimmed = value.normalize('NFC').trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return canonicalAnswer(JSON.parse(trimmed));
      } catch {}
    }
    return trimmed.replace(/\s+/gu, ' ');
  }
  if (Array.isArray(value)) return value.map(canonicalAnswer);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalAnswer(value[key])]));
  }
  return value;
}

const EMPTY_PLACEHOLDER_RE = /^(?:n\/a|na|none|null|undefined|unknown|not found|unavailable|无|未知|未找到|暂无|获取失败|-|—|--)$/iu;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseStructuredAnswer(value) {
  if (isPlainObject(value)) return { kind: 'object', value, wasJsonString: false };
  if (Array.isArray(value)) return { kind: 'array', value, wasJsonString: false };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) return { kind: 'object', value: parsed, wasJsonString: true };
        if (Array.isArray(parsed)) return { kind: 'array', value: parsed, wasJsonString: true };
      } catch {}
    }
    return { kind: 'text', value: trimmed, wasJsonString: false };
  }
  if (value === null || value === undefined) return { kind: 'empty', value: null, wasJsonString: false };
  return { kind: 'primitive', value, wasJsonString: false };
}

function isMeaningfulValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && !EMPTY_PLACEHOLDER_RE.test(trimmed);
  }
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.values(value).some(isMeaningfulValue);
  return true;
}

function countMeaningfulFields(value) {
  if (isPlainObject(value)) {
    return Object.values(value).filter(isMeaningfulValue).length;
  }
  if (Array.isArray(value)) {
    return value.filter(isMeaningfulValue).length;
  }
  return isMeaningfulValue(value) ? 1 : 0;
}

function scoreReplica(job) {
  const sc = job.result?.structuredContent;
  if (!sc || job.result?.isError) return -1;
  const parsed = parseStructuredAnswer(sc.answer);
  let score = sc.completed === true ? 1000 : 0;
  if (parsed.kind === 'object') {
    score += countMeaningfulFields(parsed.value) * 30;
  } else if (parsed.kind === 'array') {
    score += countMeaningfulFields(parsed.value) * 15;
  } else if (parsed.kind === 'text' && isMeaningfulValue(parsed.value)) {
    score += Math.min(200, Math.max(10, Math.floor(parsed.value.length / 20)));
  } else if (parsed.kind === 'primitive') {
    score += 40;
  }
  const sourceCount = Array.isArray(sc.sources) ? sc.sources.length : 0;
  score += Math.min(100, sourceCount * 10);
  const elapsedSec = Math.floor((job.elapsedMs ?? 0) / 1000);
  score -= Math.min(50, elapsedSec);
  return score;
}

function hasPartialEvidence(job) {
  const sc = job.result?.structuredContent;
  if (!sc || job.result?.isError) return false;
  const parsed = parseStructuredAnswer(sc.answer);
  if (parsed.kind === 'object' || parsed.kind === 'array') {
    return countMeaningfulFields(parsed.value) > 0;
  }
  if (parsed.kind === 'text') {
    return isMeaningfulValue(parsed.value) && parsed.value.length >= 8;
  }
  if (parsed.kind === 'primitive') return true;
  return Array.isArray(sc.sources) && sc.sources.length > 0;
}

function collectSources(jobs) {
  return [...new Set(jobs.flatMap(job => job.result?.structuredContent?.sources ?? []).filter(Boolean))];
}

function buildMergedResult(baseJob, mergedAnswer, { partialMerged = false, sources = [] } = {}) {
  const baseSc = baseJob.result.structuredContent;
  const nextSc = {
    ...baseSc,
    answer: mergedAnswer,
    ...(sources.length > 0 ? { sources } : {}),
    ...(partialMerged ? { completed: false, partialMerged: true } : {}),
  };
  const restContent = Array.isArray(baseJob.result.content) ? baseJob.result.content.slice(1) : [];
  return {
    ...baseJob.result,
    isError: false,
    structuredContent: nextSc,
    content: [{ type: 'text', text: JSON.stringify(nextSc) }, ...restContent],
  };
}

/**
 * 综合多条独立只读赛道的结果：
 * 1. 优先采纳多数共识（≥2 条完全成功且答案一致）；
 * 2. 若多条赛道返回结构化对象，按字段做互补合并（共识优先、完全成功优先、部分成功补缺）；
 * 3. 若多条赛道返回数组，按规范化元素做并集去重合并；
 * 4. 若返回文本，选出评分最高的主赛道，并补入其他赛道独有的有效信息与来源；
 * 5. 若全部赛道仅部分成功，合并所有已成功片段返回 partialMerged 结果，而非直接丢弃。
 */
export function synthesizeReadReplicaResults(jobs) {
  const succeeded = jobs.filter(job => job.status === 'succeeded' && job.result && !job.result.isError);
  const partials = jobs.filter(job => job.status !== 'succeeded' && hasPartialEvidence(job));
  const usable = [...succeeded, ...partials];
  if (usable.length === 0) return undefined;

  const ranked = [...usable].sort((a, b) => scoreReplica(b) - scoreReplica(a) || (a.elapsedMs ?? 0) - (b.elapsedMs ?? 0));
  const best = ranked[0];
  const partialMerged = succeeded.length === 0;

  // 1. 若有 ≥2 条完全成功且答案完全一致（多数共识），直接采纳共识解
  if (succeeded.length >= 2) {
    const groups = new Map();
    for (const job of succeeded) {
      const key = JSON.stringify(canonicalAnswer(job.result.structuredContent.answer));
      const list = groups.get(key) ?? [];
      list.push(job);
      groups.set(key, list);
    }
    const consensus = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    if (consensus && consensus.length >= 2) {
      const fastest = [...consensus].sort((a, b) => (a.elapsedMs ?? 0) - (b.elapsedMs ?? 0))[0];
      const sources = collectSources(consensus);
      return {
        winner: buildMergedResult(fastest, fastest.result.structuredContent.answer, { sources }),
        supporting: consensus,
        sources,
        synthesis: {
          mode: 'consensus',
          selectedReplicas: [fastest.id],
          contributingReplicas: consensus.map(j => j.id),
          partialMerged: false,
        },
      };
    }
  }

  // 2. 结构化对象：逐字段互补合并
  const objectEntries = ranked
    .map(job => ({ job, parsed: parseStructuredAnswer(job.result.structuredContent.answer) }))
    .filter(item => item.parsed.kind === 'object');
  if (objectEntries.length >= 2 || (objectEntries.length === 1 && ranked.length === 1)) {
    const primary = objectEntries[0];
    const allKeys = [...new Set(objectEntries.flatMap(entry => Object.keys(entry.parsed.value)))];
    const merged = {};
    const contributingIds = new Set([primary.job.id]);
    const fieldSources = {};

    for (const key of allKeys) {
      const candidates = objectEntries
        .filter(entry => Object.prototype.hasOwnProperty.call(entry.parsed.value, key))
        .map(entry => ({
          job: entry.job,
          val: entry.parsed.value[key],
          meaningful: isMeaningfulValue(entry.parsed.value[key]),
          completed: entry.job.status === 'succeeded',
        }));
      const meaningfulCandidates = candidates.filter(c => c.meaningful);
      const pool = meaningfulCandidates.length > 0 ? meaningfulCandidates : candidates;

      // 优先检查该字段在完全成功（或有效）赛道中是否存在多数共识
      const completedPool = pool.filter(c => c.completed);
      const votePool = completedPool.length > 0 ? completedPool : pool;
      const valueCounts = new Map();
      for (const item of votePool) {
        const k = JSON.stringify(canonicalAnswer(item.val));
        const bucket = valueCounts.get(k) ?? [];
        bucket.push(item);
        valueCounts.set(k, bucket);
      }
      const topGroup = [...valueCounts.values()].sort((a, b) => b.length - a.length)[0];
      const chosenGroup = topGroup && topGroup.length >= 2 ? topGroup : (votePool[0] ? [votePool[0]] : []);
      const chosen = chosenGroup[0];
      if (chosen) {
        merged[key] = chosen.val;
        for (const supporter of chosenGroup) contributingIds.add(supporter.job.id);
        fieldSources[key] = chosen.job.id;
      }
    }

    const contributing = ranked.filter(job => contributingIds.has(job.id));
    const sources = collectSources(contributing);
    const finalAnswer = primary.parsed.wasJsonString ? JSON.stringify(merged) : merged;
    const isMerged = contributing.length > 1;
    return {
      winner: buildMergedResult(primary.job, finalAnswer, { partialMerged, sources }),
      supporting: contributing,
      sources,
      synthesis: {
        mode: partialMerged ? 'partial_object_merge' : (isMerged ? 'object_merge' : 'best_replica'),
        selectedReplicas: [primary.job.id],
        contributingReplicas: contributing.map(j => j.id),
        mergedFields: Object.keys(merged),
        fieldSources,
        partialMerged,
      },
    };
  }

  // 3. 结构化数组：按规范化元素并集去重合并
  const arrayEntries = ranked
    .map(job => ({ job, parsed: parseStructuredAnswer(job.result.structuredContent.answer) }))
    .filter(item => item.parsed.kind === 'array');
  if (arrayEntries.length >= 2) {
    const primary = arrayEntries[0];
    const seen = new Set();
    const mergedItems = [];
    const contributingIds = new Set();
    for (const entry of arrayEntries) {
      let added = false;
      for (const item of entry.parsed.value) {
        const key = JSON.stringify(canonicalAnswer(item));
        if (seen.has(key)) continue;
        seen.add(key);
        mergedItems.push(item);
        added = true;
      }
      if (added || entry === primary) contributingIds.add(entry.job.id);
    }
    const contributing = ranked.filter(job => contributingIds.has(job.id));
    const sources = collectSources(contributing);
    const finalAnswer = primary.parsed.wasJsonString ? JSON.stringify(mergedItems) : mergedItems;
    return {
      winner: buildMergedResult(primary.job, finalAnswer, { partialMerged, sources }),
      supporting: contributing,
      sources,
      synthesis: {
        mode: partialMerged ? 'partial_array_merge' : 'array_merge',
        selectedReplicas: [primary.job.id],
        contributingReplicas: contributing.map(j => j.id),
        mergedItemCount: mergedItems.length,
        partialMerged,
      },
    };
  }

  // 4. 文本或原始值：选出评分最高的主赛道，并补入其他赛道独有的有效片段与来源
  const primaryParsed = parseStructuredAnswer(best.result.structuredContent.answer);
  const contributing = [best];
  if (primaryParsed.kind === 'text') {
    const primaryText = primaryParsed.value;
    const seenLines = new Set(
      primaryText
        .split(/\r?\n/u)
        .map(line => line.trim().toLowerCase())
        .filter(Boolean),
    );
    const extraSegments = [];
    for (const other of ranked.slice(1)) {
      // 如果已有完全成功的主赛道，只合并其他完全成功赛道的补充片段，避免把失败赛道的错误描述混进主答案
      if (!partialMerged && other.status !== 'succeeded') continue;
      const otherParsed = parseStructuredAnswer(other.result.structuredContent.answer);
      if (otherParsed.kind !== 'text' || !isMeaningfulValue(otherParsed.value)) continue;
      const novelLines = otherParsed.value
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length >= 4 && !seenLines.has(line.toLowerCase()));
      if (novelLines.length > 0) {
        for (const line of novelLines) seenLines.add(line.toLowerCase());
        extraSegments.push(novelLines.join('\n'));
        contributing.push(other);
      }
    }
    const sources = collectSources(contributing);
    const mergedText = extraSegments.length > 0
      ? [primaryText, ...extraSegments].filter(Boolean).join('\n\n')
      : primaryText;
    return {
      winner: buildMergedResult(best, mergedText, { partialMerged, sources }),
      supporting: contributing,
      sources,
      synthesis: {
        mode: partialMerged
          ? (extraSegments.length > 0 ? 'partial_text_merge' : 'partial_best')
          : (extraSegments.length > 0 ? 'text_merge' : 'best_replica'),
        selectedReplicas: [best.id],
        contributingReplicas: contributing.map(j => j.id),
        partialMerged,
      },
    };
  }

  const sources = collectSources(contributing);
  return {
    winner: buildMergedResult(best, best.result.structuredContent.answer, { partialMerged, sources }),
    supporting: contributing,
    sources,
    synthesis: {
      mode: partialMerged ? 'partial_best' : 'best_replica',
      selectedReplicas: [best.id],
      contributingReplicas: contributing.map(j => j.id),
      partialMerged,
    },
  };
}

export function readReplicaConflicts({ foreground, keepOpen, sessionId, keepSession, sessionTtlMs, attachTab, guideMode, recordVideo, humanize, downloadDir }) {
  const humanizeActive = Boolean(
    humanize === true
    || (typeof humanize === 'string' && humanize !== 'off' && humanize !== 'false')
    || (humanize && typeof humanize === 'object' && humanize.enabled !== false && humanize.preset !== 'off'),
  );
  const attachTabActive = Boolean(attachTab !== undefined && attachTab !== null && attachTab !== false);
  return [
    foreground && 'foreground',
    keepOpen && 'keepOpen',
    sessionId?.trim() && 'sessionId',
    keepSession && 'keepSession',
    sessionTtlMs !== undefined && 'sessionTtlMs',
    attachTabActive && 'attachTab',
    guideMode && guideMode !== 'off' && 'guideMode',
    recordVideo && recordVideo.enabled !== false && 'recordVideo',
    humanizeActive && 'humanize',
    downloadDir?.trim() && 'downloadDir',
  ].filter(Boolean);
}

/**
 * 解析本次 browser_task 实际生效的并发配置：
 * - 调用方显式传 parallel 时尊重显式配置（instances: 1 且无 readOnlyGoal 时走单实例）；
 * - 未显式传 parallel 且为无副作用只读任务（mode === 'readonly' 且无写操作/录制/前台/保留标签页/人机导览）时：
 *   - 走独立无头 Chrome（paired !== true）默认开启 3 并发独立执行并合并（可通过 defaultReadOnlyParallel 调整）；
 *   - 走配对 Chrome（paired === true）默认不把单任务裂变 3 副本（避免多副本挤占同一 chrome.debugger 通道，
 *     把并发槽留给外部并发的多个独立任务；可通过 defaultPairedReadOnlyParallel 显式开启）。
 */
export function resolveEffectiveParallel(args, explicitParallel, config = {}, runtime = {}) {
  if (explicitParallel) {
    if (explicitParallel.instances === 1 && !explicitParallel.readOnlyGoal) return null;
    return explicitParallel;
  }
  if (args.mode !== 'readonly' || args.operation || readReplicaConflicts(args).length) return null;

  if (runtime?.paired === true) {
    const pairedConfigured = config?.defaultPairedReadOnlyParallel;
    if (!Number.isInteger(pairedConfigured) || pairedConfigured <= 1) return null;
    return { instances: Math.max(1, Math.min(3, pairedConfigured)), strategy: 'merge', autoDefault: true };
  }

  const configured = config?.defaultReadOnlyParallel;
  if (configured === false || configured === 0 || configured === 1) return null;
  const instances = Number.isInteger(configured)
    ? Math.max(1, Math.min(3, configured))
    : 3;
  if (instances <= 1) return null;
  return { instances, strategy: 'merge', autoDefault: true };
}

const INITIAL_HEDGE_DELAY_MS = 3_500;
const EVIDENCE_HEDGE_DELAY_MS = 6_500;

export async function runReadReplicas({ instances, strategy, signal, run }) {
  const hedged = strategy === 'auto';
  const mergeMode = strategy === 'merge';
  const quorum = (strategy === 'verify' || mergeMode) ? Math.floor(instances / 2) + 1 : 1;
  const jobs = Array.from({ length: instances }, (_, index) => ({
    id: index + 1, controller: new AbortController(), status: 'pending',
  }));
  const votes = new Map();
  const started = performance.now();
  let finished = 0;
  let decided = false;
  let timer;

  return new Promise(resolve => {
    const settle = (winner, supporting = [], synthesis = undefined, overrideSources = undefined) => {
      decided = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      for (const job of jobs) {
        if (job.status === 'pending') job.status = 'skipped';
        else if (job.status === 'running') {
          job.status = 'cancelled';
          job.controller.abort(new Error('Read replica is no longer needed.'));
        }
      }
      resolve({
        winner,
        reports: jobs.map(({ id, status, result, elapsedMs, startedAfterMs, trigger }) => ({
          id, status, ...(startedAfterMs !== undefined && { startedAfterMs, trigger }),
          ...(elapsedMs !== undefined && { elapsedMs }),
          ...(result?.structuredContent?.traceId && { traceId: result.structuredContent.traceId }),
          ...(result?.structuredContent?.modelRequests !== undefined && {
            modelRequests: result.structuredContent.modelRequests,
          }),
          ...(status === 'failed' && { error: String(result?.structuredContent?.answer ?? result?.content?.[0]?.text ?? 'Incomplete').slice(0, 500) }),
          ...(!winner && status === 'succeeded' && {
            answer: result.structuredContent.answer, sources: result.structuredContent.sources,
          }),
        })),
        matchingReplicas: supporting.map(job => job.id),
        sources: overrideSources ?? [...new Set(supporting.flatMap(job => job.result.structuredContent.sources ?? []))],
        ...(synthesis ? { synthesis } : {}),
        elapsedMs: Math.round(performance.now() - started),
      });
    };
    const onAbort = () => {
      if (mergeMode) {
        const synthesized = synthesizeReadReplicaResults(jobs);
        if (synthesized) {
          settle(synthesized.winner, synthesized.supporting, synthesized.synthesis, synthesized.sources);
          return;
        }
      }
      settle(undefined);
    };

    function armHedge(delayMs) {
      clearTimeout(timer);
      if (!hedged || decided || !jobs.some(job => job.status === 'pending')) return;
      timer = setTimeout(() => startNext('stall'), delayMs);
    }

    function startNext(trigger) {
      if (decided) return;
      const job = jobs.find(job => job.status === 'pending');
      if (job) startJob(job, trigger);
      armHedge(INITIAL_HEDGE_DELAY_MS);
    }

    function startJob(job, trigger) {
      job.status = 'running';
      job.trigger = trigger;
      const t0 = performance.now();
      job.startedAfterMs = Math.round(t0 - started);
      const childSignal = AbortSignal.any([signal, job.controller.signal]);
      const progress = event => {
        if (job.status !== 'running') return;
        if (hedged && event === 'transient-http' && job.id === 1 && jobs[1]?.status === 'pending') {
          startNext('transient-http');
        } else {
          armHedge(EVIDENCE_HEDGE_DELAY_MS);
        }
      };
      Promise.resolve().then(() => run(childSignal, progress, { replicaId: job.id, totalReplicas: instances })).catch(error => ({
        isError: true, content: [{ type: 'text', text: String(error.message || error) }],
      })).then(result => {
        if (decided) return;
        job.result = result;
        job.elapsedMs = Math.round(performance.now() - t0);
        finished++;
        if (!result.isError && result.structuredContent?.completed === true) {
          job.status = 'succeeded';
          const key = JSON.stringify(canonicalAnswer(result.structuredContent.answer));
          const group = votes.get(key) ?? [];
          votes.set(key, group);
          group.push(job);
          if (group.length >= quorum) {
            if (mergeMode) {
              const sources = collectSources(group);
              settle(
                buildMergedResult(group[0], group[0].result.structuredContent.answer, { sources }),
                group,
                {
                  mode: 'consensus',
                  selectedReplicas: [group[0].id],
                  contributingReplicas: group.map(j => j.id),
                  partialMerged: false,
                },
                sources,
              );
            } else {
              settle(group[0].result, group);
            }
            return;
          }
        } else {
          job.status = 'failed';
          if (hedged && !jobs.some(replica => replica.status === 'running')) startNext('failure');
        }
        if (finished === instances) {
          if (mergeMode) {
            const synthesized = synthesizeReadReplicaResults(jobs);
            if (synthesized) {
              settle(synthesized.winner, synthesized.supporting, synthesized.synthesis, synthesized.sources);
              return;
            }
          }
          settle(undefined);
        }
      });
    }
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    if (hedged) startNext('initial');
    else for (const job of jobs) startJob(job, 'eager');
  });
}
