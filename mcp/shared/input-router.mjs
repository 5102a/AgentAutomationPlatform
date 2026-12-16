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
    const merged = voice.chunks
      .map(item => (typeof item === 'string' ? item : item?.text))
      .filter(part => typeof part === 'string' && part.trim())
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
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
    return {
      inputSource: 'text',
      abortedByVoice: false,
      resolvedGoal: candidateText,
      utterance: classifyLiveUtterance(candidateText),
      sttLatencyMs: 0,
    };
  }

  if (voice && typeof voice === 'object') {
    const transcribed = await transcribeVoiceInput(voice, { env, signal, fetchImpl });
    if (!transcribed.transcript) {
      throw Object.assign(new Error('Voice input produced an empty transcript.'), { code: 'VOICE_EMPTY_TRANSCRIPT' });
    }
    const utterance = classifyLiveUtterance(transcribed.transcript);
    if (utterance.kind === 'abort') {
      return {
        inputSource: 'voice',
        abortedByVoice: true,
        resolvedGoal: '',
        transcript: transcribed.transcript,
        utterance,
        sttBackend: transcribed.sttBackend,
        sttLatencyMs: transcribed.sttLatencyMs,
      };
    }
    return {
      inputSource: 'voice',
      abortedByVoice: false,
      resolvedGoal: utterance.text,
      transcript: transcribed.transcript,
      utterance,
      sttBackend: transcribed.sttBackend,
      sttLatencyMs: transcribed.sttLatencyMs,
    };
  }

  throw Object.assign(
    new Error('Task requires a non-empty text goal or voice input.'),
    { code: 'MISSING_TASK_GOAL' },
  );
}
