import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiError,
  createClient,
  type ConcurrencyConfigView,
  type ConcurrencyModeView,
  type ConcurrencyOverridesView,
  type ConcurrencyPointOverrideView,
  type ConcurrencyPointView,
  type ConcurrencyPresetIdView,
  type ConcurrencyPresetView,
  type ConcurrencyProfileSnapshotView,
} from '@aap/sdk';
import { Button } from '../ui/button.tsx';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card.tsx';
import { Skeleton } from '../ui/skeleton.tsx';
import { StatusUnknown } from '../ui/status-unknown.tsx';
import { fullStampTime } from '../../lib/format.ts';

const client = createClient();

/**
 * 并发档位配置中心（低 / 中 / 高 + 自定义）与 13 个 AAP/ACP 点位覆写面板。
 *
 * 设计约束（每一条都是硬约束）：
 *
 * 1. **只依赖 `@aap/sdk` 与 React / 本地 UI 模块**：UIG 不导入服务端 `src/`，
 *    不直接使用 `pg` / `fastify`，也不做裸 `fetch`。配置合法性完全由服务端判定
 *    （未知字段、越界与跨字段关系不一致一律 400），这里只做**同一口径的提前提示**，
 *    绝不夹取、绝不替服务端补齐。
 * 2. **fail-closed 三态**：读取中显示骨架；读取失败（含 503「本机未装配配置中心」）
 *    一律作废快照、显式显示「状态未知」，并禁用保存与全部输入——界面绝不拿内置
 *    预设冒充服务端当前配置。未知不是「默认档」。
 * 3. **不静默丢配置**：`ConcurrencyPointOverrideView` 里面板未暴露的键（`strategy` /
 *    `criticCount` / `allowSynthesis` / `maxParallelPerTask`）与 `custom` 里未暴露
 *    的全局字段原样保留，保存时随覆盖一起写回。
 * 4. **不伪造默认值**：自定义数值输入留空表示「沿用基线档」，输入框只以基线档的
 *    真实数值作占位提示；点位候选数留空表示「按档位夹取」，选取数留空表示「按档位」。
 * 5. 颜色与字号只取语义令牌（`text-ink-*` / `border-hairline` / `--state-*`），
 *    不写裸十六进制或 `rgba()`，遵守 `tests/uig-design-system.test.ts` 的护栏。
 */

const MAX_TOTAL_CEILING = 90;
const MAX_CANDIDATES_CEILING = 32;
const TOP_K_CHOICES = [1, 2, 3] as const;
const PRESET_ORDER: readonly ConcurrencyPresetIdView[] = ['low', 'medium', 'high'];
const MODE_ORDER: readonly ConcurrencyModeView[] = ['low', 'medium', 'high', 'custom'];

const MODE_LABELS: Record<ConcurrencyModeView, string> = {
  low: '低',
  medium: '中',
  high: '高',
  custom: '自定义',
};

const PRESET_LABELS: Record<ConcurrencyPresetIdView, string> = {
  low: '低档',
  medium: '中档',
  high: '高档',
};

const PROJECT_LABELS = { aap: 'AAP 点位', acp: 'ACP 点位' } as const;

const TOP_K_LABELS: Record<(typeof TOP_K_CHOICES)[number], string> = {
  1: '多选一',
  2: '多选二',
  3: '多选三',
};

/** 展示用选取数文案。服务端允许到 4（`MAX_TOP_K_CEILING`），不能把 4 说成三选。 */
function topKLabel(topK: number): string {
  return TOP_K_LABELS[topK as 1 | 2 | 3] ?? `选 ${topK} 个`;
}

/**
 * 下拉候选。除固定 1..3 外，把当前生效值（例如服务端已有 4）也列进去——
 * 否则 `<select value="4">` 会渲染成空选项，用户一保存就把 4 静默降级。
 */
function topKChoices(current: number): readonly number[] {
  return TOP_K_CHOICES.includes(current as 1 | 2 | 3)
    ? TOP_K_CHOICES
    : [...TOP_K_CHOICES, current].sort((left, right) => left - right);
}

/** 面板暴露的 5 个 custom 全局字段之外的字段，保存时原样带回。 */
type CustomRest = Omit<
  ConcurrencyOverridesView,
  'maxTotalConcurrency' | 'maxTaskConcurrency' | 'defaultCandidates' | 'defaultTopK' | 'pairwiseSwap'
>;

