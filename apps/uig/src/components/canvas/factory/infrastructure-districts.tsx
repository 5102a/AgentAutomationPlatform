import { useCallback, useEffect, useMemo, useState } from 'react';
import { Html } from '@react-three/drei';
import type { DistrictModel, DistrictState, GateLamp } from '../../../lib/projection.ts';
import { shortHash } from '../../../lib/format.ts';
import { DISTRICT_LAYOUT } from './factory-layout.ts';
import { PALETTE, TONE_COLOR } from './palette.ts';

/**
 * 外围五座公共基础设施街区（消费 `districts` 真实投影）。
 *
 * 每座设施的每个读数都能追到 SDK 字段（设计稿 §2.2 第 7–13 项）：
 *
 * | 街区 | 立体表达 | 数据 |
 * | --- | --- | --- |
 * | 分诊前台 | 弧形前台 + 队列翻牌 | `observability.tasks.byStatus`、`listWorkflows().length` |
 * | PG 调度中控 | 电紫透明圆柱水位柱 | `databasePool.total/idle/waiting/poolMax`（口径「api 进程池」） |
 * | Worker 机房 & 插件工坊 | 槽位点阵 + 机柜 + 四轨牌 | `Σ maxConcurrency`、`plugins[]`/`rejected[]`、`tracks[4]` |
 * | 玻璃预览舱 | 透明能量玻璃隔间 | `tracks[].preview.status/port` |
 * | 门禁 & 发布港 | 六道激光门 + 双集装箱 | `batches[].regressions`、`release`/`release.uig` |
 *
 * **503 诚实熄灯**：只要街区 `state` 不是 `ready`，全部霓虹条与指示灯转暗灰紫、
 * 顶上挂「状态未知」不发光告示牌；绝不把它画成「空房间」或「0 个」。
 *
 * **一座街区 = 一张 `<Html>` 卡片**（Wave A 实测修复）。
 *
 * 旧版每座街区挂 3–10 块独立 `<Html>`（5 块分诊翻牌、4 块 Worker 轨牌、2 块预览舱牌、
 * 6 块门禁灯牌、2 块发布集装箱牌）。在正交相机下这些面板以 1:1 像素渲染，彼此
 * 没有任何版面约束，实测基础设施档 24 块牌产生 40 对互相压盖，其中 8 块还压在
 * 左下快选条下面。
 *
 * 现在的结构：
 *
 * - **每座街区只有一个 `<Html>`**：`DistrictCard`。标题 + 核心读数 +（展开时）分项读数；
 *   门禁的 6 项在卡片内部排成 2×3 网格；
 * - 3D 实体（翻牌框、轨牌框、玻璃隔间、激光门、集装箱）全部保留——它们是空间结构，
 *   不再各挂一块 DOM；
 * - 层高随档位变：全景档 3 行以内，展开档最多约 8 行但仍是一张通栏卡片。
 */

const DISTRICT_TITLE: Record<DistrictModel['id'], string> = {
  dispatch: '分诊前台',
  pg: 'PG 调度中控',
  workshop: 'Worker 机房 & 插件工坊',
  preview: '玻璃隔离预览舱',
  gates: '门禁 & 双通道发布港',
};

/** 熄灯态统一色：灰紫（唯一不发光的语义色）。 */
const OFF = PALETTE.unknown;

/** 场景内 <Html> 的统一层级上限：永远在 HUD（z 10）与抽屉（z 60）之下。 */
const PLATE_Z: [number, number] = [4, 0];

function isDark(state: DistrictState): boolean {
  return state !== 'ready' && state !== 'loading';
}

function stateLabel(state: DistrictState): string {
  switch (state) {
    case 'ready':
      return '已点亮';
    case 'loading':
      return '读取中…';
    case 'folded':
      return '未读取';
    case 'unknown_503':
      return '状态未知';
    case 'failed':
      return '读取失败';
  }
}

