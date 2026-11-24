import { memo, useEffect, useMemo, useRef } from 'react';
import { MeshStandardMaterial, type Group } from 'three';
import type { OfficeModel } from '../../../lib/projection.ts';
import { TASK_STATUS_LABELS } from '../../../lib/projection.ts';
import type { RoomPlacement } from './factory-layout.ts';
import {
  PALETTE,
  RUG_THEMES,
  TONE_COLOR,
  rugThemeFor,
  type RugTheme,
} from './palette.ts';
import { boxGeo, basicMat, cylGeo, planeGeo, stdMat } from './shared-assets.ts';
import { getRugTexture } from './textures.ts';
import { TaskDesk } from './task-desk.tsx';
import { VoxelAgent } from './voxel-agent.tsx';

/**
 * 一间办公室：铺在木地板上的彩色地毯工位区（参考图同款）。
 *
 * 与旧版的差别（本版的设计口径）：
 *
 * - **不再建厚重的封闭金属黑墙**。每间办公室只在地板上铺一块柔和色彩的地毯，
 *   区名、状态与人数直接由 Canvas 贴图印在地毯前侧，彻底移除 `<Html>` 门牌；
 * - 团队编排办公室（`office.isTeam`）额外围一圈精致的深色细金属框架 +
 *   半透明淡蓝玻璃隔断（前侧留出入口通道），与单任务办公室一眼可分；
 * - 选中态是贴地一圈青蓝发光边条；悬停不触发 `setState`，`ref` 直接控制
 *   一个悬停边条 group 的 `visible` 并切换光标；
 * - 小人发色 / 上衣色取自本间地毯主题，多人时按索引错开 `RUG_THEMES`。
 *
 * 诚实性：`hiddenDesks > 0` 仍在房间角落摆一块空桌位占位垫（不是 DOM）；
 * 更深的截断事实由右侧抽屉的投影读数承担，场景里不再堆小字。
 */

export interface OfficeRoomProps {
  room: RoomPlacement;
  still?: boolean;
  selectedId?: string | null;
  /** 是否展开细节（办公区档 / 选中态）。本版场景内已无 DOM 门牌，保留字段以兼容调用方。 */
  detailed?: boolean;
  /** 门牌密度：本版门牌已印在地毯上，保留字段以兼容调用方。 */
  density?: 'panorama' | 'detail';
  onSelectOffice?: (office: OfficeModel) => void;
  onSelectAgent?: (office: OfficeModel, agentId: string) => void;
}

/* ---- 共享材质 / 几何（模块级，全部走缓存池） ---- */
/**
 * 隔断玻璃：`depthWrite: false` 是必须的——半透明玻璃若写深度，会把更远处医院里
 * 小人头顶的 Sprite 状态胶囊直接剔掉（两者都在透明队列，谁近谁先写深度）。
 * 只建一份实例，被所有团队办公室共享。
 */
const GLASS_MAT = new MeshStandardMaterial({
  color: '#8FC4F0',
  emissive: '#BFE0FF',
  emissiveIntensity: 0.22,
  roughness: 0.12,
  metalness: 0.08,
  transparent: true,
  opacity: 0.18,
  depthWrite: false,
});
const FRAME_MAT = stdMat('#232C3B', 0.4, 0.68);
const FRAME_CAP_MAT = stdMat('#3D4B62', 0.36, 0.72);
const TEAM_RAIL_MAT = stdMat(PALETTE.amber, 0.35, 0.6, PALETTE.amber, 0.35, 1);
const HIDDEN_PAD_MAT = basicMat(TONE_COLOR.attention, 0.14);
const HIDDEN_PAD_EDGE = basicMat(TONE_COLOR.attention, 0.42);

/**
 * 悬停光标共享锁（`globalThis` 上的同一个注册表，供办公室 / 桌子 / 小人共用）。
 * 三者会互相覆盖 `document.body.style.cursor`；用计数锁保证「从地毯移到小人」
 * 不会把光标永久停在 pointer 或提前复原。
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

/** 选中小人 / 悬停边条的材质：独立实例，选中与悬停共用一份（同色）。 */
const SELECT_MAT = stdMat(PALETTE.cyan, 0.35, 0.12, PALETTE.cyan, 1.1);
const HOVER_MAT = basicMat(PALETTE.cyan, 0.4);
/** 团队隔断入口地面的引导条（静态琥珀微光，零动画）。 */
const ENTRANCE_MAT = basicMat(PALETTE.amber, 0.32);

