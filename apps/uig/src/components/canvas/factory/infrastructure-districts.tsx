import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { TorusGeometry, type Sprite } from 'three';
import type { DistrictModel, DistrictState, GateLamp } from '../../../lib/projection.ts';
import { DISTRICT_LAYOUT, type DistrictAnchor } from './factory-layout.ts';
import { PALETTE, TONE_COLOR } from './palette.ts';
import { boxGeo, cylGeo, planeGeo, stdMat } from './shared-assets.ts';
import { getBadgeSpriteTexture } from './textures.ts';

/**
 * 外围五座公共基础设施翼区（消费 `districts` 真实投影）。
 *
 * 每座设施的每个读数都能追到 SDK 字段（设计稿 §2.2 第 7–13 项）：
 *
 * | 翼区 | 立体表达 | 数据 |
 * | --- | --- | --- |
 * | 分诊前台 | 弧形接待台 + 队列翻牌 + 工作流目录牌 | `observability.tasks.byStatus`、`listWorkflows().length` |
 * | PG 调度中控 | 电紫透明圆柱水位柱 | `databasePool.total/idle/waiting/poolMax`（口径「api 进程池」） |
 * | Worker 机房 & 插件工坊 | 槽位点阵 + 机柜 + 四轨竖牌 | `Σ maxConcurrency`、`plugins[]`/`rejected[]`、`tracks[4]` |
 * | 玻璃预览舱 | 透明能量玻璃隔间 + 舱内终端 | `tracks[].preview.status/port` |
 * | 门禁 & 发布港 | 六道安检门 + 双通道集装箱 | `batches[].gate_**`、`release`/`release.uig` |
 *
 * ## 503 诚实熄灯（铁律）
 *
 * 只要街区 `state` 不是 `ready` / `loading`，全部灯条、水位、槽位灯与牌面圆点
 * 一律转灰紫 `PALETTE.unknown` 且**停止发光**（`emissiveIntensity = 0`），
 * 牌面标签写「xxx · 状态未知」。绝不把它画成「空房间」或「0 个」。
 *
 * ## 性能口径（为什么这里一块 DOM 都没有）
 *
 * 旧版每座街区挂一块 drei `<Html>` 卡片——5 块常驻 DOM。正交相机下这些面板以
 * 1:1 像素渲染，既没有版面约束（彼此压盖），又要每帧跟随相机做一次
 * `translate3d` + layout 同步，是全场景最主要的卡顿来源之一。
 *
 * 现在**每座街区只有一块 `<sprite>`**：读数由 `textures.ts` 的
 * `getBadgeSpriteTexture` 一次性画进 Canvas2D 贴图并上传 GPU，牌面是纯 3D 图元，
 * 不产生 DOM 节点、不参与 layout、也不与 HUD 争层叠顺序。
 * 悬停只改光标（与房间 / 桌子 / 小人共用的计数锁），**不触发 `setState`**。
 *
 * 标签受贴图层 10 字上限约束，所以一律写成「短名 · 核心读数」；完整分项读数在
 * 右侧侧栏与抽屉里，不在画布上重复铺小字。
 */

/** 熄灯态统一色：灰紫（唯一不发光的语义色）。 */
const OFF = PALETTE.unknown;

/** 翼区台面顶面的世界高度：所有装置都从这里往上摆，不会陷进台面里。 */
const PODIUM_TOP = 0.09;

/**
 * 牌面的**屏幕尺寸**（CSS 像素高）。
 *
 * 正交相机下屏幕像素 = 世界尺寸 × `camera.zoom`，所以牌的屏幕大小完全取决于
 * 档位：固定世界尺寸在聚焦档（zoom 约 3 倍）会撑成一块盖住半屏的巨幕，在全景档
 * 又只有十几像素看不清。这里锚定屏幕高度 36px（贴图 320×88 → 约 131×36），
 * 世界尺寸按 `36 / zoom` 反算，任何档位都是同一块牌。
 */
const BADGE_PX_H = 36;
const BADGE_ASPECT = 320 / 88;

/**
 * 街区的短名。
 *
 * 贴图层把标签截到 10 个字（超出打「…」），所以「Worker 机房」这类长名在牌面上
 * 收成「机房」——完整名字仍在侧栏快选与抽屉里，不丢信息。
 */
const SHORT_NAME: Record<DistrictModel['id'], string> = {
  dispatch: '分诊',
  pg: 'PG',
  workshop: '机房',
  preview: '预览舱',
  gates: '门禁',
};

