import * as TabsPrimitive from '@radix-ui/react-tabs';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

export const Tabs = TabsPrimitive.Root;

export function TabsList({ className, ...props }: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn(
        'inline-flex items-center gap-1 rounded-sm border border-hairline bg-obsidian-900/60 p-1',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        'inline-flex items-center gap-1.5 rounded-xs border border-transparent px-3 py-1.5',
        'text-[length:var(--fs-caption)] font-semibold text-ink-300 transition-colors duration-150',
        'hover:bg-cyan-400/8 hover:text-ink-100',
        'data-[state=active]:border-cyan-400/34 data-[state=active]:bg-gradient-to-r',
        'data-[state=active]:from-cyan-400/16 data-[state=active]:to-cyan-400/4',
        'data-[state=active]:text-ink-50',
        '[&_svg]:size-3.5',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content className={cn('mt-3.5', className)} {...props} />;
}
