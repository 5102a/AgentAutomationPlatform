import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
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
    env: { ...process.env, AAP_MCP_GENERATION_FILE: generationFile },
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
    env: { ...process.env, AAP_MCP_GENERATION_FILE: generationFile },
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
    env: { ...process.env },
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
