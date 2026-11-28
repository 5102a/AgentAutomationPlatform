import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';

// 单位成本的默认权重。缓存命中的输入最便宜，输出最贵；调用方可覆盖，但不得为负。
export interface TokenWeights {
  readonly uncachedInput: number; // 默认 1.0
  readonly cachedInput: number;   // 默认 0.2
  readonly output: number;        // 默认 4.0
}

// 一次代理会话的权威遥测。telemetryValid 一旦为 false 就保持 false：缺少 usage
// 的成功响应不能被当成免费调用，宁可让上层拒收也不虚报成本。
export interface ProxyTelemetry {
  readonly requests: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly effectiveCost: number;
  readonly wallMs: number;
  readonly telemetryValid: boolean; // 若任一成功上游响应缺失权威 usage 字段，置为 false（fail-closed）
  readonly revoked: boolean;
  readonly budgetExceeded: boolean;
}

export interface LlmProxyConfig {
  readonly upstreamUrl: string; // 上游 HTTP(S) 基址，例如 https://api.example.com 或本地 mock server
  readonly upstreamApiKey: string; // 仅宿主机 TCB 持有，绝不暴露给沙箱
  readonly upstreamAuthHeader?: string; // 默认 'authorization'，前缀 'Bearer '（若传 'x-api-key' 则直传 key）
  readonly allowedModels: readonly string[]; // 白名单模型列表（来自 RoleModelPolicy）
  readonly maxRequests?: number;
  readonly maxEffectiveCost?: number;
  readonly weights?: TokenWeights;
  readonly onCharge?: (deltaCost: number, snapshot: ProxyTelemetry) => Promise<void> | void;
}

export interface ProxySessionHandle {
  readonly url: string; // http://127.0.0.1:<ephemeralPort>
  readonly sessionToken: string; // 单次微任务一次性随机 Token（hex 64 chars）
  telemetry(): ProxyTelemetry;
  revoke(): void; // 立即吊销当前会话 Token，后续请求全返 403
  close(): Promise<void>; // 吊销并关闭本地监听与活跃连接
}

export const DEFAULT_TOKEN_WEIGHTS: TokenWeights = {
  uncachedInput: 1,
  cachedInput: 0.2,
  output: 4,
};

// 沙箱环境里一律剥离的敏感变量：AAP/PG/DATABASE_URL/Git/Node 注入/各家 API Key。
const SENSITIVE_ENV = /^(AAP_|PG|DATABASE_URL|GIT_|NODE_OPTIONS|ANTHROPIC_|OPENAI_|DEEPSEEK_|T3CODE_|API_KEY|.*_KEY$|.*_TOKEN$|.*_SECRET$)/i;

