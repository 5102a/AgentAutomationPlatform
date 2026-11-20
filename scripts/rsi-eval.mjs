import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [candidate, stage, id, cursorText] = process.argv.slice(2);
const cursor = Number(cursorText);
const { PgTasks, TaskMissing } = await import(pathToFileURL(join(candidate,'src/postgres/tasks.ts')));
const { createApi } = await import(pathToFileURL(join(candidate,'src/server/http.ts')));
assert.ok(cursor > 0);
const queries = [];
const pg = new PgTasks({
  query: async (query, params) => {
    queries.push(query);
    assert.equal(query, 'SELECT event_seq FROM tasks WHERE id=$1');
    assert.deepEqual(params, [id]);
    return { rows: [{event_seq:cursor}] };
  },
});
assert.equal(await pg.eventCursor(id),cursor);
assert.equal(queries.length,1);
await assert.rejects(new PgTasks({query: async () => ({rows:[]})}).eventCursor(id), TaskMissing);

const socket = createServer().listen(0, '127.0.0.1');
await once(socket,'listening');
const {port} = socket.address();
await new Promise(done => socket.close(done));
const visits = [];
const total = stage === '02-drain-backlog' ? 103 : 3;
const store = {
  eventCursor: async taskId => {
    if (taskId !== id) throw new TaskMissing('任务不存在。');
    return cursor + total;
  },
  eventsAfter: async (taskId, after) => {
    assert.equal(taskId,id);
    visits.push({after, at:performance.now()});
    return Array.from({length:Math.max(0, Math.min(100, cursor+total-after))}, (_, i) => ({seq:after+i+1}));
  }
};
const app = await createApi(store,{}, {port, artifactDir:candidate, uiDir:resolve('dist/uig')});
const stop = new AbortController();
try {
  await app.listen({host:'127.0.0.1',port});
  const url = `http://127.0.0.1:${port}/api/v1/tasks`;
  const get = (taskId, after, headers) => fetch(`${url}/${taskId}/events?after=${after}`, { headers, signal:AbortSignal.any([stop.signal,AbortSignal.timeout(6000)]) });
  assert.equal((await get('00000000-0000-4000-8000-000000000000',0)).status,404);
  assert.equal((await get(id,cursor+total+1)).status,400);
  // Last-Event-ID overrides the query cursor during reconnection.
  const replay = await get(id,0,{'last-event-id':String(cursor)});
  assert.equal(replay.status,200);
  let data = '';
  for await (const chunk of replay.body) {
    data += Buffer.from(chunk).toString('utf8');
    if (data.includes(`id: ${cursor+total}\n`)) break;
  }
  assert.deepEqual([...data.matchAll(/^id: (\d+)$/gm)].map(m => +m[1]), Array.from({length:total},(_,i)=>cursor+i+1));
  assert.equal(visits[0].after,cursor);
  if (total > 100) {
    assert.equal(visits[1].after,cursor+100);
    assert.ok(visits[1].at-visits[0].at < 400,'完整积压页不应等待空闲轮询间隔');
  }
  console.log('RSI_RESULT '+JSON.stringify({cursorQueries:queries.length,replayed:total,missingStatus:404,invalidCursorStatus:400,traceCursor:cursor}));
} finally {
  stop.abort();
  await app.close();
}
