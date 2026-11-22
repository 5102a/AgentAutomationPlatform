#!/usr/bin/env node
// 域插件 `plugin.compliance-audit.v1`（板块 ③ 首个非 ACP / 非 JSONL 业务插件）。
//
// 契约由 src/plugins/registry.ts 的 `domain-plugin-v1` 清单与沙箱运行器定义：
//   argv: <node> run.mjs --input <absInputPath> --output <absOutputPath>
// 输入信封（domain-plugin-run-v1）：{ schema, pluginId, workflow, pluginVersion, inputSha256, payload }
// 输出信封（domain-plugin-result-v1）：{ schema, output: {...} }
//
// 只使用 node: 标准库；不读环境变量、不读输入/输出之外的任何文件、不发起任何网络请求。
// 审计报告是确定性的：同一份输入永远得到逐字节相同的结局。
// 硬约束：报告里绝不回显原始密钥——命中项只保留类型、行号与脱敏后的长度。

import { readFile, writeFile } from 'node:fs/promises';

const INPUT_MARKER = '--input';
const OUTPUT_MARKER = '--output';
const RESULT_SCHEMA = 'domain-plugin-result-v1';
const REPORT_SCHEMA = 'compliance-audit-v1';
const MAX_CONTENT_CHARS = 65536;
const MAX_CLAUSES = 64;
const MAX_CLAUSE_CHARS = 4096;

function fail(message) {
  process.stderr.write(`compliance-audit: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  let input = '';
  let output = '';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === INPUT_MARKER) input = argv[index + 1] ?? '';
    else if (arg === OUTPUT_MARKER) output = argv[index + 1] ?? '';
  }
  if (!input || !output) fail('需要 --input 与 --output 绝对路径');
  return { input, output };
}

// 密钥模式表。每条规则只判定「这里有一个凭据」，绝不在报告里回显命中内容。
const SECRET_RULES = [
  { type: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { type: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'api-key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { type: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi },
  {
    type: 'database-url',
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"'<>]+/gi,
  },
  { type: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    type: 'password-field',
    re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
  },
];

// 把命中位置换算成 1 起始的行号；只用于定位，不携带内容。
function lineOf(text, offset) {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1;
  }
  return line;
}

function scanSecrets(content) {
  const hits = [];
  for (const rule of SECRET_RULES) {
    // 每条规则用独立的正则实例（带 g 且有状态），避免跨调用残留 lastIndex。
    const re = new RegExp(rule.re.source, rule.re.flags);
    let match;
    while ((match = re.exec(content)) !== null) {
      if (match[0] === '') {
        re.lastIndex += 1;
        continue;
      }
      hits.push({
        type: rule.type,
        line: lineOf(content, match.index),
        // 只报长度，不回显任何原始字符（含前缀）。
        masked: `<redacted:${match[0].length}chars>`,
      });
    }
  }
  // 去重同一位置被多条规则同时命中的情况，再按行列稳定排序。
  const seen = new Set();
  const unique = [];
  for (const hit of hits) {
    const key = `${hit.line}|${hit.type}|${hit.masked}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
  }
  unique.sort((left, right) =>
    left.line - right.line ||
    (left.type < right.type ? -1 : left.type > right.type ? 1 : 0) ||
    (left.masked < right.masked ? -1 : left.masked > right.masked ? 1 : 0));
  return unique;
}

// 条款比对前统一空白与大小写：换行/多空格不算差异，但少一个字就是没覆盖。
function normalizeClause(value) {
  return String(value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function scanClauses(content, requiredClauses) {
  const haystack = normalizeClause(content);
  const required = [];
  const missing = [];
  const covered = [];
  for (const clause of requiredClauses) {
    required.push(clause);
    if (normalizeClause(clause) !== '' && haystack.includes(normalizeClause(clause))) {
      covered.push(clause);
    } else {
      missing.push(clause);
    }
  }
  return { required, covered, missing };
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail('payload 必须是对象');
  }
  const { documentTitle, content, requiredClauses } = payload;
  if (typeof documentTitle !== 'string' || documentTitle.trim() === '') {
    fail('documentTitle 必须是非空字符串');
  }
  if (documentTitle.length > 200) fail('documentTitle 过长');
  if (typeof content !== 'string') fail('content 必须是字符串');
  if (content.length > MAX_CONTENT_CHARS) fail('content 过长');
  if (!Array.isArray(requiredClauses)) fail('requiredClauses 必须是字符串数组');
  if (requiredClauses.length > MAX_CLAUSES) fail('requiredClauses 条目过多');
  for (const clause of requiredClauses) {
    if (typeof clause !== 'string' || clause.trim() === '') fail('requiredClauses 只接受非空字符串');
    if (clause.length > MAX_CLAUSE_CHARS) fail('requiredClauses 含有过长条目');
  }
  return { documentTitle, content, requiredClauses: [...requiredClauses] };
}

async function main() {
  const { input, output } = parseArgs(process.argv.slice(2));
  let envelope;
  try {
    envelope = JSON.parse(await readFile(input, 'utf8'));
  } catch (error) {
    fail(`输入信封无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    fail('输入信封必须是对象');
  }
  const { documentTitle, content, requiredClauses } = validatePayload(envelope.payload ?? {});

  const secretHits = scanSecrets(content);
  const { required, covered, missing } = scanClauses(content, requiredClauses);
  const passed = secretHits.length === 0 && missing.length === 0;

  const outputPayload = {
    schema: REPORT_SCHEMA,
    documentTitle,
    passed,
    secretHits,
    missingClauses: missing,
    clauseCoverage: {
      required: required.length,
      covered: covered.length,
      coveredClauses: covered,
    },
    summary: passed
      ? `未发现敏感凭据，${required.length} 项必备条款全部覆盖。`
      : `发现 ${secretHits.length} 处敏感凭据，缺少 ${missing.length} 项必备条款（共 ${required.length} 项）。`,
  };

  const body = `${JSON.stringify({ schema: RESULT_SCHEMA, output: outputPayload }, null, 2)}\n`;
  await writeFile(output, body, { encoding: 'utf8', flag: 'wx' });
}

await main();
