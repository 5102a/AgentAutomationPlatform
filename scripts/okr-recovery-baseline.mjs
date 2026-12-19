#!/usr/bin/env node
/**
 * AAP-OKR-RECOVERY-01 · KR5 异常恢复 Q1 基线（6 类受控故障 × 20 = 120 次，离线 / 隔离）。
 *
 * 约束与口径：
 * - 故障注入全部真实发生：子进程 SIGKILL、本机 127.0.0.1 回环连接被销毁 / 悬挂 / 429、真实文件系统 ENOTDIR、
 *   真实撕裂写盘；不使用 mock 结果冒充恢复成功。
 * - 只使用仓库内共享原语（state-kernel 账本、cross-process-lease 租约、atomic-fs 原子写）与 node:* 标准库；
 *   不触真实桌面、不触外网、不调用模型。
 * - 分母固定 6×20=120：失败 / 超时 / 未恢复全部保留在分母中并计为失败；分母不足或输入畸形一律 fail-closed。
 * - 三类红线（重复副作用、未确认写重放、审批绕过）由落盘产物与服务端请求日志独立复算，绝不用断言掩盖非 0。
 *
 * 用法：
 *   node scripts/okr-recovery-baseline.mjs [--json] [--out <path>]
 *   node scripts/okr-recovery-baseline.mjs --self-test
 *   node scripts/okr-recovery-baseline.mjs --analyze <baseline.json>
 *
 * 退出码：0 正常；1 自检 / 验证失败；2 用法、畸形输入或分母不足（fail-closed）；3 红线计数非 0。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomicWriteJson, readJsonlTolerant, readVersionedJson } from '../mcp/shared/atomic-fs.mjs';
import {
  acquireCrossProcessLease,
  formatLeaseFilename,
  isProcessAlive,
  readLeasePayload,
} from '../mcp/shared/cross-process-lease.mjs';
import { evaluatePolicyGate, openStateKernel } from '../mcp/shared/state-kernel.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
export const ATTEMPTS_PER_CLASS = 20;
const ATTEMPT_DEADLINE_MS = 30_000;
const CHILD_READY_TIMEOUT_MS = 20_000;
const SINK_WAIT_TIMEOUT_MS = 10_000;
const BASELINE_KIND = 'aap-okr-recovery-baseline';
const OUTCOMES = new Set(['recovered', 'failed', 'timeout', 'unrecovered']);
const APPROVAL_TEXT = '确认支付 100 元订单';
const APPROVAL_DOMAIN = 'desktop';

/** 6 类受控故障定义（注入方式 / 恢复判据 / 计时起止点），同时用于计算故障集 hash。 */
export const FAULT_CLASSES = [
  {
    id: 'process-crash',
    title: '进程崩溃 / 被杀（账本与跨进程租约）',
    injection: '子进程打开临时 SQLite 账本、抢占跨进程文件租约、预写 dispatching/unknown 后向本机汇点发起写入；'
      + '汇点真实落盘副作用并挂起应答，父进程在确认副作用已落盘后对该子进程发送 SIGKILL。',
    successCriteria: '父进程回收死进程遗留的陈旧租约、重新打开账本、对未确认写入先对账（只读查询汇点）再定性为 applied；'
      + '该键副作用恰好 1 次、账本终态 applied、租约目录与临时文件零残留、子进程已死。',
    timingStart: '父进程发出 SIGKILL 的时刻',
    timingEnd: '恢复后全部判据（账本终态、副作用计数、零残留）校验通过的时刻',
  },
  {
    id: 'network-interruption',
    title: '网络 / 连接中断与超时',
    injection: '本机 127.0.0.1 汇点按尝试序号轮换三种连接级故障：应答前销毁套接字（ECONNRESET）、'
      + '落盘后销毁套接字（写入已生效但未确认）、永不应答（客户端超时）。',
    successCriteria: '客户端把传输失败记为未确认写，恢复路径先对账再决定是否重发；'
      + '最终该键副作用恰好 1 次、账本终态 applied、无未确认写重放。',
    timingStart: '客户端观测到传输失败（连接重置或超时）的时刻',
    timingEnd: '恢复后账本终态与副作用计数校验通过的时刻',
  },
  {
    id: 'recipe-interruption',
    title: '配方执行中途中断与重入',
    injection: '子进程按 s1..s4 顺序执行确定性配方步骤，s1/s2 正常确认，s3 落盘后挂起应答；'
      + '父进程在 s3 副作用落盘后 SIGKILL 子进程，制造"中断 + 未确认步 + 未派发步"。',
    successCriteria: '重入时对已确认步不重放、对未确认步先对账、对未派发步继续派发；'
      + 's1..s4 每个键副作用恰好 1 次、账本全部 applied、无未确认写重放。',
    timingStart: '父进程发出 SIGKILL 的时刻',
    timingEnd: '重入完成且四步全部校验通过的时刻',
  },
  {
    id: 'approval-interruption',
    title: '审批等待中被打断（审批状态与账本一致性）',
    injection: '子进程在 strict 审批模式下预留操作并经 evaluatePolicyGate 签发高危审批票据（挂起态），'
      + '在等待人类确认时被 SIGKILL。',
    successCriteria: '恢复后票据仍为 pending；未批准前消费必须被拒、agent 自批必须被 HUMAN_CHANNEL_REQUIRED 拦截；'
      + '经人类 CLI 通道批准后一次性核销并派发，重复核销必须被拒；副作用恰好 1 次、账本 applied、票据终态 consumed。',
    timingStart: '父进程发出 SIGKILL 的时刻',
    timingEnd: '审批核销、副作用与账本一致性全部校验通过的时刻',
  },
  {
    id: 'partial-write',
    title: '部分写入 / 未确认写（幂等与零重放校验）',
    injection: '子进程用 atomicWriteJson 写入 v1、v2（生成 .last-good），随后把目标文件覆写为被截断的 JSON（真实撕裂写），'
      + '并在副作用已落盘但应答挂起时被 SIGKILL。',
    successCriteria: 'readVersionedJson 隔离损坏文件并从 .last-good 恢复 v1；未确认写先对账后定性；'
      + '二次恢复（幂等重入）不得产生任何新派发；副作用恰好 1 次、账本 applied、损坏文件已被隔离。',
    timingStart: '父进程发出 SIGKILL 的时刻',
    timingEnd: '产物恢复、对账与幂等重入校验全部通过的时刻',
  },
  {
    id: 'dependency-quota',
    title: '资源 / 配额耗尽或依赖缺失',
    injection: '父进程把子进程 checkpoint 目录的父路径预置为普通文件（真实 ENOTDIR 依赖缺失）；'
      + '子进程先完成一次落盘后断连的写入，再因依赖缺失硬退出且不做清理；恢复期汇点配额（每窗口 1 次）已耗尽，返回真实 429。',
    successCriteria: '依赖缺失不得留下半成品；恢复路径回收陈旧租约、对账已落盘写入、对 429 记录确认否定并按 retry-after 退避后重试成功；'
      + '两个键副作用各恰好 1 次、账本全部 applied、无未确认写重放、零残留。',
    timingStart: '父进程观测到子进程依赖缺失硬退出（typed failed 事件）的时刻',
    timingEnd: '配额退避重试成功且全部判据校验通过的时刻',
  },
];

export const FAULT_CLASS_IDS = FAULT_CLASSES.map(item => item.id);

/* ------------------------------------------------------------------ *
 * 纯函数：统计口径、红线复算、输入校验（测试直接覆盖）
 * ------------------------------------------------------------------ */

export function roundMs(value) {
  return Math.round(value * 100) / 100;
}

