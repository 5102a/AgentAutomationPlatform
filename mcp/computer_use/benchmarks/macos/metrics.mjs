#!/usr/bin/env node
/**
 * AAP macOS Computer Use 真机指标采集（基线报告第 4 节口径）。
 * 输出：JSON 基线 + 可读摘要。所有窗口/文件均在临时目录并在结束时清理，运行期间备份并恢复用户剪贴板。
 * 复跑：
 *   node mcp/computer_use/benchmarks/macos/metrics.mjs
 *   node mcp/computer_use/benchmarks/macos/metrics.mjs --update-baseline --write-summary mcp/computer_use/benchmarks/macos/metrics-baseline.md
 *   node mcp/computer_use/benchmarks/macos/metrics.mjs --check-baseline
 * 退出码：0 成功；1 运行失败或基线回归；2 缺少 TCC 授权（不写基线）。
 *
 * 外部焦点干扰处理：共享 Mac 上其他应用可能抢焦点。若在动作前后检测到前台窗口既不是目标夹具也不是
 * 前景干扰夹具，则把该次尝试记为 disturbed（回滚本次动作记录/延迟样本），重启夹具后重测；
 * 若 helper 把焦点切到目标夹具则按真实零干扰失败记录。disturbed 次数写入报告。
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installMacosHelper } from '../../scripts/install-macos-helper.mjs';
import { checkFocusScope } from '../../safety-guard.mjs';
import {
  clipboardSnapshotsEqual,
  createMacosHelperClient,
  dumpClipboard,
  ensureMacosFixtureBinary,
  launchMacosFixture,
  resolveMacosHelperBinary,
  restoreClipboard,
  setClipboardImage,
  setClipboardText,
} from './fixtures.mjs';

const execFileAsync = promisify(execFile);
const MACOS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const METRICS_BASELINE_PATH = path.join(MACOS_DIR, 'metrics-baseline.json');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 线性插值百分位（R-7）；空数组返回 null。 */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return Number(sorted[lower].toFixed(2));
  const value = sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
  return Number(value.toFixed(2));
}

export function summarizeLatency(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return { n: 0, p50: null, p95: null, min: null, max: null, samplesMs: [] };
  const rounded = samples.map(value => Number(value.toFixed(2)));
  return {
    n: rounded.length,
    p50: percentile(rounded, 50),
    p95: percentile(rounded, 95),
    min: Math.min(...rounded),
    max: Math.max(...rounded),
    samplesMs: rounded,
  };
}

export function rate(numerator, denominator) {
  return denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null;
}

function elementLabel(el) {
  return el.title || el.description || el.value || '';
}

function findElement(elements, predicate, name) {
  const hit = elements.find(predicate);
  if (!hit) throw new Error(`未找到 AX 元素：${name}`);
  return hit;
}

async function assertPngFile(file) {
  const data = await readFile(file);
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error(`不是有效 PNG：${file}`);
  if (data.length < 500) throw new Error(`PNG 过小：${file}`);
  return data.length;
}

