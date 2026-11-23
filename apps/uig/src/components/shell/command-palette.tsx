import { Command } from 'cmdk';
import {
  Cpu,
  GitBranch,
  Inbox,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo } from 'react';
import type { TaskStatus } from '@aap/sdk';
import { VIEW_TITLES } from '../../lib/routes.ts';
import type { ViewId } from '../../lib/store.ts';
import { taskStatusLabels } from '../../labels.ts';
import { Dialog, DialogSurface, DialogTitle } from '../ui/dialog.tsx';
import { NAV_GROUPS } from './nav.ts';

export interface PaletteTask {
  id: string;
  title: string;
  status: TaskStatus;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tasks: readonly PaletteTask[];
  selectedTaskId: string | null;
  onNavigate: (view: ViewId) => void;
  onSelectTask: (taskId: string) => void;
  onQuickDispatch: () => void;
}

const VIEW_ICONS: Partial<Record<ViewId, LucideIcon>> = {
  workers: Cpu,
  plugins: Puzzle,
  'dev-tracks': GitBranch,
  rsi: RotateCcw,
  inbox: Inbox,
};

/**
 * `Cmd+K` / `Ctrl+K` 命令面板（cmdk + Radix Dialog）。
 *
 * 三个分组：视图跳转、任务切换、直达操作。任务列表来自看板快照，因此在看板
 * 还没回来时该分组是空的——这里不用占位假数据填充，避免「搜到一个不存在的
 * 任务」这种更糟的体验。
 */
export function CommandPalette({
  open,
  onOpenChange,
  tasks,
  selectedTaskId,
  onNavigate,
  onSelectTask,
  onQuickDispatch,
}: CommandPaletteProps) {
  const groups = useMemo(
    () => NAV_GROUPS.map(group => ({ label: group.label, items: group.items })).filter(group => group.items.length > 0),
    [],
  );

  // 全局快捷键：Cmd+K / Ctrl+K 开关面板；Esc 由 Radix 处理。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey)) return;
      // 浏览器自身的 Cmd+K 是「搜索地址栏」，这里要抢过来。
      event.preventDefault();
      onOpenChange(!open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  function run(action: () => void) {
    onOpenChange(false);
    action();
  }

  return (
    // 非模态：命令面板只是跳转器，不该锁滚动，也就不该触发 Radix 的滚动锁内联样式
    // 注入（那条注入会被 CSP 拒绝并留一条 console.error）。
    <Dialog open={open} onOpenChange={onOpenChange} modal={false}>
      <DialogSurface className="p-0" onOverlayClick={() => onOpenChange(false)}>
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <Command label="命令面板" loop>
          <div className="cmdk-input-row">
            <Search aria-hidden="true" size={17} />
            <Command.Input placeholder="搜索视图、任务或操作…" autoFocus />
            <kbd className="rounded-xs border border-hairline px-1.5 py-0.5 text-[length:var(--fs-xs)] text-ink-400">ESC</kbd>
          </div>
          <Command.List>
            <Command.Empty className="cmdk-empty">没有匹配的视图、任务或操作。</Command.Empty>

            <Command.Group heading="跳转视图">
              {groups.flatMap(group =>
                group.items.map(item => {
                  const Icon = VIEW_ICONS[item.view];
                  return (
                    <Command.Item
                      key={item.view}
                      value={`视图 ${item.label} ${VIEW_TITLES[item.view]} ${item.hint}`}
                      onSelect={() => run(() => onNavigate(item.view))}
                    >
                      {Icon ? <Icon aria-hidden="true" size={15} /> : <span className="inline-block size-[15px]" aria-hidden="true" />}
                      <span>{item.label}</span>
                      {item.soon ? <span className="cmdk-hint">预告</span> : null}
                    </Command.Item>
                  );
                }),
              )}
            </Command.Group>

            <Command.Group heading="直达操作">
              <Command.Item value="操作 快速派单 新建任务" onSelect={() => run(onQuickDispatch)}>
                <Plus aria-hidden="true" size={15} />
                <span>快速派单</span>
                <span className="cmdk-hint">新建任务</span>
              </Command.Item>
              <Command.Item value="操作 决策收件箱 待我决定 审批 终验" onSelect={() => run(() => onNavigate('inbox'))}>
                <Inbox aria-hidden="true" size={15} />
                <span>打开决策收件箱</span>
                <span className="cmdk-hint">待我决定</span>
              </Command.Item>
            </Command.Group>

            {tasks.length > 0 ? (
              <Command.Group heading={`切换任务（${tasks.length}）`}>
                {tasks.map(task => (
                  <Command.Item
                    key={task.id}
                    value={`任务 ${task.title} ${taskStatusLabels[task.status]} ${task.id}`}
                    onSelect={() => run(() => onSelectTask(task.id))}
                  >
                    <span
                      className="size-1.5 rounded-full bg-current opacity-70"
                      data-status={task.status}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{task.title}</span>
                    <span className="cmdk-hint">{taskStatusLabels[task.status]}</span>
                    {task.id === selectedTaskId ? <span className="cmdk-hint">当前</span> : null}
                  </Command.Item>
                ))}
              </Command.Group>
            ) : null}
          </Command.List>
          <div className="cmdk-foot">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> 选择
            </span>
            <span>
              <kbd>↵</kbd> 打开
            </span>
            <span>
              <kbd>esc</kbd> 关闭
            </span>
          </div>
        </Command>
      </DialogSurface>
    </Dialog>
  );
}