/** 牌面吊在各自装置上方的相对高度（装置高度不同，牌不能一刀切）。 */
const BADGE_Y: Record<DistrictModel['id'], number> = {
  dispatch: 4.5,
  pg: 5.4,
  workshop: 4.7,
  preview: 5.0,
  gates: 5.1,
};

function isDark(state: DistrictState): boolean {
  return state !== 'ready' && state !== 'loading';
}

function metricOf(district: DistrictModel, key: string): string | null {
  return district.metrics.find(item => item.key === key)?.value ?? null;
}

/**
 * 悬停光标共享锁（`globalThis` 上的同一个注册表，与 `office-room` /
 * `task-desk` / `voxel-agent` 共用）：保证「从地毯移到翼区」不会把光标永久
 * 停在 pointer，也不会提前复原。
 */
const CURSOR_KEY = Symbol.for('aap.uig.factory.pointerCursor');

function holdPointerCursor(): () => void {
  if (typeof document === 'undefined') return () => {};
  const host = globalThis as unknown as Record<symbol, { holders: number } | undefined>;
  const registry = host[CURSOR_KEY] ?? (host[CURSOR_KEY] = { holders: 0 });
  registry.holders += 1;
  document.body.style.cursor = 'pointer';
  let released = false;
  return () => {
    if (released) return;
    released = true;
    registry.holders = Math.max(0, registry.holders - 1);
    if (registry.holders === 0) document.body.style.cursor = '';
  };
}

/* ==========================================================================
   共享图元：厚地台 + 语义色灯条
   ========================================================================== */

/** 语义色灯条材质：熄灯态 `emissiveIntensity = 0`，只剩灰紫实体色。 */
function accentMat(accent: string, dark: boolean, intensity: number): ReturnType<typeof stdMat> {
  return stdMat(dark ? OFF : accent, 0.56, 0.04, dark ? OFF : accent, dark ? 0 : intensity);
}

/**
 * 翼区地台：深蓝灰厚切面平台（向下延出浮岛剖面）+ 台面 + 一圈柔和语义色边条。
 *
 * 全部厚度都落在 `y <= 0.09` 之下，各装置仍可直接以 `y = 0.08` 为地面摆放。
 *
 * **两层绝不能同高**：底座顶面压到 `y = 0.02`、台面顶面在 `y = 0.09`，否则两张
 * 面共面会产生 z-fighting（实测地台会出现大面积闪黑，看着像没点亮）。
 *
 * **metalness 一律压到 0.1 以下**：场景没有环境贴图（`RoomEnvironment` 已移除），
 * 金属的漫反射为零——`metalness` 0.4 以上的台面与机柜在没有可反射环境时直接掉成
 * 死黑，503 熄灯与「未点亮」就再也分不出来了。层次交给 roughness 与自发光条。
 */
const Podium = memo(function Podium({
  half,
  accent,
  dark,
  selected = false,
}: {
  half: readonly [number, number];
  accent: string;
  dark: boolean;
  selected?: boolean;
}) {
  const w = half[0] * 2;
  const d = half[1] * 2;
  const strip = accentMat(accent, dark, selected ? 2.2 : 1.3);
  return (
    <group>
      {/* 厚地台主体（浮岛剖面感）：顶面 y = 0.02，永不上到台面高度 */}
      <mesh geometry={boxGeo(w + 0.6, 0.56, d + 0.6)} material={stdMat(PALETTE.floorBase, 0.92, 0.06)} position={[0, -0.26, 0]} receiveShadow />
      {/* 台面：比底座亮两档的深蓝灰面板（顶面 y = 0.09）。
          亮度不能与底座打平——两者靠得太近时整块翼区会糊成一团深色，
          装置与边条就都读不出来了。 */}
      <mesh geometry={boxGeo(w, 0.12, d)} material={stdMat(PALETTE.wallCap, 0.86, 0.04)} position={[0, 0.03, 0]} receiveShadow />
      {/* 四边柔和语义色边条（齐台面高） */}
      <mesh geometry={boxGeo(w - 0.2, 0.07, 0.1)} material={strip} position={[0, 0.1, -d / 2 + 0.1]} />
      <mesh geometry={boxGeo(w - 0.2, 0.07, 0.1)} material={strip} position={[0, 0.1, d / 2 - 0.1]} />
      <mesh geometry={boxGeo(0.1, 0.07, d - 0.3)} material={strip} position={[-w / 2 + 0.1, 0.1, 0]} />
      <mesh geometry={boxGeo(0.1, 0.07, d - 0.3)} material={strip} position={[w / 2 - 0.1, 0.1, 0]} />
    </group>
  );
});

/* ==========================================================================
   1. 分诊前台
   ========================================================================== */

