#!/usr/bin/env node
/**
 * KR3.4 CI/CD 速度与 Harness 可信效率：只读基线采集器。
 *
 * 仅使用 Node 内置模块；通过系统 `gh api` 发起只读 GET 请求。
 * 不打印、不落盘任何 token；不调用付费服务；不写 GitHub。
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export const DEFAULT_REPO = '5102a/AgentAutomationPlatform';
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;
export const DEFAULT_CONCURRENCY = 6;
export const API_VERSION = '2022-11-28';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'];
const GH_TIMEOUT_MS = 120_000;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export function sanitizeErrorText(value) {
  return String(value ?? '')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, 'Bearer [REDACTED]')
    .replace(/\b((?:[A-Z0-9_]*TOKEN|authorization))\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, 1200);
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function rate(numerator, denominator) {
  return denominator > 0 ? round(numerator / denominator, 6) : null;
}

export function diffMs(start, end) {
  if (!start || !end) return null;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return endMs - startMs;
}

export function percentileNearestRank(values, percentile) {
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new RangeError('percentile must be between 0 and 100');
  }
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

export function summarizeDurations(values) {
  const finite = values.filter(value => Number.isFinite(value) && value >= 0);
  if (finite.length === 0) {
    return { sampleCount: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null, meanMs: null };
  }
  const sum = finite.reduce((total, value) => total + value, 0);
  return {
    sampleCount: finite.length,
    minMs: Math.min(...finite),
    p50Ms: percentileNearestRank(finite, 50),
    p95Ms: percentileNearestRank(finite, 95),
    maxMs: Math.max(...finite),
    meanMs: Math.round(sum / finite.length),
  };
}

export function summarizeOutcomes(samples) {
  const conclusions = {};
  for (const sample of samples) {
    const conclusion = sample?.conclusion ?? 'unknown';
    conclusions[conclusion] = (conclusions[conclusion] ?? 0) + 1;
  }
  const count = conclusion => conclusions[conclusion] ?? 0;
  const sampleCount = samples.length;
  const successCount = count('success');
  const failureCount = count('failure');
  const cancelledCount = count('cancelled');
  const skippedCount = count('skipped');
  const timedOutCount = count('timed_out');
  const otherCount = sampleCount - successCount - failureCount - cancelledCount - skippedCount;
  const outcomeDenominator = sampleCount - skippedCount;
  return {
    sampleCount,
    successCount,
    failureCount,
    cancelledCount,
    skippedCount,
    timedOutCount,
    otherCount,
    outcomeDenominator,
    successRate: rate(successCount, outcomeDenominator),
    failureRate: rate(failureCount, outcomeDenominator),
    cancelledRate: rate(cancelledCount, outcomeDenominator),
    otherRate: rate(otherCount, outcomeDenominator),
    skippedRate: rate(skippedCount, sampleCount),
    conclusions: Object.fromEntries(Object.entries(conclusions).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function stripInlineComment(value) {
  let quote = null;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && char === '\\') {
        escaped = true;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/.test(value[index - 1]))) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value.trimEnd();
}

function splitMappingEntry(text) {
  if (!text) return null;
  if (text[0] === '"' || text[0] === "'") {
    const quote = text[0];
    let escaped = false;
    let index = 1;
    for (; index < text.length; index += 1) {
      const char = text[index];
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && char === '\\') {
        escaped = true;
        continue;
      }
      if (char === quote) break;
    }
    if (index >= text.length || text[index + 1] !== ':') return null;
    const key = parseScalar(text.slice(0, index + 1));
    const value = text.slice(index + 2).trimStart();
    return { key: String(key), value };
  }
  const match = /^([A-Za-z0-9_.-]+)\s*:(?:\s+|$)/.exec(text);
  if (!match) return null;
  return { key: match[1], value: text.slice(match[0].length).trimStart() };
}

function splitFlow(text) {
  const parts = [];
  let current = '';
  let quote = null;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"' && index + 1 < text.length) {
        current += text[index + 1];
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[' || char === '{') depth += 1;
    if (char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(raw) {
  const value = raw.trim();
  if (!value) return null;
  if (/^&[A-Za-z0-9_-]+$/.test(value)) return null;
  if (value.startsWith('*')) return value;
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitFlow(value.slice(1, -1)).map(parseScalar);
  }
  if (value.startsWith('{') && value.endsWith('}')) return value;
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function tokenizeYaml(source) {
  const rawLines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const tokens = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    if (!raw.trim() || /^\s*#/.test(raw) || /^\s*---\s*$/.test(raw)) continue;
    const indent = /^ */.exec(raw)[0].length;
    const content = raw.slice(indent);
    const entry = splitMappingEntry(content);
    const indicator = entry ? stripInlineComment(entry.value).trim() : null;
    if (entry && /^[|>][+-]?\d*$/.test(indicator ?? '')) {
      const blockLines = [];
      let cursor = index + 1;
      let minIndent = Number.POSITIVE_INFINITY;
      for (; cursor < rawLines.length; cursor += 1) {
        const line = rawLines[cursor];
        if (!line.trim()) {
          blockLines.push('');
          continue;
        }
        const lineIndent = /^ */.exec(line)[0].length;
        if (lineIndent <= indent) break;
        minIndent = Math.min(minIndent, lineIndent);
        blockLines.push(line);
      }
      const dedented = blockLines.map(line => (line.trim() ? line.slice(Number.isFinite(minIndent) ? minIndent : 0) : ''));
      while (dedented.length && dedented[dedented.length - 1] === '') dedented.pop();
      let blockValue;
      if (indicator.startsWith('>')) {
        blockValue = '';
        for (const line of dedented) {
          const trimmed = line.trim();
          if (!trimmed) blockValue += '\n';
          else {
            if (blockValue && !blockValue.endsWith('\n')) blockValue += ' ';
            blockValue += trimmed;
          }
        }
      } else {
        blockValue = dedented.join('\n');
      }
      tokens.push({ indent, content: `${entry.key}: ${JSON.stringify(blockValue)}` });
      index = cursor - 1;
      continue;
    }
    tokens.push({ indent, content: stripInlineComment(content) });
  }
  return tokens;
}

