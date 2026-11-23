import { Html } from '@react-three/drei';
import { useCallback, useMemo, useState } from 'react';
import type { OfficeModel } from '../../../lib/projection.ts';
import { shortHash } from '../../../lib/format.ts';
import { TASK_STATUS_LABELS } from '../../../lib/projection.ts';
import type { RoomPlacement } from './factory-layout.ts';
import {
  MAX_DESKS_PER_OFFICE,
  ROOM_DEPTH,
  ROOM_WALL_HEIGHT,
  ROOM_WALL_THICKNESS,
  ROOM_WIDTH,
} from './factory-layout.ts';
import { PALETTE, TONE_COLOR } from './palette.ts';
import { TaskDesk } from './task-desk.tsx';
import { VoxelAgent } from './voxel-agent.tsx';

/**
 * 切面大厅的一间办公室（双点医院式剖视）。
 *
 * 空间规则（设计稿 §2.8 / §4.4 的 `OfficeRoom`）：
 *
 * - **只建 `-x` 与 `-z` 两面半高矮隔断**（高 1.45u、厚 0.16u），`+x` / `+z` 敞开，
 *   观众从右前方向俯视进房间——用「剔除两面墙」实现切面，**不用 clippingPlanes**；
 * - 矮隔断上部嵌一层半透明暗青能量玻璃；
 * - 墙根一圈 **0.06u 霓虹发光踢脚条**，颜色随 `office.tone`；这是房内唯一的边界光源，
 *   也是全房间唯一能被 Bloom 捕捉的结构件（地砖与墙面永不泛光）；
 * - 后墙顶部发光门牌 + 精简 `<Html>` 门牌。
 *
 * 诚实性：
 *
 * - `hiddenDesks > 0` / `treeTruncated` / `treeMessage` / `hiddenChildren > 0` 都在
 *   房间角落挂标识牌，绝不静默截断；
 * - 房间的点击目标是**地面**，小人 / 桌子各自有更高的拾取优先级（`stopPropagation`）。
 *
 * 信息密度分层（全景档 vs 办公区档）：
 *
 * - 全景档只渲染**紧凑主门牌**（标题 + 状态/人数短行）与选中态的角落 notes；
 * - 办公区档（或选中本房间）额外渲染角落 notes，工位桌 hover 气泡由 `TaskDesk` 自己给。
 */

export interface OfficeRoomProps {
  room: RoomPlacement;
  still?: boolean;
  selectedId?: string | null;
  /** 是否展开细节（办公区档 / 选中态）。全景档只留主门牌。 */
  detailed?: boolean;
  /** 门牌密度：全景档用紧凑单行牌，其余档用完整牌。 */
  density?: 'panorama' | 'detail';
  onSelectOffice?: (office: OfficeModel) => void;
  onSelectAgent?: (office: OfficeModel, agentId: string) => void;
}

/** 场景内 <Html> 的统一层级上限：永远在 HUD（z 10）与抽屉（z 60）之下。 */
const PLATE_Z: [number, number] = [4, 0];