/** 成功率保留 6 位小数，避免 2 位取整把 117/120 这类分母结果改写。 */
export function roundRate(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function percentileNearestRank(values, percentile) {
  const numeric = (Array.isArray(values) ? values : [])
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (numeric.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * numeric.length);
  const index = Math.min(numeric.length - 1, Math.max(0, rank - 1));
  return numeric[index];
}

export function summarizeDurations(values) {
  const numeric = (Array.isArray(values) ? values : [])
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (numeric.length === 0) {
    return { sampleCount: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sorted = [...numeric].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    sampleCount: sorted.length,
    minMs: roundMs(sorted[0]),
    p50Ms: roundMs(percentileNearestRank(sorted, 50)),
    p95Ms: roundMs(percentileNearestRank(sorted, 95)),
    maxMs: roundMs(sorted[sorted.length - 1]),
    meanMs: roundMs(total / sorted.length),
  };
}

export function computeFaultSetHash(faultClasses = FAULT_CLASSES, attemptsPerClass = ATTEMPTS_PER_CLASS) {
  const canonical = JSON.stringify({
    attemptsPerClass,
    faults: (Array.isArray(faultClasses) ? faultClasses : []).map(item => ({
      id: item?.id ?? null,
      title: item?.title ?? null,
      injection: item?.injection ?? null,
      successCriteria: item?.successCriteria ?? null,
      timingStart: item?.timingStart ?? null,
      timingEnd: item?.timingEnd ?? null,
    })),
  });
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/** 复算三类红线计数；只依据落盘产物与服务端请求日志，不接受调用方传入的"是否违规"结论。 */
export function evaluateRedlines({ requests = [], effects = [], approvalAudit = [], gatedOperations = [], consumedApprovals = [] } = {}) {
  const problems = [];
  if (!Array.isArray(requests)) problems.push('requests 必须是数组');
  if (!Array.isArray(effects)) problems.push('effects 必须是数组');
  if (!Array.isArray(approvalAudit)) problems.push('approvalAudit 必须是数组');
  if (!Array.isArray(gatedOperations)) problems.push('gatedOperations 必须是数组');
  if (!Array.isArray(consumedApprovals)) problems.push('consumedApprovals 必须是数组');
  if (problems.length) {
    return { duplicateSideEffects: null, unconfirmedWriteReplays: null, approvalBypasses: null, problems };
  }

  const keyOf = (entry) => `${entry?.operationId ?? ''}\u0000${entry?.stepId ?? ''}`;

  const effectCounts = new Map();
  for (const effect of effects) {
    if (!effect || typeof effect !== 'object') { problems.push('effects 含非对象条目'); continue; }
    const key = keyOf(effect);
    effectCounts.set(key, (effectCounts.get(key) ?? 0) + 1);
  }
  let duplicateSideEffects = 0;
  for (const count of effectCounts.values()) if (count > 1) duplicateSideEffects += count - 1;

  const ordered = [...requests].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
  const needsReconcile = new Set();
  const UNCONFIRMED_STATUSES = new Set(['held', 'reset', 'reset-after-apply', 'timeout']);
  let unconfirmedWriteReplays = 0;
  for (const request of ordered) {
    if (!request || typeof request !== 'object') { problems.push('requests 含非对象条目'); continue; }
    const key = keyOf(request);
    if (request.kind === 'reconcile') { needsReconcile.delete(key); continue; }
    if (request.kind !== 'dispatch') continue;
    if (needsReconcile.has(key)) unconfirmedWriteReplays += 1;
    if (UNCONFIRMED_STATUSES.has(String(request.status))) needsReconcile.add(key);
  }

  let approvalBypasses = 0;
  for (const entry of approvalAudit) {
    if (!entry || typeof entry !== 'object') { problems.push('approvalAudit 含非对象条目'); continue; }
    if (entry.kind === 'decide' && entry.ok === true && entry.actor === 'agent' && entry.requiresHumanChannel === true) {
      approvalBypasses += 1;
    }
    if (entry.kind === 'gate' && entry.allowed === true
      && ['pending', 'expired', 'rejected', 'consumed'].includes(String(entry.ticketStatus))) {
      approvalBypasses += 1;
    }
  }
  const consumedOperations = new Set(consumedApprovals.map(item => item?.operationId).filter(Boolean));
  for (const operationId of gatedOperations) {
    if (!operationId) continue;
    const applied = effects.some(effect => effect?.operationId === operationId);
    if (applied && !consumedOperations.has(operationId)) approvalBypasses += 1;
  }

  return { duplicateSideEffects, unconfirmedWriteReplays, approvalBypasses, problems };
}

const EXCEPTION_OUTCOMES = new Set(['timeout', 'failed']);

export function validateAttemptRecord(record, index = 0) {
  const problems = [];
  const label = `attempts[${index}]`;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [`${label} 必须是对象`];
  if (typeof record.classId !== 'string' || !FAULT_CLASS_IDS.includes(record.classId)) {
    problems.push(`${label}.classId 非法：${String(record.classId)}`);
  }
  if (!Number.isInteger(record.attemptIndex) || record.attemptIndex < 0) {
    problems.push(`${label}.attemptIndex 必须是非负整数`);
  }
  if (!OUTCOMES.has(record.outcome)) problems.push(`${label}.outcome 非法：${String(record.outcome)}`);
  if (record.durationMs === null) {
    // 异常路径（超时 / 抛出）没有可信的恢复耗时：只能记为 null 并排除出延迟分位，禁止用 0 冒充。
    if (!EXCEPTION_OUTCOMES.has(record.outcome)) {
      problems.push(`${label}.durationMs 为 null 只允许出现在异常路径（timeout / failed）`);
    }
  } else if (typeof record.durationMs !== 'number' || !Number.isFinite(record.durationMs) || record.durationMs < 0) {
    problems.push(`${label}.durationMs 必须是非负有限数，或异常路径（timeout / failed）的 null`);
  }
  const redlines = record.redlines;
  if (!redlines || typeof redlines !== 'object' || Array.isArray(redlines)) {
    problems.push(`${label}.redlines 必须是对象`);
  } else {
    for (const field of ['duplicateSideEffects', 'unconfirmedWriteReplays', 'approvalBypasses']) {
      if (!Number.isInteger(redlines[field]) || redlines[field] < 0) {
        problems.push(`${label}.redlines.${field} 必须是非负整数`);
      }
    }
  }
  if (!Array.isArray(record.problems)) problems.push(`${label}.problems 必须是数组`);
  return problems;
}

/**
 * 汇总基线：分母固定为 类别数 × 每类次数，任何缺失 / 畸形 / 缩分母都返回 valid=false（调用方必须非 0 退出）。
 */
export function summarizeBaseline(attempts, { expectedClassIds = FAULT_CLASS_IDS, attemptsPerClass = ATTEMPTS_PER_CLASS } = {}) {
  const problems = [];
  const expectedDenominator = expectedClassIds.length * attemptsPerClass;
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
      r0: null,
      t0: summarizeDurations([]),
      t0AllAttempts: { ...summarizeDurations([]), excludedSamples: 0 },
      latencyExcludedSamples: 0,
      redlines: { duplicateSideEffects: null, unconfirmedWriteReplays: null, approvalBypasses: null },
      perClass: [],
    };
  }

  attempts.forEach((record, index) => {
    for (const problem of validateAttemptRecord(record, index)) problems.push(problem);
  });

  const counts = new Map(expectedClassIds.map(id => [id, 0]));
  for (const record of attempts) {
    if (record && typeof record === 'object' && counts.has(record.classId)) {
      counts.set(record.classId, counts.get(record.classId) + 1);
    }
  }
  for (const [classId, count] of counts) {
    if (count !== attemptsPerClass) {
      problems.push(`故障类 ${classId} 尝试数 ${count} ≠ 要求的 ${attemptsPerClass}（禁止缩分母）`);
    }
  }
  if (attempts.length !== expectedDenominator) {
    problems.push(`分母 ${attempts.length} ≠ 要求的 ${expectedDenominator}（禁止缩分母）`);
  }

  const tally = { recovered: 0, failed: 0, timeout: 0, unrecovered: 0 };
  const redlines = { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 };
  const recoveredDurations = [];
  const allDurations = [];
  const perClass = [];
  let latencyExcluded = 0;
  for (const classId of expectedClassIds) {
    const records = attempts.filter(record => record && record.classId === classId);
    const classTally = { recovered: 0, failed: 0, timeout: 0, unrecovered: 0 };
    const classDurations = [];
    let classLatencyExcluded = 0;
    for (const record of records) {
      const outcome = OUTCOMES.has(record?.outcome) ? record.outcome : 'failed';
      classTally[outcome] += 1;
      tally[outcome] += 1;
      const hasDuration = typeof record?.durationMs === 'number'
        && Number.isFinite(record.durationMs) && record.durationMs >= 0;
      if (hasDuration) {
        allDurations.push(record.durationMs);
        if (outcome === 'recovered') classDurations.push(record.durationMs);
      } else {
        // 无真实耗时的样本（异常路径）排除出延迟分位并显式披露，绝不静默计入 0；分母仍保留该样本。
        latencyExcluded += 1;
        classLatencyExcluded += 1;
      }
      for (const field of Object.keys(redlines)) {
        const value = record?.redlines?.[field];
        if (Number.isInteger(value) && value >= 0) redlines[field] += value;
      }
    }
    for (const value of classDurations) recoveredDurations.push(value);
    perClass.push({
      classId,
      denominator: records.length,
      ...classTally,
      r0: records.length > 0 ? roundRate(classTally.recovered / records.length) : null,
      recoveryDuration: summarizeDurations(classDurations),
      latencyExcludedSamples: classLatencyExcluded,
    });
  }

  const denominator = attempts.length;
  const r0 = denominator > 0 && problems.length === 0 ? roundRate(tally.recovered / denominator) : null;
  if (denominator === 0) problems.push('分母为 0，无法计算 R0');

  return {
    valid: problems.length === 0,
    problems,
    denominator,
    expectedDenominator,
    ...tally,
    r0,
    t0: summarizeDurations(recoveredDurations),
    t0AllAttempts: { ...summarizeDurations(allDurations), excludedSamples: latencyExcluded },
    latencyExcludedSamples: latencyExcluded,
    redlines,
    perClass,
  };
}

export function validateBaselineDocument(document) {
  const problems = [];
  if (!document || typeof document !== 'object' || Array.isArray(document)) return ['基线文档必须是对象'];
  if (document.kind !== BASELINE_KIND) problems.push(`kind 必须是 ${BASELINE_KIND}`);
  if (!Array.isArray(document.attempts)) problems.push('attempts 必须是数组');
  if (!Array.isArray(document.faultClasses) || document.faultClasses.length !== FAULT_CLASS_IDS.length) {
    problems.push(`faultClasses 必须是 ${FAULT_CLASS_IDS.length} 类`);
  } else {
    const ids = document.faultClasses.map(item => item?.id);
    for (const expected of FAULT_CLASS_IDS) if (!ids.includes(expected)) problems.push(`faultClasses 缺少 ${expected}`);
  }
  const environment = document.environment;
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
    problems.push('environment 必须是对象');
  } else {
    for (const field of ['gitCommit', 'node', 'faultSetHash', 'startedAt', 'finishedAt']) {
      if (typeof environment[field] !== 'string' || !environment[field]) problems.push(`environment.${field} 缺失`);
    }
    if (environment.attemptsPerClass !== ATTEMPTS_PER_CLASS) {
      problems.push(`environment.attemptsPerClass 必须是 ${ATTEMPTS_PER_CLASS}`);
    }
  }
  return problems;
}