/** 团队隔断入口通道的宽度（世界单位）。 */
const ENTRANCE_GAP = 1.6;
/** 区名标牌的世界尺寸：贴图 512×416 的宽高比约 1.23，适配 7.4×5.6 紧凑地毯前侧。 */
const RUG_LABEL_W = 2.9;
const RUG_LABEL_H = 2.36;

/** 工位区角落共享软装材质（全部走共享缓存池，零每实例分配）。 */
const CABINET_MAT = stdMat(PALETTE.woodCabinet, 0.78, 0.04);
const CABINET_TOP_MAT = stdMat(PALETTE.woodLight, 0.72, 0.04);
const PLANT_POT_MAT = stdMat(PALETTE.plantPot, 0.8, 0.04);
const PLANT_LEAF_MAT = stdMat(PALETTE.plantLeaf, 0.82, 0.02);
const BOARD_FRAME_MAT = stdMat('#273549', 0.5, 0.35);
const BOARD_FACE_MAT = stdMat('#E8EEF5', 0.72, 0.02);
const NOTE_CYAN_MAT = stdMat(PALETTE.cyan, 0.6, 0.02, PALETTE.cyan, 0.35);
const NOTE_AMBER_MAT = stdMat(PALETTE.amber, 0.6, 0.02, PALETTE.amber, 0.3);
const NOTE_EMERALD_MAT = stdMat(PALETTE.emerald, 0.6, 0.02, PALETTE.emerald, 0.3);
const FILE_RED_MAT = stdMat('#D96B6B', 0.72, 0.02);
const FILE_BLUE_MAT = stdMat('#4F92D8', 0.72, 0.02);

/** 团队隔断：深色细金属框架 + 半透明淡蓝玻璃。`axis` 决定面板沿 x 还是 z 展开。 */
function GlassRail({
  position,
  length,
  axis,
}: {
  position: [number, number, number];
  length: number;
  axis: 'x' | 'z';
}) {
  const alongX = axis === 'x';
  const panelW = alongX ? length : 0.03;
  const panelD = alongX ? 0.03 : length;
  const post = 0.06;
  const railH = 1.42;
  return (
    <group position={position}>
      {/* 半透明淡蓝玻璃面 */}
      <mesh geometry={boxGeo(panelW, railH, panelD)} material={GLASS_MAT} position={[0, railH / 2, 0]} />
      {/* 顶部与底部细金属横梁 */}
      <mesh geometry={boxGeo(alongX ? length + post : post, post, alongX ? post : length + post)} material={FRAME_CAP_MAT} position={[0, railH, 0]} />
      <mesh geometry={boxGeo(alongX ? length + post : post, post, alongX ? post : length + post)} material={FRAME_MAT} position={[0, 0.03, 0]} />
      {/* 两端与中段立柱 */}
      {[-length / 2, 0, length / 2].map(offset => (
        <mesh
          key={offset}
          geometry={boxGeo(post, railH, post)}
          material={FRAME_MAT}
          position={alongX ? [offset, railH / 2, 0] : [0, railH / 2, offset]}
          castShadow
        />
      ))}
      {/* 团队标识：横梁内侧一条极细琥珀线（只在团队办公室出现） */}
      <mesh
        geometry={boxGeo(alongX ? length : 0.012, 0.012, alongX ? 0.012 : length)}
        material={TEAM_RAIL_MAT}
        position={[0, railH - 0.04, 0]}
      />
    </group>
  );
}

