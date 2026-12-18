import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveSubprocessCommand, buildBaseEnv, resolveDefaultChrome, resolveDefaultPythonw } from '../platform.mjs';

const mcp = fileURLToPath(new URL('../../', import.meta.url));
const android = {width:390, height:844, deviceScaleFactor:3, mobile:true, mobilePlatform:'android'};
const ios = {width:375, height:812, deviceScaleFactor:2, mobile:true, mobilePlatform:'ios'};

function fixture(broken, noMeta, longList) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
  ${noMeta ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1">'}
  <title>Ride check</title><style>
  *{box-sizing:border-box}body{margin:0;color:#153539;background:#f4f5ef;font:16px system-ui}
  main{max-width:760px;margin:auto;padding:20px}header{display:flex;align-items:center;justify-content:space-between;font-weight:650}
  small{font-size:12px;font-weight:650;letter-spacing:1px}h1{font-size:32px;margin:22px 0 16px}
  #card{touch-action:none;height:170px;border-radius:20px;padding:24px;color:white;background:linear-gradient(110deg,#07544b,#0a645c);position:relative;overflow:hidden}
  #card:after{content:'';position:absolute;right:-30px;bottom:-100px;border:28px solid #a6de85;border-radius:50%;width:175px;height:175px}
  #route{display:block;font-size:32px;margin:14px 0}button{font:inherit;border:0;border-radius:12px;font-weight:650}
  #confirm{background:#14453e;color:white;width:100%;padding:16px;margin-top:14px}#more{background:#dfeadf;color:#14453e;width:44px;height:44px;padding:0}
  #summary{padding:16px 0;display:flex;justify-content:space-between;border-bottom:1px solid #c9d4ce}
  #mode:after{content:'Desktop'}#status{font-weight:650} @media(pointer:coarse){#mode:after{content:'Touch'}}
  ${broken?'@media(max-width:500px){#more{width:18px;height:18px}#card{width:444px}}':''}
  </style><main><header>Northline <small id="mode"></small><button id="more" aria-label="More">⋯</button></header>
  <h1>Your journey</h1><div id="card"><small>WEEKEND PASS</small><b id="route">Riverside</b>09:40 · 2 stops</div>
  <div id="summary">Day pass <b>1 adult</b></div><button id="confirm">Confirm ride</button><p id="status" role="status">Waiting</p>
  ${longList?'<div style="height:1800px">More departures</div><output id="scrolled" style="position:fixed;bottom:8px;left:10px">Start</output>':''}</main>
  <script>
  const card=document.querySelector('#card'), route=document.querySelector('#route');
  if(document.querySelector('#scrolled'))addEventListener('scroll',()=>{
    if(scrollY>100)document.querySelector('#scrolled').textContent='Scrolled';
  });
  if(document.querySelector('#scrolled')) addEventListener('pointerdown',e=>{
    if(e.isTrusted) fetch('/point',{method:'POST',body:JSON.stringify({x:e.clientX,y:e.clientY,type:e.pointerType,scale:visualViewport.scale,width:innerWidth,height:innerHeight,visible:document.visibilityState})});
  },true);
  let seq=0;
  for (const type of ['touchstart','touchend','touchcancel','click']) addEventListener(type,e=>{
    if(!e.isTrusted)return;
    const p=e.changedTouches?.[0]||e;
    fetch('/gesture',{method:'POST',body:JSON.stringify({type,seq:++seq,x:p.clientX,y:p.clientY,target:e.target.id,at:e.timeStamp,pointer:e.pointerType})});
  },{capture:true,passive:true});
  let x;
  card.addEventListener('touchstart',e=>{if(e.isTrusted)x=e.touches[0].clientX});
  card.addEventListener('touchend',e=>{if(e.isTrusted&&x-e.changedTouches[0].clientX>90)route.textContent='Lakeside'});
  document.querySelector('#confirm').addEventListener('click',async e=>{
    if(!e.isTrusted||e.pointerType!=='touch'){document.querySelector('#status').textContent='Touch required';return}
    await fetch('/confirm',{method:'POST',body:route.textContent});
    document.querySelector('#status').textContent='Booked '+route.textContent;
  });
  </script></html>`;
}


export async function runMobileScenario({client,provider,output,scenario,hub=false,timeoutMs=115000,goal}) {
  const evidence={output,scenario,steps:[],gestures:[]};
  let modelRequests=0, usage, answer;
  await mkdir(output,{recursive:true});
  let broken=false;
  const receipts=[],requests=[];
  const activeCase=scenario;
  const site=createServer(async(req,res)=>{
    if(req.url==='/gesture' && req.method==='POST'){
      const entry=JSON.parse(await new Response(req).text());
      evidence.gestures.push(entry);
      await writeFile(path.join(output,activeCase+'-gesture-'+entry.seq+'.json'),JSON.stringify(entry));
      res.writeHead(204).end();return;
    }
    if(req.url==='/point' && req.method==='POST'){
      await writeFile(path.join(output,'scroll-pointer.json'),await new Response(req).text());
      res.writeHead(204).end();return;
    }
    if(req.url==='/confirm' && req.method==='POST'){
      receipts.push({route:await new Response(req).text(),mobile:req.headers['sec-ch-ua-mobile'],ua:req.headers['user-agent']});
      res.writeHead(204).end();return;
    }
    if(req.url==='/ride') requests.push({ua:req.headers['user-agent'],mobile:req.headers['sec-ch-ua-mobile']});
    res.writeHead(200,{'Content-Type':'text/html;charset=UTF-8','Cache-Control':'no-store'});
    res.end(fixture(broken,req.url==='/missing',req.url==='/scroll'));
  });
  // Some Windows hosts allocate low ephemeral ports rejected by Chromium.
  for(let i=0;i<10;i++){
    site.listen(20000+Math.floor(Math.random()*20000),'127.0.0.1');
    try{await once(site,'listening');break}
    catch(err){if(err.code!=='EADDRINUSE'||i===9)throw err}
  }
  const startUrl='http://127.0.0.1:'+site.address().port+'/ride';

  Object.assign(evidence,{startUrl,requests,receipts});
  const scenarios={};
  const audit={op:'audit'};
  async function call(name,advanced,settings={},goal='Check the layout on this local test page.'){
    const {isolated=false,...opts}=settings;
    const args={goal,...(opts.sessionId?{}:{startUrl}),...(isolated?{}:{provider}),...opts,
      advanced:{returnImages:false,...(isolated?{session:'isolated'}:{humanize:'natural',...(!opts.sessionId?{session:'existing'}:{})}),...advanced}};
    if(advanced.review) args.advanced.screenshotDir=output;
    const {advanced:options,...top}=args;
    const tool=!hub&&options.steps?'browser_batch':'browser_task';
    const direct={...top,...options};
    if(tool==='browser_batch'){
      delete direct.goal;
      delete direct.returnImages;
    }
    const r=await client.callTool({name:tool,arguments:hub?args:direct},undefined,{timeout:timeoutMs});
    const result=r.structuredContent??(r.isError?{}:JSON.parse(r.content[0].text));
    modelRequests+=result.modelRequests??0;
    if(result.usage) usage=result.usage;
    evidence.steps.push({name,tool,traceId:result.traceId,code:result.code,ok:!r.isError,
      modelRequests:result.modelRequests??0,sessionId:result.sessionId??opts.sessionId,tabCleanup:result.tabCleanup});
    if(r.isError) {
      const failure = JSON.stringify(r.structuredContent||r.content).slice(0,1400);
      await writeFile(path.join(output,name+'-error.txt'),failure);
      throw Error(failure);
    }
    const data=result;
    if(!opts.keepSession && data.tabCleanup) assert.doesNotMatch(data.tabCleanup.status,/unverified|kept_alive|failed/);
    if(opts.sessionId && opts.keepSession && data.sessionId) assert.equal(data.sessionId,opts.sessionId);
    if(advanced.review) assert.ok(data.review,JSON.stringify(data).slice(0,500));
    await writeFile(path.join(output,name+'.json'),JSON.stringify(data,null,2));
    return data;
  }
  async function checkDevice(report,device){
    const ctx=report.context;
    assert.equal(ctx.mobileVerified,true);
    assert.equal(ctx.mobilePlatform,device.mobilePlatform);
    assert.deepEqual(ctx.screen,{width:device.width,height:device.height});
    assert.equal(ctx.dpr,device.deviceScaleFactor);
    assert.ok(ctx.maxTouchPoints>0 && ctx.coarse && !ctx.hover);
    assert.ok(ctx.orientation.startsWith(device.width>device.height?'landscape':'portrait'));
    const png=await readFile(report.screenshots.original);
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[device.width*ctx.dpr,device.height*ctx.dpr]);
  }
  const verifyFlow=async(isolated)=>{
    const id=isolated?'isolated':'paired',viewport=isolated?android:ios;
    broken=true;
    try{
      const auditResult=await call(id+'-broken',{viewport,review:audit},{isolated});
      const report=auditResult.review;
      await checkDevice(report,viewport);
      assert.match(requests.at(-1).ua,isolated?/Android/:/iPhone/);
      const ids=['responsive-width','small-touch-target'].map(rule=>{
        const issue=report.issues.find(i=>i.rule===rule);
        assert.ok(issue,rule);return issue.id;
      });
      broken=false;
      const verify={op:'verify',reportId:report.id,issueIds:ids};
      const fixed=(await call(id+'-fixed',{review:verify},{isolated})).review;
      await checkDevice(fixed,viewport);
      for(const issueId of ids) assert.equal(fixed.issues.find(i=>i.id===issueId)?.status,'resolved');
      await assert.rejects(call(id+'-wrong-device',{review:verify,viewport:{width:390,height:844}},{isolated}),/device mode changed/i);
      return JSON.stringify(fixed.issues.filter(i=>ids.includes(i.id)).map(i=>({id:i.id,status:i.status})));
    }finally{broken=false}
  };
  scenarios['strict-point-policy']=async()=>{
    const entry=resolveSubprocessCommand(process.execPath,[path.join(mcp,'hub.mjs')],{bridge:path.join(mcp,'stdio.pyw')});
    const strict=new Client({name:'aap-mobile-policy',version:'1'});
    await strict.connect(new StdioClientTransport({...entry,env:{
      ...buildBaseEnv(),...process.env,AAP_STRICT_POINT_POLICY:'1',
    },cwd:mcp,stderr:'inherit'}));
    try{
      const denials=[];
      for(const action of [{op:'tap',selector:'#confirm'},{op:'swipe',from:{x:40,y:420},to:{x:240,y:420}}]){
        const result=await strict.callTool({name:'browser_task',arguments:{
          goal:'Check the point guard before any action',startUrl,provider,
          advanced:{viewport:android,humanize:'natural',steps:[action]},
        }});
        const failure=result.structuredContent??JSON.parse(result.content[0].text);
        assert.equal(failure.code,'POINT_POLICY_DENIED');
        assert.equal(failure.effect,'not_dispatched');
        denials.push({code:failure.code,effect:failure.effect,op:action.op});
        evidence.steps.push({tool:'browser_task',op:action.op,code:failure.code,effect:failure.effect,ok:true});
      }
      assert.equal(receipts.length,0);
      assert.equal(requests.length,0);
      assert.equal(evidence.gestures.length,0);
      return JSON.stringify(denials);
    } finally {await strict.close()}
  };
  scenarios['full-page']=async()=>{
    const facade=new Client({name:'aap-mobile-full',version:'1'});
    const bridge=path.join(mcp,'stdio.pyw');
    const pythonw=resolveDefaultPythonw(process.env);
    const launch=resolveSubprocessCommand(process.execPath,[path.join(mcp,'browser_task','stagehand-win.mjs')],{bridge,pythonw});
    const profile=await mkdtemp(path.join(tmpdir(),'aap-mobile-headless-'));
    try{
      await facade.connect(new StdioClientTransport({...launch,cwd:mcp,stderr:'inherit',env:{
        ...buildBaseEnv(),...process.env,
        BENCH_CHROME:process.env.AAP_BROWSER_E2E_CHROME||resolveDefaultChrome(),BENCH_CHROME_DATA:profile,
        ...(pythonw?{BROWSER_TASK_PYTHONW:pythonw,BROWSER_TASK_BRIDGE:bridge}:{}),
        AAP_DEVICE_VIEWPORT:JSON.stringify(android),
        AAP_WEB_REVIEW:JSON.stringify({viewport:android,directory:output,profile:'isolated'}),
      }}));
      const invoke=async(name,args)=>{
        const r=await facade.callTool({name,arguments:args});
        if(r.isError)throw Error(r.content[0].text);
        return r.content;
      };
      await invoke('run',{url:startUrl.replace('/ride','/scroll')});
      const image=(await invoke('screenshot',{fullPage:true,type:'png'})).find(c=>c.type==='image');
      const bytes=Buffer.from(image.data,'base64');
      const after=JSON.parse((await invoke('aap_web_review',audit))[0].text);
      await checkDevice(after,android);
      assert.equal(bytes.readUInt32BE(16),android.width*android.deviceScaleFactor);
      assert.ok(bytes.readUInt32BE(20)>android.height*android.deviceScaleFactor);
      await writeFile(path.join(output,'full-page.png'),bytes);
      await writeFile(path.join(output,'after-full.json'),JSON.stringify(after,null,2));
      return JSON.stringify({width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20),orientation:after.context.orientation});
    }finally{
      try{
        const closed=await facade.callTool({name:'aap_close_browser',arguments:{}});
        assert.ok(!closed.isError,closed.content?.[0]?.text);
        assert.equal(closed.structuredContent?.status,'closed');
        evidence.steps.push({tool:'aap_close_browser',ok:true,tabCleanup:closed.structuredContent});
      }finally{
        await facade.close();
        await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:200});
      }
    }
  };
  scenarios['isolated']=()=>verifyFlow(true);
  scenarios['missing-meta']=async()=>{
    const r=await call('missing-meta',{viewport:android,review:audit},{isolated:true,startUrl:startUrl.replace('/ride','/missing')});
    assert.ok(r.review.issues.some(i=>i.rule==='mobile-viewport'));
    assert.equal(r.review.viewport.width,390);
    assert.ok(r.review.context.width>390);
    return JSON.stringify({rules:r.review.issues.map(i=>i.rule),width:r.review.context.width});
  };
  scenarios['paired']=()=>verifyFlow(false);
  scenarios['switch']=async()=>{
    receipts.length=0;requests.length=0;
    const first=await call('desktop',{review:audit},{keepSession:true});
    const stay={sessionId:first.sessionId,keepSession:true};
    assert.ok(stay.sessionId);
    const original=first.review.context;
    try{
      const phone=await call('portrait',{review:audit,viewport:android},stay);
      await checkDevice(phone.review,android);
      assert.equal(requests.length,1);
      const read=(selector,text)=>({op:'read',selector,text});
      await call('touch',{steps:[
        {op:'swipe',from:{x:300,y:200},to:{x:65,y:200},durationMs:300},
        read('#route','Lakeside'),{op:'tap',selector:'#confirm'},{op:'wait',text:'Booked Lakeside',timeoutMs:5000},
        read('#status','Booked Lakeside'),
      ]},stay);
      assert.equal(receipts.length,1);assert.equal(receipts[0].route,'Lakeside');
      assert.match(receipts[0].ua,/Android/);
      assert.equal(receipts[0].mobile,'?1');
      const gestures=evidence.gestures.slice().sort((a,b)=>a.seq-b.seq);
      const start=gestures.find(e=>e.type==='touchstart');
      const end=gestures.find(e=>e.type==='touchend');
      assert.ok(start && end && start.x-end.x>90,'No trusted horizontal swipe');
      assert.equal(gestures.filter(e=>e.type==='click'&&e.target==='confirm'&&e.pointer==='touch').length,1);
      const ink=await call('mark',{review:{op:'render',marks:[{kind:'rect',selector:'#confirm',label:'Confirm touch order',expected:{minHeight:44}}]}},stay);
      await checkDevice(ink.review,android);
      const landscape={...android,width:844,height:390};
      const rotated=await call('landscape',{review:audit,viewport:landscape},stay);
      await checkDevice(rotated.review,landscape);
      const restored=await call('restored',{review:audit,viewport:{reset:true}},stay);
      for(const key of ['screen','width','height','dpr','mobileUA','maxTouchPoints','coarse','hover'])
        assert.deepEqual(restored.review.context[key],original[key],key);
      await call('retained',{steps:[read('#status','Booked Lakeside')]},stay);
      assert.equal(requests.length,1);
      assert.equal(receipts.length,1);
      await writeFile(path.join(output,'touch-receipt.json'),JSON.stringify({requests,receipts},null,2));
      return JSON.stringify(receipts);
    }finally{await call('closed',{review:{op:'clear'}},{...stay,keepSession:false})}
  };
  scenarios['scroll']=async()=>{
    const r=await call('scroll-start',{review:audit},{keepSession:true,startUrl:startUrl.replace('/ride','/scroll')});
    assert.ok(r.sessionId);
    const stay={sessionId:r.sessionId,keepSession:true};
    try{
      await call('vertical',{viewport:ios,steps:[
        {op:'swipe',from:{x:165,y:680},to:{x:165,y:405},durationMs:450},
        {op:'wait',text:'Scrolled',timeoutMs:5000},{op:'wait',ms:450},
      ]},stay);
      const after=(await call('scrolled',{review:audit},stay)).review;
      await checkDevice(after,ios);
      assert.ok(after.context.scrollY>100);
      const resetRead=await call('reset-step',{viewport:{reset:true},steps:[{op:'read',selector:'#scrolled',text:'Scrolled'}]},stay);
      const reset=(await call('reset-check',{review:audit},stay)).review;
      assert.equal(reset.context.maxTouchPoints,r.review.context.maxTouchPoints);
      assert.equal(reset.context.mobileUA,r.review.context.mobileUA);
      return JSON.stringify({scrollY:after.context.scrollY,read:resetRead.steps??resetRead});
    }finally{
      await call('scroll-end',{review:{op:'clear'}},{...stay,keepSession:false}).catch(err=>{
        if(!/SESSION_NOT_FOUND|SESSION_EXPIRED/.test(err.message)) throw err;
      });
    }
  };
  scenarios['isolated-agent']=async()=>{
    const r=await call('isolated-agent',{viewport:android,review:{op:'audit',afterTask:true}},{isolated:true},
      goal??'Inspect the initial mobile page using its visible content. Report the weekend pass destination exactly. Do not click or submit.');
    assert.ok(r.modelRequests>0);
    assert.match(JSON.stringify(r.answer),/Riverside/);
    await checkDevice(r.review,android);
    assert.equal(receipts.length,0);
    return JSON.stringify(r.answer);
  };
  scenarios['autonomous']=async()=>{
    receipts.length=0;
    const r=await call('agent',{viewport:android,review:{op:'audit',afterTask:true}}, {},
      goal??'On this mobile Web test page tap Confirm ride once for Riverside, verify the resulting status and report its exact text. Do not repeat the action.');
    assert.ok(r.modelRequests>0);
    assert.match(JSON.stringify(r.answer),/Booked Riverside/);
    await checkDevice(r.review,android);
    assert.equal(receipts.length,1);assert.equal(receipts[0].route,'Riverside');
    await writeFile(path.join(output,'agent-receipt.json'),JSON.stringify(receipts,null,2));
    return JSON.stringify(r.answer);
  };
  try {
    assert.ok(Object.hasOwn(scenarios,scenario),'Unknown mobile scenario '+scenario);
    answer=await scenarios[scenario]();
    assert.ok(answer,'No evidence for mobile scenario '+scenario);
    return {answer,modelRequests,usage,evidence};
  } catch(error) {
    throw Object.assign(error,{modelRequests,usage,evidence});
  } finally {
    const stopped=once(site,'close');
    site.close();
    site.closeAllConnections();
    await stopped;
    evidence.fixtureClosed=true;
  }
}

export async function runMobileAttempt({client,task,provider,timeoutMs,runNonce,attemptIndex}) {
  const prefix=('aap-mobile-'+runNonce+'-'+task.id+'-'+attemptIndex+'-').replace(/[^a-zA-Z0-9_-]/g,'_');
  const output=await mkdtemp(path.join(tmpdir(),prefix));
  return runMobileScenario({client,provider,output,timeoutMs,scenario:task.mobileScenario,goal:task.goal});
}
