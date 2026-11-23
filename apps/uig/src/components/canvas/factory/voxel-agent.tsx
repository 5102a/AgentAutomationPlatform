import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame, type ThreeEvent } from '@react-three/fiber';
import type { Group, Mesh, MeshStandardMaterial, PointLight } from 'three';
import { Color } from 'three';
import type { AgentModel, FigureMood } from '../../../lib/projection.ts';
import { MOOD_COLOR, MOOD_LABEL, PALETTE, glowOf } from './palette.ts';

/**
 * 立体体素拟人小人。
 *
 * 比例口径与 `components/persona/persona-figure.tsx`（DOM 版正视图 SVG）共享：
 * **头身比 1 : 2.4、面罩占头部正面约 62%、四段四肢**。这里的全高约 0.72u。
 *
 * 动作严格由 `FigureMood` 驱动（设计稿 §4.4 的动作映射表），**禁止随机游走**：
 * 同一个 mood 每帧走同一条确定性曲线（由 `useFrame` 的 `clock.elapsedTime` 推出），
 * 因此截图可复现、不会「一直在动」。`low` 档直接跳过所有逐帧动画。
 *
 * 唯一戴皇冠的是 `isLeader`（`agent.lead-orchestrate.v1` 的根任务）。
 */

/** 小人全高（世界单位）。 */
export const FIGURE_HEIGHT = 0.72;

/** 头部尺寸：略扁的圆角方块。 */
const HEAD = 0.236;
/** 面罩占头部正面的比例（口径：62%）。 */
const MASK_RATIO = 0.62;

export interface VoxelAgentProps {
  agent: AgentModel;
  /** 世界坐标（地面 y = 0；组件内部把脚放到 0）。 */
  position: [number, number, number];
  /** 同比缩放（小组的小人小一号）。 */
  scale?: number;
  /** `low` 档：静态、无逐帧动画。 */
  still?: boolean;
  /** 是否被选中（描边提亮）。 */
  selected?: boolean;
  onSelect?: (agent: AgentModel) => void;
  onHover?: (agent: AgentModel | null) => void;
}

/** 只做「确定性呼吸」的轻微浮动：同一时刻永远同一个值。 */
function breath(time: number, speed: number, amplitude: number): number {
  return Math.sin(time * speed) * amplitude;
}

