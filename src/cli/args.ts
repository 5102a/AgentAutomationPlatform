/**
 * 零依赖命令行参数解析器（仅使用 Node 标准库）。
 *
 * 显式区分位置参数、键值对选项（`--key value` / `--key=value`）与布尔标志，
 * 支持 `--` 终止选项扫描。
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
  'help', 'h', 'json', 'all', 'fix', 'gc', 'dry-run', 'force', 'skip-build', 'by-version',
  'tree', 'events', 'merge', 'reject', 'include-localhost', 'disable', 'remove',
]);

export function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let afterDoubleDash = false;

  const setFlag = (key: string, value: string | boolean) => {
    const existing = flags[key];
    if (existing === undefined || typeof value === 'boolean') {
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
    if (token.startsWith('--')) {
      const body = token.slice(2);
      if (body === '') continue;
      const eq = body.indexOf('=');
      if (eq >= 0) {
        setFlag(body.slice(0, eq), body.slice(eq + 1));
        continue;
      }
      if (BOOLEAN_FLAGS.has(body)) {
        setFlag(body, true);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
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

export function flagBool(args: ParsedArgs, name: string, fallback = false): boolean {
  const value = args.flags[name];
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  throw new CliUsageError(`参数 --${name} 需要布尔值（true/false），收到：${String(raw)}`);
}

export interface IntFlagOptions {
  readonly required?: boolean;
  readonly min?: number;
  readonly max?: number;
}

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

function describeChoices(allowed: readonly string[]): string {
  if (allowed.length <= 1) return allowed.join('');
  return `${allowed.slice(0, -1).join('、')} 或 ${allowed[allowed.length - 1]}`;
}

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

export function assertAllowedFlags(args: ParsedArgs, allowed: readonly string[], usageLabel: string): void {
  const ok = new Set([...allowed, 'json', 'help', 'h']);
  const bad = Object.keys(args.flags).filter(k => !ok.has(k));
  if (bad.length > 0) {
    throw new CliUsageError(`${usageLabel} 不支持的选项：${bad.map(f => `--${f}`).join(', ')}。`);
  }
}