/** 街区底盘：一块抬高 0.06u 的切面平台 + 一圈霓虹边。 */
function Podium({
  half,
  color,
  dark,
  highlight = 0,
}: {
  half: [number, number];
  color: string;
  dark: boolean;
  highlight?: number;
}) {
  const edge = dark ? OFF : color;
  return (
    <group>
      <mesh position={[0, 0.03, 0]} receiveShadow>
        <boxGeometry args={[half[0] * 2, 0.06, half[1] * 2]} />
        <meshStandardMaterial color={dark ? '#0C1020' : PALETTE.wall} roughness={0.7} metalness={0.4} />
      </mesh>
      {[
        { position: [0, 0.064, -half[1]] as [number, number, number], args: [half[0] * 2, 0.02, 0.04] as [number, number, number] },
        { position: [0, 0.064, half[1]] as [number, number, number], args: [half[0] * 2, 0.02, 0.04] as [number, number, number] },
        { position: [-half[0], 0.064, 0] as [number, number, number], args: [0.04, 0.02, half[1] * 2] as [number, number, number] },
        { position: [half[0], 0.064, 0] as [number, number, number], args: [0.04, 0.02, half[1] * 2] as [number, number, number] },
      ].map((edgePiece, index) => (
        <mesh key={index} position={edgePiece.position}>
          <boxGeometry args={edgePiece.args} />
          <meshStandardMaterial
            color={edge}
            emissive={edge}
            emissiveIntensity={dark ? 0 : 2.2 + highlight * 1.6}
            toneMapped={!dark}
          />
        </mesh>
      ))}
    </group>
  );
}

/** 卡片里的一行读数：左标签右值，值走等宽数字。 */
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="factory-district-metric">
      <em>{label}</em>
      <b>{value}</b>
    </span>
  );
}

/**
 * 街区卡片：**每座街区唯一**的 `<Html>`。
 *
 * 点牌 = 选中该街区并飞过去，与点 3D 街区等价（`pointerEvents: auto` 只落在卡片本身）。
 */
function DistrictCard({
  district,
  position,
  tone,
  dark,
  selected,
  density,
  rows,
  chipRow,
  gates,
  onSelect,
}: {
  district: DistrictModel;
  position: [number, number, number];
  tone: string;
  dark: boolean;
  selected: boolean;
  density: 'panorama' | 'detail';
  rows: ReadonlyArray<{ label: string; value: string }>;
  /** 展开档额外的一行「一句话汇总」（插件数 / 轨道数 / 通道…）。 */
  chipRow?: string;
  gates?: readonly GateLamp[];
  onSelect?: () => void;
}) {
  return (
    <Html position={position} center zIndexRange={PLATE_Z} style={{ pointerEvents: 'none' }}>
      <div
        className="factory-district-card"
        data-dark={dark}
        data-selected={selected}
        data-density={density}
        role="button"
        tabIndex={-1}
        title={`${DISTRICT_TITLE[district.id]}（点击选中并聚焦）`}
        style={{ pointerEvents: 'auto' }}
        onClick={event => {
          event.stopPropagation();
          onSelect?.();
        }}
        onKeyDown={event => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onSelect?.();
        }}
      >
        <span className="factory-district-head">
          <span
            className="factory-district-lamp"
            style={{ background: dark ? OFF : tone, boxShadow: dark ? 'none' : `0 0 8px ${tone}` }}
          />
          <strong>{DISTRICT_TITLE[district.id]}</strong>
        </span>
        {rows.map(row => (
          <Metric key={row.label} label={row.label} value={row.value} />
        ))}
        {chipRow ? <span className="factory-district-note">{chipRow}</span> : null}
        {gates && gates.length > 0 ? (
          <span className="factory-gate-grid">
            {gates.map(gate => (
              <span key={gate.gate} className="factory-gate-cell" data-state={gate.state} data-dark={dark}>
                <strong>{gate.label}</strong>
                {GATE_STATE_LABEL[gate.state]}
              </span>
            ))}
          </span>
        ) : null}
        {dark ? <span className="factory-district-note">状态未知 · 已熄灯</span> : null}
      </div>
    </Html>
  );
}

export interface DistrictProps {
  district: DistrictModel;
  /** 是否展开细分读数（基础设施档 / 选中本街区）。 */
  detailed?: boolean;
  /** 当前选中的实体 ID（用于主牌高亮）。 */
  selectedId?: string | null;
  /** 主牌密度：全景档紧凑单行，其余档完整。 */
  density?: 'panorama' | 'detail';
  onSelect?: (district: DistrictModel) => void;
}

