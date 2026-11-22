import { useMemo } from 'react';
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
function Podium({ half, color, dark }: { half: [number, number]; color: string; dark: boolean }) {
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
            emissiveIntensity={dark ? 0 : 2.2}
            toneMapped={!dark}
          />
        </mesh>
      ))}
    </group>
  );
}

/** 街区告示牌：用于熄灯态与 503 说明，也用于名称。 */
function Plate({
  title,
  lines,
  tone,
  dark,
  position,
}: {
  title: string;
  lines: readonly string[];
  tone: string;
  dark: boolean;
  position: [number, number, number];
}) {
  return (
    <Html position={position} center distanceFactor={24} zIndexRange={[9, 0]} style={{ pointerEvents: 'none' }}>
      <div className="factory-district-plate" data-dark={dark} data-tone={dark ? 'muted' : 'neutral'}>
        <span className="factory-district-lamp" style={{ background: dark ? OFF : tone, boxShadow: dark ? 'none' : `0 0 8px ${tone}` }} />
        <strong>{title}</strong>
        {lines.map(line => (
          <span key={line}>{line}</span>
        ))}
        {dark ? <em>状态未知 · 已熄灯</em> : null}
      </div>
    </Html>
  );
}

export interface DistrictProps {
  district: DistrictModel;
  still?: boolean;
  onSelect?: (district: DistrictModel) => void;
}

export function InfrastructureDistrict({ district, onSelect }: DistrictProps) {
  const slot = DISTRICT_LAYOUT.find(item => item.id === district.id);
  if (!slot) return null;
  const dark = isDark(district.state);
  const tone = TONE_COLOR[district.tone] ?? PALETTE.steel;

  return (
    <group
      position={slot.center}
      rotation={[0, slot.rotationY, 0]}
      onClick={event => {
        event.stopPropagation();
        onSelect?.(district);
      }}
      userData={{ personaKind: 'district', personaId: district.id }}
    >
      {district.id === 'dispatch' ? <DispatchHub district={district} dark={dark} tone={tone} /> : null}
      {district.id === 'pg' ? <PgHub district={district} dark={dark} tone={tone} /> : null}
      {district.id === 'workshop' ? <WorkerBay district={district} dark={dark} tone={tone} /> : null}
      {district.id === 'preview' ? <PreviewBooths district={district} dark={dark} tone={tone} /> : null}
      {district.id === 'gates' ? <GateDock district={district} dark={dark} tone={tone} /> : null}
    </group>
  );
}

/* ==========================================================================
   1. 分诊前台
   ========================================================================== */

function DispatchHub({ district, dark, tone }: { district: DistrictModel; dark: boolean; tone: string }) {
  const metric = (key: string) => district.metrics.find(item => item.key === key)?.value ?? null;
  const lines = [
    `工作流 ${metric('workflows') ?? '不可得'}`,
    `排队 ${metric('queued') ?? '不可得'} · 执行中 ${metric('running') ?? '不可得'}`,
    `待验收 ${metric('review') ?? '不可得'}`,
  ];
  return (
    <group>
      <Podium half={[5.6, 4]} color={tone} dark={dark} />
      {/* 弧形前台：三段圆角方块拼出斜面接待台 */}
      {[-1.5, 0, 1.5].map((x, index) => (
        <mesh key={index} position={[x, 0.62, 1.1]} rotation={[0, index === 0 ? 0.24 : index === 2 ? -0.24 : 0, 0]} castShadow>
          <boxGeometry args={[1.6, 1.1, 0.7]} />
          <meshStandardMaterial color={PALETTE.wallLight} roughness={0.4} metalness={0.55} />
        </mesh>
      ))}
      {/* 队列翻牌：五块竖直翻页牌，按 byStatus 亮灯 */}
      {['queued', 'running', 'review', 'delivered', 'failed'].map((key, index) => {
        const value = metric(key);
        const lit = !dark && value !== null && value !== '0';
        const chip = key === 'review' ? PALETTE.amber : key === 'running' ? PALETTE.cyan : key === 'delivered' ? PALETTE.emerald : key === 'failed' ? PALETTE.danger : PALETTE.steel;
        return (
          <group key={key} position={[-2.4 + index * 1.2, 2.2, -1.6]}>
            <mesh castShadow>
              <boxGeometry args={[0.92, 0.62, 0.08]} />
              <meshStandardMaterial color={PALETTE.base} roughness={0.6} metalness={0.4} />
            </mesh>
            <Html position={[0, 0, 0.08]} center distanceFactor={22} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
              <div className="factory-flip" data-tone={key} data-lit={lit}>
                <span>{FLIP_LABEL[key]}</span>
                <strong>{value ?? '—'}</strong>
              </div>
            </Html>
            <mesh position={[0, -0.36, 0]}>
              <boxGeometry args={[0.92, 0.03, 0.08]} />
              <meshStandardMaterial color={chip} emissive={chip} emissiveIntensity={dark ? 0 : lit ? 2.2 : 0.4} toneMapped={!dark} />
            </mesh>
          </group>
        );
      })}
      <Plate title={DISTRICT_TITLE.dispatch} lines={lines} tone={tone} dark={dark} position={[0, 3.4, 0]} />
    </group>
  );
}

