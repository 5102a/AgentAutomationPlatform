import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { herdrBackend } from '../src/execution/herdr.ts';

test('Herdr JSON-RPC 区分结果、合法错误和非法回执', async () => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'aap-herdr-rpc-'));
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\aap-herdr-rpc-' + randomUUID()
    : join(folder, 'rpc.sock');
  let response: Record<string, unknown> = {};
  const server = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const request = JSON.parse(buffer);
      socket.end(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        ...(request.method === 'rpc.discover' ? { result: { methods: [{ name: 'machine.exec' }] } } : response),
      }) + '\n');
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, resolve);
    });
    const backend = await herdrBackend(endpoint, process.execPath, {
      runRoot: folder, title: 'Herdr 协议回归', artifactDir: folder, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe',
    });
    const execute = () => backend.execute({
      taskId: randomUUID(), stepId: randomUUID(), key: 'summary', capability: 'local.write-summary',
      version: 1, attempt: 1, input: {}, upstreams: {},
    }, AbortSignal.timeout(5000));

    response = { error: { code: -32002, data: { kind: 'busy' } } };
    await assert.rejects(execute(), /Herdr Core 拒绝执行（busy）/);
    response = { error: { code: -32002 } };
    await assert.rejects(execute(), /Herdr Core 拒绝执行（-32002）/);
    response = { result: {}, error: { code: -32002 } };
    await assert.rejects(execute(), /Herdr Core 返回了无效回执/);
    response = {};
    await assert.rejects(execute(), /Herdr Core 返回了无效回执/);
    response = { result: { code: 0, stdout: Buffer.from('{"ok":true}').toString('base64'),
      stderr: '', timed_out: false, truncated: false } };
    assert.deepEqual(await execute(), { ok: true });
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()));
    await rmdir(folder);
  }
});
