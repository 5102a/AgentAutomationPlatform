import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import type { Capability, Claim, JsonObject, JsonValue } from '@aap/core';
import { artifactName, fileSha256 } from '../artifacts.ts';
import type { Workflow } from '../postgres/tasks.ts';
import { createRsiArchive, sanitizeArchiveObject, sanitizeArchiveText } from '../rsi/archive.ts';
import type { ProxySessionHandle, ProxyTelemetry } from '../rsi/llm-proxy.ts';

export const LLM_BRIEF_WORKFLOW_ID = 'local.llm-brief.v1';
export const DEFAULT_LLM_BRIEF_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_LLM_BRIEF_MAX_TOKENS = 512;

export const MAX_PROMPT_CHARS = 4000;
export const MAX_CONTEXT_CHARS = 8000;
export const MIN_MAX_TOKENS = 16;
export const MAX_MAX_TOKENS = 2048;
export const MAX_MODEL_CHARS = 120;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TRACE_EXCERPT_CHARS = 1000;
const DEFAULT_SYSTEM_PROMPT =
  'You are an AAP business task agent. Provide a concise, accurate, structured brief based strictly on the prompt and context.';

export const llmBriefInput = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  context: Type.Optional(Type.String({ minLength: 0, maxLength: MAX_CONTEXT_CHARS })),
  maxTokens: Type.Optional(Type.Integer({ minimum: MIN_MAX_TOKENS, maximum: MAX_MAX_TOKENS })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS })),
}, { additionalProperties: false });

export type LlmBriefInput = Static<typeof llmBriefInput>;

export interface ParsedLlmBriefInput {
  readonly prompt: string;
  readonly context: string;
  readonly maxTokens: number;
  readonly model?: string;
  readonly inputSha256: string;
}

export interface BusinessLlmTraceUsage {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface BusinessLlmTraceInput {
  readonly runId?: string;
  readonly taskId: string;
  readonly version: number;
  readonly stepId: string;
  readonly workflow?: string;
  readonly status: 'succeeded' | 'failed';
  readonly model: string;
  readonly promptExcerpt?: string;
  readonly contextExcerpt?: string;
  readonly outputExcerpt?: string;
  readonly error?: string;
  readonly inputSha256: string;
  readonly artifactId?: string;
  readonly artifactSha256?: string;
  readonly bytes?: number;
  readonly usage?: BusinessLlmTraceUsage;
  readonly effectiveCost?: number;
  readonly latencyMs?: number;
  readonly telemetryValid: boolean;
  readonly at?: string;
  readonly secrets?: readonly string[];
}

export interface LlmBriefCapabilityOptions {
  readonly artifactDir: string;
  readonly defaultModel?: string;
  readonly systemPrompt?: string;
  readonly requestTimeoutMs?: number;
  /**
   * 推荐：为每次 execute 步骤创建单次一次性 TCB Local LLM Proxy 会话，
   * 调用结束时在 finally 中自动 close()。
   */
  readonly proxyFactory?: (claim: Claim) => Promise<ProxySessionHandle>;
  /**
   * 可选：连接宿主机 TCB 管理的已有本地回环代理端点与一次性会话 Token；
   * 必须同时提供 readTelemetry 以获取代理侧权威遥测（fail-closed）。
   */
  readonly proxyEndpoint?: string;
  readonly sessionToken?: string;
  readonly readTelemetry?: () => ProxyTelemetry;
  /**
   * 可选：Dev Archive 根目录。配置后在 verify 通过时自动回流脱敏后的业务执行摘要，
   * 仅写入 dev/ 分舱，绝不触碰 _restricted/。
   */
  readonly devArchiveRoot?: string;
  readonly archiveSecrets?: readonly string[];
  readonly now?: () => string;
}

const checksum = Type.String({ pattern: '^[a-f0-9]{64}$' });

const prepareOutputSchema = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  context: Type.String({ minLength: 0, maxLength: MAX_CONTEXT_CHARS }),
  maxTokens: Type.Integer({ minimum: MIN_MAX_TOKENS, maximum: MAX_MAX_TOKENS }),
  model: Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS }),
  inputSha256: checksum,
  promptChars: Type.Integer({ minimum: 1, maximum: MAX_PROMPT_CHARS }),
  contextChars: Type.Integer({ minimum: 0, maximum: MAX_CONTEXT_CHARS }),
  truncated: Type.Literal(false),
}, { additionalProperties: false });