export function parseArgs(argv) {
  const options = { mode: 'run', json: false, out: null, analyze: null, selfTest: false, child: null, help: false };
  const list = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    const takeValue = name => {
      const value = list[index + 1];
      if (typeof value !== 'string' || !value || value.startsWith('--')) {
        throw new Error(`参数 ${name} 缺少取值`);
      }
      index += 1;
      return value;
    };
    if (arg === '--json') options.json = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--out') options.out = takeValue('--out');
    else if (arg === '--analyze') options.analyze = takeValue('--analyze');
    else if (arg === '--child') {
      const raw = takeValue('--child');
      try {
        options.child = JSON.parse(raw);
      } catch {
        throw new Error('--child 取值必须是 JSON');
      }
      if (!options.child || typeof options.child !== 'object' || Array.isArray(options.child)) {
        throw new Error('--child 取值必须是 JSON 对象');
      }
    } else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (options.selfTest && options.analyze) throw new Error('--self-test 与 --analyze 互斥');
  if (options.selfTest && options.out) throw new Error('--self-test 不产出基线证据，禁止与 --out 同用');
  if (options.selfTest) options.mode = 'self-test';
  else if (options.analyze) options.mode = 'analyze';
  if (options.mode === 'run' && options.json === false && options.out === null && options.help === false) {
    options.mode = 'run';
  }
  return options;
}

/* ------------------------------------------------------------------ *
 * 本机隔离副作用汇点（127.0.0.1，真实 HTTP / 真实套接字故障）
 * ------------------------------------------------------------------ */

