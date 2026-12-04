#!/usr/bin/env node
/**
 * AAP Exoskeleton 统一精简外挂 MCP 入口（mcp/hub.mjs，零第三方依赖）：
 * - 纯 node:* 标准库实现 MCP JSON-RPC 2.0 over stdio（冷启动 < 50ms，无需 node_modules）；
 * - 对 Personal Agent 仅暴露 11 个高频瘦身工具（tools/list < 6KB），守住 <= 12 工具与 < 8KB 红线；
 * - 低频重参数（mockRoutes / laneHeaders / recordVideo / dryRun / 精细桌面动作）经 aap_discover 按需披露；
 * - 策略门禁与副作用账本统一收口到下游执行器（单一守门人，杜绝双重拦截与双重记账）；
 * - 透明透传 notifications/progress 与 notifications/cancelled，支持动态超时与无状态 MCP Elicitation 人机确认；
 * - 集成单文件 SQLite 信任根（recipes 确定性回放与断言校验 + aap_recipe 纯 MCP 沉淀闭环 + aap_resume 重入接力）。
 */
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCachedAapRuntimeVersion } from './shared/aap-version.mjs';
import { readJsonlTolerant } from './shared/atomic-fs.mjs';
import { probeL2Gateway } from './shared/gateway-auth.mjs';
import {
  ADVANCED_TOPICS,
  createStdioMcpChild,
  finalizeBrowserRecipeOutcome,
  handleHubRecipeTool,
  HUB_PROTOCOL_VERSION as PROTOCOL_VERSION,
  parseStructuredPayload,
  runHubElicitationFlow,
} from './shared/hub-stdio.mjs';
import {
  compileRecipeArtifactFromTraceEvents,
  evaluateRecipeAssertions,
  openStateKernel,
  renderRecipeSteps,
} from './shared/state-kernel.mjs';
import {
  VALID_TRACE_ID,
  buildDownstreamTraceMeta,
  createUnifiedTrace,
  executeHubTraceQuery,
  extractHubToolOutcome,
  extractTraceContextFromMeta,
  resolveDomainTracesDir,
  sanitizeTraceArgs,
} from './shared/trace-engine.mjs';

export { ADVANCED_TOPICS };

const mcpRoot = path.dirname(fileURLToPath(import.meta.url));
export const HUB_VERSION = getCachedAapRuntimeVersion({ component: 'aap' }).cliVersion || '0.1.98';