const usageOutputSchema = Type.Object({
  uncachedInputTokens: Type.Integer({ minimum: 0 }),
  cachedInputTokens: Type.Integer({ minimum: 0 }),
  outputTokens: Type.Integer({ minimum: 0 }),
  totalTokens: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

const executeOutputSchema = Type.Object({
  content: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1, maxLength: MAX_MODEL_CHARS }),
  usage: usageOutputSchema,
  effectiveCost: Type.Number({ minimum: 0 }),
  telemetryValid: Type.Literal(true),
  latencyMs: Type.Number({ minimum: 0 }),
}, { additionalProperties: false });

type PrepareOutput = Static<typeof prepareOutputSchema>;
type ExecuteOutput = Static<typeof executeOutputSchema>;

const REDACTED = '[REDACTED]';
const EXTRA_POSTGRES_URL = /postgres(?:ql)?:\/\/[^\s"'<>]+/gi;
const EXTRA_BEARER_TOKEN = /Bearer\s+[^\s"'`,;)}\]]+/gi;
const EXTRA_SK_KEY = /\bsk-[A-Za-z0-9._-]+/gi;

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) {
        entries.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
      }
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 严格领域解析：与 HTTP 边界 `acceptsLlmBriefInput` 共享同一套校验规则。
 * 不做静默截断，超出上限或含空白 prompt / 非法 maxTokens 一律直接拒收。
 */
export function parseLlmBriefInput(input: unknown): ParsedLlmBriefInput {
  if (!isPlainRecord(input)) {
    throw new Error('LLM 摘要输入必须是 JSON 对象。');
  }
  const rawPrompt = input.prompt;
  if (typeof rawPrompt !== 'string') {
    throw new Error('prompt 必须是字符串。');
  }
  if (rawPrompt.includes('\0')) {
    throw new Error('prompt 不允许包含空字节。');
  }
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`prompt 长度不能超过 ${MAX_PROMPT_CHARS} 字符（禁止静默截断）。`);
  }
  const prompt = normalizeNewlines(rawPrompt).trim();
  if (prompt.length < 1) {
    throw new Error('prompt 不能为空或仅包含空白字符。');
  }

  let context = '';
  if (input.context !== undefined) {
    if (typeof input.context !== 'string') {
      throw new Error('context 必须是字符串。');
    }
    if (input.context.includes('\0')) {
      throw new Error('context 不允许包含空字节。');
    }
    if (input.context.length > MAX_CONTEXT_CHARS) {
      throw new Error(`context 长度不能超过 ${MAX_CONTEXT_CHARS} 字符（禁止静默截断）。`);
    }
    context = normalizeNewlines(input.context).trim();
  }

  let maxTokens = DEFAULT_LLM_BRIEF_MAX_TOKENS;
  if (input.maxTokens !== undefined) {
    if (
      typeof input.maxTokens !== 'number' ||
      !Number.isSafeInteger(input.maxTokens) ||
      input.maxTokens < MIN_MAX_TOKENS ||
      input.maxTokens > MAX_MAX_TOKENS
    ) {
      throw new Error(`maxTokens 必须是 ${MIN_MAX_TOKENS} 至 ${MAX_MAX_TOKENS} 之间的整数。`);
    }
    maxTokens = input.maxTokens;
  }

  let model: string | undefined;
  if (input.model !== undefined) {
    if (typeof input.model !== 'string') {
      throw new Error('model 必须是字符串。');
    }
    if (input.model.includes('\0')) {
      throw new Error('model 不允许包含空字节。');
    }
    if (input.model.length > MAX_MODEL_CHARS) {
      throw new Error(`model 长度不能超过 ${MAX_MODEL_CHARS} 字符。`);
    }
    const normalizedModel = input.model.trim();
    if (normalizedModel.length < 1) {
      throw new Error('model 不能为空或仅包含空白字符。');
    }
    model = normalizedModel;
  }

  // 与 TypeBox Schema 对齐（含 additionalProperties: false）
  if (!Check(llmBriefInput, input)) {
    throw new Error('LLM 摘要输入包含未声明字段或不符合 Schema 约束。');
  }

  const canonicalPayload: JsonObject = {
    context,
    maxTokens,
    ...(model !== undefined ? { model } : {}),
    prompt,
  };
  const inputSha256 = createHash('sha256')
    .update(canonicalJson(canonicalPayload), 'utf8')
    .digest('hex');

  return {
    prompt,
    context,
    maxTokens,
    ...(model !== undefined ? { model } : {}),
    inputSha256,
  };
}

