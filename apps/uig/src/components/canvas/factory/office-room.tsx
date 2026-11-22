import { Html } from '@react-three/drei';
import { useMemo } from 'react';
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
 */

export interface OfficeRoomProps {
  room: RoomPlacement;
  still?: boolean;
  selectedId?: string | null;
  onSelectOffice?: (office: OfficeModel) => void;
  onSelectAgent?: (office: OfficeModel, agentId: string) => void;
}

export function OfficeRoom({ room, still = false, selectedId, onSelectOffice, onSelectAgent }: OfficeRoomProps) {
  const { office, center, width, depth } = room;
  const halfW = width / 2;
  const halfD = depth / 2;
  const skirt = room.skirtColor;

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

  return (
    <group position={center}>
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
          color={isSelected ? '#101A2C' : '#0A121F'}
          roughness={0.86}
          metalness={0.35}
          emissive={isSelected ? PALETTE.cyan : '#000000'}
          emissiveIntensity={isSelected ? 0.12 : 0}
        />
      </mesh>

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

      {/* ---- 门牌：后墙顶部的发光铭牌 + 精简 Html 文本 ---- */}
      <group position={[0, ROOM_WALL_HEIGHT + 0.62, -halfD - 0.06]}>
        <mesh>
          <boxGeometry args={[Math.min(5.4, width - 1.4), 0.34, 0.05]} />
          <meshStandardMaterial color={PALETTE.wallLight} emissive={skirt} emissiveIntensity={0.42} roughness={0.4} metalness={0.5} />
        </mesh>
        <Html center distanceFactor={26} zIndexRange={[9, 0]} style={{ pointerEvents: 'none' }}>
          <div className="factory-room-plate" data-tone={office.tone} data-team={office.isTeam}>
            {office.isTeam ? <span className="factory-room-crown" aria-hidden="true">♛</span> : null}
            <span className="factory-room-title" title={office.title}>
              {office.title}
            </span>
            <span className="factory-room-meta">
              {TASK_STATUS_LABELS[office.status]} · v{office.version} · {office.members.length} 人 ·{' '}
              {shortHash(office.taskId, 6)}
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

      {/* ---- 角落诚实标识：未展开 / 截断 / 读取失败 ---- */}
      {notes.length > 0 ? (
        <Html position={[halfW - 0.5, 0.9, halfD - 0.4]} distanceFactor={22} zIndexRange={[8, 0]} style={{ pointerEvents: 'none' }}>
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
