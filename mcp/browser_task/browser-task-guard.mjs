import { browserBatchSteps } from './browser-batch.mjs';
import { browserFailure, readOperationStatus, safeTraceUrl } from './browser-task-recovery.mjs';
import { extractDispatchReceipt } from './dispatch-state.mjs';
import { normalizeSnapshotId, RefActionSchema } from './stagehand/facade/contract.js';

const actionSchema = RefActionSchema.array().min(1).max(10);
const traceRef = id => typeof id === 'string' && /^\s*\[?\d+(?:-\d+)*\]?\s*$/u.test(id) ? id.trim() : undefined;

const targetError = /^(?:StagehandFacadeInputError:\s*)?(TARGET_IDENTITY_CHANGED|TARGET_UNAVAILABLE) \((\d+) actions dispatched\)/;
const postObservationError = /^(?:StagehandFacadeInputError:\s*)?POST_ACTION_OBSERVATION_FAILED \((\d+) actions dispatched\):/;
const preDispatchRejectedError = /^(?:StagehandFacadeInputError:\s*)?(?:PRE_DISPATCH_REJECTED \(0 actions dispatched\)|Provide exactly one of |INVALID_WAIT_SELECTOR:|Upload file (?:path must be absolute|does not exist):)/;
const pointApprovalError = /^(?:StagehandFacadeInputError:\s*)?POINT_APPROVAL_REQUIRED \((\d+) actions dispatched\):/;
const pointPolicyDeniedError = /^(?:StagehandFacadeInputError:\s*)?POINT_POLICY_DENIED \((\d+) actions dispatched\):/;
const originOutsideError = /Browser went outside the site registered for this session \(actual=(https?:\/\/[^,\s)]+)/i;
const authRedirectError = /^(?:StagehandFacadeInputError:\s*)?AUTH_REDIRECT_REQUIRED:/;
const snapshotChangedError = /^(?:StagehandFacadeInputError:\s*)?SNAPSHOT_CHANGED:/;

/**
 * 基础设施层失败：标签页漂移、扩展无响应。
 *
 * 这类失败与页面的业务记录无关，重拍快照、重新定位元素都不会有帮助；真实 trace 里调用方
 * 正是对它们做了最多 9 次连续重试，白白烧掉 321 次调用。因此单独归类，并在 recovery
 * 里直接告诉调用方"不要原样重试"，而不是让它自己去猜。
 *
 * 用正则而不是结构化字段：这些错误串要穿过 extension → 原生宿主 → Stagehand 包装层
 * 才能到 guard，中间任何一层重建 Error 都会丢掉自定义属性，而底层文案是稳定的。
 */
const infrastructurePatterns = [
  {
    code: 'TASK_TAB_RECREATED',
    pattern: /^-?(?:\d+\s*)?-?\s*The task tab was recreated after it was detached/i,
  },
  {
    code: 'TASK_TAB_DETACHED',
    pattern: /^-?(?:\d+\s*)?(?:\(unknown\)\s*)?-?\s*The task tab is no longer connected\./i,
  },
  {
    code: 'EXTENSION_UNRESPONSIVE',
    pattern: /^-?(?:\d+\s*)?-?\s*The Stagehand extension did not respond\.?$/i,
  },
];

function infrastructureError(text) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const item of infrastructurePatterns) if (item.pattern.test(normalized)) return item.code;
  return null;
}

const NON_MUTATING_OPS = new Set(['scroll', 'hover', 'pointer_wheel']);
const NON_MUTATING_PRESS_KEYS = new Set([
  'escape', 'esc',
  'pagedown', 'pageup',
  'arrowdown', 'arrowup', 'arrowleft', 'arrowright',
  'home', 'end', 'tab', 'shift+tab',
]);

const DOM_POINT_CHECK_OPS = new Set(['click', 'dblclick', 'right_click', 'upload', 'drag']);
const DOM_POINT_SUBMIT_KEYS = new Set(['enter', 'return', 'space', ' ']);

/**
 * 从元素 identity 提取仅属于目标控件自身的业务标签（不拼接祖先整行文案，避免同表相邻按钮误杀）。
 */