const FLIP_ORDER = ['queued', 'running', 'review', 'delivered', 'failed'] as const;
const FLIP_COLOR: Record<(typeof FLIP_ORDER)[number], string> = {
  queued: PALETTE.steel,
  running: PALETTE.cyan,
  review: PALETTE.amber,
  delivered: PALETTE.emerald,
  failed: PALETTE.danger,
};

const COUNTER_MAT = stdMat(PALETTE.wallLight, 0.62, 0.06);
const BOARD_MAT = stdMat(PALETTE.base, 0.68, 0.06);

/** 统一前院五联功能坞的台面半宽与半深（全部 8.2 × 5.8，视觉齐平）。 */
const UNIFORM_PODIUM_HALF: readonly [number, number] = [4.1, 2.9];

const DispatchHub = memo(function DispatchHub({
  district,
  dark,
  accent,
  selected,
}: {
  district: DistrictModel;
  dark: boolean;
  accent: string;
  selected: boolean;
}) {
  return (
    <group>
      <Podium half={UNIFORM_PODIUM_HALF} accent={accent} dark={dark} selected={selected} />
      <group scale={[0.74, 0.88, 0.74]}>
        {/* 弧形接待台：三段斜角方块拼出迎宾面 + 台面灯条 */}
        {[-1.5, 0, 1.5].map((x, index) => (
          <group key={x} position={[x, 0.66 + PODIUM_TOP, 1.1]} rotation={[0, index === 0 ? 0.24 : index === 2 ? -0.24 : 0, 0]}>
            <mesh geometry={boxGeo(1.6, 1.2, 0.7)} material={COUNTER_MAT} castShadow />
            <mesh geometry={boxGeo(1.5, 0.05, 0.62)} material={accentMat(accent, dark, 1.1)} position={[0, 0.62, 0]} />
          </group>
        ))}

        {/* 队列翻牌：五块竖直牌按 byStatus 亮灯（读数进牌面标签，不挂 DOM） */}
        {FLIP_ORDER.map((key, index) => {
          const raw = metricOf(district, key);
          const lit = !dark && raw !== null && raw !== '0';
          return (
            <group key={key} position={[-2.4 + index * 1.2, 2.3, -1.6]}>
              <mesh geometry={boxGeo(0.92, 0.66, 0.1)} material={BOARD_MAT} castShadow />
              <mesh geometry={boxGeo(0.5, 0.32, 0.02)} material={accentMat(FLIP_COLOR[key], dark, lit ? 0.7 : 0.18)} position={[0, 0.05, 0.06]} />
              <mesh geometry={boxGeo(0.8, 0.03, 0.12)} material={accentMat(FLIP_COLOR[key], dark, lit ? 2.2 : 0.4)} position={[0, -0.39, 0]} />
            </group>
          );
        })}

        {/* 立式工作流目录牌：三块窄竖牌，把「可用工作流」画成空间事实 */}
        <group position={[2.9, PODIUM_TOP, -1.5]}>
          {[0, 1, 2].map(index => (
            <group key={index} position={[index * 0.52 - 0.52, 0.9, -index * 0.12]}>
              <mesh geometry={boxGeo(0.42, 1.8, 0.08)} material={BOARD_MAT} castShadow />
              <mesh geometry={boxGeo(0.3, 0.05, 0.1)} material={accentMat(PALETTE.steel, dark, 0.8)} position={[0, 0.84, 0]} />
            </group>
          ))}
        </group>
      </group>
    </group>
  );
});

/* ==========================================================================
   2. PG 调度中控
   ========================================================================== */

/**
 * 水位柱用**单位圆柱按比例缩放**，而不是按水位高度生成几何体：
 * 水位每变一次就 new 一个 `CylinderGeometry` 会让显存随刷新次数增长，
 * 而三个共享实例的缩放只写矩阵。
 */
const PG_SHELL_GEO = cylGeo(1, 1, 1, 28);
const PG_WATER_GEO = cylGeo(1, 1, 1, 24);
const PG_CAP_GEO = cylGeo(1.16, 1.16, 0.12, 24);
/** 刻度环：`shared-assets.ts` 没有环池，模块级建一次复用（三环共享同一份缓冲）。 */
const PG_RING_GEO = new TorusGeometry(1.12, 0.014, 6, 24);