export const OfficeRoom = memo(function OfficeRoom({
  room,
  still = false,
  selectedId,
  onSelectOffice,
  onSelectAgent,
}: OfficeRoomProps) {
  const { office, center, width, depth } = room;
  const halfW = width / 2;
  const halfD = depth / 2;
  const isSelected = selectedId === office.id;

  const hoverRef = useRef<Group>(null);
  const releaseRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      releaseRef.current?.();
      releaseRef.current = null;
    },
    [],
  );

  const theme: RugTheme = useMemo(() => rugThemeFor(office.id, office.isTeam), [office.id, office.isTeam]);

  const rugW = width - 0.5;
  const rugD = depth - 0.5;
  const rugHalfW = rugW / 2;
  const rugHalfD = rugD / 2;

  /**
   * 地毯本体材质：纯色织物（`theme.fill`）+ 极轻自发光。
   *
   * 自发光不是为了「发光」，而是为了在夜景暗部里让地毯仍读得出是一块彩色织物：
   * 团队办公室的深蓝（`LEADER_RUG_THEME`）在只有环境贴图 + 定向光时会沉进地板暗部，
   * 0.14 的强度刚好把它抬到可读、又不进 Bloom 阈值（0.82）。
   */
  const rugMat = useMemo(
    () => stdMat(theme.fill, 0.95, 0.02, theme.fill, 0.14),
    [theme.fill],
  );

  /**
   * 区名贴图：**透明底、透明边框**，只印标题与状态/人数。
   *
   * 不透明底会把标牌糊成一块与地毯撞色的补丁；边框色传透明则不画内镶双线，
   * 只留下贴图自带的淡织纹与文字 —— 与参考图「地毯前侧印字」的观感一致。
   */
  const labelTexture = useMemo(() => {
    const subtitle = office.isTeam
      ? `团队编排 · ${TASK_STATUS_LABELS[office.status]} · ${office.members.length} 人`
      : `${TASK_STATUS_LABELS[office.status]} · ${office.members.length} 人`;
    return getRugTexture(office.title, 'rgba(0,0,0,0)', 'rgba(0,0,0,0)', { subtitle });
  }, [office.title, office.status, office.members.length, office.isTeam]);

  const labelMat = useMemo(
    () => new MeshStandardMaterial({ map: labelTexture, transparent: true, roughness: 0.9, metalness: 0.02, depthWrite: false }),
    [labelTexture],
  );
  useEffect(() => () => labelMat.dispose(), [labelMat]);

  /** 内镶边框材质：取本间地毯主题的 border 色。 */
  const edgeMat = useMemo(() => stdMat(theme.border, 0.9, 0.02), [theme.border]);

  /**
   * 每位成员的发色 / 上衣色：以本间地毯主题为基准，按索引在 `RUG_THEMES` 里错开，
   * 让团队成员色彩丰富但不随机（同一份数据永远得到同一组配色）。
   *
   * 依赖必须取**成员 ID 签名**而不是 `room.desks` 引用：投影每次轮询都会产出新的
   * desks 数组，按引用记忆化等于每次轮询都重建整张 Map（每间办公室一份），这正是
   * 悬停 / 数据刷新时最无谓的每轮分配。主题对象本身来自 `RUG_THEMES` /
   * `LEADER_RUG_THEME` 两个模块级常量，引用天然稳定。
   */
  const deskSignature = room.desks.map(desk => desk.agent.id).join('\u0000');
  const agentColors = useMemo(() => {
    const base = RUG_THEMES.indexOf(theme);
    const origin = base >= 0 ? base : 0;
    const palette = RUG_THEMES.length;
    const map = new Map<string, RugTheme>();
    room.desks.forEach((desk, index) => {
      map.set(desk.agent.id, index === 0 ? theme : RUG_THEMES[(origin + index) % palette]!);
    });
    return map;
    // `deskSignature` 与 `room.desks` 的成员顺序一一对应，签名不变即桌面成员未变。
  }, [deskSignature, theme]);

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
    <group position={center} onPointerEnter={enter} onPointerLeave={leave}>
      {/* ---- 地毯：纯色织物 + 内镶细边框，铺在木地板上 ---- */}
      <mesh
        geometry={planeGeo(rugW, rugD)}
        material={rugMat}
        position={[0, 0.012, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow
        onClick={event => {
          event.stopPropagation();
          onSelectOffice?.(office);
        }}
        userData={{ personaKind: 'office', personaId: office.id, personaTask: office.taskId }}
      />
      {/* 内镶边框：四条细条，颜色取地毯主题的 border */}
      <group position={[0, 0.016, 0]}>
        <mesh geometry={boxGeo(rugW - 0.26, 0.006, 0.045)} material={edgeMat} position={[0, 0, -(rugHalfD - 0.16)]} />
        <mesh geometry={boxGeo(rugW - 0.26, 0.006, 0.045)} material={edgeMat} position={[0, 0, rugHalfD - 0.16]} />
        <mesh geometry={boxGeo(0.045, 0.006, rugD - 0.26)} material={edgeMat} position={[-(rugHalfW - 0.16), 0, 0]} />
        <mesh geometry={boxGeo(0.045, 0.006, rugD - 0.26)} material={edgeMat} position={[rugHalfW - 0.16, 0, 0]} />
      </group>

      {/* ---- 区名：直接印在地毯前侧（透明底贴图，字高与小人头部同级） ---- */}
      <mesh
        geometry={planeGeo(RUG_LABEL_W, RUG_LABEL_H)}
        material={labelMat}
        position={[0, 0.019, rugHalfD - RUG_LABEL_H / 2 - 0.08]}
        rotation={[-Math.PI / 2, 0, 0]}
        onClick={event => {
          event.stopPropagation();
          onSelectOffice?.(office);
        }}
      />

      {/* ---- 团队编排办公室：四边细金属框架 + 淡蓝玻璃（前侧留入口） ---- */}
      {office.isTeam ? (
        <group>
          <GlassRail position={[0, 0, -rugHalfD]} length={rugW} axis="x" />
          <GlassRail position={[-rugHalfW, 0, 0]} length={rugD} axis="z" />
          <GlassRail position={[rugHalfW, 0, 0]} length={rugD} axis="z" />
          {/* 前侧两段对称短栏，正中留出 1.5u 宽的入口通道 */}
          <GlassRail position={[-(rugHalfW + ENTRANCE_GAP / 2) / 2, 0, rugHalfD]} length={rugHalfW - ENTRANCE_GAP / 2} axis="x" />
          <GlassRail position={[(rugHalfW + ENTRANCE_GAP / 2) / 2, 0, rugHalfD]} length={rugHalfW - ENTRANCE_GAP / 2} axis="x" />
          {/* 入口地面的一小段引导条（静态，零动画） */}
          <mesh geometry={planeGeo(ENTRANCE_GAP - 0.2, 0.09)} material={ENTRANCE_MAT} position={[0, 0.02, rugHalfD - 0.16]} rotation={[-Math.PI / 2, 0, 0]} />
        </group>
      ) : null}

      {/* ---- 选中态：贴地一圈青蓝柔和发光边条（仅选中时渲染） ---- */}
      {isSelected ? (
        <group position={[0, 0.022, 0]}>
          <mesh geometry={boxGeo(rugW, 0.014, 0.05)} material={SELECT_MAT} position={[0, 0, -rugHalfD]} />
          <mesh geometry={boxGeo(rugW, 0.014, 0.05)} material={SELECT_MAT} position={[0, 0, rugHalfD]} />
          <mesh geometry={boxGeo(0.05, 0.014, rugD)} material={SELECT_MAT} position={[-rugHalfW, 0, 0]} />
          <mesh geometry={boxGeo(0.05, 0.014, rugD)} material={SELECT_MAT} position={[rugHalfW, 0, 0]} />
        </group>
      ) : null}

      {/* ---- 悬停边条：ref 控制 visible，零 setState ---- */}
      <group ref={hoverRef} visible={false} position={[0, 0.02, 0]}>
        <mesh geometry={boxGeo(rugW, 0.012, 0.04)} material={HOVER_MAT} position={[0, 0, -rugHalfD]} />
        <mesh geometry={boxGeo(rugW, 0.012, 0.04)} material={HOVER_MAT} position={[0, 0, rugHalfD]} />
        <mesh geometry={boxGeo(0.04, 0.012, rugD)} material={HOVER_MAT} position={[-rugHalfW, 0, 0]} />
        <mesh geometry={boxGeo(0.04, 0.012, rugD)} material={HOVER_MAT} position={[rugHalfW, 0, 0]} />
      </group>

      {/* ---- 工位区室内陈设（矮文件柜 + 迷你盆栽 + 团队任务白板/资料架），空闲也饱满有层次 ---- */}
      <group position={[-rugHalfW + 0.72, 0, -rugHalfD + 0.68]}>
        <mesh geometry={boxGeo(1.02, 0.64, 0.54)} material={CABINET_MAT} position={[0, 0.32, 0]} castShadow />
        <mesh geometry={boxGeo(1.06, 0.05, 0.58)} material={CABINET_TOP_MAT} position={[0, 0.66, 0]} />
        <mesh geometry={cylGeo(0.14, 0.11, 0.22, 8)} material={PLANT_POT_MAT} position={[-0.26, 0.79, 0]} />
        <mesh geometry={boxGeo(0.32, 0.22, 0.32)} material={PLANT_LEAF_MAT} position={[-0.26, 0.99, 0]} />
        <mesh geometry={boxGeo(0.12, 0.26, 0.26)} material={FILE_RED_MAT} position={[0.16, 0.81, 0]} />
        <mesh geometry={boxGeo(0.12, 0.32, 0.26)} material={FILE_BLUE_MAT} position={[0.31, 0.84, 0]} />
      </group>

      {office.isTeam ? (
        <group position={[rugHalfW - 1.05, 0, -rugHalfD + 0.42]}>
          {/* 团队协作白板：三列彩色任务卡片 */}
          <mesh geometry={boxGeo(0.06, 1.25, 0.06)} material={BOARD_FRAME_MAT} position={[-0.64, 0.625, 0]} />
          <mesh geometry={boxGeo(0.06, 1.25, 0.06)} material={BOARD_FRAME_MAT} position={[0.64, 0.625, 0]} />
          <mesh geometry={boxGeo(1.42, 0.92, 0.07)} material={BOARD_FRAME_MAT} position={[0, 1.02, 0]} castShadow />
          <mesh geometry={boxGeo(1.3, 0.8, 0.03)} material={BOARD_FACE_MAT} position={[0, 1.02, 0.035]} />
          <mesh geometry={boxGeo(0.32, 0.16, 0.02)} material={NOTE_CYAN_MAT} position={[-0.38, 1.18, 0.055]} />
          <mesh geometry={boxGeo(0.32, 0.16, 0.02)} material={NOTE_AMBER_MAT} position={[0, 1.18, 0.055]} />
          <mesh geometry={boxGeo(0.32, 0.16, 0.02)} material={NOTE_EMERALD_MAT} position={[0.38, 1.18, 0.055]} />
          <mesh geometry={boxGeo(0.32, 0.14, 0.02)} material={NOTE_EMERALD_MAT} position={[-0.38, 0.94, 0.055]} />
          <mesh geometry={boxGeo(0.32, 0.14, 0.02)} material={NOTE_CYAN_MAT} position={[0, 0.94, 0.055]} />
        </group>
      ) : (
        <group position={[rugHalfW - 0.66, 0, -rugHalfD + 0.66]}>
          {/* 单人任务区右侧小型置物架与绿植 */}
          <mesh geometry={boxGeo(0.74, 0.56, 0.52)} material={CABINET_MAT} position={[0, 0.28, 0]} castShadow />
          <mesh geometry={boxGeo(0.78, 0.04, 0.56)} material={CABINET_TOP_MAT} position={[0, 0.58, 0]} />
          <mesh geometry={cylGeo(0.13, 0.1, 0.2, 8)} material={PLANT_POT_MAT} position={[0.14, 0.7, 0]} />
          <mesh geometry={boxGeo(0.28, 0.22, 0.28)} material={PLANT_LEAF_MAT} position={[0.14, 0.89, 0]} />
          <mesh geometry={boxGeo(0.2, 0.18, 0.2)} material={NOTE_CYAN_MAT} position={[-0.16, 0.69, 0.04]} />
        </group>
      )}

      {/* ---- 工位桌阵 + 体素小人 ---- */}
      {room.desks.map(desk => {
        const agent = desk.agent;
        const selectedAgent = selectedId === agent.id || selectedId === agent.desk.id;
        const rug = agentColors.get(agent.id) ?? theme;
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
                desk.position[0] - center[0] + 0.62 * desk.scale,
                0,
                desk.position[2] - center[2] - 0.3 * desk.scale,
              ]}
              scale={desk.scale}
              still={still}
              selected={selectedAgent}
              hairColor={rug.hair}
              shirtColor={rug.shirt}
              onSelect={() => onSelectAgent?.(office, agent.id)}
            />
          </group>
        );
      })}

      {/* ---- 未展开成员的空桌位占位垫（非 DOM；不画成「没人」） ---- */}
      {room.hiddenDesks > 0 ? (
        <group position={[halfW - 1.15, 0.014, -halfD + 1.0]}>
          <mesh geometry={planeGeo(0.9, 0.6)} material={HIDDEN_PAD_MAT} rotation={[-Math.PI / 2, 0, 0]} />
          <mesh geometry={planeGeo(0.9, 0.03)} material={HIDDEN_PAD_EDGE} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.002, 0.31]} />
        </group>
      ) : null}
    </group>
  );
});