/** 面板暴露的 3 个点位字段之外的字段，保存时原样带回。 */
interface PointDraft {
  enabled: boolean;
  /** 空串表示「按档位」——不写 candidates 覆写。 */
  candidates: string;
  /** 空串表示「按档位」——不写 selectTopK 覆写。 */
  selectTopK: string;
  /** 原覆写里面板未暴露的键（strategy / criticCount / allowSynthesis / maxParallelPerTask）。 */
  rest: Omit<ConcurrencyPointOverrideView, 'enabled' | 'candidates' | 'selectTopK'>;
}

interface CustomDraft {
  /** 空串表示「沿用基线档」。 */
  maxTotalConcurrency: string;
  maxTaskConcurrency: string;
  defaultCandidates: string;
  /** 选取数必须显式三选一，初始取当前生效值（可能是服务端已保存的 4）。 */
  defaultTopK: number;
  pairwiseSwap: boolean;
  rest: CustomRest;
}

interface Drafts {
  mode: ConcurrencyModeView;
  basePreset: ConcurrencyPresetIdView;
  custom: CustomDraft;
  points: Record<string, PointDraft>;
}

/** 写操作失败时的稳定呈现：只给「HTTP 状态 + 服务端消息」，绝不渲染堆栈。 */
function describeFailure(failure: unknown, fallback: string): string {
  if (failure instanceof ApiError) return `HTTP ${failure.status}：${failure.message}`;
  if (failure instanceof Error && failure.message) return failure.message;
  return fallback;
}

function statusOf(failure: unknown): number | undefined {
  return failure instanceof ApiError ? failure.status : undefined;
}