function parseYamlSubset(source) {
  const tokens = tokenizeYaml(source);
  let cursor = 0;
  const anchors = new Map();

  function anchorName(rawValue) {
    const match = /^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(rawValue ?? '');
    return match ? { name: match[1], remainder: match[2] ?? '' } : null;
  }

  function parseBlock(indent) {
    if (cursor >= tokens.length) return null;
    return tokens[cursor].content.startsWith('-') ? parseSequence(indent) : parseMapping(indent);
  }

  function parseValue(rawValue, indent) {
    const trimmed = rawValue.trim();
    if (/^\*[A-Za-z0-9_-]+$/.test(trimmed)) return anchors.get(trimmed.slice(1)) ?? trimmed;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return splitFlow(trimmed.slice(1, -1)).map(item => parseValue(item, indent));
    }
    return parseScalar(trimmed);
  }

  function parseMappingEntryInto(target, entry, indent) {
    let rawValue = entry.value;
    const anchor = anchorName(rawValue);
    if (anchor) rawValue = anchor.remainder;
    let value;
    if (!rawValue) {
      if (cursor < tokens.length && tokens[cursor].indent > indent) {
        value = parseBlock(tokens[cursor].indent);
      } else {
        value = null;
      }
      if (anchor) anchors.set(anchor.name, value);
      target[entry.key] = value;
      return;
    }
    value = parseValue(rawValue, indent);
    if (anchor) anchors.set(anchor.name, value);
    target[entry.key] = value;
  }

  function parseMapping(indent) {
    const target = {};
    while (cursor < tokens.length && tokens[cursor].indent === indent && !tokens[cursor].content.startsWith('-')) {
      const entry = splitMappingEntry(tokens[cursor].content);
      cursor += 1;
      if (!entry) continue;
      parseMappingEntryInto(target, entry, indent);
    }
    return target;
  }

  function parseSequence(indent) {
    const target = [];
    while (cursor < tokens.length && tokens[cursor].indent === indent && tokens[cursor].content.startsWith('-')) {
      const content = tokens[cursor].content;
      const afterDash = content.slice(1);
      const rest = afterDash.trimStart();
      const keyIndent = indent + 1 + (afterDash.length - rest.length);
      cursor += 1;
      if (!rest) {
        target.push(cursor < tokens.length && tokens[cursor].indent > indent ? parseBlock(tokens[cursor].indent) : null);
        continue;
      }
      const anchor = anchorName(rest);
      if (anchor) {
        const value = anchor.remainder
          ? parseValue(anchor.remainder, indent)
          : cursor < tokens.length && tokens[cursor].indent > indent ? parseBlock(tokens[cursor].indent) : null;
        anchors.set(anchor.name, value);
        target.push(value);
        continue;
      }
      if (/^\*[A-Za-z0-9_-]+$/.test(rest)) {
        target.push(anchors.get(rest.slice(1)) ?? rest);
        continue;
      }
      const entry = splitMappingEntry(rest);
      if (!entry) {
        target.push(parseValue(rest, indent));
        continue;
      }
      const item = {};
      parseMappingEntryInto(item, entry, keyIndent);
      while (cursor < tokens.length && tokens[cursor].indent === keyIndent && !tokens[cursor].content.startsWith('-')) {
        const nextEntry = splitMappingEntry(tokens[cursor].content);
        cursor += 1;
        if (nextEntry) parseMappingEntryInto(item, nextEntry, keyIndent);
      }
      target.push(item);
    }
    return target;
  }

  if (tokens.length === 0) return {};
  const result = parseBlock(tokens[0].indent);
  return result && typeof result === 'object' ? result : {};
}

function asArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeWorkflowPath(path) {
  if (!path) return null;
  const value = String(path);
  const at = value.indexOf('@');
  return (at >= 0 ? value.slice(0, at) : value).replace(/\\/g, '/');
}

export function parseWorkflowDefinition(file, source) {
  const parsed = parseYamlSubset(source);
  const rawJobs = parsed.jobs && typeof parsed.jobs === 'object' && !Array.isArray(parsed.jobs) ? parsed.jobs : {};
  const jobs = Object.entries(rawJobs).map(([id, definition]) => {
    const job = definition && typeof definition === 'object' && !Array.isArray(definition) ? definition : {};
    const steps = Array.isArray(job.steps)
      ? job.steps.map((step, index) => {
          if (typeof step !== 'object' || step === null || Array.isArray(step)) {
            return { index, name: null, uses: null, if: null, hasRun: false, alias: typeof step === 'string' ? step : null };
          }
          return {
            index,
            name: step.name ?? null,
            uses: step.uses ?? null,
            if: step.if ?? null,
            hasRun: typeof step.run === 'string' && step.run.trim().length > 0,
            alias: typeof step === 'string' && step.startsWith('*') ? step : null,
          };
        })
      : [];
    return {
      id,
      name: typeof job.name === 'string' && job.name.trim() ? job.name : id,
      runsOn: asArray(job['runs-on']),
      needs: asArray(job.needs),
      if: job.if ?? null,
      timeoutMinutes: typeof job['timeout-minutes'] === 'number' ? job['timeout-minutes'] : null,
      uses: job.uses ?? null,
      environment: job.environment ?? null,
      permissions: job.permissions ?? null,
      strategy: job.strategy ?? null,
      stepCount: steps.length,
      steps,
    };
  });
  const on = parsed.on;
  const events = typeof on === 'string'
    ? [on]
    : on && typeof on === 'object' && !Array.isArray(on)
      ? Object.keys(on)
      : Array.isArray(on)
        ? on.map(String)
        : [];
  return {
    file: file.replace(/\\/g, '/'),
    name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : file.replace(/\\/g, '/').split('/').pop(),
    runName: parsed['run-name'] ?? null,
    events,
    permissions: parsed.permissions ?? null,
    concurrency: parsed.concurrency ?? null,
    jobCount: jobs.length,
    jobs,
  };
}

export async function loadWorkflowDefinitions({ repoRoot = DEFAULT_ROOT, apiWorkflows = [] } = {}) {
  const directory = join(repoRoot, '.github', 'workflows');
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter(entry => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map(entry => entry.name)
    .sort();
  const apiByPath = new Map();
  for (const workflow of apiWorkflows) {
    const normalized = normalizeWorkflowPath(workflow.path);
    if (normalized) apiByPath.set(normalized, workflow);
  }
  const workflows = [];
  for (const name of files) {
    const absolute = join(directory, name);
    const relativePath = relative(repoRoot, absolute).replace(/\\/g, '/');
    const source = await readFile(absolute, 'utf8');
    const definition = parseWorkflowDefinition(relativePath, source);
    const api = apiByPath.get(relativePath) ?? null;
    workflows.push({
      ...definition,
      api: api ? {
        id: api.id ?? null,
        name: api.name ?? null,
        path: api.path ?? null,
        state: api.state ?? null,
      } : null,
    });
  }
  return {
    source: '.github/workflows',
    workflowCount: workflows.length,
    jobCount: workflows.reduce((total, workflow) => total + workflow.jobCount, 0),
    workflows,
  };
}

export function parseLinkHeader(value) {
  const links = {};
  if (!value) return links;
  const pattern = /<([^>]+)>;\s*rel="([^"]+)"/g;
  for (const match of String(value).matchAll(pattern)) {
    links[match[2]] = match[1];
  }
  return links;
}

function pageFromUrl(url) {
  if (!url) return null;
  try {
    const page = new URL(url).searchParams.get('page');
    return page && /^\d+$/.test(page) ? Number(page) : null;
  } catch {
    const match = /[?&]page=(\d+)/.exec(url);
    return match ? Number(match[1]) : null;
  }
}

function headerMap(lines) {
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return headers;
}

export function parseIncludedResponse(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '');
  const separator = /\r?\n\r?\n/.exec(text);
  let headerText = '';
  let bodyText = text;
  if (separator) {
    headerText = text.slice(0, separator.index);
    bodyText = text.slice(separator.index + separator[0].length);
  }
  const lines = headerText.split(/\r?\n/);
  const statusLine = [...lines].reverse().find(line => /^HTTP\/\d/.test(line.trim()));
  const statusMatch = statusLine ? /^HTTP\/[\d.]+\s+(\d{3})/.exec(statusLine.trim()) : null;
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const headers = headerMap(lines);
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch (error) {
    throw new Error(`gh api 返回的 JSON 无法解析：${sanitizeErrorText(error.message)}`);
  }
  return { status, headers, body, link: parseLinkHeader(headers.link) };
}

function normalizeRateLimit(source) {
  if (!source) return null;
  const limit = Number(source.limit);
  const used = Number(source.used);
  const remaining = Number(source.remaining);
  const reset = Number(source.reset);
  const normalizeNumber = value => (Number.isFinite(value) ? value : null);
  return {
    limit: normalizeNumber(limit),
    used: normalizeNumber(used),
    remaining: normalizeNumber(remaining),
    resource: source.resource ?? null,
    resetEpochSeconds: normalizeNumber(reset),
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
  };
}

