import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

let sharedHttpAgent = null;
let sharedHttpsAgent = null;
const warmedOriginAt = new Map();
const WARM_TTL_MS = 20_000;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UPSTREAM_HEADER_TIMEOUT',
  'UPSTREAM_FIRST_EVENT_TIMEOUT',
  'UPSTREAM_IDLE_TIMEOUT',
  'UPSTREAM_STREAM_TRUNCATED',
]);

const INVISIBLE_KEY_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const CLEAN_IDENTIFIER_KEY_RE = /^[a-zA-Z_$][\w$-]*$/;

/**
 * 清洗模型在 tool_use JSON 参数键名中偶发注入的不可见 Unicode 控制/方向符与尾部标点。
 */
export function sanitizeToolInputKeys(value) {
  if (Array.isArray(value)) return value.map(item => sanitizeToolInputKeys(item));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  const entries = Object.entries(value);
  for (const [k, v] of entries) {
    const stripped = k.replace(INVISIBLE_KEY_CHARS_RE, '').trim();
    if (stripped === k && !/[:;?,]+$/.test(k)) {
      out[k] = sanitizeToolInputKeys(v);
    }
  }
  for (const [k, v] of entries) {
    const stripped = k.replace(INVISIBLE_KEY_CHARS_RE, '').trim();
    const cleaned = stripped.replace(/[:;?,]+$/, '').trim();
    const targetKey = (cleaned && CLEAN_IDENTIFIER_KEY_RE.test(cleaned)) ? cleaned : (stripped || k);
    if (!(targetKey in out)) {
      out[targetKey] = sanitizeToolInputKeys(v);
    }
  }
  return out;
}

function applyUsageFields(target, source) {
  if (!source || typeof source !== 'object') return;
  const input = typeof source.input_tokens === 'number'
    ? source.input_tokens
    : (typeof source.prompt_tokens === 'number' ? source.prompt_tokens : null);
  if (input !== null && (input > 0 || target.input_tokens === 0)) {
    target.input_tokens = input;
  }
  const output = typeof source.output_tokens === 'number'
    ? source.output_tokens
    : (typeof source.completion_tokens === 'number' ? source.completion_tokens : null);
  if (output !== null && (output > 0 || target.output_tokens === 0)) {
    target.output_tokens = output;
  }
  if (typeof source.cache_read_input_tokens === 'number' && source.cache_read_input_tokens > 0) {
    target.cache_read_input_tokens = source.cache_read_input_tokens;
  } else if (typeof source.prompt_tokens_details?.cached_tokens === 'number' && source.prompt_tokens_details.cached_tokens > 0) {
    target.cache_read_input_tokens = source.prompt_tokens_details.cached_tokens;
  }
  if (typeof source.cache_creation_input_tokens === 'number' && source.cache_creation_input_tokens > 0) {
    target.cache_creation_input_tokens = source.cache_creation_input_tokens;
  }
  // 某些网关仅在缓存字段汇报输入 token，而 input_tokens 为 0；回填有效输入 token 下界
  if (target.input_tokens === 0) {
    const cached = (target.cache_read_input_tokens ?? 0) + (target.cache_creation_input_tokens ?? 0);
    if (cached > 0) target.input_tokens = cached;
  }
}

function getSharedAgent(isHttps) {
  if (isHttps) {
    sharedHttpsAgent ??= new HttpsAgent({ keepAlive: true, maxSockets: Infinity, keepAliveMsecs: 30_000 });
    return sharedHttpsAgent;
  }
  sharedHttpAgent ??= new HttpAgent({ keepAlive: true, maxSockets: Infinity, keepAliveMsecs: 30_000 });
  return sharedHttpAgent;
}

export function destroySharedMessageAgents() {
  sharedHttpAgent?.destroy();
  sharedHttpsAgent?.destroy();
  sharedHttpAgent = null;
  sharedHttpsAgent = null;
  warmedOriginAt.clear();
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || h.startsWith('127.');
}

/**
 * 预热远端 HTTP/HTTPS 网关的 TCP/TLS keep-alive 连接池（仅对非回环地址执行，零副作用、静默吞错、绝不阻塞任务）。
 */
