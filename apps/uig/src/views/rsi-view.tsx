import { ExternalLink, ListChecks, RotateCcw } from 'lucide-react';
import { Improvements } from '../improvements.tsx';
import { Card } from '../components/ui/card.tsx';

/**
 * 自迭代视图（`?view=rsi`）。
 *
 * 站内给出候选队列与评测结论；`/rsi.html` 那个独立的静态阶段页仍然保留，
 * 这里只做「在哪儿能找到它」的明确指引，不复制它的一份实现。
 */
export function RsiView() {
  return (
    <div className="viewport">
      <Card className="panel">
        <div className="work-heading">
          <div>
            <h2>
              <RotateCcw aria-hidden="true" size={14} className="mr-1.5 inline text-cyan-300" />
              自迭代控制台
            </h2>
            <div className="mini-label">真实 Trace 取证 → 隔离开发 → 独立评测 → 自动验收</div>
          </div>
          <a href="/rsi.html" className="inline-flex items-center gap-1.5 text-[12.5px]">
            <ExternalLink aria-hidden="true" size={12} />
            打开阶段记录页
          </a>
        </div>
        <p className="muted mt-3">
          候选队列与评测回执由服务端只读投影给出；任何晋级都需要独立评测通过，界面不提供绕过路径。
        </p>
        <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
          <div className="stat-tile">
            <span>推进方式</span>
            <strong className="text-[13px] font-[600]">
              <ListChecks aria-hidden="true" size={13} className="mr-1.5 inline text-emerald-300" />
              自动选题 + 受控派单
            </strong>
          </div>
          <div className="stat-tile">
            <span>硬约束</span>
            <strong className="text-[13px] font-[600]">TCB 与统计门禁永不可放宽</strong>
          </div>
        </div>
      </Card>
      <Improvements />
    </div>
  );
}
