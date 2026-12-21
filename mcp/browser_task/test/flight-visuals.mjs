import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { reviewInk } from '../review-ink.mjs';

import { inflateSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { createHumanizeController } from '../humanize.mjs';
import { applyViewport } from '../mobile-device.mjs';
import { controlInPage } from '../control.mjs';
import { maskReviewPng } from '../review-png.mjs';
import { renderGuideInPage, clearGuideInPage, GUIDE_STYLE_THEME, GUIDE_CONTAINER_ID } from '../guide-overlay.mjs';
import { renderAnnotationsInPage, clearAnnotationsInPage, ANNOTATE_CONTAINER_ID, SEVERITY_STYLES } from '../annotate.mjs';
import { showBrowserAction } from '../stagehand/facade/action-visual.js';

async function capture(page, output, name) {
  await writeFile(path.join(output, name + '.png'), Buffer.from(await page.screenshot({type:'png'})));
}

// Use rendered pixels, independently of the TextMetrics that lay out the marks.
function scanDigits(marks) {
  const canvas = document.querySelector('#aap-review-ink').shadowRoot.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const dpr = canvas.width / canvas.clientWidth;
  return marks.map(m => {
    const {x,y,width,height} = m.box;
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    const bytes = ctx.getImageData(Math.round(x*dpr), Math.round(y*dpr), w, h).data;
    let top = h, bottom = -1;
    for (let row = 0; row < h; row++) {
      if (Math.abs(row - h/2) > h * .36) continue;
      for (let col = Math.floor(w*.2); col < w*.8; col++) {
        // Exclude the white circular keyline and its antialiased edge.
        if (Math.hypot(col + .5 - w/2, row + .5 - h/2) > w * .42) continue;
        const offset = 4 * (row * w + col);
        if (bytes[offset] > 148 && bytes[offset+3] > 235) {
          top = Math.min(top, row);
          bottom = Math.max(bottom, row);
        }
      }
    }
    return { text:m.label, font:m.fontFamily, size:m.fontSize, dpr, top, bottom:h-1-bottom,
      errorPx: bottom < top ? null : Math.abs((top+bottom+1-h)/(2*dpr)) };
  });
}

export async function exerciseNumbers(page, output) {
  const marks = [];
  for (const [row,fontFamily] of ['system-ui','serif','monospace'].entries()) {
    for (const [i,label] of ['1','2','8','10','28','99','120'].entries()) {
      const width = [30,34,42,36,40,48,52][i];
      marks.push({kind:'number', label, color:'#5637ce', fontFamily, fontSize:[16,17,22,16,18,24,19][i],
        box:{x:14+i*61,y:32+row*69,width,height:width}});
    }
  }
  try {
    await page.evaluate(reviewInk, {op:'render',marks});
    const results = await page.evaluate(scanDigits, marks);
    await capture(page,output,'serial-numbers');
    await writeFile(path.join(output,'number-offsets.json'),JSON.stringify(results,null,2));
    for (const result of results) {
      assert.ok(result.errorPx != null && result.errorPx <= 1, JSON.stringify(result));
    }
    return results;
  } finally {
    await page.evaluate(reviewInk, {op:'clear'});
  }
}

async function crop(page, output, name, clip) {
  const dpr = await page.evaluate(() => devicePixelRatio);
  const image = Buffer.from(await page.screenshot({type:'png'}));
  // On an overflowing mobile page innerWidth includes the offscreen content.
  const png = maskReviewPng(image,{width:image.readUInt32BE(16)/dpr,height:image.readUInt32BE(20)/dpr,clip});
  await writeFile(path.join(output,name+'.png'),png);
  return png;
}

// Inspect painted pixels on our fixture. No dependency on the panel's closed shadow tree.
async function panelGeometry(page, output, name) {
  const box = await page.evaluate(() => {
    const host = document.querySelector('[data-aap-control]');
    const {x,y,width,height} = host.getBoundingClientRect();
    return {x,y,width,height,viewport:document.documentElement.clientWidth,screenWidth:innerWidth,visibleWidth:visualViewport.width,state:host.getAttribute('data-aap-control')};
  });
  assert.ok(Math.abs(box.x*2+box.width-box.viewport) <= 2 && box.x >= 0,JSON.stringify(box));
  const clip = {x:box.x-4,y:box.y-4,width:box.width+8,height:box.height+8};
  const png = await crop(page,output,name,clip);
  const w=png.readUInt32BE(16),h=png.readUInt32BE(20),ch=png[25]===6?4:3;
  const pixels=inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
  const ratio=w/clip.width;
  const bright=(x,y)=>pixels[y*(w*ch+1)+1+x*ch];
  const xs=Array.from({length:w},(_,i)=>i);
  // A lock and stop icon also cross the midline. Identify the button by
  // the tall white background above and below its glyphs.
  const whiteAt=(x,y)=>{
    const offset=y*(w*ch+1)+1+x*ch;
    return Math.min(...pixels.subarray(offset,offset+3))>220; // Both white and the lilac hover surface.
  };
  const whites=xs.filter(x=>whiteAt(x,Math.round(h/2-10*ratio)) && whiteAt(x,Math.round(h/2+10*ratio)));
  // The exterior page may be white too. Only the button spans a broad
  // contiguous band between the two dark ends of the floating panel.
  const spans=[];
  for (const x of whites) {
    if (spans.at(-1)?.[1]===x-1) spans.at(-1)[1]=x;
    else spans.push([x,x]);
  }
  const buttons=spans.filter(([a,b])=>b-a>45*ratio);
  assert.equal(buttons.length,1,JSON.stringify(spans));
  let [left,right]=buttons[0];
  // Use the button's full midline extents rather than its rounded corners.
  while(left>0 && whiteAt(left-1,Math.round(h/2)))left--;
  while(right<w-1 && whiteAt(right+1,Math.round(h/2)))right++;
  const inside=xs.filter(x=>x>left+ratio*2 && x<right-ratio*2);
  const content=inside.filter(x=>{
    for(let y=Math.ceil(h/2-9*ratio);y<h/2+9*ratio;y++) if(bright(x,y)<115)return true;
    return false;
  });
  const leftPad=(content[0]-left)/ratio,rightPad=(right-content.at(-1))/ratio;
  const result={...box,leftPad,rightPad,buttonWidth:(right-left+1)/ratio};
  await writeFile(path.join(output,name+'.json'),JSON.stringify(result,null,2));
  assert.ok(leftPad >= 13 && rightPad >= 13 && Math.abs(leftPad-rightPad)<=2,JSON.stringify(result));
  return {...result,center:clip.x+(left+right)/2/ratio};
}

async function inspectEditor(page, output, name) {
  await page.evaluate(reviewInk,{op:'open',tool:'arrow',marks:[
    {kind:'number',label:'1',box:{x:29,y:77,width:30,height:30}},
    {kind:'roundRect',box:{x:56,y:86,width:128,height:44}},
    {kind:'arrow',points:[{x:243,y:190},{x:181,y:133}]},
    {kind:'callout',box:{x:202,y:191,width:113,height:33},label:'核对按钮宽度'},
  ]});
  try {
    const info=await page.evaluate(()=>{
      const root=document.querySelector('#aap-review-ink').shadowRoot;
      const panel=root.querySelector('aside'),header=root.querySelector('header');
      const shortcuts=header.querySelectorAll('[data-quick]').length;
      root.querySelector('[data-action=tools]').click();
      const body=root.querySelector('main'),r=panel.getBoundingClientRect();
      return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:visualViewport.width,height:visualViewport.height,
        shortcuts,tools:body.querySelectorAll('[data-tool]').length,open:!body.hidden,
        horizontalOverflow:Math.max(header.scrollWidth-header.clientWidth,body.scrollWidth-body.clientWidth)};
    });
    await capture(page,output,name);
    if(info.width<=420){
      assert.ok(Math.abs(info.left - (info.width-info.right))<1,JSON.stringify(info));
      assert.ok(await page.evaluate(()=>{
        const ui=document.querySelector('#aap-review-ink').shadowRoot;
        ui.querySelector('[data-tool=ellipse]').click();
        return ui.querySelector('main').hidden && ui.querySelector('[data-tool=ellipse]').getAttribute('aria-pressed')==='true';
      }));
    }
    assert.ok(info.left>=0 && info.right<=info.width+1 && info.bottom<=info.height+1
      && info.shortcuts===5 && info.tools===22 && info.open && info.horizontalOverflow<=1,JSON.stringify(info));
    return info;
  } finally { await page.evaluate(reviewInk,{op:'clear'}); }
}