export function OfficeRoom({
  room,
  still = false,
  selectedId,
  detailed = false,
  density = 'detail',
  onSelectOffice,
  onSelectAgent,
}: OfficeRoomProps) {
  const { office, center, width, depth } = room;
  const halfW = width / 2;
  const halfD = depth / 2;
  const skirt = room.skirtColor;
  const [hovered, setHovered] = useState(false);

  // 房间级的「未展开」标识：三种事实分开写，绝不合并成一句模糊的「有更多」。
  const notes = useMemo(() => {
    const list: string[] = [];
    if (room.hiddenDesks > 0) list.push(`渲染预算 ${MAX_DESKS_PER_OFFICE} 张桌，另有 ${room.hiddenDesks} 个成员未摆出`);
    if (office.totals.hiddenTasks > 0) list.push(`更深层未展开 · ${office.totals.hiddenTasks} 个成员`);
    if (office.treeTruncated) list.push('任务树受控截断（达到服务端深度上限）');
    if (office.treeMessage) list.push(`任务树：${office.treeMessage}`);
    return list;
  }, [room.hiddenDesks, office.totals.hiddenTasks, office.treeTruncated, office.treeMessage]);

  const isSelected = selectedId === office.id;

  /* 选中态外框：地平面上沿房间外廓的一圈霓虹围框，肉眼一眼可辨当前选中的是哪间房。
     旧版只把地面底色提亮 0.12 的自发光，在等距投影下基本看不出来。 */
  const frameColor = isSelected ? PALETTE.cyan : hovered ? skirt : null;

  const enter = useCallback(() => setHovered(true), []);
  const leave = useCallback(() => setHovered(false), []);

  return (
    <group
      position={center}
      onPointerEnter={enter}
      onPointerLeave={leave}
    >
      {/* ---- 地面：接收阴影的暗色金属板（贴图由场景统一铺，这里只做一块房间底盘） ---- */}
      <mesh
        position={[0, 0.001, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow
        onClick={event => {
          event.stopPropagation();
          onSelectOffice?.(office);
        }}
        userData={{ personaKind: 'office', personaId: office.id, personaTask: office.taskId }}
      >
        <planeGeometry args={[width - 0.3, depth - 0.3]} />
        <meshStandardMaterial
          color={isSelected ? '#101A2C' : hovered ? '#0D1725' : '#0A121F'}
          roughness={0.86}
          metalness={0.35}
          emissive={isSelected ? PALETTE.cyan : '#000000'}
          emissiveIntensity={isSelected ? 0.12 : 0}
        />
      </mesh>

      {/* ---- 选中 / 悬停外框：贴地的四边霓虹条 ---- */}
      {frameColor ? (
        <group position={[0, 0.02, 0]}>
          {[
            { position: [0, 0, -halfD] as [number, number, number], args: [width, 0.02, 0.12] as [number, number, number] },
            { position: [0, 0, halfD] as [number, number, number], args: [width, 0.02, 0.12] as [number, number, number] },
            { position: [-halfW, 0, 0] as [number, number, number], args: [0.12, 0.02, depth] as [number, number, number] },
            { position: [halfW, 0, 0] as [number, number, number], args: [0.12, 0.02, depth] as [number, number, number] },
          ].map((edge, index) => (
            <mesh key={index} position={edge.position}>
              <boxGeometry args={edge.args} />
              <meshBasicMaterial
                color={frameColor}
                transparent
                opacity={isSelected ? 0.95 : 0.5}
                toneMapped={false}
              />
            </mesh>
          ))}
        </group>
      ) : null}

      {/* ---- 两面半高矮隔断：-x 与 -z ---- */}
      {/* -z 后墙 */}
      <mesh position={[0, ROOM_WALL_HEIGHT / 2, -halfD]} castShadow receiveShadow>
        <boxGeometry args={[width, ROOM_WALL_HEIGHT, ROOM_WALL_THICKNESS]} />
        <meshStandardMaterial color={PALETTE.wall} roughness={0.44} metalness={0.62} />
      </mesh>
      {/* -z 后墙上部的半透明暗青能量玻璃 */}
      <mesh position={[0, ROOM_WALL_HEIGHT + 0.26, -halfD]}>
        <boxGeometry args={[width - 0.08, 0.5, 0.04]} />
        <meshStandardMaterial
          color={PALETTE.cyan}
          emissive={PALETTE.cyan}
          emissiveIntensity={0.22}
          transparent
          opacity={0.17}
          roughness={0.15}
          metalness={0.2}
        />
      </mesh>
      {/* -z 墙根霓虹踢脚条（0.06u） */}
      <mesh position={[0, 0.032, -halfD + ROOM_WALL_THICKNESS / 2 + 0.032]}>
        <boxGeometry args={[width - 0.06, 0.06, 0.05]} />
        <meshStandardMaterial color={skirt} emissive={skirt} emissiveIntensity={2.6} toneMapped={false} />
      </mesh>

      {/* -x 侧墙 */}
      <mesh position={[-halfW, ROOM_WALL_HEIGHT / 2, 0]} castShadow receiveShadow>
        <boxGeometry args={[ROOM_WALL_THICKNESS, ROOM_WALL_HEIGHT, depth]} />
        <meshStandardMaterial color={PALETTE.wallLight} roughness={0.44} metalness={0.62} />
      </mesh>
      <mesh position={[-halfW, ROOM_WALL_HEIGHT + 0.26, 0]}>
        <boxGeometry args={[0.04, 0.5, depth - 0.08]} />
        <meshStandardMaterial
          color={PALETTE.cyan}
          emissive={PALETTE.cyan}
          emissiveIntensity={0.22}
          transparent
          opacity={0.17}
          roughness={0.15}
          metalness={0.2}
        />
      </mesh>
      <mesh position={[-halfW + ROOM_WALL_THICKNESS / 2 + 0.032, 0.032, 0]}>
        <boxGeometry args={[0.05, 0.06, depth - 0.06]} />
        <meshStandardMaterial color={skirt} emissive={skirt} emissiveIntensity={2.6} toneMapped={false} />
      </mesh>

      {/* ---- 门牌：后墙顶部的发光铭牌 + 精简 Html 文本 ----
          Html 不传 `distanceFactor`：正交相机下 drei 以 scale = 1 渲染 1:1 DOM，
          彻底消灭旧版「30032px 巨幕 + 模糊缩放」。门牌本身可点击选中房间。 */}
      <group position={[0, ROOM_WALL_HEIGHT + 0.62, -halfD - 0.06]}>
        <mesh>
          <boxGeometry args={[Math.min(5.4, width - 1.4), 0.34, 0.05]} />
          <meshStandardMaterial
            color={PALETTE.wallLight}
            emissive={isSelected ? PALETTE.cyan : skirt}
            emissiveIntensity={isSelected ? 1.1 : 0.42}
            roughness={0.4}
            metalness={0.5}
          />
        </mesh>
        <Html center zIndexRange={PLATE_Z} style={{ pointerEvents: 'none' }}>
          <div
            className="factory-room-plate"
            data-tone={office.tone}
            data-team={office.isTeam}
            data-selected={isSelected}
            data-density={density}
            role="button"
            tabIndex={-1}
            title={`${office.title} · ${TASK_STATUS_LABELS[office.status]} · ${office.members.length} 人（点击选中并聚焦）`}
            style={{ pointerEvents: 'auto' }}
            onClick={event => {
              event.stopPropagation();
              onSelectOffice?.(office);
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              onSelectOffice?.(office);
            }}
          >
            {office.isTeam ? <span className="factory-room-crown" aria-hidden="true">♛</span> : null}
            <span className="factory-room-title" title={office.title}>
              {office.title}
            </span>
            {/* 全景档只有一行「状态 · 人数」（短牌）；办公区/选中档补版本与工牌号。 */}
            <span className="factory-room-meta">
              {TASK_STATUS_LABELS[office.status]} · {office.members.length} 人
              {density === 'detail' ? ` · v${office.version} · ${shortHash(office.taskId, 6)}` : ''}
            </span>
          </div>
        </Html>
      </group>

      {/* ---- 工位桌阵 + 体素小人 ---- */}
      {room.desks.map(desk => {
        const agent = desk.agent;
        const selectedAgent = selectedId === agent.id || selectedId === agent.desk.id;
        return (
          <group key={agent.id}>
            <TaskDesk
              agent={agent}
              desk={agent.desk}
              position={[desk.position[0] - center[0], 0, desk.position[2] - center[2]]}
              scale={desk.scale}
              still={still}
              selected={selectedAgent}
              podium={desk.tier === 0}
              /* 全景档不挂工位气泡：24 张桌各一块 Html 是全景压盖的主要来源。
                 办公区档或本房间被选中时才允许悬停/选中出气泡。 */
              showBubble={detailed || isSelected}
              onSelect={() => onSelectAgent?.(office, agent.id)}
            />
            {/* 小人站在桌子右后方，朝向观众（切面朝向）。 */}
            <VoxelAgent
              agent={agent}
              position={[
                desk.position[0] - center[0] + 0.68 * desk.scale,
                0,
                desk.position[2] - center[2] - 0.34 * desk.scale,
              ]}
              scale={desk.scale}
              still={still}
              selected={selectedAgent}
              onSelect={() => onSelectAgent?.(office, agent.id)}
            />
          </group>
        );
      })}

      {/* ---- 走廊引导光轨（房间入口一侧，低位） ---- */}
      <mesh position={[0, 0.014, halfD - 0.42]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[width - 1.2, 0.12]} />
        <meshStandardMaterial color={PALETTE.cyan} emissive={PALETTE.cyan} emissiveIntensity={0.9} transparent opacity={0.42} />
      </mesh>

      {/* ---- 角落诚实标识：未展开 / 截断 / 读取失败 ----
          全景档不渲染（13 间房各挂一块 = 全屏小字噪声），选中或办公区档才出。 */}
      {notes.length > 0 && (detailed || isSelected) ? (
        <Html position={[halfW - 0.5, 0.9, halfD - 0.4]} zIndexRange={PLATE_Z} style={{ pointerEvents: 'none' }}>
          <div className="factory-room-notes" role="note">
            {notes.map(note => (
              <span key={note}>{note}</span>
            ))}
          </div>
        </Html>
      ) : null}

      {/* 未展开的成员用一个空桌位阴影显式占位（不画成「没人」）。 */}
      {room.hiddenDesks > 0 ? (
        <mesh position={[halfW - 1.4, 0.008, -halfD + 1.2]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[0.9, 0.6]} />
          <meshBasicMaterial color={TONE_COLOR.attention} transparent opacity={0.14} />
        </mesh>
      ) : null}
    </group>
  );
}
