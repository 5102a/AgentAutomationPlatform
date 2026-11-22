import { PowerOff } from 'lucide-react';
import { cn } from './cn.ts';

/**
 * 「状态未知（读取失败）」专用降级卡。
 *
 * 这是 fail-closed 的口径在视觉上的落点：读不到不等于空、更不等于健康。
 * 文字固定为 `UNKNOWN_STATE_LABEL`，`tests/browser.e2e.ts` 会逐字比对
 * （`freeze-state-detail` / `workers-state` / `dev-tracks-state` / `integration-state`），
 * 所以不要在调用点改写文案。
 */
export const UNKNOWN_STATE_LABEL = '状态未知（读取失败）';

export interface StatusUnknownProps {
  /** 服务端或网络给出的原始消息；原样展示，不吞、不改写。 */
  detail?: string;
  /** 额外的操作说明，例如「已作废上一份快照」。 */
  note?: string;
  className?: string;
  /** 覆盖默认提示语；用于「尚未读取」等同样需要熄灯降级的场景。 */
  title?: string;
}

export function StatusUnknown({ detail, note, className, title = UNKNOWN_STATE_LABEL }: StatusUnknownProps) {
  return (
    <div className={cn('status-unknown', className)} role="status">
      <PowerOff aria-hidden="true" size={16} />
      <div className="min-w-0">
        <strong>{title}</strong>
        {detail ? <span>{detail}</span> : null}
        {note ? <span>{note}</span> : null}
      </div>
    </div>
  );
}
