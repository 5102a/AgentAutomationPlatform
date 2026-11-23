import { readFile } from 'node:fs/promises';
import type { JsonObject } from '@aap/core';

/**
 * 零依赖命令行参数解析器。
 *
 * 设计约束：
 * - 只使用 Node 标准库，不引入 yargs / commander 等第三方包，避免改动根 `package.json` 的
 *   后端运行时依赖指纹（保持全部历史不可变发行可继续 `verify` / `rollback`）。
 * - 显式区分位置参数、键值对选项（`--key value` / `--key=value`）和布尔标志（`--flag` / `--no-flag`），
 *   支持 `--` 终止选项扫描。
 */

export interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean | readonly string[]>>;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/** 全局布尔标志：即使后面紧跟位置参数，也不吞掉下一个 token。 */
const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'json',
  'quiet',
  'q',
  'no-reconnect',
  'reconnect',
  'latest-only',
  'keep-schema',
  'drop-schema',
  'no-drop-schema',
  'enabled',
  'disabled',
  'require-clean',
  'no-require-clean',
  'emergency-freeze',
  'wait',
  'until-terminal',
]);

export function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let afterDoubleDash = false;

  const setFlag = (key: string, value: string | boolean) => {
    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = value;
      return;
    }
    if (typeof value === 'boolean') {
      flags[key] = value;
      return;
    }
    if (Array.isArray(existing)) {
      existing.push(value);
    } else if (typeof existing === 'string') {
      flags[key] = [existing, value];
    } else {
      flags[key] = value;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token === '-h') {
      setFlag('help', true);
      continue;
    }
    if (token === '-q') {
      setFlag('quiet', true);
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      if (body === '') continue;
      const eq = body.indexOf('=');
      if (eq >= 0) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        setFlag(key, val);
        continue;
      }
      if (BOOLEAN_FLAGS.has(body)) {
        setFlag(body, true);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        // 允许未知布尔标志省略值
        setFlag(body, true);
      } else {
        setFlag(body, next);
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  if (value === undefined || typeof value === 'boolean') return undefined;
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  return typeof raw === 'string' ? raw : undefined;
}

export function flagStrings(args: ParsedArgs, name: string): string[] {
  const value = args.flags[name];
  if (value === undefined || typeof value === 'boolean') return [];
  return Array.isArray(value) ? [...value] : [value as string];
}

export function flagBool(args: ParsedArgs, name: string, fallback = false): boolean {
  const value = args.flags[name];
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  throw new CliUsageError(`参数 --${name} 需要布尔值（true/false），收到：${String(raw)}`);
}

export function flagInt(args: ParsedArgs, name: string): number | undefined {
  const raw = flagString(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new CliUsageError(`参数 --${name} 需要整数，收到：${raw}`);
  }
  return n;
}

export function requireArg(value: string | undefined, label: string): string {
  if (value === undefined || value.trim() === '') {
    throw new CliUsageError(`缺少必需参数：${label}`);
  }
  return value.trim();
}

export function requireFlagString(args: ParsedArgs, name: string, hint?: string): string {
  const value = flagString(args, name);
  if (value === undefined || value.trim() === '') {
    throw new CliUsageError(`缺少必需选项 --${name}${hint ? `（${hint}）` : ''}。`);
  }
  return value.trim();
}

/**
 * 从 `--<flag>`（内联 JSON）或 `--<flag>-file`（JSON 文件路径，`-` 表示 stdin）读取纯 JSON 对象。
 */
export async function readJsonObjectFlag(
  args: ParsedArgs,
  flagName: string,
  options: { required?: boolean; stdin?: () => Promise<string> } = {},
): Promise<JsonObject | undefined> {
  const inline = flagString(args, flagName);
  const file = flagString(args, `${flagName}-file`);
  if (inline !== undefined && file !== undefined) {
    throw new CliUsageError(`--${flagName} 与 --${flagName}-file 不能同时指定。`);
  }
  let raw: string | undefined;
  if (inline !== undefined) {
    raw = inline;
  } else if (file !== undefined) {
    if (file === '-') {
      raw = options.stdin ? await options.stdin() : await readStdinText();
    } else {
      raw = await readFile(file, 'utf8');
    }
  }
  if (raw === undefined) {
    if (options.required) {
      throw new CliUsageError(`必须通过 --${flagName} 或 --${flagName}-file 提供 JSON 对象。`);
    }
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliUsageError(
      `--${flagName} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliUsageError(`--${flagName} 必须是 JSON 对象（例如 {"key":"value"}）。`);
  }
  return parsed as JsonObject;
}

export async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
