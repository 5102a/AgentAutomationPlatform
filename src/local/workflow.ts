import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { artifactName, fileSha256 } from '../artifacts.ts';
import { jsonlInput } from '../contracts.ts';
import type { Capability, Claim, JsonObject, JsonValue } from '@aap/core';

const MAX_LINES = 200;
const MAX_LINE_BYTES = 1024;
const checksum = Type.String({ pattern: '^[a-f0-9]{64}$' });
const parseSchema = Type.Object({
  count: Type.Integer({ minimum: 0 }),
  fields: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
  inputSha256: checksum,
});
const writeSchema = Type.Object({
  artifactId: Type.String(), sha256: checksum, bytes: Type.Integer({ minimum: 1 }),
  count: Type.Integer({ minimum: 0 }),
  fields: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
  inputSha256: checksum,
});
const summarySchema = Type.Object({
  schema: Type.Literal('jsonl-summary-v1'),
  count: Type.Integer({ minimum: 0 }),
  fields: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
  inputSha256: checksum,
});

interface Parsed {
  count: number;
  fields: Record<string, number>;
  inputSha256: string;
}

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// Strict domain parse: only JSON objects are accepted, one per trimmed non-empty
// line. Limits are re-checked here because the stored plan input, not the HTTP
// body, is the authority for what a Worker executes.
export function parseJsonLines(input: JsonObject): Parsed {
  const lines = input.lines;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) {
    throw new Error(`汇总输入必须是 1 至 ${MAX_LINES} 行原始 JSON 字符串。`);
  }
  const records: JsonObject[] = [];
  for (const line of lines) {
    if (typeof line !== 'string') throw new Error('每行输入都必须是字符串。');
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      throw new Error(`单行输入不能超过 ${MAX_LINE_BYTES} 字节。`);
    }
    const text = line.trim();
    if (!text) throw new Error('汇总输入包含空行。');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('汇总输入包含无法解析的 JSON 行。');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('汇总输入只接受 JSON 对象行。');
    }
    records.push(value as JsonObject);
  }
  // JSON keys may legally be "__proto__" or "constructor". Accumulate in a Map,
  // then define each key as an ordinary own data property so prototype names stay
  // plain delivered fields instead of touching the object prototype.
  const counts = new Map<string, number>();
  for (const record of records) {
    for (const key of Object.keys(record)) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const fields = dictionary(counts);
  const inputSha256 = createHash('sha256')
    .update(records.map(canonical).join('\n')).digest('hex');
  return { count: records.length, fields, inputSha256 };
}

// Own enumerable data properties keep "__proto__" and "constructor" readable,
// serializable and countable exactly like any other ordinary JSON key.
function dictionary(counts: ReadonlyMap<string, number>) {
  const fields: Record<string, number> = {};
  for (const [key, count] of counts) {
    Object.defineProperty(fields, key, { value: count, enumerable: true, writable: true, configurable: true });
  }
  return fields;
}

// Shared pure gate for the normal HTTP create/replan boundary. The Worker still
// runs parseJsonLines again because the stored plan, not the request body, is
// the authority for what is executed.
export function acceptsJsonlInput(input: unknown): boolean {
  if (!Check(jsonlInput, input)) return false;
  try {
    parseJsonLines(input as JsonObject);
    return true;
  } catch {
    return false;
  }
}

function summary(parsed: Parsed) {
  // The rendered fields dictionary also uses own data properties, so a key such as
  // "__proto__" stays an ordinary serialized field in the delivered JSON.
  const fields = dictionary(new Map(Object.keys(parsed.fields).sort()
    .map(key => [key, parsed.fields[key]] as const)));
  const ordered: JsonObject = { schema: 'jsonl-summary-v1', count: parsed.count,
    fields, inputSha256: parsed.inputSha256 };
  return ordered;
}

// Stable, readable bytes: sorted keys, two-space indent and a trailing newline.
function render(parsed: Parsed) {
  return `${JSON.stringify(summary(parsed), null, 2)}\n`;
}

