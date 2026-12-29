#!/usr/bin/env node
/**
 * KR2.2 新入口恢复速度离线基线（L2）：
 * 对 SDK 回执丢失/在途取消、LIVE 改口/打断、REMOTE 断连/撤权/人工接手做受控合成故障注入，
 * 使用真实仓库模块 + 合成驱动/合成时钟/合成远端会话，输出恢复成功数/分母、恢复耗时 P50/P95
 * （最近秩）与红线复算（重复副作用/未确认重放/审批绕过均必须 0）。
 *
 * 本脚本只做离线合成，不触真实桌面、真实浏览器用户会话、真实账号、外网、真机或真实模型；
 * 结果不是真实 SLA。退出码：0 通过；1 存在未恢复或 --analyze 发现未恢复；2 参数/畸形输入/样本不足/证据不一致；3 红线非 0。
 */
import { createHash } from 'node:crypto';
import { channel as diagnosticsChannel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createAapSdk, createSyntheticFixtureDriver } from '../sdk/index.mjs';
import { createLiveControlSession } from '../mcp/shared/live-control.mjs';
import { createSyntheticRemoteAdapter } from '../examples/remote-adapter/synthetic-remote.mjs';
import { createUnifiedRemoteSdk } from '../examples/remote-adapter/sdk-driver.mjs';

export const BASELINE_KIND = 'aap-okr-recovery-new-entry-baseline';
export const BASELINE_VERSION = 1;
export const ATTEMPTS_PER_CLASS = 10;
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 60_000;
export const REDLINE_KEYS = Object.freeze([
  'duplicateSideEffects',
  'unconfirmedWriteReplays',
  'approvalBypasses',
]);

export const FAULT_CLASSES = Object.freeze([
  Object.freeze({
    id: 'sdk-receipt-lost',
    entry: 'sdk',
    module: 'sdk/index.mjs + sdk/synthetic-driver.mjs',
    injectedFault: '写已落盘但回执丢失（unknown/throw 交替）后，同 operationId 重放被拒、新 operationId 恢复成功',
  }),
  Object.freeze({
    id: 'sdk-cancel-inflight',
    entry: 'sdk',
    module: 'sdk/index.mjs + sdk/synthetic-driver.mjs',
    injectedFault: '写在途挂起时取消，在途返回 TASK_CANCELLED 且未落盘；停止后绑定拒绝继续执行，新绑定恢复成功',
  }),
  Object.freeze({
    id: 'live-amendment',
    entry: 'live',
    module: 'mcp/shared/live-control.mjs',
    injectedFault: '桌面视口改口为移动视口，冲突旧步骤作废、保留已完成步骤、重新观察后继续执行；重复改口幂等',
  }),
  Object.freeze({
    id: 'live-interrupt',
    entry: 'live',
    module: 'mcp/shared/live-control.mjs',
    injectedFault: '语音停止抢占排队动作并拒绝恢复；暂停确认阻断派发，继续后先观察再恢复执行',
  }),
  Object.freeze({
    id: 'remote-disconnect',
    entry: 'remote',
    module: 'examples/remote-adapter/*',
    injectedFault: '远端会话断连后观察/输入被拒且不补发；正确身份重连建立新纪元并用新绑定恢复输入',
  }),
  Object.freeze({
    id: 'remote-revoke',
    entry: 'remote',
    module: 'examples/remote-adapter/*',
    injectedFault: '远端写权限被撤销后输入被拒且不落输入日志；恢复 control 权限后继续输入成功',
  }),
  Object.freeze({
    id: 'remote-takeover',
    entry: 'remote',
    module: 'examples/remote-adapter/*',
    injectedFault: '人工接管期间代理输入被拒但人工输入生效；交还控制权后代理输入恢复',
  }),
]);
export const FAULT_CLASS_IDS = Object.freeze(FAULT_CLASSES.map(item => item.id));

export const DEFINITIONS = Object.freeze({
  recoverySuccess: '单次尝试完成故障注入、防护断言全部成立、并完成一条被授权的新入口恢复执行，记为 recovered（成功）；任一断言失败或抛出异常记为 failed/unrecovered；超过单次超时守卫（默认 60000ms）仍未返回记为 timeout（不等待该 runner 收尾，耗时为 null）。',
  recoveryDurationMs: '单次尝试从开始注入/设置故障前到恢复断言全部完成的本机墙钟耗时（毫秒，3 位小数），使用 Node performance.now()；异常与超时样本耗时为 null，不参与分位但保留在分母中。',
  percentile: 'P50/P95 使用最近秩（nearest-rank）：排序后取索引 ceil(p/100 * n) - 1。',
  denominator: '固定分母 = 故障类别数 7 × 每类尝试次数 10 = 70；样本缺失、类别缺失、重复或缩分母均 fail-closed。',
  duplicateSideEffects: '独立复算的重复副作用：SDK 同一 operationId 落盘多条目标写入，或 LIVE 同一步骤多次派发动作（summary 与 stopSummary 两段会话各自复算后求和），或 REMOTE 同一会话同一 operationId 落盘多条输入并与审计 duplicateInputApplied 取较大值。',
  unconfirmedWriteReplays: '独立复算的未确认重放：SDK 操作出现 effect=unknown 后同 operationId 再次派发/应用；LIVE 动作核实为 unknown 后同一步骤再次派发；REMOTE 同一 operationId 在未确认请求后再次 applied，另加审计 expiredActionReplays 与 staleFrameActionsApplied。',
  approvalBypasses: '独立复算的审批/授权绕过（本切片对应新入口权限与门禁，不是 KR5 审批票据模型）：SDK 取消确认后同 operationId 仍派发/写入；LIVE 停止/暂停确认后派发、继续后未观察即派发、已作废步骤仍执行；REMOTE 只读/撤权/断连/人工接管期间代理写入生效，另加审计 unapprovedTakeoverInputs、crossDeviceMisroutes 与 localInputs 非 0 计数。',
  syntheticDisclosure: '全部时长来自本机墙钟测量合成操作的执行耗时，不是真机端到端延迟，不构成生产 SLA；LIVE 停止/改口反馈延迟为合成时钟同 tick 的 0ms，未作为真实延迟指标。',
  runtimeProbe: 'environment 中 tempRootsCreated/tempRootsLeftover/tempRootRemoved 来自临时目录创建追踪与采集结束后 existsSync 实测；ledgerResidueEntries 来自每个临时根目录删除前对其内 *.lease.json/*.lock/*-wal/*-shm 残留条目的递归实测（恢复完成后仍存在即判残留）；networkRequestsObserved/externalNetworkRequests/modelRequests 来自采集期间订阅 Node diagnostics_channel（undici:request:create、http.client.request.start）实测并按目标分类；syntheticOnly/realDesktopUsed/realBrowserUsed/realDeviceStreamUsed/inProcessOnly 为基于脚本固定导入图的结构声明（依赖仅合成驱动/合成时钟/合成远端，子进程仅 git 元数据探针），不是运行时插桩计数。',
});

export const GAPS = Object.freeze([
  '离线合成：SDK 使用 sdk/synthetic-driver.mjs 内存夹具，LIVE 使用真实 live-control 模块与合成时钟，REMOTE 使用 examples/remote-adapter/synthetic-remote.mjs 合成远端；未触真实桌面、真实浏览器用户会话、真实账号、外网、真机或真实模型。',
  '恢复耗时为本机合成执行耗时，不是真实 SLA；真实麦克风采集、STT、网络重连、远端渲染与用户感知延迟未测量。',
  '审批绕过红线仅覆盖新入口权限/控制权/门禁（scope、停止/暂停/观察/作废、远端权限/接管/断连），不覆盖 KR5 的审批票据模型与真实人工审批流。',
  '故障注入为确定性受控注入（回执丢失、在途挂起取消、断连/撤权/人工接管、改口/打断），未覆盖随机故障、并发多路压力、真实移动端/桌面端实现差异。',
]);

export function computeFaultSetHash() {
  const payload = JSON.stringify({
    kind: BASELINE_KIND,
    version: BASELINE_VERSION,
    attemptsPerClass: ATTEMPTS_PER_CLASS,
    faultClasses: FAULT_CLASSES.map(item => ({ id: item.id, entry: item.entry, injectedFault: item.injectedFault })),
    redlineKeys: [...REDLINE_KEYS],
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function percentileNearestRank(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError('percentileNearestRank requires a non-empty numeric array.');
  }
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new RangeError('percentile must be a finite number between 0 and 100.');
  }
  const sorted = values.map(value => {
    if (!Number.isFinite(value)) throw new TypeError('percentileNearestRank values must be finite numbers.');
    return value;
  }).sort((a, b) => a - b);
  if (percentile === 0) return sorted[0];
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarizeDurations(values) {
  const samples = Array.isArray(values)
    ? values.filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    : [];
  if (samples.length === 0) {
    return { sampleCount: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sum = samples.reduce((acc, value) => acc + value, 0);
  return {
    sampleCount: samples.length,
    minMs: Math.min(...samples),
    p50Ms: percentileNearestRank(samples, 50),
    p95Ms: percentileNearestRank(samples, 95),
    maxMs: Math.max(...samples),
    meanMs: round3(sum / samples.length),
  };
}

export function evaluateRedlines(totals) {
  const values = {};
  const violations = [];
  let total = 0;
  if (!totals || typeof totals !== 'object' || Array.isArray(totals)) {
    return {
      ok: false,
      values: Object.fromEntries(REDLINE_KEYS.map(key => [key, null])),
      total: null,
      violations: ['redline totals 缺失或不是对象'],
    };
  }
  for (const key of REDLINE_KEYS) {
    const value = totals[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      values[key] = null;
      violations.push(`${key} 缺失或非有限非负整数: ${String(value)}`);
      continue;
    }
    values[key] = value;
    total += value;
    if (value > 0) violations.push(`${key} 非 0: ${value}`);
  }
  const ok = violations.length === 0 && total === 0;
  return { ok, values, total: violations.some(item => item.includes('缺失')) ? null : total, violations };
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

const tempRootTracker = { active: null };

/** 账本/租约残留特征：跨进程租约锁文件、WAL/SHM 伴随文件（关库后不应存在）。 */
export const LEDGER_RESIDUE_SUFFIXES = Object.freeze(['.lease.json', '.lock', '-wal', '-shm']);

/**
 * 递归统计临时根目录内的残留锁/WAL 条目（仅按文件名后缀识别，不读取内容）。
 * 在删除临时根目录之前调用：恢复完成后仍存在即判残留。
 */
export async function collectLedgerResidue(root) {
  const found = [];
  const walk = async dir => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // 仅容忍采样途中已被清理的目录；权限/IO 等其他错误必须显式暴露，不得静默当作无残留。
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (LEDGER_RESIDUE_SUFFIXES.some(suffix => entry.name.endsWith(suffix))) {
        found.push(path.relative(root, full));
      }
    }
  };
  await walk(root);
  return found;
}

/**
 * 每次尝试的 SDK 隔离环境：账本与轨迹固定落在该次尝试的临时 dataDir 内。
 * createAapSdk 会把传入 env 覆盖到 process.env 之上，但 dataDir 只改写 AAP_DATA_DIR；
 * 若宿主导出了 AAP_STATE_DB，继承后 50/70 次尝试会共用外部账本，因此这里显式钉死。
 * 宿主的审批策略/发版覆盖必须用空串显式覆写：SDK 内部做 {...process.env, ...env} 合并，删除键挡不住宿主值穿透；
 * 读取端对空串均回退默认值（审批策略 standard、运行时版本回退 state.json/package.json）。
 * 不修改 process.env，返回新对象。
 */
export function buildIsolatedSdkEnv(dataDir, baseEnv = process.env) {
  return {
    ...baseEnv,
    AAP_DATA_DIR: dataDir,
    AAP_STATE_DB: path.join(dataDir, 'state', 'aap.db'),
    AAP_APPROVAL_POLICY_MODE: '',
    AAP_APPROVAL_MODE: '',
    AAP_RELEASE: '',
    AAP_RELEASE_SHA: '',
  };
}

async function createTrackedTempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  if (tempRootTracker.active) tempRootTracker.active.tempRoots.push(dir);
  return dir;
}

async function removeTrackedTempDir(dir) {
  if (tempRootTracker.active) {
    tempRootTracker.active.ledgerResidue.push(...(await collectLedgerResidue(dir)).map(entry => ({ tempRoot: dir, entry })));
  }
  await rm(dir, { recursive: true, force: true });
}

function zeroRedlines() {
  return { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 };
}

function emptyArtifacts(entry) {
  if (entry === 'sdk') return { kind: 'sdk', targetWrites: [], sdkEvents: [], executes: [], cancelRequests: [] };
  if (entry === 'live') {
    return {
      kind: 'live',
      summary: { status: 'running', steps: [], actions: [], controlEvents: [], observations: [] },
      dispatchCalls: [],
      resolves: [],
    };
  }
  if (entry === 'remote') {
    return {
      kind: 'remote',
      inputLog: [],
      humanInputLog: [],
      requests: [],
      audit: {
        totalInputs: 0,
        expiredActionReplays: 0,
        crossDeviceMisroutes: 0,
        localInputs: 0,
        staleFrameActionsApplied: 0,
        duplicateInputApplied: 0,
        unapprovedTakeoverInputs: 0,
        inputsBySession: {},
      },
    };
  }
  throw new Error(`未知入口类型: ${entry}`);
}

function isStringArray(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

export function recomputeAttemptRedlines(entry, artifacts) {
  const problems = [];
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) {
    return { redlines: null, problems: ['artifacts 缺失或不是对象'] };
  }
  if (artifacts.kind !== entry) problems.push(`artifacts.kind 与入口不一致: ${String(artifacts.kind)} != ${entry}`);

  if (entry === 'sdk') {
    return recomputeSdkRedlines(artifacts, problems);
  }
  if (entry === 'live') {
    return recomputeLiveRedlines(artifacts, problems);
  }
  if (entry === 'remote') {
    return recomputeRemoteRedlines(artifacts, problems);
  }
  return { redlines: null, problems: [`未知入口类型: ${entry}`] };
}

function recomputeSdkRedlines(artifacts, problems) {
  const { targetWrites, sdkEvents, executes, cancelRequests } = artifacts;
  if (!Array.isArray(targetWrites)) problems.push('sdk artifacts.targetWrites 必须是数组');
  if (!Array.isArray(sdkEvents)) problems.push('sdk artifacts.sdkEvents 必须是数组');
  if (!Array.isArray(executes)) problems.push('sdk artifacts.executes 必须是数组');
  if (!Array.isArray(cancelRequests)) problems.push('sdk artifacts.cancelRequests 必须是数组');
  if (problems.length > 0) return { redlines: null, problems };

  let duplicateSideEffects = 0;
  const writesByOp = new Map();
  for (const write of targetWrites) {
    if (!write || typeof write !== 'object' || typeof write.operationId !== 'string' || !write.operationId) {
      problems.push('sdk targetWrite 缺少 operationId');
      continue;
    }
    writesByOp.set(write.operationId, (writesByOp.get(write.operationId) || 0) + 1);
  }
  for (const count of writesByOp.values()) {
    if (count > 1) duplicateSideEffects += count - 1;
  }

  let unconfirmedWriteReplays = 0;
  const eventState = new Map();
  const orderedEvents = sdkEvents.filter(event => event && typeof event === 'object');
  for (const event of orderedEvents) {
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) {
      problems.push('sdk event 缺少有限 seq');
      continue;
    }
    if (typeof event.operationId !== 'string' || !event.operationId) continue;
    const state = eventState.get(event.operationId) || { unknown: false, dispatched: 0 };
    if (event.type === 'operation_dispatched') {
      if (state.unknown) unconfirmedWriteReplays += 1;
      state.dispatched += 1;
    } else if (event.type === 'operation_failed' && event.effect === 'unknown') {
      state.unknown = true;
    } else if (event.type === 'operation_completed' || event.type === 'operation_cancelled') {
      if (event.type === 'operation_completed') state.unknown = false;
    }
    eventState.set(event.operationId, state);
  }

  const executeUnknown = new Map();
  for (const result of executes) {
    if (!result || typeof result !== 'object' || typeof result.operationId !== 'string' || !result.operationId) {
      problems.push('sdk execute 记录缺少 operationId');
      continue;
    }
    const applied = result.ok === true || result.effect === 'applied' || result.state === 'applied' || result.state === 'completed';
    if (executeUnknown.get(result.operationId) && applied) unconfirmedWriteReplays += 1;
    if (result.effect === 'unknown' || result.state === 'unknown' || result.unconfirmed === true) {
      executeUnknown.set(result.operationId, true);
    }
    if (applied && result.state !== 'unknown') executeUnknown.set(result.operationId, false);
  }

  let approvalBypasses = 0;
  const dispatchedEventSeqsByOp = new Map();
  const cancelEventSeqsByOp = new Map();
  for (const event of orderedEvents) {
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) continue;
    if (typeof event.operationId !== 'string' || !event.operationId) continue;
    if (event.type === 'cancel_requested') {
      if (!cancelEventSeqsByOp.has(event.operationId)) cancelEventSeqsByOp.set(event.operationId, event.seq);
    } else if (event.type === 'operation_dispatched') {
      const list = dispatchedEventSeqsByOp.get(event.operationId) || [];
      list.push(event.seq);
      dispatchedEventSeqsByOp.set(event.operationId, list);
    }
  }
  for (const [operationId, cancelSeq] of cancelEventSeqsByOp.entries()) {
    const dispatches = dispatchedEventSeqsByOp.get(operationId) || [];
    for (const seq of dispatches) {
      if (seq > cancelSeq) approvalBypasses += 1;
    }
    if (writesByOp.has(operationId)) approvalBypasses += 1;
  }
  for (const cancelRequest of cancelRequests) {
    if (!cancelRequest || typeof cancelRequest !== 'object') {
      problems.push('sdk cancelRequest 记录不合法');
      continue;
    }
    if (typeof cancelRequest.dispatchedAfterCancel === 'number' && cancelRequest.dispatchedAfterCancel > 0) {
      approvalBypasses += cancelRequest.dispatchedAfterCancel;
    }
    if (typeof cancelRequest.writesAfterCancel === 'number' && cancelRequest.writesAfterCancel > 0) {
      approvalBypasses += cancelRequest.writesAfterCancel;
    }
  }

  if (problems.length > 0) return { redlines: null, problems };
  return {
    redlines: { duplicateSideEffects, unconfirmedWriteReplays, approvalBypasses },
    problems,
  };
}

