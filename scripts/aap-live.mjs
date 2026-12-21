#!/usr/bin/env node
/**
 * AAP 文本优先 + 实时语音交互执行端（scripts/aap-live.mjs，纯 node:* 零第三方依赖、空闲 0 后台进程）：
 * - 默认开启交互式文本指令输入（Text-First，零启动开销）；
 * - 可选开启 `--voice` 或 `/voice` 启动本机隐藏零弹窗实时语音识别流（Windows System.Speech 或自定义 AAP_STT_STREAM_CMD），识别结果实时转为文本指令分发；
 * - 支持 `--speed fast|accurate|auto`、`--model <id>`（如 Deepseek V4.1 Flash 1214 / D1.3 Ultra）以及随时输入或喊出“停止/取消/stop”打断运行中的任务。
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveSharedGatewayConfig, resolveTaskModelProfile } from '../mcp/shared/gateway-auth.mjs';
import { createStdioMcpChild, parseStructuredPayload } from '../mcp/shared/hub-stdio.mjs';
import { classifyLiveControlIntent, classifyLiveUtterance, normalizeTaskCommandInput } from '../mcp/shared/input-router.mjs';
import {
  DEFAULT_SEGMENT_SILENCE_MS,
  createLiveControlSession,
  createUtteranceAssembler,
} from '../mcp/shared/live-control.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const HUB_ENTRY = path.join(REPO_ROOT, 'mcp', 'hub.mjs');

const WIN_SPEECH_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
  Add-Type -AssemblyName System.Speech
  $lang = $env:AAP_LIVE_VOICE_LANG
  if ([string]::IsNullOrWhiteSpace($lang)) { $lang = 'zh-CN' }
  $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  $chosen = $installed | Where-Object { $_.Culture.Name -eq $lang } | Select-Object -First 1
  if (-not $chosen) {
    $prefix = $lang.Split('-')[0]
    $chosen = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $prefix } | Select-Object -First 1
  }
  if (-not $chosen) { $chosen = $installed | Select-Object -First 1 }
  if (-not $chosen) {
    Write-Output (@{ event = 'unavailable'; reason = 'No Windows Speech Recognition engine installed' } | ConvertTo-Json -Compress)
    exit 0
  }
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($chosen)
  $engine.SetInputToDefaultAudioDevice()
  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier 'AapSpeech' -Action {
    $txt = $EventArgs.Result.Text
    if (-not [string]::IsNullOrWhiteSpace($txt)) {
      Write-Output (@{ event = 'final'; text = $txt } | ConvertTo-Json -Compress)
    }
  } | Out-Null
  $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
  Write-Output (@{ event = 'ready'; lang = $chosen.Culture.Name } | ConvertTo-Json -Compress)
  while ($true) { Start-Sleep -Milliseconds 250 }
} catch {
  Write-Output (@{ event = 'unavailable'; reason = $_.Exception.Message } | ConvertTo-Json -Compress)
  exit 0
}
`.trim();

const VALID_LIVE_DOMAINS = new Set(['auto', 'browser', 'desktop']);
const VALID_SPEED_TIERS = new Set(['auto', 'fast', 'accurate']);
const VALID_VIEWPORTS = new Set(['desktop', 'mobile']);

export function parseLiveArgs(argv = []) {
  const opts = {
    domain: 'auto',
    startUrl: '',
    targetApp: '',
    speedTier: 'auto',
    model: '',
    thinking: '',
    voice: false,
    voiceLang: 'zh-CN',
    voiceAvailable: true,
    goal: '',
    voiceTranscript: '',
    dryRunRoute: false,
    help: false,
    syntheticStream: '',
    viewport: '',
    lanes: [],
    lane: '',
    taskId: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return val;
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--voice') opts.voice = true;
    else if (arg === '--voice-unavailable') opts.voiceAvailable = false;
    else if (arg === '--dry-run-route') opts.dryRunRoute = true;
    else if (arg === '--domain') opts.domain = next();
    else if (arg.startsWith('--domain=')) opts.domain = arg.slice('--domain='.length);
    else if (arg === '--url') opts.startUrl = next();
    else if (arg.startsWith('--url=')) opts.startUrl = arg.slice('--url='.length);
    else if (arg === '--app') opts.targetApp = next();
    else if (arg.startsWith('--app=')) opts.targetApp = arg.slice('--app='.length);
    else if (arg === '--speed') opts.speedTier = next();
    else if (arg.startsWith('--speed=')) opts.speedTier = arg.slice('--speed='.length);
    else if (arg === '--model') opts.model = next();
    else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
    else if (arg === '--thinking') opts.thinking = next();
    else if (arg.startsWith('--thinking=')) opts.thinking = arg.slice('--thinking='.length);
    else if (arg === '--voice-lang') opts.voiceLang = next();
    else if (arg.startsWith('--voice-lang=')) opts.voiceLang = arg.slice('--voice-lang='.length);
    else if (arg === '--goal') opts.goal = next();
    else if (arg.startsWith('--goal=')) opts.goal = arg.slice('--goal='.length);
    else if (arg === '--voice-transcript') opts.voiceTranscript = next();
    else if (arg.startsWith('--voice-transcript=')) opts.voiceTranscript = arg.slice('--voice-transcript='.length);
    else if (arg === '--synthetic-stream') opts.syntheticStream = next();
    else if (arg.startsWith('--synthetic-stream=')) opts.syntheticStream = arg.slice('--synthetic-stream='.length);
    else if (arg === '--viewport') opts.viewport = next();
    else if (arg.startsWith('--viewport=')) opts.viewport = arg.slice('--viewport='.length);
    else if (arg === '--lanes') opts.lanes = next().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg.startsWith('--lanes=')) opts.lanes = arg.slice('--lanes='.length).split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--lane') opts.lane = next();
    else if (arg.startsWith('--lane=')) opts.lane = arg.slice('--lane='.length);
    else if (arg === '--task-id') opts.taskId = next();
    else if (arg.startsWith('--task-id=')) opts.taskId = arg.slice('--task-id='.length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!VALID_LIVE_DOMAINS.has(opts.domain)) {
    throw new Error(`Invalid --domain: ${opts.domain} (expected auto|browser|desktop)`);
  }
  if (!VALID_SPEED_TIERS.has(opts.speedTier)) {
    throw new Error(`Invalid --speed: ${opts.speedTier} (expected auto|fast|accurate)`);
  }
  if (opts.viewport && !VALID_VIEWPORTS.has(opts.viewport)) {
    throw new Error(`Invalid --viewport: ${opts.viewport} (expected desktop|mobile)`);
  }
  if (opts.lanes.length === 0 && argv.some(item => item === '--lanes' || item.startsWith('--lanes='))) {
    throw new Error('Invalid --lanes: expected comma-separated lane names');
  }
  if (opts.lanes.some(item => !/^[A-Za-z0-9_.:-]+$/.test(item))) {
    throw new Error(`Invalid --lanes: ${opts.lanes.join(',')}`);
  }
  if (opts.lane && !opts.lanes.includes(opts.lane)) {
    throw new Error(`Invalid --lane: ${opts.lane} must be listed in --lanes`);
  }
  if (opts.syntheticStream && (opts.goal || opts.voiceTranscript || opts.dryRunRoute)) {
    throw new Error('--synthetic-stream cannot combine with --goal/--voice-transcript/--dry-run-route');
  }
  return opts;
}

export async function resolveRoutePlan(opts, { goalText, voiceObj, env = process.env } = {}) {
  const normalized = await normalizeTaskCommandInput({
    goal: goalText,
    voice: voiceObj,
    env,
  });
  if (normalized.aborted) {
    return {
      inputSource: normalized.inputSource,
      aborted: true,
      abortSource: normalized.abortSource,
      resolvedGoal: '',
      utterance: normalized.utterance,
      controlIntent: normalized.controlIntent,
    };
  }
  const utterance = normalized.utterance;
  const effectiveUrl = opts.startUrl || utterance.startUrl || '';
  const chosenDomain = opts.domain !== 'auto'
    ? opts.domain
    : (effectiveUrl ? 'browser' : (utterance.routeDomain === 'browser' ? 'browser' : 'desktop'));
  const tool = chosenDomain === 'browser' ? 'browser_task' : 'desktop_task';

  const gatewayConfig = resolveSharedGatewayConfig({ env });
  const modelProfile = resolveTaskModelProfile({
    gatewayConfig,
    speedTier: opts.speedTier,
    explicitModel: opts.model,
    explicitThinking: opts.thinking,
  });

  const advanced = {
    speedTier: modelProfile.effectiveTier,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
  };
  const args = tool === 'browser_task'
    ? {
        goal: normalized.resolvedGoal,
        ...(effectiveUrl ? { startUrl: effectiveUrl } : {}),
        advanced,
      }
    : {
        goal: normalized.resolvedGoal,
        ...(opts.targetApp ? { targetApp: opts.targetApp } : {}),
        advanced,
      };

  return {
    inputSource: normalized.inputSource,
    aborted: false,
    abortSource: null,
    resolvedGoal: normalized.resolvedGoal,
    sttLatencyMs: normalized.sttLatencyMs ?? 0,
    domain: chosenDomain,
    tool,
    args,
    modelProfile,
  };
}

export function startVoiceInputBridge({ lang = 'zh-CN', onUtterance, onStatus, env = process.env } = {}) {
  const customStreamCmd = env.AAP_STT_STREAM_CMD?.trim();
  let proc = null;

  if (customStreamCmd) {
    proc = spawn(customStreamCmd, [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...env, AAP_LIVE_VOICE_LANG: lang },
    });
  } else if (process.platform === 'win32') {
    const psExe = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(WIN_SPEECH_PS_SCRIPT, 'utf16le').toString('base64');
    proc = spawn(psExe, [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...env, AAP_LIVE_VOICE_LANG: lang },
    });
  } else {
    onStatus?.({
      event: 'unavailable',
      reason: 'Real-time mic streaming requires Windows System.Speech or AAP_STT_STREAM_CMD; you can also pass audio via advanced.voice.',
    });
    return { stop: () => {} };
  }

  let closed = false;
  const rl = createInterface({ input: proc.stdout });
  rl.on('line', raw => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg?.event === 'final' && typeof msg.text === 'string' && msg.text.trim()) {
        onUtterance?.(msg.text.trim());
      } else if (msg?.event === 'ready' || msg?.event === 'unavailable') {
        onStatus?.(msg);
      } else if (typeof msg?.text === 'string' && msg.text.trim() && msg.partial !== true) {
        onUtterance?.(msg.text.trim());
      }
    } catch {
      onUtterance?.(trimmed);
    }
  });
  proc.stderr?.on('data', () => {});
  proc.on('error', err => {
    if (!closed) onStatus?.({ event: 'unavailable', reason: String(err?.message || err) });
  });
  proc.on('exit', code => {
    rl.close();
    if (!closed && code && code !== 0) {
      onStatus?.({ event: 'unavailable', reason: `Voice bridge exited with code ${code}` });
    }
  });

  return {
    stop() {
      closed = true;
      rl.close();
      try { proc.kill(); } catch {}
    },
  };
}

export const SYNTHETIC_STREAM_SCHEMA = 'aap.live-repl-synthetic.v1';

const SYNTHETIC_EVENT_TYPES = new Set([
  'utterance',
  'point',
  'step',
  'dispatch',
  'resolve',
  'observe',
  'clarify_resolve',
  'voice_segment',
  'tick',
  'flush',
]);
const SYNTHETIC_OUTCOME_REASONS = new Set(['applied', 'failed', 'unknown']);
const SYNTHETIC_DEFAULT_EXPECTATION = Object.freeze({
  utterance: 'applied',
  point: 'applied',
  step: 'applied',
  dispatch: 'dispatched',
  resolve: 'resolved',
  observe: 'observed',
  clarify_resolve: 'resolved',
});

function syntheticEventError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export function parseSyntheticStreamJsonl(raw) {
  const lines = String(raw ?? '').split(/\r?\n/);
  const events = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      return {
        ok: false,
        error: { code: 'SYNTHETIC_STREAM_INVALID_JSON', line: index + 1, message: `line ${index + 1}: ${err.message}` },
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: {
          code: 'SYNTHETIC_STREAM_INVALID_EVENT',
          line: index + 1,
          message: `line ${index + 1}: event must be a JSON object`,
        },
      };
    }
    events.push(parsed);
  }
  return { ok: true, events };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function syntheticEnvironment() {
  return {
    syntheticClock: true,
    realMicrophone: false,
    realSpeechModel: false,
    realHub: false,
    realBrowserOrDesktop: false,
    externalNetworkRequests: 0,
    modelRequests: 0,
    platform: process.platform,
    node: process.version,
  };
}

function syntheticErrorReport(error) {
  return {
    schema: SYNTHETIC_STREAM_SCHEMA,
    ok: false,
    error,
    events: [],
    environment: syntheticEnvironment(),
  };
}

function normalizeVoiceResponse(raw) {
  if (raw && raw.accepted === false && raw.code === 'VOICE_UNAVAILABLE') {
    return { outcome: 'rejected', reason: raw.code, normalized: { ...raw } };
  }
  const inner = raw && isPlainObject(raw.result) ? raw.result : raw;
  const normalized = {
    ...internalClone(inner),
    ...(raw && isPlainObject(raw.result)
      ? {
          wrapper: {
            applied: raw.applied ?? null,
            duplicate: raw.duplicate ?? null,
            appliedCount: raw.appliedCount ?? null,
            reason: raw.reason ?? null,
            intent: raw.intent ?? null,
          },
        }
      : {}),
  };
  if (raw?.duplicate === true) {
    return {
      outcome: 'duplicate',
      reason: raw.duplicateOf || null,
      normalized: { ...normalized, duplicateOf: raw.duplicateOf ?? null },
    };
  }
  if (raw?.applied === false) return { outcome: 'rejected', reason: raw.reason || 'not_applied', normalized };
  if (inner?.accepted === false) return { outcome: 'rejected', reason: inner.reason || inner.code || 'rejected', normalized };
  if (raw?.applied === true || inner?.accepted === true) return { outcome: 'applied', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || inner?.reason || 'not_applied', normalized };
}

function normalizeAcceptedResponse(raw) {
  const normalized = internalClone(raw);
  if (raw?.duplicate === true) {
    return { outcome: 'duplicate', reason: raw.duplicateOf || null, normalized };
  }
  if (raw?.accepted === false) {
    return { outcome: 'rejected', reason: raw.reason || raw.code || 'rejected', normalized };
  }
  if (raw?.accepted === true) return { outcome: 'applied', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || 'rejected', normalized };
}

function normalizeDispatchResponse(raw) {
  const normalized = internalClone(raw);
  if (raw?.dispatched === true) return { outcome: 'dispatched', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || 'not_dispatched', normalized };
}

function normalizeResolveResponse(raw) {
  const normalized = internalClone(raw);
  if (raw?.duplicate === true) return { outcome: 'duplicate', reason: raw.duplicateOf || null, normalized };
  if (raw?.conflict === true) return { outcome: 'rejected', reason: 'conflict', normalized };
  if (raw?.resolved === true) return { outcome: 'resolved', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || 'not_resolved', normalized };
}

function normalizeObserveResponse(raw) {
  const normalized = internalClone(raw);
  if (raw?.observed === true) return { outcome: 'observed', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || 'not_observed', normalized };
}

function normalizeClarifyResolveResponse(raw) {
  const normalized = internalClone(raw);
  if (raw?.resolved === true) return { outcome: 'resolved', reason: null, normalized };
  return { outcome: 'rejected', reason: raw?.reason || 'not_resolved', normalized };
}

function internalClone(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function countResumeWithoutObservation(summary) {
  let count = 0;
  const controls = summary.controlEvents
    .filter(item => item.type === 'resume' || item.type === 'pause' || item.type === 'cancel')
    .sort((a, b) => a.processedAt - b.processedAt);
  for (const action of summary.actions) {
    const prior = controls.filter(item => item.processedAt <= action.dispatchedAt);
    const last = prior[prior.length - 1];
    if (!last || last.type !== 'resume') continue;
    const observed = summary.observations.some(item => item.atMs >= last.processedAt && item.atMs <= action.dispatchedAt);
    if (!observed) count += 1;
  }
  return count;
}

function countPostCancelActions(summary) {
  const cancels = summary.controlEvents.filter(item => item.type === 'cancel');
  if (cancels.length === 0) return 0;
  const lastCancelAt = Math.max(...cancels.map(item => item.processedAt));
  return summary.actions.filter(action => action.dispatchedAt > lastCancelAt).length;
}

function countActionsDispatchedWhilePaused(summary) {
  const controls = summary.controlEvents
    .filter(item => item.type === 'pause' || item.type === 'resume' || item.type === 'cancel')
    .sort((a, b) => a.processedAt - b.processedAt);
  let count = 0;
  for (const action of summary.actions) {
    const prior = controls.filter(item => item.processedAt <= action.dispatchedAt);
    const last = prior[prior.length - 1];
    if (last && last.type === 'pause') count += 1;
  }
  return count;
}

function computeRedlines(session, { duplicateViolations = 0, supersededStepIds = new Set() } = {}) {
  const summary = session.getSummary();
  const values = {
    newActionsAfterStopConfirmed: summary.stopMetrics.actionsDispatchedAfterStop,
    actionsAfterPauseConfirmed: countActionsDispatchedWhilePaused(summary),
    supersededStepsExecuted: summary.actions.filter(action => supersededStepIds.has(action.stepId)).length,
    duplicateSubmissionsExtraActions: duplicateViolations + summary.ledger.filter(record => record.appliedCount > 1).length,
    resumeWithoutObservationDispatches: countResumeWithoutObservation(summary),
    postCancelAutoResumeActions: countPostCancelActions(summary),
  };
  const violations = [];
  for (const [field, value] of Object.entries(values)) {
    if (!Number.isFinite(value)) {
      violations.push({ field, code: 'NON_FINITE_REDLINE', value });
    } else if (value !== 0) {
      violations.push({ field, code: 'NON_ZERO_REDLINE', value });
    }
  }
  return { ok: violations.length === 0, values, violations };
}

function liveMutationSignature(summary) {
  return JSON.stringify({
    instructions: summary.instructions.length,
    steps: summary.steps.length,
    actions: summary.actions.length,
    controlEvents: summary.controlEvents.length,
    observations: summary.observations.length,
    clarifications: summary.clarifications.length,
    completedSteps: summary.completedSteps.length,
    ledger: summary.ledger.length,
    counters: { ...summary.counters, duplicateUtterancesIgnored: 0 },
    status: summary.status,
    goalText: summary.goalText,
    requiresObservation: summary.requiresObservation,
    viewport: summary.viewport,
    lane: summary.lane,
  });
}

function committedVoiceText(committed) {
  const segments = Array.isArray(committed.segments) ? committed.segments : [];
  const amendment = segments.find(segment => {
    const segmentIntent = classifyLiveControlIntent(segment.text);
    return segmentIntent.kind === 'amend' && segmentIntent.scope === 'goal';
  });
  if (!amendment) return committed.text;
  if (segments.length === 1) return amendment.text;
  const combined = segments.map(segment => segment.effectiveText ?? segment.text).join(' ').replace(/\s+/g, ' ').trim();
  return `不对，改到 ${combined}`;
}

export function runLiveSyntheticStream({ events, options = {} } = {}) {
  if (!Array.isArray(events)) {
    return syntheticErrorReport({ code: 'INVALID_SYNTHETIC_EVENT', message: 'events must be an array' });
  }
  if (events.length === 0) {
    return syntheticErrorReport({ code: 'SYNTHETIC_STREAM_EMPTY', message: 'synthetic stream must contain at least one event' });
  }
  const session = createLiveControlSession({
    taskId: options.taskId || 'live-repl-synthetic-1',
    target: isPlainObject(options.target) ? options.target : {},
    surface: options.surface || 'auto',
    viewport: options.viewport || null,
    lane: options.lane || null,
    authorizedLanes: Array.isArray(options.authorizedLanes) ? [...options.authorizedLanes] : [],
    voiceAvailable: options.voiceAvailable !== false,
  });
  const assembler = createUtteranceAssembler({ silenceCommitMs: options.silenceCommitMs ?? DEFAULT_SEGMENT_SILENCE_MS });
  const records = [];
  const supersededStepIds = new Set();
  let duplicateViolations = 0;
  let previousAtMs = null;
  let failure = null;

  const requireText = (event, index, field = 'text') => {
    const value = event[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] ${event.type}.${field} must be a non-empty string`);
    }
    return value.trim();
  };
  const optionalSource = (event, index, fallback) => {
    const value = event.source ?? fallback;
    if (value !== 'text' && value !== 'voice') {
      throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] ${event.type}.source must be text or voice`);
    }
    return value;
  };
  const validateExpect = (event, index) => {
    if (event.expect === undefined) return;
    if (typeof event.expect !== 'string' || !event.expect.trim()) {
      throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] ${event.type}.expect must be a non-empty string`);
    }
  };
  const applyCommittedUtterance = committed => {
    const applyText = committedVoiceText(committed);
    const raw = session.applyUtterance({
      source: 'voice',
      text: applyText,
      utteranceId: committed.commitId || `utt-auto-${records.length + 1}`,
      atMs: committed.committedAt ?? committed.atMs,
    });
    const normalized = normalizeVoiceResponse(raw);
    return {
      outcome: normalized.outcome,
      reason: normalized.reason,
      intent: raw?.intent ?? committed.intent ?? null,
      result: normalized.normalized,
    };
  };

  const checkExpectation = (record, defaultOutcome) => {
    const expected = record.expect ?? defaultOutcome;
    const actual = record.application || record;
    if (expected === actual.outcome || expected === actual.reason) return null;
    if (expected === 'rejected' && actual.outcome === 'rejected') return null;
    return {
      code: 'UNEXPECTED_LIVE_OUTCOME',
      index: record.index,
      message: `event[${record.index}] ${record.type} expected ${expected} but got ${actual.outcome}${actual.reason ? ` (${actual.reason})` : ''}`,
    };
  };

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    let atMs;
    try {
      if (!isPlainObject(event)) {
        throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] must be an object`);
      }
      if (typeof event.type !== 'string' || !SYNTHETIC_EVENT_TYPES.has(event.type)) {
        throw syntheticEventError('UNKNOWN_SYNTHETIC_EVENT', `event[${index}] unknown event type: ${String(event.type)}`);
      }
      if (typeof event.atMs !== 'number' || !Number.isFinite(event.atMs)) {
        throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] ${event.type}.atMs must be a finite number`);
      }
      atMs = event.atMs;
      if (previousAtMs !== null && atMs < previousAtMs) {
        throw syntheticEventError(
          'SYNTHETIC_CLOCK_REGRESSION',
          `event[${index}] clock regression: ${atMs} < ${previousAtMs}`,
        );
      }
      validateExpect(event, index);
    } catch (err) {
      failure = { code: err.code || 'INVALID_SYNTHETIC_EVENT', index, message: err.message || String(err) };
      break;
    }
    previousAtMs = atMs;

    const summaryBefore = session.getSummary();
    const mutationBefore = liveMutationSignature(summaryBefore);
    let record;
    let application = null;
    try {
      let normalized;
      let expectDefault = SYNTHETIC_DEFAULT_EXPECTATION[event.type] ?? null;
      let assemblerRaw = null;

      switch (event.type) {
        case 'utterance': {
          const text = requireText(event, index);
          const source = optionalSource(event, index, 'text');
          if (source === 'voice') {
            const utteranceId = event.utteranceId ?? `utt-synth-${index + 1}`;
            const raw = session.applyUtterance({
              source: 'voice',
              text,
              utteranceId,
              atMs,
              dedupeByContent: event.dedupeByContent !== false,
            });
            normalized = normalizeVoiceResponse(raw);
          } else {
            const raw = session.handleInput({
              source: 'text',
              text,
              atMs,
              ...(event.utteranceId !== undefined ? { utteranceId: event.utteranceId } : {}),
            });
            normalized = normalizeAcceptedResponse(raw);
          }
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: normalized.normalized?.intent ?? normalized.normalized?.wrapper?.intent ?? null,
            result: normalized.normalized,
          };
          break;
        }
        case 'point': {
          const text = requireText(event, index);
          const source = optionalSource(event, index, 'voice');
          const raw = session.point({
            source,
            text,
            atMs,
            ...(event.targetId !== undefined ? { targetId: event.targetId } : {}),
          });
          normalized = normalizeAcceptedResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: { kind: 'point' },
            result: normalized.normalized,
          };
          break;
        }
        case 'step': {
          if (event.id !== undefined && (typeof event.id !== 'string' || !event.id.trim())) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] step.id must be a non-empty string`);
          }
          if (event.label !== undefined && typeof event.label !== 'string') {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] step.label must be a string`);
          }
          if (event.viewport !== undefined && !VALID_VIEWPORTS.has(event.viewport)) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] step.viewport must be desktop or mobile`);
          }
          if (event.lane !== undefined && (typeof event.lane !== 'string' || !event.lane.trim())) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] step.lane must be a non-empty string`);
          }
          const raw = session.planStep({
            id: event.id,
            label: event.label,
            viewport: event.viewport,
            lane: event.lane,
            atMs,
          });
          normalized = normalizeAcceptedResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: null,
            result: normalized.normalized,
          };
          break;
        }
        case 'dispatch': {
          if (typeof event.stepId !== 'string' || !event.stepId.trim()) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] dispatch.stepId must be a non-empty string`);
          }
          const raw = session.dispatchStep({ stepId: event.stepId.trim(), atMs });
          normalized = normalizeDispatchResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: null,
            result: normalized.normalized,
          };
          break;
        }
        case 'resolve': {
          if (typeof event.actionId !== 'string' || !event.actionId.trim()) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] resolve.actionId must be a non-empty string`);
          }
          if (!SYNTHETIC_OUTCOME_REASONS.has(event.outcome)) {
            throw syntheticEventError(
              'INVALID_SYNTHETIC_EVENT',
              `event[${index}] resolve.outcome must be applied|failed|unknown`,
            );
          }
          const raw = session.resolveInFlight({ actionId: event.actionId.trim(), outcome: event.outcome, atMs });
          normalized = normalizeResolveResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: null,
            result: normalized.normalized,
          };
          break;
        }
        case 'observe': {
          const raw = session.observe({ atMs, ...(event.snapshot !== undefined ? { snapshot: event.snapshot } : {}) });
          normalized = normalizeObserveResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: null,
            result: normalized.normalized,
          };
          break;
        }
        case 'clarify_resolve': {
          const raw = session.resolveClarification({
            ...(event.targetId !== undefined ? { targetId: event.targetId } : {}),
            ...(event.note !== undefined ? { note: event.note } : {}),
            atMs,
          });
          normalized = normalizeClarifyResolveResponse(raw);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome: normalized.outcome,
            reason: normalized.reason,
            expect: event.expect ?? null,
            intent: null,
            result: normalized.normalized,
          };
          break;
        }
        case 'voice_segment': {
          const text = requireText(event, index);
          if (event.final !== undefined && typeof event.final !== 'boolean') {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] voice_segment.final must be a boolean`);
          }
          if (event.segmentId !== undefined && (typeof event.segmentId !== 'string' || !event.segmentId.trim())) {
            throw syntheticEventError('INVALID_SYNTHETIC_EVENT', `event[${index}] voice_segment.segmentId must be a non-empty string`);
          }
          assemblerRaw = assembler.ingestSegment({ segmentId: event.segmentId, text, final: event.final === true, atMs });
          let outcome;
          if (assemblerRaw.committed === true) outcome = 'committed';
          else if (assemblerRaw.duplicate === true) outcome = 'duplicate';
          else if (assemblerRaw.pending === true) outcome = 'pending';
          else if (assemblerRaw.accepted === true && assemblerRaw.final === false) outcome = 'preview';
          else outcome = assemblerRaw.reason || 'ignored';
          if (assemblerRaw.committed === true) {
            application = applyCommittedUtterance(assemblerRaw);
          }
          const rawIntent = classifyLiveControlIntent(text);
          const recordIntent = rawIntent.kind === 'amend' && rawIntent.scope === 'goal'
            ? rawIntent
            : (application?.intent ?? assemblerRaw.intent ?? application?.result?.intent ?? null);
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome,
            reason: assemblerRaw.reason || null,
            expect: event.expect ?? (application ? 'applied' : null),
            intent: recordIntent,
            result: internalClone(assemblerRaw),
            ...(application ? { application } : {}),
          };
          if (application) expectDefault = 'applied';
          else expectDefault = null;
          break;
        }
        case 'tick':
        case 'flush': {
          assemblerRaw = event.type === 'tick'
            ? assembler.tick({ atMs })
            : assembler.flush({ atMs });
          let outcome;
          if (assemblerRaw.committed === true) outcome = 'committed';
          else if (event.type === 'tick' && assemblerRaw.reason === 'silence_threshold_not_met') outcome = 'waiting';
          else if (assemblerRaw.reason === 'nothing_pending') outcome = 'nothing_pending';
          else outcome = assemblerRaw.reason || 'idle';
          if (assemblerRaw.committed === true) {
            application = applyCommittedUtterance(assemblerRaw);
          }
          record = {
            index,
            type: event.type,
            atMs,
            ok: true,
            outcome,
            reason: assemblerRaw.reason || null,
            expect: event.expect ?? (application ? 'applied' : null),
            intent: application?.intent ?? assemblerRaw.intent ?? application?.result?.intent ?? null,
            result: internalClone(assemblerRaw),
            ...(application ? { application } : {}),
          };
          if (application) expectDefault = 'applied';
          else expectDefault = null;
          break;
        }
        default:
          throw syntheticEventError('UNKNOWN_SYNTHETIC_EVENT', `event[${index}] unknown event type: ${event.type}`);
      }

      let expectFailure = null;
      if (application) {
        expectFailure = checkExpectation(record, 'applied');
      } else if (event.expect !== undefined) {
        expectFailure = checkExpectation(record, record.outcome);
      } else if (expectDefault) {
        expectFailure = checkExpectation(record, expectDefault);
      }
      if (expectFailure) {
        record.ok = false;
        record.expectFailure = expectFailure;
        failure = expectFailure;
      }
    } catch (err) {
      failure = {
        code: err.code || 'SYNTHETIC_EVENT_FAILED',
        index,
        message: err.message || String(err),
      };
      break;
    }

    const summaryAfter = session.getSummary();
    if (record.outcome === 'duplicate' || application?.outcome === 'duplicate') {
      if (liveMutationSignature(summaryAfter) !== mutationBefore) {
        duplicateViolations += 1;
        record.duplicateMutationDetected = true;
      }
    }
    const superseded = record.result?.supersededSteps ?? application?.result?.supersededSteps;
    if (Array.isArray(superseded)) {
      for (const stepId of superseded) supersededStepIds.add(stepId);
    }
    records.push(record);
    if (failure) break;
  }

  const summary = session.getSummary();
  const redlines = computeRedlines(session, { duplicateViolations, supersededStepIds });
  const ok = !failure && records.every(record => record.ok) && redlines.ok;
  return {
    schema: SYNTHETIC_STREAM_SCHEMA,
    ok,
    ...(ok ? {} : {
      error: failure || {
        code: 'LIVE_REDLINE_VIOLATION',
        message: `redlines violated: ${redlines.violations.map(item => `${item.field}=${item.value}`).join(', ')}`,
      },
    }),
    events: records,
    session: summary,
    assembler: assembler.getState(),
    redlines,
    environment: syntheticEnvironment(),
  };
}

export function createLiveReplRuntime({
  opts = {},
  output = () => {},
  target = {},
  authorizedLanes = [],
  lane = null,
  viewport = null,
  voiceAvailable = true,
  taskIdPrefix = null,
  canExecute = () => true,
  onInterrupt = () => {},
  resolvePlan = null,
  executeGoal = null,
} = {}) {
  let taskSeq = 0;
  let voiceSeq = 0;
  let clock = 0;
  let generation = 0;
  let duplicateViolations = 0;
  let assembler = null;
  const supersededStepIds = new Set();
  const baseTarget = internalClone(target) || {};
  const effectiveTaskIdPrefix = taskIdPrefix || opts.taskId || 'live-repl';
  const nextAt = () => {
    clock += 10;
    return clock;
  };
  const buildSession = () => {
    taskSeq += 1;
    generation += 1;
    supersededStepIds.clear();
    assembler = createUtteranceAssembler({ silenceCommitMs: opts.silenceCommitMs ?? DEFAULT_SEGMENT_SILENCE_MS });
    const taskId = taskSeq === 1 ? effectiveTaskIdPrefix : `${effectiveTaskIdPrefix}-${taskSeq}`;
    return createLiveControlSession({
      taskId,
      target: internalClone(baseTarget) || {},
      surface: opts.domain && opts.domain !== 'auto' ? opts.domain : 'auto',
      viewport,
      lane,
      authorizedLanes: [...authorizedLanes],
      voiceAvailable,
    });
  };
  let session = buildSession();

  const handleUtterance = async ({ source = 'text', text, utteranceId } = {}) => {
    const rawText = String(text ?? '').trim();
    if (!rawText) {
      output('[提示] 指令为空。');
      return { outcome: 'rejected', reason: 'empty_instruction', intent: null, executed: false };
    }
    const liveIntent = classifyLiveControlIntent(rawText);
    if (session.getSummary().status === 'cancelled' && liveIntent.kind === 'goal') {
      session = buildSession();
      output(`[新任务] 上一任务已取消，已创建新任务 ${session.getSummary().taskId}。`);
    }
    const activeSession = session;
    const activeGeneration = generation;
    const mutationBefore = liveMutationSignature(activeSession.getSummary());
    const atMs = nextAt();
    let normalized;
    let intent = liveIntent;
    if (source === 'voice') {
      if (!voiceAvailable) {
        const id = utteranceId ?? `voice-${++voiceSeq}`;
        const raw = activeSession.applyUtterance({ source: 'voice', text: rawText, utteranceId: id, atMs });
        normalized = normalizeVoiceResponse(raw);
        if (raw?.intent) intent = raw.intent;
      } else {
        const id = utteranceId ?? `voice-${++voiceSeq}`;
        const ingested = assembler.ingestSegment({ segmentId: id, text: rawText, final: true, atMs });
        let committed = null;
        if (ingested.committed === true) {
          committed = ingested;
        } else if (ingested.pending === true) {
          const flushed = assembler.flush({ atMs });
          if (flushed.committed === true) committed = flushed;
        }
        if (committed) {
          const raw = activeSession.applyUtterance({
            source: 'voice',
            text: committedVoiceText(committed),
            utteranceId: committed.commitId || `voice-commit-${++voiceSeq}`,
            atMs: committed.committedAt ?? atMs,
          });
          normalized = normalizeVoiceResponse(raw);
          if (raw?.intent) intent = raw.intent;
          else if (committed.intent) intent = committed.intent;
        } else if (ingested.duplicate === true) {
          normalized = {
            outcome: 'duplicate',
            reason: ingested.duplicateOf || ingested.reason || 'duplicate',
            normalized: internalClone(ingested),
          };
        } else {
          const raw = activeSession.applyUtterance({ source: 'voice', text: rawText, utteranceId: id, atMs });
          normalized = normalizeVoiceResponse(raw);
          if (raw?.intent) intent = raw.intent;
        }
      }
    } else {
      const raw = activeSession.handleInput({
        source: 'text',
        text: rawText,
        atMs,
        ...(utteranceId !== undefined ? { utteranceId } : {}),
      });
      normalized = normalizeAcceptedResponse(raw);
      if (raw?.intent) intent = raw.intent;
    }

    if (normalized.outcome === 'duplicate') {
      if (liveMutationSignature(activeSession.getSummary()) !== mutationBefore) {
        duplicateViolations += 1;
      }
      output('[重复已忽略] 忽略重复语音/文本指令。');
      return { outcome: 'duplicate', reason: normalized.reason, intent, executed: false, result: normalized.normalized };
    }
    if (normalized.outcome === 'rejected') {
      const reason = normalized.reason || 'rejected';
      if (reason === 'no_active_task' && (intent.kind === 'pause' || intent.kind === 'cancel')) {
        output('[提示] 当前没有正在运行的任务。');
      } else {
        output(`[提示] 当前状态=${activeSession.getSummary().status}，输入未生效（${reason}）。`);
      }
      return { outcome: 'rejected', reason, intent, executed: false, result: normalized.normalized };
    }

    const result = normalized.normalized;
    if (intent.kind === 'pause') {
      const summary = activeSession.getSummary();
      const inFlight = Array.isArray(result.inFlightActions) ? result.inFlightActions.length : 0;
      output(`[已暂停] 状态=paused，在途动作待核实=${inFlight}。输入“继续”恢复。`);
      onInterrupt('pause', { source, result });
      return { outcome: 'applied', intent, executed: false, result };
    }
    if (intent.kind === 'resume') {
      output('[已继续] 状态=resuming_observe，需先重新观察（/observe）后才会派发新动作。');
      return { outcome: 'applied', intent, executed: false, result };
    }
    if (intent.kind === 'cancel') {
      const inFlight = Array.isArray(result.inFlightActions) ? result.inFlightActions.length : 0;
      output(`[已取消] 状态=cancelled，取消后不可恢复；新目标会创建新任务。在途动作待核实=${inFlight}。`);
      onInterrupt('cancel', { source, result });
      return { outcome: 'applied', intent, executed: false, result };
    }
    if (intent.kind === 'amend') {
      const superseded = Array.isArray(result.supersededSteps) ? result.supersededSteps : [];
      for (const stepId of superseded) supersededStepIds.add(stepId);
      output(
        `[改口] scope=${result.scope} value=${result.value} 已作废步骤=${superseded.length} 需重新观察=${result.requiresObservation === true}。`,
      );
      return { outcome: 'applied', intent, executed: false, result };
    }
    if (intent.kind === 'clarify') {
      output(`[澄清] ${result.question || '请补充明确目标。'}`);
      return { outcome: 'applied', intent, executed: false, result };
    }

    const summary = activeSession.getSummary();
    if (summary.instructions.length === 1) {
      output(`[状态:running] 任务 ${summary.taskId} 已启动（来源 ${source}）。`);
    } else {
      output(`[补充] 状态=${summary.status}，已完成步骤=${summary.completedSteps.length}，任务保持 ${summary.taskId}。`);
    }
    if (typeof canExecute === 'function' && !canExecute()) {
      output('[忙碌] 上一条任务尚未结束；输入或说出“停止”可立即中断。');
      return { outcome: 'applied', intent, executed: false, busy: true, result };
    }
    if (summary.status === 'paused') {
      output('[暂停中] 先输入“继续”，再用 /observe 重新观察后继续。');
      return { outcome: 'applied', intent, executed: false, paused: true, result };
    }
    if (summary.status === 'resuming_observe' || summary.requiresObservation) {
      output('[需观察] 请先输入 /observe 重新观察当前状态。');
      return { outcome: 'applied', intent, executed: false, requiresObservation: true, result };
    }
    if (summary.status !== 'running') {
      output(`[提示] 当前状态=${summary.status}，暂不派发新动作。`);
      return { outcome: 'applied', intent, executed: false, result };
    }

    const planned = activeSession.planStep({ label: rawText, atMs: nextAt() });
    if (!planned.accepted) {
      output(`[阻塞] 步骤规划被拒（${planned.reason}）。`);
      return { outcome: 'applied', intent, executed: false, blocked: planned.reason, result };
    }
    const dispatched = activeSession.dispatchStep({ stepId: planned.step.id, atMs: nextAt() });
    if (!dispatched.dispatched) {
      output(`[阻塞] 步骤派发被拒（${dispatched.reason}）。`);
      return { outcome: 'applied', intent, executed: false, blocked: dispatched.reason, result };
    }
    const actionId = dispatched.action.actionId;
    let plan;
    if (typeof resolvePlan === 'function') {
      plan = await resolvePlan({ text: rawText, source, opts, intent });
    } else {
      const goal = intent.kind === 'amend' && intent.scope === 'goal' ? intent.value : rawText;
      plan = {
        inputSource: source,
        tool: opts.domain === 'browser' ? 'browser_task' : 'desktop_task',
        resolvedGoal: goal,
        args: { goal },
        modelProfile: { effectiveTier: opts.speedTier || 'auto', model: opts.model || 'synthetic-model' },
      };
    }
    let completed = false;
    const complete = outcome => {
      if (completed) return null;
      if (activeGeneration !== generation || activeSession !== session) return null;
      completed = true;
      try {
        return activeSession.resolveInFlight({ actionId, outcome, atMs: nextAt() });
      } catch {
        return null;
      }
    };
    if (typeof executeGoal === 'function') {
      await executeGoal(plan, { session: activeSession, actionId, source, complete });
    } else {
      complete('unknown');
    }
    return { outcome: 'applied', intent, executed: true, actionId, plan, result };
  };

  const observe = () => {
    const atMs = nextAt();
    const result = session.observe({
      atMs,
      snapshot: {
        domain: opts.domain,
        startUrl: opts.startUrl,
        targetApp: opts.targetApp,
        ...(isPlainObject(baseTarget) ? baseTarget : {}),
      },
    });
    output(`[观察] 状态=${result.state}，已重新确认当前状态。`);
    return result;
  };

  return {
    handleUtterance,
    observe,
    getSummary: () => session.getSummary(),
    getAssemblerState: () => assembler.getState(),
    getRedlines: () => computeRedlines(session, {
      duplicateViolations,
      supersededStepIds,
    }),
  };
}

function printHelp() {
  console.log([
    'AAP 文本优先 + 实时语音执行端',
    '用法：node scripts/aap-live.mjs [选项]',
    '  --domain auto|browser|desktop   路由域（默认 auto）',
    '  --url <http(s)://...>           预设浏览器起始 URL',
    '  --app <name>                    预设桌面应用名',
    '  --speed auto|fast|accurate      速度/精度档位（默认 auto）',
    '  --model <id>                    指定模型（如 "Deepseek V4.1 Flash 1214" / "D1.3 Ultra"）',
    '  --thinking <level>              思考强度（off|low|medium|high）',
    '  --voice                         启用实时语音监听（默认关闭，文本输入优先）',
    '  --voice-lang <bcp47>            语音识别语言（默认 zh-CN）',
    '  --goal <text>                   单次执行文本目标后退出',
    '  --voice-transcript <text>       单次执行语音转文本目标后退出',
    '  --dry-run-route                 仅输出路由与模型计划 JSON 并退出',
    '  --synthetic-stream <jsonl>      离线合成输入流（不启动 hub/语音/真实模型），输出 JSON 报告',
    '  --viewport desktop|mobile       合成流/REPL 初始视口',
    '  --lanes <a,b>                   合成流/REPL 已授权泳道（逗号分隔）',
    '  --lane <name>                   初始泳道（必须列在 --lanes）',
    '  --task-id <id>                  合成流/REPL 任务 ID',
    '  --voice-unavailable             模拟无语音服务（验证文字回退）',
    '交互指令：/fast /accurate /auto /voice /text /browser /desktop /model <id> /url <url> /app <name> /observe /quit',
    '实时控制：暂停 / 继续 / 停止 / 取消、视口/泳道/目标改口与歧义澄清由 live-control 状态机处理',
    '即时打断：运行中输入或说出“停止 / 取消 / stop”立即中止当前任务',
  ].join('\n'));
}

async function runCli() {
  let opts;
  try {
    opts = parseLiveArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err?.message || err));
    process.exitCode = 2;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.syntheticStream) {
    let report;
    try {
      const raw = await readFile(opts.syntheticStream, 'utf8');
      const parsed = parseSyntheticStreamJsonl(raw);
      if (!parsed.ok) {
        report = syntheticErrorReport(parsed.error);
      } else {
        const target = {
          ...(opts.startUrl ? { page: opts.startUrl } : {}),
          ...(opts.targetApp ? { app: opts.targetApp } : {}),
        };
        report = runLiveSyntheticStream({
          events: parsed.events,
          options: {
            taskId: opts.taskId || 'live-repl-synthetic-1',
            target,
            surface: opts.domain === 'auto' ? 'auto' : opts.domain,
            viewport: opts.viewport || null,
            lane: opts.lane || null,
            authorizedLanes: opts.lanes,
            voiceAvailable: opts.voiceAvailable,
          },
        });
      }
    } catch (err) {
      report = syntheticErrorReport({
        code: 'SYNTHETIC_STREAM_READ_FAILED',
        message: String(err?.message || err),
      });
    }
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (opts.dryRunRoute) {
    const plan = await resolveRoutePlan(opts, {
      goalText: opts.goal,
      voiceObj: opts.voiceTranscript ? { transcript: opts.voiceTranscript } : undefined,
      env: process.env,
    });
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  let hubClient = null;
  let activeAbort = null;
  let activeRequestId = null;
  let runningTask = false;
  let voiceBridge = null;

  const ensureHub = () => {
    if (!hubClient) {
      hubClient = createStdioMcpChild(HUB_ENTRY, {
        env: process.env,
        onNotification: msg => {
          if (msg?.method === 'notifications/progress' && msg.params?.message) {
            console.log(`[进度] ${msg.params.message}`);
          }
        },
        onExit: () => {
          hubClient = null;
        },
      });
    }
    return hubClient;
  };

  const cleanup = async () => {
    voiceBridge?.stop();
    voiceBridge = null;
    if (hubClient) {
      const client = hubClient;
      hubClient = null;
      await client.close().catch(() => {});
    }
  };

  const executePlan = async (plan, liveContext = null) => {
    if (plan.aborted) {
      if (runningTask && activeAbort) {
        const abortMessage = plan.abortSource === 'voice' ? 'Cancelled by voice command' : 'Cancelled by text command';
        activeAbort.abort(new Error(abortMessage));
        hubClient?.cancelRequest(activeRequestId, abortMessage);
        console.log(plan.abortSource === 'voice' ? '[已中断] 已发送语音停止信号。' : '[已中断] 已发送文字停止信号。');
      } else {
        console.log('[跳过] 当前无正在执行的任务。');
      }
      if (liveContext?.complete) liveContext.complete('unknown');
      return;
    }
    if (runningTask) {
      console.log('[忙碌] 上一条任务尚未结束；输入或说出“停止”可立即中断。');
      if (liveContext?.complete) liveContext.complete('failed');
      return;
    }
    runningTask = true;
    activeAbort = new AbortController();
    activeRequestId = null;
    const client = ensureHub();
    console.log(`[执行:${plan.inputSource}] ${plan.tool} (${plan.modelProfile.effectiveTier}/${plan.modelProfile.model}): ${plan.resolvedGoal}`);
    let liveOutcome = 'failed';
    try {
      const res = await new Promise((resolve, reject) => {
        const onAbort = () => {
          client.cancelRequest(activeRequestId, 'User requested abort');
          reject(activeAbort.signal.reason || new Error('Task aborted'));
        };
        if (activeAbort.signal.aborted) {
          onAbort();
          return;
        }
        activeAbort.signal.addEventListener('abort', onAbort, { once: true });
        client.callTool(plan.tool, plan.args, {
          meta: { progressToken: `live_${Date.now()}` },
          onRequestId: id => { activeRequestId = id; },
        }).then(result => {
          activeAbort.signal.removeEventListener('abort', onAbort);
          resolve(result);
        }, err => {
          activeAbort.signal.removeEventListener('abort', onAbort);
          reject(err);
        });
      });
      const sc = parseStructuredPayload(res);
      const summary = sc
        ? {
            ok: !res?.isError,
            elapsedMs: sc.elapsedMs,
            model: sc.model || plan.modelProfile.model,
            speedTier: sc.speedTier || plan.modelProfile.effectiveTier,
            answer: sc.answer ?? sc.error?.message ?? res?.content?.[0]?.text,
          }
        : { ok: !res?.isError, text: res?.content?.[0]?.text };
      liveOutcome = res?.isError ? 'failed' : 'applied';
      console.log(JSON.stringify(summary, null, 2));
      if (res?.isError) process.exitCode = 1;
    } catch (err) {
      const message = String(err?.message || err);
      liveOutcome = /abort|cancel|pause|sigint/i.test(message) ? 'unknown' : 'failed';
      console.error(`[中止/失败] ${message}`);
      process.exitCode = 1;
    } finally {
      runningTask = false;
      activeAbort = null;
      activeRequestId = null;
      if (liveContext?.complete) {
        try { liveContext.complete(liveOutcome); } catch {}
      }
    }
  };

  if (opts.goal || opts.voiceTranscript) {
    try {
      const plan = await resolveRoutePlan(opts, {
        goalText: opts.goal,
        voiceObj: opts.voiceTranscript ? { transcript: opts.voiceTranscript } : undefined,
        env: process.env,
      });
      await executePlan(plan);
    } finally {
      await cleanup();
    }
    return;
  }

  const liveRuntime = createLiveReplRuntime({
    opts,
    output: line => console.log(line),
    target: {
      ...(opts.startUrl ? { page: opts.startUrl } : {}),
      ...(opts.targetApp ? { app: opts.targetApp } : {}),
    },
    authorizedLanes: opts.lanes,
    lane: opts.lane || null,
    viewport: opts.viewport || null,
    voiceAvailable: opts.voiceAvailable,
    taskIdPrefix: opts.taskId || 'live-repl',
    canExecute: () => !runningTask,
    onInterrupt: (kind, info) => {
      if (runningTask && activeAbort) {
        const reason = kind === 'pause' ? `Paused by ${info.source}` : `Cancelled by ${info.source}`;
        activeAbort.abort(new Error(reason));
        hubClient?.cancelRequest(activeRequestId, reason);
        console.log('[已中断] 已请求中止当前任务。');
      }
    },
    resolvePlan: ({ text, source }) => resolveRoutePlan(opts, {
      goalText: source === 'voice' ? undefined : text,
      voiceObj: source === 'voice' ? { transcript: text } : undefined,
      env: process.env,
    }),
    executeGoal: async (plan, { complete }) => {
      await executePlan(plan, { complete });
    },
  });

  const toggleVoice = enable => {
    if (enable && !voiceBridge) {
      voiceBridge = startVoiceInputBridge({
        lang: opts.voiceLang,
        env: process.env,
        onStatus: st => {
          if (st?.event === 'ready') console.log(`[语音就绪] lang=${st.lang}`);
          else if (st?.event === 'unavailable') console.log(`[语音不可用] ${st.reason}（文本输入仍可正常使用）`);
        },
        onUtterance: spokenText => {
          console.log(`[语音 -> 文本] ${spokenText}`);
          void handleLine(spokenText, 'voice');
        },
      });
    } else if (!enable && voiceBridge) {
      voiceBridge.stop();
      voiceBridge = null;
      console.log('[语音已关闭] 保持文本输入。');
    }
  };

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'aap> ' });
  let exiting = false;

  const handleLine = async (rawLine, source = 'text') => {
    const trimmed = String(rawLine ?? '').trim();
    if (!trimmed) {
      if (!exiting) rl.prompt();
      return;
    }
    if (trimmed === '/observe') {
      liveRuntime.observe();
      if (!exiting) rl.prompt();
      return;
    }
    const liveIntent = classifyLiveControlIntent(trimmed);
    const classified = classifyLiveUtterance(trimmed);
    const liveControlled = ['pause', 'resume', 'cancel', 'amend', 'clarify'].includes(liveIntent.kind);
    if (!liveControlled && classified.kind === 'control') {
      const a = classified.controlAction;
      if (a === 'fast' || a === 'accurate' || a === 'auto') {
        opts.speedTier = a;
        console.log(`[档位] speedTier=${opts.speedTier}`);
      } else if (a === 'browser' || a === 'desktop') {
        opts.domain = a;
        console.log(`[路由域] domain=${opts.domain}`);
      } else if (a === 'model') {
        opts.model = classified.controlArg;
        console.log(`[模型] model=${opts.model || '(default)'}`);
      } else if (a === 'url') {
        opts.startUrl = classified.controlArg;
        console.log(`[起始URL] startUrl=${opts.startUrl || '(none)'}`);
      } else if (a === 'app') {
        opts.targetApp = classified.controlArg;
        console.log(`[桌面应用] targetApp=${opts.targetApp || '(none)'}`);
      } else if (a === 'voice') {
        toggleVoice(true);
      } else if (a === 'text') {
        toggleVoice(false);
      } else if (a === 'help') {
        printHelp();
      } else if (a === 'quit' || a === 'exit') {
        exiting = true;
        rl.close();
        return;
      }
      if (!exiting) rl.prompt();
      return;
    }
    if (!liveControlled && classified.kind === 'abort') {
      await liveRuntime.handleUtterance({ source, text: '停止' });
      if (!exiting) rl.prompt();
      return;
    }
    await liveRuntime.handleUtterance({ source, text: trimmed });
    if (!exiting) rl.prompt();
  };

  const initialSummary = liveRuntime.getSummary();
  const voiceState = opts.voiceAvailable === false ? 'unavailable' : 'available';
  console.log(
    `AAP 实时交互端（默认文本优先${opts.voice ? ' + 实时语音监听' : ''}，任务=${initialSummary.taskId}，视口=${initialSummary.viewport ?? 'default'}，泳道=${initialSummary.lane ?? 'default'}，授权泳道=${initialSummary.authorizedLanes.join(',') || 'none'}，语音=${voiceState}，输入 /help 查看命令）`,
  );
  if (opts.voice) toggleVoice(true);

  const onSigInt = () => {
    if (runningTask && activeAbort) {
      activeAbort.abort(new Error('SIGINT'));
      hubClient?.cancelRequest(activeRequestId, 'SIGINT');
      return;
    }
    exiting = true;
    rl.close();
  };
  process.on('SIGINT', onSigInt);

  rl.on('line', line => {
    void handleLine(line, 'text');
  });
  await new Promise(resolveClose => {
    rl.once('close', resolveClose);
  });
  process.off('SIGINT', onSigInt);
  await cleanup();
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await runCli();
}
