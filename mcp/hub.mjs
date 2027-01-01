#!/usr/bin/env node
/**
 * AAP Exoskeleton 统一精简外挂 MCP 入口（mcp/hub.mjs，零第三方依赖）：
 * - 纯 node:* 标准库实现 MCP JSON-RPC 2.0 over stdio（冷启动 < 50ms，无需 node_modules）；
 * - 对 Personal Agent 仅暴露 10 个高频瘦身工具（tools/list < 5KB），浏览器统一走 L2 browser_task + browser_headers，保留桌面与 recipe/trace 工具；
 * - 低频重参数（mockRoutes / laneHeaders / recordVideo / dryRun / 精细桌面动作）经 aap_discover 按需披露；
 * - 策略门禁与副作用账本统一收口到下游执行器（单一守门人，杜绝双重拦截与双重记账）；
 * - 透明透传 notifications/progress 与 notifications/cancelled，支持动态超时与无状态 MCP Elicitation 人机确认；
 * - 集成单文件 SQLite 信任根（recipes 确定性回放与断言校验 + aap_recipe 纯 MCP 沉淀闭环 + aap_resume 重入接力）。
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCachedAapRuntimeVersion } from './shared/aap-version.mjs';
import { readJsonlTolerant } from './shared/atomic-fs.mjs';
import { probeL2Gateway } from './shared/gateway-auth.mjs';
import {
  ADVANCED_TOPICS,
  createStdioMcpChild,
  explicitReplayLedgerError,
  finalizeRecipeFallbackResponse,
  recipeFallbackDispatchError,
  handleHubDiscoverTool,
  handleHubRecipeTool,
  handleHubResumeTool,
  normalizeToolValidationError,
  HUB_PROTOCOL_VERSION as PROTOCOL_VERSION,
  parseStructuredPayload,
  runHubElicitationFlow,
  tryBrowserDirectFastPath,
  tryBrowserRecipeFastPath,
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
export const HUB_VERSION = getCachedAapRuntimeVersion({ component: 'aap' }).cliVersion || '0.1.110';

export const HUB_TOOLS = [
  {
    name: 'aap_discover',
    description: 'Discover recipes, policies, profiles, open tabs, windows, or advanced guides.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: ['recipes', 'policies', 'profiles', 'tabs', 'windows', 'browser.session', 'browser.review', 'browser.mock', 'browser.lane', 'browser.video', 'browser.visual', 'browser.dry_run', 'browser.recipe', 'browser.fast_path', 'desktop.advanced', 'pulse.speed', 'input.voice'] },
        domain: { type: 'string', enum: ['browser', 'desktop'] },
        provider: { type: 'string' },
        origin: { type: 'string' },
        query: { type: 'string' },
        includeArchived: { type: 'boolean' },
        limit: { type: 'integer' },
        promptPermissions: { type: 'boolean', description: 'macOS only with topic=windows.' },
      },
    },
  },
  {
    name: 'desktop_inspect',
    description: 'L0 read-only desktop AX tree, optional screenshot (includeScreenshot=false for AX-only), and OCR.',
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
    name: 'desktop_batch',
    description: 'L1 deterministic desktop steps or recipe replay with assertions and side-effect ledger.',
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
    description: 'L2 browser agent (audit, video, sessionId/keepSession, opt-in attachTab on user tab, safety gates, recipe fast-path).',
    inputSchema: {
      type: 'object',
      required: ['goal'],
      properties: {
        goal: { type: 'string' },
        startUrl: { type: 'string' },
        attachTab: { type: ['boolean', 'integer', 'string', 'object'] },
        sessionId: { type: 'string' },
        keepSession: { type: 'boolean' },
        sessionTtlMs: { type: 'integer' },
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
    description: 'L2 bounded desktop automation with safety guardrails and policy gate.',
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
    description: 'Manage JIT L1 recipes (show, save, compile_from_trace, prune, delete).',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['show', 'save', 'compile_from_trace', 'prune', 'delete'] },
        name: { type: 'string' },
        domain: { type: 'string', enum: ['browser', 'desktop'] },
        description: { type: 'string' },
        steps: { type: 'array', items: { type: 'object' } },
        assertions: { type: 'array', items: { type: 'object' } },
        paramsSchema: { type: 'object' },
        traceId: { type: 'string' },
        mergeSimilar: { type: 'boolean' },
        dryRun: { type: 'boolean' },
      },
    },
  },
  {
    name: 'aap_guide',
    description: 'L3 zero-injection visual callout overlay on browser or desktop.',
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
    description: 'Query by operationId/traceId, reconcile or decide (strict: elicitation/CLI).',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['decide', 'status', 'reconcile_confirm'] },
        operationId: { type: 'string' },
        approvalId: { type: 'string' },
        traceId: { type: 'string' },
        decision: { type: 'string', enum: ['approve_once', 'completed_by_human', 'reject'] },
        confirmedEffect: { type: 'string', enum: ['applied', 'not_dispatched'] },
      },
    },
  },
  {
    name: 'browser_headers',
    description: 'Header Profiles: import params.input (KV/cURL/JSON), export params.format (kv/curl/json).',
    inputSchema: {
      type: 'object',
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['list', 'upsert', 'delete', 'toggle_header', 'set_manual_active', 'import', 'export', 'import_json', 'export_json', 'import_curl', 'export_curl'] },
        provider: { type: 'string' },
        name: { type: ['string', 'null'] },
        params: { type: 'object' },
      },
    },
  },
  {
    name: 'aap_trace',
    description: 'Inspect traces, root-cause diagnosis, optimization insights, or runtime events.',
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
        includeLocalhost: { type: 'boolean' },
      },
    },
  },
];

const DESKTOP_RECIPE_NO_PENALTY_CODES = new Set([
  'APPROVAL_REJECTED_BY_USER',
  'HUMAN_CHANNEL_REQUIRED',
  'USER_ACCESS_REQUIRED',
  'OPERATION_ALREADY_APPLIED',
  'OPERATION_BINDING_MISMATCH',
  'TASK_CANCELLED',
  'POLICY_DENIED',
  'SENSITIVE_WINDOW_BLOCKED',
  'DESKTOP_BUSY',
  'FOREGROUND_LOCKED_BY_ELEVATED_WINDOW',
  'HUMAN_TAKEOVER_DETECTED',
  'RECONCILIATION_REQUIRED',
  'OPERATION_BUSY',
  'RESOURCE_LEASE_BUSY',
]);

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
    if (ctx.signal?.aborted) return errJson('TASK_CANCELLED', 'Cancelled before dispatch.', { effect: 'not_dispatched' });
    const downstreamMeta = ctx.hubTrace
      ? buildDownstreamTraceMeta(ctx.hubTrace.id, ctx.traceCtx, ctx.meta)
      : ctx.meta;
    const recordRpc = async (res, err) => {
      res = normalizeToolValidationError(res);
      if (!ctx.hubTrace) return res;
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
      return res;
    };

    if (typeof callDownstream === 'function') {
      try {
        const res = await callDownstream(kind, toolName, args, { ...ctx, meta: downstreamMeta });
        return await recordRpc(res);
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
          if (note.method === 'notifications/aap/session_lease') {
            if (env?.AAP_MCP_SUPERVISED === '1') emitToClient(note);
            return;
          }
          if (note.method === 'notifications/progress') {
            const token = note.params?.progressToken;
            if (progressTokenMap.has(token)) {
              const mappedUpstream = progressTokenMap.get(token);
              if (mappedUpstream !== undefined) {
                emitToClient({
                  jsonrpc: '2.0',
                  method: 'notifications/progress',
                  params: { ...note.params, progressToken: mappedUpstream },
                });
              }
              return;
            }
            if (typeof token !== 'string' || !token.startsWith('hub_')) emitToClient(note);
          } else {
            emitToClient(note);
          }
        },
      }));
    }
    const handle = children.get(kind);
    const upstreamToken = downstreamMeta?.progressToken;
    const isLongTask = toolName === 'browser_task' || toolName === 'desktop_task';
    const downstreamToken = (upstreamToken !== undefined || isLongTask) ? `hub_${kind}_${++serverReqSeq}` : undefined;
    if (downstreamToken !== undefined) progressTokenMap.set(downstreamToken, upstreamToken);
    try {
      const res = await handle.callTool(toolName, args, {
        meta: downstreamToken !== undefined ? { ...downstreamMeta, progressToken: downstreamToken } : downstreamMeta,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
        onRequestId: downstreamId => {
          const pending = inFlightByUpstreamId.get(ctx.upstreamId);
          if (pending) pending.cancel = reason => handle.cancelRequest(downstreamId, reason);
        },
      });
      return await recordRpc(res);
    } catch (err) {
      await recordRpc(null, err);
      if (err.code === 'TASK_CANCELLED') {
        return errJson(err.code, err.message, {
          effect: err.effect,
          ...(args.operation?.id || args.operationId ? { operationId: args.operation?.id || args.operationId } : {}),
        });
      }
      throw err;
    } finally {
      if (downstreamToken !== undefined) progressTokenMap.delete(downstreamToken);
      const pending = inFlightByUpstreamId.get(ctx.upstreamId);
      if (pending) pending.cancel = null;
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
      return await handleHubDiscoverTool({
        args,
        ctx,
        kernel,
        env,
        hubVersion: HUB_VERSION,
        clientSupportsElicitation,
        probeGateway,
        invokeDownstream,
        okJson,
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

    if (name === 'desktop_inspect') {
      const { includeA11y, targetWindowId, windowId, ...rest } = args;
      const resolvedWindowId = windowId !== undefined ? windowId : targetWindowId;
      return await invokeDownstream('desktop', 'desktop_inspect', {
        ...rest,
        ...(resolvedWindowId !== undefined ? { windowId: resolvedWindowId } : {}),
        ...(includeA11y !== undefined ? { includeAccessibility: includeA11y } : {}),
      }, ctx);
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
      }, loadedRecipe ? { ...ctx, traceCtx: { ...(ctx.traceCtx || {}), recipeName: loadedRecipe.name } } : ctx);

      let res = await dispatch();
      res = await maybeConfirmViaElicitation(res, auth => dispatch(auth), ctx.hubTrace);

      if (loadedRecipe) {
        const sc = parseStructuredPayload(res);
        if (sc?.status === 'approval_required') return res;
        if (res?.isError) {
          const errCode = sc?.error?.code || sc?.code;
          if (!DESKTOP_RECIPE_NO_PENALTY_CODES.has(errCode)) {
            kernel.recordRecipeOutcome(recipe, false);
          }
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
      const { goal, startUrl, attachTab, sessionId, keepSession, sessionTtlMs, provider, mode, targetApp, readOnly, operationId, approvalId, dryRun, advanced } = args;
      if (domain === 'browser' && advanced?.review && (advanced.steps || advanced.inspect || advanced.extract || advanced.screenshotOnly || advanced.recipe || advanced.useRecipe)) {
        return errJson('INVALID_EXECUTION_SCOPE', 'Run review on the resulting session separately from direct steps or a recipe.');
      }
      let recipeFallback = null;
      const hasRecipeLocator = domain === 'browser' && advanced && (advanced.recipe || advanced.useRecipe);
      if (domain === 'browser' && advanced && !hasRecipeLocator) {
        const directFastPath = await tryBrowserDirectFastPath({
          args,
          invokeDownstream,
          maybeConfirmViaElicitation,
          ctx,
        });
        if (directFastPath?.response) return directFastPath.response;
      }
      if (hasRecipeLocator) {
        const fastPath = await tryBrowserRecipeFastPath({
          args,
          kernel,
          invokeDownstream,
          maybeConfirmViaElicitation,
          renderRecipeSteps,
          evaluateRecipeAssertions,
          ctx,
          okJson,
          errJson,
        });
        if (fastPath?.response) return fastPath.response;
        if (fastPath?.fallback) recipeFallback = fastPath.fallback;
      }
      // A recipe-locator request validates params and reads its derived ledger inside the fast
      // path; requests reaching L2 check the explicit recipe_replay_* receipt before any RPC.
      if (domain === 'browser') {
        const explicitReceiptError = await explicitReplayLedgerError({ kernel, operationId, statusUrl: advanced?.operation?.statusUrl || advanced?.statusUrl, startUrl, errJson, signal: ctx?.signal });
        if (explicitReceiptError) return explicitReceiptError;
      }
      const requestedTimeout = advanced?.timeoutMs;
      const cleanAdvanced = advanced
        ? Object.fromEntries(Object.entries(advanced).filter(([k]) => !['recipe', 'recipeParams', 'useRecipe', 'fallbackToL2', 'steps', 'inspect', 'screenshotOnly', 'extract'].includes(k)))
        : undefined;
      const effAttachTab = attachTab ?? cleanAdvanced?.attachTab;
      const effSessionId = sessionId ?? cleanAdvanced?.sessionId;
      const effKeepSession = keepSession ?? cleanAdvanced?.keepSession;
      const effSessionTtlMs = sessionTtlMs ?? cleanAdvanced?.sessionTtlMs;
      const buildDownstreamArgs = extraAuth => {
        const effOpId = extraAuth?.operationId || operationId || recipeFallback?.operationId;
        const effAprId = extraAuth?.approvalId || approvalId;
        const effDryRun = extraAuth?.wasDryRun ? false : (dryRun ?? cleanAdvanced?.dryRun);
        const fallbackHint = recipeFallback
          ? `Deterministic recipe "${recipeFallback.recipe}" drifted (${recipeFallback.reason}); verify current page state and complete the goal directly.`
          : undefined;
        const resolvedStatusUrl = cleanAdvanced?.operation?.statusUrl || cleanAdvanced?.statusUrl;
        return domain === 'browser'
          ? {
              ...(cleanAdvanced ?? {}),
              goal,
              ...(startUrl !== undefined ? { startUrl } : {}),
              ...(effAttachTab !== undefined ? { attachTab: effAttachTab } : {}),
              ...(effSessionId !== undefined ? { sessionId: effSessionId } : {}),
              ...(effKeepSession !== undefined ? { keepSession: effKeepSession } : {}),
              ...(effSessionTtlMs !== undefined ? { sessionTtlMs: effSessionTtlMs } : {}),
              ...(provider ? { provider } : {}),
              ...(mode ? { mode } : {}),
              ...(fallbackHint && !cleanAdvanced?.recoveryHint ? { recoveryHint: fallbackHint } : {}),
              ...(effOpId
                ? {
                    operation: {
                      ...(cleanAdvanced?.operation && typeof cleanAdvanced.operation === 'object' ? cleanAdvanced.operation : {}),
                      id: effOpId,
                      ...(resolvedStatusUrl ? { statusUrl: resolvedStatusUrl } : {}),
                    },
                  }
                : {}),
              ...(effAprId ? { approvalId: effAprId } : {}),
              ...(effDryRun !== undefined ? { dryRun: effDryRun } : {}),
            }
          : {
              ...(cleanAdvanced ?? {}),
              goal,
              ...(targetApp ? { targetApp } : {}),
              ...(readOnly !== undefined ? { readOnly } : {}),
              ...(effOpId ? { operationId: effOpId } : {}),
              ...(effAprId ? { approvalId: effAprId } : {}),
            };
      };

      const dispatch = extraAuth => invokeDownstream(domain, name, buildDownstreamArgs(extraAuth), { ...ctx, timeoutMs: requestedTimeout });
      let resolved;
      try {
        const initialRes = await dispatch();
        resolved = await maybeConfirmViaElicitation(initialRes, auth => dispatch(auth), ctx.hubTrace);
      } catch (err) {
        const fallbackError = recipeFallback
          ? recipeFallbackDispatchError({ kernel, recipeFallback, err, errJson })
          : null;
        if (fallbackError) return fallbackError;
        throw err;
      }
      if (recipeFallback) {
        const finalized = finalizeRecipeFallbackResponse({ kernel, recipeFallback, resolved });
        if (finalized) return finalized;
      }
      return resolved;
    }

    if (name === 'browser_headers') {
      const { params: extraParams, ...rest } = args || {};
      const forwarded = extraParams && typeof extraParams === 'object' ? { ...extraParams, ...rest } : rest;
      return await invokeDownstream('browser', 'browser_headers', forwarded, ctx);
    }

    if (name === 'aap_guide') {
      const { domain, args: guideArgs } = args;
      return await invokeDownstream(domain, domain === 'browser' ? 'browser_guide' : 'desktop_guide', guideArgs ?? {}, ctx);
    }

    if (name === 'aap_resume') {
      return await handleHubResumeTool({ args, kernel, env, okJson, errJson });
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
            completionStatus: sc?.completionStatus,
            verifiedBy: sc?.verifiedBy,
            effect: sc?.effect ?? sc?.error?.effect ?? sc?.operation?.effect,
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
        inflight.controller.abort();
        inflight.cancel?.(msg.params?.reason || 'Cancelled by client');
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
        const controller = new AbortController();
        if (msg.id !== undefined) inFlightByUpstreamId.set(msg.id, { controller });
        try {
          const result = await callTool(msg.params?.name, msg.params?.arguments ?? {}, {
            upstreamId: msg.id, signal: controller.signal, meta: msg.params?._meta,
          });
          return { jsonrpc: '2.0', id: msg.id, result };
        } finally {
          inFlightByUpstreamId.delete(msg.id);
        }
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

const resolveCanonicalPath = targetPath => {
  try { return realpathSync(targetPath); } catch { return path.resolve(targetPath); }
};
const isMain = Boolean(process.argv[1]) && (() => {
  const entryA = resolveCanonicalPath(process.argv[1]);
  const entryB = resolveCanonicalPath(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? entryA.toLowerCase() === entryB.toLowerCase() : entryA === entryB;
})();
export function serveHubStdio() {
  const sendToClient = msg => { process.stdout.write(`${JSON.stringify(msg)}\n`); };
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

if (isMain) serveHubStdio();
