import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * 合并类名：`clsx` 处理条件与数组，`tailwind-merge` 让后写的 Tailwind 工具类
 * 覆盖同属性的前者（例如 `px-2 px-4` → `px-4`）。组件对外暴露 `className`
 * 时必须走它，否则调用方无法可靠地覆盖默认样式。
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
