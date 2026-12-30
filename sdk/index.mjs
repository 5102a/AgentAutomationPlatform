/**
 * AAP 公共 SDK 入口（零第三方依赖，纯 node:* + 仓内共享底座）。
 *
 * 对外提供：能力发现、显式目标绑定、范围内无害动作执行、账本/轨迹读回、
 * 以及停止绑定并拒绝停止后新派发。绑定基于不可变目标身份（targetId + instanceToken），
 * 不依赖焦点、标题或位置；原目标消失时立即失效并要求重新绑定。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createAapHub, HUB_TOOLS, HUB_VERSION } from '../mcp/hub.mjs';
import { resolveAapDataDir, resolveAapLeasesDir, resolveAapStateDbPath } from '../mcp/shared/aap-paths.mjs';
import { acquireCrossProcessLease } from '../mcp/shared/cross-process-lease.mjs';
import { classifyTaskRoute } from '../mcp/shared/decision-router.mjs';
import { openStateKernel } from '../mcp/shared/state-kernel.mjs';
import { createUnifiedTrace } from '../mcp/shared/trace-engine.mjs';
import { checkCallerCompatibility, SDK_CONTRACT_VERSION } from './compat/compat.mjs';
import { createSyntheticFixtureDriver } from './synthetic-driver.mjs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const SDK_VERSION = packageJson.version || '0.1.0';
export { SDK_CONTRACT_VERSION, checkCallerCompatibility, createSyntheticFixtureDriver };

// SDK-02 3x6=18 capability matrix: honest offline status per entry point and
// capability. No real-driver parity is claimed here; partial/missing cells are
// documented gaps, and SDK_CONTRACT_VERSION stays 1.1.0.
export const ENTRY_CAPABILITY_MATRIX = Object.freeze({
  schemaVersion: 1,
  contractVersion: SDK_CONTRACT_VERSION,
  entries: Object.freeze(['sdk', 'cli', 'mcp']),
  capabilities: Object.freeze(['observe', 'batch', 'goal', 'annotate', 'cancel', 'query']),
  cells: Object.freeze([
    Object.freeze({ entry: 'sdk', capability: 'observe', status: 'covered', evidence: 'execute(read_text) + listTargets + capabilities (synthetic driver; tests/sdk.test.mjs SDK-03/SDK-04).' }),
    Object.freeze({ entry: 'sdk', capability: 'batch', status: 'partial', evidence: 'execute dispatches one action per call; multi-step batch is not exposed as an SDK API (sdk/index.mjs).' }),
    Object.freeze({ entry: 'sdk', capability: 'goal', status: 'partial', evidence: 'capabilities({ goal }) returns classifyTaskRoute advice only; no goal execution engine (synthetic fixture).' }),
    Object.freeze({ entry: 'sdk', capability: 'annotate', status: 'missing', evidence: 'No visual callout/annotation SDK method; aap_guide is MCP-only.' }),
    Object.freeze({ entry: 'sdk', capability: 'cancel', status: 'covered', evidence: 'cancel(bindingId|operationId) aborts in-flight, waits settlement and freezes binding (tests/sdk.test.mjs SDK-04).' }),
    Object.freeze({ entry: 'sdk', capability: 'query', status: 'covered', evidence: 'readResult + events + listOperations + capabilities/listTargets against shared ledger (tests/sdk.test.mjs).' }),
    Object.freeze({ entry: 'cli', capability: 'observe', status: 'missing', evidence: 'CLI exposes mcp/doctor/update/recipe/trace/version only; no target observe command (src/cli/index.ts).' }),
    Object.freeze({ entry: 'cli', capability: 'batch', status: 'missing', evidence: 'No CLI action/batch execution surface; CLI is ops-only (src/cli/index.ts).' }),
    Object.freeze({ entry: 'cli', capability: 'goal', status: 'missing', evidence: 'No CLI goal runner; goals are MCP/synthetic only.' }),
    Object.freeze({ entry: 'cli', capability: 'annotate', status: 'missing', evidence: 'No CLI annotation command.' }),
    Object.freeze({ entry: 'cli', capability: 'cancel', status: 'missing', evidence: 'No CLI cancel command; cancel exists only through SDK/MCP.' }),
    Object.freeze({ entry: 'cli', capability: 'query', status: 'partial', evidence: 'aap trace list|show|analyze|runtime reads unified traces; aap recipe list reads recipes; no operation-ledger query (src/cli/index.ts).' }),
    Object.freeze({ entry: 'mcp', capability: 'observe', status: 'partial', evidence: 'aap_discover/browser_task/desktop_inspect tools exist in HUB_TOOLS (mcp/hub.mjs); only offline synthetic downstream wired in tests.' }),
    Object.freeze({ entry: 'mcp', capability: 'batch', status: 'partial', evidence: 'browser_task/desktop_batch tools exist in mcp/hub.mjs; real browser/desktop drivers not verified offline.' }),
    Object.freeze({ entry: 'mcp', capability: 'goal', status: 'partial', evidence: 'browser_task/desktop_task L2 goal tools exist in mcp/hub.mjs; real model run not verified offline.' }),
    Object.freeze({ entry: 'mcp', capability: 'annotate', status: 'partial', evidence: 'aap_guide tool exists in mcp/hub.mjs; real overlay surface not verified offline.' }),
    Object.freeze({ entry: 'mcp', capability: 'cancel', status: 'covered', evidence: 'mcp/hub.mjs handleJsonRpc notifications/cancelled (lines 707-716) aborts in-flight and propagates cancel; SDK cancel tests cover abort path.' }),
    Object.freeze({ entry: 'mcp', capability: 'query', status: 'partial', evidence: 'aap_discover/aap_resume/aap_trace tools exist in mcp/hub.mjs; real downstream verification pending.' }),
  ]),
});

const DOMAINS = ['browser', 'desktop', 'host'];
const EXECUTE_REQUEST_KEYS = new Set(['operationId', 'action', 'waitTimeoutMs']);
const ACTION_KEYS_BY_TYPE = {
  read_text: new Set(['type', 'selector']),
  set_text: new Set(['type', 'selector', 'value']),
  click: new Set(['type', 'selector']),
};
const ACTION_DESCRIPTIONS = {
  read_text: 'Read a field value inside the bound read scope without writing.',
  set_text: 'Set a text field inside the bound write scope.',
  click: 'Perform a harmless click/counter action inside the bound write scope.',
};

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function createDeferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function structuredPayload(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
  const text = res?.content?.[0]?.text;
  if (typeof text === 'string' && text.trim().startsWith('{')) {
    try { return JSON.parse(text); } catch {}
  }
  return null;
}

function toolResult(payload, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function normalizeAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  const requestedType = String(action.type || '');
  if (!Object.hasOwn(ACTION_KEYS_BY_TYPE, requestedType)) return null;
  const allowedKeys = ACTION_KEYS_BY_TYPE[requestedType];
  if (!allowedKeys) return null;
  for (const key of Object.keys(action)) {
    if (!allowedKeys.has(key)) return null;
  }
  const type = String(action.type || '');
  if (action.selector === undefined || action.selector === null) return null;
  if (typeof action.selector !== 'string' || !action.selector.trim()) return null;
  const selector = action.selector;
  if (type === 'set_text' && typeof action.value !== 'string') return null;
  return { type, selector, ...(type === 'set_text' ? { value: action.value } : {}) };
}

function computeActionFingerprint({ domain, targetId, instanceToken, action }) {
  const canonical = JSON.stringify({
    domain: String(domain || ''),
    targetId: String(targetId || ''),
    instanceToken: String(instanceToken || ''),
    action: {
      type: action.type,
      selector: action.selector,
      ...(action.type === 'set_text' ? { value: action.value } : {}),
    },
  });
  return `fp_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32)}`;
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function shortHash(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 32);
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function expectedAfterValue(action, beforeValue) {
  if (action.type === 'set_text') return action.value;
  if (action.type === 'click') {
    const numeric = Number.isFinite(Number(beforeValue)) ? Number(beforeValue) : 0;
    return numeric + 1;
  }
  return undefined;
}

function toBrowserStep(action, instanceToken) {
  const base = { selector: action.selector, sdkAction: action, sdkInstanceToken: instanceToken };
  if (action.type === 'read_text') return { op: 'read', ...base };
  if (action.type === 'set_text') return { op: 'fill', value: action.value, ...base };
  return { op: 'click', ...base };
}

function toDesktopStep(action, instanceToken, sdkDomain = 'desktop') {
  const base = { sdkAction: action, sdkInstanceToken: instanceToken, sdkDomain };
  if (action.type === 'read_text') return { action: 'observe', ...base };
  if (action.type === 'set_text') return { action: 'type_text', text: action.value, ...base };
  return { action: 'click', ...base };
}

function actionFromStep(domain, step) {
  if (!step || typeof step !== 'object') return null;
  if (step.sdkAction && typeof step.sdkAction === 'object') return step.sdkAction;
  if (domain === 'browser') {
    const op = String(step.op || '');
    if (op === 'read') return { type: 'read_text', selector: step.selector };
    if (op === 'fill') return { type: 'set_text', selector: step.selector, value: step.value };
    if (op === 'click') return { type: 'click', selector: step.selector };
  } else {
    const op = String(step.action || '');
    if (op === 'observe') return { type: 'read_text', selector: step.selector || '#' };
    if (op === 'type_text') return { type: 'set_text', selector: step.selector || '#', value: step.text ?? '' };
    if (op === 'click') return { type: 'click', selector: step.selector || '#' };
  }
  return null;
}

function normalizeScope(raw, fallback) {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) return null;
  const values = raw.map(item => String(item)).filter(Boolean);
  return [...new Set(values)];
}

function selectorAllowed(selector, scope) {
  return Array.isArray(scope) && (scope.includes('*') || scope.includes(selector));
}

function normalizeDevice(raw, fallback) {
  if (raw && typeof raw === 'object') {
    return {
      id: String(raw.id || fallback.id),
      screen: String(raw.screen || fallback.screen),
    };
  }
  if (typeof raw === 'string' && raw.trim()) return { id: raw.trim(), screen: fallback.screen };
  return { ...fallback };
}

function samePosition(a, b) {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return false;
  return ['x', 'y', 'width', 'height'].every(key => b[key] === undefined || Number(a[key]) === Number(b[key]));
}

function computeIdentityHash({ domain, targetId, instanceToken, app, device }) {
  return createHash('sha256')
    .update(JSON.stringify({ domain, targetId, instanceToken, app, device }))
    .digest('hex');
}

function normalizeLimitation(lim) {
  if (lim && typeof lim === 'object') {
    return {
      code: String(lim.code || 'LIMITATION'),
      reason: String(lim.reason || lim.message || 'Driver declared a limitation.'),
      ...(lim.domain ? { domain: String(lim.domain) } : {}),
    };
  }
  return { code: 'LIMITATION', reason: String(lim) };
}

function publicTarget(target) {
  if (!target || typeof target !== 'object') return null;
  return {
    targetId: target.targetId,
    instanceToken: target.instanceToken,
    domain: target.domain,
    app: target.app,
    title: target.title,
    position: target.position ? { ...target.position } : null,
    ...(target.url !== undefined ? { url: target.url } : {}),
    focused: Boolean(target.focused),
    ...(target.device ? { device: { ...target.device } } : {}),
  };
}

function publicBinding(binding) {
  return {
    bindingId: binding.bindingId,
    state: binding.state,
    domain: binding.domain,
    app: binding.app,
    targetId: binding.targetId,
    instanceToken: binding.instanceToken,
    title: binding.title,
    position: binding.position ? { ...binding.position } : null,
    ...(binding.url !== undefined ? { url: binding.url } : {}),
    identityHash: binding.identityHash,
    device: { ...binding.device },
    scope: { read: [...binding.scope.read], write: [...binding.scope.write] },
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
}

export function createAapSdk({ driver = createSyntheticFixtureDriver(), dataDir, env, dbPath } = {}) {
  if (!driver || typeof driver !== 'object') throw new TypeError('createAapSdk requires a driver object.');
  for (const method of ['capabilities', 'listTargets', 'inspectTarget', 'performAction']) {
    if (typeof driver[method] !== 'function') throw new TypeError(`SDK driver must implement ${method}().`);
  }

  const resolvedEnv = env && typeof env === 'object' ? { ...process.env, ...env } : { ...process.env };
  if (dataDir) resolvedEnv.AAP_DATA_DIR = dataDir;
  const driverName = String(driver.name || 'custom');
  const driverSynthetic = Boolean(driver.synthetic);
  const defaultDevice = normalizeDevice(
    typeof driver.getDevice === 'function' ? driver.getDevice() : null,
    { id: `${driverName}-default`, screen: 'primary' },
  );

  const kernel = openStateKernel({ dbPath: dbPath || resolveAapStateDbPath(resolvedEnv) });
  const bindings = new Map();
  const operations = new Map();
  const activeOperations = new Map();
  const sdkEvents = [];
  let eventSeq = 0;
  const executorId = `sdk_${randomUUID()}`;
  const lockBaseDir = dbPath && dbPath !== ':memory:' ? dirname(dbPath) : resolveAapDataDir(resolvedEnv);
  const writeLocksDir = join(lockBaseDir, 'sdk', 'write-locks');

  // Durable, strictly monotonic sequence stored in the shared state-kernel
  // kv_meta table (no new table/column). All reads/writes go through
  // kernel.nextMonotonicSeq, which is atomic inside one IMMEDIATE transaction
  // on the kernel's single connection and fails closed (MONOTONIC_SEQ_CORRUPT)
  // when the stored value is not a positive safe integer.
  const SEQUENCE_META_KEY = 'sdk_monotonic_seq';

  function allocatePersistentSeq(metaKey) {
    try {
      return { ok: true, seq: kernel.nextMonotonicSeq(metaKey) };
    } catch (err) {
      if (err?.code === 'MONOTONIC_SEQ_CORRUPT') {
        recordEvent('state_kernel_seq_corrupt', { key: metaKey, reason: err.reason || 'invalid_value' });
        return {
          ok: false,
          error: {
            code: 'RECONCILIATION_REQUIRED',
            corruptLock: true,
            reason: 'MONOTONIC_SEQ_CORRUPT',
            message: `State kernel monotonic sequence "${metaKey}" is corrupt (${err.reason || 'invalid_value'}); refusing to allocate a new sequence or dispatch writes.`,
          },
        };
      }
      throw err;
    }
  }

  function nextBindingSeq() {
    return allocatePersistentSeq(SEQUENCE_META_KEY);
  }

  function nextReauthorizationSeq() {
    return allocatePersistentSeq(SEQUENCE_META_KEY);
  }

  function recordEvent(type, data = {}) {
    const event = { seq: ++eventSeq, type, at: new Date().toISOString(), ...data };
    sdkEvents.push(event);
    return event;
  }

  function buildApprovalScope(binding) {
    return {
      bindingId: binding.bindingId,
      identityHash: binding.identityHash,
      domain: binding.domain,
      app: binding.app,
      targetId: binding.targetId,
      instanceToken: binding.instanceToken,
      writeScope: [...binding.scope.write],
      readScope: [...binding.scope.read],
    };
  }

  const LOCK_STATUSES = new Set(['unresolved', 'reconciled_applied', 'needs_reauthorization', 'reauthorized']);
  const INTENT_KEY_PATTERN = /^[a-f0-9]{32}$/;
  const FINGERPRINT_PATTERN = /^fp_[a-f0-9]{32}$/;
  const IDENTITY_HASH_PATTERN = /^[a-f0-9]{64}$/;
  const REAUTH_DECISION_BY_STATUS = Object.freeze({
    needs_reauthorization: 'not_dispatched',
    reconciled_applied: 'applied',
  });

  function lockFilePath(intentKey) {
    if (typeof intentKey !== 'string' || !INTENT_KEY_PATTERN.test(intentKey)) {
      throw Object.assign(new Error(`Invalid write-lock intent key: ${String(intentKey)}`), { code: 'INVALID_INTENT_KEY' });
    }
    return join(writeLocksDir, `${intentKey}.json`);
  }
  const REQUIRED_LOCK_FIELDS = [
    'intentKey', 'status', 'operationId', 'bindingId', 'identityHash', 'targetId', 'instanceToken',
    'domain', 'action', 'actionFingerprint', 'approvalScope', 'selector', 'executorId',
  ];

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function isPositiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function isNonEmptyStringArray(value) {
    return Array.isArray(value) && value.every(item => isNonEmptyString(item) && item.trim().length > 0);
  }

  function validateApprovalScope(scope, lock) {
    if (!isPlainObject(scope)) return false;
    if (!isNonEmptyString(scope.bindingId)) return false;
    if (scope.bindingId !== lock.bindingId) return false;
    if (typeof scope.identityHash !== 'string' || !IDENTITY_HASH_PATTERN.test(scope.identityHash)) return false;
    if (scope.identityHash !== lock.identityHash) return false;
    if (scope.domain !== lock.domain) return false;
    if (typeof scope.targetId !== 'string' || scope.targetId !== lock.targetId) return false;
    if (typeof scope.instanceToken !== 'string' || scope.instanceToken !== lock.instanceToken) return false;
    if (!isNonEmptyStringArray(scope.writeScope) || !isNonEmptyStringArray(scope.readScope)) return false;
    // Wildcard write scope ('*') authorizes every selector in the bound target.
    if (!scope.writeScope.includes('*') && !scope.writeScope.includes(lock.selector)) return false;
    return true;
  }

  // Any reauthorized* field present on a lock must be part of a complete,
  // internally consistent evidence set; partial or malformed sets are corrupt.
  function hasAnyReauthField(doc) {
    return doc.reauthorizedBy !== undefined
      || doc.reauthorizedFrom !== undefined
      || doc.reauthorizedBindingId !== undefined
      || doc.reauthorizedOperationId !== undefined;
  }

  function validateReauthorizationEvidence(doc) {
    const present = hasAnyReauthField(doc);
    if (doc.status === 'needs_reauthorization') {
      if (doc.resolution?.decision !== 'not_dispatched') return 'missing_not_dispatched_resolution';
      if (!isPositiveInteger(doc.reauthorizationSeq)) return 'invalid_reauthorizationSeq';
    } else if (doc.status === 'reconciled_applied') {
      if (doc.resolution?.decision !== 'applied') return 'missing_applied_resolution';
    }
    if (doc.status === 'reauthorized' && !present) return 'missing_reauthorizedFrom';
    if (!present) return null;
    if (!isNonEmptyString(doc.reauthorizedFrom)) return 'missing_reauthorizedFrom';
    if (!isNonEmptyString(doc.reauthorizedBindingId)) return 'invalid_reauthorizedBindingId';
    if (!isNonEmptyString(doc.reauthorizedOperationId)) return 'invalid_reauthorizedOperationId';
    if (doc.reauthorizedBindingId === doc.reauthorizedFrom) return 'reauthorized_same_binding';
    if (!isPlainObject(doc.reauthorizedBy)) {
      return doc.status === 'reauthorized' ? 'missing_reauthorizedBy' : 'invalid_reauthorizedBy';
    }
    const by = doc.reauthorizedBy;
    if (!isNonEmptyString(by.bindingId) || !isNonEmptyString(by.operationId)) return 'invalid_reauthorizedBy';
    if (by.bindingId !== doc.reauthorizedBindingId) return 'reauthorized_binding_mismatch';
    if (by.operationId !== doc.reauthorizedOperationId) return 'reauthorized_operation_mismatch';
    if (!isPositiveInteger(by.bindingSeq)) return 'invalid_reauthorized_bindingSeq';
    if (!isPositiveInteger(by.at)) return 'invalid_reauthorized_at';
    if (!isNonEmptyString(by.executorId)) return 'invalid_reauthorized_executorId';
    if (doc.status === 'reauthorized') {
      if (!isNonEmptyString(doc.reauthorizedFrom)) return 'missing_reauthorizedFrom';
      if (doc.reauthorizedFrom !== doc.bindingId) return 'reauthorized_from_binding_mismatch';
      if (!isPositiveInteger(doc.reauthorizationSeq)) return 'invalid_reauthorizationSeq';
      if (by.bindingSeq <= doc.reauthorizationSeq) return 'reauthorized_bindingSeq_stale';
    }
    return null;
  }

  function validateWriteLockDocument(doc, expectedIntentKey) {
    if (!isPlainObject(doc)) return { valid: false, reason: 'not_object' };
    for (const field of REQUIRED_LOCK_FIELDS) {
      if (doc[field] === undefined || doc[field] === null) return { valid: false, reason: `missing_${field}` };
    }
    if (typeof doc.intentKey !== 'string' || !INTENT_KEY_PATTERN.test(doc.intentKey)) return { valid: false, reason: 'invalid_intentKey' };
    if (expectedIntentKey && doc.intentKey !== expectedIntentKey) return { valid: false, reason: 'intentKey_mismatch' };
    if (typeof doc.status !== 'string' || !LOCK_STATUSES.has(doc.status)) return { valid: false, reason: 'invalid_status' };
    if (!isNonEmptyString(doc.operationId)) return { valid: false, reason: 'invalid_operationId' };
    if (!isNonEmptyString(doc.bindingId)) return { valid: false, reason: 'invalid_bindingId' };
    if (typeof doc.identityHash !== 'string' || !IDENTITY_HASH_PATTERN.test(doc.identityHash)) return { valid: false, reason: 'invalid_identityHash' };
    if (!isNonEmptyString(doc.targetId)) return { valid: false, reason: 'invalid_targetId' };
    if (!isNonEmptyString(doc.instanceToken)) return { valid: false, reason: 'invalid_instanceToken' };
    if (!DOMAINS.includes(doc.domain)) return { valid: false, reason: 'invalid_domain' };
    if (!isPositiveInteger(doc.createdAt)) return { valid: false, reason: 'invalid_createdAt' };
    if (!isPositiveInteger(doc.updatedAt)) return { valid: false, reason: 'invalid_updatedAt' };
    if (doc.updatedAt < doc.createdAt) return { valid: false, reason: 'updatedAt_before_createdAt' };
    if (!isNonEmptyString(doc.selector) || !doc.selector.trim()) return { valid: false, reason: 'invalid_selector' };
    if (!isPlainObject(doc.action)) return { valid: false, reason: 'invalid_action' };
    if (typeof doc.action.type !== 'string' || !Object.hasOwn(ACTION_KEYS_BY_TYPE, doc.action.type)) {
      return { valid: false, reason: 'invalid_action' };
    }
    // A write-intent lock may only describe a write action (never read_text).
    if (doc.action.type === 'read_text') return { valid: false, reason: 'read_action_in_write_lock' };
    const allowedActionKeys = ACTION_KEYS_BY_TYPE[doc.action.type];
    const requiredActionKeys = new Set([...allowedActionKeys].filter(key => key !== 'type'));
    for (const key of Object.keys(doc.action)) {
      if (!allowedActionKeys.has(key)) return { valid: false, reason: 'unexpected_action_key' };
    }
    for (const key of requiredActionKeys) {
      if (!Object.hasOwn(doc.action, key)) return { valid: false, reason: 'missing_action_key' };
    }
    if (doc.action.type === 'set_text' && typeof doc.action.value !== 'string') return { valid: false, reason: 'invalid_action' };
    if (typeof doc.action.selector !== 'string' || doc.action.selector !== doc.selector) {
      return { valid: false, reason: doc.action.selector === doc.selector ? 'invalid_action' : 'selector_mismatch' };
    }
    if (typeof doc.actionFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(doc.actionFingerprint)) return { valid: false, reason: 'invalid_actionFingerprint' };
    if (!isNonEmptyString(doc.executorId)) return { valid: false, reason: 'invalid_executorId' };
    if (!validateApprovalScope(doc.approvalScope, doc)) return { valid: false, reason: 'invalid_approvalScope' };
    if (doc.approvalScope.domain !== doc.domain) return { valid: false, reason: 'approvalScope_domain_mismatch' };
    if (doc.approvalScope.writeScope.includes('*') && !isNonEmptyString(doc.selector)) {
      return { valid: false, reason: 'wildcard_empty_selector' };
    }
    const evidenceError = validateReauthorizationEvidence(doc);
    if (evidenceError) return { valid: false, reason: evidenceError };
    return { valid: true, reason: null };
  }

  /**
   * Strict fail-closed write lock reader.
   * Returns { state: 'absent' } only on ENOENT; every other filesystem error,
   * JSON syntax error, schema violation or tampered intentKey yields
   * { state: 'invalid' } so callers block dispatch instead of silently allowing
   * a duplicate write.
   */
  function readWriteLockResult(intentKey) {
    if (typeof intentKey !== 'string' || !INTENT_KEY_PATTERN.test(intentKey)) {
      return { state: 'invalid', lock: null, reason: 'invalid_intentKey' };
    }
    let raw;
    try {
      raw = readFileSync(lockFilePath(intentKey), 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return { state: 'absent', lock: null, reason: null };
      return { state: 'invalid', lock: null, reason: `read_error:${err?.code || 'UNKNOWN'}` };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { state: 'invalid', lock: null, reason: 'json_syntax_error' };
    }
    const check = validateWriteLockDocument(parsed, intentKey);
    // Never leak a non-plain corrupt document (e.g. a JSON array) into writeLock.
    if (!check.valid) return { state: 'invalid', lock: isPlainObject(parsed) ? parsed : null, reason: check.reason };
    return { state: 'present', lock: parsed, reason: null };
  }

  function readWriteLock(intentKey) {
    const res = readWriteLockResult(intentKey);
    return res.state === 'present' ? res.lock : null;
  }

  function saveWriteLock(lock) {
    mkdirSync(writeLocksDir, { recursive: true });
    writeJsonAtomic(lockFilePath(lock.intentKey), lock);
  }

  function listWriteLockEntries() {
    let names = [];
    try { names = readdirSync(writeLocksDir).filter(name => name.endsWith('.json')); } catch (err) {
      if (err?.code === 'ENOENT') return { locks: [], invalid: [] };
      return { locks: [], invalid: [{ intentKey: null, reason: `read_error:${err?.code || 'UNKNOWN'}` }] };
    }
    const locks = [];
    const invalid = [];
    for (const name of names) {
      const fileIntentKey = name.slice(0, -'.json'.length);
      let raw;
      try {
        raw = readFileSync(join(writeLocksDir, name), 'utf8');
      } catch (err) {
        invalid.push({ intentKey: fileIntentKey, reason: `read_error:${err?.code || 'UNKNOWN'}` });
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        invalid.push({ intentKey: fileIntentKey, reason: 'json_syntax_error' });
        continue;
      }
      const check = validateWriteLockDocument(parsed, fileIntentKey);
      if (!check.valid) {
        invalid.push({ intentKey: fileIntentKey, reason: check.reason, documentIntentKey: isPlainObject(parsed) && typeof parsed.intentKey === 'string' ? parsed.intentKey : null });
        continue;
      }
      locks.push(parsed);
    }
    return { locks, invalid };
  }

  function listWriteLocks() {
    return listWriteLockEntries().locks;
  }

  function lockOwnedByOperation(lock, operationId) {
    if (!isPlainObject(lock) || lock.operationId !== operationId) return false;
    return true;
  }

  /**
   * Remove a write lock only after re-verifying on disk that it is still a
   * valid document owned by this exact operation. A corrupt or reassigned
   * lock is preserved as evidence and reported back to the caller.
   */
  function removeWriteLock(intentKey, operationId = null) {
    const res = readWriteLockResult(intentKey);
    if (res.state === 'absent') {
      // A lock that must exist for this operation vanished mid-write; distinguish
      // it from a healthy "nothing to remove" so callers never confuse it with
      // owned_by_other_operation.
      return operationId
        ? { removed: false, ok: false, corruptLock: true, reason: 'lock_missing_during_write' }
        : { removed: false, ok: true, reason: 'absent' };
    }
    if (res.state === 'invalid') {
      return { removed: false, ok: false, corruptLock: true, reason: res.reason || 'invalid' };
    }
    if (operationId && !lockOwnedByOperation(res.lock, operationId)) {
      return { removed: false, ok: false, corruptLock: true, reason: `owned_by_other_operation:${res.lock.operationId}` };
    }
    try {
      unlinkSync(lockFilePath(intentKey));
      return { removed: true, ok: true, reason: null };
    } catch (err) {
      if (err?.code === 'ENOENT') return { removed: false, ok: true, reason: 'absent' };
      return { removed: false, ok: false, corruptLock: true, reason: `unlink_error:${err?.code || 'UNKNOWN'}` };
    }
  }

  function resolveWriteLock(intentKey, operationId, status, extra = {}) {
    const res = readWriteLockResult(intentKey);
    if (res.state !== 'present') return null;
    const owned = res.lock.operationId === operationId
      || (res.lock.status === 'reauthorized' && res.lock.reauthorizedOperationId === operationId);
    if (!owned) return null;
    const updated = {
      ...res.lock,
      operationId: res.lock.operationId === operationId ? res.lock.operationId : operationId,
      status,
      ...extra,
      updatedAt: Date.now(),
    };
    saveWriteLock(updated);
    return updated;
  }

  /**
   * Arm the write-intent lock fail-closed. Any pre-existing lock that is not
   * owned by this exact operation and in an armed/reconcilable state aborts the
   * dispatch before any target write.
   */
  function armWriteLock({ binding, action, actionFingerprint, intentKey, approvalScope, operationId, beforeKnown, beforeValue, reauthorizedFrom = null, reauthorizedOperationId = null, recoveredMeta = null }) {
    const existingRes = readWriteLockResult(intentKey);
    if (existingRes.state === 'invalid') {
      return {
        blocked: true,
        kind: LOCK_BOUNDARY_KINDS.corrupt,
        reason: existingRes.reason,
        lock: existingRes.lock,
      };
    }
    const existing = existingRes.lock;
    const sameReauthorization = Boolean(existing)
      && existing.status === 'reauthorized'
      && existing.reauthorizedBy?.bindingId === binding.bindingId
      && existing.reauthorizedBy?.operationId === operationId
      && existing.reauthorizedBindingId === binding.bindingId
      && existing.reauthorizedOperationId === operationId
      && isNonEmptyString(existing.reauthorizedFrom)
      && existing.reauthorizedFrom !== binding.bindingId;
    if (existing && !sameReauthorization) {
      // A lock not freshly authorized by this exact bound operation is never
      // overwritten: fail closed for unresolved, reconciled_applied, other-op,
      // other-binding or tampered states alike.
      const identityMismatch = existing.identityHash !== binding.identityHash;
      const reason = existing.operationId !== operationId
        ? `owned_by_other_operation:${existing.operationId}`
        : existing.bindingId !== binding.bindingId
          ? 'binding_mismatch'
          : identityMismatch
            ? 'identity_mismatch'
            : `existing_lock_${existing.status}`;
      // P3-N5: an identityHash mismatch is always corrupt (never a healthy
      // reconciled_applied boundary) and must take precedence over status.
      // Otherwise a healthy reconciled_applied / reauthorized-by-other /
      // needs_reauthorization lock is a legitimate state boundary.
      const kind = identityMismatch
        ? LOCK_BOUNDARY_KINDS.corrupt
        : existing.status === 'reconciled_applied'
          ? LOCK_BOUNDARY_KINDS.alreadyApplied
          : existing.status === 'reauthorized'
            ? LOCK_BOUNDARY_KINDS.reauthorizedByOther
            : existing.status === 'needs_reauthorization'
              ? LOCK_BOUNDARY_KINDS.needsReauth
              : existing.status === 'unresolved'
                ? LOCK_BOUNDARY_KINDS.unresolved
                : LOCK_BOUNDARY_KINDS.corrupt;
      return { blocked: true, kind, reason, lock: existing };
    }
    if (existing && existing.identityHash !== binding.identityHash) {
      return { blocked: true, kind: LOCK_BOUNDARY_KINDS.corrupt, reason: 'identity_mismatch', lock: existing };
    }
    const now = Date.now();
    const lock = {
      intentKey,
      status: 'unresolved',
      operationId,
      bindingId: binding.bindingId,
      identityHash: binding.identityHash,
      targetId: binding.targetId,
      instanceToken: binding.instanceToken,
      domain: binding.domain,
      action: { ...action },
      actionFingerprint,
      approvalScope,
      selector: action.selector,
      beforeKnown: Boolean(beforeKnown),
      beforeValue: beforeKnown ? beforeValue : null,
      expectedAfter: beforeKnown ? expectedAfterValue(action, beforeValue) : null,
      executorId,
      ...(reauthorizedFrom
        ? {
          reauthorizedFrom,
          reauthorizedBindingId: binding.bindingId,
          reauthorizedOperationId,
          ...(existing?.reauthorizedBy ? { reauthorizedBy: existing.reauthorizedBy } : {}),
        }
        : {}),
      ...(existing
        ? { originalOperationId: existing.originalOperationId || existing.operationId }
        : {}),
      ...(recoveredMeta ? { resolution: existing?.resolution ?? null, priorStatus: existing?.status ?? null } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    saveWriteLock(lock);
    return { blocked: false, lock };
  }

  const LOCK_BOUNDARY_KINDS = Object.freeze({
    needsReauth: 'needs_reauthorization',
    alreadyApplied: 'reconciled_applied',
    unresolved: 'unresolved',
    corrupt: 'invalid',
    reauthorizedByOther: 'reauthorized_other',
  });

  /**
   * Evaluate an existing lock document against the current binding/operation.
   * Pure with respect to disk: never mutates lock state. Reauthorization
   * consumption is performed inside the lease after reservation.
   */
  function evaluateWriteLock({ binding, intentKey, operationId, expectedFingerprint, expectedIdentityHash }) {
    const res = readWriteLockResult(intentKey);
    if (res.state === 'absent') return { blocked: false, lock: null, kind: null, reason: null };
    if (res.state === 'invalid') {
      return {
        blocked: true,
        lock: res.lock,
        kind: LOCK_BOUNDARY_KINDS.corrupt,
        reason: res.reason,
      };
    }
    const lock = res.lock;
    if (expectedFingerprint && lock.actionFingerprint !== expectedFingerprint) {
      return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.corrupt, reason: 'actionFingerprint_mismatch' };
    }
    if (expectedIdentityHash && lock.identityHash !== expectedIdentityHash) {
      return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.corrupt, reason: 'identityHash_mismatch' };
    }
    if (lock.status === 'unresolved') {
      return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.unresolved, reason: 'unresolved' };
    }
    if (lock.status === 'reconciled_applied') {
      return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.alreadyApplied, reason: 'reconciled_applied' };
    }
    if (lock.status === 'reauthorized') {
      const sameBinding = binding.bindingId === lock.reauthorizedBy?.bindingId && binding.state === 'bound';
      const sameOperation = operationId && lock.reauthorizedBy?.operationId === operationId;
      if (sameBinding && sameOperation) return { blocked: false, lock, kind: null, reason: null };
      return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.reauthorizedByOther, reason: 'reauthorized_by_other' };
    }
    if (lock.status === 'needs_reauthorization') {
      const freshBinding = binding.bindingId !== lock.bindingId
        && binding.state === 'bound'
        && bindingAllowsReauthorization(binding, lock);
      if (!freshBinding) {
        return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.needsReauth, reason: 'old_binding' };
      }
      return { blocked: false, lock, kind: 'needs_reauthorization_eligible', reason: null };
    }
    return { blocked: true, lock, kind: LOCK_BOUNDARY_KINDS.corrupt, reason: 'unknown_status' };
  }

  function bindingAllowsReauthorization(binding, lock) {
    return Number.isSafeInteger(binding.bindingSeq)
      && Number.isSafeInteger(lock.reauthorizationSeq)
      && binding.bindingSeq > lock.reauthorizationSeq;
  }

  function consumeReauthorization({ binding, intentKey, operationId, expectedFingerprint }) {
    // Caller must hold the cross-process sdk-target lease and a reserved operation.
    const res = readWriteLockResult(intentKey);
    if (res.state === 'absent') return { ok: true, lock: null, reauthorizedFrom: null };
    if (res.state === 'invalid') return { ok: false, reason: res.reason, lock: res.lock };
    const lock = res.lock;
    if (expectedFingerprint && lock.actionFingerprint !== expectedFingerprint) {
      return { ok: false, reason: 'actionFingerprint_mismatch', lock };
    }
    if (lock.status === 'unresolved') {
      if (lock.operationId !== operationId) return { ok: false, reason: `blocked:${lock.status}`, lock };
      return { ok: true, lock, reauthorizedFrom: null };
    }
    if (lock.status === 'reconciled_applied') {
      // Already applied: never re-dispatch under a different operationId.
      return { ok: false, reason: 'reconciled_applied', lock };
    }
    if (lock.status === 'reauthorized') {
      const sameBinding = binding.bindingId === lock.reauthorizedBy?.bindingId
        && binding.bindingId === lock.reauthorizedBindingId;
      const sameOperation = lock.reauthorizedBy?.operationId === operationId
        && lock.reauthorizedOperationId === operationId;
      if (sameBinding && sameOperation && binding.state === 'bound') {
        return { ok: true, lock, reauthorizedFrom: lock.reauthorizedFrom, reused: true };
      }
      return { ok: false, reason: 'reauthorized_by_other', lock };
    }
    if (lock.status === 'needs_reauthorization') {
      if (binding.bindingId === lock.bindingId || binding.state !== 'bound' || !bindingAllowsReauthorization(binding, lock)) {
        return { ok: false, reason: 'needs_reauthorization', lock };
      }
      const now = Date.now();
      const updated = {
        ...lock,
        status: 'reauthorized',
        reauthorizedFrom: lock.bindingId,
        originalOperationId: lock.originalOperationId || lock.operationId,
        reconciledFromOperationId: lock.operationId,
        reauthorizedBindingId: binding.bindingId,
        reauthorizedOperationId: operationId,
        reauthorizedBy: {
          bindingId: binding.bindingId,
          operationId,
          executorId,
          bindingSeq: binding.bindingSeq,
          at: now,
        },
        updatedAt: now,
      };
      saveWriteLock(updated);
      return { ok: true, lock: updated, reauthorizedFrom: lock.bindingId, reused: false };
    }
    return { ok: false, reason: 'unknown_status', lock };
  }

  function reconcileLocksAfterRead(binding, selector, observedValue) {
    const reconciled = [];
    for (const lock of listWriteLocks()) {
      if (lock.identityHash !== binding.identityHash) continue;
      if (lock.selector !== selector) continue;
      if (lock.status !== 'unresolved' && lock.status !== 'needs_reauthorization') continue;
      const now = Date.now();
      if (lock.expectedAfter !== null && lock.expectedAfter !== undefined && sameValue(observedValue, lock.expectedAfter)) {
        const updated = {
          ...lock,
          originalOperationId: lock.originalOperationId || lock.operationId,
          status: 'reconciled_applied',
          resolution: { decision: 'applied', observedValue, operationId: lock.operationId, by: executorId, at: now },
          updatedAt: now,
        };
        saveWriteLock(updated);
        reconciled.push({ intentKey: lock.intentKey, operationId: lock.operationId, status: updated.status, decision: 'applied' });
      } else if (lock.beforeKnown && sameValue(observedValue, lock.beforeValue)) {
        const seqAlloc = nextReauthorizationSeq();
        if (!seqAlloc.ok) {
          // Fail closed: leave the lock unresolved rather than recording an
          // unverifiable reauthorization sequence.
          reconciled.push({ intentKey: lock.intentKey, operationId: lock.operationId, status: lock.status, decision: 'unverified', reason: 'MONOTONIC_SEQ_CORRUPT' });
          continue;
        }
        const updated = {
          ...lock,
          status: 'needs_reauthorization',
          reauthorizationSeq: seqAlloc.seq,
          resolution: { decision: 'not_dispatched', observedValue, operationId: lock.operationId, by: executorId, at: now },
          updatedAt: now,
        };
        saveWriteLock(updated);
        reconciled.push({ intentKey: lock.intentKey, operationId: lock.operationId, status: updated.status, decision: 'not_dispatched' });
      } else {
        const updated = {
          ...lock,
          lastObservation: { selector, observedValue, at: now },
          updatedAt: now,
        };
        saveWriteLock(updated);
        reconciled.push({ intentKey: lock.intentKey, operationId: lock.operationId, status: updated.status, decision: 'unverified' });
      }
    }
    return reconciled;
  }

  async function callDownstream(kind, toolName, args = {}, ctx = {}) {
    if (toolName === 'browser_tabs') {
      const targets = await Promise.resolve(driver.listTargets({ domain: 'browser', app: args?.app }));
      return toolResult({ ok: true, tabs: (targets || []).map(publicTarget).filter(Boolean) });
    }
    if (toolName === 'desktop_windows') {
      const targets = await Promise.resolve(driver.listTargets({ domain: 'desktop', app: args?.app }));
      return toolResult({ ok: true, windows: (targets || []).map(publicTarget).filter(Boolean) });
    }
    if (toolName === 'browser_batch' || toolName === 'desktop_batch') {
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      const step = steps[0];
      const domain = toolName === 'browser_batch'
        ? 'browser'
        : (step?.sdkDomain === 'host' ? 'host' : 'desktop');
      const targetId = domain === 'browser' ? args?.attachTab : args?.targetWindowId;
      const action = actionFromStep(domain, step);
      const operationId = typeof args?.operationId === 'string' ? args.operationId : '';
      if (!step || !action) {
        const payload = {
          ok: false,
          error: { code: 'INVALID_BATCH', message: 'SDK expects exactly one supported action per execute call.' },
          effect: 'not_dispatched',
          operationId,
          targetId: targetId ?? null,
        };
        return toolResult(payload, true);
      }
      const outcome = await Promise.resolve(driver.performAction({
        domain,
        targetId: typeof targetId === 'string' || typeof targetId === 'number' ? targetId : '',
        action,
        operationId,
        signal: ctx?.signal,
        expectedInstanceToken: step.sdkInstanceToken,
      }));
      if (outcome?.ok) {
        const effect = outcome.effect || (action.type === 'read_text' ? 'not_dispatched' : 'applied');
        return toolResult({
          ok: true,
          completedSteps: 1,
          receipts: [{ ok: true, action: action.type, selector: action.selector, result: outcome.result, targetId: targetId ?? null }],
          result: outcome.result ?? null,
          effect,
          operationId,
          targetId: targetId ?? null,
        });
      }
      const error = outcome?.error && typeof outcome.error === 'object'
        ? outcome.error
        : { code: 'ACTION_FAILED', message: 'Synthetic action failed.' };
      const requiresRebind = Boolean(outcome?.requiresRebind || error.requiresRebind);
      // P3-N4: an EFFECT_UNKNOWN failure without an explicit effect report
      // must match the thrown catch path and never downgrade to not_dispatched.
      const failedEffect = outcome?.effect || (error.code === 'EFFECT_UNKNOWN' ? 'unknown' : 'not_dispatched');
      return toolResult({
        ok: false,
        error: { ...error, ...(requiresRebind ? { requiresRebind: true } : {}) },
        effect: failedEffect,
        ...(requiresRebind ? { requiresRebind: true } : {}),
        operationId,
        targetId: targetId ?? null,
      }, true);
    }
    return toolResult({
      ok: false,
      error: { code: 'UNSUPPORTED_TOOL', message: `SDK downstream adapter does not implement ${kind}:${toolName}.` },
      effect: 'not_dispatched',
    }, true);
  }

  const hub = createAapHub({
    kernel,
    callDownstream,
    env: resolvedEnv,
    probeGateway: async () => ({ available: false, gatewayUrl: '' }),
  });

  async function inspectLiveTarget(binding) {
    const info = await Promise.resolve(driver.inspectTarget({ targetId: binding.targetId }));
    if (!info || info.targetId !== binding.targetId) return null;
    if (info.instanceToken && binding.instanceToken && info.instanceToken !== binding.instanceToken) return null;
    if (info.domain && info.domain !== binding.domain) return null;
    return info;
  }

  async function markTargetLost(binding, reason, operationId, trace) {
    if (binding.state !== 'bound') return;
    binding.state = 'rebind_required';
    binding.updatedAt = Date.now();
    recordEvent('target_lost', {
      bindingId: binding.bindingId,
      targetId: binding.targetId,
      operationId: operationId || null,
      reason,
    });
    if (trace) await trace.record('target_lost', { targetId: binding.targetId, operationId: operationId || null, reason }).catch(() => {});
  }

  async function resolveTargetForBinding(spec) {
    const domain = spec.domain;
    if (!DOMAINS.includes(domain)) {
      return { ok: false, error: { code: 'INVALID_DOMAIN', message: `Unsupported domain: ${domain}` } };
    }
    if (spec.targetId !== undefined && spec.targetId !== null && spec.targetId !== '') {
      const info = await Promise.resolve(driver.inspectTarget({ targetId: spec.targetId }));
      if (!info || info.targetId !== spec.targetId) {
        return { ok: false, error: { code: 'TARGET_NOT_FOUND', message: `Target ${spec.targetId} is not available.` } };
      }
      if (info.domain && info.domain !== domain) {
        return { ok: false, error: { code: 'TARGET_DOMAIN_MISMATCH', message: `Target ${spec.targetId} belongs to ${info.domain}, not ${domain}.` } };
      }
      if (spec.app && info.app && spec.app !== info.app) {
        return { ok: false, error: { code: 'TARGET_APP_MISMATCH', message: `Target ${spec.targetId} belongs to ${info.app}, not ${spec.app}.` } };
      }
      return { ok: true, target: info };
    }
    const targets = await Promise.resolve(driver.listTargets({ domain, app: spec.app }));
    const selector = spec.selector && typeof spec.selector === 'object' ? spec.selector : {};
    const matches = (targets || []).filter(target => {
      if (spec.app && target.app !== spec.app) return false;
      if (selector.title !== undefined && target.title !== selector.title) return false;
      if (selector.app !== undefined && target.app !== selector.app) return false;
      if (selector.url !== undefined && target.url !== selector.url) return false;
      if (selector.position !== undefined && !samePosition(target.position, selector.position)) return false;
      return true;
    });
    if (matches.length === 0) {
      return { ok: false, error: { code: 'TARGET_NOT_FOUND', message: 'No target matched the binding selector.', selector } };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: {
          code: 'TARGET_AMBIGUOUS',
          message: 'Multiple targets matched; pass an explicit targetId instead of relying on focus or display name.',
          candidates: matches.map(target => ({
            targetId: target.targetId,
            instanceToken: target.instanceToken,
            app: target.app,
            title: target.title,
            position: target.position ? { ...target.position } : null,
            focused: Boolean(target.focused),
          })),
        },
      };
    }
    return { ok: true, target: matches[0] };
  }

  async function listTargets({ domain, app } = {}) {
    if (domain && !DOMAINS.includes(domain)) {
      return { ok: false, error: { code: 'INVALID_DOMAIN', message: `Unsupported domain: ${domain}` } };
    }
    const targets = await Promise.resolve(driver.listTargets({ ...(domain ? { domain } : {}), ...(app ? { app } : {}) }));
    return { ok: true, targets: (targets || []).map(publicTarget).filter(Boolean) };
  }

  async function capabilities({ domain = 'browser', goal = '' } = {}) {
    const driverCaps = (await Promise.resolve(driver.capabilities())) || {};
    const discoverRes = await hub.callTool('aap_discover', {}).catch(() => null);
    const discover = structuredPayload(discoverRes) || {};
    const domains = {};
    for (const name of DOMAINS) {
      const raw = driverCaps.domains?.[name] || {};
      const limitations = Array.isArray(raw.limitations) ? raw.limitations.map(normalizeLimitation) : [];
      if (!raw.available) {
        limitations.push({ code: 'DOMAIN_UNAVAILABLE', reason: `${name} is unavailable with the active driver.` });
      }
      domains[name] = {
        available: Boolean(raw.available),
        operations: Array.isArray(raw.operations) ? [...raw.operations] : [],
        limitations: limitations.map(lim => ({ ...lim, domain: name })),
      };
    }
    const operations = [];
    for (const name of DOMAINS) {
      for (const type of domains[name].operations) {
        operations.push({
          id: `${name}.${type}`,
          domain: name,
          type,
          readOnly: type === 'read_text',
          description: Object.hasOwn(ACTION_DESCRIPTIONS, type) ? ACTION_DESCRIPTIONS[type] : type,
        });
      }
    }
    const limitations = [];
    const pushLimitation = lim => {
      if (!limitations.some(item => item.code === lim.code && item.domain === lim.domain)) limitations.push(lim);
    };
    for (const lim of Array.isArray(driverCaps.limitations) ? driverCaps.limitations : []) pushLimitation(normalizeLimitation(lim));
    for (const name of DOMAINS) for (const lim of domains[name].limitations) pushLimitation(lim);
    const routeDomain = domain === 'desktop' || domain === 'host' ? 'desktop' : 'browser';
    return {
      ok: true,
      sdkVersion: SDK_VERSION,
      contractVersion: SDK_CONTRACT_VERSION,
      platform: { os: process.platform, arch: process.arch, node: process.versions.node },
      driver: { name: driverName, synthetic: driverSynthetic },
      hub: {
        version: discover.hubVersion || HUB_VERSION,
        tools: HUB_TOOLS.map(tool => tool.name),
        tiers: discover.tiers || {},
        advancedTopics: Array.isArray(discover.advancedTopics) ? discover.advancedTopics : [],
      },
      domains,
      operations,
      limitations,
      route: classifyTaskRoute({ domain: routeDomain, goal: String(goal || '') }),
    };
  }

  async function bindTarget(spec = {}) {
    const domain = spec.domain || 'browser';
    const resolved = await resolveTargetForBinding({ ...spec, domain });
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const target = resolved.target;
    const readScope = normalizeScope(spec.readScope, ['*']);
    const writeScope = normalizeScope(spec.writeScope, []);
    if (!readScope || !writeScope) {
      return { ok: false, error: { code: 'INVALID_SCOPE', message: 'readScope and writeScope must be arrays of selectors.' } };
    }
    const targetDevice = normalizeDevice(target.device, defaultDevice);
    const device = spec.device !== undefined ? normalizeDevice(spec.device, targetDevice) : targetDevice;
    const instanceToken = String(target.instanceToken ?? target.targetId);
    const identityHash = computeIdentityHash({
      domain,
      targetId: target.targetId,
      instanceToken,
      app: target.app ?? spec.app ?? '',
      device,
    });
    const now = Date.now();
    const seqAlloc = nextBindingSeq();
    if (!seqAlloc.ok) return { ok: false, error: seqAlloc.error };
    const bindingSeq = seqAlloc.seq;
    const binding = {
      bindingId: `bind_${randomUUID()}`,
      bindingSeq,
      state: 'bound',
      domain,
      app: target.app ?? spec.app ?? '',
      targetId: target.targetId,
      instanceToken,
      dispatchTarget: target.dispatchTarget ?? target.targetId,
      title: target.title ?? '',
      position: target.position ? { ...target.position } : null,
      ...(target.url !== undefined ? { url: target.url } : {}),
      identityHash,
      device,
      scope: { read: readScope, write: writeScope },
      createdAt: now,
      updatedAt: now,
    };
    bindings.set(binding.bindingId, binding);
    recordEvent('binding_created', {
      bindingId: binding.bindingId,
      targetId: binding.targetId,
      domain,
      identityHash,
      readScope,
      writeScope,
    });
    return {
      ok: true,
      bindingId: binding.bindingId,
      state: binding.state,
      identityHash: binding.identityHash,
      target: {
        targetId: binding.targetId,
        instanceToken: binding.instanceToken,
        domain: binding.domain,
        app: binding.app,
        title: binding.title,
        position: binding.position ? { ...binding.position } : null,
        ...(binding.url !== undefined ? { url: binding.url } : {}),
        device: { ...binding.device },
      },
      device: { ...binding.device },
      scope: { read: [...binding.scope.read], write: [...binding.scope.write] },
      createdAt: binding.createdAt,
    };
  }

  function getBinding(bindingRef) {
    const bindingId = typeof bindingRef === 'string' ? bindingRef : bindingRef?.bindingId;
    const binding = bindingId ? bindings.get(bindingId) : null;
    if (!binding) {
      return { ok: false, error: { code: 'BINDING_NOT_FOUND', message: `Binding not found: ${bindingId || '(missing)'}` } };
    }
    return { ok: true, binding: publicBinding(binding) };
  }

  function rejectBeforeDispatch(binding, operationId, code, message, extra = {}) {
    recordEvent('operation_refused', {
      operationId: operationId || null,
      bindingId: binding?.bindingId ?? null,
      targetId: binding?.targetId ?? null,
      code,
    });
    return {
      ok: false,
      operationId: operationId || null,
      bindingId: binding?.bindingId ?? null,
      targetId: binding?.targetId ?? null,
      state: 'rejected',
      effect: 'not_dispatched',
      completed: false,
      unconfirmed: false,
      error: { code, message, ...(extra.error || {}) },
      ...(extra.requiresRebind ? { requiresRebind: true } : {}),
    };
  }

  async function execute(bindingRef, request = {}) {
    const bindingId = typeof bindingRef === 'string' ? bindingRef : bindingRef?.bindingId;
    const binding = bindingId ? bindings.get(bindingId) : null;
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return rejectBeforeDispatch(binding || null, '', 'INVALID_ARGS', 'execute request must be an object with operationId and action.');
    }
    const unknownRequestKeys = Object.keys(request).filter(key => !EXECUTE_REQUEST_KEYS.has(key));
    const operationId = typeof request.operationId === 'string' ? request.operationId.trim() : '';
    if (!binding) return rejectBeforeDispatch(null, operationId, 'BINDING_NOT_FOUND', `Binding not found: ${bindingId || '(missing)'}`);
    if (unknownRequestKeys.length > 0) {
      return rejectBeforeDispatch(binding, operationId, 'INVALID_ARGS', `Unsupported execute request field(s): ${unknownRequestKeys.join(', ')}.`);
    }
    if (!operationId) return rejectBeforeDispatch(binding, '', 'INVALID_ARGS', 'operationId is required.');
    if (request.waitTimeoutMs !== undefined && !Number.isFinite(request.waitTimeoutMs)) {
      return rejectBeforeDispatch(binding, operationId, 'INVALID_ARGS', 'waitTimeoutMs must be a finite number.');
    }
    const action = normalizeAction(request.action);
    if (!action) return rejectBeforeDispatch(binding, operationId, 'INVALID_ACTION', 'action must be read_text, set_text, or click with a selector (set_text requires a string value) and no unsupported fields.');
    if (binding.state === 'stopped') {
      return rejectBeforeDispatch(binding, operationId, 'BINDING_STOPPED', 'Binding was stopped; create a new binding before dispatching more actions.');
    }
    if (binding.state === 'rebind_required') {
      return rejectBeforeDispatch(binding, operationId, 'REBIND_REQUIRED', 'Bound target is gone; rebind to a live target before dispatching.', {
        error: { requiresRebind: true },
        requiresRebind: true,
      });
    }
    if (binding.state !== 'bound') {
      return rejectBeforeDispatch(binding, operationId, 'BINDING_INVALID', `Binding state "${binding.state}" cannot execute.`);
    }
    const isWrite = action.type !== 'read_text';
    const scope = isWrite ? binding.scope.write : binding.scope.read;
    if (!selectorAllowed(action.selector, scope)) {
      return rejectBeforeDispatch(binding, operationId, 'SCOPE_DENIED', `Selector "${action.selector}" is outside the bound ${isWrite ? 'write' : 'read'} scope.`);
    }
    const actionFingerprint = computeActionFingerprint({
      domain: binding.domain,
      targetId: binding.targetId,
      instanceToken: binding.instanceToken,
      action,
    });
    const intentKey = shortHash(JSON.stringify({
      identityHash: binding.identityHash,
      actionFingerprint,
    }));
    const approvalScope = buildApprovalScope(binding);

    const trace = await createUnifiedTrace({
      domain: 'hub',
      tool: 'aap_sdk_execute',
      env: resolvedEnv,
      meta: { bindingId, operationId, targetId: binding.targetId, domain: binding.domain, actionType: action.type, executorId, actionFingerprint },
    });
    await trace.record('sdk_operation_requested', {
      bindingId,
      operationId,
      targetId: binding.targetId,
      targetInstanceToken: binding.instanceToken,
      executorId,
      actionType: action.type,
      selector: action.selector,
      actionFingerprint,
      approvalScope,
      readOnly: !isWrite,
    }).catch(() => {});

    const lockedResponse = async (evaluation, stage, reserved = false) => {
      const lock = evaluation.lock;
      const kind = evaluation.kind;
      const needsReauth = kind === LOCK_BOUNDARY_KINDS.needsReauth;
      const alreadyApplied = kind === LOCK_BOUNDARY_KINDS.alreadyApplied;
      const reauthorizedByOther = kind === LOCK_BOUNDARY_KINDS.reauthorizedByOther;
      const corrupt = kind === LOCK_BOUNDARY_KINDS.corrupt;
      const code = needsReauth
        ? 'REAUTHORIZATION_REQUIRED'
        : alreadyApplied
          ? 'OPERATION_ALREADY_APPLIED'
          : 'RECONCILIATION_REQUIRED';
      const lockIntentKey = lock && typeof lock.intentKey === 'string' ? lock.intentKey : intentKey;
      const lockOperationId = lock && typeof lock.operationId === 'string' ? lock.operationId : null;
      const observed = lock?.resolution?.observedValue;
      const message = needsReauth
        ? `Write intent ${lockIntentKey} was confirmed not applied (observed "${String(observed)}"); create a fresh binding to re-authorize this write intent before issuing a new operationId.`
        : alreadyApplied
          ? `Write intent ${lockIntentKey} (operation ${lockOperationId}) was confirmed applied by readback; refusing to resend the same write with a new operationId.`
          : reauthorizedByOther
            ? `Write intent ${lockIntentKey} was already reauthorized by another binding/operation (${lock?.reauthorizedBindingId || 'unknown'}/${lock?.reauthorizedOperationId || 'unknown'}); refusing to dispatch under this binding or operationId.`
            : corrupt
              ? `Write intent lock ${lockIntentKey} is corrupt or tampered (${evaluation.reason || 'invalid'}); refusing to dispatch until the lock is removed by an operator.`
              : `Write intent ${lockIntentKey} (operation ${lockOperationId}) has an unresolved or already-applied outcome; verify target state via readResult and a read_text readback before issuing a new operationId.`;
      recordEvent('operation_refused', {
        operationId,
        bindingId,
        targetId: binding.targetId,
        code,
        stage,
        intentKey,
        actionFingerprint,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
      });
      await trace.record('operation_rejected', { code, stage, ...(evaluation.reason ? { reason: evaluation.reason } : {}) }).catch(() => {});
      await trace.finish({ ok: false, status: 'failed', errorCode: code, errorSummary: message }).catch(() => {});
      const error = {
        code,
        message,
        ...(needsReauth ? { requiresReauthorization: true } : {}),
        ...(alreadyApplied ? { corruptLock: false } : {}),
        ...(corrupt ? { corruptLock: true, reason: evaluation.reason || 'invalid' } : {}),
        ...(reauthorizedByOther ? { reason: evaluation.reason || 'reauthorized_by_other' } : {}),
      };
      const confirmedState = alreadyApplied ? 'applied' : (needsReauth || reauthorizedByOther) ? 'rejected' : 'unknown';
      const confirmed = alreadyApplied || needsReauth || reauthorizedByOther;
      // P1-2: an operation that already reserved its ledger row must be
      // finalized here (never left stuck in 'dispatching'). Blocking lock info
      // lives in blockingLock; ledger always points at THIS operation's row.
      let ledger = null;
      if (reserved) {
        opRecord.state = 'rejected';
        opRecord.effect = 'not_dispatched';
        opRecord.error = error;
        opRecord.updatedAt = Date.now();
        try { kernel.transitionOperation(operationId, { state: 'rejected', effect: 'not_dispatched', traceId: trace.id }); } catch {}
        ledger = kernel.getOperation(operationId);
      }
      // P3-N2: a reserved operation is finalised as ledger.state='rejected', so
      // the top-level state must agree (the blocking lock semantics stay in
      // error.code / blockingLock); early (unreserved) refusals keep the
      // observed blocking state.
      const responseState = reserved ? 'rejected' : confirmedState;
      return {
        ok: false,
        operationId,
        bindingId,
        targetId: binding.targetId,
        state: responseState,
        effect: 'not_dispatched',
        completed: false,
        unconfirmed: !confirmed,
        error,
        actionFingerprint,
        approvalScope,
        executorId,
        intentKey,
        ...(lock ? { writeLock: lock, blockingLock: lock } : { blockingLock: null }),
        traceId: trace.id,
        hubTraceId: '',
        ledger,
      };
    };

    if (isWrite) {
      const earlyLock = evaluateWriteLock({
        binding,
        intentKey,
        operationId,
        expectedFingerprint: actionFingerprint,
        expectedIdentityHash: binding.identityHash,
      });
      if (earlyLock.blocked) return await lockedResponse(earlyLock, 'early');
    }

    const reservation = kernel.reserveOperation({
      operationId,
      domain: binding.domain,
      target: binding.targetId,
      bindingHash: binding.identityHash,
      traceId: trace.id,
    });
    if (!reservation.ok) {
      const code = reservation.code || 'OPERATION_REJECTED';
      const existingState = reservation.operation?.state;
      const existingEffect = reservation.operation?.effect;
      const existingUncertain = ['unknown', 'dispatching', 'cleanup_unverified'].includes(existingState)
        || existingEffect === 'unknown';
      const message = code === 'OPERATION_ALREADY_APPLIED'
        ? `Operation ${operationId} was already applied; replay refused to avoid duplicate side effects.`
        : code === 'OPERATION_BINDING_MISMATCH'
          ? `Operation ${operationId} belongs to a different target binding.`
          : code === 'RECONCILIATION_REQUIRED'
            ? `Operation ${operationId} has an unconfirmed effect (${existingState || 'unknown'}); verify target state via readResult and issue a new operationId instead of replaying it.`
            : `Operation ${operationId} cannot be reserved (${code}).`;
      recordEvent('operation_refused', { operationId, bindingId, targetId: binding.targetId, code });
      await trace.record('operation_rejected', { code }).catch(() => {});
      await trace.finish({ ok: false, status: 'failed', errorCode: code, errorSummary: message }).catch(() => {});
      return {
        ok: false,
        operationId,
        bindingId,
        targetId: binding.targetId,
        state: existingState || 'rejected',
        effect: 'not_dispatched',
        completed: false,
        unconfirmed: existingUncertain,
        error: { code, message },
        actionFingerprint,
        approvalScope,
        executorId,
        intentKey,
        traceId: trace.id,
        hubTraceId: '',
        ledger: reservation.operation || null,
      };
    }

    kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'not_dispatched', traceId: trace.id });
    const now = Date.now();
    const opRecord = {
      operationId,
      bindingId,
      targetId: binding.targetId,
      domain: binding.domain,
      action: { ...action },
      actionFingerprint,
      approvalScope: { ...approvalScope },
      executorId,
      intentKey,
      state: 'dispatching',
      effect: 'not_dispatched',
      result: null,
      error: null,
      traceId: trace.id,
      hubTraceId: '',
      createdAt: now,
      updatedAt: now,
    };
    operations.set(operationId, opRecord);
    const controller = new AbortController();
    const settled = createDeferred();
    activeOperations.set(operationId, { controller, settled: settled.promise, bindingId });
    let lease = null;
    let writeLock = null;
    let reauthorizedOperation = false;

    // P2-A: unify lock-evidence semantics for every path. A lock that changed
    // identity on disk (absent -> lock_missing_during_write, corrupt, or owned
    // by another operation) is preserved, never silently dropped, and the
    // operation/ledger move to unknown/unconfirmed exactly like the success path.
    const refuseLockCleanup = ({ reason }) => {
      const cleanupReason = reason || 'invalid';
      // Preserve whatever evidence remains on disk; never delete a changed lock.
      recordEvent('write_lock_cleanup_refused', {
        operationId,
        bindingId,
        targetId: binding.targetId,
        reason: cleanupReason,
      });
      return cleanupReason;
    };

    const settleFailure = async ({ code, message, effect = 'not_dispatched', requiresRebind = false, hubTraceId = '' }) => {
      // P2-4: an unconfirmed side effect always wins over cancellation.
      const unknownEffect = effect === 'unknown';
      let state = unknownEffect ? 'unknown' : code === 'TASK_CANCELLED' ? 'cancelled' : 'failed';
      const error = { code, message, ...(requiresRebind ? { requiresRebind: true } : {}) };
      let cleanupReason = null;
      if (isWrite && writeLock && unknownEffect) {
        resolveWriteLock(intentKey, operationId, 'unresolved');
      } else if (isWrite && writeLock) {
        if (writeLock.reauthorizedFrom) {
          // P2-2: a consumed reauthorization that did not apply must fall back
          // to needs_reauthorization with a fresh sequence, never be deleted.
          const seqAlloc = nextReauthorizationSeq();
          if (!seqAlloc.ok) {
            cleanupReason = 'MONOTONIC_SEQ_CORRUPT';
          } else {
          const now = Date.now();
          const restored = {
            ...writeLock,
            status: 'needs_reauthorization',
            reauthorizationSeq: seqAlloc.seq,
            resolution: {
              decision: 'not_dispatched',
              observedValue: writeLock.beforeKnown ? writeLock.beforeValue : null,
              operationId: writeLock.operationId,
              by: executorId,
              at: now,
            },
            updatedAt: now,
          };
          delete restored.reauthorizedBy;
          delete restored.reauthorizedFrom;
          delete restored.reauthorizedBindingId;
          delete restored.reauthorizedOperationId;
          // P2-3: only rewrite the lock if the on-disk document is still valid
          // and still owned by this exact operation; otherwise keep evidence.
          const onDisk = readWriteLockResult(intentKey);
          if (onDisk.state === 'present' && lockOwnedByOperation(onDisk.lock, operationId)) {
            saveWriteLock(restored);
            writeLock = null;
          } else {
            cleanupReason = onDisk.state === 'invalid'
              ? (onDisk.reason || 'invalid')
              : onDisk.state === 'absent'
                ? 'lock_missing_during_write'
                : `owned_by_other_operation:${onDisk.lock?.operationId || 'unknown'}`;
          }
          }
        } else {
          // P2-3: never delete a lock that is corrupt, missing-ish or no longer ours.
          const lockCleanup = removeWriteLock(intentKey, operationId);
          if (lockCleanup.ok) {
            writeLock = null;
          } else {
            cleanupReason = lockCleanup.reason || 'invalid';
          }
        }
      }
      if (cleanupReason) {
        refuseLockCleanup({ reason: cleanupReason });
        state = 'unknown';
        effect = 'unknown';
        error.code = 'RECONCILIATION_REQUIRED';
        error.corruptLock = true;
        error.reason = cleanupReason;
        if (writeLock?.reauthorizedFrom) error.requiresReauthorization = true;
      }
      const unconfirmed = state === 'unknown' || effect === 'unknown';
      opRecord.state = state;
      opRecord.effect = effect;
      opRecord.error = error;
      opRecord.hubTraceId = hubTraceId;
      opRecord.updatedAt = Date.now();
      try { kernel.transitionOperation(operationId, { state, effect, traceId: trace.id }); } catch {}
      recordEvent(code === 'TASK_CANCELLED' ? 'operation_cancelled' : 'operation_failed', {
        operationId,
        bindingId,
        targetId: binding.targetId,
        actionType: action.type,
        code: error.code,
        effect,
        ...(error.reason ? { reason: error.reason } : {}),
        ...(requiresRebind ? { requiresRebind: true } : {}),
      });
      await trace.record('operation_failed', { code: error.code, effect, requiresRebind }).catch(() => {});
      await trace.finish({
        ok: false,
        status: state,
        errorCode: error.code,
        errorSummary: message,
        extraIndex: { operationId, bindingId, targetId: binding.targetId, effect },
      }).catch(() => {});
      return {
        ok: false,
        operationId,
        bindingId,
        targetId: binding.targetId,
        state,
        effect,
        completed: false,
        unconfirmed,
        error,
        actionFingerprint,
        approvalScope,
        executorId,
        intentKey,
        ...(requiresRebind ? { requiresRebind: true } : {}),
        traceId: trace.id,
        hubTraceId,
        ledger: kernel.getOperation(operationId),
      };
    };

    try {
      const live = await inspectLiveTarget(binding);
      if (!live) {
        await markTargetLost(binding, 'target_unavailable', operationId, trace);
        return await settleFailure({
          code: 'TARGET_UNAVAILABLE',
          message: 'Bound target no longer exists; rebind required before any further action.',
          effect: 'not_dispatched',
          requiresRebind: true,
        });
      }
      if (controller.signal.aborted) {
        return await settleFailure({ code: 'TASK_CANCELLED', message: 'Operation cancelled before dispatch.', effect: 'not_dispatched' });
      }
      try {
        lease = await acquireCrossProcessLease({
          dir: resolveAapLeasesDir(resolvedEnv),
          scope: 'sdk-target',
          key: `${binding.domain}:${binding.targetId}`,
          purpose: operationId,
          waitTimeoutMs: Number.isFinite(request.waitTimeoutMs) ? Math.max(0, request.waitTimeoutMs) : 5_000,
          signal: controller.signal,
          env: resolvedEnv,
        });
      } catch (leaseErr) {
        const code = controller.signal.aborted ? 'TASK_CANCELLED' : (leaseErr?.code || 'RESOURCE_LEASE_BUSY');
        return await settleFailure({
          code,
          message: leaseErr?.message || `Lease acquisition failed (${code}).`,
          effect: 'not_dispatched',
        });
      }
      const liveAfterLease = await inspectLiveTarget(binding);
      if (!liveAfterLease) {
        await markTargetLost(binding, 'target_unavailable', operationId, trace);
        return await settleFailure({
          code: 'TARGET_UNAVAILABLE',
          message: 'Bound target disappeared before dispatch; rebind required.',
          effect: 'not_dispatched',
          requiresRebind: true,
        });
      }
      if (controller.signal.aborted) {
        return await settleFailure({ code: 'TASK_CANCELLED', message: 'Operation cancelled before dispatch.', effect: 'not_dispatched' });
      }

      let reauthorization = null;
      if (isWrite) {
        // Inside the cross-process sdk-target lease, re-read and strictly
        // validate the write-intent lock from disk before arming or consuming.
        const leaseLock = evaluateWriteLock({
          binding,
          intentKey,
          operationId,
          expectedFingerprint: actionFingerprint,
          expectedIdentityHash: binding.identityHash,
        });
        if (leaseLock.blocked) {
          return await lockedResponse(leaseLock, 'lease', true);
        }
        if (leaseLock.kind === 'needs_reauthorization_eligible') {
          const consumed = consumeReauthorization({ binding, intentKey, operationId, expectedFingerprint: actionFingerprint });
          if (!consumed.ok) {
            const consumedKind = consumed.reason === 'needs_reauthorization'
              ? LOCK_BOUNDARY_KINDS.needsReauth
              : consumed.reason === 'reconciled_applied'
                ? LOCK_BOUNDARY_KINDS.alreadyApplied
                : consumed.reason === 'reauthorized_by_other'
                  ? LOCK_BOUNDARY_KINDS.reauthorizedByOther
                  : LOCK_BOUNDARY_KINDS.corrupt;
            return await lockedResponse({
              blocked: true,
              lock: consumed.lock || leaseLock.lock,
              kind: consumedKind,
              reason: consumed.reason,
            }, 'lease', true);
          }
          reauthorization = consumed;
          approvalScope.reauthorizedFrom = consumed.reauthorizedFrom ?? null;
          opRecord.approvalScope = { ...approvalScope };
        }
        const fields = liveAfterLease && liveAfterLease.fields && typeof liveAfterLease.fields === 'object'
          ? liveAfterLease.fields
          : {};
        const beforeKnown = Object.prototype.hasOwnProperty.call(fields, action.selector);
        const armed = armWriteLock({
          binding,
          action,
          actionFingerprint,
          intentKey,
          approvalScope,
          operationId,
          beforeKnown,
          beforeValue: beforeKnown ? fields[action.selector] : null,
          reauthorizedFrom: reauthorization?.reauthorizedFrom ?? null,
          reauthorizedOperationId: reauthorization ? operationId : null,
        });
        if (armed.blocked) {
          return await lockedResponse({
            blocked: true,
            lock: armed.lock,
            kind: armed.kind || LOCK_BOUNDARY_KINDS.corrupt,
            reason: armed.reason,
          }, 'lease_arm', true);
        }
        writeLock = armed.lock;
        if (writeLock.reauthorizedFrom) reauthorizedOperation = true;
      }

      recordEvent('operation_dispatched', {
        operationId,
        bindingId,
        targetId: binding.targetId,
        actionType: action.type,
        selector: action.selector,
        ...(writeLock ? { intentKey, actionFingerprint, approvalScope } : {}),
      });
      await trace.record('operation_dispatched', {
        targetId: binding.targetId,
        targetInstanceToken: binding.instanceToken,
        actionType: action.type,
        selector: action.selector,
        executorId,
        actionFingerprint,
        intentKey,
        approvalScope,
      }).catch(() => {});

      let hubResult;
      try {
        if (binding.domain === 'browser') {
          hubResult = await hub.callTool('browser_task', {
            goal: `SDK ${action.type} ${action.selector}`,
            attachTab: binding.dispatchTarget,
            operationId,
            advanced: { steps: [toBrowserStep(action, binding.instanceToken)] },
          }, { signal: controller.signal });
        } else {
          hubResult = await hub.callTool('desktop_batch', {
            steps: [toDesktopStep(action, binding.instanceToken, binding.domain)],
            targetApp: binding.app,
            targetWindowId: binding.dispatchTarget,
            operationId,
          }, { signal: controller.signal });
        }
      } catch (dispatchErr) {
        const effectUnknown = dispatchErr?.effect === 'unknown' || dispatchErr?.code === 'EFFECT_UNKNOWN';
        if (effectUnknown) {
          // A write may already have landed: never downgrade to TASK_CANCELLED /
          // not_dispatched and never delete the unresolved disk lock.
          return await settleFailure({
            code: dispatchErr?.code || 'EFFECT_UNKNOWN',
            message: dispatchErr?.message || String(dispatchErr),
            effect: 'unknown',
          });
        }
        const code = controller.signal.aborted ? 'TASK_CANCELLED' : (dispatchErr?.code || 'ACTION_FAILED');
        return await settleFailure({
          code,
          message: dispatchErr?.message || String(dispatchErr),
          effect: controller.signal.aborted ? 'not_dispatched' : 'unknown',
        });
      }

      const sc = structuredPayload(hubResult) || {};
      const hubTraceId = typeof sc.hubTraceId === 'string' ? sc.hubTraceId : '';
      if (hubResult?.isError || sc.ok === false) {
        const rawError = sc.error && typeof sc.error === 'object' ? sc.error : { code: 'ACTION_FAILED', message: 'Action failed.' };
        const code = rawError.code || 'ACTION_FAILED';
        const effect = sc.effect || rawError.effect || 'not_dispatched';
        const requiresRebind = Boolean(sc.requiresRebind || rawError.requiresRebind)
          || code === 'TARGET_UNAVAILABLE'
          || code === 'TARGET_IDENTITY_CHANGED'
          || code === 'REBIND_REQUIRED';
        if (requiresRebind) await markTargetLost(binding, 'target_unavailable', operationId, trace);
        return await settleFailure({
          code,
          message: rawError.message || `Action failed (${code}).`,
          effect,
          requiresRebind,
          hubTraceId,
        });
      }

      const writeAction = action.type !== 'read_text';
      const result = sc.result ?? null;
      let effect = sc.effect || (writeAction ? 'applied' : 'not_dispatched');
      let state = writeAction ? (effect === 'applied' ? 'applied' : effect === 'unknown' ? 'unknown' : 'completed') : 'completed';
      let error = null;
      if (isWrite && writeLock) {
        if (state === 'unknown' || effect === 'unknown') {
          resolveWriteLock(intentKey, operationId, 'unresolved');
        } else if (reauthorizedOperation) {
          // P1-1: a consumed reauthorization that applied must NOT vanish the
          // lock. Atomically rewrite it as reconciled_applied so any queued
          // concurrent op that re-reads under the lease is blocked.
          const onDisk = readWriteLockResult(intentKey);
          if (onDisk.state === 'present' && lockOwnedByOperation(onDisk.lock, operationId)) {
            const now = Date.now();
            const appliedLock = {
              ...onDisk.lock,
              status: 'reconciled_applied',
              originalOperationId: onDisk.lock.originalOperationId || onDisk.lock.reauthorizedOperationId || operationId,
              reconciledFromOperationId: onDisk.lock.reconciledFromOperationId || onDisk.lock.originalOperationId || onDisk.lock.reauthorizedOperationId || operationId,
              resolution: {
                decision: 'applied',
                observedValue: result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'after')
                  ? result.after
                  : null,
                operationId: onDisk.lock.reauthorizedOperationId || operationId,
                by: executorId,
                at: now,
              },
              updatedAt: now,
            };
            saveWriteLock(appliedLock);
          } else {
            // P2-3: lock was corrupted or reassigned mid-write; keep evidence.
            effect = 'unknown';
            state = 'unknown';
            const changedReason = onDisk.state === 'invalid'
              ? (onDisk.reason || 'invalid')
              : onDisk.state === 'absent'
                ? 'lock_missing_during_write'
                : `owned_by_other_operation:${onDisk.lock?.operationId || 'unknown'}`;
            error = { code: 'RECONCILIATION_REQUIRED', message: `Write lock changed or corrupted during write (${changedReason}); verify target state and lock file manually.`, corruptLock: true, reason: changedReason };
            recordEvent('write_lock_cleanup_refused', {
              operationId,
              bindingId,
              targetId: binding.targetId,
              reason: error.reason,
            });
          }
        } else {
          const lockCleanup = removeWriteLock(intentKey, operationId);
          if (!lockCleanup.ok) {
            // P2-3: the disk lock was corrupted or reassigned mid-write; keep
            // evidence and surface it rather than claiming a clean completion.
            effect = 'unknown';
            state = 'unknown';
            error = { code: 'RECONCILIATION_REQUIRED', message: `Write lock cleanup refused (${lockCleanup.reason || 'invalid'}); verify target state and lock file manually.`, corruptLock: true, reason: lockCleanup.reason || 'invalid' };
            recordEvent('write_lock_cleanup_refused', {
              operationId,
              bindingId,
              targetId: binding.targetId,
              reason: lockCleanup.reason || 'invalid',
            });
          }
        }
        writeLock = null;
      }
      const completed = state !== 'unknown';
      const unconfirmed = state === 'unknown' || effect === 'unknown';
      opRecord.state = state;
      opRecord.effect = effect;
      opRecord.result = result;
      opRecord.error = error;
      opRecord.hubTraceId = hubTraceId;
      opRecord.updatedAt = Date.now();
      kernel.transitionOperation(operationId, { state, effect, traceId: trace.id });
      recordEvent('operation_completed', {
        operationId,
        bindingId,
        targetId: binding.targetId,
        actionType: action.type,
        state,
        effect,
      });
      let reconciled = [];
      if (!isWrite && result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'value')) {
        reconciled = reconcileLocksAfterRead(binding, action.selector, result.value);
      }
      await trace.record('operation_completed', {
        state,
        effect,
        resultKeys: result && typeof result === 'object' ? Object.keys(result) : [],
      }).catch(() => {});
      await trace.finish({
        ok: completed,
        status: state,
        ...(completed ? {} : { errorCode: 'EFFECT_UNKNOWN', errorSummary: 'Action effect could not be confirmed.' }),
        extraIndex: { operationId, bindingId, targetId: binding.targetId, effect },
      }).catch(() => {});
      return {
        ok: completed,
        operationId,
        bindingId,
        targetId: binding.targetId,
        state,
        effect,
        result,
        completed,
        unconfirmed: !completed,
        ...(error ? { error } : completed ? {} : { error: { code: 'EFFECT_UNKNOWN', message: 'Action effect could not be confirmed; verify target state before retrying.' } }),
        ...(reconciled.length > 0 ? { reconciled } : {}),
        actionFingerprint,
        approvalScope,
        executorId,
        intentKey,
        traceId: trace.id,
        hubTraceId,
        ledger: kernel.getOperation(operationId),
      };
    } finally {
      if (lease) await lease.release().catch(() => {});
      activeOperations.delete(operationId);
      settled.resolve();
    }
  }

  async function readResult(ref) {
    const operationId = typeof ref === 'string' ? ref : ref?.operationId;
    if (!operationId) return { ok: false, error: { code: 'INVALID_ARGS', message: 'readResult requires an operationId.' } };
    const op = operations.get(operationId);
    const ledger = kernel.getOperation(operationId);
    if (!op && !ledger) {
      return { ok: false, error: { code: 'OPERATION_NOT_FOUND', message: `Operation not found: ${operationId}` } };
    }
    const events = sdkEvents.filter(event => event.operationId === operationId).map(event => ({ ...event }));
    const lockEntries = listWriteLockEntries();
    const invalidWriteLocks = lockEntries.invalid.map(entry => ({ ...entry }));
    // P3-N3: follow original/reconciled operation ids so the original unknown
    // operationId still resolves its reconciliation trail after reauthorization.
    const matchesOperation = lock => lock.operationId === operationId
      || lock.originalOperationId === operationId
      || lock.reconciledFromOperationId === operationId
      || lock.reauthorizedOperationId === operationId;
    const writeLock = operationId ? lockEntries.locks.find(matchesOperation) || null : null;
    const reconciliation = writeLock ? {
      intentKey: writeLock.intentKey,
      status: writeLock.status,
      actionFingerprint: writeLock.actionFingerprint,
      requiresReadback: writeLock.status === 'unresolved',
      resolution: writeLock.resolution ? { ...writeLock.resolution } : null,
      selector: writeLock.selector,
      targetId: writeLock.targetId,
      instanceToken: writeLock.instanceToken,
    } : null;
    if (op) {
      const completed = op.state === 'applied' || op.state === 'completed';
      const unconfirmed = op.state === 'unknown' || op.effect === 'unknown';
      return {
        ok: true,
        operation: {
          operationId: op.operationId,
          bindingId: op.bindingId,
          targetId: op.targetId,
          domain: op.domain,
          action: { ...op.action },
          state: op.state,
          effect: op.effect,
          actionFingerprint: op.actionFingerprint ?? null,
          approvalScope: op.approvalScope ? { ...op.approvalScope } : null,
          executorId: op.executorId ?? null,
          intentKey: op.intentKey ?? null,
          completed,
          unconfirmed,
          result: clone(op.result),
          error: op.error ? { ...op.error } : null,
          traceId: op.traceId,
          hubTraceId: op.hubTraceId,
          createdAt: op.createdAt,
          updatedAt: op.updatedAt,
          ledger,
          events,
          ...(reconciliation ? { reconciliation } : {}),
          ...(invalidWriteLocks.length > 0 ? { invalidWriteLocks } : {}),
        },
      };
    }
    const state = ledger.state;
    const completed = state === 'applied' || state === 'completed';
    const unconfirmed = state === 'unknown' || ledger.effect === 'unknown';
    return {
      ok: true,
      operation: {
        operationId,
        bindingId: null,
        targetId: ledger.target,
        domain: ledger.domain,
        action: null,
        state,
        effect: ledger.effect,
        completed,
        unconfirmed,
        result: null,
        error: null,
        traceId: ledger.traceId,
        hubTraceId: '',
        createdAt: ledger.createdAt,
        updatedAt: ledger.updatedAt,
        ledger,
        events,
        ...(reconciliation ? { reconciliation } : {}),
        ...(invalidWriteLocks.length > 0 ? { invalidWriteLocks } : {}),
      },
    };
  }

  async function cancel(ref = {}) {
    const target = typeof ref === 'string'
      ? (bindings.has(ref) ? { bindingId: ref } : { operationId: ref })
      : (ref && typeof ref === 'object' ? ref : {});
    let binding = null;
    if (target.bindingId) {
      binding = bindings.get(target.bindingId) || null;
      if (!binding) return { ok: false, error: { code: 'BINDING_NOT_FOUND', message: `Binding not found: ${target.bindingId}` } };
    } else if (target.operationId) {
      const op = operations.get(target.operationId);
      if (!op) return { ok: false, error: { code: 'OPERATION_NOT_FOUND', message: `Operation not found: ${target.operationId}` } };
      binding = bindings.get(op.bindingId) || null;
    } else {
      return { ok: false, error: { code: 'INVALID_ARGS', message: 'cancel requires bindingId or operationId.' } };
    }

    const cancelEvent = recordEvent('cancel_requested', {
      bindingId: binding?.bindingId ?? null,
      operationId: target.operationId ?? null,
    });
    const driverSeqBefore = typeof driver.events === 'function' ? driver.events().length : 0;
    const matching = [];
    for (const [opId, active] of activeOperations.entries()) {
      if (target.operationId && opId !== target.operationId) continue;
      if (!target.operationId && active.bindingId !== binding.bindingId) continue;
      matching.push([opId, active]);
    }
    const matchedIds = matching.map(([opId]) => opId);
    if (target.operationId && !matchedIds.includes(target.operationId)) matchedIds.push(target.operationId);
    if (binding && binding.state !== 'stopped') {
      binding.state = 'stopped';
      binding.updatedAt = Date.now();
      recordEvent('binding_stopped', {
        bindingId: binding.bindingId,
        targetId: binding.targetId,
        operationId: target.operationId ?? null,
      });
    }
    for (const [, active] of matching) active.controller.abort();
    await Promise.all(matching.map(([, active]) => active.settled));

    const dispatchedAfterCancel = sdkEvents.filter(event => event.seq > cancelEvent.seq
      && event.type === 'operation_dispatched'
      && (target.operationId ? event.operationId === target.operationId : event.bindingId === binding.bindingId)).length;
    const writesAfterCancel = typeof driver.events === 'function'
      ? driver.events().slice(driverSeqBefore).filter(event => event.type === 'write_applied' && matchedIds.includes(event.operationId)).length
      : 0;
    const inFlight = [...activeOperations.entries()].filter(([opId, active]) => (
      target.operationId ? opId === target.operationId : active.bindingId === binding.bindingId
    )).length;
    return {
      ok: true,
      stopped: true,
      state: 'stopped',
      bindingId: binding?.bindingId ?? null,
      bindingState: binding?.state ?? null,
      operationIds: matchedIds,
      cancelledOperations: matching.map(([opId]) => opId),
      alreadySettled: matchedIds.filter(opId => !matching.some(([mid]) => mid === opId)),
      inFlight,
      dispatchedAfterCancel,
      writesAfterCancel,
    };
  }

  function events(filter = {}) {
    const { bindingId, operationId, type } = filter || {};
    return sdkEvents
      .filter(event => (!bindingId || event.bindingId === bindingId)
        && (!operationId || event.operationId === operationId)
        && (!type || event.type === type))
      .map(event => ({ ...event }));
  }

  function listOperations({ bindingId } = {}) {
    const list = [];
    for (const op of operations.values()) {
      if (bindingId && op.bindingId !== bindingId) continue;
      list.push({
        operationId: op.operationId,
        bindingId: op.bindingId,
        targetId: op.targetId,
        domain: op.domain,
        action: { ...op.action },
        state: op.state,
        effect: op.effect,
        actionFingerprint: op.actionFingerprint ?? null,
        approvalScope: op.approvalScope ? { ...op.approvalScope } : null,
        executorId: op.executorId ?? null,
        intentKey: op.intentKey ?? null,
        completed: op.state === 'applied' || op.state === 'completed',
        unconfirmed: op.state === 'unknown' || op.effect === 'unknown',
        result: clone(op.result),
        error: op.error ? { ...op.error } : null,
        traceId: op.traceId,
        hubTraceId: op.hubTraceId,
        createdAt: op.createdAt,
        updatedAt: op.updatedAt,
      });
    }
    return { ok: true, operations: list };
  }

  async function close() {
    for (const active of activeOperations.values()) active.controller.abort();
    await Promise.allSettled([...activeOperations.values()].map(active => active.settled));
    for (const binding of bindings.values()) {
      if (binding.state === 'bound') binding.state = 'stopped';
    }
    await hub.close().catch(() => {});
  }

  return {
    version: SDK_VERSION,
    contractVersion: SDK_CONTRACT_VERSION,
    driver,
    capabilities,
    listTargets,
    bindTarget,
    getBinding,
    execute,
    readResult,
    cancel,
    events,
    listOperations,
    close,
  };
}
