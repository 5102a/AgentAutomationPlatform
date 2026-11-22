import { Command, Plus, Search } from 'lucide-react';
import { Hint } from '../ui/tooltip.tsx';

export interface TopBarProps {
  connected: boolean;
  pending: number;
  onOpenPalette: () => void;
  onQuickDispatch: () => void;
}

/**
 * 顶部磨砂毛玻璃遥测状态栏。
 *
 * 「本机已连接」是 `tests/browser.e2e.ts` 的首个就绪信号（它在这个文本出现之前
 * 不会做任何操作），所以连接指示灯与这段文案必须随页面一起渲染，不能等看板
 * 数据回来才出现——文案切换由 `connected` 驱动，元素本身常驻。
 */
export function TopBar({ connected, pending, onOpenPalette, onQuickDispatch }: TopBarProps) {
  return (
    <header className="top">
      <div className="top-inner">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          Agent 自动化平台
        </span>

        <span className={connected ? 'connection live' : 'connection'}>
          <i aria-hidden="true" />
          {connected ? '本机已连接' : '等待连接'}
        </span>

        <span className="top-spacer" />

        <nav className="top-nav" aria-label="快捷导航">
          <a href="#decision-inbox">待我决定{pending > 0 ? ` (${pending})` : ''}</a>
          <a href="#improvements">自迭代进度</a>
        </nav>

        <button type="button" className="cmd-trigger" onClick={onOpenPalette} aria-label="打开命令面板">
          <Search aria-hidden="true" size={15} />
          <span className="cmd-trigger-label">搜索视图、任务与操作</span>
          <kbd>
            <Command aria-hidden="true" size={10} />K
          </kbd>
        </button>

        <Hint label="切到派单表单并聚焦任务名称" side="bottom">
          <button type="button" className="btn-quick" onClick={onQuickDispatch}>
            <Plus aria-hidden="true" size={15} />
            快速派单
          </button>
        </Hint>
      </div>
    </header>
  );
}
