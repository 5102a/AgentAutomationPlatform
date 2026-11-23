import { memo, useEffect, useMemo, useRef } from 'react';
import { useFrame, type ThreeEvent } from '@react-three/fiber';
import { CircleGeometry, RingGeometry, SpriteMaterial, type Group, type Mesh, type Texture } from 'three';
import type { AgentModel, FigureMood } from '../../../lib/projection.ts';
import { MOOD_COLOR, MOOD_GLOWS, MOOD_LABEL, PALETTE } from './palette.ts';
import { boxGeo, basicMat, stdMat } from './shared-assets.ts';
import { getBadgeSpriteTexture } from './textures.ts';

/**
 * 方块体素员工（参考图同款可爱小人 + GPU Sprite 状态胶囊）。
 *
 * 造型：温润肤色方形头 + 立体彩色发型刘海 + 两颗深色像素豆豆眼 + 彩色体素上衣
 * + 左右手臂与双腿；`isLeader` 戴三层金色皇冠。
 *
 * 性能铁律：
 * - **零 `pointLight`**（旧版每个小人都挂一盏点光，几十个小人直接把前向光照循环
 *   压垮）；发光感全部由自发光材质 + 状态胶囊贴图承担；
 * - 头顶状态胶囊是 `THREE.Sprite` + Canvas 贴图，**零 DOM 开销**；
 * - 只有 `mood === 'type' | 'celebrate'` 且非静止档才在 `useFrame` 里写矩阵，
 *   `idle / review / blocked / stuck / queue / carry` 一帧都不更新；
 * - 悬停不触发 `setState`：`ref` 控制贴地光环的 `visible` + 共享光标锁。
 */

/** 小人全高（世界单位，含发梢，不含皇冠与浮标）。 */
export const FIGURE_HEIGHT = 0.69;

/* ---- 比例（头身比约 1 : 2，方块体素风） ---- */
const HEAD = 0.25;
const HEAD_H = HEAD * 0.92;
const HEAD_Y = 0.535;
const TORSO_H = 0.24;
const TORSO_Y = 0.28;
const ARM_Y = 0.385;
const ARM_LEN = 0.18;
const LEG_H = 0.16;
const LEG_Y = LEG_H / 2;
const HAIR_CAP_Y = HEAD_Y + HEAD * 0.46;

/* 肤色 / 结构材质：全部走 `stdMat` / `basicMat` 缓存，模块级单例。 */
const SKIN_MAT = stdMat(PALETTE.skin, 0.68, 0.02);
const EYE_MAT = stdMat('#1B2433', 0.55, 0.02);
const EYE_SPARK_MAT = basicMat('#F2F7FF');
const SHOE_MAT = stdMat('#2A3242', 0.72, 0.06);
const COLLAR_MAT = basicMat('#F2F7FF', 0.85);
const BLUSH_MAT = basicMat('#F2917F', 0.42);
const CROWN_MAT = stdMat(PALETTE.amber, 0.3, 0.72, PALETTE.amber, 0.45);
const CROWN_RING_MAT = basicMat(PALETTE.pillowGold, 0.55);
const EMERALD_MAT = stdMat(PALETTE.emerald, 0.26, 0.12, PALETTE.emerald, 0.9);
const HOVER_RING_MAT = basicMat(PALETTE.cyan, 0.55);
const SELECT_RING_MAT = basicMat(PALETTE.cyan, 0.9);

/* 环形几何：同一尺寸被所有小人共享，模块级各建一次。 */
const AURA_GEO = new CircleGeometry(0.21, 18);
const HOVER_RING_GEO = new RingGeometry(0.15, 0.2, 24);
const SELECT_RING_GEO = new RingGeometry(0.16, 0.215, 24);

/** Sprite 材质按语义键缓存（有界 LRU），当贴图池淘汰重建时原地同步 `mat.map`，避免悬挂材质泄漏。 */
const badgeMats = new Map<string, SpriteMaterial>();

function badgeMatFor(key: string, map: Texture): SpriteMaterial {
  const hit = badgeMats.get(key);
  if (hit) {
    if (hit.map !== map) {
      hit.map = map;
      hit.needsUpdate = true;
    }
    badgeMats.delete(key);
    badgeMats.set(key, hit);
    return hit;
  }
  if (badgeMats.size > 320) {
    const oldest = badgeMats.keys().next().value;
    if (oldest) {
      badgeMats.get(oldest)?.dispose();
      badgeMats.delete(oldest);
    }
  }
  const mat = new SpriteMaterial({ map, transparent: true, depthTest: true, depthWrite: false, toneMapped: false });
  badgeMats.set(key, mat);
  return mat;
}