export function VoxelAgent({
  agent,
  position,
  scale = 1,
  still = false,
  selected = false,
  onSelect,
  onHover,
}: VoxelAgentProps) {
  const root = useRef<Group>(null);
  const head = useRef<Group>(null);
  const armLeft = useRef<Group>(null);
  const armRight = useRef<Group>(null);
  const antenna = useRef<Mesh>(null);
  const aura = useRef<PointLight>(null);
  const [hovered, setHovered] = useState(false);

  /** 悬停改光标：画布提示「这里可以点」。卸载兜底恢复。 */
  useEffect(() => {
    if (!hovered) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = 'pointer';
    return () => {
      document.body.style.cursor = previous;
    };
  }, [hovered]);

  const mood: FigureMood = agent.mood;
  const color = MOOD_COLOR[mood];
  const emissive = glowOf(mood);
  const dim = mood === 'stuck' || mood === 'blocked';
  const isLeader = agent.isLeader;

  const materials = useMemo(() => {
    const body = new Color(dim ? PALETTE.scrap : PALETTE.wallLight);
    const mask = new Color(color);
    return { body, mask, crown: new Color(PALETTE.amber) };
  }, [color, dim]);

  useFrame(state => {
    if (still) return;
    const t = state.clock.elapsedTime;
    const group = root.current;
    if (group) {
      // 底盘呼吸：idle 极低频、type 稍快、blocked 停滞不动（设计稿 §2.8 第 5 条：
      // 小人必须有停顿——空闲就真的静止，只有呼吸）。
      const speed = mood === 'type' ? 3.1 : mood === 'celebrate' ? 4.2 : mood === 'blocked' ? 0 : 1.05;
      const amp = mood === 'blocked' ? 0 : mood === 'stuck' ? 0.0006 : 0.0045;
      group.position.y = position[1] + breath(t, speed, amp) + (mood === 'stuck' ? -0.012 : 0);
      // celebrate：原地小幅上下弹跳（确定性）。
      if (mood === 'celebrate') group.position.y += Math.abs(Math.sin(t * 4.2)) * 0.03;
    }
    const headGroup = head.current;
    if (headGroup) {
      // type：对着全息屏点头；review：微微抬起等验收；stuck：低垂。
      if (mood === 'type') headGroup.rotation.x = 0.09 + Math.sin(t * 5.1) * 0.05;
      else if (mood === 'review') headGroup.rotation.x = -0.16;
      else if (mood === 'stuck') headGroup.rotation.x = 0.34;
      else if (mood === 'blocked') headGroup.rotation.x = 0.18;
      else headGroup.rotation.x = Math.sin(t * 0.9) * 0.02;
    }
    // 举手：review 琥珀举手、celebrate 双臂环抱。
    const left = armLeft.current;
    const right = armRight.current;
    if (left && right) {
      if (mood === 'review') {
        left.rotation.z = -1.05;
        right.rotation.z = 0.36;
      } else if (mood === 'celebrate') {
        left.rotation.z = -1.32;
        right.rotation.z = 1.32;
      } else if (mood === 'type') {
        left.rotation.z = -0.28 + Math.sin(t * 6.4) * 0.16;
        right.rotation.z = 0.28 - Math.sin(t * 6.4 + 1.2) * 0.16;
      } else if (mood === 'blocked' || mood === 'stuck') {
        left.rotation.z = -0.06;
        right.rotation.z = 0.06;
      } else {
        left.rotation.z = Math.sin(t * 0.8) * 0.05;
        right.rotation.z = -Math.sin(t * 0.8) * 0.05;
      }
    }
    // 天线呼吸灯：只在发光状态闪烁；stuck 时慢速、更暗（不发光）。
    const ball = antenna.current;
    if (ball) {
      const material = ball.material as MeshStandardMaterial;
      const pulse = mood === 'stuck' ? 0.18 + Math.abs(Math.sin(t * 0.9)) * 0.22 : 0.55 + Math.abs(Math.sin(t * 2.4)) * 0.45;
      material.emissiveIntensity = emissive === 0 ? 0 : emissive * pulse;
    }
    const light = aura.current;
    if (light) light.intensity = emissive === 0 ? 0 : 0.34 + Math.abs(Math.sin(t * 1.9)) * 0.26;
  });

  const pick = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    onSelect?.(agent);
  };
  const enter = (event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation();
    setHovered(true);
    onHover?.(agent);
  };
  const leave = () => {
    setHovered(false);
    onHover?.(null);
  };

  const highlight = selected ? 1 : hovered ? 0.52 : 0;
  const maskSize = HEAD * MASK_RATIO;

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
      {/* 袖珍场景：把小人整体抬高到脚踩地面。 */}
      <group position={[0, FIGURE_HEIGHT / 2, 0]}>
        {/* ---- 头顶：金冠（仅 Leader）+ 天线 ---- */}
        {isLeader ? <Crown color={materials.crown} /> : null}
        <mesh ref={antenna} position={[0, 0.295, -0.012]} castShadow>
          <sphereGeometry args={[0.018, 10, 8]} />
          <meshStandardMaterial
            color={color}
            emissive={color}
            emissiveIntensity={emissive === 0 ? 0 : emissive * 0.6}
            roughness={0.32}
            metalness={0.2}
          />
        </mesh>
        <mesh position={[0, 0.268, -0.012]}>
          <cylinderGeometry args={[0.005, 0.005, 0.05, 6]} />
          <meshStandardMaterial color={PALETTE.steel} roughness={0.6} metalness={0.7} />
        </mesh>

        {/* ---- 头 + 自发光面罩 ---- */}
        <group ref={head} position={[0, 0.2, 0]}>
          <mesh castShadow>
            <boxGeometry args={[HEAD, HEAD * 0.94, HEAD]} />
            <meshStandardMaterial
              color={materials.body}
              roughness={0.46}
              metalness={0.34}
              emissive={highlight > 0 ? PALETTE.cyan : '#000000'}
              emissiveIntensity={highlight * 0.35}
            />
          </mesh>
          {/* 面罩：正面偏黄色的自发光弧片（用略薄的圆角方块近似 62% 的正面）。 */}
          <mesh position={[0, 0.004, HEAD / 2 + 0.001]}>
            <boxGeometry args={[maskSize, maskSize * 0.86, 0.008]} />
            <meshStandardMaterial
              color={color}
              emissive={color}
              emissiveIntensity={emissive === 0 ? 0 : emissive}
              roughness={0.2}
              metalness={0.1}
              toneMapped={emissive > 0}
            />
          </mesh>
          {/* 双眼：两个发光眼点（stuck 时灰紫熄灭）。 */}
          {[-0.038, 0.038].map(x => (
            <mesh key={x} position={[x, 0.028, HEAD / 2 + 0.006]}>
              <boxGeometry args={[0.024, 0.028, 0.004]} />
              <meshStandardMaterial
                color={dim ? PALETTE.unknown : '#F2F7FF'}
                emissive={dim ? PALETTE.unknown : '#F2F7FF'}
                emissiveIntensity={dim ? 0 : 1.5}
                toneMapped={false}
              />
            </mesh>
          ))}
          {/* 状态嘴：一条细缝，形状随 mood（不发光，避免廉价霓虹字）。 */}
          <mesh position={[0, -0.03, HEAD / 2 + 0.005]}>
            <boxGeometry args={[mood === 'celebrate' ? 0.05 : 0.036, mood === 'blocked' ? 0.012 : 0.007, 0.004]} />
            <meshStandardMaterial color={dim ? PALETTE.unknown : '#0A1220'} roughness={0.8} />
          </mesh>
        </group>

        {/* ---- 躯干 + 胸牌色条 ---- */}
        <mesh position={[0, 0.038, 0]} castShadow>
          <boxGeometry args={[0.19, 0.2, 0.135]} />
          <meshStandardMaterial
            color={materials.body}
            roughness={0.52}
            metalness={0.28}
            emissive={highlight > 0 ? PALETTE.cyan : '#000000'}
            emissiveIntensity={highlight * 0.3}
          />
        </mesh>
        <mesh position={[0, 0.06, 0.07]}>
          <boxGeometry args={[0.082, 0.036, 0.006]} />
          <meshStandardMaterial
            color={color}
            emissive={color}
            emissiveIntensity={emissive === 0 ? 0 : emissive * 0.55}
            roughness={0.3}
          />
        </mesh>

        {/* ---- 四肢：四段（左右臂 + 左右腿），各自一个旋转关节 ---- */}
        <group ref={armLeft} position={[-0.108, 0.115, 0]}>
          <mesh position={[0, -0.062, 0]} castShadow>
            <capsuleGeometry args={[0.028, 0.075, 4, 8]} />
            <meshStandardMaterial color={materials.body} roughness={0.55} metalness={0.24} />
          </mesh>
        </group>
        <group ref={armRight} position={[0.108, 0.115, 0]}>
          <mesh position={[0, -0.062, 0]} castShadow>
            <capsuleGeometry args={[0.028, 0.075, 4, 8]} />
            <meshStandardMaterial color={materials.body} roughness={0.55} metalness={0.24} />
          </mesh>
          {/* 抱着的交付块：只有 celebrate 时出现（真实事实：该版本全部步骤 done）。 */}
          {mood === 'celebrate' ? (
            <mesh position={[-0.06, -0.13, 0.05]}>
              <boxGeometry args={[0.07, 0.07, 0.07]} />
              <meshStandardMaterial
                color={PALETTE.emerald}
                emissive={PALETTE.emerald}
                emissiveIntensity={2.2}
                roughness={0.25}
              />
            </mesh>
          ) : null}
        </group>
        {[-0.052, 0.052].map(x => (
          <mesh key={x} position={[x, -0.128, 0]} castShadow>
            <boxGeometry args={[0.058, 0.104, 0.062]} />
            <meshStandardMaterial color={materials.body} roughness={0.6} metalness={0.2} />
          </mesh>
        ))}
      </group>

      {/* 选中 / 悬停的地面光环（很淡，不抢霓虹踢脚的主次）。 */}
      {highlight > 0 ? (
        <mesh position={[0, 0.004, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[0.14, 0.185, 24]} />
          <meshBasicMaterial color={PALETTE.cyan} transparent opacity={0.18 + highlight * 0.4} toneMapped={false} />
        </mesh>
      ) : null}
      {/* 灯泡级点光：只给发光状态的小人加一点局部泛光（不影响整体暗部）。 */}
      {emissive > 0 ? <pointLight ref={aura} color={color} intensity={0.4} distance={0.9} decay={2} /> : null}
    </group>
  );
}

