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
          toast:
            'rounded-md border border-[var(--hairline-strong)] bg-[rgba(10,15,25,0.96)] backdrop-blur-md text-ink-100 shadow-[0_28px_60px_-28px_rgba(0,0,0,0.95)]',
          title: 'text-[13px] font-semibold text-ink-50',
          description: 'text-[12px] text-ink-300',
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
