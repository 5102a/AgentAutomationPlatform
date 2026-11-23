import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

/**
 * 按钮变体。用 `cva` 声明矩阵，避免每个调用点各写一套类名。
 *
 * 注意：`variant="primary"` / `variant="danger"` 的实质配色由 `app.css` 的
 * `button.primary` / `button.danger` 提供——`tests/browser.e2e.ts` 依赖这两条
 * 旧类名的对比度表现，所以这里是「样式双写」而不是替换。`asChild` 让按钮
 * 能作为 `<a>` 使用而不嵌套交互元素。
 */
const buttonVariants = cva(
  cn(
    'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-sm text-[length:var(--fs-base)] font-semibold',
    'transition-[background,border-color,color,box-shadow,transform] duration-150 ease-out',
    'disabled:pointer-events-none disabled:opacity-50',
    '[&_svg]:size-4 [&_svg]:shrink-0',
  ),
  {
    variants: {
      variant: {
        default: '',
        primary: 'primary',
        danger: 'danger',
        ghost:
          'border-transparent bg-transparent text-ink-200 hover:bg-cyan-400/10 hover:text-ink-50 hover:border-cyan-400/20',
        outline: 'border-hairline-strong bg-obsidian-850/80 text-ink-200 hover:bg-obsidian-700/90 hover:text-ink-50',
        subtle: 'border-hairline bg-obsidian-900/60 text-ink-300 hover:bg-cyan-400/8 hover:text-ink-100',
      },
      size: {
        default: 'h-9 px-3.5 py-2',
        sm: 'h-7.5 px-2.5 py-1 text-[length:var(--fs-xs)] rounded-xs',
        lg: 'h-10 px-5 py-2.5 text-[length:var(--fs-body)]',
        icon: 'size-9 p-0',
      },
      block: {
        true: 'w-full',
        false: '',
      },
    },
    defaultVariants: { variant: 'default', size: 'default', block: false },
  },
);

export interface ButtonProps
  extends ComponentProps<'button'>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export function Button({ className, variant, size, block, asChild = false, type, ...props }: ButtonProps) {
  const Component = asChild ? Slot : 'button';
  // 原生按钮默认 `type` 是 `submit`：任何放进 `<form>` 的次级动作按钮都会顺手提交表单。
  // 这里显式把默认值钉成 `button`；需要提交的调用点自己传 `type="submit"`。
  // `asChild` 渲染的是调用方的元素（常见是 `<a>`），不能注入 `type`。
  return (
    <Component
      className={cn(buttonVariants({ variant, size, block }), className)}
      {...(asChild ? {} : { type: type ?? 'button' })}
      {...props}
    />
  );
}

export { buttonVariants };
