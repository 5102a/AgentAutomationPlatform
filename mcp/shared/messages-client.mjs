import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

let sharedHttpAgent = null;
let sharedHttpsAgent = null;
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
        blocks[idx] = { type: 'tool_use', id: b.id, name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {} };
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
            blocks[idx].input = JSON.parse(jsonStr);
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
          blocks[idx].input = JSON.parse(jsonStr);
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
  headerTimeoutMs = 35_000,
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
            finishOk({ status, body: parsed });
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
          req.destroy(err);
          finishErr(err);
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
          finishOk({ status, body });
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
      req.destroy(Object.assign(new Error(`Model gateway header timeout after ${headerTimeoutMs}ms`), {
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
