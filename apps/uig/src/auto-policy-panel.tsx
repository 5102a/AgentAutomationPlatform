import { useCallback, useEffect, useState } from 'react';
import { Snowflake, ShieldAlert } from 'lucide-react';
import { createClient, type AutoReleasePolicyList } from '@aap/sdk';
import { fullStampTime } from './lib/format.ts';
import { Button } from './components/ui/button.tsx';
import { Card } from './components/ui/card.tsx';
import { Field } from './components/ui/input.tsx';
import { StatusUnknown, UNKNOWN_STATE_LABEL } from './components/ui/status-unknown.tsx';

const client = createClient();

// `docs/m3-plan.md` 板块 ② 登记的五类硬红线。它们分两层强制，界面必须把这条约束
// 写在操作员眼前，避免误以为熔断与策略是同一层保护：
//
// - 外部权威写 / 支付结算 / 对外发布与 Webhook / aap-release 激活：
//   `src/postgres/auto-policy.ts` 的 `isIrreversibleSideEffect` 命中即永久豁免。
// - TCB 清单改动：由代码工作流入参门禁与反作弊审计强制（`src/orchestration/code-workflow.ts`
//   的 `isTcbProtected` / TCB 根目录判定、`src/rsi/anti-hack.ts` 的 Diff 审计），
//   不产生提交、不进入可交付区，因此根本走不到自动放行这一步。
const HARD_RED_LINES = [
  '外部权威写',
  '支付结算',
  '对外发布 / Webhook',
  'aap-release 激活',
  'TCB 改动',
] as const;

type FreezeAction = 'freeze' | 'unfreeze';

interface ActionResult {
  action: FreezeAction;
  /** 服务端回执里的受影响策略行数。 */
  updatedCount: number;
  /** 本次操作提交的原因；为空表示未填。仅本页面记录，不作为服务端状态展示。 */
  reason: string;
  at: string;
}

export interface AutoPolicyPanelProps {
  /** 操作人标识，写入审计与策略行的 updated_by。 */
  actor?: string;
}

/**
 * 自动放行策略与一键熔断控制面板。
 *
 * 性能约束：面板折叠时不发任何请求，展开后也只读一次；只有用户点「重新读取」
 * 或执行熔断操作才会再读，绝不新增后台高频轮询去拖慢工作台的决策时延。
 *
 * 熔断是否生效只以服务端回读为准：操作完成后立刻重新读取全局状态与策略行，
 * 回读结果与回执不一致时如实报错，不把本地回执当成最终状态。
 *
 * 冻结契约（`tests/browser.e2e.ts`）——改动前逐条核对：
 * - 展开按钮可及名 `展开策略面板` / `收起策略面板`。
 * - `data-testid="freeze-state-detail"` 的 innerText 必须精确等于 `未冻结` / `已冻结` /
 *   `状态未知（读取失败）`；读不到时**不得**显示成「未冻结」。
 * - `freeze-button` / `unfreeze-button` 在未知态必须 `disabled`。
 * - `auto-policy-redline` 必须包含五类硬红线与「永不自动放行」。
 * - 熔断 / 解除后必须出现 /已一键熔断/、/已解除熔断/ 文本。
 */
