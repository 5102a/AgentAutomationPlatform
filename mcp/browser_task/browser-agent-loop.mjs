import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callAnthropicMessages } from '../shared/messages-client.mjs';
import { sanitizeTraceText } from '../shared/trace-engine.mjs';

const TOOL_PREFIX = 'mcp__stagehand__';
const MAX_RETAINED_SNAPSHOTS = 2;
const MAX_RETAINED_IMAGES = 2;
const FOLD_SNAPSHOT_MIN_CHARS = 700;
const INITIAL_SNAPSHOT_MARKER = '\n\n[INITIAL PAGE SNAPSHOT ALREADY LOADED AT ';

/**
 * 折叠较早轮次的大体积 DOM 快照（含首轮注入的初始快照）与历史截图，
 * 只保留最近 N 份完整上下文，显著降低长程浏览器任务中后期的输入 Token 与模型 TTFT。
 */
export function compactBrowserMessages(messages, {
  maxSnapshots = MAX_RETAINED_SNAPSHOTS,
  maxImages = MAX_RETAINED_IMAGES,
  minSnapshotChars = FOLD_SNAPSHOT_MIN_CHARS,
  foldStride = 1,
} = {}) {
  const snapshotRefs = [];
  const imageRefs = [];

  for (let mIdx = 0; mIdx < messages.length; mIdx += 1) {
    const msg = messages[mIdx];
    if (msg.role !== 'user') continue;
    if (mIdx === 0 && typeof msg.content === 'string') {
      const markerIdx = msg.content.indexOf(INITIAL_SNAPSHOT_MARKER);
      if (markerIdx !== -1 && (msg.content.length - markerIdx) >= minSnapshotChars) {
        snapshotRefs.push({ mIdx, bIdx: -1, kind: 'initial_prompt', markerIdx });
      }
      continue;
    }
    if (mIdx === 0 && Array.isArray(msg.content)) {
      for (let bIdx = 0; bIdx < msg.content.length; bIdx += 1) {
        const block = msg.content[bIdx];
        if (block?.type === 'text' && typeof block.text === 'string') {
          const markerIdx = block.text.indexOf(INITIAL_SNAPSHOT_MARKER);
          if (markerIdx !== -1 && (block.text.length - markerIdx) >= minSnapshotChars) {
            snapshotRefs.push({ mIdx, bIdx, kind: 'initial_prompt_block', markerIdx });
          }
        }
      }
      // 首轮参考图（referenceImages）属于任务输入约束，不参与历史截图折叠
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (let bIdx = 0; bIdx < msg.content.length; bIdx += 1) {
      const block = msg.content[bIdx];
      if (block?.type !== 'tool_result') continue;
      if (typeof block.content === 'string') {
        if (block.content.length >= minSnapshotChars && /\bURL:\s*https?:\/\//.test(block.content)) {
          snapshotRefs.push({ mIdx, bIdx, kind: 'string' });
        }
      } else if (Array.isArray(block.content)) {
        for (let cIdx = 0; cIdx < block.content.length; cIdx += 1) {
          const item = block.content[cIdx];
          if (item?.type === 'text' && typeof item.text === 'string'
              && item.text.length >= minSnapshotChars && /\bURL:\s*https?:\/\//.test(item.text)) {
            snapshotRefs.push({ mIdx, bIdx, cIdx, kind: 'item' });
          } else if (item?.type === 'image') {
            imageRefs.push({ mIdx, bIdx, cIdx });
          }
        }
      }
    }
  }

  const rawFoldSnap = Math.max(0, snapshotRefs.length - maxSnapshots);
  const stride = Math.max(1, Math.floor(Number(foldStride) || 1));
  const foldSnapCount = stride > 1 ? Math.floor(rawFoldSnap / stride) * stride : rawFoldSnap;
  const foldImgCount = Math.max(0, imageRefs.length - maxImages);
  if (foldSnapCount === 0 && foldImgCount === 0) return messages;

  const snapSet = new Set(snapshotRefs.slice(0, foldSnapCount).map(r => `${r.mIdx}:${r.bIdx}:${r.cIdx ?? -1}`));
  const imgSet = new Set(imageRefs.slice(0, foldImgCount).map(r => `${r.mIdx}:${r.bIdx}:${r.cIdx}`));

  const summarizeSnapshot = text => {
    const firstLine = text.split(/\r?\n/u, 1)[0]?.slice(0, 140) || '';
    const urlMatch = text.match(/\bURL:\s*(\S+)/);
    const urlNote = urlMatch ? ` at ${urlMatch[1]}` : '';
    return `${firstLine ? firstLine + ' ' : ''}[Earlier page snapshot folded (${text.length} chars)${urlNote}. Use latest snapshot for current IDs.]`;
  };

  return messages.map((msg, mIdx) => {
    if (msg.role !== 'user') return msg;
    if (mIdx === 0 && typeof msg.content === 'string' && snapSet.has('0:-1:-1')) {
      const markerIdx = msg.content.indexOf(INITIAL_SNAPSHOT_MARKER);
      if (markerIdx !== -1) {
        const prefix = msg.content.slice(0, markerIdx);
        const snapPart = msg.content.slice(markerIdx);
        const headerLine = snapPart.trimStart().split(/\r?\n/u, 1)[0] || '[INITIAL PAGE SNAPSHOT]';
        return {
          ...msg,
          content: `${prefix}\n\n${headerLine} [Folded (${snapPart.length} chars) — newer snapshots are available below.]`,
        };
      }
    }
    if (mIdx === 0 && Array.isArray(msg.content)) {
      let changed = false;
      const nextContent = msg.content.map((block, bIdx) => {
        if (block?.type === 'text' && typeof block.text === 'string' && snapSet.has(`0:${bIdx}:-1`)) {
          const markerIdx = block.text.indexOf(INITIAL_SNAPSHOT_MARKER);
          if (markerIdx !== -1) {
            changed = true;
            const prefix = block.text.slice(0, markerIdx);
            const snapPart = block.text.slice(markerIdx);
            const headerLine = snapPart.trimStart().split(/\r?\n/u, 1)[0] || '[INITIAL PAGE SNAPSHOT]';
            return {
              ...block,
              text: `${prefix}\n\n${headerLine} [Folded (${snapPart.length} chars) — newer snapshots are available below.]`,
            };
          }
        }
        return block;
      });
      return changed ? { ...msg, content: nextContent } : msg;
    }
    if (!Array.isArray(msg.content)) return msg;
    let changed = false;
    const nextContent = msg.content.map((block, bIdx) => {
      if (block?.type !== 'tool_result') return block;
      if (typeof block.content === 'string') {
        if (snapSet.has(`${mIdx}:${bIdx}:-1`)) {
          changed = true;
          return { ...block, content: summarizeSnapshot(block.content) };
        }
        return block;
      }
      if (Array.isArray(block.content)) {
        let subChanged = false;
        const nextItems = block.content.map((item, cIdx) => {
          const key = `${mIdx}:${bIdx}:${cIdx}`;
          if (snapSet.has(key)) {
            subChanged = true;
            return { type: 'text', text: summarizeSnapshot(item.text) };
          }
          if (imgSet.has(key)) {
            subChanged = true;
            return { type: 'text', text: '[Earlier screenshot folded to save context tokens.]' };
          }
          return item;
        });
        if (subChanged) {
          changed = true;
          return { ...block, content: nextItems };
        }
      }
      return block;
    });
    return changed ? { ...msg, content: nextContent } : msg;
  });
}

function mcpContentToAnthropicToolResult(content) {
  if (!Array.isArray(content) || content.length === 0) return '';
  if (content.length === 1 && content[0]?.type === 'text') return content[0].text;
  const parts = [];
  for (const item of content) {
    if (item?.type === 'text') {
      parts.push({ type: 'text', text: item.text ?? '' });
    } else if (item?.type === 'image' && item.data) {
      parts.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: item.mimeType || 'image/jpeg',
          data: item.data,
        },
      });
    }
  }
  return parts.length > 0 ? parts : '';
}