function sameFields(left: Record<string, number>, right: Record<string, number>) {
  return canonical(left as JsonValue) === canonical(right as JsonValue);
}

async function materialize(path: string, content: string, signal: AbortSignal) {
  const existing = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) {
    if (existing !== content) throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
    return;
  }
  const dir = dirname(path);
  const stagedDir = await mkdtemp(join(dir, '.summary-'));
  const staged = join(stagedDir, 'summary.json');
  try {
    const file = await open(staged, 'w');
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await link(staged, path).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(staged).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(stagedDir);
  }
  // A lost acknowledgement may retry the same step: reuse identical bytes only.
  if (await readFile(path, 'utf8') !== content) {
    throw new Error('同名产物已存在且内容不同，拒绝覆盖已确认的交付物。');
  }
}

export function jsonlWorkflow() {
  return {
    key: 'local.jsonl-summary.v1',
    steps: [
      { key: 'parse', capability: 'local.parse-jsonl', needs: [] },
      { key: 'summarize', capability: 'local.write-summary', needs: ['parse'] },
      { key: 'verify', capability: 'local.verify-summary', needs: ['parse', 'summarize'] },
    ],
    deliveryStep: 'verify',
  };
}

export function jsonlCapabilities(artifactDir: string) {
  const dir = resolve(artifactDir);

  const parse: Capability = async claim => {
    const parsed = parseJsonLines(claim.input);
    return { count: parsed.count, fields: parsed.fields, inputSha256: parsed.inputSha256 };
  };

  const summarize: Capability = async (claim, signal) => {
    const parsed = parseJsonLines(claim.input);
    const upstream = claim.upstreams.parse?.output;
    if (!Check(parseSchema, upstream) ||
        upstream.inputSha256 !== parsed.inputSha256 || upstream.count !== parsed.count ||
        !sameFields(upstream.fields, parsed.fields)) {
      throw new Error('汇总步骤需要同一输入版本的完整解析回执。');
    }
    await mkdir(dir, { recursive: true });
    const output = join(dir, artifactName(claim.stepId, 'json'));
    await materialize(output, render(parsed), signal);
    return {
      artifactId: claim.stepId, sha256: await fileSha256(output, signal),
      bytes: (await stat(output)).size, count: parsed.count,
      fields: parsed.fields, inputSha256: parsed.inputSha256,
    };
  };

  const verify: Capability = async (claim, signal) => {
    const parsed = parseJsonLines(claim.input);
    const upstream = claim.upstreams.summarize?.output;
    if (!Check(writeSchema, upstream) || upstream.artifactId !== claim.upstreams.summarize.stepId ||
        upstream.inputSha256 !== parsed.inputSha256 || upstream.count !== parsed.count ||
        !sameFields(upstream.fields, parsed.fields)) {
      throw new Error('验收输入与冻结的汇总写入回执不匹配。');
    }
    const path = join(dir, artifactName(upstream.artifactId, 'json'));
    const bytes = await stat(path).then(file => file.size, () => null);
    if (bytes === null || bytes !== upstream.bytes || await fileSha256(path, signal) !== upstream.sha256) {
      throw new Error('待验收汇总文件与写入回执不一致。');
    }
    const text = await readFile(path, 'utf8');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('汇总产物不是有效 JSON。');
    }
    if (!Check(summarySchema, value) || value.inputSha256 !== parsed.inputSha256 ||
        value.count !== parsed.count || !sameFields(value.fields, parsed.fields)) {
      throw new Error('汇总产物内容与冻结输入不一致。');
    }
    if (text !== render(parsed)) throw new Error('汇总产物不是稳定可读的输出格式。');
    return {
      artifactId: upstream.artifactId, sha256: upstream.sha256, bytes,
      count: parsed.count, fields: parsed.fields, inputSha256: parsed.inputSha256,
      checks: ['产物哈希', '记录条数', '字段出现次数', '稳定输出格式'],
    };
  };

  return new Map([['local.parse-jsonl', parse], ['local.write-summary', summarize],
    ['local.verify-summary', verify]]);
}