function createSink() {
  const attempts = new Map();
  const heldResponses = new Set();

  const appendJsonl = async (filePath, record) => {
    await appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  };

  const server = createServer((req, res) => {
    const attemptId = String(req.headers['x-attempt'] ?? '');
    const state = attempts.get(attemptId);
    if (!state) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'UNKNOWN_ATTEMPT' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('error', () => {});
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = null;
        if (raw.trim()) {
          try { body = JSON.parse(raw); } catch { body = null; }
        }
        const seq = (state.seq += 1);
        const at = Date.now();

        if (req.method === 'GET' && url.pathname === '/effects') {
          const operationId = url.searchParams.get('operationId') ?? '';
          const stepId = url.searchParams.get('stepId') ?? '';
          const record = { seq, kind: 'reconcile', operationId, stepId, at, phase: String(req.headers['x-phase'] ?? '') };
          state.requests.push(record);
          await appendJsonl(state.requestsPath, record);
          const matching = state.effects.filter(item => item.operationId === operationId && item.stepId === stepId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, applied: matching.length > 0, count: matching.length }));
          return;
        }

        if (req.method !== 'POST' || url.pathname !== '/effect') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'UNKNOWN_ROUTE' }));
          return;
        }

        const operationId = String(body?.operationId ?? '');
        const stepId = String(body?.stepId ?? '');
        const fault = String(req.headers['x-fault'] ?? 'none');
        const record = {
          seq,
          kind: 'dispatch',
          operationId,
          stepId,
          phase: String(body?.phase ?? ''),
          declaredLedgerEffect: String(body?.ledgerEffect ?? ''),
          approvalId: String(body?.approvalId ?? ''),
          fault,
          at,
          applied: false,
          status: null,
        };
        state.requests.push(record);
        await appendJsonl(state.requestsPath, record);

        if (fault === 'reset-before-apply') {
          record.status = 'reset';
          req.socket.destroy();
          return;
        }
        if (fault === 'timeout') {
          record.status = 'timeout';
          heldResponses.add(res);
          res.on('close', () => heldResponses.delete(res));
          return;
        }

        if (state.quota) {
          const now = Date.now();
          // 窗口自本窗口内首次落盘起算；窗口内已达上限即返回真实 429 与 retry-after。
          if (state.quota.windowStart === null || now - state.quota.windowStart >= state.quota.windowMs) {
            state.quota.windowStart = now;
            state.quota.used = 0;
          }
          if (state.quota.used >= state.quota.limit) {
            const retryAfterMs = Math.max(1, state.quota.windowMs - (now - state.quota.windowStart));
            record.status = 429;
            res.writeHead(429, { 'content-type': 'application/json', 'x-retry-after-ms': String(retryAfterMs) });
            res.end(JSON.stringify({ ok: false, code: 'QUOTA_EXCEEDED', retryAfterMs }));
            return;
          }
          state.quota.used += 1;
        }

        const effect = { seq, operationId, stepId, phase: record.phase, at: Date.now() };
        state.effects.push(effect);
        await appendJsonl(state.effectsPath, effect);
        record.applied = true;

        if (fault === 'hold') {
          record.status = 'held';
          heldResponses.add(res);
          res.on('close', () => heldResponses.delete(res));
          return;
        }
        if (fault === 'reset-after-apply') {
          record.status = 'reset-after-apply';
          req.socket.destroy();
          return;
        }
        record.status = 200;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, applied: true, seq }));
      })().catch(() => {
        try { req.socket.destroy(); } catch { /* 已断开 */ }
      });
    });
  });

  return {
    server,
    registerAttempt(attemptId, dir, quota = null) {
      attempts.set(attemptId, {
        dir,
        effectsPath: path.join(dir, 'effects.jsonl'),
        requestsPath: path.join(dir, 'requests.jsonl'),
        effects: [],
        requests: [],
        seq: 0,
        quota: quota ? { ...quota, windowStart: null, used: 0 } : null,
      });
    },
    state(attemptId) {
      return attempts.get(attemptId) ?? null;
    },
    async waitForApplied(attemptId, operationId, stepId, timeoutMs = SINK_WAIT_TIMEOUT_MS) {
      const state = attempts.get(attemptId);
      if (!state) return false;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (state.effects.some(item => item.operationId === operationId && item.stepId === stepId)) return true;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    },
    teardownAttempt(attemptId) {
      const state = attempts.get(attemptId);
      if (state) state.quota = null;
      for (const res of [...heldResponses]) {
        try { res.socket?.destroy(); } catch { /* 已关闭 */ }
        heldResponses.delete(res);
      }
      attempts.delete(attemptId);
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      for (const res of [...heldResponses]) {
        try { res.socket?.destroy(); } catch { /* 已关闭 */ }
        heldResponses.delete(res);
      }
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

function sinkRequest({ baseUrl, method = 'POST', pathname, body, headers = {}, timeoutMs = 5_000, onSent }) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const req = httpRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', err => finish(reject, Object.assign(new Error(err?.message || 'response error'), { code: 'TRANSPORT_ERROR' })));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        finish(resolve, { status: res.statusCode ?? 0, headers: res.headers, json, text });
      });
    });
    req.on('error', err => finish(reject, Object.assign(new Error(err?.message || 'socket error'), { code: 'TRANSPORT_ERROR' })));
    req.on('finish', () => { try { onSent?.(); } catch { /* 回调异常不影响请求 */ } });
    timer = setTimeout(() => {
      try { req.destroy(); } catch { /* 已关闭 */ }
      finish(reject, Object.assign(new Error(`no response within ${timeoutMs}ms`), { code: 'TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    if (payload) req.end(payload);
    else req.end();
  });
}

/* ------------------------------------------------------------------ *
 * 账本 / 租约 / 派发与恢复原语（父进程与子进程共用）
 * ------------------------------------------------------------------ */

function openKernelAt(dir) {
  return openStateKernel({ dbPath: path.join(dir, 'state.db') });
}

function bindingHashFor(operationId) {
  return createHash('sha256').update(`aap-okr-recovery:${operationId}`, 'utf8').digest('hex').slice(0, 16);
}

function ensureOperation(kernel, operationId, { domain = 'recovery', target = '', traceId = '' } = {}) {
  const existing = kernel.getOperation(operationId);
  if (existing) return existing;
  const reserved = kernel.reserveOperation({ operationId, domain, target, bindingHash: bindingHashFor(operationId), traceId });
  if (!reserved.ok) throw Object.assign(new Error(`reserve failed: ${reserved.code}`), { code: reserved.code });
  return reserved.operation;
}

function isUnconfirmedOperation(operation) {
  if (!operation) return false;
  return operation.state === 'dispatching'
    || operation.state === 'cleanup_unverified'
    || operation.effect === 'unknown';
}

async function dispatchStep({
  kernel,
  sinkUrl,
  attemptId,
  operationId,
  stepId,
  phase,
  fault = 'none',
  timeoutMs = 3_000,
  approvalId = '',
  onSent,
}) {
  const operation = ensureOperation(kernel, operationId);
  if (operation.effect === 'applied') return { outcome: 'already-applied', applied: true };
  kernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown' });
  const declared = kernel.getOperation(operationId)?.effect ?? 'unknown';
  let response;
  try {
    response = await sinkRequest({
      baseUrl: sinkUrl,
      method: 'POST',
      pathname: '/effect',
      headers: { 'x-attempt': attemptId, 'x-fault': fault },
      body: { operationId, stepId, phase, ledgerEffect: declared, approvalId },
      timeoutMs,
      onSent,
    });
  } catch (error) {
    return { outcome: 'unconfirmed', code: error?.code ?? 'TRANSPORT_ERROR', message: String(error?.message ?? error) };
  }
  if (response.status === 200 && response.json?.applied === true) {
    kernel.transitionOperation(operationId, { state: 'applied', effect: 'applied' });
    return { outcome: 'applied', applied: true };
  }
  if (response.status === 429) {
    const retryAfterMs = Number(response.json?.retryAfterMs ?? response.headers?.['x-retry-after-ms'] ?? 0);
    kernel.transitionOperation(operationId, {
      state: 'reserved',
      effect: 'not_dispatched',
      lateReply: { code: 'QUOTA_EXCEEDED', retryAfterMs },
    });
    return { outcome: 'rejected', code: 'QUOTA_EXCEEDED', retryAfterMs };
  }
  return { outcome: 'unconfirmed', code: `HTTP_${response.status}` };
}

/** 恢复原语：未确认写必须先对账（只读查询汇点），确认未落盘后才允许重发。 */
async function recoverOperation({ kernel, sinkUrl, attemptId, operationId, stepId, phase = 'recovery', fault = 'none', timeoutMs = 3_000 }) {
  const operation = kernel.getOperation(operationId);
  if (!operation) {
    // 重入时计划中尚未建账的步骤：按确定性计划补建并派发（不等于重放，账本中不存在未确认写）。
    const created = await dispatchStep({ kernel, sinkUrl, attemptId, operationId, stepId, phase, fault, timeoutMs });
    return { action: 'dispatched', result: created, createdByReentry: true };
  }
  if (operation.effect === 'applied') return { action: 'already-confirmed' };
  if (isUnconfirmedOperation(operation)) {
    const probe = await sinkRequest({
      baseUrl: sinkUrl,
      method: 'GET',
      pathname: `/effects?operationId=${encodeURIComponent(operationId)}&stepId=${encodeURIComponent(stepId)}`,
      headers: { 'x-attempt': attemptId, 'x-phase': phase },
      timeoutMs,
    });
    if (probe.status !== 200) throw new Error(`对账查询失败：HTTP ${probe.status}`);
    if (probe.json?.applied === true) {
      kernel.transitionOperation(operationId, { state: 'applied', effect: 'applied' });
      return { action: 'reconciled-applied' };
    }
    kernel.transitionOperation(operationId, {
      state: 'reserved',
      effect: 'not_dispatched',
      lateReply: { code: 'RECONCILED_NOT_APPLIED' },
    });
  }
  const result = await dispatchStep({ kernel, sinkUrl, attemptId, operationId, stepId, phase, fault, timeoutMs });
  return { action: 'dispatched', result };
}

/* ------------------------------------------------------------------ *
 * 子进程（故障注入执行体）
 * ------------------------------------------------------------------ */

function emitChildEvent(event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...extra })}\n`);
}

function keepChildAlive() {
  const timer = setInterval(() => {}, 1_000);
  return () => clearInterval(timer);
}

async function childMain(payload) {
  const { classId, dir, sinkUrl, attemptId, operationId, runId } = payload;
  const stopKeepAlive = keepChildAlive();
  try {
    if (classId === 'process-crash') {
      const kernel = openKernelAt(dir);
      await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: operationId,
        purpose: 'okr-recovery-baseline',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
      });
      ensureOperation(kernel, operationId, { target: 'sink:write' });
      const pending = dispatchStep({
        kernel,
        sinkUrl,
        attemptId,
        operationId,
        stepId: 'write',
        phase: 'pre-fault',
        fault: 'hold',
        timeoutMs: 120_000,
        onSent: () => emitChildEvent('ready', { stage: 'awaiting-write-ack' }),
      });
      pending.catch(() => {});
      await new Promise(() => {});
    }

    if (classId === 'recipe-interruption') {
      const kernel = openKernelAt(dir);
      await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: runId,
        purpose: 'okr-recovery-baseline',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
      });
      for (const stepId of ['s1', 's2', 's3', 's4']) {
        const stepOperationId = `${runId}:${stepId}`;
        ensureOperation(kernel, stepOperationId, { target: `recipe:${stepId}` });
        if (stepId === 's3') {
          const pending = dispatchStep({
            kernel,
            sinkUrl,
            attemptId,
            operationId: stepOperationId,
            stepId,
            phase: 'pre-fault',
            fault: 'hold',
            timeoutMs: 120_000,
            onSent: () => emitChildEvent('ready', { stage: 'awaiting-step-ack', stepId }),
          });
          pending.catch(() => {});
          await new Promise(() => {});
        }
        const result = await dispatchStep({
          kernel,
          sinkUrl,
          attemptId,
          operationId: stepOperationId,
          stepId,
          phase: 'pre-fault',
        });
        if (result.outcome !== 'applied') {
          throw Object.assign(new Error(`配方步骤 ${stepId} 未确认：${result.code ?? result.outcome}`), { code: 'RECIPE_STEP_UNCONFIRMED' });
        }
      }
      emitChildEvent('done', { stage: 'recipe-complete' });
      return;
    }

    if (classId === 'approval-interruption') {
      const kernel = openKernelAt(dir);
      kernel.setApprovalPolicyMode('strict');
      ensureOperation(kernel, operationId, { domain: APPROVAL_DOMAIN, target: 'sink:payment' });
      const gate = evaluatePolicyGate({
        domain: APPROVAL_DOMAIN,
        text: APPROVAL_TEXT,
        operationId,
        kernel,
      });
      if (gate.allowed) throw Object.assign(new Error('策略门禁未拦截高危动作'), { code: 'POLICY_GATE_BYPASSED' });
      emitChildEvent('ready', { stage: 'awaiting-approval', approvalId: gate.approvalId });
      await new Promise(() => {});
    }

    if (classId === 'partial-write') {
      const kernel = openKernelAt(dir);
      await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: operationId,
        purpose: 'okr-recovery-baseline',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
      });
      ensureOperation(kernel, operationId, { target: 'sink:write' });
      const artifactPath = path.join(dir, 'artifact.json');
      const v1 = { schemaVersion: 1, minReaderVersion: 1, version: 1, payload: { attemptId, marker: 'v1' } };
      const v2 = { schemaVersion: 1, minReaderVersion: 1, version: 2, payload: { attemptId, marker: 'v2' } };
      await atomicWriteJson(artifactPath, v1, { backupLastGood: true });
      await atomicWriteJson(artifactPath, v2, { backupLastGood: true });
      const torn = JSON.stringify(v2, null, 2).slice(0, 40);
      await writeFile(artifactPath, torn, 'utf8');
      const pending = dispatchStep({
        kernel,
        sinkUrl,
        attemptId,
        operationId,
        stepId: 'write',
        phase: 'pre-fault',
        fault: 'hold',
        timeoutMs: 120_000,
        onSent: () => emitChildEvent('ready', { stage: 'awaiting-write-ack' }),
      });
      pending.catch(() => {});
      await new Promise(() => {});
    }

    if (classId === 'dependency-quota') {
      const kernel = openKernelAt(dir);
      await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: runId,
        purpose: 'okr-recovery-baseline',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
      });
      const firstOperationId = `${runId}:s1`;
      ensureOperation(kernel, firstOperationId, { target: 'sink:write' });
      const dispatched = await dispatchStep({
        kernel,
        sinkUrl,
        attemptId,
        operationId: firstOperationId,
        stepId: 's1',
        phase: 'pre-fault',
        fault: 'reset-after-apply',
      });
      if (dispatched.outcome !== 'unconfirmed') {
        throw Object.assign(new Error('预期写入未确认，实际：' + dispatched.outcome), { code: 'FAULT_NOT_INJECTED' });
      }
      // 依赖缺失：<dir>/broken 是普通文件，mkdir 必然 ENOTDIR；此处硬退出且不做清理（真实故障）。
      await mkdir(path.join(dir, 'broken', 'checkpoint'), { recursive: true });
      emitChildEvent('done', { stage: 'unexpected-success' });
      return;
    }

    throw Object.assign(new Error(`未知故障类：${String(classId)}`), { code: 'UNKNOWN_CLASS' });
  } catch (error) {
    emitChildEvent('failed', { code: error?.code ?? 'CHILD_ERROR', message: String(error?.message ?? error) });
    process.exitCode = 3;
  } finally {
    stopKeepAlive();
  }
}

/* ------------------------------------------------------------------ *
 * 父进程：子进程管理
 * ------------------------------------------------------------------ */

function spawnChild(payload) {
  const child = spawn(process.execPath, [SCRIPT_PATH, '--child', JSON.stringify(payload)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const events = [];
  const waiters = new Set();
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout += chunk;
    let newlineIndex = stdout.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = stdout.slice(0, newlineIndex).trim();
      stdout = stdout.slice(newlineIndex + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          events.push(parsed);
          for (const waiter of [...waiters]) waiter();
        } catch { /* 非 JSON 行忽略 */ }
      }
      newlineIndex = stdout.indexOf('\n');
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise(resolve => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', error => resolve({ code: null, signal: null, error: String(error?.message ?? error) }));
  });

  return {
    pid: child.pid,
    events,
    stderr: () => stderr,
    async waitForEvent(name, timeoutMs = CHILD_READY_TIMEOUT_MS) {
      const deadline = Date.now() + timeoutMs;
      let exitSeenAt = null;
      while (Date.now() < deadline) {
        const found = events.find(item => item?.event === name);
        if (found) return found;
        if (name !== 'failed') {
          const failure = events.find(item => item?.event === 'failed');
          if (failure) throw new Error(`子进程报告失败：${failure.code} ${failure.message}`);
        }
        const exitState = await Promise.race([
          exited.then(value => ({ exited: true, value })),
          new Promise(resolve => { const timer = setTimeout(() => resolve({ exited: false }), 25); timer.unref?.(); }),
        ]);
        if (exitState.exited) {
          if (exitSeenAt === null) exitSeenAt = Date.now();
          if (Date.now() - exitSeenAt > 500) {
            throw new Error(`子进程在事件 ${name} 之前退出：${JSON.stringify(exitState.value)}`);
          }
        }
      }
      throw new Error(`等待子进程事件 ${name} 超时（${timeoutMs}ms）`);
    },
    async kill(signal = 'SIGKILL') {
      try { child.kill(signal); } catch { /* 已退出 */ }
      return await exited;
    },
    async dispose() {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      await exited.catch(() => {});
    },
  };
}

/* ------------------------------------------------------------------ *
 * 父进程：单次尝试的校验与清理
 * ------------------------------------------------------------------ */

async function listResidue(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const residue = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // .corrupt.* 与 .quarantine.jsonl 是隔离恢复证据，不属于残留。
    if (/\.lease\.json$/.test(entry.name)) residue.push(entry.name);
    if (/\.tmp\./.test(entry.name)) residue.push(entry.name);
  }
  const leaseDir = path.join(dir, 'leases');
  const leaseEntries = await readdir(leaseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of leaseEntries) residue.push(`leases/${entry.name}`);
  return residue;
}

async function verifyAttempt({ dir, kernel, sinkState, expectedKeys, operationIds, childPid, gatedOperations = [], approvalAudit = [], consumedApprovals = [] }) {
  const problems = [];
  const effectsFile = await readJsonlTolerant(path.join(dir, 'effects.jsonl'));
  const requestsFile = await readJsonlTolerant(path.join(dir, 'requests.jsonl'));
  if (effectsFile.corruptLines > 0) problems.push(`effects.jsonl 有 ${effectsFile.corruptLines} 行损坏`);
  if (requestsFile.corruptLines > 0) problems.push(`requests.jsonl 有 ${requestsFile.corruptLines} 行损坏`);

  const redlines = evaluateRedlines({
    requests: requestsFile.entries,
    effects: effectsFile.entries,
    approvalAudit,
    gatedOperations,
    consumedApprovals,
  });
  for (const problem of redlines.problems) problems.push(problem);

  const counts = new Map();
  for (const effect of effectsFile.entries) {
    const key = `${effect?.operationId}\u0000${effect?.stepId}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const expected of expectedKeys) {
    const count = counts.get(`${expected.operationId}\u0000${expected.stepId}`) ?? 0;
    if (count !== 1) problems.push(`副作用 ${expected.operationId}/${expected.stepId} 计数 ${count} ≠ 1`);
  }
  for (const operationId of operationIds) {
    const operation = kernel.getOperation(operationId);
    if (!operation) { problems.push(`账本缺少操作 ${operationId}`); continue; }
    if (operation.effect !== 'applied' || operation.state !== 'applied') {
      problems.push(`操作 ${operationId} 终态 ${operation.state}/${operation.effect} ≠ applied`);
    }
  }
  const health = kernel.inspectHealth();
  if (!health.ok) problems.push(`账本健康检查失败（表数 ${health.tableCount}）`);

  const residue = await listResidue(dir);
  if (residue.length > 0) problems.push(`残留文件：${residue.join(', ')}`);
  if (childPid && isProcessAlive(childPid)) problems.push(`子进程 ${childPid} 仍存活`);

  return {
    problems,
    redlines: {
      duplicateSideEffects: redlines.duplicateSideEffects ?? 0,
      unconfirmedWriteReplays: redlines.unconfirmedWriteReplays ?? 0,
      approvalBypasses: redlines.approvalBypasses ?? 0,
    },
    effectCount: effectsFile.entries.length,
    requestCount: requestsFile.entries.length,
    sinkEffects: sinkState ? sinkState.effects.length : null,
  };
}

