/**
 * AAP Hub 下游 stdio MCP 子进程通道、进度/取消透传与按需高级参数手册（纯 node:* 零外部依赖）。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const HUB_PROTOCOL_VERSION = '2024-11-05';

export const ADVANCED_TOPICS = {
  'browser.mock': {
    summary: '在 browser_task 的 advanced.mockRoutes 中拦截或改写接口返回',
    example: {
      mockRoutes: [
        { urlPattern: '**/api/orders*', method: 'GET', status: 500, body: { error: 'simulated' }, autoCors: true },
      ],
    },
  },
  'browser.lane': {
    summary: '在 browser_task 的 advanced 中注入灰度泳道请求头',
    example: { lanePreset: 'canary', laneHeaders: { 'x-lane': 'dev-1' }, laneUrlPrefixes: ['https://app.example.com/api'] },
  },
  'browser.video': {
    summary: '在 browser_task / desktop_task 的 advanced.recordVideo 中开启录屏',
    example: { recordVideo: { mode: 'auto', format: 'mp4', fps: 6, speed: 'auto' } },
  },
  'browser.visual': {
    summary: '在 browser_task 的 advanced 中开启高保真视觉验收（visualFidelity: "high"）与设计稿参考图对照（referenceImages 本地绝对路径数组，最多 4 张）',
    example: { visualFidelity: 'high', referenceImages: ['/abs/path/figma-mockup.png'] },
  },
  'browser.dry_run': {
    summary: '在 browser_task 中传 dryRun: true，自动放行只读 GraphQL Query 与 readOnlyUrlPatterns，仅拦截真实后端写变更并返回脱敏 Diff、sideEffectHash 与审批票据',
    example: {
      startUrl: 'https://app.example.com/orders',
      goal: '提交当前订单（先预演确认）',
      dryRun: true,
      operationId: 'order-submit-01',
    },
  },
  'browser.recipe': {
    summary: '在 browser_task 的 advanced 中启用零 LLM 确定性配方快路径（recipe / recipeParams / useRecipe），命中时跳过内部 LLM 直跑 browser_batch；遇 DOM 漂移或断言失败时自动降权并原地无缝回退 L2 自愈（不确定的写失败禁止自动回退以防双写）',
    example: {
      startUrl: 'https://app.example.com/orders',
      goal: '按单号查询订单状态',
      advanced: { recipe: 'query-order-status', recipeParams: { orderId: 'ORD-1001' }, fallbackToL2: true },
    },
  },
  'desktop.advanced': {
    summary: 'desktop_batch 支持 click/double_click/right_click/drag/scroll/type_text/hotkey/key_hold(useScanCode)/ax_press/ax_set_value/focus_app/clipboard_read/clipboard_write/wait',
    example: {
      steps: [
        { action: 'focus_app', appName: 'Notepad' },
        { action: 'hotkey', keys: ['ctrl', 'a'] },
        { action: 'type_text', text: 'hello' },
      ],
    },
  },
};

export function computeDownstreamTimeoutMs(requestedMs, { defaultMs = 130_000 } = {}) {
  const numeric = Number(requestedMs);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.min(330_000, Math.max(defaultMs, Math.round(numeric) + 20_000));
  }
  return defaultMs;
}

export function parseStructuredPayload(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const raw = res?.content?.[0]?.text;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { return JSON.parse(raw); } catch {}
  }
  return null;
}

