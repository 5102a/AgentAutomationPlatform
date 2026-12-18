import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHumanizeController } from '../humanize.mjs';
import { maskReviewPng } from '../review-png.mjs';
import { showBrowserAction } from '../stagehand/facade/action-visual.js';

import { actionRunner } from '../stagehand/facade/batch-sources.js';
import { browserTargetIdentity } from '../stagehand/facade/target-identity.js';

function visibleState() {
  const c = document.getElementById('__browser_task_virtual_pointer');
  const ring = document.getElementById('__browser_task_click_ring');
  const badge = c?.querySelector('#__aap_ptr_badge');
  return {
    state: c?.dataset.state || 'none',
    ring: !!ring && getComputedStyle(ring).display !== 'none',
    orbit: Number(c?.querySelector('#__aap_orbit')?.getAttribute('r') || 0),
    badge: !!badge && getComputedStyle(badge).display !== 'none',
    hud: document.getElementById('__browser_task_action_hud')?.textContent || '',
  };
}

// Sample after the native dispatch returns, BEFORE the controller can send
// any follow-up evaluate. A timer-based fade would still be visible here.
export async function exerciseRelease(page, output) {
  const sample = () => page.evaluate(visibleState);
  const trace = [];
  await page.evaluate(() => {
    const b = document.querySelector('#target');
    b.onclick = () => b.dataset.clicked = String(Number(b.dataset.clicked || 0) + 1);
    b.oncontextmenu = e => e.preventDefault();
    b.style.background = '#334476';
  });
  const signal = AbortSignal.timeout(60000);
  const send = page.sendCDP;
  let scenario = 'click';
  async function shot(name) {
    const dpr = await page.evaluate(() => devicePixelRatio);
    const png = Buffer.from(await page.screenshot({type:'png'}));
    const clip = { x:34, y:62, width:215, height:110 };
    await writeFile(path.join(output,name+'.png'),maskReviewPng(png,{
      width:png.readUInt32BE(16)/dpr,height:png.readUInt32BE(20)/dpr,clip,
    }));
  }
  const ctrl = createHumanizeController(page,'natural',{signal});
  const x = 124, y = 106;
  page.sendCDP = async function(method, params) {
    const kind = params?.type;
    if (kind === 'mousePressed') trace.push({scenario,when:'before',...await sample()});
    const res = await send.call(this,method,params);
    if (kind === 'mousePressed' || kind === 'mouseReleased') {
      trace.push({scenario,when:kind,...await sample()});
      if (scenario === 'click') await shot(kind);
    }
    return res;
  };
  try {
    await ctrl.moveTo(x,y,{label:'HOVER'});
    const hover = await sample();
    await shot('hover');
    await ctrl.pressAndReleaseAt(x,y);
    const released = await sample();
    await delay(680);
    const resting = await sample();
    await shot('resting');
    scenario='double';
    await ctrl.pressAndReleaseAt(x,y,{op:'dblclick',clickCount:2});
    scenario='right';
    await ctrl.pressAndReleaseAt(x,y,{op:'right_click',button:'right'});
    scenario='drag';
    await ctrl.dragPath({x:700,y:120},{x:760,y:180},{steps:5});
    const dragEnd = await sample();
    await page.evaluate(() => document.getElementById('field').focus());
    await ctrl.typeViaCdp('Test');
    const typed = await sample();
    await ctrl.showWait(true);
    const waiting = await sample();
    await ctrl.showWait(false);
    const finished = await sample();
    await showBrowserAction(page,{x,y},'click');
    const preview = await sample();
    const xpath = '/html/body/main/button[1]';
    const marker = 'release-test';
    await page.evaluate(browserTargetIdentity, {op:'watch', marker});
    const identities = await page.evaluate(browserTargetIdentity,{paths:[xpath],marker});
    assert.ok(identities[xpath]);
    const adapter = {
      evaluate:page.evaluate.bind(page),
      locator: selector => page.deepLocator(selector),
      sendCDP: page.sendCDP.bind(page),
    };
    const run = ids => actionRunner({page:adapter},{
      actions:[{id:'1',op:'click'}],xpathById:{'1':xpath},identities:ids,marker,showActions:true,
    });
    scenario='rejected';
    const rejected=await run({[xpath]:'outdated'});
    assert.equal(rejected.staleId,'1');
    assert.equal((await sample()).ring,false);
    scenario='ordinary';
    const ordinary=await run(identities);
    assert.equal(ordinary.completed,1,JSON.stringify(ordinary));
    const count = await page.evaluate(() => Number(document.querySelector('#target').dataset.clicked));
    const report = {hover,released,resting,dragEnd,typed,waiting,finished,preview,rejected,ordinary,count,trace};
    await writeFile(path.join(output,'release-phases.json'),JSON.stringify(report,null,2));
    assert.equal(count,4);
    assert.equal(trace.length,18);
    for (const step of trace) {
      const pressed = step.when==='mousePressed' && step.scenario!=='drag';
      assert.equal(step.ring,pressed,JSON.stringify(step));
      assert.equal(step.state==='press',pressed,JSON.stringify(step));
      assert.equal(step.orbit,0,JSON.stringify(step));
    }
    for (const s of [hover,released,resting,dragEnd,typed,finished,preview]) {
      assert.ok(!s.ring && !s.orbit && !s.badge && ['idle','hover'].includes(s.state),JSON.stringify(s));
    }
    assert.equal(waiting.state,'wait');
    return report;
  } finally {
    page.sendCDP = send;
  }
}
