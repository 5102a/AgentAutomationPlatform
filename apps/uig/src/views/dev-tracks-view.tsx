import { GitBranch } from 'lucide-react';
import { DevTracksPanel } from '../dev-tracks-panel.tsx';

/**
 * 开发轨道与发版视图（`?view=dev-tracks`）。
 *
 * 直接复用工作台里的同一份 `DevTracksPanel`——它已经是默认折叠、折叠态零请求、
 * 两块独立 fail-closed 的实现。这里再造一个「总是展开」的变体会让两处口径分叉，
 * 而 e2e 的三态断言只覆盖一处。
 */
export function DevTracksView() {
  return (
    <div className="viewport">
      <p className="muted flex items-center gap-1.5 text-[12px]">
        <GitBranch aria-hidden="true" size={12} />
        并行开发版本、隔离预览与集成合流都经 SDK 读写；折叠时不发任何请求。
      </p>
      <DevTracksPanel />
    </div>
  );
}
