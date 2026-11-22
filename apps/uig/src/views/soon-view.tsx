import type { LucideIcon } from 'lucide-react';
import { Construction, ExternalLink } from 'lucide-react';
import { VIEW_TITLES } from '../lib/routes.ts';
import type { ViewId } from '../lib/store.ts';

export interface SoonViewProps {
  view: ViewId;
  icon: LucideIcon;
  phase: string;
  headline: string;
  body: string;
  levels: ReadonlyArray<{ title: string; text: string }>;
}

/**
 * Phase 占位预告页。
 *
 * 存在的意义是「把路线图放到界面上」而不是画一个假界面：明确标出这是尚未开放的
 * 能力、属于哪个阶段、准备做什么，绝不渲染任何伪造的数据或可点击的假入口。
 */
export function SoonView({ view, icon: Icon, phase, headline, body, levels }: SoonViewProps) {
  return (
    <div className="viewport">
      <div className="preview-stage">
        <span className="phase-chip">
          <Construction aria-hidden="true" size={12} />
          {phase} · 预告
        </span>
        <Icon aria-hidden="true" size={38} className="text-cyan-300/70" />
        <h2>{headline}</h2>
        <p>{body}</p>
        <div className="preview-levels">
          {levels.map(level => (
            <div key={level.title}>
              <strong>{level.title}</strong>
              {level.text}
            </div>
          ))}
        </div>
        <p className="muted">
          当前入口只做预告：{VIEW_TITLES[view]} 尚未实现，页面不会展示任何虚构的运行时状态。
        </p>
        <a href="/rsi.html" className="inline-flex items-center gap-1.5 text-[12.5px]">
          <ExternalLink aria-hidden="true" size={12} />
          先去自迭代阶段页
        </a>
      </div>
    </div>
  );
}
