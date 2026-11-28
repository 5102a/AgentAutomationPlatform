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
  'watch',
  'w',
  'all',
  'no-reconnect',
  'reconnect',
  'latest-only',
  'keep-schema',
  'drop-schema',
  'no-drop-schema',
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
    if (token === '-w') {
      setFlag('watch', true);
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

/**
 * 读取取值型标志的最后一个值。
 *
 * `parseArgv` 对「未知布尔标志省略值」是宽容的（`--limit --json` 会被解析成
 * `limit: true`）。取值型标志不能静默退化成「未提供」—— 那样命令会用默认值跑，
 * 而用户以为自己改过了 —— 所以「只给了标志本身」一律判成用法错误。
 */
function readValue(
  args: ParsedArgs,
  name: string,
  expectation?: string,
): { raw: string | undefined; repeated: readonly string[] } {
  const value = args.flags[name];
  if (value === undefined) return { raw: undefined, repeated: [] };
  if (typeof value === 'boolean') {
    throw new CliUsageError(
      `参数 --${name} 缺少取值${expectation === undefined ? '' : `（需要 ${expectation}）`}。`,
    );
  }
  const values = Array.isArray(value) ? [...value] : [value];
  return { raw: values[values.length - 1], repeated: values };
}

export function flagString(args: ParsedArgs, name: string, expectation?: string): string | undefined {
  return readValue(args, name, expectation).raw;
}

export function flagStrings(args: ParsedArgs, name: string): string[] {
  return [...readValue(args, name, '至少一个值').repeated];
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

/** 可选整数标志的边界约束；省略某侧即该侧不设限。 */
export interface IntFlagOptions {
  /** 未提供时是否按用法错误处理；缺省 false。 */
  readonly required?: boolean;
  /** 下界（含）；缺省 0，即「非负整数」。 */
  readonly min?: number;
  /** 上界（含）；缺省不设限，留给服务端 schema 作最终裁决，避免与后端常量各存一份。 */
  readonly max?: number;
}

/**
 * 读取非负整数标志（`--name N`）。
 *
 * 缺省返回 undefined；给出时必须是安全整数且落在 `[min, max]` 内，否则抛 `CliUsageError`。
 * 把越界值挡在进程内，可以让脚本拿到稳定的退出码 2，而不是 SDK 透传回来的 4xx。
 */
export function flagNonNegativeInt(
  args: ParsedArgs,
  name: string,
  options: IntFlagOptions & { required: true },
): number;
export function flagNonNegativeInt(
  args: ParsedArgs,
  name: string,
  options?: IntFlagOptions,
): number | undefined;
export function flagNonNegativeInt(
  args: ParsedArgs,
  name: string,
  options: IntFlagOptions = {},
): number | undefined {
  const min = options.min ?? 0;
  const max = options.max;
  const rangeText = max === undefined ? `≥ ${min}` : `${min}..${max}`;
  const raw = readValue(args, name, `${rangeText} 的整数`).raw;
  if (raw === undefined) {
    if (options.required) {
      throw new CliUsageError(`缺少必需选项 --${name}（需要 ${rangeText} 的整数）。`);
    }
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new CliUsageError(`参数 --${name} 需要 ${rangeText} 的整数，收到空值。`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    throw new CliUsageError(`参数 --${name} 需要 ${rangeText} 的整数，收到：${raw}`);
  }
  return n;
}

/**
 * 读取有界数值标志（`--name 0.65`），用于小数阈值。
 *
 * 与 `flagNonNegativeInt` 同型：缺失返回 undefined，越界或非数值一律抛 `CliUsageError`，
 * 让脚本稳定拿到退出码 2。`label` 用于把「0.5..0.95」这类业务区间写进提示语。
 */
export function flagBoundedNumber(
  args: ParsedArgs,
  name: string,
  options: { readonly min: number; readonly max: number; readonly label?: string },
): number | undefined {
  const rangeText = options.label ?? `${options.min}..${options.max}`;
  const raw = readValue(args, name, `${rangeText} 的数值`).raw;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const n = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(n) || n < options.min || n > options.max) {
    throw new CliUsageError(`参数 --${name} 需要 ${rangeText} 之间的数值，收到：${raw}`);
  }
  return n;
}

/** 把白名单渲染成「a、b 或 c」形式，供用法错误提示复用。 */
function describeChoices(allowed: readonly string[]): string {
  if (allowed.length <= 1) return allowed.join('');
  return `${allowed.slice(0, -1).join('、')} 或 ${allowed[allowed.length - 1]}`;
}

/**
 * 读取可选枚举标志：未提供返回 undefined，提供了但不在白名单内即用法错误。
 *
 * 白名单同时充当运行期校验与类型收窄（返回值可直接赋给 SDK 的联合类型），
 * 免得每个命令域各自 `as SomeUnion` 再补一段重复的 if 判断。
 */
export function flagEnum<T extends string>(
  args: ParsedArgs,
  name: string,
  allowed: readonly T[],
  hint?: string,
): T | undefined {
  const raw = readValue(args, name, `${describeChoices(allowed)} 之一`).raw;
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!(allowed as readonly string[]).includes(value)) {
    throw new CliUsageError(
      `--${name} 必须是 ${describeChoices(allowed)}${hint ? `（${hint}）` : ''}，收到：${value}。`,
    );
  }
  return value as T;
}

/** 读取必需枚举标志：缺失与越界都按用法错误处理。 */
export function requireEnumFlag<T extends string>(
  args: ParsedArgs,
  name: string,
  allowed: readonly T[],
  hint?: string,
): T {
  const value = flagEnum(args, name, allowed, hint);
  if (value === undefined) {
    throw new CliUsageError(
      `缺少必需选项 --${name}，可选值：${describeChoices(allowed)}${hint ? `（${hint}）` : ''}。`,
    );
  }
  return value;
}

/** 判断标志是否被显式给出（不关心取值），用于「二选一」与可选开关。 */
export function flagProvided(args: ParsedArgs, name: string): boolean {
  return args.flags[name] !== undefined;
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
    const msg = error instanceof Error ? error.message : String(error);
    const psHint = msg.includes('Expected property name') || process.platform === 'win32'
      ? `（提示：PowerShell 下内联 JSON 引号易被吞，建议改用 --${flagName}-file <path.json> 或 --spec <plan.json>）`
      : '';
    throw new CliUsageError(
      `--${flagName} 不是合法 JSON：${msg}${psHint}`,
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
