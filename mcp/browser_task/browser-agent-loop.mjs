import { createHash } from 'node:crypto';
import { checkProgress, progressHint, progressMode, shadowProgress } from './browser-progress.mjs';
import { SNAPSHOT_DELTA_HEADER_RE, detectSnapshotMeta, resolveSafeSnapshotFoldCount } from './snapshot-delta.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { applyPromptCacheBreakpoints, callModelMessages, detectGatewayProtocol, resolveThinkingRequestConfig } from '../shared/messages-client.mjs';
import { sanitizeTraceText } from '../shared/trace-engine.mjs';

const TOOL_PREFIX = 'mcp__stagehand__';
const MAX_RETAINED_SNAPSHOTS = 2;
const MAX_RETAINED_IMAGES = 2;
const FOLD_SNAPSHOT_MIN_CHARS = 700;
const INITIAL_SNAPSHOT_MARKER = '\n\n[INITIAL PAGE SNAPSHOT ALREADY LOADED AT ';

/**
 * 提取一轮工具回执中页面态快照的规范化指纹（剥离时间预算告警与 Loop Guard 提示），
 * 用于识别“动作参数在变化但页面状态连续多轮零进展”的语义停滞。
 */
export function computeToolResultStateHash(toolResults = []) {
  if (!Array.isArray(toolResults) || toolResults.length === 0) return null;
  const chunks = [];
  for (const res of toolResults) {
    if (!res || res.is_error) continue;
    const raw = typeof res.content === 'string'
      ? res.content
      : Array.isArray(res.content)
        ? res.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
        : '';
    if (!raw || !/\bURL:\s*https?:\/\//.test(raw)) continue;
    const deltaMatch = /^\[SNAPSHOT DELTA #\d+ vs Anchor #\d+\s*\|\s*hash=([a-f0-9]+)/m.exec(raw);
    if (deltaMatch?.[1]) {
      chunks.push(`delta:${deltaMatch[1]}`);
      continue;
    }
    const normalized = raw
      .replace(/^\[TIME BUDGET WARNING:[^\n]*\]\n?/gm, '')
      .replace(/\n*\[LOOP GUARD:[^\]]*\]/g, '')
      .replace(/^\[(?:ACTION VERIFIED|ACTION CONTRADICTED)[^\n]*\]\n?/gm, '')
      .replace(/^\[(?:TRANSIENT EVENT|BATCH STOPPED EARLY):[^\n]*\]\n?/gm, '')
      .replace(/^Executed \d+\/\d+ action\(s\)[^\n]*\n?/m, '')
      .trim();
    if (normalized) chunks.push(normalized.slice(0, 6000) + `#len=${normalized.length}`);
  }
  if (chunks.length === 0) return null;
  return createHash('sha1').update(chunks.join('\n---\n')).digest('hex').slice(0, 16);
}

/**
 * 通用循环与停滞检测器：
 * 1) 连续 3 轮工具错误（consecutive_errors）
 * 2) 连续 3 轮完全相同调用（exact_repeat: A-A-A）
 * 3) 2-周期或 3-周期震荡（oscillation: A-B-A-B 或 A-B-C-A-B-C）
 * 4) 语义状态停滞（state_stagnation: 连续 4 轮快照指纹完全不变）
 */
export function detectLoopStagnation({ recentCallSigs = [], recentStateHashes = [], consecutiveErrorTurns = 0 } = {}) {
  if (consecutiveErrorTurns >= 3) {
    return {
      kind: 'consecutive_errors',
      nudge: '\n\n[LOOP GUARD: The last 3 turns all failed. Stop repeating failing calls; take a fresh snapshot, inspect current errors/controls, or switch to an alternate verified path.]',
    };
  }
  const n = recentCallSigs.length;
  if (n >= 3 && recentCallSigs[n - 1] === recentCallSigs[n - 2] && recentCallSigs[n - 2] === recentCallSigs[n - 3]) {
    return {
      kind: 'exact_repeat',
      nudge: '\n\n[LOOP GUARD: The last 3 turns repeated identical calls without progress. Change strategy immediately: use a search/filter control, try an alternate element ID, or return your verified result if the goal is already complete.]',
    };
  }
  if (n >= 4 && recentCallSigs[n - 1] === recentCallSigs[n - 3] && recentCallSigs[n - 2] === recentCallSigs[n - 4] && recentCallSigs[n - 1] !== recentCallSigs[n - 2]) {
    return {
      kind: 'oscillation',
      nudge: '\n\n[LOOP GUARD: Oscillation detected (alternating A->B->A->B without advancing). Break the cycle now: inspect the full snapshot or use a different filter/navigation control instead of toggling back and forth.]',
    };
  }
  if (n >= 6
      && recentCallSigs[n - 1] === recentCallSigs[n - 4]
      && recentCallSigs[n - 2] === recentCallSigs[n - 5]
      && recentCallSigs[n - 3] === recentCallSigs[n - 6]
      && new Set([recentCallSigs[n - 1], recentCallSigs[n - 2], recentCallSigs[n - 3]]).size > 1) {
    return {
      kind: 'oscillation',
      nudge: '\n\n[LOOP GUARD: Repeating 3-step cycle detected without progress. Stop cycling and take a fundamentally different path or return your verified findings now.]',
    };
  }
  const sLen = recentStateHashes.length;
  if (sLen >= 4) {
    const tail = recentStateHashes.slice(-4);
    if (tail[0] && tail.every(h => h === tail[0])) {
      return {
        kind: 'state_stagnation',
        nudge: '\n\n[LOOP GUARD: Page state has not changed across the last 4 turns despite actions. Check whether the target is disabled/occluded, requires a different control/scroll container/tab, or whether the goal is already satisfied.]',
      };
    }
  }
  return null;
}

const CONCISE_ACK_RE = /^(?:ok|okay|done|completed|captured|saved|verified|success|已完成|已截图|截图已完成|已保存|确认|好的|没问题)[.。!！]*$/i;

/**
 * 在纯只读/单步截图观测完成后，若模型输出简短纯文本确认（如 "OK"）而漏包终态 JSON，
 * 直接在本地合成合法终态 JSON，省去一整轮无意义的 Turn-3 JSON 修复大模型往返（实测占 29.8% 任务）。
 * 含写动作或草稿/否定措辞时严格返回 null，保留原 JSON 补推逻辑。
 */
export function tryCoerceConcisePlainFinalText({ finalText, executedTools, lastObservedUrl, hasMutated = false } = {}) {
  if (hasMutated || !executedTools || executedTools.size === 0) return null;
  const trimmed = typeof finalText === 'string' ? finalText.trim() : '';
  if (!trimmed || trimmed.length > 80 || trimmed.includes('\n')) return null;
  if (!CONCISE_ACK_RE.test(trimmed)) return null;
  return JSON.stringify({
    completed: true,
    answer: trimmed,
    sources: lastObservedUrl ? [lastObservedUrl] : [],
  });
}

function extractUrlFromToolResultText(text) {
  if (typeof text !== 'string' || !text) return '';
  const urlLine = /\bURL:\s*(https?:\/\/[^\s"'<>]+)/.exec(text);
  if (urlLine?.[1]) return urlLine[1];
  const jsonUrl = /"url"\s*:\s*"(https?:\/\/[^"]+)"/.exec(text);
  if (jsonUrl?.[1]) return jsonUrl[1];
  return '';
}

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
        snapshotRefs.push({ mIdx, bIdx: -1, kind: 'initial_prompt', markerIdx, text: msg.content.slice(markerIdx) });
      }
      continue;
    }
    if (mIdx === 0 && Array.isArray(msg.content)) {
      for (let bIdx = 0; bIdx < msg.content.length; bIdx += 1) {
        const block = msg.content[bIdx];
        if (block?.type === 'text' && typeof block.text === 'string') {
          const markerIdx = block.text.indexOf(INITIAL_SNAPSHOT_MARKER);
          if (markerIdx !== -1 && (block.text.length - markerIdx) >= minSnapshotChars) {
            snapshotRefs.push({ mIdx, bIdx, kind: 'initial_prompt_block', markerIdx, text: block.text.slice(markerIdx) });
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
        if ((block.content.length >= minSnapshotChars || SNAPSHOT_DELTA_HEADER_RE.test(block.content)) && /\bURL:\s*https?:\/\//.test(block.content)) {
          snapshotRefs.push({ mIdx, bIdx, kind: 'string', text: block.content });
        }
      } else if (Array.isArray(block.content)) {
        for (let cIdx = 0; cIdx < block.content.length; cIdx += 1) {
          const item = block.content[cIdx];
          if (item?.type === 'text' && typeof item.text === 'string'
              && (item.text.length >= minSnapshotChars || SNAPSHOT_DELTA_HEADER_RE.test(item.text))
              && /\bURL:\s*https?:\/\//.test(item.text)) {
            snapshotRefs.push({ mIdx, bIdx, cIdx, kind: 'item', text: item.text });
          } else if (item?.type === 'image') {
            imageRefs.push({ mIdx, bIdx, cIdx });
          }
        }
      }
    }
  }

  const snapshotMetas = snapshotRefs.map(ref => detectSnapshotMeta(ref.text));
  const foldSnapCount = resolveSafeSnapshotFoldCount(snapshotMetas, { maxSnapshots, foldStride });
  const foldImgCount = Math.max(0, imageRefs.length - maxImages);
  if (foldSnapCount === 0 && foldImgCount === 0) return messages;

  const snapSet = new Set(snapshotRefs.slice(0, foldSnapCount).map(r => `${r.mIdx}:${r.bIdx}:${r.cIdx ?? -1}`));
  const imgSet = new Set(imageRefs.slice(0, foldImgCount).map(r => `${r.mIdx}:${r.bIdx}:${r.cIdx}`));

  const summarizeSnapshot = text => {
    const rawLines = text.split(/\r?\n/u);
    const firstLine = rawLines[0]?.slice(0, 140) || '';
    const urlMatch = text.match(/\bURL:\s*(\S+)/);
    const urlNote = urlMatch ? ` at ${urlMatch[1]}` : '';
    const highlights = [];
    for (const ln of rawLines) {
      const trimmed = ln.trim();
      if (!trimmed) continue;
      if (/^\[(?:STATE DELTA|NEW FAILED REQUEST|NEW PAGE ERROR|NEW CONSOLE ERROR|ACCESS_GATE_DETECTED)\b/.test(trimmed)) {
        highlights.push(trimmed.slice(0, 140));
        if (highlights.length >= 3) break;
      }
    }
    if (highlights.length < 3) {
      const headingLine = rawLines.find(ln => /^\s*(?:\[\d+(?:-\d+)*\]\s*)?heading\b/i.test(ln));
      if (headingLine) highlights.push(headingLine.trim().slice(0, 100));
    }
    const memo = highlights.length > 0 ? ` Key state: ${highlights.join(' | ').slice(0, 340)}.` : '';
    return `${firstLine ? firstLine + ' ' : ''}[Earlier page snapshot folded (${text.length} chars)${urlNote}.${memo} Use latest snapshot for current IDs.]`;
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

/**
 * 为 Anthropic `/v1/messages` 请求挂载稳定静态前缀缓存断点（system + tools 尾项）。
 * 默认不改写历史 messages 数组形态，避免在自动前缀缓存引擎（如 DeepSeek KV Cache）上
 * 因轮次间来回包裹/解包 message block 破坏字节级前缀命中；仅当显式开启 `cacheMessageBreakpoint`
 * 时才为倒数第二条 user 消息附加断点。
 */
export { applyPromptCacheBreakpoints };

function hasTerminalCompletedJson(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const checkCandidate = raw => {
    try {
      const parsed = JSON.parse(raw);
      return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.completed === 'boolean');
    } catch {
      return false;
    }
  };
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && checkCandidate(trimmed)) return true;
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const body = match[1]?.trim();
    if (body && body.startsWith('{') && checkCandidate(body)) return true;
  }
  // 扫描平衡的 {...} 对象块，避免正文提及 `"completed":` 字面量被误判为终态 JSON
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          const candidate = text.slice(start, i + 1);
          if (candidate.includes('"completed"') && checkCandidate(candidate)) return true;
          start = -1;
        }
      }
    }
  }
  return false;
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
  control,
  gatewayUrl,
  authToken,
  model,
  protocol = 'auto',
  providerSort = '',
  resolveEscalationTarget = null,
  thinking,
  maxRetainedImages = MAX_RETAINED_IMAGES,
  initialImages = [],
  systemPrompt,
  initialPrompt,
  allowedTools,
  fallbackTools = allowedTools,
  maxTurns,
  deadlineAt,
  budgetMs,
  signal,
  onProgress,
  onToolUse,
  onToolResult,
  onModelTurn,
  progressCheck,
}) {
  if (control?.stopSignal) signal = signal ? AbortSignal.any([signal, control.stopSignal]) : control.stopSignal;
  const client = new Client({ name: 'aap-browser-inprocess-loop', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  const totalUsage = { input_tokens: 0, output_tokens: 0 };
  const models = new Set();
  const requestDurationsMs = [];
  let modelRequests = 0;
  let upgradedMaxTokens = false;
  let jsonFinalizedOnce = false;
  const shadowWindow = { closed: false };

  const summarizeTimings = () => ({
    requests: modelRequests,
    totalMs: requestDurationsMs.reduce((sum, v) => sum + v, 0),
    maxMs: requestDurationsMs.length ? Math.max(...requestDurationsMs) : 0,
    durationsMs: [...requestDurationsMs],
  });

  try {
    const listed = await client.listTools();
    let allowedSet = new Set(allowedTools);
    const fullAllowedSet = new Set(Array.isArray(fallbackTools) && fallbackTools.length > 0 ? fallbackTools : allowedTools);
    let anthropicTools = [];
    let wireToLocal = new Map();
    const rebuildToolRoster = () => {
      anthropicTools = [];
      wireToLocal = new Map();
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
    };
    rebuildToolRoster();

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
    const recentStateHashes = [];
    const executedTools = new Set();
    let hasMutated = false;
    let lastObservedUrl = extractUrlFromToolResultText(initialPrompt);
    let consecutiveErrorTurns = 0;
    const mode = progressMode(progressCheck);
    const progressTurn = mode ? progressCheck.turn : undefined;
    const warnThresholdMs = Number.isFinite(budgetMs) ? Math.max(25_000, Math.round(budgetMs * 0.22)) : 25_000;
    let snapshotStreak = 0;
    let previousSnapshot;
    let lastLoopGuardTurn = -10;
    let activeGatewayUrl = gatewayUrl;
    let activeAuthToken = authToken;
    let activeModel = model;
    let activeProtocol = detectGatewayProtocol(gatewayUrl, protocol);
    let activeProviderSort = providerSort;
    let promptCacheEnabled = activeProtocol === 'anthropic' && process.env.AAP_DISABLE_PROMPT_CACHE !== '1';
    let disableThinkingSupported = true;
    let thinkingCfg = resolveThinkingRequestConfig(process.env, thinking);
    let escalatedRecovery = false;

    async function reconcileTakeover() {
      if (!control) return false;
      const snapshot = await control.recover(control.reobserve);
      if (!snapshot) return false;
      snapshotStreak = consecutiveErrorTurns = 0;
      previousSnapshot = undefined;
      recentCallSigs.length = recentStateHashes.length = 0;
      lastObservedUrl = extractUrlFromToolResultText(snapshot);
      messages.push({ role: 'user', content:
        'A human intervened. Discard all earlier action plans and element IDs. Reconcile the current page against the original goal. '
        + 'Skip every step already completed by the user or agent. Never replay a write with an uncertain outcome. '
        + 'If identity, authentication, consent or a receipt is unclear, stop for human review. Fresh snapshot:\n' + snapshot });
      return true;
    }

    for (let turn = 0; turn < maxTurns; turn += 1) {
      signal?.throwIfAborted();
      await reconcileTakeover();
      // 按 stride=3 分批折叠历史快照，保持连续 3 轮 LLM KV 前缀缓存热命中，避免每轮改写前缀导致全量重算
      const compacted = compactBrowserMessages(messages, {
        maxSnapshots: 3,
        maxImages: maxRetainedImages,
        foldStride: 3,
      });
      const sendTurn = async (turnMaxTokens, upgraded = false) => {
        const started = performance.now();
        const invokeGateway = async (useCache, sendThinking) => {
          const cachedReq = activeProtocol === 'anthropic'
            ? applyPromptCacheBreakpoints({
                systemPrompt,
                anthropicTools,
                messages: compacted,
                enablePromptCache: useCache,
              })
            : { system: systemPrompt, tools: anthropicTools, messages: compacted };
          modelRequests += 1;
          const requestStart = performance.now();
          return await callModelMessages({
            url: activeGatewayUrl,
            authToken: activeAuthToken,
            model: activeModel,
            protocol: activeProtocol,
            providerSort: activeProviderSort,
            system: cachedReq.system,
            messages: cachedReq.messages,
            tools: cachedReq.tools,
            maxTokens: Math.max(turnMaxTokens, thinkingCfg.minMaxTokens),
            // Undefined re-enables the client's default thinking block.
            thinking: sendThinking ? thinkingCfg.thinking : null,
            ...(sendThinking && thinkingCfg.outputConfig ? { outputConfig: thinkingCfg.outputConfig } : {}),
            stream: true,
            signal,
            onProgress: () => onProgress?.(false),
          }).finally(() => requestDurationsMs.push(Math.round(performance.now() - requestStart)));
        };
        let res;
        try {
          res = await invokeGateway(promptCacheEnabled, disableThinkingSupported);
        } catch (err) {
          const errMsg = String(err?.message || '');
          const nonParam400 = /context.?length|max.?tokens|too.?long|content.?filter|safety/i.test(errMsg);
          if (err?.status === 400 && !nonParam400) {
            const cacheRejected = promptCacheEnabled && /cache_control|ephemeral/i.test(errMsg);
            const thinkingRejected = disableThinkingSupported && /thinking/i.test(errMsg);
            if (cacheRejected || thinkingRejected) {
              if (cacheRejected) promptCacheEnabled = false;
              if (thinkingRejected) disableThinkingSupported = false;
              res = await invokeGateway(promptCacheEnabled, disableThinkingSupported);
            } else if (disableThinkingSupported) {
              try {
                res = await invokeGateway(promptCacheEnabled, false);
                disableThinkingSupported = false;
              } catch (err2) {
                const errMsg2 = String(err2?.message || '');
                const nonParam400_2 = /context.?length|max.?tokens|too.?long|content.?filter|safety/i.test(errMsg2);
                if (promptCacheEnabled && err2?.status === 400 && !nonParam400_2) {
                  res = await invokeGateway(false, false);
                  promptCacheEnabled = false;
                  disableThinkingSupported = false;
                } else {
                  throw err2;
                }
              }
            } else if (promptCacheEnabled) {
              res = await invokeGateway(false, false);
              promptCacheEnabled = false;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        const { body } = res;
        const durationMs = Math.round(performance.now() - started);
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
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : activeModel,
          thinkingEffort: thinkingCfg.effort,
          ...(escalatedRecovery ? { escalated: true } : {}),
          durationMs,
          ...(typeof res.ttfbMs === 'number' ? { ttfbMs: res.ttfbMs } : {}),
          ...(typeof res.attempts === 'number' && res.attempts > 1 ? { attempts: res.attempts } : {}),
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

      let turnReply;
      try {
        turnReply = await sendTurn(upgradedMaxTokens ? 8192 : 4096, false);
      } catch (err) {
        // 部分 Anthropic 兼容网关在触及 max_tokens 时仅发 content_block_stop 即关闭流而不发 stop_reason，
        // 表现为 UPSTREAM_STREAM_TRUNCATED（含残缺文本或未闭合 tool_use JSON）；自动升档至 8192 重试一次。
        if (!upgradedMaxTokens && err?.code === 'UPSTREAM_STREAM_TRUNCATED' && !signal?.aborted) {
          upgradedMaxTokens = true;
          turnReply = await sendTurn(8192, true);
        } else {
          throw err;
        }
      }
      let contentBlocks = turnReply.content;
      let toolUses = contentBlocks.filter(block => block.type === 'tool_use');

      // 最终 JSON 或大体积工具调用因 4096 token 上限被截断时，自动提升至 8192 重试当前轮次一次
      if (toolUses.length === 0 && turnReply.stopReason === 'max_tokens' && !upgradedMaxTokens) {
        upgradedMaxTokens = true;
        turnReply = await sendTurn(8192, true);
        contentBlocks = turnReply.content;
        toolUses = contentBlocks.filter(block => block.type === 'tool_use');
      }

      if (await reconcileTakeover()) continue;
      messages.push({ role: 'assistant', content: contentBlocks });

      if (toolUses.length === 0) {
        const finalText = contentBlocks
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
          .trim();
        // 模型未调用工具但输出了纯推理/验算草稿（漏掉 {"completed":...} 终态 JSON 包装）时：
        // 若为纯只读/截图任务后的极简确认（如 "OK"），直接在本地封包省去整轮模型修复往返；
        // 其余场景保留草稿上下文并轻推一轮仅输出终态 JSON，避免白白丢失已算出的正确结果。
        if (finalText && !hasTerminalCompletedJson(finalText)) {
          const coerced = tryCoerceConcisePlainFinalText({
            finalText,
            executedTools,
            lastObservedUrl,
            hasMutated,
          });
          if (coerced) {
            return {
              subtype: 'success',
              result: coerced,
              usage: totalUsage,
              turns: turn + 1,
              models: [...models],
              requests: modelRequests,
              timings: summarizeTimings(),
              localCoercedFinal: true,
            };
          }
          if (!jsonFinalizedOnce && turn + 1 < maxTurns) {
            jsonFinalizedOnce = true;
            snapshotStreak = 0;
            previousSnapshot = undefined;
            messages.push({
              role: 'user',
              content: 'Emit ONLY the final compact JSON object {"completed": boolean, "answer": ..., "sources": [...]} matching the task requirements, with no extra prose.',
            });
            continue;
          }
        }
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

      const resolveAllowedToolName = rawName => {
        if (typeof rawName !== 'string' || !rawName) return undefined;
        const exact = wireToLocal.get(rawName);
        if (exact) return exact;
        // 容忍模型对 mcp__stagehand__<tool> 分隔下划线数量或裸工具名的轻微漂移，严格限定在 allowedSet 白名单内
        const normalized = rawName.trim();
        if (wireToLocal.has(TOOL_PREFIX + normalized)) return wireToLocal.get(TOOL_PREFIX + normalized);
        const prefixMatch = /^mcp_+stagehand_+([a-z0-9_-]+)$/i.exec(normalized);
        if (prefixMatch && wireToLocal.has(TOOL_PREFIX + prefixMatch[1])) {
          return wireToLocal.get(TOOL_PREFIX + prefixMatch[1]);
        }
        return undefined;
      };

      const toolResults = [];
      let turnAllErrors = toolUses.length > 0;
      const turnSigs = [];
      let stopTurnReason = null;
      for (const call of toolUses) {
        signal?.throwIfAborted();
        const localName = resolveAllowedToolName(call.name);
        const canonicalCall = localName ? { ...call, name: TOOL_PREFIX + localName } : call;
        turnSigs.push(`${localName || call.name}:${JSON.stringify(call.input ?? {})}`);
        if (control && control.status().state !== 'active') {
          toolResults.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: 'SKIPPED_AFTER_HUMAN_TAKEOVER' });
          continue;
        }
        await onToolUse?.(canonicalCall);
        if (!localName) {
          const validNames = [...wireToLocal.keys()].join(', ');
          const errMsg = `Tool "${call.name}" is not allowed in this browser task. Allowed tools: ${validNames || 'none'}.`;
          await onToolResult?.(canonicalCall, true);
          toolResults.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: errMsg });
          continue;
        }
        const isMutatingCall = (localName === 'batch')
          || (localName === 'run' && Boolean(
            (Array.isArray(call.input?.actions) && call.input.actions.length > 0)
            || typeof call.input?.download === 'string'
            || typeof call.input?.history === 'string',
          ));
        if (stopTurnReason && isMutatingCall) {
          await onToolResult?.(canonicalCall, true);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: call.id,
            is_error: true,
            content: `SKIPPED_AFTER_EARLY_STOP: Earlier tool call in this turn stopped execution (${stopTurnReason}). Re-read the latest snapshot before continuing.`,
          });
          continue;
        }
        let callRes;
        try {
          callRes = await client.callTool({ name: localName, arguments: call.input ?? {} });
        } catch (error) {
          callRes = { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] };
        }
        const isError = Boolean(callRes?.isError);
        if (!isError) {
          turnAllErrors = false;
          executedTools.add(localName);
          if (isMutatingCall) hasMutated = true;
        }
        const localFinish = !isError && toolUses.length === 1 ? callRes?.structuredContent?.localFinish : null;
        await onToolResult?.(canonicalCall, isError);
        onProgress?.(true);
        if (localFinish?.completed === true && (!control || control.status().state === 'active')) {
          return {
            subtype: 'success',
            result: JSON.stringify(localFinish),
            usage: totalUsage,
            turns: turn + 1,
            models: [...models],
            requests: modelRequests,
            timings: summarizeTimings(),
            verifiedLocally: true,
          };
        }
        const callText = Array.isArray(callRes?.content)
          ? callRes.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
          : '';
        const observedUrl = extractUrlFromToolResultText(callText);
        if (observedUrl) lastObservedUrl = observedUrl;
        const earlyStopMatch = /\b(POST_ACTION_OBSERVATION_FAILED|RECONCILIATION_REQUIRED|POINT_APPROVAL_REQUIRED|USER_ACCESS_REQUIRED|TARGET_IDENTITY_CHANGED)\b|\[BATCH STOPPED EARLY:\s*([^\]]+)\]/.exec(callText);
        if (!stopTurnReason && earlyStopMatch) {
          stopTurnReason = earlyStopMatch[1] || earlyStopMatch[2] || 'early_stop';
        }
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
      if (recentCallSigs.length > 6) recentCallSigs.shift();
      // Canvas/SVG 坐标指针操作改变像素而未必改变 DOM 文本，避免将纯坐标微调误判为语义停滞
      const hasPointerVisualOp = toolUses.some(call => {
        const acts = call?.input?.actions;
        return Array.isArray(acts) && acts.some(a => a && /^pointer_/.test(String(a.op || '')));
      });
      const stateHash = hasPointerVisualOp ? null : computeToolResultStateHash(toolResults);
      if (stateHash) {
        recentStateHashes.push(stateHash);
        if (recentStateHashes.length > 5) recentStateHashes.shift();
      } else if (hasPointerVisualOp && !turnAllErrors) {
        recentStateHashes.length = 0;
      }
      let stagnation = detectLoopStagnation({ recentCallSigs, recentStateHashes, consecutiveErrorTurns });
      const canAdd = turn - lastLoopGuardTurn >= 2;
      if (progressTurn && turn < progressTurn && turn + 1 < maxTurns) {
        const snapshot = toolResults[0]?.content;
        const safeObservation = toolUses.length === 1 && resolveAllowedToolName(toolUses[0].name) === 'snapshot'
          && stateHash && typeof snapshot === 'string'
          && !/\[(?:ACCESS_GATE_DETECTED|NEW FAILED REQUEST|NEW PAGE ERROR|NEW CONSOLE ERROR|TIME BUDGET WARNING)\b/.test(snapshot);
        snapshotStreak = safeObservation ? snapshotStreak + 1 : 0;
        // A changed hash alone is insufficient. An unchanged observation vetoes a progress claim.
        if (turn + 1 === progressTurn) {
          const eligible = snapshotStreak >= 3 && recentStateHashes.at(-2) !== stateHash
            && (!stagnation || stagnation.kind === 'exact_repeat');
          const context = { turn: progressTurn, deadlineAt, warnThresholdMs, signal, previous: previousSnapshot, current: snapshot };
          if (mode === 'shadow') {
            const baseline = canAdd || stagnation?.kind === 'exact_repeat' ? stagnation?.kind ?? null : null;
            // Neither wait for a verdict nor let observer errors enter the tool loop.
            void Promise.resolve().then(() => shadowProgress(progressCheck, { ...context, window: shadowWindow },
              { eligible, baseline, canAdd })).catch(() => {});
          } else if (eligible) {
            const hint = progressHint(stagnation?.kind ?? null, await checkProgress(progressCheck, context));
            if (!hint) stagnation = null;
            if (hint === 'observation_noise') {
              stagnation = {
                kind: 'observation_noise',
                nudge: '\n\n[LOOP GUARD: Recent snapshots may show only unrelated changes. Verify progress against the goal before repeating an observation.]',
              };
            }
          }
        }
        previousSnapshot = safeObservation ? snapshot : undefined;
      }
      if (stagnation && toolResults.length > 0 && (canAdd || stagnation.kind === 'exact_repeat')) {
        lastLoopGuardTurn = turn;
        const lastRes = toolResults[toolResults.length - 1];
        if (typeof lastRes.content === 'string') {
          lastRes.content += stagnation.nudge;
        } else if (Array.isArray(lastRes.content)) {
          lastRes.content.push({ type: 'text', text: stagnation.nudge.trim() });
        }
        if (stagnation.kind === 'state_stagnation') {
          recentStateHashes.length = 0;
        }
      }
      if (!escalatedRecovery && (consecutiveErrorTurns >= 2 || stagnation)) {
        escalatedRecovery = true;
        if (thinkingCfg.effort === 'off' && process.env.AAP_ADAPTIVE_THINKING !== '0') {
          thinkingCfg = resolveThinkingRequestConfig({ ...process.env, AAP_THINKING_EFFORT: 'low' }, 'low');
        }
        if (allowedSet.size < fullAllowedSet.size) {
          allowedSet = new Set(fullAllowedSet);
          rebuildToolRoster();
        }
        if (resolveEscalationTarget) {
          const esc = await resolveEscalationTarget(signal).catch(() => null);
          if (esc?.model) {
            activeModel = esc.model;
            disableThinkingSupported = true;
            activeGatewayUrl = esc.gatewayUrl || activeGatewayUrl;
            activeAuthToken = esc.authToken || activeAuthToken;
            activeProtocol = detectGatewayProtocol(activeGatewayUrl, esc.protocol || activeProtocol);
            activeProviderSort = esc.providerSort ?? activeProviderSort;
            promptCacheEnabled = activeProtocol === 'anthropic' && process.env.AAP_DISABLE_PROMPT_CACHE !== '1';
          }
        }
      }
      // 统一在循环尾为所有工具（含 audit/devtools/screenshot/annotate/diagnostics）注入低余量时间告警，
      // 防止长时间只做视觉/DevTools 巡检时收不到倒计时提示而硬撞死线。
      if (Number.isFinite(deadlineAt) && Number.isFinite(budgetMs) && toolResults.length > 0) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs > 0 && remainingMs <= warnThresholdMs) {
          const alreadyWarned = toolResults.some(r => (
            (typeof r.content === 'string' && r.content.includes('[TIME BUDGET WARNING:'))
            || (Array.isArray(r.content) && r.content.some(c => c?.type === 'text' && String(c.text || '').includes('[TIME BUDGET WARNING:')))
          ));
          if (!alreadyWarned) {
            const secs = Math.max(1, Math.round(remainingMs / 1000));
            const warnText = `\n\n[TIME BUDGET WARNING: ~${secs}s remaining — stop new exploration and emit your final verified JSON answer now.]`;
            const lastRes = toolResults[toolResults.length - 1];
            if (typeof lastRes.content === 'string') {
              lastRes.content += warnText;
            } else if (Array.isArray(lastRes.content)) {
              lastRes.content.push({ type: 'text', text: warnText.trim() });
            }
          }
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
    shadowWindow.closed = true;
    await client.close().catch(() => {});
    await mcpServer.close().catch(() => {});
  }
}