export function extractElementPointLabel(identity) {
  if (!identity || typeof identity !== 'object') return '';
  const parts = [];
  if (typeof identity.text === 'string' && identity.text.trim()) {
    parts.push(identity.text.replace(/\s+/g, ' ').trim());
  }
  if (Array.isArray(identity.attributes)) {
    for (const pair of identity.attributes) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const [attr, val] = pair;
      if (typeof val !== 'string' || !val.trim()) continue;
      if (/^(?:aria-label|title|name|value|data-testid|id)$/i.test(String(attr))) {
        parts.push(val.replace(/\s+/g, ' ').trim());
      }
    }
  }
  return [...new Set(parts)].join(' ').slice(0, 240);
}

/**
 * 判断动作是否应接受 DOM 控件级高危点位守卫评估（排除只读滚动/悬停与普通输入填充）。
 */
export function isPointGuardEligibleAction(action) {
  if (!action || typeof action !== 'object') return false;
  if (DOM_POINT_CHECK_OPS.has(action.op)) return true;
  if (action.op === 'press') {
    const key = typeof action.key === 'string' ? action.key.trim().toLowerCase() : '';
    return DOM_POINT_SUBMIT_KEYS.has(key);
  }
  return false;
}

/**
 * 创建会话级 DOM 点位授权配额跟踪器：
 * - 命中 policy_rules 时检查 grantScope.allowedActions（精确匹配 op + origin + pathname + selector/label 且未超次）
 *   或入口已核准的 approvedRuleId（限 1 次点位放行）；
 * - 未命中或配额耗尽即要求单点审批，防止一次授权扩权到页面其他按钮或多次重复触发。
 */