export function createStdioMcpChild(entryPath, { hubVersion = '0.1.102', onExit, onNotification, env = process.env } = {}) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...env },
  });
  let seq = 0;
  const pending = new Map();
  const pendingByProgressToken = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === undefined && typeof msg.method === 'string') {
      if (msg.method === 'notifications/progress') {
        const tok = msg.params?.progressToken;
        const reqId = tok !== undefined ? pendingByProgressToken.get(tok) : undefined;
        const entry = reqId !== undefined ? pending.get(reqId) : undefined;
        entry?.bumpOnProgress?.();
      }
      onNotification?.(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (p.progressToken !== undefined) pendingByProgressToken.delete(p.progressToken);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });
  child.on('exit', (code, sig) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`Downstream MCP exited (code=${code}, signal=${sig})`));
    }
    pending.clear();
    pendingByProgressToken.clear();
    onExit?.();
  });

  const sendRaw = payload => {
    if (child.stdin.destroyed || child.exitCode !== null) return false;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const request = (method, params, { timeoutMs = 130_000, onRequestId } = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const startedAt = Date.now();
    const hardCapMs = Math.max(timeoutMs, 330_000);
    const progressToken = params?._meta?.progressToken;
    const onTimeout = () => {
      pending.delete(id);
      if (progressToken !== undefined) pendingByProgressToken.delete(progressToken);
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Hub timeout' } });
      reject(new Error(`Downstream MCP timeout for ${method}`));
    };
    const entry = { resolve, reject, timer: null, progressToken, bumpOnProgress: null };
    const arm = ms => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(onTimeout, Math.max(1000, ms));
      entry.timer.unref?.();
    };
    entry.bumpOnProgress = () => {
      const remainingCap = hardCapMs - (Date.now() - startedAt);
      if (remainingCap > 5_000) arm(Math.min(remainingCap, Math.max(60_000, timeoutMs)));
    };
    arm(timeoutMs);
    pending.set(id, entry);
    if (progressToken !== undefined) pendingByProgressToken.set(progressToken, id);
    onRequestId?.(id);
    if (!sendRaw({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id);
      if (progressToken !== undefined) pendingByProgressToken.delete(progressToken);
      clearTimeout(entry.timer);
      reject(new Error(`Downstream MCP stdin closed for ${method}`));
    }
  });

  const ready = request('initialize', {
    protocolVersion: HUB_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'aap_exoskeleton_hub', version: hubVersion },
  }, { timeoutMs: 15_000 }).then(() => {
    sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  return {
    async callTool(name, args, { meta, timeoutMs, onRequestId } = {}) {
      await ready;
      const params = {
        name,
        arguments: args,
        ...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      };
      const defaultMs = (name === 'browser_task' || name === 'desktop_task') ? 210_000 : 130_000;
      return await request('tools/call', params, { timeoutMs: computeDownstreamTimeoutMs(timeoutMs, { defaultMs }), onRequestId });
    },
    cancelRequest(requestId, reason = 'Cancelled by client') {
      if (requestId === undefined || requestId === null) return;
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } });
    },
    async close() {
      rl.close();
      try { child.stdin.end(); } catch {}
      if (child.exitCode === null && !child.killed) {
        await new Promise(resolveClose => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolveClose();
          }, 2_000);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolveClose(); });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolveClose(); }
        });
      }
    },
  };
}

/**
 * 无状态重入式 Elicitation 协调（抽离供 mcp/hub.mjs 复用）：
 * 下游在拦截高危写操作或 Dry-Run 预演时已释放桌面锁/关闭 Tab 并落盘票据；
 * 若宿主支持 MCP elicitation，立即弹出宿主原生确认框，绕开 LLM Prompt Injection 边界。
 */
export async function runHubElicitationFlow({
  initialRes,
  clientSupportsElicitation,
  requestClientElicitation,
  kernel,
  env,
  hubTrace,
  retryWithApproval,
  errJson,
}) {
  if (!clientSupportsElicitation || initialRes?.isError) return initialRes;
  const sc = parseStructuredPayload(initialRes);
  if (!sc || sc.status !== 'approval_required' || !sc.approvalId || !sc.operationId) {
    return initialRes;
  }
  const lines = [
    `AAP 安全护栏拦截了高危操作（operationId: ${sc.operationId}）：`,
    sc.matchedRule?.description ? `规则：${sc.matchedRule.description} (${sc.riskLevel || 'high'})` : '',
    Array.isArray(sc.interceptedRequests) && sc.interceptedRequests.length > 0
      ? `拦截写请求：\n${sc.interceptedRequests.map(r => `- ${r.method} ${r.url}${r.preview ? ` | body: ${r.preview}` : ''}`).join('\n')}`
      : (sc.message || '请确认是否放行本次操作。'),
  ].filter(Boolean).join('\n');

  const elicitStart = performance.now();
  const elicitRes = await requestClientElicitation({
    message: lines,
    requestedSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', title: '确认放行本次高危操作', default: false },
      },
      required: ['confirm'],
    },
  });
  await hubTrace?.record('elicitation_wait', {
    operationId: sc.operationId,
    approvalId: sc.approvalId,
    action: elicitRes?.action || 'none',
    confirmed: Boolean(elicitRes?.action === 'accept' && elicitRes?.content?.confirm === true),
    durationMs: Math.round(performance.now() - elicitStart),
  }).catch(() => {});
  if (!elicitRes) return initialRes;
  if (elicitRes.action === 'accept' && elicitRes.content?.confirm === true) {
    const dec = kernel.decideApproval(sc.approvalId, 'approve_once', { actor: 'human_elicitation', env });
    if (!dec.ok) return errJson(dec.code, dec.message || `Failed to confirm approval ${sc.approvalId}.`, dec);
    return await retryWithApproval({ operationId: sc.operationId, approvalId: sc.approvalId, wasDryRun: Boolean(sc.dryRun) });
  }
  kernel.decideApproval(sc.approvalId, 'reject', { actor: 'human_elicitation', env });
  return errJson('APPROVAL_REJECTED_BY_USER', 'User declined or cancelled the high-risk action in host confirmation dialog.', {
    operationId: sc.operationId,
    approvalId: sc.approvalId,
  });
}

