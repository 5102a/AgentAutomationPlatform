/**
 * 文本优先 + 实时语音转文本输入路由（纯 node:* 零第三方依赖、零导入副作用）：
 * - 默认优先采用文本指令（0ms 零开销直通）；
 * - 支持将实时语音流分片/音频转回文本目标（Transcript / Chunks、OpenAI/Whisper 兼容 HTTP /v1/audio/transcriptions、本机 STT 命令）；
 * - 支持中英文即时语音打断（barge-in abort）与斜杠控制指令解析。
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VOICE_PLACEHOLDER_GOALS = new Set([
  'voice',
  '__voice__',
  '[voice]',
  '语音',
  '语音输入',
]);

const ABORT_UTTERANCE_RE = /^(?:停止|停一下|停|取消|中止|终止|暂停|别动|住手|stop|cancel|abort|halt|pause|freeze)(?:操作|任务|执行|运行|吧|一下)?$/i;
const BROWSER_HINT_RE = /(?:浏览器|网页|网站|页面|标签页|打开网址|chrome|browser|website|webpage|url|https?:\/\/)/i;
const DESKTOP_HINT_RE = /(?:桌面|窗口|记事本|计算器|微信|钉钉|飞书|应用|软件|快捷键|剪贴板|notepad|calculator|desktop|window|hotkey|clipboard)/i;

const EXT_MIME_MAP = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

const MIME_EXT_MAP = {
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
};

export function isVoicePlaceholderGoal(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Boolean(value && VOICE_PLACEHOLDER_GOALS.has(value));
}

function normalizeHttpUrl(rawUrl, label, defaultPathnameSuffix = '/v1/audio/transcriptions') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error(`Invalid ${label}: ${trimmed}`), { code: 'INVALID_VOICE_STT_URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`Unsupported ${label} protocol: ${parsed.protocol}`), { code: 'INVALID_VOICE_STT_URL' });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error(`${label} must not embed credentials.`), { code: 'INVALID_VOICE_STT_URL' });
  }
  if (defaultPathnameSuffix) {
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath) {
      parsed.pathname = defaultPathnameSuffix;
    } else if (cleanPath.endsWith('/v1')) {
      parsed.pathname = `${cleanPath}/audio/transcriptions`;
    } else if (!cleanPath.endsWith('/audio/transcriptions') && !cleanPath.endsWith('/transcriptions')) {
      parsed.pathname = `${cleanPath}/v1/audio/transcriptions`;
    }
  }
  return parsed.toString();
}

/**
 * 解析并分类单条文本或语音转写指令：
 * - kind='abort'：即时语音/文本打断；
 * - kind='control'：/fast /accurate /auto /voice /text /browser /desktop /model /url /app 等控制指令；
 * - kind='goal'：提取首条 URL 并推断 browser/desktop/auto 路由域。
 */
export function classifyLiveUtterance(rawText) {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  const stripped = text.replace(/[。！？.!?,，\s]+$/gu, '').trim();
  if (stripped && ABORT_UTTERANCE_RE.test(stripped)) {
    return {
      kind: 'abort',
      text: stripped,
      rawText: String(rawText ?? ''),
    };
  }

  const slashMatch = /^\/([a-z-]+)(?:\s+(.+))?$/i.exec(text);
  if (slashMatch) {
    const action = slashMatch[1].toLowerCase();
    if ([
      'fast', 'accurate', 'auto', 'voice', 'text',
      'browser', 'desktop', 'model', 'url', 'app',
      'help', 'quit', 'exit', 'stop',
    ].includes(action)) {
      if (action === 'stop') {
        return { kind: 'abort', text: 'stop', rawText: String(rawText ?? '') };
      }
      return {
        kind: 'control',
        controlAction: action,
        controlArg: (slashMatch[2] || '').trim(),
        text,
      };
    }
  }

  const urlMatch = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i.exec(text);
  const startUrl = urlMatch ? urlMatch[0].replace(/[.,;!?，。；！？)]+$/gu, '') : undefined;
  let routeDomain = 'auto';
  if (startUrl || BROWSER_HINT_RE.test(text)) {
    routeDomain = 'browser';
  } else if (DESKTOP_HINT_RE.test(text)) {
    routeDomain = 'desktop';
  }

  return {
    kind: 'goal',
    text,
    routeDomain,
    ...(startUrl ? { startUrl } : {}),
  };
}