const FLIP_LABEL: Record<string, string> = {
  queued: '排队',
  running: '执行中',
  review: '待验收',
  delivered: '已交付',
  failed: '失败',
};

/* ==========================================================================
   2. PG 调度中控
   ========================================================================== */

function PgHub({ district, dark, tone }: { district: DistrictModel; dark: boolean; tone: string }) {
  const pool = district.metrics;
  const find = (key: string) => pool.find(item => item.key === key);
  const total = find('total');
  const waiting = find('waiting');
  const poolMax = find('poolMax');
  const totalCount = Number(total?.value ?? 0);
  const maxCount = Number(poolMax?.value ?? 1);
  const ratio = maxCount > 0 ? Math.min(1, totalCount / maxCount) : 0;
  const lines = [
    total ? `占用 ${total.value} · ${total.note ?? ''}` : '连接池探针不可得',
    waiting ? `排队 ${waiting.value}` : '排队不可得',
    poolMax ? `池上限 ${poolMax.value}（api 进程池）` : '池上限不可得',
  ];
  return (
    <group>
      <Podium half={[4.6, 4.2]} color={dark ? OFF : PALETTE.violet} dark={dark} />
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
      <Plate title={DISTRICT_TITLE.pg} lines={lines} tone={dark ? OFF : PALETTE.violet} dark={dark} position={[0, 3.9, 0]} />
    </group>
  );
}

/* ==========================================================================
   3. Worker 机房 & 插件工坊 + 四轨牌
   ========================================================================== */

function WorkerBay({ district, dark, tone }: { district: DistrictModel; dark: boolean; tone: string }) {
  const capacity = district.metrics.find(item => item.key === 'capacity')?.value ?? null;
  const inflight = district.metrics.find(item => item.key === 'inflight')?.value ?? null;
  const lines = [
    `槽位 ${capacity ?? '不可得'}（Σ maxConcurrency）`,
    `在途 ${inflight ?? '不可得'}`,
    `插件 ${district.plugins.length} · 拒载 ${district.plugins.filter(item => item.sealed).length}`,
  ];
  // 槽位点阵：**按真实 Σ maxConcurrency 展开**，绝不硬编码 32。
  const slots = district.slots;
  const rows = Math.max(1, Math.ceil(slots.length / 8));
  return (
    <group>
      <Podium half={[6.6, 5]} color={tone} dark={dark} />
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
      {/* 四轨优化器竖牌 */}
      <group position={[-3.2, 0.06, -1.9]}>
        {(district.lanes.length > 0 ? district.lanes : []).map((lane, index) => {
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
              <Html position={[0, 0.1, 0.06]} center distanceFactor={20} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
                <div className="factory-lane" data-selected={lit} data-dark={dark}>
                  <strong>{lane.track}</strong>
                  <span>{lane.remainingQuota === null ? '配额不可得' : `余 ${lane.remainingQuota}`}</span>
                  <span>{lane.stopped ? 'STOP' : lit ? '本轮选中' : lane.eligible ? '候选' : '不可调度'}</span>
                </div>
              </Html>
            </group>
          );
        })}
      </group>
      <Plate
        title={DISTRICT_TITLE.workshop}
        lines={[...lines, `槽位行数 ${rows}`]}
        tone={tone}
        dark={dark}
        position={[0, 4.4, 0]}
      />
    </group>
  );
}

/* ==========================================================================
   4. 玻璃隔离预览舱
   ========================================================================== */

