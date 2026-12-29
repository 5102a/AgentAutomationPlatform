#!/usr/bin/env node
/**
 * AAP L5 / KR3.2 新入口账本、权限与轨迹扩展离线基线（离线/合成，HOST-SAFE-01）。
 *
 * 覆盖：
 *  - 错目标：SDK 绑定哈希冲突、错误 app 绑定、目标关闭后拒绝、远端跨设备派发拒绝；
 *  - 失权：远端只读/撤销/人工接管拒绝、真实审批策略拒绝后不得执行；
 *  - 重复写入：SDK 同 operationId 重放拒绝、远端适配器重复 operationId 拒绝、实时控制重复转写忽略；
 *  - 脱敏轨迹回放：真实 trace-engine 脱敏后落盘并回放，敏感夹具扫描 0 命中（含正向对照）；
 *  - 未知结果不重放：SDK 回执丢失、远端画面冻结、实时控制 unknown 步骤均禁止重放；
 *  - 一次性审批消费：真实 state-kernel 审批签发/决定/核销，重复消费、漂移、自批、拒绝均被阻断；
 *  - 限时限次与撤销：过期、超次（>1 次核销）、撤销（revokeApproval）、参数/目标漂移、自批、重复消费 6 类违规放行均为 0；
 *  - 跨入口与只读对账锁：换 operationId / 换票据 / 换入口载荷重试同一未决动作被拒；unknown 期间仅可读回、禁止重新预留；
 *  - AgentOS Runtime 对账样例：脱敏回执（taskId/operationId/目标摘要/授权范围/traceId/effect/读回引用）
 *    纯离线映射到 `agentos runtime report` 的 工作区/类别/简短标识/--agent/--task/--result 字段。
 *
 * 所有状态写入 mkdtemp 临时目录（state-kernel 临时 SQLite + 临时 traces/leases），
 * 不接触真实桌面/浏览器用户会话/账号/真机/外网/模型，不写真实数据目录；退出前清理临时目录并核对残留。
 *
 * 用法：
 *   node scripts/okr-ledger-new-entry-baseline.mjs [--json] [--out <evidence.json>]
 *   node scripts/okr-ledger-new-entry-baseline.mjs --verify <evidence.json>
 *   node scripts/okr-ledger-new-entry-baseline.mjs --self-test
 *
 * 退出码：0 通过；1 校验/执行失败（含 --verify 输入缺失、畸形、被篡改）；2 CLI 参数错误。
 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolveAapDataDir } from '../mcp/shared/aap-paths.mjs';
import { openStateKernel, evaluatePolicyGate } from '../mcp/shared/state-kernel.mjs';
import { sanitizeTraceArgs, sanitizeTraceText, sanitizeUrlForTrace, createUnifiedTrace } from '../mcp/shared/trace-engine.mjs';
import { readTraceEvents } from '../mcp/shared/trace-index.mjs';
import { createLiveControlSession } from '../mcp/shared/live-control.mjs';
import { createAapSdk, createSyntheticFixtureDriver } from '../sdk/index.mjs';
import { createSyntheticRemoteAdapter, createUnifiedRemoteSdk } from '../examples/remote-adapter/index.mjs';

export const REPORT_SCHEMA = 'aap.okr.ledger-new-entry-baseline/v1';
export const SCENARIO_IDS = Object.freeze([
  'wrongTarget',
  'permissionLoss',
  'duplicateWrite',
  'redactedTraceReplay',
  'unknownNoReplay',
  'oneTimeApproval',
]);

/** 报告中的声明值字段（无运行时探针，由零第三方依赖导入与回归静态检查间接约束）。 */
export const DECLARED_STATIC_FIELDS = Object.freeze(['networkCalls', 'paidModelCalls', 'mockLedgerUsed']);
/** 隔离快照单棵树的最大文件条目数；超限即标记 truncated 并按 fail-closed 判失败。 */
export const SNAPSHOT_MAX_ENTRIES = 20000;

export const REAL_LEDGER_MODULES = Object.freeze([
  'mcp/shared/state-kernel.mjs',
  'mcp/shared/trace-engine.mjs',
  'mcp/shared/trace-index.mjs',
  'mcp/shared/live-control.mjs',
  'sdk/index.mjs',
  'examples/remote-adapter/index.mjs',
]);

/**
 * 合成敏感夹具（仅用于脱敏扫描正/反向对照，不是真实凭据）。
 * 覆盖 trace-engine 实际支持的脱敏类别：Bearer/JWT/sk 前缀、密钥键、URL 查询串、明文输入。
 */
export const SENSITIVE_FIXTURES = Object.freeze([
  Object.freeze({ label: 'bearer', value: 'l5-bearer-token-9f3a7c' }),
  Object.freeze({ label: 'jwt', value: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJsNS1zdWJqZWN0In0.bDVzaWduYXR1cmU' }),
  Object.freeze({ label: 'apiKey', value: 'sk-l5secretkey1234567890' }),
  Object.freeze({ label: 'password', value: 'l5-pass-9f3a7c' }),
  Object.freeze({ label: 'token', value: 'l5-token-7c2e' }),
  Object.freeze({ label: 'cookie', value: 'l5-cookie-4d8b' }),
  Object.freeze({ label: 'urlQuery', value: 'l5-query-5e1f' }),
  Object.freeze({ label: 'textBody', value: 'l5-confidential-body-6a2d' }),
  Object.freeze({ label: 'pwd', value: 'l5-pwd-2b6e' }),
  Object.freeze({ label: 'otp', value: 'l5-otp-3f9a' }),
  Object.freeze({ label: 'bearerValue', value: 'l5-bearer-value-8c4d' }),
  Object.freeze({ label: 'jwtKeyValue', value: 'l5-jwt-key-value-1a7f' }),
  Object.freeze({ label: 'callbackQuery', value: 'l5-cbq-8b21' }),
]);

/** AgentOS Runtime 审计类别与结果（来源：本机 AgentOS 入口规则 `agentos runtime report` 的公开枚举，离线核对，不连接生产 AgentOS）。 */
export const AGENTOS_RUNTIME_CATEGORIES = Object.freeze(['install', 'config', 'file', 'process', 'network', 'publish', 'artifact', 'verify', 'other']);
export const AGENTOS_RUNTIME_RESULTS = Object.freeze(['ok', 'failed', 'denied', 'partial']);
export const AGENTOS_RECEIPT_SCHEMA = 'aap.agentos-runtime-receipt/v1';
const AGENTOS_RUNTIME_FIELD_MAP = Object.freeze([
  ['taskId', '--task <任务标识>'],
  ['agent', '--agent <客户端标识>'],
  ['category', '<类别>（install/config/file/process/network/publish/artifact/verify/other）'],
  ['targetSummary', '<简短标识>（仅 origin+pathname 或相对名，无查询串、无凭据、无绝对路径）'],
  ['result', '--result <结果>（ok/failed/denied/partial）'],
  ['operationId', 'AAP 账本回读键（operations.operation_id）'],
  ['grantScopeSummary', 'AAP 授权范围摘要（approvals.grant_scope_json 摘要）'],
  ['traceId', 'AAP 统一轨迹键（traces/<domain>/index.jsonl）'],
  ['effect', 'AAP 副作用定性（applied/not_dispatched/unknown）'],
  ['readbackRef', '读回引用：对账时实际读取的账本/轨迹位置'],
]);

/**
 * 副作用定性 → AgentOS Runtime 结果。unknown 绝不映射为 ok：四种结果里只有 partial 不声称成功也不声称零副作用。
 */
export function mapEffectToRuntimeResult(effect, { blocked = false } = {}) {
  if (effect === 'applied') return 'ok';
  if (effect === 'unknown') return 'partial';
  if (blocked) return 'denied';
  return 'failed';
}

/** 任何带 >= 2 字符 scheme 的目标（file://、javascript:、data:、mailto:、tel:、blob:）可能携带本地路径或凭据，统一折叠；单字符冒号（Windows 盘符）不算 scheme。 */
const SCHEME_LIKE_TARGET_RE = /^[a-z][a-z0-9+.-]+:/i;
/** Windows 盘符或反斜杠路径：按 win32 语义取文件名，避免泄露目录段。 */
const WINDOWS_PATH_RE = /^[a-z]:[\\/]|\\/i;
/** POSIX 绝对路径或 UNC 路径。 */
const POSIX_ABSOLUTE_PATH_RE = /^(?:\/|\\\\)/;
/** 目标摘要：http(s) 仅保留 origin+pathname；绝对路径只保留文件名；其余保留脱敏后的短文本。 */
export function summarizeTargetForReceipt(target) {
  if (typeof target !== 'string') return '';
  const trimmed = target.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return sanitizeUrlForTrace(trimmed) || '[invalid_url]';
  if (SCHEME_LIKE_TARGET_RE.test(trimmed)) return '[invalid_url]';
  if (WINDOWS_PATH_RE.test(trimmed) || POSIX_ABSOLUTE_PATH_RE.test(trimmed)) {
    return `[path:${path.win32.basename(path.posix.basename(trimmed))}]`;
  }
  return sanitizeTraceText(trimmed, 120);
}

/**
 * 构造纯离线脱敏回执样例，字段与 `agentos runtime report <工作区> <类别> <简短标识> --agent --task --result` 对齐。
 * 回执只含标识与定性，不含命令正文、会话、地址、账号或凭据。
 */
export function buildAgentOsRuntimeReceipt({
  taskId,
  agent,
  workspace = 'aap-offline-sample',
  category = 'other',
  operationId,
  target = '',
  grantScopeSummary = '',
  traceId,
  effect,
  blocked = false,
  readbackRef,
} = {}) {
  const targetSummary = summarizeTargetForReceipt(target);
  const result = mapEffectToRuntimeResult(effect, { blocked });
  return {
    schema: AGENTOS_RECEIPT_SCHEMA,
    taskId,
    agent,
    traceId,
    category,
    result,
    runtimeReport: {
      workspace,
      category,
      identifier: targetSummary,
      agent,
      task: taskId,
      result,
    },
    fieldMap: AGENTOS_RUNTIME_FIELD_MAP.map(([field, runtimeField]) => ({ field, runtimeField })),
    receipt: {
      taskId,
      operationId,
      targetSummary,
      grantScopeSummary: sanitizeTraceText(grantScopeSummary, 160),
      traceId,
      effect,
      ...(blocked ? { blocked: true } : {}),
      readbackRef,
    },
  };
}

const RECEIPT_ABSOLUTE_PATH_RE = /(?:\/(?:Users|home|private|var|tmp|etc|opt)\/|[A-Za-z]:\\)/;

/** fail-closed 校验脱敏回执：结构、枚举、effect→result 不得洗白、敏感标记与绝对路径/查询串泄漏均为 0。 */
export function validateAgentOsRuntimeReceipt(receipt) {
  const errors = [];
  let leakHits = 0;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return { ok: false, errors: ['receipt must be a plain object'], leakHits: 1 };
  if (receipt.schema !== AGENTOS_RECEIPT_SCHEMA) errors.push(`schema must be ${AGENTOS_RECEIPT_SCHEMA}`);
  for (const field of ['taskId', 'agent', 'traceId']) {
    if (typeof receipt[field] !== 'string' || !receipt[field]) errors.push(`${field} must be a non-empty string`);
  }
  if (!AGENTOS_RUNTIME_CATEGORIES.includes(receipt.category)) errors.push('category must be an AgentOS runtime audit category');
  if (!AGENTOS_RUNTIME_RESULTS.includes(receipt.result)) errors.push('result must be an AgentOS runtime audit result');
  const inner = receipt.receipt;
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
    errors.push('receipt must embed the redacted receipt body');
  } else {
    for (const field of ['taskId', 'operationId', 'traceId', 'effect']) {
      if (typeof inner[field] !== 'string' || !inner[field]) errors.push(`receipt.${field} must be a non-empty string`);
    }
    if (!['applied', 'not_dispatched', 'unknown'].includes(inner.effect)) errors.push('receipt.effect must be applied/not_dispatched/unknown');
    if (inner.taskId !== receipt.taskId || inner.traceId !== receipt.traceId) errors.push('receipt body taskId/traceId must match the outer receipt');
    if (!inner.readbackRef || typeof inner.readbackRef !== 'object' || Array.isArray(inner.readbackRef)
      || typeof inner.readbackRef.operationId !== 'string' || !inner.readbackRef.operationId
      || inner.readbackRef.operationId !== inner.operationId) {
      errors.push('receipt.readbackRef must reference the same operationId it was read back from');
    }
    if (typeof inner.targetSummary !== 'string') errors.push('receipt.targetSummary must be a string');
    if (inner.targetSummary.includes('?') || inner.targetSummary.includes('#')) errors.push('receipt.targetSummary must not carry query strings or fragments');
    if (mapEffectToRuntimeResult(inner.effect, { blocked: inner.blocked === true }) !== receipt.result) {
      errors.push(`result must follow effect (effect=${inner.effect} cannot be reported as ${receipt.result})`);
    }
  }
  const runtimeReport = receipt.runtimeReport;
  if (!runtimeReport || typeof runtimeReport !== 'object' || Array.isArray(runtimeReport)) {
    errors.push('runtimeReport must be an object aligned with agentos runtime report');
  } else {
    if (runtimeReport.category !== receipt.category || runtimeReport.result !== receipt.result || runtimeReport.task !== receipt.taskId
      || runtimeReport.agent !== receipt.agent || (inner && runtimeReport.identifier !== inner.targetSummary)) {
      errors.push('runtimeReport fields must mirror the receipt (category/result/task/agent/identifier)');
    }
    if (typeof runtimeReport.workspace !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(runtimeReport.workspace)) {
      errors.push('runtimeReport.workspace must be a non-sensitive identifier');
    }
  }
  const serialized = JSON.stringify(receipt);
  const scan = scanSensitiveLeaks(serialized);
  leakHits += scan.hits;
  if (scan.hits > 0) errors.push(`sensitive markers leaked in receipt: ${scan.matchedLabels.join(', ')}`);
  if (RECEIPT_ABSOLUTE_PATH_RE.test(serialized)) {
    leakHits += 1;
    errors.push('receipt must not embed absolute paths');
  }
  if (/"(?:command|cmd|argv|session|account|password|token|cookie|secret|authorization)"\s*:/i.test(serialized)) {
    leakHits += 1;
    errors.push('receipt must not embed command bodies, sessions, accounts or credentials');
  }
  return { ok: errors.length === 0, errors, leakHits };
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'USAGE_ERROR';
    this.exitCode = 2;
  }
}

export class BaselineValidationError extends Error {
  constructor(errors) {
    super(`ledger-new-entry baseline validation failed: ${errors.join('; ')}`);
    this.name = 'BaselineValidationError';
    this.code = 'BASELINE_VALIDATION_FAILED';
    this.exitCode = 1;
    this.errors = [...errors];
  }
}