const PgHub = memo(function PgHub({
  district,
  dark,
  accent,
  selected,
}: {
  district: DistrictModel;
  dark: boolean;
  accent: string;
  selected: boolean;
}) {
  const totalCount = Number(metricOf(district, 'total') ?? 0);
  const maxCount = Number(metricOf(district, 'poolMax') ?? 0);
  const ratio = maxCount > 0 ? Math.min(1, Math.max(0, totalCount / maxCount)) : 0;
  const waterH = Math.max(0.04, 3.0 * ratio);
  const violet = dark ? OFF : PALETTE.violet;

  return (
    <group>
      <Podium half={UNIFORM_PODIUM_HALF} accent={accent} dark={dark} selected={selected} />

      {/* 电紫透明圆柱外壳（单位柱按比例缩放，不按水位高度生成几何体） */}
      <mesh
        geometry={PG_SHELL_GEO}
        material={stdMat(violet, 0.3, 0.05, violet, dark ? 0 : 0.35, 0.14)}
        position={[0, 1.66 + PODIUM_TOP, 0]}
        scale={[1.08, 3.2, 1.08]}
      />
      {/* 水位：真实 total / poolMax 比例 */}
      <mesh
        geometry={PG_WATER_GEO}
        material={stdMat(violet, 0.32, 0.04, violet, dark ? 0 : 1.5, dark ? 0.22 : 0.62)}
        position={[0, PODIUM_TOP + waterH / 2, 0]}
        scale={[0.86, waterH, 0.86]}
      />
      {/* 顶盖与底座：把水位柱收成一件完整的装置 */}
      <mesh geometry={PG_CAP_GEO} material={stdMat(PALETTE.wall, 0.72, 0.08)} position={[0, 0.14 + PODIUM_TOP, 0]} />
      <mesh geometry={PG_CAP_GEO} material={stdMat(PALETTE.wallLight, 0.68, 0.08)} position={[0, 3.3 + PODIUM_TOP, 0]} />
      {/* 刻度环（半径略大于外壳，只描一条线） */}
      {[0.85, 1.7, 2.55].map(y => (
        <mesh key={y} geometry={PG_RING_GEO} material={accentMat(violet, dark, 0.85)} position={[0, y + PODIUM_TOP, 0]} rotation={[-Math.PI / 2, 0, 0]} />
      ))}
    </group>
  );
});

/* ==========================================================================
   3. Worker 机房 & 插件工坊
   ========================================================================== */

const SLOT_GEO = boxGeo(0.3, 0.28, 0.3);
const CABINET_GEO = boxGeo(0.72, 1.7, 1.1);
const LANE_GEO = boxGeo(0.78, 2.2, 0.1);

/**
 * 槽位点阵的排布：**任意真实槽位数都收进后区那块台面**。
 *
 * 真实 `Σ maxConcurrency` 可以到几百（历史 Worker 记录同样计入），按固定 8 列
 * 排下去会一路铺出台面、穿过机柜压到办公楼上。这里在「宽 5.6 × 深 2.6」的
 * 后区可用面积里按方块反算列数，行数随数量增加，点阵始终是一块规整矩阵。
 */
const SLOT_AREA_W = 5.6;
const SLOT_AREA_D = 2.6;

function slotGrid(count: number): { cols: number; rows: number; spacing: number; width: number; depth: number } {
  if (count <= 0) return { cols: 0, rows: 0, spacing: 0, width: 0, depth: 0 };
  // 先按可用长宽比估列数，再按实际行数收缩间距（点阵永远是正方形格）。
  const cols = Math.max(1, Math.min(count, Math.round(Math.sqrt(count * (SLOT_AREA_W / SLOT_AREA_D)))));
  const rows = Math.ceil(count / cols);
  const spacing = Math.min(SLOT_AREA_W / cols, SLOT_AREA_D / rows);
  return { cols, rows, spacing, width: (cols - 1) * spacing, depth: (rows - 1) * spacing };
}