function PreviewBooths({ district, dark, tone }: { district: DistrictModel; dark: boolean; tone: string }) {
  const running = district.booths.filter(booth => booth.previewStatus === 'running').length;
  const lines = [`开发轨道 ${district.booths.length}`, `预览运行中 ${running}`, `动态端口回环`];
  return (
    <group>
      <Podium half={[5.4, 4.4]} color={tone} dark={dark} />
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
            <Html position={[0, 1.5, 1.34]} center distanceFactor={18} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
              <div className="factory-booth" data-live={live} data-dark={dark}>
                <strong title={booth.title}>{booth.title}</strong>
                <span>{booth.port === null ? '端口不可得' : `127.0.0.1:${booth.port}`}</span>
                <span>{booth.previewStatus === 'running' ? '预览运行中' : booth.previewStatus === 'stopped' ? '预览已停止' : '无预览'}</span>
              </div>
            </Html>
          </group>
        );
      })}
      {district.booths.length === 0 ? (
        <mesh position={[0, 0.7, 0]}>
          <boxGeometry args={[4, 1.2, 2.4]} />
          <meshStandardMaterial color={PALETTE.scrap} roughness={0.9} />
        </mesh>
      ) : null}
      <Plate title={DISTRICT_TITLE.preview} lines={lines} tone={tone} dark={dark} position={[0, 3.9, 0]} />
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

function GateDock({ district, dark, tone }: { district: DistrictModel; dark: boolean; tone: string }) {
  const batch = district.batches[0] ?? null;
  const gates: GateLamp[] = batch?.gates ?? [];
  const channels = district.channels;
  const lines = [
    batch ? `候选 ${shortHash(batch.candidateSha, 10)}` : '集成批次不可得',
    gates.length > 0 ? gates.map(gate => `${gate.label}:${gate.state}`).join(' · ') : '门禁未记录',
    '上线按钮不存在（只读）',
  ];
  return (
    <group>
      <Podium half={[7.6, 4.2]} color={tone} dark={dark} />
      {/* 六道激光安检门 */}
      <group position={[0, 0.06, -0.8]}>
        {(gates.length > 0
          ? gates
          : [
              { gate: 'build', label: '构建', state: 'missing' as const },
              { gate: 'check', label: '类型', state: 'missing' as const },
              { gate: 'migration-check', label: '迁移', state: 'missing' as const },
              { gate: 'docs-check', label: '文档', state: 'missing' as const },
              { gate: 'harness-check', label: 'Harness', state: 'missing' as const },
              { gate: 'full-regression', label: '回归', state: 'missing' as const },
            ]
        ).map((gate, index) => {
          const visual = GATE_VISUAL[gate.state];
          const off = dark || gate.state === 'missing';
          const color = off ? OFF : visual.color;
          return (
            <group key={gate.gate} position={[index * 1.9 - 4.75, 0, 0]}>
              {/* 门框 */}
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
              {/* 激光束：passed 绿 / failed 红 / skipped 红+横杠 / missing 空框 */}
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
              <Html position={[0, 3.3, 0]} center distanceFactor={22} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
                <div className="factory-gate" data-state={gate.state} data-dark={dark}>
                  <strong>{gate.label}</strong>
                  <span>{GATE_STATE_LABEL[gate.state]}</span>
                </div>
              </Html>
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
              <Html position={[0, 0, 0.9]} center distanceFactor={18} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
                <div className="factory-dock-plate" data-dark={dark} data-available={available}>
                  <strong>{channel.title}</strong>
                  <code>{channel.sha ? shortHash(channel.sha, 14) : '不可得'}</code>
                  <span>{channel.availability === 'unavailable' ? '本通道不可得' : available ? '只读 · 不可上线' : '未激活'}</span>
                </div>
              </Html>
            </group>
          );
        })}
      </group>
      <Plate title={DISTRICT_TITLE.gates} lines={lines} tone={tone} dark={dark} position={[0, 4.2, 0]} />
    </group>
  );
}

const GATE_STATE_LABEL: Record<GateLamp['state'], string> = {
  passed: '通过',
  failed: '失败',
  skipped: '跳过',
  missing: '未运行',
};

/** 便捷导出：整组街区（按 `districts.list` 有序推进）。 */
export function InfrastructureDistricts({
  districts,
  onSelect,
}: {
  districts: readonly DistrictModel[];
  onSelect?: (district: DistrictModel) => void;
}) {
  const list = useMemo(() => districts, [districts]);
  return (
    <group>
      {list.map(district => (
        <InfrastructureDistrict key={district.id} district={district} onSelect={onSelect} />
      ))}
    </group>
  );
}
