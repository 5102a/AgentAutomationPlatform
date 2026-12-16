import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { normalizeSpeedTier, resolveTaskModelProfile } from './gateway-auth.mjs';
import { callAnthropicMessages } from './messages-client.mjs';

const BROWSER_FULL_INTENT_RE = /\b(?:audit|devtools|diagnostics?|fault|exception|dialog|alert|confirm|prompt|500|404|annotate|annotation|guide|record(?:ing)?|video|visual(?:ly)?|css|contrast|wcag|layout|overflow|clip|overlap|viewport|mobile|desktop|responsive|theme|dark\s*mode|light\s*mode|offline|throttl(?:e|ing)|cpu|geolocation|timezone|reduced.?motion|storage|localstorage|sessionstorage|cookie|console|network|mock|har|cdp|performance|download|websocket)\b|视觉|走查|缺陷|标注|录屏|截图对比|样式|对比度|溢出|遮挡|越界|视口|响应式|主题|暗黑|深色|浅色|弱网|离线|限速|调试|控制台|诊断|故障|异常|报错|弹窗|对话框|下载/i;

const DESKTOP_FULL_INTENT_RE = /\b(?:draw|paint|canvas|stroke|sketch|polygon|curve|game|key_hold|hold\s+key|wasd|camera|drag_path|drag|move\s+window|resize|maximize|minimize|restore\s+window|close\s+window|annotate|annotation|record(?:ing)?|video|display|monitor|multi.?monitor|switch_display|show_desktop|desktop\s+icon|guide)\b|画|涂|画布|线条|多边形|游戏|长按|视角|拖拽|拖动|移动窗口|调整窗口|最大化|最小化|还原窗口|关闭窗口|标注|录屏|显示器|双屏|多屏|桌面图标|引导/i;

export const BROWSER_CORE_TOOL_NAMES = Object.freeze([
  'mcp__stagehand__run',
  'mcp__stagehand__snapshot',
  'mcp__stagehand__query',
  'mcp__stagehand__batch',
  'mcp__stagehand__screenshot',
]);

export const DESKTOP_CORE_TOOL_NAMES = Object.freeze([
  'list_windows',
  'focus_app',
  'act_batch',
  'click',
  'type_text',
  'hotkey',
  'scroll',
  'drag',
  'wait_for',
  'clipboard',
  'observe',
  'finish',
]);

function normalizeTextForMatch(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s\r\n]+/g, ' ')
    .trim();
}

/**
 * 0ms 确定性路由：按能力需求划分 2 档固定静态工具集（core / full）与紧致提示词档位。
 * 只保留 2 档固定轮廓以最大化下游 LLM 前缀 KV 缓存复用率，不按单个站点或用例特化。
 */
export function classifyTaskRoute({
  domain = 'browser',
  goal = '',
  readOnly = false,
  highVisualFidelity = false,
  groundingMode = 'auto',
  guideMode = 'off',
  recordVideo = false,
  hasReferenceImages = false,
  speedTier = 'auto',
} = {}) {
  const tier = normalizeSpeedTier(speedTier, 'auto');
  const normGoal = String(goal || '');

  if (domain === 'desktop') {
    const needsFull = Boolean(
      highVisualFidelity
      || recordVideo
      || guideMode !== 'off'
      || groundingMode === 'vision'
      || groundingMode === 'hybrid'
      || DESKTOP_FULL_INTENT_RE.test(normGoal),
    );
    const toolset = needsFull ? 'full' : 'core';
    return {
      domain: 'desktop',
      toolset,
      compactPrompt: tier !== 'accurate' && toolset === 'core' && !readOnly,
      skipFollowupImages: Boolean(
        !needsFull
        && groundingMode === 'auto'
        && !highVisualFidelity
        && !recordVideo
        && guideMode === 'off',
      ),
      tier,
    };
  }

  const needsFull = Boolean(
    highVisualFidelity
    || hasReferenceImages
    || recordVideo
    || guideMode !== 'off'
    || BROWSER_FULL_INTENT_RE.test(normGoal),
  );
  const toolset = needsFull ? 'full' : 'core';
  return {
    domain: 'browser',
    toolset,
    compactPrompt: tier !== 'accurate' && toolset === 'core' && !readOnly,
    skipFollowupImages: false,
    tier,
  };
}

/**
 * 热态 L1 已编译配方快速匹配：仅在目标同源/同应用且存在已验证激活配方时命中，
 * 供执行层零模型直接回放（失败时可无缝降级到 L2 模型闭环）。
 */
