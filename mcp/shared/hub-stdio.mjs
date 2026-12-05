/**
 * AAP Hub 下游 stdio MCP 子进程通道、进度/取消透传与按需高级参数手册（纯 node:* 零外部依赖）。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const HUB_PROTOCOL_VERSION = '2024-11-05';

export const ADVANCED_TOPICS = {
  'browser.probe': {
    summary: '在 browser_extract 中传 probe（只读 JS 表达式/函数）自由探查 DOM/Shadow DOM/同源 Iframe/表格；自动启用 CDP 403 只读网络熔断锁与凭证脱敏',
    example: {
      startUrl: 'https://app.example.com/orders',
      probe: '({ table, queryAllDeep }) => ({ orders: table("table.orders"), badges: queryAllDeep("my-card >>> .badge").map(e => e.textContent.trim()) })',
    },
  },
  'browser.batch_l1': {
    summary: 'browser_batch 支持 16 种零 LLM 确定性步骤：click/fill/select/check/press/hover/scroll/read/extract/wait/goto + 下沉原语 drag/upload/dialog/tab/eval_action，全步骤原生支持 >>> Shadow DOM 与 frame 同源 Iframe',
    example: {
      startUrl: 'https://app.example.com/board',
      steps: [
        { op: 'drag', selector: '#card-1', targetSelector: '#col-done' },
        { op: 'upload', selector: 'input[type="file"]', files: ['/abs/path/report.pdf'] },
        { op: 'dialog', action: 'accept', promptText: 'OK' },
      ],
    },
  },
  'browser.mock': {
    summary: '在 browser_extract / browser_task 的 advanced.mockRoutes 中拦截或改写接口返回',
    example: {
      mockRoutes: [
        { urlPattern: '**/api/orders*', method: 'GET', status: 500, body: { error: 'simulated' }, autoCors: true },
      ],
    },
  },
  'browser.lane': {
    summary: '在 browser_extract / browser_task 的 advanced 中注入灰度泳道请求头',
    example: { lanePreset: 'canary', laneHeaders: { 'x-lane': 'dev-1' }, laneUrlPrefixes: ['https://app.example.com/api'] },
  },
  'browser.video': {
    summary: '在 browser_task / desktop_task 的 advanced.recordVideo 中开启录屏',
    example: { recordVideo: { mode: 'auto', format: 'mp4', fps: 6, speed: 'auto' } },
  },
  'browser.dry_run': {
    summary: '在 browser_batch / browser_task 中传 dryRun: true，自动放行只读 GraphQL Query 与 readOnlyUrlPatterns，仅拦截真实后端写变更并返回脱敏 Diff、sideEffectHash 与审批票据',
    example: {
      startUrl: 'https://app.example.com/orders',
      dryRun: true,
      operationId: 'order-submit-01',
      steps: [{ op: 'click', selector: '#submit-order' }],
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

export function computeDownstreamTimeoutMs(requestedMs) {
  const numeric = Number(requestedMs);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.min(330_000, Math.max(130_000, Math.round(numeric) + 20_000));
  }
  return 130_000;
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

export function createStdioMcpChild(entryPath, { hubVersion = '0.1.99', onExit, onNotification, env = process.env } = {}) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...env },
  });
  let seq = 0;
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === undefined && typeof msg.method === 'string') {
      onNotification?.(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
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
    onExit?.();
  });

  const sendRaw = payload => {
    if (child.stdin.destroyed || child.exitCode !== null) return false;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const request = (method, params, { timeoutMs = 130_000, onRequestId } = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Hub timeout' } });
      reject(new Error(`Downstream MCP timeout for ${method}`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    onRequestId?.(id);
    if (!sendRaw({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id);
      clearTimeout(timer);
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
      return await request('tools/call', params, { timeoutMs: computeDownstreamTimeoutMs(timeoutMs), onRequestId });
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
      L0_read: ['browser_extract', 'desktop_inspect'],
      L1_deterministic: ['browser_batch', 'desktop_batch', 'aap_recipe'],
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
    if (!recipeName || !domain || !Array.isArray(steps) || steps.length === 0) {
      return errJson('INVALID_ARGS', 'name, domain, and non-empty steps are required for op="save".');
    }
    try {
      const saved = kernel.saveRecipe({
        name: recipeName,
        domain,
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

/**
 * 为失败的浏览器配方执行构造结构化局部自愈上下文（healContext），
 * 方便主 Agent 直接基于当前页面交互地图单点修复漂移步骤并升级配方版本。
 */
export function buildBrowserRecipeHealContext({ recipe, resolvedSteps, structuredResult, failedAssertions = null }) {
  const failedStepIndex = Number.isInteger(structuredResult?.failedStep) ? structuredResult.failedStep : null;
  const completedPrefixCount = Number.isInteger(structuredResult?.completedSteps)
    ? structuredResult.completedSteps
    : (Array.isArray(structuredResult?.steps) ? structuredResult.steps.length : 0);
  const failedStepSpec = failedStepIndex && Array.isArray(resolvedSteps)
    ? resolvedSteps[failedStepIndex - 1] ?? null
    : null;
  const remainingStepsCount = failedStepIndex && Array.isArray(resolvedSteps)
    ? Math.max(0, resolvedSteps.length - failedStepIndex)
    : 0;
  return {
    recipe: recipe.name,
    version: recipe.version,
    completedPrefixCount,
    ...(failedStepIndex ? { failedStepIndex, failedStepSpec, remainingStepsCount } : {}),
    ...(Array.isArray(failedAssertions) && failedAssertions.length > 0 ? { failedAssertions } : {}),
    ...(structuredResult?.failureContext ? { failureContext: structuredResult.failureContext } : {}),
    suggestedHealAction: failedStepIndex
      ? `Inspect healContext.failureContext.interactiveElements to repair step #${failedStepIndex} (${failedStepSpec?.op || 'step'}), then call aap_recipe(op="save", name="${recipe.name}", domain="browser", steps=[...]) to upgrade the recipe.`
      : `Review failedAssertions and update assertions/steps via aap_recipe(op="save", name="${recipe.name}", domain="browser", ...).`,
  };
}

/**
 * 统一收口 Hub 中浏览器配方的执行结果、语义漂移记录、断言校验与局部自愈上下文。
 */
export async function finalizeBrowserRecipeOutcome({
  res,
  loadedRecipe,
  resolvedSteps,
  kernel,
  hubTrace,
  evaluateRecipeAssertions,
  errJson,
}) {
  const sc = parseStructuredPayload(res);
  if (sc?.status === 'approval_required') return res;
  const recipe = loadedRecipe.name;
  if (res?.isError) {
    const updatedRec = kernel.recordRecipeOutcome(recipe, false);
    const healContext = buildBrowserRecipeHealContext({ recipe: loadedRecipe, resolvedSteps, structuredResult: sc });
    return errJson('RECIPE_STEP_FAILED', sc?.message || `Browser recipe "${recipe}" failed during replay.`, {
      recipe,
      disabled: updatedRec?.disabled ?? false,
      healContext,
      result: sc,
    });
  }
  if (Array.isArray(sc?.driftDetected) && sc.driftDetected.length > 0) {
    await hubTrace?.record('recipe_drift', { recipe, driftCount: sc.driftDetected.length, drift: sc.driftDetected }).catch(() => {});
  }
  if (loadedRecipe.assertions?.length > 0) {
    const check = evaluateRecipeAssertions(loadedRecipe.assertions, {
      url: sc?.url,
      steps: sc?.steps,
      completedSteps: sc?.steps?.length ?? resolvedSteps.length,
    });
    await hubTrace?.record('recipe_assertion', { recipe, ok: check.ok, failedCount: check.failed?.length ?? 0 }).catch(() => {});
    if (!check.ok) {
      const updatedRec = kernel.recordRecipeOutcome(recipe, false);
      const healContext = buildBrowserRecipeHealContext({
        recipe: loadedRecipe,
        resolvedSteps,
        structuredResult: sc,
        failedAssertions: check.failed,
      });
      return errJson('RECIPE_ASSERTION_FAILED', `Browser recipe "${recipe}" failed post-execution assertions.`, {
        recipe,
        failedAssertions: check.failed,
        disabled: updatedRec?.disabled ?? false,
        healContext,
        result: sc,
      });
    }
  }
  kernel.recordRecipeOutcome(recipe, true);
  return res;
}