/** 严格十进制正整数解析：空串→null（沿用下层），其它非纯数字→NaN（判非法）。 */
function parseInteger(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

function draftOf(snapshot: ConcurrencyProfileSnapshotView): Drafts {
  const { config } = snapshot;
  // 非 custom 模式下 `custom` 还没有基线；切到自定义时应从**当前选中档**起步，
  // 而不是一律退回中档（否则用户点「自定义」会看到与刚才所见不同的数值）。
  const basePreset = config.mode === 'custom' ? (config.basePreset ?? 'medium') : config.mode;
  const preset = snapshot.presets[basePreset];
  const custom = config.custom ?? {};
  const {
    maxTotalConcurrency, maxTaskConcurrency, defaultCandidates, defaultTopK, pairwiseSwap, ...rest
  } = custom;
  const points: Record<string, PointDraft> = {};
  for (const point of snapshot.points) {
    const override = config.pointOverrides?.[point.id] ?? {};
    const {
      enabled, candidates, selectTopK, ...overrideRest
    } = override;
    points[point.id] = {
      enabled: enabled !== false,
      candidates: candidates === undefined ? '' : String(candidates),
      selectTopK: selectTopK === undefined ? '' : String(selectTopK),
      rest: overrideRest,
    };
  }
  return {
    mode: config.mode,
    basePreset,
    custom: {
      maxTotalConcurrency: maxTotalConcurrency === undefined ? '' : String(maxTotalConcurrency),
      maxTaskConcurrency: maxTaskConcurrency === undefined ? '' : String(maxTaskConcurrency),
      defaultCandidates: defaultCandidates === undefined ? '' : String(defaultCandidates),
      defaultTopK: defaultTopK ?? preset.defaultTopK,
      pairwiseSwap: pairwiseSwap ?? preset.pairwiseSwap,
      rest,
    },
    points,
  };
}

/** 一次编辑的完整性问题（中文、可定位），也只用于提前提示；权威判定仍在服务端。 */
function problemsOf(drafts: Drafts, snapshot: ConcurrencyProfileSnapshotView): string[] {
  const problems: string[] = [];

  // 点位覆写与模式无关：`low` / `medium` / `high` 下同样可以逐点覆写，
  // 候选数越界必须一样被提前拦下。
  for (const point of snapshot.points) {
    const draft = drafts.points[point.id];
    if (!draft) continue;
    const pointCandidates = parseInteger(draft.candidates);
    if (pointCandidates !== null && Number.isNaN(pointCandidates)) {
      problems.push(`${point.title}的候选数必须是整数。`);
      continue;
    }
    if (pointCandidates !== null && (pointCandidates < 1 || pointCandidates > point.maxCandidates)) {
      problems.push(`${point.title}的候选数必须在 1..${point.maxCandidates} 之间（点位上限是权威）。`);
    }
    if (pointCandidates !== null && draft.selectTopK !== '' && Number(draft.selectTopK) > pointCandidates) {
      problems.push(`${point.title}的选取数不得超过它的候选数。`);
    }
  }

  if (drafts.mode !== 'custom') return problems;
  const preset = snapshot.presets[drafts.basePreset];
  const custom = drafts.custom;

  const total = parseInteger(custom.maxTotalConcurrency);
  const task = parseInteger(custom.maxTaskConcurrency);
  const candidates = parseInteger(custom.defaultCandidates);

  const integer = (value: number | null, label: string) => {
    if (value === null) return;
    if (Number.isNaN(value)) problems.push(`${label}必须是整数。`);
    else if (value < 1) problems.push(`${label}不得小于 1。`);
  };
  integer(total, '整机并发上限');
  integer(task, '单任务并发');
  integer(candidates, '默认候选数');

  const effectiveTotal = total ?? preset.maxTotalConcurrency;
  const effectiveTask = task ?? preset.maxTaskConcurrency;
  const effectiveCandidates = candidates ?? preset.defaultCandidates;
  if (Number.isFinite(effectiveTotal) && effectiveTotal > MAX_TOTAL_CEILING) {
    problems.push(`整机并发上限不得超过 ${MAX_TOTAL_CEILING}。`);
  }
  if (Number.isFinite(effectiveCandidates) && effectiveCandidates > MAX_CANDIDATES_CEILING) {
    problems.push(`默认候选数不得超过 ${MAX_CANDIDATES_CEILING}。`);
  }
  if (Number.isFinite(effectiveTask) && Number.isFinite(effectiveTotal) && effectiveTask > effectiveTotal) {
    problems.push('单任务并发不得超过整机并发上限。');
  }
  if (Number.isFinite(effectiveCandidates) && custom.defaultTopK > effectiveCandidates) {
    problems.push('默认选取数不得超过默认候选数。');
  }
  return problems;
}

function buildPointOverride(draft: PointDraft): ConcurrencyPointOverrideView | null {
  const override: ConcurrencyPointOverrideView = { ...draft.rest };
  // `enabled: true` 就是基线默认，不写；只有显式关闭才落成覆写。
  if (!draft.enabled) override.enabled = false;
  const candidates = parseInteger(draft.candidates);
  if (candidates !== null && Number.isFinite(candidates)) override.candidates = candidates;
  if (draft.selectTopK !== '') override.selectTopK = Number(draft.selectTopK);
  return Object.keys(override).length > 0 ? override : null;
}

function buildConfig(drafts: Drafts): ConcurrencyConfigView {
  const pointOverrides: Record<string, ConcurrencyPointOverrideView> = {};
  for (const [pointId, draft] of Object.entries(drafts.points)) {
    const override = buildPointOverride(draft);
    if (override) pointOverrides[pointId] = override;
  }
  const config: ConcurrencyConfigView = {
    mode: drafts.mode,
    ...(Object.keys(pointOverrides).length > 0 ? { pointOverrides } : {}),
  };
  if (drafts.mode !== 'custom') return config;

  const custom: ConcurrencyOverridesView = { ...drafts.custom.rest, pairwiseSwap: drafts.custom.pairwiseSwap };
  custom.defaultTopK = drafts.custom.defaultTopK;
  const total = parseInteger(drafts.custom.maxTotalConcurrency);
  if (total !== null && Number.isFinite(total)) custom.maxTotalConcurrency = total;
  const task = parseInteger(drafts.custom.maxTaskConcurrency);
  if (task !== null && Number.isFinite(task)) custom.maxTaskConcurrency = task;
  const candidates = parseInteger(drafts.custom.defaultCandidates);
  if (candidates !== null && Number.isFinite(candidates)) custom.defaultCandidates = candidates;
  return { ...config, basePreset: drafts.basePreset, custom };
}

/** 三态标签。`snapshot === null` 表示「还没读到或读失败」，绝不等同于默认档位。 */
function stateLabel(loading: boolean, snapshot: ConcurrencyProfileSnapshotView | null, stale: boolean): string {
  if (loading) return '读取中…';
  if (snapshot !== null) return '已读取';
  return stale ? '状态未知（读取失败）' : '尚未读取';
}

export function ConcurrencyProfilePanel() {
  const [snapshot, setSnapshot] = useState<ConcurrencyProfileSnapshotView | null>(null);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [loading, setLoading] = useState(false);
  const [stale, setStale] = useState(false);
  const [failureStatus, setFailureStatus] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);

  const applySnapshot = useCallback((next: ConcurrencyProfileSnapshotView) => {
    setSnapshot(next);
    setDrafts(draftOf(next));
    setStale(false);
    setFailureStatus(undefined);
    setError('');
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const next = await client.getConcurrencyProfile(signal);
      if (signal?.aborted) return;
      applySnapshot(next);
    } catch (failure) {
      if (signal?.aborted) return;
      // 失败即作废旧快照：旧配置不能再被当成权威状态展示或保存。
      setSnapshot(null);
      setDrafts(null);
      setStale(true);
      setFailureStatus(statusOf(failure));
      setError(describeFailure(failure, '并发配置中心暂时无法读取。'));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [applySnapshot]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const problems = useMemo(
    () => (snapshot !== null && drafts !== null ? problemsOf(drafts, snapshot) : []),
    [snapshot, drafts],
  );

  // 状态未知时连输入都不可用：盲写会比「暂时读不到」造成更真实的损失。
  const known = snapshot !== null && drafts !== null;
  const canEdit = known && !loading && !busy;

  const preset: ConcurrencyPresetView | null =
    snapshot !== null && drafts !== null
      ? snapshot.presets[drafts.mode === 'custom' ? drafts.basePreset : drafts.mode]
      : null;

  function updatePoint(pointId: string, patch: Partial<PointDraft>) {
    setDrafts(current => {
      if (current === null) return current;
      const existing = current.points[pointId];
      if (!existing) return current;
      return { ...current, points: { ...current.points, [pointId]: { ...existing, ...patch } } };
    });
  }

  function updateCustom(patch: Partial<CustomDraft>) {
    setDrafts(current => (current === null ? current : { ...current, custom: { ...current.custom, ...patch } }));
  }

  function switchMode(mode: ConcurrencyModeView) {
    setDrafts(current => {
      if (current === null) return current;
      // 从某一档切进「自定义」时，以刚才那一档为基线（自定义不是第四档，而是
      // 「某一档 + 逐项覆写」）；已经在自定义模式内切换档位则不动基线。
      const basePreset =
        mode === 'custom' && current.mode !== 'custom' ? current.mode : current.basePreset;
      return { ...current, mode, basePreset };
    });
  }

  async function save() {
    if (drafts === null || !canEdit) return;
    if (problems.length > 0) return;
    setBusy(true);
    setFeedback('');
    setError('');
    try {
      const next = await client.updateConcurrencyProfile(buildConfig(drafts));
      applySnapshot(next);
      setFeedback(`已保存并发配置（${MODE_LABELS[next.config.mode]}），服务端回读于 ${fullStampTime(next.updatedAt)}。`);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 503) {
        // 能力未装配：作废快照，回到显式未知态，绝不保留可保存的旧副本。
        setSnapshot(null);
        setDrafts(null);
        setStale(true);
        setFailureStatus(503);
      }
      setError(describeFailure(failure, '保存并发配置失败，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  }

  const label = stateLabel(loading, snapshot, stale);
  const sourceLabel = snapshot
    ? snapshot.source === 'builtin'
      ? '内置预设'
      : snapshot.source === 'configured'
        ? '已保存配置'
        : String(snapshot.source)
    : '';

  return (
    <Card className="p-5" aria-labelledby="concurrency-profile-title" data-component="concurrency-profile">
      <CardHeader>
        <div>
          <CardTitle id="concurrency-profile-title">并发档位与点位覆写</CardTitle>
          <CardDescription>
            三档预设（低 / 中 / 高）+ 自定义全局数值 + 13 个 AAP/ACP 点位覆写；服务端四层合并，保存即全量生效。
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={known ? 'freeze-badge' : 'freeze-badge unknown'}>{label}</span>
          <Button type="button" size="sm" disabled={loading || busy} onClick={() => void load()}>
            {loading ? '读取中…' : '重新读取'}
          </Button>
        </div>
      </CardHeader>

      {error !== '' && (
        <p role="alert" className="notice mt-3.5">
          {error}
        </p>
      )}
      {feedback !== '' && (
        <p role="status" className="inbox-feedback ok">
          {feedback}
        </p>
      )}

      {loading && snapshot === null && <Skeleton className="mt-3.5" lines={5} />}

      {!loading && snapshot === null && label !== '尚未读取' && (
        <StatusUnknown
          className="mt-3.5"
          detail={error || undefined}
          note={
            failureStatus === 503
              ? '本机未装配并发配置中心（503）：保存与全部输入已禁用，界面不伪造任何默认档位。'
              : '状态未确认：保存与全部输入已禁用，请重新读取后再操作。'
          }
        />
      )}

      {snapshot !== null && drafts !== null && (
        <div className="mt-4 grid gap-5">
          <section aria-label="并发档位" className="grid gap-2.5">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="并发档位快捷切换">
              {MODE_ORDER.map(mode => (
                <Button
                  key={mode}
                  type="button"
                  size="sm"
                  variant={drafts.mode === mode ? 'primary' : 'subtle'}
                  aria-pressed={drafts.mode === mode}
                  disabled={!canEdit}
                  onClick={() => switchMode(mode)}
                >
                  {MODE_LABELS[mode]}
                </Button>
              ))}
              <span className="ml-auto text-[11.5px] text-ink-500">
                来源 {sourceLabel} · 更新于 {fullStampTime(snapshot.updatedAt)}
              </span>
            </div>

            {drafts.mode !== 'custom' && preset !== null && (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-sm border border-hairline bg-[var(--surface-subtle)] px-3.5 py-3 sm:grid-cols-4">
                <div>
                  <dt className="text-[11px] text-ink-400">整机并发上限</dt>
                  <dd className="text-[13px] font-semibold text-ink-100">{preset.maxTotalConcurrency}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-ink-400">单任务并发</dt>
                  <dd className="text-[13px] font-semibold text-ink-100">{preset.maxTaskConcurrency}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-ink-400">默认候选数</dt>
                  <dd className="text-[13px] font-semibold text-ink-100">{preset.defaultCandidates}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-ink-400">默认选取数</dt>
                  <dd className="text-[13px] font-semibold text-ink-100">
                    {preset.defaultTopK} · {topKLabel(preset.defaultTopK)}
                  </dd>
                </div>
              </dl>
            )}

            {drafts.mode === 'custom' && (
              <div className="grid gap-3 rounded-sm border border-hairline bg-[var(--surface-subtle)] px-3.5 py-3 [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]">
                <label className="grid gap-1.5 text-[11.5px] text-ink-300">
                  基线档
                  <select
                    className="h-9 rounded-sm"
                    value={drafts.basePreset}
                    disabled={!canEdit}
                    onChange={event =>
                      setDrafts(current =>
                        current === null
                          ? current
                          : { ...current, basePreset: event.target.value as ConcurrencyPresetIdView },
                      )}
                  >
                    {PRESET_ORDER.map(id => (
                      <option key={id} value={id}>
                        {PRESET_LABELS[id]}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1.5 text-[11.5px] text-ink-300">
                  整机并发上限（1..{MAX_TOTAL_CEILING}）
                  <input
                    className="h-9 rounded-sm"
                    type="number"
                    min={1}
                    max={MAX_TOTAL_CEILING}
                    inputMode="numeric"
                    value={drafts.custom.maxTotalConcurrency}
                    placeholder={String(preset?.maxTotalConcurrency ?? '')}
                    disabled={!canEdit}
                    onChange={event => updateCustom({ maxTotalConcurrency: event.target.value })}
                  />
                </label>
                <label className="grid gap-1.5 text-[11.5px] text-ink-300">
                  单任务并发
                  <input
                    className="h-9 rounded-sm"
                    type="number"
                    min={1}
                    max={MAX_TOTAL_CEILING}
                    inputMode="numeric"
                    value={drafts.custom.maxTaskConcurrency}
                    placeholder={String(preset?.maxTaskConcurrency ?? '')}
                    disabled={!canEdit}
                    onChange={event => updateCustom({ maxTaskConcurrency: event.target.value })}
                  />
                </label>
                <label className="grid gap-1.5 text-[11.5px] text-ink-300">
                  默认候选数（1..{MAX_CANDIDATES_CEILING}）
                  <input
                    className="h-9 rounded-sm"
                    type="number"
                    min={1}
                    max={MAX_CANDIDATES_CEILING}
                    inputMode="numeric"
                    value={drafts.custom.defaultCandidates}
                    placeholder={String(preset?.defaultCandidates ?? '')}
                    disabled={!canEdit}
                    onChange={event => updateCustom({ defaultCandidates: event.target.value })}
                  />
                </label>
                <label className="grid gap-1.5 text-[11.5px] text-ink-300">
                  默认选取数
                  <select
                    className="h-9 rounded-sm"
                    value={String(drafts.custom.defaultTopK)}
                    disabled={!canEdit}
                    onChange={event => updateCustom({ defaultTopK: Number(event.target.value) })}
                  >
                    {topKChoices(drafts.custom.defaultTopK).map(choice => (
                      <option key={choice} value={choice}>
                        {TOP_K_LABELS[choice as 1 | 2 | 3] ?? `选 ${choice} 个`}（{choice}）
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-2 self-end pb-1.5 text-[11.5px] text-ink-300">
                  <input
                    type="checkbox"
                    checked={drafts.custom.pairwiseSwap}
                    disabled={!canEdit}
                    onChange={event => updateCustom({ pairwiseSwap: event.target.checked })}
                  />
                  Pairwise 交换盲评
                </label>
              </div>
            )}
          </section>

          <section aria-label="点位覆写" className="grid gap-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-ink-100">点位覆写</h3>
              <span className="text-[11px] text-ink-500">
                留空表示按档位；候选数上限由点位本身决定，超出会被服务端拒绝，这里不做静默夹取。
              </span>
            </div>

            <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(300px,1fr))]">
              {(['aap', 'acp'] as const).map(project => (
                <div key={project} className="grid content-start gap-2">
                  <h4 className="mini-label">{PROJECT_LABELS[project]}</h4>
                  <ul className="grid gap-2">
                    {snapshot.points
                      .filter(point => point.project === project)
                      .map(point => renderPoint(point))}
                  </ul>
                </div>
              ))}
            </div>
          </section>

          {problems.length > 0 && (
            <ul
              role="alert"
              className="grid gap-1 rounded-sm border border-[var(--state-attention-line)] bg-[var(--state-attention-bg)] px-3.5 py-3 text-[12px] text-[var(--state-attention-fg)]"
            >
              {problems.map(problem => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <p className="text-[11px] text-ink-500">
              保存为全量 PUT：除下方未暴露字段外，服务端按「预设 → custom → 点位覆写」三层合并；运行级覆写只影响单次解析。
            </p>
            <Button
              type="button"
              variant="primary"
              disabled={!canEdit || problems.length > 0}
              onClick={() => void save()}
            >
              {busy ? '保存中…' : '保存并发配置'}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );

  function renderPoint(point: ConcurrencyPointView) {
    const draft = drafts?.points[point.id];
    if (!draft) return null;
    const overrideCount = Object.keys(draft.rest).length;
    return (
      <li
        key={point.id}
        className="grid gap-2 rounded-sm border border-hairline bg-obsidian-850/60 px-3 py-2.5"
        data-point-id={point.id}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-[12px] text-ink-100">
            <input
              type="checkbox"
              checked={draft.enabled}
              disabled={!canEdit}
              onChange={event => updatePoint(point.id, { enabled: event.target.checked })}
            />
            {point.title}
          </label>
          <span className="text-[11px] text-ink-500">
            {point.id}
            {overrideCount > 0 ? ' · 含未暴露覆写' : ''}
            {point.allowSynthesis ? '' : ' · 禁止合成终稿'}
          </span>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-[11px] text-ink-400">
            候选数（≤{point.maxCandidates}）
            <input
              className="h-8 w-24 rounded-sm"
              type="number"
              min={1}
              max={point.maxCandidates}
              inputMode="numeric"
              value={draft.candidates}
              placeholder="按档位"
              disabled={!canEdit || !draft.enabled}
              onChange={event => updatePoint(point.id, { candidates: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-[11px] text-ink-400">
            选取数
            <select
              className="h-8 w-28 rounded-sm"
              value={draft.selectTopK}
              disabled={!canEdit || !draft.enabled}
              onChange={event => updatePoint(point.id, { selectTopK: event.target.value })}
            >
              <option value="">按档位</option>
              {topKChoices(draft.selectTopK === '' ? 1 : Number(draft.selectTopK)).map(choice => (
                <option key={choice} value={choice}>
                  {topKLabel(choice)}（{choice}）
                </option>
              ))}
            </select>
          </label>
          <span className="pb-1.5 text-[11px] text-ink-500">默认选取 {point.defaultTopK}</span>
        </div>
      </li>
    );
  }
}
