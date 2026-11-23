import { memo, useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { MeshStandardMaterial, type Group } from 'three';
import type { AgentModel, DeskModel } from '../../../lib/projection.ts';
import { PALETTE, TONE_COLOR } from './palette.ts';
import { boxGeo, cylGeo, sphereGeo, stdMat } from './shared-assets.ts';

/**
 * 工位桌（一个子任务的当前版本）——参考图同款浅米白双屏现代办公桌。
 *
 * 桌面上的每个元素都对应一个真实字段：
 *
 * | 元素 | 数据来源 |
 * | --- | --- |
 * | 桌面边缘进度条长度 | `desk.doneSteps / desk.totalSteps`（`superseded` 不进分母） |
 * | 桌角状态灯 | `desk.currentStepStatus`（仅 running 时平滑闪烁） |
 * | 双屏屏幕微光色 | `desk.currentStepStatus`（翡翠 / 青蓝 / 琥珀 / 警示红 / 灰紫） |
 * | 桌角翡翠小魔方 | `desk.artifactBlocks > 0 \|\| desk.delivery !== null` |
 * | 桌角小纸摞 | `desk.supersededSteps > 0` |
 *
 * 性能纪律：
 * - 全部几何 / 材质来自 `shared-assets.ts` 缓存池，零逐实例材质；
 * - **没有 `<Html>` 气泡**，悬停只切换一个贴地光条的 `visible` 与光标；
 * - 只有 `!still && currentStepStatus === 'running'` 时才挂载一个极轻的 `useFrame`
 *   让状态灯呼吸，其余情况完全静止（零矩阵 / 零材质写入）。
 */

/** 桌面尺寸（世界单位）。 */
const DESK_WIDTH = 1.05;
const DESK_DEPTH = 0.72;
/** 桌面顶面高度。 */
const DESK_TOP = 0.34;
const TOP_THIN = 0.05;

/* 结构材质：全部走 `stdMat` 缓存，模块级共享。
   桌面 roughness 必须拉到 0.78：场景的环境贴图 + 三向直射光下，0.56 的浅米白台面
   会整片镜面过曝，实测近景一片纯白、双屏与键盘全被冲掉。 */
const TOP_MAT = stdMat(PALETTE.deskTop, 0.78, 0.02);
const LEG_MAT = stdMat(PALETTE.deskLeg, 0.5, 0.55);
const CHAIR_BACK_MAT = stdMat(PALETTE.chair, 0.74, 0.12);
const CHAIR_SEAT_MAT = stdMat('#3A4457', 0.72, 0.1);
const FRAME_MAT = stdMat(PALETTE.monitorFrame, 0.42, 0.62);
const STEEL_MAT = stdMat(PALETTE.steel, 0.38, 0.72);
const KEY_MAT = stdMat('#E8EDF4', 0.72, 0.04);
const MOUSE_MAT = stdMat('#C9D2DE', 0.66, 0.08);
const PAPER_MAT = stdMat('#E9EDF3', 0.92, 0.02);
const TRACK_MAT = stdMat('#2A3344', 0.6, 0.4);
const PODIUM_MAT = stdMat(PALETTE.wallLight, 0.42, 0.6);
const GOLD_MAT = stdMat(PALETTE.amber, 0.32, 0.7, PALETTE.amber, 0.5);
const EMERALD_MAT = stdMat(PALETTE.emerald, 0.28, 0.14, PALETTE.emerald, 0.85);
/** 显示器暗屏体：接近纯黑，让黑色边框与屏幕有层次（不发光，不进 Bloom）。 */
const SCREEN_DARK_MAT = stdMat('#0B1420', 0.42, 0.2);
/** 悬停光条：静态共享材质（只切 `visible`，不写材质状态）。 */
const HOVER_MAT = stdMat(PALETTE.cyan, 0.4, 0.05, PALETTE.cyan, 0.9, 0.6);
/** 选中描边：更亮一档，静态。 */
const SELECT_MAT = stdMat(PALETTE.cyan, 0.35, 0.1, PALETTE.cyan, 1.2);

export interface TaskDeskProps {
  agent: AgentModel;
  desk: DeskModel;
  position: [number, number, number];
  scale?: number;
  /** `low` 档：不跑逐帧动画。 */
  still?: boolean;
  selected?: boolean;
  /** Leader 的中枢高台：底座更高、带一圈金边。 */
  podium?: boolean;
  /**
   * 向后兼容字段：桌面已不再渲染 `<Html>` 气泡，该开关不再产生 DOM。
   * 悬停只切换贴地光条的可见性。
   */
  showBubble?: boolean;
  onSelect?: (agent: AgentModel) => void;
}

/**
 * 悬停光标共享锁（`globalThis` 上的同一个注册表，供办公室 / 桌子 / 小人共用）。
 * 房间、桌子、小人会互相覆盖 `document.body.style.cursor`；用计数锁保证
 * 「从桌子移到小人」不会把光标永久停在 pointer 或提前复原。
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

/** 屏幕微光材质缓存（按「颜色 + 亮度」共享，不进 Bloom）。 */
const screenMats = new Map<string, MeshStandardMaterial>();

/** 屏幕微光材质：`toneMapped: true` 让它停留在「比周围稍亮」，不触发 Bloom。
 *  基色固定为深屏色、只让自发光承载状态色：直接把状态色同时用作 `color` 会让
 *  警示红在近景变成一整块粉红灯箱。 */
function screenMatFor(color: string, glow: number): MeshStandardMaterial {
  const key = `screen|${color}|${glow.toFixed(2)}`;
  let mat = screenMats.get(key);
  if (!mat) {
    mat = new MeshStandardMaterial({
      color: '#101A26',
      emissive: color,
      emissiveIntensity: glow,
      roughness: 0.34,
      metalness: 0.2,
      toneMapped: true,
    });
    screenMats.set(key, mat);
  }
  return mat;
}

/** 进度条材质：浅色轨道上的真实比例前景条，颜色即语义色（不进 Bloom）。 */
const barMats = new Map<string, MeshStandardMaterial>();

function barMatFor(color: string): MeshStandardMaterial {
  let mat = barMats.get(color);
  if (!mat) {
    mat = new MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 0.45,
      roughness: 0.45,
      metalness: 0.05,
    });
    barMats.set(color, mat);
  }
  return mat;
}

