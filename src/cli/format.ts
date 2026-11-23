import { ApiError } from '@aap/sdk';
import { CliUsageError } from './args.ts';

/**
 * CLI 统一输出格式器与退出码契约。
 *
 * 退出码（面向脚本与外部 Agent 编排的稳定契约）：
 * - 0：成功；
 * - 2：命令行参数或用法错误（`CliUsageError`）；
 * - 3：AAP API 4xx 错误（参数校验 400、权限 403、资源缺失 404、状态冲突 409）；
 * - 4：AAP API 5xx / 503（服务端未装配该能力或内部故障）；
 * - 5：网络错误或本机 AAP 服务不可达；
 * - 1：其它未归类错误。
 */

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_API_CLIENT = 3;
export const EXIT_API_SERVER = 4;
export const EXIT_NETWORK = 5;

export interface OutputStream {
  write(chunk: string): void;
}

export interface FormatContext {
  readonly json: boolean;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
}

export function emitJson(stream: OutputStream, value: unknown): void {
  stream.write(JSON.stringify(value, null, 2) + '\n');
}

export function emitResult(ctx: FormatContext, data: unknown, humanText?: string): void {
  if (ctx.json || humanText === undefined) {
    emitJson(ctx.stdout, data);
    return;
  }
  ctx.stdout.write(humanText.endsWith('\n') ? humanText : humanText + '\n');
}

/** 对齐输出纯文本表格（兼容中文全角宽度估算）。 */
export function renderTable(
  headers: readonly string[],
  rows: ReadonlyArray<readonly string[]>,
): string {
  if (rows.length === 0) return '（无记录）';
  const widths = headers.map((header, col) =>
    Math.max(displayWidth(normalizeCell(header)), ...rows.map(row => displayWidth(normalizeCell(row[col] ?? '')))),
  );
  const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - displayWidth(text)));
  const headLine = headers.map((h, i) => pad(normalizeCell(h), widths[i]!)).join('  ');
  const sepLine = widths.map(w => '-'.repeat(Math.min(w, 40))).join('  ');
  const bodyLines = rows.map(row => headers.map((_, i) => pad(normalizeCell(row[i] ?? ''), widths[i]!)).join('  '));
  return [headLine, sepLine, ...bodyLines].join('\n');
}

/** 单元格内的换行与制表符会破坏终端表格对齐，统一折叠为单空格。 */
function normalizeCell(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').trim();
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x2e7f ? 2 : 1;
  }
  return width;
}

export function shortId(value: string | null | undefined, len = 10): string {
  if (!value) return '-';
  return value.length <= len ? value : value.slice(0, len);
}

export function formatError(ctx: FormatContext, error: unknown): number {
  if (error instanceof CliUsageError) {
    if (ctx.json) {
      emitJson(ctx.stderr, { ok: false, kind: 'usage_error', message: error.message });
    } else {
      ctx.stderr.write(`参数错误：${error.message}\n`);
    }
    return EXIT_USAGE;
  }
  if (error instanceof ApiError) {
    const code = error.status >= 500 ? EXIT_API_SERVER : EXIT_API_CLIENT;
    if (ctx.json) {
      emitJson(ctx.stderr, { ok: false, kind: 'api_error', status: error.status, message: error.message });
    } else {
      ctx.stderr.write(`API 错误（HTTP ${error.status}）：${error.message}\n`);
    }
    return code;
  }
  const message = error instanceof Error ? error.message : String(error);
  const causeCode = (error as { cause?: { code?: string }; code?: string })?.cause?.code
    ?? (error as { code?: string })?.code;
  const isNetwork = causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND'
    || causeCode === 'ETIMEDOUT' || /fetch failed|ECONNREFUSED/i.test(message);
  if (isNetwork) {
    if (ctx.json) {
      emitJson(ctx.stderr, {
        ok: false,
        kind: 'network_error',
        message: `无法连接 AAP 服务：${message}`,
      });
    } else {
      ctx.stderr.write(`连接失败：无法访问 AAP 服务（${message}）。请确认服务已启动（aap service start）或检查 --api 地址。\n`);
    }
    return EXIT_NETWORK;
  }
  if (ctx.json) {
    emitJson(ctx.stderr, { ok: false, kind: 'error', message });
  } else {
    ctx.stderr.write(`执行失败：${message}\n`);
  }
  return EXIT_ERROR;
}