/**
 * 抽离 aap_discover 工具处理器（按域/健康度按需披露活跃 Recipe，防主 Agent 上下文膨胀）。
 */
export async function handleHubDiscoverTool({
  args,
  ctx,
  kernel,
  env,
  hubVersion,
  clientSupportsElicitation,
  probeGateway,
  invokeDownstream,
  okJson,
}) {
  const { topic, domain, origin, query, includeArchived = false, limit = 10 } = args || {};
  if (topic && ADVANCED_TOPICS[topic]) return okJson({ topic, ...ADVANCED_TOPICS[topic] });
  if (topic === 'profiles') return await invokeDownstream('browser', 'browser_profiles', {}, ctx);
  if (topic === 'windows') return await invokeDownstream('desktop', 'desktop_windows', {}, ctx);
  if (topic === 'policies') {
    return okJson({
      approvalPolicyMode: kernel.getApprovalPolicyMode(env),
      policies: kernel.listPolicyRules({ domain }),
    });
  }
  const allMatching = kernel.listRecipes({
    domain,
    origin,
    query,
    includeArchived: Boolean(includeArchived),
  });
  const cappedLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const recipes = allMatching.slice(0, cappedLimit);
  const gwProbe = await probeGateway({ gatewayUrl: env.AAP_GATEWAY_URL || 'http://127.0.0.1:18082/v1/messages' }).catch(() => ({ available: false }));
  return okJson({
    ok: true,
    hubVersion,
    capabilities: {
      l2GatewayAvailable: Boolean(gwProbe?.available),
      gatewayUrl: gwProbe?.gatewayUrl || 'http://127.0.0.1:18082/v1/messages',
      approvalPolicyMode: kernel.getApprovalPolicyMode(env),
      clientSupportsElicitation,
    },
    tiers: {
      L0_read: ['desktop_inspect'],
      L1_deterministic: ['desktop_batch', 'aap_recipe'],
      L2_bounded_explore: ['browser_task', 'desktop_task'],
      L3_hitl_and_audit: ['aap_guide', 'aap_resume', 'aap_trace'],
    },
    advancedTopics: Object.keys(ADVANCED_TOPICS),
    totalMatchingRecipes: allMatching.length,
    recipes: recipes.map(r => ({
      name: r.name,
      domain: r.domain,
      ...(r.origin ? { origin: r.origin } : {}),
      description: r.description,
      version: r.version,
      requiredParams: r.requiredParams,
      paramsSchema: r.paramsSchema,
      assertionsCount: r.assertions?.length ?? 0,
      healthScore: r.healthScore,
      recentSuccessRate: r.recentSuccessRate,
      disabled: r.disabled,
      archived: r.archived,
      successCount: r.successCount,
      failureStreak: r.failureStreak,
    })),
  });
}

/**
 * 抽离 aap_recipe 工具处理器（保持 mcp/hub.mjs 精简 <= 800 行）。
 */