export async function warmGatewayConnection(url, { timeoutMs = 1500 } = {}) {
  if (process.env.AAP_DISABLE_WARM_GATEWAY === '1') return false;
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (isLoopbackHost(parsed.hostname)) return false;

  const now = Date.now();
  const prevAt = warmedOriginAt.get(parsed.origin) ?? 0;
  if (now - prevAt < WARM_TTL_MS) return true;
  warmedOriginAt.set(parsed.origin, now);

  const isHttps = parsed.protocol === 'https:';
  const reqFn = isHttps ? httpsRequest : httpRequest;
  const agent = getSharedAgent(isHttps);

  return await new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const req = reqFn(`${parsed.origin}/`, {
      method: 'HEAD',
      agent,
      headers: { connection: 'keep-alive' },
    }, res => {
      res.resume();
      res.once('end', () => finish(true));
      res.once('close', () => finish(true));
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(false);
    }, Math.max(200, timeoutMs));
    timer.unref?.();
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * 为 Anthropic `/v1/messages` 请求挂载稳定静态前缀缓存断点（system + tools 尾项）。
 * 默认不改写历史 messages 数组形态，以保护自动前缀 KV Cache 命中；显式传入 cacheMessageBreakpoint=true 时附加断点。
 */
export function applyPromptCacheBreakpoints({
  systemPrompt,
  anthropicTools = [],
  messages = [],
  enablePromptCache = true,
  cacheMessageBreakpoint = false,
} = {}) {
  if (!enablePromptCache) {
    return { system: systemPrompt, tools: anthropicTools, messages };
  }
  const cacheControl = { type: 'ephemeral' };
  const system = typeof systemPrompt === 'string' && systemPrompt.length >= 256
    ? [{ type: 'text', text: systemPrompt, cache_control: cacheControl }]
    : systemPrompt;

  const tools = Array.isArray(anthropicTools) && anthropicTools.length > 0
    ? anthropicTools.map((tool, idx) => (idx === anthropicTools.length - 1
        ? { ...tool, cache_control: cacheControl }
        : tool))
    : anthropicTools;

  if (!cacheMessageBreakpoint) {
    return { system, tools, messages };
  }

  let targetUserIdx = -1;
  let seenUser = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      seenUser += 1;
      if (seenUser === 2) {
        targetUserIdx = i;
        break;
      }
    }
  }
  if (targetUserIdx === -1) {
    return { system, tools, messages };
  }

  const nextMessages = messages.map((msg, idx) => {
    if (idx !== targetUserIdx) return msg;
    if (typeof msg.content === 'string') {
      return {
        ...msg,
        content: [{ type: 'text', text: msg.content, cache_control: cacheControl }],
      };
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const blocks = [...msg.content];
      const lastIdx = blocks.length - 1;
      blocks[lastIdx] = { ...blocks[lastIdx], cache_control: cacheControl };
      return { ...msg, content: blocks };
    }
    return msg;
  });
  return { system, tools, messages: nextMessages };
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(10_000, Math.round(seconds * 1000));
  const dateMs = Date.parse(String(headerValue));
  if (Number.isFinite(dateMs)) return Math.max(0, Math.min(10_000, dateMs - Date.now()));
  return null;
}

/**
 * 解析 Anthropic Messages SSE 流，兼容 JSON 与 event-stream 两种响应形态。
 */
export function createAnthropicSseAccumulator({ onEvent } = {}) {
  const blocks = [];
  const inputJsonBuffers = new Map();
  const usage = { input_tokens: 0, output_tokens: 0 };
  let stopReason = null;
  let sawMessageStop = false;
  let model = null;
  let receivedEvents = 0;

  function processLine(line) {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') return;
    let evt;
    try { evt = JSON.parse(raw); } catch { return; }
    receivedEvents += 1;
    onEvent?.(evt);
    if (evt.type === 'message_start' && evt.message) {
      if (evt.message.model) model = evt.message.model;
      applyUsageFields(usage, evt.message.usage ?? evt.usage);
    } else if (evt.type === 'content_block_start') {
      const idx = evt.index ?? blocks.length;
      const b = evt.content_block || {};
      if (b.type === 'tool_use') {
        blocks[idx] = {
          type: 'tool_use',
          id: b.id,
          name: b.name,
          input: b.input && typeof b.input === 'object' ? sanitizeToolInputKeys(b.input) : {},
        };
        inputJsonBuffers.set(idx, '');
      } else if (b.type === 'text') {
        blocks[idx] = { type: 'text', text: b.text || '' };
      } else if (b.type === 'thinking') {
        blocks[idx] = { type: 'thinking', thinking: b.thinking || '', ...(b.signature ? { signature: b.signature } : {}) };
      } else {
        blocks[idx] = b;
      }
    } else if (evt.type === 'content_block_delta') {
      const idx = evt.index ?? (blocks.length - 1);
      const block = blocks[idx];
      if (!block) return;
      if (evt.delta?.type === 'text_delta' && typeof evt.delta.text === 'string') {
        block.text = (block.text || '') + evt.delta.text;
      } else if (evt.delta?.type === 'thinking_delta' && typeof evt.delta.thinking === 'string') {
        block.thinking = (block.thinking || '') + evt.delta.thinking;
      } else if (evt.delta?.type === 'signature_delta' && typeof evt.delta.signature === 'string') {
        block.signature = (block.signature || '') + evt.delta.signature;
      } else if (evt.delta?.type === 'input_json_delta' && typeof evt.delta.partial_json === 'string') {
        inputJsonBuffers.set(idx, (inputJsonBuffers.get(idx) || '') + evt.delta.partial_json);
      }
    } else if (evt.type === 'content_block_stop') {
      const idx = evt.index;
      if (inputJsonBuffers.has(idx)) {
        const jsonStr = inputJsonBuffers.get(idx).trim();
        inputJsonBuffers.delete(idx);
        if (jsonStr && blocks[idx]?.type === 'tool_use') {
          try {
            blocks[idx].input = sanitizeToolInputKeys(JSON.parse(jsonStr));
          } catch (parseErr) {
            const err = new Error(`Malformed tool_use JSON in content_block_stop: ${parseErr.message}`);
            err.code = 'UPSTREAM_STREAM_TRUNCATED';
            err.retryable = true;
            throw err;
          }
        }
      }
    } else if (evt.type === 'message_delta') {
      if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
      applyUsageFields(usage, evt.usage ?? evt.delta?.usage);
    } else if (evt.type === 'message_stop') {
      sawMessageStop = true;
    } else if (evt.type === 'error' && evt.error) {
      const errType = String(evt.error.type || 'STREAM_ERROR');
      const err = new Error(`Model stream error: ${evt.error.message || errType || 'unknown'}`);
      err.code = errType;
      if (['overloaded_error', 'rate_limit_error', 'api_error'].includes(errType.toLowerCase())) {
        err.retryable = true;
      }
      throw err;
    }
  }

  function finalize() {
    // 若仍有未闭合的 tool_use JSON 缓冲且流未收到正常终止标志，判定流截断，严禁执行残缺工具调用
    let hasIncompleteToolUse = false;
    for (const [idx, buf] of inputJsonBuffers.entries()) {
      const jsonStr = buf.trim();
      if (blocks[idx]?.type === 'tool_use') {
        if (!jsonStr) {
          if (!sawMessageStop && stopReason === null) hasIncompleteToolUse = true;
          continue;
        }
        try {
          blocks[idx].input = sanitizeToolInputKeys(JSON.parse(jsonStr));
        } catch {
          hasIncompleteToolUse = true;
        }
      }
    }
    inputJsonBuffers.clear();
    if (hasIncompleteToolUse) {
      const err = new Error('Model SSE stream truncated mid tool_use JSON.');
      err.code = 'UPSTREAM_STREAM_TRUNCATED';
      err.retryable = true;
      throw err;
    }
    return {
      model,
      content: blocks.filter(Boolean),
      stop_reason: stopReason ?? 'end_turn',
      usage,
      receivedEvents,
      complete: sawMessageStop || stopReason !== null,
    };
  }

  return { processLine, finalize, getReceivedEvents: () => receivedEvents };
}

