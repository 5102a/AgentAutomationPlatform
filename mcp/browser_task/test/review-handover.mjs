import { once } from 'node:events';
import { createServer } from 'node:http';
import { runInProcessBrowserAgent } from '../browser-agent-loop.mjs';
import { createStagehandPairedBrowser } from '../stagehand-paired-browser.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { attachControl } from '../control.mjs';
import { runBrowserBatch } from '../browser-batch.mjs';
import { createHumanizeController } from '../humanize.mjs';

// Requires a disposable, visible paired fixture. The raw transport is deliberately
// captured before attachment so that the second input stream bypasses AAP attribution.
export async function exerciseHandover(session, trace, newSession) {
  const page = session.page;
  const raw = page.mainSession.send.bind(page.mainSession);
  const signal = AbortSignal.timeout(60000);
  const evidence = {};
  const { x, y } = await page.evaluate(() => {
    if (document.visibilityState !== 'visible') throw new Error('Visible task tab required');
    const rect = document.querySelector('#target').getBoundingClientRect();
    document.querySelector('#field').focus();
    return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
  });
  const options = { trace, signal };
  let control = await attachControl(page, options);
  const mouse = (send, type, extra) => send('Input.dispatchMouseEvent', { type, x, y, ...extra });
  const click = async (send, beforePress) => {
    const point = await page.evaluate(() => {
      const target = document.querySelector('#target');
      target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const rect = target.getBoundingClientRect();
      return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
    });
    beforePress?.();
    await mouse(send, 'mousePressed', { ...point, button: 'left', buttons: 1, clickCount: 1 });
    await mouse(send, 'mouseReleased', { ...point, button: 'left', buttons: 0, clickCount: 1 });
  };
  try {
    const humanize = createHumanizeController(page, 'natural', { signal });
    await humanize.typeViaCdp('abc中文');
    evidence.nativeDrag = await exerciseNativeDrag(page, humanize, control);
    await click(page.sendCDP.bind(page));
    await control.check();
    assert.equal(control.status().epoch, 0);
    evidence.own = { ...control.status(), value: await page.evaluate(() => document.querySelector('#field').value) };
    await click(raw);
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.click = control.status();
    await assert.rejects(humanize.typeViaCdp('blocked'), /TAKEOVER/);
    await page.evaluate(() => document.querySelector('#field').focus());
    await raw('Input.insertText', { text: 'H' });
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.input = control.status();
    const started = performance.now();
    const value = await control.recover(() => page.evaluate(() => document.querySelector('#field').value));
    assert.ok(value.includes('H') && !value.includes('blocked'));
    const waitedMs = Math.round(performance.now() - started);
    assert.ok(waitedMs >= 2900);
    evidence.recovered = { ...control.status(), waitedMs, value };
    let stepCount = 0;
    const batch = runBrowserBatch(page, [
      { op: 'wait', ms: 40 }, { op: 'fill', selector: '#field', value: 'blocked' },
    ], page.url(), signal, { session, humanize, onStep: async ({ ok }) => {
      if (!ok) return;
      stepCount++;
      await mouse(raw, 'mouseWheel', { deltaX: 0, deltaY: 36 });
      await delay(120);
    } });
    await assert.rejects(batch, /TAKEOVER/);
    assert.equal(stepCount, 1);
    assert.equal(await page.evaluate(() => document.querySelector('#field').value), value);
    evidence.wheelBatch = { ...control.status(), stepCount };
    control.uncertain();
    await assert.rejects(control.recover(() => assert.fail()), /RECONCILE_REQUIRED/);
    evidence.unknownBlocked = true;
    await control.close();
    control = await attachControl(page, { ...options, protectedTask: true });
    // Drive a continuous sweep independently of native host reply latency.
    const moves = [];
    for (let i = 0; i < 10; i++) {
      moves.push(mouse(raw, 'mouseMoved', { x: x + 4 * i }));
      await delay(30);
    }
    await Promise.all(moves);
    await delay(50);
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.motion = control.status();
    await assert.rejects(control.recover(() => assert.fail()), /RECONCILE_REQUIRED/);
    evidence.protectedBlocked = true;
    await control.close();
    control = await attachControl(page, options);
    await page.evaluate(() => document.documentElement.setAttribute('data-aap-annotation-lock', 'true'));
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.annotation = control.status();
    assert.equal(evidence.annotation.state, 'locked');
    await page.evaluate(() => document.documentElement.removeAttribute('data-aap-annotation-lock'));
    control.command('pause');
    await delay(3100);
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.lock = control.status();
    assert.equal(evidence.lock.state, 'locked');
    await raw('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 9, code: 'KeyX', key: 'X', windowsVirtualKeyCode: 88 });
    await raw('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 9, code: 'KeyX', key: 'X', windowsVirtualKeyCode: 88 });
    await assert.rejects(control.check(), /STOPPED/);
    evidence.stop = control.command('resume');
    assert.equal(evidence.stop.state, 'stopped');
    await control.close();
    const humanClick = beforePress => click(raw, beforePress);
    evidence.cancelHeld = await exerciseHeldInput(page, humanClick, options);
    evidence.stalePlan = await exerciseStalePlan(session, humanClick, options);
    evidence.accountChangeBlocked = await exerciseChangedIdentity(page, humanClick, options, 'account');
    evidence.authBlocked = await exerciseChangedIdentity(page, humanClick, options, 'auth');
    // Deliberately omit the event stream; the controller must still see input by polling.
    control = await attachControl({ evaluate: page.evaluate.bind(page) }, options);
    await humanClick();
    assert.equal(control.status().state, 'active');
    await assert.rejects(control.check(), /TAKEOVER/);
    evidence.pollOnly = control.status();
    await control.close();
    evidence.detection = await measureDetection(page, humanClick, options);
    if (newSession) {
      control = await attachControl(page, options);
      const other = await newSession();
      try {
        const point = await other.page.evaluate(() => {
          if (document.visibilityState !== 'visible') throw new Error('Second fixture tab must be visible');
          const rect = document.querySelector('#target').getBoundingClientRect();
          document.querySelector('#status').textContent = 'Pending';
          return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
        });
        await click((method, params) => other.page.sendCDP(method, { ...params, ...point }));
        const status = await other.page.evaluate(() => document.querySelector('#status').textContent);
        assert.match(status, /Accepted/);
        await control.check();
        assert.equal(control.status().epoch, 0);
        evidence.otherTab = { ...control.status(), status };
      } finally {
        await other.finish(false);
      }
    }
    return evidence;
  } finally {
    await control.close();
    await page.evaluate(() => document.documentElement.removeAttribute('data-aap-annotation-lock')).catch(() => {});
  }
}

// The first response contains a valid write. If the L2 loop consumes that stale
// response, either onToolUse or the button counter exposes the duplicate.
async function exerciseStalePlan(session, click, options) {
  const page = session.page;
  const browser = createStagehandPairedBrowser({
    startUrl: page.url(), reusedSession: session, trace: options.trace,
    allowBatch: true, onFinishSession: async () => ({ status: 'kept' }),
  }, options.signal);
  let rounds = 0, toolUses = 0, fresh = false, serverError;
  const gateway = createServer(async (req, res) => {
    try {
      const request = JSON.parse(await new Response(req).text());
      rounds++;
      if (rounds === 1) {
        assert.ok(request.tools.some(t => t.name === 'mcp__stagehand__batch'));
        await click();
      } else {
        const messages = JSON.stringify(request.messages);
        fresh = messages.includes('Accepted') && messages.includes('Fresh snapshot') && !messages.includes('stale-write');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      emit('message_start', { message: { model: 'fixture', usage: { input_tokens: 10 } } });
      if (rounds === 1) {
        emit('content_block_start', { index: 0, content_block: {
          type: 'tool_use', id: 'stale-write', name: 'mcp__stagehand__batch', input: {},
        } });
        emit('content_block_delta', { index: 0, delta: {
          type: 'input_json_delta', partial_json: JSON.stringify({ steps: [{ op: 'click', selector: '#target' }] }),
        } });
      } else {
        emit('content_block_start', { index: 0, content_block: {
          type: 'text', text: JSON.stringify({ completed: fresh, answer: fresh ? 'Accepted' : 'missing receipt', sources: [] }),
        } });
      }
      emit('content_block_stop', { index: 0 });
      emit('message_delta', { delta: { stop_reason: rounds === 1 ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 20 } });
      emit('message_stop', {});
      res.end();
    } catch (error) {
      serverError = error;
      res.writeHead(400).end();
    }
  });
  try {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    await page.evaluate(() => {
      const target = document.querySelector('#target');
      const status = document.querySelector('#status');
      status.textContent = 'Pending';
      const fixture = { count: 0 };
      fixture.hit = () => { fixture.count++; };
      target.addEventListener('click', fixture.hit, true);
      window.__aapHandoverCounter = fixture;
    });
    const initial = await browser.bootstrap();
    const result = await runInProcessBrowserAgent({
      mcpServer: browser.server, control: browser.control,
      gatewayUrl: 'http://127.0.0.1:' + gateway.address().port + '/v1/messages',
      protocol: 'anthropic', model: 'fixture', authToken: 'fixture',
      systemPrompt: 'Complete once. Avoid duplicate actions.',
      initialPrompt: 'Click #target once and report the status.\n' + initial.formattedTree,
      allowedTools: ['mcp__stagehand__batch'], maxTurns: 3, signal: options.signal,
      onToolUse: () => { toolUses++; },
    });
    const receipt = await page.evaluate(() => ({
      clicks: window.__aapHandoverCounter.count,
      status: document.querySelector('#status').textContent.trim(),
    }));
    assert.equal(rounds, 2);
    assert.equal(toolUses, 0);
    assert.equal(receipt.clicks, 1);
    assert.match(receipt.status, /Accepted/);
    assert.ok(fresh, 'Second model request must contain the refreshed receipt, without the stale plan');
    assert.equal(JSON.parse(result.result).answer, 'Accepted');
    return { rounds, toolUses, fresh, ...receipt, control: browser.control.status() };
  } catch (error) {
    throw serverError ?? error;
  } finally {
    gateway.close();
    gateway.closeAllConnections();
    await browser.finish();
    await page.evaluate(() => {
      if (!window.__aapHandoverCounter) return;
      document.querySelector('#target').removeEventListener('click', window.__aapHandoverCounter.hit, true);
      delete window.__aapHandoverCounter;
    });
  }
}

async function measureDetection(page, click, options) {
  const samples = [];
  let notifications = 0;
  for (let i = 0; i < 20; i++) {
    const control = await attachControl(page, options);
    try {
      let started;
      await click(() => { started = performance.now(); });
      if (control.status().state === 'active') await assert.rejects(control.check(), /TAKEOVER/);
      else notifications++;
      assert.equal(control.status().state, 'paused');
      samples.push(Math.round((performance.now() - started) * 10) / 10);
    } finally {
      await control.close();
    }
  }
  samples.sort((a, b) => a - b);
  return { count: samples.length, notifications, p95Ms: samples[18], maxMs: samples.at(-1), samplesMs: samples };
}

async function exerciseChangedIdentity(page, click, options, kind) {
  const control = await attachControl(page, options);
  try {
    await click();
    await page.evaluate(which => {
      const node = document.createElement(which === 'auth' ? 'input' : 'span');
      if (which === 'auth') node.type = 'password';
      else node.dataset.accountId = 'changed-fixture-account';
      node.id = 'aap-fixture-identity';
      document.body.prepend(node);
    }, kind);
    await assert.rejects(control.recover(() => assert.fail('unexpected replay')), /IDENTITY_OR_AUTH_CHANGED/);
    return true;
  } finally {
    await control.close();
    await page.evaluate(() => document.getElementById('aap-fixture-identity')?.remove());
  }
}

async function exerciseNativeDrag(page, humanize, control) {
  const points = await page.evaluate(() => {
    const center = element => {
      const rect = element.getBoundingClientRect();
      return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
    };
    const source = document.querySelector('#drag');
    const destination = document.querySelector('#drop');
    if (!source || !destination) throw new Error('Fixture requires #drag and #drop');
    const events = [];
    const handler = e => events.push(e.type);
    const types = ['pointerdown', 'dragstart', 'pointercancel', 'drop', 'dragend'];
    for (const type of types) document.addEventListener(type, handler, true);
    window.__aapDragReceipt = () => {
      for (const type of types) document.removeEventListener(type, handler, true);
      delete window.__aapDragReceipt;
      return events;
    };
    return { from: center(source), to: center(destination) };
  });
  const started = performance.now();
  let events, failure;
  try {
    await humanize.dragPath(points.from, points.to);
    await control.check();
  } catch (error) {
    failure = error;
  } finally {
    events = await page.evaluate(() => window.__aapDragReceipt());
  }
  const receipt = { events, ...control.status(), elapsedMs: Math.round(performance.now() - started) };
  if (failure || !events.includes('drop') || !events.includes('dragstart') || receipt.epoch !== 0) {
    throw new Error('Native drag failed: ' + JSON.stringify(receipt), { cause: failure });
  }
  return receipt;
}

async function exerciseHeldInput(page, humanClick, options) {
  const points = await page.evaluate(() => {
    const center = selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
    };
    const events = [];
    const listener = e => {
      events.push(e.type === 'click' ? 'click:' + (e.target.id || e.target.nodeName) + ':' + e.clientX + ',' + e.clientY : e.type);
      if (e.type === 'click') window.dispatchEvent(new CustomEvent('aap-control', { detail: 'resume' }));
    };
    const types = ['click', 'dragstart', 'drop', 'dragend', 'keyup'];
    for (const type of types) document.addEventListener(type, listener, true);
    window.__aapHeldReceipt = () => {
      for (const type of types) document.removeEventListener(type, listener, true);
      delete window.__aapHeldReceipt;
      return events;
    };
    return { button: center('#target'), source: center('#drag'), dest: center('#drop') };
  });
  const mouse = (type, point) => page.sendCDP('Input.dispatchMouseEvent', {
    type, ...point, buttons: 1, button: 'left', clickCount: type === 'mousePressed' ? 1 : 0,
  });
  let control, events;
  try {
    control = await attachControl(page, options);
    control.command('pause');
    await humanClick();
    await assert.rejects(control.check(), /TAKEOVER/);
    assert.equal(control.status().state, 'locked');
    await control.close();
    control = await attachControl(page, options);
    await page.sendCDP('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'ShiftLeft', key: 'Shift', windowsVirtualKeyCode: 16 });
    await mouse('mousePressed', points.button);
    control.command('pause');
    await control.close();
    control = await attachControl(page, options);
    await mouse('mousePressed', points.source);
    for (let step = 1; step <= 8; step++) {
      await mouse('mouseMoved', {
        x: Math.round(points.source.x + (points.dest.x - points.source.x) * step / 8),
        y: Math.round(points.source.y + (points.dest.y - points.source.y) * step / 8),
      });
      await delay(24);
    }
    control.command('stop');
  } finally {
    await control?.close();
    await delay(100);
    events = await page.evaluate(() => window.__aapHeldReceipt());
  }
  assert.equal(events.filter(type => type.startsWith('click:')).length, 1, JSON.stringify(events));
  assert.ok(events[0].startsWith('click:target:'), JSON.stringify(events));
  assert.ok(events.includes('keyup') && events.includes('dragstart') && events.includes('dragend'), JSON.stringify(events));
  assert.ok(!events.includes('drop'), JSON.stringify(events));
  return { events, forgedResumeBlocked: true };
}

// Keep deterministic stale-plan coverage above. This second case also makes the
// configured model act on a new control that is only revealed by the other user.
export async function exerciseLiveHandover(session, config, trace) {
  const { resolveGatewayConfig } = await import('../platform.mjs');
  const { resolveSharedGatewayAuthToken } = await import('../../shared/gateway-auth.mjs');
  const { gatewayUrl, model } = resolveGatewayConfig(config);
  const signal = AbortSignal.timeout(90000);
  const authToken = await resolveSharedGatewayAuthToken({
    config, env: process.env, envKeys: ['AAP_GATEWAY_AUTH_TOKEN'], signal, requireGatewayUrlForEmptyAuth: true,
  });
  const page = session.page;
  const raw = page.mainSession.send.bind(page.mainSession);
  const point = await page.evaluate(() => {
    const first = document.querySelector('#target');
    const status = document.querySelector('#status');
    const receipts = window.__reviewReceipts = [];
    first.addEventListener('click', () => {
      receipts.push('confirmed');
      const next = document.createElement('button');
      next.textContent = 'Finish review';
      next.id = 'complete';
      next.style.cssText = 'position:absolute;left:60px;top:240px;width:170px;height:36px';
      next.onclick = () => { receipts.push('finished'); status.textContent = 'Review complete'; };
      document.body.append(next);
    }, {once:true});
    const r = first.getBoundingClientRect();
    return { x:r.left + r.width/2, y:r.top + r.height/2 };
  });
  const browser = createStagehandPairedBrowser({
    startUrl:page.url(), reusedSession:session, trace, humanize:'natural',
    allowBatch:true, onFinishSession:async()=>({status:'kept'}),
  }, signal);
  const turns = [];
  try {
    const initial = await browser.bootstrap();
    await runInProcessBrowserAgent({
      mcpServer:browser.server, control:browser.control, gatewayUrl, authToken, model, signal,
      systemPrompt:'Use the batch tool for clicks. Never repeat an accepted action. End with JSON {"completed":true,"answer":"visible status","sources":[]}.',
      initialPrompt:'If Waiting, click Confirm (#target) exactly once. When Accepted, click Finish review. Read the final result.\n' + initial.formattedTree,
      allowedTools:['mcp__stagehand__batch','mcp__stagehand__snapshot'], maxTurns:7,
      onModelTurn:async ({turn,plannedTools}) => {
        turns.push({turn,plannedTools});
        if (turn !== 1) return;
        for (const type of ['mousePressed','mouseReleased']) {
          await raw('Input.dispatchMouseEvent',{...point,type,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
        }
      },
    });
    const outcome = await page.evaluate(() => ({
      actions:window.__reviewReceipts, status:document.querySelector('#status').textContent,
    }));
    assert.deepEqual(outcome.actions,['confirmed','finished']);
    assert.equal(outcome.status,'Review complete');
    assert.equal(browser.control.status().reason,'reobserved');
    assert.ok(turns.length >= 2);
    return { ...outcome, turns, control:browser.control.status() };
  } finally {
    await browser.finish();
  }
}