export function matchWarmRecipe({ kernel, domain, target = '', goal = '', limit = 40, strictGoal = false } = {}) {
  if (!kernel || typeof kernel.listRecipes !== 'function') return null;
  let normalizedOrigin = '';
  if (domain === 'browser' && target) {
    try {
      normalizedOrigin = new URL(String(target)).origin.toLowerCase();
    } catch {}
  } else if (target) {
    normalizedOrigin = String(target).trim().replace(/\.exe$/i, '').toLowerCase();
  }
  const cleanGoal = normalizeTextForMatch(goal);
  const recipes = kernel.listRecipes({ domain, includeArchived: false, limit });
  for (const recipe of recipes) {
    if (!recipe || recipe.disabled || recipe.archived) continue;
    if ((recipe.failureStreak || 0) > 0 || (recipe.successCount || 0) < 1) continue;
    if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) continue;
    const recipeOrigin = normalizeTextForMatch(recipe.origin);
    const originMatches = !normalizedOrigin || !recipeOrigin
      ? normalizedOrigin === recipeOrigin
      : (recipeOrigin === normalizedOrigin || recipeOrigin.includes(normalizedOrigin) || normalizedOrigin.includes(recipeOrigin));
    if (!originMatches) continue;
    const recDesc = normalizeTextForMatch(recipe.description || recipe.title || recipe.name);
    const goalMatched = Boolean(
      cleanGoal && recDesc && (
        recDesc === cleanGoal
        || (!strictGoal && (cleanGoal.includes(recDesc) || recDesc.includes(cleanGoal)))
      ),
    );
    if (goalMatched) {
      return recipe;
    }
  }
  return null;
}

function sendJsonPost(url, payload, { headers = {}, timeoutMs = 4000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const bodyStr = JSON.stringify(payload);
    const reqFn = isHttps ? httpsRequest : httpRequest;
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const req = reqFn(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(bodyStr),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
          done(new Error(`Decision HTTP ${res.statusCode}: ${text.slice(0, 240)}`));
          return;
        }
        try {
          done(null, JSON.parse(text));
        } catch (err) {
          done(err);
        }
      });
      res.on('error', err => done(err));
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`Decision request timed out after ${timeoutMs}ms`));
    }, Math.max(200, timeoutMs));
    timer.unref?.();
    req.on('error', err => done(err));
    req.write(bodyStr);
    req.end();
  });
}

