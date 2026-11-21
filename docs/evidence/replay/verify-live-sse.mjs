import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

const [id, expectedVersion, cursorText, edition, expectedHead, out] = process.argv.slice(2);
assert.match(id ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'taskId must be a UUID');
assert.match(expectedHead ?? '', /^[0-9a-f]{40}$/, 'release must be a full Git SHA');
assert.ok(out, 'receipt path is required');
const cursor = Number(cursorText);
const version = Number(expectedVersion);
const base = 'http://127.0.0.1:8786/api/v1';
const task = '/tasks/' + id;
const connect = async (route, options={}) => fetch(base + route, {
  ...options, signal: options.signal ?? AbortSignal.timeout(6000),
});
const get = async route => {
  const response = await connect(route);
  assert.equal(response.status,200,route);
  return response.json();
};
const statusOnly = async (route) => {
  const response=await connect(route);
  await response.arrayBuffer();
  return response.status;
};
const startedAt = new Date().toISOString();
const releaseBefore = await get('/version');
assert.equal(releaseBefore.release,expectedHead);
const snapshot = await get(task);
assert.equal(snapshot.task.version,version);
assert.equal(snapshot.cursor,cursor);
assert.ok(snapshot.events.some(event => event.seq===cursor && event.version===version && event.kind==='task.review'));
assert.ok(snapshot.events.some(event => event.seq===cursor-1));
const heartbeatExpected = edition==='candidate';
assert.ok(heartbeatExpected || edition==='baseline');

async function capture({after, last, stopAt, intervals=0, deadline=8000}) {
  const timeout = AbortSignal.timeout(deadline);
  const close = new AbortController();
  const signal = AbortSignal.any([timeout,close.signal]);
  const records=[];
  const heartbeats=[];
  const start=performance.now();
  let joined=false, retry=false, disconnected=false, timedOut=false;
  let stream;
  try {
    const headers=last===undefined?{}:{'Last-Event-ID':String(last)};
    const response=await connect(task+'/events?after='+after,{headers,signal});
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^text\/event-stream/);
    assert.match(response.headers.get('cache-control'),/no-transform/);
    assert.equal(response.headers.get('x-accel-buffering'),'no');
    stream=response.body.getReader();
    const decoder=new TextDecoder();
    let buffer='';
    read: for (;;) {
      const next=await stream.read();
      if(next.done)break;
      buffer+=decoder.decode(next.value,{stream:true});
      let end;
      while((end=buffer.indexOf('\n\n'))>=0){
        const frame=buffer.slice(0,end);
        buffer=buffer.slice(end+2);
        const lines=frame.split('\n');
        if(lines.includes(': connected'))joined=true;
        if(lines.includes('retry: 1000'))retry=true;
        if(lines.includes(': heartbeat')){
          assert.deepEqual(lines,[': heartbeat'],'心跳必须是纯 SSE 注释');
          heartbeats.push(Math.round(performance.now()-start));
          if(intervals && heartbeats.length===intervals)break read;
        }
        const seq=lines.find(line=>line.startsWith('id: '));
        if(seq){
          const data=lines.find(line=>line.startsWith('data: '));
          assert.ok(data);
          const event=JSON.parse(data.slice(6));
          const seen=Number(seq.slice(4));
          assert.equal(event.seq,seen);
          records.push({id:seen,kind:event.kind,version:event.version});
          if(seen===stopAt){
            close.abort();
            disconnected=true;
            break read;
          }
        }
      }
    }
  } catch(error){
    if(!timeout.aborted)throw error;
    timedOut=true;
  } finally {
    await stream?.cancel().catch(()=>{});
  }
  assert.ok(joined);
  assert.ok(retry);
  return { after,last: last??null, records,heartbeats,disconnected,timedOut };
}
function verifyHeartbeat(ms) {
  assert.ok(ms >= 4400 && ms < 7500,'expected heartbeat around 5 seconds, got '+ms);
}
const initial = await capture({after:cursor-2,stopAt:cursor-1});
assert.ok(initial.disconnected);
assert.deepEqual(initial.records.map(r=>r.id),[cursor-1]);
const resumeFrom=initial.records.at(-1).id;
const [reconnect,idle,missing,future,invalid]=await Promise.all([
  capture({after:0,last:resumeFrom,intervals:heartbeatExpected?1:0,deadline:heartbeatExpected?8500:6800}),
  capture({after:0,last:cursor,intervals:heartbeatExpected?2:0,deadline:heartbeatExpected?13500:6800}),
  statusOnly('/tasks/00000000-0000-4000-8000-000000000000/events?after=0'),
  statusOnly(task+'/events?after='+(cursor+1)),
  statusOnly(task+'/events?after=invalid'),
]);
assert.deepEqual(reconnect.records,[{id:cursor,kind:'task.review',version}]);
assert.deepEqual(idle.records,[]);
if(heartbeatExpected){
  assert.equal(reconnect.heartbeats.length,1);
  assert.equal(idle.heartbeats.length,2);
  verifyHeartbeat(reconnect.heartbeats[0]);
  verifyHeartbeat(idle.heartbeats[0]);
  verifyHeartbeat(idle.heartbeats[1]-idle.heartbeats[0]);
  assert.ok(!reconnect.timedOut&&!idle.timedOut);
}else{
  assert.deepEqual(reconnect.heartbeats,[]);
  assert.deepEqual(idle.heartbeats,[]);
  assert.ok(reconnect.timedOut&&idle.timedOut);
}
assert.equal(missing,404);
assert.equal(future,400);
assert.equal(invalid,400);
const after=await get(task);
assert.equal(after.cursor,cursor);
assert.equal(after.task.status,snapshot.task.status);
assert.deepEqual(after.events.map(({seq,version,kind})=>[seq,version,kind]),snapshot.events.map(({seq,version,kind})=>[seq,version,kind]));
assert.equal((await get('/version')).release,expectedHead);

const receipt={edition,release:expectedHead,environment:'production',sourceTrace:{taskId:id,version,cursor,
  taskStatus:snapshot.task.status,events:snapshot.events.map(({seq,version,kind})=>({seq,version,kind}))},
  initial,reconnect,idle,errors:{missing,futureCursor:future,invalidCursor:invalid},
  sameTraceAfterward:true,heartbeatExpected,passed:true,startedAt,finishedAt:new Date().toISOString()};
await writeFile(out,JSON.stringify(receipt,null,2)+'\n');
console.log(JSON.stringify({edition,initial:initial.records,disconnected:initial.disconnected,replayed:reconnect.records,heartbeat:idle.heartbeats,idleEvents:idle.records.length,errors:receipt.errors,passed:true}));
