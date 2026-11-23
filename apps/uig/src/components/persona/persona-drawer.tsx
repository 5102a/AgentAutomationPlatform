import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BadgeCheck,
  Ban,
  Check,
  CircleSlash,
  Download,
  ExternalLink,
  FileSearch,
  Loader2,
  PlugZap,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Trash2,
  X,
} from 'lucide-react';
import { ApiError, createClient, type ApprovalView, type AutoReleaseDecision, type TaskStatus } from '@aap/sdk';
import {
  availabilityMessage,
  STEP_STATUS_LABELS,
  TASK_STATUS_LABELS,
  type AgentModel,
  type DeskModel,
  type DistrictModel,
  type OfficeModel,
  type PersonaTarget,
  type Tone,
} from '../../lib/projection.ts';
import { shortHash, stampTime } from '../../lib/format.ts';
import { useAppStore } from '../../lib/store.ts';
import { Button } from '../ui/button.tsx';
import { Badge } from '../ui/badge.tsx';
import { StatusUnknown } from '../ui/status-unknown.tsx';
import { toast } from '../shell/toaster.tsx';
import { usePersonaEntityLoading, usePersonaSources } from './persona-provider.tsx';
import { PersonaFigure, moodLabel } from './persona-figure.tsx';
import { DeskGauge } from './office-card.tsx';

const client = createClient();

/**
 * 统一悬浮毛玻璃「拟人检查抽屉」。
 *
 * 它投影四类对象的真实拟人档案：整间任务办公室 / 单个 Leader 或成员小人 / 办公桌
 * 进度 / 平台基础设施配件（街区）。所有读数都来自 `@aap/sdk`，所有写操作都是既有
 * SDK 方法的再排布——不新增任何服务端权限（设计稿 I5）。
 *
 * **契约边界（务必遵守）**：这里只使用全新的 `data-persona-*` 属性，绝不复用
 * `tests/browser.e2e.ts` 冻结的 `data-testid` 或 `.gate-*` / `.inbox-*` 语义类名。
 * 抽屉里也绝不放 `<video>`——全站只允许任务详情处存在一个视频元素。
 *
 * 未知态（`StatusUnknown`）在本抽屉里的含义：该实体所属街区读不到 → 全部写操作禁用，
 * 并如实写「本机未装配该能力」，绝不把「读不到」当成「没有」。
 */

type ActionKey = string;

const TASK_STATUS_TONE: Record<TaskStatus, Tone> = {
  queued: 'neutral',
  running: 'running',
  review: 'attention',
  delivered: 'ready',
  rejected: 'danger',
  failed: 'danger',
};

/** 自动放行评估结论的中文口径：四态一一对应服务端 `AutoReleaseDecision`。 */
const AUTO_RELEASE_DECISION_LABELS: Record<AutoReleaseDecision, string> = {
  auto_approved: '已自动放行',
  manual_required: '需要人工验收',
  blocked_irreversible: '被不可逆硬红线拦住',
  blocked_frozen: '策略处于熔断冻结',
};

function personaTitle(target: PersonaTarget, office: OfficeModel | null, agent: AgentModel | null, district: DistrictModel | null): string {
  switch (target.kind) {
    case 'office':
      return office?.title ?? '办公室';
    case 'agent':
      return agent?.name ?? '成员';
    case 'desk':
      return agent?.desk.title ?? office?.title ?? '办公桌';
    case 'district':
      return district?.name ?? '基础设施';
  }
}

function personaRole(target: PersonaTarget, agent: AgentModel | null): string {
  switch (target.kind) {
    case 'office':
      return '任务办公室';
    case 'agent':
      if (!agent) return '成员';
      if (agent.isLeader) return 'Leader 指挥官';
      return agent.tier === 1 ? '大组成员' : '小组成员';
    case 'desk':
      return '办公桌 · 版本进度';
    case 'district':
      return '平台基础设施配件';
  }
}