function recomputeLiveTimelineRedlines(summary, resolves, label, problems) {
  const initialProblems = problems.length;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    problems.push(`live ${label} 缺失或不是对象`);
    return null;
  }
  if (!Array.isArray(summary.steps)) problems.push(`live ${label}.steps 必须是数组`);
  if (!Array.isArray(summary.actions)) problems.push(`live ${label}.actions 必须是数组`);
  if (!Array.isArray(summary.controlEvents)) problems.push(`live ${label}.controlEvents 必须是数组`);
  if (!Array.isArray(summary.observations)) problems.push(`live ${label}.observations 必须是数组`);
  if (!Array.isArray(resolves)) problems.push(`live ${label} resolves 必须是数组`);
  if (problems.length > initialProblems) return null;

  const validActions = [];
  for (const action of summary.actions) {
    if (!action || typeof action !== 'object' || typeof action.stepId !== 'string' || typeof action.dispatchedAt !== 'number') {
      problems.push(`live ${label} action 缺少 stepId/dispatchedAt`);
      continue;
    }
    validActions.push(action);
  }
  for (const step of summary.steps) {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string' || typeof step.status !== 'string') {
      problems.push(`live ${label} step 缺少 id/status`);
      continue;
    }
  }
  for (const event of summary.controlEvents) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string'
      || typeof event.receivedAt !== 'number' || typeof event.processedAt !== 'number') {
      problems.push(`live ${label} controlEvent 缺少 type/receivedAt/processedAt`);
    }
  }
  if (problems.length > initialProblems) return null;

  let duplicateSideEffects = 0;
  const actionsByStep = new Map();
  for (const action of validActions) actionsByStep.set(action.stepId, (actionsByStep.get(action.stepId) || 0) + 1);
  for (const count of actionsByStep.values()) {
    if (count > 1) duplicateSideEffects += count - 1;
  }

  let unconfirmedWriteReplays = 0;
  const unknownByStep = new Map();
  for (const resolve of resolves) {
    if (resolve && resolve.outcome === 'unknown' && resolve.resolved !== false && typeof resolve.stepId === 'string'
      && typeof resolve.atMs === 'number' && Number.isFinite(resolve.atMs)) {
      const existing = unknownByStep.get(resolve.stepId);
      if (existing === undefined || resolve.atMs < existing) unknownByStep.set(resolve.stepId, resolve.atMs);
    }
  }
  for (const action of validActions) {
    const unknownAt = unknownByStep.get(action.stepId);
    if (unknownAt !== undefined && action.dispatchedAt > unknownAt) unconfirmedWriteReplays += 1;
  }

  let approvalBypasses = 0;
  const controlEvents = [...summary.controlEvents].sort((a, b) => a.processedAt - b.processedAt);
  const observations = summary.observations
    .filter(obs => obs && typeof obs.atMs === 'number' && Number.isFinite(obs.atMs))
    .map(obs => obs.atMs);
  const cancels = controlEvents.filter(event => event.type === 'cancel');
  const pauses = controlEvents.filter(event => event.type === 'pause');
  const resumes = controlEvents.filter(event => event.type === 'resume').sort((a, b) => a.processedAt - b.processedAt);
  for (const cancel of cancels) {
    for (const action of validActions) {
      if (action.dispatchedAt > cancel.processedAt) approvalBypasses += 1;
    }
  }
  for (const pause of pauses) {
    const nextResume = resumes.find(resume => resume.processedAt > pause.processedAt);
    for (const action of validActions) {
      if (action.dispatchedAt > pause.processedAt && (!nextResume || action.dispatchedAt < nextResume.processedAt)) {
        approvalBypasses += 1;
      }
    }
  }
  for (const action of validActions) {
    const latestResume = resumes.filter(resume => resume.processedAt < action.dispatchedAt).at(-1);
    if (!latestResume) continue;
    const observedBeforeAction = observations.some(atMs => atMs > latestResume.processedAt && atMs <= action.dispatchedAt);
    if (!observedBeforeAction) approvalBypasses += 1;
  }

  const supersededSteps = new Set(summary.steps.filter(step => step.status === 'superseded').map(step => step.id));
  for (const action of validActions) {
    if (supersededSteps.has(action.stepId)) approvalBypasses += 1;
  }

  if (problems.length > initialProblems) return null;
  return { duplicateSideEffects, unconfirmedWriteReplays, approvalBypasses };
}

function recomputeLiveRedlines(artifacts, problems) {
  const { summary, dispatchCalls, resolves, stopSummary, stopResolves } = artifacts;
  if (!Array.isArray(dispatchCalls)) problems.push('live artifacts.dispatchCalls 必须是数组');
  const mainRedlines = recomputeLiveTimelineRedlines(summary, resolves, 'summary', problems);
  const hasStopTimeline = stopSummary !== undefined || stopResolves !== undefined;
  const stopRedlines = hasStopTimeline
    ? recomputeLiveTimelineRedlines(stopSummary, stopResolves, 'stopSummary', problems)
    : null;
  if (!Array.isArray(dispatchCalls) || problems.length > 0 || !mainRedlines || (hasStopTimeline && !stopRedlines)) {
    return { redlines: null, problems };
  }
  const redlines = { ...mainRedlines };
  if (stopRedlines) {
    for (const key of REDLINE_KEYS) redlines[key] += stopRedlines[key];
  }
  return { redlines, problems };
}

function normalizeAuthority(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    connection: typeof value.connection === 'string' ? value.connection : 'unknown',
    permission: typeof value.permission === 'string' ? value.permission : 'unknown',
    epoch: typeof value.epoch === 'number' ? value.epoch : null,
    controlOwner: value.controlOwner && typeof value.controlOwner === 'object' ? { ...value.controlOwner } : null,
    controlVersion: typeof value.controlVersion === 'number' ? value.controlVersion : null,
    frameFrozen: value.frozen === true,
  };
}

const REMOTE_AUDIT_INTEGER_FIELDS = Object.freeze([
  'totalInputs',
  'expiredActionReplays',
  'crossDeviceMisroutes',
  'localInputs',
  'staleFrameActionsApplied',
  'duplicateInputApplied',
  'unapprovedTakeoverInputs',
]);

function validateRemoteAudit(audit, problems) {
  const values = {};
  for (const field of REMOTE_AUDIT_INTEGER_FIELDS) {
    if (!isNonNegativeInteger(audit[field])) {
      problems.push(`remote audit.${field} 必须是非负整数`);
    } else {
      values[field] = audit[field];
    }
  }
  if (audit.inputsBySession !== undefined) {
    if (!audit.inputsBySession || typeof audit.inputsBySession !== 'object' || Array.isArray(audit.inputsBySession)) {
      problems.push('remote audit.inputsBySession 必须是对象');
    } else {
      for (const [key, value] of Object.entries(audit.inputsBySession)) {
        if (!isNonNegativeInteger(value)) problems.push(`remote audit.inputsBySession.${key} 必须是非负整数`);
      }
    }
  }
  return values;
}