/** 只负责让状态灯呼吸：仅在 running 且非静止档挂载。 */
const LampPulse = memo(function LampPulse({ material }: { material: MeshStandardMaterial }) {
  const phaseRef = useRef(0);
  useFrame((_, delta) => {
    // 本地累计相位（上限 100ms），免疫 frameloop 切换导致的全局 clock 归零跳变。
    phaseRef.current += Math.min(delta, 0.1);
    material.emissiveIntensity = 0.85 + Math.abs(Math.sin(phaseRef.current * 2.6)) * 0.75;
  });
  // 卸载时复位：该材质可能被其它同色状态灯复用，停在半亮会让「已停下」的灯看起来还在闪。
  useEffect(() => () => {
    material.emissiveIntensity = 0.85;
  }, [material]);
  return null;
});

/**
 * 呼吸灯专用材质：每种状态色一份**独立实例**（不放进 `stdMat` 缓存池）。
 *
 * 不能把缓存池里的材质交给逐帧写入——那份材质会同时被静态屏幕 / 进度条引用，
 * 一改就是全场变色。这里按颜色各建一份，运行期不再分配。
 */
const pulseMats = new Map<string, MeshStandardMaterial>();

function pulseMatFor(color: string): MeshStandardMaterial {
  let mat = pulseMats.get(color);
  if (!mat) {
    mat = new MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: 0.85,
      roughness: 0.35,
      metalness: 0.1,
      toneMapped: true,
    });
    pulseMats.set(color, mat);
  }
  return mat;
}