export async function exercisePanel(page,output) {
  const id='__aap_control_visual_test';
  const control=extra=>page.evaluate(controlInPage,{id,...extra});
  const send=page.mainSession.send.bind(page.mainSession);
  const click=async(x,y)=>{
    for (const down of [true,false]) await send('Input.dispatchMouseEvent',{
      type:down?'mousePressed':'mouseReleased',x:Math.round(x),y:Math.round(y),
      button:'left',buttons:down?1:0,clickCount:1,
    });
  };
  try {
    // The additional input stream represents the person taking over from AAP.
    await control();
    await click(20,150);
    const active=await panelGeometry(page,output,'manual');
    const y=active.y+active.height/2;
    await click(active.center-active.buttonWidth/2-20,y);
    assert.equal((await control()).command,'pause');
    const locked=await panelGeometry(page,output,'locked');
    assert.equal(locked.state,'locked');
    await click(locked.center,y);
    assert.equal((await control()).command,'resume');
    const resumed=await panelGeometry(page,output,'resumed');
    assert.equal(locked.center,active.center);
    assert.equal(resumed.center,active.center);
    await click(resumed.center+resumed.buttonWidth/2+20,y);
    assert.equal((await control()).command,'stop');
    assert.equal(await page.evaluate(()=>document.querySelector('[data-aap-control]').dataset.aapControl),'stopped');
    await control({close:true});
    const desktopEditor=await inspectEditor(page,output,'editor');
    await applyViewport(page,{width:320,height:720,mobile:true,deviceScaleFactor:2});
    try {
      await control();
      await click(20,150);
      const mobile=await panelGeometry(page,output,'manual-phone');
      assert.equal(mobile.viewport,320);
      await control({close:true});
      const phoneEditor=await inspectEditor(page,output,'editor-phone');
      return {active,locked,resumed,stopped:true,mobile,desktopEditor,phoneEditor};
    } finally { await applyViewport(page,{reset:true}); }
  } finally { await control({close:true}); }
}

