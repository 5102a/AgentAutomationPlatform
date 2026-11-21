import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { appendFile, copyFile, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Independent, supervisor-owned evaluation. argv is fixed by the Runner; the
// Runner has already verified the exact expected bytes and change scope in a
// clean independent checkout whose parent is the known stage baseline. This
// script only reports real check results. Binding fields (recipe, work order,
// baseline, candidate SHA, stage, attempt) are added by the trusted evaluator
// wrapper from its persisted input, never from candidate output. A candidate
// readable nonce is therefore not treated as a security boundary.
const [candidate, stage, id, cursorText, versionText, previewText] = process.argv.slice(2);
const cursor = Number(cursorText);
assert.ok(Number.isInteger(cursor) && cursor >= 0, 'trace cursor must be a non-negative integer');
assert.ok(id, 'trace task id is required');
const marker = 'RSI_RESULT ';
const emit = checks => console.log(marker + JSON.stringify({ checks }));

if (stage === '07-aap-phase-05') {
  // Registered recipe for phase 5. The candidate is never imported or executed
  // here: the proof is read statically from the frozen source files.
  const review = await readFile(join(candidate, 'src/rsi/review.ts'), 'utf8');
  const store = await readFile(join(candidate, 'src/rsi/store.ts'), 'utf8');
  const runner = await readFile(join(candidate, 'src/rsi/runner.ts'), 'utf8');
  const traceRetained = review.includes('workOrderKey') &&
    review.includes('traceReference') && store.includes('dedupe_key');
  const pathBound = review.includes('verifyReview') &&
    review.includes('baseSha') && review.includes('candidateSha') &&
    store.includes('review_id') && store.includes('rsi_reviews');
  const receiptBound = store.includes('promoteRsi') && review.includes('finishReview') &&
    runner.includes('claimReview') && store.includes("state='review'");
  emit({ traceRetained, pathBound, receiptBound });
} else if (stage === '12-preview-cache') {
  const recorded = JSON.parse(previewText);
  assert.match(recorded.artifactId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  assert.match(recorded.sha256, /^[0-9a-f]{64}$/);
  assert.match(recorded.cacheControl, /\bpublic\b/i);
  const artifactRoot = process.env.AAP_RSI_REPLAY_ARTIFACTS;
  assert.ok(artifactRoot && isAbsolute(artifactRoot));
  const { createApi } = await import(pathToFileURL(join(candidate, 'src/server/http.ts')));
  const version = Number(versionText);
  const json = recorded.workflow === 'local.jsonl-summary.v1';
  const filename = recorded.artifactId + (json ? '.json' : '.mp4');
  const temporary = await mkdtemp(join(tmpdir(), 'aap-preview-review-'));
  let app;
  try {
    // Replay uses a disposable copy of the exact artifact bound to the real Trace.
    const copy = join(temporary, filename);
    await copyFile(join(artifactRoot, filename), copy);
    const { size } = await stat(copy);
    assert.ok(size > 0);
    const length = Math.min(size, 16);
    const file = await open(copy, 'r');
    const expected = Buffer.alloc(length);
    try {
      assert.equal((await file.read(expected, 0, length, 0)).bytesRead, length);
    } finally {
      await file.close();
    }
    const store = { artifact: async (task, rev) =>
      task === id && rev === version ? recorded : null };
    const port = 8786;
    app = await createApi(store, null, { port, artifactDir: temporary, uiDir: resolve('dist/uig') });
    const prefix = `/api/v1/tasks/${id}/preview/`;
    const host = '127.0.0.1:' + port;
    const header = await app.inject({ method: 'HEAD', url: prefix + version, headers: { host } });
    const range = await app.inject({
      method: 'GET', url: prefix + version, headers: { host, range: `bytes=0-${length - 1}` },
    });
    const missing = await app.inject({ method: 'HEAD', url: prefix + (version + 1), headers: { host } });
    await appendFile(copy, Buffer.from([0]));
    const tampered = await app.inject({ method: 'HEAD', url: prefix + version, headers: { host } });
    const noStore = response => String(response.headers['cache-control']).split(',').map(v => v.trim().toLowerCase()).includes('no-store');
    const type = response => String(response.headers['content-type']).split(';')[0] ===
      (json ? 'application/json' : 'video/mp4');
    emit({
      headNoStore: noStore(header),
      rangeNoStore: noStore(range),
      headContract: header.statusCode === 200 && type(header) && Number(header.headers['content-length']) === size &&
        header.rawPayload.length === 0 && header.headers['accept-ranges'] === 'bytes',
      rangeContract: range.statusCode === 206 && type(range) && range.rawPayload.equals(expected) &&
        range.headers['content-range'] === `bytes 0-${length - 1}/${size}`,
      missingVersion: missing.statusCode === 404,
      integrityGuard: tampered.statusCode === 409,
    });
  } finally {
    await app?.close();
    await rm(temporary, { recursive: true, force: true });
  }
} else {
  // The two existing SSE recipes stay exactly as before. Real checks are emitted;
  // the wrapping evaluator binds them to the persisted run row.
  const { PgTasks, TaskMissing } = await import(pathToFileURL(join(candidate, 'src/postgres/tasks.ts')));
  const { createApi } = await import(pathToFileURL(join(candidate, 'src/server/http.ts')));
  assert.ok(cursor > 0);
  const queries = [];
  const pg = new PgTasks({
    query: async (query, params) => {
      queries.push(query);
      assert.equal(query, 'SELECT event_seq FROM tasks WHERE id=$1');
      assert.deepEqual(params, [id]);
      return { rows: [{ event_seq: cursor }] };
    },
  });
  assert.equal(await pg.eventCursor(id), cursor);
  assert.equal(queries.length, 1);
  await assert.rejects(new PgTasks({ query: async () => ({ rows: [] }) }).eventCursor(id), TaskMissing);

  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(done => socket.close(done));
  const visits = [];
  const heartbeat = stage === '11-sse-heartbeat';
  const total = heartbeat ? 0 : stage === '02-drain-backlog' ? 103 : 3;
  const store = {
    eventCursor: async taskId => {
      if (taskId !== id) throw new TaskMissing('任务不存在。');
      return cursor + total;
    },
    eventsAfter: async (taskId, after) => {
      assert.equal(taskId, id);
      visits.push({ after, at: performance.now() });
      if (heartbeat) return after < cursor ? [{ seq: cursor, version: Number(versionText), kind: 'task.review' }] : [];
      return Array.from({ length: Math.max(0, Math.min(100, cursor + total - after)) }, (_, i) => ({ seq: after + i + 1 }));
    },
  };
  const app = await createApi(store, {}, { port, artifactDir: candidate, uiDir: resolve('dist/uig') });
  const stop = new AbortController();
  try {
    await app.listen({ host: '127.0.0.1', port });
    const url = `http://127.0.0.1:${port}/api/v1/tasks`;
    const get = (taskId, after, headers) => fetch(`${url}/${taskId}/events?after=${after}`, { headers, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(heartbeat ? 7500 : 6000)]) });
    assert.equal((await get('00000000-0000-4000-8000-000000000000', 0)).status, 404);
    assert.equal((await get(id, cursor + total + 1)).status, 400);
    if (heartbeat) {
      const capture = async (after) => {
        const start = performance.now();
        const response = await get(id, 0, { 'last-event-id': String(after) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/event-stream/);
        let data = '';
        let idleHeartbeat = false;
        try {
          for await (const chunk of response.body) {
            data += Buffer.from(chunk).toString('utf8');
            if (!data.includes(': heartbeat\n\n')) continue;
            const elapsed = performance.now() - start;
            idleHeartbeat = elapsed >= 4500 && elapsed < 7500;
            break;
          }
        } catch (error) {
          if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error;
        }
        return { data, idleHeartbeat, ids: [...data.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])) };
      };
      const [replayed, idle] = await Promise.all([capture(cursor - 1), capture(cursor)]);
      emit({
        replayed: replayed.ids.length === 1 && replayed.ids[0] === cursor && replayed.data.includes('"kind":"task.review"'),
        idleHeartbeat: idle.idleHeartbeat && replayed.idleHeartbeat,
        heartbeatIsComment: idle.ids.length === 0 && idle.data.includes('\n: heartbeat\n\n'),
        missingStatus: true,
        invalidCursorStatus: true,
      });
    } else {
      // Last-Event-ID overrides the query cursor during reconnection.
      const replay = await get(id, 0, { 'last-event-id': String(cursor) });
      assert.equal(replay.status, 200);
      let data = '';
      for await (const chunk of replay.body) {
        data += Buffer.from(chunk).toString('utf8');
        if (data.includes(`id: ${cursor + total}\n`)) break;
      }
      assert.deepEqual([...data.matchAll(/^id: (\d+)$/gm)].map(m => +m[1]), Array.from({ length: total }, (_, i) => cursor + i + 1));
      assert.equal(visits[0].after, cursor);
      if (total > 100) {
        assert.equal(visits[1].after, cursor + 100);
        assert.ok(visits[1].at - visits[0].at < 400, '完整积压页不应等待空闲轮询间隔');
      }
      emit({
        cursorQueries: queries.length === 1,
        replayed: total === cursor + total - cursor,
        missingStatus: true,
        invalidCursorStatus: true,
        traceCursor: true,
      });
    }
  } finally {
    stop.abort();
    await app.close();
  }
}
