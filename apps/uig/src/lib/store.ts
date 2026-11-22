import { create } from 'zustand';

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

  setView: (view: ViewId) => void;
  setTaskId: (taskId: string | null) => void;
  setRailExpanded: (expanded: boolean) => void;
  toggleRail: () => void;
  setPaletteOpen: (open: boolean) => void;
  togglePalette: () => void;
  setFocusedObjectId: (id: string | null) => void;
}

export const useAppStore = create<AppState>(set => ({
  view: 'overview',
  taskId: null,
  railExpanded: false,
  paletteOpen: false,
  focusedObjectId: null,

  setView: view => set({ view }),
  setTaskId: taskId => set({ taskId }),
  setRailExpanded: railExpanded => set({ railExpanded }),
  toggleRail: () => set(state => ({ railExpanded: !state.railExpanded })),
  setPaletteOpen: paletteOpen => set({ paletteOpen }),
  togglePalette: () => set(state => ({ paletteOpen: !state.paletteOpen })),
  setFocusedObjectId: focusedObjectId => set({ focusedObjectId }),
}));