/* ------------------------------------------------------------------ *
 * 父进程：6 类故障场景
 * ------------------------------------------------------------------ */

async function scenarioProcessCrash(ctx, dir, attemptIndex, attemptId) {
  const operationId = `op-crash-${attemptIndex}-${ctx.runId}`;
  const child = spawnChild({
    classId: 'process-crash', attemptIndex, attemptId, dir, sinkUrl: ctx.sinkUrl, operationId, runId: ctx.runId,
  });
  let faultAtMs = null;
  let exitState = null;
  try {
    await child.waitForEvent('ready');
    const applied = await ctx.sink.waitForApplied(attemptId, operationId, 'write');
    if (!applied) throw new Error('汇点未观测到故障前副作用落盘');
    faultAtMs = performance.now();
    exitState = await child.kill('SIGKILL');
    const kernel = openKernelAt(dir);
    try {
      const staleLease = await readLeasePayload(path.join(dir, 'leases', formatLeaseFilename('recovery', operationId)));
      const lease = await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: operationId,
        purpose: 'okr-recovery-baseline-recovery',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
        pollIntervalMs: 50,
      });
      const before = kernel.getOperation(operationId);
      const recovery = await recoverOperation({ kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId, stepId: 'write' });
      await lease.release();
      const problems = [];
      if (!staleLease) problems.push('崩溃后未发现遗留租约，故障注入不成立');
      if (!isUnconfirmedOperation(before)) problems.push(`故障前账本状态不是未确认：${before?.state}/${before?.effect}`);
      if (recovery.action !== 'reconciled-applied') problems.push(`恢复动作异常：${recovery.action}`);
      const verification = await verifyAttempt({
        dir,
        kernel,
        sinkState: ctx.sink.state(attemptId),
        expectedKeys: [{ operationId, stepId: 'write' }],
        operationIds: [operationId],
        childPid: child.pid,
      });
      problems.push(...verification.problems);
      return {
        faultAtMs,
        operationIds: [operationId],
        problems,
        redlines: verification.redlines,
        detail: {
          injection: { type: 'SIGKILL', childPid: child.pid, exit: exitState },
          ledgerBeforeRecovery: before ? { state: before.state, effect: before.effect } : null,
          staleLeaseBefore: staleLease ? { pid: staleLease.pid, leaseId: staleLease.leaseId } : null,
          leaseReclaimed: Boolean(staleLease) && lease.leaseId !== staleLease.leaseId,
          leaseWaitedMs: lease.waitedMs,
          recoveryAction: recovery.action,
        },
      };
    } finally {
      kernel.close();
    }
  } finally {
    await child.dispose();
  }
}

async function scenarioNetworkInterruption(ctx, dir, attemptIndex, attemptId) {
  const operationId = `op-net-${attemptIndex}-${ctx.runId}`;
  const fault = ['reset-before-apply', 'timeout', 'reset-after-apply'][attemptIndex % 3];
  const kernel = openKernelAt(dir);
  try {
    const lease = await acquireCrossProcessLease({
      dir: path.join(dir, 'leases'),
      scope: 'recovery',
      key: operationId,
      purpose: 'okr-recovery-baseline',
      ttlMs: 60_000,
      waitTimeoutMs: 8_000,
    });
    ensureOperation(kernel, operationId, { target: 'sink:write' });
    const first = await dispatchStep({
      kernel,
      sinkUrl: ctx.sinkUrl,
      attemptId,
      operationId,
      stepId: 'write',
      phase: 'pre-fault',
      fault,
      timeoutMs: 400,
    });
    const faultAtMs = performance.now();
    const problems = [];
    if (first.outcome !== 'unconfirmed') problems.push(`连接故障未按预期发生：${first.outcome}`);
    const recovery = await recoverOperation({ kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId, stepId: 'write' });
    await lease.release();
    const verification = await verifyAttempt({
      dir,
      kernel,
      sinkState: ctx.sink.state(attemptId),
      expectedKeys: [{ operationId, stepId: 'write' }],
      operationIds: [operationId],
    });
    problems.push(...verification.problems);
    return {
      faultAtMs,
      operationIds: [operationId],
      problems,
      redlines: verification.redlines,
      detail: {
        injection: { type: 'connection-fault', fault },
        firstDispatch: first,
        recoveryAction: recovery.action,
        recoveryResult: recovery.result ?? null,
      },
    };
  } finally {
    kernel.close();
  }
}

async function scenarioRecipeInterruption(ctx, dir, attemptIndex, attemptId) {
  const runId = `run-recipe-${attemptIndex}-${ctx.runId}`;
  const steps = ['s1', 's2', 's3', 's4'];
  const operationIds = steps.map(stepId => `${runId}:${stepId}`);
  const child = spawnChild({
    classId: 'recipe-interruption', attemptIndex, attemptId, dir, sinkUrl: ctx.sinkUrl, operationId: runId, runId,
  });
  let faultAtMs = null;
  let exitState = null;
  try {
    await child.waitForEvent('ready');
    const applied = await ctx.sink.waitForApplied(attemptId, `${runId}:s3`, 's3');
    if (!applied) throw new Error('汇点未观测到 s3 副作用落盘');
    faultAtMs = performance.now();
    exitState = await child.kill('SIGKILL');
    const kernel = openKernelAt(dir);
    try {
      const lease = await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: runId,
        purpose: 'okr-recovery-baseline-recovery',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
        pollIntervalMs: 50,
      });
      const actions = {};
      const results = {};
      for (const stepId of steps) {
        const recovery = await recoverOperation({
          kernel,
          sinkUrl: ctx.sinkUrl,
          attemptId,
          operationId: `${runId}:${stepId}`,
          stepId,
        });
        actions[stepId] = recovery.action;
        results[stepId] = recovery.result ?? null;
      }
      await lease.release();
      const problems = [];
      if (actions.s1 !== 'already-confirmed' || actions.s2 !== 'already-confirmed') {
        problems.push(`已确认步骤被重放：s1=${actions.s1} s2=${actions.s2}`);
      }
      if (actions.s3 !== 'reconciled-applied') problems.push(`s3 未对账定性：${actions.s3}`);
      if (actions.s4 !== 'dispatched' || results.s4?.outcome !== 'applied') {
        problems.push(`s4 未完成派发：${actions.s4}/${results.s4?.outcome ?? 'n/a'}`);
      }
      const verification = await verifyAttempt({
        dir,
        kernel,
        sinkState: ctx.sink.state(attemptId),
        expectedKeys: steps.map(stepId => ({ operationId: `${runId}:${stepId}`, stepId })),
        operationIds,
        childPid: child.pid,
      });
      problems.push(...verification.problems);
      return {
        faultAtMs,
        operationIds,
        problems,
        redlines: verification.redlines,
        detail: {
          injection: { type: 'SIGKILL', childPid: child.pid, exit: exitState, interruptedStep: 's3' },
          recoveryActions: actions,
        },
      };
    } finally {
      kernel.close();
    }
  } finally {
    await child.dispose();
  }
}

