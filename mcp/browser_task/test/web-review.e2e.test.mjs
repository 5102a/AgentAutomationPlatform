import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveSubprocessCommand, buildBaseEnv } from '../platform.mjs';
import { resolveBrowserConfigPath } from '../../shared/aap-paths.mjs';
import { connectStagehandNative } from '../stagehand-native-client.mjs';
import { readState } from '../stagehand-native-state.mjs';

const mcp = fileURLToPath(new URL('../../', import.meta.url));
const provider = process.env.AAP_REVIEW_PROVIDER;
const output = process.env.AAP_REVIEW_OUTPUT || await mkdtemp(path.join(tmpdir(), 'aap-review-'));
await mkdir(output, { recursive: true });
test('Web review via AAP Hub', async t => {
  let layout = 'broken';
  let submissions = 0;
  const site = createServer((req, response) => {
    if (req.url === '/accepted' && req.method === 'POST') {
      submissions++;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{min-height:2400px;margin:0;font:16px system-ui;color:#163043;background:#f2f5fa}
      main{padding:26px 60px}button,input{font:inherit;border-radius:8px}#field{width:148px;height:34px}
      #target{position:absolute;left:60px;top:90px;width:${layout==='fixed'?156:120}px;height:36px;color:white;background:#4155c3;border:none}
      #status{position:absolute;top:140px}#clip{position:absolute;top:200px;width:90px;white-space:nowrap;overflow:hidden}
      #chart{position:absolute;left:45px;top:275px;background:#deebfe}
      #drag,#drop{position:absolute;top:90px;height:36px;background:#def}
      #drag{left:230px;width:60px}#drop{left:355px;width:80px}
      </style><main><input id="field" ${layout==='fixed'?'aria-label="Search"':''}>
      ${layout==='missing'?'':`<button id="target" onclick="document.querySelector('#status').textContent='Accepted';fetch('/accepted',{method:'POST'})">Confirm</button>`}
      <div id="drag" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','item')">Move</div>
      <div id="drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='Dropped'">Drop</div>
      <p id="status">Waiting</p><div id="clip">Long review fixture text deliberately clipped</div>
      <canvas width="190" height="90" id="chart"></canvas>
      <section style="position:absolute;top:400px">
        <div class="empty-state">No data</div><button aria-expanded="true" aria-controls="absent">More</button>
        <div role="alert">Saved</div><div data-state="error">Failed</div><div aria-busy="true" style="width:80px;height:40px"></div>
        <div role="dialog">Unlabeled</div><table><tr><td><button style="width:24px;height:24px"></button></td></tr></table>
      </section>
      ${layout==='private' ? `<dialog style="position:fixed;inset:0 auto auto 0;margin:0;padding:0;border:0">
        <b data-aap-private style="display:block;background:red;width:160px;height:70px">Private sample</b></dialog>
        <div id="shadow"></div><script>document.querySelector('dialog').showModal();
        document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<input type="password" value="synthetic">';</script>` : ''}
      <ul style="position:absolute;top:300px;left:250px">
      ${(layout==='fixed'?['b','a']:['a','b']).map(key=>`<li data-key="${key}">${key}<button style="width:${layout==='fixed'&&key==='a'?100:60}px">Choose</button></li>`).join('')}
      </ul></main>`);
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  const startUrl = 'http://127.0.0.1:' + site.address().port + '/ux';
  const client = new Client({ name: 'aap-review-proof', version: '1' });
  const entry = resolveSubprocessCommand(process.execPath, [path.join(mcp,'hub.mjs')], { bridge: path.join(mcp,'stdio.pyw') });
  await client.connect(new StdioClientTransport({ ...entry, env: { ...buildBaseEnv(), ...process.env }, cwd: mcp, stderr: 'inherit' }));
  let seq = 0;
  async function run(review, options = {}, goal = 'Review this local UX fixture') {
    const { advanced, ...settings } = options;
    const result = await client.callTool({ name:'browser_task', arguments: {
      goal, ...(settings.sessionId ? {} : { startUrl }), ...settings,
      advanced: { review, returnImages:false, screenshotDir: output,
        ...(settings.provider || settings.sessionId ? {humanize:'natural'} : {session:'isolated'}), ...advanced },
    } }, undefined, { timeout: 120000 });
    if (result.isError) throw Error(JSON.stringify(result.structuredContent || result.content).slice(0,1600));
    const value = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert.ok(value.review,JSON.stringify(value).slice(0,600));
    await writeFile(path.join(output, String(++seq)+'-'+review.op+'.json'),JSON.stringify(value,null,2));
    return value;
  }
  async function proof(key, record) {
    await writeFile(path.join(output,key+'.json'),JSON.stringify(record,null,2));
    console.log(key, JSON.stringify(record).slice(0,450));
  }
  const cases = process.env.AAP_REVIEW_CASES?.split(',');
  const exercise = async (name, action) => {
    if (!cases || cases.includes(name)) await t.test(name, { timeout: 160000 }, action);
  };
  try {
    for (const profile of ['isolated', ...(provider ? [provider] : [])]) {
      const settings = profile === 'isolated' ? {} : {provider};
      await exercise(profile, async () => {
        layout = 'broken';
        const audit = (await run({op:'audit'},settings)).review;
        const rules = new Set(audit.issues.map(i=>i.rule));
        for (const rule of ['form-label','empty-feedback','interaction-feedback','error-feedback','loading-feedback','dialog-actions','table-actions']) {
          assert.ok(rules.has(rule),rule+' not detected');
        }
        assert.ok(audit.states.some(s=>s.rule==='error-feedback' && !s.candidate));
        assert.ok(audit.marks.length);
        const measure = (await run({op:'measure',selectors:['#target','#field']},settings)).review;
        assert.equal(measure.measurements[0].box.width,120);
        assert.equal(measure.alignment.length,1);
        const marks = [{kind:'rect',id:'width',selector:'#target',label:'Widen to 156',expected:{width:156}},
          {kind:'arrow',id:'note',points:[{x:235,y:144},{x:182,y:115}],label:'Check alignment'}];
        const initial = (await run({op:'render',marks},settings)).review;
        assert.equal(initial.issues.length,2);
        const list = (await run({op:'render',marks:[
          {id:'row',kind:'rect',selector:'li:first-child button',expected:{width:100}},
          {id:'field',kind:'ellipse',selector:'#field',expected:{width:156}}
        ]},settings)).review;
        const bytes = await Promise.all(['original','annotated','detail'].map(k=>readFile(initial.screenshots[k])));
        assert.ok(bytes.every(b=>b.toString('ascii',1,4)==='PNG'));
        assert.notDeepEqual(bytes[0], bytes[1]);
        const verify = (reportId, issueIds) => run({op:'verify',reportId,issueIds},settings).then(v=>v.review);
        layout = 'fixed';
        const repaired = await verify(initial.id,['mark-width']);
        assert.equal(repaired.issues[0].status,'resolved');
        assert.equal(repaired.issues[1].checked,false);
        const moved = await verify(list.id);
        assert.deepEqual(moved.issues.map(i=>i.status),['resolved','resolved']);
        assert.notEqual(moved.issues[0].target.selector,moved.issues[0].currentTarget.selector);
        assert.match(await readFile(moved.markdownPath,'utf8'),/上次/);
        const automatic = await verify(audit.id);
        assert.equal(automatic.issues.find(i=>i.rule==='form-label').status,'resolved');
        layout = 'broken';
        const reopened = await verify(repaired.id);
        assert.equal(reopened.issues[0].status,'reopened');
        assert.equal(reopened.issues[1].status,'needs_review');
        layout = 'missing';
        const missing = await verify(reopened.id);
        assert.equal(missing.issues[0].status,'needs_review');
        assert.equal(missing.history.length,3);
        layout = 'broken';
        const sizes=[];
        for (const width of [390,768,1440]) {
          const report=(await run({op:'audit'},{...settings,advanced:{viewport:{width,height:844}}})).review;
          assert.equal(report.context.width,width);
          sizes.push(report.context.width);
        }
        layout = 'private';
        const priv = (await run({op:'render',marks:[{kind:'rect',selector:'#target',label:'token=hidden'}]},settings)).review;
        assert.ok(priv.maskedRegions >= 2);
        assert.ok(!JSON.stringify(priv).includes('token=hidden'));
        for (const key of ['original','annotated']) {
          const png=await readFile(priv.screenshots[key]);
          const w=png.readUInt32BE(16), c=png[25]===6?4:3;
          const pixels=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
          const offset=10*(w*c+1)+1+10*c;
          assert.deepEqual([...pixels.subarray(offset,offset+3)],[0,0,0]);
        }
        layout = 'broken';
        await proof(profile+'-roundtrip',{audit:audit.id,sizes,initial:initial.id, repaired:repaired.id, reopened:reopened.id, missing:missing.id, moved:moved.id, automatic:automatic.id, private:priv.id});
      });
    }
    if (provider) {
      await exercise('editor',async()=>{
        layout='broken';
        const r=await run({op:'open',marks:[{kind:'rect',selector:'#target',label:'Align please'}]}, {provider, keepSession:true});
        assert.ok(r.sessionId);
        const current={sessionId:r.sessionId,keepSession:true};
        try {
          assert.equal((await run({op:'list'},current)).review.marks.length,1);
          const captured=(await run({op:'capture'},current)).review;
          assert.equal(captured.source,'user');
          assert.equal(captured.marks[0].label,'Align please');
          await run({op:'clear'},current);
          assert.equal((await run({op:'list'},current)).review.marks.length,0);
          assert.ok((await run({op:'preview',selector:'#target',styles:{width:'156px'}},current)).review.preview);
          const measure=()=>run({op:'measure',selector:'#target'},current).then(r=>r.review.measurements[0].box.width);
          assert.equal(await measure(),156);
          const check = await run({op:'verify',reportId:captured.id},current);
          assert.equal(check.review.issues[0].reason,'preview_active');
          assert.ok((await run({op:'reset'},current)).review.reset);
          assert.equal(await measure(),120);
          const frozen = await run({op:'open',freeze:true,marks:[{kind:'rect',box:{x:60,y:90,width:120,height:36},label:'Confirm'}]},current);
          assert.ok(frozen.review.frozen);
          const pixels = (await run({op:'capture'},current)).review;
          assert.ok(pixels.frozen);
          assert.equal(pixels.issues[0].status,'needs_review');
          assert.equal(pixels.issues[0].target,null);
          assert.equal((await run({op:'list'},current)).review.frozen,false);
        } finally {await run({op:'clear'},{...current,keepSession:false})}
      });
      for (const key of ['release','numbers','panel','visuals','handover','gestures','frames','live-handover']) await exercise(key,async()=>{
        layout='broken';
        const configFile=resolveBrowserConfigPath();
        const prov=(await readState(configFile)).browserProviders.find(p=>p.name===provider);
        const newSession = async () => {
          const conn = await connectStagehandNative({...prov,configFile,startUrl,foreground:true,enableStandbyTab:false},
            {signal:AbortSignal.timeout(100000)});
          try {
            await conn.page.goto(startUrl,{waitUntil:'domcontentloaded'});
            return conn;
          } catch (error) {
            await conn.finish(false);
            throw error;
          }
        };
        const session=await newSession();
        const events=[];
        try {
          if (key === 'release') {
            const { exerciseRelease } = await import('./release-visuals.mjs');
            await proof(key, await exerciseRelease(session.page, output));
            return;
          }
          if (key === 'panel' || key === 'visuals') {
            const { exercisePanel, exerciseVisuals } = await import('./flight-visuals.mjs');
            await proof(key, await (key === 'panel' ? exercisePanel : exerciseVisuals)(session.page, output));
            return;
          }
          if (key === 'numbers') {
            const { exerciseNumbers } = await import('./flight-visuals.mjs');
            await proof(key, await exerciseNumbers(session.page, output));
            return;
          }
          if (key === 'live-handover') {
            submissions = 0;
            const { exerciseLiveHandover } = await import('./review-handover.mjs');
            const record = await exerciseLiveHandover(session, await readState(configFile), {
              async record(event, data) { if (event.includes('control')) events.push({event,data}); },
            });
            assert.equal(submissions, 1);
            await proof(key, {record,events,submissions});
            return;
          }
          if (key === 'frames') {
            const report = await checkFrames(session.page);
            await proof(key, report);
            return;
          }
          const mod=await import('./review-'+key+'.mjs');
          const record=await (mod.exerciseGestures || mod.exerciseHandover)(session,{async record(event,data){events.push({event,data})}},newSession);
          if (key === 'gestures') {
            const { runReview } = await import('../review-service.mjs');
            const report = await runReview(session.page, { op: 'capture' }, {
              directory: output, profile: provider, capture: () => session.page.screenshot({type:'png'}),
            });
            assert.equal(report.marks[0].label, 'Review target');
            assert.equal(report.issues[0].target.tag, 'button');
            assert.equal(report.issues[0].judgment, 'human');
            record.userReport = report.id;
          }
          await proof(key,{record,events});
        } finally {await session.finish(false)}
      });
      await exercise('agent',async()=>{
        layout='broken';
        submissions = 0;
        const r=await run({op:'audit',afterTask:true},{provider},'On this local fixture press Confirm, check that the result is Accepted, then inspect the layout for issues. Report the visible result and any UX issue.');
        assert.ok(r.modelRequests>0);
        assert.match(JSON.stringify(r.answer),/Accepted/i);
        assert.equal(submissions, 1);
        assert.ok(r.review.issues.length);
        await proof('agent',{submissions,traceId:r.traceId,answer:r.answer,issues:r.review.issues.length});
      });
    }
  } finally {
    await client.close();
    site.close();
    site.closeAllConnections();
  }
});

async function checkFrames(page) {
  const { attachControl } = await import('../control.mjs');
  const raw = page.mainSession.send.bind(page.mainSession);
  const outcomes = {};
  for (const opaque of [false, true]) {
    await page.evaluate(async opaque => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;top:16px;left:16px;width:220px;height:90px;border:none';
      if (opaque) frame.sandbox = 'allow-scripts';
      frame.srcdoc = '<input aria-label="recipient" style="height:44px">';
      const ready = new Promise(resolve => { frame.onload = resolve; });
      document.body.append(frame);
      await ready;
    }, opaque);
    const control = await attachControl(page, {signal: AbortSignal.timeout(10000)});
    try {
      for (const type of ['mousePressed','mouseReleased']) {
        await raw('Input.dispatchMouseEvent', { type, x: 60, y: 42, clickCount: 1, button:'left', buttons: type==='mousePressed'?1:0 });
      }
      await new Promise(resolve => setTimeout(resolve,80));
      await assert.rejects(control.check(), /TAKEOVER/);
      const state = control.status();
      assert.equal(state.state, opaque ? 'locked' : 'paused');
      outcomes[opaque?'crossOrigin':'sameOrigin']=state;
      await assert.rejects(page.sendCDP('Input.insertText',{text:'blocked'}), /TAKEOVER/);
    } finally {
      await control.close();
      await page.evaluate(() => document.querySelector('iframe')?.remove());
    }
  }
  return outcomes;
}
