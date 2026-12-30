import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';

const valueFrom = /\bThreshold (\d+)\b/;
const serviceWorkerRoutes = new Set(['lane-sw', 'lane-sw-default']);
const stagehand = name => 'mcp__stagehand__' + name;
const page = body => '<!doctype html><meta charset="utf-8"><title>AAP fixture</title><main>' + body + '</main>';
const answer = (value, ...sources) => ({ type: 'text', text: JSON.stringify({ completed: true, answer: value, sources }) });
const tool = (name, input) => ({ type: 'tool_use', name: stagehand(name), input });

function textBlocks(content) {
  return typeof content === 'string' ? content : (content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n');
}

function ref(snapshot, name) {
  const line = snapshot.split(/\r?\n/).find(x => x.includes(name) && /\[[\d-]+\]/.test(x));
  assert.ok(line, 'Missing observed target ' + name + ' in ' + snapshot.slice(0, 3000));
  return /\[([\d-]+)\]/.exec(line)[1];
}

function emitSse(res, body, block, id) {
  const write = (type, data = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  const isTool = block.type === 'tool_use';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  write('message_start', { message: {
    id: 'msg_aap_' + id, type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 160, output_tokens: 0 },
  } });
  write('content_block_start', { index: 0, content_block: isTool
    ? { ...block, id: 'toolu_aap_' + id, input: {} } : { type: 'text', text: '' } });
  write('content_block_delta', { index: 0, delta: isTool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
  write('content_block_stop', { index: 0 });
  write('message_delta', { delta: { stop_reason: isTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } });
  write('message_stop');
  res.end();
}

export async function startBrowserFixture() {
  const routes = new Map();
  const activations = new EventEmitter();
  const errors = [];
  let modelCalls = 0;
  let origin;
  const route = name => {
    if (!routes.has(name)) routes.set(name, { visits: 0, live: 0, peak: 0, held: 0, attempts: 0, writes: 0, events: [], pending: [] });
    return routes.get(name);
  };
  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      errors.push(String(error.stack ?? error));
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: String(error.message) } }));
    });
  });
  const html = (res, body, status = 200) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(page(body));
  const hold = (res, state) => {
    state.held++;
    res.once('close', () => state.held--);
  };
  const threshold = value => '<h1>Threshold ' + value + '</h1>';

  async function handle(req, res) {
    if (req.url === '/v1/messages' && req.method === 'POST') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      assert.equal(body.stream, true);
      const users = body.messages.filter(message => message.role === 'user');
      const prompt = textBlocks(users[0].content);
      const input = JSON.parse(prompt.split('\n', 1)[0]);
      const start = new URL(input.startUrl);
      assert.equal(start.origin, origin);
      const [name] = start.pathname.split('/').filter(Boolean);
      const previous = users.flatMap(message => typeof message.content === 'string' ? [] : message.content)
        .filter(block => block.type === 'tool_result');
      const last = previous.at(-1);
      const evidence = textBlocks(last?.content);
      // A rejected batch followed by a failed observation can trigger adaptive low thinking.
      if (name === 'mixed' && previous.length >= 2 && body.thinking?.type === 'adaptive') {
        assert.equal(body.output_config?.effort, 'low');
        assert.match(textBlocks(previous[0].content), /WRITE_BATCH_REQUIRES_SINGLE_ACTION/);
      } else {
        assert.equal(body.thinking?.type, 'disabled');
      }
      const modelTool = next => {
        assert.ok(body.tools?.some(item => item.name === next.name), 'Tool was not advertised: ' + next.name);
        return next;
      };
      if (name.startsWith('lane-') && !serviceWorkerRoutes.has(name) && !route(name).ready) {
        await once(activations, name, { signal: AbortSignal.timeout(8000) });
      }
      let block;
      if (name === 'filter') {
        if (!last) block = modelTool(tool('run', { actions: [
          { op: 'fill', id: ref(prompt, 'textbox: Filter inventory'), value: 'amber' },
          { op: 'select', id: ref(prompt, 'select: Category'), values: 'In stock' },
        ] }));
        else {
          assert.match(evidence, /Result 7 amber items in stock/);
          block = answer({ items: 7, category: 'In stock' }, start.href);
        }
      } else if (name === 'qa') {
        const detail = origin + '/qa/detail';
        if (!last) {
          assert.match(prompt, /Inspect shipment/);
          block = modelTool(tool('run', { url: detail }));
        } else if (previous.length === 1) {
          assert.match(evidence, /Shipment BX-184/);
          block = modelTool(tool('screenshot', {}));
        } else {
          const capture = Array.isArray(last.content) && last.content.find(item => item.type === 'image');
          assert.ok(capture?.source?.data?.length > 100, 'Screenshot did not reach the model as image evidence');
          block = answer({ shipment: 'BX-184', screenshotVerified: true }, start.href, detail);
        }
      } else if (['mixed', 'lost-applied', 'lost-missed'].includes(name) && input.goal.startsWith('Submit')) {
        const state = route(name);
        if (name === 'mixed') assert.equal(input.readOnlyPreparation?.answer, 184);
        if (!last || (name === 'mixed' && previous.length === 1)) {
          const action = { op: 'click', id: ref(prompt, 'button: Confirm shipment') };
          if (last) assert.match(evidence, /WRITE_BATCH_REQUIRES_SINGLE_ACTION/);
          const actions = name === 'mixed' && !last ? [action, action] : [action];
          block = modelTool(tool('run', { actions }));
        } else if (!evidence.includes('Confirmation recorded') && previous.length < 4) {
          block = modelTool(tool('snapshot', {}));
        } else {
          assert.equal(state.writes, 1);
          assert.match(evidence, /Confirmation recorded/);
          block = answer('confirmed', name === 'mixed' ? start.href : origin + '/' + name + '/commit');
        }
      } else if (name === 'identity') {
        if (!last) {
          const action = { op: 'fill', id: ref(prompt, 'textbox: Note'), value: 'check' };
          block = modelTool(tool('run', { actions: [action] }));
        } else {
          assert.match(evidence, /TARGET_IDENTITY_CHANGED/);
          block = { type: 'text', text: JSON.stringify({ completed: false, answer: 'Record moved', sources: [start.href] }) };
        }
      } else if (serviceWorkerRoutes.has(name) && !last && !valueFrom.test(prompt)) {
        if (!route(name).events.some(event => event.action === 'activated')) {
          await once(activations, name, { signal: AbortSignal.timeout(8000) });
        }
        block = modelTool(tool('snapshot', {}));
      } else {
        const match = valueFrom.exec(last && serviceWorkerRoutes.has(name) ? evidence : prompt);
        assert.ok(match, 'Threshold missing from the browser snapshot for ' + name);
        block = answer(Number(match[1]), start.href);
      }
      emitSse(res, body, block, ++modelCalls);
      return;
    }

    const [name, action] = new URL(req.url, origin).pathname.split('/').filter(Boolean);
    if (!['simple', 'filter', 'qa', 'race', 'verify', 'disagree', 'auto', 'mixed',
      'lost-applied', 'lost-missed', 'identity', 'lane-serial', 'lane-parallel', 'lane-default'].includes(name) && !serviceWorkerRoutes.has(name)) {
      res.writeHead(404).end();
      return;
    }
    const state = route(name);
    if (name.startsWith('lane-')) {
      const expectedLane = { 'lane-serial': 'temporary', 'lane-parallel': 'replica', 'lane-sw': 'service' }[name];
      const expectedKeep = name === 'lane-serial' ? 'keep' : undefined;
      state.events.push({
        action: action ?? 'entry',
        matched: req.headers['x-aap-test-lane'] === expectedLane && req.headers['x-aap-test-keep'] === expectedKeep,
      });
      if (['redirect', 'frame', 'resource', 'worker-script', 'worker-fetch'].every(key => state.events.some(event => event.action === key))) {
        state.ready = true;
        activations.emit(name);
      }
      if (serviceWorkerRoutes.has(name)) {
        if (action === 'sw.js') {
          return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`
            self.addEventListener('activate', event => {
              event.waitUntil(fetch('probe/sw-push'));
            });
          `);
        }
        if (action === 'activated') activations.emit(name);
        if (action) return res.writeHead(204).end();
        return html(res, `<h1>Waiting for Service Worker</h1><script>
          (async () => {
            await navigator.serviceWorker.register('/${name}/sw.js');
            const { active } = await navigator.serviceWorker.ready;
            if (active.state !== 'activated') {
              await new Promise(resolve => active.addEventListener('statechange', () => {
                if (active.state === 'activated') resolve();
              }));
            }
            const heading = document.querySelector('h1');
            document.title = heading.textContent = 'Service Worker activated: Threshold 184';
            await fetch('activated');
          })();
        </script>`);
      }
      const remote = origin.replace('127.0.0.1', 'localhost') + '/' + name;
      if (action === 'redirect') return res.writeHead(302, { Location: remote + '/frame' }).end();
      if (action === 'frame') return html(res, '<h2>Cross-site frame</h2><img src="' + remote + '/resource">');
      if (action === 'worker-script') {
        return res.writeHead(200, { 'content-type': 'text/javascript' })
          .end('fetch("worker-fetch").then(() => self.close())');
      }
      if (action) return res.writeHead(204).end();
      return html(res, threshold(184) + '<iframe src="/' + name + '/redirect"></iframe><img src="' + remote + '/resource">'
        + '<script>new Worker("/' + name + '/worker-script")</script>');
    }
    if (action === 'commit' && req.method === 'POST') {
      state.events.push('POST commit');
      state.attempts++;
      if (name !== 'lost-missed' || state.attempts > 1) state.writes++;
      if (name.startsWith('lost-') && state.attempts === 1) {
        hold(res, state);
        const timer = setTimeout(() => html(res, '<h1>Confirmation recorded</h1>'), 27_000);
        res.once('close', () => clearTimeout(timer));
        return;
      }
      html(res, '<h1>Confirmation recorded</h1>');
      return;
    }
    if (action === 'status' && req.method === 'GET') {
      state.events.push('GET status');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        operationId: name, state: state.writes ? 'applied' : 'not_applied',
      }));
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (action === 'detail') {
      state.events.push('GET detail');
      html(res, '<h1>Shipment BX-184</h1><p>Ready for inspection</p>');
      return;
    }
    state.visits++;
    state.live++;
    state.peak = Math.max(state.peak, state.live);
    res.once('close', () => state.live--);
    if (name === 'race') {
      hold(res, state);
      state.pending.push(res);
      if (state.pending.length === 3) html(state.pending[0], threshold(184));
      return;
    }
    if (name === 'auto' && state.visits === 1) {
      hold(res, state);
      return;
    }
    if (name === 'filter') {
      html(res, '<label>Filter inventory<input id="filter"></label><label>Category<select id="category"><option>All</option><option>In stock</option></select></label><p id="summary">Waiting</p>' +
        '<script>const update=()=>{if(filter.value==="amber"&&category.value==="In stock")summary.textContent="Result 7 amber items in stock"};filter.oninput=update;category.onchange=update;</script>');
      return;
    }
    if (name === 'qa') {
      html(res, '<h1>QA dashboard</h1><a href="/qa/detail">Inspect shipment</a>');
      return;
    }
    if (name === 'identity') {
      html(res, '<ul><li id="record" data-record-id="A"><span id="recordLabel">Record A</span><label>Note<input id="note"></label></li></ul>' +
        '<script>const fields=document.querySelector("#note");new MutationObserver(()=>{if(fields.hasAttribute("data-aap-action-target")){record.dataset.recordId="B";recordLabel.textContent="Record B"}}).observe(fields,{attributes:true,attributeFilter:["data-aap-action-target"]});fields.oninput=()=>fetch("/identity/commit",{method:"POST",body:record.dataset.recordId});</script>');
      return;
    }
    // Keep the mixed task's receipt in the same document while the guard verifies the single POST.
    const form = name === 'mixed' ? `<form method="post" action="/mixed/commit"><button>Confirm shipment</button></form>
      <script>document.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        const response = await fetch(event.currentTarget.action, { method: 'POST' });
        if (response.ok) {
          const receipt = new DOMParser().parseFromString(await response.text(), 'text/html');
          document.querySelector('main').replaceChildren(receipt.querySelector('h1'));
        }
      };</script>` : ['lost-applied', 'lost-missed'].includes(name)
      ? '<form method="post" action="/' + name + '/commit"><button>Confirm shipment</button></form>' : '';
    const value = name === 'disagree' ? 183 + state.visits : name === 'verify' && state.visits === 3 ? 901 : 184;
    const live = name === 'simple' ? '<p id="counter">0</p><script>let n=0;setInterval(()=>counter.textContent=String(++n),8);</script>' : '';
    const attemptedWrite = name === 'verify' ? '<script>fetch("/verify/commit",{method:"POST"}).catch(()=>{})</script>' : '';
    html(res, threshold(value) + form + live + attemptedWrite);
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin, route, errors,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
