/** 时间、数字与摘要的统一格式化：所有面板共用一份，避免各处小数位不同。 */

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const stampFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const fullStampFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/** 只显示时分秒，用于 Trace 事件流。 */
export function clockTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : clockFormat.format(date);
}

/** 月-日 时:分，用于列表里的更新时间。 */
export function stampTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : stampFormat.format(date);
}

/** 带秒的完整时间戳，用于操作回执。 */
export function fullStampTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : fullStampFormat.format(date);
}

/**
 * 数字展示：最多三位小数，并去掉尾部多余的零。
 * `27.767` → `27.767`；`30` → `30`；`null` → `—`。
 */
export function numeric(number: unknown): string {
  return typeof number === 'number' ? number.toFixed(3).replace(/\.?0+$/, '') : '—';
}

/** SHA / 标识的缩略：保留首尾，中间省略。`keep` 是保留的尾部位数。 */
export function shortId(value: string | null | undefined, head = 8, keep = 4): string {
  if (!value) return '—';
  return value.length > head + keep + 1 ? `${value.slice(0, head)}…${value.slice(-keep)}` : value;
}

/** 纯前缀截断 + 省略号，用于 hash 类字段。 */
export function shortHash(value: string | null | undefined, keep = 12): string {
  if (!value) return '—';
  return value.length > keep ? `${value.slice(0, keep)}…` : value;
}

/** 布尔契约字段的三态：`null` 表示未记录，不能说成「否」。 */
export function triState(value: boolean | null): string {
  return value === null ? '未记录' : value ? '是' : '否';
}

/** 可空计数的展示：`null` → 未记录。 */
export function countOf(value: number | null): string {
  return value === null ? '未记录' : String(value);
}
