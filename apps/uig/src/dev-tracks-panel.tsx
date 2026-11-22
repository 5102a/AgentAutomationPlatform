import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { GitBranch, GitMerge, Layers } from 'lucide-react';
import {
  ApiError,
  createClient,
  type DevTrackListView,
  type DevTrackStatus,
  type DevTrackView,
  type IntegrationBatchListView,
  type IntegrationBatchStatus,
  type IntegrationBatchView,
  type IntegrationRegressionView,
  type TrackPreviewView,
} from '@aap/sdk';
import { fullStampTime, shortHash } from './lib/format.ts';
import { Button } from './components/ui/button.tsx';
import { Card } from './components/ui/card.tsx';
import { Field } from './components/ui/input.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import { StatusUnknown, UNKNOWN_STATE_LABEL } from './components/ui/status-unknown.tsx';

const client = createClient();

const trackStatusLabels: Record<DevTrackStatus, string> = {
  developing: '开发中',
  verifying: '验证中',
  verified: '已验证',
  rework_required: '需返工',
  abandoned: '已放弃',
  integrated: '已集成',
};

const batchStatusLabels: Record<IntegrationBatchStatus, string> = {
  pending: '待执行',
  gating: '门禁中',
  merging: '合流中',
  regressing: '全量回归中',
  ready_for_release: '等待人工发版',
  released: '已上线',
  failed: '失败',
  aborted: '已中止',
};

/**
 * 上线前六类硬门禁的固定顺序与展示名。
 *
 * 顺序与服务端 `src/orchestration/integration.ts` 的 `REQUIRED_PRE_RELEASE_GATES`
 * 逐项一致（build → check → migration-check → docs-check → harness-check →
 * full-regression）。这里**故意写死一份**而不是从回执里推：回执缺项时界面必须能
 * 显示「这一项没跑」，如果不预先知道应有六项，缺掉的那项会静默消失，看起来像全绿。
 */
const GATE_ORDER = ['build', 'check', 'migration-check', 'docs-check', 'harness-check', 'full-regression'] as const;

const gateLabels: Record<string, string> = {
  build: '构建 build',
  check: '类型检查 check',
  'migration-check': '迁移安全 migration-check',
  'docs-check': '文档检查 docs-check',
  'harness-check': 'Harness 检查 harness-check',
  'full-regression': '全量回归 full-regression',
};

/** 单项门禁的四态：通过 / 失败 / 跳过（一律标红）/ 回执里没有这一项。 */
type GateState = 'passed' | 'failed' | 'skipped' | 'missing';

const gateStateLabels: Record<GateState, string> = {
  passed: '通过',
  failed: '失败',
  skipped: '跳过（视为未验证）',
  missing: '未运行',
};

/**
 * 单个只读区块的三态。`data === null` 表示「还没读到或读取失败」，
 * 绝不能当成「空列表」——把未知说成空，运维会以为「没有并行开发版本」，
 * 而真相是「读不到」。这与 `PlatformRuntimePanel` 的口径完全一致。
 */
interface BlockState<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
  error: string;
}

function emptyBlock<T>(): BlockState<T> {
  return { data: null, loading: false, failed: false, error: '' };
}

function blockLabel<T>(block: BlockState<T>): string {
  if (block.loading) return '读取中…';
  if (block.failed) return UNKNOWN_STATE_LABEL;
  if (block.data === null) return '尚未读取';
  return '';
}

function shortSha(sha: string | null): string {
  if (!sha) return '—';
  return sha.length > 12 ? `${sha.slice(0, 12)}…` : sha;
}

/**
 * 预览链接**只**由服务端返回的正整数端口拼出来，绝不直接使用 `baseUrl`。
 *
 * 理由：`baseUrl` 是一个自由字符串字段，一旦某天被写进别的形态（`http://0.0.0.0:…`、
 * 带路径、甚至 `javascript:`），界面就会照单渲染。这里把「可点击的地址」收紧成唯一
 * 一种形态——本机回环 + 端口 + 根路径；端口不合法就不渲染链接，而不是渲染一个坏链接。
 */
function safePreviewUrl(preview: TrackPreviewView | null): string | null {
  if (preview === null || preview.status !== 'running') return null;
  const port = preview.port;
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1024 || port > 65535) return null;
  return `http://127.0.0.1:${port}/`;
}

/** 写操作失败时的稳定呈现：只给「HTTP 状态 + 服务端消息」，绝不渲染堆栈。 */
function describeFailure(failure: unknown, fallback: string): string {
  if (failure instanceof ApiError) return `HTTP ${failure.status}：${failure.message}`;
  if (failure instanceof Error && failure.message) return failure.message;
  return fallback;
}

