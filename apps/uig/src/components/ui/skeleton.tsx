import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * 骨架屏。`lines` 控制行数，最后一行收窄到 60%——读起来像正在加载的文本块，
 * 而不是一排等长色条。动画走 CSS 的 shimmer，会被 prefers-reduced-motion 归零。
 */
export interface SkeletonProps extends ComponentProps<'div'> {
  lines?: number;
  height?: number | string;
}

export function Skeleton({ className, lines = 1, height = 14, ...props }: SkeletonProps) {
  return (
    <div className={cn('grid gap-2', className)} role="presentation" aria-hidden="true" {...props}>
      {Array.from({ length: Math.max(1, lines) }, (_, index) => (
        <span
          key={index}
          className="skeleton"
          style={{
            height: typeof height === 'number' ? `${height}px` : height,
            width: lines > 1 && index === lines - 1 ? '60%' : '100%',
          }}
        />
      ))}
    </div>
  );
}