export function AutoPolicyPanel({ actor = 'operator' }: AutoPolicyPanelProps) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<AutoReleasePolicyList | null>(null);
  const [loading, setLoading] = useState(false);
  // 读取失败标记：为真表示刚才那次读取失败、当前没有可信快照。重读失败时必须把
  // 上一份成功快照一起作废，否则旧数据会被继续当成权威状态展示。
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState<FreezeAction | null>(null);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<ActionResult | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const next = await client.listAutoPolicies(signal);
      if (signal?.aborted) return null;
      setList(next);
      setStale(false);
      setError('');
      return next;
    } catch (failure) {
      if (signal?.aborted) return null;
      // 作废上一份快照：状态未知必须显示为未知，不能被旧值掩盖。
      setList(null);
      setStale(true);
      setError(failure instanceof Error ? failure.message : '自动放行策略暂时无法读取。');
      return null;
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, load]);

  async function toggle(action: FreezeAction) {
    if (busy) return;
    setBusy(action);
    setFeedback('');
    setError('');
    const trimmedReason = reason.trim();
    try {
      const receipt =
        action === 'freeze'
          ? await client.freezeAutoPolicies(actor, trimmedReason.length > 0 ? trimmedReason : undefined)
          : await client.unfreezeAutoPolicies(actor);
      // 回读确认：以服务端最新状态为准，回执只说明这一次调用改了几行。
      const reread = await load();
      setResult({ action, updatedCount: receipt.updatedCount, reason: trimmedReason, at: new Date().toISOString() });
      if (reread === null) {
        // 回读本身失败：load() 已把读取错误写进 error，不覆盖成「不一致」误导操作员。
        return;
      }
      const expected = action === 'freeze';
      const consistent =
        reread.globalFreeze === expected && reread.policies.every(policy => policy.emergencyFreeze === expected);
      if (!consistent) {
        setError(
          `回读与服务端回执不一致：${action === 'freeze' ? '全局熔断' : '解除熔断'} 尚未在策略面上完全生效，请重新读取确认。`,
        );
      } else {
        setFeedback(
          action === 'freeze'
            ? `已一键熔断：服务端回读确认全局熔断生效，覆盖 ${receipt.updatedCount} 条策略行。`
            : `已解除熔断：服务端回读确认全部策略行恢复放行判定，影响 ${receipt.updatedCount} 条策略行。`,
        );
        if (action === 'freeze') setReason('');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '熔断操作失败，请稍后重试。');
    } finally {
      setBusy(null);
    }
  }

  const policies = list?.policies ?? [];
  // 三态而不是布尔：`list === null` 表示「还没读到或读失败」，不能当成「未冻结」。
  // 把未知状态说成可放行，正是最危险的一种误读。
  const known = list !== null;
  const globalFreeze = list?.globalFreeze ?? false;
  const anyRowFrozen = policies.some(policy => policy.emergencyFreeze);
  const frozen = globalFreeze || anyRowFrozen;
  const stateLabel = !known
    ? loading
      ? '读取中…'
      : stale
        ? UNKNOWN_STATE_LABEL
        : '尚未读取'
    : globalFreeze
      ? '已冻结'
      : anyRowFrozen
        ? '部分策略已冻结'
        : '未冻结';
  // 未确认状态时不允许发起任何变更：熔断方向虽更安全，但"盲操作后回读失败"同样会让
  // 操作员以为开关已被确认；解除方向则可能在本不该放行时放行。两者都先要求读完状态。
  const canMutate = busy === null && known;

  return (
    <Card className="auto-policy" aria-labelledby="auto-policy-title" data-testid="auto-policy-panel">
      <div className="work-heading">
        <div>
          <h2 id="auto-policy-title">自动放行策略</h2>
          <div className="mini-label">低风险可逆任务的分级放行与一键收紧</div>
        </div>
        <div className="auto-policy-actions">
          {(known || open) && (
            <span
              className={!known ? 'freeze-badge unknown' : frozen ? 'freeze-badge frozen' : 'freeze-badge'}
              data-testid="freeze-state"
            >
              {stateLabel}
            </span>
          )}
          <Button type="button" size="sm" onClick={() => setOpen(current => !current)} aria-expanded={open}>
            <Snowflake aria-hidden="true" size={13} />
            {open ? '收起策略面板' : '展开策略面板'}
          </Button>
        </div>
      </div>

      {!open && <p className="muted auto-policy-hint">按需读取：展开后才读取策略面，不参与后台轮询。</p>}

      {error && (
        <p role="alert" className="notice auto-policy-alert">
          {error}
        </p>
      )}
      {feedback && (
        <p role="status" className="inbox-feedback ok">
          {feedback}
        </p>
      )}

      {open && (
        <>
          <div className="auto-policy-control">
            <div className="auto-policy-state" aria-live="polite">
              <span className="mini-label">全局熔断状态</span>
              <strong data-testid="freeze-state-detail">{stateLabel}</strong>
              {known && (
                <span className="muted">
                  全局开关 {globalFreeze ? '开' : '关'} · 单行熔断{' '}
                  {policies.filter(policy => policy.emergencyFreeze).length} 条
                </span>
              )}
              {result && (
                <span className="muted">
                  最近一次操作：{result.action === 'freeze' ? '一键熔断' : '解除熔断'} · {fullStampTime(result.at)} · 影响{' '}
                  {result.updatedCount} 条策略行
                  {result.reason ? ` · 原因「${result.reason}」` : ' · 未填原因'} （本页面记录，服务端只回读开关与策略行）
                </span>
              )}
            </div>
            <div className="auto-policy-buttons">
              <Field label="熔断原因（可选）" className="auto-policy-reason">
                <input
                  value={reason}
                  maxLength={2000}
                  disabled={busy !== null}
                  onChange={event => setReason(event.target.value)}
                  placeholder="例如：疑似误放行，先收紧"
                />
              </Field>
              <Button
                type="button"
                variant="danger"
                data-testid="freeze-button"
                disabled={!canMutate || globalFreeze}
                onClick={() => void toggle('freeze')}
              >
                {busy === 'freeze' ? '熔断中…' : '一键熔断'}
              </Button>
              <Button
                type="button"
                data-testid="unfreeze-button"
                disabled={!canMutate || !frozen}
                onClick={() => void toggle('unfreeze')}
              >
                {busy === 'unfreeze' ? '解除中…' : '解除熔断'}
              </Button>
              <Button
                type="button"
                data-testid="policy-reload"
                disabled={busy !== null || loading}
                onClick={() => void load()}
              >
                {loading ? '读取中…' : '重新读取'}
              </Button>
            </div>
          </div>

          <p className="auto-policy-redline" role="note" data-testid="auto-policy-redline">
            <strong>硬红线（永不自动放行）</strong>：{HARD_RED_LINES.join('、')}。
            这五类不可逆外部副作用由服务端代码常量强制，任何策略行与熔断状态都放不开，必须人工审批。
          </p>

          {!known && (
            <StatusUnknown
              className="mt-3"
              note="读取失败时不会把「读不到」渲染成「未冻结」；错误原文见上方提示条，未确认开关状态时两个变更按钮均保持禁用。"
            />
          )}

          <h3>已登记策略（{policies.length}）</h3>
          {policies.length > 0 ? (
            <div className="auto-policy-table-wrap">
              <table className="auto-policy-table" aria-label="自动放行策略列表">
                <thead>
                  <tr>
                    <th scope="col">工作流</th>
                    <th scope="col">启用</th>
                    <th scope="col">连续达标要求</th>
                    <th scope="col">成本上限（分）</th>
                    <th scope="col">要求干净验收</th>
                    <th scope="col">单行熔断</th>
                    <th scope="col">更新人</th>
                    <th scope="col">更新时间</th>
                  </tr>
                </thead>
                <tbody>
                  {policies.map(policy => (
                    <tr key={policy.workflow} data-testid="policy-row" data-workflow={policy.workflow}>
                      <td>
                        <code>{policy.workflow}</code>
                      </td>
                      <td data-value={policy.enabled}>{policy.enabled ? '已启用' : '未启用'}</td>
                      <td>{policy.minConsecutivePasses} 次</td>
                      <td>{policy.maxCostMinor}</td>
                      <td>{policy.requireCleanVerification ? '是' : '否'}</td>
                      <td data-value={policy.emergencyFreeze}>{policy.emergencyFreeze ? '已熔断' : '正常'}</td>
                      <td>{policy.updatedBy}</td>
                      <td>{fullStampTime(policy.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">
              {loading ? '读取中…' : '尚未登记任何自动放行策略；未登记的工作流始终保持人工审批。'}
            </p>
          )}

          <p className="mt-4 flex items-start gap-2 text-[11.5px] text-ink-500">
            <ShieldAlert aria-hidden="true" size={13} className="mt-0.5 shrink-0" />
            策略行只影响「可逆、低风险」任务的放行判定；熔断是操作员侧的一键收紧，两者都不触碰上方的硬红线。
          </p>
        </>
      )}
    </Card>
  );
}