/**
 * 供 HTTP 派单/重规划边界复用的纯校验入口，与 Worker 内部 `parseLlmBriefInput` 完全一致。
 */
export function acceptsLlmBriefInput(input: unknown): boolean {
  if (!Check(llmBriefInput, input)) return false;
  try {
    parseLlmBriefInput(input);
    return true;
  } catch {
    return false;
  }
}

export function llmBriefWorkflow(): Workflow {
  return {
    key: LLM_BRIEF_WORKFLOW_ID,
    steps: [
      { key: 'prepare', capability: 'local.llm-brief.prepare', needs: [] },
      { key: 'execute', capability: 'local.llm-brief.execute', needs: ['prepare'] },
      { key: 'verify', capability: 'local.llm-brief.verify', needs: ['prepare', 'execute'] },
    ],
    deliveryStep: 'verify',
  };
}

function assertLoopbackProxyUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('TCB Local LLM Proxy 地址无效。');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('TCB Local LLM Proxy 仅允许本机 HTTP 回环协议。');
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error('禁止绕过 TCB Local LLM Proxy 直连非回环上游地址。');
  }
  return parsed;
}

interface ProxyHttpResponse {
  readonly status: number;
  readonly body: unknown;
  readonly rawText: string;
}

// 纯 node:http 调用本地回环代理，避免 undici bad-port 与残留 keep-alive 连接。
function postProxyChatCompletion(
  proxyEndpoint: string,
  sessionToken: string,
  payloadBody: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ProxyHttpResponse> {
  const baseUrl = assertLoopbackProxyUrl(proxyEndpoint);
  if (typeof sessionToken !== 'string' || sessionToken.trim() === '') {
    throw new Error('TCB Local LLM Proxy 缺少一次性会话 Token。');
  }
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const targetUrl = new URL(`${basePath}/v1/chat/completions`, baseUrl.origin);
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  if (effectiveSignal.aborted) {
    return Promise.reject(
      effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error('LLM 代理请求已取消。'),
    );
  }

  return new Promise<ProxyHttpResponse>((resolveCall, rejectCall) => {
    const payload = Buffer.from(JSON.stringify(payloadBody), 'utf8');
    let settled = false;

    const cleanup = () => {
      effectiveSignal.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value: ProxyHttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveCall(value);
    };
    const finishReject = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectCall(reason);
    };

    const req = httpRequest(
      targetUrl,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sessionToken}`,
          'content-type': 'application/json',
          'content-length': String(payload.length),
          connection: 'close',
        },
      },
      incoming => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('error', finishReject);
        incoming.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let body: unknown = undefined;
          if (rawText.trim() !== '') {
            try {
              body = JSON.parse(rawText);
            } catch {
              body = undefined;
            }
          }
          finishResolve({
            status: incoming.statusCode ?? 0,
            body,
            rawText,
          });
        });
      },
    );

    const onAbort = () => {
      const abortError = effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new Error('LLM 代理请求已取消或超时。');
      req.destroy(abortError);
      finishReject(abortError);
    };

    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    req.on('error', finishReject);
    req.end(payload);
  });
}

function extractChatCompletion(body: unknown): { readonly content: string; readonly model?: string } {
  if (!isPlainRecord(body)) {
    throw new Error('TCB LLM Proxy 返回的响应不是有效的 JSON 对象。');
  }
  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('LLM 响应缺少 choices 字段。');
  }
  const first = choices[0];
  if (!isPlainRecord(first) || !isPlainRecord(first.message)) {
    throw new Error('LLM 响应 choices[0] 缺少 message 对象。');
  }
  const rawContent = first.message.content;
  let contentText: string | undefined;
  if (typeof rawContent === 'string') {
    contentText = rawContent;
  } else if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const part of rawContent) {
      if (isPlainRecord(part) && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) contentText = parts.join('');
  }
  if (contentText === undefined || contentText.trim().length === 0) {
    throw new Error('LLM 响应内容为空，拒绝产出空交付物。');
  }
  const rawModel = body.model;
  const model = typeof rawModel === 'string' && rawModel.trim().length > 0 && rawModel.trim().length <= MAX_MODEL_CHARS
    ? rawModel.trim()
    : undefined;
  return {
    content: normalizeNewlines(contentText).trim(),
    ...(model !== undefined ? { model } : {}),
  };
}

function readProxyErrorTag(body: unknown): string {
  if (isPlainRecord(body) && typeof body.error === 'string' && body.error.trim() !== '') {
    return body.error.trim();
  }
  if (isPlainRecord(body) && isPlainRecord(body.error) && typeof body.error.message === 'string') {
    return body.error.message.trim();
  }
  return 'unknown_error';
}

function renderBriefArtifact(prepared: PrepareOutput, executed: ExecuteOutput): string {
  const ordered: JsonObject = {
    content: executed.content,
    effectiveCost: executed.effectiveCost,
    inputSha256: prepared.inputSha256,
    latencyMs: executed.latencyMs,
    model: executed.model,
    schema: 'llm-brief-v1',
    telemetryValid: true,
    usage: {
      cachedInputTokens: executed.usage.cachedInputTokens,
      outputTokens: executed.usage.outputTokens,
      totalTokens: executed.usage.totalTokens,
      uncachedInputTokens: executed.usage.uncachedInputTokens,
    },
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

// 原子落盘：先写临时文件并 fsync，再 hard link 到目标路径。同内容幂等复用，异内容拒绝覆盖。
async function materialize(path: string, content: string, signal: AbortSignal): Promise<void> {
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) {
      throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
    }
    return;
  }
  const dir = dirname(path);
  const stagedDir = await mkdtemp(join(dir, '.llm-brief-'));
  const staged = join(stagedDir, 'brief.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await link(staged, path).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  if (await readFile(path, 'utf8') !== content) {
    throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
  }
}

function sanitizeBusinessText(input: string, extraSecrets?: readonly string[]): string {
  const base = sanitizeArchiveText(input, extraSecrets);
  return base
    .replace(EXTRA_POSTGRES_URL, REDACTED)
    .replace(EXTRA_BEARER_TOKEN, REDACTED)
    .replace(EXTRA_SK_KEY, REDACTED);
}

function sanitizeBusinessExcerpt(input: string, extraSecrets?: readonly string[]): string {
  // 先彻底脱敏再裁剪，防止敏感凭据跨截断边界残留片段。
  const cleaned = sanitizeBusinessText(input, extraSecrets);
  if (cleaned.length <= MAX_TRACE_EXCERPT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_TRACE_EXCERPT_CHARS)}...[TRUNCATED]`;
}

function deriveSafeRunId(trace: BusinessLlmTraceInput): string {
  if (trace.runId !== undefined) return trace.runId;
  const raw = `biz-${trace.taskId}-v${trace.version}-${trace.stepId.slice(0, 8)}`;
  return raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 180);
}

/**
 * 将业务侧受控 LLM 执行摘要脱敏后写入 Dev Archive（`dev/` 分舱），
 * 严禁写入任何 Token / API Key / 数据库连接串，也绝不触碰 `_restricted/`。
 */
export async function exportSanitizedBusinessTrace(
  archiveRoot: string,
  trace: BusinessLlmTraceInput,
): Promise<string> {
  if (typeof archiveRoot !== 'string' || archiveRoot.trim() === '') {
    throw new Error('Dev Archive 根目录不能为空。');
  }
  const extraSecrets = (trace.secrets ?? []).filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  const runId = deriveSafeRunId(trace);

  const payload: Record<string, unknown> = {
    schema: 'aap-business-llm-trace-v1',
    track: 'business',
    workflow: trace.workflow ?? LLM_BRIEF_WORKFLOW_ID,
    taskId: trace.taskId,
    version: trace.version,
    stepId: trace.stepId,
    status: trace.status,
    model: sanitizeBusinessText(trace.model, extraSecrets),
    inputSha256: trace.inputSha256,
    telemetryValid: trace.telemetryValid,
    at: trace.at ?? new Date().toISOString(),
    ...(trace.promptExcerpt !== undefined
      ? { promptExcerpt: sanitizeBusinessExcerpt(trace.promptExcerpt, extraSecrets) }
      : {}),
    ...(trace.contextExcerpt !== undefined
      ? { contextExcerpt: sanitizeBusinessExcerpt(trace.contextExcerpt, extraSecrets) }
      : {}),
    ...(trace.outputExcerpt !== undefined
      ? { outputExcerpt: sanitizeBusinessExcerpt(trace.outputExcerpt, extraSecrets) }
      : {}),
    ...(trace.error !== undefined
      ? { error: sanitizeBusinessExcerpt(trace.error, extraSecrets) }
      : {}),
    ...(trace.artifactId !== undefined ? { artifactId: trace.artifactId } : {}),
    ...(trace.artifactSha256 !== undefined ? { artifactSha256: trace.artifactSha256 } : {}),
    ...(trace.bytes !== undefined ? { bytes: trace.bytes } : {}),
    ...(trace.usage !== undefined
      ? {
          usage: {
            uncachedInputTokens: trace.usage.uncachedInputTokens,
            cachedInputTokens: trace.usage.cachedInputTokens,
            outputTokens: trace.usage.outputTokens,
            totalTokens: trace.usage.totalTokens,
          },
        }
      : {}),
    ...(trace.effectiveCost !== undefined ? { effectiveCost: trace.effectiveCost } : {}),
    ...(trace.latencyMs !== undefined ? { latencyMs: trace.latencyMs } : {}),
  };

  const sanitizedPayload = sanitizeArchiveObject(payload, extraSecrets);
  const archive = createRsiArchive(
    archiveRoot,
    extraSecrets.length > 0 ? { secrets: extraSecrets } : {},
  );
  return archive.writeDevTrace(runId, sanitizedPayload);
}

interface ResolvedProxySession {
  readonly endpoint: string;
  readonly sessionToken: string;
  readTelemetry(): ProxyTelemetry;
  close(): Promise<void>;
}

async function acquireProxySession(
  options: LlmBriefCapabilityOptions,
  claim: Claim,
): Promise<ResolvedProxySession> {
  if (options.proxyFactory) {
    const handle = await options.proxyFactory(claim);
    assertLoopbackProxyUrl(handle.url);
    return {
      endpoint: handle.url,
      sessionToken: handle.sessionToken,
      readTelemetry: () => handle.telemetry(),
      close: () => handle.close(),
    };
  }
  if (options.proxyEndpoint !== undefined && options.sessionToken !== undefined) {
    assertLoopbackProxyUrl(options.proxyEndpoint);
    if (!options.readTelemetry) {
      throw new Error('复用 TCB Local LLM Proxy 必须提供 readTelemetry，拒绝无权威遥测放行。');
    }
    const readTelemetry = options.readTelemetry;
    return {
      endpoint: options.proxyEndpoint,
      sessionToken: options.sessionToken,
      readTelemetry,
      close: async () => undefined,
    };
  }
  throw new Error(
    '未配置 TCB Local LLM Proxy（需要 proxyFactory 或 proxyEndpoint + sessionToken + readTelemetry），禁止绕过代理直连上游。',
  );
}

function validatePreparedUpstream(claim: Claim, parsed: ParsedLlmBriefInput, defaultModel: string): PrepareOutput {
  const upstream = claim.upstreams.prepare?.output;
  const expectedModel = parsed.model ?? defaultModel;
  if (
    !Check(prepareOutputSchema, upstream) ||
    upstream.inputSha256 !== parsed.inputSha256 ||
    upstream.prompt !== parsed.prompt ||
    upstream.context !== parsed.context ||
    upstream.maxTokens !== parsed.maxTokens ||
    upstream.model !== expectedModel ||
    upstream.promptChars !== parsed.prompt.length ||
    upstream.contextChars !== parsed.context.length
  ) {
    throw new Error('下游步骤需要与冻结输入一致的完整 prepare 回执。');
  }
  return upstream;
}

export function llmBriefCapabilities(options: LlmBriefCapabilityOptions): Map<string, Capability> {
  if (typeof options.artifactDir !== 'string' || options.artifactDir.trim() === '') {
    throw new Error('artifactDir 必须是非空目录路径。');
  }
  const dir = resolve(options.artifactDir);
  const defaultModel = (options.defaultModel ?? DEFAULT_LLM_BRIEF_MODEL).trim();
  if (defaultModel.length < 1 || defaultModel.length > MAX_MODEL_CHARS) {
    throw new Error(`默认模型名长度必须在 1 至 ${MAX_MODEL_CHARS} 字符之间。`);
  }
  const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100) {
    throw new Error('requestTimeoutMs 必须是不小于 100 的有限毫秒数。');
  }

  const prepare: Capability = async claim => {
    const parsed = parseLlmBriefInput(claim.input);
    const model = parsed.model ?? defaultModel;
    return {
      prompt: parsed.prompt,
      context: parsed.context,
      maxTokens: parsed.maxTokens,
      model,
      inputSha256: parsed.inputSha256,
      promptChars: parsed.prompt.length,
      contextChars: parsed.context.length,
      truncated: false,
    };
  };

  const execute: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLlmBriefInput(claim.input);
    const prepared = validatePreparedUpstream(claim, parsed, defaultModel);

    const session = await acquireProxySession(options, claim);
    try {
      const before = session.readTelemetry();
      if (before.revoked) {
        throw new Error('TCB Local LLM Proxy 会话已吊销，拒绝执行。');
      }
      if (!before.telemetryValid) {
        throw new Error('TCB Local LLM Proxy 遥测状态已失效，强制 fail-closed 拒绝执行。');
      }

      const userContent = prepared.context.length > 0
        ? `${prepared.prompt}\n\nContext:\n${prepared.context}`
        : prepared.prompt;
      const requestBody: Record<string, unknown> = {
        model: prepared.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        max_tokens: prepared.maxTokens,
        temperature: 0,
      };

      const started = Date.now();
      const response = await postProxyChatCompletion(
        session.endpoint,
        session.sessionToken,
        requestBody,
        signal,
        timeoutMs,
      );
      const latencyMs = Math.max(0, Date.now() - started);
      const after = session.readTelemetry();

      if (response.status === 429) {
        throw new Error(
          `TCB Local LLM Proxy 预算熔断拦截（HTTP 429: ${readProxyErrorTag(response.body)}），拒绝继续执行。`,
        );
      }
      if (response.status === 403) {
        throw new Error(
          `TCB Local LLM Proxy 拒绝请求（HTTP 403: ${readProxyErrorTag(response.body)}）。`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(
          `TCB Local LLM Proxy 调用失败（HTTP ${response.status}: ${readProxyErrorTag(response.body)}）。`,
        );
      }

      // 强制 fail-closed：缺失权威 usage 或遥测无效时绝不产出伪造零成本结果。
      if (!after.telemetryValid) {
        throw new Error('TCB Local LLM Proxy 权威遥测无效（上游缺少权威 usage），强制 fail-closed 拒绝放行。');
      }
      if (after.budgetExceeded) {
        throw new Error('TCB Local LLM Proxy 成本预算已超限，强制拒绝放行。');
      }
      if (after.revoked) {
        throw new Error('TCB Local LLM Proxy 会话在调用期间被吊销，拒绝采纳输出。');
      }
      if (after.requests <= before.requests) {
        throw new Error('TCB Local LLM Proxy 未记录到本次请求的权威遥测，强制 fail-closed 拒绝放行。');
      }

      const uncachedInputTokens = after.uncachedInputTokens - before.uncachedInputTokens;
      const cachedInputTokens = after.cachedInputTokens - before.cachedInputTokens;
      const outputTokens = after.outputTokens - before.outputTokens;
      const rawDeltaCost = after.effectiveCost - before.effectiveCost;
      const effectiveCost = Math.round(rawDeltaCost * 1_000_000) / 1_000_000;

      if (
        !Number.isSafeInteger(uncachedInputTokens) || uncachedInputTokens < 0 ||
        !Number.isSafeInteger(cachedInputTokens) || cachedInputTokens < 0 ||
        !Number.isSafeInteger(outputTokens) || outputTokens < 0 ||
        !Number.isFinite(effectiveCost) || effectiveCost < 0
      ) {
        throw new Error('TCB Local LLM Proxy 遥测计量数据异常，强制 fail-closed 拒绝放行。');
      }

      const completion = extractChatCompletion(response.body);
      const totalTokens = uncachedInputTokens + cachedInputTokens + outputTokens;

      return {
        content: completion.content,
        model: completion.model ?? prepared.model,
        usage: {
          uncachedInputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens,
        },
        effectiveCost,
        telemetryValid: true,
        latencyMs,
      };
    } finally {
      await session.close().catch(() => undefined);
    }
  };

  const verify: Capability = async (claim, signal) => {
    signal.throwIfAborted();
    const parsed = parseLlmBriefInput(claim.input);
    const prepared = validatePreparedUpstream(claim, parsed, defaultModel);
    const executed = claim.upstreams.execute?.output;

    if (!Check(executeOutputSchema, executed)) {
      throw new Error('验收失败：execute 回执缺失、内容为空或权威遥测 telemetryValid 不为 true。');
    }
    if (executed.content.trim().length === 0) {
      throw new Error('验收失败：execute 输出内容仅为空白字符。');
    }
    const expectedTotal =
      executed.usage.uncachedInputTokens +
      executed.usage.cachedInputTokens +
      executed.usage.outputTokens;
    if (executed.usage.totalTokens !== expectedTotal) {
      throw new Error('验收失败：execute usage 汇总与分项 Token 不一致。');
    }
    if (!Number.isFinite(executed.effectiveCost) || executed.effectiveCost < 0) {
      throw new Error('验收失败：effectiveCost 非法。');
    }

    await mkdir(dir, { recursive: true });
    const artifactId = claim.stepId;
    const outputPath = join(dir, artifactName(artifactId, 'json'));
    const rendered = renderBriefArtifact(prepared, executed);
    await materialize(outputPath, rendered, signal);

    const sha256 = await fileSha256(outputPath, signal);
    const bytes = (await stat(outputPath)).size;
    if (bytes < 1) {
      throw new Error('验收失败：落盘产物为空文件。');
    }

    if (options.devArchiveRoot) {
      const secrets: string[] = [...(options.archiveSecrets ?? [])];
      if (options.sessionToken) secrets.push(options.sessionToken);
      await exportSanitizedBusinessTrace(options.devArchiveRoot, {
        taskId: claim.taskId,
        version: claim.version,
        stepId: claim.stepId,
        workflow: LLM_BRIEF_WORKFLOW_ID,
        status: 'succeeded',
        model: executed.model,
        promptExcerpt: prepared.prompt,
        ...(prepared.context.length > 0 ? { contextExcerpt: prepared.context } : {}),
        outputExcerpt: executed.content,
        inputSha256: prepared.inputSha256,
        artifactId,
        artifactSha256: sha256,
        bytes,
        usage: {
          uncachedInputTokens: executed.usage.uncachedInputTokens,
          cachedInputTokens: executed.usage.cachedInputTokens,
          outputTokens: executed.usage.outputTokens,
          totalTokens: executed.usage.totalTokens,
        },
        effectiveCost: executed.effectiveCost,
        latencyMs: executed.latencyMs,
        telemetryValid: true,
        at: options.now ? options.now() : new Date().toISOString(),
        ...(secrets.length > 0 ? { secrets } : {}),
      });
    }

    return {
      artifactId,
      sha256,
      bytes,
      model: executed.model,
      effectiveCost: executed.effectiveCost,
      inputSha256: prepared.inputSha256,
      telemetryValid: true,
    };
  };

  return new Map<string, Capability>([
    ['local.llm-brief.prepare', prepare],
    ['local.llm-brief.execute', execute],
    ['local.llm-brief.verify', verify],
  ]);
}
