import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

// A SharedWorker is handled only if Chrome reports its child session. Its internal fetches are outside lane coverage.
const workerTypes = new Set(['worker', 'shared_worker', 'service_worker']);
const workerAutoAttach = {
  autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
  filter: [{ type: 'worker' }, { exclude: true }],
};

// Apply headers on Stagehand's own worker session before it can resume the worker.
function bridgeWorkers(stagehand, chrome, headers) {
  const pending = new Map();
  const attached = new Set();
  let nextId = 0;
  const close = () => {
    chrome.terminate();
    stagehand.terminate();
    for (const { reject } of pending.values()) reject(new Error('Isolated browser disconnected.'));
    pending.clear();
    attached.clear();
  };
  const send = (sessionId, method, params) => {
    const id = --nextId;
    const command = Promise.withResolvers();
    pending.set(id, command);
    chrome.send(JSON.stringify({ id, sessionId, method, params }));
    return command.promise;
  };
  for (const socket of [stagehand, chrome]) {
    socket.once('error', close);
    socket.once('close', close);
  }
  stagehand.on('message', message => {
    if (chrome.readyState === WebSocket.OPEN) chrome.send(message, { binary: false });
    else close();
  });
  chrome.on('message', message => {
    const { id, method, params, error, result } = JSON.parse(message);
    if (id < 0) {
      const command = pending.get(id);
      pending.delete(id);
      if (error) command?.reject(new Error(error.message));
      else command?.resolve(result);
      return;
    }
    if (method === 'Target.detachedFromTarget') attached.delete(params.sessionId);
    const sendEvent = () => {
      if (stagehand.readyState === WebSocket.OPEN) stagehand.send(message, { binary: false });
    };
    if (method !== 'Target.attachedToTarget' || !workerTypes.has(params.targetInfo.type)
        || params.targetInfo.url.startsWith('chrome-extension:')) {
      sendEvent();
      return;
    }
    const { sessionId, targetInfo, waitingForDebugger } = params;
    attached.add(sessionId);
    void (async () => {
      if (targetInfo.type === 'service_worker' && waitingForDebugger) {
        // Queue the headers before Stagehand resumes the target. Chrome can defer the Network replies until then.
        const networkReady = Promise.all([
          send(sessionId, 'Network.enable', {}),
          send(sessionId, 'Network.setExtraHTTPHeaders', { headers }),
        ]);
        sendEvent();
        await networkReady;
        return;
      }
      await send(sessionId, 'Network.enable', {});
      await send(sessionId, 'Network.setExtraHTTPHeaders', { headers });
      if (targetInfo.type === 'worker') await send(sessionId, 'Target.setAutoAttach', workerAutoAttach);
      if (waitingForDebugger && attached.has(sessionId)) await send(sessionId, 'Runtime.runIfWaitingForDebugger', {});
      if (attached.has(sessionId)) sendEvent();
    })().catch(error => {
      if (attached.has(sessionId) && !/No session with given id|Target closed/i.test(error.message)) close();
    });
  });
}

export async function createIsolatedLaneRelay(cdpUrl, headers) {
  const response = await fetch(new URL('/json/version', cdpUrl), { signal: AbortSignal.timeout(5000) });
  const { webSocketDebuggerUrl } = await response.json();
  const path = '/' + randomUUID();
  const server = createServer((_req, res) => res.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true });
  let upstream;
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== path || upstream) {
      socket.destroy();
      return;
    }
    upstream = new WebSocket(webSocketDebuggerUrl, { handshakeTimeout: 5000 });
    upstream.once('error', () => socket.destroy());
    socket.once('close', () => upstream.terminate());
    upstream.once('open', () => sockets.handleUpgrade(req, socket, head, client => bridgeWorkers(client, upstream, headers)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'ws://127.0.0.1:' + server.address().port + path,
    async closeBrowser() {
      const chrome = new WebSocket(webSocketDebuggerUrl, { handshakeTimeout: 2000 });
      try {
        await once(chrome, 'open');
        const closed = once(chrome, 'close', { signal: AbortSignal.timeout(3000) });
        chrome.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        await closed;
      } finally {
        chrome.terminate();
      }
    },
    close() {
      upstream?.terminate();
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}
