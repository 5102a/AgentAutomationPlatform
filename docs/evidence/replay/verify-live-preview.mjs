import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
const [edition, release, taskId, rev, seq, expectedSha, output] = process.argv.slice(2);
assert.match(taskId ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'taskId must be a UUID');
assert.match(release ?? '', /^[0-9a-f]{40}$/, 'release must be a full Git SHA');
assert.match(expectedSha ?? '', /^[0-9a-f]{64}$/, 'artifact SHA-256 is required');
assert.ok(output, 'receipt path is required');
const base = 'http://127.0.0.1:8786';
const taskPath = '/api/v1/tasks/' + encodeURIComponent(taskId);
const version = Number(rev);
const cursor = Number(seq);
const previewPath = taskPath + '/preview/' + version;
const expectNoStore = edition === 'candidate';
assert.ok(expectNoStore || edition === 'baseline');
const request = (path, options={}) => fetch(base + path, { ...options, signal:AbortSignal.timeout(20000), redirect:'error' });
const json = async (path) => {
  const response = await request(path);
  assert.equal(response.status,200,path);
  return response.json();
};
const startedAt = new Date().toISOString();
assert.deepEqual(await json('/api/v1/health'),{ok:true,release});
const snapshot = await json(taskPath);
assert.equal(snapshot.task.version,version);
assert.equal(snapshot.cursor,cursor);
assert.equal(snapshot.delivery.previewUrl,previewPath);
assert.equal(snapshot.delivery.sha256,expectedSha);
const review = snapshot.events.find(event=>event.seq===cursor);
assert.equal(review.kind,'task.review');
assert.equal(review.version,version);
assert.equal(review.data.sha256,expectedSha);
const headerMeta = (response) => Object.fromEntries(['cache-control','content-type','content-range','content-length','accept-ranges'].map(k=>[k,response.headers.get(k)]));
function checkCache(response) {
  const cache = response.headers.get('cache-control');
  if(expectNoStore) assert.equal(cache,'no-store');
  else assert.match(cache??'',/\bpublic\b/);
}
const head = await request(previewPath,{method:'HEAD'});
assert.equal(head.status,200);
checkCache(head);
assert.equal(head.headers.get('content-type'),'video/mp4');
assert.equal(head.headers.get('accept-ranges'),'bytes');
const size = Number(head.headers.get('content-length'));
assert.ok(Number.isSafeInteger(size)&&size>512);
assert.equal((await head.arrayBuffer()).byteLength,0);

const midpoint=Math.floor(size/2);
const samples=[
  {start:0,end:63,request:'bytes=0-63'},
  {start:64,end:127,request:'bytes=64-127'},
  {start:midpoint,end:midpoint+63,request:'bytes='+midpoint+'-'+(midpoint+63)},
  {start:size-64,end:size-1,request:'bytes=-64'},
].map(window=>({...window,bytes:Buffer.alloc(64)}));
const full = await request(previewPath);
assert.equal(full.status,200);
checkCache(full);
assert.equal(full.headers.get('content-type'),'video/mp4');
assert.equal(Number(full.headers.get('content-length')),size);
const hash=createHash('sha256');
let offset=0;
for await (const value of full.body){
  const chunk=Buffer.from(value);
  hash.update(chunk);
  for(const window of samples){
    const start=Math.max(offset,window.start);
    const end=Math.min(offset+chunk.length,window.end+1);
    if(end>start) chunk.copy(window.bytes,start-window.start,start-offset,end-offset);
  }
  offset+=chunk.length;
}
const actualSha=hash.digest('hex');
assert.equal(offset,size);
assert.equal(actualSha,expectedSha);

const segments=await Promise.all(samples.map(async sample=>{
  const response=await request(previewPath,{headers:{range:sample.request}});
  assert.equal(response.status,206);
  checkCache(response);
  assert.equal(response.headers.get('content-type'),'video/mp4');
  assert.equal(response.headers.get('accept-ranges'),'bytes');
  assert.equal(Number(response.headers.get('content-length')),64);
  assert.equal(response.headers.get('content-range'),`bytes ${sample.start}-${sample.end}/${size}`);
  const bytes=Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes,sample.bytes);
  return {request:sample.request,status:response.status,headers:headerMeta(response),bytes:bytes.length,
    sha256:createHash('sha256').update(bytes).digest('hex')};
}));
const status=async(path,options={})=>{
  const response=await request(path,options);
  await response.arrayBuffer();
  return response.status;
};
const [missingHead,missingRange,invalidVersion,outOfBounds]=await Promise.all([
  status(taskPath+'/preview/'+(version+1),{method:'HEAD'}),
  status(taskPath+'/preview/'+(version+1),{headers:{range:'bytes=0-63'}}),
  status(taskPath+'/preview/v'+version),
  status(previewPath,{headers:{range:'bytes='+size+'-'}}),
]);
assert.deepEqual([missingHead,missingRange,invalidVersion,outOfBounds],[404,404,400,416]);
const after=await json(taskPath);
assert.equal(after.task.version,version);
assert.equal(after.cursor,cursor);
assert.equal(after.delivery.sha256,expectedSha);
assert.equal(after.task.status,snapshot.task.status);
assert.equal((await json('/api/v1/version')).release,release);
const receipt={edition,environment:'production',release,trace:{taskId,version,cursor,kind:review.kind},
  HEAD:{status:head.status,headers:headerMeta(head)},full:{status:full.status,headers:headerMeta(full),size,sha256:actualSha},
  ranges:segments,errors:{missingHead,missingRange,invalidVersion,outOfBounds},artifactUnchanged:true,
  productionReadsOnly:true,passed:true,startedAt,finishedAt:new Date().toISOString()};
await writeFile(output,JSON.stringify(receipt,null,2)+'\n');
console.log(JSON.stringify({edition,release,cache:receipt.HEAD.headers['cache-control'],ranges:segments.map(v=>[v.status,v.headers['cache-control'],v.bytes]),size,sha256:actualSha,errors:receipt.errors,passed:true}));
