import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * 毛玻璃卡片族。`Card` 复用 `.panel` 的结构与身份（e2e 与既有页面都按它取样式），
 * 其余分片只做布局，不引入新的视觉语言。
 */
export function Card({ className, ...props }: ComponentProps<'section'>) {
  return <section className={cn('panel', className)} {...props} />;
}

export function CardHeader({ className, ...props }: ComponentProps<'header'>) {
  return <header className={cn('flex flex-wrap items-start justify-between gap-3', className)} {...props} />;
}

export function CardTitle({ className, ...props }: ComponentProps<'h2'>) {
  // 17px 落在 --fs-md（16px）与 --fs-lg（20px）之间，标题卡位取 --fs-md 并以字重提层级。
  return <h2 className={cn('text-[length:var(--fs-md)] font-[640] tracking-[-0.008em] text-ink-100', className)} {...props} />;
}

export function CardDescription({ className, ...props }: ComponentProps<'p'>) {
  return <p className={cn('mini-label', className)} {...props} />;
}

export function CardContent({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('mt-3.5 grid gap-2.5', className)} {...props} />;
}

export function CardFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('mt-3.5 flex flex-wrap items-center justify-between gap-2.5', className)} {...props} />;
}