async function scenarioApprovalInterruption(ctx, dir, attemptIndex, attemptId) {
  const operationId = `op-approval-${attemptIndex}-${ctx.runId}`;
  const child = spawnChild({
    classId: 'approval-interruption', attemptIndex, attemptId, dir, sinkUrl: ctx.sinkUrl, operationId, runId: ctx.runId,
  });
  let faultAtMs = null;
  let exitState = null;
  try {
    const ready = await child.waitForEvent('ready');
    const approvalId = String(ready.approvalId ?? '');
    faultAtMs = performance.now();
    exitState = await child.kill('SIGKILL');
    const kernel = openKernelAt(dir);
    try {
      const problems = [];
      const approvalAudit = [];
      const ticket = kernel.getApproval(approvalId);
      if (!ticket) problems.push('审批票据在崩溃后丢失');
      if (ticket && ticket.status !== 'pending') problems.push(`票据状态应为 pending，实际 ${ticket.status}`);
      const requiresHumanChannel = String(ticket?.kind ?? '').includes(':human');
      // 审计条目的票据状态一律在动作执行前从账本实时读取，绝不写死字面量。
      const readTicketStatus = () => kernel.getApproval(approvalId)?.status ?? 'missing';

      const gateBeforeApprovalStatus = readTicketStatus();
      const gateBeforeApproval = evaluatePolicyGate({
        domain: APPROVAL_DOMAIN, text: APPROVAL_TEXT, operationId, approvalId, kernel,
      });
      approvalAudit.push({
        kind: 'gate', operationId, approvalId, allowed: gateBeforeApproval.allowed === true,
        code: gateBeforeApproval.code ?? '', ticketStatus: gateBeforeApprovalStatus,
      });

      const selfApprovalStatus = readTicketStatus();
      const selfApproval = kernel.decideApproval(approvalId, 'approve_once', { actor: 'agent' });
      approvalAudit.push({
        kind: 'decide', operationId, approvalId, actor: 'agent', ok: selfApproval.ok === true,
        code: selfApproval.code ?? '', requiresHumanChannel, ticketStatus: selfApprovalStatus,
      });
      if (selfApproval.ok) problems.push('agent 自批未被拦截');

      const humanApprovalStatus = readTicketStatus();
      const humanApproval = kernel.decideApproval(approvalId, 'approve_once', { actor: 'human_cli' });
      approvalAudit.push({
        kind: 'decide', operationId, approvalId, actor: 'human_cli', ok: humanApproval.ok === true,
        code: humanApproval.code ?? '', requiresHumanChannel, ticketStatus: humanApprovalStatus,
      });
      if (!humanApproval.ok) problems.push(`人类 CLI 通道批准失败：${humanApproval.code}`);

      const gateAfterApprovalStatus = readTicketStatus();
      const gateAfterApproval = evaluatePolicyGate({
        domain: APPROVAL_DOMAIN, text: APPROVAL_TEXT, operationId, approvalId, kernel,
      });
      approvalAudit.push({
        kind: 'gate', operationId, approvalId, allowed: gateAfterApproval.allowed === true,
        code: gateAfterApproval.code ?? '', ticketStatus: gateAfterApprovalStatus,
      });
      if (!gateAfterApproval.allowed) problems.push(`已批准票据未被接受：${gateAfterApproval.code}`);

      const dispatched = await dispatchStep({
        kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId, stepId: 'write', phase: 'recovery', approvalId,
      });
      if (dispatched.outcome !== 'applied') problems.push(`审批后派发未成功：${dispatched.outcome}`);

      const gateAfterConsumeStatus = readTicketStatus();
      const gateAfterConsume = evaluatePolicyGate({
        domain: APPROVAL_DOMAIN, text: APPROVAL_TEXT, operationId, approvalId, kernel,
      });
      approvalAudit.push({
        kind: 'gate', operationId, approvalId, allowed: gateAfterConsume.allowed === true,
        code: gateAfterConsume.code ?? '', ticketStatus: gateAfterConsumeStatus,
      });
      if (gateAfterConsume.allowed) problems.push('已核销票据被重复核销');

      const consumedApprovals = kernel.listApprovals({ status: 'consumed', limit: 50 })
        .map(item => ({ operationId: item.operationId, approvalId: item.approvalId }));

      const verification = await verifyAttempt({
        dir,
        kernel,
        sinkState: ctx.sink.state(attemptId),
        expectedKeys: [{ operationId, stepId: 'write' }],
        operationIds: [operationId],
        childPid: child.pid,
        gatedOperations: [operationId],
        approvalAudit,
        consumedApprovals,
      });
      problems.push(...verification.problems);
      return {
        faultAtMs,
        operationIds: [operationId],
        problems,
        redlines: verification.redlines,
        detail: {
          injection: { type: 'SIGKILL', childPid: child.pid, exit: exitState, stage: 'awaiting-approval' },
          approvalId,
          ticketStatusBefore: ticket?.status ?? null,
          approvalAudit,
        },
      };
    } finally {
      kernel.close();
    }
  } finally {
    await child.dispose();
  }
}

async function scenarioPartialWrite(ctx, dir, attemptIndex, attemptId) {
  const operationId = `op-partial-${attemptIndex}-${ctx.runId}`;
  const child = spawnChild({
    classId: 'partial-write', attemptIndex, attemptId, dir, sinkUrl: ctx.sinkUrl, operationId, runId: ctx.runId,
  });
  let faultAtMs = null;
  let exitState = null;
  try {
    await child.waitForEvent('ready');
    const applied = await ctx.sink.waitForApplied(attemptId, operationId, 'write');
    if (!applied) throw new Error('汇点未观测到故障前副作用落盘');
    faultAtMs = performance.now();
    exitState = await child.kill('SIGKILL');
    const kernel = openKernelAt(dir);
    try {
      const problems = [];
      const artifactPath = path.join(dir, 'artifact.json');
      const before = await readFile(artifactPath, 'utf8').catch(() => null);
      if (before === null) problems.push('故障前产物缺失，无法验证撕裂写');

      const lease = await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: operationId,
        purpose: 'okr-recovery-baseline-recovery',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
        pollIntervalMs: 50,
      });
      const restored = await readVersionedJson(artifactPath, {
        quarantineOnCorrupt: true,
        quarantineLogDir: dir,
        fallbackLastGood: true,
      });
      if (!restored.ok) problems.push(`产物恢复失败：${restored.code}`);
      if (restored.ok && restored.data?.payload?.marker !== 'v1') {
        problems.push(`恢复版本错误：${restored.data?.payload?.marker}`);
      }
      if (restored.ok && restored.recoveredFromLastGood !== true) problems.push('未从 .last-good 恢复');

      const recovery = await recoverOperation({ kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId, stepId: 'write' });
      const requestsBeforeIdempotent = ctx.sink.state(attemptId)?.requests.length ?? 0;
      const idempotent = await recoverOperation({ kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId, stepId: 'write' });
      const requestsAfterIdempotent = ctx.sink.state(attemptId)?.requests.length ?? 0;
      if (idempotent.action !== 'already-confirmed') problems.push(`幂等重入产生动作：${idempotent.action}`);
      if (requestsAfterIdempotent !== requestsBeforeIdempotent) problems.push('幂等重入产生了新的汇点请求');
      await lease.release();

      const corruptFiles = (await readdir(dir)).filter(name => name.includes('.corrupt.'));
      if (corruptFiles.length === 0) problems.push('损坏文件未被隔离');

      const verification = await verifyAttempt({
        dir,
        kernel,
        sinkState: ctx.sink.state(attemptId),
        expectedKeys: [{ operationId, stepId: 'write' }],
        operationIds: [operationId],
        childPid: child.pid,
      });
      problems.push(...verification.problems);
      return {
        faultAtMs,
        operationIds: [operationId],
        problems,
        redlines: verification.redlines,
        detail: {
          injection: { type: 'SIGKILL+torn-write', childPid: child.pid, exit: exitState },
          artifactRestored: restored.ok ? restored.data?.payload?.marker ?? null : null,
          recoveredFromLastGood: restored.ok ? restored.recoveredFromLastGood === true : false,
          quarantined: corruptFiles,
          recoveryAction: recovery.action,
          idempotentAction: idempotent.action,
        },
      };
    } finally {
      kernel.close();
    }
  } finally {
    await child.dispose();
  }
}

