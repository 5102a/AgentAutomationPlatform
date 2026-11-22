import type { Improvement } from '@aap/sdk';
import { shortHash } from './lib/format.ts';

const labels: Record<Improvement['status'], string> = {
  queued: '待派单',
  dispatching: '派单对账中',
  running: '开发中',
  evaluating: '独立评测中',
  review: '等待自动验收',
  approved: '验收通过',
  rejected: '已退回',
  blocked: '未通过',
};
const checkLabels: Record<string, string> = {
  replayed: 'Trace 回放',
  idleHeartbeat: '空闲心跳',
  heartbeatIsComment: '心跳不改变事件游标',
  missingStatus: '缺失任务返回 404',
  invalidCursorStatus: '无效游标返回 400',
  headNoStore: '预览 HEAD 禁止缓存',
  rangeNoStore: '预览 Range 禁止缓存',
  headContract: '预览元数据',
  rangeContract: 'Range 字节与状态',
  missingVersion: '缺失版本返回 404',
  integrityGuard: '内容变更返回 409',
  docsLinksValid: '库内文档链接有效',
  existingContractsIntact: '既有契约未被破坏',
  harnessDocPresent: '工程 Harness 总览存在',
  contextNavigationLinked: '上下文导航已接入',
  moduleBoundariesCovered: '模块边界与依赖红线',
  skillsFrontmatterValid: 'Skills 元数据合法',
  coreSkillsComplete: '核心 Skills 齐备',
  skillsIndexed: 'Skills 索引可导航',
  guardrailRunsClean: '护栏检查通过',
  guardrailCatchesViolations: '护栏能拦截违规',
  launcherAndPkgWired: '启动器与脚本已接线',
  harnessTestPasses: '护栏测试通过',
};
const phases = [
  { label: '自动选题', done: '已选题' },
  { label: '派单与开发', done: '已完成开发' },
  { label: '独立评测', done: '评测通过' },
  { label: '自动验收', done: '已通过' },
] as const;
const completed: Record<Improvement['status'], number> = {
  queued: 1,
  dispatching: 1,
  running: 1,
  evaluating: 2,
  review: 3,
  approved: 4,
  rejected: 3,
  blocked: 1,
};

// A diagram can render this SDK snapshot here without owning any job transitions.
function ImprovementFlow({ status, candidateSha }: Pick<Improvement, 'status' | 'candidateSha'>) {
  const index = status === 'blocked' && candidateSha ? 2 : completed[status];
  return (
    <ol className="improvement-flow" aria-label="自迭代工单进度">
      {phases.map((phase, i) => {
        const current = i === index;
        const stopped = current && (status === 'blocked' || status === 'rejected');
        return (
          <li
            key={phase.label}
            aria-current={current ? 'step' : undefined}
            data-state={i < index ? 'done' : stopped ? 'stopped' : current ? 'current' : 'pending'}
          >
            <strong>{phase.label}</strong>
            <span>{i < index ? phase.done : current ? labels[status] : '待开始'}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 自迭代流程总览。太阳能板式的四段流程图沿用既有类名与 `data-state`，
 * 仅配色换到深曜石体系；`data-passed` 的通过/失败对比也保持原语义。
 */
export function ImprovementsView({ orders, error }: { orders: readonly Improvement[] | null; error: string }) {
  const approved = orders?.filter(order => order.status === 'approved').length ?? 0;
  return (
    <section className="panel work improvements" id="improvements" aria-labelledby="improvement-title">
      <div className="work-heading">
        <div>
          <h2 id="improvement-title">自迭代流程总览</h2>
          <div className="mini-label">真实 Trace → 候选开发 → 独立评测 → 自动验收</div>
        </div>
        {approved > 0 && <span className="status delivered">{approved} 已通过</span>}
      </div>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {orders?.length === 0 && (
        <p className="muted">还没有自迭代工单。发现符合已登记评测配方的 Trace 后会自动派单。</p>
      )}
      {!orders && !error && <p className="muted">读取中…</p>}
      {orders?.map(order => (
        <article className="improvement-item" key={order.stage}>
          <div className="work-heading">
            <h3>{order.title}</h3>
            <span className={`status ${order.status === 'approved' ? 'delivered' : order.status}`}>
              {labels[order.status]}
            </span>
          </div>
          {order.goal && order.goal.objective !== order.title && <p className="muted">{order.goal.objective}</p>}
          <ImprovementFlow status={order.status} candidateSha={order.candidateSha} />
          <div className="improvement-details">
            <section className="improvement-evidence">
              <h4>来源与版本</h4>
              <dl>
                <div>
                  <dt>Trace</dt>
                  <dd>
                    <a href={`/?task=${encodeURIComponent(order.trace.taskId)}`}>
                      v{order.trace.version} · 游标 {order.trace.cursor}
                    </a>
                  </dd>
                </div>
                <div>
                  <dt>基线</dt>
                  <dd>
                    <code title={order.baseSha}>{shortHash(order.baseSha, 8)}</code>
                  </dd>
                </div>
                {order.candidateSha && (
                  <div>
                    <dt>候选</dt>
                    <dd>
                      <code title={order.candidateSha}>{shortHash(order.candidateSha, 8)}</code>
                    </dd>
                  </div>
                )}
              </dl>
            </section>
            <section className="improvement-evidence">
              <h4>评测结果</h4>
              {order.checks && Object.keys(order.checks).length ? (
                <ul className="improvement-checks">
                  {Object.entries(order.checks).map(([key, passed]) => (
                    <li key={key}>
                      <span>{checkLabels[key] ?? key}</span>
                      <strong data-passed={passed}>
                        {passed && order.baselineChecks?.[key] === false
                          ? '基线未通过 → 候选通过'
                          : passed
                            ? '通过'
                            : '失败'}
                      </strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">尚无评测结果</p>
              )}
              {order.reason && <p>{order.reason}</p>}
            </section>
          </div>
          {order.diff && (
            <details>
              <summary>查看候选改动</summary>
              <pre tabIndex={0}>{order.diff}</pre>
            </details>
          )}
        </article>
      ))}
    </section>
  );
}