/** 屏幕微光 / 状态灯配色：翡翠 · 青蓝 · 琥珀 · 警示红 · 灰紫。 */
function toneColorOf(status: DeskModel['currentStepStatus']): string {
  switch (status) {
    case 'done':
      return PALETTE.emerald;
    case 'running':
      return PALETTE.cyan;
    case 'failed':
      return PALETTE.danger;
    case 'superseded':
      return PALETTE.unknown;
    default:
      return PALETTE.amber;
  }
}

function screenGlowOf(status: DeskModel['currentStepStatus']): number {
  switch (status) {
    case 'running':
      return 0.9;
    case 'done':
      return 0.55;
    case 'failed':
      return 0.7;
    case 'superseded':
      return 0.12;
    default:
      return 0.28;
  }
}

export const TaskDesk = memo(function TaskDesk({
  agent,
  desk,
  position,
  scale = 1,
  still = false,
  selected = false,
  podium = false,
  onSelect,
}: TaskDeskProps) {
  const hoverRef = useRef<Group>(null);
  const releaseRef = useRef<(() => void) | null>(null);

  // 卸载时兜底释放光标，避免「桌子被移除后光标卡在 pointer」。
  useEffect(
    () => () => {
      releaseRef.current?.();
      releaseRef.current = null;
    },
    [],
  );

  const stepTone = desk.currentStepStatus ?? 'queued';
  const screenColor = toneColorOf(desk.currentStepStatus);
  const screenGlow = screenGlowOf(desk.currentStepStatus);
  const lampColor = screenColor;
  /** 状态灯材质：按颜色各一份专用实例（逐帧写入只影响状态灯本身）。 */
  const lampMat = useMemo(() => pulseMatFor(lampColor), [lampColor]);

  const bar = useMemo(() => {
    const progress = desk.totalSteps > 0 ? Math.min(1, desk.doneSteps / desk.totalSteps) : 0;
    return {
      width: Math.max(0.02, (DESK_WIDTH - 0.14) * progress),
      color: TONE_COLOR[agent.bubble?.tone ?? 'neutral'],
    };
  }, [desk.doneSteps, desk.totalSteps, agent.bubble?.tone]);

  const screenMat = useMemo(() => screenMatFor(screenColor, screenGlow), [screenColor, screenGlow]);
  const barMat = useMemo(() => barMatFor(bar.color), [bar.color]);

  const hasArtifact = desk.artifactBlocks > 0 || desk.delivery !== null;
  const baseY = position[1] + (podium ? 0.09 : 0);
  const barWidth = bar.width;

  const enter = () => {
    if (hoverRef.current) hoverRef.current.visible = true;
    releaseRef.current?.();
    releaseRef.current = holdPointerCursor();
  };

  const leave = () => {
    if (hoverRef.current) hoverRef.current.visible = false;
    releaseRef.current?.();
    releaseRef.current = null;
  };

  return (
    <group
      position={[position[0], baseY, position[2]]}
      scale={scale}
      onClick={event => {
        event.stopPropagation();
        onSelect?.(agent);
      }}
      onPointerEnter={event => {
        event.stopPropagation();
        enter();
      }}
      onPointerLeave={leave}
      userData={{ personaKind: 'desk', personaId: desk.id, personaTask: agent.taskId }}
    >
      {/* ---- Leader 中枢高台：低台 + 一圈金边 ---- */}
      {podium ? (
        <>
          <mesh geometry={boxGeo(DESK_WIDTH + 0.22, 0.09, DESK_DEPTH + 0.22)} material={PODIUM_MAT} position={[0, 0.045, 0]} receiveShadow />
          <mesh geometry={boxGeo(DESK_WIDTH + 0.24, 0.016, DESK_DEPTH + 0.24)} material={GOLD_MAT} position={[0, 0.092, 0]} />
        </>
      ) : null}

      {/* ---- 桌面：浅米白台面 ---- */}
      <mesh
        geometry={boxGeo(DESK_WIDTH, TOP_THIN, DESK_DEPTH)}
        material={TOP_MAT}
        position={[0, DESK_TOP - TOP_THIN / 2, 0]}
        castShadow
        receiveShadow
      />
      {/* ---- 深炭灰侧板桌腿 ---- */}
      {[-(DESK_WIDTH / 2 - 0.07), DESK_WIDTH / 2 - 0.07].map(x => (
        <mesh
          key={x}
          geometry={boxGeo(0.05, DESK_TOP - TOP_THIN, DESK_DEPTH - 0.14)}
          material={LEG_MAT}
          position={[x, (DESK_TOP - TOP_THIN) / 2, 0]}
          castShadow
        />
      ))}
      {/* 后侧挡板，让桌体从背面看也是一个整体 */}
      <mesh geometry={boxGeo(DESK_WIDTH - 0.18, 0.1, 0.03)} material={LEG_MAT} position={[0, DESK_TOP - 0.1, -DESK_DEPTH / 2 + 0.07]} />

      {/* ---- 桌面边缘进度条（深色轨道 + 真实比例前景条） ----
          轨道占满桌沿，前景条只按真实比例点亮；粗细压到 0.012，近景才不会变成
          一根贯穿整张桌子的霓虹棒。 */}
      <mesh geometry={boxGeo(DESK_WIDTH - 0.14, 0.01, 0.02)} material={TRACK_MAT} position={[0, DESK_TOP + 0.001, DESK_DEPTH / 2 - 0.018]} />
      <mesh
        geometry={boxGeo(barWidth, 0.012, 0.022)}
        material={barMat}
        position={[-(DESK_WIDTH - 0.14) / 2 + barWidth / 2, DESK_TOP + 0.004, DESK_DEPTH / 2 - 0.018]}
      />

      {/* ---- 桌角状态灯 ---- */}
      <mesh
        geometry={sphereGeo(0.024, 8)}
        material={lampMat}
        position={[DESK_WIDTH / 2 - 0.075, DESK_TOP + 0.026, DESK_DEPTH / 2 - 0.075]}
      />
      {!still && stepTone === 'running' ? <LampPulse material={lampMat} /> : null}

      {/* ---- 双联黑色显示器：支架 + 两台微倾屏 ----
          屏体本身是深色（参考图的黑色边框 + 暗屏），状态色只落在屏幕底部一条
          细指示带上。旧版把整块 0.3×0.2 的屏幕面都染成状态色，近景是一只粉色
          灯箱，既刺眼也读不出「这是显示器」。 */}
      <mesh geometry={cylGeo(0.018, 0.024, 0.12, 8)} material={FRAME_MAT} position={[0, DESK_TOP + 0.06, -0.15]} />
      <mesh geometry={boxGeo(0.3, 0.018, 0.15)} material={FRAME_MAT} position={[0, DESK_TOP + 0.011, -0.15]} />
      {[-0.172, 0.172].map((x, index) => (
        <group key={x} position={[x, DESK_TOP + 0.168, -0.15]} rotation={[0, index === 0 ? 0.16 : -0.16, 0]}>
          <mesh geometry={boxGeo(0.34, 0.24, 0.024)} material={FRAME_MAT} castShadow />
          {/* 暗屏体 */}
          <mesh geometry={boxGeo(0.3, 0.2, 0.006)} material={SCREEN_DARK_MAT} position={[0, 0, 0.016]} />
          {/* 屏幕底部的状态指示带：只有这一小条带颜色 */}
          <mesh geometry={boxGeo(0.24, 0.022, 0.004)} material={screenMat} position={[0, -0.072, 0.02]} />
        </group>
      ))}

      {/* ---- 键盘与鼠标 ---- */}
      <mesh geometry={boxGeo(0.26, 0.014, 0.095)} material={KEY_MAT} position={[0, DESK_TOP + 0.008, 0.14]} castShadow />
      <mesh geometry={boxGeo(0.055, 0.018, 0.085)} material={MOUSE_MAT} position={[0.24, DESK_TOP + 0.01, 0.14]} />

      {/* ---- 桌角翡翠小魔方：只有真有产物时才摆（不强制旋转） ---- */}
      {hasArtifact ? (
        <mesh
          geometry={boxGeo(0.09, 0.09, 0.09)}
          material={EMERALD_MAT}
          position={[-DESK_WIDTH / 2 + 0.15, DESK_TOP + 0.06, -0.08]}
          rotation={[0.18, 0.62, 0.1]}
          castShadow
        />
      ) : null}

      {/* ---- 桌角小纸摞：superseded 步骤数 > 0 ---- */}
      {desk.supersededSteps > 0 ? (
        <group position={[DESK_WIDTH / 2 - 0.17, DESK_TOP + 0.012, -0.06]}>
          <mesh geometry={boxGeo(0.13, 0.012, 0.17)} material={PAPER_MAT} rotation={[0, 0.14, 0]} />
          <mesh geometry={boxGeo(0.125, 0.012, 0.165)} material={PAPER_MAT} position={[0.006, 0.013, 0.004]} rotation={[0, -0.1, 0]} />
          <mesh geometry={boxGeo(0.12, 0.012, 0.16)} material={PAPER_MAT} position={[-0.004, 0.026, -0.004]} rotation={[0, 0.24, 0]} />
        </group>
      ) : null}

      {/* ---- 桌前深灰人体工学办公转椅（椅座 + 椅背 + 五星底座）
            摆在桌子背侧（-z）：相机从 +z 俯视，椅子在桌后既不会挡住桌面进度条与
            双屏，椅背又会从桌面后沿露出来。比例按小人（0.69u）校准。 ---- */}
      <group position={[0.02, 0, -0.6]}>
        <mesh geometry={boxGeo(0.34, 0.06, 0.32)} material={CHAIR_SEAT_MAT} position={[0, 0.2, 0]} castShadow />
        <mesh geometry={boxGeo(0.33, 0.32, 0.06)} material={CHAIR_BACK_MAT} position={[0, 0.37, -0.15]} castShadow />
        <mesh geometry={cylGeo(0.026, 0.026, 0.16, 8)} material={STEEL_MAT} position={[0, 0.11, 0]} />
        <mesh geometry={cylGeo(0.19, 0.225, 0.04, 10)} material={CHAIR_BACK_MAT} position={[0, 0.022, 0]} castShadow />
      </group>

      {/* ---- 悬停光条：ref 直接改 visible，零 setState（只有桌面前后两条） ----
          光条厚 0.012，中心置于 y=0.021（占据 0.015–0.027），整体高于地毯面（0.012）
          并与地毯内镶边框（0.013–0.019）分离，避免等距俯视下半截沉入地毯或争抢排序。 ---- */}
      <group ref={hoverRef} visible={false} position={[0, 0.021, 0]}>
        <mesh geometry={boxGeo(DESK_WIDTH, 0.012, 0.026)} material={HOVER_MAT} position={[0, 0, DESK_DEPTH / 2 + 0.02]} />
        <mesh geometry={boxGeo(DESK_WIDTH, 0.012, 0.026)} material={HOVER_MAT} position={[0, 0, -DESK_DEPTH / 2 - 0.02]} />
      </group>

      {/* ---- 选中态：贴地一圈青蓝描边（静态，不进 useFrame，整体高于地毯面 y=0.012） ---- */}
      {selected ? (
        <group position={[0, 0.02, 0]}>
          <mesh geometry={boxGeo(DESK_WIDTH + 0.06, 0.012, 0.024)} material={SELECT_MAT} position={[0, 0, DESK_DEPTH / 2 + 0.05]} />
          <mesh geometry={boxGeo(DESK_WIDTH + 0.06, 0.012, 0.024)} material={SELECT_MAT} position={[0, 0, -DESK_DEPTH / 2 - 0.05]} />
          <mesh geometry={boxGeo(0.024, 0.012, DESK_DEPTH + 0.1)} material={SELECT_MAT} position={[-DESK_WIDTH / 2 - 0.03, 0, 0]} />
          <mesh geometry={boxGeo(0.024, 0.012, DESK_DEPTH + 0.1)} material={SELECT_MAT} position={[DESK_WIDTH / 2 + 0.03, 0, 0]} />
        </group>
      ) : null}
    </group>
  );
});