const CANCEL_CONTROL_RE = /^(?:停止|取消|中止|终止|别动|住手|停|stop|cancel|abort|halt|freeze)(?:操作|任务|执行|运行|吧|一下|了)?$/i;
const PAUSE_CONTROL_RE = /^(?:暂停|先暂停|停一下|先停一下|等一下|pause|hold\s*on|wait)(?:操作|任务|执行|运行|吧|一下|了)?$/i;
const RESUME_CONTROL_RE = /^(?:继续|恢复|接着做|接着|继续执行|继续任务|恢复执行|continue|resume|go\s+on)(?:操作|任务|执行|运行|吧|一下|了)?$/i;
// 视口改口必须是完整改口句（锚定 + 明确改动动词），避免普通目标句（如“帮我检查移动视口下的页面布局”）被误判。
const VIEWPORT_AMEND_RE = /^(?:(?:请|帮我|麻烦)\s*)?(?:(?:把|将)\s*)?(?:(?:桌面|电脑|desktop|移动|手机|mobile)\s*)?(?:视口|视图|模式|版式|viewport)?\s*(?:改成|改为|改到|换到|换成|切换到|切到|切换成|转成|转为)\s*(移动|手机|mobile|桌面|电脑|desktop)\s*(?:视口|视图|模式|版式|viewport)?$/i;
const VIEWPORT_AMEND_MOBILE_VALUES = new Set(['移动', '手机', 'mobile']);
const LANE_AMEND_RE = /(?:改到|改去|换到|换去|切换到|切到|改用|转(?:到|去))\s*(?:另一个|其他|另一)?\s*(?:已授权)?\s*泳道\s*([A-Za-z0-9_.-]+)/i;
const LANE_AMEND_EN_RE = /(?:switch|move|change)\s+(?:to\s+)?(?:the\s+)?(?:authorized\s+)?lane\s+([A-Za-z0-9_.-]+)/i;
const LANE_AMBIGUOUS_RE = /(?:改到|改去|换到|换去|切换到|切到)\s*(?:另一个|其他|另一)?\s*(?:已授权)?\s*泳道$/;
const CORRECTION_PREFIX_RE = /^(?:不对|错了|不是|更正|纠正|不对啊|不是这样)[，,、:：\s]*(.*)$/u;
const AMEND_VERB_RE = /^(?:改成|改为|改到|改去|换到|换去|换成|换一个|换一下|改一下|改)(?:一下)?\s*(.*)$/u;
const DEMONSTRATIVE_TARGET_RE = /^(?:那个|这个|它|那边|那里|上面那个|下面那个|前面那个|后面那个|that|this|it|there)(?:控件|按钮|目标|窗口|页面|位置|东西)?$/i;

/**
 * 细分实时控制意图（LIVE-03/04/05）：
 * - pause/resume/cancel 区分暂停、继续与终止（停止指令优先）；
 * - amend 覆盖视口改口、泳道改口与目标改口；
 * - clarify 只澄清歧义（指代不明/未指明泳道），不丢弃原指令；
 * - 其余回落至 classifyLiveUtterance（goal/control）。
 */