function rateLimitFromHeaders(headers) {
  if (!headers) return null;
  const limit = Number(headers['x-ratelimit-limit']);
  const remaining = Number(headers['x-ratelimit-remaining']);
  if (!Number.isFinite(limit) && !Number.isFinite(remaining)) return null;
  return normalizeRateLimit({
    limit: headers['x-ratelimit-limit'],
    used: headers['x-ratelimit-used'],
    remaining: headers['x-ratelimit-remaining'],
    reset: headers['x-ratelimit-reset'],
    resource: headers['x-ratelimit-resource'],
  });
}

function returnedCount(body) {
  if (Array.isArray(body?.workflow_runs)) return body.workflow_runs.length;
  if (Array.isArray(body?.jobs)) return body.jobs.length;
  if (Array.isArray(body?.workflows)) return body.workflows.length;
  return null;
}

function runGh(args, { env, timeoutMs = GH_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const binary = process.env.AAP_OKR_GH_BIN || (process.platform === 'win32' ? 'gh.exe' : 'gh');
    let child;
    try {
      child = spawn(binary, args, {
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      rejectPromise(new Error(`无法启动 gh：${sanitizeErrorText(error.message)}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(rejectPromise, new Error(`gh api 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        child.kill();
        finish(rejectPromise, new Error('gh api 输出超过上限'));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', error => finish(rejectPromise, new Error(`无法启动 gh：${sanitizeErrorText(error.message)}`)));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        finish(resolvePromise, { stdout, stderr, exitCode: code });
        return;
      }
      const error = new Error(`gh api 退出码 ${code ?? signal ?? 'unknown'}：${sanitizeErrorText(stderr || stdout)}`);
      error.exitCode = code;
      error.stderr = sanitizeErrorText(stderr);
      error.stdout = sanitizeErrorText(stdout);
      finish(rejectPromise, error);
    });
  });
}

export function createGhApiClient({ noProxy = false, timeoutMs = GH_TIMEOUT_MS } = {}) {
  const requests = [];
  let sequence = 0;
  const env = { ...process.env };
  if (noProxy) {
    for (const key of PROXY_ENV_KEYS) delete env[key];
  }
  env.GH_PROMPT_DISABLED = '1';
  env.GH_PAGER = 'cat';
  env.NO_COLOR = '1';
  env.GIT_TERMINAL_PROMPT = '0';

  async function request(endpoint, options = {}) {
    const normalizedEndpoint = String(endpoint).replace(/^\/+/, '');
    const query = options.query ? new URLSearchParams(options.query).toString() : '';
    const pathWithQuery = query ? `${normalizedEndpoint}${normalizedEndpoint.includes('?') ? '&' : '?'}${query}` : normalizedEndpoint;
    const args = [
      'api',
      '--method',
      'GET',
      '--include',
      '--header',
      'Accept: application/vnd.github+json',
      '--header',
      `X-GitHub-Api-Version: ${API_VERSION}`,
      pathWithQuery,
    ];
    const requestSequence = ++sequence;
    const baseMeta = {
      sequence: requestSequence,
      purpose: options.purpose ?? 'api',
      endpoint: `GET /${normalizedEndpoint}`,
      page: options.page ?? null,
      runId: options.runId ?? null,
      attempt: options.attempt ?? null,
    };
    try {
      const { stdout } = await runGh(args, { env, timeoutMs });
      const parsed = parseIncludedResponse(stdout);
      const rateLimit = rateLimitFromHeaders(parsed.headers);
      const meta = {
        ...baseMeta,
        status: parsed.status,
        returnedCount: returnedCount(parsed.body),
        totalCount: typeof parsed.body?.total_count === 'number' ? parsed.body.total_count : null,
        link: {
          next: parsed.link.next ?? null,
          prev: parsed.link.prev ?? null,
          last: parsed.link.last ?? null,
          nextPage: pageFromUrl(parsed.link.next),
          lastPage: pageFromUrl(parsed.link.last),
        },
        rateLimit,
        requestId: parsed.headers['x-github-request-id'] ?? null,
      };
      requests.push(meta);
      return { ...parsed, meta };
    } catch (error) {
      requests.push({
        ...baseMeta,
        status: error.status ?? null,
        error: sanitizeErrorText(error.message),
      });
      throw error;
    }
  }

  return { request, requests, env: { noProxy } };
}

async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

async function fetchWorkflowRuns(client, { repo, limit, perPage }) {
  const runs = [];
  const pages = [];
  let page = 1;
  let totalCount = null;
  let nextLink = null;
  let lastLink = null;
  while (runs.length < limit && page <= Math.ceil(limit / perPage) + 2) {
    const response = await client.request(`repos/${repo}/actions/runs`, {
      purpose: 'workflow_runs',
      page,
      query: { status: 'completed', per_page: String(perPage), page: String(page) },
    });
    const body = response.body;
    if (!body || !Array.isArray(body.workflow_runs)) {
      throw new Error(`GET /repos/${repo}/actions/runs 缺少 workflow_runs 数组`);
    }
    if (typeof body.total_count === 'number') totalCount = body.total_count;
    const pageRuns = body.workflow_runs;
    pages.push({
      page,
      returnedCount: pageRuns.length,
      totalCount,
      hasNextLink: Boolean(response.link.next),
      nextPage: pageFromUrl(response.link.next),
      lastPage: pageFromUrl(response.link.last),
    });
    for (const run of pageRuns) {
      if (runs.length >= limit) break;
      runs.push(run);
    }
    nextLink = response.link.next ?? null;
    lastLink = response.link.last ?? null;
    if (!nextLink || pageRuns.length === 0) break;
    page += 1;
  }
  const hasMoreAvailable = Boolean(nextLink);
  return {
    runs,
    pagination: {
      perPage,
      limit,
      pagesFetched: pages.length,
      pages,
      fetchedCount: runs.length,
      totalCount,
      hasMoreAvailable,
      nextPage: pageFromUrl(nextLink),
      nextLink,
      lastLink,
      truncated: hasMoreAvailable || (totalCount !== null && totalCount > runs.length),
      truncationReason: hasMoreAvailable || (totalCount !== null && totalCount > runs.length)
        ? `limit=${limit}; fetched ${runs.length} of ${totalCount ?? 'unknown'} completed runs`
        : null,
    },
  };
}

async function fetchJobsPageSet(client, { repo, runId, attempt = null, perPage = 100, latest = false }) {
  const jobs = [];
  const pages = [];
  let page = 1;
  let totalCount = null;
  const endpoint = attempt === null
    ? `repos/${repo}/actions/runs/${runId}/jobs`
    : `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`;
  while (page <= 20) {
    const query = { per_page: String(perPage), page: String(page) };
    if (latest) query.filter = 'latest';
    const response = await client.request(endpoint, {
      purpose: attempt === null ? 'jobs' : 'rerun_attempt_jobs',
      runId,
      attempt,
      page,
      query,
    });
    const body = response.body;
    if (!body || !Array.isArray(body.jobs)) {
      throw new Error(`GET /${endpoint} 缺少 jobs 数组`);
    }
    if (typeof body.total_count === 'number') totalCount = body.total_count;
    jobs.push(...body.jobs);
    pages.push({
      page,
      returnedCount: body.jobs.length,
      totalCount,
      hasNextLink: Boolean(response.link.next),
    });
    if (!response.link.next || body.jobs.length === 0) break;
    page += 1;
  }
  return { jobs, pages, totalCount };
}

async function fetchRepositoryAndCommit(client, { repo, repoRoot, warnings }) {
  const repoResponse = await client.request(`repos/${repo}`, { purpose: 'repository' });
  const repositoryBody = repoResponse.body;
  if (!repositoryBody || typeof repositoryBody !== 'object') {
    throw new Error(`GET /repos/${repo} 未返回仓库对象`);
  }
  const defaultBranch = repositoryBody.default_branch ?? 'main';
  let commitBody = null;
  let commitSource = null;
  try {
    const commitResponse = await client.request(`repos/${repo}/commits/${defaultBranch}`, { purpose: 'commit' });
    commitBody = commitResponse.body;
    commitSource = `GET /repos/${repo}/commits/${defaultBranch}`;
  } catch (error) {
    warnings.push(`无法读取 ${defaultBranch} 提交：${sanitizeErrorText(error.message)}`);
  }
  let local = null;
  try {
    const head = await runGit(['rev-parse', 'HEAD'], repoRoot);
    const branch = await runGit(['branch', '--show-current'], repoRoot);
    local = { branch: branch.stdout.trim() || null, headSha: head.stdout.trim() || null };
  } catch (error) {
    warnings.push(`无法读取本地 git HEAD：${sanitizeErrorText(error.message)}`);
  }
  const sha = commitBody?.sha ?? local?.headSha ?? null;
  if (!sha) throw new Error('无法确定仓库 commit SHA');
  return {
    repository: {
      fullName: repositoryBody.full_name ?? repo,
      defaultBranch,
      htmlUrl: repositoryBody.html_url ?? `https://github.com/${repo}`,
      private: typeof repositoryBody.private === 'boolean' ? repositoryBody.private : null,
    },
    commit: {
      sha,
      branch: defaultBranch,
      committedAt: commitBody?.commit?.committer?.date ?? commitBody?.commit?.author?.date ?? null,
      message: typeof commitBody?.commit?.message === 'string'
        ? commitBody.commit.message.split(/\r?\n/)[0]
        : null,
      htmlUrl: commitBody?.html_url ?? null,
      source: commitSource ?? (local?.headSha ? 'local git HEAD' : null),
      localWorktree: local,
    },
  };
}

function runGit(args, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const binary = process.platform === 'win32' ? 'git.exe' : 'git';
    let child;
    try {
      child = spawn(binary, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      rejectPromise(new Error(sanitizeErrorText(error.message)));
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', error => rejectPromise(new Error(sanitizeErrorText(error.message))));
    child.on('close', code => {
      if (code === 0) resolvePromise({ stdout, stderr });
      else rejectPromise(new Error(`git ${args.join(' ')} 退出码 ${code}：${sanitizeErrorText(stderr)}`));
    });
  });
}

async function fetchApiWorkflows(client, { repo, warnings }) {
  try {
    const response = await client.request(`repos/${repo}/actions/workflows`, {
      purpose: 'workflows',
      query: { per_page: '100', page: '1' },
    });
    const workflows = Array.isArray(response.body?.workflows) ? response.body.workflows : [];
    return workflows;
  } catch (error) {
    warnings.push(`无法读取 Actions workflow 列表：${sanitizeErrorText(error.message)}`);
    return [];
  }
}

function normalizeRun(raw, staticByPath, apiByPath) {
  const path = normalizeWorkflowPath(raw.path);
  const staticDefinition = path ? staticByPath.get(path) ?? null : null;
  const apiWorkflow = (raw.workflow_id !== undefined && raw.workflow_id !== null
    ? [...apiByPath.values()].find(item => item.id === raw.workflow_id)
    : null) ?? (path ? apiByPath.get(path) ?? null : null);
  const runAttempt = Number.isInteger(raw.run_attempt) && raw.run_attempt > 0 ? raw.run_attempt : 1;
  const previousAttemptUrl = raw.previous_attempt_url ?? null;
  return {
    id: raw.id ?? null,
    workflowId: raw.workflow_id ?? null,
    workflowKey: path || (raw.workflow_id !== undefined && raw.workflow_id !== null ? `workflow-id:${raw.workflow_id}` : `name:${raw.name ?? 'unknown'}`),
    workflowPath: path,
    workflowName: staticDefinition?.name ?? apiWorkflow?.name ?? raw.name ?? path ?? '(unknown workflow)',
    apiRunName: raw.name ?? null,
    runNumber: raw.run_number ?? null,
    runAttempt,
    previousAttemptUrl,
    isRerun: runAttempt > 1 || Boolean(previousAttemptUrl),
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    event: raw.event ?? null,
    headSha: raw.head_sha ?? null,
    headBranch: raw.head_branch ?? null,
    createdAt: raw.created_at ?? null,
    runStartedAt: raw.run_started_at ?? null,
    updatedAt: raw.updated_at ?? null,
    durationMs: diffMs(raw.run_started_at, raw.updated_at),
    queueMs: diffMs(raw.created_at, raw.run_started_at),
    htmlUrl: raw.html_url ?? null,
  };
}

function normalizeJob(raw, run, staticWorkflow = null) {
  const apiJobName = raw.name ?? '(unnamed job)';
  const jobName = canonicalJobName(staticWorkflow, apiJobName);
  return {
    jobId: raw.id ?? null,
    runId: run.id,
    runAttempt: raw.run_attempt ?? run.runAttempt,
    workflowKey: run.workflowKey,
    workflowPath: run.workflowPath,
    workflowName: run.workflowName,
    apiJobName,
    jobName,
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    startedAt: raw.started_at ?? null,
    completedAt: raw.completed_at ?? null,
    durationMs: diffMs(raw.started_at, raw.completed_at),
    runnerName: raw.runner_name ?? null,
    labels: Array.isArray(raw.labels) ? raw.labels : [],
    htmlUrl: raw.html_url ?? null,
  };
}

function failureLike(conclusion) {
  return Boolean(conclusion) && !['success', 'skipped', 'neutral'].includes(conclusion);
}

export function analyzeRerunAttempts(run, attempts) {
  const normalizedAttempts = attempts.map(attempt => ({
    attempt: attempt.attempt,
    jobs: attempt.jobs.map(job => {
      const startedAt = job.startedAt ?? job.started_at ?? null;
      const completedAt = job.completedAt ?? job.completed_at ?? null;
      return {
        name: job.name ?? job.jobName ?? '(unnamed job)',
        conclusion: job.conclusion ?? null,
        startedAt,
        completedAt,
        durationMs: Number.isFinite(job.durationMs) ? job.durationMs : diffMs(startedAt, completedAt),
        runnerName: job.runnerName ?? job.runner_name ?? null,
      };
    }),
  }));
  const jobNames = new Set();
  for (const attempt of normalizedAttempts) {
    for (const job of attempt.jobs) jobNames.add(job.name);
  }
  const jobs = {};
  for (const name of [...jobNames].sort()) {
    const history = normalizedAttempts.map(attempt => {
      const matches = attempt.jobs.filter(job => job.name === name);
      const last = matches[matches.length - 1] ?? null;
      return {
        attempt: attempt.attempt,
        conclusion: last?.conclusion ?? null,
        startedAt: last?.startedAt ?? null,
        completedAt: last?.completedAt ?? null,
        durationMs: last?.durationMs ?? null,
        runnerName: last?.runnerName ?? null,
      };
    });
    const conclusions = history.map(item => item.conclusion).filter(Boolean);
    let recoveredOnRerun = false;
    let flakyCandidate = false;
    for (let index = 0; index < history.length; index += 1) {
      if (!failureLike(history[index].conclusion)) continue;
      for (let later = index + 1; later < history.length; later += 1) {
        if (history[later].conclusion === 'success') {
          flakyCandidate = true;
          if (later === history.length - 1) recoveredOnRerun = true;
        }
      }
    }
    jobs[name] = {
      history,
      changed: new Set(conclusions).size > 1,
      recoveredOnRerun,
      flakyCandidate,
      failedAgain: history.filter(item => failureLike(item.conclusion)).length >= 2,
    };
  }
  return {
    runId: run.id,
    runAttempt: run.runAttempt,
    attempts: normalizedAttempts.map(attempt => ({
      attempt: attempt.attempt,
      jobCount: attempt.jobs.length,
      conclusions: summarizeOutcomes(attempt.jobs.map(job => ({ conclusion: job.conclusion }))).conclusions,
    })),
    jobs,
    flakyCandidate: Object.values(jobs).some(job => job.flakyCandidate),
    recoveredJobs: Object.keys(jobs).filter(name => jobs[name].recoveredOnRerun),
    changedJobs: Object.keys(jobs).filter(name => jobs[name].changed),
    failedAgainJobs: Object.keys(jobs).filter(name => jobs[name].failedAgain),
  };
}

async function enrichReruns({ client, repo, runs, latestJobsByRunId, perPage, concurrency }) {
  const rerunRuns = runs.filter(run => run.isRerun);
  const errors = [];
  const analyses = new Map();
  await mapLimit(rerunRuns, Math.min(concurrency, 3), async run => {
    const attemptNumbers = new Set([Math.max(1, run.runAttempt)]);
    for (let attempt = 1; attempt <= Math.max(1, run.runAttempt); attempt += 1) attemptNumbers.add(attempt);
    const previousAttempt = /\/attempts\/(\d+)/.exec(run.previousAttemptUrl ?? '')?.[1];
    if (previousAttempt) {
      const parsed = Number(previousAttempt);
      if (Number.isInteger(parsed) && parsed > 0) {
        for (let attempt = 1; attempt <= Math.min(parsed, run.runAttempt + 5); attempt += 1) attemptNumbers.add(attempt);
      }
    }
    const attempts = [];
    for (const attempt of [...attemptNumbers].sort((a, b) => a - b)) {
      let rawJobs = [];
      try {
        if (attempt === run.runAttempt) {
          const latest = latestJobsByRunId.get(run.id) ?? [];
          rawJobs = latest.filter(job => job.run_attempt === undefined || job.run_attempt === null || job.run_attempt === attempt);
          if (rawJobs.length === 0) {
            rawJobs = (await fetchJobsPageSet(client, { repo, runId: run.id, attempt, perPage })).jobs;
          }
        } else {
          rawJobs = (await fetchJobsPageSet(client, { repo, runId: run.id, attempt, perPage })).jobs;
        }
        attempts.push({
          attempt,
          jobs: rawJobs.map(job => ({
            name: job.name ?? '(unnamed job)',
            conclusion: job.conclusion ?? null,
            startedAt: job.started_at ?? null,
            completedAt: job.completed_at ?? null,
            durationMs: diffMs(job.started_at, job.completed_at),
            runnerName: job.runner_name ?? null,
          })),
        });
      } catch (error) {
        errors.push({
          runId: run.id,
          attempt,
          error: sanitizeErrorText(error.message),
        });
      }
    }
    const analysis = analyzeRerunAttempts(run, attempts);
    const runErrors = errors.filter(error => error.runId === run.id);
    analysis.errors = runErrors;
    analysis.partial = runErrors.length > 0 || attempts.length < attemptNumbers.size;
    analyses.set(run.id, analysis);
  });
  return { rerunRuns, analyses, errors };
}

function runnerStats(jobs) {
  const names = jobs.map(job => job.runnerName).filter(name => typeof name === 'string' && name.length > 0);
  const unique = [...new Set(names)];
  const labels = {};
  for (const job of jobs) {
    for (const label of job.labels ?? []) labels[label] = (labels[label] ?? 0) + 1;
  }
  return {
    runnerNameObservedCount: names.length,
    runnerNameMissingCount: jobs.length - names.length,
    runnerNamesUniqueCount: unique.length,
    runnerNameExamples: unique.slice(0, 3),
    runnerLabels: Object.fromEntries(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function rerunRunSummary(runs) {
  const rerunRuns = runs.filter(run => run.isRerun);
  const analyzed = rerunRuns.filter(run => run.rerunAnalysis);
  const flaky = analyzed.filter(run => run.rerunAnalysis.flakyCandidate);
  return {
    runCount: rerunRuns.length,
    runRate: rate(rerunRuns.length, runs.length),
    analyzedRunCount: analyzed.length,
    flakyCandidateRunCount: flaky.length,
    flakyCandidateRunRate: rate(flaky.length, runs.length),
    flakyCandidateRunRateAmongReruns: rate(flaky.length, rerunRuns.length),
    recoveredJobCount: analyzed.reduce((total, run) => total + (run.rerunAnalysis.recoveredJobs?.length ?? 0), 0),
    changedJobCount: analyzed.reduce((total, run) => total + (run.rerunAnalysis.changedJobs?.length ?? 0), 0),
    failedAgainJobCount: analyzed.reduce((total, run) => total + (run.rerunAnalysis.failedAgainJobs?.length ?? 0), 0),
    enrichmentErrorCount: analyzed.reduce((total, run) => total + (run.rerunAnalysis.errors?.length ?? 0), 0),
  };
}

function matchStaticJob(staticWorkflow, jobName) {
  if (!staticWorkflow) return null;
  for (const job of staticWorkflow.jobs) {
    if (job.name === jobName || job.id === jobName) return job;
    if (job.name.includes('${{')) {
      const inner = job.name.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
      if (inner === jobName) return job;
      const literals = [...job.name.matchAll(/'([^']+)'/g)].map(match => match[1]);
      if (literals.includes(jobName)) return job;
      if (literals.length > 0) {
        if (inner === jobName) return job;
        continue;
      }
      const pattern = job.name.split(/\$\{\{.*?\}\}/g).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      if (new RegExp(`^${pattern}$`).test(jobName)) return job;
    }
  }
  return null;
}

function canonicalJobName(staticWorkflow, apiJobName) {
  const staticJob = matchStaticJob(staticWorkflow, apiJobName);
  if (!staticJob) return apiJobName;
  if (staticJob.id === 'ci-complete' && staticWorkflow?.file?.endsWith('/ci.yml')) return 'CI Complete';
  if (staticJob.id === 'gate' && staticWorkflow?.file?.endsWith('/pr-agent-review.yml')) return 'PR Review Gate';
  return apiJobName;
}

function buildWorkflowMetrics({ runs, jobs, staticWorkflows, apiWorkflows }) {
  const groups = new Map();
  for (const run of runs) {
    if (!groups.has(run.workflowKey)) groups.set(run.workflowKey, []);
    groups.get(run.workflowKey).push(run);
  }
  const staticByPath = new Map(staticWorkflows.map(workflow => [workflow.file, workflow]));
  const apiByPath = new Map(apiWorkflows.map(workflow => [normalizeWorkflowPath(workflow.path), workflow]));
  const metrics = [];
  for (const [workflowKey, groupRuns] of groups) {
    const first = groupRuns[0];
    const staticDefinition = first.workflowPath ? staticByPath.get(first.workflowPath) ?? null : null;
    const apiWorkflow = first.workflowPath ? apiByPath.get(first.workflowPath) ?? null : null;
    const groupJobs = jobs.filter(job => job.workflowKey === workflowKey);
    const nonSkippedRuns = groupRuns.filter(run => run.conclusion !== 'skipped');
    const events = {};
    for (const run of groupRuns) events[run.event ?? 'unknown'] = (events[run.event ?? 'unknown'] ?? 0) + 1;
    metrics.push({
      workflowKey,
      workflowId: first.workflowId ?? staticDefinition?.api?.id ?? apiWorkflow?.id ?? null,
      workflowPath: first.workflowPath,
      name: staticDefinition?.name ?? apiWorkflow?.name ?? first.workflowName,
      apiWorkflowState: apiWorkflow?.state ?? staticDefinition?.api?.state ?? null,
      staticDefinitionFile: staticDefinition?.file ?? null,
      sampleCount: groupRuns.length,
      sampledJobCount: groupJobs.length,
      outcomes: summarizeOutcomes(groupRuns),
      durationMs: summarizeDurations(nonSkippedRuns.map(run => run.durationMs)),
      queueMs: summarizeDurations(nonSkippedRuns.map(run => run.queueMs)),
      events: Object.fromEntries(Object.entries(events).sort(([a], [b]) => a.localeCompare(b))),
      runner: runnerStats(groupJobs),
      rerun: rerunRunSummary(groupRuns),
      apiRunNamesObserved: [...new Set(groupRuns.map(run => run.apiRunName).filter(Boolean))].slice(0, 5),
    });
  }
  return metrics.sort((a, b) => a.name.localeCompare(b.name) || String(a.workflowPath ?? '').localeCompare(String(b.workflowPath ?? '')));
}

function buildJobMetrics({ jobs, workflowMetrics, staticWorkflows }) {
  const groups = new Map();
  for (const job of jobs) {
    const key = `${job.workflowKey}\u0000${job.jobName}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  const staticByPath = new Map(staticWorkflows.map(workflow => [workflow.file, workflow]));
  const workflowByKey = new Map(workflowMetrics.map(workflow => [workflow.workflowKey, workflow]));
  const metrics = [];
  for (const groupJobs of groups.values()) {
    const first = groupJobs[0];
    const workflow = workflowByKey.get(first.workflowKey);
    const staticWorkflow = first.workflowPath ? staticByPath.get(first.workflowPath) ?? null : null;
    const staticJob = matchStaticJob(staticWorkflow, first.jobName);
    const nonSkippedJobs = groupJobs.filter(job => job.conclusion !== 'skipped');
    const rerunSamples = groupJobs.filter(job => job.runAttempt > 1 || job.rerun !== null);
    const flakyCandidateCount = groupJobs.filter(job => job.rerun?.flakyCandidate === true).length;
    metrics.push({
      workflowKey: first.workflowKey,
      workflowName: workflow?.name ?? first.workflowName,
      workflowPath: first.workflowPath,
      jobName: first.jobName,
      apiJobNamesObserved: [...new Set(groupJobs.map(job => job.apiJobName).filter(Boolean))].slice(0, 5),
      staticJobId: staticJob?.id ?? null,
      staticJobName: staticJob?.name ?? null,
      sampleCount: groupJobs.length,
      outcomes: summarizeOutcomes(groupJobs),
      durationMs: summarizeDurations(nonSkippedJobs.map(job => job.durationMs)),
      runner: runnerStats(groupJobs),
      rerun: {
        observedInRerunCount: rerunSamples.length,
        recoveredCount: groupJobs.filter(job => job.rerun?.recoveredOnRerun === true).length,
        failedAgainCount: groupJobs.filter(job => job.rerun?.failedAgain === true).length,
        changedCount: groupJobs.filter(job => job.rerun?.changed === true).length,
        flakyCandidateCount,
        flakyCandidateRateAmongAllSamples: rate(flakyCandidateCount, groupJobs.length),
        flakyCandidateRateAmongRerunSamples: rate(flakyCandidateCount, rerunSamples.length),
      },
    });
  }
  return metrics.sort((a, b) => a.workflowName.localeCompare(b.workflowName) || a.jobName.localeCompare(b.jobName));
}

function buildSampleDefinition({ repo, limit, perPage, totalCount }) {
  return {
    scope: `${repo} Actions workflow runs with status=completed, newest first; limit=${limit}, per_page=${perPage}, total available=${totalCount ?? 'unknown'}`,
    workflowSampleUnit: 'one completed Actions workflow run returned by GET /repos/{repo}/actions/runs?status=completed',
    jobSampleUnit: 'one job in the latest attempt of each sampled workflow run, returned by GET /repos/{repo}/actions/runs/{id}/jobs?filter=latest; matrix jobs are separate job names',
    grouping: {
      workflow: 'workflow path (fallback: workflow_id, then run name); dynamic run-name values do not split a workflow',
      job: 'workflow path + API job name; static workflow/job definitions are matched separately',
    },
    duration: {
      workflow: 'updated_at - run_started_at (ms) for completed, non-skipped runs with valid timestamps',
      job: 'completed_at - started_at (ms) for completed, non-skipped jobs with valid timestamps',
      queue: 'run_started_at - created_at (ms) for non-skipped workflow runs with valid timestamps',
      excluded: 'skipped runs/jobs and records with missing or invalid timestamps are excluded from duration percentiles; skipped counts are reported separately',
    },
    percentileMethod: 'nearest-rank: sort ascending, rank = ceil(percentile/100 * n), index = rank - 1; P50/P95/max are in milliseconds',
    outcomeDenominator: 'sampleCount - skippedCount (non-skipped completed samples); failures and cancellations are included in the denominator; skipped is reported separately and excluded from success/failure/cancel rates',
    failureCount: 'conclusion == failure',
    cancelledCount: 'conclusion == cancelled',
    skippedCount: 'conclusion == skipped',
    rerun: {
      detection: 'run_attempt > 1 or previous_attempt_url present in the workflow-runs response',
      enrichment: 'read GET /repos/{repo}/actions/runs/{id}/attempts/{attempt}/jobs for earlier attempts; latest attempt jobs are reused',
      flakyCandidate: 'inference only: a job failed/cancelled/timed out in an earlier attempt and succeeded in a later attempt; not proof of test nondeterminism',
      recoveredOnRerun: 'earlier failure-like conclusion and final attempt success for the same job',
    },
  };
}

export async function collectBaseline({
  repo = DEFAULT_REPO,
  limit = DEFAULT_LIMIT,
  perPage = 100,
  concurrency = DEFAULT_CONCURRENCY,
  repoRoot = DEFAULT_ROOT,
  noProxy = false,
  client = null,
  now = () => new Date(),
} = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new UsageError('--repo 必须为 owner/name');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new UsageError(`--limit 必须是 1..${MAX_LIMIT} 的整数`);
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) throw new UsageError('perPage 必须是 1..100 的整数');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) throw new UsageError('--concurrency 必须是 1..12 的整数');

  const startedAt = now().toISOString();
  const api = client ?? createGhApiClient({ noProxy });
  const warnings = [];
  const { repository, commit } = await fetchRepositoryAndCommit(api, { repo, repoRoot, warnings });
  const apiWorkflows = await fetchApiWorkflows(api, { repo, warnings });
  const definitions = await loadWorkflowDefinitions({ repoRoot, apiWorkflows });
  const staticByPath = new Map(definitions.workflows.map(workflow => [workflow.file, workflow]));
  const apiByPath = new Map(apiWorkflows.map(workflow => [normalizeWorkflowPath(workflow.path), workflow]));

  const { runs: rawRuns, pagination: runPagination } = await fetchWorkflowRuns(api, { repo, limit, perPage });
  const runs = rawRuns.map(raw => normalizeRun(raw, staticByPath, apiByPath));

  const jobFetchResults = await mapLimit(runs, concurrency, async run => {
    const result = await fetchJobsPageSet(api, { repo, runId: run.id, perPage, latest: true });
    if (result.totalCount !== null && result.jobs.length < result.totalCount) {
      warnings.push(`run ${run.id} 的 jobs 返回 ${result.jobs.length}/${result.totalCount}`);
    }
    if (result.jobs.length === 0) warnings.push(`run ${run.id} 没有返回任何 job`);
    return { run, result };
  });
  const latestJobsByRunId = new Map();
  const jobs = [];
  let jobPagesFetched = 0;
  for (const { run, result } of jobFetchResults) {
    latestJobsByRunId.set(run.id, result.jobs);
    jobPagesFetched += result.pages.length;
    const staticWorkflow = run.workflowPath ? staticByPath.get(run.workflowPath) ?? null : null;
    for (const rawJob of result.jobs) jobs.push(normalizeJob(rawJob, run, staticWorkflow));
  }

  const rerunEnrichment = await enrichReruns({
    client: api,
    repo,
    runs,
    latestJobsByRunId,
    perPage,
    concurrency,
  });
  for (const run of runs) {
    run.rerunAnalysis = rerunEnrichment.analyses.get(run.id) ?? null;
  }
  for (const job of jobs) {
    const run = runs.find(item => item.id === job.runId);
    const analysis = run?.rerunAnalysis;
    const jobAnalysis = analysis?.jobs?.[job.jobName] ?? null;
    job.rerun = jobAnalysis ? {
      attempt: run.runAttempt,
      history: jobAnalysis.history,
      changed: jobAnalysis.changed,
      recoveredOnRerun: jobAnalysis.recoveredOnRerun,
      flakyCandidate: jobAnalysis.flakyCandidate,
      failedAgain: jobAnalysis.failedAgain,
      partial: analysis.partial,
    } : null;
  }

  const workflowMetrics = buildWorkflowMetrics({ runs, jobs, staticWorkflows: definitions.workflows, apiWorkflows });
  const jobMetrics = buildJobMetrics({ jobs, workflowMetrics, staticWorkflows: definitions.workflows });
  const workflowByPath = new Map(workflowMetrics.map(workflow => [workflow.workflowPath, workflow]));
  for (const workflow of definitions.workflows) {
    const observed = workflowByPath.get(workflow.file) ?? null;
    workflow.observed = {
      sampledRunCount: observed?.sampleCount ?? 0,
      sampledJobCount: observed?.sampledJobCount ?? 0,
      workflowKey: observed?.workflowKey ?? null,
    };
  }

  let finalRateLimit = null;
  let rateLimitError = null;
  try {
    const response = await api.request('rate_limit', { purpose: 'rate_limit' });
    const core = response.body?.resources?.core ?? response.body?.rate ?? null;
    finalRateLimit = normalizeRateLimit(core);
  } catch (error) {
    rateLimitError = sanitizeErrorText(error.message);
    warnings.push(`无法读取 /rate_limit：${rateLimitError}`);
  }

  const requests = Array.isArray(api.requests)
    ? [...api.requests].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
    : [];
  const rateLimits = requests.map(request => request.rateLimit).filter(Boolean);
  const minRemaining = rateLimits.length > 0
    ? Math.min(...rateLimits.map(item => item.remaining).filter(Number.isFinite))
    : null;
  const lastResponseRateLimit = rateLimits[rateLimits.length - 1] ?? null;
  const rerunErrors = rerunEnrichment.errors;
  const rerunRuns = rerunEnrichment.rerunRuns;
  const flakyCandidateRuns = rerunRuns.filter(run => run.rerunAnalysis?.flakyCandidate === true);
  const completedAt = now().toISOString();

  const summary = {
    completedWorkflowRunsSampled: runs.length,
    workflowSamples: runs.length,
    jobSamples: jobs.length,
    workflowGroups: workflowMetrics.length,
    jobGroups: jobMetrics.length,
    workflowOutcomes: summarizeOutcomes(runs),
    jobOutcomes: summarizeOutcomes(jobs),
    workflowDurationMs: summarizeDurations(runs.filter(run => run.conclusion !== 'skipped').map(run => run.durationMs)),
    jobDurationMs: summarizeDurations(jobs.filter(job => job.conclusion !== 'skipped').map(job => job.durationMs)),
    rerunRunsDetected: rerunRuns.length,
    rerunRunsAnalyzed: rerunRuns.filter(run => run.rerunAnalysis).length,
    flakyCandidateRuns: flakyCandidateRuns.length,
    recoveredJobsOnRerun: rerunRuns.reduce((total, run) => total + (run.rerunAnalysis?.recoveredJobs?.length ?? 0), 0),
    sampledTotalAvailable: runPagination.totalCount,
    sampleTruncated: runPagination.truncated,
  };

  const dataQualityStatus = warnings.length > 0 || rerunErrors.length > 0 || rateLimitError ? 'partial' : 'complete';
  const result = {
    schemaVersion: 1,
    kind: 'okr-ci-baseline',
    kr: 'KR3.4',
    title: 'CI/CD 速度与 Harness 可信效率只读基线',
    collectedAt: startedAt,
    collectionFinishedAt: completedAt,
    collectionDurationMs: diffMs(startedAt, completedAt),
    repository,
    commit,
    definitions,
    sampleDefinition: buildSampleDefinition({ repo, limit, perPage, totalCount: runPagination.totalCount }),
    summary,
    workflows: workflowMetrics,
    jobs: jobMetrics,
    reruns: {
      detection: 'run_attempt > 1 or previous_attempt_url present; earlier attempts fetched read-only from /actions/runs/{id}/attempts/{n}/jobs',
      caveat: 'flakyCandidate is an outcome-change inference, not proof of nondeterministic tests',
      detectedRunCount: rerunRuns.length,
      analyzedRunCount: rerunRuns.filter(run => run.rerunAnalysis).length,
      flakyCandidateRunCount: flakyCandidateRuns.length,
      recoveredJobCount: rerunRuns.reduce((total, run) => total + (run.rerunAnalysis?.recoveredJobs?.length ?? 0), 0),
      changedJobCount: rerunRuns.reduce((total, run) => total + (run.rerunAnalysis?.changedJobs?.length ?? 0), 0),
      failedAgainJobCount: rerunRuns.reduce((total, run) => total + (run.rerunAnalysis?.failedAgainJobs?.length ?? 0), 0),
      enrichmentErrors: rerunErrors,
      runs: rerunRuns.map(run => ({
        runId: run.id,
        workflowKey: run.workflowKey,
        workflowName: run.workflowName,
        workflowPath: run.workflowPath,
        runNumber: run.runNumber,
        runAttempt: run.runAttempt,
        conclusion: run.conclusion,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        previousAttemptUrl: run.previousAttemptUrl,
        flakyCandidate: run.rerunAnalysis?.flakyCandidate ?? null,
        recoveredJobs: run.rerunAnalysis?.recoveredJobs ?? [],
        changedJobs: run.rerunAnalysis?.changedJobs ?? [],
        failedAgainJobs: run.rerunAnalysis?.failedAgainJobs ?? [],
        attempts: run.rerunAnalysis?.attempts ?? [],
        jobAttempts: run.rerunAnalysis?.jobs ?? {},
        partial: run.rerunAnalysis?.partial ?? true,
        errors: run.rerunAnalysis?.errors ?? [],
      })),
    },
    samples: {
      workflowRuns: runs.map(run => ({
        id: run.id,
        workflowId: run.workflowId,
        workflowKey: run.workflowKey,
        workflowPath: run.workflowPath,
        workflowName: run.workflowName,
        apiRunName: run.apiRunName,
        runNumber: run.runNumber,
        runAttempt: run.runAttempt,
        previousAttemptUrl: run.previousAttemptUrl,
        isRerun: run.isRerun,
        status: run.status,
        conclusion: run.conclusion,
        event: run.event,
        headSha: run.headSha,
        headBranch: run.headBranch,
        createdAt: run.createdAt,
        runStartedAt: run.runStartedAt,
        updatedAt: run.updatedAt,
        durationMs: run.durationMs,
        queueMs: run.queueMs,
        htmlUrl: run.htmlUrl,
        rerunAnalysis: run.rerunAnalysis,
      })),
      jobs: jobs.map(job => ({
        jobId: job.jobId,
        runId: job.runId,
        runAttempt: job.runAttempt,
        workflowKey: job.workflowKey,
        workflowPath: job.workflowPath,
        workflowName: job.workflowName,
        jobName: job.jobName,
        apiJobName: job.apiJobName,
        status: job.status,
        conclusion: job.conclusion,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        durationMs: job.durationMs,
        runnerName: job.runnerName,
        labels: job.labels,
        htmlUrl: job.htmlUrl,
        rerun: job.rerun,
      })),
    },
    api: {
      transport: 'gh api (read-only GET)',
      host: 'github.com',
      apiVersion: API_VERSION,
      networkMode: noProxy ? 'direct-no-proxy' : 'inherited-environment',
      requestCount: requests.length,
      requests,
      rateLimit: {
        minRemainingObserved: minRemaining,
        lastResponse: lastResponseRateLimit,
        final: finalRateLimit,
        endpointError: rateLimitError,
      },
      pagination: {
        workflowRuns: runPagination,
        jobs: {
          perPage,
          runsWithJobs: jobFetchResults.filter(item => item.result.jobs.length > 0).length,
          runsWithoutJobs: jobFetchResults.filter(item => item.result.jobs.length === 0).length,
          jobsFetched: jobs.length,
          pagesFetched: jobPagesFetched,
        },
        reruns: {
          detectedRuns: rerunRuns.length,
          analyzedRuns: rerunRuns.filter(run => run.rerunAnalysis).length,
          attemptFetches: requests.filter(request => request.purpose === 'rerun_attempt_jobs').length,
          errors: rerunErrors.length,
        },
      },
    },
    dataQuality: {
      status: dataQualityStatus,
      warnings,
      rerunEnrichment: {
        status: rerunRuns.length === 0
          ? 'not_needed'
          : rerunErrors.length === 0 && rerunRuns.every(run => run.rerunAnalysis)
            ? 'complete'
            : 'partial',
        detectedRuns: rerunRuns.length,
        analyzedRuns: rerunRuns.filter(run => run.rerunAnalysis).length,
        errors: rerunErrors,
      },
      rateLimitEndpointError: rateLimitError,
    },
    unavailableMetrics: {
      cacheHitRate: 'unknown',
      cacheSavingsMs: 'unknown',
      runnerCostUsd: 'unknown',
      testCount: 'unknown',
      testPassRate: 'unknown',
      flakyRootCause: 'unknown',
    },
    unavailableMetricReasons: {
      cacheHitRate: 'GitHub Actions workflow-run and job APIs do not expose cache hit/miss or restored-byte counters; logs/artifacts are not collected by this metadata baseline.',
      cacheSavingsMs: 'Cache restore time and avoided work are not exposed by the Actions runs/jobs APIs.',
      runnerCostUsd: 'Billing/cost is not present in the Actions runs/jobs APIs; no paid billing endpoint is called.',
      testCount: 'Test case counts are not exposed by the Actions runs/jobs APIs; per-job logs or test reports would be required.',
      testPassRate: 'Test-level pass/fail counts are not exposed by the Actions runs/jobs APIs; only job conclusions are available.',
      flakyRootCause: 'Rerun outcome changes can indicate a flaky candidate, but root cause requires logs/artifacts and is not proven by this baseline.',
    },
  };
  return result;
}

export function parseArgs(argv) {
  const options = {
    repo: DEFAULT_REPO,
    limit: DEFAULT_LIMIT,
    output: null,
    noProxy: false,
    concurrency: DEFAULT_CONCURRENCY,
    help: false,
  };
  const takeValue = (index, name) => {
    if (index + 1 >= argv.length) throw new UsageError(`${name} 需要参数`);
    return argv[index + 1];
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--no-proxy') {
      options.noProxy = true;
      continue;
    }
    if (arg === '--repo' || arg.startsWith('--repo=')) {
      options.repo = arg === '--repo' ? takeValue(index, '--repo') : arg.slice('--repo='.length);
      if (arg === '--repo') index += 1;
      continue;
    }
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      const raw = arg === '--limit' ? takeValue(index, '--limit') : arg.slice('--limit='.length);
      if (arg === '--limit') index += 1;
      if (!/^\d+$/.test(raw)) throw new UsageError('--limit 必须是整数');
      options.limit = Number(raw);
      continue;
    }
    if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const raw = arg === '--concurrency' ? takeValue(index, '--concurrency') : arg.slice('--concurrency='.length);
      if (arg === '--concurrency') index += 1;
      if (!/^\d+$/.test(raw)) throw new UsageError('--concurrency 必须是整数');
      options.concurrency = Number(raw);
      continue;
    }
    if (arg === '--output' || arg.startsWith('--output=')) {
      options.output = arg === '--output' ? takeValue(index, '--output') : arg.slice('--output='.length);
      if (arg === '--output') index += 1;
      if (!options.output) throw new UsageError('--output 不能为空');
      continue;
    }
    throw new UsageError(`未知参数：${arg}`);
  }
  return options;
}

function usageText() {
  return [
    '用法：node scripts/okr-ci-baseline.mjs [选项]',
    '',
    '只读采集 5102a/AgentAutomationPlatform 最近已完成 Actions runs 与 jobs，输出 JSON。',
    '',
    '选项：',
    `  --repo <owner/name>    默认 ${DEFAULT_REPO}`,
    `  --limit <n>            最近已完成 run 数量，默认 ${DEFAULT_LIMIT}（1..${MAX_LIMIT}）`,
    '  --output <path>        将完整 JSON 写入本地文件；stdout 输出摘要 JSON',
    '  --concurrency <n>      jobs 并发读取数，默认 6（1..12）',
    '  --no-proxy             仅对 gh 子进程移除代理环境变量（不改系统代理）',
    '  --help, -h             显示帮助',
  ].join('\n');
}

function summaryForStdout(result, outputPath) {
  return {
    ok: true,
    output: outputPath ?? null,
    collectedAt: result.collectedAt,
    repository: result.repository.fullName,
    commit: result.commit.sha,
    completedWorkflowRunsSampled: result.summary.completedWorkflowRunsSampled,
    jobSamples: result.summary.jobSamples,
    workflowGroups: result.summary.workflowGroups,
    jobGroups: result.summary.jobGroups,
    rerunRunsDetected: result.summary.rerunRunsDetected,
    flakyCandidateRuns: result.summary.flakyCandidateRuns,
    dataQuality: result.dataQuality.status,
    rateLimitRemaining: result.api.rateLimit.final?.remaining ?? result.api.rateLimit.minRemainingObserved,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }
  const result = await collectBaseline({
    repo: options.repo,
    limit: options.limit,
    concurrency: options.concurrency,
    noProxy: options.noProxy,
  });
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (options.output) {
    const outputPath = resolve(options.output);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, json, 'utf8');
    process.stdout.write(`${JSON.stringify(summaryForStdout(result, outputPath))}\n`);
  } else {
    process.stdout.write(json);
  }
  return 0;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().then(code => {
    process.exitCode = code;
  }).catch(error => {
    console.error(`[okr-ci-baseline] ${sanitizeErrorText(error.message)}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  });
}
