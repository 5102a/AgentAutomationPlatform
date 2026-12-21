#!/usr/bin/env node
/**
 * AAP 文本优先 + 实时语音交互执行端（scripts/aap-live.mjs，纯 node:* 零第三方依赖、空闲 0 后台进程）：
 * - 默认开启交互式文本指令输入（Text-First，零启动开销）；
 * - 可选开启 `--voice` 或 `/voice` 启动本机隐藏零弹窗实时语音识别流（Windows System.Speech 或自定义 AAP_STT_STREAM_CMD），识别结果实时转为文本指令分发；
 * - 支持 `--speed fast|accurate|auto`、`--model <id>`（如 Deepseek V4.1 Flash 1214 / D1.3 Ultra）以及随时输入或喊出“停止/取消/stop”打断运行中的任务。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveSharedGatewayConfig, resolveTaskModelProfile } from '../mcp/shared/gateway-auth.mjs';
import { createStdioMcpChild, parseStructuredPayload } from '../mcp/shared/hub-stdio.mjs';
import { classifyLiveUtterance, normalizeTaskCommandInput } from '../mcp/shared/input-router.mjs';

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
    goal: '',
    voiceTranscript: '',
    dryRunRoute: false,
    help: false,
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
    else throw new Error(`Unknown option: ${arg}`);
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
    '交互指令：/fast /accurate /auto /voice /text /browser /desktop /model <id> /url <url> /app <name> /quit',
    '即时打断：运行中输入或说出“停止 / 取消 / stop”立即中止当前任务',
  ].join('\n'));
}

async function runCli() {
  let opts;
  try {
    opts = parseLiveArgs(process.argv.slice(2));
  } catch (err) {
    console.error(String(err?.message || err));
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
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

  const executePlan = async plan => {
    if (plan.aborted) {
      if (runningTask && activeAbort) {
        const abortMessage = plan.abortSource === 'voice' ? 'Cancelled by voice command' : 'Cancelled by text command';
        activeAbort.abort(new Error(abortMessage));
        hubClient?.cancelRequest(activeRequestId, abortMessage);
        console.log(plan.abortSource === 'voice' ? '[已中断] 已发送语音停止信号。' : '[已中断] 已发送文字停止信号。');
      } else {
        console.log('[跳过] 当前无正在执行的任务。');
      }
      return;
    }
    if (runningTask) {
      console.log('[忙碌] 上一条任务尚未结束；输入或说出“停止”可立即中断。');
      return;
    }
    runningTask = true;
    activeAbort = new AbortController();
    activeRequestId = null;
    const client = ensureHub();
    console.log(`[执行:${plan.inputSource}] ${plan.tool} (${plan.modelProfile.effectiveTier}/${plan.modelProfile.model}): ${plan.resolvedGoal}`);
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
      console.log(JSON.stringify(summary, null, 2));
      if (res?.isError) process.exitCode = 1;
    } catch (err) {
      console.error(`[中止/失败] ${String(err?.message || err)}`);
      process.exitCode = 1;
    } finally {
      runningTask = false;
      activeAbort = null;
      activeRequestId = null;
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
    const classified = classifyLiveUtterance(trimmed);
    if (classified.kind === 'abort') {
      if (runningTask && activeAbort) {
        activeAbort.abort(new Error(`Cancelled by ${source} command`));
        hubClient?.cancelRequest(activeRequestId, `Cancelled by ${source}`);
        console.log('[已中断] 已请求中止当前任务。');
      } else {
        console.log('[提示] 当前没有正在运行的任务。');
      }
      if (!exiting) rl.prompt();
      return;
    }
    if (classified.kind === 'control') {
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
    const plan = await resolveRoutePlan(opts, {
      goalText: source === 'voice' ? undefined : classified.text,
      voiceObj: source === 'voice' ? { transcript: classified.text } : undefined,
      env: process.env,
    });
    await executePlan(plan);
    if (!exiting) rl.prompt();
  };

  console.log(`AAP 实时交互端（默认文本优先${opts.voice ? ' + 实时语音监听' : ''}，输入 /help 查看命令）`);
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
