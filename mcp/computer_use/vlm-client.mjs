import {
  applyPromptCacheBreakpoints,
  callModelMessages,
  destroySharedMessageAgents,
  detectGatewayProtocol,
  resolveThinkingRequestConfig,
} from '../shared/messages-client.mjs';

export const MAX_RETAINED_IMAGES = 2;
export { destroySharedMessageAgents };

/**
 * 滑动窗口上下文裁剪：
 * 1) 只保留最近 maxImages 个 image 块，更早图片折叠为占位文本；
 * 2) 同步裁剪 2 步之前的冗长 OCR / A11y 元素清单文本。
 */
export function pruneMessageImages(messages, maxImages = MAX_RETAINED_IMAGES, { compactText = true, foldStride = 1 } = {}) {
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

  const excess = imageLocations.length - maxImages;
  const dropCount = foldStride > 1
    ? (excess >= foldStride ? Math.floor(excess / foldStride) * foldStride : 0)
    : Math.max(0, excess);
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
    const lines = a11y.elements.slice(0, 110).map(el => {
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

let cachedPromptCacheEnabled = true;
let cachedThinkingControlSupported = true;

export async function callMessagesApi({ gatewayUrl, authToken, route, protocol, providerSort, thinking, system, messages, tools, maxTokens = 1024, signal, onProgress }) {
  const resolvedProtocol = detectGatewayProtocol(gatewayUrl, protocol);
  const thinkingCfg = resolveThinkingRequestConfig(process.env, thinking);
  const usePromptCache = resolvedProtocol === 'anthropic'
    && cachedPromptCacheEnabled
    && process.env.AAP_DISABLE_PROMPT_CACHE !== '1';
  const invoke = async (enableCache, sendThinking) => {
    const cached = resolvedProtocol === 'anthropic'
      ? applyPromptCacheBreakpoints({
          systemPrompt: system,
          anthropicTools: tools,
          messages,
          enablePromptCache: enableCache,
        })
      : { system, tools, messages };
    return await callModelMessages({
      url: gatewayUrl,
      authToken,
      model: route,
      protocol: resolvedProtocol,
      providerSort,
      system: cached.system,
      messages: cached.messages,
      tools: cached.tools,
      maxTokens: Math.max(maxTokens, thinkingCfg.minMaxTokens),
      ...(sendThinking ? { thinking: thinkingCfg.thinking } : {}),
      ...(sendThinking && thinkingCfg.outputConfig ? { outputConfig: thinkingCfg.outputConfig } : {}),
      stream: true,
      signal,
      headerTimeoutMs: thinking && thinking !== 'off' ? 45_000 : 35_000,
      firstEventTimeoutMs: 35_000,
      idleTimeoutMs: 30_000,
      maxRetries: 2,
      onProgress,
    });
  };
  try {
    return await invoke(usePromptCache, cachedThinkingControlSupported);
  } catch (err) {
    const msg = String(err?.message || '');
    const nonParam400 = /context.?length|max.?tokens|too.?long|content.?filter|safety/i.test(msg);
    if (err?.status === 400 && !nonParam400) {
      const explicitCacheErr = usePromptCache && /cache_control|ephemeral/i.test(msg);
      const explicitThinkingErr = cachedThinkingControlSupported && /thinking/i.test(msg);
      if (explicitCacheErr || explicitThinkingErr) {
        if (explicitCacheErr) cachedPromptCacheEnabled = false;
        if (explicitThinkingErr) cachedThinkingControlSupported = false;
        return await invoke(cachedPromptCacheEnabled && process.env.AAP_DISABLE_PROMPT_CACHE !== '1', cachedThinkingControlSupported);
      }
      if (cachedThinkingControlSupported) {
        try {
          return await invoke(usePromptCache, false);
        } catch (err2) {
          const msg2 = String(err2?.message || '');
          const nonParam400_2 = /context.?length|max.?tokens|too.?long|content.?filter|safety/i.test(msg2);
          if (usePromptCache && err2?.status === 400 && !nonParam400_2) {
            return await invoke(false, false);
          }
          throw err2;
        }
      }
      if (usePromptCache) {
        return await invoke(false, false);
      }
    }
    throw err;
  }
}