const WorkerBay = memo(function WorkerBay({
  district,
  dark,
  accent,
  selected,
}: {
  district: DistrictModel;
  dark: boolean;
  accent: string;
  selected: boolean;
}) {
  // 槽位点阵：**按真实 Σ maxConcurrency 展开**，绝不硬编码 32。
  const slots = district.slots;
  const grid = slotGrid(slots.length);
  const cabinets = district.plugins.slice(0, 6);

  return (
    <group>
      <Podium half={UNIFORM_PODIUM_HALF} accent={accent} dark={dark} selected={selected} />
      <group scale={[0.62, 0.86, 0.58]}>
        {/* 槽位点阵：占用的槽位才亮，其余只留暗底座。 */}
        <group position={[-6.6 + 1.0 + grid.width / 2, PODIUM_TOP, 5.0 - 0.9 - grid.depth / 2]}>
          {slots.map((slot, index) => {
            const column = index % grid.cols;
            const row = Math.floor(index / grid.cols);
            const color = dark ? OFF : TONE_COLOR[slot.tone];
            return (
              <mesh
                key={slot.id}
                geometry={SLOT_GEO}
                material={stdMat(color, 0.62, 0.06, color, dark ? 0 : slot.occupied ? 1.5 : 0.1)}
                position={[column * grid.spacing, 0.14 + PODIUM_TOP, -row * grid.spacing]}
                scale={Math.max(0.3, Math.min(1, grid.spacing * 1.4))}
              />
            );
          })}
          {slots.length === 0 ? (
            <mesh geometry={boxGeo(2.2, 0.12, 0.5)} material={accentMat(PALETTE.steel, dark, 0.2)} position={[0, 0.06, 0]} />
          ) : null}
        </group>

        {/* 插件机柜 */}
        <group position={[3.7, PODIUM_TOP, 1.4]}>
          {cabinets.map((plugin, index) => {
            const sealed = plugin.sealed;
            const color = dark ? OFF : sealed ? PALETTE.danger : PALETTE.steel;
            return (
              <group key={plugin.pluginId} position={[(index % 3) * 0.86 - 0.86, 0.9, -Math.floor(index / 3) * 1.5]}>
                <mesh geometry={CABINET_GEO} material={stdMat(PALETTE.wall, 0.72, 0.08)} castShadow />
                <mesh geometry={boxGeo(0.5, 0.06, 0.02)} material={accentMat(color, dark, sealed ? 2.1 : 0.7)} position={[0, 0.2, 0.56]} />
              </group>
            );
          })}
          {cabinets.length === 0 ? (
            <mesh geometry={boxGeo(2.4, 0.9, 1.2)} material={stdMat(PALETTE.scrap, 0.94, 0.02)} position={[0, 0.5, 0]} />
          ) : null}
        </group>

        {/* 四轨优化器竖牌 */}
        <group position={[-3.2, PODIUM_TOP, -1.9]}>
          {district.lanes.map((lane, index) => {
            const color = dark ? OFF : lane.stopped ? PALETTE.unknown : lane.selected ? PALETTE.emerald : PALETTE.steel;
            return (
              <group key={lane.track} position={[index * 1.0, 1.2, 0]}>
                <mesh geometry={LANE_GEO} material={BOARD_MAT} castShadow />
                <mesh geometry={boxGeo(0.78, 0.05, 0.1)} material={accentMat(color, dark, lane.selected ? 2.3 : 0.55)} position={[0, 1.14, 0]} />
                <mesh geometry={boxGeo(0.62, 0.03, 0.11)} material={accentMat(color, dark, 0.5)} position={[0, 0.62, 0]} />
              </group>
            );
          })}
        </group>
      </group>
    </group>
  );
});

/* ==========================================================================
   4. 玻璃隔离预览舱
   ========================================================================== */

const BOOTH_SLAB_GEO = boxGeo(3.7, 0.12, 2.7);
const BOOTH_GLASS_GEO = boxGeo(3.6, 2.6, 2.6);
const BOOTH_CAP_GEO = boxGeo(3.6, 0.09, 2.6);
const TERMINAL_GEO = boxGeo(0.9, 0.5, 0.16);
const TERMINAL_SCREEN_GEO = planeGeo(0.74, 0.38);

