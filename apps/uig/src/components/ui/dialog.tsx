import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * Radix Dialog 的薄封装：只补皮肤，不接管行为（焦点陷阱、Esc、关闭语义由 Radix 负责）。
 *
 * **不要给命令面板打开 `modal`**。模态对话框会挂上 Radix 的滚动锁，而
 * `react-remove-scroll-bar` 在锁定时会动态注入一个 `<style>` 元素；服务端下发的是
 * `default-src 'self'` 的 CSP，这次注入必定被拒绝并在控制台留下一条
 * 「Applying inline style violates…」。CSP 是安全边界，不改；命令面板的语义也本来
 * 就不需要模态——它是「随处可唤起的跳转器」，不是阻断式确认框。
 * 因此调用方应使用 `CommandSurface`（非模态 + 自带遮罩），而不是 `DialogContent`。
 */
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DialogPortal = DialogPrimitive.Portal;

export function DialogOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return <DialogPrimitive.Overlay className={cn('cmdk-overlay', className)} {...props} />;
}

export function DialogContent({ className, children, ...props }: ComponentProps<typeof DialogPrimitive.Content>) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content className={cn('cmdk-content', className)} {...props}>
        {children}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

/**
 * 非模态浮层：保留 Radix 的焦点管理与 Esc，但不加滚动锁、不做 aria-modal。
 *
 * 只用 `Presence` 的等价做法——外层 `Root` 传 `modal={false}`，内容仍走 Portal，
 * 遮罩自己做一层点击关闭的区域。这样既不触达 `react-remove-scroll-bar`，
 * 也仍然能从外层 `Root` 继承 `aria-expanded` / `data-state` 语义。
 */
export function DialogSurface({
  className,
  children,
  onOverlayClick,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & { onOverlayClick?: () => void }) {
  return (
    <DialogPrimitive.Portal>
      <div className="cmdk-overlay" aria-hidden="true" onClick={onOverlayClick} />
      <DialogPrimitive.Content className={cn('cmdk-content', className)} {...props}>
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('text-[length:var(--fs-base)] font-semibold text-ink-100', className)} {...props} />;
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description className={cn('mini-label', className)} {...props} />;
}