export function createPointActionGuard({ grantScope = null, policyRules = [] } = {}) {
  const actionUsage = new Map();
  const ruleUsage = new Map();
  const compiledRules = (Array.isArray(policyRules) ? policyRules : [])
    .filter(r => r && r.enabled !== false && r.action && r.action !== 'allow' && typeof r.matchPattern === 'string')
    .map(r => {
      try {
        return { rule: r, regex: new RegExp(r.matchPattern, 'i') };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return {
    evaluate({ op, pageUrl, selector = '', label = '' }) {
      const cleanLabel = String(label || '').replace(/\s+/g, ' ').trim();
      if (!cleanLabel || compiledRules.length === 0) return { decision: 'allow' };
      let matched = null;
      for (const entry of compiledRules) {
        if (entry.regex.test(cleanLabel)) {
          matched = entry.rule;
          break;
        }
      }
      if (!matched) return { decision: 'allow' };
      if (matched.action === 'deny') {
        return { decision: 'deny', matchedRule: matched, label: cleanLabel };
      }
      let origin = '';
      let pathname = '';
      try {
        const parsed = new URL(String(pageUrl || ''));
        origin = parsed.origin;
        pathname = parsed.pathname;
      } catch {}
      const normOp = String(op || '').trim().toLowerCase();
      const cleanSelector = String(selector || '').trim();
      const allowedActions = Array.isArray(grantScope?.allowedActions) ? grantScope.allowedActions : [];
      for (let i = 0; i < allowedActions.length; i += 1) {
        const rule = allowedActions[i];
        if (!rule) continue;
        if (rule.op !== normOp) continue;
        if (rule.origin && rule.origin !== origin) continue;
        if (rule.pathname && rule.pathname !== pathname) continue;
        const targetMatches = rule.selector
          ? (cleanSelector && rule.selector === cleanSelector)
          : (rule.label && rule.label.toLowerCase() === cleanLabel.toLowerCase());
        if (!targetMatches) continue;
        const used = actionUsage.get(i) ?? 0;
        const maxCount = Number.isInteger(rule.maxCount) && rule.maxCount >= 1 ? rule.maxCount : 1;
        if (used < maxCount) {
          actionUsage.set(i, used + 1);
          return { decision: 'allow_authorized', matchedRule: matched, grantIndex: i, remaining: maxCount - used - 1 };
        }
        return {
          decision: 'require_approval',
          reason: 'quota_exceeded',
          matchedRule: matched,
          point: { op: normOp, origin, pathname, selector: cleanSelector, label: cleanLabel },
        };
      }
      if (grantScope?.approvedRuleId && grantScope.approvedRuleId === matched.ruleId) {
        const used = ruleUsage.get(matched.ruleId) ?? 0;
        if (used < 1) {
          ruleUsage.set(matched.ruleId, used + 1);
          return { decision: 'allow_authorized', matchedRule: matched, viaApprovedRuleId: matched.ruleId, remaining: 0 };
        }
      }
      return {
        decision: 'require_approval',
        reason: 'unauthorized_point',
        matchedRule: matched,
        point: { op: normOp, origin, pathname, selector: cleanSelector, label: cleanLabel },
      };
    },
  };
}

export function isMutatingAction(action) {
  if (!action || typeof action !== 'object') return true;
  if (NON_MUTATING_OPS.has(action.op)) return false;
  if (action.op === 'press') {
    const key = typeof action.key === 'string' ? action.key.trim().toLowerCase() : '';
    if (NON_MUTATING_PRESS_KEYS.has(key)) return false;
  }
  return true;
}

export function guardBrowserTools(trace, ledger, operation, signal, laneHeaders, { readOnlyMode = false } = {}) {
  let unresolved = false;
  let pending = false;
  let dispatched = false;
  let lastError;
  let lastTargetZeroActions = false;
  let verifiedApplied = false;
  let priorDispatch = false;
  let writeFinished;
  const callTool = async (name, input, handler, taskSignal = signal) => {
    taskSignal.throwIfAborted();
    const batch = name === 'batch' ? browserBatchSteps.safeParse(input.steps) : undefined;
    if (batch) {
      const activations = batch.success
        ? batch.data
            .filter(step => step.op === 'click')
            .map(step => JSON.stringify([step.frame ?? '', step.selector ?? '', step.target ?? null]))
        : [];
      if (!batch.success || operation || readOnlyMode || new Set(activations).size !== activations.length) {
        return { isError: true, content: [{ type: 'text', text: 'PRE_DISPATCH_REJECTED (0 actions dispatched): Batch unavailable for this task or activates the same target twice.' }] };
      }
    }
    const hasActions = name === 'run' && Object.hasOwn(input, 'actions');
    const parsed = hasActions ? actionSchema.safeParse(input.actions) : undefined;
    if (parsed && !parsed.success) {
      return { isError: true, content: [{ type: 'text', text: 'INVALID_ACTION: Use one to ten supported actions with current snapshot IDs.' }] };
    }
    const download = name === 'run' && typeof input.download === 'string';
    const writes = download || (batch ? batch.data.some(step => step.op !== 'read') : Boolean(parsed?.success && parsed.data.some(isMutatingAction)));
    if (readOnlyMode && writes) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: 'READ_ONLY_MODE: Mutating page actions and file export (click/fill/type/select/drag/upload/download/submit keys) are blocked in readonly mode. Allowed read-only actions: snapshot, query, follow, history, scroll, hover, navigation keys (Escape/PageDown/PageUp/Arrow*/Home/End/Tab), screenshot, guide, or annotate. If reading this page requires clicking SPA tabs, filters, or pagination, retry with mode="auto" or mode="interactive".',
        }],
      };
    }
    const actions = download ? [{ op: 'download', id: traceRef(input.download) }]
      : batch ? batch.data.map(({ op }) => ({ op }))
      : parsed?.data.map(a => ({
          op: a.op,
          ...(a.id ? { id: traceRef(a.id) } : {}),
          ...(typeof a.x === 'number' && typeof a.y === 'number' ? { x: Math.round(a.x), y: Math.round(a.y) } : {}),
          ...(typeof a.fromX === 'number' && typeof a.toX === 'number' ? { from: [Math.round(a.fromX), Math.round(a.fromY)], to: [Math.round(a.toX), Math.round(a.toY)] } : {}),
        }));
    if (parsed && actions?.length > 1) {
      const activations = parsed.data
        .filter(({ op }) => op === 'click' || op === 'dblclick' || op === 'right_click' || op === 'drag' || op === 'pointer_click' || op === 'pointer_drag')
        .map(a => a.id
          ? `${a.op}:${normalizeSnapshotId(a.id).split('-').at(-1)}`
          : (a.op === 'pointer_click'
              ? `pointer_click:${Math.round(a.x)},${Math.round(a.y)}`
              : `pointer_drag:${Math.round(a.fromX)},${Math.round(a.fromY)}->${Math.round(a.toX)},${Math.round(a.toY)}`));
      if (operation || activations.length !== new Set(activations).size) {
        const error = browserFailure('WRITE_BATCH_REQUIRES_SINGLE_ACTION', 'dispatch',
          'A protected operation accepts one action per dispatch. Repeated activations of the same target are also blocked.',
          'agent', 'Send one action using the current snapshot. Read its result before attempting the next action.');
        lastError = error;
        await trace.record('tool_rejected', { tool: name, actions, error: error.code });
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(error) }], structuredContent: { error } };
      }
    }
    if (((name === 'run' || writes) && (pending || unresolved)) || (writes && verifiedApplied)) {
      const detail = browserFailure('RECONCILIATION_REQUIRED', 'dispatch', 'A browser action may still have changed state.',
        operation?.statusUrl ? 'agent' : 'human',
        operation?.statusUrl ? 'Call browser_task again using the same operation ID to reconcile before any new write.'
          : 'Check the business record in the site before sending another write.', 'unknown');
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(detail) }], structuredContent: { error: detail } };
    }
    // A timeout across a batch cannot prove which action reached the page.
    if (writes) {
      pending = true;
      writeFinished = Promise.withResolvers();
    }
    const started = performance.now();
    try {
      const subAction = name === 'run'
        ? {
            ...(input.history ? { history: input.history } : {}),
            ...(input.tab?.action ? { tabAction: input.tab.action } : {}),
            ...(input.dialog?.action ? { dialogAction: input.dialog.action } : {}),
            ...(input.wait ? { waitKinds: Object.keys(input.wait).filter(k => k !== 'timeoutMs') } : {}),
          }
        : name === 'devtools' && input.action
          ? { devtoolsAction: input.action, ...(input.scope ? { scope: input.scope } : {}) }
          : name === 'recording' && input.action
            ? { recordingAction: input.action }
            : name === 'screenshot'
              ? { ...(input.fullPage ? { fullPage: true } : {}), ...(input.clipSelector || input.clip ? { clipped: true } : {}), ...(input.save ? { save: true } : {}) }
              : {};
      await trace.record('tool_started', { tool: name, actions, url: safeTraceUrl(input.url), follow: traceRef(input.follow), ...subAction });
      if (writes && dispatched && operation?.statusUrl) {
        const status = await readOperationStatus(operation, taskSignal, laneHeaders);
        await trace.record('reconciliation_between_actions', status);
        if (status.state !== 'not_applied') {
          verifiedApplied = status.state === 'applied';
          unresolved = !verifiedApplied;
          if (verifiedApplied) await ledger.set('applied');
          return { isError: true, content: [{ type: 'text', text: verifiedApplied
            ? 'OPERATION_ALREADY_APPLIED: The authoritative read confirmed this operation. Do not dispatch another action.'
            : 'RECONCILIATION_REQUIRED: No authoritative proof that this business operation is safe to continue.' }] };
        }
      }
      taskSignal.throwIfAborted();
      if (writes) {
        await ledger.set('dispatching', { actions });
        await trace.record('dispatch_intent_persisted', { tool: name, actions });
      }
      taskSignal.throwIfAborted();
      const response = await handler({ priorDispatched: dispatched });
      taskSignal.throwIfAborted();
      const errText = response.content?.[0]?.text ?? '';
      const receipt = batch ? null : extractDispatchReceipt(response);
      const infrastructure = response.isError && infrastructureError(errText);
      const downloadRedirect = download && response.isError && errText.startsWith('DOWNLOAD_REDIRECT_BLOCKED:');
      const authRedirect = !infrastructure && response.isError && authRedirectError.test(errText);
      const pointApproval = !infrastructure && response.isError && pointApprovalError.exec(errText);
      const pointDenied = !infrastructure && response.isError && pointPolicyDeniedError.exec(errText);
      const originOutside = !infrastructure && !authRedirect && response.isError && originOutsideError.exec(errText);
      const preDispatchRejected = !infrastructure && response.isError && preDispatchRejectedError.test(errText);
      const target = !infrastructure && response.isError && targetError.exec(errText);
      const postObservation = !infrastructure && response.isError && postObservationError.exec(errText);
      const snapshotChanged = !infrastructure && response.isError && snapshotChangedError.test(errText);
      const receiptRejected = receipt
        ? (receipt.effect === 'not_dispatched' && receipt.dispatchUncertain !== true && Number(receipt.dispatchedCount ?? 0) === 0)
        : null;
      const textRejected = Boolean((target && Number(target[2]) === 0)
        || (pointApproval && Number(pointApproval[1]) === 0)
        || (pointDenied && Number(pointDenied[1]) === 0)
        || (originOutside && !dispatched)
        || snapshotChanged || preDispatchRejected || authRedirect
        || (batch && response.structuredContent?.effect === 'not_dispatched'));
      const rejected = receipt
        ? (receiptRejected && !postObservation)
        : (textRejected && !postObservation);
      if (writes) {
        if (rejected) await ledger.set(dispatched ? 'dispatching' : 'not_dispatched');
        else {
          dispatched = true;
          priorDispatch = true;
        }
        const uncertainPostAction = Boolean(
          postObservation
          || receipt?.dispatchUncertain === true
          || receipt?.state === 'post_dispatch_unknown',
        );
        if (response.isError && !rejected && !authRedirect && (operation || uncertainPostAction || (batch && response.structuredContent?.dispatchUncertain !== false))) {
          unresolved = true;
        }
      }
      lastTargetZeroActions = Boolean(response.isError && target && Number(target[2]) === 0);
      lastError = response.isError
        ? downloadRedirect
          ? browserFailure('DOWNLOAD_REDIRECT_BLOCKED', 'browser', errText.slice('DOWNLOAD_REDIRECT_BLOCKED:'.length).trim(),
            'agent', 'Use a different observed, direct download link if the user requested another attempt.', 'unknown')
        : pointApproval
          ? browserFailure('POINT_APPROVAL_REQUIRED', 'policy', errText.slice(errText.indexOf(':') + 1).trim(),
            'human', 'Confirm the intercepted point action via host elicitation or local CLI, then retry with the issued approvalId.', !dispatched ? 'not_dispatched' : 'unknown')
        : pointDenied
          ? browserFailure('POINT_POLICY_DENIED', 'policy', errText.slice(errText.indexOf(':') + 1).trim(),
            'human', 'This control matched a deny safety policy rule. Update the rule via "aap recipe policy-set" only if you explicitly intend to allow it.', !dispatched ? 'not_dispatched' : 'unknown')
        : originOutside
          ? {
              ...browserFailure('ORIGIN_OUTSIDE_SCOPE', 'policy', errText.trim(),
                'human', 'Approve a single-task origin allowance or add this origin to provider.origins.', !dispatched ? 'not_dispatched' : 'unknown'),
              targetOrigin: originOutside[1],
            }
        : authRedirect
          ? browserFailure('USER_ACCESS_REQUIRED', 'access', errText.slice(errText.indexOf('AUTH_REDIRECT_REQUIRED:') + 'AUTH_REDIRECT_REQUIRED:'.length).trim(),
            'human', 'Sign in to the site in the selected Chrome Profile, or add the SSO origin to provider.authOrigins in local.json.', !dispatched ? 'not_dispatched' : 'unknown')
        : infrastructure
          ? infrastructure === 'TASK_TAB_RECREATED'
            ? browserFailure('TASK_TAB_RECREATED', 'browser', 'The task tab was detached and has been rebuilt on a fresh document.',
              'agent', 'Take a new snapshot before acting: every previous snapshot ID belonged to the old document. The tab is already back on the same page — do not reopen the task.')
            : infrastructure === 'TASK_TAB_DETACHED'
            ? browserFailure('TASK_TAB_DETACHED', 'browser', 'The task tab was detached by the browser and could not be rebuilt.',
              'agent', 'Stop retrying this task. Reopen the task tab (new browser_task call) before any further action; repeated calls on the detached tab cannot succeed.')
            : browserFailure('EXTENSION_UNRESPONSIVE', 'browser', 'The browser extension stopped answering this command.',
              'agent', 'Retry this single command once; if it fails again, keep the task open and capture a lighter view (snapshot or clip screenshot) rather than repeating the same call.')
          : postObservation
            ? browserFailure('POST_ACTION_OBSERVATION_FAILED', 'browser', errText.slice(errText.indexOf(':') + 1).trim() || 'Post-action observation failed after dispatch.',
              'agent', 'Verify the page state with a fresh snapshot before repeating any write action.', 'unknown')
          : target
          ? browserFailure(target[1], 'target', target[1] === 'TARGET_IDENTITY_CHANGED'
            ? 'The snapshot reference no longer identifies the same page record.'
            : 'The checked page target cannot be operated in its current state.',
          'agent', 'Read a fresh snapshot, locate the same business record, and reconsider the next action.', rejected && !dispatched ? 'not_dispatched' : 'unknown')
          : snapshotChanged
            ? browserFailure('TARGET_UNAVAILABLE', 'target', 'The page changed before the action targets could be captured.',
              'agent', 'Read a fresh snapshot and retry with the updated element IDs.', !dispatched ? 'not_dispatched' : 'unknown')
            : browserFailure('BROWSER_TOOL_FAILED', 'browser', 'The browser tool did not return a successful result.',
              'agent', 'Inspect the trace and use another observed route if the operation has no unconfirmed effect.')
        : (
            writes
            || (name === 'run' && lastError?.effect === 'not_dispatched')
            || (!operation && lastError?.stage === 'target' && (
              name === 'snapshot'
              || name === 'run'
              || (lastError?.effect === 'not_dispatched' && (name === 'query' || name === 'screenshot' || name === 'audit'))
            ))
          ) ? undefined : lastError;
      if (!lastError) lastTargetZeroActions = false;
      const batchErrorMatch = batch && response.isError
        ? /\b(BATCH_[A-Z0-9_]+)\b/.exec(errText)
        : null;
      const batchCode = batchErrorMatch ? batchErrorMatch[1] : null;
      let batchMeta = null;
      if (batch && response.isError) {
        if (response.structuredContent && typeof response.structuredContent === 'object') {
          const sc = response.structuredContent;
          batchMeta = {
            ...(typeof sc.completedSteps === 'number' ? { completedSteps: sc.completedSteps } : {}),
            ...(typeof sc.failedStep === 'number' ? { failedStep: sc.failedStep } : {}),
          };
        } else if (errText.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(errText);
            if (parsed && typeof parsed === 'object') {
              batchMeta = {
                ...(typeof parsed.completedSteps === 'number' ? { completedSteps: parsed.completedSteps } : {}),
                ...(typeof parsed.failedStep === 'number' ? { failedStep: parsed.failedStep } : {}),
              };
            }
          } catch {}
        }
      }
      await trace.record('tool_result', {
        tool: name, durationMs: Math.round(performance.now() - started), ok: !response.isError,
        ...(response.isError && (batchCode || lastError) && { error: batchCode ?? lastError.code }),
        ...(batchMeta && Object.keys(batchMeta).length > 0 ? batchMeta : {}),
        ...(response.isError && typeof response.content?.[0]?.text === 'string' && {
          detail: response.content[0].text.replace(/\s+/g, ' ').trim().slice(0, 220),
        }),
        ...(target && { actionsDispatched: Number(target[2]) }),
      });
      return response;
    } catch (error) {
      if (writes) unresolved = true;
      await trace.record('tool_interrupted', { tool: name, durationMs: Math.round(performance.now() - started) }).catch(() => {});
      throw error;
    } finally {
      if (writes) {
        pending = false;
        writeFinished.resolve();
      }
    }
  };
  return { callTool, dispatched: () => dispatched || pending || unresolved, uncertain: () => pending || unresolved,
    settled: () => writeFinished?.promise, lastError: () => lastError,
    lastTargetRejectedZeroActions: () => lastTargetZeroActions,
    hasPriorDispatch: () => priorDispatch || dispatched || pending || unresolved };
}
