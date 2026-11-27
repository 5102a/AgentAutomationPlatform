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

const INITIAL_HEDGE_DELAY_MS = 3_500;
const EVIDENCE_HEDGE_DELAY_MS = 6_500;

export async function runReadReplicas({ instances, strategy, signal, run }) {
  const hedged = strategy === 'auto';
  const quorum = strategy === 'verify' ? Math.floor(instances / 2) + 1 : 1;
  const jobs = Array.from({ length: instances }, (_, index) => ({
    id: index + 1, controller: new AbortController(), status: 'pending',
  }));
  const votes = new Map();
  const started = performance.now();
  let finished = 0;
  let decided = false;
  let timer;

  return new Promise(resolve => {
    const settle = (winner, supporting = []) => {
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
        sources: [...new Set(supporting.flatMap(job => job.result.structuredContent.sources ?? []))],
        elapsedMs: Math.round(performance.now() - started),
      });
    };
    const onAbort = () => settle(undefined);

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
      Promise.resolve().then(() => run(childSignal, progress)).catch(error => ({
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
            settle(group[0].result, group);
            return;
          }
        } else {
          job.status = 'failed';
          if (hedged && !jobs.some(replica => replica.status === 'running')) startNext('failure');
        }
        if (finished === instances) settle(undefined);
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