/**
 * 进程内轻量 Browser Agent Loop：
 * 直接经 InMemoryTransport 调用 Stagehand MCP 工具，并经共享流式客户端直连模型网关，
 * 自动折叠历史 DOM 快照与截图，并在最终结构化输出遇到 max_tokens 截断时自动升档重试一次。
 */
export async function runInProcessBrowserAgent({
  mcpServer,
  gatewayUrl,
  authToken,
  model,
  maxRetainedImages = MAX_RETAINED_IMAGES,
  initialImages = [],
  systemPrompt,
  initialPrompt,
  allowedTools,
  maxTurns,
  signal,
  onProgress,
  onToolUse,
  onToolResult,
  onModelTurn,
}) {
  const client = new Client({ name: 'aap-browser-inprocess-loop', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  const totalUsage = { input_tokens: 0, output_tokens: 0 };
  const models = new Set();
  const requestDurationsMs = [];
  let modelRequests = 0;
  let upgradedMaxTokens = false;

  const summarizeTimings = () => ({
    requests: modelRequests,
    totalMs: requestDurationsMs.reduce((sum, v) => sum + v, 0),
    maxMs: requestDurationsMs.length ? Math.max(...requestDurationsMs) : 0,
    durationsMs: [...requestDurationsMs],
  });

  try {
    const listed = await client.listTools();
    const allowedSet = new Set(allowedTools);
    const anthropicTools = [];
    const wireToLocal = new Map();

    for (const tool of listed.tools || []) {
      const wireName = TOOL_PREFIX + tool.name;
      if (!allowedSet.has(wireName)) continue;
      wireToLocal.set(wireName, tool.name);
      anthropicTools.push({
        name: wireName,
        description: tool.description || '',
        input_schema: tool.inputSchema || { type: 'object', properties: {} },
      });
    }

    const validInitialImages = Array.isArray(initialImages) ? initialImages.filter(img => img?.data) : [];
    const initialContent = validInitialImages.length > 0
      ? [
          { type: 'text', text: initialPrompt },
          ...validInitialImages.flatMap((img, idx) => ([
            ...(img.label ? [{ type: 'text', text: `[Reference image #${idx + 1}: ${img.label}]` }] : []),
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: img.mimeType || 'image/png',
                data: img.data,
              },
            },
          ])),
        ]
      : initialPrompt;
    const messages = [{ role: 'user', content: initialContent }];
    const recentCallSigs = [];
    let consecutiveErrorTurns = 0;

    for (let turn = 0; turn < maxTurns; turn += 1) {
      signal?.throwIfAborted();
      // 按 stride=3 分批折叠历史快照，保持连续 3 轮 LLM KV 前缀缓存热命中，避免每轮改写前缀导致全量重算
      const compacted = compactBrowserMessages(messages, {
        maxSnapshots: 3,
        maxImages: maxRetainedImages,
        foldStride: 3,
      });
      const sendTurn = async (turnMaxTokens, upgraded = false) => {
        modelRequests += 1;
        const started = performance.now();
        const { body } = await callAnthropicMessages({
          url: gatewayUrl,
          authToken,
          model,
          system: systemPrompt,
          messages: compacted,
          tools: anthropicTools,
          maxTokens: turnMaxTokens,
          thinking: { type: 'disabled' },
          stream: true,
          signal,
          onProgress: () => onProgress?.(false),
        });
        const durationMs = Math.round(performance.now() - started);
        requestDurationsMs.push(durationMs);
        if (typeof body.model === 'string' && body.model.trim()) {
          models.add(body.model.trim());
        }
        const inTok = body.usage?.input_tokens || 0;
        const outTok = body.usage?.output_tokens || 0;
        const cacheReadTok = body.usage?.cache_read_input_tokens || 0;
        const cacheCreateTok = body.usage?.cache_creation_input_tokens || 0;
        totalUsage.input_tokens += inTok;
        totalUsage.output_tokens += outTok;
        if (cacheReadTok > 0) totalUsage.cache_read_input_tokens = (totalUsage.cache_read_input_tokens || 0) + cacheReadTok;
        if (cacheCreateTok > 0) totalUsage.cache_creation_input_tokens = (totalUsage.cache_creation_input_tokens || 0) + cacheCreateTok;
        onProgress?.(true);
        const content = Array.isArray(body.content) ? body.content : [];
        const stopReason = body.stop_reason || 'end_turn';
        const plannedTools = content.filter(b => b.type === 'tool_use').map(b => String(b.name || '').replace(TOOL_PREFIX, ''));
        const thoughtSummary = sanitizeTraceText(
          content.filter(b => b.type === 'text').map(b => b.text).join(' '),
          200,
        );
        await onModelTurn?.({
          turn: modelRequests,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : model,
          durationMs,
          stopReason,
          inputTokens: inTok,
          outputTokens: outTok,
          ...(cacheReadTok > 0 ? { cacheReadInputTokens: cacheReadTok } : {}),
          messageCount: compacted.length,
          plannedTools,
          ...(thoughtSummary ? { thoughtSummary } : {}),
          ...(upgraded ? { maxTokensUpgraded: true } : {}),
        });
        return { content, stopReason };
      };

      let turnReply = await sendTurn(upgradedMaxTokens ? 4096 : 1536, false);
      let contentBlocks = turnReply.content;
      let toolUses = contentBlocks.filter(block => block.type === 'tool_use');

      // 最终 JSON 输出因 1536 token 上限被截断时，自动提升至 4096 重试当前轮次一次
      if (toolUses.length === 0 && turnReply.stopReason === 'max_tokens' && !upgradedMaxTokens) {
        upgradedMaxTokens = true;
        turnReply = await sendTurn(4096, true);
        contentBlocks = turnReply.content;
        toolUses = contentBlocks.filter(block => block.type === 'tool_use');
      }

      messages.push({ role: 'assistant', content: contentBlocks });

      if (toolUses.length === 0) {
        const finalText = contentBlocks
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
          .trim();
        return {
          subtype: 'success',
          result: finalText,
          usage: totalUsage,
          turns: turn + 1,
          models: [...models],
          requests: modelRequests,
          timings: summarizeTimings(),
        };
      }

      const toolResults = [];
      let turnAllErrors = toolUses.length > 0;
      const turnSigs = [];
      for (const call of toolUses) {
        signal?.throwIfAborted();
        const localName = wireToLocal.get(call.name);
        turnSigs.push(`${localName || call.name}:${JSON.stringify(call.input ?? {})}`);
        await onToolUse?.(call);
        if (!localName) {
          const errMsg = `Tool "${call.name}" is not allowed in this browser task.`;
          await onToolResult?.(call, true);
          toolResults.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: errMsg });
          continue;
        }
        let callRes;
        try {
          callRes = await client.callTool({ name: localName, arguments: call.input ?? {} });
        } catch (error) {
          callRes = { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] };
        }
        const isError = Boolean(callRes?.isError);
        if (!isError) turnAllErrors = false;
        await onToolResult?.(call, isError);
        onProgress?.(true);
        toolResults.push({
          type: 'tool_result',
          tool_use_id: call.id,
          ...(isError ? { is_error: true } : {}),
          content: mcpContentToAnthropicToolResult(callRes?.content),
        });
      }
      consecutiveErrorTurns = turnAllErrors ? consecutiveErrorTurns + 1 : 0;
      const sig = turnSigs.join('|');
      recentCallSigs.push(sig);
      if (recentCallSigs.length > 3) recentCallSigs.shift();
      const repeatedStall = recentCallSigs.length === 3 && recentCallSigs.every(s => s === sig);
      if ((repeatedStall || consecutiveErrorTurns >= 3) && toolResults.length > 0) {
        const lastRes = toolResults[toolResults.length - 1];
        const nudge = '\n\n[LOOP GUARD: The last 3 turns repeated identical calls or failed without progress. Change strategy immediately: use a search/filter control, try an alternate element ID, or return your verified result if the goal is already complete.]';
        if (typeof lastRes.content === 'string') {
          lastRes.content += nudge;
        } else if (Array.isArray(lastRes.content)) {
          lastRes.content.push({ type: 'text', text: nudge.trim() });
        }
      }
      messages.push({ role: 'user', content: toolResults });
    }

    return {
      subtype: 'error_max_turns',
      result: '',
      usage: totalUsage,
      turns: maxTurns,
      models: [...models],
      requests: modelRequests,
      timings: summarizeTimings(),
    };
  } finally {
    await client.close().catch(() => {});
    await mcpServer.close().catch(() => {});
  }
}