const PreviewBooths = memo(function PreviewBooths({
  district,
  dark,
  accent,
  selected,
}: {
  district: DistrictModel;
  dark: boolean;
  accent: string;
  selected: boolean;
}) {
  const booths = district.booths.slice(0, 4);
  const glass = dark ? OFF : PALETTE.cyan;
  return (
    <group>
      <Podium half={UNIFORM_PODIUM_HALF} accent={accent} dark={dark} selected={selected} />
      <group scale={[0.74, 0.86, 0.68]}>
        {booths.map((booth, index) => {
          const live = !dark && booth.previewStatus === 'running' && booth.port !== null;
          const color = dark ? OFF : live ? PALETTE.emerald : PALETTE.steel;
          return (
            <group key={booth.trackKey} position={[(index % 2) * 4.4 - 2.2, PODIUM_TOP, Math.floor(index / 2) * 3.2 - 1.1]}>
              <mesh geometry={BOOTH_SLAB_GEO} material={stdMat(PALETTE.wall, 0.84, 0.06)} position={[0, 0.06, 0]} />
              {/* 透明能量玻璃隔间 */}
              <mesh
                geometry={BOOTH_GLASS_GEO}
                material={stdMat(glass, 0.22, 0.04, glass, dark ? 0 : live ? 0.35 : 0.1, live ? 0.16 : 0.09)}
                position={[0, 1.42, 0]}
              />
              <mesh geometry={BOOTH_CAP_GEO} material={accentMat(color, dark, live ? 2.2 : 0.5)} position={[0, 2.76, 0]} />
              {/* 舱内预览终端：表达「这里在跑一个预览实例」 */}
              <mesh geometry={TERMINAL_GEO} material={stdMat(PALETTE.monitorFrame, 0.62, 0.08)} position={[0.6, 1.05, 0.5]} />
              <mesh geometry={TERMINAL_SCREEN_GEO} material={accentMat(color, dark, live ? 1.1 : 0.3)} position={[0.6, 1.05, 0.59]} />
            </group>
          );
        })}

        {booths.length === 0 ? (
          <group position={[0, PODIUM_TOP, 0]}>
            <mesh geometry={BOOTH_SLAB_GEO} material={stdMat(PALETTE.wall, 0.84, 0.06)} position={[0, 0.06, 0]} />
            <mesh geometry={BOOTH_GLASS_GEO} material={stdMat(glass, 0.22, 0.04, glass, dark ? 0 : 0.14, 0.12)} position={[0, 1.42, 0]} />
            <mesh geometry={BOOTH_CAP_GEO} material={accentMat(PALETTE.steel, dark, 0.5)} position={[0, 2.76, 0]} />
            <mesh geometry={TERMINAL_GEO} material={stdMat(PALETTE.monitorFrame, 0.62, 0.08)} position={[0, 1.02, 0.4]} />
            <mesh geometry={TERMINAL_SCREEN_GEO} material={accentMat(PALETTE.cyan, dark, 0.35)} position={[0, 1.02, 0.49]} />
          </group>
        ) : null}
      </group>
    </group>
  );
});

/* ==========================================================================
   5. 六门禁安检科 & 双通道发布港
   ========================================================================== */

const GATE_VISUAL: Record<GateLamp['state'], { color: string; beam: boolean; bar: boolean }> = {
  passed: { color: PALETTE.emerald, beam: true, bar: false },
  failed: { color: PALETTE.danger, beam: true, bar: false },
  // 跳过与失败同色，但额外加一道横杠（设计稿 §6.2 的口径）。
  skipped: { color: PALETTE.danger, beam: true, bar: true },
  missing: { color: PALETTE.steel, beam: false, bar: false },
};

/** 没有批次门禁时的占位门：与真实门禁同样的视觉，状态 `missing`。 */
const PLACEHOLDER_GATES: GateLamp[] = [
  { gate: 'build', label: '构建', state: 'missing' },
  { gate: 'check', label: '类型', state: 'missing' },
  { gate: 'migration-check', label: '迁移', state: 'missing' },
  { gate: 'docs-check', label: '文档', state: 'missing' },
  { gate: 'harness-check', label: 'Harness', state: 'missing' },
  { gate: 'full-regression', label: '回归', state: 'missing' },
];

const GATE_POST_GEO = boxGeo(0.12, 3, 0.34);
const GATE_TOP_GEO = boxGeo(1.52, 0.12, 0.34);
const GATE_BEAM_GEO = boxGeo(1.32, 2.9, 0.016);
const GATE_BAR_GEO = boxGeo(1.36, 0.14, 0.03);
const CHANNEL_GEO = boxGeo(3.6, 1.24, 1.7);