/** 失败呈现：只给「HTTP 状态 + 服务端消息」，绝不渲染堆栈。 */
function describeFailure(failure: unknown, fallback: string): string {
  if (failure instanceof ApiError) return `HTTP ${failure.status}：${failure.message}`;
  if (failure instanceof Error && failure.message) return failure.message;
  return fallback;
}

export function PersonaDrawer() {
  const target = useAppStore(state => state.selectedEntity);
  const close = useAppStore(state => state.closePersona);
  const selectEntity = useAppStore(state => state.selectEntity);
  const sources = usePersonaSources();
  const [busy, setBusy] = useState<ActionKey | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; message: string } | null>(null);
  const targetKey = target ? `${target.kind}:${target.id}` : '';
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;
  const closeRef = useRef<HTMLButtonElement | null>(null);
  /** 打开抽屉前的焦点元素：关闭时归还，键盘用户不会丢位置。 */
  const returnFocusRef = useRef<HTMLElement | null>(null);
  // 窄屏（<1180px）抽屉铺满整屏，必须带遮罩并阻断背景：宽屏则保持画布可操作。
  const narrow = useMediaQuery('(max-width: 1179px)');

  // 抽屉打开的任务实体按需读取树与详情（只读一次，不轮询）。
  // 三类任务实体的 `taskId` 都由投影层填好；只有街区配件没有所属任务。
  const taskId = target?.kind === 'district' ? undefined : target?.taskId ?? undefined;
  usePersonaEntityLoading(taskId);

  useEffect(() => {
    setFeedback(null);
  }, [target?.kind, target?.id]);

  // Esc 收起抽屉（键盘可及性；与 Radix 的对话框不同，这里不抢焦点）。
  useEffect(() => {
    if (!target) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, close]);

  /* 焦点管理（ACP §4.6：打开时聚焦首个可交互元素，关闭后焦点回到触发处）。
     打开与关闭各走一次，用 `target?.id` 作为判据：换实体不重置焦点。 */
  const openId = target?.id ?? null;
  useEffect(() => {
    if (openId === null) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // 下一帧再聚焦：抽屉要先挂载出来（`target` 变 null → 有值）。
    const id = window.requestAnimationFrame(() => closeRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [openId]);

  const openRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = openRef.current;
    openRef.current = openId;
    if (previous === null || openId !== null) return;
    // 刚关闭：焦点归还给触发抽屉的那个元素（若它还在文档里）。
    const targetEl = returnFocusRef.current;
    returnFocusRef.current = null;
    if (targetEl && targetEl.isConnected) {
      const id = window.requestAnimationFrame(() => targetEl.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [openId]);

  const office = useMemo(() => {
    if (!target || target.kind === 'district') return null;
    const id = target.taskId ?? null;
    if (!id) return null;
    return sources.officeOf(id);
  }, [target, sources]);

  const agent = useMemo(() => {
    if (!target || target.kind === 'district' || target.kind === 'office') return null;
    const owner = office ?? null;
    if (!owner) return null;
    const agentId = target.kind === 'desk' ? target.id.split(':')[1] : target.id;
    const candidateTask = target.kind === 'desk' ? target.id.split(':')[1] : target.id.replace(/^agent:/, '');
    return (
      owner.members.find(member => member.id === agentId) ??
      owner.members.find(member => member.taskId === candidateTask) ??
      owner.leader
    );
  }, [target, office]);

  const district = useMemo(() => {
    if (!target || target.kind !== 'district') return null;
    return sources.districts.list.find(item => item.id === target.districtId) ?? null;
  }, [target, sources.districts]);

  /**
   * 失败恢复用的任务详情：与「关联产物」读同一份 `sources.details`。
   *
   * 重新派发必须回放**真实**的 `input` / `goal`（`POST /tasks/:id/replan` 的二分
   * 之一），所以这里只认已经读到的详情；没读到就不给按钮，避免凭猜的输入造出
   * 一个语义漂移的新版本。
   */
  const recoverable = useMemo(() => {
    if (!office) return null;
    if (office.status !== 'failed' && office.status !== 'rejected') return null;
    const detail = sources.details[office.taskId];
    if (!detail?.task.input) return null;
    return detail.task;
  }, [office, sources.details]);

  const run = useCallback(
    async (
      key: ActionKey,
      label: string,
      action: () => Promise<string | { kind: 'ok' | 'err'; message: string }>,
    ) => {
      const originKey = activeTargetRef.current;
      setBusy(key);
      setFeedback(null);
      try {
        const result = await action();
        if (activeTargetRef.current !== originKey) return;
        const normalized = typeof result === 'string' ? { kind: 'ok' as const, message: result } : result;
        setFeedback(normalized);
        if (normalized.kind === 'ok') {
          toast.success(label);
        } else {
          toast.warning(label);
        }
      } catch (failure) {
        if (activeTargetRef.current !== originKey) return;
        const message = describeFailure(failure, `${label}失败，请稍后重试。`);
        setFeedback({ kind: 'err', message });
      } finally {
        if (activeTargetRef.current === originKey) {
          setBusy(null);
        }
      }
    },
    [],
  );

  if (!target) return null;

  const title = personaTitle(target, office, agent, district);
  const role = personaRole(target, agent);
  const desk: DeskModel | null = agent?.desk ?? office?.leader?.desk ?? office?.members[0]?.desk ?? null;
  const unknown =
    (target.kind === 'district' && district !== null && (district.state === 'unknown_503' || district.state === 'failed')) ||
    (target.kind !== 'district' && sources.platformAvailability === 'unknown_503');

  const bubble = agent?.bubble ?? null;
  const tone: Tone = district?.tone ?? bubble?.tone ?? (office ? TASK_STATUS_TONES_MAP[office.status] : 'neutral');

  const pendingApprovals: ApprovalView[] =
    target.kind === 'district' || !taskId
      ? []
      : (sources.inbox.data?.pendingApprovals ?? []).filter(item => item.taskId === taskId && item.status === 'pending');

  return (
    <>
      {/* 窄屏遮罩：抽屉在 <1180px 铺满整屏，必须阻断背景并支持点击关闭。
          宽屏不挂遮罩——画布仍需可操作（点空白地面取消选中）。 */}
      {narrow ? (
        <div className="persona-scrim" aria-hidden="true" onClick={close} data-persona-scrim />
      ) : null}
      <aside
        className="persona-drawer"
        role="dialog"
        aria-modal={narrow ? true : undefined}
        aria-label="拟人检查抽屉"
        data-persona-drawer
        data-persona-kind={target.kind}
        data-persona-id={target.id}
        data-persona-unknown={unknown ? 'true' : 'false'}
      >
        <header className="persona-drawer-head" data-tone={tone}>
          <PersonaFigure
            tone={tone}
            mood={agent?.mood ?? (district?.state === 'ready' ? 'idle' : 'stuck')}
            isLeader={agent?.isLeader ?? false}
            badge={taskId ? taskId.slice(0, 4) : null}
            size={54}
          />
          <div className="persona-drawer-id">
            <span className="persona-drawer-role">{role}</span>
            <h2 title={title}>{title}</h2>
            <div className="persona-drawer-badges">
              {/* 任务状态与「小人动作」是两个不同的事实（状态由服务端给，动作由派生规则给），
                  但当动作被任务状态唯一决定时（review → 待验收），只显示一个，避免同一个
                  词出现两次让人以为重复渲染了。 */}
              {office ? (
                <Badge
                  tone={badgeTone(TASK_STATUS_TONES_MAP[office.status])}
                  dot
                  title={`任务状态：${TASK_STATUS_LABELS[office.status]}`}
                >
                  {TASK_STATUS_LABELS[office.status]}
                </Badge>
              ) : null}
              {bubble && !(office && bubble.kind === 'review' && office.status === 'review') ? (
                <Badge tone={badgeTone(bubble.tone)} dot={bubble.glowing}>
                  {bubble.label}
                </Badge>
              ) : null}
              {notApplicableStateLabel(target, district)}
            </div>
          </div>
          <button ref={closeRef} type="button" className="persona-drawer-close" onClick={close} aria-label="收起拟人检查抽屉">
            <X aria-hidden="true" size={16} />
          </button>
        </header>

        <div className="persona-drawer-body">
          {feedback ? (
            <p role={feedback.kind === 'err' ? 'alert' : 'status'} className={`persona-feedback ${feedback.kind}`}>
              {feedback.message}
            </p>
          ) : null}

          {unknown ? (
            <StatusUnknown
              detail={
                district?.message ||
                sources.observability.error ||
                '所属街区读不到，写操作已全部禁用。'
              }
              note="状态未知时禁止任何写操作；把「读不到」当成「没有」会让操作员误判。"
            />
          ) : null}

          {/* ---- 拟人档案卡 ---- */}
          <section className="persona-block" aria-label="拟人档案">
            <h3>
              <BadgeCheck aria-hidden="true" size={13} />
              拟人档案
            </h3>
            <dl className="persona-facts">
              {taskId ? (
                <div>
                  <dt>工牌号</dt>
                  <dd>
                    <code title={taskId}>{shortHash(taskId, 16)}</code>
                  </dd>
                </div>
              ) : null}
              {agent ? (
                <>
                  <div>
                    <dt>角色</dt>
                    <dd>
                      {agent.isLeader ? 'Leader（金冠）' : agent.tier === 1 ? '大组成员' : '小组成员'} · 第 {agent.layer + 1} 波
                    </dd>
                  </div>
                  <div>
                    <dt>动作</dt>
                    <dd>{moodLabel(agent.mood)}</dd>
                  </div>
                  {agent.delegationKey ? (
                    <div>
                      <dt>委派键</dt>
                      <dd>
                        <code>{agent.delegationKey}</code>
                      </dd>
                    </div>
                  ) : null}
                </>
              ) : null}
              {office ? (
                <>
                  <div>
                    <dt>所在科室</dt>
                    <dd>{office.isTeam ? '团队项目办公室' : '执行工位室'}</dd>
                  </div>
                  <div>
                    <dt>工作流</dt>
                    <dd>
                      <code>{office.workflow}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>计划版本</dt>
                    <dd>v{office.version}</dd>
                  </div>
                  <div>
                    <dt>更新于</dt>
                    <dd>{stampTime(office.updatedAt)}</dd>
                  </div>
                  <div>
                    <dt>任务树</dt>
                    <dd>
                      {office.totals.tasks} 个任务 · 深度 {office.totals.maxDepth}
                      {office.totals.hiddenTasks > 0 ? ` · 未展开 ${office.totals.hiddenTasks}` : ''}
                    </dd>
                  </div>
                </>
              ) : null}
              {district ? (
                <>
                  <div>
                    <dt>街区状态</dt>
                    <dd>{district.state === 'ready' ? '已点亮' : availabilityMessage(district.state === 'folded' ? 'failed' : district.state, district.message)}</dd>
                  </div>
                  {district.metrics.map(metric => (
                    <div key={metric.key} data-metric={metric.key}>
                      <dt>{metric.label}</dt>
                      <dd>
                        {metric.value === null ? '不可得' : metric.value}
                        {metric.note ? <small> · {metric.note}</small> : null}
                      </dd>
                    </div>
                  ))}
                </>
              ) : null}
            </dl>
          </section>

          {/* ---- 实时步骤进度 ---- */}
          {desk ? (
            <section className="persona-block" aria-label="实时步骤进度">
              <h3>
                <Activity aria-hidden="true" size={13} />
                实时步骤进度
              </h3>
              <DeskGauge desk={desk} />
              <ol className="persona-steps" data-persona-steps>
                {desk.steps.map(step => (
                  <li key={step.id} data-state={step.status} data-step-key={step.key}>
                    <span className="persona-step-dot" data-tone={step.tone} aria-hidden="true" />
                    <span className="persona-step-main">
                      <strong>{step.label}</strong>
                      <small>
                        {STEP_STATUS_LABELS[step.status]}
                        {step.attempt > 1 ? ` · 第 ${step.attempt} 次接手` : ''}
                      </small>
                    </span>
                    {step.artifactId ? (
                      <span className="persona-step-artifact" title={step.artifactId}>
                        产物 {shortHash(step.artifactId, 8)}
                      </span>
                    ) : null}
                  </li>
                ))}
                {desk.steps.length === 0 ? <li className="muted">当前版本尚无步骤。</li> : null}
              </ol>
              {desk.supersededSteps > 0 ? (
                <p className="muted">
                  另有 {desk.supersededSteps} 个已改派步骤不计入进度分母（画成桌上的旧稿纸）。
                </p>
              ) : null}
              {desk.error ? <p className="persona-error">{desk.error}</p> : null}
            </section>
          ) : null}

          {/* ---- 关联产物预览（链接，绝不放 <video>） ---- */}
          {desk?.delivery ? (
            <section className="persona-block" aria-label="关联产物">
              <h3>
                <Download aria-hidden="true" size={13} />
                关联产物
              </h3>
              <dl className="persona-facts">
                <div>
                  <dt>SHA-256</dt>
                  <dd>
                    <code title={desk.delivery.sha256}>{shortHash(desk.delivery.sha256, 20)}</code>
                  </dd>
                </div>
                <div>
                  <dt>预览地址</dt>
                  <dd>
                    <a href={desk.delivery.previewUrl} target="_blank" rel="noreferrer">
                      新标签页打开
                      <ExternalLink aria-hidden="true" size={11} />
                    </a>
                  </dd>
                </div>
              </dl>
              <p className="muted">产物预览在新标签页打开：全站只在任务详情处保留一个视频元素。</p>
            </section>
          ) : null}

          {/* ---- Trace 钻取直达 ---- */}
          {taskId ? (
            <section className="persona-block" aria-label="Trace 钻取">
              <h3>
                <FileSearch aria-hidden="true" size={13} />
                Trace 钻取
              </h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  useAppStore.getState().setTaskId(taskId);
                  const params = new URLSearchParams(location.search);
                  params.set('view', 'tasks');
                  params.set('task', taskId);
                  history.pushState(null, '', `/?${params.toString()}`);
                  window.dispatchEvent(new PopStateEvent('popstate'));
                  toast.message('已定位任务详情，Trace 钻取在详情页内展开。');
                }}
              >
                <FileSearch aria-hidden="true" size={12} />
                打开任务详情
              </Button>
            </section>
          ) : null}

          {/* ---- 门禁（仅街区配件展示批次时） ---- */}
          {district?.id === 'gates' && district.batches.length > 0 ? (
            <section className="persona-block" aria-label="门禁批次">
              <h3>
                <ShieldCheck aria-hidden="true" size={13} />
                集成批次门禁
              </h3>
              <ul className="persona-gates">
                {district.batches.map(batch => (
                  <li key={batch.batchKey} data-batch={batch.batchKey}>
                    <div className="persona-gate-head">
                      <code>{batch.batchKey}</code>
                      <span>{batch.status}</span>
                    </div>
                    <div className="persona-gate-lamps">
                      {batch.gates.map(lamp => (
                        <span
                          key={lamp.gate}
                          className={`persona-gate-lamp tone-${lamp.state}`}
                          title={`${lamp.label} · ${lamp.state}`}
                          data-state={lamp.state}
                        >
                          {lamp.label}
                        </span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {/* ---- 真实 SDK 写操作 ---- */}
          <section className="persona-block" aria-label="操作">
            <h3>
              <PlugZap aria-hidden="true" size={13} />
              可执行操作
            </h3>
            <div className="persona-actions">
              {target.kind !== 'district' && agent ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={unknown || busy !== null}
                  onClick={() => selectEntity({ kind: 'desk', id: agent.desk.id, taskId: agent.taskId })}
                >
                  <Activity aria-hidden="true" size={12} />
                  查看办公桌
                </Button>
              ) : null}

              {pendingApprovals.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={unknown || busy !== null}
                  onClick={() =>
                    void run('approve', '已批准', async () => {
                      await Promise.all(
                        pendingApprovals.map(approval =>
                          client.decideApproval(approval.id, { decision: 'approved', decisionBy: 'operator' }),
                        ),
                      );
                      await sources.reload(['inbox']);
                      return `已批准「${pendingApprovals[0].title}」`;
                    })
                  }
                >
                  {busy === 'approve' ? <Loader2 aria-hidden="true" size={12} className="animate-spin" /> : <Check aria-hidden="true" size={12} />}
                  批准待决项（{pendingApprovals.length}）
                </Button>
              ) : null}

              {pendingApprovals.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={unknown || busy !== null}
                  onClick={() =>
                    void run('reject-approval', '已退回', async () => {
                      await Promise.all(
                        pendingApprovals.map(approval =>
                          client.decideApproval(approval.id, { decision: 'rejected', decisionBy: 'operator' }),
                        ),
                      );
                      await sources.reload(['inbox']);
                      return `已退回「${pendingApprovals[0].title}」`;
                    })
                  }
                >
                  <X aria-hidden="true" size={12} />
                  退回待决项
                </Button>
              ) : null}

              {office && office.status === 'review' && desk?.delivery ? (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={unknown || busy !== null}
                  onClick={() =>
                    void run('task-accept', '已记录：通过并交付', async () => {
                      if (!desk.delivery) throw new Error('当前版本没有可验收的产物。');
                      await client.decideTask(office.taskId, {
                        version: office.version,
                        sha256: desk.delivery.sha256,
                        decision: 'accept',
                      });
                      await sources.reload(['inbox']);
                      return '已记录：通过并交付';
                    })
                  }
                >
                  <Check aria-hidden="true" size={12} />
                  通过并交付
                </Button>
              ) : null}

              {office && office.status === 'review' && desk?.delivery ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={unknown || busy !== null}
                  onClick={() =>
                    void run('task-reject', '已记录：退回', async () => {
                      if (!desk.delivery) throw new Error('当前版本没有可退回的产物。');
                      await client.decideTask(office.taskId, {
                        version: office.version,
                        sha256: desk.delivery.sha256,
                        decision: 'reject',
                      });
                      await sources.reload(['inbox']);
                      return '已记录：退回，可修改计划后重新派发';
                    })
                  }
                >
                  <Ban aria-hidden="true" size={12} />
                  退回交付
                </Button>
              ) : null}

              {/* ---- 失败恢复：按真实 input / goal 重放一个新版本 ---- */}
              {office && recoverable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={unknown || busy !== null}
                  title="以该任务真实的 input 与 goal 创建 v+1 新版本并重新入队，旧版本记录原样保留。"
                  onClick={() =>
                    void run('task-replan', '已创建新版本并重新入队', async () => {
                      // 版本以详情里的 `task.version` 为准（replan 的乐观锁目标），
                      // 不用 `office.version`：两者在按需补读与投影之间可能差一版。
                      const receipt = await client.replanTask(office.taskId, {
                        version: recoverable.version,
                        input: recoverable.input,
                        ...(recoverable.goal ? { goal: recoverable.goal } : {}),
                      });
                      await sources.reload(['inbox', 'observability']);
                      return `已按真实输入创建 v${receipt.version} 并重新入队；v${recoverable.version} 的记录原样保留。`;
                    })
                  }
                >
                  {busy === 'task-replan' ? (
                    <Loader2 aria-hidden="true" size={12} className="animate-spin" />
                  ) : (
                    <RotateCcw aria-hidden="true" size={12} />
                  )}
                  重新派发（v{recoverable.version + 1} 恢复）
                </Button>
              ) : null}

              {/* ---- 受控自动放行评估：只读回真实 verdict，不代替人工判断 ---- */}              {office && office.status === 'review' && desk?.delivery ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={unknown || busy !== null}
                  title="按已登记的分级策略评估一次；结论与理由原样反馈，放行与否由策略与硬红线决定。"
                  onClick={() =>
                    void run('task-auto-release', '自动放行评估完成', async () => {
                      const verdict = await client.evaluateAutoRelease(office.taskId);
                      await sources.reload(['inbox']);
                      const label = AUTO_RELEASE_DECISION_LABELS[verdict.decision] ?? verdict.decision;
                      const message = `${label}：${verdict.reason || '服务端未附加理由。'}（连续通过 ${verdict.consecutivePasses} 次，评估后状态 ${TASK_STATUS_LABELS[verdict.status]}）`;
                      return {
                        kind: verdict.allowed ? 'ok' : 'err',
                        message,
                      };
                    })
                  }
                >
                  {busy === 'task-auto-release' ? (
                    <Loader2 aria-hidden="true" size={12} className="animate-spin" />
                  ) : (
                    <Sparkles aria-hidden="true" size={12} />
                  )}
                  尝试自动放行
                </Button>
              ) : null}

              {/* Worker 排水 / 回收：只在 Worker 池视图里出现（读数来自同一次 listWorkers） */}
              {district?.id === 'workshop' && sources.workers.data !== null ? (
                <>
                  {sources.workers.data.workers
                    .filter(worker => worker.status === 'active')
                    .map(worker => (
                      <Button
                        key={worker.workerId}
                        type="button"
                        size="sm"
                        variant="subtle"
                        disabled={unknown || busy !== null}
                        onClick={() =>
                          void run(`drain:${worker.workerId}`, '已请求排水', async () => {
                            await client.drainWorker(worker.workerId);
                            await sources.reload(['workers']);
                            return `已请求 ${worker.workerId} 优雅排水。`;
                          })
                        }
                      >
                        {busy === `drain:${worker.workerId}` ? (
                          <Loader2 aria-hidden="true" size={12} className="animate-spin" />
                        ) : (
                          <StopCircle aria-hidden="true" size={12} />
                        )}
                        排水 {shortHash(worker.workerId, 8)}
                      </Button>
                    ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="subtle"
                    disabled={unknown || busy !== null}
                    onClick={() =>
                      void run('reap', '回收完成', async () => {
                        const receipt = await client.reapDeadWorkers();
                        await sources.reload(['workers']);
                        return receipt.reapedWorkers.length === 0
                          ? '回收完成：没有心跳超时的 Worker。'
                          : `回收完成：${receipt.reapedWorkers.length} 个 Worker 名下 ${receipt.releasedStepCount} 个租约已释放。`;
                      })
                    }
                  >
                    <Trash2 aria-hidden="true" size={12} />
                    回收僵尸租约
                  </Button>
                </>
              ) : null}

              {/* 预览启停：只在预览街区出现，端口必须来自服务端真实投影 */}
              {district?.id === 'preview' && sources.devTracks.data !== null
                ? sources.devTracks.data.tracks.map(track => {
                    const running = track.preview?.status === 'running';
                    return (
                      <Button
                        key={track.id}
                        type="button"
                        size="sm"
                        variant="subtle"
                        disabled={unknown || busy !== null}
                        onClick={() =>
                          void run(`preview:${track.id}`, running ? '已停止预览' : '已启动预览', async () => {
                            if (running) await client.stopDevTrackPreview(track.id);
                            else await client.startDevTrackPreview(track.id);
                            await sources.reload(['devTracks']);
                            return running ? `已停止 ${track.trackKey} 的隔离预览。` : `已启动 ${track.trackKey} 的隔离预览。`;
                          })
                        }
                      >
                        {busy === `preview:${track.id}` ? (
                          <Loader2 aria-hidden="true" size={12} className="animate-spin" />
                        ) : running ? (
                          <StopCircle aria-hidden="true" size={12} />
                        ) : (
                          <PlugZap aria-hidden="true" size={12} />
                        )}
                        {running ? '停止预览' : '启动预览'} · {track.trackKey}
                      </Button>
                    );
                  })
                : null}

              {district?.id === 'preview' && sources.devTracks.data ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void sources.reload(['devTracks'])}
                  disabled={busy !== null}
                >
                  <RefreshCw aria-hidden="true" size={12} className={busy === 'reload-preview' ? 'animate-spin' : undefined} />
                  重新读取预览
                </Button>
              ) : null}

              {district?.id === 'gates' && sources.integrations.data !== null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={unknown || busy !== null}
                  onClick={() =>
                    void run('reload-gates', '已重新读取', async () => {
                      await sources.reload(['integrations', 'release']);
                      return '已重新读取集成批次与发行投影。';
                    })
                  }
                >
                  <RefreshCw aria-hidden="true" size={12} />
                  重新读取门禁与发行
                </Button>
              ) : null}

              {district?.id === 'pg' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void run('reload-pg', '已重新读取', async () => {
                      await sources.reload(['observability']);
                      return '已重新读取连接池水位。';
                    })
                  }
                >
                  <RefreshCw aria-hidden="true" size={12} />
                  重新读取连接池
                </Button>
              ) : null}

              {district?.id === 'dispatch' ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void run('reload-dispatch', '已重新读取', async () => {
                      await sources.reload(['observability']);
                      return '已重新读取队列与遥测。';
                    })
                  }
                >
                  <RefreshCw aria-hidden="true" size={12} />
                  重新读取队列
                </Button>
              ) : null}

              {target.kind === 'district' && district && district.state === 'folded' ? (
                <p className="muted">
                  <CircleSlash aria-hidden="true" size={12} />
                  该街区随对应面板展开才读取；折叠时一次请求都不会发。
                </p>
              ) : null}
            </div>
            {unknown ? <p className="muted">状态未知时全部写操作禁用。</p> : null}
          </section>

          {/* ---- 逃生入口：既有面板（抽屉不复制它们，只指路） ---- */}
          <p className="persona-footnote">
            抽屉只投影、不改写既有面板：任务树、Trace 钻取、策略编辑与并行开发仍在任务详情里，全部读数同源。
            这里的「重新派发」与「尝试自动放行」都是既有 SDK 写入口的再排布，不新增服务端权限。
          </p>
        </div>
      </aside>
    </>
  );
}

/**
 * 一个最小的 `matchMedia` 订阅：只在断点跨越时重渲染。
 *
 * 不引第三方 hook：这里只需要 `(max-width: N)` 这类静态查询，且 SSR 下
 * 默认 `false`（服务端没有窗口，宽屏语义更安全）。
 */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const list = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

const TASK_STATUS_TONES_MAP: Record<TaskStatus, Tone> = TASK_STATUS_TONE;

/** `muted` 在徽标里没有对应槽位：约定的映射是「中性灰」。 */
function badgeTone(tone: Tone): 'ready' | 'running' | 'danger' | 'attention' | 'neutral' {
  return tone === 'muted' ? 'neutral' : tone;
}

/** 非任务实体的状态徽标（街区 / 无法解析的成员）。 */
function notApplicableStateLabel(target: PersonaTarget, district: DistrictModel | null) {
  if (target.kind !== 'district' || district === null) return null;
  if (district.state === 'ready') return <Badge tone="ready" dot>已点亮</Badge>;
  if (district.state === 'unknown_503') return <Badge tone="attention" dot>状态未知</Badge>;
  if (district.state === 'failed') return <Badge tone="danger" dot>读取失败</Badge>;
  return <Badge tone="neutral" dot>未读取</Badge>;
}
