import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';

const sharedHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 30_000 });
const sharedHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 30_000 });
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const REQUEST_TIMEOUT_MS = 45_000;

export const MAX_RETAINED_IMAGES = 2;

/**
 * 滑动窗口上下文裁剪：
 * 1) 只保留最近 maxImages 个 image 块，更早图片折叠为占位文本；
 * 2) 同步裁剪 2 步之前的冗长 OCR / A11y 元素清单文本。
 */
export function pruneMessageImages(messages, maxImages = MAX_RETAINED_IMAGES, { compactText = true } = {}) {
  const imageLocations = [];
  for (let m = 0; m < messages.length; m++) {
    const msg = messages[m];
    if (!Array.isArray(msg.content)) continue;
    for (let b = 0; b < msg.content.length; b++) {
      const block = msg.content[b];
      if (block?.type === 'image') {
        imageLocations.push({ m, b, nested: false });
      } else if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        for (let c = 0; c < block.content.length; c++) {
          if (block.content[c]?.type === 'image') {
            imageLocations.push({ m, b, c, nested: true });
          }
        }
      }
    }
  }

  const dropCount = Math.max(0, imageLocations.length - maxImages);
  if (dropCount === 0) return messages;

  const toDrop = new Set(imageLocations.slice(0, dropCount).map(loc => `${loc.m}:${loc.b}:${loc.c ?? -1}`));
  const prunedMsgIndices = new Set(imageLocations.slice(0, dropCount).map(loc => loc.m));

  const compactOldElementText = text => {
    if (!compactText || typeof text !== 'string' || text.length < 400) return text;
    return text
      .replace(/OCR clickable text elements[\s\S]*$/u, '[earlier OCR element list omitted]')
      .replace(/Initial UI elements:[\s\S]*$/u, '[earlier UI element list omitted]');
  };

  return messages.map((msg, m) => {
    if (!Array.isArray(msg.content)) return msg;
    const isOldMsg = prunedMsgIndices.has(m);
    return {
      ...msg,
      content: msg.content.map((block, b) => {
        if (block?.type === 'image' && toDrop.has(`${m}:${b}:-1`)) {
          return { type: 'text', text: '[earlier screenshot omitted to save context]' };
        }
        if (block?.type === 'text' && isOldMsg) {
          return { ...block, text: compactOldElementText(block.text) };
        }
        if (block?.type === 'tool_result' && Array.isArray(block.content)) {
          return {
            ...block,
            content: block.content.map((inner, c) => {
              if (inner?.type === 'image' && toDrop.has(`${m}:${b}:${c}`)) {
                return { type: 'text', text: '[earlier screenshot omitted to save context]' };
              }
              if (inner?.type === 'text' && isOldMsg) {
                return { ...inner, text: compactOldElementText(inner.text) };
              }
              return inner;
            }),
          };
        }
        return block;
      }),
    };
  });
}

export function formatElementsSummary(a11y, ocrElements) {
  const parts = [];
  if (a11y?.elements?.length) {
    const lines = a11y.elements.slice(0, 80).map(el => {
      const label = [el.title, el.description, el.value].filter(Boolean).join(' | ');
      const flags = [
        !el.enabled ? 'disabled' : null,
        el.focused ? 'focused' : null,
        el.sensitive ? 'SENSITIVE' : null,
        el.toggleState ? `toggle=${el.toggleState}` : null,
        el.isSelected === true ? 'selected' : null,
        el.expandCollapseState && el.expandCollapseState !== 'leaf' ? el.expandCollapseState : null,
        el.rangeValue ? `range=${el.rangeValue.value}[${el.rangeValue.min}..${el.rangeValue.max}]` : null,
      ].filter(Boolean);
      return `${el.id} [${el.role}] (${el.normX},${el.normY})${label ? ` "${label}"` : ''}${flags.length ? ` <${flags.join(',')}>` : ''}`;
    });
    parts.push(`Window: ${a11y.appName || 'unknown'} — ${a11y.windowTitle || 'untitled'}${a11y.truncated ? ' (truncated)' : ''}\n${lines.join('\n')}`);
  }
  if (ocrElements?.length) {
    const ocrLines = ocrElements.slice(0, 120).map(el => `${el.id} [OCR] (${el.normX},${el.normY}) "${el.text}"`);
    parts.push(`OCR clickable text elements (use click({ elementId: "t..." }) for exact hits):\n${ocrLines.join('\n')}`);
  }
  return parts.length ? parts.join('\n\n') : 'No accessibility or OCR elements available.';
}

export async function callMessagesApi({ gatewayUrl, authToken, route, system, messages, tools, maxTokens = 1024, signal }) {
  const payload = JSON.stringify({
    model: route,
    max_tokens: maxTokens,
    thinking: { type: 'disabled' },
    system,
    tools,
    messages,
  });

  const isHttps = gatewayUrl.startsWith('https:');
  const reqFn = isHttps ? httpsRequest : httpRequest;
  const agent = isHttps ? sharedHttpsAgent : sharedHttpAgent;

  const attemptOnce = () => new Promise((resolve, reject) => {
    const req = reqFn(gatewayUrl, {
      method: 'POST',
      agent,
      signal,
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        ...(authToken ? { authorization: `Bearer ${authToken}`, 'x-api-key': authToken } : {}),
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 500;
        if (status >= 200 && status < 300) {
          try {
            resolve({ status, body: JSON.parse(text) });
          } catch (err) {
            reject(new Error(`Invalid JSON from model gateway: ${err.message}`));
          }
          return;
        }
        const err = new Error(`Model gateway HTTP ${status}: ${text.slice(0, 400)}`);
        err.status = status;
        reject(err);
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Model gateway request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });

  try {
    return await attemptOnce();
  } catch (err) {
    const retryable = RETRYABLE_STATUSES.has(err?.status)
      || /Invalid JSON from model gateway|ECONNRESET|socket hang up/i.test(String(err?.message || ''));
    if (retryable && !signal?.aborted) {
      await new Promise(r => setTimeout(r, 350));
      return await attemptOnce();
    }
    throw err;
  }
}