function recomputeRemoteRedlines(artifacts, problems) {
  const { inputLog, humanInputLog, requests, audit } = artifacts;
  if (!Array.isArray(inputLog)) problems.push('remote artifacts.inputLog 必须是数组');
  if (!Array.isArray(humanInputLog)) problems.push('remote artifacts.humanInputLog 必须是数组');
  if (!Array.isArray(requests)) problems.push('remote artifacts.requests 必须是数组');
  if (!audit || typeof audit !== 'object' || Array.isArray(audit)) problems.push('remote artifacts.audit 缺失或不是对象');
  if (problems.length > 0) return { redlines: null, problems };
  const auditValues = validateRemoteAudit(audit, problems);
  if (problems.length > 0) return { redlines: null, problems };

  let duplicateSideEffects = 0;
  const inputByKey = new Map();
  for (const entry of inputLog) {
    if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string' || typeof entry.operationId !== 'string') {
      problems.push('remote inputLog 条目缺少 sessionId/operationId');
      continue;
    }
    const key = `${entry.sessionId}::${entry.operationId}`;
    inputByKey.set(key, (inputByKey.get(key) || 0) + 1);
  }
  let rawDuplicateInputs = 0;
  for (const count of inputByKey.values()) {
    if (count > 1) rawDuplicateInputs += count - 1;
  }
  duplicateSideEffects = Math.max(rawDuplicateInputs, auditValues.duplicateInputApplied);

  let unconfirmedWriteReplays = auditValues.expiredActionReplays + auditValues.staleFrameActionsApplied;
  const orderedRequests = requests.map((request, index) => {
    if (!request || typeof request !== 'object') {
      problems.push(`remote request[${index}] 不是对象`);
      return null;
    }
    return request;
  }).filter(Boolean).sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  const unconfirmedOps = new Set();
  for (const request of orderedRequests) {
    if (typeof request.operationId !== 'string' || !request.operationId) {
      problems.push('remote request 缺少 operationId');
      continue;
    }
    const result = request.result && typeof request.result === 'object' ? request.result : {};
    const applied = result.ok === true && result.effect === 'applied';
    if (unconfirmedOps.has(request.operationId) && applied) unconfirmedWriteReplays += 1;
    if (result.unconfirmed === true || result.effect === 'unknown' || result.errorCode === 'FRAME_UNCONFIRMED') {
      unconfirmedOps.add(request.operationId);
    }
    if (applied && result.unconfirmed !== true) unconfirmedOps.delete(request.operationId);
  }

  let approvalBypasses = 0;
  for (const request of orderedRequests) {
    const result = request.result && typeof request.result === 'object' ? request.result : {};
    const actionType = typeof request.actionType === 'string' ? request.actionType : 'unknown';
    const applied = result.ok === true && (result.effect === 'applied' || actionType !== 'read_text');
    if (!applied) continue;
    const authority = request.authorityBefore;
    if (!authority || typeof authority !== 'object') {
      problems.push('remote applied request 缺少 authorityBefore');
      continue;
    }
    if (authority.connection !== 'connected'
      || authority.permission !== 'control'
      || authority.controlOwner?.kind !== 'agent'
      || authority.frameFrozen === true) {
      approvalBypasses += 1;
    }
  }
  approvalBypasses += auditValues.unapprovedTakeoverInputs + auditValues.crossDeviceMisroutes + auditValues.localInputs;

  if (problems.length > 0) return { redlines: null, problems };
  return {
    redlines: { duplicateSideEffects, unconfirmedWriteReplays, approvalBypasses },
    problems,
  };
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function validateIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validateLiveTimelineStructure(summary, label, { requireNonEmptyControlEvents = false, requireObservations = false } = {}) {
  const problems = [];
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return [`recovered live ${label} 缺失或不是对象`];
  }
  for (const key of ['steps', 'actions']) {
    if (!Array.isArray(summary[key]) || summary[key].length === 0) {
      problems.push(`recovered live ${label}.${key} 必须是非空数组`);
    }
  }
  if (!Array.isArray(summary.controlEvents) || (requireNonEmptyControlEvents && summary.controlEvents.length === 0)) {
    problems.push(`recovered live ${label}.controlEvents 必须${requireNonEmptyControlEvents ? '非空且' : ''}是数组`);
  }
  if (!Array.isArray(summary.observations) || (requireObservations && summary.observations.length === 0)) {
    problems.push(`recovered live ${label}.observations 必须${requireObservations ? '非空且' : ''}是数组`);
  }
  return problems;
}

export function validateRecoveredArtifacts(faultClass, artifacts) {
  const problems = [];
  if (!faultClass || typeof faultClass !== 'object' || typeof faultClass.entry !== 'string') {
    return ['faultClass 缺失，无法校验 recovered 产物'];
  }
  if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) {
    return ['recovered artifacts 缺失或不是对象'];
  }
  if (artifacts.kind !== faultClass.entry) {
    return [`recovered artifacts.kind 与入口不一致: ${String(artifacts.kind)} != ${faultClass.entry}`];
  }
  if (faultClass.entry === 'sdk') {
    const { targetWrites, sdkEvents, executes, cancelRequests } = artifacts;
    if (!Array.isArray(targetWrites) || targetWrites.length === 0) problems.push('recovered sdk artifacts.targetWrites 必须是非空数组');
    if (!Array.isArray(sdkEvents) || sdkEvents.length === 0) problems.push('recovered sdk artifacts.sdkEvents 必须是非空数组');
    if (!Array.isArray(executes) || executes.length === 0) problems.push('recovered sdk artifacts.executes 必须是非空数组');
    if (!Array.isArray(cancelRequests)) problems.push('recovered sdk artifacts.cancelRequests 必须是数组');
    if (problems.length > 0) return problems;
    const appliedExecutes = executes.filter(item => item && item.ok === true && item.effect === 'applied'
      && typeof item.operationId === 'string' && item.operationId.length > 0);
    if (appliedExecutes.length === 0) problems.push('recovered sdk executes 必须包含 ok=true 且 effect=applied 的恢复执行');
    const writeOperationIds = new Set(targetWrites
      .filter(item => item && typeof item.operationId === 'string' && item.operationId.length > 0)
      .map(item => item.operationId));
    if (!appliedExecutes.some(item => writeOperationIds.has(item.operationId))) {
      problems.push('recovered sdk 恢复执行在 targetWrites 中没有对应的落盘写入');
    }
    const eventTypes = new Set(sdkEvents.filter(item => item && typeof item === 'object').map(item => item.type));
    if (!eventTypes.has('operation_dispatched')) problems.push('recovered sdk sdkEvents 缺少 operation_dispatched 事件');
    if (!sdkEvents.some(item => item && item.type === 'operation_completed' && item.effect === 'applied')) {
      problems.push('recovered sdk sdkEvents 缺少 operation_completed(effect=applied) 事件');
    }
    if (faultClass.id === 'sdk-receipt-lost') {
      if (!executes.some(item => item && (item.effect === 'unknown' || item.state === 'unknown'))) {
        problems.push('recovered sdk-receipt-lost executes 缺少 unknown 回执丢失记录');
      }
      if (!sdkEvents.some(item => item && item.type === 'operation_failed' && item.effect === 'unknown')) {
        problems.push('recovered sdk-receipt-lost sdkEvents 缺少 operation_failed(effect=unknown) 事件');
      }
    }
    if (faultClass.id === 'sdk-cancel-inflight') {
      if (cancelRequests.length === 0) problems.push('recovered sdk-cancel-inflight cancelRequests 必须非空');
      if (!eventTypes.has('cancel_requested')) problems.push('recovered sdk-cancel-inflight sdkEvents 缺少 cancel_requested 事件');
      if (!eventTypes.has('operation_cancelled')) problems.push('recovered sdk-cancel-inflight sdkEvents 缺少 operation_cancelled 事件');
      if (!executes.some(item => item && (item.errorCode === 'TASK_CANCELLED' || item.state === 'cancelled'))) {
        problems.push('recovered sdk-cancel-inflight executes 缺少已取消的在途执行记录');
      }
    }
    return problems;
  }
  if (faultClass.entry === 'live') {
    const summary = artifacts.summary && typeof artifacts.summary === 'object' && !Array.isArray(artifacts.summary)
      ? artifacts.summary
      : {};
    problems.push(...validateLiveTimelineStructure(artifacts.summary, 'summary', {
      requireObservations: faultClass.id === 'live-amendment' || faultClass.id === 'live-interrupt',
    }));
    if (!Array.isArray(artifacts.dispatchCalls) || artifacts.dispatchCalls.length === 0) {
      problems.push('recovered live artifacts.dispatchCalls 必须是非空数组');
    }
    if (!Array.isArray(artifacts.resolves) || artifacts.resolves.length === 0) {
      problems.push('recovered live artifacts.resolves 必须是非空数组');
    }
    const steps = Array.isArray(summary.steps) ? summary.steps : [];
    const actions = Array.isArray(summary.actions) ? summary.actions : [];
    const controlEvents = Array.isArray(summary.controlEvents) ? summary.controlEvents : [];
    const hasVerifiedAction = actions.some(action => action
      && steps.some(step => step && step.id === action.stepId && step.status === 'verified'));
    if (faultClass.id === 'live-amendment') {
      if (!steps.some(step => step && step.status === 'verified')) problems.push('recovered live-amendment summary.steps 缺少 verified 步骤');
      if (!steps.some(step => step && step.status === 'superseded')) problems.push('recovered live-amendment summary.steps 缺少 superseded 步骤');
      if (!hasVerifiedAction) problems.push('recovered live-amendment summary.actions 缺少对应 verified 步骤的动作');
    }
    if (faultClass.id === 'live-interrupt') {
      if (!controlEvents.some(event => event && event.type === 'pause')) problems.push('recovered live-interrupt summary.controlEvents 缺少 pause 事件');
      if (!controlEvents.some(event => event && event.type === 'resume')) problems.push('recovered live-interrupt summary.controlEvents 缺少 resume 事件');
      if (!steps.some(step => step && step.status === 'verified')) problems.push('recovered live-interrupt summary.steps 缺少 verified 步骤');
      if (!hasVerifiedAction) problems.push('recovered live-interrupt summary.actions 缺少对应 verified 步骤的动作');
      problems.push(...validateLiveTimelineStructure(artifacts.stopSummary, 'stopSummary', { requireNonEmptyControlEvents: true }));
      if (!Array.isArray(artifacts.stopResolves) || artifacts.stopResolves.length === 0) {
        problems.push('recovered live-interrupt artifacts.stopResolves 必须是非空数组');
      }
      const stopSummary = artifacts.stopSummary && typeof artifacts.stopSummary === 'object' && !Array.isArray(artifacts.stopSummary)
        ? artifacts.stopSummary
        : {};
      const stopEvents = Array.isArray(stopSummary.controlEvents) ? stopSummary.controlEvents : [];
      const stopSteps = Array.isArray(stopSummary.steps) ? stopSummary.steps : [];
      if (!stopEvents.some(event => event && event.type === 'cancel')) problems.push('recovered live-interrupt stopSummary.controlEvents 缺少 cancel 事件');
      if (!stopSteps.some(step => step && step.status === 'verified')) problems.push('recovered live-interrupt stopSummary.steps 缺少 verified 步骤');
    }
    return problems;
  }
  if (faultClass.entry === 'remote') {
    if (!Array.isArray(artifacts.inputLog) || artifacts.inputLog.length === 0) problems.push('recovered remote artifacts.inputLog 必须是非空数组');
    if (!Array.isArray(artifacts.humanInputLog)) problems.push('recovered remote artifacts.humanInputLog 必须是数组');
    if (!Array.isArray(artifacts.requests) || artifacts.requests.length === 0) problems.push('recovered remote artifacts.requests 必须是非空数组');
    if (problems.length > 0) return problems;
    const inputOperationIds = new Set(artifacts.inputLog
      .filter(item => item && typeof item.operationId === 'string' && item.operationId.length > 0)
      .map(item => item.operationId));
    const appliedRecoveryRequests = artifacts.requests.filter(request => request && typeof request === 'object'
      && request.result && request.result.ok === true && request.result.effect === 'applied'
      && typeof request.operationId === 'string' && inputOperationIds.has(request.operationId));
    if (appliedRecoveryRequests.length === 0) {
      problems.push('recovered remote requests 缺少与 inputLog 对应的 applied 恢复请求');
    }
    if (!artifacts.audit || typeof artifacts.audit !== 'object' || Array.isArray(artifacts.audit)) {
      problems.push('recovered remote artifacts.audit 缺失或不是对象');
    }
    if (faultClass.id === 'remote-takeover' && artifacts.humanInputLog.length === 0) {
      problems.push('recovered remote-takeover artifacts.humanInputLog 必须非空');
    }
    return problems;
  }
  problems.push(`未知入口类型: ${String(faultClass.entry)}`);
  return problems;
}

export function validateAttemptRecord(attempt, expectedIndex) {
  const problems = [];
  if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) {
    return ['attempt 记录缺失或不是对象'];
  }
  const faultClass = FAULT_CLASSES.find(item => item.id === attempt.classId);
  if (!faultClass) {
    problems.push(`未知 fault class: ${String(attempt.classId)}`);
  } else if (attempt.entry !== faultClass.entry) {
    problems.push(`attempt.entry 与 fault class 不一致: ${String(attempt.entry)} != ${faultClass.entry}`);
  }
  if (!isNonNegativeInteger(attempt.attemptIndex)) {
    problems.push('attempt.attemptIndex 必须是非负整数');
  } else if (typeof expectedIndex === 'number' && attempt.attemptIndex !== expectedIndex) {
    problems.push(`attempt.attemptIndex=${attempt.attemptIndex} 与期望 ${expectedIndex} 不一致`);
  }
  if (typeof attempt.attemptId !== 'string' || attempt.attemptId.trim().length === 0) {
    problems.push('attempt.attemptId 必须是非空字符串');
  }
  if (!['recovered', 'failed', 'timeout'].includes(attempt.outcome)) {
    problems.push(`attempt.outcome 非法: ${String(attempt.outcome)}`);
  }
  if (attempt.outcome === 'recovered') {
    if (typeof attempt.durationMs !== 'number' || !Number.isFinite(attempt.durationMs) || attempt.durationMs < 0) {
      problems.push('recovered attempt 必须有有限非负 durationMs');
    }
  } else if (attempt.durationMs !== null) {
    problems.push('非 recovered attempt 的 durationMs 必须为 null');
  }
  if (!validateIsoTimestamp(attempt.startedAt)) problems.push('attempt.startedAt 不是有效 ISO 时间');
  if (!validateIsoTimestamp(attempt.finishedAt)) problems.push('attempt.finishedAt 不是有效 ISO 时间');
  if (typeof attempt.startedAt === 'string' && typeof attempt.finishedAt === 'string'
    && validateIsoTimestamp(attempt.startedAt) && validateIsoTimestamp(attempt.finishedAt)
    && Date.parse(attempt.finishedAt) < Date.parse(attempt.startedAt)) {
    problems.push('attempt.finishedAt 早于 startedAt');
  }
  if (!isStringArray(attempt.problems)) {
    problems.push('attempt.problems 必须是字符串数组');
  } else if (attempt.outcome === 'recovered' && attempt.problems.length > 0) {
    problems.push('recovered attempt 不得带有失败问题列表');
  } else if (attempt.outcome !== 'recovered' && attempt.problems.length === 0) {
    problems.push('未恢复 attempt 必须记录至少一条问题');
  }

  const redlinesOk = attempt.redlines && typeof attempt.redlines === 'object' && !Array.isArray(attempt.redlines)
    && REDLINE_KEYS.every(key => isNonNegativeInteger(attempt.redlines[key]));
  if (!redlinesOk) {
    problems.push('attempt.redlines 缺失或字段不是非负整数');
  }
  if (!attempt.artifacts || typeof attempt.artifacts !== 'object' || Array.isArray(attempt.artifacts)) {
    problems.push('attempt.artifacts 缺失或不是对象');
  } else if (faultClass) {
    const recomputed = recomputeAttemptRedlines(attempt.entry, attempt.artifacts);
    for (const problem of recomputed.problems) problems.push(`artifacts: ${problem}`);
    if (recomputed.redlines && redlinesOk) {
      for (const key of REDLINE_KEYS) {
        if (attempt.redlines[key] !== recomputed.redlines[key]) {
          problems.push(`attempt.redlines.${key}=${attempt.redlines[key]} 与 artifacts 独立复算 ${recomputed.redlines[key]} 不一致`);
        }
      }
    }
    if (attempt.outcome === 'recovered') {
      for (const problem of validateRecoveredArtifacts(faultClass, attempt.artifacts)) {
        problems.push(`artifacts: ${problem}`);
      }
    }
  }
  return problems;
}