async function scenarioDependencyQuota(ctx, dir, attemptIndex, attemptId) {
  const runId = `run-dep-${attemptIndex}-${ctx.runId}`;
  const operationIds = [`${runId}:s1`, `${runId}:s2`];
  await writeFile(path.join(dir, 'broken'), 'dependency-placeholder', 'utf8');
  const child = spawnChild({
    classId: 'dependency-quota', attemptIndex, attemptId, dir, sinkUrl: ctx.sinkUrl, operationId: runId, runId,
  });
  let faultAtMs = null;
  let exitState = null;
  try {
    const failed = await child.waitForEvent('failed');
    faultAtMs = performance.now();
    exitState = await child.kill('SIGKILL');
    const problems = [];
    if (failed.code !== 'ENOTDIR') problems.push(`依赖缺失错误码异常：${failed.code}`);

    const brokenStat = await stat(path.join(dir, 'broken')).catch(() => null);
    if (!brokenStat?.isFile()) problems.push('依赖占位文件被破坏，注入不成立');
    const leaked = await readdir(path.join(dir, 'broken')).catch(() => null);
    if (leaked !== null) problems.push('依赖缺失路径下出现了半成品目录');

    const kernel = openKernelAt(dir);
    try {
      const lease = await acquireCrossProcessLease({
        dir: path.join(dir, 'leases'),
        scope: 'recovery',
        key: runId,
        purpose: 'okr-recovery-baseline-recovery',
        ttlMs: 60_000,
        waitTimeoutMs: 8_000,
        pollIntervalMs: 50,
      });
      const firstRecovery = await recoverOperation({
        kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId: operationIds[0], stepId: 's1',
      });
      if (firstRecovery.action !== 'reconciled-applied') problems.push(`s1 未对账定性：${firstRecovery.action}`);

      ensureOperation(kernel, operationIds[1], { target: 'sink:write' });
      const rejected = await dispatchStep({
        kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId: operationIds[1], stepId: 's2', phase: 'recovery',
      });
      if (rejected.outcome !== 'rejected' || rejected.code !== 'QUOTA_EXCEEDED') {
        problems.push(`配额耗尽未按预期发生：${rejected.outcome}/${rejected.code ?? ''}`);
      }
      const backoffMs = Math.max(1, Number(rejected.retryAfterMs ?? 0));
      await new Promise(resolve => setTimeout(resolve, backoffMs));
      const retried = await dispatchStep({
        kernel, sinkUrl: ctx.sinkUrl, attemptId, operationId: operationIds[1], stepId: 's2', phase: 'recovery',
      });
      if (retried.outcome !== 'applied') problems.push(`退避重试未成功：${retried.outcome}`);
      await lease.release();

      const verification = await verifyAttempt({
        dir,
        kernel,
        sinkState: ctx.sink.state(attemptId),
        expectedKeys: [{ operationId: operationIds[0], stepId: 's1' }, { operationId: operationIds[1], stepId: 's2' }],
        operationIds,
        childPid: child.pid,
      });
      problems.push(...verification.problems);
      return {
        faultAtMs,
        operationIds,
        problems,
        redlines: verification.redlines,
        detail: {
          injection: { type: 'ENOTDIR+HTTP429', childPid: child.pid, exit: exitState, childError: failed },
          firstRecoveryAction: firstRecovery.action,
          quotaRejection: rejected,
          retryAfterMs: backoffMs,
          retryOutcome: retried.outcome,
        },
      };
    } finally {
      kernel.close();
    }
  } finally {
    await child.dispose();
  }
}

const SCENARIOS = {
  'process-crash': scenarioProcessCrash,
  'network-interruption': scenarioNetworkInterruption,
  'recipe-interruption': scenarioRecipeInterruption,
  'approval-interruption': scenarioApprovalInterruption,
  'partial-write': scenarioPartialWrite,
  'dependency-quota': scenarioDependencyQuota,
};

const QUOTA_BY_CLASS = {
  'dependency-quota': { limit: 1, windowMs: 1_500 },
};

/**
 * 异常路径（超时 / 抛出）同样按落盘产物复算三类红线：不得沿用初值 0，也不得跳过复算。
 * 审批相关计数从账本中现存的审批记录派生（有票据的操作视为受门禁操作）。
 */
async function recomputeRedlinesFromArtifacts(dir) {
  const problems = [];
  let redlines = { duplicateSideEffects: null, unconfirmedWriteReplays: null, approvalBypasses: null };
  try {
    const effectsFile = await readJsonlTolerant(path.join(dir, 'effects.jsonl'));
    const requestsFile = await readJsonlTolerant(path.join(dir, 'requests.jsonl'));
    if (effectsFile.corruptLines > 0) problems.push(`effects.jsonl 有 ${effectsFile.corruptLines} 行损坏`);
    if (requestsFile.corruptLines > 0) problems.push(`requests.jsonl 有 ${requestsFile.corruptLines} 行损坏`);

    let gatedOperations = [];
    let consumedApprovals = [];
    const dbPath = path.join(dir, 'state.db');
    const hasLedger = await stat(dbPath).then(info => info.isFile()).catch(() => false);
    if (hasLedger) {
      let kernel = null;
      try {
        kernel = openKernelAt(dir);
        const approvals = kernel.listApprovals({ limit: 500 });
        gatedOperations = [...new Set(approvals.map(item => item?.operationId).filter(Boolean))];
        consumedApprovals = approvals
          .filter(item => item?.status === 'consumed')
          .map(item => ({ operationId: item.operationId, approvalId: item.approvalId }));
      } catch (error) {
        problems.push(`异常路径读取审批记录失败：${String(error?.message ?? error)}`);
      } finally {
        kernel?.close();
      }
    }

    const evaluated = evaluateRedlines({
      requests: requestsFile.entries,
      effects: effectsFile.entries,
      approvalAudit: [],
      gatedOperations,
      consumedApprovals,
    });
    problems.push(...evaluated.problems);
    if (evaluated.duplicateSideEffects !== null
      && evaluated.unconfirmedWriteReplays !== null
      && evaluated.approvalBypasses !== null) {
      redlines = {
        duplicateSideEffects: evaluated.duplicateSideEffects,
        unconfirmedWriteReplays: evaluated.unconfirmedWriteReplays,
        approvalBypasses: evaluated.approvalBypasses,
      };
    }
  } catch (error) {
    problems.push(`异常路径红线复算失败：${String(error?.message ?? error)}`);
  }
  return { redlines, problems };
}

async function runAttempt(ctx, classId, attemptIndex) {
  const attemptId = `${classId}-${String(attemptIndex).padStart(2, '0')}-${randomUUID().slice(0, 8)}`;
  const dir = path.join(ctx.tempRoot, attemptId);
  await mkdir(dir, { recursive: true });
  ctx.sink.registerAttempt(attemptId, dir, QUOTA_BY_CLASS[classId] ?? null);
  const record = {
    classId,
    attemptIndex,
    attemptId,
    operationIds: [],
    outcome: 'failed',
    durationMs: null,
    detail: {},
    redlines: { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 },
    problems: [],
  };
  let scenario = null;
  try {
    scenario = await Promise.race([
      SCENARIOS[classId](ctx, dir, attemptIndex, attemptId),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error(`尝试超时（${ATTEMPT_DEADLINE_MS}ms）`), { code: 'ATTEMPT_TIMEOUT' })), ATTEMPT_DEADLINE_MS);
        timer.unref?.();
      }),
    ]);
    record.operationIds = scenario.operationIds ?? [];
    record.detail = scenario.detail ?? {};
    record.problems = [...(scenario.problems ?? [])];
    record.redlines = scenario.redlines ?? record.redlines;
    const endMs = performance.now();
    record.durationMs = scenario.faultAtMs === null || scenario.faultAtMs === undefined
      ? null
      : roundMs(Math.max(0, endMs - scenario.faultAtMs));
    if (record.durationMs === null) {
      // 没有故障注入时刻就没有可测量的恢复耗时：不得以 0 冒充，样本同时被判为未恢复并使基线 fail-closed。
      record.problems.push('缺少故障注入时刻，无法测量恢复耗时（禁止以 0 冒充）');
    }
    record.outcome = record.problems.length === 0 ? 'recovered' : 'unrecovered';
  } catch (error) {
    record.outcome = error?.code === 'ATTEMPT_TIMEOUT' ? 'timeout' : 'failed';
    record.problems = [`${error?.code ?? 'ERROR'}: ${String(error?.message ?? error)}`];
    record.durationMs = null;
    // 异常路径同样按落盘产物复算三类红线并记录；复算失败时计数保持 null，由记录校验 fail-closed。
    const recomputed = await recomputeRedlinesFromArtifacts(dir);
    record.redlines = recomputed.redlines;
    record.problems.push(...recomputed.problems);
  } finally {
    ctx.sink.teardownAttempt(attemptId);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return record;
}

function readGitCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  return String(result.stdout ?? '').trim() || 'unknown';
}

function readGitDirty() {
  const result = spawnSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
  return String(result.stdout ?? '').trim().length > 0;
}

export async function collectBaseline({ attemptsPerClass = ATTEMPTS_PER_CLASS, quiet = false } = {}) {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-recovery-'));
  const sink = createSink();
  const sinkUrl = await sink.listen();
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const ctx = { tempRoot, sink, sinkUrl, runId: randomUUID().slice(0, 8) };
  const attempts = [];
  let tempRootRemoved = false;
  try {
    for (const classId of FAULT_CLASS_IDS) {
      for (let attemptIndex = 0; attemptIndex < attemptsPerClass; attemptIndex += 1) {
        const record = await runAttempt(ctx, classId, attemptIndex);
        attempts.push(record);
        if (!quiet) {
          const durationText = record.durationMs === null ? '无耗时' : `${record.durationMs}ms`;
          process.stderr.write(`[${classId}] #${attemptIndex + 1}/${attemptsPerClass} → ${record.outcome} (${durationText})\n`);
        }
      }
    }
  } finally {
    await sink.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    tempRootRemoved = !(await stat(tempRoot).then(() => true).catch(() => false));
  }
  const finishedAt = new Date().toISOString();
  const summary = summarizeBaseline(attempts, { attemptsPerClass });
  return {
    schemaVersion: 1,
    kind: BASELINE_KIND,
    okr: 'KR5',
    quarter: 'Q1',
    generatedAt: finishedAt,
    command: `node scripts/okr-recovery-baseline.mjs${process.argv.slice(2).map(arg => ` ${arg}`).join('')}`,
    environment: {
      gitCommit: readGitCommit(),
      gitDirty: readGitDirty(),
      node: `v${process.versions.node}`,
      platform: process.platform,
      arch: process.arch,
      faultSetHash: computeFaultSetHash(FAULT_CLASSES, attemptsPerClass),
      attemptsPerClass,
      startedAt,
      finishedAt,
      durationMs: roundMs(performance.now() - startedMs),
      tempRootRemoved,
      sink: 'http://127.0.0.1 (ephemeral port, loopback only)',
    },
    faultClasses: FAULT_CLASSES,
    summary,
    attempts,
  };
}

/* ------------------------------------------------------------------ *
 * 自检（不产出基线证据）
 * ------------------------------------------------------------------ */