/** 三层叠积木金色皇冠 + 细金光环（仅 Leader）。 */
function Crown({ color }: { color: Color }) {
  const ring = useRef<Mesh>(null);
  useFrame(state => {
    const mesh = ring.current;
    if (!mesh) return;
    mesh.rotation.z = state.clock.elapsedTime * 0.42;
  });
  return (
    <group position={[0, 0.336, 0]}>
      <mesh castShadow>
        <boxGeometry args={[0.115, 0.021, 0.115]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.5} roughness={0.24} metalness={0.72} />
      </mesh>
      <mesh position={[0, 0.019, 0]} castShadow>
        <boxGeometry args={[0.086, 0.016, 0.086]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.35} roughness={0.26} metalness={0.7} />
      </mesh>
      <mesh position={[0, 0.034, 0]} castShadow>
        <boxGeometry args={[0.056, 0.012, 0.056]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.2} roughness={0.28} metalness={0.68} />
      </mesh>
      <mesh ref={ring} position={[0, 0.048, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <torusGeometry args={[0.058, 0.0034, 6, 24]} />
        <meshBasicMaterial color={PALETTE.amber} transparent opacity={0.62} toneMapped={false} />
      </mesh>
    </group>
  );
}

/** 供 HUD 图例使用的小人动作说明。 */
export function voxelMoodLabel(mood: FigureMood): string {
  return MOOD_LABEL[mood];
}