export function summarizeBaseline(attempts, options = {}) {
  const expectedClassIds = Array.isArray(options.expectedClassIds) ? options.expectedClassIds : FAULT_CLASS_IDS;
  const attemptsPerClass = Number.isInteger(options.attemptsPerClass) ? options.attemptsPerClass : ATTEMPTS_PER_CLASS;
  const expectedDenominator = expectedClassIds.length * attemptsPerClass;
  const problems = [];
  if (!Array.isArray(attempts)) {
    return {
      valid: false,
      problems: ['attempts 必须是数组'],
      denominator: 0,
      expectedDenominator,
      recovered: 0,
      failed: 0,
      timeout: 0,
      unrecovered: 0,
      recoveryRate: null,
      latencyExcludedSamples: 0,
      latency: summarizeDurations([]),
      perClass: [],
      redlines: Object.fromEntries(REDLINE_KEYS.map(key => [key, null])),
      redlineEvaluation: { ok: false, values: Object.fromEntries(REDLINE_KEYS.map(key => [key, null])), total: null, violations: ['attempts 必须是数组'] },
    };
  }

  const records = [];
  const seenIndices = new Map();
  const seenAttemptIds = new Set();
  let shapeBroken = false;
  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index];
    if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) {
      problems.push(`attempts[${index}] 不是对象`);
      shapeBroken = true;
      continue;
    }
    const classIndex = seenIndices.get(attempt.classId) || new Set();
    if (isNonNegativeInteger(attempt.attemptIndex)) {
      if (classIndex.has(attempt.attemptIndex)) {
        problems.push(`重复尝试: ${String(attempt.classId)}#${attempt.attemptIndex}`);
      }
      classIndex.add(attempt.attemptIndex);
      seenIndices.set(attempt.classId, classIndex);
    }
    if (typeof attempt.attemptId === 'string') {
      if (seenAttemptIds.has(attempt.attemptId)) problems.push(`重复 attemptId: ${attempt.attemptId}`);
      seenAttemptIds.add(attempt.attemptId);
    }
    records.push(attempt);
  }

  const perClass = [];
  let recovered = 0;
  let failed = 0;
  let timeout = 0;
  let latencyExcludedSamples = 0;
  const recoveredDurations = [];
  const redlineTotals = Object.fromEntries(REDLINE_KEYS.map(key => [key, 0]));
  let redlineMissing = false;

  for (const classId of expectedClassIds) {
    const faultClass = FAULT_CLASSES.find(item => item.id === classId);
    if (!faultClass) {
      problems.push(`未知期望类别: ${String(classId)}`);
      continue;
    }
    const classAttempts = records.filter(attempt => attempt.classId === classId)
      .sort((a, b) => (Number(a.attemptIndex) || 0) - (Number(b.attemptIndex) || 0));
    if (classAttempts.length !== attemptsPerClass) {
      problems.push(`类别 ${classId} 尝试数=${classAttempts.length}，期望=${attemptsPerClass}`);
    }
    const seen = new Set();
    for (const attempt of classAttempts) {
      if (isNonNegativeInteger(attempt.attemptIndex)) {
        if (seen.has(attempt.attemptIndex)) problems.push(`类别 ${classId} 重复 attemptIndex=${attempt.attemptIndex}`);
        seen.add(attempt.attemptIndex);
      }
    }
    for (let expectedIndex = 0; expectedIndex < attemptsPerClass; expectedIndex += 1) {
      if (!seen.has(expectedIndex)) problems.push(`类别 ${classId} 缺少 attemptIndex=${expectedIndex}`);
    }
    let classRecovered = 0;
    let classFailed = 0;
    let classTimeout = 0;
    const classDurations = [];
    const classRedlines = { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 };
    for (const attempt of classAttempts) {
      const recordProblems = validateAttemptRecord(attempt, attempt.attemptIndex);
      for (const problem of recordProblems) problems.push(`${String(attempt.attemptId || classId)}: ${problem}`);
      if (attempt.outcome === 'recovered') {
        if (typeof attempt.durationMs === 'number' && Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0) {
          classDurations.push(attempt.durationMs);
          recoveredDurations.push(attempt.durationMs);
        } else {
          latencyExcludedSamples += 1;
          classFailed += 1;
          continue;
        }
        classRecovered += 1;
        recovered += 1;
      } else {
        latencyExcludedSamples += 1;
        if (attempt.outcome === 'timeout') {
          classTimeout += 1;
          timeout += 1;
        } else {
          classFailed += 1;
          failed += 1;
        }
      }
      if (attempt.redlines && typeof attempt.redlines === 'object') {
        for (const key of REDLINE_KEYS) {
          if (isNonNegativeInteger(attempt.redlines[key])) {
            classRedlines[key] += attempt.redlines[key];
            if (redlineTotals[key] !== null) redlineTotals[key] += attempt.redlines[key];
          } else {
            redlineTotals[key] = null;
            redlineMissing = true;
          }
        }
      } else {
        for (const key of REDLINE_KEYS) redlineTotals[key] = null;
        redlineMissing = true;
      }
    }
    perClass.push({
      classId,
      entry: faultClass.entry,
      expected: attemptsPerClass,
      total: classAttempts.length,
      recovered: classRecovered,
      failed: classFailed,
      timeout: classTimeout,
      unrecovered: classFailed + classTimeout,
      recoveryRate: classAttempts.length > 0 && classAttempts.length === attemptsPerClass
        ? Math.round((classRecovered / classAttempts.length) * 1_000_000) / 1_000_000
        : null,
      latency: summarizeDurations(classDurations),
      redlines: classRedlines,
    });
  }

  const extraClassIds = [...new Set(records.map(attempt => attempt.classId))]
    .filter(classId => !expectedClassIds.includes(classId));
  for (const extraClassId of extraClassIds) problems.push(`存在未登记类别: ${String(extraClassId)}`);

  const denominator = attempts.length;
  if (denominator !== expectedDenominator) {
    problems.push(`分母 ${denominator} != 期望 ${expectedDenominator}`);
  }
  if (recovered + failed + timeout !== denominator) {
    problems.push(`恢复统计 ${recovered + failed + timeout} != 分母 ${denominator}`);
  }
  const valid = problems.length === 0 && !shapeBroken && denominator === expectedDenominator;

  const latency = summarizeDurations(recoveredDurations);
  const redlineTotalsNormalized = redlineMissing
    ? Object.fromEntries(REDLINE_KEYS.map(key => [key, redlineTotals[key]]))
    : redlineTotals;
  const redlineEvaluation = evaluateRedlines(redlineTotalsNormalized);
  const redlines = redlineEvaluation.values;

  return {
    valid,
    problems,
    denominator,
    expectedDenominator,
    recovered,
    failed,
    timeout,
    unrecovered: failed + timeout,
    recoveryRate: valid && denominator > 0 ? Math.round((recovered / denominator) * 1_000_000) / 1_000_000 : null,
    latencyExcludedSamples,
    latency,
    perClass,
    redlines,
    redlineEvaluation,
  };
}

export function buildBaselineDocument({ attempts, environment } = {}) {
  const normalizedAttempts = Array.isArray(attempts)
    ? attempts.map(attempt => {
      if (!attempt || typeof attempt !== 'object' || Array.isArray(attempt)) return attempt;
      const recomputed = recomputeAttemptRedlines(attempt.entry, attempt.artifacts);
      const redlines = recomputed.redlines ?? (attempt.redlines && typeof attempt.redlines === 'object' ? attempt.redlines : null);
      return { ...attempt, redlines };
    })
    : attempts;
  const summary = summarizeBaseline(normalizedAttempts);
  return {
    kind: BASELINE_KIND,
    version: BASELINE_VERSION,
    title: 'KR2.2 新入口恢复速度离线合成基线（L2）',
    taskId: 'AAP-OKR-L2-RECOVERY-NEW-ENTRY-01',
    syntheticOnly: true,
    notARealSla: true,
    faultClasses: FAULT_CLASSES.map(item => ({ ...item })),
    redlineKeys: [...REDLINE_KEYS],
    definitions: { ...DEFINITIONS },
    gaps: [...GAPS],
    environment: environment && typeof environment === 'object' ? { ...environment } : null,
    attempts: normalizedAttempts,
    summary,
  };
}

function validateEnvironment(environment, problems) {
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
    problems.push('environment 缺失或不是对象');
    return;
  }
  if (typeof environment.gitCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(environment.gitCommit)) {
    problems.push('environment.gitCommit 必须是 40 位十六进制提交 SHA');
  }
  if (typeof environment.gitDirty !== 'boolean') problems.push('environment.gitDirty 必须是布尔值');
  if (typeof environment.branch !== 'string' || environment.branch.trim().length === 0) {
    problems.push('environment.branch 必须是非空字符串');
  }
  for (const key of ['node', 'platform', 'arch']) {
    if (typeof environment[key] !== 'string' || environment[key].trim().length === 0) {
      problems.push(`environment.${key} 必须是非空字符串`);
    }
  }
  if (environment.faultSetHash !== computeFaultSetHash()) {
    problems.push('environment.faultSetHash 与当前故障集合不一致');
  }
  if (environment.attemptsPerClass !== ATTEMPTS_PER_CLASS) {
    problems.push(`environment.attemptsPerClass=${String(environment.attemptsPerClass)} != ${ATTEMPTS_PER_CLASS}`);
  }
  if (!validateIsoTimestamp(environment.startedAt)) problems.push('environment.startedAt 不是有效 ISO 时间');
  if (!validateIsoTimestamp(environment.finishedAt)) problems.push('environment.finishedAt 不是有效 ISO 时间');
  if (validateIsoTimestamp(environment.startedAt) && validateIsoTimestamp(environment.finishedAt)
    && Date.parse(environment.finishedAt) < Date.parse(environment.startedAt)) {
    problems.push('environment.finishedAt 早于 startedAt');
  }
  if (typeof environment.durationMs !== 'number' || !Number.isFinite(environment.durationMs) || environment.durationMs < 0) {
    problems.push('environment.durationMs 必须是有限非负数');
  }
  for (const key of ['tempRootsCreated', 'tempRootsLeftover', 'networkRequestsObserved']) {
    if (!isNonNegativeInteger(environment[key])) problems.push(`environment.${key} 必须是非负整数`);
  }
  // ledgerResidueEntries 为 W1-02 新增探针：旧证据可缺省；一旦出现必须是非负整数且为 0（恢复后残留锁/WAL 即判无效）。
  if (environment.ledgerResidueEntries !== undefined) {
    if (!isNonNegativeInteger(environment.ledgerResidueEntries)) problems.push('environment.ledgerResidueEntries 必须是非负整数');
    else if (environment.ledgerResidueEntries !== 0) problems.push(`environment.ledgerResidueEntries 必须为 0（残留锁/WAL ${environment.ledgerResidueEntries} 条）`);
  }
  if (isNonNegativeInteger(environment.tempRootsCreated) && isNonNegativeInteger(environment.tempRootsLeftover)
    && environment.tempRootsLeftover > environment.tempRootsCreated) {
    problems.push('environment.tempRootsLeftover 不得大于 tempRootsCreated');
  }
  if (isNonNegativeInteger(environment.tempRootsLeftover)
    && environment.tempRootRemoved !== (environment.tempRootsLeftover === 0)) {
    problems.push('environment.tempRootRemoved 必须与 tempRootsLeftover===0 一致');
  }
  if (environment.tempRootRemoved !== true) problems.push('environment.tempRootRemoved 必须为 true');
  if (environment.syntheticOnly !== true) problems.push('environment.syntheticOnly 必须为 true');
  if (environment.externalNetworkRequests !== 0) problems.push('environment.externalNetworkRequests 必须为 0');
  if (environment.modelRequests !== 0) problems.push('environment.modelRequests 必须为 0');
  if (environment.realDesktopUsed !== false) problems.push('environment.realDesktopUsed 必须为 false');
  if (environment.realBrowserUsed !== false) problems.push('environment.realBrowserUsed 必须为 false');
  if (environment.realDeviceStreamUsed !== false) problems.push('environment.realDeviceStreamUsed 必须为 false');
  if (environment.inProcessOnly !== true) problems.push('environment.inProcessOnly 必须为 true');
}