function parseDecisionJsonText(rawText) {
  const clean = String(rawText || '').trim();
  const match = /\{[\s\S]*\}/.exec(clean);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

/**
 * 可插拔“小决策模型 + 主操作 LM”协同逻辑门：
 * 1. 若显式配置了 AAP_DECISION_URL（本地/专用小分类模型或 System-One/AsterGate 兼容端点），优先走该低延迟端点；
 * 2. 否则可选走超短零思考单次 Messages 微调用（maxTokens=48、无工具 schema 负担）；
 * 3. 置信度低于 threshold 时统一标为 needsReview=true，平滑交由主操作 LM 处理。
 */
export async function runDecisionGate({
  kind = 'choose_one',
  state = '',
  question = '',
  options = [],
  proposition = '',
  config = {},
  authToken = '',
  confidenceThreshold = 0.85,
  timeoutMs = 3500,
  env = process.env,
  signal,
} = {}) {
  const started = performance.now();
  const decisionUrl = String(env?.AAP_DECISION_URL || config?.decisionUrl || '').trim();
  const decisionModel = String(env?.AAP_DECISION_MODEL || config?.decisionModel || '').trim();
  const decisionToken = String(env?.AAP_DECISION_AUTH_TOKEN || authToken || '').trim();

  if (decisionUrl) {
    try {
      const useOpenRouterDecisions = String(env?.AAP_DECISION_PROTOCOL || config?.decisionProtocol || '').trim().toLowerCase() === 'openrouter-decisions'
        || decisionModel === 'liquid/d1.3-ultra'
        || /\/decisions(?:[?#].*)?$/i.test(decisionUrl);

      if (useOpenRouterDecisions) {
        const decQuestion = kind === 'decide_yes_no'
          ? { type: 'noul', instructions: proposition }
          : {
              type: 'choice',
              instructions: String(question || ''),
              criteria: Object.fromEntries((options || []).map((opt, idx) => [`opt${idx}`, opt])),
            };
        const data = await sendJsonPost(decisionUrl, {
          model: decisionModel || 'liquid/d1.3-ultra',
          state: String(state || '').slice(0, 12000),
          questions: { decision: decQuestion },
        }, {
          headers: decisionToken ? { authorization: `Bearer ${decisionToken}` } : {},
          timeoutMs,
          signal,
        });
        const ans = data?.answers?.decision || {};
        if (ans.type === 'refusal') {
          return {
            ok: false,
            source: 'openrouter_decisions',
            needsReview: true,
            confidence: 0,
            error: 'Decision model refused',
            latencyMs: Math.round(performance.now() - started),
          };
        }
        if (kind === 'decide_yes_no') {
          const pYes = Number(ans.noul ?? 0.5);
          const conf = Number.isFinite(pYes) ? Math.max(pYes, 1 - pYes) : 0;
          return {
            ok: true,
            source: 'openrouter_decisions',
            kind,
            choice: Number.isFinite(pYes) && pYes !== 0.5 ? (pYes > 0.5 ? 'yes' : 'no') : null,
            pYes: Number.isFinite(pYes) ? pYes : 0.5,
            confidence: conf,
            needsReview: !Number.isFinite(pYes) || conf < confidenceThreshold,
            latencyMs: Math.round(performance.now() - started),
          };
        }
        const pickKey = ans.choice;
        const pickedLabel = decQuestion.criteria?.[pickKey] ?? null;
        const probs = ans.probabilities || {};
        const conf = Number(ans.confidence ?? probs[pickKey] ?? 0);
        return {
          ok: Boolean(pickedLabel),
          source: 'openrouter_decisions',
          kind,
          choice: pickedLabel,
          confidence: Number.isFinite(conf) ? conf : 0,
          needsReview: !pickedLabel || !Number.isFinite(conf) || conf < confidenceThreshold,
          latencyMs: Math.round(performance.now() - started),
        };
      }

      const data = await sendJsonPost(decisionUrl, {
        kind,
        state: String(state || '').slice(0, 12000),
        ...(kind === 'decide_yes_no' ? { proposition } : { question, options }),
        ...(decisionModel ? { model: decisionModel } : {}),
      }, {
        headers: decisionToken ? { authorization: `Bearer ${decisionToken}` } : {},
        timeoutMs,
        signal,
      });
      const confidence = Number(data?.confidence ?? data?.p_yes ?? 0);
      const needsReview = Boolean(data?.needs_review ?? data?.needsReview ?? (confidence < confidenceThreshold));
      return {
        ok: true,
        source: 'external_decision_model',
        kind,
        choice: data?.choice ?? data?.answer ?? null,
        confidence: Number.isFinite(confidence) ? confidence : 0,
        needsReview,
        latencyMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      return {
        ok: false,
        source: 'external_decision_model',
        needsReview: true,
        confidence: 0,
        error: String(err?.message || err),
        latencyMs: Math.round(performance.now() - started),
      };
    }
  }

  const profile = resolveTaskModelProfile({
    gatewayConfig: config,
    speedTier: 'fast',
    explicitModel: decisionModel || undefined,
    explicitThinking: 'off',
  });
  const gatewayUrl = String(config?.gatewayUrl || env?.AAP_GATEWAY_URL || '').trim();
  if (!gatewayUrl || (!decisionToken && config?.allowEmptyAuth !== true)) {
    return {
      ok: false,
      source: 'unconfigured',
      needsReview: true,
      confidence: 0,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  const prompt = kind === 'decide_yes_no'
    ? `State:\n${String(state || '').slice(0, 6000)}\n\nProposition: ${proposition}\nReply strictly JSON {"answer":"yes"|"no","confidence":0..1}.`
    : `State:\n${String(state || '').slice(0, 6000)}\n\nQuestion: ${question}\nOptions: ${JSON.stringify(options)}\nReply strictly JSON {"choice":"<exact option>","confidence":0..1}.`;

  try {
    const res = await callAnthropicMessages({
      url: gatewayUrl,
      authToken: decisionToken,
      model: profile.model,
      system: 'Return one minimal JSON object only.',
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 64,
      thinking: { type: 'disabled' },
      stream: false,
      headerTimeoutMs: timeoutMs,
      idleTimeoutMs: timeoutMs,
      maxRetries: 0,
      signal,
    });
    const text = (res?.body?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    const parsed = parseDecisionJsonText(text);
    if (!parsed) {
      return {
        ok: false,
        source: 'fast_lm_gate',
        needsReview: true,
        confidence: 0,
        error: 'Malformed decision JSON',
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const confidence = Number(parsed.confidence ?? 0);
    const val = kind === 'decide_yes_no' ? parsed.answer : parsed.choice;
    const validOption = kind === 'decide_yes_no'
      ? (val === 'yes' || val === 'no')
      : (Array.isArray(options) && options.includes(val));
    const needsReview = !validOption || !Number.isFinite(confidence) || confidence < confidenceThreshold;
    return {
      ok: true,
      source: 'fast_lm_gate',
      kind,
      choice: val ?? null,
      confidence: Number.isFinite(confidence) ? confidence : 0,
      needsReview,
      latencyMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      ok: false,
      source: 'fast_lm_gate',
      needsReview: true,
      confidence: 0,
      error: String(err?.message || err),
      latencyMs: Math.round(performance.now() - started),
    };
  }
}