// 沙箱只需要能启动子进程的最小系统环境，其它一律不带。
const SAFE_ENV_NAMES = new Set([
  'PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'SYSTEMDRIVE', 'WINDIR', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]);

// 沙箱里配置的假凭据。它们按真实 provider 的变量名注入，值统一是本会话的一次性
// Token，因此任何泄漏都只对这一次微任务有效。
const SANDBOX_KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const;
const SANDBOX_BASE_VARIABLES = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'] as const;

interface MutableTelemetry {
  requests: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  effectiveCost: number;
  wallMs: number;
  telemetryValid: boolean;
  revoked: boolean;
  budgetExceeded: boolean;
}

function snapshot(state: MutableTelemetry): ProxyTelemetry {
  return {
    requests: state.requests,
    uncachedInputTokens: state.uncachedInputTokens,
    cachedInputTokens: state.cachedInputTokens,
    outputTokens: state.outputTokens,
    effectiveCost: state.effectiveCost,
    wallMs: state.wallMs,
    telemetryValid: state.telemetryValid,
    revoked: state.revoked,
    budgetExceeded: state.budgetExceeded,
  };
}

function weightsOf(value: TokenWeights | undefined): TokenWeights {
  if (value === undefined) return DEFAULT_TOKEN_WEIGHTS;
  const check = (name: keyof TokenWeights, weight: number): number => {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error(`Token 权重 ${name} 必须是非负数。`);
    }
    return weight;
  };
  return {
    uncachedInput: check('uncachedInput', value.uncachedInput),
    cachedInput: check('cachedInput', value.cachedInput),
    output: check('output', value.output),
  };
}

// 对比调用方凭据。长度不同直接拒绝，避免 timingSafeEqual 抛错，也避免把长度差异
// 变成可观测的侧信道。
function tokenEquals(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

function presentedToken(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1]!.trim();
  }
  const apiKey = request.headers['x-api-key'];
  if (typeof apiKey === 'string') return apiKey.trim();
  return undefined;
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface ParsedUsage {
  readonly uncachedInput: number;
  readonly cachedInput: number;
  readonly output: number;
}

// 同时兼容 OpenAI（prompt_tokens/completion_tokens，缓存命中在
// prompt_tokens_details.cached_tokens 内）与 Anthropic（input_tokens/output_tokens，
// 缓存命中单列在 cache_read_input_tokens）两种 usage 形态。缺输入或输出即无权威 usage。
export function parseUsage(body: unknown): ParsedUsage | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const record = usage as Record<string, unknown>;
  const promptTokens = numeric(record.prompt_tokens);
  if (promptTokens !== undefined) {
    const output = numeric(record.completion_tokens);
    if (output === undefined) return undefined;
    const details = record.prompt_tokens_details;
    const cached = details && typeof details === 'object' && !Array.isArray(details)
      ? numeric((details as Record<string, unknown>).cached_tokens) ?? 0
      : 0;
    if (cached > promptTokens) return undefined;
    return { uncachedInput: promptTokens - cached, cachedInput: cached, output };
  }
  const inputTokens = numeric(record.input_tokens);
  const output = numeric(record.output_tokens);
  if (inputTokens === undefined || output === undefined) return undefined;
  const cached = numeric(record.cache_read_input_tokens) ?? 0;
  return { uncachedInput: inputTokens, cachedInput: cached, output };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function reply(response: ServerResponse, status: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

interface Forwarded {
  readonly status: number;
  readonly payload: Buffer;
  readonly contentType?: string;
}

// 上游只走 Node 核心 http/https。connection: close 保证连接不挂起，响应体按
// Buffer 原样收集后由代理透传，避免任何 BodyInit/fetch 语义参与。
function forwardRequest(
  target: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer,
): Promise<Forwarded> {
  return new Promise<Forwarded>((resolve, reject) => {
    const onResponse = (incoming: IncomingMessage) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => {
        const status = incoming.statusCode ?? 502;
        const type = incoming.headers['content-type'];
        resolve({
          status,
          payload: Buffer.concat(chunks),
          ...(typeof type === 'string' && type !== '' ? { contentType: type } : {}),
        });
      });
    };
    const options = { method, headers: { ...headers, connection: 'close' } };
    const outgoing = target.protocol === 'https:'
      ? httpsRequest(target, options, onResponse)
      : httpRequest(target, options, onResponse);
    outgoing.on('error', reject);
    outgoing.end(body.length === 0 ? undefined : body);
  });
}

/**
 * TCB 本地 LLM Proxy。
 *
 * 沙箱只持有一次性会话 Token 与本机回环地址；真正的上游凭据与预算账本留在宿主
 * 进程。代理是唯一出网通道：它校验会话、模型白名单与预算，按权威 usage 计量
 * 成本，并在遥测缺失时 fail-closed。零第三方依赖，只用 node: 标准库。
 */