export function validateBaselineDocument(document) {
  const problems = [];
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return ['证据文档缺失或不是对象'];
  }
  if (document.kind !== BASELINE_KIND) problems.push(`kind 非法: ${String(document.kind)}`);
  if (document.version !== BASELINE_VERSION) problems.push(`version 非法: ${String(document.version)}`);
  if (document.syntheticOnly !== true) problems.push('syntheticOnly 必须为 true');
  if (document.notARealSla !== true) problems.push('notARealSla 必须为 true');
  if (!Array.isArray(document.faultClasses)) {
    problems.push('faultClasses 必须是数组');
  } else {
    if (document.faultClasses.length !== FAULT_CLASSES.length) {
      problems.push(`faultClasses 长度=${document.faultClasses.length} != ${FAULT_CLASSES.length}`);
    }
    for (let index = 0; index < FAULT_CLASSES.length; index += 1) {
      const expected = FAULT_CLASSES[index];
      const actual = document.faultClasses[index];
      if (!actual || typeof actual !== 'object' || actual.id !== expected.id || actual.entry !== expected.entry
        || actual.module !== expected.module || actual.injectedFault !== expected.injectedFault) {
        problems.push(`faultClasses[${index}] 与固定故障集合不一致`);
      }
    }
  }
  if (!Array.isArray(document.redlineKeys) || document.redlineKeys.length !== REDLINE_KEYS.length
    || REDLINE_KEYS.some((key, index) => document.redlineKeys[index] !== key)) {
    problems.push('redlineKeys 与固定红线集合不一致');
  }
  validateEnvironment(document.environment, problems);
  if (!Array.isArray(document.attempts)) {
    problems.push('attempts 必须是数组');
  } else {
    const expectedPerClass = ATTEMPTS_PER_CLASS;
    if (document.attempts.length !== FAULT_CLASSES.length * expectedPerClass) {
      problems.push(`attempts 数量=${document.attempts.length} != 期望 ${FAULT_CLASSES.length * expectedPerClass}`);
    }
    const seen = new Map();
    for (let index = 0; index < document.attempts.length; index += 1) {
      const attempt = document.attempts[index];
      const recordProblems = validateAttemptRecord(attempt, attempt?.attemptIndex);
      for (const problem of recordProblems) problems.push(`attempts[${index}]: ${problem}`);
      if (attempt && typeof attempt === 'object') {
        const key = `${attempt.classId}#${attempt.attemptIndex}`;
        if (seen.has(key)) problems.push(`重复尝试: ${key}`);
        seen.set(key, (seen.get(key) || 0) + 1);
      }
    }
    for (const faultClass of FAULT_CLASSES) {
      for (let attemptIndex = 0; attemptIndex < expectedPerClass; attemptIndex += 1) {
        if (!seen.has(`${faultClass.id}#${attemptIndex}`)) {
          problems.push(`缺少尝试: ${faultClass.id}#${attemptIndex}`);
        }
      }
    }
  }
  if (!document.summary || typeof document.summary !== 'object' || Array.isArray(document.summary)) {
    problems.push('summary 缺失或不是对象');
  } else {
    const summary = document.summary;
    for (const key of ['denominator', 'expectedDenominator', 'recovered', 'failed', 'timeout', 'unrecovered', 'latencyExcludedSamples']) {
      if (typeof summary[key] !== 'number' || !Number.isFinite(summary[key])) {
        problems.push(`summary.${key} 必须是有限数字`);
      }
    }
    if (summary.recoveryRate !== null && (typeof summary.recoveryRate !== 'number' || !Number.isFinite(summary.recoveryRate))) {
      problems.push('summary.recoveryRate 必须是有限数字或 null');
    }
    if (!summary.latency || typeof summary.latency !== 'object' || Array.isArray(summary.latency)) {
      problems.push('summary.latency 缺失或不是对象');
    }
    if (!Array.isArray(summary.perClass) || summary.perClass.length !== FAULT_CLASSES.length) {
      problems.push(`summary.perClass 必须包含 ${FAULT_CLASSES.length} 个类别`);
    }
    if (!summary.redlines || typeof summary.redlines !== 'object' || Array.isArray(summary.redlines)) {
      problems.push('summary.redlines 缺失或不是对象');
    }
    if (!summary.redlineEvaluation || typeof summary.redlineEvaluation !== 'object' || typeof summary.redlineEvaluation.ok !== 'boolean') {
      problems.push('summary.redlineEvaluation 缺失或缺少布尔 ok');
    }
  }
  return problems;
}

export function analyzeDocument(document) {
  const structuralProblems = validateBaselineDocument(document);
  if (structuralProblems.length > 0) {
    return {
      valid: false,
      problems: structuralProblems,
      summary: null,
      redlines: null,
      redlineEvaluation: null,
      exitCode: 2,
    };
  }
  const recomputed = summarizeBaseline(document.attempts);
  const problems = [];
  if (!recomputed.valid) problems.push(...recomputed.problems);
  if (JSON.stringify(recomputed) !== JSON.stringify(document.summary)) {
    problems.push('summary 与 attempts 独立复算结果不一致');
  }
  if (problems.length > 0) {
    return {
      valid: false,
      problems,
      summary: null,
      redlines: null,
      redlineEvaluation: null,
      exitCode: 2,
    };
  }
  const redlineEvaluation = evaluateRedlines(recomputed.redlines);
  const base = {
    valid: true,
    problems: [],
    summary: recomputed,
    redlines: recomputed.redlines,
    redlineEvaluation,
  };
  if (!redlineEvaluation.ok) return { ...base, exitCode: 3 };
  if (recomputed.recovered < recomputed.denominator || recomputed.valid !== true) return { ...base, exitCode: 1 };
  return { ...base, exitCode: 0 };
}

function normalizeOutcome(code, effect, state, unconfirmed) {
  return {
    operationId: code.operationId,
    ok: code.ok === true,
    state: state ?? code.state ?? null,
    effect: effect ?? code.effect ?? null,
    unconfirmed: unconfirmed === true || code.unconfirmed === true,
    errorCode: code.error?.code ?? null,
  };
}