const GateDock = memo(function GateDock({
  district,
  dark,
  accent,
  selected,
}: {
  district: DistrictModel;
  dark: boolean;
  accent: string;
  selected: boolean;
}) {
  const gates = district.batches[0]?.gates ?? [];
  const rendered = gates.length > 0 ? gates : PLACEHOLDER_GATES;
  const channels = district.channels;

  return (
    <group>
      <Podium half={UNIFORM_PODIUM_HALF} accent={accent} dark={dark} selected={selected} />
      <group scale={[0.58, 0.84, 0.68]}>
        {/* 六道安检门（3D 实体；读数在牌面与侧栏） */}
        <group position={[0, PODIUM_TOP, -0.7]}>
          {rendered.map((gate, index) => {
            const visual = GATE_VISUAL[gate.state];
            const off = dark || gate.state === 'missing';
            const color = off ? OFF : visual.color;
            return (
              <group key={gate.gate} position={[index * 1.9 - 4.75, 0, 0]}>
                {[-0.72, 0.72].map(x => (
                  <mesh key={x} geometry={GATE_POST_GEO} material={stdMat(PALETTE.wall, 0.66, 0.08)} position={[x, 1.5, 0]} castShadow />
                ))}
                <mesh geometry={GATE_TOP_GEO} material={stdMat(PALETTE.wallLight, 0.7, 0.08)} position={[0, 3.0, 0]} />
                {visual.beam ? (
                  <mesh
                    geometry={GATE_BEAM_GEO}
                    material={stdMat(color, 0.44, 0.05, color, off ? 0 : 1.2, off ? 0 : 0.45)}
                    position={[0, 1.5, 0]}
                  />
                ) : null}
                {visual.bar ? (
                  <mesh geometry={GATE_BAR_GEO} material={accentMat(color, off, 1.5)} position={[0, 1.5, 0.02]} />
                ) : null}
                <mesh geometry={boxGeo(1.44, 0.05, 0.05)} material={accentMat(color, off, 1.0)} position={[0, 3.07, 0.18]} />
              </group>
            );
          })}
        </group>

        {/* 双通道集装箱：主发行 + UIG 独立通道（只读） */}
        <group position={[0, PODIUM_TOP, 2.2]}>
          {channels.map((channel, index) => {
            const available = channel.availability === 'ready' && channel.sha !== null;
            const color = dark ? OFF : available ? (channel.id === 'uig' ? PALETTE.violet : PALETTE.emerald) : PALETTE.steel;
            return (
              <group key={channel.id} position={[index === 0 ? -2.3 : 2.3, 0.64, 0]}>
                <mesh geometry={CHANNEL_GEO} material={stdMat(PALETTE.wallLight, 0.7, 0.08)} castShadow />
                <mesh geometry={boxGeo(3.6, 0.05, 1.7)} material={accentMat(color, dark, available ? 1.9 : 0.35)} position={[0, 0.66, 0]} />
                <mesh geometry={boxGeo(3.3, 0.06, 0.06)} material={accentMat(color, dark, 0.7)} position={[0, 0.1, 0.88]} />
              </group>
            );
          })}
        </group>
      </group>
    </group>
  );
});

/* ==========================================================================
   牌面标签：短名 · 核心读数
   ========================================================================== */

/** 某座街区最值得放在牌面上的那一个读数。 */
function coreLabel(district: DistrictModel): string {
  switch (district.id) {
    case 'dispatch': {
      const queued = metricOf(district, 'queued');
      return queued === null ? '不可得' : `排队 ${queued}`;
    }
    case 'pg': {
      const total = metricOf(district, 'total');
      const poolMax = metricOf(district, 'poolMax');
      return total === null || poolMax === null ? '不可得' : `${total}/${poolMax}`;
    }
    case 'workshop': {
      const capacity = metricOf(district, 'capacity');
      return capacity === null ? '不可得' : `${capacity} 槽`;
    }
    case 'preview': {
      const running = metricOf(district, 'running');
      return running === null ? '不可得' : `${running} 运行`;
    }
    case 'gates': {
      const gates = district.batches[0]?.gates ?? [];
      if (gates.length === 0) return '未记录';
      const passed = gates.filter(gate => gate.state === 'passed').length;
      return `${passed}/${gates.length}`;
    }
  }
}

/** 牌面文案：`分诊 · 排队 2`、`PG 池 4/32`、`机房 · 32 槽`、`门禁 · 6/6`。 */
function badgeText(district: DistrictModel, dark: boolean): string {
  const short = SHORT_NAME[district.id];
  if (dark) return `${short} · 状态未知`;
  if (district.state === 'loading') return `${short} · 读取中`;
  return district.id === 'pg' ? `${short} 池 ${coreLabel(district)}` : `${short} · ${coreLabel(district)}`;
}

/**
 * 轻量牌面：一块 billboard sprite，零 DOM、零 layout、零每帧 DOM 同步。
 *
 * 世界尺寸按 `BADGE_PX_H / camera.zoom` 反算，因此**屏幕尺寸恒定**（见
 * `BADGE_PX_H`）：全景档与聚焦档看到的是同样大的牌，既不会挡住主体，也不会缩到
 * 读不出字。`useFrame` 只在已有帧里执行、本身不请求新帧，所以空闲时这段代码
 * 一次都不会跑（相机插值 / 拖拽期间本来就有帧）。
 */
const DistrictBadge = memo(function DistrictBadge({
  label,
  dotColor,
  dark,
  highlighted,
  position,
}: {
  label: string;
  dotColor: string;
  dark: boolean;
  highlighted: boolean;
  position: [number, number, number];
}) {
  const texture = useMemo(
    () => getBadgeSpriteTexture(label, dotColor, { highlight: highlighted, dark }),
    [label, dotColor, highlighted, dark],
  );
  const zoom = useThree(state => state.camera.zoom);
  const scaleRef = useRef<Sprite>(null);

  useFrame(() => {
    const sprite = scaleRef.current;
    if (!sprite) return;
    const h = BADGE_PX_H / Math.max(0.2, zoom);
    if (Math.abs(sprite.scale.y - h) < 1e-4) return;
    sprite.scale.set(h * BADGE_ASPECT, h, 1);
  });

  const height = BADGE_PX_H / Math.max(0.2, zoom);
  return (
    <sprite ref={scaleRef} position={position} scale={[height * BADGE_ASPECT, height, 1]}>
      <spriteMaterial map={texture} transparent depthWrite={false} toneMapped={false} />
    </sprite>
  );
});