export async function exerciseVisuals(page,output) {
  const normal=createHumanizeController(page,'natural',{signal:AbortSignal.timeout(90000)});
  const target={x:202,y:105};
  // Non-mutating test point; a real press must not submit the form.
  await page.evaluate(() => {document.oncontextmenu=e=>e.preventDefault()});
  const states={move:'idle',hover:'hover',click:'press',dblclick:'press',right_click:'press',drag:'drag',fill:'type',
    type:'type',press:'idle',select:'idle',check:'idle',scroll:'idle',wait:'wait'};
  const evidence={};
  for (const [op,state] of Object.entries(states)) {
    const held = state==='press' || state==='drag';
    const right = op==='right_click';
    const dispatch = down => page.sendCDP('Input.dispatchMouseEvent', {
      ...target, type: down?'mousePressed':'mouseReleased', button:right?'right':'left',
      buttons:down?(right?2:1):0,clickCount:1,
    });
    await showBrowserAction(page,target,op,null,{phase:held?'down':'hud'});
    if (held) await dispatch(true);
    try {
      const result=await page.evaluate(()=>{
        const c=document.querySelector('#__browser_task_virtual_pointer');
        const path=c.querySelector('#__aap_wing path');
        const p=new DOMPoint(2,2).matrixTransform(path.getScreenCTM());
        return {state:c.dataset.state,x:p.x,y:p.y,outline:path.getAttribute('d'),ring:!!document.querySelector('#__browser_task_click_ring'),
          hint:document.querySelector('#__browser_task_action_hud')?.textContent||'',transparent:getComputedStyle(c).pointerEvents==='none'};
      });
      assert.equal(result.state,state);
      assert.ok(result.transparent && Math.abs(result.x-target.x)<1 && Math.abs(result.y-target.y)<1,JSON.stringify(result));
      assert.equal(result.ring, state==='press');
      assert.equal(result.outline,'M1.86,3.12Q1.15,1.15 3.12,1.86L15.58,6.35Q17.76,7.14 15.62,8.05L10.92,10.05Q10.31,10.31 10.05,10.92L8.05,15.62Q7.14,17.76 6.35,15.58Z');
      evidence[op]=result;
      if (['move','hover','click','drag','type','wait'].includes(op)) {
        await delay(135);
        await crop(page,output,'pointer-'+state,{x:34,y:62,width:212,height:108});
      }
    } finally {
      if (held) await dispatch(false);
    }
  }
  await normal.moveTo(115,105);
  await normal.showWait(true);
  const pointer=()=>page.evaluate(()=>document.querySelector('#__browser_task_virtual_pointer')?.dataset.state);
  assert.equal(await pointer(),'wait');
  await normal.showWait(false);
  assert.equal(await pointer(),'idle');
  await showBrowserAction(page,target,'click',null,{showCursor:false,showActionHud:true,phase:'down'});
  assert.equal(await page.evaluate(()=>!!document.querySelector('#__browser_task_virtual_pointer')),false);
  await page.evaluate(()=>document.querySelector('#__browser_task_action_hud')?.remove());

  const severities=['bug','warning','ok','info'];
  const marks=severities.map((severity,i)=>({box:{x:45+200*(i%2),y:82+Math.floor(i/2)*116,width:132,height:44},
    severity,label:['控件遮挡','点击范围','复验通过','操作说明'][i]}));
  const {placed}=await page.evaluate(renderAnnotationsInPage,{containerId:ANNOTATE_CONTAINER_ID,items:marks,styles:SEVERITY_STYLES,spotlight:true});
  assert.equal(placed.length,4);
  assert.deepEqual(await page.evaluate(()=>Array.from(document.querySelectorAll('[data-aap-severity]'),n=>n.dataset.aapSeverity)),severities);
  await crop(page,output,'severity',{x:0,y:0,width:435,height:275});
  await page.evaluate(clearAnnotationsInPage,ANNOTATE_CONTAINER_ID);

  for (const style of ['action','focus','warning','ok']) {
    const params={containerId:GUIDE_CONTAINER_ID,themes:GUIDE_STYLE_THEME,markers:[{
      selector:'#target',style,step:'2',title:'核对订单',instruction:'确认内容后进入下一步。'}],
      interactiveNext:true,banner:'步骤 2 / 3'};
    assert.equal((await page.evaluate(renderGuideInPage,params)).count,1);
    if (style==='focus') {
      // Retain the original node, never switch to another matching element.
      const tracking=await page.evaluate(async () => {
        const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const frame=document.querySelector('[data-aap-guide=frame]');
        const target=document.querySelector('#target');
        const old=target.style.left;
        target.style.left='188px';
        await nextFrame();
        const follows=Math.abs(frame.getBoundingClientRect().left-target.getBoundingClientRect().left+4)<1;
        target.hidden=true;
        await nextFrame();
        const missing=getComputedStyle(frame).display==='none' && document.querySelector('[data-aap-guide=missing]').offsetWidth>0;
        target.hidden=false;
        target.style.left=old;
        await nextFrame();
        return {follows,missing,restored:frame.offsetWidth>0};
      });
      assert.deepEqual(tracking,{follows:true,missing:true,restored:true});
    }
    const point=await page.evaluate(()=>{
      const get=k=>document.querySelector('[data-aap-guide="'+k+'"]');
      const b=get('next').getBoundingClientRect();
      return {x:b.x+b.width/2,y:b.y+b.height/2,visible:['frame','spotlight','banner','card','step'].every(k=>!!get(k)),
        hit:document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)===get('next')};
    });
    assert.ok(point.visible && point.hit,JSON.stringify(point));
    if(style==='action')await capture(page,output,'step-guide');
    await normal.clickAt(point.x,point.y);
    assert.equal(await page.evaluate(()=>window.__aapGuideNextClicked),true);
    await page.evaluate(clearGuideInPage,GUIDE_CONTAINER_ID);
  }
  assert.equal(await page.evaluate(()=>document.querySelector('#status').textContent),'Waiting');
  return {evidence,guide:Object.keys(GUIDE_STYLE_THEME),severities};
}