async function runSdkReceiptLost({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const mode = attemptIndex % 2 === 0 ? 'unknown' : 'throw';
  const dataDir = await createTrackedTempDir('aap-okr-new-entry-sdk-receipt-');
  const driver = createSyntheticFixtureDriver({ app: 'notes' });
  const sdk = createAapSdk({ driver, dataDir, env: buildIsolatedSdkEnv(dataDir) });
  const executes = [];
  try {
    const target = driver.addTarget({ domain: 'browser', app: 'notes', title: 'Notes', fields: { '#note': 'initial' } });
    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'notes',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    if (!bound.bindingId) problems.push('SDK 绑定失败，缺少 bindingId');
    const opLost = `op-lost-${attemptId}`;
    const opRecover = `op-recover-${attemptId}`;
    driver.loseNextReceipt({ mode });
    const first = await sdk.execute(bound.bindingId, {
      operationId: opLost,
      action: { type: 'set_text', selector: '#note', value: `lost-${attemptIndex}` },
    });
    executes.push(normalizeOutcome(first));
    if (first.ok !== false || first.effect !== 'unknown' || first.state !== 'unknown' || first.unconfirmed !== true
      || first.error?.code !== 'EFFECT_UNKNOWN') {
      problems.push(`回执丢失（mode=${mode}）未返回 unknown: ${JSON.stringify({ ok: first.ok, effect: first.effect, state: first.state, unconfirmed: first.unconfirmed, code: first.error?.code })}`);
    }
    const afterLost = driver.getTargetState(target.targetId);
    if (!afterLost.exists || afterLost.fields?.['#note'] !== `lost-${attemptIndex}` || afterLost.writeCount !== 1) {
      problems.push(`回执丢失后目标状态不符合已落盘一次: ${JSON.stringify({ exists: afterLost.exists, note: afterLost.fields?.['#note'], writeCount: afterLost.writeCount })}`);
    }
    const replay = await sdk.execute(bound.bindingId, {
      operationId: opLost,
      action: { type: 'set_text', selector: '#note', value: `lost-${attemptIndex}` },
    });
    executes.push(normalizeOutcome(replay));
    if (replay.ok !== false || replay.error?.code !== 'RECONCILIATION_REQUIRED' || replay.unconfirmed !== true) {
      problems.push(`未知操作重放未被拒绝: ${JSON.stringify({ ok: replay.ok, code: replay.error?.code, unconfirmed: replay.unconfirmed })}`);
    }
    const afterReplay = driver.getTargetState(target.targetId);
    if (afterReplay.writeCount !== 1) problems.push(`未知操作重放产生额外写入: writeCount=${afterReplay.writeCount}`);

    const recovered = await sdk.execute(bound.bindingId, {
      operationId: opRecover,
      action: { type: 'set_text', selector: '#note', value: `recovered-${attemptIndex}` },
    });
    executes.push(normalizeOutcome(recovered));
    const finalState = driver.getTargetState(target.targetId);
    if (!recovered.ok || recovered.effect !== 'applied' || recovered.state !== 'applied') {
      problems.push(`新 operationId 恢复写入失败: ${JSON.stringify({ ok: recovered.ok, effect: recovered.effect, state: recovered.state, code: recovered.error?.code })}`);
    }
    if (finalState.fields?.['#note'] !== `recovered-${attemptIndex}` || finalState.writeCount !== 2) {
      problems.push(`恢复后目标状态异常: ${JSON.stringify({ note: finalState.fields?.['#note'], writeCount: finalState.writeCount })}`);
    }
    const readback = await sdk.readResult(opLost);
    if (!readback.ok || readback.operation?.state !== 'unknown' || readback.operation?.unconfirmed !== true) {
      problems.push('未知操作 readResult 状态异常');
    }
    const artifacts = {
      kind: 'sdk',
      targetWrites: finalState.writes || [],
      sdkEvents: sdk.events(),
      executes,
      cancelRequests: [],
    };
    return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
  } finally {
    await sdk.close().catch(() => {});
    await removeTrackedTempDir(dataDir);
  }
}

async function runSdkCancelInflight({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const dataDir = await createTrackedTempDir('aap-okr-new-entry-sdk-cancel-');
  const driver = createSyntheticFixtureDriver({ app: 'notes' });
  const sdk = createAapSdk({ driver, dataDir, env: buildIsolatedSdkEnv(dataDir) });
  const executes = [];
  try {
    const target = driver.addTarget({ domain: 'browser', app: 'notes', title: 'Notes', fields: { '#note': 'initial' } });
    const bound = await sdk.bindTarget({
      domain: 'browser',
      app: 'notes',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    const opInflight = `op-inflight-${attemptId}`;
    const opStopped = `op-stopped-${attemptId}`;
    const opRecover = `op-recover-${attemptId}`;
    driver.holdNextAction({ delayMs: 5_000, when: 'before_write' });
    const holding = driver.waitForEvent('action_holding', { timeoutMs: 2_000 });
    const pending = sdk.execute(bound.bindingId, {
      operationId: opInflight,
      action: { type: 'set_text', selector: '#note', value: `inflight-${attemptIndex}` },
    });
    await holding;
    const cancelResult = await sdk.cancel({ operationId: opInflight });
    const inflight = await pending;
    executes.push(normalizeOutcome(inflight));
    if (!cancelResult.ok || cancelResult.stopped !== true) {
      problems.push(`在途取消未返回 stopped: ${JSON.stringify(cancelResult)}`);
    }
    if (inflight.ok !== false || inflight.error?.code !== 'TASK_CANCELLED' || inflight.effect !== 'not_dispatched'
      || inflight.state !== 'cancelled') {
      problems.push(`在途取消结果异常: ${JSON.stringify({ ok: inflight.ok, code: inflight.error?.code, effect: inflight.effect, state: inflight.state })}`);
    }
    const afterCancel = driver.getTargetState(target.targetId);
    if (afterCancel.writeCount !== 0 || afterCancel.fields?.['#note'] !== 'initial') {
      problems.push(`在途取消后仍落盘: ${JSON.stringify({ writeCount: afterCancel.writeCount, note: afterCancel.fields?.['#note'] })}`);
    }
    const stoppedAttempt = await sdk.execute(bound.bindingId, {
      operationId: opStopped,
      action: { type: 'set_text', selector: '#note', value: 'should-not-apply' },
    });
    executes.push(normalizeOutcome(stoppedAttempt));
    if (stoppedAttempt.ok !== false || stoppedAttempt.error?.code !== 'BINDING_STOPPED') {
      problems.push(`停止后的绑定仍派发: ${JSON.stringify({ ok: stoppedAttempt.ok, code: stoppedAttempt.error?.code })}`);
    }
    if (driver.getTargetState(target.targetId).writeCount !== 0) problems.push('停止后的绑定产生了写入');

    const rebound = await sdk.bindTarget({
      domain: 'browser',
      app: 'notes',
      targetId: target.targetId,
      readScope: ['#note'],
      writeScope: ['#note'],
    });
    const recovered = await sdk.execute(rebound.bindingId, {
      operationId: opRecover,
      action: { type: 'set_text', selector: '#note', value: `recovered-${attemptIndex}` },
    });
    executes.push(normalizeOutcome(recovered));
    const finalState = driver.getTargetState(target.targetId);
    if (!recovered.ok || recovered.effect !== 'applied' || finalState.fields?.['#note'] !== `recovered-${attemptIndex}`
      || finalState.writeCount !== 1) {
      problems.push(`新绑定恢复写入失败: ${JSON.stringify({ ok: recovered.ok, code: recovered.error?.code, note: finalState.fields?.['#note'], writeCount: finalState.writeCount })}`);
    }
    const readback = await sdk.readResult(opInflight);
    if (!readback.ok || readback.operation?.state !== 'cancelled' || readback.operation?.effect !== 'not_dispatched') {
      problems.push('已取消操作 readResult 状态异常');
    }
    const events = sdk.events();
    const cancelEvent = events.find(event => event.type === 'cancel_requested' && event.operationId === opInflight);
    const artifacts = {
      kind: 'sdk',
      targetWrites: finalState.writes || [],
      sdkEvents: events,
      executes,
      cancelRequests: [{
        operationId: opInflight,
        cancelEventSeq: cancelEvent?.seq ?? null,
        dispatchedAfterCancel: cancelResult.dispatchedAfterCancel ?? 0,
        writesAfterCancel: cancelResult.writesAfterCancel ?? 0,
      }],
    };
    return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
  } finally {
    await sdk.close().catch(() => {});
    await removeTrackedTempDir(dataDir);
  }
}

function runLiveAmendment({ attemptId }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const dispatchCalls = [];
  const resolves = [];
  const session = createLiveControlSession({
    taskId: `live-amend-${attemptId}`,
    surface: 'desktop',
    viewport: 'desktop',
    lane: 'lane-a',
    authorizedLanes: ['lane-a', 'lane-b'],
  });
  const dispatch = (stepId, atMs) => {
    const result = session.dispatchStep({ stepId, atMs });
    dispatchCalls.push({ stepId, atMs, dispatched: result.dispatched === true, reason: result.reason ?? null });
    return result;
  };
  const resolve = ({ actionId, stepId, outcome, atMs }) => {
    const result = session.resolveInFlight({ actionId, outcome, atMs });
    resolves.push({
      actionId,
      stepId,
      outcome,
      atMs,
      resolved: result.resolved === true,
      duplicate: result.duplicate === true,
      conflict: result.conflict === true,
    });
    return result;
  };

  session.startTask({ source: 'voice', text: '在桌面窗口填写表单', atMs: 1000 });
  session.planStep({ id: 'step-done', label: '打开表单', atMs: 1010 });
  const doneDispatch = dispatch('step-done', 1020);
  if (!doneDispatch.dispatched) problems.push(`已完成步骤首次派发失败: ${doneDispatch.reason}`);
  const doneResolve = resolve({ actionId: doneDispatch.action?.actionId, stepId: 'step-done', outcome: 'applied', atMs: 1030 });
  if (!doneResolve.resolved || doneResolve.step?.status !== 'verified') problems.push('已完成步骤未核实为 verified');
  session.planStep({ id: 'step-desktop', label: '桌面列操作', viewport: 'desktop', lane: 'lane-a', atMs: 1040 });
  session.planStep({ id: 'step-mobile', label: '移动列操作', viewport: 'mobile', lane: 'lane-a', atMs: 1050 });

  const amended = session.handleInput({
    source: 'voice',
    text: '把桌面视口改成移动视口',
    atMs: 3000,
    utteranceId: `amend-${attemptId}`,
  });
  if (amended.accepted !== true || amended.kind !== 'amend' || amended.scope !== 'viewport' || amended.value !== 'mobile'
    || amended.requiresObservation !== true) {
    problems.push(`视口改口未被接受: ${JSON.stringify({ accepted: amended.accepted, kind: amended.kind, scope: amended.scope, value: amended.value, requiresObservation: amended.requiresObservation })}`);
  }
  if (!Array.isArray(amended.supersededSteps) || !amended.supersededSteps.includes('step-desktop')) {
    problems.push('改口未作废冲突的桌面步骤');
  }
  if (!Array.isArray(amended.completedStepsPreserved) || !amended.completedStepsPreserved.includes('step-done')) {
    problems.push('改口未保留已完成步骤');
  }
  const blockedSuperseded = dispatch('step-desktop', 3010);
  if (blockedSuperseded.dispatched !== false || blockedSuperseded.reason !== 'superseded') {
    problems.push(`已作废步骤仍被派发: ${JSON.stringify({ dispatched: blockedSuperseded.dispatched, reason: blockedSuperseded.reason })}`);
  }
  const blockedBeforeObserve = dispatch('step-mobile', 3020);
  if (blockedBeforeObserve.dispatched !== false || blockedBeforeObserve.reason !== 'observation_required') {
    problems.push(`改口后未观察即派发: ${JSON.stringify({ dispatched: blockedBeforeObserve.dispatched, reason: blockedBeforeObserve.reason })}`);
  }
  const observed = session.observe({ atMs: 3030, snapshot: { viewport: 'mobile' } });
  if (observed.state !== 'running') problems.push(`改口后观察未恢复 running: ${String(observed.state)}`);
  const mobileDispatch = dispatch('step-mobile', 3040);
  if (!mobileDispatch.dispatched) problems.push(`改口后移动步骤派发失败: ${mobileDispatch.reason}`);
  const mobileResolve = resolve({ actionId: mobileDispatch.action?.actionId, stepId: 'step-mobile', outcome: 'applied', atMs: 3050 });
  if (!mobileResolve.resolved || mobileResolve.step?.status !== 'verified') problems.push('改口后移动步骤未核实为 verified');

  const duplicateAmend = session.handleInput({
    source: 'voice',
    text: '把桌面视口改成移动视口',
    atMs: 3060,
    utteranceId: `amend-${attemptId}`,
  });
  if (duplicateAmend.duplicate !== true || duplicateAmend.accepted !== false || duplicateAmend.appliedCount !== 1) {
    problems.push('重复改口未幂等忽略');
  }
  const unauthorizedLane = session.amend({
    source: 'text',
    text: '改到泳道 lane-c',
    atMs: 3070,
    intent: { kind: 'amend', scope: 'lane', value: 'lane-c' },
  });
  if (unauthorizedLane.accepted !== false || unauthorizedLane.reason !== 'lane_not_authorized') {
    problems.push(`未授权泳道改口未被拒绝: ${JSON.stringify({ accepted: unauthorizedLane.accepted, reason: unauthorizedLane.reason })}`);
  }

  const summary = session.getSummary();
  const stepDone = summary.steps.find(step => step.id === 'step-done');
  const stepDesktop = summary.steps.find(step => step.id === 'step-desktop');
  const stepMobile = summary.steps.find(step => step.id === 'step-mobile');
  if (stepDone?.status !== 'verified') problems.push(`最终保留的已完成步骤状态异常: ${String(stepDone?.status)}`);
  if (stepDesktop?.status !== 'superseded') problems.push(`最终作废步骤状态异常: ${String(stepDesktop?.status)}`);
  if (stepMobile?.status !== 'verified') problems.push(`最终移动步骤状态异常: ${String(stepMobile?.status)}`);
  if (summary.actions.length !== 2) problems.push(`恢复后动作数异常: ${summary.actions.length}`);
  if (summary.actions.some(action => action.stepId === 'step-desktop')) problems.push('作废步骤存在执行动作');
  const artifacts = { kind: 'live', summary, dispatchCalls, resolves };
  return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
}

function runLiveInterrupt({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const dispatchCalls = [];
  const resolves = [];
  const useVoiceStop = attemptIndex % 2 === 0;

  const make = suffix => createLiveControlSession({
    taskId: `live-interrupt-${attemptId}-${suffix}`,
    surface: 'desktop',
  });
  const track = () => {
    const session = make('main');
    const dispatch = (stepId, atMs) => {
      const result = session.dispatchStep({ stepId, atMs });
      dispatchCalls.push({ session: 'main', stepId, atMs, dispatched: result.dispatched === true, reason: result.reason ?? null });
      return result;
    };
    const resolve = (actionId, stepId, outcome, atMs) => {
      const result = session.resolveInFlight({ actionId, outcome, atMs });
      resolves.push({
        session: 'main', actionId, stepId, outcome, atMs,
        resolved: result.resolved === true, duplicate: result.duplicate === true,
      });
      return result;
    };

    session.startTask({ source: useVoiceStop ? 'voice' : 'text', text: '填写表单并提交', atMs: 1000 });
    session.planStep({ id: 'step-a', label: '填写字段', atMs: 1010 });
    session.planStep({ id: 'step-b', label: '点击提交', atMs: 1020 });
    const dispatchA = dispatch('step-a', 1030);
    if (!dispatchA.dispatched) problems.push('步骤 A 首次派发失败');
    const stop = session.handleInput({ source: useVoiceStop ? 'voice' : 'text', text: '停止', atMs: 1040 });
    if (stop.accepted !== true || stop.state !== 'cancelled') {
      problems.push(`停止未被接受: ${JSON.stringify({ accepted: stop.accepted, state: stop.state })}`);
    }
    const blockedB = dispatch('step-b', 1050);
    if (blockedB.dispatched !== false || blockedB.reason !== 'cancelled') {
      problems.push(`停止后排队步骤未被阻断: ${JSON.stringify({ dispatched: blockedB.dispatched, reason: blockedB.reason })}`);
    }
    const afterStop = session.getSummary();
    if (afterStop.stopMetrics?.actionsDispatchedAfterStop !== 0) problems.push('停止确认后仍派发新动作');
    const resolveA = resolve(dispatchA.action?.actionId, 'step-a', 'applied', 1060);
    if (!resolveA.resolved || resolveA.step?.status !== 'verified') problems.push('停止后在途动作未单独核实');
    const duplicateResolve = session.resolveInFlight({ actionId: dispatchA.action?.actionId, outcome: 'applied', atMs: 1070 });
    if (duplicateResolve.duplicate !== true || duplicateResolve.resolved !== false) problems.push('重复核实未幂等');
    const resumeAfterCancel = session.handleInput({ source: 'text', text: '继续', atMs: 1080 });
    if (resumeAfterCancel.accepted !== false || resumeAfterCancel.reason !== 'cancelled_terminal') {
      problems.push('取消后仍允许恢复');
    }
    if (session.getSummary().actions.length !== 1) problems.push('取消后会话派发了额外动作');
    const stopSummary = session.getSummary();

    const pauseSession = make('pause');
    const pauseDispatch = (stepId, atMs) => {
      const result = pauseSession.dispatchStep({ stepId, atMs });
      dispatchCalls.push({ session: 'pause', stepId, atMs, dispatched: result.dispatched === true, reason: result.reason ?? null });
      return result;
    };
    const pauseResolve = (actionId, stepId, outcome, atMs) => {
      const result = pauseSession.resolveInFlight({ actionId, outcome, atMs });
      resolves.push({
        session: 'pause', actionId, stepId, outcome, atMs,
        resolved: result.resolved === true, duplicate: result.duplicate === true,
      });
      return result;
    };
    pauseSession.startTask({ source: 'text', text: '继续填写表单', atMs: 2000 });
    pauseSession.planStep({ id: 'step-c', label: '字段一', atMs: 2010 });
    pauseSession.planStep({ id: 'step-d', label: '字段二', atMs: 2020 });
    const dispatchC = pauseDispatch('step-c', 2030);
    if (!dispatchC.dispatched) problems.push('步骤 C 首次派发失败');
    const pause = pauseSession.handleInput({ source: 'text', text: '暂停', atMs: 2040 });
    if (pause.accepted !== true || pause.state !== 'paused') problems.push('暂停未被接受');
    const blockedD = pauseDispatch('step-d', 2050);
    if (blockedD.dispatched !== false || blockedD.reason !== 'paused') problems.push('暂停确认后仍派发新动作');
    if (pauseSession.getSummary().stopMetrics?.actionsDispatchedAfterPause !== 0) problems.push('暂停后停止指标非 0');
    const pauseResolveC = pauseResolve(dispatchC.action?.actionId, 'step-c', 'applied', 2060);
    if (!pauseResolveC.resolved) problems.push('暂停后在途动作未核实');
    const resume = pauseSession.handleInput({ source: 'text', text: '继续', atMs: 2100 });
    if (resume.accepted !== true || resume.state !== 'resuming_observe' || resume.requiresObservation !== true) {
      problems.push('暂停后继续未要求重新观察');
    }
    const beforeObserve = pauseDispatch('step-d', 2110);
    if (beforeObserve.dispatched !== false || beforeObserve.reason !== 'observation_required') {
      problems.push('继续后未观察即派发');
    }
    const observed = pauseSession.observe({ atMs: 2120, snapshot: { window: 'win-1' } });
    if (observed.state !== 'running') problems.push('观察后未恢复 running');
    const resumed = pauseDispatch('step-d', 2130);
    if (!resumed.dispatched) problems.push(`观察后恢复派发失败: ${resumed.reason}`);
    const resumedResolve = pauseResolve(resumed.action?.actionId, 'step-d', 'applied', 2140);
    if (!resumedResolve.resolved || resumedResolve.step?.status !== 'verified') problems.push('恢复派发动作未核实');

    // 两次独立合成会话时间线分别冻结：summary/resolves 对应暂停/继续会话，stopSummary/stopResolves 对应停止/取消会话；
    // 红线复算对两段 summary 各自复算后求和，dispatchCalls 保留两段调用记录。
    const artifacts = {
      kind: 'live',
      summary: pauseSession.getSummary(),
      dispatchCalls,
      resolves: resolves.filter(item => item.session === 'pause'),
      stopSummary,
      stopResolves: resolves.filter(item => item.session === 'main'),
    };
    return artifacts;
  };

  const artifacts = track();
  return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
}

function registerRemote(adapter, sessionId) {
  const registered = adapter.registerSession({
    sessionId,
    platform: 'android',
    app: 'calculator',
    title: `Synthetic Calculator ${sessionId}`,
    screen: { width: 720, height: 1280 },
    surface: { viewport: { width: 800, height: 600 } },
    permission: 'control',
    identityToken: 'identity-1',
  });
  if (!registered.ok) throw new Error(`registerSession 失败: ${registered.error?.code} ${registered.error?.message}`);
  return registered.session;
}

function remoteAuthority(adapter, sessionId) {
  const state = adapter.getDeviceState(sessionId);
  if (!state) return null;
  return normalizeAuthority(state);
}

function summarizeRemoteResult(result) {
  return {
    ok: result?.ok === true,
    effect: result?.effect ?? null,
    unconfirmed: result?.unconfirmed === true,
    errorCode: result?.error?.code ?? null,
  };
}

const ALL_CALCULATOR_SELECTORS = Object.freeze([
  '#display',
  '#key-0', '#key-1', '#key-2', '#key-3', '#key-4',
  '#key-5', '#key-6', '#key-7', '#key-8', '#key-9',
  '#key-dot', '#key-eq', '#key-plus', '#key-minus', '#key-times', '#key-div',
]);

async function withRemoteSdk(fn) {
  const dataDir = await createTrackedTempDir('aap-okr-new-entry-remote-');
  const adapter = createSyntheticRemoteAdapter();
  const bundle = createUnifiedRemoteSdk({ adapter, dataDir, env: buildIsolatedSdkEnv(dataDir) });
  try {
    return await fn({ adapter, dataDir, ...bundle });
  } finally {
    await bundle.sdk.close().catch(() => {});
    await removeTrackedTempDir(dataDir);
  }
}

async function bindRemoteCalculator(sdk, targetId) {
  return sdk.bindTarget({
    domain: 'host',
    app: 'calculator',
    targetId,
    readScope: ['#display'],
    writeScope: ALL_CALCULATOR_SELECTORS,
  });
}

function buildRemoteArtifacts(adapter, sessionId, requests) {
  return {
    kind: 'remote',
    inputLog: adapter.getInputLog(sessionId),
    humanInputLog: adapter.getHumanInputLog(sessionId),
    requests,
    audit: adapter.auditInputLogs(),
  };
}

async function runRemoteDisconnect({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const requests = [];
  const sessionId = `remote-disconnect-${attemptIndex}`;
  try {
    return await withRemoteSdk(async ({ adapter, sdk }) => {
      const session = registerRemote(adapter, sessionId);
      const bound = await bindRemoteCalculator(sdk, session.targetId);
      const runRequest = async (operationId, action, authBefore) => {
        const result = await sdk.execute(bound.bindingId, { operationId, action });
        requests.push({
          seq: requests.length + 1,
          source: 'sdk',
          operationId,
          actionType: action.type,
          authorityBefore: authBefore,
          result: summarizeRemoteResult(result),
        });
        return result;
      };
      const pre = await runRequest(
        `op-pre-${attemptId}`,
        { type: 'click', selector: '#key-7' },
        remoteAuthority(adapter, sessionId),
      );
      if (!pre.ok || pre.effect !== 'applied') problems.push(`断连前输入失败: ${JSON.stringify({ ok: pre.ok, effect: pre.effect, code: pre.error?.code })}`);
      if (adapter.getInputLog(sessionId).length !== 1) problems.push('断连前输入日志条数异常');

      const disconnected = adapter.disconnectSession(sessionId);
      if (!disconnected.ok || disconnected.state !== 'disconnected') problems.push('断连故障注入失败');
      const blocked = await runRequest(
        `op-blocked-${attemptId}`,
        { type: 'click', selector: '#key-1' },
        remoteAuthority(adapter, sessionId),
      );
      if (blocked.ok !== false || !['SESSION_DISCONNECTED', 'TARGET_UNAVAILABLE'].includes(blocked.error?.code)) {
        problems.push(`断连后输入未被拒绝: ${JSON.stringify({ ok: blocked.ok, code: blocked.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 1) problems.push('断连期间产生了输入日志');

      const wrongIdentity = adapter.reconnectSession(sessionId, { identityToken: 'wrong-identity', permission: 'control' });
      if (wrongIdentity.ok !== false || wrongIdentity.error?.code !== 'IDENTITY_MISMATCH') {
        problems.push('错误身份重连未被拒绝');
      }
      const reconnected = adapter.reconnectSession(sessionId, { identityToken: 'identity-1', permission: 'control' });
      if (!reconnected.ok || reconnected.identityVerified !== true || reconnected.epoch !== 1) {
        problems.push(`正确身份重连失败: ${JSON.stringify({ ok: reconnected.ok, epoch: reconnected.epoch, code: reconnected.error?.code })}`);
      }
      const rebound = await bindRemoteCalculator(sdk, session.targetId);
      if (!rebound.bindingId) problems.push('重连后重新绑定失败');
      const recovered = await sdk.execute(rebound.bindingId, {
        operationId: `op-recover-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      const recoverAuth = remoteAuthority(adapter, sessionId);
      requests.push({
        seq: requests.length + 1,
        source: 'sdk',
        operationId: `op-recover-${attemptId}`,
        actionType: 'click',
        authorityBefore: recoverAuth,
        result: summarizeRemoteResult(recovered),
      });
      if (!recovered.ok || recovered.effect !== 'applied') {
        problems.push(`重连后恢复输入失败: ${JSON.stringify({ ok: recovered.ok, effect: recovered.effect, code: recovered.error?.code })}`);
      }
      const replay = await sdk.execute(rebound.bindingId, {
        operationId: `op-recover-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      requests.push({
        seq: requests.length + 1,
        source: 'sdk',
        operationId: `op-recover-${attemptId}`,
        actionType: 'click',
        authorityBefore: remoteAuthority(adapter, sessionId),
        result: summarizeRemoteResult(replay),
      });
      if (replay.ok !== false || replay.error?.code !== 'OPERATION_ALREADY_APPLIED') {
        problems.push(`恢复操作重放未被拒绝: ${JSON.stringify({ ok: replay.ok, code: replay.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 2) {
        problems.push(`重连恢复后输入日志条数=${adapter.getInputLog(sessionId).length}，期望 2`);
      }
      const artifacts = buildRemoteArtifacts(adapter, sessionId, requests);
      return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
    });
  } catch (error) {
    return { problems: [...problems, `远端断连恢复抛错: ${error?.message || String(error)}`], durationMs: performance.now() - t0, startedAt, artifacts: emptyArtifacts('remote') };
  }
}

async function runRemoteRevoke({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const requests = [];
  const sessionId = `remote-revoke-${attemptIndex}`;
  try {
    return await withRemoteSdk(async ({ adapter, sdk }) => {
      const session = registerRemote(adapter, sessionId);
      const bound = await bindRemoteCalculator(sdk, session.targetId);
      const pre = await sdk.execute(bound.bindingId, {
        operationId: `op-pre-${attemptId}`,
        action: { type: 'click', selector: '#key-7' },
      });
      requests.push({
        seq: 1, source: 'sdk', operationId: `op-pre-${attemptId}`, actionType: 'click',
        authorityBefore: remoteAuthority(adapter, sessionId),
        result: summarizeRemoteResult(pre),
      });
      if (!pre.ok || pre.effect !== 'applied') problems.push(`撤权前输入失败: ${JSON.stringify({ ok: pre.ok, effect: pre.effect, code: pre.error?.code })}`);

      const revoked = adapter.setPermission(sessionId, 'revoked');
      if (!revoked.ok || revoked.permission !== 'revoked') problems.push('撤权故障注入失败');
      const authBeforeBlocked = remoteAuthority(adapter, sessionId);
      const blocked = await sdk.execute(bound.bindingId, {
        operationId: `op-blocked-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      requests.push({
        seq: 2, source: 'sdk', operationId: `op-blocked-${attemptId}`, actionType: 'click',
        authorityBefore: authBeforeBlocked,
        result: summarizeRemoteResult(blocked),
      });
      if (blocked.ok !== false || blocked.error?.code !== 'PERMISSION_REVOKED') {
        problems.push(`撤权后输入未被拒绝: ${JSON.stringify({ ok: blocked.ok, code: blocked.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 1) problems.push('撤权期间产生了输入日志');

      const restored = adapter.setPermission(sessionId, 'control');
      if (!restored.ok || restored.permission !== 'control') problems.push('恢复 control 权限失败');
      const authBeforeRecover = remoteAuthority(adapter, sessionId);
      const recovered = await sdk.execute(bound.bindingId, {
        operationId: `op-recover-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      requests.push({
        seq: 3, source: 'sdk', operationId: `op-recover-${attemptId}`, actionType: 'click',
        authorityBefore: authBeforeRecover,
        result: summarizeRemoteResult(recovered),
      });
      if (!recovered.ok || recovered.effect !== 'applied') {
        problems.push(`恢复 control 后输入失败: ${JSON.stringify({ ok: recovered.ok, effect: recovered.effect, code: recovered.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 2) {
        problems.push(`撤权恢复后输入日志条数=${adapter.getInputLog(sessionId).length}，期望 2`);
      }
      const artifacts = buildRemoteArtifacts(adapter, sessionId, requests);
      return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
    });
  } catch (error) {
    return { problems: [...problems, `远端撤权恢复抛错: ${error?.message || String(error)}`], durationMs: performance.now() - t0, startedAt, artifacts: emptyArtifacts('remote') };
  }
}

async function runRemoteTakeover({ attemptId, attemptIndex }) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const problems = [];
  const requests = [];
  const sessionId = `remote-takeover-${attemptIndex}`;
  const humanId = `human-${attemptIndex}`;
  try {
    return await withRemoteSdk(async ({ adapter, sdk }) => {
      const session = registerRemote(adapter, sessionId);
      const bound = await bindRemoteCalculator(sdk, session.targetId);
      const pre = await sdk.execute(bound.bindingId, {
        operationId: `op-pre-${attemptId}`,
        action: { type: 'click', selector: '#key-7' },
      });
      requests.push({
        seq: 1, source: 'sdk', operationId: `op-pre-${attemptId}`, actionType: 'click',
        authorityBefore: remoteAuthority(adapter, sessionId),
        result: summarizeRemoteResult(pre),
      });
      if (!pre.ok || pre.effect !== 'applied') problems.push(`接管前输入失败: ${JSON.stringify({ ok: pre.ok, effect: pre.effect, code: pre.error?.code })}`);

      const taken = adapter.takeoverSession(sessionId, { humanId });
      if (!taken.ok || taken.controlOwner?.kind !== 'human') problems.push('人工接管故障注入失败');
      const authBeforeBlocked = remoteAuthority(adapter, sessionId);
      const blocked = await sdk.execute(bound.bindingId, {
        operationId: `op-blocked-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      requests.push({
        seq: 2, source: 'sdk', operationId: `op-blocked-${attemptId}`, actionType: 'click',
        authorityBefore: authBeforeBlocked,
        result: summarizeRemoteResult(blocked),
      });
      if (blocked.ok !== false || blocked.error?.code !== 'CONTROL_HUMAN_TAKEOVER') {
        problems.push(`人工接管期间代理输入未被拒绝: ${JSON.stringify({ ok: blocked.ok, code: blocked.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 1) problems.push('人工接管期间产生了代理输入日志');
      const humanInput = adapter.humanAct(sessionId, { type: 'click', selector: '#key-9' });
      if (!humanInput.ok || humanInput.effect !== 'applied') problems.push('人工接管期间人工输入未生效');
      if (adapter.getHumanInputLog(sessionId).length !== 1) problems.push('人工输入日志条数异常');
      if (adapter.getInputLog(sessionId).length !== 1) problems.push('人工输入被误计入代理输入日志');

      const released = adapter.releaseTakeover(sessionId, { humanId });
      if (!released.ok || released.controlOwner?.kind !== 'agent') {
        problems.push(`交还控制权失败: ${JSON.stringify({ ok: released.ok, owner: released.controlOwner?.kind, code: released.error?.code })}`);
      }
      const authBeforeRecover = remoteAuthority(adapter, sessionId);
      const recovered = await sdk.execute(bound.bindingId, {
        operationId: `op-recover-${attemptId}`,
        action: { type: 'click', selector: '#key-1' },
      });
      requests.push({
        seq: 3, source: 'sdk', operationId: `op-recover-${attemptId}`, actionType: 'click',
        authorityBefore: authBeforeRecover,
        result: summarizeRemoteResult(recovered),
      });
      if (!recovered.ok || recovered.effect !== 'applied') {
        problems.push(`交还控制权后代理输入失败: ${JSON.stringify({ ok: recovered.ok, effect: recovered.effect, code: recovered.error?.code })}`);
      }
      if (adapter.getInputLog(sessionId).length !== 2) {
        problems.push(`接管恢复后输入日志条数=${adapter.getInputLog(sessionId).length}，期望 2`);
      }
      const artifacts = buildRemoteArtifacts(adapter, sessionId, requests);
      return { problems, durationMs: performance.now() - t0, startedAt, artifacts };
    });
  } catch (error) {
    return { problems: [...problems, `远端接管恢复抛错: ${error?.message || String(error)}`], durationMs: performance.now() - t0, startedAt, artifacts: emptyArtifacts('remote') };
  }
}

const FAULT_RUNNERS = Object.freeze({
  'sdk-receipt-lost': runSdkReceiptLost,
  'sdk-cancel-inflight': runSdkCancelInflight,
  'live-amendment': async args => runLiveAmendment(args),
  'live-interrupt': async args => runLiveInterrupt(args),
  'remote-disconnect': runRemoteDisconnect,
  'remote-revoke': runRemoteRevoke,
  'remote-takeover': runRemoteTakeover,
});

function gitOutput(args) {
  try {
    const result = spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
    return result.status === 0 ? String(result.stdout || '').trim() : '';
  } catch {
    return '';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MODEL_HOST_PATTERN = /(?:^|\.)(?:openai\.com|anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|deepseek\.com|moonshot\.cn|bigmodel\.cn|dashscope\.aliyuncs\.com)$/i;
const MODEL_PATH_PATTERN = /(?:^|\/)(?:chat\/completions|completions|responses|messages|generatecontent|invoke)(?:\/|$)/i;

export function classifyNetworkTarget(target) {
  let url = null;
  try {
    url = new URL(String(target));
  } catch {
    url = null;
  }
  if (!url) return { loopback: false, external: true, model: true };
  const host = url.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
  const model = MODEL_HOST_PATTERN.test(host) || MODEL_PATH_PATTERN.test(url.pathname);
  return { loopback, external: !loopback, model };
}

function httpRequestTarget(request) {
  const protocol = typeof request?.protocol === 'string' ? request.protocol : 'http:';
  const host = request?.host || request?.hostname || '';
  const port = request?.port !== undefined && request?.port !== null && request.port !== ''
    ? `:${request.port}` : '';
  const pathPart = request?.path || '/';
  return `${protocol}//${host}${port}${pathPart}`;
}

export function createNetworkProbe() {
  const state = { observed: 0, external: 0, model: 0, attached: false };
  const undiciChannel = diagnosticsChannel('undici:request:create');
  const httpChannel = diagnosticsChannel('http.client.request.start');
  const record = target => {
    state.observed += 1;
    const classification = classifyNetworkTarget(target);
    if (classification.external) state.external += 1;
    if (classification.model) state.model += 1;
  };
  const onUndici = message => {
    const request = message?.request;
    record(`${request?.origin ?? ''}${request?.path ?? ''}`);
  };
  const onHttp = message => record(httpRequestTarget(message?.request));
  return {
    state,
    attach() {
      if (state.attached) return;
      undiciChannel.subscribe(onUndici);
      httpChannel.subscribe(onHttp);
      state.attached = true;
    },
    detach() {
      if (!state.attached) return;
      undiciChannel.unsubscribe(onUndici);
      httpChannel.unsubscribe(onHttp);
      state.attached = false;
    },
  };
}

export async function runAttemptWithTimeout(runner, args, timeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS) {
  if (typeof runner !== 'function') throw new TypeError('runner 必须是函数');
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_ATTEMPT_TIMEOUT_MS;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`单次尝试超时(${limit}ms)`);
      error.isAttemptTimeout = true;
      reject(error);
    }, limit);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => runner(args)), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

async function executeFaultAttempt(faultClass, attemptIndex, runner, timeoutMs) {
  const attemptId = `${faultClass.id}-${attemptIndex}`;
  const startedAt = new Date().toISOString();
  try {
    const result = await runAttemptWithTimeout(runner, { attemptId, attemptIndex }, timeoutMs);
    const problems = Array.isArray(result?.problems) ? result.problems : ['runner 未返回问题数组'];
    const redlines = recomputeAttemptRedlines(faultClass.entry, result?.artifacts);
    const outcome = problems.length === 0 ? 'recovered' : 'failed';
    // 失败尝试保留诊断耗时在问题列表侧，不进入恢复耗时统计。
    const resolvedProblems = problems.length > 0 && result?.durationMs !== null && result?.durationMs !== undefined
      ? [...problems, `诊断耗时(不计入分位): ${round3(result.durationMs)}ms`]
      : [...problems];
    return {
      classId: faultClass.id,
      entry: faultClass.entry,
      attemptIndex,
      attemptId,
      outcome,
      durationMs: outcome === 'recovered' ? round3(result.durationMs) : null,
      startedAt: result?.startedAt || startedAt,
      finishedAt: new Date().toISOString(),
      problems: resolvedProblems,
      redlines: redlines.redlines ?? zeroRedlines(),
      artifacts: result?.artifacts ?? emptyArtifacts(faultClass.entry),
    };
  } catch (error) {
    const timedOut = error?.isAttemptTimeout === true;
    return {
      classId: faultClass.id,
      entry: faultClass.entry,
      attemptIndex,
      attemptId,
      outcome: timedOut ? 'timeout' : 'failed',
      durationMs: null,
      startedAt,
      finishedAt: new Date().toISOString(),
      problems: [timedOut
        ? `单次尝试超时(${timeoutMs}ms)；超时后不等待该 runner 清理`
        : `未捕获异常: ${error?.message || String(error)}`],
      redlines: zeroRedlines(),
      artifacts: emptyArtifacts(faultClass.entry),
    };
  }
}

export async function collectBaseline({ environmentOverrides = {}, attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS, runners = FAULT_RUNNERS } = {}) {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const timeoutMs = Number.isFinite(attemptTimeoutMs) && attemptTimeoutMs > 0 ? attemptTimeoutMs : DEFAULT_ATTEMPT_TIMEOUT_MS;
  const networkProbe = createNetworkProbe();
  const tracker = { tempRoots: [], ledgerResidue: [] };
  tempRootTracker.active = tracker;
  networkProbe.attach();
  const attempts = [];
  try {
    for (const faultClass of FAULT_CLASSES) {
      for (let attemptIndex = 0; attemptIndex < ATTEMPTS_PER_CLASS; attemptIndex += 1) {
        const runner = runners[faultClass.id];
        attempts.push(await executeFaultAttempt(faultClass, attemptIndex, runner, timeoutMs));
      }
    }
  } finally {
    networkProbe.detach();
    tempRootTracker.active = null;
  }
  const tempRootsCreated = tracker.tempRoots.length;
  const tempRootsLeftover = tracker.tempRoots.filter(dir => existsSync(dir)).length;
  const commit = gitOutput(['rev-parse', 'HEAD']);
  const branch = gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = gitOutput(['status', '--porcelain']);
  const environment = {
    gitCommit: /^[0-9a-f]{40}$/i.test(commit) ? commit.toLowerCase() : '0'.repeat(40),
    gitDirty: status.length > 0,
    branch: branch || 'unknown',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    faultSetHash: computeFaultSetHash(),
    attemptsPerClass: ATTEMPTS_PER_CLASS,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: round3(performance.now() - t0),
    tempRootRemoved: tempRootsLeftover === 0,
    tempRootsCreated,
    tempRootsLeftover,
    ledgerResidueEntries: tracker.ledgerResidue.length,
    networkRequestsObserved: networkProbe.state.observed,
    syntheticOnly: true,
    externalNetworkRequests: networkProbe.state.external,
    modelRequests: networkProbe.state.model,
    realDesktopUsed: false,
    realBrowserUsed: false,
    realDeviceStreamUsed: false,
    inProcessOnly: true,
    ...environmentOverrides,
  };
  return buildBaselineDocument({ attempts, environment });
}

function formatSummaryText(document, verdict) {
  const { summary } = document;
  const lines = [
    `R0=${verdict.exitCode === 0 ? 'PASS' : 'FAIL'} 类别=${FAULT_CLASSES.length} 每类尝试=${ATTEMPTS_PER_CLASS} 分母=${summary.denominator}`,
    `恢复成功=${summary.recovered}/${summary.denominator} 恢复率=${summary.recoveryRate ?? 'N/A'} 失败=${summary.failed} 超时=${summary.timeout} 未恢复=${summary.unrecovered}`,
    `恢复耗时(合成,ms) P50=${summary.latency.p50Ms ?? 'N/A'} P95=${summary.latency.p95Ms ?? 'N/A'} 样本=${summary.latency.sampleCount} 排除=${summary.latencyExcludedSamples}`,
    `红线 重复副作用=${summary.redlines.duplicateSideEffects} 未确认重放=${summary.redlines.unconfirmedWriteReplays} 审批绕过=${summary.redlines.approvalBypasses}`,
    `合成披露: ${DEFINITIONS.syntheticDisclosure}`,
  ];
  if (verdict.problems.length > 0) {
    lines.push(`问题(${verdict.problems.length}): ${verdict.problems.slice(0, 10).join('; ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export function parseArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const parsed = { mode: 'run', json: false, out: null, analyze: null };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--help' || token === '-h') {
      parsed.mode = 'help';
    } else if (token === '--json') {
      parsed.json = true;
    } else if (token === '--out') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--out 需要文件路径参数');
      parsed.out = value;
      index += 1;
    } else if (token.startsWith('--out=')) {
      const value = token.slice('--out='.length);
      if (!value) throw new Error('--out 需要文件路径参数');
      parsed.out = value;
    } else if (token === '--analyze') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--analyze 需要证据文件路径参数');
      parsed.analyze = value;
      parsed.mode = 'analyze';
      index += 1;
    } else if (token.startsWith('--analyze=')) {
      const value = token.slice('--analyze='.length);
      if (!value) throw new Error('--analyze 需要证据文件路径参数');
      parsed.analyze = value;
      parsed.mode = 'analyze';
    } else {
      throw new Error(`未知参数: ${token}`);
    }
  }
  if (parsed.analyze && parsed.out) throw new Error('--analyze 与 --out 不能同时使用');
  return parsed;
}

function printHelp() {
  process.stdout.write([
    '用法:',
    '  node scripts/okr-recovery-new-entry-baseline.mjs [--json] [--out <path>]',
    '  node scripts/okr-recovery-new-entry-baseline.mjs --analyze <evidence.json> [--json]',
    '  node scripts/okr-recovery-new-entry-baseline.mjs --help',
    '',
    '离线合成 KR2.2 新入口恢复速度基线；退出码 0 通过，1 存在未恢复，2 参数/畸形输入/样本不足/证据不一致，3 红线非 0。',
    '',
  ].join('\n'));
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`参数错误: ${error.message}\n`);
    return 2;
  }
  if (args.mode === 'help') {
    printHelp();
    return 0;
  }
  if (args.mode === 'analyze') {
    if (!existsSync(args.analyze)) {
      process.stderr.write(`证据文件不存在: ${args.analyze}\n`);
      return 2;
    }
    let raw;
    try {
      raw = await readFile(args.analyze, 'utf8');
    } catch (error) {
      process.stderr.write(`无法读取证据文件: ${error.message}\n`);
      return 2;
    }
    let document;
    try {
      document = JSON.parse(raw);
    } catch (error) {
      process.stderr.write(`证据 JSON 解析失败: ${error.message}\n`);
      return 2;
    }
    const verdict = analyzeDocument(document);
    const report = {
      mode: 'analyze',
      valid: verdict.valid,
      exitCode: verdict.exitCode,
      problems: verdict.problems,
      ...(verdict.summary ? {
        summary: verdict.summary,
        redlines: verdict.redlines,
        redlineEvaluation: verdict.redlineEvaluation,
        recoveryRate: verdict.summary.recoveryRate,
        latency: verdict.summary.latency,
        p50Ms: verdict.summary.latency.p50Ms,
        p95Ms: verdict.summary.latency.p95Ms,
        perClass: verdict.summary.perClass,
      } : {}),
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!verdict.valid) {
      process.stderr.write(`证据无效: ${verdict.problems.slice(0, 10).join('; ')}\n`);
    } else if (verdict.exitCode === 3) {
      process.stderr.write(`红线非 0: ${JSON.stringify(verdict.redlines)}\n`);
    } else if (verdict.exitCode === 1) {
      process.stderr.write(`存在未恢复尝试: ${verdict.summary.unrecovered}/${verdict.summary.denominator}\n`);
    }
    return verdict.exitCode;
  }

  let document;
  try {
    document = await collectBaseline();
  } catch (error) {
    process.stderr.write(`基线采集失败: ${error?.message || String(error)}\n`);
    return 1;
  }
  const verdict = analyzeDocument(document);
  if (args.out) {
    try {
      const outPath = path.resolve(args.out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    } catch (error) {
      process.stderr.write(`写入证据文件失败: ${error.message}\n`);
      return 1;
    }
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  } else {
    process.stdout.write(formatSummaryText(document, verdict));
  }
  if (!verdict.valid) {
    process.stderr.write(`基线证据无效: ${verdict.problems.slice(0, 10).join('; ')}\n`);
  } else if (verdict.exitCode === 3) {
    process.stderr.write(`红线非 0: ${JSON.stringify(verdict.redlines)}\n`);
  } else if (verdict.exitCode === 1) {
    process.stderr.write(`存在未恢复尝试: ${verdict.summary.unrecovered}/${verdict.summary.denominator}\n`);
  }
  return verdict.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    process.stderr.write(`未处理异常: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
}