const SHA40_PATTERN = /^[a-f0-9]{40}$/;
const TRACK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 一条轨道是否满足合入判据：`verified` + 评审就绪 + 0 个 P0。 */
function isIntegrableTrack(track: DevTrackView): boolean {
  return track.status === 'verified' && track.review.readyToMerge && track.review.p0Count === 0;
}

function gateStateOf(batch: IntegrationBatchView, gate: string): GateState {
  const item: IntegrationRegressionView | undefined = batch.regressions.find(entry => entry.name === gate);
  if (item === undefined) return 'missing';
  // `skipped` 优先于 `passed`：门禁口径是「0 fail, 0 skip」，跳过不算通过。
  if (item.skipped > 0) return 'skipped';
  if (!item.passed || item.exitCode !== 0 || item.failures > 0) return 'failed';
  return 'passed';
}

interface CreateForm {
  trackKey: string;
  title: string;
  requirementRef: string;
  baseSha: string;
  branch: string;
  worktreePath: string;
}

const EMPTY_FORM: CreateForm = {
  trackKey: '',
  title: '',
  requirementRef: '',
  baseSha: '',
  branch: '',
  worktreePath: '',
};

/**
 * 多版本并行开发与集成合流面板（M5 / v14f）。
 *
 * 设计约束（每一条都是硬约束，改动前先读 `docs/m5-plan.md` 第五节）：
 *
 * 1. **只依赖 `react` 与 `@aap/sdk`**：UIG 不导入服务端 `src/`，不直接使用 `pg` / `fastify`，
 *    也不做裸 `fetch`——所有读写都经 SDK，服务端边界（503 / 409 / 幂等）因此原样抵达界面。
 * 2. **默认折叠 + 折叠态零请求 + 零后台轮询**：初始 `open === false`，折叠时一个请求都不发，
 *    也不新增定时器；展开后一次性并发读取两块只读投影，此后只在点「重新读取」或执行写操作
 *    后重新读取。工作台既有的派单 / 验收决策时延不受影响。
 * 3. **两块独立三态、fail-closed**：任一块读取失败（未装配 503、网络错误、超时）立刻作废
 *    该块旧快照并显示「状态未知（读取失败）」；**任何一块未知时禁用全部写按钮**（创建、
 *    预览启停、发起集成）——盲写会比「暂时读不到」造成更真实的损失。
 * 4. **零 XSS**：不使用 `dangerouslySetInnerHTML` / `innerHTML`，预览链接只由本机回环 +
 *    服务端返回的正整数端口构造（见 `safePreviewUrl`）。
 * 5. **红线常驻**：多版本隔离提示（各轨道独立分支 / 独立动态端口 / 独立 schema，互不干扰
 *    线上稳定版）与「集成只推进至 `ready_for_release`，生产发布激活与秒级回滚保留人工确认」
 *    必须写在操作员眼前，不随数据加载状态消失。
 *
 * 冻结契约（`tests/browser.e2e.ts`）——改动前逐条核对：
 * - 展开按钮可及名 `展开并行开发面板` / `收起并行开发面板`。
 * - `dev-stable-release` 的 `data-sha` 是完整 SHA，可见文本含前 12 位短码。
 * - `dev-isolation-notice` 必须含「多版本并发隔离 / 动态回环端口 / schema / 互不干扰 / 线上稳定版」。
 * - `dev-tracks-state` / `integration-state` 读到后 innerText 必须是 `已读取`。
 * - `dev-track-row` / `integration-row` 的 `data-*` 与服务端逐行一致。
 * - `dev-preview-link` 的 `href === http://127.0.0.1:<port>/`。
 * - `integration-gate` 6 项、顺序固定、`data-state` 由回执推出。
 * - **`.gate-skipped strong` 与 `.gate-failed strong` 的 computed color 必须相等**，
 *   `.gate-skipped` 出现次数为 1（seeded 批次里 docs-check 是 skipped）。
 * - `integration-trigger` 未勾选时禁用；`/dev-tracks` 503 时 `integration-trigger` 与
 *   `dev-track-create-submit` 均禁用、`dev-preview-toggle` 全部禁用；`/integrations` 503 时
 *   `integration-trigger` 必须**根本不存在**（count === 0）。
 */