export function InfrastructureDistrict({
  district,
  detailed = false,
  selectedId,
  density = 'detail',
  onSelect,
}: DistrictProps) {
  const slot = DISTRICT_LAYOUT.find(item => item.id === district.id);
  const [hovered, setHovered] = useState(false);

  /** 悬停改光标（点街区 = 选中并飞过去）。卸载兜底恢复。 */
  useEffect(() => {
    if (!hovered) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = 'pointer';
    return () => {
      document.body.style.cursor = previous;
    };
  }, [hovered]);

  if (!slot) return null;
  const dark = isDark(district.state);
  const tone = TONE_COLOR[district.tone] ?? PALETTE.steel;
  const selected = selectedId === district.id;
  const showDetails = detailed || selected;
  const highlight = selected ? 1 : hovered ? 0.5 : 0;

  const summary = summarizeDistrict(district, showDetails);
  // 卡片吊在街区正上方。Y 偏移不只是「离开结构高度」：等距投影下越靠前的街区
  // （`+z`，门禁在 z=42）屏幕位置越低，而左下角常驻着快选条。门禁与工坊的卡片
  // 因此抬得更高，确保整张卡片（展开档含 2×3 门禁网格）落在快选条之上。
  // 卡片吊在街区正上方。偏移按一侧是「离自身结构多高」，另一侧是「别撞 HUD」：
  // - `-z` 一侧（PG）在屏幕上位置最高，卡片不能抬太高，否则会被顶边裁切；
  // - `+z` 一侧（门禁 / 预览舱）在屏幕上位置最低，要抬到快选条之上；
  // - 工坊在右侧高台上，抬到右上控制台下方。
  const y =
    district.id === 'gates' ? 18
    : district.id === 'preview' ? 9.5
    : district.id === 'workshop' ? 7.5
    : district.id === 'dispatch' ? 6.2
    : 0.6;

  return (
    <group
      position={slot.center}
      rotation={[0, slot.rotationY, 0]}
      onPointerEnter={event => {
        event.stopPropagation();
        setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onClick={event => {
        event.stopPropagation();
        onSelect?.(district);
      }}
      userData={{ personaKind: 'district', personaId: district.id }}
    >
      {district.id === 'dispatch' ? <DispatchHub district={district} dark={dark} tone={tone} highlight={highlight} /> : null}
      {district.id === 'pg' ? <PgHub district={district} dark={dark} highlight={highlight} /> : null}
      {district.id === 'workshop' ? <WorkerBay district={district} dark={dark} tone={tone} highlight={highlight} /> : null}
      {district.id === 'preview' ? <PreviewBooths district={district} dark={dark} highlight={highlight} /> : null}
      {district.id === 'gates' ? <GateDock district={district} dark={dark} tone={tone} highlight={highlight} /> : null}

      <DistrictCard
        district={district}
        position={[0, y, 0]}
        tone={tone}
        dark={dark}
        selected={selected}
        density={density}
        rows={summary.rows}
        chipRow={summary.chipRow}
        gates={summary.gates}
        onSelect={() => onSelect?.(district)}
      />
    </group>
  );
}

/* ==========================================================================
   投影 → 卡片内容（纯函数：同一条数据永远得到同一组行）
   ========================================================================== */

const FLIP_ORDER = ['queued', 'running', 'review', 'delivered', 'failed'] as const;
const FLIP_LABEL: Record<string, string> = {
  queued: '排队',
  running: '执行中',
  review: '待验收',
  delivered: '已交付',
  failed: '失败',
};

function metricOf(district: DistrictModel, key: string): string | null {
  return district.metrics.find(item => item.key === key)?.value ?? null;
}

function summarizeDistrict(
  district: DistrictModel,
  detailed: boolean,
): { rows: Array<{ label: string; value: string }>; chipRow?: string; gates?: GateLamp[] } {
  switch (district.id) {
    case 'dispatch': {
      const rows = [
        { label: '排队', value: metricOf(district, 'queued') ?? '不可得' },
        { label: '执行中', value: metricOf(district, 'running') ?? '不可得' },
      ];
      if (!detailed) return { rows };
      return {
        rows: [
          { label: '工作流', value: metricOf(district, 'workflows') ?? '不可得' },
          ...rows,
          { label: '待验收', value: metricOf(district, 'review') ?? '不可得' },
          { label: '已交付', value: metricOf(district, 'delivered') ?? '不可得' },
          { label: '失败', value: metricOf(district, 'failed') ?? '不可得' },
        ],
        chipRow: FLIP_ORDER.map(key => `${FLIP_LABEL[key]} ${metricOf(district, key) ?? '—'}`).join(' · '),
      };
    }
    case 'pg': {
      const rows = [
        { label: '占用', value: metricOf(district, 'total') ?? '不可得' },
        { label: '排队', value: metricOf(district, 'waiting') ?? '不可得' },
      ];
      if (!detailed) return { rows };
      return {
        rows: [...rows, { label: '池上限', value: metricOf(district, 'poolMax') ?? '不可得' }],
        chipRow: 'api 进程池 · 单进程口径',
      };
    }
    case 'workshop': {
      const rows = [
        { label: '槽位', value: metricOf(district, 'capacity') ?? '不可得' },
        { label: '在途', value: metricOf(district, 'inflight') ?? '不可得' },
      ];
      if (!detailed) return { rows };
      return {
        rows,
        chipRow:
          `插件 ${district.plugins.length} · 拒载 ${district.plugins.filter(item => item.sealed).length}` +
          (district.lanes.length > 0
            ? ` · 轨道 ${district.lanes.map(lane => `${lane.track}${lane.stopped ? '(STOP)' : lane.selected ? '(选中)' : ''}`).join('/')}`
            : ''),
      };
    }
    case 'preview': {
      const running = district.booths.filter(booth => booth.previewStatus === 'running').length;
      const rows = [
        { label: '开发轨道', value: String(district.booths.length) },
        { label: '预览运行', value: String(running) },
      ];
      if (!detailed) return { rows };
      const ports = district.booths
        .filter(booth => booth.port !== null)
        .map(booth => `${booth.trackKey}:${booth.port}`)
        .join(' · ');
      return { rows, chipRow: ports ? `回环端口 ${ports}` : '动态端口回环 · 暂无运行端口' };
    }
    case 'gates': {
      const batch = district.batches[0] ?? null;
      const gates: GateLamp[] = batch?.gates ?? [];
      const passed = gates.filter(gate => gate.state === 'passed').length;
      const rows = batch
        ? [
            { label: '候选', value: shortHash(batch.candidateSha, 10) },
            { label: '门禁', value: gates.length > 0 ? `${passed}/${gates.length} 通过` : '未记录' },
          ]
        : [
            { label: '集成批次', value: '不可得' },
            { label: '上线按钮', value: '不存在（只读）' },
          ];
      if (!detailed) return { rows };
      // 展开档：门禁 6 项在本卡片内部排成 2×3 网格（单块 Html 内部布局，不额外挂 DOM）。
      return {
        rows,
        gates: gates.length > 0 ? gates : PLACEHOLDER_GATES,
        chipRow: district.channels
          .map(channel => `${channel.title} ${channel.sha ? shortHash(channel.sha, 8) : '不可得'}`)
          .join(' · '),
      };
    }
  }
}

/** 没有批次门禁时的占位门：与真实门禁同样的视觉，状态 `missing`。 */
const PLACEHOLDER_GATES: GateLamp[] = [
  { gate: 'build', label: '构建', state: 'missing' },
  { gate: 'check', label: '类型', state: 'missing' },
  { gate: 'migration-check', label: '迁移', state: 'missing' },
  { gate: 'docs-check', label: '文档', state: 'missing' },
  { gate: 'harness-check', label: 'Harness', state: 'missing' },
  { gate: 'full-regression', label: '回归', state: 'missing' },
];

const GATE_STATE_LABEL: Record<GateLamp['state'], string> = {
  passed: '通过',
  failed: '失败',
  skipped: '跳过',
  missing: '未运行',
};

/* ==========================================================================
   1. 分诊前台
   ========================================================================== */

function DispatchHub({ district, dark, tone = PALETTE.steel, highlight = 0 }: HubProps) {
  const metric = (key: string) => metricOf(district, key);
  return (
    <group>
      <Podium half={[5.6, 4]} color={tone} dark={dark} highlight={highlight} />
      {/* 弧形前台：三段圆角方块拼出斜面接待台 */}
      {[-1.5, 0, 1.5].map((x, index) => (
        <mesh key={index} position={[x, 0.62, 1.1]} rotation={[0, index === 0 ? 0.24 : index === 2 ? -0.24 : 0, 0]} castShadow>
          <boxGeometry args={[1.6, 1.1, 0.7]} />
          <meshStandardMaterial color={PALETTE.wallLight} roughness={0.4} metalness={0.55} />
        </mesh>
      ))}
      {/* 队列翻牌：五块竖直牌，按 byStatus 亮灯（牌上不挂 DOM，读数在街区卡片里）。 */}
      {FLIP_ORDER.map((key, index) => {
        const value = metric(key);
        const lit = !dark && value !== null && value !== '0';
        const chip =
          key === 'review' ? PALETTE.amber
          : key === 'running' ? PALETTE.cyan
          : key === 'delivered' ? PALETTE.emerald
          : key === 'failed' ? PALETTE.danger
          : PALETTE.steel;
        return (
          <group key={key} position={[-2.4 + index * 1.2, 2.2, -1.6]}>
            <mesh castShadow>
              <boxGeometry args={[0.92, 0.62, 0.08]} />
              <meshStandardMaterial color={PALETTE.base} roughness={0.6} metalness={0.4} />
            </mesh>
            <mesh position={[0, -0.36, 0]}>
              <boxGeometry args={[0.92, 0.03, 0.08]} />
              <meshStandardMaterial color={chip} emissive={chip} emissiveIntensity={dark ? 0 : lit ? 2.2 : 0.4} toneMapped={!dark} />
            </mesh>
          </group>
        );
      })}
    </group>
  );
}

/* ==========================================================================
   2. PG 调度中控
   ========================================================================== */

function PgHub({ district, dark, highlight = 0 }: HubProps) {
  const totalCount = Number(metricOf(district, 'total') ?? 0);
  const maxCount = Number(metricOf(district, 'poolMax') ?? 1);
  const ratio = maxCount > 0 ? Math.min(1, totalCount / maxCount) : 0;
  return (
    <group>
      <Podium half={[4.6, 4.2]} color={dark ? OFF : PALETTE.violet} dark={dark} highlight={highlight} />
      {/* 电紫透明圆柱：水位柱 */}
      <mesh position={[0, 1.6, 0]}>
        <cylinderGeometry args={[1.05, 1.05, 3.2, 28, 1, true]} />
        <meshStandardMaterial
          color={PALETTE.violet}
          emissive={PALETTE.violet}
          emissiveIntensity={dark ? 0 : 0.55}
          transparent
          opacity={0.18}
          side={2}
          roughness={0.12}
          metalness={0.1}
        />
      </mesh>
      {/* 水位：真实 total / poolMax 比例 */}
      <mesh position={[0, 0.06 + (3.0 * ratio) / 2, 0]}>
        <cylinderGeometry args={[0.86, 0.86, Math.max(0.02, 3.0 * ratio), 24]} />
        <meshStandardMaterial
          color={PALETTE.violet}
          emissive={PALETTE.violet}
          emissiveIntensity={dark ? 0 : 1.6}
          transparent
          opacity={0.62}
          toneMapped={!dark}
        />
      </mesh>
      {/* 刻度环 */}
      {[0.6, 1.6, 2.6].map(y => (
        <mesh key={y} position={[0, y, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <torusGeometry args={[1.09, 0.012, 6, 28]} />
          <meshStandardMaterial color={PALETTE.violet} emissive={PALETTE.violet} emissiveIntensity={dark ? 0 : 0.9} toneMapped={!dark} />
        </mesh>
      ))}
    </group>
  );
}

/* ==========================================================================
   3. Worker 机房 & 插件工坊 + 四轨牌
   ========================================================================== */

function WorkerBay({ district, dark, tone = PALETTE.steel, highlight = 0 }: HubProps) {
  // 槽位点阵：**按真实 Σ maxConcurrency 展开**，绝不硬编码 32。
  const slots = district.slots;
  return (
    <group>
      <Podium half={[6.6, 5]} color={tone} dark={dark} highlight={highlight} />
      {/* 工位格阵列 */}
      <group position={[-3.4, 0.06, 1.6]}>
        {slots.map((slot, index) => {
          const column = index % 8;
          const row = Math.floor(index / 8);
          const color = dark ? OFF : TONE_COLOR[slot.tone];
          return (
            <mesh key={slot.id} position={[column * 0.62, 0.16, -row * 0.62]}>
              <boxGeometry args={[0.34, 0.32, 0.34]} />
              <meshStandardMaterial
                color={color}
                emissive={color}
                emissiveIntensity={dark || !slot.occupied ? 0.12 : 1.5}
                roughness={0.5}
                metalness={0.35}
                toneMapped={!dark && slot.occupied}
              />
            </mesh>
          );
        })}
      </group>
      {/* 插件机柜 */}
      <group position={[3.4, 0.06, 1.2]}>
        {district.plugins.slice(0, 6).map((plugin, index) => {
          const sealed = plugin.sealed;
          const color = dark ? OFF : sealed ? PALETTE.danger : PALETTE.steel;
          return (
            <group key={plugin.pluginId} position={[(index % 3) * 0.86 - 0.86, 0.9, -Math.floor(index / 3) * 1.5]}>
              <mesh castShadow>
                <boxGeometry args={[0.72, 1.7, 1.1]} />
                <meshStandardMaterial color={PALETTE.wall} roughness={0.5} metalness={0.6} />
              </mesh>
              <mesh position={[0, 0.2, 0.56]}>
                <boxGeometry args={[0.5, 0.06, 0.02]} />
                <meshStandardMaterial color={color} emissive={color} emissiveIntensity={dark ? 0 : sealed ? 2.2 : 0.7} toneMapped={!dark} />
              </mesh>
            </group>
          );
        })}
        {district.plugins.length === 0 ? (
          <mesh position={[0, 0.5, 0]}>
            <boxGeometry args={[2.4, 0.9, 1.2]} />
            <meshStandardMaterial color={PALETTE.scrap} roughness={0.9} />
          </mesh>
        ) : null}
      </group>
      {/* 四轨优化器竖牌：3D 牌体常驻，读数并入街区卡片。 */}
      <group position={[-3.2, 0.06, -1.9]}>
        {district.lanes.map((lane, index) => {
          const lit = !dark && lane.selected;
          const color = dark ? OFF : lane.stopped ? PALETTE.unknown : lit ? PALETTE.emerald : PALETTE.steel;
          return (
            <group key={lane.track} position={[index * 1.0, 1.2, 0]}>
              <mesh castShadow>
                <boxGeometry args={[0.78, 2.2, 0.1]} />
                <meshStandardMaterial color={PALETTE.base} roughness={0.6} metalness={0.4} />
              </mesh>
              <mesh position={[0, 1.14, 0]}>
                <boxGeometry args={[0.78, 0.05, 0.1]} />
                <meshStandardMaterial color={color} emissive={color} emissiveIntensity={dark ? 0 : lit ? 2.4 : 0.6} toneMapped={!dark} />
              </mesh>
            </group>
          );
        })}
      </group>
    </group>
  );
}

/* ==========================================================================
   4. 玻璃隔离预览舱
   ========================================================================== */

function PreviewBooths({ district, dark, highlight = 0 }: HubProps) {
  return (
    <group>
      <Podium half={[5.4, 4.4]} color={PALETTE.cyan} dark={dark} highlight={highlight} />
      {(district.booths.length > 0 ? district.booths.slice(0, 4) : []).map((booth, index) => {
        const live = !dark && booth.previewStatus === 'running' && booth.port !== null;
        const color = dark ? OFF : live ? PALETTE.emerald : PALETTE.steel;
        return (
          <group key={booth.trackKey} position={[(index % 2) * 4.4 - 2.2, 0.06, Math.floor(index / 2) * 3.2 - 1.2]}>
            {/* 透明能量玻璃隔间 */}
            <mesh position={[0, 1.3, 0]}>
              <boxGeometry args={[3.6, 2.6, 2.6]} />
              <meshStandardMaterial
                color={PALETTE.cyan}
                emissive={PALETTE.cyan}
                emissiveIntensity={dark ? 0 : live ? 0.4 : 0.1}
                transparent
                opacity={live ? 0.16 : 0.08}
                roughness={0.1}
              />
            </mesh>
            <mesh position={[0, 2.62, 0]}>
              <boxGeometry args={[3.6, 0.08, 2.6]} />
              <meshStandardMaterial color={color} emissive={color} emissiveIntensity={dark ? 0 : live ? 2.2 : 0.5} toneMapped={!dark} />
            </mesh>
          </group>
        );
      })}
      {district.booths.length === 0 ? (
        <mesh position={[0, 0.7, 0]}>
          <boxGeometry args={[4, 1.2, 2.4]} />
          <meshStandardMaterial color={PALETTE.scrap} roughness={0.9} />
        </mesh>
      ) : null}
    </group>
  );
}

/* ==========================================================================
   5. 六门禁激光安检门 & 双通道发布港
   ========================================================================== */

const GATE_VISUAL: Record<GateLamp['state'], { color: string; beam: boolean; bar: boolean }> = {
  passed: { color: PALETTE.emerald, beam: true, bar: false },
  failed: { color: PALETTE.danger, beam: true, bar: false },
  // 跳过与失败同色，但额外加一道横杠（设计稿 §6.2 的口径）。
  skipped: { color: PALETTE.danger, beam: true, bar: true },
  missing: { color: PALETTE.steel, beam: false, bar: false },
};

function GateDock({ district, dark, tone = PALETTE.steel, highlight = 0 }: HubProps) {
  const batch = district.batches[0] ?? null;
  const gates = batch?.gates ?? [];
  const rendered = gates.length > 0 ? gates : PLACEHOLDER_GATES;
  const channels = district.channels;
  return (
    <group>
      <Podium half={[7.6, 4.2]} color={tone} dark={dark} highlight={highlight} />
      {/* 六道激光安检门（3D 实体；读数在街区卡片的 2×3 网格里） */}
      <group position={[0, 0.06, -0.8]}>
        {rendered.map((gate, index) => {
          const visual = GATE_VISUAL[gate.state];
          const off = dark || gate.state === 'missing';
          const color = off ? OFF : visual.color;
          return (
            <group key={gate.gate} position={[index * 1.9 - 4.75, 0, 0]}>
              {[-0.72, 0.72].map(x => (
                <mesh key={x} position={[x, 1.5, 0]} castShadow>
                  <boxGeometry args={[0.12, 3, 0.34]} />
                  <meshStandardMaterial color={PALETTE.wall} roughness={0.45} metalness={0.62} />
                </mesh>
              ))}
              <mesh position={[0, 3.0, 0]}>
                <boxGeometry args={[1.52, 0.12, 0.34]} />
                <meshStandardMaterial color={PALETTE.wallLight} roughness={0.5} metalness={0.6} />
              </mesh>
              {visual.beam ? (
                <mesh position={[0, 1.5, 0]}>
                  <boxGeometry args={[1.32, 2.9, 0.016]} />
                  <meshBasicMaterial color={color} transparent opacity={off ? 0 : 0.5} toneMapped={false} />
                </mesh>
              ) : null}
              {visual.bar ? (
                <mesh position={[0, 1.5, 0.02]}>
                  <boxGeometry args={[1.36, 0.14, 0.03]} />
                  <meshBasicMaterial color={color} transparent opacity={off ? 0 : 0.95} toneMapped={false} />
                </mesh>
              ) : null}
            </group>
          );
        })}
      </group>

      {/* 双通道集装箱：主发行 + UIG 独立通道（只读） */}
      <group position={[0, 0.06, 2.1]}>
        {channels.map((channel, index) => {
          const available = channel.availability === 'ready' && channel.sha !== null;
          const color = dark ? OFF : available ? (channel.id === 'uig' ? PALETTE.violet : PALETTE.emerald) : PALETTE.steel;
          return (
            <group key={channel.id} position={[index === 0 ? -2.3 : 2.3, 0.62, 0]}>
              <mesh castShadow>
                <boxGeometry args={[3.6, 1.24, 1.7]} />
                <meshStandardMaterial color={PALETTE.wallLight} roughness={0.5} metalness={0.55} />
              </mesh>
              <mesh position={[0, 0.66, 0]}>
                <boxGeometry args={[3.6, 0.05, 1.7]} />
                <meshStandardMaterial color={color} emissive={color} emissiveIntensity={dark ? 0 : available ? 2 : 0.4} toneMapped={!dark} />
              </mesh>
            </group>
          );
        })}
      </group>
    </group>
  );
}

interface HubProps {
  district: DistrictModel;
  dark: boolean;
  /** 街区语义色（PG / 预览舱自己取固定色，不读这个）。 */
  tone?: string;
  highlight?: number;
}

/** 便捷导出：整组街区（按 `districts.list` 有序推进）。 */
export function InfrastructureDistricts({
  districts,
  detailed = false,
  selectedId = null,
  density = 'detail',
  onSelect,
}: {
  districts: readonly DistrictModel[];
  detailed?: boolean;
  selectedId?: string | null;
  density?: 'panorama' | 'detail';
  onSelect?: (district: DistrictModel) => void;
}) {
  const list = useMemo(() => districts, [districts]);
  const handleSelect = useCallback((district: DistrictModel) => onSelect?.(district), [onSelect]);
  return (
    <group>
      {list.map(district => (
        <InfrastructureDistrict
          key={district.id}
          district={district}
          detailed={detailed}
          selectedId={selectedId}
          density={density}
          onSelect={handleSelect}
        />
      ))}
    </group>
  );
}
