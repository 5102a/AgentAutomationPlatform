import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * 输入框。视觉完全交给 `app.css` 里的 `input` 规则（含聚焦辉光与占位色），
 * 这里只补上布局相关的工具类，保证与按钮同一套高度与圆角。
 */
export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn('h-9 rounded-sm', className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<'textarea'>) {
  return <textarea className={cn('rounded-sm leading-normal', className)} {...props} />;
}

export function Select({ className, ...props }: ComponentProps<'select'>) {
  return <select className={cn('h-9 rounded-sm', className)} {...props} />;
}

export interface FieldProps extends ComponentProps<'label'> {
  label: string;
}

/**
 * 表单行：标签 + 控件。
 *
 * 标签文本必须是控件 `<label>` 内的**唯一**可及名来源——`tests/browser.e2e.ts`
 * 用 `getByLabel('任务名称', { exact: true })` 定位输入框。因此这里不追加任何
 * 提示性文字：多一个字符就会让 exact 匹配失败。需要说明的提示放到控件外。
 */
export function Field({ label, className, children, ...props }: FieldProps) {
  return (
    <label className={cn('grid gap-1.5', className)} {...props}>
      {label}
      {children}
    </label>
  );
}

/** 表单行的提示文字，渲染在 `<label>` 之外，不参与可及名计算。 */
export function FieldHint({ className, ...props }: ComponentProps<'p'>) {
  return <p className={cn('text-[length:var(--fs-xs)] font-normal text-ink-500', className)} {...props} />;
}
