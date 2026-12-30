import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPERVISOR_PATH = resolve(dirname(fileURLToPath(import.meta.url)), 'supervisor.mjs');

async function switchDirLink(targetPath, linkPath) {
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const tmp = `${linkPath}.tmp-${suffix}`;
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(targetPath, tmp, linkType);
  try {
    await rename(tmp, linkPath);
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EACCES'].includes(err.code)) {
      const backup = `${linkPath}.old-${suffix}`;
      await rename(linkPath, backup);
      await rename(tmp, linkPath);
      await rm(backup, { recursive: true, force: true }).catch(() => {});
      return;
    }
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function makeMockWorkerScript(version, tools) {
  return `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'demo', version: ${JSON.stringify(version)} },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: ${JSON.stringify(tools)} },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    const respond = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid, tool: msg.params?.name }) }],
        },
      }) + '\\n');
    };
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
  }
});
`;
}

function createJsonRpcClient(child) {
  let seq = 0;
  let buffer = '';
  const pending = new Map();
  const notifications = [];

  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined) {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message));
          else entry.resolve(msg.result);
        }
      } else {
        notifications.push(msg);
      }
    }
  });

  return {
    notifications,
    request(method, params) {
      const id = ++seq;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`RPC '${method}' timed out`));
        }, 10_000);
        timer.unref?.();
        pending.set(id, {
          resolve: val => { clearTimeout(timer); resolvePromise(val); },
          reject: err => { clearTimeout(timer); rejectPromise(err); },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`);
    },
  };
}

test('aap mcp serve aap answers stdio requests and exits on EOF', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-serve-'));
  const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
  const child = spawn(process.execPath, [cli, 'mcp', 'serve', 'aap'], {
    windowsHide: true,
    env: { ...process.env, AAP_MCP_ROOT: dirname(SUPERVISOR_PATH), AAP_DATA_DIR: dir },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  const rpc = createJsonRpcClient(child);
  const hello = await Promise.race([
    rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    closed.then(() => assert.fail('Hub exited before initialization')),
  ]);
  assert.equal(hello.serverInfo.name, 'aap_exoskeleton');
  rpc.notify('notifications/initialized');
  assert.ok((await rpc.request('tools/list', {})).tools.some(tool => tool.name === 'browser_task'));
  child.stdin.end();
  assert.equal((await closed)[0], 0);
});

test('MCP Supervisor：不断开 stdio 连接自动热切新版代码、推送 tools/list_changed 且保护在途请求', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mcp-supervisor-'));
  const v1Dir = join(workDir, 'snap-v1');
  const v2Dir = join(workDir, 'snap-v2');
  const currentRoot = join(workDir, 'current-mcp');
  const currentServerDir = join(currentRoot, 'demo');
  const generationFile = join(currentRoot, '.generation');

  await mkdir(v1Dir, { recursive: true });
  await mkdir(v2Dir, { recursive: true });
  await mkdir(currentRoot, { recursive: true });

  await writeFile(join(v1Dir, 'server.mjs'), makeMockWorkerScript('v1', [{ name: 'ping', description: 'v1 ping' }]));
  await writeFile(join(v2Dir, 'server.mjs'), makeMockWorkerScript('v2', [
    { name: 'ping', description: 'v2 ping' },
    { name: 'pong', description: 'v2 new tool' },
  ]));
  await switchDirLink(v1Dir, currentServerDir);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'demo_mcp', join(currentServerDir, 'server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AAP_DATA_DIR: workDir, AAP_MCP_GENERATION_FILE: generationFile },
  });

  try {
    const rpc = createJsonRpcClient(child);
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.version, 'v1');
    rpc.notify('notifications/initialized');

    const toolsV1 = await rpc.request('tools/list', {});
    assert.deepEqual(toolsV1.tools.map(t => t.name), ['ping']);

    const call1 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const payload1 = JSON.parse(call1.content[0].text);
    assert.equal(payload1.version, 'v1');

    // 场景 1：在途请求保护（Drain-then-Reload）
    // 发起一个 300ms 耗时请求，期间切换 current 指针到 v2 并写新 .generation
    const slowPromise = rpc.request('tools/call', { name: 'ping', arguments: { delayMs: 300 } });
    await new Promise(r => setTimeout(r, 60));
    await switchDirLink(v2Dir, currentServerDir);
    await writeFile(generationFile, JSON.stringify({ release: 'v2', generation: 'gen-2' }));

    // 正在执行的 v1 请求必须完整返回，不被中断
    const slowRes = await slowPromise;
    const slowPayload = JSON.parse(slowRes.content[0].text);
    assert.equal(slowPayload.version, 'v1');
    assert.equal(slowPayload.pid, payload1.pid);

    // 场景 2：下一次调用在同一条不断开的 stdio 连接上自动热切到 v2
    const call2 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const payload2 = JSON.parse(call2.content[0].text);
    assert.equal(payload2.version, 'v2');
    assert.notEqual(payload2.pid, payload1.pid);

    // 新工具列表同步生效，且客户端收到标准 notifications/tools/list_changed
    const toolsV2 = await rpc.request('tools/list', {});
    assert.deepEqual(toolsV2.tools.map(t => t.name), ['ping', 'pong']);
    assert.ok(
      rpc.notifications.some(n => n.method === 'notifications/tools/list_changed'),
      `expected notifications/tools/list_changed, got: ${JSON.stringify(rpc.notifications)}`,
    );
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('MCP Supervisor 混沌测试：新版启动即崩溃时自动拉黑并回滚至上一稳定版本且 stdio 不断连', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mcp-sup-rollback-'));
  const v1Dir = join(workDir, 'snap-v1');
  const brokenDir = join(workDir, 'snap-broken');
  const currentRoot = join(workDir, 'current-mcp');
  const currentServerDir = join(currentRoot, 'demo');
  const generationFile = join(currentRoot, '.generation');

  await mkdir(v1Dir, { recursive: true });
  await mkdir(brokenDir, { recursive: true });
  await mkdir(currentRoot, { recursive: true });

  await writeFile(join(v1Dir, 'server.mjs'), makeMockWorkerScript('v1-good', [{ name: 'ping', description: 'good' }]));
  await writeFile(join(brokenDir, 'server.mjs'), 'throw new Error("BROKEN_ON_STARTUP");\n');
  await switchDirLink(v1Dir, currentServerDir);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'demo_mcp', join(currentServerDir, 'server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AAP_DATA_DIR: workDir, AAP_MCP_GENERATION_FILE: generationFile },
  });

  try {
    const rpc = createJsonRpcClient(child);
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.version, 'v1-good');
    rpc.notify('notifications/initialized');

    // 切换到坏版本并触发热重载
    await switchDirLink(brokenDir, currentServerDir);
    await writeFile(generationFile, JSON.stringify({ release: 'v2-bad', generation: 'gen-2-bad' }));
    await new Promise(r => setTimeout(r, 400));

    // Supervisor 必须自动拉黑坏指纹并回切到 v1-good，客户端后续调用完全成功
    const callAfter = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const payload = JSON.parse(callAfter.content[0].text);
    assert.equal(payload.version, 'v1-good');
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('MCP Supervisor：1 级入口（hub.mjs）同级 .generation 与 shared/ 变更触发自动热重载', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mcp-sup-hub-'));
  const currentRoot = join(workDir, 'mcp');
  const sharedDir = join(currentRoot, 'shared');
  const generationFile = join(currentRoot, '.generation');
  const hubEntry = join(currentRoot, 'hub.mjs');

  await mkdir(sharedDir, { recursive: true });
  await writeFile(join(sharedDir, 'ver.mjs'), 'export const VER = "hub-v1";\n');
  await writeFile(hubEntry, `
import readline from 'node:readline';
import { VER } from './shared/ver.mjs';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'aap', version: VER } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'ping', description: VER }] },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ version: VER, pid: process.pid }) }] },
    }) + '\\n');
  }
});
`);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'hub-gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'aap', hubEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AAP_DATA_DIR: workDir },
  });

  try {
    const rpc = createJsonRpcClient(child);
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.version, 'hub-v1');
    rpc.notify('notifications/initialized');

    const call1 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const p1 = JSON.parse(call1.content[0].text);
    assert.equal(p1.version, 'hub-v1');

    // 更新 shared/ 并写入同级 .generation（未传 AAP_MCP_GENERATION_FILE，依赖 resolveMcpRoot 正确识别 1 级入口）
    await writeFile(join(sharedDir, 'ver.mjs'), 'export const VER = "hub-v2";\n');
    await writeFile(generationFile, JSON.stringify({ release: 'v2', generation: 'hub-gen-2' }));

    const call2 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const p2 = JSON.parse(call2.content[0].text);
    assert.equal(p2.version, 'hub-v2');
    assert.notEqual(p2.pid, p1.pid);
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('supervisor spins down idle worker and transparently wakes latest version on next request', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-sup-idle-'));
  const v1Dir = join(workDir, 'v1');
  const v2Dir = join(workDir, 'v2');
  const currentLink = join(workDir, 'current');
  const generationFile = join(workDir, '.generation');
  await mkdir(v1Dir, { recursive: true });
  await mkdir(v2Dir, { recursive: true });

  await writeFile(join(v1Dir, 'worker.mjs'), makeMockWorkerScript('1.0.0', [{ name: 'ping', description: 'v1' }]));
  await writeFile(join(v2Dir, 'worker.mjs'), makeMockWorkerScript('2.0.0', [{ name: 'ping', description: 'v2' }]));
  await switchDirLink(v1Dir, currentLink);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'idle-gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'idle_demo', join(currentLink, 'worker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_MCP_GENERATION_FILE: generationFile,
      AAP_MCP_IDLE_SHUTDOWN_MS: '250',
    },
  });

  let stderrBuf = '';
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString('utf8'); });

  try {
    const rpc = createJsonRpcClient(child);
    const initRes = await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.version, '1.0.0');
    rpc.notify('notifications/initialized');

    const call1 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const p1 = JSON.parse(call1.content[0].text);
    assert.equal(p1.version, '1.0.0');

    const deadline = Date.now() + 4000;
    let exited = false;
    while (Date.now() < deadline) {
      try {
        process.kill(p1.pid, 0);
      } catch {
        exited = true;
        break;
      }
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(exited, true, `idle worker pid=${p1.pid} should have exited; stderr=${stderrBuf}`);

    await switchDirLink(v2Dir, currentLink);
    await writeFile(generationFile, JSON.stringify({ release: 'v2', generation: 'idle-gen-2' }));
    await new Promise(r => setTimeout(r, 300));

    const call2 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    const p2 = JSON.parse(call2.content[0].text);
    assert.equal(p2.version, '2.0.0');
    assert.notEqual(p2.pid, p1.pid);
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('MCP Supervisor P0/P1: elicitation response不污染clientInFlight、UTF-8中文分块解析、badFingerprints TTL与崩溃inFlightFailed统计', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-mcp-sup-p0p1-'));
  const v1Dir = join(workDir, 'snap-v1');
  const v2Dir = join(workDir, 'snap-v2');
  const updateHome = join(workDir, 'updates');
  const currentRoot = join(updateHome, 'current', 'mcp');
  await mkdir(currentRoot, { recursive: true });
  const currentLink = join(currentRoot, 'fixture');
  const generationFile = join(currentRoot, '.generation');
  const { checkpoint, recover } = await import('./shared/update-snapshot.mjs');
  const beginSwitch = () => checkpoint(updateHome, {}, new Set(['mcp']));
  const dataDir = join(workDir, 'aap-data');
  await mkdir(v1Dir, { recursive: true });
  await mkdir(v2Dir, { recursive: true });

  // Worker v1: supports elicitation/create round-trip + split UTF-8 Chinese response + intentional crash tool
  await writeFile(join(v1Dir, 'worker.mjs'), `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const waitingElicit = new Map();
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id && waitingElicit.has(msg.id)) {
    const reqId = waitingElicit.get(msg.id);
    waitingElicit.delete(msg.id);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      result: { content: [{ type: 'text', text: JSON.stringify({ version: 'v1', elicitResult: msg.result }) }] },
    }) + '\\n');
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: 'v1' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'elicit' }, { name: 'utf8' }, { name: 'crash' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    if (msg.params?.name === 'elicit') {
      const elicitId = 'srv_elicit_1';
      waitingElicit.set(elicitId, msg.id);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: elicitId, method: 'elicitation/create', params: { message: 'confirm?' } }) + '\\n');
    } else if (msg.params?.name === 'utf8') {
      const fullBuf = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '中文多字节不损坏测试' }] } }) + '\\n', 'utf8');
      // Deliberately split in the middle of a 3-byte Chinese UTF-8 sequence
      const splitAt = fullBuf.indexOf(Buffer.from('中', 'utf8')) + 1;
      process.stdout.write(fullBuf.subarray(0, splitAt));
      setTimeout(() => process.stdout.write(fullBuf.subarray(splitAt)), 15);
    } else if (msg.params?.name === 'crash') {
      setTimeout(() => process.exit(7), 20);
    }
  }
});
`);
  await writeFile(join(v2Dir, 'worker.mjs'), makeMockWorkerScript('v2-reloaded', [{ name: 'ping', description: 'v2' }]));
  await switchDirLink(v1Dir, currentLink);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'p0-gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'elicit_demo', join(currentLink, 'worker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      AAP_DATA_DIR: dataDir,
      AAP_UPDATE_HOME: '', // clients may only inherit the configured entry path
      AAP_MCP_GENERATION_FILE: generationFile,
      AAP_MCP_BAD_FINGERPRINT_TTL_MS: '250',
    },
  });

  try {
    let seq = 0;
    let buf = '';
    const pending = new Map();
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'elicitation/create' && msg.id) {
          // Client sends JSON-RPC Response (no method, has id) back through supervisor
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { confirm: true } } })}\n`);
          continue;
        }
        if (Object.hasOwn(msg, 'id') && msg.id != null) {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message));
            else entry.resolve(msg.result);
          }
        }
      }
    });
    const req = (method, params) => new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); rej(new Error(`timeout ${method}`)); }, 8_000);
      timer.unref?.();
      pending.set(id, {
        resolve: v => { clearTimeout(timer); res(v); },
        reject: e => { clearTimeout(timer); rej(e); },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    const init = { protocolVersion: '2024-11-05', capabilities: { elicitation: {} }, clientInfo: { name: 't', version: '1' } };
    await beginSwitch();
    await assert.rejects(req('initialize', init), /MCP 激活尚未完成/);
    await recover(updateHome);
    await req('initialize', init);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 1. Multi-byte UTF-8 Chinese split across stdout chunks stays intact
    const utf8Res = await req('tools/call', { name: 'utf8', arguments: {} });
    assert.equal(utf8Res.content[0].text, '中文多字节不损坏测试');

    // 2. Elicitation round-trip does NOT leak client Response id into clientInFlight
    const elicitRes = await req('tools/call', { name: 'elicit', arguments: {} });
    const elicitPayload = JSON.parse(elicitRes.content[0].text);
    assert.equal(elicitPayload.elicitResult.action, 'accept');

    // 3. Worker crash mid-request logs inFlightFailed === 1 (not 0) in runtime events
    await assert.rejects(() => req('tools/call', { name: 'crash', arguments: {} }), /exited \(code=7/);
    await new Promise(r => setTimeout(r, 120));
    const { readFile } = await import('node:fs/promises');
    const rtRaw = await readFile(join(dataDir, 'traces', 'runtime', 'events.jsonl'), 'utf8');
    const rtEvents = rtRaw.trim().split('\n').map(l => JSON.parse(l));
    const exitEvt = rtEvents.find(e => e.kind === 'worker_exited' && e.code === 7);
    assert.ok(exitEvt, `expected worker_exited event, got ${rtRaw}`);
    assert.equal(exitEvt.inFlightFailed, 1);

    // 4. Switch to v2 AFTER elicitation: since clientInFlight is empty, hot-reload triggers cleanly!
    await switchDirLink(v2Dir, currentLink);
    await writeFile(generationFile, JSON.stringify({ release: 'v2', generation: 'p0-gen-2' }));
    const afterReload = await req('tools/call', { name: 'ping', arguments: {} });
    assert.equal(JSON.parse(afterReload.content[0].text).version, 'v2-reloaded');

    // 5. badFingerprints TTL: a transiently failing v3 fails once (rolled back to v2), then succeeds on SAME fingerprint after 250ms TTL!
    const v3Dir = join(workDir, 'snap-v3');
    const v3Marker = join(workDir, 'v3-attempts.txt');
    await mkdir(v3Dir, { recursive: true });
    await writeFile(join(v3Dir, 'worker.mjs'), `
import fs from 'node:fs';
import readline from 'node:readline';
const marker = ${JSON.stringify(v3Marker)};
const n = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;
fs.writeFileSync(marker, String(n));
if (n === 1) throw new Error('TRANSIENT_V3_BOOT_FAIL');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: 'v3-ttl-ok' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ version: 'v3-ttl-ok' }) }] } }) + '\\n');
  }
});
`);
    // Stop between the production pointer and generation writes. A request is a
    // deterministic observation point even if the file watcher has not fired.
    const expectStable = async () => {
      const response = await req('tools/call', { name: 'ping', arguments: {} });
      assert.equal(JSON.parse(response.content[0].text).version, 'v2-reloaded');
      await assert.rejects(readFile(v3Marker), { code: 'ENOENT' });
    };
    await beginSwitch();
    await switchDirLink(v3Dir, currentLink);
    await expectStable();
    await recover(updateHome); // interrupted before state.json committed
    await expectStable();

    await beginSwitch();
    await switchDirLink(v3Dir, currentLink);
    await expectStable();
    await writeFile(generationFile, JSON.stringify({ release: 'v3', generation: 'p0-gen-3' }));
    await expectStable();
    await writeFile(join(updateHome, 'state.json'), JSON.stringify({ current: { release: 'v3' } }));
    await recover(updateHome);

    // Immediate call hits rollback to v2 because v3 failed boot #1 and was blacklisted
    const rolledBack = await req('tools/call', { name: 'ping', arguments: {} });
    assert.equal(JSON.parse(rolledBack.content[0].text).version, 'v2-reloaded');
    assert.equal(await readFile(v3Marker, 'utf8'), '1', 'the first failed worker must stay quarantined');
    // Wait for 250ms badFingerprints TTL to expire, then call again -> v3 is retried and succeeds!
    await new Promise(r => setTimeout(r, 350));
    const afterTtl = await req('tools/call', { name: 'ping', arguments: {} });
    assert.equal(JSON.parse(afterTtl.content[0].text).version, 'v3-ttl-ok');
    assert.equal(await readFile(v3Marker, 'utf8'), '2', 'retry the same worker exactly once after expiry');
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('MCP Supervisor crash-loop rollback triggers even when bad version passes initialize handshake', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-sup-crashloop-'));
  const v1Dir = join(workDir, 'snap-v1');
  const v2BadDir = join(workDir, 'snap-v2-crash-on-call');
  const currentLink = join(workDir, 'current');
  const generationFile = join(workDir, '.generation');
  await mkdir(v1Dir, { recursive: true });
  await mkdir(v2BadDir, { recursive: true });

  await writeFile(join(v1Dir, 'worker.mjs'), makeMockWorkerScript('v1-stable', [{ name: 'ping', description: 'v1' }]));
  // v2 passes initialize & tools/list cleanly, then crashes on tools/call!
  await writeFile(join(v2BadDir, 'worker.mjs'), `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: 'v2-crash' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.exit(9);
  }
});
`);
  await switchDirLink(v1Dir, currentLink);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'cl-gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'crashloop_demo', join(currentLink, 'worker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AAP_DATA_DIR: workDir, AAP_MCP_GENERATION_FILE: generationFile },
  });
  try {
    const rpc = createJsonRpcClient(child);
    await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    rpc.notify('notifications/initialized');
    const ok1 = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    assert.equal(JSON.parse(ok1.content[0].text).version, 'v1-stable');

    // Reload into v2 (passes initialize handshake, crashes on every tools/call)
    await switchDirLink(v2BadDir, currentLink);
    await writeFile(generationFile, JSON.stringify({ release: 'v2-bad', generation: 'cl-gen-2' }));
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => rpc.request('tools/call', { name: 'ping', arguments: {} }), /exited \(code=9/);
    }
    // 4th call must automatically roll back to v1-stable because v2 was never promoted to lastGoodTarget!
    const recovered = await rpc.request('tools/call', { name: 'ping', arguments: {} });
    assert.equal(JSON.parse(recovered.content[0].text).version, 'v1-stable');
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('supervisor defers idle worker spindown while resident tab session lease is active and resumes once released', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-sup-lease-'));
  const v1Dir = join(workDir, 'v1');
  const currentLink = join(workDir, 'current');
  const generationFile = join(workDir, '.generation');
  await mkdir(v1Dir, { recursive: true });
  await writeFile(join(v1Dir, 'worker.mjs'), `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'lease_demo', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'hold' }, { name: 'release' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    if (msg.params?.name === 'hold') {
      const ttlMs = Number(msg.params?.arguments?.ttlMs) || 1200;
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/aap/session_lease',
        params: { activeCount: 1, busyCount: 0, maxExpiresAt: Date.now() + ttlMs },
      }) + '\\n');
    } else if (msg.params?.name === 'release') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/aap/session_lease',
        params: { activeCount: 0, busyCount: 0, maxExpiresAt: 0 },
      }) + '\\n');
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, supervised: process.env.AAP_MCP_SUPERVISED }) }] },
    }) + '\\n');
  }
});
`);
  await switchDirLink(v1Dir, currentLink);
  await writeFile(generationFile, JSON.stringify({ release: 'v1', generation: 'lease-gen-1' }));

  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'lease_demo', join(currentLink, 'worker.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_MCP_GENERATION_FILE: generationFile,
      AAP_MCP_IDLE_SHUTDOWN_MS: '250',
    },
  });

  try {
    const rpc = createJsonRpcClient(child);
    await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    rpc.notify('notifications/initialized');

    const holdRes = await rpc.request('tools/call', { name: 'hold', arguments: { ttlMs: 1200 } });
    const info = JSON.parse(holdRes.content[0].text);
    assert.equal(info.supervised, '1');
    // 内部租约通知必须被 Supervisor 消费，绝不泄漏给外部客户端
    assert.equal(rpc.notifications.some(n => n.method === 'notifications/aap/session_lease'), false);

    // 超过 idleShutdown (250ms) 但在租约期 (1200ms) 内：worker 必须继续存活
    await new Promise(r => setTimeout(r, 550));
    let stillAlive = true;
    try { process.kill(info.pid, 0); } catch { stillAlive = false; }
    assert.equal(stillAlive, true, 'worker must stay alive while resident session lease has not expired');

    // 释放租约后，应在 idleShutdown (250ms) 后恢复正常自动休眠
    const relRes = await rpc.request('tools/call', { name: 'release', arguments: {} });
    assert.equal(JSON.parse(relRes.content[0].text).pid, info.pid);
    const deadline = Date.now() + 3000;
    let exited = false;
    while (Date.now() < deadline) {
      try { process.kill(info.pid, 0); } catch { exited = true; break; }
      await new Promise(r => setTimeout(r, 60));
    }
    assert.equal(exited, true, 'worker should spin down after resident session lease is released');
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise(resolveExit => {
      if (child.exitCode !== null) return resolveExit();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 3000);
      t.unref?.();
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('managed Hub retains the live worker on failure and isolates overlapping activations', async t => {
  const home = await mkdtemp(join(tmpdir(), 'aap-sup-overlap-'));
  const root = join(home, 'current', 'mcp');
  const hub = join(root, 'hub.mjs');
  const generation = join(root, '.generation');
  const marker = join(home, 'unexpected-boot');
  await mkdir(join(root, 'shared'), { recursive: true });
  // On shutdown, simulate a second updater entering its commit phase. The
  // supervisor has already sampled v2 and must not launch the uncommitted v3.
  const pending = join(home, '.activation');
  const next = "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'bad');" +
    makeMockWorkerScript('uncommitted', []);
  await writeFile(hub, makeMockWorkerScript('v1', []) + `
import fs from 'node:fs';
function overlap() {
  if (!fs.existsSync(${JSON.stringify(join(home, 'arm'))})) process.exit(0);
  fs.mkdirSync(${JSON.stringify(pending)}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(join(pending, 'pending.json'))}, JSON.stringify({ paths: ['current/mcp'] }));
  fs.writeFileSync(${JSON.stringify(hub)}, ${JSON.stringify(next)});
  process.exit(0);
}
process.once('SIGTERM', overlap);
process.stdin.once('end', overlap);
`);
  await writeFile(generation, 'v1');
  const env = { ...process.env, AAP_DATA_DIR: join(home, 'isolated-data') };
  delete env.AAP_UPDATE_HOME;
  delete env.AAP_MCP_GENERATION_FILE;
  const child = spawn(process.execPath, [SUPERVISOR_PATH, 'aap', hub], { env, windowsHide: true, stdio: 'pipe' });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      await new Promise(done => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        child.once('exit', () => { clearTimeout(timer); done(); });
        child.stdin.end();
      });
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const rpc = createJsonRpcClient(child);
  assert.equal((await rpc.request('initialize', {})).serverInfo.version, 'v1');
  await rpc.request('tools/list', {});
  const preSwitch = JSON.parse((await rpc.request('tools/call', { name: 'ping' })).content[0].text);
  await writeFile(hub, 'process.exit(9)');
  await writeFile(generation, 'bad');
  for (let i = 0; i < 2; i++) {
    const fallback = JSON.parse((await rpc.request('tools/call', { name: 'ping' })).content[0].text);
    assert.equal(fallback.version, 'v1');
    assert.equal(fallback.pid, preSwitch.pid, 'a mutable path cannot restore the previous Hub');
  }
  const failList = makeMockWorkerScript('bad-list', []).replace(
    "if (msg.method === 'tools/list') {", "if (msg.method === 'tools/list') { process.exit(9);");
  await writeFile(hub, failList);
  await writeFile(generation, 'bad-list');
  const afterFailedList = await rpc.request('tools/call', { name: 'ping' });
  assert.equal(JSON.parse(afterFailedList.content[0].text).pid, preSwitch.pid);

  const candidate = makeMockWorkerScript('v2', [{ name: 'new-tool' }]);
  const interrupted = "import fs from 'node:fs';\n" + candidate.replace(
    "if (msg.method === 'tools/list') {", `if (msg.method === 'tools/list') {
      fs.mkdirSync(${JSON.stringify(pending)}, { recursive: true });
      fs.writeFileSync(${JSON.stringify(join(pending, 'pending.json'))}, JSON.stringify({ paths: ['current/mcp'] }));
    `);
  await writeFile(hub, interrupted);
  await writeFile(generation, 'interrupted-list');
  const afterInterruptedList = await rpc.request('tools/call', { name: 'ping' });
  assert.equal(JSON.parse(afterInterruptedList.content[0].text).pid, preSwitch.pid);
  assert.equal(rpc.notifications.length, 0);
  await rm(pending, { recursive: true });
  await writeFile(join(home, 'arm'), '1');
  await writeFile(hub, candidate);
  await writeFile(generation, 'v2');
  const switched = await rpc.request('tools/call', { name: 'ping' });
  assert.equal(JSON.parse(switched.content[0].text).version, 'v2');
  assert.deepEqual(rpc.notifications.map(n => n.method), ['notifications/tools/list_changed']);
  const { readFile } = await import('node:fs/promises');
  assert.match(await readFile(join(pending, 'pending.json'), 'utf8'), /current\/mcp/);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await writeFile(hub, candidate);
  await rm(pending, { recursive: true });
  const call = await rpc.request('tools/call', { name: 'ping' });
  assert.equal(JSON.parse(call.content[0].text).version, 'v2');
});
