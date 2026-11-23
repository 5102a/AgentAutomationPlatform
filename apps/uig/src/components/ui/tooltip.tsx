import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn.ts';

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export function TooltipContent({ className, sideOffset = 6, ...props }: ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        sideOffset={sideOffset}
        className={cn(
          'z-[var(--z-toast)] max-w-[280px] rounded-sm border border-cyan-400/26 bg-obsidian-850/97 px-2.5 py-1.5',
          // ACP §2.0：阴影与字号一律取令牌，不做实时背景模糊（它与页面同帧合成）。
          'text-[length:var(--fs-xs)] font-medium text-ink-100 shadow-[var(--shadow-elevated)]',
          className,
        )}
        {...props}
      />
    </TooltipPrimitive.Portal>
  );
}

/** 行内便捷包装：给单个元素挂一行悬停说明。 */
export function Hint({ label, children, side = 'top' }: { label: ReactNode; children: ReactNode; side?: 'top' | 'right' | 'bottom' | 'left' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}