/* ==========================================================================
   一座翼区
   ========================================================================== */

export interface DistrictProps {
  district: DistrictModel;
  /** 该街区在当前平层布局里的锚点（缺省回退到静态 `DISTRICT_LAYOUT`）。 */
  anchor?: DistrictAnchor;
  /** 是否显示悬浮读数吊牌（办公区近景视角下收起，避免抢镜或被 HUD 裁切）。 */
  showBadge?: boolean;
  detailed?: boolean;
  density?: 'panorama' | 'detail';
  selectedId?: string | null;
  onSelect?: (district: DistrictModel) => void;
}

export const InfrastructureDistrict = memo(function InfrastructureDistrict({
  district,
  anchor,
  showBadge = true,
  selectedId = null,
  onSelect,
}: DistrictProps) {
  const slot = anchor ?? DISTRICT_LAYOUT.find(item => item.id === district.id);
  const dark = isDark(district.state);
  const tone = TONE_COLOR[district.tone] ?? PALETTE.steel;
  const accent = dark ? OFF : tone;
  const selected = selectedId === district.id;
  const label = badgeText(district, dark);
  const dot = dark ? OFF : tone;

  const releaseRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      releaseRef.current?.();
      releaseRef.current = null;
    },
    [],
  );

  const handleClick = useCallback(
    (event: ThreeEvent<MouseEvent>) => {
      event.stopPropagation();
      onSelect?.(district);
    },
    [onSelect, district],
  );

  const handleEnter = useCallback((event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation();
    if (releaseRef.current) return;
    // 只切光标，不 setState：悬停不触发任何 React 重渲染，也不重建场景。
    releaseRef.current = holdPointerCursor();
  }, []);

  const handleLeave = useCallback(() => {
    releaseRef.current?.();
    releaseRef.current = null;
  }, []);

  if (!slot) return null;

  return (
    <group
      position={slot.center}
      rotation={[0, slot.rotationY, 0]}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onClick={handleClick}
      userData={{ personaKind: 'district', personaId: district.id }}
    >
      {district.id === 'dispatch' ? <DispatchHub district={district} dark={dark} accent={accent} selected={selected} /> : null}
      {district.id === 'pg' ? <PgHub district={district} dark={dark} accent={accent} selected={selected} /> : null}
      {district.id === 'workshop' ? <WorkerBay district={district} dark={dark} accent={accent} selected={selected} /> : null}
      {district.id === 'preview' ? <PreviewBooths district={district} dark={dark} accent={accent} selected={selected} /> : null}
      {district.id === 'gates' ? <GateDock district={district} dark={dark} accent={accent} selected={selected} /> : null}

      {showBadge ? (
        <DistrictBadge label={label} dotColor={dot} dark={dark} highlighted={selected} position={[0, BADGE_Y[district.id] - 0.5, 0]} />
      ) : null}
    </group>
  );
});

/* ==========================================================================
   整组翼区
   ========================================================================== */

export const InfrastructureDistricts = memo(function InfrastructureDistricts({
  districts,
  anchors = DISTRICT_LAYOUT,
  showBadges = true,
  selectedId = null,
  onSelect,
}: {
  districts: readonly DistrictModel[];
  /** 紧贴当前办公平层的五个锚点；缺省回退到静态 `DISTRICT_LAYOUT`。 */
  anchors?: readonly DistrictAnchor[];
  /** 是否显示外围基础设施悬浮吊牌。 */
  showBadges?: boolean;
  detailed?: boolean;
  density?: 'panorama' | 'detail';
  selectedId?: string | null;
  onSelect?: (district: DistrictModel) => void;
}) {
  const byId = useMemo(() => new Map(anchors.map(anchor => [anchor.id, anchor])), [anchors]);
  const handleSelect = useCallback((district: DistrictModel) => onSelect?.(district), [onSelect]);
  return (
    <group>
      {districts.map(district => (
        <InfrastructureDistrict
          key={district.id}
          district={district}
          anchor={byId.get(district.id)}
          showBadge={showBadges}
          selectedId={selectedId}
          onSelect={handleSelect}
        />
      ))}
    </group>
  );
});