export async function createTcbLlmProxy(config: LlmProxyConfig): Promise<ProxySessionHandle> {
  const upstream = new URL(config.upstreamUrl);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error('上游地址必须是 HTTP(S) 基址。');
  }
  if (typeof config.upstreamApiKey !== 'string' || config.upstreamApiKey.trim() === '') {
    throw new Error('代理必须持有上游凭据，禁止无凭据转发。');
  }
  const authHeader = (config.upstreamAuthHeader ?? 'authorization').trim().toLowerCase();
  if (authHeader === '') throw new Error('上游凭据头不能为空。');
  if (!config.allowedModels || config.allowedModels.length === 0) {
    throw new Error('代理必须显式声明模型白名单，禁止放行任意模型。');
  }
  const allowed = new Set(config.allowedModels);
  const weights = weightsOf(config.weights);
  const maxRequests = config.maxRequests;
  const maxEffectiveCost = config.maxEffectiveCost;
  if (maxRequests !== undefined && (!Number.isFinite(maxRequests) || maxRequests < 0)) {
    throw new Error('请求预算必须是非负数。');
  }
  if (maxEffectiveCost !== undefined && (!Number.isFinite(maxEffectiveCost) || maxEffectiveCost < 0)) {
    throw new Error('成本预算必须是非负数。');
  }

  const sessionToken = randomBytes(32).toString('hex');
  const state: MutableTelemetry = {
    requests: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    effectiveCost: 0,
    wallMs: 0,
    telemetryValid: true,
    revoked: false,
    budgetExceeded: false,
  };
  const sockets = new Set<Socket>();
  let closed: Promise<void> | undefined;

  const overBudget = (): boolean => {
    if (maxRequests !== undefined && state.requests >= maxRequests) return true;
    if (maxEffectiveCost !== undefined && state.effectiveCost >= maxEffectiveCost) return true;
    return false;
  };

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (state.revoked) {
      reply(response, 403, { error: 'unauthorized_or_revoked' });
      return;
    }
    const presented = presentedToken(request);
    if (presented === undefined || !tokenEquals(presented, sessionToken)) {
      reply(response, 403, { error: 'unauthorized_or_revoked' });
      return;
    }
    if (state.budgetExceeded || overBudget()) {
      state.budgetExceeded = true;
      reply(response, 429, { error: 'budget_exceeded' });
      return;
    }

    const body = await readBody(request);
    let parsed: unknown;
    try {
      parsed = body.length === 0 ? undefined : JSON.parse(body.toString('utf8'));
    } catch {
      reply(response, 403, { error: 'model_not_allowed' });
      return;
    }
    const model = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { model?: unknown }).model
      : undefined;
    if (typeof model !== 'string' || model.trim() === '' || !allowed.has(model)) {
      reply(response, 403, { error: 'model_not_allowed' });
      return;
    }

    // 只保留客户端的内容协商，凭据头与 host 一律剥离，换成本进程持有的真实凭据。
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const contentType = request.headers['content-type'];
    if (typeof contentType === 'string' && contentType.trim() !== '') headers['content-type'] = contentType;
    if (authHeader === 'x-api-key') headers['x-api-key'] = config.upstreamApiKey;
    else headers[authHeader] = `Bearer ${config.upstreamApiKey}`;

    const target = new URL(request.url ?? '/', upstream);
    const started = Date.now();
    let status: number;
    let payload: Buffer;
    try {
      // Node 核心 http/https 转发：直接写 Buffer body，不经过 WHATWG fetch，
      // 因此不会撞上 undici 的 bad-port 拒绝，也不需要 BodyInit 转换。
      const forwarded = await forwardRequest(target, request.method ?? 'POST', headers, body);
      status = forwarded.status;
      payload = forwarded.payload;
      if (forwarded.contentType) response.setHeader('content-type', forwarded.contentType);
    } catch {
      reply(response, 502, { error: 'upstream_unavailable' });
      return;
    }
    state.wallMs += Date.now() - started;
    state.requests += 1;

    if (status >= 200 && status < 300) {
      let usage: ParsedUsage | undefined;
      try {
        usage = parseUsage(JSON.parse(payload.toString('utf8')));
      } catch {
        usage = undefined;
      }
      if (!usage) {
        // 没有权威 usage 就不知道真实成本；如实标记，绝不按零成本放行。
        state.telemetryValid = false;
      } else {
        const deltaCost = usage.uncachedInput * weights.uncachedInput +
          usage.cachedInput * weights.cachedInput +
          usage.output * weights.output;
        state.uncachedInputTokens += usage.uncachedInput;
        state.cachedInputTokens += usage.cachedInput;
        state.outputTokens += usage.output;
        state.effectiveCost += deltaCost;
        if (maxEffectiveCost !== undefined && state.effectiveCost > maxEffectiveCost) {
          state.budgetExceeded = true;
        }
        if (config.onCharge) {
          try {
            await config.onCharge(deltaCost, snapshot(state));
          } catch {
            // 计费回执失败不影响已发生的调用，但成本证据不再可信。
            state.telemetryValid = false;
          }
        }
      }
    }

    response.writeHead(status, { 'content-length': payload.length, 'cache-control': 'no-store' });
    response.end(payload);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) {
        response.end();
        return;
      }
      reply(response, 500, { error: 'proxy_failure' });
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('未能分配本地代理端口。');
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    sessionToken,
    telemetry: () => snapshot(state),
    revoke() {
      state.revoked = true;
    },
    close() {
      closed ??= new Promise<void>(resolve => {
        state.revoked = true;
        server.close(() => resolve());
        // 挂起的长连接会拖住 close，主动断开；已经完成的响应不受影响。
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
      return closed;
    },
  };
}

/**
 * 为沙箱生成最小环境：剥离一切敏感变量，只保留启动子进程所需的系统变量，并把
 * 模型入口指向本地代理，凭据换成一次性会话 Token。
 */
export function sanitizedSandboxEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  proxy: Pick<ProxySessionHandle, 'url' | 'sessionToken'>,
): Record<string, string> {
  if (!proxy || typeof proxy.url !== 'string' || proxy.url.trim() === '') {
    throw new Error('沙箱环境缺少本地代理地址。');
  }
  if (typeof proxy.sessionToken !== 'string' || proxy.sessionToken.trim() === '') {
    throw new Error('沙箱环境缺少一次性会话 Token。');
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV.test(name)) continue;
    if (!SAFE_ENV_NAMES.has(name.toUpperCase())) continue;
    env[name] = value;
  }
  for (const name of SANDBOX_BASE_VARIABLES) env[name] = proxy.url;
  for (const name of SANDBOX_KEY_VARIABLES) env[name] = proxy.sessionToken;
  return env;
}
