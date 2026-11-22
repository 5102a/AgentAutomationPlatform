import { ChevronsLeft, ChevronsRight } from 'lucide-react';
import { routeUrl } from '../../lib/routes.ts';
import type { ViewId } from '../../lib/store.ts';
import { Hint } from '../ui/tooltip.tsx';
import { cn } from '../ui/cn.ts';
import { NAV_GROUPS } from './nav.ts';

export interface SideRailProps {
  view: ViewId;
  expanded: boolean;
  pending: number;
  onNavigate: (view: ViewId) => void;
  onToggle: () => void;
}

/**
 * 左侧可折叠科技感图标导航栏。
 *
 * 无障碍：每一项都是真链接（`href="/?view=…"`），因此新标签页打开、复制链接、
 * 键盘 Tab 都照常工作；点击时由 React 拦截并改成 SPA 内导航。
 * 折叠态下标签文字仍然在 DOM 里（只是 `opacity: 0` 且 `pointer-events: none`），
 * 所以屏幕阅读器与 `getByRole('link', { name })` 仍能识别——折叠不该等于失联。
 */
export function SideRail({ view, expanded, pending, onNavigate, onToggle }: SideRailProps) {
  return (
    <aside className="side-rail" aria-label="主导航" data-expanded={expanded}>
      <div className="side-rail-head">
        <span className="rail-mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="rail-wordmark">
          <strong>AAP 指挥台</strong>
          <span>Obsidian</span>
        </span>
      </div>

      <nav aria-label="视图导航" className="grid gap-0.5">
        {NAV_GROUPS.map(group => (
          <div key={group.label}>
            <div className="rail-group-label" aria-hidden={!expanded}>
              {group.label}
            </div>
            {group.items.map(item => {
              const Icon = item.icon;
              const active = view === item.view;
              return (
                <Hint key={item.view} label={item.hint} side="right">
                  <a
                    href={routeUrl({ view: item.view })}
                    className={cn('rail-item mt-0.5')}
                    aria-current={active ? 'page' : undefined}
                    data-soon={item.soon ? 'true' : undefined}
                    onClick={event => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                      event.preventDefault();
                      onNavigate(item.view);
                    }}
                  >
                    <Icon aria-hidden="true" />
                    <span className="rail-label">{item.label}</span>
                    {item.soon ? <span className="rail-soon">预告</span> : null}
                    {item.view === 'inbox' && pending > 0 ? (
                      <span className="rail-badge" aria-label={`${pending} 项待决定`}>
                        {pending}
                      </span>
                    ) : null}
                  </a>
                </Hint>
              );
            })}
          </div>
        ))}
      </nav>

      <div className="rail-foot">
        <Hint label={expanded ? '收起为图标态' : '展开导航标签'} side="right">
          <button
            type="button"
            className="rail-toggle"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-label={expanded ? '收起侧边导航' : '展开侧边导航'}
          >
            {expanded ? <ChevronsLeft aria-hidden="true" size={16} /> : <ChevronsRight aria-hidden="true" size={16} />}
            <span className="rail-label">收起导航</span>
          </button>
        </Hint>
      </div>
    </aside>
  );
}
