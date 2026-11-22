import {
  Cpu,
  Factory,
  GitBranch,
  Inbox,
  LayoutDashboard,
  ListChecks,
  Network,
  Puzzle,
  RotateCcw,
  type LucideIcon,
} from 'lucide-react';
import type { ViewId } from '../../lib/store.ts';

/**
 * 左侧导航的唯一清单：SideRail 与 CommandPalette 都从这里读，避免两处各写一份
 * 后新增视图漏掉一处。
 *
 * `soon` 是尚未开放的占位预告标记：入口保留、文案说明尚未开放，而不是藏起来——
 * 隐藏入口会让「平台规划了这块」这件事在界面上消失。M6 Phase 0–4 全部落地后，
 * `factory` 与 `topology` 已正式上架，不再带 `soon`。
 */
export interface NavItem {
  view: ViewId;
  label: string;
  hint: string;
  icon: LucideIcon;
  soon?: boolean;
}

export const NAV_GROUPS: ReadonlyArray<{ label: string; items: readonly NavItem[] }> = [
  {
    label: '可视化大盘',
    items: [
      {
        view: 'factory',
        label: '2.5D 工厂',
        hint: '切面体素拟人办公工厂（实时 2.5D 大盘）',
        icon: Factory,
      },
      {
        view: 'topology',
        label: '拓扑图',
        hint: '平台设施拓扑与 Leader→大组→小组 DAG',
        icon: Network,
      },
    ],
  },
  {
    label: '指挥台',
    items: [
      { view: 'overview', label: '工作台总览', hint: '派单、任务详情与全部观测面板', icon: LayoutDashboard },
      { view: 'tasks', label: '任务列表', hint: '按状态浏览任务并查看详情', icon: ListChecks },
      { view: 'inbox', label: '决策收件箱', hint: '待你决定的审批与终验', icon: Inbox },
    ],
  },
  {
    label: '运行时',
    items: [
      { view: 'workers', label: 'Worker 池', hint: '心跳、排水与僵尸租约回收', icon: Cpu },
      { view: 'plugins', label: '插件与优化器', hint: '领域插件目录与多轨受控优化器', icon: Puzzle },
      { view: 'dev-tracks', label: '开发轨道与发版', hint: '并行开发版本、隔离预览与集成合流', icon: GitBranch },
    ],
  },
  {
    label: '自迭代',
    items: [
      { view: 'rsi', label: '自迭代', hint: '候选队列、评测结论与阶段页入口', icon: RotateCcw },
    ],
  },
];

export const NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap(group => group.items);
