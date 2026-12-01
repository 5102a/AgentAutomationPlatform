import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { readJsonSafe } from './update-engine.ts';

const exec = promisify(execFile);
const TIMEOUT_MS = 5_000;

interface ProviderSnapshot {
  instanceId: string;
  enabled: boolean;
  installed: boolean;
  status: string;
  availability?: string;
  auth?: { status?: string };
}

function readProviders(url: URL): Promise<ProviderSnapshot[]> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const fail = () => reject(new Error('T3 实例目录连接中断或超时'));
    const timer = setTimeout(() => { fail(); socket.close(); }, TIMEOUT_MS);
    const cleanup = () => { clearTimeout(timer); socket.close(); };
    socket.addEventListener('error', () => { fail(); cleanup(); });
    socket.addEventListener('close', () => { clearTimeout(timer); fail(); });
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ _tag: 'Request', id: '1', tag: 'server.getConfig', payload: {}, headers: [] }));
      } catch {
        fail();
        cleanup();
      }
    });
    socket.addEventListener('message', event => {
      try {
        const message = JSON.parse(event.data);
        if (message._tag !== 'Exit' || message.requestId !== '1') return;
        if (message.exit?._tag !== 'Success') throw new Error();
        const providers: ProviderSnapshot[] = message.exit.value?.providers;
        if (!Array.isArray(providers) || providers.some(provider =>
          !provider || typeof provider.instanceId !== 'string' || !provider.instanceId
          || typeof provider.enabled !== 'boolean' || typeof provider.installed !== 'boolean'
          || typeof provider.status !== 'string')) throw new Error();
        resolve(providers);
      } catch {
        reject(new Error('T3 实例目录返回无效响应'));
      }
      cleanup();
    });
  });
}

export async function readAvailableT3Instances(
  home: string,
  runtimePath: string,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const runtime = await readJsonSafe<{ origin?: string; serverVersion?: string }>(runtimePath);
  const origin = typeof runtime?.origin === 'string' ? URL.parse(runtime.origin) : null;
  if (!origin || origin.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(origin.hostname)
    || origin.username || origin.password) throw new Error('未找到 T3 本机运行地址');

  const executable = env.AAP_RSI_T3_EXE?.trim() ?? '';
  const entry = env.AAP_RSI_T3_CLI?.trim() ?? '';
  const name = process.platform === 'win32' ? 't3.exe' : 't3';
  const version = typeof runtime?.serverVersion === 'string' ? runtime.serverVersion : '';
  const installed = [
    ...(/^[0-9][\w.-]*$/.test(version) ? [join(home, 'runtime', 'versions', version, name)] : []),
    join(home, 'bin', name),
    join(homedir(), '.t3', 'bin', name),
    ...(env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name)),
  ];
  const configured = isAbsolute(executable) && isAbsolute(entry);
  const cli = configured ? executable : installed.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (!cli) throw new Error('未找到 T3 CLI');

  const run = (args: string[]) => exec(cli, [
    ...(configured ? [entry] : []), 'auth', 'session', ...args, '--base-dir', home,
  ], {
    env: configured ? { ...env, ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' } : env,
    windowsHide: true, timeout: TIMEOUT_MS,
  });
  const issued = await run([
    'issue', '--scope', 'orchestration:read', '--ttl', '1m', '--label', 'AAP doctor', '--json',
  ]).catch(() => { throw new Error('无法创建 T3 短期只读会话'); });
  let session: { sessionId?: string; token?: string } | null;
  try {
    session = JSON.parse(issued.stdout);
  } catch {
    throw new Error('T3 未返回有效会话');
  }
  if (typeof session?.sessionId !== 'string' || !/^[\w-]+$/.test(session.sessionId)) {
    throw new Error('T3 未返回有效会话 ID');
  }
  try {
    if (typeof session.token !== 'string' || !session.token) throw new Error('T3 未返回会话凭据');
    const response = await fetch(new URL('/api/auth/websocket-ticket/rpc', origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${session.token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    }).catch(() => { throw new Error('无法连接 T3 本机服务'); });
    if (!response.ok) throw new Error(`T3 拒绝签发查询票据（HTTP ${response.status}）`);
    const result = await response.json().catch(() => null) as { ticket?: string } | null;
    if (typeof result?.ticket !== 'string' || !result.ticket) throw new Error('T3 未返回有效查询票据');
    const url = new URL('/ws?orchestrationProtocol=2&clientCapabilities=secretReferences', origin);
    url.protocol = 'ws:';
    url.searchParams.set('wsTicket', result.ticket);
    const providers = await readProviders(url);
    return [...new Set(providers.filter(provider =>
      provider.enabled && provider.installed && provider.availability !== 'unavailable'
      && provider.auth?.status !== 'unauthenticated'
      && (provider.status === 'ready' || provider.status === 'warning'),
    ).map(provider => provider.instanceId))].sort();
  } finally {
    await run(['revoke', session.sessionId]).catch(() => {
      throw new Error('无法撤销 T3 只读会话，凭据将在签发后 1 分钟过期');
    });
  }
}