export const HUB_TOOLS = [
  {
    name: 'aap_discover',
    description: 'List saved deterministic recipes (with paramsSchema), safety policies, live capabilities/profiles/windows, or inspect advanced parameter schemas on demand.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: ['recipes', 'policies', 'profiles', 'windows', 'browser.mock', 'browser.lane', 'browser.video', 'browser.dry_run', 'desktop.advanced'] },
        domain: { type: 'string', enum: ['browser', 'desktop'] },
      },
    },
  },
  {
    name: 'browser_extract',
    description: 'L0 read-only web extract/interactive map (includeInteractive) or screenshot (zero LLM). Set keepSession=true to return a 60s reusable sessionId for browser_batch; skip directly to browser_task for drag/Shadow/Iframe/upload/DevTools/recording.',
    inputSchema: {
      type: 'object',
      properties: {
        startUrl: { type: 'string' },
        sessionId: { type: 'string' },
        keepSession: { type: 'boolean' },
        provider: { type: 'string' },
        selectors: { type: 'object' },
        includeInteractive: { type: 'boolean' },
        screenshot: { type: 'boolean' },
        advanced: { type: 'object' },
      },
    },
  },
  {
    name: 'desktop_inspect',
    description: 'L0 read-only desktop accessibility tree, optional screenshot (set includeScreenshot=false for fast AX-only inspect), and OCR without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        targetApp: { type: 'string' },
        targetWindowId: { type: 'integer' },
        includeA11y: { type: 'boolean' },
        includeScreenshot: { type: 'boolean' },
        includeOcr: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_batch',
    description: 'L1 zero-LLM deterministic browser macro (dual CSS+semantic locators, goto/wait/press/check/extract) or recipe replay with self-heal context. Pass sessionId from browser_extract(keepSession=true) to reuse the live tab (60s idle auto-reclaim).',
    inputSchema: {
      type: 'object',
      properties: {
        startUrl: { type: 'string' },
        sessionId: { type: 'string' },
        keepSession: { type: 'boolean' },
        recipe: { type: 'string' },
        params: { type: 'object' },
        steps: { type: 'array', items: { type: 'object' } },
        provider: { type: 'string' },
        allowCrossOrigin: { type: 'boolean' },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        dryRun: { type: 'boolean' },
        timeoutMs: { type: 'integer' },
      },
    },
  },
  {
    name: 'desktop_batch',
    description: 'L1 zero-LLM deterministic desktop actions or named recipe replay with assertion verification and side-effect ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        recipe: { type: 'string' },
        params: { type: 'object' },
        steps: { type: 'array', items: { type: 'object' } },
        targetApp: { type: 'string' },
        targetWindowId: { type: 'integer' },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        stopOnError: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_task',
    description: 'L2 bounded multi-step web task with side-effect ledger, policy guard, and dryRun write-shield. Route directly here (without browser_extract) for drag, Shadow DOM/Iframe, file upload, native dialogs, multi-tab, DevTools, recording, or unfamiliar 5+ step exploration.',
    inputSchema: {
      type: 'object',
      required: ['goal', 'startUrl'],
      properties: {
        goal: { type: 'string' },
        startUrl: { type: 'string' },
        provider: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'readonly', 'interactive'] },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        dryRun: { type: 'boolean' },
        advanced: { type: 'object' },
      },
    },
  },
  {
    name: 'desktop_task',
    description: 'L2 bounded multi-step desktop automation with safety guardrails and policy gate.',
    inputSchema: {
      type: 'object',
      required: ['goal'],
      properties: {
        goal: { type: 'string' },
        targetApp: { type: 'string' },
        readOnly: { type: 'boolean' },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        advanced: { type: 'object' },
      },
    },
  },
  {
    name: 'aap_recipe',
    description: 'Manage deterministic L1 recipes in pure MCP (show, save, compile_from_trace, delete). Does not modify safety policies.',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['show', 'save', 'compile_from_trace', 'delete'] },
        name: { type: 'string' },
        domain: { type: 'string', enum: ['browser', 'desktop'] },
        description: { type: 'string' },
        steps: { type: 'array', items: { type: 'object' } },
        assertions: { type: 'array', items: { type: 'object' } },
        paramsSchema: { type: 'object' },
        traceId: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
    },
  },
  {
    name: 'aap_guide',
    description: 'L3 zero-injection visual callout overlay on browser or desktop to guide the human user.',
    inputSchema: {
      type: 'object',
      required: ['domain', 'args'],
      properties: {
        domain: { type: 'string', enum: ['browser', 'desktop'] },
        args: { type: 'object' },
      },
    },
  },
  {
    name: 'aap_resume',
    description: 'Record an approval/rejection decision for a suspended operation (blocked in strict/critical mode unless confirmed via elicitation or CLI), or query/reconcile operation state.',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['decide', 'status', 'reconcile_confirm'] },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        decision: { type: 'string', enum: ['approve_once', 'completed_by_human', 'reject'] },
        confirmedEffect: { type: 'string', enum: ['applied', 'not_dispatched'] },
      },
    },
  },
  {
    name: 'aap_trace',
    description: 'Inspect execution traces, root-cause diagnosis, optimization insights, or runtime events across hub, browser, and desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', enum: ['all', 'hub', 'browser', 'desktop'] },
        mode: { type: 'string', enum: ['list', 'detail', 'optimize', 'runtime'] },
        traceId: { type: 'string' },
        tool: { type: 'string' },
        operationId: { type: 'string' },
        anomalyTag: { type: 'string' },
        limit: { type: 'integer' },
        onlyFailed: { type: 'boolean' },
        days: { type: 'integer' },
        compareFrom: { type: 'string' },
        compareTo: { type: 'string' },
      },
    },
  },
];