/**
 * 解析全局思考强度配置（环境变量 AAP_THINKING_EFFORT）：
 * - 未设置或 off/disabled/none：默认关闭思考（{ type: 'disabled' }），保持零开销行为；
 * - low/medium/high/max：启用自适应思考（{ type: 'adaptive' } + output_config.effort），并保证充足的 max_tokens 预算。
 */
export function resolveThinkingRequestConfig(env = process.env, config = null) {
  const cfgVal = typeof config === 'string'
    ? config
    : (config?.thinkingEffort ?? config?.thinking ?? '');
  const raw = String(env?.AAP_THINKING_EFFORT || cfgVal || '').trim().toLowerCase();
  if (!raw || raw === 'off' || raw === 'disabled' || raw === 'none') {
    return {
      effort: 'off',
      thinking: { type: 'disabled' },
      outputConfig: undefined,
      minMaxTokens: 0,
    };
  }
  const effort = ['low', 'medium', 'high', 'max'].includes(raw) ? raw : 'medium';
  const minMaxTokens = effort === 'low' ? 6144 : effort === 'medium' ? 10240 : 16384;
  return {
    effort,
    thinking: { type: 'adaptive' },
    outputConfig: { effort },
    minMaxTokens,
  };
}

/**
 * 跨 Browser Use / Computer Use 共享的 Anthropic `/v1/messages` 流式客户端：
 * - 支持 SSE 流式与普通 JSON 双兼容；
 * - 独立 Header 超时 + 首事件超时 + 流空闲超时，避免挂死到任务死线；
 * - 对 429/502/503/504 与瞬时断连执行带抖动退避重试（尊重 Retry-After）。
 */