export async function handleHubRecipeTool({
  args,
  kernel,
  resolveTraceFilePath,
  readJsonlTolerant,
  compileRecipeArtifactFromTraceEvents,
  okJson,
  errJson,
}) {
  const { op, name: recipeName, domain, description, steps, assertions, paramsSchema, traceId, dryRun = false, mergeSimilar = false } = args || {};
  if (op === 'show') {
    if (!recipeName) return errJson('INVALID_ARGS', 'name is required for op="show".');
    const rec = kernel.getRecipe(recipeName);
    return rec ? okJson({ ok: true, recipe: rec }) : errJson('RECIPE_NOT_FOUND', `Recipe "${recipeName}" not found.`);
  }
  if (op === 'delete') {
    if (!recipeName) return errJson('INVALID_ARGS', 'name is required for op="delete".');
    return okJson({ ok: true, name: recipeName, deleted: kernel.deleteRecipe(recipeName) });
  }
  if (op === 'prune') {
    const report = kernel.pruneRecipes({ dryRun: Boolean(dryRun) });
    return okJson({ ok: true, ...report });
  }
  if (op === 'save') {
    const targetDomain = domain || 'desktop';
    if (!recipeName || !Array.isArray(steps) || steps.length === 0) {
      return errJson('INVALID_ARGS', 'name and non-empty steps are required for op="save".');
    }
    try {
      const saved = kernel.saveRecipe({
        name: recipeName,
        domain: targetDomain,
        description: description || '',
        steps,
        mergeSimilar: Boolean(mergeSimilar),
        ...(paramsSchema ? { paramsSchema } : {}),
        ...(Array.isArray(assertions) ? { assertions } : {}),
      });
      return okJson({ ok: true, recipe: saved });
    } catch (err) {
      return errJson(err.code || 'RECIPE_SAVE_FAILED', err.message);
    }
  }
  if (op === 'compile_from_trace') {
    const targetDomain = domain || 'desktop';
    if (!traceId || (!dryRun && !recipeName)) {
      return errJson('INVALID_ARGS', 'traceId (and name unless dryRun=true) are required for op="compile_from_trace".');
    }
    let traceFile;
    try {
      traceFile = resolveTraceFilePath(targetDomain, traceId);
    } catch (err) {
      return errJson(err.code || 'INVALID_TRACE_ID', err.message);
    }
    const { entries: events } = await readJsonlTolerant(traceFile);
    const artifact = compileRecipeArtifactFromTraceEvents(events, { domain: targetDomain });
    if (artifact.steps.length === 0) {
      return errJson('NO_REPLAYABLE_STEPS', `No deterministic replayable steps extracted from ${targetDomain} trace "${traceId}".`, {
        warnings: artifact.warnings,
      });
    }
    if (dryRun) return okJson({ ok: true, dryRun: true, traceId, ...artifact });
    try {
      const saved = kernel.saveRecipe({
        name: recipeName,
        domain: targetDomain,
        description: description || `Compiled from ${targetDomain} trace ${traceId}`,
        steps: artifact.steps,
        paramsSchema: artifact.paramsSchema,
        assertions: Array.isArray(assertions) && assertions.length > 0 ? assertions : artifact.assertions,
        origin: artifact.origin || '',
        mergeSimilar: Boolean(mergeSimilar),
      });
      return okJson({ ok: true, traceId, recipe: saved, quality: artifact.quality, warnings: artifact.warnings });
    } catch (err) {
      return errJson(err.code || 'RECIPE_COMPILE_FAILED', err.message);
    }
  }
  return errJson('INVALID_ARGS', `Unsupported aap_recipe op: "${op}".`);
}

function isSameUrlOriginAndPath(urlA, urlB) {
  try {
    const a = new URL(String(urlA));
    const b = new URL(String(urlB));
    const norm = p => (p.replace(/\/+$/, '') || '/');
    return a.origin === b.origin && norm(a.pathname) === norm(b.pathname);
  } catch {
    return false;
  }
}

/**
 * 透明 Browser Recipe Fast-Path（内嵌于 Hub browser_task，不增加顶层工具数）：
 * - 显式传 advanced.recipe 或 advanced.useRecipe=true 时，优先走零 LLM browser_batch 确定性回放 + 断言校验；
 * - 命中成功直接返回（~1-3s / 0 Token）；
 * - 若遇 DOM 漂移、定位缺失或断言失败（且无不确定写副作用），自动降低配方健康分并无缝回退 L2 browser_task 自愈。
 */
