import test from 'node:test';
import assert from 'node:assert/strict';
import { applyViewport, currentViewport } from './mobile-device.mjs';

const phone = {width:390,height:844,mobile:true,deviceScaleFactor:3};
test('device mode is per page, rotates the screen and removes touch and UA on reset',async()=>{
  const calls=[];
  const page={sendCDP:async(method,params)=>calls.push([method,params])};
  await applyViewport(page,phone);
  assert.equal(currentViewport(page).mobilePlatform,'android');
  assert.equal(currentViewport({}),undefined);
  assert.deepEqual(calls[0][1].screenOrientation,{type:'portraitPrimary',angle:0});
  await applyViewport(page,{...phone,width:844,height:390,mobilePlatform:'ios'});
  assert.deepEqual(calls[3][1].screenOrientation,{type:'landscapePrimary',angle:90});
  await applyViewport(page,{reset:true});
  assert.deepEqual(calls.slice(-3),[
    ['Emulation.clearDeviceMetricsOverride',{}],
    ['Emulation.setTouchEmulationEnabled',{enabled:false}],
    ['Emulation.setAAPMobilePlatform',{preset:'reset'}],
  ]);
  assert.equal(currentViewport(page),undefined);
});

test('a partial device switch restores the prior profile and reports failure',async()=>{
  const calls=[];
  const page={sendCDP:async(method,params)=>{
    calls.push([method,params]);
    if(params.preset==='ios')throw Error('unavailable');
  }};
  await applyViewport(page,phone);
  await assert.rejects(applyViewport(page,{...phone,mobilePlatform:'ios'}),/unavailable/);
  assert.deepEqual(calls.slice(-3),calls.slice(0,3));
  assert.equal(currentViewport(page).mobilePlatform,'android');
  await assert.rejects(applyViewport(page,{width:1024,height:768,mobilePlatform:'ios'}),/requires mobile/);
  await applyViewport(page,{width:1200,height:800});
  assert.equal(calls.at(-1)[1].preset,'reset');
});