export async function callAnthropicMessages({
  url,
  authToken,
  model,
  system,
  messages,
  tools,
  maxTokens = 4096,
  stream = true,
  thinking = { type: 'disabled' },
  outputConfig,
  signal,
  headerTimeoutMs,
  firstEventTimeoutMs = 35_000,
  idleTimeoutMs = 30_000,
  maxRetries = 2,
  onProgress,
}) {
  const payload = JSON.stringify({
    model,
    max_tokens: maxTokens,
    ...(thinking ? { thinking } : {}),
    ...(outputConfig ? { output_config: outputConfig } : {}),
    ...(system !== undefined ? { system } : {}),
    ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
    messages,
    stream,
  });

  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported messages gateway URL protocol: ${parsedUrl.protocol}`);
  }
  const isHttps = parsedUrl.protocol === 'https:';
  const reqFn = isHttps ? httpsRequest : httpRequest;
  const agent = getSharedAgent(isHttps);

  const effectiveHeaderTimeoutMs = headerTimeoutMs ?? (thinking?.type === 'disabled' ? 20_000 : 35_000);
  const attemptOnce = ({ freshConnection = false } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Request aborted.'));
      return;
    }
    const reqStarted = performance.now();
    let ttfbMs = null;
    let settled = false;
    let headerTimer;
    let firstEventTimer;
    let idleTimer;

    const cleanup = () => {
      clearTimeout(headerTimer);
      clearTimeout(firstEventTimer);
      clearTimeout(idleTimer);
    };
    const finishOk = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishErr = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = reqFn(url, {
      method: 'POST',
      // 重试时跳过 keepAlive 连接池，强制重新建立 TCP/TLS，避免再次撞上半开死连接
      agent: freshConnection ? false : agent,
      signal,
      headers: {
        ...(authToken ? { authorization: `Bearer ${authToken}`, 'x-api-key': authToken } : {}),
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      clearTimeout(headerTimer);
      const status = res.statusCode ?? 502;
      const contentType = String(res.headers['content-type'] || '');
      const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);

      if (status < 200 || status >= 300) {
        const chunks = [];
        let ended = false;
        const errBodyTimeoutMs = Math.min(10_000, Math.max(1_000, idleTimeoutMs));
        const resetErrIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            req.destroy(Object.assign(new Error(`Model gateway HTTP ${status} error body stalled after ${errBodyTimeoutMs}ms`), {
              code: 'UPSTREAM_IDLE_TIMEOUT',
              status,
              retryable: RETRYABLE_STATUSES.has(status) || status >= 500,
            }));
          }, errBodyTimeoutMs);
          idleTimer.unref?.();
        };
        resetErrIdle();
        res.on('data', c => {
          chunks.push(c);
          resetErrIdle();
        });
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          const err = new Error(`Model gateway HTTP ${status}: ${text.slice(0, 400)}`);
          err.status = status;
          if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
          finishErr(err);
        });
        res.on('close', () => {
          if (!ended && !settled) {
            const text = Buffer.concat(chunks).toString('utf8');
            const err = new Error(`Model gateway HTTP ${status} connection closed prematurely${text ? `: ${text.slice(0, 400)}` : ''}`);
            err.status = status;
            err.code = 'ECONNRESET';
            if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
            finishErr(err);
          }
        });
        res.on('error', finishErr);
        return;
      }

      if (!contentType.includes('event-stream')) {
        const chunks = [];
        let ended = false;
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => req.destroy(Object.assign(new Error(`Model gateway response stalled after ${idleTimeoutMs}ms`), { code: 'UPSTREAM_IDLE_TIMEOUT' })), idleTimeoutMs);
          idleTimer.unref?.();
        };
        resetIdle();
        res.on('data', c => {
          chunks.push(c);
          resetIdle();
          onProgress?.();
        });
        res.on('end', () => {
          ended = true;
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && parsed.usage && typeof parsed.usage === 'object') {
              const normalizedUsage = { input_tokens: 0, output_tokens: 0 };
              applyUsageFields(normalizedUsage, parsed.usage);
              parsed.usage = { ...parsed.usage, ...normalizedUsage };
            }
            finishOk({ status, body: parsed, ttfbMs: ttfbMs ?? Math.round(performance.now() - reqStarted) });
          } catch (err) {
            finishErr(Object.assign(new Error(`Invalid JSON from model gateway: ${err.message}`), { retryable: true }));
          }
        });
        res.on('close', () => {
          if (!ended && !settled) {
            finishErr(Object.assign(new Error('Model gateway JSON response closed prematurely.'), { code: 'ECONNRESET', retryable: true }));
          }
        });
        res.on('error', finishErr);
        return;
      }

      const acc = createAnthropicSseAccumulator({
        onEvent: () => {
          if (ttfbMs === null) ttfbMs = Math.round(performance.now() - reqStarted);
          clearTimeout(firstEventTimer);
          onProgress?.();
        },
      });
      let buffer = '';
      let ended = false;
      res.setEncoding('utf8');

      firstEventTimer = setTimeout(() => {
        if (acc.getReceivedEvents() === 0) {
          req.destroy(Object.assign(new Error(`Model gateway sent headers but no SSE event within ${firstEventTimeoutMs}ms`), {
            code: 'UPSTREAM_FIRST_EVENT_TIMEOUT',
            retryable: true,
          }));
        }
      }, firstEventTimeoutMs);
      firstEventTimer.unref?.();

      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          // /v1/messages 是纯无副作用的模型推理请求，即便已收到 message_start 后流中途停滞，
          // 也可以安全在全新连接上重试（不会重复派发任何浏览器/桌面工具动作）。
          req.destroy(Object.assign(new Error(`Model SSE stream stalled for ${idleTimeoutMs}ms`), {
            code: 'UPSTREAM_IDLE_TIMEOUT',
            retryable: true,
          }));
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdle();

      res.on('data', chunk => {
        resetIdle();
        buffer += chunk;
        let nl;
        try {
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).trimEnd();
            buffer = buffer.slice(nl + 1);
            acc.processLine(line);
          }
        } catch (err) {
          // Report the SSE failure once. Passing it to destroy also emits it on the pooled socket.
          finishErr(err);
          res.destroy();
        }
      });
      res.on('end', () => {
        ended = true;
        try {
          if (buffer.trim()) acc.processLine(buffer.trimEnd());
          const body = acc.finalize();
          if (body.receivedEvents === 0) {
            finishErr(Object.assign(new Error('Model SSE stream ended without events.'), { retryable: true }));
            return;
          }
          if (!body.complete) {
            const err = new Error('Model SSE stream ended without message_stop or stop_reason.');
            err.code = 'UPSTREAM_STREAM_TRUNCATED';
            err.retryable = true;
            finishErr(err);
            return;
          }
          finishOk({ status, body, ttfbMs: ttfbMs ?? Math.round(performance.now() - reqStarted) });
        } catch (err) {
          finishErr(err);
        }
      });
      res.on('close', () => {
        if (!ended && !settled) {
          finishErr(Object.assign(new Error('Model SSE stream closed prematurely.'), { code: 'UPSTREAM_STREAM_TRUNCATED', retryable: true }));
        }
      });
      res.on('error', finishErr);
    });

    headerTimer = setTimeout(() => {
      req.destroy(Object.assign(new Error(`Model gateway header timeout after ${effectiveHeaderTimeoutMs}ms`), {
        code: 'UPSTREAM_HEADER_TIMEOUT',
        retryable: true,
      }));
    }, effectiveHeaderTimeoutMs);
    headerTimer.unref?.();

    req.on('error', finishErr);
    req.write(payload);
    req.end();
  });

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const out = await attemptOnce({ freshConnection: attempt > 0 });
      return { ...out, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      const errCode = typeof err?.code === 'string' ? err.code : '';
      const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : '';
      const explicitlyNonRetryable = err?.retryable === false;
      const isRetryable = !explicitlyNonRetryable && (
        RETRYABLE_STATUSES.has(err?.status)
        || err?.retryable === true
        || RETRYABLE_ERROR_CODES.has(errCode)
        || RETRYABLE_ERROR_CODES.has(causeCode)
        || /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|disconnected before secure TLS connection|TLS connection|socket closed|other side closed|Invalid JSON/i.test(String(err?.message || ''))
      );
      if (!isRetryable || attempt >= maxRetries || signal?.aborted) {
        throw err;
      }
      const backoffMs = err?.retryAfterMs ?? Math.min(4000, 350 * (2 ** attempt) + Math.floor(Math.random() * 120));
      await sleep(backoffMs, undefined, { signal }).catch(() => {});
    }
  }
  throw lastErr;
}

/**
 * 识别网关协议（anthropic / openai）：
 * - 显式 protocol="openai" 或 URL 路径以 `/chat/completions` 结尾时走 OpenAI Chat Completions 兼容适配；
 * - 其余走原生 Anthropic `/v1/messages`。
 */
export function detectGatewayProtocol(url, explicitProtocol) {
  const proto = String(explicitProtocol || '').trim().toLowerCase();
  if (proto === 'openai' || proto === 'chat_completions' || proto === 'openrouter') return 'openai';
  if (proto === 'anthropic') return 'anthropic';
  try {
    const pathname = new URL(String(url || '').trim()).pathname.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(pathname)) return 'openai';
  } catch {
    if (/\/chat\/completions(?:[?#].*)?$/i.test(String(url || ''))) return 'openai';
  }
  return 'anthropic';
}

function systemPromptToText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n\n');
  }
  return '';
}

function anthropicImageToOpenAiPart(block) {
  if (block?.type !== 'image' || !block.source?.data) return null;
  const mime = block.source.media_type || 'image/png';
  return {
    type: 'image_url',
    image_url: { url: `data:${mime};base64,${block.source.data}` },
  };
}

export function convertAnthropicRequestToOpenAi({
  model,
  system,
  messages = [],
  tools = [],
  maxTokens = 4096,
  stream = true,
  thinking,
  outputConfig,
  providerSort,
  url,
} = {}) {
  const outMessages = [];
  const sysText = systemPromptToText(system);
  if (sysText) {
    outMessages.push({ role: 'system', content: sysText });
  }

  for (const msg of messages) {
    if (!msg) continue;
    if (typeof msg.content === 'string') {
      outMessages.push({ role: msg.role, content: msg.content });
      continue;
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text);
        } else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id || `call_${toolCalls.length + 1}`,
            type: 'function',
            function: {
              name: b.name,
              arguments: JSON.stringify(b.input ?? {}),
            },
          });
        }
      }
      const textJoined = textParts.join('\n').trim();
      outMessages.push({
        role: 'assistant',
        content: textJoined || (toolCalls.length > 0 ? null : ''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    const toolMessages = [];
    const userParts = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'tool_result') {
        const innerText = [];
        if (typeof b.content === 'string') {
          innerText.push(b.content);
        } else if (Array.isArray(b.content)) {
          for (const inner of b.content) {
            if (inner?.type === 'text' && typeof inner.text === 'string') {
              innerText.push(inner.text);
            } else if (inner?.type === 'image') {
              const part = anthropicImageToOpenAiPart(inner);
              if (part) userParts.push(part);
            }
          }
        }
        toolMessages.push({
          role: 'tool',
          tool_call_id: b.tool_use_id,
          content: innerText.join('\n') || (b.is_error ? 'Error' : 'OK'),
        });
      } else if (b.type === 'text' && typeof b.text === 'string') {
        userParts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        const part = anthropicImageToOpenAiPart(b);
        if (part) userParts.push(part);
      }
    }
    for (const tm of toolMessages) outMessages.push(tm);
    if (userParts.length > 0) {
      outMessages.push({
        role: msg.role || 'user',
        content: userParts.length === 1 && userParts[0].type === 'text' ? userParts[0].text : userParts,
      });
    }
  }

  const outTools = Array.isArray(tools) && tools.length > 0
    ? tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      }))
    : undefined;

  const sortVal = String(providerSort || '').trim();
  let isOpenRouterLike = Boolean(sortVal) || String(model || '').includes('/');
  if (!isOpenRouterLike) {
    try {
      isOpenRouterLike = /openrouter\.ai$/i.test(new URL(String(url || '')).hostname);
    } catch {}
  }
  let reasoning;
  if (thinking?.type === 'adaptive' && outputConfig?.effort) {
    reasoning = { effort: outputConfig.effort };
  } else if (thinking?.type === 'disabled' && isOpenRouterLike) {
    reasoning = { enabled: false };
  }
  const provider = sortVal && isOpenRouterLike ? { sort: sortVal } : undefined;

  return {
    model,
    messages: outMessages,
    ...(outTools ? { tools: outTools } : {}),
    max_tokens: maxTokens,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(provider ? { provider } : {}),
  };
}

function mapOpenAiFinishReason(reason, hasToolCalls) {
  if (reason === 'tool_calls' || (hasToolCalls && (!reason || reason === 'stop'))) return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

export function normalizeOpenAiJsonResponse(parsed) {
  const choice = parsed?.choices?.[0] || {};
  const message = choice.message || {};
  const blocks = [];
  if (typeof message.content === 'string' && message.content) {
    blocks.push({ type: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'text', text: part.text });
      }
    }
  }
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i];
    if (!tc?.function?.name) continue;
    let parsedInput = {};
    const rawArgs = tc.function.arguments;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        parsedInput = sanitizeToolInputKeys(JSON.parse(rawArgs));
      } catch {
        throw Object.assign(new Error(`Malformed tool call JSON from OpenAI response: ${tc.function.name}`), {
          code: 'UPSTREAM_STREAM_TRUNCATED',
          retryable: true,
        });
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      parsedInput = sanitizeToolInputKeys(rawArgs);
    }
    blocks.push({
      type: 'tool_use',
      id: tc.id || `call_${i + 1}`,
      name: tc.function.name,
      input: parsedInput,
    });
  }
  const usage = { input_tokens: 0, output_tokens: 0 };
  applyUsageFields(usage, parsed?.usage);
  return {
    model: parsed?.model ?? null,
    content: blocks,
    stop_reason: mapOpenAiFinishReason(choice.finish_reason, toolCalls.length > 0),
    usage,
  };
}

export function createOpenAiSseAccumulator({ onEvent } = {}) {
  let text = '';
  const toolBuffers = new Map();
  const usage = { input_tokens: 0, output_tokens: 0 };
  let finishReason = null;
  let sawDone = false;
  let model = null;
  let receivedEvents = 0;

  function processLine(line) {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw) return;
    if (raw === '[DONE]') {
      sawDone = true;
      return;
    }
    let evt;
    try { evt = JSON.parse(raw); } catch { return; }
    receivedEvents += 1;
    onEvent?.(evt);
    if (evt.model) model = evt.model;
    if (evt.usage) applyUsageFields(usage, evt.usage);
    if (evt.error) {
      const err = new Error(`Model stream error: ${evt.error.message || evt.error.code || 'unknown'}`);
      err.code = String(evt.error.code || evt.error.type || 'STREAM_ERROR');
      if (Number(evt.error.code) >= 500 || evt.error.code === 429) err.retryable = true;
      throw err;
    }
    const choice = evt.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string') text += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? toolBuffers.size;
        let entry = toolBuffers.get(idx);
        if (!entry) {
          entry = { id: tc.id || `call_${idx + 1}`, name: tc.function?.name || '', args: '' };
          toolBuffers.set(idx, entry);
        } else {
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name = tc.function.name;
        }
        if (typeof tc.function?.arguments === 'string') {
          entry.args += tc.function.arguments;
        }
      }
    }
  }

  function finalize() {
    const content = [];
    if (text) content.push({ type: 'text', text });
    const ordered = [...toolBuffers.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, entry] of ordered) {
      let input = {};
      const argStr = entry.args.trim();
      if (argStr) {
        try {
          input = sanitizeToolInputKeys(JSON.parse(argStr));
        } catch {
          throw Object.assign(new Error('OpenAI SSE stream truncated mid tool_call arguments.'), {
            code: 'UPSTREAM_STREAM_TRUNCATED',
            retryable: true,
          });
        }
      } else if (!sawDone && finishReason === null) {
        throw Object.assign(new Error('OpenAI SSE stream ended with incomplete tool_call.'), {
          code: 'UPSTREAM_STREAM_TRUNCATED',
          retryable: true,
        });
      }
      content.push({
        type: 'tool_use',
        id: entry.id,
        name: entry.name,
        input,
      });
    }
    return {
      model,
      content,
      stop_reason: mapOpenAiFinishReason(finishReason, ordered.length > 0),
      usage,
      receivedEvents,
      complete: sawDone || finishReason !== null,
    };
  }

  return { processLine, finalize, getReceivedEvents: () => receivedEvents };
}

/**
 * OpenAI Chat Completions 兼容端点（包括 OpenRouter `/api/v1/chat/completions` + `provider.sort`）：
 * 返回与 `callAnthropicMessages` 字节同构的 `{ status, body: { model, content, stop_reason, usage } }`。
 */
export async function callOpenAiChatMessages({
  url,
  authToken,
  model,
  system,
  messages,
  tools,
  maxTokens = 4096,
  stream = true,
  thinking = { type: 'disabled' },
  outputConfig,
  providerSort,
  extraHeaders,
  signal,
  headerTimeoutMs = 35_000,
  firstEventTimeoutMs = 35_000,
  idleTimeoutMs = 30_000,
  maxRetries = 2,
  onProgress,
}) {
  const sendBody = async bodyObj => {
    const payload = JSON.stringify(bodyObj);
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported OpenAI gateway URL protocol: ${parsedUrl.protocol}`);
    }
    const isHttps = parsedUrl.protocol === 'https:';
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const agent = getSharedAgent(isHttps);

    const attemptOnce = ({ freshConnection = false } = {}) => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('Request aborted.'));
        return;
      }
      let settled = false;
      let headerTimer;
      let firstEventTimer;
      let idleTimer;
      const cleanup = () => {
        clearTimeout(headerTimer);
        clearTimeout(firstEventTimer);
        clearTimeout(idleTimer);
      };
      const finishOk = val => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };
      const finishErr = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const req = reqFn(url, {
        method: 'POST',
        agent: freshConnection ? false : agent,
        signal,
        headers: {
          ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...(extraHeaders || {}),
        },
      }, res => {
        clearTimeout(headerTimer);
        const status = res.statusCode ?? 502;
        const contentType = String(res.headers['content-type'] || '');
        const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);

        if (status < 200 || status >= 300) {
          const chunks = [];
          let ended = false;
          const errBodyTimeoutMs = Math.min(10_000, Math.max(1_000, idleTimeoutMs));
          const resetErrIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              req.destroy(Object.assign(new Error(`OpenAI gateway HTTP ${status} stalled`), {
                code: 'UPSTREAM_IDLE_TIMEOUT',
                status,
                retryable: RETRYABLE_STATUSES.has(status) || status >= 500,
              }));
            }, errBodyTimeoutMs);
            idleTimer.unref?.();
          };
          resetErrIdle();
          res.on('data', c => { chunks.push(c); resetErrIdle(); });
          res.on('end', () => {
            ended = true;
            const text = Buffer.concat(chunks).toString('utf8');
            const err = new Error(`Model gateway HTTP ${status}: ${text.slice(0, 400)}`);
            err.status = status;
            if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
            finishErr(err);
          });
          res.on('close', () => {
            if (!ended && !settled) {
              const err = new Error(`Model gateway HTTP ${status} closed prematurely`);
              err.status = status;
              err.code = 'ECONNRESET';
              finishErr(err);
            }
          });
          res.on('error', finishErr);
          return;
        }

        if (!contentType.includes('event-stream')) {
          const chunks = [];
          let ended = false;
          const resetIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => req.destroy(Object.assign(new Error(`OpenAI gateway response stalled after ${idleTimeoutMs}ms`), { code: 'UPSTREAM_IDLE_TIMEOUT' })), idleTimeoutMs);
            idleTimer.unref?.();
          };
          resetIdle();
          res.on('data', c => { chunks.push(c); resetIdle(); onProgress?.(); });
          res.on('end', () => {
            ended = true;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              finishOk({ status, body: normalizeOpenAiJsonResponse(parsed) });
            } catch (err) {
              finishErr(err?.code ? err : Object.assign(new Error(`Invalid JSON from OpenAI gateway: ${err.message}`), { retryable: true }));
            }
          });
          res.on('close', () => {
            if (!ended && !settled) finishErr(Object.assign(new Error('OpenAI gateway JSON response closed prematurely.'), { code: 'ECONNRESET', retryable: true }));
          });
          res.on('error', finishErr);
          return;
        }

        const acc = createOpenAiSseAccumulator({
          onEvent: () => {
            clearTimeout(firstEventTimer);
            onProgress?.();
          },
        });
        let buffer = '';
        let ended = false;
        res.setEncoding('utf8');
        firstEventTimer = setTimeout(() => {
          if (acc.getReceivedEvents() === 0) {
            req.destroy(Object.assign(new Error(`OpenAI gateway no SSE event within ${firstEventTimeoutMs}ms`), {
              code: 'UPSTREAM_FIRST_EVENT_TIMEOUT',
              retryable: true,
            }));
          }
        }, firstEventTimeoutMs);
        firstEventTimer.unref?.();
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            req.destroy(Object.assign(new Error(`OpenAI SSE stream stalled for ${idleTimeoutMs}ms`), {
              code: 'UPSTREAM_IDLE_TIMEOUT',
              retryable: true,
            }));
          }, idleTimeoutMs);
          idleTimer.unref?.();
        };
        resetIdle();
        res.on('data', chunk => {
          resetIdle();
          buffer += chunk;
          let nl;
          try {
            while ((nl = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, nl).trimEnd();
              buffer = buffer.slice(nl + 1);
              acc.processLine(line);
            }
          } catch (err) {
            // Report the SSE failure once. Passing it to destroy also emits it on the pooled socket.
            finishErr(err);
            res.destroy();
          }
        });
        res.on('end', () => {
          ended = true;
          try {
            if (buffer.trim()) acc.processLine(buffer.trimEnd());
            const body = acc.finalize();
            if (body.receivedEvents === 0) {
              finishErr(Object.assign(new Error('OpenAI SSE stream ended without events.'), { retryable: true }));
              return;
            }
            if (!body.complete) {
              finishErr(Object.assign(new Error('OpenAI SSE stream ended without finish_reason or [DONE].'), {
                code: 'UPSTREAM_STREAM_TRUNCATED',
                retryable: true,
              }));
              return;
            }
            finishOk({ status, body });
          } catch (err) {
            finishErr(err);
          }
        });
        res.on('close', () => {
          if (!ended && !settled) {
            finishErr(Object.assign(new Error('OpenAI SSE stream closed prematurely.'), { code: 'UPSTREAM_STREAM_TRUNCATED', retryable: true }));
          }
        });
        res.on('error', finishErr);
      });

      headerTimer = setTimeout(() => {
        req.destroy(Object.assign(new Error(`OpenAI gateway header timeout after ${headerTimeoutMs}ms`), {
          code: 'UPSTREAM_HEADER_TIMEOUT',
          retryable: true,
        }));
      }, headerTimeoutMs);
      headerTimer.unref?.();
      req.on('error', finishErr);
      req.write(payload);
      req.end();
    });

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await attemptOnce({ freshConnection: attempt > 0 });
      } catch (err) {
        lastErr = err;
        const errCode = typeof err?.code === 'string' ? err.code : '';
        const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code : '';
        const isRetryable = err?.retryable !== false && (
          RETRYABLE_STATUSES.has(err?.status)
          || err?.retryable === true
          || RETRYABLE_ERROR_CODES.has(errCode)
          || RETRYABLE_ERROR_CODES.has(causeCode)
          || /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|Invalid JSON/i.test(String(err?.message || ''))
        );
        if (!isRetryable || attempt >= maxRetries || signal?.aborted) throw err;
        const backoffMs = err?.retryAfterMs ?? Math.min(4000, 350 * (2 ** attempt) + Math.floor(Math.random() * 120));
        await sleep(backoffMs, undefined, { signal }).catch(() => {});
      }
    }
    throw lastErr;
  };

  const reqBody = convertAnthropicRequestToOpenAi({
    model,
    system,
    messages,
    tools,
    maxTokens,
    stream,
    thinking,
    outputConfig,
    providerSort: providerSort || process.env.AAP_OPENROUTER_PROVIDER_SORT,
    url,
  });
  try {
    return await sendBody(reqBody);
  } catch (err) {
    const msg = String(err?.message || '');
    if (err?.status === 400 && (reqBody.reasoning || reqBody.provider) && /reasoning|provider|sort|unknown|extra_forbidden|unrecognized|unsupported/i.test(msg)) {
      const { reasoning: _r, provider: _p, ...fallbackBody } = reqBody;
      return await sendBody(fallbackBody);
    }
    throw err;
  }
}

/**
 * 统一多协议调用入口：按 `protocol` 或 URL 自动分发到 OpenAI Chat Completions 或 Anthropic Messages。
 */
export async function callModelMessages(opts) {
  if (detectGatewayProtocol(opts?.url, opts?.protocol) === 'openai') {
    return await callOpenAiChatMessages(opts);
  }
  return await callAnthropicMessages(opts);
}