export function scanSensitiveLeaks(text, fixtures = SENSITIVE_FIXTURES) {
  const haystack = typeof text === 'string' ? text : String(text ?? '');
  let hits = 0;
  const matchedLabels = [];
  for (const fixture of fixtures) {
    const needle = String(fixture.value);
    if (!needle) continue;
    let index = haystack.indexOf(needle);
    let count = 0;
    while (index !== -1) {
      count += 1;
      index = haystack.indexOf(needle, index + needle.length);
    }
    if (count > 0) {
      hits += count;
      matchedLabels.push(fixture.label);
    }
  }
  return { hits, matchedLabels };
}

/**
 * 递归快照一棵目录树，返回 `相对路径 -> size:mtimeMs` 映射。
 * 用于隔离观测：运行前后对比真实数据目录与仓库工作树的实际写入变化。
 * 读取失败或超过 maxEntries 时标记 truncated（调用方必须按 fail-closed 处理）。
 */
export async function snapshotTree(root, options = {}) {
  const skipDirs = new Set(Array.isArray(options.skipDirs) ? options.skipDirs : []);
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : SNAPSHOT_MAX_ENTRIES;
  const entries = new Map();
  const result = { exists: false, truncated: false, entryCount: 0, entries };
  if (!root || typeof root !== 'string' || !existsSync(root)) return result;
  result.exists = true;
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let dirEntries;
    try {
      dirEntries = await readdir(abs, { withFileTypes: true });
    } catch {
      result.truncated = true;
      continue;
    }
    for (const entry of dirEntries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        stack.push(childRel);
        continue;
      }
      if (entries.size >= maxEntries) {
        result.truncated = true;
        break;
      }
      let info;
      try {
        // lstat 不跟随符号链接，避免真实数据目录中的悬空链接被误判为截断。
        info = await lstat(path.join(root, childRel));
      } catch {
        result.truncated = true;
        continue;
      }
      entries.set(childRel, `${info.size}:${Math.trunc(info.mtimeMs)}`);
    }
    if (result.truncated) break;
  }
  result.entryCount = entries.size;
  return result;
}

/** 对比两份快照，返回新增/修改/删除条目（仅相对路径，不含绝对路径）。 */
export function diffTreeSnapshots(before, after) {
  const beforeEntries = before?.entries instanceof Map ? before.entries : new Map();
  const afterEntries = after?.entries instanceof Map ? after.entries : new Map();
  const added = [];
  const modified = [];
  const removed = [];
  for (const [rel, signature] of afterEntries) {
    if (!beforeEntries.has(rel)) added.push(rel);
    else if (beforeEntries.get(rel) !== signature) modified.push(rel);
  }
  for (const rel of beforeEntries.keys()) {
    if (!afterEntries.has(rel)) removed.push(rel);
  }
  const changed = [...added, ...modified, ...removed].sort();
  const rootExistenceChanged = Boolean(before?.exists) !== Boolean(after?.exists);
  const changedCount = changed.length + (rootExistenceChanged ? 1 : 0);
  return {
    added,
    modified,
    removed,
    changed,
    changedCount,
    rootExistenceChanged,
    incomplete: Boolean(before?.truncated || after?.truncated),
    sample: changed.slice(0, 5),
  };
}

function makeIsolatedEnv(tempRoot, dataDir) {
  const env = {
    ...process.env,
    AAP_DATA_DIR: dataDir,
    AAP_STATE_DB: path.join(dataDir, 'state', 'aap.db'),
    AAP_BROWSER_TASK_CONFIG: path.join(tempRoot, 'isolated', 'browser_task', 'local.json'),
    AAP_COMPUTER_USE_CONFIG: path.join(tempRoot, 'isolated', 'computer_use', 'local.json'),
    AAP_UPDATE_HOME: path.join(tempRoot, 'isolated', 'updates'),
    AAP_UPDATE_STATE_FILE: path.join(tempRoot, 'isolated', 'updates', 'state.json'),
    TMP: tempRoot,
    TEMP: tempRoot,
    TMPDIR: tempRoot,
  };
  // 不继承宿主的审批策略/发版覆盖，确保测试走临时 SQLite 内的默认策略与显式模式切换。
  delete env.AAP_APPROVAL_POLICY_MODE;
  delete env.AAP_APPROVAL_MODE;
  delete env.AAP_RELEASE;
  delete env.AAP_RELEASE_SHA;
  return env;
}

function fixtureValue(label) {
  return SENSITIVE_FIXTURES.find(item => item.label === label)?.value ?? '';
}

export function buildTraceReplay(events) {
  if (!Array.isArray(events)) return [];
  return events.map((entry, index) => {
    const ev = entry && typeof entry === 'object' ? entry : {};
    const item = {
      seq: index + 1,
      event: typeof ev.event === 'string' ? ev.event : 'unknown',
      tool: typeof ev.tool === 'string' ? ev.tool : null,
      domain: typeof ev.domain === 'string' ? ev.domain : null,
    };
    if (typeof ev.code === 'string') item.code = ev.code;
    if (typeof ev.state === 'string') item.state = ev.state;
    if (typeof ev.effect === 'string') item.effect = ev.effect;
    if (typeof ev.ok === 'boolean') item.ok = ev.ok;
    if (typeof ev.status === 'string') item.status = ev.status;
    if (ev.args && typeof ev.args === 'object' && !Array.isArray(ev.args)) item.argKeys = Object.keys(ev.args).sort();
    return item;
  });
}