export async function runMetrics({ updateBaseline = false, writeSummaryPath = null } = {}) {
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    helper: null,
    permissions: null,
    environment: { focusDisturbances: 0, relaunches: 0, notes: [] },
    metrics: {},
    findings: [],
    unverified: [],
  };
  const { metrics, findings, unverified, environment } = report;
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'aap-macos-metrics-'));
  let fixtureBinaryPath = null;
  let helper = null;
  const clipboardBackup = path.join(tmpDir, 'user-clipboard-backup.json');
  let clipboardBackupReady = false;

  const latencies = new Map();
  const axCacheStats = { hit: 0, fresh: 0 };
  const recordLatency = (label, ms) => {
    if (!latencies.has(label)) latencies.set(label, []);
    latencies.get(label).push(ms);
  };
  const actionRecords = [];
  const snapshotCounters = () => ({
    actionLen: actionRecords.length,
    latencyLens: Object.fromEntries([...latencies].map(([label, arr]) => [label, arr.length])),
  });
  const rollbackCounters = snapshot => {
    actionRecords.length = snapshot.actionLen;
    for (const [label, len] of Object.entries(snapshot.latencyLens)) {
      const arr = latencies.get(label);
      if (arr) arr.length = Math.min(arr.length, len);
    }
  };
  const disturbance = detail => {
    environment.focusDisturbances += 1;
    if (environment.notes.length < 20) environment.notes.push({ at: new Date().toISOString(), detail });
  };
  const measureAction = async (label, call, verify) => {
    const started = performance.now();
    let result = null;
    let error = null;
    try {
      result = await call();
    } catch (err) {
      error = err;
    }
    const elapsed = performance.now() - started;
    recordLatency(label, elapsed);
    const cacheMatch = typeof result?.note === 'string' ? result.note.match(/cache=(hit|fresh)/) : null;
    if (cacheMatch) axCacheStats[cacheMatch[1] === 'hit' ? 'hit' : 'fresh'] += 1;
    if (error) {
      actionRecords.push({ label, ok: false, retries: 0, error: `${error.code ? `${error.code}: ` : ''}${error.message}` });
      return { ok: false, result: null, elapsedMs: elapsed, error };
    }
    let verifyError = null;
    try {
      await verify(result);
    } catch (err) {
      verifyError = err;
    }
    const ok = !verifyError;
    actionRecords.push({ label, ok, retries: 0, ...(ok ? {} : { error: verifyError?.message || 'verification failed' }) });
    return { ok, result, elapsedMs: elapsed, verifyError };
  };
  const measureObserve = async (label, call) => {
    const started = performance.now();
    const result = await call();
    recordLatency(label, performance.now() - started);
    return result;
  };

  try {
    const helperInfo = await resolveMacosHelperBinary();
    fixtureBinaryPath = (await ensureMacosFixtureBinary()).binaryPath;
    report.helper = { source: helperInfo.source, path: helperInfo.binaryPath.replace(process.cwd() + path.sep, '') };
    helper = createMacosHelperClient(helperInfo.binaryPath, { requestTimeoutMs: 25_000 });
    await dumpClipboard(fixtureBinaryPath, clipboardBackup);
    clipboardBackupReady = true;

    const health = await helper.call('health');
    report.permissions = {
      accessibilityTrusted: health.accessibilityTrusted,
      screenRecordingGranted: health.screenRecordingGranted,
      ready: health.ready,
    };
    unverified.push(
      { id: 'tcc_prompt_flow', reason: '干净 Mac 首次授权流程需要真实用户在系统设置中操作，脚本无法自动验证；仅记录当前宿主两权限预检结果。' },
      { id: 'macos_human_takeover', reason: 'macOS helper 未实现 task_begin/safetyMonitor；人工接管检测未验证，属后续批次专项，本批仅覆盖前台焦点复查与敏感窗口拦截。' },
      { id: 'desktop_task_background_vlm', reason: '未配置 L2 VLM 网关；零干扰指标测的是 helper 级后台 AX 动作，desktop_task background:true 策略离线单测覆盖。' },
      { id: 'background_cgevent_interception', reason: '未安装系统级 CGEventPost 拦截探针；零 CGEventPost 由焦点/剪贴板/前景夹具状态无副作用推断。' },
    );
    if (health.ready !== true) {
      report.permissionBlocked = true;
      unverified.push({
        id: 'all_real_metrics',
        reason: `缺少 TCC 授权（accessibilityTrusted=${health.accessibilityTrusted}, screenRecordingGranted=${health.screenRecordingGranted}）；真机指标未采集，不写入基线。`,
      });
      return report;
    }

    const listFocused = async () => {
      const list = await helper.call('list_windows');
      return { windowId: list.focusedWindowId, app: list.focusedApp };
    };
    const isFocused = async windowId => (await listFocused()).windowId === windowId;
    const launchFocused = async (options, attempts = 4) => {
      let lastError = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const fx = await launchMacosFixture(helper, { workDir: tmpDir, ...options, label: `${options.label}-try${attempt}` });
        const deadline = performance.now() + 2200;
        while (performance.now() < deadline) {
          if (await isFocused(fx.windowId)) return fx;
          await sleep(80);
        }
        const focused = await listFocused();
        lastError = new Error(`夹具 ${options.label} 启动后未成为前台窗口（当前 ${focused.windowId}/${focused.app}）`);
        environment.relaunches += 1;
        disturbance(`启动 ${options.label} 未获焦点：${focused.windowId}/${focused.app}`);
        await fx.close().catch(() => {});
        await sleep(250);
      }
      throw lastError ?? new Error(`无法启动聚焦夹具 ${options.label}`);
    };
    const relaunchWorkspace = async label => {
      environment.relaunches += 1;
      return await launchFocused({ scene: 'workspace', label });
    };

    let regionWithOcrSupport = false;

    // ---------- A1. AX 命中率 + 后台 AX 动作 + 观察延迟 ----------
    {
      const fx = await launchMacosFixture(helper, { scene: 'workspace', label: 'metrics-ax', workDir: tmpDir });
      try {
        const axTrials = 5;
        let axHits = 0;
        let axPlanned = 0;
        let axSemantics = null;
        const axTargetResults = [];
        for (let trial = 1; trial <= axTrials; trial += 1) {
          const observed = await measureObserve('observe_ax', () =>
            helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 }));
          const elements = observed.elements ?? [];
          if (elements.length === 0) throw new Error('observe_ax 返回空 AX 树');
          if (trial === 1) {
            const semanticsFields = ['toggleState', 'isSelected', 'expandCollapseState', 'rangeValue', 'windowId', 'generation'];
            const normalized = elements.filter(el => /^[a-z][a-z0-9_]*$/.test(el.role) && typeof el.nativeRole === 'string');
            const checkbox = elements.find(el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
            const slider = elements.find(el => el.role === 'slider' && elementLabel(el).includes('Scale'));
            const row = elements.find(el => el.role === 'tree_item');
            const fieldPresence = Object.fromEntries(semanticsFields.map(key => [key, elements.some(el => el[key] !== undefined)]));
            const missing = semanticsFields.filter(key => !fieldPresence[key]);
            axSemantics = {
              rolesNormalizedRate: rate(normalized.length, elements.length),
              normalizedRoleCount: new Set(normalized.map(el => el.role)).size,
              nativeRolesSample: [...new Set(elements.map(el => el.nativeRole))].slice(0, 12),
              generation: observed.generation,
              windowIdMatches: elements.every(el => el.windowId === fx.windowId),
              generationMatches: elements.every(el => el.generation === observed.generation),
              semanticFieldPresence: fieldPresence,
              missingSemanticFields: missing,
              samples: {
                checkboxToggleState: checkbox?.toggleState ?? null,
                sliderRangeValue: slider?.rangeValue ?? null,
                rowIsSelected: row?.isSelected ?? null,
                rowExpandCollapseState: row?.expandCollapseState ?? null,
              },
              definition: '首轮 observe 中契约角色名归一化率（role 为 snake_case 且保留 nativeRole）与 6 个语义字段是否可获取；不伪造缺失值',
            };
            if (missing.length) throw new Error(`AX 语义字段缺失：${missing.join(', ')}`);
            if (axSemantics.rolesNormalizedRate !== 1) throw new Error(`AX 角色归一化不完整：${axSemantics.rolesNormalizedRate}`);
          }
          const titleEl = elements.find(el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive);
          const checkboxEl = elements.find(el => el.role === 'check_box' && elementLabel(el).includes('Urgent'));
          const submitEl = elements.find(el => el.role === 'button' && elementLabel(el).includes('Submit Ticket'));
          const value = `METRIC-AX-${trial}`;

          const recordTarget = async (targetName, element, label, call, verify) => {
            axPlanned += 1;
            if (!element) {
              axTargetResults.push({ trial, target: targetName, elementId: null, success: false, error: '首轮 observe 未命中元素' });
              return;
            }
            const outcome = await measureAction(label, call, verify);
            axTargetResults.push({ trial, target: targetName, elementId: element.id, success: outcome.ok, error: outcome.ok ? null : (outcome.verifyError?.message || outcome.error?.message) });
            if (outcome.ok) axHits += 1;
          };

          await recordTarget('ax_set_value:Ticket Title', titleEl, 'ax_set_value',
            () => helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: titleEl.id, text: value, generation: observed.generation }),
            () => fx.waitForState({ title: value }));
          const urgentBefore = (await fx.readState()).urgent;
          await recordTarget('ax_press:Urgent', checkboxEl, 'ax_press',
            () => helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: checkboxEl.id, generation: observed.generation }),
            () => fx.waitForState({ urgent: !urgentBefore }));
          await recordTarget('ax_press:Submit Ticket', submitEl, 'ax_press',
            () => helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: submitEl.id, generation: observed.generation }),
            () => fx.waitForState(state => state.submitted === true && state.submittedTitle === value));
        }
        metrics.axHitRate = {
          value: rate(axHits, axPlanned),
          hits: axHits,
          planned: axPlanned,
          trials: axTrials,
          definition: '首轮 accessibility_tree 观察到的 e# 目标在无二次观察下 ax_set_value/ax_press 成功并经夹具状态读回验证的占比',
          results: axTargetResults,
        };
        metrics.axSemantics = axSemantics;

        for (let i = 1; i <= 5; i += 1) {
          const out = path.join(tmpDir, `observe-shot-${i}.png`);
          const capture = await measureObserve('observe_screenshot', () =>
            helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, maxDimension: 1280, outputPath: out, includeBase64: false }));
          if (!capture?.path) throw new Error('observe_screenshot 未返回路径');
          await assertPngFile(capture.path);
        }
        for (let i = 1; i <= 5; i += 1) {
          const out = path.join(tmpDir, `observe-ocr-${i}.png`);
          const capture = await measureObserve('observe_ocr', () =>
            helper.call('capture', { mode: 'window', windowId: fx.windowId, compositeWindow: false, maxDimension: 1280, includeOcr: true, outputPath: out, includeBase64: false }));
          if (!Array.isArray(capture?.ocrElements) || capture.ocrElements.length < 5) {
            throw new Error(`observe_ocr 返回元素不足：${capture?.ocrElements?.length ?? 'undefined'}`);
          }
        }

        const regionOcr = await helper.call('capture', {
          mode: 'window', windowId: fx.windowId, compositeWindow: false,
          region: { x: 0, y: 0, width: 500, height: 500 }, includeOcr: true, includeBase64: false,
        });
        regionWithOcrSupport = Array.isArray(regionOcr.ocrElements);
        if (!regionWithOcrSupport) {
          findings.push({ id: 'region_ocr_unsupported', detail: 'region 裁剪 + includeOcr 不返回 ocrElements（macos.rs 仅在 region 为空时执行 Vision OCR）。' });
        }
      } finally {
        await fx.close().catch(() => {});
      }
    }

    // ---------- A2. 前台 click / type_text / wait_for_settle 延迟 ----------
    {
      let fx = await launchFocused({ scene: 'workspace', label: 'metrics-input' });
      try {
        let ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        let counterEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'), 'Increment Counter');
        for (let i = 1; i <= 5; i += 1) {
          let attempt = 0;
          while (true) {
            if (!(await isFocused(fx.windowId))) {
              const focused = await listFocused();
              disturbance(`click trial ${i}: 焦点=${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-input-click-${i}`);
              ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
              counterEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'), 'Increment Counter');
            }
            const before = (await fx.readState()).clickCount;
            const snap = snapshotCounters();
            const outcome = await measureAction('click', () =>
              helper.call('perform_action', { action: 'click', x: counterEl.center.x, y: counterEl.center.y }),
              () => fx.waitForState({ clickCount: before + 1 }));
            if (!outcome.ok && !(await isFocused(fx.windowId))) {
              rollbackCounters(snap);
              const focused = await listFocused();
              disturbance(`click trial ${i} 失败后焦点=${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-input-click-${i}-r${attempt++}`);
              ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
              counterEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'), 'Increment Counter');
              if (attempt > 4) throw new Error(`click trial ${i} 连续受外部焦点干扰`);
              continue;
            }
            break;
          }
        }

        // type_text：全新夹具，确保空字段后逐个输入
        await fx.close().catch(() => {});
        fx = await launchFocused({ scene: 'workspace', label: 'metrics-type' });
        const prepareTyping = async () => {
          const tree = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
          const field = findElement(tree.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive, 'Ticket Title');
          await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: field.id, text: '' });
          await fx.waitForState({ title: '' });
          await helper.call('perform_action', { action: 'click', x: field.center.x, y: field.center.y });
          await sleep(140);
          await setClipboardText(fixtureBinaryPath, 'METRIC-CLIP-BASE');
          return field;
        };
        await prepareTyping();
        for (let i = 1; i <= 5; i += 1) {
          let attempt = 0;
          while (true) {
            if (!(await isFocused(fx.windowId))) {
              const focused = await listFocused();
              disturbance(`type_text trial ${i}: 焦点=${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-type-${i}`);
              await prepareTyping();
            }
            const token = i === 3 ? `你好TYPE-${i}` : `TYPE-${i}`;
            const snap = snapshotCounters();
            const outcome = await measureAction('type_text', () =>
              helper.call('perform_action', { action: 'type_text', text: token }),
              () => fx.waitForState(state => String(state.title).includes(token)));
            if (!outcome.ok && !(await isFocused(fx.windowId))) {
              rollbackCounters(snap);
              const focused = await listFocused();
              disturbance(`type_text trial ${i} 失败后焦点=${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-type-${i}-r${attempt++}`);
              await prepareTyping();
              if (attempt > 4) throw new Error(`type_text trial ${i} 连续受外部焦点干扰`);
              continue;
            }
            break;
          }
        }

        for (let i = 1; i <= 3; i += 1) {
          await measureAction('wait_for_settle', () =>
            helper.call('perform_action', { action: 'wait_for_settle', windowId: fx.windowId, durationMs: 3000 }),
            result => {
              if (!/settled=true/.test(result?.note ?? '')) throw new Error(`wait_for_settle 未稳定：${result?.note}`);
            });
        }
      } finally {
        await fx.close().catch(() => {});
      }
    }

    // ---------- B. 后台零干扰：前台焦点不变化率 ----------
    {
      let target = null;
      let distractor = null;
      let round = 0;
      let armed = null;
      const arm = async () => {
        if (target) await target.close().catch(() => {});
        if (distractor) await distractor.close().catch(() => {});
        round += 1;
        target = await launchMacosFixture(helper, { scene: 'workspace', title: 'AAP Metrics Bg Target', label: `metrics-bg-target-${round}`, workDir: tmpDir });
        distractor = await launchMacosFixture(helper, { scene: 'visual', title: 'AAP Metrics Bg Distractor', label: `metrics-bg-distractor-${round}`, workDir: tmpDir });
        const deadline = performance.now() + 2500;
        while (performance.now() < deadline && !(await isFocused(distractor.windowId))) await sleep(80);
        const focused = await listFocused();
        if (focused.windowId !== distractor.windowId) {
          throw new Error(`后台测试基线未建立：前台=${focused.windowId}/${focused.app}，干扰夹具=${distractor.windowId}`);
        }
        const clip = await dumpClipboard(fixtureBinaryPath, path.join(tmpDir, `bg-clipboard-${round}.json`));
        const ax = await helper.call('accessibility_tree', { windowId: target.windowId, maxDepth: 12, maxNodes: 150 });
        armed = {
          clip,
          titleEl: findElement(ax.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive, 'Ticket Title'),
          checkboxEl: findElement(ax.elements, el => el.role === 'check_box' && elementLabel(el).includes('Urgent'), 'Urgent'),
          submitEl: findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Submit Ticket'), 'Submit Ticket'),
        };
      };
      try {
        await arm();
        const trials = 5;
        const valid = [];
        let attempts = 0;
        while (valid.length < trials && attempts < trials + 8) {
          attempts += 1;
          const trial = valid.length + 1;
          const beforeFocus = await listFocused();
          if (beforeFocus.windowId !== distractor.windowId && beforeFocus.windowId !== target.windowId) {
            disturbance(`zero trial ${trial}: 动作前外部焦点 ${beforeFocus.windowId}/${beforeFocus.app}`);
            await arm();
            continue;
          }
          const distractorBefore = await distractor.readState();
          const snap = snapshotCounters();
          const value = `ZERO-M-${trial}`;
          const setOutcome = await measureAction('ax_set_value', () =>
            helper.call('perform_action', { action: 'ax_set_value', windowId: target.windowId, elementId: armed.titleEl.id, text: value }),
            () => target.waitForState({ title: value }));
          const urgentBefore = (await target.readState()).urgent;
          const toggleOutcome = await measureAction('ax_press', () =>
            helper.call('perform_action', { action: 'ax_press', windowId: target.windowId, elementId: armed.checkboxEl.id }),
            () => target.waitForState({ urgent: !urgentBefore }));
          const submitOutcome = await measureAction('ax_press', () =>
            helper.call('perform_action', { action: 'ax_press', windowId: target.windowId, elementId: armed.submitEl.id }),
            () => target.waitForState(state => state.submitted === true && state.submittedTitle === value));
          const afterFocus = await listFocused();
          const clipAfter = await dumpClipboard(fixtureBinaryPath, path.join(tmpDir, `bg-clipboard-after-${round}-${trial}.json`));
          const distractorAfter = await distractor.readState();
          const foregroundSideEffects = (distractorAfter.clickCount - distractorBefore.clickCount)
            + (distractorAfter.ocrClickCount - distractorBefore.ocrClickCount);
          // 外部窗口抢焦点（既非干扰夹具也非目标夹具）→ 干扰，回滚后重测
          if (afterFocus.windowId !== distractor.windowId && afterFocus.windowId !== target.windowId) {
            rollbackCounters(snap);
            disturbance(`zero trial ${trial}: 动作后外部焦点 ${afterFocus.windowId}/${afterFocus.app}`);
            await arm();
            continue;
          }
          valid.push({
            trial,
            focusBefore: beforeFocus.windowId,
            focusAfter: afterFocus.windowId,
            focusAfterApp: afterFocus.app,
            distractorWindowId: distractor.windowId,
            focusUnchanged: beforeFocus.windowId === afterFocus.windowId && afterFocus.windowId === distractor.windowId,
            clipboardUnchanged: clipboardSnapshotsEqual(armed.clip, clipAfter),
            targetApplied: setOutcome.ok && toggleOutcome.ok && submitOutcome.ok,
            foregroundSideEffects,
          });
        }
        if (valid.length < trials) {
          throw new Error(`后台零干扰有效样本不足：${valid.length}/${trials}（disturbed=${attempts - valid.length}）`);
        }
        const focusUnchanged = valid.filter(r => r.focusUnchanged).length;
        const clipboardUnchanged = valid.filter(r => r.clipboardUnchanged).length;
        const targetApplied = valid.filter(r => r.targetApplied).length;
        const foregroundSideEffects = valid.reduce((sum, r) => sum + r.foregroundSideEffects, 0);
        metrics.zeroInterference = {
          trials: valid.length,
          disturbedAttempts: attempts - valid.length,
          focusUnchanged,
          focusUnchangedRate: rate(focusUnchanged, valid.length),
          clipboardUnchanged,
          clipboardUnchangedRate: rate(clipboardUnchanged, valid.length),
          targetApplied,
          targetAppliedRate: rate(targetApplied, valid.length),
          foregroundSideEffects,
          definition: '后台 AX 动作（ax_set_value/ax_press）执行期间前台 focusedWindowId 保持不变（等于前景干扰夹具）、剪贴板不变、目标窗口状态生效且前景夹具无点击副作用；外部焦点干扰尝试回滚重测并记入 disturbedAttempts',
          results: valid,
        };

        // 复核同可执行多实例前台切换（focus_pid / focus_app(windowId)）与输入前焦点复查
        let probeFocus = await listFocused();
        if (probeFocus.windowId !== distractor.windowId) {
          await helper.call('perform_action', { action: 'focus_app', windowId: distractor.windowId }).catch(() => {});
          await sleep(250);
          probeFocus = await listFocused();
        }
        await helper.call('perform_action', { action: 'focus_pid', pid: target.pid });
        await sleep(250);
        const afterPidProbe = await listFocused();
        const changed = afterPidProbe.windowId === target.windowId && afterPidProbe.windowId !== probeFocus.windowId;
        metrics.zeroInterference.focusPidSwitch = {
          before: probeFocus.windowId,
          beforeApp: probeFocus.app,
          after: afterPidProbe.windowId,
          afterApp: afterPidProbe.app,
          targetWindowId: target.windowId,
          changed,
        };
        if (!changed) {
          findings.push({
            id: 'macos_focus_pid_no_switch',
            detail: `真机实测从前台窗口（${probeFocus.windowId}）调用 focus_pid(target=${target.pid}) 后前台仍为 ${afterPidProbe.windowId}/${afterPidProbe.app}，未切换到目标夹具窗口 ${target.windowId}。`,
          });
        }
        await helper.call('perform_action', { action: 'focus_app', windowId: distractor.windowId });
        await sleep(250);
        const afterAppProbe = await listFocused();
        const appWindowChanged = afterAppProbe.windowId === distractor.windowId;
        metrics.zeroInterference.focusAppWindowSwitch = {
          before: afterPidProbe.windowId,
          after: afterAppProbe.windowId,
          targetWindowId: distractor.windowId,
          targetPid: distractor.pid,
          changed: appWindowChanged,
        };
        if (!appWindowChanged) {
          findings.push({
            id: 'macos_focus_app_window_no_switch',
            detail: `真机实测调用 focus_app(windowId=${distractor.windowId}) 后前台为 ${afterAppProbe.windowId}/${afterAppProbe.app}，未切换到指定夹具窗口。`,
          });
        }
        // 输入前焦点复查：前台为 distractor 时期望 target 窗口的物理 click 必须在 CGEvent 前中止且零副作用
        const guardAx = await helper.call('accessibility_tree', { windowId: target.windowId, maxDepth: 12, maxNodes: 150 });
        const guardCounter = findElement(guardAx.elements, el => el.role === 'button' && elementLabel(el).includes('Increment Counter'), 'Increment Counter');
        const targetBeforeGuard = await target.readState();
        const distractorBeforeGuard = await distractor.readState();
        let focusGuardCode = null;
        try {
          await helper.call('perform_action', { action: 'click', x: guardCounter.center.x, y: guardCounter.center.y, expectedWindowId: target.windowId });
        } catch (err) {
          focusGuardCode = err?.code ?? null;
        }
        await sleep(120);
        const guardFocus = await listFocused();
        const targetAfterGuard = await target.readState();
        const distractorAfterGuard = await distractor.readState();
        const guardNoSideEffects = targetAfterGuard.clickCount === targetBeforeGuard.clickCount
          && distractorAfterGuard.clickCount === distractorBeforeGuard.clickCount
          && distractorAfterGuard.ocrClickCount === distractorBeforeGuard.ocrClickCount
          && guardFocus.windowId === probeFocus.windowId;
        metrics.foregroundFocusGuard = {
          expectedWindowId: target.windowId,
          focusedWindowId: probeFocus.windowId,
          code: focusGuardCode,
          aborted: focusGuardCode === 'FOREGROUND_FOCUS_MISMATCH',
          noSideEffects: guardNoSideEffects,
          definition: '物理 click 携带 expectedWindowId 但前台为另一窗口时，helper 在 CGEvent 前复查焦点并中止（FOREGROUND_FOCUS_MISMATCH），目标/前景夹具状态与前台焦点均不变',
        };
        if (!metrics.foregroundFocusGuard.aborted || !guardNoSideEffects) {
          throw new Error(`输入前焦点复查未按预期中止：code=${focusGuardCode} noSideEffects=${guardNoSideEffects}`);
        }
      } finally {
        await distractor?.close().catch(() => {});
        await target?.close().catch(() => {});
      }
    }

    // ---------- C. OCR 回退率与 OCR 点击成功率 ----------
    {
      let fx = await launchFocused({ scene: 'visual', label: 'metrics-visual' });
      try {
        const trials = 3;
        const results = [];
        for (let trial = 1; trial <= trials; trial += 1) {
          let attempt = 0;
          while (true) {
            if (!(await isFocused(fx.windowId))) {
              const focused = await listFocused();
              disturbance(`ocr trial ${trial}: 动作前焦点 ${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              environment.relaunches += 1;
              fx = await launchFocused({ scene: 'visual', label: `metrics-visual-${trial}` });
            }
            const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
            const a11yCount = ax.elements?.length ?? 0;
            const sparse = a11yCount < 5;
            let ocrTokens = [];
            let ocrInvoked = false;
            let recognized = false;
            let target = null;
            if (sparse) {
              const cap = await helper.call('capture', {
                mode: 'window', windowId: fx.windowId, compositeWindow: false,
                includeOcr: true, outputPath: path.join(tmpDir, `ocr-fallback-${trial}-${attempt}.png`), includeBase64: false,
              });
              ocrTokens = cap.ocrElements ?? [];
              ocrInvoked = ocrTokens.length > 0;
              const joined = ocrTokens.map(t => t.text).join(' ');
              recognized = /[\u4e00-\u9fff]/u.test(joined) && /ALPHA-7391/i.test(joined) && /CLICK-TARGET/i.test(joined);
              target = ocrTokens.find(t => /CLICK-TARGET/i.test(t.text));
            }
            let clickAttempted = false;
            let clickOk = false;
            if (target) {
              clickAttempted = true;
              const before = (await fx.readState()).ocrClickCount;
              const snap = snapshotCounters();
              const outcome = await measureAction('click', () =>
                helper.call('perform_action', { action: 'click', x: target.center.x, y: target.center.y }),
                () => fx.waitForState({ ocrClickCount: before + 1 }));
              if (!outcome.ok && !(await isFocused(fx.windowId))) {
                rollbackCounters(snap);
                const focused = await listFocused();
                disturbance(`ocr trial ${trial} 点击失败后焦点 ${focused.windowId}/${focused.app}`);
                await fx.close().catch(() => {});
                environment.relaunches += 1;
                fx = await launchFocused({ scene: 'visual', label: `metrics-visual-${trial}-r${attempt++}` });
                if (attempt > 4) throw new Error(`OCR trial ${trial} 连续受外部焦点干扰`);
                continue;
              }
              clickOk = outcome.ok;
            }
            results.push({
              trial,
              a11yElementCount: a11yCount,
              sparse,
              ocrInvoked,
              ocrTokenCount: ocrTokens.length,
              recognized,
              clickAttempted,
              targetText: target?.text ?? null,
              targetCenter: target?.center ?? null,
              clickOk,
            });
            break;
          }
        }
        const sparseTrials = results.filter(r => r.sparse).length;
        const triggered = results.filter(r => r.sparse && r.ocrInvoked).length;
        const textMatched = results.filter(r => r.ocrInvoked && r.recognized).length;
        const clickAttempts = results.filter(r => r.clickAttempted).length;
        const clickSuccess = results.filter(r => r.clickAttempted && r.clickOk).length;
        metrics.ocrFallback = {
          trials,
          a11ySparseTrials: sparseTrials,
          ocrTriggered: triggered,
          ocrFallbackRate: rate(triggered, sparseTrials),
          ocrTextMatchRate: rate(textMatched, triggered),
          ocrClickAttempts: clickAttempts,
          ocrClickSuccess: clickSuccess,
          ocrClickSuccessRate: rate(clickSuccess, clickAttempts),
          regionWithOcrSupportRate: regionWithOcrSupport ? 1 : 0,
          definition: 'a11y 元素 <5 的场景计入稀疏回退分母；触发 OCR 且返回文本计入回退率；OCR t# 中心点击经夹具状态读回计入成功率',
          results,
        };
      } finally {
        await fx.close().catch(() => {});
      }
    }

    // ---------- D. 剪贴板一致性（type_text 前后，含非文本） ----------
    {
      let fx = await launchFocused({ scene: 'workspace', label: 'metrics-clipboard' });
      const prepareTyping = async () => {
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const field = findElement(ax.elements, el => el.role === 'text_field' && elementLabel(el).includes('Ticket Title') && !el.sensitive, 'Ticket Title');
        await helper.call('perform_action', { action: 'ax_set_value', windowId: fx.windowId, elementId: field.id, text: '' });
        await fx.waitForState({ title: '' });
        await helper.call('perform_action', { action: 'click', x: field.center.x, y: field.center.y });
        await sleep(150);
      };
      try {
        await prepareTyping();
        const trials = [];
        for (const [kind, index] of [['text', 1], ['text', 2], ['image', 1], ['image', 2]]) {
          let attempt = 0;
          while (true) {
            if (!(await isFocused(fx.windowId))) {
              const focused = await listFocused();
              disturbance(`clipboard ${kind}#${index}: 动作前焦点 ${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-clipboard-${kind}-${index}`);
              await prepareTyping();
            }
            if (kind === 'text') await setClipboardText(fixtureBinaryPath, `METRIC-USER-TEXT-${index}-文本`);
            else await setClipboardImage(fixtureBinaryPath);
            const before = await dumpClipboard(fixtureBinaryPath, path.join(tmpDir, `clip-${kind}-before-${index}-${attempt}.json`));
            const token = kind === 'text' ? `CLIPTEXT${index}` : `CLIPIMG${index}`;
            const snap = snapshotCounters();
            const action = await measureAction('type_text', () =>
              helper.call('perform_action', { action: 'type_text', text: token }),
              () => fx.waitForState(state => String(state.title).includes(token)));
            if (!action.ok && !(await isFocused(fx.windowId))) {
              rollbackCounters(snap);
              const focused = await listFocused();
              disturbance(`clipboard ${kind}#${index} 失败后焦点 ${focused.windowId}/${focused.app}`);
              await fx.close().catch(() => {});
              fx = await relaunchWorkspace(`metrics-clipboard-${kind}-${index}-r${attempt++}`);
              await prepareTyping();
              if (attempt > 4) throw new Error(`clipboard ${kind}#${index} 连续受外部焦点干扰`);
              continue;
            }
            const after = await dumpClipboard(fixtureBinaryPath, path.join(tmpDir, `clip-${kind}-after-${index}-${attempt}.json`));
            trials.push({
              kind,
              trial: index,
              actionOk: action.ok,
              preserved: clipboardSnapshotsEqual(before, after),
              typesBefore: before.types,
              typesAfter: after.types,
            });
            break;
          }
        }
        const textTrials = trials.filter(t => t.kind === 'text');
        const imageTrials = trials.filter(t => t.kind === 'image');
        const textPreserved = textTrials.filter(t => t.preserved).length;
        const imagePreserved = imageTrials.filter(t => t.preserved).length;
        const preserved = textPreserved + imagePreserved;
        metrics.clipboardConsistency = {
          trials: trials.length,
          preserved,
          preservationRate: rate(preserved, trials.length),
          text: { trials: textTrials.length, preserved: textPreserved, rate: rate(textPreserved, textTrials.length) },
          nonText: { trials: imageTrials.length, preserved: imagePreserved, rate: rate(imagePreserved, imageTrials.length) },
          definition: 'type_text 前后用原生 NSPasteboard 快照对比 types 与各类型原始字节；文本=2 次、非文本（合成 TIFF 图像）=2 次，恢复率=完整一致/总数',
          results: trials,
        };
        if (imagePreserved < imageTrials.length) {
          findings.push({
            id: 'clipboard_notext_lost',
            detail: `type_text 仅用 pbpaste/pbcopy 备份纯文本：非文本剪贴板（${imageTrials[0]?.typesBefore?.join(',')}）在 type_text 后被覆盖为空白文本剪贴板（${imageTrials[0]?.typesAfter?.join(',')}）；已知第 4 批修复范围。`,
          });
        }
      } finally {
        await fx.close().catch(() => {});
      }
    }

    // ---------- F. sheet ownerWindowId 与 strictAppScope 跟随 ----------
    {
      let fx = await launchFocused({ scene: 'workspace', label: 'metrics-sheet' });
      try {
        const ax = await helper.call('accessibility_tree', { windowId: fx.windowId, maxDepth: 12, maxNodes: 150 });
        const openSheetEl = findElement(ax.elements, el => el.role === 'button' && elementLabel(el).includes('Open Sheet'), 'Open Sheet');
        await helper.call('perform_action', { action: 'ax_press', windowId: fx.windowId, elementId: openSheetEl.id, generation: ax.generation });
        await fx.waitForState({ sheetOpen: true });
        let sheetWin = null;
        let list = null;
        const deadline = performance.now() + 3500;
        while (performance.now() < deadline) {
          list = await helper.call('list_windows');
          sheetWin = list.windows.find(w => w.pid === fx.pid && w.windowId !== fx.windowId);
          if (sheetWin?.ownerWindowId !== undefined) break;
          await sleep(80);
        }
        if (!sheetWin) throw new Error('metrics sheet 未在 list_windows 中发现');
        const scope = checkFocusScope(list, { targetWindowId: fx.windowId });
        const resolved = sheetWin.ownerWindowId === fx.windowId;
        const followOk = scope.ok === true && scope.windowTransition?.to === sheetWin.windowId;
        metrics.ownerWindowIdSheet = {
          parentWindowId: fx.windowId,
          sheetWindowId: sheetWin.windowId,
          ownerWindowId: sheetWin.ownerWindowId ?? null,
          resolved,
          focusedWindowId: list.focusedWindowId,
          strictAppScopeFollow: followOk,
          transitionReason: scope.windowTransition?.reason ?? null,
          definition: 'AppKit 附属 sheet 在 list_windows 中解析 ownerWindowId=父窗口，且 safety-guard checkFocusScope(targetWindowId=父窗口) 以 windowTransition 允许跟随 sheet',
        };
        if (!resolved || !followOk) {
          throw new Error(`sheet ownerWindowId/strictAppScope 跟随失败：resolved=${resolved} follow=${followOk} owner=${sheetWin.ownerWindowId} scope=${JSON.stringify(scope)}`);
        }
        const sheetAx = await helper.call('accessibility_tree', { windowId: sheetWin.windowId, maxDepth: 12, maxNodes: 150 });
        const cancelEl = findElement(sheetAx.elements, el => el.role === 'button' && elementLabel(el).includes('Cancel Sheet'), 'Cancel Sheet');
        await helper.call('perform_action', { action: 'ax_press', windowId: sheetWin.windowId, elementId: cancelEl.id, generation: sheetAx.generation });
        await fx.waitForState({ sheetCancelled: true, sheetOpen: false });
      } finally {
        await fx.close().catch(() => {});
      }
    }

    // ---------- E. 安装与授权成功率 ----------
    {
      const installHome = path.join(tmpDir, 'isolated-home');
      await mkdir(installHome, { recursive: true });
      const installStarted = performance.now();
      let installResult = null;
      let installError = null;
      let codesignOk = false;
      let launchOk = false;
      let installedHealth = null;
      try {
        installResult = await installMacosHelper({ home: installHome, env: process.env });
        try {
          await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', installResult.appPath], { windowsHide: true, timeout: 20_000 });
          codesignOk = true;
        } catch (error) {
          installError = `codesign --verify 失败：${String(error?.stderr || error?.message || error).trim().slice(0, 300)}`;
        }
        const installedClient = createMacosHelperClient(installResult.binaryPath, { requestTimeoutMs: 10_000 });
        try {
          const pong = await installedClient.call('ping');
          launchOk = pong?.pong === true;
          installedHealth = await installedClient.call('health');
        } finally {
          await installedClient.close().catch(() => {});
        }
      } catch (error) {
        installError = error?.message || String(error);
      }
      const installElapsedMs = Math.round(performance.now() - installStarted);
      const grantedCount = Number(Boolean(health.accessibilityTrusted)) + Number(Boolean(health.screenRecordingGranted));
      const installOk = Boolean(installResult) && !installError;
      metrics.installAndAuthorization = {
        isolatedInstallSuccess: installOk ? 1 : 0,
        isolatedInstallSuccessRate: installOk ? 1 : 0,
        installSource: installResult?.source ?? null,
        installChanged: installResult?.changed ?? null,
        installElapsedMs,
        installedLaunchSuccess: launchOk ? 1 : 0,
        codesignVerifySuccess: codesignOk ? 1 : 0,
        installedHealth: installedHealth ? {
          platform: installedHealth.platform,
          accessibilityTrusted: installedHealth.accessibilityTrusted,
          screenRecordingGranted: installedHealth.screenRecordingGranted,
        } : null,
        authorization: {
          accessibilityTrusted: health.accessibilityTrusted,
          screenRecordingGranted: health.screenRecordingGranted,
          grantedRate: rate(grantedCount, 2),
          ready: health.ready === true,
          cleanMachineGrantVerified: false,
          note: '当前宿主两权限预检结果；隔离 temp HOME 安装到 AAP Desktop Helper.app 并 ping 成功证明安装/首次启动链路可用，干净 Mac 首次 TCC 授权需人工。',
        },
        ...(installError ? { error: installError } : {}),
        definition: '安装成功率=隔离 temp HOME 下 bundle+签名+二进制可启动；授权成功率=当前宿主 AX/录屏两权限为真比例（干净机器首次授权流程标记未验证）',
      };
      if (!installOk || !launchOk) {
        findings.push({ id: 'install_or_launch_failure', detail: `隔离安装/启动验证未通过：${installError || 'launch failed'}` });
      }
    }

    const succeeded = actionRecords.filter(item => item.ok).length;
    const byAction = {};
    for (const item of actionRecords) {
      if (!byAction[item.label]) byAction[item.label] = { succeeded: 0, attempts: 0 };
      byAction[item.label].attempts += 1;
      if (item.ok) byAction[item.label].succeeded += 1;
    }
    const byActionResult = {};
    for (const [label, counts] of Object.entries(byAction)) {
      byActionResult[label] = { ...counts, rate: rate(counts.succeeded, counts.attempts) };
    }
    metrics.actionSuccessRate = {
      value: rate(succeeded, actionRecords.length),
      succeeded,
      attempts: actionRecords.length,
      retries: 0,
      definition: '已测 perform_action 步骤（ax_press/ax_set_value/click/type_text/wait_for_settle）中 helper 成功且独立状态/结果验证通过的比例；本次不自动重试，外部焦点干扰尝试已回滚',
      byAction: byActionResult,
      failures: actionRecords.filter(item => !item.ok).slice(0, 20),
    };
    metrics.latencyMs = {
      definition: '单次 helper 调用墙钟毫秒（performance.now），p50/p95 采用线性插值百分位（R-7）',
      observe_ax: summarizeLatency(latencies.get('observe_ax') ?? []),
      observe_screenshot: summarizeLatency(latencies.get('observe_screenshot') ?? []),
      observe_ocr: summarizeLatency(latencies.get('observe_ocr') ?? []),
      ax_press: summarizeLatency(latencies.get('ax_press') ?? []),
      ax_set_value: summarizeLatency(latencies.get('ax_set_value') ?? []),
      click: summarizeLatency(latencies.get('click') ?? []),
      type_text: summarizeLatency(latencies.get('type_text') ?? []),
      wait_for_settle: summarizeLatency(latencies.get('wait_for_settle') ?? []),
    };

    const cacheTotal = axCacheStats.hit + axCacheStats.fresh;
    metrics.axCache = {
      hit: axCacheStats.hit,
      fresh: axCacheStats.fresh,
      hitRate: rate(axCacheStats.hit, cacheTotal),
      definition: '带 windowId/generation 的 AX 动作经 (pid, windowId, generation) 快照缓存命中（动作前重校验元素身份/边界/标签）的比例；fresh 表示缓存缺失或失效后重新整树扫描',
    };
    report.knownIssues = {
      clipboardNonText: '非文本剪贴板在 type_text 后被覆盖（第 4 批修复）',
      regionWithOcr: 'region + includeOcr 不返回 OCR 元素（第 4 批修复）',
      focusAppNameMultiInstance: '同可执行多实例 focus_app(appName) 无法区分实例（名称相同）；精确切换用 focus_pid(pid) 或 focus_app(windowId)（已真机验证）',
      macosAutomationId: 'macOS AXIdentifier 尚未读取为 automationId（未纳入第 3 批六字段验收，保留为能力缺口）',
      multiDisplayDSelector: '本机单显示器，screencapture -D 多屏选择路径未验证',
    };
    if (updateBaseline) {
      await writeFile(METRICS_BASELINE_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (writeSummaryPath) {
      await writeFile(writeSummaryPath, renderMarkdownSummary(report), 'utf8');
    }
    return report;
  } finally {
    await helper?.close().catch(() => {});
    if (clipboardBackupReady && fixtureBinaryPath) {
      await restoreClipboard(fixtureBinaryPath, clipboardBackup).catch(() => {});
    }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function renderTextSummary(report) {
  const lines = [];
  lines.push(`AAP macOS Computer Use 真机指标 · ${report.generatedAt} · ${report.platform}/${report.arch} · node ${report.node}`);
  if (report.permissionBlocked) {
    lines.push(`权限阻塞：accessibilityTrusted=${report.permissions?.accessibilityTrusted} screenRecordingGranted=${report.permissions?.screenRecordingGranted}（未采集指标）`);
    return lines.join('\n');
  }
  const m = report.metrics;
  lines.push(`AX 命中率: ${m.axHitRate?.value} (${m.axHitRate?.hits}/${m.axHitRate?.planned})`);
  if (m.axSemantics) {
    lines.push(`AX 角色/语义: 归一化率=${m.axSemantics.rolesNormalizedRate} (${m.axSemantics.normalizedRoleCount} 种角色) 字段缺失=${JSON.stringify(m.axSemantics.missingSemanticFields)} 采样=${JSON.stringify(m.axSemantics.samples)}`);
  }
  if (m.axCache) lines.push(`AX 缓存命中: ${m.axCache.hitRate} (hit=${m.axCache.hit}, fresh=${m.axCache.fresh})`);
  if (m.ownerWindowIdSheet) lines.push(`sheet ownerWindowId: resolved=${m.ownerWindowIdSheet.resolved} owner=${m.ownerWindowIdSheet.ownerWindowId} strictAppScopeFollow=${m.ownerWindowIdSheet.strictAppScopeFollow} (${m.ownerWindowIdSheet.transitionReason})`);
  if (m.foregroundFocusGuard) lines.push(`输入前焦点复查: aborted=${m.foregroundFocusGuard.aborted} (${m.foregroundFocusGuard.code}) noSideEffects=${m.foregroundFocusGuard.noSideEffects}`);
  lines.push(`动作成功率: ${m.actionSuccessRate?.value} (${m.actionSuccessRate?.succeeded}/${m.actionSuccessRate?.attempts}, retries=${m.actionSuccessRate?.retries})`);
  lines.push('单步延迟 ms (p50 / p95 / n):');
  for (const key of ['observe_ax', 'observe_screenshot', 'observe_ocr', 'ax_press', 'ax_set_value', 'click', 'type_text', 'wait_for_settle']) {
    const s = m.latencyMs?.[key];
    if (s) lines.push(`- ${key}: p50=${s.p50} p95=${s.p95} n=${s.n}`);
  }
  lines.push(`零干扰前台焦点不变化率: ${m.zeroInterference?.focusUnchangedRate} (${m.zeroInterference?.focusUnchanged}/${m.zeroInterference?.trials}, disturbed=${m.zeroInterference?.disturbedAttempts ?? 0}) · 剪贴板不变=${m.zeroInterference?.clipboardUnchangedRate} · 后台动作生效=${m.zeroInterference?.targetAppliedRate} · 前景副作用=${m.zeroInterference?.foregroundSideEffects}`);
  lines.push(`OCR 回退率: ${m.ocrFallback?.ocrFallbackRate} (${m.ocrFallback?.ocrTriggered}/${m.ocrFallback?.a11ySparseTrials}) · OCR 点击成功率=${m.ocrFallback?.ocrClickSuccessRate} (${m.ocrFallback?.ocrClickSuccess}/${m.ocrFallback?.ocrClickAttempts}) · 文本匹配率=${m.ocrFallback?.ocrTextMatchRate} · region+OCR 支持率=${m.ocrFallback?.regionWithOcrSupportRate}`);
  lines.push(`剪贴板一致性: ${m.clipboardConsistency?.preservationRate} (${m.clipboardConsistency?.preserved}/${m.clipboardConsistency?.trials}) · 文本=${m.clipboardConsistency?.text?.rate} (${m.clipboardConsistency?.text?.preserved}/${m.clipboardConsistency?.text?.trials}) · 非文本=${m.clipboardConsistency?.nonText?.rate} (${m.clipboardConsistency?.nonText?.preserved}/${m.clipboardConsistency?.nonText?.trials})`);
  lines.push(`安装/授权: install=${m.installAndAuthorization?.isolatedInstallSuccessRate} launch=${m.installAndAuthorization?.installedLaunchSuccess} codesign=${m.installAndAuthorization?.codesignVerifySuccess} 授权比例=${m.installAndAuthorization?.authorization?.grantedRate} ready=${m.installAndAuthorization?.authorization?.ready}`);
  if (report.environment?.focusDisturbances) {
    lines.push(`环境焦点干扰: ${report.environment.focusDisturbances} 次（已回滚重测，relaunches=${report.environment.relaunches}）`);
  }
  if (report.findings?.length) {
    lines.push('Findings:');
    for (const f of report.findings) lines.push(`- ${f.id}: ${f.detail}`);
  }
  if (report.unverified?.length) {
    lines.push('Unverified:');
    for (const u of report.unverified) lines.push(`- ${u.id}: ${u.reason}`);
  }
  return lines.join('\n');
}

export function renderMarkdownSummary(report) {
  const m = report.metrics;
  const lines = [];
  lines.push('# AAP macOS Computer Use 真机指标基线');
  lines.push('');
  lines.push(`生成时间：${report.generatedAt} · 平台：${report.platform}/${report.arch} · Node ${report.node}`);
  lines.push('');
  if (report.permissionBlocked) {
    lines.push(`权限阻塞：accessibilityTrusted=${report.permissions?.accessibilityTrusted}，screenRecordingGranted=${report.permissions?.screenRecordingGranted}。未采集指标。`);
    return lines.join('\n') + '\n';
  }
  lines.push('| 指标 | 本次真机值 | 口径 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| AX 命中率 | ${m.axHitRate?.value} (${m.axHitRate?.hits}/${m.axHitRate?.planned}) | ${m.axHitRate?.definition} |`);
  if (m.axSemantics) {
    lines.push(`| AX 角色归一化 / 语义字段 | ${m.axSemantics.rolesNormalizedRate} (${m.axSemantics.normalizedRoleCount} 种角色) / 缺失 ${m.axSemantics.missingSemanticFields.length} | ${m.axSemantics.definition} |`);
    lines.push(`| AX 语义采样 | checkbox=${m.axSemantics.samples.checkboxToggleState}, slider=${JSON.stringify(m.axSemantics.samples.sliderRangeValue)}, row=${JSON.stringify({ isSelected: m.axSemantics.samples.rowIsSelected, expandCollapseState: m.axSemantics.samples.rowExpandCollapseState })} | 真机夹具实测值 |`);
  }
  if (m.axCache) lines.push(`| AX 缓存命中率 | ${m.axCache.hitRate} (hit=${m.axCache.hit}, fresh=${m.axCache.fresh}) | ${m.axCache.definition} |`);
  if (m.ownerWindowIdSheet) lines.push(`| sheet ownerWindowId / strictAppScope 跟随 | ${m.ownerWindowIdSheet.resolved} / ${m.ownerWindowIdSheet.strictAppScopeFollow} (${m.ownerWindowIdSheet.transitionReason}) | ${m.ownerWindowIdSheet.definition} |`);
  if (m.foregroundFocusGuard) lines.push(`| 输入前焦点复查中止 / 零副作用 | ${m.foregroundFocusGuard.aborted} (${m.foregroundFocusGuard.code}) / ${m.foregroundFocusGuard.noSideEffects} | ${m.foregroundFocusGuard.definition} |`);
  lines.push(`| 动作成功率 | ${m.actionSuccessRate?.value} (${m.actionSuccessRate?.succeeded}/${m.actionSuccessRate?.attempts}) | ${m.actionSuccessRate?.definition} |`);
  for (const key of ['observe_ax', 'observe_screenshot', 'observe_ocr', 'ax_press', 'ax_set_value', 'click', 'type_text', 'wait_for_settle']) {
    const s = m.latencyMs?.[key];
    if (s) lines.push(`| 延迟 ${key} p50/p95 (ms) | ${s.p50} / ${s.p95} (n=${s.n}) | 单次 helper 调用墙钟毫秒 |`);
  }
  lines.push(`| 零干扰前台焦点不变化率 | ${m.zeroInterference?.focusUnchangedRate} (${m.zeroInterference?.focusUnchanged}/${m.zeroInterference?.trials}, disturbed=${m.zeroInterference?.disturbedAttempts ?? 0}) | ${m.zeroInterference?.definition} |`);
  lines.push(`| 零干扰剪贴板不变 / 后台动作生效 | ${m.zeroInterference?.clipboardUnchangedRate} / ${m.zeroInterference?.targetAppliedRate} | 同批后台 AX 动作 |`);
  lines.push(`| OCR 回退率 | ${m.ocrFallback?.ocrFallbackRate} (${m.ocrFallback?.ocrTriggered}/${m.ocrFallback?.a11ySparseTrials}) | ${m.ocrFallback?.definition} |`);
  lines.push(`| OCR 点击成功率 / 文本匹配率 | ${m.ocrFallback?.ocrClickSuccessRate} (${m.ocrFallback?.ocrClickSuccess}/${m.ocrFallback?.ocrClickAttempts}) / ${m.ocrFallback?.ocrTextMatchRate} | OCR t# 中心点击经夹具读回验证 |`);
  lines.push(`| region + OCR 支持率 | ${m.ocrFallback?.regionWithOcrSupportRate} | region 裁剪 + includeOcr 是否返回 OCR 元素 |`);
  lines.push(`| 剪贴板一致性（总/文本/非文本） | ${m.clipboardConsistency?.preservationRate} / ${m.clipboardConsistency?.text?.rate} / ${m.clipboardConsistency?.nonText?.rate} | ${m.clipboardConsistency?.definition} |`);
  lines.push(`| 安装/启动/签名/授权 | ${m.installAndAuthorization?.isolatedInstallSuccessRate} / ${m.installAndAuthorization?.installedLaunchSuccess} / ${m.installAndAuthorization?.codesignVerifySuccess} / ${m.installAndAuthorization?.authorization?.grantedRate} | ${m.installAndAuthorization?.definition} |`);
  if (report.environment?.focusDisturbances) {
    lines.push('');
    lines.push(`环境焦点干扰：${report.environment.focusDisturbances} 次（已回滚重测，relaunches=${report.environment.relaunches}）。`);
  }
  if (report.findings?.length) {
    lines.push('');
    lines.push('## 真机发现（本批不修）');
    for (const f of report.findings) lines.push(`- \`${f.id}\`：${f.detail}`);
  }
  if (report.unverified?.length) {
    lines.push('');
    lines.push('## 未验证 / 受限项');
    for (const u of report.unverified) lines.push(`- \`${u.id}\`：${u.reason}`);
  }
  return lines.join('\n') + '\n';
}

export async function checkMetricsBaseline(report) {
  const baseline = JSON.parse(await readFile(METRICS_BASELINE_PATH, 'utf8'));
  const checks = [
    ['axHitRate', baseline.metrics?.axHitRate?.value, report.metrics?.axHitRate?.value],
    ['actionSuccessRate', baseline.metrics?.actionSuccessRate?.value, report.metrics?.actionSuccessRate?.value],
    ['zeroInterference.focusUnchangedRate', baseline.metrics?.zeroInterference?.focusUnchangedRate, report.metrics?.zeroInterference?.focusUnchangedRate],
    ['zeroInterference.clipboardUnchangedRate', baseline.metrics?.zeroInterference?.clipboardUnchangedRate, report.metrics?.zeroInterference?.clipboardUnchangedRate],
    ['ocrFallback.ocrFallbackRate', baseline.metrics?.ocrFallback?.ocrFallbackRate, report.metrics?.ocrFallback?.ocrFallbackRate],
    ['ocrFallback.ocrClickSuccessRate', baseline.metrics?.ocrFallback?.ocrClickSuccessRate, report.metrics?.ocrFallback?.ocrClickSuccessRate],
    ['clipboardConsistency.text.rate', baseline.metrics?.clipboardConsistency?.text?.rate, report.metrics?.clipboardConsistency?.text?.rate],
    ['installAndAuthorization.isolatedInstallSuccessRate', baseline.metrics?.installAndAuthorization?.isolatedInstallSuccessRate, report.metrics?.installAndAuthorization?.isolatedInstallSuccessRate],
  ];
  const regressions = [];
  for (const [name, prev, cur] of checks) {
    if (typeof prev !== 'number') continue;
    if (typeof cur !== 'number') { regressions.push(`${name}: 当前值缺失 (baseline=${prev})`); continue; }
    if (cur < prev) regressions.push(`${name}: ${cur} < ${prev}`);
  }
  return { regressions, baselineGeneratedAt: baseline.generatedAt };
}

export function metricsExitCode(report) {
  if (report.permissionBlocked) return 2;
  return 0;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf('--json');
  const jsonPath = jsonIdx >= 0 ? args[jsonIdx + 1] : null;
  const summaryIdx = args.indexOf('--write-summary');
  const summaryPath = summaryIdx >= 0 ? args[summaryIdx + 1] : null;
  const updateBaseline = args.includes('--update-baseline');
  const checkBaseline = args.includes('--check-baseline');
  let report;
  try {
    report = await runMetrics({ updateBaseline, writeSummaryPath: summaryPath });
  } catch (error) {
    console.error(`指标采集失败：${error?.stack || error}`);
    process.exit(1);
  }
  console.log(renderTextSummary(report));
  if (jsonPath) {
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`JSON: ${jsonPath}`);
  }
  if (updateBaseline && !report.permissionBlocked) console.log(`Updated baseline: ${METRICS_BASELINE_PATH}`);
  if (summaryPath && !report.permissionBlocked) console.log(`Summary: ${summaryPath}`);
  if (checkBaseline && !report.permissionBlocked) {
    const { regressions, baselineGeneratedAt } = await checkMetricsBaseline(report);
    if (regressions.length) {
      console.error(`指标基线回归（baseline ${baselineGeneratedAt}）：`);
      for (const item of regressions) console.error(`- ${item}`);
      process.exitCode = 1;
    } else {
      console.log(`指标基线检查通过（baseline ${baselineGeneratedAt}）`);
    }
  }
  if (!process.exitCode) process.exitCode = metricsExitCode(report);
}