export async function tryBrowserRecipeFastPath({
  args,
  kernel,
  invokeDownstream,
  maybeConfirmViaElicitation,
  renderRecipeSteps,
  evaluateRecipeAssertions,
  ctx,
  okJson,
  errJson,
}) {
  const adv = args?.advanced && typeof args.advanced === 'object' ? args.advanced : null;
  const explicitName = typeof adv?.recipe === 'string' && adv.recipe.trim() ? adv.recipe.trim() : '';
  const autoUse = adv?.useRecipe === true;
  if (!explicitName && !autoUse) return null;

  const fallbackToL2 = adv?.fallbackToL2 !== false;
  const recipeParams = adv?.recipeParams && typeof adv.recipeParams === 'object' ? adv.recipeParams : {};
  let rec = null;

  if (explicitName) {
    const found = kernel.getRecipe(explicitName);
    if (!found || found.domain !== 'browser') {
      if (!fallbackToL2) return { response: errJson('RECIPE_NOT_FOUND', `Browser recipe "${explicitName}" not found.`) };
      return { fallback: { recipe: explicitName, reason: 'RECIPE_NOT_FOUND' } };
    }
    if (found.disabled || found.archived) {
      if (!fallbackToL2) return { response: errJson('RECIPE_DISABLED', `Browser recipe "${explicitName}" is disabled/archived; fall back to L2 browser_task.`) };
      return { fallback: { recipe: explicitName, reason: found.disabled ? 'RECIPE_DISABLED' : 'RECIPE_ARCHIVED', disabled: Boolean(found.disabled) } };
    }
    rec = found;
  } else {
    let origin = '';
    try { origin = new URL(String(args.startUrl || '')).origin; } catch {}
    if (!origin) return null;
    const candidates = kernel.listRecipes({ domain: 'browser', origin, includeArchived: false })
      .filter(r => !r.disabled && !r.archived && (r.healthScore ?? 100) >= 60)
      .filter(r => (r.requiredParams || []).every(p => Object.prototype.hasOwnProperty.call(recipeParams, p)));
    if (candidates.length === 1) {
      rec = candidates[0];
    } else if (candidates.length > 1) {
      const goalLower = String(args.goal || '').toLowerCase();
      const matched = candidates.filter(r =>
        (r.name && goalLower.includes(r.name.toLowerCase()))
        || (r.description && r.description.length >= 4 && goalLower.includes(r.description.toLowerCase())),
      );
      if (matched.length === 1) rec = matched[0];
    }
    if (!rec) return null;
  }

  let renderedSteps;
  try {
    renderedSteps = renderRecipeSteps(rec.steps, recipeParams);
  } catch (err) {
    if (!fallbackToL2) {
      return { response: errJson(err.code || 'RECIPE_PARAM_MISSING', err.message, { recipe: rec.name, requiredParams: rec.requiredParams }) };
    }
    return { fallback: { recipe: rec.name, reason: err.code || 'RECIPE_PARAM_MISSING' } };
  }

  // 若首步 goto 与 startUrl 同源同路径，剔除冗余导航节省整次加载往返
  if (renderedSteps.length > 1 && renderedSteps[0]?.op === 'goto' && isSameUrlOriginAndPath(renderedSteps[0].url, args.startUrl)) {
    renderedSteps = renderedSteps.slice(1);
  }

  const buildBatchArgs = extraAuth => ({
    startUrl: args.startUrl,
    steps: renderedSteps,
    ...(args.provider ? { provider: args.provider } : {}),
    ...(adv?.lanePreset ? { lanePreset: adv.lanePreset } : {}),
    ...(adv?.laneHeaders ? { laneHeaders: adv.laneHeaders } : {}),
    ...(adv?.laneUrlPrefixes ? { laneUrlPrefixes: adv.laneUrlPrefixes } : {}),
    ...(adv?.mockRoutes ? { mockRoutes: adv.mockRoutes } : {}),
    ...(extraAuth?.operationId || args.operationId ? { operationId: extraAuth?.operationId || args.operationId } : {}),
    ...(extraAuth?.approvalId || args.approvalId ? { approvalId: extraAuth?.approvalId || args.approvalId } : {}),
    ...(extraAuth?.wasDryRun ? { dryRun: false } : (args.dryRun ?? adv?.dryRun) !== undefined ? { dryRun: args.dryRun ?? adv?.dryRun } : {}),
    ...(adv?.timeoutMs ? { timeoutMs: Math.min(20_000, Number(adv.timeoutMs) || 20_000) } : {}),
  });

  const dispatchBatch = extraAuth => invokeDownstream('browser', 'browser_batch', buildBatchArgs(extraAuth), { ...ctx, timeoutMs: adv?.timeoutMs });
  let res = await dispatchBatch();
  res = await maybeConfirmViaElicitation(res, auth => dispatchBatch(auth), ctx.hubTrace);
  const sc = parseStructuredPayload(res);

  if (sc?.status === 'approval_required') {
    return { response: res };
  }

  const isUncertainWrite = Boolean(
    sc?.dispatchUncertain === true
    || sc?.effect === 'unknown'
    || sc?.error?.effect === 'unknown'
    || sc?.error?.code === 'RECONCILIATION_REQUIRED',
  );

  if (res?.isError) {
    const updated = kernel.recordRecipeOutcome(rec.name, false);
    const reason = sc?.error?.code || 'RECIPE_BATCH_FAILED';
    await ctx.hubTrace?.record('recipe_fast_path_fallback', {
      recipe: rec.name,
      reason,
      uncertainWrite: isUncertainWrite,
      fallbackAllowed: fallbackToL2 && !isUncertainWrite,
      disabled: Boolean(updated?.disabled),
    }).catch(() => {});
    if (isUncertainWrite || !fallbackToL2) {
      return { response: res };
    }
    return {
      fallback: {
        recipe: rec.name,
        reason,
        failedStep: sc?.failedStep,
        disabled: Boolean(updated?.disabled),
      },
    };
  }

  if (Array.isArray(rec.assertions) && rec.assertions.length > 0) {
    const check = evaluateRecipeAssertions(rec.assertions, {
      url: sc?.finalUrl || sc?.url || args.startUrl,
      steps: sc?.steps || sc?.receipts || [],
      receipts: sc?.receipts || sc?.steps || [],
      completedSteps: sc?.completedSteps ?? (sc?.steps?.length ?? sc?.receipts?.length ?? renderedSteps.length),
    });
    await ctx.hubTrace?.record('recipe_assertion', { recipe: rec.name, ok: check.ok, failedCount: check.failed?.length ?? 0 }).catch(() => {});
    if (!check.ok) {
      const updated = kernel.recordRecipeOutcome(rec.name, false);
      await ctx.hubTrace?.record('recipe_fast_path_fallback', {
        recipe: rec.name,
        reason: 'RECIPE_ASSERTION_FAILED',
        uncertainWrite: isUncertainWrite,
        fallbackAllowed: fallbackToL2 && !isUncertainWrite,
        disabled: Boolean(updated?.disabled),
      }).catch(() => {});
      if (isUncertainWrite || !fallbackToL2) {
        return {
          response: errJson('RECIPE_ASSERTION_FAILED', `Browser recipe "${rec.name}" failed post-execution assertions.`, {
            recipe: rec.name,
            failedAssertions: check.failed,
            disabled: Boolean(updated?.disabled),
            result: sc,
          }),
        };
      }
      return {
        fallback: {
          recipe: rec.name,
          reason: 'RECIPE_ASSERTION_FAILED',
          failedAssertions: check.failed,
          disabled: Boolean(updated?.disabled),
        },
      };
    }
  }

  const updated = kernel.recordRecipeOutcome(rec.name, true);
  await ctx.hubTrace?.record('recipe_fast_path_hit', {
    recipe: rec.name,
    steps: renderedSteps.length,
    healthScore: updated?.healthScore,
  }).catch(() => {});

  const payload = {
    ...(sc && typeof sc === 'object' ? sc : {}),
    ok: true,
    completed: true,
    executionPath: 'recipe_fast_path',
    recipe: rec.name,
    healthScore: updated?.healthScore,
    sources: Array.isArray(sc?.sources) && sc.sources.length > 0 ? sc.sources : [sc?.finalUrl || args.startUrl],
  };
  return { response: okJson(payload) };
}
