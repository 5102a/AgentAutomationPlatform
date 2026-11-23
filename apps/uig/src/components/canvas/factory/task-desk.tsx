import { useEffect, useMemo, useRef, useState } from 'react';
import { Html } from '@react-three/drei';
import { useFrame } from '@react-three/fiber';
import type { Mesh, MeshStandardMaterial } from 'three';
import type { AgentModel, DeskModel } from '../../../lib/projection.ts';
import { STEP_STATUS_LABELS } from '../../../lib/projection.ts';
import { MOOD_LABEL, PALETTE, TONE_COLOR } from './palette.ts';

/**
 * 工位桌（一个子任务的当前版本）。
 *
 * 桌面上的每个元素都对应一个真实字段（设计稿 §2.2 第 5 项）：
 *
 * | 元素 | 数据来源 |
 * | --- | --- |
 * | 桌面边缘进度条长度 | `desk.doneSteps / desk.totalSteps`（`superseded` 不进分母） |
 * | 桌角状态灯 | `desk.currentStepStatus` |
 * | 桌面上方的悬浮体素方块 | `desk.artifactBlocks > 0 || desk.delivery !== null` |
 * | 桌角暗色旧稿纸 | `desk.supersededSteps > 0` |
 * | 倾斜 72° 的全息屏 | `desk.currentStepLabel` + 步骤状态 |
 *
 * 空就是空：没有产物就不摆占位方块（设计稿 §2.3 最后两条）。
 */

/** 工位桌的桌面高度。 */
const DESK_HEIGHT = 0.3;
const DESK_WIDTH = 1.05;
const DESK_DEPTH = 0.72;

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
   * 是否允许渲染桌面气泡。
   *
   * 全景档传 `false`：一座 13 间房的大厅里 24 张桌各挂一块 `<Html>` 是全景
   * 压盖的主要来源。办公区档或本房间被选中时才打开。
   */
  showBubble?: boolean;
  onSelect?: (agent: AgentModel) => void;
}

/** 场景内 <Html> 的统一层级上限：永远在 HUD（z 10）与抽屉（z 60）之下。 */
const PLATE_Z: [number, number] = [4, 0];

