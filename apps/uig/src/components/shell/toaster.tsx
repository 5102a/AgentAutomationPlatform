import { Toaster as SonnerToaster } from 'sonner';

/**
 * 全局操作回执通知（sonner）。
 *
 * 深色主题、右下角堆叠、与设计令牌同色系。`closeButton` 让操作员能手动清掉
 * 一条已经看过的回执；`richColors` 关掉，因为我们要的是与 `.gate-*` /
 * `.status.*` 同一套语义色，而不是 sonner 自带的一套。
 */
export function Toaster() {
  return (
    <SonnerToaster
      position="bottom-right"
      theme="dark"
      closeButton
      richColors={false}
      expand={false}
      offset={18}
      gap={10}
      toastOptions={{
        classNames: {
          // 实体暗面 + 令牌阴影：并列在底栏的常驻回执不做实时背景模糊，颜色只取
          // `@theme` 映射出来的表面令牌，不写裸 rgba。
          toast:
            'rounded-md border border-[var(--hairline-strong)] bg-obsidian-900/95 text-ink-100 shadow-[var(--shadow-popover)]',
          title: 'text-[length:var(--fs-base)] font-semibold text-ink-50',
          description: 'text-[length:var(--fs-sm)] text-ink-300',
          actionButton: 'rounded-xs bg-cyan-400/16 text-cyan-300 border border-cyan-400/30',
          cancelButton: 'rounded-xs bg-obsidian-700/90 text-ink-300',
          closeButton: 'bg-obsidian-800 border border-hairline-strong text-ink-300',
          success: 'border-[var(--state-ready-line)]',
          error: 'border-[var(--state-danger-line)]',
          warning: 'border-[var(--state-attention-line)]',
          info: 'border-[var(--state-running-line)]',
        },
      }}
    />
  );
}

export { toast } from 'sonner';