export function classifyLiveControlIntent(rawText) {
  const text = String(rawText ?? '').replace(/\s+/g, ' ').trim();
  const stripped = text.replace(/[。！？.!?,，；;：:\s]+$/gu, '').trim();
  const base = { text: stripped || text, rawText: String(rawText ?? '') };

  const slash = /^\/([a-z-]+)(?:\s+(.+))?$/i.exec(text);
  if (slash) {
    const action = slash[1].toLowerCase();
    if (action === 'pause') return { ...base, kind: 'pause' };
    if (action === 'resume') return { ...base, kind: 'resume' };
    if (action === 'stop' || action === 'cancel') return { ...base, kind: 'cancel' };
  }

  if (PAUSE_CONTROL_RE.test(stripped)) return { ...base, kind: 'pause' };
  if (RESUME_CONTROL_RE.test(stripped)) return { ...base, kind: 'resume' };
  if (CANCEL_CONTROL_RE.test(stripped)) return { ...base, kind: 'cancel' };

  const viewportMatch = VIEWPORT_AMEND_RE.exec(stripped);
  if (viewportMatch) {
    const rawValue = viewportMatch[1].toLowerCase();
    return { ...base, kind: 'amend', scope: 'viewport', value: VIEWPORT_AMEND_MOBILE_VALUES.has(rawValue) ? 'mobile' : 'desktop' };
  }
  const laneMatch = LANE_AMEND_RE.exec(text) || LANE_AMEND_EN_RE.exec(text);
  if (laneMatch) {
    return { ...base, kind: 'amend', scope: 'lane', value: laneMatch[1] };
  }
  if (LANE_AMBIGUOUS_RE.test(stripped)) {
    return { ...base, kind: 'clarify', reason: 'ambiguous_lane' };
  }

  const correction = CORRECTION_PREFIX_RE.exec(text);
  const verbOnly = correction ? null : AMEND_VERB_RE.exec(text);
  if (correction || verbOnly) {
    let rest = correction ? correction[1].trim() : verbOnly[1].trim();
    const nestedVerb = AMEND_VERB_RE.exec(rest);
    if (nestedVerb) rest = nestedVerb[1].trim();
    rest = rest.replace(/[。！？.!?,，；;：:\s]+$/gu, '').trim();
    if (!rest || DEMONSTRATIVE_TARGET_RE.test(rest)) {
      return { ...base, kind: 'clarify', reason: 'ambiguous_target' };
    }
    if (BROWSER_HINT_RE.test(rest) || DESKTOP_HINT_RE.test(rest) || /https?:\/\//i.test(rest)) {
      return { ...base, kind: 'amend', scope: 'goal', value: rest };
    }
    return { ...base, kind: 'clarify', reason: 'ambiguous_target' };
  }

  return { ...classifyLiveUtterance(rawText), rawText: String(rawText ?? '') };
}

/**
 * 解析语音转文本（STT）配置，支持显式参数、AAP_STT_* 与 OpenAI 兼容环境变量。
 */
export function resolveVoiceSttConfig(voice = {}, env = process.env) {
  const directUrl = typeof voice?.sttUrl === 'string' && voice.sttUrl.trim()
    ? normalizeHttpUrl(voice.sttUrl, 'voice.sttUrl', '')
    : '';
  const envSttUrl = env?.AAP_STT_URL?.trim()
    ? normalizeHttpUrl(env.AAP_STT_URL, 'AAP_STT_URL', '')
    : '';
  const openaiBaseUrl = !directUrl && !envSttUrl && env?.OPENAI_BASE_URL?.trim()
    ? normalizeHttpUrl(env.OPENAI_BASE_URL, 'OPENAI_BASE_URL', '/v1/audio/transcriptions')
    : '';

  const sttUrl = directUrl || envSttUrl || openaiBaseUrl || '';
  const sttModel = (typeof voice?.sttModel === 'string' && voice.sttModel.trim())
    || env?.AAP_STT_MODEL?.trim()
    || 'whisper-1';
  const sttApiKey = (typeof voice?.sttApiKey === 'string' && voice.sttApiKey.trim())
    || env?.AAP_STT_API_KEY?.trim()
    || env?.OPENAI_API_KEY?.trim()
    || '';
  const language = (typeof voice?.language === 'string' && voice.language.trim())
    || env?.AAP_STT_LANGUAGE?.trim()
    || 'zh';
  const sttCommand = (typeof voice?.sttCommand === 'string' && voice.sttCommand.trim())
    || env?.AAP_STT_COMMAND?.trim()
    || '';
  const sttArgs = Array.isArray(voice?.sttArgs) ? voice.sttArgs.map(v => String(v)) : [];

  return { sttUrl, sttModel, sttApiKey, language, sttCommand, sttArgs };
}

/**
 * 将实时语音输入（预转写文本分片、音频文件或 Base64 音频）转回纯文本。
 */
