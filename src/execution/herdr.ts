import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import type { ExecutionBackend } from '@aap/core';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { jsonObject, type StepOptions } from './step-contract.ts';

const replySchema = Type.Object({
  jsonrpc: Type.Literal('2.0'),
  id: Type.Literal(1),
  result: Type.Optional(Type.Unknown()),
  error: Type.Optional(Type.Object({
    code: Type.Integer(), data: Type.Optional(Type.Object({ kind: Type.Optional(Type.String()) })),
  })),
});
const discovery = Type.Object({ methods: Type.Array(Type.Object({ name: Type.String() })) });
const outcome = Type.Object({
  code: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  stdout: Type.String(),
  stderr: Type.String(),
  timed_out: Type.Boolean(),
  truncated: Type.Boolean(),
});

function call(endpoint: string, method: string, params: object, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const client = createConnection(endpoint);
    const abort = () => client.destroy(signal.reason instanceof Error ? signal.reason : new Error('执行已取消。'));
    let frame = '';
    signal.addEventListener('abort', abort, { once: true });
    client.setEncoding('utf8');
    client.once('connect', () => client.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
    client.once('error', reject);
    client.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Herdr Core 未返回执行回执。'));
    });
    client.on('data', (chunk: string) => {
      frame += chunk;
      if (frame.length > 2 * 1024 * 1024) {
        client.destroy(new Error('Herdr 回执超出平台限制。'));
        return;
      }
      const end = frame.indexOf('\n');
      if (end < 0) return;
      try {
        const reply: unknown = JSON.parse(frame.slice(0, end));
        if (!Check(replySchema, reply) || ('result' in reply) === ('error' in reply)) {
          throw new Error('Herdr Core 返回了无效回执。');
        }
        if (reply.error) throw new Error(`Herdr Core 拒绝执行（${reply.error.data?.kind ?? reply.error.code}）。`);
        resolve(reply.result);
        client.end();
      } catch (error) {
        reject(error);
        client.destroy();
      }
    });
  });
}

export async function herdrBackend(
  endpoint: string,
  runner: string,
  options: StepOptions,
): Promise<ExecutionBackend> {
  if (!isAbsolute(endpoint)) throw new Error('AAP_HERDR_ENDPOINT 须为本机命名管道或 Unix socket 的绝对地址。');
  const schema = await call(endpoint, 'rpc.discover', {}, AbortSignal.timeout(5000));
  if (!Check(discovery, schema) || !schema.methods.some(method => method.name === 'machine.exec')) {
    throw new Error('当前 Herdr Core 没有可用的 machine.exec 接口。');
  }
  return {
    id: 'herdr',
    async execute(claim, signal) {
      // Core owns the child process and ends it when this RPC connection is cancelled.
      const result = await call(endpoint, 'machine.exec', {
        argv: [process.execPath, runner],
        input: Buffer.from(JSON.stringify({ claim, options }), 'utf8').toString('base64'),
        timeout: 175,
      }, AbortSignal.any([signal, AbortSignal.timeout(180000)]));
      if (!Check(outcome, result)) throw new Error('Herdr 执行回执的字段不完整。');
      if (result.timed_out || result.truncated) throw new Error('Herdr 步骤超时或回执过长。');
      if (result.code !== 0) {
        const reason = Buffer.from(result.stderr, 'base64').toString('utf8').trim().split(/\r?\n/).at(-1)?.slice(0, 400);
        throw new Error(reason || `Herdr 步骤退出（${result.code ?? '无退出码'}）。`);
      }
      const output: unknown = JSON.parse(Buffer.from(result.stdout, 'base64').toString('utf8'));
      if (!Check(jsonObject, output)) throw new Error('步骤返回了无效的 JSON 产物。');
      return output;
    },
  };
}
