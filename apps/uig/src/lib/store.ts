import { create } from 'zustand';
import type { PersonaTarget } from './projection.ts';

/**
 * 视图标识。左侧导航的每一项与命令面板的每一个跳转目标都对应这里的一个值。
 * `factory` / `topology` 是 Phase 3–4 的占位预告入口，保留在枚举里是为了让
 * 路由、导航高亮与命令面板只维护一份清单。
 */
export type ViewId =
  | 'overview'
  | 'tasks'
  | 'inbox'
  | 'workers'
  | 'plugins'
  | 'dev-tracks'
  | 'rsi'
  | 'factory'
  | 'topology';

export interface AppState {
  /** 当前视图。由 URL 的 `?view=` 驱动，store 只是它的镜像。 */
  view: ViewId;
  /** 当前选中的任务 ID；`null` 表示尚未选择。 */
  taskId: string | null;
  /** 左侧导航是图标态还是展开态。 */
  railExpanded: boolean;
  /** 命令面板是否打开。 */
  paletteOpen: boolean;
  /** 当前选中的工位 / 对象（Phase 2 起被 2.5D 工厂与拓扑图使用）。 */
  focusedObjectId: string | null;
  /**
   * 拟人检查抽屉当前检查的对象；`null` 表示抽屉收起。
   *
   * 这是**唯一**的选中源：办公室卡片、成员工牌、街区配件、拓扑节点（Phase 3）与
   * 2.5D 画布（Phase 4）都读写它，因此切视图时选中状态不会丢。
   */
  selectedEntity: PersonaTarget | null;

  setView: (view: ViewId) => void;
  setTaskId: (taskId: string | null) => void;
  setRailExpanded: (expanded: boolean) => void;
  toggleRail: () => void;
  setPaletteOpen: (open: boolean) => void;
  togglePalette: () => void;
  setFocusedObjectId: (id: string | null) => void;
  /** 打开抽屉并聚焦某个对象。 */
  selectEntity: (target: PersonaTarget) => void;
  /** 换一个对象但保持抽屉打开。 */
  setSelectedEntity: (target: PersonaTarget | null) => void;
  /** 收起抽屉（保留 `focusedObjectId`，2.5D 相机可以继续盯着它）。 */
  closePersona: () => void;
}

export const useAppStore = create<AppState>(set => ({
  view: 'overview',
  taskId: null,
  railExpanded: false,
  paletteOpen: false,
  focusedObjectId: null,
  selectedEntity: null,

  setView: view => set({ view }),
  setTaskId: taskId => set({ taskId }),
  setRailExpanded: railExpanded => set({ railExpanded }),
  toggleRail: () => set(state => ({ railExpanded: !state.railExpanded })),
  setPaletteOpen: paletteOpen => set({ paletteOpen }),
  togglePalette: () => set(state => ({ paletteOpen: !state.paletteOpen })),
  setFocusedObjectId: focusedObjectId => set({ focusedObjectId }),
  selectEntity: target => set({ selectedEntity: target, focusedObjectId: target.id }),
  setSelectedEntity: selectedEntity =>
    set(state => ({ selectedEntity, focusedObjectId: selectedEntity === null ? state.focusedObjectId : selectedEntity.id })),
  closePersona: () => set({ selectedEntity: null }),
}));