/**
 * 悬停光标共享锁。
 *
 * 房间、桌子、小人会互相覆盖 `document.body.style.cursor`。用挂在 `globalThis` 上的
 * 共享计数器（同一个 `Symbol.for` 键）保证：只要有任意对象仍被悬停，光标就是 pointer；
 * 全部离开才复原。三个组件各自持有一份等价实现，共用同一个全局注册表。
 */
interface CursorRegistry {
  holders: number;
}

const CURSOR_KEY = Symbol.for('aap.uig.factory.pointerCursor');

function holdPointerCursor(): () => void {
  if (typeof document === 'undefined') return () => {};
  const host = globalThis as unknown as Record<symbol, CursorRegistry | undefined>;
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

export interface VoxelAgentProps {
  agent: AgentModel;
  /** 世界坐标（地面 y = 0；组件内部把脚放到 0）。 */
  position: [number, number, number];
  /** 同比缩放（小组的小人小一号）。 */
  scale?: number;
  /** `low` 档：静态、无逐帧动画。 */
  still?: boolean;
  /** 是否被选中（描边提亮 + 胶囊高亮）。 */
  selected?: boolean;
  /** 发色（来自所在办公室的地毯主题；多人时按索引错开）。 */
  hairColor?: string;
  /** 上衣颜色。 */
  shirtColor?: string;
  onSelect?: (agent: AgentModel) => void;
  onHover?: (agent: AgentModel | null) => void;
}

export const VoxelAgent = memo(function VoxelAgent({
  agent,
  position,
  scale = 1,
  still = false,
  selected = false,
  hairColor = PALETTE.scrap,
  shirtColor = PALETTE.steel,
  onSelect,
  onHover,
}: VoxelAgentProps) {
  const root = useRef<Group>(null);
  const head = useRef<Group>(null);
  const armLeft = useRef<Group>(null);
  const armRight = useRef<Group>(null);
  const hoverRing = useRef<Mesh>(null);
  const releaseRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      releaseRef.current?.();
      releaseRef.current = null;
    },
    [],
  );

  const mood: FigureMood = agent.mood;
  const isLeader = agent.isLeader;
  const dim = mood === 'stuck' || mood === 'blocked';
  const moodColor = MOOD_COLOR[mood];
  const animated = !still && (mood === 'type' || mood === 'celebrate');

  /** 发色 / 上衣：按传入主题取色；灰紫状态下整体褪色（不发光语义）。 */
  const hairMat = useMemo(() => stdMat(dim ? PALETTE.scrap : hairColor, 0.72, 0.03), [hairColor, dim]);
  const shirtMat = useMemo(() => stdMat(dim ? PALETTE.scrap : shirtColor, 0.76, 0.02), [shirtColor, dim]);
  const badgeDotMat = useMemo(() => basicMat(moodColor, MOOD_GLOWS[mood] ? 0.95 : 0.65), [moodColor, mood]);
  const auraMat = useMemo(() => basicMat(moodColor, MOOD_GLOWS[mood] ? 0.17 : 0.09), [moodColor, mood]);

  /**
   * 头顶状态胶囊：Canvas 贴图（缓存于 `textures.ts`）+ Sprite 材质。
   * 材质按「贴图 + 高亮」缓存共享：同一间房里同一状态、同名长度相同的小人共用一份，
   * 不需要每人一份 SpriteMaterial（几十个小人就是几十份多余的材质对象）。
   */
  const badgeMaterial = useMemo(() => {
    const icon = isLeader ? 'crown' : 'none';
    const dark = mood === 'stuck';
    const key = `${agent.name}|${moodColor}|${selected ? 1 : 0}|${icon}|${dark ? 1 : 0}`;
    const tex = getBadgeSpriteTexture(agent.name, moodColor, {
      highlight: selected,
      icon,
      dark,
    });
    return badgeMatFor(key, tex);
  }, [agent.name, moodColor, selected, isLeader, mood]);

  useFrame(state => {
    // 静止档与所有静止动作直接返回：零矩阵写入。
    if (!animated) return;
    const t = state.clock.elapsedTime;
    const body = root.current;
    if (body) {
      body.position.y = position[1] + (mood === 'celebrate' ? Math.abs(Math.sin(t * 4.2)) * 0.035 : 0);
    }
    const headGroup = head.current;
    if (headGroup) {
      headGroup.rotation.x = mood === 'type'
        ? 0.1 + Math.sin(t * 5.1) * 0.04
        : 0.05 + Math.sin(t * 4.2) * 0.03;
    }
    const left = armLeft.current;
    const right = armRight.current;
    if (mood === 'type') {
      // 打字：双臂在胸前交替前后摆（另一个轴必须归零，否则会残留上一次欢呼的举手角度）。
      if (left) {
        left.rotation.z = 0;
        left.rotation.x = Math.sin(t * 7.2) * 0.34;
      }
      if (right) {
        right.rotation.z = 0;
        right.rotation.x = -Math.sin(t * 7.2 + 0.8) * 0.34;
      }
    } else {
      // celebrate：双臂高举。
      if (left) {
        left.rotation.x = 0;
        left.rotation.z = -1.32;
      }
      if (right) {
        right.rotation.x = 0;
        right.rotation.z = 1.32;
      }
    }
  });

  /**
   * 退出动画态（type / celebrate → 其它 mood，或切到静止档）时把姿态复位一次。
   *
   * `useFrame` 在非动画态是直接 return 的，不会替我们收尾；不复位的话，小人会带着
   * 上一帧的举手 / 点头角度定格在「已交付」和「待命」之间，截图与人工复核都会误读。
   * 这是**一次**写入，不是逐帧写入。
   */
  useEffect(() => {
    if (animated) return;
    if (root.current) root.current.position.y = position[1];
    if (head.current) head.current.rotation.x = 0;
    if (armLeft.current) armLeft.current.rotation.set(0, 0, 0);
    if (armRight.current) armRight.current.rotation.set(0, 0, 0);
  }, [animated, position[1]]);

  const pick = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    onSelect?.(agent);
  };
  const enter = (event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation();
    if (hoverRing.current) hoverRing.current.visible = true;
    releaseRef.current?.();
    releaseRef.current = holdPointerCursor();
    onHover?.(agent);
  };
  const leave = () => {
    if (hoverRing.current) hoverRing.current.visible = false;
    releaseRef.current?.();
    releaseRef.current = null;
    onHover?.(null);
  };

  const badgeY = HAIR_CAP_Y + (isLeader ? 0.24 : 0.16);

  return (
    <group
      ref={root}
      position={position}
      scale={scale}
      onClick={pick}
      onPointerEnter={enter}
      onPointerLeave={leave}
      userData={{ personaKind: 'agent', personaId: agent.id, personaTask: agent.taskId }}
    >
      {/* ---- 贴地状态光晕（高于地毯 y=0.012，灰紫状态不发光） ---- */}
      <mesh geometry={AURA_GEO} material={auraMat} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.014, 0]} />

      {/* ---- 双腿 + 小皮鞋 ---- */}
      {[-0.056, 0.056].map(x => (
        <group key={x}>
          <mesh geometry={boxGeo(0.062, LEG_H, 0.07)} material={shirtMat} position={[x, LEG_Y, 0]} castShadow />
          <mesh geometry={boxGeo(0.068, 0.034, 0.09)} material={SHOE_MAT} position={[x, 0.017, 0.01]} castShadow />
        </group>
      ))}

      {/* ---- 躯干（彩色体素上衣） + 脖子 ---- */}
      <mesh geometry={boxGeo(0.09, 0.04, 0.09)} material={SKIN_MAT} position={[0, TORSO_Y + TORSO_H / 2, 0]} />
      <mesh geometry={boxGeo(0.21, TORSO_H, 0.15)} material={shirtMat} position={[0, TORSO_Y, 0]} castShadow />
      {/* 领口白边 + 胸前状态色条：极小面积的状态提示，不发光（避免廉价霓虹）。 */}
      <mesh geometry={boxGeo(0.068, 0.03, 0.01)} material={COLLAR_MAT} position={[0, TORSO_Y + TORSO_H / 2 - 0.02, 0.076]} />
      <mesh geometry={boxGeo(0.06, 0.028, 0.008)} material={badgeDotMat} position={[0, TORSO_Y - 0.015, 0.078]} />

      {/* ---- 双臂（可动关节；只有 type / celebrate 时才被写入旋转） ---- */}
      <group ref={armLeft} position={[-0.126, ARM_Y, 0]}>
        <mesh geometry={boxGeo(0.056, ARM_LEN, 0.068)} material={shirtMat} position={[0, -ARM_LEN / 2, 0]} castShadow />
        <mesh geometry={boxGeo(0.054, 0.038, 0.064)} material={SKIN_MAT} position={[0, -ARM_LEN - 0.016, 0]} />
      </group>
      <group ref={armRight} position={[0.126, ARM_Y, 0]}>
        <mesh geometry={boxGeo(0.056, ARM_LEN, 0.068)} material={shirtMat} position={[0, -ARM_LEN / 2, 0]} castShadow />
        <mesh geometry={boxGeo(0.054, 0.038, 0.064)} material={SKIN_MAT} position={[0, -ARM_LEN - 0.016, 0]} />
        {/* celebrate：抱着翡翠交付块（真实事实：该版本全部步骤 done）。 */}
        {mood === 'celebrate' ? (
          <mesh geometry={boxGeo(0.075, 0.075, 0.075)} material={EMERALD_MAT} position={[-0.09, -ARM_LEN - 0.04, 0.03]} rotation={[0.2, 0.5, 0.1]} />
        ) : null}
      </group>

      {/* ---- 头 + 发型 + 五官 ---- */}
      <group ref={head} position={[0, HEAD_Y, 0]}>
        <mesh geometry={boxGeo(HEAD, HEAD_H, HEAD)} material={SKIN_MAT} castShadow />
        {/* 耳朵 */}
        <mesh geometry={boxGeo(0.024, 0.055, 0.048)} material={SKIN_MAT} position={[-HEAD / 2 - 0.01, -0.006, 0]} />
        <mesh geometry={boxGeo(0.024, 0.055, 0.048)} material={SKIN_MAT} position={[HEAD / 2 + 0.01, -0.006, 0]} />
        {/* 立体发型：顶盖 + 后脑 + 前额刘海 + 两侧鬓角 */}
        <mesh geometry={boxGeo(HEAD + 0.018, 0.078, HEAD + 0.018)} material={hairMat} position={[0, HEAD * 0.46, 0]} castShadow />
        <mesh geometry={boxGeo(HEAD + 0.018, 0.14, 0.032)} material={hairMat} position={[0, HEAD * 0.28, -HEAD / 2 - 0.008]} />
        <mesh geometry={boxGeo(HEAD + 0.016, 0.072, 0.032)} material={hairMat} position={[0, HEAD * 0.4, HEAD / 2 + 0.006]} />
        <mesh geometry={boxGeo(0.028, 0.12, HEAD * 0.7)} material={hairMat} position={[-HEAD / 2 - 0.008, HEAD * 0.2, 0]} />
        <mesh geometry={boxGeo(0.028, 0.12, HEAD * 0.7)} material={hairMat} position={[HEAD / 2 + 0.008, HEAD * 0.2, 0]} />
        {/* 两颗深色像素豆豆眼 + 高光点 */}
        {[-0.05, 0.05].map(x => (
          <group key={x} position={[x, 0.012, HEAD / 2 + 0.002]}>
            <mesh geometry={boxGeo(0.032, 0.038, 0.008)} material={EYE_MAT} />
            <mesh geometry={boxGeo(0.011, 0.013, 0.004)} material={EYE_SPARK_MAT} position={[0.008, 0.009, 0.004]} />
          </group>
        ))}
        {/* 表情：celebrate 张嘴笑、blocked 一条压低的细线、其余小圆嘴 */}
        <mesh
          geometry={boxGeo(mood === 'celebrate' ? 0.052 : 0.036, mood === 'blocked' ? 0.012 : 0.011, 0.008)}
          material={EYE_MAT}
          position={[0, -0.052, HEAD / 2 + 0.002]}
        />
        {/* 腮红：只在开心的状态出现 */}
        {mood === 'celebrate' || mood === 'idle' || mood === 'type' ? (
          <>
            <mesh geometry={boxGeo(0.028, 0.015, 0.004)} material={BLUSH_MAT} position={[-0.082, -0.031, HEAD / 2 + 0.001]} />
            <mesh geometry={boxGeo(0.028, 0.015, 0.004)} material={BLUSH_MAT} position={[0.082, -0.031, HEAD / 2 + 0.001]} />
          </>
        ) : null}
      </group>

      {/* ---- Leader 三层金色皇冠 ---- */}
      {isLeader ? (
        <group position={[0, HAIR_CAP_Y + 0.048, 0]}>
          <mesh geometry={boxGeo(0.14, 0.026, 0.14)} material={CROWN_MAT} castShadow />
          <mesh geometry={boxGeo(0.104, 0.022, 0.104)} material={CROWN_MAT} position={[0, 0.024, 0]} castShadow />
          <mesh geometry={boxGeo(0.068, 0.02, 0.068)} material={CROWN_MAT} position={[0, 0.045, 0]} castShadow />
          <mesh geometry={boxGeo(0.156, 0.009, 0.156)} material={CROWN_RING_MAT} position={[0, 0.013, 0]} />
        </group>
      ) : null}

      {/* ---- 头顶状态胶囊：Sprite（零 DOM） ---- */}
      <sprite position={[0, badgeY, 0]} scale={[0.66, 0.18, 1]} material={badgeMaterial} />

      {/* ---- 悬停 / 选中光环（高于地毯 y=0.012，ref 控制可见性，不触发渲染） ---- */}
      <mesh ref={hoverRing} geometry={HOVER_RING_GEO} material={HOVER_RING_MAT} visible={false} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.016, 0]} />
      {selected ? (
        <mesh geometry={SELECT_RING_GEO} material={SELECT_RING_MAT} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.018, 0]} />
      ) : null}
    </group>
  );
});

/** 供 HUD 图例使用的小人动作说明。 */
export function voxelMoodLabel(mood: FigureMood): string {
  return MOOD_LABEL[mood];
}