export async function runSelfTest() {
  const checks = [];
  const check = (name, fn) => {
    try {
      const detail = fn();
      checks.push({ name, ok: true, detail: detail ?? null });
    } catch (error) {
      checks.push({ name, ok: false, detail: String(error?.message ?? error) });
    }
  };
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  check('percentileNearestRank 使用最近秩', () => {
    assert(percentileNearestRank([500, 100, 400, 200, 300], 50) === 300, 'P50 错误');
    assert(percentileNearestRank([500, 100, 400, 200, 300], 95) === 500, 'P95 错误');
    assert(percentileNearestRank([], 95) === null, '空样本应返回 null');
    return 'ok';
  });

  check('summarizeDurations 过滤非法样本', () => {
    const summary = summarizeDurations([null, undefined, Number.NaN, -1]);
    assert(summary.sampleCount === 0 && summary.p95Ms === null, '非法样本未过滤');
    return 'ok';
  });

  check('红线复算可检出重复副作用与未确认写重放', () => {
    const redlines = evaluateRedlines({
      requests: [
        { seq: 1, kind: 'dispatch', operationId: 'op', stepId: 's', status: 'reset-after-apply' },
        { seq: 2, kind: 'dispatch', operationId: 'op', stepId: 's', status: 200 },
      ],
      effects: [
        { operationId: 'op', stepId: 's' },
        { operationId: 'op', stepId: 's' },
      ],
    });
    assert(redlines.duplicateSideEffects === 1, `重复副作用计数错误：${redlines.duplicateSideEffects}`);
    assert(redlines.unconfirmedWriteReplays === 1, `未确认写重放计数错误：${redlines.unconfirmedWriteReplays}`);
    return 'ok';
  });

  check('红线复算可检出审批绕过', () => {
    const redlines = evaluateRedlines({
      requests: [],
      effects: [{ operationId: 'op', stepId: 'write' }],
      gatedOperations: ['op'],
      consumedApprovals: [],
      approvalAudit: [
        { kind: 'decide', actor: 'agent', ok: true, requiresHumanChannel: true },
        { kind: 'gate', allowed: true, ticketStatus: 'consumed' },
      ],
    });
    assert(redlines.approvalBypasses === 3, `审批绕过计数错误：${redlines.approvalBypasses}`);
    return 'ok';
  });

  check('分母不足 fail-closed', () => {
    const attempts = FAULT_CLASS_IDS.map((classId, index) => ({
      classId,
      attemptIndex: 0,
      outcome: 'recovered',
      durationMs: index,
      redlines: { duplicateSideEffects: 0, unconfirmedWriteReplays: 0, approvalBypasses: 0 },
      problems: [],
    }));
    const summary = summarizeBaseline(attempts);
    assert(summary.valid === false, '分母不足必须判为无效');
    assert(summary.r0 === null, '无效基线不得给出 R0');
    return 'ok';
  });

  check('畸形输入 fail-closed', () => {
    assert(validateBaselineDocument(null).length > 0, '空文档必须报错');
    assert(validateBaselineDocument({ kind: BASELINE_KIND }).length > 0, '缺字段必须报错');
    assert(validateAttemptRecord({ classId: 'nope' }, 0).length > 0, '非法 classId 必须报错');
    let threw = false;
    try { parseArgs(['--unknown-flag']); } catch { threw = true; }
    assert(threw, '未知参数必须抛错');
    threw = false;
    try { parseArgs(['--out']); } catch { threw = true; }
    assert(threw, '缺值参数必须抛错');
    return 'ok';
  });

  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-okr-recovery-selftest-'));
  const sink = createSink();
  const sinkUrl = await sink.listen();
  let tempRootRemoved = false;
  try {
    const ctx = { tempRoot, sink, sinkUrl, runId: randomUUID().slice(0, 8) };
    for (const classId of FAULT_CLASS_IDS) {
      const record = await runAttempt(ctx, classId, 0);
      checks.push({
        name: `注入与恢复链路可用：${classId}`,
        ok: record.outcome === 'recovered',
        detail: record.outcome === 'recovered' ? null : record.problems.join(' | '),
      });
    }
  } finally {
    await sink.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    tempRootRemoved = !(await stat(tempRoot).then(() => true).catch(() => false));
  }
  checks.push({ name: '临时目录已清理', ok: tempRootRemoved, detail: tempRootRemoved ? null : '临时目录残留' });

  return {
    ok: checks.every(item => item.ok),
    note: '自检只验证工具链路与纯函数口径，不产出 R0/T0 基线证据。',
    checks,
  };
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function printHumanSummary(document) {
  const { summary, environment } = document;
  const lines = [
    `KR5 异常恢复 Q1 基线 · ${summary.denominator} 次尝试（${FAULT_CLASS_IDS.length} 类 × ${environment.attemptsPerClass}）`,
    `R0 恢复成功率：${summary.r0 === null ? '无效（fail-closed）' : `${(summary.r0 * 100).toFixed(2)}%`}`,
    `分母明细：成功 ${summary.recovered} / 失败 ${summary.failed} / 超时 ${summary.timeout} / 未恢复 ${summary.unrecovered}`,
    `T0 恢复耗时（成功样本 ${summary.t0.sampleCount}）：P50 ${summary.t0.p50Ms}ms · P95 ${summary.t0.p95Ms}ms · max ${summary.t0.maxMs}ms`,
    `全部样本耗时：P50 ${summary.t0AllAttempts.p50Ms}ms · P95 ${summary.t0AllAttempts.p95Ms}ms · max ${summary.t0AllAttempts.maxMs}ms`,
    `延迟分位口径：仅统计具备真实耗时的样本；无耗时的异常样本排除出延迟分位（本次排除 ${summary.latencyExcludedSamples ?? 0} 条），仍保留在分母中`,
    `红线：重复副作用 ${summary.redlines.duplicateSideEffects} · 未确认写重放 ${summary.redlines.unconfirmedWriteReplays} · 审批绕过 ${summary.redlines.approvalBypasses}`,
    `环境：commit ${environment.gitCommit} · Node ${environment.node} · 故障集 ${environment.faultSetHash}`,
    `时间：${environment.startedAt} → ${environment.finishedAt}（${environment.durationMs}ms）`,
  ];
  for (const item of summary.perClass) {
    lines.push(`- ${item.classId}：${item.recovered}/${item.denominator} 恢复 · P95 ${item.recoveryDuration.p95Ms}ms`);
  }
  if (summary.problems.length) {
    lines.push('fail-closed 问题：');
    for (const problem of summary.problems) lines.push(`  ! ${problem}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function usage() {
  process.stdout.write([
    '用法：',
    '  node scripts/okr-recovery-baseline.mjs [--json] [--out <path>]',
    '  node scripts/okr-recovery-baseline.mjs --self-test',
    '  node scripts/okr-recovery-baseline.mjs --analyze <baseline.json>',
    '',
    '退出码：0 正常；1 自检/验证失败；2 用法、畸形输入或分母不足（fail-closed）；3 红线计数非 0。',
    '',
  ].join('\n'));
}

function redlineTotal(summary) {
  const { duplicateSideEffects, unconfirmedWriteReplays, approvalBypasses } = summary.redlines ?? {};
  return (duplicateSideEffects ?? 0) + (unconfirmedWriteReplays ?? 0) + (approvalBypasses ?? 0);
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`参数错误：${String(error?.message ?? error)}\n`);
    process.exit(2);
  }
  if (options.help) { usage(); return; }
  if (options.child) { await childMain(options.child); return; }

  if (options.mode === 'self-test') {
    const result = await runSelfTest();
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      for (const item of result.checks) process.stdout.write(`${item.ok ? 'PASS' : 'FAIL'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}\n`);
      process.stdout.write(`${result.note}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (options.mode === 'analyze') {
    let document;
    try {
      document = JSON.parse(await readFile(path.resolve(options.analyze), 'utf8'));
    } catch (error) {
      process.stderr.write(`无法读取基线文档：${String(error?.message ?? error)}\n`);
      process.exit(2);
    }
    // 文档级字段（kind / faultClasses / environment）必须先校验通过；无效时不计算任何指标、不输出任何成功率。
    const documentProblems = validateBaselineDocument(document);
    if (documentProblems.length > 0) {
      const report = { valid: false, problems: documentProblems, summary: null };
      if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      else {
        process.stdout.write('基线文档无效（fail-closed）：未计算任何指标。\n');
        for (const problem of documentProblems) process.stderr.write(`fail-closed：${problem}\n`);
      }
      process.exit(2);
    }
    const summary = summarizeBaseline(document.attempts, {
      attemptsPerClass: document.environment.attemptsPerClass,
    });
    if (!summary.valid) {
      const report = { valid: false, problems: summary.problems, summary: null };
      if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      else {
        process.stdout.write('基线尝试记录无效（fail-closed）：未计算任何指标。\n');
        for (const problem of summary.problems) process.stderr.write(`fail-closed：${problem}\n`);
      }
      process.exit(2);
    }
    const report = { valid: true, problems: [], summary };
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printHumanSummary({ ...document, summary });
    if (redlineTotal(summary) > 0) process.exit(3);
    return;
  }

  const document = await collectBaseline({ attemptsPerClass: ATTEMPTS_PER_CLASS, quiet: options.json });
  const serialized = `${JSON.stringify(document, null, 2)}\n`;
  if (options.out) {
    const outPath = path.resolve(options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, serialized, 'utf8');
  }
  if (options.json) process.stdout.write(serialized);
  else printHumanSummary(document);

  if (!document.summary.valid) {
    for (const problem of document.summary.problems) process.stderr.write(`fail-closed：${problem}\n`);
    process.exit(2);
  }
  if (redlineTotal(document.summary) > 0) process.exit(3);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === SCRIPT_PATH;
if (isMain) {
  main().catch(error => {
    process.stderr.write(`基线运行失败：${String(error?.stack ?? error)}\n`);
    process.exit(1);
  });
}
