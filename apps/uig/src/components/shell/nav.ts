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
 * `soon` 是 Phase 3–4 的占位预告（2.5D 工厂、拓扑图）：入口保留、文案说明尚未开放，
 * 而不是藏起来——隐藏入口会让「平台规划了这两块」这件事在界面上消失。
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
    label: '前瞻',
    items: [
      { view: 'factory', label: '2.5D 工厂', hint: 'Phase 4：工位与流水线可视化', icon: Factory, soon: true },
      { view: 'topology', label: '拓扑图', hint: 'Phase 3：任务与依赖拓扑可视化', icon: Network, soon: true },
      { view: 'rsi', label: '自迭代', hint: '候选队列、评测结论与阶段页入口', icon: RotateCcw },
    ],
  },
];

export const NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap(group => group.items);