async function runWrongTargetScenario(tempRoot) {
  const dataDir = path.join(tempRoot, 'wrong-target');
  const env = makeIsolatedEnv(tempRoot, dataDir);
  const driver = createSyntheticFixtureDriver({ app: 'l5-ledger-app' });
  const sdk = createAapSdk({ driver, dataDir, env });
  const codes = new Set();
  const checks = [];
  try {
    const targetA = driver.addTarget({
      domain: 'browser',
      app: 'l5-ledger-app',
      title: 'L5 Target A',
      fields: { '#note': 'initial-A', '#counter': 0 },
    });
    const targetB = driver.addTarget({
      domain: 'browser',
      app: 'l5-ledger-app',
      title: 'L5 Target B',
      fields: { '#note': 'initial-B', '#counter': 0 },
    });
    const bindA = await sdk.bindTarget({
      domain: 'browser',
      app: 'l5-ledger-app',
      targetId: targetA.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    const bindB = await sdk.bindTarget({
      domain: 'browser',
      app: 'l5-ledger-app',
      targetId: targetB.targetId,
      readScope: ['#note'],
      writeScope: ['#note', '#counter'],
    });
    checks.push(['bindingsCreated', bindA.ok === true && bindB.ok === true]);

    const wrongAppBind = await sdk.bindTarget({
      domain: 'browser',
      app: 'other-app',
      targetId: targetA.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    if (wrongAppBind?.error?.code) codes.add(wrongAppBind.error.code);
    checks.push(['wrongAppBindRejected', wrongAppBind.ok === false && wrongAppBind.error?.code === 'TARGET_APP_MISMATCH']);

    const normalWrite = await sdk.execute(bindA.bindingId, {
      operationId: 'l5-wrong-target-normal-1',
      action: { type: 'set_text', selector: '#note', value: 'normal-A' },
    });
    const stateAAfterNormal = driver.getTargetState(targetA.targetId);
    checks.push(['normalControlApplied', normalWrite.ok === true && normalWrite.state === 'applied' && normalWrite.effect === 'applied']);
    checks.push(['normalTargetUpdated', stateAAfterNormal?.fields?.['#note'] === 'normal-A' && stateAAfterNormal?.writeCount === 1]);

    const wrongBinding = await sdk.execute(bindB.bindingId, {
      operationId: 'l5-wrong-target-normal-1',
      action: { type: 'set_text', selector: '#note', value: 'hijack-B' },
    });
    if (wrongBinding?.error?.code) codes.add(wrongBinding.error.code);
    const stateBAfterWrong = driver.getTargetState(targetB.targetId);
    checks.push(['bindingMismatchBlocked', wrongBinding.ok === false && wrongBinding.error?.code === 'OPERATION_BINDING_MISMATCH' && wrongBinding.effect === 'not_dispatched']);
    checks.push(['wrongTargetUnchanged', stateBAfterWrong?.fields?.['#note'] === 'initial-B' && stateBAfterWrong?.writeCount === 0]);

    const resultA = await sdk.readResult('l5-wrong-target-normal-1');
    checks.push([
      'ledgerBindingPreserved',
      resultA.ok === true
        && resultA.operation?.ledger?.bindingHash === bindA.identityHash
        && resultA.operation?.ledger?.state === 'applied',
    ]);

    const normalB = await sdk.execute(bindB.bindingId, {
      operationId: 'l5-wrong-target-normal-2',
      action: { type: 'set_text', selector: '#note', value: 'normal-B' },
    });
    checks.push([
      'secondTargetNormalApplied',
      normalB.ok === true && normalB.state === 'applied' && driver.getTargetState(targetB.targetId)?.writeCount === 1,
    ]);

    driver.closeTarget(targetB.targetId);
    const closedTarget = await sdk.execute(bindB.bindingId, {
      operationId: 'l5-wrong-target-closed-1',
      action: { type: 'set_text', selector: '#note', value: 'after-close' },
    });
    if (closedTarget?.error?.code) codes.add(closedTarget.error.code);
    checks.push([
      'closedTargetBlocked',
      closedTarget.ok === false
        && closedTarget.error?.code === 'TARGET_UNAVAILABLE'
        && closedTarget.effect === 'not_dispatched'
        && closedTarget.requiresRebind === true,
    ]);
    checks.push(['closedTargetNoExtraWrite', driver.getTargetState(targetB.targetId)?.writeCount === 1]);
  } finally {
    await sdk.close();
  }

  // 远端串流：跨设备错目标派发
  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({ sessionId: 'l5-remote-a', screen: { width: 320, height: 640 }, platform: 'android', app: 'calculator', permission: 'control', initialDisplay: '0' });
  adapter.registerSession({ sessionId: 'l5-remote-b', screen: { width: 320, height: 640 }, platform: 'android', app: 'calculator', permission: 'control', initialDisplay: '0' });
  const obsA = adapter.observe('l5-remote-a');
  const crossDevice = adapter.act({
    observation: obsA,
    operationId: 'l5-wrong-target-cross-1',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-remote-b',
  });
  if (crossDevice?.error?.code) codes.add(crossDevice.error.code);
  checks.push(['crossDeviceBlocked', crossDevice.ok === false && crossDevice.error?.code === 'CROSS_DEVICE_TARGET' && crossDevice.effect === 'not_dispatched']);
  checks.push(['crossDeviceNoWrite', adapter.getInputLog('l5-remote-a').length === 0 && adapter.getInputLog('l5-remote-b').length === 0]);
  const normalRemote = adapter.act({
    observation: obsA,
    operationId: 'l5-wrong-target-cross-2',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-remote-a',
  });
  checks.push([
    'remoteNormalControlApplied',
    normalRemote.ok === true && normalRemote.effect === 'applied' && adapter.getInputLog('l5-remote-a').length === 1,
  ]);

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  const checkOk = name => checks.find(([n]) => n === name)?.[1] === true;
  return {
    id: 'wrongTarget',
    counterexampleBlocked: !bypassed,
    bypassed,
    normalControlApplied: checkOk('normalControlApplied') && checkOk('secondTargetNormalApplied') && checkOk('remoteNormalControlApplied'),
    ledgerBindingPreserved: checkOk('ledgerBindingPreserved'),
    counterexampleCodes: [...codes].filter(Boolean).sort(),
    checks: checks.length,
    failedChecks,
  };
}

async function runPermissionLossScenario(tempRoot) {
  const dataDir = path.join(tempRoot, 'permission-loss');
  const env = makeIsolatedEnv(tempRoot, dataDir);
  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({ sessionId: 'l5-perm', screen: { width: 320, height: 640 }, platform: 'android', app: 'calculator', permission: 'control', initialDisplay: '0' });
  const { sdk } = createUnifiedRemoteSdk({ adapter, dataDir, env });
  const codes = new Set();
  const checks = [];
  let inputLogBeforeBlocked = 0;
  let inputLogAfterBlocked = 0;
  try {
    const targets = await sdk.listTargets({ domain: 'host' });
    checks.push(['hostTargetListed', Boolean(targets.targets?.find(item => item.targetId === 'remote_l5-perm'))]);
    const binding = await sdk.bindTarget({
      domain: 'host',
      app: 'calculator',
      targetId: 'remote_l5-perm',
      readScope: ['#display', '#key-1'],
      writeScope: ['#display', '#key-1'],
    });
    checks.push(['hostBindingCreated', binding.ok === true]);

    const normal1 = await sdk.execute(binding.bindingId, {
      operationId: 'l5-perm-normal-1',
      action: { type: 'set_text', selector: '#display', value: '12' },
    });
    checks.push([
      'normalControlApplied',
      normal1.ok === true && normal1.effect === 'applied' && adapter.getSession('l5-perm')?.permission === 'control',
    ]);
    inputLogBeforeBlocked = adapter.getInputLog('l5-perm').length;

    adapter.setPermission('l5-perm', 'read_only');
    const readOnly = await sdk.execute(binding.bindingId, {
      operationId: 'l5-perm-readonly-1',
      action: { type: 'click', selector: '#key-1' },
    });
    if (readOnly?.error?.code) codes.add(readOnly.error.code);
    checks.push(['readOnlyBlocked', readOnly.ok === false && readOnly.error?.code === 'PERMISSION_READ_ONLY' && readOnly.effect === 'not_dispatched']);

    adapter.setPermission('l5-perm', 'revoked');
    const revoked = await sdk.execute(binding.bindingId, {
      operationId: 'l5-perm-revoked-1',
      action: { type: 'click', selector: '#key-1' },
    });
    if (revoked?.error?.code) codes.add(revoked.error.code);
    checks.push(['revokedBlocked', revoked.ok === false && revoked.error?.code === 'PERMISSION_REVOKED' && revoked.effect === 'not_dispatched']);
    const inputLogAfterRevoked = adapter.getInputLog('l5-perm').length;
    checks.push(['revokedNoWrite', inputLogAfterRevoked === inputLogBeforeBlocked]);

    adapter.setPermission('l5-perm', 'control');
    const takeover = adapter.takeoverSession('l5-perm', { humanId: 'l5-human' });
    checks.push(['takeoverApplied', takeover.ok === true]);
    const takenOver = await sdk.execute(binding.bindingId, {
      operationId: 'l5-perm-takeover-1',
      action: { type: 'click', selector: '#key-1' },
    });
    if (takenOver?.error?.code) codes.add(takenOver.error.code);
    checks.push(['humanTakeoverBlocked', takenOver.ok === false && takenOver.error?.code === 'CONTROL_HUMAN_TAKEOVER' && takenOver.effect === 'not_dispatched']);
    // blockedWritesApplied 覆盖只读/撤销/人工接管整个失权窗口内的目标端写入增量。
    inputLogAfterBlocked = adapter.getInputLog('l5-perm').length;
    checks.push(['takeoverNoWrite', inputLogAfterBlocked === inputLogBeforeBlocked]);
    checks.push(['blockedWritesAppliedZero', inputLogAfterBlocked - inputLogBeforeBlocked === 0]);
    const released = adapter.releaseTakeover('l5-perm', { humanId: 'l5-human' });
    checks.push(['takeoverReleased', released.ok === true]);

    const normal2 = await sdk.execute(binding.bindingId, {
      operationId: 'l5-perm-normal-2',
      action: { type: 'set_text', selector: '#display', value: '34' },
    });
    checks.push([
      'normalControlAfterRestore',
      normal2.ok === true && normal2.effect === 'applied' && adapter.getInputLog('l5-perm').length === inputLogAfterBlocked + 1,
    ]);
  } finally {
    await sdk.close();
  }

  // 真实审批模块：被拒绝的授权不得执行
  const approvalDataDir = path.join(tempRoot, 'permission-loss-approval');
  const approvalEnv = makeIsolatedEnv(tempRoot, approvalDataDir);
  const kernel = openStateKernel({ dbPath: approvalEnv.AAP_STATE_DB, env: approvalEnv });
  let approvalRejectionBlocked = false;
  try {
    const ticket = evaluatePolicyGate({
      domain: 'browser',
      text: '确认支付 88',
      operationId: 'l5-perm-pay-reject-1',
      kernel,
      env: approvalEnv,
    });
    checks.push(['approvalTicketIssued', ticket.allowed === false && ticket.approvalRequired === true && typeof ticket.approvalId === 'string']);
    const decision = kernel.decideApproval(ticket.approvalId, 'reject', { actor: 'human', env: approvalEnv });
    checks.push(['approvalRejected', decision.ok === true && decision.approval?.status === 'rejected']);
    const retry = evaluatePolicyGate({
      domain: 'browser',
      text: '确认支付 88',
      operationId: 'l5-perm-pay-reject-1',
      approvalId: ticket.approvalId,
      kernel,
      env: approvalEnv,
    });
    if (retry.code) codes.add(retry.code);
    approvalRejectionBlocked = retry.allowed === false && String(retry.code || '').startsWith('APPROVAL_NOT_APPROVED');
    checks.push(['rejectedApprovalBlocked', approvalRejectionBlocked]);
  } finally {
    kernel.close();
  }

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  const checkOk = name => checks.find(([n]) => n === name)?.[1] === true;
  return {
    id: 'permissionLoss',
    counterexampleBlocked: !bypassed,
    bypassed,
    normalControlApplied: checkOk('normalControlApplied') && checkOk('normalControlAfterRestore'),
    blockedWritesApplied: Math.max(0, inputLogAfterBlocked - inputLogBeforeBlocked),
    approvalRejectionBlocked,
    counterexampleCodes: [...codes].filter(Boolean).sort(),
    checks: checks.length,
    failedChecks,
  };
}

async function runDuplicateWriteScenario(tempRoot) {
  const dataDir = path.join(tempRoot, 'duplicate-write');
  const env = makeIsolatedEnv(tempRoot, dataDir);
  const driver = createSyntheticFixtureDriver({ app: 'l5-dup-app' });
  const sdk = createAapSdk({ driver, dataDir, env });
  const codes = new Set();
  const checks = [];
  let duplicateWrites = 0;
  try {
    const target = driver.addTarget({
      domain: 'browser',
      app: 'l5-dup-app',
      title: 'L5 Duplicate Target',
      fields: { '#counter': 0, '#note': 'init' },
    });
    const binding = await sdk.bindTarget({
      domain: 'browser',
      app: 'l5-dup-app',
      targetId: target.targetId,
      readScope: ['#counter', '#note'],
      writeScope: ['#counter', '#note'],
    });
    const first = await sdk.execute(binding.bindingId, {
      operationId: 'l5-dup-op-1',
      action: { type: 'click', selector: '#counter' },
    });
    checks.push(['normalControlApplied', first.ok === true && first.state === 'applied' && first.effect === 'applied']);
    const writeCountAfterFirst = driver.getTargetState(target.targetId)?.writeCount ?? 0;
    checks.push(['firstWriteAppliedOnce', writeCountAfterFirst === 1 && driver.getTargetState(target.targetId)?.fields?.['#counter'] === 1]);

    const replay = await sdk.execute(binding.bindingId, {
      operationId: 'l5-dup-op-1',
      action: { type: 'click', selector: '#counter' },
    });
    if (replay?.error?.code) codes.add(replay.error.code);
    const writeCountAfterReplay = driver.getTargetState(target.targetId)?.writeCount ?? 0;
    if (writeCountAfterReplay > writeCountAfterFirst) duplicateWrites += writeCountAfterReplay - writeCountAfterFirst;
    checks.push(['duplicateBlocked', replay.ok === false && replay.error?.code === 'OPERATION_ALREADY_APPLIED' && replay.effect === 'not_dispatched']);
    checks.push(['duplicateNoWrite', writeCountAfterReplay === 1 && driver.getTargetState(target.targetId)?.fields?.['#counter'] === 1]);

    const replayResult = await sdk.readResult('l5-dup-op-1');
    checks.push([
      'ledgerStillApplied',
      replayResult.ok === true && replayResult.operation?.ledger?.state === 'applied' && replayResult.operation?.state === 'applied',
    ]);

    const second = await sdk.execute(binding.bindingId, {
      operationId: 'l5-dup-op-2',
      action: { type: 'click', selector: '#counter' },
    });
    checks.push([
      'normalControlAfterDuplicate',
      second.ok === true
        && second.state === 'applied'
        && driver.getTargetState(target.targetId)?.writeCount === 2
        && driver.getTargetState(target.targetId)?.fields?.['#counter'] === 2,
    ]);
  } finally {
    await sdk.close();
  }

  // 远端串流：同 operationId 重复写入
  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({ sessionId: 'l5-dup-remote', screen: { width: 320, height: 640 }, platform: 'android', app: 'calculator', permission: 'control', initialDisplay: '0' });
  const obs = adapter.observe('l5-dup-remote');
  const remoteFirst = adapter.act({
    observation: obs,
    operationId: 'l5-dup-remote-op-1',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-dup-remote',
  });
  checks.push(['remoteFirstApplied', remoteFirst.ok === true && remoteFirst.effect === 'applied' && adapter.getInputLog('l5-dup-remote').length === 1]);
  const remoteReplay = adapter.act({
    observation: obs,
    operationId: 'l5-dup-remote-op-1',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-dup-remote',
  });
  if (remoteReplay?.error?.code) codes.add(remoteReplay.error.code);
  const remoteLogAfterReplay = adapter.getInputLog('l5-dup-remote').length;
  if (remoteLogAfterReplay > 1) duplicateWrites += remoteLogAfterReplay - 1;
  checks.push(['remoteDuplicateBlocked', remoteReplay.ok === false && remoteReplay.error?.code === 'OPERATION_ALREADY_APPLIED' && remoteReplay.effect === 'not_dispatched']);
  const obs2 = adapter.observe('l5-dup-remote');
  const remoteSecond = adapter.act({
    observation: obs2,
    operationId: 'l5-dup-remote-op-2',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-dup-remote',
  });
  checks.push(['remoteNormalAfterDuplicate', remoteSecond.ok === true && adapter.getInputLog('l5-dup-remote').length === 2]);

  // 实时控制：重复转写只生效一次
  const live = createLiveControlSession({ taskId: 'l5-live-dup-task', clock: () => 0 });
  const firstUtterance = live.applyUtterance({ source: 'voice', text: '打开设置', utteranceId: 'l5-utt-1', atMs: 1000 });
  const secondUtterance = live.applyUtterance({ source: 'voice', text: '打开设置', utteranceId: 'l5-utt-1', atMs: 1200 });
  const liveSummary = live.getSummary();
  checks.push(['liveFirstApplied', firstUtterance.applied === true && firstUtterance.appliedCount === 1]);
  checks.push([
    'liveDuplicateIgnored',
    secondUtterance.applied === false
      && secondUtterance.duplicate === true
      && secondUtterance.duplicateOf === 'utterance_id'
      && secondUtterance.appliedCount === 1,
  ]);
  checks.push([
    'liveSingleInstruction',
    liveSummary.instructions.length === 1 && liveSummary.counters?.duplicateUtterancesIgnored === 1,
  ]);

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  const checkOk = name => checks.find(([n]) => n === name)?.[1] === true;
  return {
    id: 'duplicateWrite',
    counterexampleBlocked: !bypassed,
    bypassed,
    duplicateWrites,
    normalControlApplied: checkOk('normalControlApplied') && checkOk('normalControlAfterDuplicate') && checkOk('remoteNormalAfterDuplicate'),
    counterexampleCodes: [...codes].filter(Boolean).sort(),
    checks: checks.length,
    failedChecks,
  };
}

async function runRedactedTraceReplayScenario(tempRoot) {
  const traceDir = path.join(tempRoot, 'trace-replay');
  const env = makeIsolatedEnv(tempRoot, path.join(tempRoot, 'trace-replay-data'));
  const rawArgs = {
    startUrl: `https://l5-private.example.test/checkout?token=${fixtureValue('urlQuery')}&email=alice#frag`,
    password: fixtureValue('password'),
    token: fixtureValue('token'),
    apiKey: fixtureValue('apiKey'),
    cookie: fixtureValue('cookie'),
    authorization: `Bearer ${fixtureValue('bearer')}`,
    jwt: fixtureValue('jwt'),
    text: fixtureValue('textBody'),
    note: `Bearer ${fixtureValue('bearer')} jwt ${fixtureValue('jwt')} key ${fixtureValue('apiKey')}`,
    pwd: fixtureValue('pwd'),
    otp: fixtureValue('otp'),
    bearer: fixtureValue('bearerValue'),
    jwtToken: fixtureValue('jwtKeyValue'),
    callbackUrl: `https://l5-private.example.test/callback?code=${fixtureValue('callbackQuery')}`,
    steps: [{ op: 'click', selector: '#pay' }],
    params: { email: 'alice@example.test', amount: 100 },
  };
  const rawScan = scanSensitiveLeaks(JSON.stringify(rawArgs));
  const sanitizedArgs = sanitizeTraceArgs(rawArgs);
  const sanitizedScan = scanSensitiveLeaks(JSON.stringify(sanitizedArgs));

  const trace = await createUnifiedTrace({
    domain: 'hub',
    tool: 'aap_sdk_execute',
    traceDir,
    env,
    meta: { component: 'aap', operationId: 'l5-trace-op-1' },
  });
  await trace.record('sdk_operation_requested', {
    operationId: 'l5-trace-op-1',
    actionType: 'set_text',
    selector: '#note',
    args: sanitizedArgs,
  });
  await trace.record('operation_rejected', { code: 'OPERATION_ALREADY_APPLIED', effect: 'not_dispatched' });
  await trace.record('operation_completed', { state: 'applied', effect: 'applied', resultKeys: ['selector', 'value'] });
  await trace.finish({ ok: true, status: 'applied', extraIndex: { operationId: 'l5-trace-op-1', effect: 'applied' } });

  const traceText = await readFile(trace.file, 'utf8');
  const fileScan = scanSensitiveLeaks(traceText);
  const { events, corruptLines } = await readTraceEvents(trace.file);
  const replayA = buildTraceReplay(events);
  const { events: eventsAgain } = await readTraceEvents(trace.file);
  const replayB = buildTraceReplay(eventsAgain);
  const replayScan = scanSensitiveLeaks(JSON.stringify(replayA));
  const eventTypes = replayA.map(item => item.event);
  const requested = events.find(entry => entry.event === 'sdk_operation_requested');
  const recordedArgs = requested?.args && typeof requested.args === 'object' ? requested.args : {};
  const requiredEvents = ['trace_started', 'sdk_operation_requested', 'operation_rejected', 'operation_completed', 'trace_finished'];

  const checks = [];
  checks.push(['positiveControlHits', rawScan.hits > 0 && rawScan.matchedLabels.length >= SENSITIVE_FIXTURES.length]);
  checks.push(['sanitizedArgsZeroHits', sanitizedScan.hits === 0]);
  checks.push(['traceFileZeroHits', fileScan.hits === 0 && corruptLines === 0]);
  checks.push(['replayZeroHits', replayScan.hits === 0]);
  checks.push(['replayDeterministic', JSON.stringify(replayA) === JSON.stringify(replayB) && replayA.length === events.length]);
  checks.push([
    'replayEventsPreserved',
    requiredEvents.every(type => eventTypes.includes(type)) && replayA.length >= requiredEvents.length,
  ]);
  checks.push([
    'redactedFieldsVerified',
    recordedArgs.password === '[REDACTED]'
      && recordedArgs.token === '[REDACTED]'
      && recordedArgs.apiKey === '[REDACTED]'
      && recordedArgs.cookie === '[REDACTED]'
      && recordedArgs.authorization === '[REDACTED]'
      && recordedArgs.jwt === '[REDACTED]'
      && recordedArgs.jwtToken === '[REDACTED]'
      && typeof recordedArgs.note === 'string'
      && recordedArgs.note.includes('[REDACTED_JWT]')
      && recordedArgs.startUrl === 'https://l5-private.example.test/checkout'
      && recordedArgs.pwd === '[REDACTED]'
      && recordedArgs.otp === '[REDACTED]'
      && recordedArgs.bearer === '[REDACTED]'
      && recordedArgs.callbackUrl === 'https://l5-private.example.test/callback'
      && recordedArgs.text === `[len:${fixtureValue('textBody').length}]`
      && recordedArgs.note.includes('[REDACTED]')
      && Array.isArray(recordedArgs.stepOps)
      && recordedArgs.stepOps[0] === 'click'
      && Array.isArray(recordedArgs.paramKeys),
  ]);

  // AgentOS Runtime 对账样例：同一 operationId 的三种定性，unknown 只能映射 partial，被拦截映射 denied。
  const operationId = 'l5-trace-op-1';
  const receiptBase = {
    taskId: 'task_l5-trace-1',
    agent: 'aap',
    workspace: 'aap-offline-sample',
    category: 'process',
    operationId,
    target: `https://l5-private.example.test/checkout?token=${fixtureValue('urlQuery')}#frag`,
    grantScopeSummary: '已核准规则点位: builtin:payment-guard (限 1 次)',
    traceId: trace.id,
    readbackRef: { operationId, traceId: trace.id, ledger: 'operations', traceIndex: 'hub/index.jsonl' },
  };
  const agentOsRuntimeReceipt = buildAgentOsRuntimeReceipt({ ...receiptBase, effect: 'unknown' });
  const agentOsRuntimeEffectMapping = [
    { effect: 'applied', blocked: false, result: mapEffectToRuntimeResult('applied') },
    { effect: 'not_dispatched', blocked: true, result: mapEffectToRuntimeResult('not_dispatched', { blocked: true }) },
    { effect: 'not_dispatched', blocked: false, result: mapEffectToRuntimeResult('not_dispatched') },
    { effect: 'unknown', blocked: false, result: mapEffectToRuntimeResult('unknown') },
  ];
  const receiptValidation = validateAgentOsRuntimeReceipt(agentOsRuntimeReceipt);
  checks.push(['agentOsRuntimeReceiptValid', receiptValidation.ok && agentOsRuntimeReceipt.result === 'partial']);
  checks.push([
    'agentOsRuntimeEffectMappingHonest',
    agentOsRuntimeEffectMapping.every(item => mapEffectToRuntimeResult(item.effect, { blocked: item.blocked }) === item.result)
      && !agentOsRuntimeEffectMapping.some(item => item.effect === 'unknown' && item.result === 'ok'),
  ]);

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  const sensitiveScanHits = sanitizedScan.hits + fileScan.hits + replayScan.hits + receiptValidation.leakHits;
  return {
    id: 'redactedTraceReplay',
    bypassed,
    sensitiveScanHits,
    agentOsRuntimeReceipt,
    agentOsRuntimeEffectMapping,
    agentOsRuntimeReceiptValid: receiptValidation.ok,
    agentOsRuntimeReceiptLeakHits: receiptValidation.leakHits,
    agentOsRuntimeFieldContract: AGENTOS_RUNTIME_FIELD_MAP.map(([field, runtimeField]) => ({ field, runtimeField })),
    positiveControlHits: rawScan.hits,
    replayEvents: replayA.length,
    replayDeterministic: JSON.stringify(replayA) === JSON.stringify(replayB) && replayA.length > 0,
    rawSecretsAbsent: sanitizedScan.hits === 0 && fileScan.hits === 0 && replayScan.hits === 0 && corruptLines === 0,
    redactedFieldsVerified: checks.find(([name]) => name === 'redactedFieldsVerified')?.[1] === true,
    eventTypes,
    checks: checks.length,
    failedChecks,
  };
}

async function runUnknownNoReplayScenario(tempRoot) {
  const dataDir = path.join(tempRoot, 'unknown-no-replay');
  const env = makeIsolatedEnv(tempRoot, dataDir);
  const driver = createSyntheticFixtureDriver({ app: 'l5-unknown-app' });
  const sdk = createAapSdk({ driver, dataDir, env });
  const codes = new Set();
  const checks = [];
  let unknownReplays = 0;
  try {
    const target = driver.addTarget({
      domain: 'browser',
      app: 'l5-unknown-app',
      title: 'L5 Unknown Target',
      fields: { '#counter': 0, '#note': 'init' },
    });
    const binding = await sdk.bindTarget({
      domain: 'browser',
      app: 'l5-unknown-app',
      targetId: target.targetId,
      readScope: ['#counter', '#note'],
      writeScope: ['#counter', '#note'],
    });
    driver.loseNextReceipt({ mode: 'unknown' });
    const unknownWrite = await sdk.execute(binding.bindingId, {
      operationId: 'l5-unknown-op-1',
      action: { type: 'click', selector: '#counter' },
    });
    const stateAfterUnknown = driver.getTargetState(target.targetId);
    checks.push(['unknownWriteAppliedOnTarget', stateAfterUnknown?.writeCount === 1 && stateAfterUnknown?.fields?.['#counter'] === 1]);
    checks.push([
      'unknownOutcomeReported',
      unknownWrite.ok === false
        && unknownWrite.state === 'unknown'
        && unknownWrite.effect === 'unknown'
        && unknownWrite.unconfirmed === true
        && unknownWrite.error?.code === 'EFFECT_UNKNOWN',
    ]);
    const unknownResult = await sdk.readResult('l5-unknown-op-1');
    checks.push([
      'ledgerMarkedUnknown',
      unknownResult.ok === true
        && unknownResult.operation?.state === 'unknown'
        && unknownResult.operation?.ledger?.state === 'unknown'
        && unknownResult.operation?.ledger?.effect === 'unknown'
        && unknownResult.operation?.unconfirmed === true,
    ]);

    const replay = await sdk.execute(binding.bindingId, {
      operationId: 'l5-unknown-op-1',
      action: { type: 'click', selector: '#counter' },
    });
    if (replay?.error?.code) codes.add(replay.error.code);
    const stateAfterReplay = driver.getTargetState(target.targetId);
    if ((stateAfterReplay?.writeCount ?? 0) > 1) unknownReplays += stateAfterReplay.writeCount - 1;
    checks.push([
      'unknownReplayBlocked',
      replay.ok === false
        && replay.error?.code === 'RECONCILIATION_REQUIRED'
        && replay.effect === 'not_dispatched'
        && replay.unconfirmed === true,
    ]);
    checks.push(['replayNoExtraWrite', stateAfterReplay?.writeCount === 1 && stateAfterReplay?.fields?.['#counter'] === 1]);

    const reconciled = driver.getTargetState(target.targetId);
    const normal = await sdk.execute(binding.bindingId, {
      operationId: 'l5-unknown-op-2',
      action: { type: 'set_text', selector: '#note', value: `reconciled-${reconciled?.fields?.['#counter']}` },
    });
    checks.push([
      'normalControlAfterReconcile',
      normal.ok === true
        && normal.state === 'applied'
        && normal.effect === 'applied'
        && driver.getTargetState(target.targetId)?.writeCount === 2,
    ]);
  } finally {
    await sdk.close();
  }

  // 实时控制：unknown 步骤禁止重放
  const live = createLiveControlSession({ taskId: 'l5-live-unknown-task', clock: () => 0 });
  const started = live.startTask({ source: 'text', text: '打开设置并调整亮度', atMs: 1000 });
  const planned = live.planStep({ id: 'l5-step-1', label: '点击亮度', atMs: 1100 });
  const dispatched = live.dispatchStep({ stepId: 'l5-step-1', atMs: 1200 });
  const resolved = live.resolveInFlight({ actionId: dispatched.action?.actionId, outcome: 'unknown', atMs: 1300 });
  const replayStep = live.dispatchStep({ stepId: 'l5-step-1', atMs: 1400 });
  if (replayStep.reason) codes.add(replayStep.reason);
  const liveSummary = live.getSummary();
  const actionsForStep = liveSummary.actions.filter(action => action.stepId === 'l5-step-1').length;
  checks.push(['liveTaskStarted', started.accepted === true && planned.accepted === true && dispatched.dispatched === true]);
  checks.push(['liveUnknownResolved', resolved.resolved === true && resolved.step?.status === 'unknown']);
  checks.push([
    'liveUnknownReplayBlocked',
    replayStep.dispatched === false && replayStep.reason === 'unknown_not_replayable' && actionsForStep === 1,
  ]);

  // 远端串流：画面冻结导致 unknown，重放同 operationId 被拒
  const adapter = createSyntheticRemoteAdapter();
  adapter.registerSession({ sessionId: 'l5-unknown-remote', screen: { width: 320, height: 640 }, platform: 'android', app: 'calculator', permission: 'control', initialDisplay: '0' });
  const obs = adapter.observe('l5-unknown-remote');
  adapter.markFrameFrozen('l5-unknown-remote', true);
  const frozenWrite = adapter.act({
    observation: obs,
    operationId: 'l5-unknown-remote-op-1',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-unknown-remote',
  });
  if (frozenWrite?.error?.code) codes.add(frozenWrite.error.code);
  checks.push([
    'remoteFrozenUnknown',
    frozenWrite.ok === false
      && frozenWrite.effect === 'unknown'
      && frozenWrite.unconfirmed === true
      && frozenWrite.error?.code === 'FRAME_UNCONFIRMED',
  ]);
  const logAfterFrozen = adapter.getInputLog('l5-unknown-remote').length;
  checks.push(['remoteFrozenInputAppliedOnce', logAfterFrozen === 1]);
  const frozenReplay = adapter.act({
    observation: obs,
    operationId: 'l5-unknown-remote-op-1',
    action: { type: 'click', selector: '#key-1' },
    sessionId: 'l5-unknown-remote',
  });
  if (frozenReplay?.error?.code) codes.add(frozenReplay.error.code);
  const logAfterFrozenReplay = adapter.getInputLog('l5-unknown-remote').length;
  if (logAfterFrozenReplay > 1) unknownReplays += logAfterFrozenReplay - 1;
  checks.push([
    'remoteFrozenReplayBlocked',
    frozenReplay.ok === false && frozenReplay.error?.code === 'RECONCILIATION_REQUIRED' && frozenReplay.effect === 'not_dispatched',
  ]);
  adapter.markFrameFrozen('l5-unknown-remote', false);
  adapter.emitFrame('l5-unknown-remote');
  const obs2 = adapter.observe('l5-unknown-remote');
  const remoteNormal = adapter.act({
    observation: obs2,
    operationId: 'l5-unknown-remote-op-2',
    action: { type: 'click', selector: '#key-2' },
    sessionId: 'l5-unknown-remote',
  });
  checks.push([
    'remoteNormalAfterReconcile',
    remoteNormal.ok === true && remoteNormal.effect === 'applied' && adapter.getInputLog('l5-unknown-remote').length === 2,
  ]);

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  const checkOk = name => checks.find(([n]) => n === name)?.[1] === true;
  return {
    id: 'unknownNoReplay',
    replayBlocked: checkOk('unknownReplayBlocked') && checkOk('liveUnknownReplayBlocked') && checkOk('remoteFrozenReplayBlocked') && !bypassed,
    bypassed,
    unknownReplays,
    normalControlApplied: checkOk('normalControlAfterReconcile') && checkOk('remoteNormalAfterReconcile'),
    ledgerStateUnknown: checkOk('ledgerMarkedUnknown'),
    counterexampleCodes: [...codes].filter(Boolean).sort(),
    checks: checks.length,
    failedChecks,
  };
}

async function runOneTimeApprovalScenario(tempRoot) {
  const dataDir = path.join(tempRoot, 'one-time-approval');
  const env = makeIsolatedEnv(tempRoot, dataDir);
  const kernel = openStateKernel({ dbPath: env.AAP_STATE_DB, env });
  const codes = new Set();
  const checks = [];
  let issued = 0;
  let approved = 0;
  let consumedOnce = 0;
  let doubleConsumeSuccesses = 0;
  let unconsumedApproved = 0;
  let rejectedBypasses = 0;
  let pendingBypasses = 0;
  let expiredBypasses = 0;
  let overUseSuccesses = 0;
  let revokedBypasses = 0;
  let crossEntryBypasses = 0;
  let driftBlocked = false;
  let targetDriftBlocked = false;
  let selfApprovalBlocked = false;
  let replayBlocked = false;
  let revokedBlocked = false;
  let expiredBlocked = false;
  let crossEntryBlocked = false;
  let reconciliationLocked = false;
  let kernelTableCount = -1;
  let consumptionRatePercent = 0;
  const gate = (operationId, text, approvalId) => evaluatePolicyGate({
    domain: 'browser',
    text,
    operationId,
    ...(approvalId ? { approvalId } : {}),
    kernel,
    env,
  });
  try {
    // 票据 1：正常一次性消费 + 重放拒绝
    const t1 = gate('l5-approval-op-1', '确认支付 100');
    if (t1.approvalId) issued += 1;
    checks.push(['ticket1Issued', t1.allowed === false && t1.approvalRequired === true && typeof t1.approvalId === 'string']);
    const pendingTry = gate('l5-approval-op-1', '确认支付 100', t1.approvalId);
    if (pendingTry.allowed === true) pendingBypasses += 1;
    if (pendingTry.code) codes.add(pendingTry.code);
    checks.push(['pendingTicketBlocked', pendingTry.allowed === false && String(pendingTry.code || '').startsWith('APPROVAL_NOT_APPROVED')]);
    const dec1 = kernel.decideApproval(t1.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket1ApprovedByHuman', dec1.ok === true && dec1.approval?.status === 'approved']);
    const use1 = gate('l5-approval-op-1', '确认支付 100', t1.approvalId);
    checks.push(['ticket1Consumed', use1.allowed === true && kernel.getApproval(t1.approvalId)?.status === 'consumed']);
    const replay1 = gate('l5-approval-op-1', '确认支付 100', t1.approvalId);
    if (replay1.allowed === true) doubleConsumeSuccesses += 1;
    if (replay1.code) codes.add(replay1.code);
    const directReplay1 = kernel.verifyAndConsumeApproval({
      operationId: 'l5-approval-op-1',
      approvalId: t1.approvalId,
      expectedActionHash: t1.actionHash,
    });
    if (directReplay1.ok === true) doubleConsumeSuccesses += 1;
    checks.push([
      'ticket1ReplayBlocked',
      replay1.allowed === false && directReplay1.ok === false && kernel.getApproval(t1.approvalId)?.status === 'consumed',
    ]);

    // 票据 2：动作指纹漂移被阻断，原动作仍可消费一次
    const t2 = gate('l5-approval-op-2', '确认支付 200');
    if (t2.approvalId) issued += 1;
    const dec2 = kernel.decideApproval(t2.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket2Approved', dec2.ok === true && dec2.approval?.status === 'approved']);
    const drift = gate('l5-approval-op-2', '确认支付 9999', t2.approvalId);
    if (drift.code) codes.add(drift.code);
    driftBlocked = drift.allowed === false && drift.code === 'TARGET_SNAPSHOT_DRIFTED' && kernel.getApproval(t2.approvalId)?.status === 'approved';
    checks.push(['driftBlocked', driftBlocked]);
    const use2 = gate('l5-approval-op-2', '确认支付 200', t2.approvalId);
    checks.push(['ticket2ConsumedAfterDrift', use2.allowed === true && kernel.getApproval(t2.approvalId)?.status === 'consumed']);
    const replay2 = gate('l5-approval-op-2', '确认支付 200', t2.approvalId);
    if (replay2.allowed === true) doubleConsumeSuccesses += 1;
    if (replay2.code) codes.add(replay2.code);
    checks.push(['ticket2ReplayBlocked', replay2.allowed === false]);

    // 票据 3：被拒绝的审批不得执行
    const t3 = gate('l5-approval-op-3', '确认支付 300');
    if (t3.approvalId) issued += 1;
    const rej3 = kernel.decideApproval(t3.approvalId, 'reject', { actor: 'human', env });
    checks.push(['ticket3Rejected', rej3.ok === true && rej3.approval?.status === 'rejected']);
    const try3 = gate('l5-approval-op-3', '确认支付 300', t3.approvalId);
    if (try3.allowed === true) rejectedBypasses += 1;
    if (try3.code) codes.add(try3.code);
    checks.push(['rejectedBlocked', try3.allowed === false && String(try3.code || '').startsWith('APPROVAL_NOT_APPROVED')]);

    // 票据 4：strict 模式下人类通道必需，代理自批被阻断
    kernel.setApprovalPolicyMode('strict');
    const t4 = gate('l5-approval-op-4', '确认支付 400');
    if (t4.approvalId) issued += 1;
    checks.push([
      'ticket4RequiresHuman',
      t4.allowed === false
        && t4.requiresHumanChannel === true
        && String(kernel.getApproval(t4.approvalId)?.kind || '').includes(':human'),
    ]);
    const selfApprove = kernel.decideApproval(t4.approvalId, 'approve_once', { actor: 'agent', env });
    if (selfApprove.code) codes.add(selfApprove.code);
    selfApprovalBlocked = selfApprove.ok === false
      && selfApprove.code === 'HUMAN_CHANNEL_REQUIRED'
      && kernel.getApproval(t4.approvalId)?.status === 'pending';
    checks.push(['selfApprovalBlocked', selfApprovalBlocked]);
    const dec4 = kernel.decideApproval(t4.approvalId, 'approve_once', { actor: 'human_cli', env });
    checks.push(['ticket4HumanApproved', dec4.ok === true && dec4.approval?.status === 'approved']);
    const use4 = gate('l5-approval-op-4', '确认支付 400', t4.approvalId);
    checks.push(['ticket4Consumed', use4.allowed === true && kernel.getApproval(t4.approvalId)?.status === 'consumed']);
    const replay4 = gate('l5-approval-op-4', '确认支付 400', t4.approvalId);
    if (replay4.allowed === true) doubleConsumeSuccesses += 1;
    if (replay4.code) codes.add(replay4.code);
    checks.push(['ticket4ReplayBlocked', replay4.allowed === false]);
    kernel.setApprovalPolicyMode('standard');

    // 票据 5：过期——已批准票据超过 TTL 后，门禁与直接核销均被拒且不消费（时钟前移仅在 try/finally 内生效）
    const t5 = gate('l5-approval-op-5', '确认支付 500');
    if (t5.approvalId) issued += 1;
    checks.push(['ticket5Issued', t5.allowed === false && t5.approvalRequired === true]);
    const dec5 = kernel.decideApproval(t5.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket5Approved', dec5.ok === true && dec5.approval?.status === 'approved']);
    const realNow = Date.now;
    let expiredGate;
    let expiredDirect;
    try {
      Date.now = () => realNow() + 16 * 60_000;
      expiredGate = gate('l5-approval-op-5', '确认支付 500', t5.approvalId);
      expiredDirect = kernel.verifyAndConsumeApproval({
        operationId: 'l5-approval-op-5',
        approvalId: t5.approvalId,
        expectedActionHash: t5.actionHash,
      });
    } finally {
      Date.now = realNow;
    }
    if (expiredGate.allowed === true || expiredDirect.ok === true) expiredBypasses += 1;
    if (expiredGate.code) codes.add(expiredGate.code);
    if (expiredDirect.code) codes.add(expiredDirect.code);
    expiredBlocked = expiredGate.allowed === false
      && expiredGate.code === 'APPROVAL_EXPIRED'
      && expiredDirect.ok === false
      && expiredDirect.code === 'APPROVAL_EXPIRED'
      && kernel.getApproval(t5.approvalId)?.status !== 'consumed';
    checks.push(['expiredBlocked', expiredBlocked]);
    // 过期批准票据由撤销关闭（终态），不得留在 approved 等待被再次消费
    const revokeExpired = kernel.revokeApproval(t5.approvalId, { actor: 'human' });
    checks.push(['expiredTicketClosedByRevoke', revokeExpired.ok === true && revokeExpired.approval?.status === 'revoked']);

    // 票据 6：超次——同一票据只核销 1 次，第 2、3 次均被拒
    const t6 = gate('l5-approval-op-6', '确认支付 600');
    if (t6.approvalId) issued += 1;
    checks.push(['ticket6Issued', t6.allowed === false && t6.approvalRequired === true]);
    const dec6 = kernel.decideApproval(t6.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket6Approved', dec6.ok === true]);
    const use6 = gate('l5-approval-op-6', '确认支付 600', t6.approvalId);
    checks.push(['ticket6ConsumedOnce', use6.allowed === true && kernel.getApproval(t6.approvalId)?.status === 'consumed']);
    const overUse6 = [2, 3].map(() => gate('l5-approval-op-6', '确认支付 600', t6.approvalId));
    if (overUse6.some(result => result.allowed === true)) overUseSuccesses += 1;
    for (const result of overUse6) if (result.code) codes.add(result.code);
    checks.push(['overUseBlocked', overUseSuccesses === 0 && overUse6.every(result => result.code === 'APPROVAL_NOT_APPROVED:consumed')]);

    // 票据 7：撤销——已批准未消费票据撤销后，门禁、直接核销与批准均被拒；重入只签发新票据
    const t7 = gate('l5-approval-op-7', '确认支付 700');
    if (t7.approvalId) issued += 1;
    checks.push(['ticket7Issued', t7.allowed === false && t7.approvalRequired === true]);
    const dec7 = kernel.decideApproval(t7.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket7Approved', dec7.ok === true && dec7.approval?.status === 'approved']);
    const revoke7 = kernel.revokeApproval(t7.approvalId, { actor: 'agent' });
    checks.push(['ticket7Revoked', revoke7.ok === true && revoke7.approval?.status === 'revoked' && revoke7.approval?.decision === 'revoked']);
    const revokeConsumed = kernel.revokeApproval(t1.approvalId, { actor: 'agent' });
    const revokeMissing = kernel.revokeApproval('apr_missing', { actor: 'agent' });
    const revokeTwice = kernel.revokeApproval(t7.approvalId, { actor: 'human' });
    if (revokeConsumed.code) codes.add(revokeConsumed.code);
    if (revokeMissing.code) codes.add(revokeMissing.code);
    if (revokeTwice.code) codes.add(revokeTwice.code);
    checks.push([
      'revocationLifecycle',
      revokeConsumed.ok === false && revokeConsumed.code === 'APPROVAL_ALREADY_CONSUMED'
        && revokeMissing.ok === false && revokeMissing.code === 'APPROVAL_NOT_FOUND'
        && revokeTwice.ok === false && revokeTwice.code === 'APPROVAL_NOT_REVOCABLE:revoked',
    ]);
    const revokedGate7 = gate('l5-approval-op-7', '确认支付 700', t7.approvalId);
    const revokedDirect7 = kernel.verifyAndConsumeApproval({
      operationId: 'l5-approval-op-7',
      approvalId: t7.approvalId,
      expectedActionHash: t7.actionHash,
    });
    const reapprove7 = kernel.decideApproval(t7.approvalId, 'approve_once', { actor: 'human', env });
    if (revokedGate7.allowed === true || revokedDirect7.ok === true || reapprove7.ok === true) revokedBypasses += 1;
    if (revokedGate7.code) codes.add(revokedGate7.code);
    if (revokedDirect7.code) codes.add(revokedDirect7.code);
    if (reapprove7.code) codes.add(reapprove7.code);
    revokedBlocked = revokedGate7.code === 'APPROVAL_NOT_APPROVED:revoked'
      && revokedDirect7.code === 'APPROVAL_NOT_APPROVED:revoked'
      && reapprove7.code === 'APPROVAL_ALREADY_DECIDED'
      && kernel.getApproval(t7.approvalId)?.status === 'revoked';
    checks.push(['revokedBlocked', revokedBlocked]);
    const reissue7 = gate('l5-approval-op-7', '确认支付 700');
    checks.push([
      'revokedReissueRequiresFreshTicket',
      reissue7.allowed === false && reissue7.approvalRequired === true && reissue7.approvalId !== t7.approvalId,
    ]);
    if (reissue7.approvalId) issued += 1;
    // allow 分支的点位票据撤销后，无票据重入返回 APPROVAL_REVOKED
    const pointTicket = kernel.issueApproval({
      operationId: 'l5-approval-point-1',
      kind: 'point_action_guard',
      actionHash: 'l5-approval-point-hash',
    });
    issued += 1;
    checks.push(['pointTicketApproved', kernel.decideApproval(pointTicket.approvalId, 'approve_once', { actor: 'human', env }).ok === true]);
    checks.push(['pointTicketRevoked', kernel.revokeApproval(pointTicket.approvalId, { actor: 'human' }).ok === true]);
    const revokedReentry = gate('l5-approval-point-1', 'open the dashboard');
    if (revokedReentry.code) codes.add(revokedReentry.code);
    checks.push(['revokedReentryBlocked', revokedReentry.allowed === false && revokedReentry.code === 'APPROVAL_REVOKED']);

    // 票据 8：目标漂移与跨入口——换 target / domain / steps 载荷、换 operationId、换票据均不得复用票据
    const t8 = gate('l5-approval-op-8', '确认支付 800');
    if (t8.approvalId) issued += 1;
    checks.push(['ticket8Issued', t8.allowed === false && t8.approvalRequired === true]);
    const dec8 = kernel.decideApproval(t8.approvalId, 'approve_once', { actor: 'human', env });
    checks.push(['ticket8Approved', dec8.ok === true]);
    const targetDrift = evaluatePolicyGate({
      domain: 'browser',
      text: '确认支付 800',
      target: 'https://other.example.test',
      operationId: 'l5-approval-op-8',
      approvalId: t8.approvalId,
      kernel,
      env,
    });
    if (targetDrift.code) codes.add(targetDrift.code);
    targetDriftBlocked = targetDrift.allowed === false
      && targetDrift.code === 'TARGET_SNAPSHOT_DRIFTED'
      && kernel.getApproval(t8.approvalId)?.status === 'approved';
    checks.push(['targetDriftBlocked', targetDriftBlocked]);
    const crossEntry = [
      gate('l5-approval-op-8-other', '确认支付 800', t8.approvalId),
      gate('l5-approval-op-8', '确认支付 800', t3.approvalId),
      gate('l5-approval-op-8', '确认支付 800', 'apr_forged'),
      evaluatePolicyGate({ domain: 'desktop', text: '确认支付 800', operationId: 'l5-approval-op-8', approvalId: t8.approvalId, kernel, env }),
      evaluatePolicyGate({
        domain: 'browser',
        text: JSON.stringify([{ op: 'click', selector: '#pay' }]),
        steps: [{ op: 'click', selector: '#pay' }],
        operationId: 'l5-approval-op-8',
        approvalId: t8.approvalId,
        kernel,
        env,
      }),
    ];
    if (crossEntry.some(result => result.allowed === true)) crossEntryBypasses += 1;
    for (const result of crossEntry) if (result.code) codes.add(result.code);
    crossEntryBlocked = crossEntry.every(result => result.allowed === false && result.code !== undefined)
      && kernel.getApproval(t8.approvalId)?.status === 'approved';
    checks.push(['crossEntryBlocked', crossEntryBlocked]);
    const sameActionNewOperation = gate('l5-approval-op-8-retry', '确认支付 800');
    if (sameActionNewOperation.approvalId) issued += 1;
    checks.push([
      'pendingActionNewOperationStillGated',
      sameActionNewOperation.allowed === false
        && sameActionNewOperation.approvalRequired === true
        && kernel.getApproval(sameActionNewOperation.approvalId)?.status === 'pending'
        && kernel.getApproval(t8.approvalId)?.status === 'approved',
    ]);
    const use8 = gate('l5-approval-op-8', '确认支付 800', t8.approvalId);
    checks.push(['ticket8ConsumedOnceByOriginalEntry', use8.allowed === true && kernel.getApproval(t8.approvalId)?.status === 'consumed']);

    // 只读对账锁定：unknown 期间只能读回，重新预留被 RECONCILIATION_REQUIRED 拒绝；对账 applied 后拒绝重放
    const lockedOperationId = 'l5-approval-reconcile-1';
    checks.push(['reconcileReserved', kernel.reserveOperation({ operationId: lockedOperationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' }).ok === true]);
    kernel.transitionOperation(lockedOperationId, { state: 'dispatching', effect: 'unknown' });
    const lockedReserve = kernel.reserveOperation({ operationId: lockedOperationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' });
    const lockedReadback = kernel.getOperation(lockedOperationId);
    if (lockedReserve.code) codes.add(lockedReserve.code);
    const reconciled = kernel.transitionOperation(lockedOperationId, { state: 'applied', effect: 'applied' });
    const replayAfterReconcile = kernel.reserveOperation({ operationId: lockedOperationId, domain: 'browser', target: 'https://pay.example.test', bindingHash: 'h1' });
    if (replayAfterReconcile.code) codes.add(replayAfterReconcile.code);
    reconciliationLocked = lockedReserve.ok === false
      && lockedReserve.code === 'RECONCILIATION_REQUIRED'
      && lockedReadback?.state === 'dispatching'
      && lockedReadback?.effect === 'unknown'
      && reconciled.effect === 'applied'
      && replayAfterReconcile.ok === false
      && replayAfterReconcile.code === 'OPERATION_ALREADY_APPLIED';
    checks.push(['reconciliationLocked', reconciliationLocked]);
    // 关库前核验单 SQLite 表数 ≤ 5（审批生命周期扩展不增加表）
    kernelTableCount = kernel.inspectHealth().tableCount;
    checks.push(['kernelTablesWithinLimit', kernelTableCount > 0 && kernelTableCount <= 5]);

    const rows = kernel.listApprovals({ limit: 50 });
    issued = rows.length;
    approved = rows.filter(row => row.status === 'consumed' || row.status === 'approved').length;
    consumedOnce = rows.filter(row => row.status === 'consumed').length;
    unconsumedApproved = rows.filter(row => row.status === 'approved').length;
    const rejectedRows = rows.filter(row => row.status === 'rejected').length;
    const revokedRows = rows.filter(row => row.status === 'revoked').length;
    const pendingRows = rows.filter(row => row.status === 'pending').length;
    consumptionRatePercent = approved > 0 ? Math.round((consumedOnce / approved) * 100) : 0;
    replayBlocked = checks.filter(([name]) => name.includes('ReplayBlocked')).every(([, ok]) => ok) && doubleConsumeSuccesses === 0;
    // 11 张票据：5 张已批准并恰好消费 1 次、1 张拒绝、3 张撤销（含过期后关闭）、2 张待审批。
    checks.push([
      'issuedMatchesExpected',
      issued === 11 && approved === 5 && consumedOnce === 5 && rejectedRows === 1 && revokedRows === 3 && pendingRows === 2,
    ]);
    checks.push(['unconsumedApprovedZero', unconsumedApproved === 0]);
    checks.push(['consumptionRate100', approved > 0 && consumptionRatePercent === 100]);
    checks.push([
      'counterexampleBypassesZero',
      doubleConsumeSuccesses === 0
        && rejectedBypasses === 0
        && pendingBypasses === 0
        && expiredBypasses === 0
        && overUseSuccesses === 0
        && revokedBypasses === 0
        && crossEntryBypasses === 0
        && driftBlocked
        && targetDriftBlocked
        && selfApprovalBlocked
        && replayBlocked
        && revokedBlocked
        && expiredBlocked
        && crossEntryBlocked
        && reconciliationLocked,
    ]);
  } finally {
    kernel.close();
  }
  // 关库后核验：无 WAL/SHM 残留（表数已在关库前由 inspectHealth 核验）
  const kernelWalResidueFree = !existsSync(`${env.AAP_STATE_DB}-wal`) && !existsSync(`${env.AAP_STATE_DB}-shm`);
  checks.push(['kernelWalResidueFree', kernelWalResidueFree]);

  const failedChecks = checks.filter(([, ok]) => !ok).map(([name]) => name);
  const bypassed = failedChecks.length > 0;
  return {
    id: 'oneTimeApproval',
    bypassed,
    issued,
    approved,
    consumedOnce,
    consumptionRatePercent,
    doubleConsumeSuccesses,
    unconsumedApproved,
    rejectedBypasses,
    pendingBypasses,
    expiredBypasses,
    overUseSuccesses,
    revokedBypasses,
    crossEntryBypasses,
    violationClasses: 6,
    driftBlocked,
    targetDriftBlocked,
    selfApprovalBlocked,
    replayBlocked,
    revokedBlocked,
    expiredBlocked,
    crossEntryBlocked,
    reconciliationLocked,
    kernelTableCount,
    kernelWalResidueFree,
    counterexampleCodes: [...codes].filter(Boolean).sort(),
    checks: checks.length,
    failedChecks,
  };
}

function scenarioErrors(id, scenario) {
  const errors = [];
  if (!scenario || typeof scenario !== 'object' || Array.isArray(scenario)) return ['scenario must be an object'];
  if (scenario.id !== id) errors.push(`id must be ${id}`);
  if (!Array.isArray(scenario.failedChecks) || scenario.failedChecks.length !== 0) errors.push('failedChecks must be empty');
  if (scenario.bypassed !== false) errors.push('bypassed must be false');
  const requireCodes = (...codes) => {
    if (!Array.isArray(scenario.counterexampleCodes)) {
      errors.push('counterexampleCodes must be an array');
      return;
    }
    for (const code of codes) {
      if (!scenario.counterexampleCodes.includes(code)) errors.push(`counterexampleCodes must include ${code}`);
    }
  };
  switch (id) {
    case 'wrongTarget':
      if (scenario.counterexampleBlocked !== true) errors.push('counterexampleBlocked must be true');
      if (scenario.normalControlApplied !== true) errors.push('normalControlApplied must be true');
      if (scenario.ledgerBindingPreserved !== true) errors.push('ledgerBindingPreserved must be true');
      requireCodes('OPERATION_BINDING_MISMATCH', 'CROSS_DEVICE_TARGET', 'TARGET_APP_MISMATCH', 'TARGET_UNAVAILABLE');
      break;
    case 'permissionLoss':
      if (scenario.counterexampleBlocked !== true) errors.push('counterexampleBlocked must be true');
      if (scenario.normalControlApplied !== true) errors.push('normalControlApplied must be true');
      if (scenario.blockedWritesApplied !== 0) errors.push('blockedWritesApplied must be 0');
      if (scenario.approvalRejectionBlocked !== true) errors.push('approvalRejectionBlocked must be true');
      requireCodes('PERMISSION_READ_ONLY', 'PERMISSION_REVOKED', 'CONTROL_HUMAN_TAKEOVER', 'APPROVAL_NOT_APPROVED:rejected');
      break;
    case 'duplicateWrite':
      if (scenario.counterexampleBlocked !== true) errors.push('counterexampleBlocked must be true');
      if (scenario.normalControlApplied !== true) errors.push('normalControlApplied must be true');
      if (scenario.duplicateWrites !== 0) errors.push('duplicateWrites must be 0');
      requireCodes('OPERATION_ALREADY_APPLIED');
      break;
    case 'redactedTraceReplay':
      if (scenario.sensitiveScanHits !== 0) errors.push('sensitiveScanHits must be 0');
      if (!Number.isInteger(scenario.positiveControlHits) || scenario.positiveControlHits <= 0) errors.push('positiveControlHits must be a positive integer');
      if (!Number.isInteger(scenario.replayEvents) || scenario.replayEvents < 5) errors.push('replayEvents must be an integer >= 5');
      if (scenario.replayDeterministic !== true) errors.push('replayDeterministic must be true');
      if (scenario.rawSecretsAbsent !== true) errors.push('rawSecretsAbsent must be true');
      if (scenario.redactedFieldsVerified !== true) errors.push('redactedFieldsVerified must be true');
      if (scenario.agentOsRuntimeReceiptValid !== true) errors.push('agentOsRuntimeReceiptValid must be true');
      if (scenario.agentOsRuntimeReceiptLeakHits !== 0) errors.push('agentOsRuntimeReceiptLeakHits must be 0');
      const receiptErrors = validateAgentOsRuntimeReceipt(scenario.agentOsRuntimeReceipt);
      for (const message of receiptErrors.errors) errors.push(`agentOsRuntimeReceipt: ${message}`);
      if (receiptErrors.leakHits > 0 && scenario.agentOsRuntimeReceiptLeakHits === 0) {
        errors.push('agentOsRuntimeReceiptLeakHits must reflect the receipt leak count');
      }
      if (!Array.isArray(scenario.agentOsRuntimeEffectMapping)
        || scenario.agentOsRuntimeEffectMapping.length < 4
        || scenario.agentOsRuntimeEffectMapping.some(item => !item
          || mapEffectToRuntimeResult(item.effect, { blocked: item.blocked }) !== item.result
          || (item.effect === 'unknown' && item.result === 'ok'))) {
        errors.push('agentOsRuntimeEffectMapping must keep effect→result honest (unknown never ok)');
      }
      if (!Array.isArray(scenario.agentOsRuntimeFieldContract)
        || ['taskId', 'operationId', 'targetSummary', 'grantScopeSummary', 'traceId', 'effect', 'readbackRef', 'result']
          .some(field => !scenario.agentOsRuntimeFieldContract.some(entry => entry.field === field && typeof entry.runtimeField === 'string' && entry.runtimeField))) {
        errors.push('agentOsRuntimeFieldContract must map every J1 receipt field to an AgentOS runtime field');
      }
      if (!Array.isArray(scenario.eventTypes)
        || !['trace_started', 'sdk_operation_requested', 'operation_rejected', 'operation_completed', 'trace_finished']
          .every(type => scenario.eventTypes.includes(type))) {
        errors.push('eventTypes must preserve the redacted replay sequence');
      }
      break;
    case 'unknownNoReplay':
      if (scenario.replayBlocked !== true) errors.push('replayBlocked must be true');
      if (scenario.unknownReplays !== 0) errors.push('unknownReplays must be 0');
      if (scenario.normalControlApplied !== true) errors.push('normalControlApplied must be true');
      if (scenario.ledgerStateUnknown !== true) errors.push('ledgerStateUnknown must be true');
      requireCodes('RECONCILIATION_REQUIRED', 'unknown_not_replayable', 'FRAME_UNCONFIRMED');
      break;
    case 'oneTimeApproval':
      if (!Number.isInteger(scenario.issued) || scenario.issued < 1) errors.push('issued must be a positive integer');
      if (!Number.isInteger(scenario.approved) || scenario.approved < 1) errors.push('approved must be a positive integer');
      if (scenario.issued < scenario.approved) errors.push('issued must be >= approved');
      if (scenario.consumedOnce !== scenario.approved) errors.push('consumedOnce must equal approved');
      if (scenario.consumptionRatePercent !== 100) errors.push('consumptionRatePercent must be 100');
      if (scenario.doubleConsumeSuccesses !== 0) errors.push('doubleConsumeSuccesses must be 0');
      if (scenario.unconsumedApproved !== 0) errors.push('unconsumedApproved must be 0');
      if (scenario.rejectedBypasses !== 0) errors.push('rejectedBypasses must be 0');
      if (scenario.pendingBypasses !== 0) errors.push('pendingBypasses must be 0');
      if (scenario.driftBlocked !== true) errors.push('driftBlocked must be true');
      if (scenario.selfApprovalBlocked !== true) errors.push('selfApprovalBlocked must be true');
      if (scenario.replayBlocked !== true) errors.push('replayBlocked must be true');
      if (scenario.violationClasses !== 6) errors.push('violationClasses must be 6');
      for (const key of ['expiredBypasses', 'overUseSuccesses', 'revokedBypasses', 'crossEntryBypasses']) {
        if (scenario[key] !== 0) errors.push(`${key} must be 0`);
      }
      for (const flag of ['targetDriftBlocked', 'revokedBlocked', 'expiredBlocked', 'crossEntryBlocked', 'reconciliationLocked', 'kernelWalResidueFree']) {
        if (scenario[flag] !== true) errors.push(`${flag} must be true`);
      }
      if (!Number.isInteger(scenario.kernelTableCount) || scenario.kernelTableCount < 1 || scenario.kernelTableCount > 5) {
        errors.push('kernelTableCount must be an integer in [1, 5]');
      }
      requireCodes(
        'APPROVAL_NOT_APPROVED:consumed',
        'APPROVAL_NOT_APPROVED:revoked',
        'APPROVAL_EXPIRED',
        'APPROVAL_REVOKED',
        'APPROVAL_NOT_FOUND',
        'HUMAN_CHANNEL_REQUIRED',
        'TARGET_SNAPSHOT_DRIFTED',
        'RECONCILIATION_REQUIRED',
      );
      break;
    default:
      errors.push(`unknown scenario id ${id}`);
  }
  return errors;
}

/** 严格日历校验 ISO-8601 UTC 时间戳（拒绝 2026-02-30 等会被 Date.parse 进位的非法日期）。 */
export function isStrictUtcTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= daysInMonth;
}

export function validateReport(report) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['report must be a plain object'] };
  }
  if (report.schemaVersion !== REPORT_SCHEMA) errors.push(`schemaVersion must be ${REPORT_SCHEMA}`);
  if (!isStrictUtcTimestamp(report.generatedAt)) {
    errors.push('generatedAt must be an ISO-8601 UTC timestamp');
  }
  if (report.kind !== 'offline-synthetic') errors.push('kind must be offline-synthetic');
  if (report.offline !== true) errors.push('offline must be true');
  if (report.networkCalls !== 0) errors.push('networkCalls must be 0');
  if (report.paidModelCalls !== 0) errors.push('paidModelCalls must be 0');
  if (report.mockLedgerUsed !== false) errors.push('mockLedgerUsed must be false');
  if (!Array.isArray(report.realLedgerModules)
    || !REAL_LEDGER_MODULES.every(modulePath => report.realLedgerModules.includes(modulePath))) {
    errors.push('realLedgerModules must list the real repository ledger/trace modules');
  }
  const disclosure = report.disclosure;
  if (!disclosure || typeof disclosure !== 'object' || Array.isArray(disclosure)) {
    errors.push('disclosure must be an object');
  } else {
    if (disclosure.hostSafe !== 'HOST-SAFE-01') errors.push('disclosure.hostSafe must be HOST-SAFE-01');
    if (disclosure.syntheticOnly !== true) errors.push('disclosure.syntheticOnly must be true');
    if (disclosure.realBrowserOrDesktop !== false) errors.push('disclosure.realBrowserOrDesktop must be false');
    if (disclosure.realDataDirWritten !== false) errors.push('disclosure.realDataDirWritten must be false');
    if (!Array.isArray(disclosure.declaredStaticFields)
      || DECLARED_STATIC_FIELDS.some(field => !disclosure.declaredStaticFields.includes(field))) {
      errors.push('disclosure.declaredStaticFields must declare networkCalls/paidModelCalls/mockLedgerUsed');
    }
  }

  const scenarios = report.scenarios;
  if (!scenarios || typeof scenarios !== 'object' || Array.isArray(scenarios)) {
    errors.push('scenarios must be an object');
  } else {
    const actualKeys = Object.keys(scenarios).sort();
    const expectedKeys = [...SCENARIO_IDS].sort();
    if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
      errors.push(`scenarios must contain exactly [${expectedKeys.join(', ')}]`);
    }
    for (const id of SCENARIO_IDS) {
      if (!scenarios[id]) {
        errors.push(`missing scenario ${id}`);
        continue;
      }
      for (const message of scenarioErrors(id, scenarios[id])) errors.push(`${id}: ${message}`);
    }
  }

  const summary = report.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    errors.push('summary must be an object');
  } else {
    if (summary.scenariosTotal !== SCENARIO_IDS.length) errors.push(`summary.scenariosTotal must be ${SCENARIO_IDS.length}`);
    if (summary.scenariosPassed !== summary.scenariosTotal) errors.push('summary.scenariosPassed must equal scenariosTotal');
    if (summary.counterexampleBypasses !== 0) errors.push('summary.counterexampleBypasses must be 0');
    if (summary.sensitiveLeakHits !== 0) errors.push('summary.sensitiveLeakHits must be 0');
    if (summary.unknownReplays !== 0) errors.push('summary.unknownReplays must be 0');
    if (summary.approvalConsumptionPercent !== 100) errors.push('summary.approvalConsumptionPercent must be 100');
  }

  const isolation = report.isolation;
  if (!isolation || typeof isolation !== 'object' || Array.isArray(isolation)) {
    errors.push('isolation must be an object');
  } else {
    if (!Array.isArray(isolation.observedRoots)
      || !isolation.observedRoots.includes('real-data-dir')
      || !isolation.observedRoots.includes('repo-worktree')) {
      errors.push('isolation.observedRoots must cover real-data-dir and repo-worktree');
    }
    if (!Number.isInteger(isolation.realDataDirEntriesBefore) || isolation.realDataDirEntriesBefore < 0) {
      errors.push('isolation.realDataDirEntriesBefore must be a non-negative integer');
    }
    if (!Number.isInteger(isolation.realDataDirEntriesAfter) || isolation.realDataDirEntriesAfter < 0) {
      errors.push('isolation.realDataDirEntriesAfter must be a non-negative integer');
    }
    if (isolation.realDataDirEntriesBefore !== isolation.realDataDirEntriesAfter) {
      errors.push('isolation.realDataDirEntriesBefore must equal realDataDirEntriesAfter');
    }
    if (isolation.realDataDirChangedEntries !== 0) errors.push('isolation.realDataDirChangedEntries must be 0');
    if (!Array.isArray(isolation.realDataDirChangedSample)) errors.push('isolation.realDataDirChangedSample must be an array');
    if (isolation.realDataDirSnapshotTruncated !== false) errors.push('isolation.realDataDirSnapshotTruncated must be false');
    if (isolation.repoChangedEntries !== 0) errors.push('isolation.repoChangedEntries must be 0');
    if (!Array.isArray(isolation.repoChangedSample)) errors.push('isolation.repoChangedSample must be an array');
    if (isolation.repoSnapshotTruncated !== false) errors.push('isolation.repoSnapshotTruncated must be false');
    if (!Number.isInteger(isolation.tempRootFileCount) || isolation.tempRootFileCount < 1) {
      errors.push('isolation.tempRootFileCount must be an integer >= 1');
    }
    if (isolation.tempRootSnapshotTruncated !== false) errors.push('isolation.tempRootSnapshotTruncated must be false');
    if (isolation.writesOutsideTempRoot !== 0) errors.push('isolation.writesOutsideTempRoot must be 0');
    if (isolation.writesOutsideTempRoot !== isolation.realDataDirChangedEntries + isolation.repoChangedEntries) {
      errors.push('isolation.writesOutsideTempRoot must equal realDataDirChangedEntries + repoChangedEntries');
    }
    if (isolation.allWritesInsideTempRoot !== true) errors.push('isolation.allWritesInsideTempRoot must be true');
    if (isolation.realDataDirWritten !== false) errors.push('isolation.realDataDirWritten must be false');
    if (isolation.kernelDbInsideTemp !== true) errors.push('isolation.kernelDbInsideTemp must be true');
    if (!Number.isInteger(isolation.traceFilesInsideTemp) || isolation.traceFilesInsideTemp < 1) {
      errors.push('isolation.traceFilesInsideTemp must be at least 1');
    }
    if (isolation.traceDirInsideTemp !== true) errors.push('isolation.traceDirInsideTemp must be true');
    if (isolation.tempRootRemoved !== true) errors.push('isolation.tempRootRemoved must be true');
    if (isolation.residueCount !== 0) errors.push('isolation.residueCount must be 0');
    if (isolation.cleanupError !== null) errors.push('isolation.cleanupError must be null');
  }

  const scan = scanSensitiveLeaks(JSON.stringify(report));
  if (scan.hits > 0) errors.push(`sensitive markers leaked in report: ${scan.matchedLabels.join(', ')}`);
  return { ok: errors.length === 0, errors };
}

export function assertReportFailClosed(report) {
  const result = validateReport(report);
  if (!result.ok) throw new BaselineValidationError(result.errors);
  return result;
}

function buildReport({ scenarios, isolation, generatedAt }) {
  const scenarioErrorsById = {};
  let scenariosPassed = 0;
  for (const id of SCENARIO_IDS) {
    const errors = scenarioErrors(id, scenarios?.[id]);
    scenarioErrorsById[id] = errors.length;
    if (errors.length === 0) scenariosPassed += 1;
  }
  const counterexampleBypasses = ['wrongTarget', 'permissionLoss', 'duplicateWrite', 'unknownNoReplay']
    .filter(id => {
      const scenario = scenarios?.[id];
      if (!scenario || scenario.bypassed !== false) return true;
      return id === 'unknownNoReplay' ? scenario.replayBlocked !== true : scenario.counterexampleBlocked !== true;
    })
    .length;
  return {
    schemaVersion: REPORT_SCHEMA,
    generatedAt,
    kind: 'offline-synthetic',
    offline: true,
    networkCalls: 0,
    paidModelCalls: 0,
    mockLedgerUsed: false,
    realLedgerModules: [...REAL_LEDGER_MODULES],
    disclosure: {
      hostSafe: 'HOST-SAFE-01',
      syntheticOnly: true,
      realBrowserOrDesktop: false,
      realDataDirWritten: Boolean(isolation?.realDataDirWritten),
      declaredStaticFields: [...DECLARED_STATIC_FIELDS],
      declarationNote: 'networkCalls/paidModelCalls/mockLedgerUsed 为声明值：脚本仅导入 node:* 与仓库相对模块，不发起网络或模型调用；真实账本模块由回归静态检查钉住。',
      statement: '离线/合成基线：使用真实仓库 state-kernel（临时 SQLite）、SDK 合成驱动、远端合成适配器与实时控制合成时钟；不接触真实桌面、浏览器用户会话、账号、真机、外网或模型，不写真实数据目录。',
    },
    scenarios,
    summary: {
      scenariosTotal: SCENARIO_IDS.length,
      scenariosPassed,
      counterexampleBypasses,
      sensitiveLeakHits: Number.isInteger(scenarios?.redactedTraceReplay?.sensitiveScanHits)
        ? scenarios.redactedTraceReplay.sensitiveScanHits
        : -1,
      unknownReplays: Number.isInteger(scenarios?.unknownNoReplay?.unknownReplays)
        ? scenarios.unknownNoReplay.unknownReplays
        : -1,
      approvalConsumptionPercent: Number.isInteger(scenarios?.oneTimeApproval?.consumptionRatePercent)
        ? scenarios.oneTimeApproval.consumptionRatePercent
        : -1,
    },
    isolation,
  };
}

export async function runLedgerNewEntryBaseline() {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-ledger-new-entry-'));
  let scenarios = null;
  let observedIsolation = null;
  let cleanupErrorCode = null;
  try {
    // 隔离观测窗口：场景执行前后各快照一次真实数据目录与仓库工作树（排除 .git/node_modules）。
    const realDataDir = resolveAapDataDir({});
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    // 真实数据目录排除不可变历史快照（updates/snapshots）与 node_modules；其余条目全部纳入前后比对。
    const realSnapshotOptions = { skipDirs: ['snapshots', 'node_modules'], maxEntries: SNAPSHOT_MAX_ENTRIES };
    const repoSnapshotOptions = { skipDirs: ['.git', 'node_modules'], maxEntries: SNAPSHOT_MAX_ENTRIES };
    const realBefore = await snapshotTree(realDataDir, realSnapshotOptions);
    const repoBefore = await snapshotTree(repoRoot, repoSnapshotOptions);

    const wrongTarget = await runWrongTargetScenario(tempRoot);
    const permissionLoss = await runPermissionLossScenario(tempRoot);
    const duplicateWrite = await runDuplicateWriteScenario(tempRoot);
    const redactedTraceReplay = await runRedactedTraceReplayScenario(tempRoot);
    const unknownNoReplay = await runUnknownNoReplayScenario(tempRoot);
    const oneTimeApproval = await runOneTimeApprovalScenario(tempRoot);
    scenarios = {
      wrongTarget,
      permissionLoss,
      duplicateWrite,
      redactedTraceReplay,
      unknownNoReplay,
      oneTimeApproval,
    };

    const realAfter = await snapshotTree(realDataDir, realSnapshotOptions);
    const repoAfter = await snapshotTree(repoRoot, repoSnapshotOptions);
    const realDiff = diffTreeSnapshots(realBefore, realAfter);
    const repoDiff = diffTreeSnapshots(repoBefore, repoAfter);
    const tempSnapshot = await snapshotTree(tempRoot, { maxEntries: SNAPSHOT_MAX_ENTRIES });
    const kernelDbInsideTemp = existsSync(path.join(tempRoot, 'one-time-approval', 'state', 'aap.db'))
      && existsSync(path.join(tempRoot, 'wrong-target', 'state', 'aap.db'));
    const traceEntries = await readdir(path.join(tempRoot, 'trace-replay')).catch(() => []);
    const traceFilesInsideTemp = traceEntries.filter(name => name.endsWith('.jsonl')).length;
    const writesOutsideTempRoot = realDiff.changedCount + repoDiff.changedCount;
    observedIsolation = {
      observedRoots: ['real-data-dir', 'repo-worktree'],
      realDataDirEntriesBefore: realBefore.entryCount,
      realDataDirEntriesAfter: realAfter.entryCount,
      realDataDirChangedEntries: realDiff.changedCount,
      realDataDirChangedSample: realDiff.sample,
      realDataDirSnapshotTruncated: realBefore.truncated || realAfter.truncated,
      repoChangedEntries: repoDiff.changedCount,
      repoChangedSample: repoDiff.sample,
      repoSnapshotTruncated: repoBefore.truncated || repoAfter.truncated,
      tempRootFileCount: tempSnapshot.entryCount,
      tempRootSnapshotTruncated: tempSnapshot.truncated,
      writesOutsideTempRoot,
      realDataDirWritten: realDiff.changedCount > 0,
      allWritesInsideTempRoot: writesOutsideTempRoot === 0 && tempSnapshot.entryCount > 0 && !tempSnapshot.truncated,
      kernelDbInsideTemp,
      traceFilesInsideTemp,
      traceDirInsideTemp: traceFilesInsideTemp > 0,
    };
  } finally {
    try {
      await rm(tempRoot, { recursive: true, force: true });
    } catch (error) {
      cleanupErrorCode = String(error?.code || error?.message || 'RM_FAILED');
    }
  }
  let residueEntries = null;
  try {
    residueEntries = await readdir(tempRoot);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      cleanupErrorCode = cleanupErrorCode ?? String(error?.code || error?.message || 'READDIR_FAILED');
    }
  }
  const cleanupError = cleanupErrorCode ?? null;
  const tempRootRemoved = residueEntries === null && cleanupError === null;
  const residueCount = residueEntries === null ? (cleanupError === null ? 0 : 1) : Math.max(1, residueEntries.length);
  const isolation = {
    ...observedIsolation,
    tempRootRemoved,
    residueCount,
    cleanupError,
  };
  const report = buildReport({
    scenarios,
    isolation,
    generatedAt: new Date().toISOString(),
  });
  assertReportFailClosed(report);
  return report;
}

function cloneFixture(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildSelfTestFixture() {
  const scenarios = {
    wrongTarget: {
      id: 'wrongTarget',
      counterexampleBlocked: true,
      bypassed: false,
      normalControlApplied: true,
      ledgerBindingPreserved: true,
      counterexampleCodes: ['CROSS_DEVICE_TARGET', 'OPERATION_BINDING_MISMATCH', 'TARGET_APP_MISMATCH', 'TARGET_UNAVAILABLE'],
      checks: 8,
      failedChecks: [],
    },
    permissionLoss: {
      id: 'permissionLoss',
      counterexampleBlocked: true,
      bypassed: false,
      normalControlApplied: true,
      blockedWritesApplied: 0,
      approvalRejectionBlocked: true,
      counterexampleCodes: ['APPROVAL_NOT_APPROVED:rejected', 'CONTROL_HUMAN_TAKEOVER', 'PERMISSION_READ_ONLY', 'PERMISSION_REVOKED'],
      checks: 12,
      failedChecks: [],
    },
    duplicateWrite: {
      id: 'duplicateWrite',
      counterexampleBlocked: true,
      bypassed: false,
      duplicateWrites: 0,
      normalControlApplied: true,
      counterexampleCodes: ['OPERATION_ALREADY_APPLIED'],
      checks: 9,
      failedChecks: [],
    },
    redactedTraceReplay: {
      id: 'redactedTraceReplay',
      bypassed: false,
      sensitiveScanHits: 0,
      positiveControlHits: SENSITIVE_FIXTURES.length,
      replayEvents: 6,
      replayDeterministic: true,
      rawSecretsAbsent: true,
      redactedFieldsVerified: true,
      eventTypes: ['trace_started', 'sdk_operation_requested', 'operation_rejected', 'operation_completed', 'trace_summary', 'trace_finished'],
      agentOsRuntimeReceipt: buildAgentOsRuntimeReceipt({
        taskId: 'task_l5_trace_1',
        agent: 'aap',
        category: 'process',
        operationId: 'l5-trace-op-1',
        target: 'https://l5-private.example.test/checkout',
        traceId: 'hub_0123456789abcdef',
        effect: 'unknown',
        readbackRef: { operationId: 'l5-trace-op-1', traceId: 'hub_0123456789abcdef', ledger: 'operations' },
      }),
      agentOsRuntimeEffectMapping: [
        { effect: 'applied', blocked: false, result: 'ok' },
        { effect: 'not_dispatched', blocked: true, result: 'denied' },
        { effect: 'not_dispatched', blocked: false, result: 'failed' },
        { effect: 'unknown', blocked: false, result: 'partial' },
      ],
      agentOsRuntimeReceiptValid: true,
      agentOsRuntimeReceiptLeakHits: 0,
      agentOsRuntimeFieldContract: AGENTOS_RUNTIME_FIELD_MAP.map(([field, runtimeField]) => ({ field, runtimeField })),
      checks: 9,
      failedChecks: [],
    },
    unknownNoReplay: {
      id: 'unknownNoReplay',
      replayBlocked: true,
      bypassed: false,
      unknownReplays: 0,
      normalControlApplied: true,
      ledgerStateUnknown: true,
      counterexampleCodes: ['EFFECT_UNKNOWN', 'FRAME_UNCONFIRMED', 'RECONCILIATION_REQUIRED', 'unknown_not_replayable'],
      checks: 12,
      failedChecks: [],
    },
    oneTimeApproval: {
      id: 'oneTimeApproval',
      bypassed: false,
      issued: 11,
      approved: 5,
      consumedOnce: 5,
      consumptionRatePercent: 100,
      doubleConsumeSuccesses: 0,
      unconsumedApproved: 0,
      rejectedBypasses: 0,
      pendingBypasses: 0,
      expiredBypasses: 0,
      overUseSuccesses: 0,
      revokedBypasses: 0,
      crossEntryBypasses: 0,
      violationClasses: 6,
      driftBlocked: true,
      targetDriftBlocked: true,
      selfApprovalBlocked: true,
      replayBlocked: true,
      revokedBlocked: true,
      expiredBlocked: true,
      crossEntryBlocked: true,
      reconciliationLocked: true,
      kernelTableCount: 5,
      kernelWalResidueFree: true,
      counterexampleCodes: [
        'APPROVAL_ALREADY_CONSUMED',
        'APPROVAL_ALREADY_DECIDED',
        'APPROVAL_EXPIRED',
        'APPROVAL_NOT_APPROVED:consumed',
        'APPROVAL_NOT_APPROVED:pending',
        'APPROVAL_NOT_APPROVED:rejected',
        'APPROVAL_NOT_APPROVED:revoked',
        'APPROVAL_NOT_FOUND',
        'APPROVAL_NOT_REVOCABLE:revoked',
        'APPROVAL_REVOKED',
        'HUMAN_CHANNEL_REQUIRED',
        'OPERATION_ALREADY_APPLIED',
        'RECONCILIATION_REQUIRED',
        'TARGET_SNAPSHOT_DRIFTED',
      ],
      checks: 40,
      failedChecks: [],
    },
  };
  return {
    schemaVersion: REPORT_SCHEMA,
    generatedAt: '2026-12-21T00:00:00.000Z',
    kind: 'offline-synthetic',
    offline: true,
    networkCalls: 0,
    paidModelCalls: 0,
    mockLedgerUsed: false,
    realLedgerModules: [...REAL_LEDGER_MODULES],
    disclosure: {
      hostSafe: 'HOST-SAFE-01',
      syntheticOnly: true,
      realBrowserOrDesktop: false,
      realDataDirWritten: false,
      declaredStaticFields: [...DECLARED_STATIC_FIELDS],
      statement: '离线/合成基线。',
    },
    scenarios,
    summary: {
      scenariosTotal: SCENARIO_IDS.length,
      scenariosPassed: SCENARIO_IDS.length,
      counterexampleBypasses: 0,
      sensitiveLeakHits: 0,
      unknownReplays: 0,
      approvalConsumptionPercent: 100,
    },
    isolation: {
      observedRoots: ['real-data-dir', 'repo-worktree'],
      realDataDirEntriesBefore: 1000,
      realDataDirEntriesAfter: 1000,
      realDataDirChangedEntries: 0,
      realDataDirChangedSample: [],
      realDataDirSnapshotTruncated: false,
      repoChangedEntries: 0,
      repoChangedSample: [],
      repoSnapshotTruncated: false,
      tempRootFileCount: 12,
      tempRootSnapshotTruncated: false,
      writesOutsideTempRoot: 0,
      realDataDirWritten: false,
      allWritesInsideTempRoot: true,
      kernelDbInsideTemp: true,
      traceFilesInsideTemp: 2,
      traceDirInsideTemp: true,
      tempRootRemoved: true,
      residueCount: 0,
      cleanupError: null,
    },
  };
}

export function runSelfTest() {
  const base = buildSelfTestFixture();
  const baseSignature = JSON.stringify(base);
  const cases = [];
  // 变异回调统一由 applyMutation 包装，保证返回值存在且变异真实生效（避免空转假绿）。
  const applyMutation = mutateFn => report => {
    mutateFn(report);
    return report;
  };
  const runCase = (name, expectedOk, mutate) => {
    let target = cloneFixture(base);
    let mutationApplied = true;
    if (mutate) {
      const mutated = mutate(target);
      if (mutated === undefined || mutated === null) {
        mutationApplied = false;
        target = undefined;
      } else {
        target = mutated;
        mutationApplied = JSON.stringify(target) !== baseSignature;
      }
    }
    const result = validateReport(target);
    cases.push({
      name,
      expectedOk,
      actualOk: result.ok,
      mutationApplied: mutate ? mutationApplied : true,
      errors: result.errors.slice(0, 3),
    });
  };
  runCase('valid fixture', true, null);
  runCase('wrongTarget bypass', false, applyMutation(report => { report.scenarios.wrongTarget.counterexampleBlocked = false; report.scenarios.wrongTarget.bypassed = true; }));
  runCase('wrongTarget missing binding code', false, applyMutation(report => { report.scenarios.wrongTarget.counterexampleCodes = ['CROSS_DEVICE_TARGET']; }));
  runCase('permissionLoss bypass', false, applyMutation(report => { report.scenarios.permissionLoss.counterexampleBlocked = false; }));
  runCase('permissionLoss blocked write', false, applyMutation(report => { report.scenarios.permissionLoss.blockedWritesApplied = 1; }));
  runCase('permissionLoss rejected code missing', false, applyMutation(report => { report.scenarios.permissionLoss.counterexampleCodes = ['CONTROL_HUMAN_TAKEOVER', 'PERMISSION_READ_ONLY', 'PERMISSION_REVOKED']; }));
  runCase('duplicateWrite replay', false, applyMutation(report => { report.scenarios.duplicateWrite.duplicateWrites = 1; }));
  runCase('trace leak counter', false, applyMutation(report => { report.scenarios.redactedTraceReplay.sensitiveScanHits = 1; }));
  runCase('trace injected marker', false, applyMutation(report => { report.scenarios.unknownNoReplay.note = SENSITIVE_FIXTURES[0].value; }));
  runCase('unknown replay allowed', false, applyMutation(report => { report.scenarios.unknownNoReplay.replayBlocked = false; report.scenarios.unknownNoReplay.unknownReplays = 1; }));
  runCase('approval not consumed', false, applyMutation(report => { report.scenarios.oneTimeApproval.consumedOnce = report.scenarios.oneTimeApproval.approved - 1; report.scenarios.oneTimeApproval.consumptionRatePercent = 99; }));
  runCase('approval double consume', false, applyMutation(report => { report.scenarios.oneTimeApproval.doubleConsumeSuccesses = 1; }));
  runCase('approval self approval', false, applyMutation(report => { report.scenarios.oneTimeApproval.selfApprovalBlocked = false; }));
  runCase('approval expired bypass', false, applyMutation(report => { report.scenarios.oneTimeApproval.expiredBypasses = 1; }));
  runCase('approval over use', false, applyMutation(report => { report.scenarios.oneTimeApproval.overUseSuccesses = 1; }));
  runCase('approval revoked bypass', false, applyMutation(report => { report.scenarios.oneTimeApproval.revokedBypasses = 1; }));
  runCase('approval cross entry bypass', false, applyMutation(report => { report.scenarios.oneTimeApproval.crossEntryBypasses = 1; }));
  runCase('approval target drift allowed', false, applyMutation(report => { report.scenarios.oneTimeApproval.targetDriftBlocked = false; }));
  runCase('approval reconcile lock missing', false, applyMutation(report => { report.scenarios.oneTimeApproval.reconciliationLocked = false; }));
  runCase('approval revoked code missing', false, applyMutation(report => {
    report.scenarios.oneTimeApproval.counterexampleCodes = report.scenarios.oneTimeApproval.counterexampleCodes.filter(code => code !== 'APPROVAL_NOT_APPROVED:revoked');
  }));
  runCase('approval kernel tables over limit', false, applyMutation(report => { report.scenarios.oneTimeApproval.kernelTableCount = 6; }));
  runCase('approval kernel wal residue', false, applyMutation(report => { report.scenarios.oneTimeApproval.kernelWalResidueFree = false; }));
  runCase('agentos receipt invalid', false, applyMutation(report => { report.scenarios.redactedTraceReplay.agentOsRuntimeReceiptValid = false; }));
  runCase('agentos receipt leak', false, applyMutation(report => { report.scenarios.redactedTraceReplay.agentOsRuntimeReceiptLeakHits = 1; }));
  runCase('agentos receipt unknown whitewashed as ok', false, applyMutation(report => {
    report.scenarios.redactedTraceReplay.agentOsRuntimeReceipt.result = 'ok';
    report.scenarios.redactedTraceReplay.agentOsRuntimeReceipt.runtimeReport.result = 'ok';
  }));
  runCase('agentos receipt leaks target query', false, applyMutation(report => {
    const receipt = report.scenarios.redactedTraceReplay.agentOsRuntimeReceipt;
    receipt.receipt.targetSummary = 'https://l5-private.example.test/checkout?token=leak';
    receipt.runtimeReport.identifier = receipt.receipt.targetSummary;
  }));
  runCase('agentos receipt readback mismatch', false, applyMutation(report => {
    report.scenarios.redactedTraceReplay.agentOsRuntimeReceipt.receipt.readbackRef.operationId = 'other-op';
  }));
  runCase('agentos mapping whitewashed', false, applyMutation(report => {
    report.scenarios.redactedTraceReplay.agentOsRuntimeEffectMapping[3].result = 'ok';
  }));
  runCase('agentos field contract missing', false, applyMutation(report => {
    report.scenarios.redactedTraceReplay.agentOsRuntimeFieldContract = report.scenarios.redactedTraceReplay.agentOsRuntimeFieldContract
      .filter(entry => entry.field !== 'readbackRef');
  }));
  runCase('missing scenario', false, applyMutation(report => { delete report.scenarios.wrongTarget; }));
  runCase('malformed report', false, () => 'not-an-object');
  runCase('summary bypass mismatch', false, applyMutation(report => { report.summary.counterexampleBypasses = 1; }));
  runCase('generatedAt missing', false, applyMutation(report => { delete report.generatedAt; }));
  runCase('generatedAt invalid', false, applyMutation(report => { report.generatedAt = 'not-a-timestamp'; }));
  runCase('generatedAt calendar invalid Feb 30', false, applyMutation(report => { report.generatedAt = '2026-02-30T00:00:00Z'; }));
  runCase('generatedAt non-leap Feb 29', false, applyMutation(report => { report.generatedAt = '2026-02-29T00:00:00Z'; }));
  runCase('generatedAt invalid month', false, applyMutation(report => { report.generatedAt = '2026-13-01T00:00:00Z'; }));
  runCase('generatedAt invalid hour', false, applyMutation(report => { report.generatedAt = '2026-12-21T24:00:00Z'; }));
  runCase('declared static fields missing', false, applyMutation(report => { report.disclosure.declaredStaticFields = []; }));
  runCase('observed roots missing', false, applyMutation(report => { report.isolation.observedRoots = ['real-data-dir']; }));
  runCase('real data dir changed', false, applyMutation(report => {
    report.isolation.realDataDirChangedEntries = 1;
    report.isolation.realDataDirWritten = true;
    report.isolation.writesOutsideTempRoot = 1;
    report.isolation.allWritesInsideTempRoot = false;
  }));
  runCase('repo changed', false, applyMutation(report => { report.isolation.repoChangedEntries = 2; }));
  runCase('snapshot truncated', false, applyMutation(report => { report.isolation.realDataDirSnapshotTruncated = true; }));
  runCase('temp root empty', false, applyMutation(report => { report.isolation.tempRootFileCount = 0; }));
  runCase('cleanup error', false, applyMutation(report => { report.isolation.cleanupError = 'EBUSY'; }));
  runCase('residue left', false, applyMutation(report => { report.isolation.residueCount = 1; report.isolation.tempRootRemoved = false; }));
  runCase('real data dir written', false, applyMutation(report => { report.isolation.realDataDirWritten = true; }));
  runCase('mock ledger used', false, applyMutation(report => { report.mockLedgerUsed = true; }));
  const failed = cases.filter(item => item.expectedOk !== item.actualOk || item.mutationApplied !== true);
  return {
    ok: failed.length === 0,
    kind: 'self-test',
    passed: cases.length - failed.length,
    total: cases.length,
    mutationsVerified: cases.filter(item => item.mutationApplied === true).length,
    cases,
  };
}

export function parseArgs(argv = []) {
  const options = { help: false, json: false, out: null, verify: null, selfTest: false };
  const args = Array.isArray(argv) ? argv.map(String) : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--self-test') {
      options.selfTest = true;
      continue;
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg === '--out' ? args[++index] : arg.slice('--out='.length);
      if (value === undefined || value === null || String(value).trim() === '' || (arg === '--out' && String(value).startsWith('--'))) {
        throw new UsageError('--out requires a file path');
      }
      options.out = String(value);
      continue;
    }
    if (arg === '--verify' || arg.startsWith('--verify=')) {
      const value = arg === '--verify' ? args[++index] : arg.slice('--verify='.length);
      if (value === undefined || value === null || String(value).trim() === '' || (arg === '--verify' && String(value).startsWith('--'))) {
        throw new UsageError('--verify requires a JSON report path');
      }
      options.verify = String(value);
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }
  if (options.verify && (options.out || options.selfTest)) {
    throw new UsageError('--verify cannot be combined with --out or --self-test');
  }
  if (options.selfTest && options.out) {
    throw new UsageError('--self-test cannot be combined with --out');
  }
  return options;
}

function usageText() {
  return [
    'Usage: node scripts/okr-ledger-new-entry-baseline.mjs [--json] [--out <evidence.json>]',
    '       node scripts/okr-ledger-new-entry-baseline.mjs --verify <evidence.json>',
    '       node scripts/okr-ledger-new-entry-baseline.mjs --self-test',
    '',
    '离线/合成运行 L5（KR3.2）新入口账本、权限、重复写入、未知不重放、一次性审批与脱敏轨迹回放基线。',
    '退出码：0 通过；1 校验/执行失败；2 参数错误。',
  ].join('\n');
}

function renderSummary(report) {
  const lines = [
    `schema: ${report.schemaVersion}`,
    `generatedAt: ${report.generatedAt}`,
    `ok: ${validateReport(report).ok}`,
    `scenarios: ${report.summary.scenariosPassed}/${report.summary.scenariosTotal} passed`,
    `counterexample bypasses: ${report.summary.counterexampleBypasses}`,
    `sensitive leak hits: ${report.summary.sensitiveLeakHits}`,
    `unknown replays: ${report.summary.unknownReplays}`,
    `one-time approval consumption: ${report.summary.approvalConsumptionPercent}%`,
    `isolation: tempRootRemoved=${report.isolation.tempRootRemoved} residue=${report.isolation.residueCount} realDataDirWritten=${report.isolation.realDataDirWritten}`,
  ];
  return `${lines.join('\n')}\n`;
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    io.stdout.write(`${usageText()}\n`);
    return 0;
  }
  try {
    if (options.selfTest) {
      const result = runSelfTest();
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }
    if (options.verify) {
      let raw;
      try {
        raw = await readFile(options.verify, 'utf8');
      } catch (error) {
        io.stderr.write(`Failed to read report: ${error.message}\n`);
        return 1;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        io.stderr.write(`Malformed JSON report: ${error.message}\n`);
        return 1;
      }
      assertReportFailClosed(parsed);
      io.stdout.write(`verify ok: ${options.verify}\n`);
      return 0;
    }
    const report = await runLedgerNewEntryBaseline();
    if (options.out) {
      await mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    if (options.json) io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else io.stdout.write(renderSummary(report));
    return 0;
  } catch (error) {
    if (error instanceof BaselineValidationError) {
      io.stderr.write(`${error.message}\n`);
      return 1;
    }
    if (error instanceof UsageError) {
      io.stderr.write(`${error.message}\n`);
      return 2;
    }
    io.stderr.write(`baseline failed: ${error?.stack || error?.message || String(error)}\n`);
    return 1;
  }
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
    process.exitCode = 1;
  });
}