export function TaskDesk({
  agent,
  desk,
  position,
  scale = 1,
  still = false,
  selected = false,
  podium = false,
  showBubble = true,
  onSelect,
}: TaskDeskProps) {
  const [hovered, setHovered] = useState(false);
  const holo = useRef<Mesh>(null);
  const artifact = useRef<Mesh>(null);
  const lamp = useRef<Mesh>(null);

  /** 悬停时把画布光标切成手型；卸载或离开时恢复。`useEffect` 负责兜底重置。 */
  useEffect(() => {
    if (!hovered) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = 'pointer';
    return () => {
      document.body.style.cursor = previous;
    };
  }, [hovered]);

  const progress = desk.totalSteps > 0 ? desk.doneSteps / desk.totalSteps : 0;
  const hasArtifact = desk.artifactBlocks > 0 || desk.delivery !== null;
  const stepTone = desk.currentStepStatus ?? 'queued';
  const lampColor =
    stepTone === 'done'
      ? PALETTE.emerald
      : stepTone === 'running'
        ? PALETTE.cyan
        : stepTone === 'failed'
          ? PALETTE.danger
          : PALETTE.steel;

  const baseY = position[1] + (podium ? 0.13 : 0);
  const highlight = selected ? 1 : hovered ? 0.5 : 0;

  const bar = useMemo(() => {
    // 进度条：长度按比例，颜色按任务状态（不按进度——进度 100% 但待验收仍是琥珀）。
    const width = Math.max(0.02, (DESK_WIDTH - 0.12) * progress);
    return { width, color: TONE_COLOR[agent.bubble?.tone ?? 'neutral'] };
  }, [progress, agent.bubble?.tone]);

  useFrame(state => {
    if (still) return;
    const t = state.clock.elapsedTime;
    const screen = holo.current;
    if (screen) {
      // 全息屏轻微扫描线呼吸；running 时更明显，其余几乎静止。
      const active = stepTone === 'running';
      screen.position.y = (podium ? 0.75 : 0.62) + Math.sin(t * (active ? 3.4 : 1.1)) * (active ? 0.006 : 0.002);
    }
    const block = artifact.current;
    if (block) {
      block.rotation.y = t * 0.62;
      block.position.y = (podium ? 1.02 : 0.88) + Math.sin(t * 1.7) * 0.026;
    }
    const light = lamp.current;
    if (light) {
      const material = light.material as MeshStandardMaterial;
      material.emissiveIntensity = stepTone === 'running' ? 1.2 + Math.abs(Math.sin(t * 3.2)) * 1.5 : stepTone === 'failed' ? 1.8 : 0.9;
    }
  });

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
        setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      userData={{ personaKind: 'desk', personaId: desk.id, personaTask: agent.taskId }}
    >
      {/* 底座（Leader 是高台） */}
      <mesh position={[0, DESK_HEIGHT / 2, 0]} castShadow receiveShadow>
        <boxGeometry args={[DESK_WIDTH, DESK_HEIGHT, DESK_DEPTH]} />
        <meshStandardMaterial
          color={podium ? PALETTE.wallLight : PALETTE.wall}
          roughness={0.42}
          metalness={0.55}
          emissive={highlight > 0 ? PALETTE.cyan : '#000000'}
          emissiveIntensity={highlight * 0.25}
        />
      </mesh>
      {/* 桌面矮挡板 */}
      <mesh position={[0, DESK_HEIGHT + 0.06, -DESK_DEPTH / 2 + 0.03]} castShadow>
        <boxGeometry args={[DESK_WIDTH, 0.12, 0.02]} />
        <meshStandardMaterial color={PALETTE.wallLight} roughness={0.5} metalness={0.5} />
      </mesh>
      {/* 桌面边缘真实进度条 */}
      <mesh position={[-(DESK_WIDTH - 0.12) / 2 + bar.width / 2, DESK_HEIGHT + 0.004, DESK_DEPTH / 2 - 0.012]}>
        <boxGeometry args={[bar.width, 0.012, 0.026]} />
        <meshStandardMaterial color={bar.color} emissive={bar.color} emissiveIntensity={1.6} toneMapped={false} />
      </mesh>
      {/* 桌角步骤状态灯 */}
      <mesh ref={lamp} position={[DESK_WIDTH / 2 - 0.06, DESK_HEIGHT + 0.02, DESK_DEPTH / 2 - 0.05]}>
        <sphereGeometry args={[0.019, 10, 8]} />
        <meshStandardMaterial color={lampColor} emissive={lampColor} emissiveIntensity={1.2} toneMapped={false} />
      </mesh>
      {/* 倾斜 72° 全息屏 */}
      <group position={[0, DESK_HEIGHT + 0.15, -0.1]} rotation={[-Math.PI * (72 / 180) + Math.PI / 2, 0, 0]}>
        <mesh ref={holo} position={[0, 0.15, 0]}>
          <boxGeometry args={[0.5, 0.32, 0.008]} />
          <meshStandardMaterial
            color={PALETTE.cyan}
            emissive={PALETTE.cyan}
            emissiveIntensity={stepTone === 'running' ? 1.15 : 0.42}
            transparent
            opacity={0.55}
            toneMapped={stepTone === 'running'}
          />
        </mesh>
        <mesh position={[0, 0.15, 0.006]}>
          <boxGeometry args={[0.46, 0.28, 0.002]} />
          <meshBasicMaterial color={PALETTE.base} transparent opacity={0.5} />
        </mesh>
      </group>
      {/* 桌面正上方的体素交付块：只在真有产物时出现 */}
      {hasArtifact ? (
        <mesh ref={artifact} position={[0, podium ? 1.02 : 0.88, 0]} castShadow>
          <boxGeometry args={[0.12, 0.12, 0.12]} />
          <meshStandardMaterial color={PALETTE.emerald} emissive={PALETTE.emerald} emissiveIntensity={2} roughness={0.3} />
        </mesh>
      ) : null}
      {/* 桌角旧稿纸：superseded 步骤数 > 0 */}
      {desk.supersededSteps > 0 ? (
        <mesh position={[DESK_WIDTH / 2 - 0.09, DESK_HEIGHT + 0.012, -DESK_DEPTH / 2 + 0.09]}>
          <boxGeometry args={[0.1, 0.02, 0.13]} />
          <meshStandardMaterial color={PALETTE.scrap} roughness={0.9} metalness={0.05} />
        </mesh>
      ) : null}

      {/* 桌面上的小型 HTML 标签：只在悬停 / 选中时出现，避免 24 个气泡上限被工位吃掉。 */}
      {showBubble && highlight > 0.45 ? (
        <Html
          position={[0, podium ? 1.24 : 1.06, 0]}
          center
          style={{ pointerEvents: 'none' }}
          zIndexRange={PLATE_Z}
        >
          <div className="factory-tip" data-tone={agent.bubble?.tone ?? 'neutral'}>
            <strong>{desk.title}</strong>
            <span>
              v{desk.version} · {desk.totalSteps > 0 ? `${desk.doneSteps}/${desk.totalSteps} 步` : '无步骤'}
              {desk.currentStepLabel ? ` · ${desk.currentStepLabel}` : ''}
            </span>
            <span>
              {MOOD_LABEL[agent.mood]}
              {desk.currentStepStatus ? ` · ${STEP_STATUS_LABELS[desk.currentStepStatus]}` : ''}
              {desk.supersededSteps > 0 ? ` · 旧稿 ${desk.supersededSteps}` : ''}
            </span>
          </div>
        </Html>
      ) : null}
    </group>
  );
}
