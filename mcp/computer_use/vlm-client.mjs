import { callAnthropicMessages, destroySharedMessageAgents, resolveThinkingRequestConfig } from '../shared/messages-client.mjs';

export const MAX_RETAINED_IMAGES = 2;
export { destroySharedMessageAgents };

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
  const prunedRootIndices = new Set(imageLocations.slice(0, dropCount).filter(loc => !loc.nested).map(loc => loc.m));

  const compactOldElementText = text => {
    if (!compactText || typeof text !== 'string' || text.length < 400) return text;
    return text.replace(/(^|\n)Observed desktop elements:\n[\s\S]*?\nEnd of desktop elements\.(?=\n|$)/u, '$1[earlier UI element list omitted]');
  };

  return messages.map((msg, m) => {
    if (!Array.isArray(msg.content)) return msg;
    const isOldRoot = prunedRootIndices.has(m);
    return {
      ...msg,
      content: msg.content.map((block, b) => {
        if (block?.type === 'image' && toDrop.has(`${m}:${b}:-1`)) {
          return { type: 'text', text: '[earlier screenshot omitted to save context]' };
        }
        if (block?.type === 'text' && isOldRoot) {
          return { ...block, text: compactOldElementText(block.text) };
        }
        if (block?.type === 'tool_result' && Array.isArray(block.content)) {
          const hadImage = block.content.some(inner => inner?.type === 'image');
          const stillHasImage = block.content.some((inner, c) => inner?.type === 'image' && !toDrop.has(`${m}:${b}:${c}`));
          return {
            ...block,
            content: block.content.map((inner, c) => {
              if (inner?.type === 'image' && toDrop.has(`${m}:${b}:${c}`)) {
                return { type: 'text', text: '[earlier screenshot omitted to save context]' };
              }
              if (inner?.type === 'text' && hadImage && !stillHasImage) {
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
  return parts.length ? `Observed desktop elements:\n${parts.join('\n\n')}\nEnd of desktop elements.` : 'No accessibility or OCR elements available.';
}

export async function callMessagesApi({ gatewayUrl, authToken, route, thinking, system, messages, tools, maxTokens = 1024, signal, onProgress }) {
  const thinkingCfg = resolveThinkingRequestConfig(process.env, thinking);
  return await callAnthropicMessages({
    url: gatewayUrl,
    authToken,
    model: route,
    system,
    messages,
    tools,
    maxTokens: Math.max(maxTokens, thinkingCfg.minMaxTokens),
    thinking: thinkingCfg.thinking,
    ...(thinkingCfg.outputConfig ? { outputConfig: thinkingCfg.outputConfig } : {}),
    stream: true,
    signal,
    headerTimeoutMs: 20_000,
    firstEventTimeoutMs: 35_000,
    idleTimeoutMs: 30_000,
    maxRetries: 2,
    onProgress,
  });
}
