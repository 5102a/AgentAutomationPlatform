import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * 状态徽标。`tone` 与语义状态色一一对应，用 CSS 变量而不是 Tailwind 调色板，
 * 以便与 `.status.*` / `.freeze-badge` 等既有类名保持同一套取值。
 */
const badgeVariants = cva(
  cn(
    'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5',
    'text-[length:var(--fs-xs)] font-semibold leading-5 tracking-[0.01em]',
    '[&_svg]:size-3 [&_svg]:shrink-0',
  ),
  {
    variants: {
      tone: {
        neutral: 'border-[var(--state-muted-line)] bg-[var(--state-muted-bg)] text-[var(--state-muted-fg)]',
        ready: 'border-[var(--state-ready-line)] bg-[var(--state-ready-bg)] text-[var(--state-ready-fg)]',
        running: 'border-[var(--state-running-line)] bg-[var(--state-running-bg)] text-[var(--state-running-fg)]',
        attention:
          'border-[var(--state-attention-line)] bg-[var(--state-attention-bg)] text-[var(--state-attention-fg)]',
        danger: 'border-[var(--state-danger-line)] bg-[var(--state-danger-bg)] text-[var(--state-danger-fg)]',
        outline: 'border-hairline-strong bg-transparent text-ink-300',
      },
      dot: { true: '', false: '' },
    },
    defaultVariants: { tone: 'neutral', dot: false },
  },
);

export interface BadgeProps extends ComponentProps<'span'>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, dot, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      {dot ? <span className="size-1.5 rounded-full bg-current" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export { badgeVariants };