export async function transcribeVoiceInput(voice, {
  env = process.env,
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!voice || typeof voice !== 'object') {
    throw Object.assign(new Error('Voice input must be an object.'), { code: 'INVALID_VOICE_INPUT' });
  }
  const sttCfg = resolveVoiceSttConfig(voice, env);
  const t0 = performance.now();

  if (typeof voice.transcript === 'string' && voice.transcript.trim()) {
    return {
      transcript: voice.transcript.replace(/\s+/g, ' ').trim(),
      sttBackend: 'transcript',
      sttLatencyMs: Math.round(performance.now() - t0),
      language: sttCfg.language,
    };
  }

  if (Array.isArray(voice.chunks) && voice.chunks.length > 0) {
    const seenChunkIds = new Set();
    const seenParts = new Set();
    const parts = [];
    for (const item of voice.chunks) {
      const rawPart = typeof item === 'string' ? item : item?.text;
      if (typeof rawPart !== 'string' || !rawPart.trim()) continue;
      const chunkId = typeof item === 'object' && item ? (item.id ?? item.segmentId) : undefined;
      if (chunkId !== undefined && chunkId !== null) {
        const key = String(chunkId);
        if (seenChunkIds.has(key)) continue;
        seenChunkIds.add(key);
      }
      const normalizedPart = rawPart.replace(/\s+/g, ' ').trim();
      if (seenParts.has(normalizedPart)) continue;
      seenParts.add(normalizedPart);
      parts.push(normalizedPart);
    }
    const merged = parts.join(' ').replace(/\s+/g, ' ').trim();
    return {
      transcript: merged,
      sttBackend: 'transcript',
      sttLatencyMs: Math.round(performance.now() - t0),
      language: sttCfg.language,
    };
  }

  const audioPath = typeof voice.audioPath === 'string' ? voice.audioPath.trim() : '';
  const audioBase64Raw = typeof voice.audioBase64 === 'string' ? voice.audioBase64.trim() : '';
  if (!audioPath && !audioBase64Raw) {
    throw Object.assign(
      new Error('Voice input requires transcript, chunks, audioPath, or audioBase64.'),
      { code: 'INVALID_VOICE_INPUT' },
    );
  }

  if (audioPath && !path.isAbsolute(audioPath)) {
    throw Object.assign(new Error('voice.audioPath must be an absolute path.'), { code: 'INVALID_VOICE_INPUT' });
  }

  if (!sttCfg.sttUrl && audioPath && sttCfg.sttCommand) {
    const { stdout } = await execFileAsync(sttCfg.sttCommand, [...sttCfg.sttArgs, audioPath], {
      windowsHide: true,
      timeout: 30_000,
      ...(signal ? { signal } : {}),
    });
    return {
      transcript: String(stdout || '').replace(/\s+/g, ' ').trim(),
      sttBackend: 'command',
      sttLatencyMs: Math.round(performance.now() - t0),
      language: sttCfg.language,
    };
  }

  if (!sttCfg.sttUrl) {
    throw Object.assign(
      new Error('Voice audio transcription endpoint is not configured. Set AAP_STT_URL / voice.sttUrl / AAP_STT_COMMAND, or pass pre-transcribed voice.transcript.'),
      { code: 'VOICE_STT_NOT_CONFIGURED' },
    );
  }

  let audioBuffer;
  let mimeType = typeof voice.mimeType === 'string' && voice.mimeType.trim()
    ? voice.mimeType.trim().toLowerCase()
    : '';
  let fileName = 'speech.wav';

  if (audioBase64Raw) {
    const dataUriMatch = /^data:([^;,]+);base64,(.+)$/is.exec(audioBase64Raw);
    const b64Payload = dataUriMatch ? dataUriMatch[2] : audioBase64Raw;
    if (!mimeType && dataUriMatch?.[1]) mimeType = dataUriMatch[1].toLowerCase();
    audioBuffer = Buffer.from(b64Payload, 'base64');
  } else {
    audioBuffer = await readFile(audioPath);
    const ext = path.extname(audioPath).toLowerCase();
    if (!mimeType && EXT_MIME_MAP[ext]) mimeType = EXT_MIME_MAP[ext];
    fileName = path.basename(audioPath) || 'speech.wav';
  }

  if (!audioBuffer || audioBuffer.length === 0) {
    throw Object.assign(new Error('Voice audio payload is empty.'), { code: 'INVALID_VOICE_INPUT' });
  }
  if (!mimeType) mimeType = 'audio/wav';
  if (audioBase64Raw) {
    fileName = `speech${MIME_EXT_MAP[mimeType] || '.wav'}`;
  }

  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: mimeType }), fileName);
  form.append('model', sttCfg.sttModel);
  if (sttCfg.language) form.append('language', sttCfg.language);

  const headers = {};
  if (sttCfg.sttApiKey) {
    headers.Authorization = `Bearer ${sttCfg.sttApiKey}`;
  }

  const res = await fetchImpl(sttCfg.sttUrl, {
    method: 'POST',
    headers,
    body: form,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(
      new Error(`Voice STT request failed (${res.status}): ${errText.slice(0, 180)}`),
      { code: 'VOICE_STT_FAILED' },
    );
  }
  const contentType = res.headers?.get?.('content-type') || '';
  let transcript = '';
  if (/json/i.test(contentType)) {
    const parsed = await res.json();
    transcript = String(parsed?.text ?? parsed?.transcript ?? '').replace(/\s+/g, ' ').trim();
  } else {
    const rawBody = await res.text();
    try {
      const maybeJson = JSON.parse(rawBody);
      transcript = String(maybeJson?.text ?? maybeJson?.transcript ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      transcript = String(rawBody || '').replace(/\s+/g, ' ').trim();
    }
  }

  return {
    transcript,
    sttBackend: 'http',
    sttLatencyMs: Math.round(performance.now() - t0),
    language: sttCfg.language,
  };
}

/**
 * 统一规范化任务输入：默认文本优先直通，提供语音输入时转为文本目标并保留可追溯元信息。
 */
export async function normalizeTaskCommandInput({
  goal,
  text,
  voice,
  inputMode = 'auto',
  env = process.env,
  signal,
  fetchImpl,
} = {}) {
  const candidateText = (typeof goal === 'string' ? goal.trim() : '')
    || (typeof text === 'string' ? text.trim() : '');
  const useVoice = Boolean(
    voice
    && typeof voice === 'object'
    && (inputMode === 'voice' || !candidateText || isVoicePlaceholderGoal(candidateText)),
  );

  if (candidateText && !useVoice) {
    const utterance = classifyLiveUtterance(candidateText);
    const aborted = utterance.kind === 'abort';
    return {
      inputSource: 'text',
      aborted,
      abortSource: aborted ? 'text' : null,
      resolvedGoal: aborted ? '' : candidateText,
      utterance,
      controlIntent: classifyLiveControlIntent(candidateText),
      sttLatencyMs: 0,
    };
  }

  if (voice && typeof voice === 'object') {
    const transcribed = await transcribeVoiceInput(voice, { env, signal, fetchImpl });
    if (!transcribed.transcript) {
      throw Object.assign(new Error('Voice input produced an empty transcript.'), { code: 'VOICE_EMPTY_TRANSCRIPT' });
    }
    const utterance = classifyLiveUtterance(transcribed.transcript);
    const controlIntent = classifyLiveControlIntent(transcribed.transcript);
    if (utterance.kind === 'abort') {
      return {
        inputSource: 'voice',
        aborted: true,
        abortSource: 'voice',
        resolvedGoal: '',
        transcript: transcribed.transcript,
        utterance,
        controlIntent,
        sttBackend: transcribed.sttBackend,
        sttLatencyMs: transcribed.sttLatencyMs,
      };
    }
    return {
      inputSource: 'voice',
      aborted: false,
      abortSource: null,
      resolvedGoal: utterance.text,
      transcript: transcribed.transcript,
      utterance,
      controlIntent,
      sttBackend: transcribed.sttBackend,
      sttLatencyMs: transcribed.sttLatencyMs,
    };
  }

  throw Object.assign(
    new Error('Task requires a non-empty text goal or voice input.'),
    { code: 'MISSING_TASK_GOAL' },
  );
}