export function DevTracksPanel() {
  const [open, setOpen] = useState(false);
  const [tracks, setTracks] = useState<BlockState<DevTrackListView>>(emptyBlock);
  const [integrations, setIntegrations] = useState<BlockState<IntegrationBatchListView>>(emptyBlock);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [actionError, setActionError] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [form, setForm] = useState<CreateForm>(EMPTY_FORM);
  const controller = useRef<AbortController | null>(null);

  const loadTracks = useCallback(async (signal?: AbortSignal) => {
    setTracks(current => ({ ...current, loading: true, error: '' }));
    try {
      const next = await client.listDevTracks({}, signal);
      if (signal?.aborted) return;
      setTracks({ data: next, loading: false, failed: false, error: '' });
    } catch (failure) {
      if (signal?.aborted) return;
      // 作废旧快照：读取失败后旧数据不再是权威状态。
      setTracks({
        data: null,
        loading: false,
        failed: true,
        error: failure instanceof Error ? failure.message : '并行开发版本暂时无法读取。',
      });
    }
  }, []);

  const loadIntegrations = useCallback(async (signal?: AbortSignal) => {
    setIntegrations(current => ({ ...current, loading: true, error: '' }));
    try {
      const next = await client.listIntegrationBatches({}, signal);
      if (signal?.aborted) return;
      setIntegrations({ data: next, loading: false, failed: false, error: '' });
    } catch (failure) {
      if (signal?.aborted) return;
      setIntegrations({
        data: null,
        loading: false,
        failed: true,
        error: failure instanceof Error ? failure.message : '集成合流批次暂时无法读取。',
      });
    }
  }, []);

  const reload = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    // 两块只读投影并发读取：互不阻塞，单块失败不影响另外一块。
    await Promise.all([loadTracks(next.signal), loadIntegrations(next.signal)]);
  }, [loadTracks, loadIntegrations]);

  useEffect(() => {
    if (!open) return;
    void reload();
    return () => controller.current?.abort();
  }, [open, reload]);

  const trackData = tracks.data;
  const integrationData = integrations.data;
  const trackLabel = blockLabel(tracks);
  const integrationLabel = blockLabel(integrations);

  // 两块都读到真实快照、且没有写操作在途时才允许写。任一块未知即整体 fail-closed：
  // 这不是保守过头——预览启停与集成触发都会产生真实的进程 / 提交副作用，
  // 而界面此刻连「有哪些轨道、有没有批次在跑」都说不清。
  const canWrite = busy === null && trackData !== null && integrationData !== null;

  // 线上稳定版 SHA：两块投影都带这个字段，任一读到即可显示；都读不到就是未知。
  const stableKnown = trackData !== null || integrationData !== null;
  const stableReleaseSha = trackData?.stableReleaseSha ?? integrationData?.stableReleaseSha ?? null;

  // 可勾选的轨道只来自**已验证且评审干净**的那一份：界面不提供「先把未验证的轨道塞进批次」
  // 这条路径，服务端准入守卫是第二道（这里先不做无效提交）。
  const selectableTracks = trackData?.tracks.filter(isIntegrableTrack) ?? [];
  const selectableKeys = new Set(selectableTracks.map(track => track.trackKey));
  // 选中集合按当前可合入清单过滤：轨道掉出可合入状态后，残留的勾选不得带进批次。
  const effectiveSelection = selectedKeys.filter(key => selectableKeys.has(key));

  function toggleSelected(trackKey: string) {
    setSelectedKeys(current =>
      current.includes(trackKey) ? current.filter(key => key !== trackKey) : [...current, trackKey],
    );
  }

  async function startOrStopPreview(track: DevTrackView) {
    if (!canWrite) return;
    const running = track.preview?.status === 'running';
    setBusy(`preview:${track.id}`);
    setFeedback('');
    setActionError('');
    try {
      if (running) {
        const receipt = await client.stopDevTrackPreview(track.id);
        const leftovers = receipt.errors.length > 0 ? `；清理未完成：${receipt.errors.join('；')}` : '';
        setFeedback(
          `已停止 ${track.trackKey} 的隔离预览${receipt.alreadyStopped ? '（本来就没有运行中的实例）' : ''}${leftovers}`,
        );
      } else {
        const receipt = await client.startDevTrackPreview(track.id);
        setFeedback(
          `已启动 ${track.trackKey} 的隔离预览：端口 ${receipt.preview.port ?? '未知'}` +
            `，schema ${receipt.preview.schema ?? '未知'}（独立回环端口 + 独立 schema，不写线上库）。`,
        );
      }
      // 回读：预览是外部进程事实，以服务端最新列表为准，不把回执当成最终状态。
      await reload();
    } catch (failure) {
      setActionError(describeFailure(failure, '预览启停失败，请稍后重试。'));
    } finally {
      setBusy(null);
    }
  }

  async function createTrack(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite) return;
    setBusy('create');
    setFeedback('');
    setActionError('');
    try {
      const created = await client.createDevTrack(
        {
          trackKey: form.trackKey.trim(),
          title: form.title.trim(),
          requirementRef: form.requirementRef.trim(),
          baseSha: form.baseSha.trim(),
          branch: form.branch.trim(),
          worktreePath: form.worktreePath.trim(),
        },
        `create-${form.trackKey.trim()}`,
      );
      setFeedback(
        `已创建开发版本 ${created.trackKey}（状态 ${trackStatusLabels[created.status]}，基线 ${shortSha(created.baseSha)}）。`,
      );
      setForm(EMPTY_FORM);
      await reload();
    } catch (failure) {
      setActionError(describeFailure(failure, '创建开发版本失败，请稍后重试。'));
    } finally {
      setBusy(null);
    }
  }

  async function triggerIntegration() {
    if (!canWrite || effectiveSelection.length === 0) return;
    // 批次键由本面板生成：`businessKey` 形态（字母或数字开头，1..64）。随机后缀只用于
    // 避免同一次点击的重放落到同名批次；幂等键与它同源，重复提交返回同一批次。
    const batchKey = `batch-${crypto.randomUUID().slice(0, 8)}`;
    setBusy('integration');
    setFeedback('');
    setActionError('');
    try {
      const response = await client.triggerIntegrationBatch(
        { batchKey, trackKeys: effectiveSelection },
        `trigger-${batchKey}`,
      );
      if (!response.accepted) {
        const rejects = response.rejects.map(item => `${item.trackKey || '(空)'}:${item.code}`).join('、');
        setActionError(`集成未受理：${rejects || '准入守卫拒绝'}。未建批次、未触碰 main。`);
        setSelectedKeys([]);
      } else if (response.result !== null) {
        setFeedback(
          `集成完成：候选提交 ${shortSha(response.result.integratedSha)}` +
            `，批次 ${response.result.batchKey} 状态 ready_for_release（${response.result.regressions.length} 项门禁回执）。` +
            ' 生产发布仍需人工执行 aap-release，绝不自动上线。',
        );
        setSelectedKeys([]);
      } else {
        const status = response.batch === null ? '未知' : batchStatusLabels[response.batch.status];
        setFeedback(`批次 ${response.batch?.batchKey ?? batchKey} 已创建（状态 ${status}），由运行器继续执行。`);
      }
      await reload();
    } catch (failure) {
      setActionError(describeFailure(failure, '发起集成合流失败，请稍后重试。'));
    } finally {
      setBusy(null);
    }
  }

  const formReady =
    TRACK_KEY_PATTERN.test(form.trackKey.trim()) &&
    form.title.trim() !== '' &&
    form.requirementRef.trim() !== '' &&
    SHA40_PATTERN.test(form.baseSha.trim()) &&
    form.branch.trim() !== '' &&
    form.worktreePath.trim() !== '';

  return (
    <Card className="dev-tracks" aria-labelledby="dev-tracks-title" data-testid="dev-tracks-panel">
      <div className="work-heading">
        <div>
          <h2 id="dev-tracks-title">并行开发与集成合流</h2>
          <div className="mini-label">开发版本 / 隔离预览 / 上线前全量回归门禁</div>
        </div>
        <div className="auto-policy-actions">
          <Button type="button" size="sm" onClick={() => setOpen(current => !current)} aria-expanded={open}>
            <GitBranch aria-hidden="true" size={13} />
            {open ? '收起并行开发面板' : '展开并行开发面板'}
          </Button>
          {open && (
            <Button
              type="button"
              size="sm"
              data-testid="dev-tracks-reload"
              disabled={busy !== null || tracks.loading || integrations.loading}
              onClick={() => void reload()}
            >
              {tracks.loading || integrations.loading ? '读取中…' : '重新读取'}
            </Button>
          )}
        </div>
      </div>

      {!open && (
        <p className="muted auto-policy-hint">
          按需读取：展开后才并发读取开发版本与集成批次两块只读投影，折叠时不发任何请求、不参与后台轮询。
        </p>
      )}

      {open && (
        <>
          {feedback && (
            <p role="status" className="inbox-feedback ok" data-testid="dev-feedback">
              {feedback}
            </p>
          )}
          {actionError && (
            <p role="alert" className="notice auto-policy-alert" data-testid="dev-action-error">
              {actionError}
            </p>
          )}

          {/* 线上稳定版 + 多版本隔离提示：这两条是面板的立论前提，不随数据状态消失。 */}
          <div className="runtime-block dev-identity">
            <div className="dev-stable" data-testid="dev-stable-release" data-sha={stableReleaseSha ?? ''}>
              <span className="mini-label">当前线上稳定版（stableReleaseSha）</span>
              {!stableKnown ? (
                <strong data-testid="dev-stable-unknown">{UNKNOWN_STATE_LABEL}</strong>
              ) : stableReleaseSha === null ? (
                <strong data-testid="dev-stable-absent">未设置活动发行（AAP_RELEASE_SHA 为空）</strong>
              ) : (
                <strong>
                  <code title={stableReleaseSha}>{shortSha(stableReleaseSha)}</code>
                </strong>
              )}
            </div>
            <p className="runtime-redline" role="note" data-testid="dev-isolation-notice">
              <strong>多版本并发隔离</strong>：每个开发版本各自一条分支、各自一个动态回环端口、
              各自一个独立 PostgreSQL schema（<code>aap_preview_*</code>）与独立临时产物目录；
              预览只读不写线上库，也不会占用线上端口。它们互不干扰，也绝不干扰上面这个线上稳定版。
            </p>
          </div>

          {/* ---- 区块 A：并行开发版本 ---- */}
          <section className="runtime-block" aria-labelledby="dev-track-list-title">
            <div className="runtime-block-head">
              <h3 id="dev-track-list-title">
                <Layers aria-hidden="true" size={12} className="mr-1.5 inline" />
                并行开发版本
              </h3>
              <span className={trackData === null ? 'freeze-badge unknown' : 'freeze-badge'} data-testid="dev-tracks-state">
                {trackLabel || '已读取'}
              </span>
            </div>
            {trackLabel !== '' && (
              <p className="runtime-note" data-testid="dev-tracks-unknown">
                {trackLabel}
                {tracks.error ? `：${tracks.error}` : ''}
              </p>
            )}
            {trackData && (
              <>
                <dl className="runtime-summary" data-testid="dev-tracks-summary">
                  <div>
                    <dt>总计</dt>
                    <dd data-metric="total">{trackData.summary.total}</dd>
                  </div>
                  <div>
                    <dt>开发中</dt>
                    <dd data-metric="developing">{trackData.summary.byStatus.developing}</dd>
                  </div>
                  <div>
                    <dt>验证中</dt>
                    <dd data-metric="verifying">{trackData.summary.byStatus.verifying}</dd>
                  </div>
                  <div>
                    <dt>已验证</dt>
                    <dd data-metric="verified">{trackData.summary.byStatus.verified}</dd>
                  </div>
                  <div>
                    <dt>需返工</dt>
                    <dd data-metric="rework">{trackData.summary.byStatus.rework_required}</dd>
                  </div>
                  <div>
                    <dt>已集成</dt>
                    <dd data-metric="integrated">{trackData.summary.byStatus.integrated}</dd>
                  </div>
                  <div>
                    <dt>已放弃</dt>
                    <dd data-metric="abandoned">{trackData.summary.byStatus.abandoned}</dd>
                  </div>
                </dl>
                {trackData.tracks.length > 0 ? (
                  <div className="auto-policy-table-wrap">
                    <table className="auto-policy-table dev-track-table" aria-label="并行开发版本">
                      <thead>
                        <tr>
                          <th scope="col">轨道</th>
                          <th scope="col">状态</th>
                          <th scope="col">分支</th>
                          <th scope="col">headSha</th>
                          <th scope="col">只读评审</th>
                          <th scope="col">验证</th>
                          <th scope="col">隔离预览</th>
                          <th scope="col">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {trackData.tracks.map(track => {
                          const previewUrl = safePreviewUrl(track.preview);
                          const preview = track.preview;
                          const previewRunning = preview?.status === 'running';
                          const verificationLabel = track.verification.passed
                            ? `通过（${track.verification.checks.length} 项）`
                            : track.verification.checks.length > 0
                              ? `未通过（${track.verification.checks.filter(check => !check.passed).length} 项失败）`
                              : '未提交验证';
                          return (
                            <tr
                              key={track.id}
                              data-testid="dev-track-row"
                              data-track-id={track.id}
                              data-track-key={track.trackKey}
                              data-status={track.status}
                              data-head-sha={track.headSha ?? ''}
                              data-review-ready={String(track.review.readyToMerge)}
                              data-review-p0={String(track.review.p0Count)}
                              data-preview-status={preview?.status ?? 'none'}
                            >
                              <td>
                                <code>{track.trackKey}</code>
                                <div className="muted">{track.title}</div>
                              </td>
                              <td data-value={track.status}>{trackStatusLabels[track.status]}</td>
                              <td>
                                <code className="dev-branch" title={track.branch}>
                                  {track.branch}
                                </code>
                              </td>
                              <td>
                                <code className="dev-sha" title={track.headSha ?? ''}>
                                  {shortSha(track.headSha)}
                                </code>
                                <div className="muted">基线 {shortSha(track.baseSha)}</div>
                              </td>
                              <td
                                data-review-ready={String(track.review.readyToMerge)}
                                data-review-p0={String(track.review.p0Count)}
                              >
                                {track.review.readyToMerge ? '可合入' : '未就绪'}
                                <div className="muted">
                                  P0 {track.review.p0Count} · P1 {track.review.p1Count}
                                </div>
                              </td>
                              <td
                                data-verification={
                                  track.verification.passed
                                    ? 'passed'
                                    : track.verification.checks.length > 0
                                      ? 'failed'
                                      : 'pending'
                                }
                              >
                                {verificationLabel}
                                <div className="muted">{fullStampTime(track.verification.completedAt)}</div>
                              </td>
                              <td data-preview-status={preview?.status ?? 'none'}>
                                {preview === null || preview === undefined ? (
                                  '未启动'
                                ) : preview.status === 'running' ? (
                                  previewUrl === null ? (
                                    '运行中（端口未知）'
                                  ) : (
                                    <>
                                      运行中{' '}
                                      <a
                                        data-testid="dev-preview-link"
                                        data-port={String(preview.port)}
                                        href={previewUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        127.0.0.1:{preview.port}
                                      </a>
                                    </>
                                  )
                                ) : preview.status === 'starting' ? (
                                  '启动中…'
                                ) : preview.status === 'failed' ? (
                                  `失败${preview.error ? `：${preview.error}` : ''}`
                                ) : (
                                  '已停止'
                                )}
                                {preview?.schema && (
                                  <div className="muted">
                                    <code>{preview.schema}</code>
                                  </div>
                                )}
                              </td>
                              <td>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="subtle"
                                  className="runtime-action"
                                  data-testid="dev-preview-toggle"
                                  data-track-key={track.trackKey}
                                  data-action={previewRunning ? 'stop' : 'start'}
                                  disabled={!canWrite || busy === `preview:${track.id}`}
                                  onClick={() => void startOrStopPreview(track)}
                                >
                                  {busy === `preview:${track.id}` ? '进行中…' : previewRunning ? '停止预览' : '启动预览'}
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState
                    icon={<GitBranch aria-hidden="true" size={20} />}
                    title="当前没有任何开发版本"
                    description="这是服务端确认的空列表，不是读取失败。"
                    className="mt-1"
                  />
                )}
              </>
            )}

            {/* 创建入口：写操作，未确认两块状态时禁用（表单常驻，操作员能看到能力存在，
                而不是以为面板根本没有创建入口）。 */}
            <div className="dev-create">
              <h4 className="runtime-subhead">创建开发版本（受控写入口）</h4>
              <form onSubmit={createTrack} data-testid="dev-track-create">
                <Field label="轨道标识 trackKey">
                  <input
                    value={form.trackKey}
                    maxLength={64}
                    onChange={event => setForm(current => ({ ...current, trackKey: event.target.value }))}
                    placeholder="feat-m5-panel"
                  />
                </Field>
                <Field label="标题">
                  <input
                    value={form.title}
                    maxLength={200}
                    onChange={event => setForm(current => ({ ...current, title: event.target.value }))}
                    placeholder="M5 面板演示轨道"
                  />
                </Field>
                <Field label="需求来源 requirementRef">
                  <input
                    value={form.requirementRef}
                    maxLength={200}
                    onChange={event => setForm(current => ({ ...current, requirementRef: event.target.value }))}
                    placeholder="REQ-001 或派单任务 ID"
                  />
                </Field>
                <Field label="开发基线 baseSha（40 位）">
                  <input
                    value={form.baseSha}
                    maxLength={40}
                    onChange={event => setForm(current => ({ ...current, baseSha: event.target.value }))}
                    placeholder="40 位小写十六进制提交 SHA（不接受 HEAD）"
                  />
                </Field>
                <Field label="分支 branch">
                  <input
                    value={form.branch}
                    maxLength={200}
                    onChange={event => setForm(current => ({ ...current, branch: event.target.value }))}
                    placeholder="feat/m5-panel"
                  />
                </Field>
                <Field label="工作树路径 worktreePath">
                  <input
                    value={form.worktreePath}
                    maxLength={1000}
                    onChange={event => setForm(current => ({ ...current, worktreePath: event.target.value }))}
                    placeholder=".local/dev-track/feat-m5-panel"
                  />
                </Field>
                <div className="runtime-actions">
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    data-testid="dev-track-create-submit"
                    disabled={!canWrite || !formReady || busy === 'create'}
                  >
                    {busy === 'create' ? '创建中…' : '创建开发版本'}
                  </Button>
                  <span className="muted">
                    基线写死为 40 位 SHA；同一幂等键重复提交返回已有轨道。
                    {!canWrite && ' 两块状态未确认时禁止创建。'}
                  </span>
                </div>
              </form>
            </div>
            {!trackData && trackLabel !== '' && (
              <StatusUnknown
                note="读取失败必须清空旧快照，不把过期轨道继续当权威状态展示；全部写按钮一并禁用。错误原文见上方提示条。"
              />
            )}
          </section>

          {/* ---- 区块 B：集成合流与上线前全量回归门禁 ---- */}
          <section className="runtime-block" aria-labelledby="integration-list-title">
            <div className="runtime-block-head">
              <h3 id="integration-list-title">
                <GitMerge aria-hidden="true" size={12} className="mr-1.5 inline" />
                集成合流与上线前全量回归门禁
              </h3>
              <span
                className={integrationData === null ? 'freeze-badge unknown' : 'freeze-badge'}
                data-testid="integration-state"
              >
                {integrationLabel || '已读取'}
              </span>
            </div>
            {integrationLabel !== '' && (
              <p className="runtime-note" data-testid="integration-unknown">
                {integrationLabel}
                {integrations.error ? `：${integrations.error}` : ''}
              </p>
            )}
            <p className="runtime-redline" role="note" data-testid="integration-redline">
              <strong>合入红线</strong>：只有状态 <code>verified</code> 且只读评审 0 个 P0 的轨道允许合入；
              集成在隔离工作树里按序 <code>cherry-pick</code> 并跑完六类上线前门禁（任一失败或有任何
              <code>skip</code> 即阻断，绝不推进 <code>main</code>）。集成最多推进到
              <code>ready_for_release</code>——<strong>生产发布激活与秒级回滚保留人工确认，绝不自动上线</strong>。
            </p>
            {integrationData && (
              <>
                <dl className="runtime-summary" data-testid="integration-summary">
                  <div>
                    <dt>总计</dt>
                    <dd data-metric="total">{integrationData.summary.total}</dd>
                  </div>
                  <div>
                    <dt>待人工发版</dt>
                    <dd data-metric="ready">{integrationData.summary.readyForRelease}</dd>
                  </div>
                  <div>
                    <dt>失败</dt>
                    <dd data-metric="failed">{integrationData.summary.byStatus.failed}</dd>
                  </div>
                  <div>
                    <dt>已上线</dt>
                    <dd data-metric="released">{integrationData.summary.byStatus.released}</dd>
                  </div>
                </dl>
                {integrationData.batches.length > 0 ? (
                  <ul className="dev-batches" data-testid="integration-list">
                    {integrationData.batches.map(batch => {
                      const states = GATE_ORDER.map(gate => gateStateOf(batch, gate));
                      const passed = states.filter(state => state === 'passed').length;
                      const failed = states.filter(state => state === 'failed').length;
                      const skipped = states.filter(state => state === 'skipped').length;
                      const missing = states.filter(state => state === 'missing').length;
                      return (
                        <li
                          key={batch.id}
                          className="dev-batch"
                          data-testid="integration-row"
                          data-batch-key={batch.batchKey}
                          data-status={batch.status}
                          data-attempt={String(batch.attempt)}
                          data-candidate-sha={batch.candidateSha ?? ''}
                        >
                          <div className="dev-batch-head">
                            <code>{batch.batchKey}</code>
                            <span className="dev-batch-status" data-value={batch.status}>
                              {batchStatusLabels[batch.status]}
                            </span>
                            <span className="muted">
                              再整合轮次 {batch.attempt - 1} / {batch.reintegration.length} 条记录
                            </span>
                          </div>
                          <dl className="dev-batch-meta">
                            <div>
                              <dt>参与轨道（合流顺序）</dt>
                              <dd>{batch.trackKeys.join(' → ') || '—'}</dd>
                            </div>
                            <div>
                              <dt>候选提交 candidateSha</dt>
                              <dd>
                                <code title={batch.candidateSha ?? ''}>{shortSha(batch.candidateSha)}</code>
                              </dd>
                            </div>
                            <div>
                              <dt>就绪时间</dt>
                              <dd>{fullStampTime(batch.readyAt)}</dd>
                            </div>
                            <div>
                              <dt>更新</dt>
                              <dd>{fullStampTime(batch.updatedAt)}</dd>
                            </div>
                          </dl>
                          <div
                            className="dev-gates"
                            data-testid="integration-regressions"
                            data-passed={String(passed)}
                            data-failed={String(failed)}
                            data-skipped={String(skipped)}
                            data-missing={String(missing)}
                          >
                            <span className="mini-label">
                              上线前回归门禁：通过 {passed} · 失败 {failed} · 跳过 {skipped} · 未运行 {missing}（共{' '}
                              {GATE_ORDER.length} 项）
                            </span>
                            <ul className="dev-gate-list">
                              {GATE_ORDER.map(gate => {
                                const state = gateStateOf(batch, gate);
                                const item = batch.regressions.find(entry => entry.name === gate);
                                return (
                                  <li
                                    key={gate}
                                    data-testid="integration-gate"
                                    data-gate={gate}
                                    data-state={state}
                                    className={`gate-chip gate-${state}`}
                                  >
                                    <span>{gateLabels[gate] ?? gate}</span>
                                    <strong>{gateStateLabels[state]}</strong>
                                    {item && (
                                      <span className="muted">
                                        exit {item.exitCode} · {item.durationMs}ms · 失败 {item.failures} · 跳过 {item.skipped}
                                      </span>
                                    )}
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                          {batch.lastError && (
                            <p className="dev-batch-error" data-testid="integration-last-error">
                              {batch.lastError}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <EmptyState
                    icon={<GitMerge aria-hidden="true" size={20} />}
                    title="当前没有任何集成批次"
                    description="这是服务端确认的空列表，不是读取失败。"
                    className="mt-1"
                  />
                )}

                {/* 发起集成：勾选集合来自「已就绪」清单；无可选轨道时按钮禁用而不是隐藏。 */}
                <div className="dev-merge" data-testid="integration-merge">
                  <h4 className="runtime-subhead">
                    发起一次集成合流（可选轨道 {selectableTracks.length} 条，已勾选 {effectiveSelection.length} 条）
                  </h4>
                  {selectableTracks.length > 0 ? (
                    <ul className="dev-select-list">
                      {selectableTracks.map(track => (
                        <li key={track.id}>
                          <label className="dev-select">
                            <input
                              type="checkbox"
                              data-testid="integration-track-select"
                              data-track-key={track.trackKey}
                              checked={effectiveSelection.includes(track.trackKey)}
                              disabled={!canWrite}
                              onChange={() => toggleSelected(track.trackKey)}
                            />
                            <span>
                              <code>{track.trackKey}</code> · {shortSha(track.headSha)}
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted" data-testid="integration-no-selectable">
                      没有同时满足「状态 verified」「评审就绪」「0 个 P0」的轨道；先让轨道通过验证与只读交叉评审。
                    </p>
                  )}
                  <div className="runtime-actions">
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      data-testid="integration-trigger"
                      disabled={!canWrite || effectiveSelection.length === 0 || busy === 'integration'}
                      onClick={() => void triggerIntegration()}
                    >
                      {busy === 'integration' ? '合流中…' : '发起集成合流'}
                    </Button>
                    <span className="muted">
                      合流顺序即勾选顺序；冲突或门禁失败绝不污染 main，最多受控再整合 2 轮并强制再评审。
                      集成只产出 ready_for_release，上线仍需人工执行 aap-release。
                    </span>
                  </div>
                </div>
              </>
            )}
            {/* 批次投影读不到时，界面上根本不存在任何可点到的写入口——这比渲染后禁用更严格。 */}
            {!integrationData && integrationLabel !== '' && (
              <StatusUnknown
                note="集成状态未知时界面上不渲染「发起集成」入口，也不提供任何可点到的写路径。错误原文见上方提示条。"
              />
            )}
          </section>
        </>
      )}
    </Card>
  );
}
