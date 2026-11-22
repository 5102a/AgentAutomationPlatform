import { Inbox } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from './cn.ts';

/**
 * 空态。必须与「读取失败」在视觉上明确区分：这里的虚线灰框表达的是
 * 「服务端确认这里没有东西」，不是「读不到」。调用方要自己保证只在
 * 拿到真实快照后渲染它。
 */
export interface EmptyStateProps {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, icon, className }: EmptyStateProps) {
  return (
    <div className={cn('empty-state', className)}>
      {icon ?? <Inbox aria-hidden="true" size={22} />}
      <strong>{title}</strong>
      {description ? <p>{description}</p> : null}
    </div>
  );
}
