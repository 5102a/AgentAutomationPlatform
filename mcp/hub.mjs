#!/usr/bin/env node
/**
 * AAP Exoskeleton 统一精简外挂 MCP 入口（mcp/hub.mjs，零第三方依赖）：
 * - 纯 node:* 标准库实现 MCP JSON-RPC 2.0 over stdio（冷启动 < 50ms，无需 node_modules）；
 * - 对 Personal Agent（Claude Code / Codex / 自研助手）仅暴露 10 个高频瘦身工具（tools/list < 6KB）；
 * - 低频重参数（mockRoutes / laneHeaders / recordVideo / 精细桌面动作）经 aap_discover 按需披露；
 * - 按需懒拉起底层 Browser Use / Computer Use 执行引擎（空闲 0 额外重子进程）；
 * - 集成极小单文件 SQLite 信任根（recipes 确定性回放 + policy_rules 高危拦截 + 无状态重入式 HITL aap_resume）。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getCachedAapRuntimeVersion } from './shared/aap-version.mjs';
import { openStateKernel, renderRecipeSteps } from './shared/state-kernel.mjs';

const mcpRoot = path.dirname(fileURLToPath(import.meta.url));
export const HUB_VERSION = getCachedAapRuntimeVersion({ component: 'aap' }).cliVersion || '0.1.92';
const PROTOCOL_VERSION = '2024-11-05';

export const ADVANCED_TOPICS = {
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

export const HUB_TOOLS = [
  {
    name: 'aap_discover',
    description: 'List saved deterministic recipes, safety policies, live browser profiles/desktop windows, or inspect advanced parameter schemas on demand.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: ['recipes', 'policies', 'profiles', 'windows', 'browser.mock', 'browser.lane', 'browser.video', 'desktop.advanced'] },
        domain: { type: 'string', enum: ['browser', 'desktop'] },
      },
    },
  },
  {
    name: 'browser_extract',
    description: 'L0 read-only web extract/inspect with optional screenshot or annotations (zero internal LLM). Pass advanced options from aap_discover.',
    inputSchema: {
      type: 'object',
      required: ['startUrl'],
      properties: {
        startUrl: { type: 'string' },
        provider: { type: 'string' },
        selectors: { type: 'object' },
        screenshot: { type: 'boolean' },
        advanced: { type: 'object' },
      },
    },
  },
  {
    name: 'desktop_inspect',
    description: 'L0 read-only desktop screenshot, accessibility tree, and OCR without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        targetApp: { type: 'string' },
        targetWindowId: { type: 'integer' },
        includeA11y: { type: 'boolean' },
        includeOcr: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_batch',
    description: 'L1 zero-LLM deterministic browser steps or named recipe replay.',
    inputSchema: {
      type: 'object',
      properties: {
        startUrl: { type: 'string' },
        recipe: { type: 'string' },
        params: { type: 'object' },
        steps: { type: 'array', items: { type: 'object' } },
        provider: { type: 'string' },
      },
    },
  },
  {
    name: 'desktop_batch',
    description: 'L1 zero-LLM deterministic desktop actions or named recipe replay.',
    inputSchema: {
      type: 'object',
      properties: {
        recipe: { type: 'string' },
        params: { type: 'object' },
        steps: { type: 'array', items: { type: 'object' } },
        targetApp: { type: 'string' },
        targetWindowId: { type: 'integer' },
      },
    },
  },
  {
    name: 'browser_task',
    description: 'L2 bounded multi-step web task with side-effect ledger and policy guard.',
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
    description: 'Record a human approval/rejection decision for a suspended high-risk operation, or query/reconcile an operation side-effect state.',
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
    description: 'Read sanitized execution trace or list recent traces for browser or desktop.',
    inputSchema: {
      type: 'object',
      required: ['domain'],
      properties: {
        domain: { type: 'string', enum: ['browser', 'desktop'] },
        traceId: { type: 'string' },
        limit: { type: 'integer' },
        onlyFailed: { type: 'boolean' },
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

function createStdioMcpChild(entryPath, onExit) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env },
  });
  let seq = 0;
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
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

  const request = (method, params, timeoutMs = 130_000) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Downstream MCP timeout for ${method}`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const ready = request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'aap_exoskeleton_hub', version: HUB_VERSION },
  }, 15_000).then(() => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  });

  return {
    async callTool(name, args) {
      await ready;
      return await request('tools/call', { name, arguments: args });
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

export function createAapHub({ kernel = openStateKernel(), callDownstream } = {}) {
  const children = new Map();

  const invokeDownstream = callDownstream ?? (async (kind, toolName, args) => {
    if (!children.has(kind)) {
      const entry = kind === 'browser'
        ? path.join(mcpRoot, 'browser_task', 'aap-browser.mjs')
        : path.join(mcpRoot, 'computer_use', 'aap-computer.mjs');
      children.set(kind, createStdioMcpChild(entry, () => { children.delete(kind); }));
    }
    return await children.get(kind).callTool(toolName, args);
  });

  async function callTool(name, args = {}) {
    if (name === 'aap_discover') {
      const { topic, domain } = args;
      if (topic && ADVANCED_TOPICS[topic]) return okJson({ topic, ...ADVANCED_TOPICS[topic] });
      if (topic === 'profiles') return await invokeDownstream('browser', 'browser_profiles', {});
      if (topic === 'windows') return await invokeDownstream('desktop', 'desktop_windows', {});
      if (topic === 'policies') return okJson({ policies: kernel.listPolicyRules({ domain }) });
      const recipes = kernel.listRecipes({ domain });
      return okJson({
        ok: true,
        hubVersion: HUB_VERSION,
        tiers: {
          L0_read: ['browser_extract', 'desktop_inspect'],
          L1_deterministic: ['browser_batch', 'desktop_batch'],
          L2_bounded_explore: ['browser_task', 'desktop_task'],
          L3_hitl_and_audit: ['aap_guide', 'aap_resume', 'aap_trace'],
        },
        advancedTopics: Object.keys(ADVANCED_TOPICS),
        recipes: recipes.map(r => ({
          name: r.name,
          domain: r.domain,
          description: r.description,
          disabled: r.disabled,
          successCount: r.successCount,
        })),
      });
    }

    if (name === 'browser_extract') {
      const { startUrl, provider, selectors, screenshot, advanced } = args;
      const tool = screenshot || advanced?.annotations || advanced?.fullPage ? 'browser_inspect' : 'browser_extract';
      return await invokeDownstream('browser', tool, {
        startUrl,
        ...(provider ? { provider } : {}),
        ...(selectors ? { selectors } : {}),
        ...(advanced ?? {}),
      });
    }

    if (name === 'desktop_inspect') {
      return await invokeDownstream('desktop', 'desktop_inspect', args);
    }

    if (name === 'browser_batch') {
      const { startUrl, recipe, params, steps, provider, operationId, approvalId } = args;
      let resolvedSteps = steps;
      let resolvedUrl = startUrl;
      if (recipe) {
        const rec = kernel.getRecipe(recipe);
        if (!rec || rec.domain !== 'browser') return errJson('RECIPE_NOT_FOUND', `Browser recipe "${recipe}" not found.`);
        if (rec.disabled) return errJson('RECIPE_DISABLED', `Recipe "${recipe}" is disabled after repeated failures; fall back to browser_task.`);
        resolvedSteps = renderRecipeSteps(rec.steps, params ?? {});
        if (!resolvedUrl && resolvedSteps[0]?.op === 'goto' && typeof resolvedSteps[0].url === 'string') {
          resolvedUrl = resolvedSteps[0].url;
        }
      }
      if (!resolvedSteps?.length) return errJson('INVALID_BATCH', 'Provide either steps or a valid recipe name.');
      const policy = kernel.evaluatePolicy('browser', JSON.stringify(resolvedSteps));
      if (policy.action === 'require_approval') {
        const opId = operationId || `op_${Date.now()}`;
        if (approvalId) {
          const verified = kernel.verifyAndConsumeApproval({ operationId: opId, approvalId });
          if (!verified.ok) return errJson(verified.code, `Approval check failed for ${opId}.`, { operationId: opId, approvalId });
        } else {
          const ticket = kernel.issueApproval({
            operationId: opId,
            kind: 'policy_guard',
            actionSummary: `${policy.matchedRule?.description || '高危批量操作'}: browser_batch`,
          });
          return okJson({
            status: 'approval_required',
            operationId: opId,
            approvalId: ticket.approvalId,
            matchedRule: policy.matchedRule,
            message: 'Action intercepted by safety policy. Ask the user to confirm in chat, then call aap_resume.',
          });
        }
      }
      const res = await invokeDownstream('browser', 'browser_batch', {
        ...(resolvedUrl ? { startUrl: resolvedUrl } : {}),
        steps: resolvedSteps,
        ...(provider ? { provider } : {}),
      });
      if (recipe) kernel.recordRecipeOutcome(recipe, !res?.isError);
      return res;
    }

    if (name === 'desktop_batch') {
      const { recipe, params, steps, targetApp, targetWindowId, operationId, approvalId } = args;
      let resolvedSteps = steps;
      if (recipe) {
        const rec = kernel.getRecipe(recipe);
        if (!rec || rec.domain !== 'desktop') return errJson('RECIPE_NOT_FOUND', `Desktop recipe "${recipe}" not found.`);
        if (rec.disabled) return errJson('RECIPE_DISABLED', `Recipe "${recipe}" is disabled after repeated failures; fall back to desktop_task.`);
        resolvedSteps = renderRecipeSteps(rec.steps, params ?? {});
      }
      if (!resolvedSteps?.length) return errJson('INVALID_BATCH', 'Provide either steps or a valid recipe name.');
      const policy = kernel.evaluatePolicy('desktop', JSON.stringify(resolvedSteps));
      if (policy.action === 'require_approval') {
        const opId = operationId || `op_${Date.now()}`;
        if (approvalId) {
          const verified = kernel.verifyAndConsumeApproval({ operationId: opId, approvalId });
          if (!verified.ok) return errJson(verified.code, `Approval check failed for ${opId}.`, { operationId: opId, approvalId });
        } else {
          const ticket = kernel.issueApproval({
            operationId: opId,
            kind: 'policy_guard',
            actionSummary: `${policy.matchedRule?.description || '高危批量操作'}: desktop_batch`,
          });
          return okJson({
            status: 'approval_required',
            operationId: opId,
            approvalId: ticket.approvalId,
            matchedRule: policy.matchedRule,
            message: 'Action intercepted by safety policy. Ask the user to confirm in chat, then call aap_resume.',
          });
        }
      }
      const res = await invokeDownstream('desktop', 'desktop_batch', {
        steps: resolvedSteps,
        ...(targetApp ? { targetApp } : {}),
        ...(targetWindowId !== undefined ? { targetWindowId } : {}),
      });
      if (recipe) kernel.recordRecipeOutcome(recipe, !res?.isError);
      return res;
    }

    if (name === 'browser_task' || name === 'desktop_task') {
      const domain = name === 'browser_task' ? 'browser' : 'desktop';
      const { goal, startUrl, provider, mode, targetApp, readOnly, operationId, approvalId, advanced } = args;
      const isReadOnly = domain === 'browser' ? mode === 'readonly' : Boolean(readOnly);
      let approvalVerifiedByHub = false;
      if (!isReadOnly) {
        const policy = kernel.evaluatePolicy(domain, goal);
        if (policy.action === 'require_approval') {
          const opId = operationId || `op_${Date.now()}`;
          if (approvalId) {
            const verified = kernel.verifyAndConsumeApproval({ operationId: opId, approvalId });
            if (!verified.ok) return errJson(verified.code, `Approval check failed for ${opId}.`, { operationId: opId, approvalId });
            approvalVerifiedByHub = true;
          } else {
            const ticket = kernel.issueApproval({
              operationId: opId,
              kind: 'policy_guard',
              actionSummary: `${policy.matchedRule?.description || '高危操作'}: ${goal}`,
            });
            return okJson({
              status: 'approval_required',
              operationId: opId,
              approvalId: ticket.approvalId,
              matchedRule: policy.matchedRule,
              message: 'Action intercepted by safety policy. Ask the user to confirm in chat, then call aap_resume.',
            });
          }
        }
      }
      if (operationId) {
        const reserved = kernel.reserveOperation({ operationId, domain, target: startUrl || targetApp || domain });
        if (!reserved.ok) return errJson(reserved.code, `Operation ${operationId} blocked (${reserved.code}).`, { operation: reserved.operation });
        kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown' });
      }
      const downstreamArgs = domain === 'browser'
        ? {
            goal,
            startUrl,
            ...(provider ? { provider } : {}),
            ...(mode ? { mode } : {}),
            ...(operationId ? { operation: { id: operationId, ...(advanced?.statusUrl ? { statusUrl: advanced.statusUrl } : {}) } } : {}),
            ...(approvalId && !approvalVerifiedByHub ? { approvalId } : {}),
            ...(advanced ?? {}),
          }
        : {
            goal,
            ...(targetApp ? { targetApp } : {}),
            ...(readOnly !== undefined ? { readOnly } : {}),
            ...(operationId ? { operationId } : {}),
            ...(approvalId && !approvalVerifiedByHub ? { approvalId } : {}),
            ...(advanced ?? {}),
          };
      const res = await invokeDownstream(domain, name, downstreamArgs);
      if (operationId) {
        const sc = res?.structuredContent;
        const explicitEffect = sc?.effect ?? sc?.error?.effect;
        const incompleteDesktop = domain === 'desktop' && (sc?.completed === false || (sc?.blocked && sc.blocked !== 'none'));
        const nextEffect = explicitEffect
          ?? (res?.isError || incompleteDesktop ? 'unknown' : 'applied');
        const nextState = nextEffect === 'applied' ? 'applied' : (nextEffect === 'not_dispatched' ? 'not_dispatched' : 'unknown');
        kernel.transitionOperation(operationId, {
          state: nextState,
          effect: nextEffect,
          ...(typeof sc?.traceId === 'string' ? { traceId: sc.traceId } : {}),
        });
      }
      return res;
    }

    if (name === 'aap_guide') {
      const { domain, args: guideArgs } = args;
      return await invokeDownstream(domain, domain === 'browser' ? 'browser_guide' : 'desktop_guide', guideArgs ?? {});
    }

    if (name === 'aap_resume') {
      const { op, operationId, approvalId, decision, confirmedEffect } = args;
      if (op === 'status') {
        if (!operationId) return errJson('MISSING_OPERATION_ID', 'operationId is required for status.');
        const record = kernel.getOperation(operationId);
        return record ? okJson({ ok: true, operation: record }) : errJson('OPERATION_NOT_FOUND', `Operation ${operationId} not found.`);
      }
      if (op === 'reconcile_confirm') {
        if (!operationId || !confirmedEffect) return errJson('INVALID_ARGS', 'operationId and confirmedEffect are required.');
        const updated = kernel.transitionOperation(operationId, { state: confirmedEffect, effect: confirmedEffect });
        return okJson({ ok: true, operation: updated });
      }
      if (!approvalId || !decision) return errJson('INVALID_ARGS', 'approvalId and decision are required for decide.');
      const res = kernel.decideApproval(approvalId, decision);
      return res.ok ? okJson(res) : errJson(res.code, `Failed to decide approval ${approvalId}.`, res);
    }

    if (name === 'aap_trace') {
      const { domain, traceId, limit, onlyFailed } = args;
      return await invokeDownstream(domain, domain === 'browser' ? 'browser_trace' : 'desktop_trace', {
        ...(traceId ? { traceId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(onlyFailed !== undefined ? { onlyFailed } : {}),
      });
    }

    return errJson('UNKNOWN_TOOL', `Unknown tool: ${name}`);
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.method === 'notifications/initialized' || msg.id === undefined) return null;
    try {
      if (msg.method === 'initialize') {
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
        const result = await callTool(msg.params?.name, msg.params?.arguments ?? {});
        return { jsonrpc: '2.0', id: msg.id, result };
      }
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err?.message || err) } };
    }
  }

  async function close() {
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
  const hub = createAapHub();
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    void hub.handleJsonRpc(msg).then(reply => {
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    });
  });
  const shutdown = () => { rl.close(); return hub.close(); };
  process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)); });
  process.stdin.once('end', () => { void shutdown(); });
}
