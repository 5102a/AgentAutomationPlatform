import type { ReactNode } from 'react';
import { Command, Plus, Search } from 'lucide-react';
import { Hint } from '../ui/tooltip.tsx';

export interface TopBarProps {
  connected: boolean;
  pending: number;
  telemetry?: ReactNode;
  onOpenPalette: () => void;
  onQuickDispatch: () => void;
}

/**
 * 顶部单行紧凑遥测状态栏（合并了平台连接、只读遥测胶囊与快捷操作，最大化主内容区）。
 *
 * 「本机已连接」是 `tests/browser.e2e.ts` 的首个就绪信号，元素常驻渲染。
 */
export function TopBar({ connected, pending, telemetry, onOpenPalette, onQuickDispatch }: TopBarProps) {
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

        {telemetry ? <div className="top-inline-telemetry">{telemetry}</div> : null}

        <span className="top-spacer" />

        <nav className="top-nav" aria-label="快捷导航">
          <a href="#decision-inbox">待决{pending > 0 ? ` (${pending})` : ''}</a>
          <a href="#improvements">自迭代</a>
        </nav>

        <button type="button" className="cmd-trigger" onClick={onOpenPalette} aria-label="打开命令面板">
          <Search aria-hidden="true" size={14} />
          <span className="cmd-trigger-label">搜索</span>
          <kbd>
            <Command aria-hidden="true" size={10} />K
          </kbd>
        </button>

        <Hint label="切到派单表单并聚焦任务名称" side="bottom">
          <button type="button" className="btn-quick" onClick={onQuickDispatch}>
            <Plus aria-hidden="true" size={14} />
            快速派单
          </button>
        </Hint>
      </div>
    </header>
  );
}