function okJson(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function errJson(code, message, extra = {}) {
  const payload = { ok: false, error: { code, message }, ...extra };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}

export function createAapHub({
  kernel = openStateKernel(),
  callDownstream,
  downstreamEntries,
  env = process.env,
  sendToClient,
  probeGateway = probeL2Gateway,
} = {}) {
  const children = new Map();
  const inFlightByUpstreamId = new Map();
  const progressTokenMap = new Map();
  const pendingClientRequests = new Map();
  let clientSupportsElicitation = false;
  let serverReqSeq = 0;

  const emitToClient = msg => {
    if (typeof sendToClient === 'function') sendToClient(msg);
  };

  const requestClientElicitation = ({ message, requestedSchema, timeoutMs = 120_000 }) => {
    if (!clientSupportsElicitation || typeof sendToClient !== 'function') {
      return Promise.resolve(null);
    }
    const id = `aap_elicit_${++serverReqSeq}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id);
        resolve({ action: 'cancel', reason: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      pendingClientRequests.set(id, {
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: () => { clearTimeout(timer); resolve({ action: 'cancel' }); },
      });
      emitToClient({
        jsonrpc: '2.0',
        id,
        method: 'elicitation/create',
        params: { message, requestedSchema },
      });
    });
  };

  const invokeDownstream = async (kind, toolName, args, ctx = {}) => {
    const rpcStarted = performance.now();
    const downstreamMeta = ctx.hubTrace
      ? buildDownstreamTraceMeta(ctx.hubTrace.id, ctx.traceCtx, ctx.meta)
      : ctx.meta;
    const recordRpc = async (res, err) => {
      if (!ctx.hubTrace) return;
      const sc = res ? parseStructuredPayload(res) : null;
      const outcome = err ? { ok: false, errorCode: err.code || 'RPC_ERROR' } : extractHubToolOutcome(res, sc);
      await ctx.hubTrace.record('downstream_rpc', {
        domain: kind,
        tool: toolName,
        durationMs: Math.round(performance.now() - rpcStarted),
        ok: outcome.ok,
        ...(outcome.childTraceId ? { childTraceId: outcome.childTraceId } : {}),
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
      }).catch(() => {});
    };

    if (typeof callDownstream === 'function') {
      try {
        const res = await callDownstream(kind, toolName, args, { ...ctx, meta: downstreamMeta });
        await recordRpc(res, null);
        return res;
      } catch (err) {
        await recordRpc(null, err);
        throw err;
      }
    }
    if (!children.has(kind)) {
      const entry = downstreamEntries?.[kind]
        ?? (kind === 'browser'
          ? path.join(mcpRoot, 'browser_task', 'aap-browser.mjs')
          : path.join(mcpRoot, 'computer_use', 'aap-computer.mjs'));
      children.set(kind, createStdioMcpChild(entry, {
        hubVersion: HUB_VERSION,
        env,
        onExit: () => { children.delete(kind); },
        onNotification: note => {
          if (note.method === 'notifications/progress') {
            const token = note.params?.progressToken;
            const upstreamToken = progressTokenMap.get(token) ?? token;
            emitToClient({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { ...note.params, progressToken: upstreamToken },
            });
          } else {
            emitToClient(note);
          }
        },
      }));
    }
    const handle = children.get(kind);
    const upstreamToken = downstreamMeta?.progressToken;
    const downstreamToken = upstreamToken !== undefined ? `hub_${kind}_${++serverReqSeq}` : undefined;
    if (downstreamToken !== undefined) progressTokenMap.set(downstreamToken, upstreamToken);
    try {
      const res = await handle.callTool(toolName, args, {
        meta: downstreamToken !== undefined ? { ...downstreamMeta, progressToken: downstreamToken } : downstreamMeta,
        timeoutMs: ctx.timeoutMs,
        onRequestId: downstreamId => {
          if (ctx.upstreamId !== undefined) {
            inFlightByUpstreamId.set(ctx.upstreamId, { kind, downstreamId });
          }
        },
      });
      await recordRpc(res, null);
      return res;
    } catch (err) {
      await recordRpc(null, err);
      throw err;
    } finally {
      if (downstreamToken !== undefined) progressTokenMap.delete(downstreamToken);
      if (ctx.upstreamId !== undefined) inFlightByUpstreamId.delete(ctx.upstreamId);
    }
  };

  const maybeConfirmViaElicitation = (initialRes, retryWithApproval, hubTrace) => runHubElicitationFlow({
    initialRes,
    clientSupportsElicitation: clientSupportsElicitation && typeof sendToClient === 'function',
    requestClientElicitation,
    kernel,
    env,
    hubTrace,
    retryWithApproval,
    errJson,
  });

  function resolveTraceFilePath(domain, traceId) {
    if (!VALID_TRACE_ID.test(String(traceId || ''))) {
      throw Object.assign(new Error(`Invalid traceId: "${traceId}"`), { code: 'INVALID_TRACE_ID' });
    }
    return path.join(resolveDomainTracesDir(domain, env), `${traceId}.jsonl`);
  }

  async function callToolInner(name, args = {}, ctx = {}) {
    if (name === 'aap_discover') {
      const { topic, domain } = args;
      if (topic && ADVANCED_TOPICS[topic]) return okJson({ topic, ...ADVANCED_TOPICS[topic] });
      if (topic === 'profiles') return await invokeDownstream('browser', 'browser_profiles', {}, ctx);
      if (topic === 'windows') return await invokeDownstream('desktop', 'desktop_windows', {}, ctx);
      if (topic === 'policies') {
        return okJson({
          approvalPolicyMode: kernel.getApprovalPolicyMode(env),
          policies: kernel.listPolicyRules({ domain }),
        });
      }
      const recipes = kernel.listRecipes({ domain });
      const gwProbe = await probeGateway({ gatewayUrl: env.AAP_GATEWAY_URL || 'http://127.0.0.1:18082/v1/messages' }).catch(() => ({ available: false }));
      return okJson({
        ok: true,
        hubVersion: HUB_VERSION,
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
        recipes: recipes.map(r => ({
          name: r.name,
          domain: r.domain,
          description: r.description,
          version: r.version,
          requiredParams: r.requiredParams,
          paramsSchema: r.paramsSchema,
          assertionsCount: r.assertions?.length ?? 0,
          disabled: r.disabled,
          successCount: r.successCount,
          failureStreak: r.failureStreak,
        })),
      });
    }

    if (name === 'aap_recipe') {
      return await handleHubRecipeTool({
        args,
        kernel,
        resolveTraceFilePath,
        readJsonlTolerant,
        compileRecipeArtifactFromTraceEvents,
        okJson,
        errJson,
      });
    }

    if (name === 'browser_extract') {
      const { startUrl, sessionId, keepSession, provider, selectors, includeInteractive, screenshot, advanced } = args;
      const tool = screenshot || advanced?.annotations || advanced?.fullPage ? 'browser_inspect' : 'browser_extract';
      return await invokeDownstream('browser', tool, {
        ...(startUrl ? { startUrl } : {}),
        ...(sessionId && tool === 'browser_extract' ? { sessionId } : {}),
        ...(keepSession !== undefined && tool === 'browser_extract' ? { keepSession } : {}),
        ...(provider ? { provider } : {}),
        ...(selectors ? { selectors } : {}),
        ...(includeInteractive !== undefined && tool === 'browser_extract' ? { includeInteractive } : {}),
        ...(advanced ?? {}),
      }, { ...ctx, timeoutMs: advanced?.timeoutMs });
    }

    if (name === 'desktop_inspect') {
      const { includeA11y, ...rest } = args;
      return await invokeDownstream('desktop', 'desktop_inspect', {
        ...rest,
        ...(includeA11y !== undefined ? { includeAccessibility: includeA11y } : {}),
      }, ctx);
    }

    if (name === 'browser_batch') {
      const { startUrl, sessionId, keepSession, recipe, params, steps, provider, allowCrossOrigin, operationId, approvalId, dryRun, timeoutMs } = args;
      let resolvedSteps = steps;
      let resolvedUrl = startUrl;
      let loadedRecipe = null;
      if (recipe) {
        const rec = kernel.getRecipe(recipe);
        if (!rec || rec.domain !== 'browser') return errJson('RECIPE_NOT_FOUND', `Browser recipe "${recipe}" not found.`);
        if (rec.disabled) return errJson('RECIPE_DISABLED', `Recipe "${recipe}" is disabled after repeated failures; fall back to browser_task.`);
        loadedRecipe = rec;
        try {
          resolvedSteps = renderRecipeSteps(rec.steps, params ?? {});
        } catch (err) {
          return errJson(err.code || 'RECIPE_PARAM_MISSING', err.message, { requiredParams: rec.requiredParams });
        }
        if (resolvedSteps[0]?.op === 'goto' && typeof resolvedSteps[0].url === 'string') {
          if (!resolvedUrl) resolvedUrl = resolvedSteps[0].url;
          resolvedSteps = resolvedSteps.slice(1);
        }
      }
      if (!resolvedSteps?.length) return errJson('INVALID_BATCH', 'Provide either steps or a valid recipe name.');
      if (!resolvedUrl && !sessionId) return errJson('INVALID_BATCH', 'startUrl or sessionId is required (or must be provided as first goto step in the recipe).');

      const dispatch = extraAuth => invokeDownstream('browser', 'browser_batch', {
        ...(resolvedUrl ? { startUrl: resolvedUrl } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(keepSession !== undefined ? { keepSession } : {}),
        steps: resolvedSteps,
        ...(provider ? { provider } : {}),
        ...(allowCrossOrigin !== undefined ? { allowCrossOrigin } : {}),
        ...(extraAuth?.operationId || operationId ? { operationId: extraAuth?.operationId || operationId } : {}),
        ...(extraAuth?.approvalId || approvalId ? { approvalId: extraAuth?.approvalId || approvalId } : {}),
        ...(extraAuth?.wasDryRun ? { dryRun: false } : (dryRun !== undefined ? { dryRun } : {})),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }, { ...ctx, timeoutMs });

      let res = await dispatch();
      res = await maybeConfirmViaElicitation(res, auth => dispatch(auth), ctx.hubTrace);

      if (loadedRecipe) {
        return await finalizeBrowserRecipeOutcome({
          res,
          loadedRecipe,
          resolvedSteps,
          kernel,
          hubTrace: ctx.hubTrace,
          evaluateRecipeAssertions,
          errJson,
        });
      }
      return res;
    }

    if (name === 'desktop_batch') {
      const { recipe, params, steps, targetApp, targetWindowId, operationId, approvalId, stopOnError } = args;
      let resolvedSteps = steps;
      let loadedRecipe = null;
      if (recipe) {
        const rec = kernel.getRecipe(recipe);
        if (!rec || rec.domain !== 'desktop') return errJson('RECIPE_NOT_FOUND', `Desktop recipe "${recipe}" not found.`);
        if (rec.disabled) return errJson('RECIPE_DISABLED', `Recipe "${recipe}" is disabled after repeated failures; fall back to desktop_task.`);
        loadedRecipe = rec;
        try {
          resolvedSteps = renderRecipeSteps(rec.steps, params ?? {});
        } catch (err) {
          return errJson(err.code || 'RECIPE_PARAM_MISSING', err.message, { requiredParams: rec.requiredParams });
        }
      }
      if (!resolvedSteps?.length) return errJson('INVALID_BATCH', 'Provide either steps or a valid recipe name.');

      const dispatch = extraAuth => invokeDownstream('desktop', 'desktop_batch', {
        steps: resolvedSteps,
        ...(targetApp ? { targetApp } : {}),
        ...(targetWindowId !== undefined ? { targetWindowId } : {}),
        ...(extraAuth?.operationId || operationId ? { operationId: extraAuth?.operationId || operationId } : {}),
        ...(extraAuth?.approvalId || approvalId ? { approvalId: extraAuth?.approvalId || approvalId } : {}),
        ...(stopOnError !== undefined ? { stopOnError } : {}),
      }, ctx);

      let res = await dispatch();
      res = await maybeConfirmViaElicitation(res, auth => dispatch(auth), ctx.hubTrace);

      if (loadedRecipe) {
        const sc = parseStructuredPayload(res);
        if (sc?.status === 'approval_required') return res;
        if (res?.isError) {
          kernel.recordRecipeOutcome(recipe, false);
          return res;
        }
        if (loadedRecipe.assertions?.length > 0) {
          const check = evaluateRecipeAssertions(loadedRecipe.assertions, {
            receipts: sc?.receipts,
            completedSteps: sc?.completedSteps ?? sc?.receipts?.length ?? resolvedSteps.length,
            targetApp,
          });
          await ctx.hubTrace?.record('recipe_assertion', { recipe, ok: check.ok, failedCount: check.failed?.length ?? 0 }).catch(() => {});
          if (!check.ok) {
            const updatedRec = kernel.recordRecipeOutcome(recipe, false);
            return errJson('RECIPE_ASSERTION_FAILED', `Desktop recipe "${recipe}" failed post-execution assertions.`, {
              recipe,
              failedAssertions: check.failed,
              disabled: updatedRec?.disabled ?? false,
              result: sc,
            });
          }
        }
        kernel.recordRecipeOutcome(recipe, true);
      }
      return res;
    }

    if (name === 'browser_task' || name === 'desktop_task') {
      const domain = name === 'browser_task' ? 'browser' : 'desktop';
      const { goal, startUrl, provider, mode, targetApp, readOnly, operationId, approvalId, dryRun, advanced } = args;
      const requestedTimeout = advanced?.timeoutMs;
      const buildDownstreamArgs = extraAuth => {
        const effOpId = extraAuth?.operationId || operationId;
        const effAprId = extraAuth?.approvalId || approvalId;
        const effDryRun = extraAuth?.wasDryRun ? false : (dryRun ?? advanced?.dryRun);
        return domain === 'browser'
          ? {
              ...(advanced ?? {}),
              goal,
              startUrl,
              ...(provider ? { provider } : {}),
              ...(mode ? { mode } : {}),
              ...(effOpId ? { operation: { id: effOpId, ...(advanced?.statusUrl ? { statusUrl: advanced.statusUrl } : {}) } } : {}),
              ...(effAprId ? { approvalId: effAprId } : {}),
              ...(effDryRun !== undefined ? { dryRun: effDryRun } : {}),
            }
          : {
              ...(advanced ?? {}),
              goal,
              ...(targetApp ? { targetApp } : {}),
              ...(readOnly !== undefined ? { readOnly } : {}),
              ...(effOpId ? { operationId: effOpId } : {}),
              ...(effAprId ? { approvalId: effAprId } : {}),
            };
      };

      const dispatch = extraAuth => invokeDownstream(domain, name, buildDownstreamArgs(extraAuth), { ...ctx, timeoutMs: requestedTimeout });
      const initialRes = await dispatch();
      return await maybeConfirmViaElicitation(initialRes, auth => dispatch(auth), ctx.hubTrace);
    }

    if (name === 'aap_guide') {
      const { domain, args: guideArgs } = args;
      return await invokeDownstream(domain, domain === 'browser' ? 'browser_guide' : 'desktop_guide', guideArgs ?? {}, ctx);
    }

    if (name === 'aap_resume') {
      const { op, operationId, approvalId, decision, confirmedEffect } = args;
      if (op === 'status') {
        if (approvalId && !operationId) {
          const apr = kernel.getApproval(approvalId);
          return apr ? okJson({ ok: true, approval: apr }) : errJson('APPROVAL_NOT_FOUND', `Approval ${approvalId} not found.`);
        }
        if (!operationId) return errJson('MISSING_OPERATION_ID', 'operationId or approvalId is required for status.');
        const record = kernel.getOperation(operationId);
        return record ? okJson({ ok: true, operation: record }) : errJson('OPERATION_NOT_FOUND', `Operation ${operationId} not found.`);
      }
      if (op === 'reconcile_confirm') {
        if (!operationId || !confirmedEffect) return errJson('INVALID_ARGS', 'operationId and confirmedEffect are required.');
        const updated = kernel.transitionOperation(operationId, { state: confirmedEffect, effect: confirmedEffect });
        return okJson({ ok: true, operation: updated });
      }
      if (!approvalId || !decision) return errJson('INVALID_ARGS', 'approvalId and decision are required for decide.');
      const res = kernel.decideApproval(approvalId, decision, { actor: 'agent', env });
      return res.ok ? okJson(res) : errJson(res.code, res.message || `Failed to decide approval ${approvalId}.`, res);
    }

    if (name === 'aap_trace') {
      try {
        const data = await executeHubTraceQuery(env, args);
        return okJson(data);
      } catch (err) {
        return errJson(err.code || 'TRACE_QUERY_FAILED', err.message);
      }
    }

    return errJson('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  }

  async function callTool(name, args = {}, ctx = {}) {
    if (name === 'aap_trace') return await callToolInner(name, args, ctx);
    const traceCtx = extractTraceContextFromMeta(ctx.meta);
    const hubTrace = await createUnifiedTrace({
      domain: 'hub',
      tool: name,
      env,
      meta: {
        ...traceCtx,
        args: sanitizeTraceArgs(args),
        ...(typeof args.operationId === 'string' && args.operationId ? { operationId: args.operationId } : {}),
        ...(typeof args.recipe === 'string' && args.recipe ? { recipeName: args.recipe } : {}),
        ...(typeof args.targetApp === 'string' && args.targetApp ? { targetApp: args.targetApp } : {}),
      },
    }).catch(() => null);
    try {
      const res = await callToolInner(name, args, { ...ctx, hubTrace, traceCtx });
      if (hubTrace) {
        const sc = parseStructuredPayload(res);
        const outcome = extractHubToolOutcome(res, sc);
        await hubTrace.finish({
          ok: outcome.ok,
          status: outcome.status,
          errorCode: outcome.errorCode,
          errorSummary: outcome.errorSummary,
          extraIndex: {
            ...(outcome.operationId || args.operationId ? { operationId: outcome.operationId || args.operationId } : {}),
            ...(typeof args.recipe === 'string' && args.recipe ? { recipeName: args.recipe } : {}),
            ...(typeof args.targetApp === 'string' && args.targetApp ? { targetApp: args.targetApp } : {}),
          },
        });
        if (res && typeof res === 'object' && res.structuredContent && typeof res.structuredContent === 'object') {
          res.structuredContent = { ...res.structuredContent, hubTraceId: hubTrace.id };
        }
      }
      return res;
    } catch (err) {
      await hubTrace?.finish({
        ok: false,
        status: 'failed',
        errorCode: err.code || 'HUB_INTERNAL_ERROR',
        errorSummary: String(err?.message || err),
      });
      throw err;
    }
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') return null;

    // 1. 客户端对服务端发起请求（如 elicitation/create）的应答
    if (msg.method === undefined && msg.id !== undefined && pendingClientRequests.has(msg.id)) {
      const waiter = pendingClientRequests.get(msg.id);
      pendingClientRequests.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
      return null;
    }

    // 2. 客户端取消通知：向下游实时透传 notifications/cancelled
    if (msg.method === 'notifications/cancelled') {
      const targetId = msg.params?.requestId;
      const inflight = targetId !== undefined ? inFlightByUpstreamId.get(targetId) : null;
      if (inflight) {
        children.get(inflight.kind)?.cancelRequest(inflight.downstreamId, msg.params?.reason || 'Cancelled by client');
      }
      return null;
    }

    if (msg.method === 'notifications/initialized' || msg.id === undefined) return null;
    try {
      if (msg.method === 'initialize') {
        clientSupportsElicitation = Boolean(msg.params?.capabilities?.elicitation);
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'aap_exoskeleton', version: HUB_VERSION },
          },
        };
      }
      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      }
      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id: msg.id, result: { tools: HUB_TOOLS } };
      }
      if (msg.method === 'tools/call') {
        const result = await callTool(msg.params?.name, msg.params?.arguments ?? {}, {
          upstreamId: msg.id,
          meta: msg.params?._meta,
        });
        return { jsonrpc: '2.0', id: msg.id, result };
      }
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err?.message || err) } };
    }
  }

  async function close() {
    for (const waiter of pendingClientRequests.values()) waiter.reject(new Error('Hub closed'));
    pendingClientRequests.clear();
    inFlightByUpstreamId.clear();
    progressTokenMap.clear();
    for (const handle of children.values()) {
      await handle.close().catch(() => {});
    }
    children.clear();
    kernel.close();
  }

  return { tools: HUB_TOOLS, callTool, handleJsonRpc, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const sendToClient = msg => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  const hub = createAapHub({ sendToClient });
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    void hub.handleJsonRpc(msg).then(reply => {
      if (reply) sendToClient(reply);
    });
  });
  const shutdown = () => { rl.close(); return hub.close(); };
  process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  process.stdin.once('end', () => { void shutdown().finally(() => process.exit(0)); });
}
