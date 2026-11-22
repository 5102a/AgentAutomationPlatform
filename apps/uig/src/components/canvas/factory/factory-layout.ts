import type {
  AgentModel,
  DistrictId,
  LinkModel,
  OfficeModel,
  Tone,
} from '../../../lib/projection.ts';
import { MAX_RENDERED_OFFICES } from '../../../lib/projection.ts';
import { TONE_COLOR } from './palette.ts';

/**
 * 场景布局（纯函数）。
 *
 * 输入是 `lib/projection.ts` 已经算好的拟人模型，输出是**世界坐标**：每间办公室
 * 落在哪里、每张工位桌摆在房间的哪一格、每条线束从哪里拉到哪里。它不碰 DOM、
 * 不碰 WebGL、不发请求，因此可以在单测里直接断言「第 3 间房的大组第 2 张桌在
 * 第 2 行」这类事实，而不需要启动浏览器。
 *
 * 布局口径（对应 `docs/m6-uig-plan.md` §2.3 的示意图）：
 *
 * - **中央办公大厅**：最多 `MAX_RENDERED_OFFICES` 间办公室，按 4 列网格排布；
 * - **外围五个基础设施街区**：分诊前台在左前、PG 中控在左后、Worker 机房在右后、
 *   预览舱在右前、门禁与发布港在正前方——与「进入工厂 → 经过分诊 → 调度 → 执行 →
 *   预览 → 过门禁 → 出货」的真实流水顺序一致；
 * - **房间内部**：Leader 坐后排中枢高台；第一层委派（大组）按 `needs` 波次逐行
 *   向观众推进；第二层委派（小组）再用小一号的桌子接在大组之后。
 */

/* ==========================================================================
   常量：房间与大厅的尺寸（单位 = 场景 u）
   ========================================================================== */

/** 一间办公室的外廓（墙中心线）。 */
export const ROOM_WIDTH = 15;
export const ROOM_DEPTH = 12;
/** 摄像机可见的两面墙：`-x` 与 `-z`。 */
export const ROOM_WALL_HEIGHT = 1.45;
export const ROOM_WALL_THICKNESS = 0.16;

/** 大厅网格：4 列 × 3 行，正好容纳 12 间。 */
export const HALL_COLUMNS = 4;
export const HALL_ROWS = Math.ceil(MAX_RENDERED_OFFICES / HALL_COLUMNS);
export const HALL_GAP_X = 17.6;
export const HALL_GAP_Z = 15.2;

/** 工位间距（大组 / 小组）。 */
const DESK_GAP_X = 2.72;
const DESK_ROW_GAP = 3.05;
const TIER2_SCALE = 0.8;

/** 每个房间最多渲染的工位数（渲染预算，超出显式标注）。 */
export const MAX_DESKS_PER_OFFICE = 18;

/** 外围街区的位置与占地。 */
export const DISTRICT_LAYOUT: ReadonlyArray<{
  id: DistrictId;
  center: [number, number, number];
  /** 面向大厅的朝向（弧度，绕 Y 轴）。 */
  rotationY: number;
}> = [
  { id: 'dispatch', center: [-46, 0, 24], rotationY: Math.PI * 0.25 },
  { id: 'pg', center: [-46, 0, -22], rotationY: -Math.PI * 0.25 },
  { id: 'workshop', center: [46, 0, -22], rotationY: Math.PI * 1.25 },
  { id: 'preview', center: [46, 0, 24], rotationY: Math.PI * 0.75 },
  { id: 'gates', center: [0, 0, 42], rotationY: Math.PI },
];

/* ==========================================================================
   类型
   ========================================================================== */

export interface DeskPlacement {
  agent: AgentModel;
  /** 世界坐标（y = 0 是地面）。 */
  position: [number, number, number];
  /** 0 = Leader，1 = 大组，2 = 小组。 */
  tier: number;
  /** 同比缩放：小组的桌子小一号。 */
  scale: number;
}

export interface RoomPlacement {
  office: OfficeModel;
  /** 房间地面的中心世界坐标。 */
  center: [number, number, number];
  width: number;
  depth: number;
  desks: DeskPlacement[];
  /** 因渲染预算未摆出的工位数（显式标注，不静默截断）。 */
  hiddenDesks: number;
  /** 踢脚条颜色：由办公室语义状态决定。 */
  skirtColor: string;
}

export interface LinkPlacement {
  link: LinkModel;
  from: [number, number, number];
  to: [number, number, number];
  /** 跨房间的线束走高架（2.2u），同房间走低位（0.25u）。 */
  elevated: boolean;
  /** 所在办公室（跨房间时为 null）。 */
  officeId: string | null;
}

export interface FactoryLayout {
  rooms: RoomPlacement[];
  links: LinkPlacement[];
  /** 因渲染预算未展开的办公室数。 */
  hiddenOffices: number;
  /** 大厅包围盒的半宽 / 半深，用于自适应正交相机与地面尺寸。 */
  extent: { halfWidth: number; halfDepth: number };
}

/* ==========================================================================
   纯函数：房间内部排布
   ========================================================================== */

function deskColumns(count: number): number {
  return Math.max(1, Math.min(5, count));
}

/**
 * 把一组成员的桌子摆进房间。
 *
 * 行从 `startZ` 开始向后推进（`-z` 是后排、`+z` 是靠近观众的切面一侧），
 * 每行居中。返回最后一行的 z，供下一层继续接续。
 */
function placeBlock(
  agents: readonly AgentModel[],
  startZ: number,
  tier: number,
  scale: number,
  budget: { left: number; hidden: number },
): { desks: DeskPlacement[]; endZ: number } {
  const desks: DeskPlacement[] = [];
  if (agents.length === 0) return { desks, endZ: startZ };
  const cols = deskColumns(agents.length);
  let row = 0;
  let index = 0;
  for (const agent of agents) {
    const column = index % cols;
    if (column === 0 && index > 0) row += 1;
    index += 1;
    if (budget.left <= 0) {
      budget.hidden += 1;
      continue;
    }
    budget.left -= 1;
    desks.push({
      agent,
      position: [0, 0, startZ + row * DESK_ROW_GAP],
      tier,
      scale,
    });
  }
  // 行内水平居中：按当行实际人数算偏移（最后一行可能不满）。
  const byRow = new Map<number, DeskPlacement[]>();
  for (const desk of desks) {
    const key = Math.round((desk.position[2] - startZ) / DESK_ROW_GAP);
    const bucket = byRow.get(key);
    if (bucket) bucket.push(desk);
    else byRow.set(key, [desk]);
  }
  for (const bucket of byRow.values()) {
    const width = bucket.length;
    bucket.forEach((desk, offset) => {
      desk.position[0] = (offset - (width - 1) / 2) * DESK_GAP_X;
    });
  }
  const rows = Math.max(1, Math.ceil(agents.length / cols));
  return { desks, endZ: startZ + (rows - 1) * DESK_ROW_GAP };
}

/**
 * 把一间办公室排成「Leader 高台 + 大组行 + 小组行」。
 *
 * 三条诚实性约束：
 *
 * 1. 没有 Leader 就不是团队办公室——普通工作流只有一排执行工位，绝不扣皇冠；
 * 2. 第二层委派（小组）只展开到渲染预算为止，超出的计入 `hiddenDesks`；
 * 3. 房间大小固定，桌数是**渲染预算**而不是数据上限，HUD 与门牌都必须如实写。
 */
export function placeRoom(office: OfficeModel, center: [number, number, number]): RoomPlacement {
  const budget = { left: MAX_DESKS_PER_OFFICE, hidden: 0 };
  const desks: DeskPlacement[] = [];
  // 后排起点：Leader 高台之后。
  const leaderRowZ = -ROOM_DEPTH / 2 + 2.6;

  if (office.leader) {
    budget.left -= 1;
    desks.push({ agent: office.leader, position: [0, 0, leaderRowZ], tier: 0, scale: 1 });
  }

  // 大组：按波次（layer）顺序，每个 squad 一行（人多则自动多行）。
  let cursor = leaderRowZ + (office.leader ? DESK_ROW_GAP + 0.35 : 0);
  for (const squad of office.squads) {
    const block = placeBlock(squad.agents, cursor, squad.tier, 1, budget);
    desks.push(...block.desks);
    if (squad.agents.length > 0) cursor = block.endZ + DESK_ROW_GAP;
  }

  // 小组：挂在各自大组成员之下，小一号、缩进一格。
  for (const squad of office.squads) {
    for (const agent of squad.agents) {
      if (agent.children.length === 0) continue;
      for (const child of agent.children) {
        const block = placeBlock(child.agents, cursor, child.tier, TIER2_SCALE, budget);
        desks.push(...block.desks);
        if (child.agents.length > 0) cursor = block.endZ + DESK_ROW_GAP * TIER2_SCALE;
      }
    }
  }

  // 极端情况下（成员极多）把行距压回房间内：整体沿 z 轴居中收拢。
  const usedDepth = cursor - leaderRowZ;
  const available = ROOM_DEPTH - 3.4;
  const squeeze = usedDepth > available ? available / usedDepth : 1;

  return {
    office,
    center,
    width: ROOM_WIDTH,
    depth: ROOM_DEPTH,
    desks: desks.map(desk => ({
      ...desk,
      position: [
        center[0] + desk.position[0],
        0,
        center[2] + leaderRowZ + (desk.position[2] - leaderRowZ) * squeeze,
      ],
    })),
    hiddenDesks: budget.hidden,
    skirtColor: TONE_COLOR[office.tone as Tone] ?? TONE_COLOR.neutral,
  };
}

/* ==========================================================================
   纯函数：办公室 → 大厅网格
   ========================================================================== */

/**
 * 大厅网格坐标。
 *
 * 第一行（`z` 最小）留给 Leader 多的团队办公室——投影层已经把团队任务排在前，
 * 这里只按索引落位，保证同一份快照每次刷新座位不变（不引入随机或时间因素）。
 */
export function hallSlot(index: number): { center: [number, number, number] } {
  const column = index % HALL_COLUMNS;
  const row = Math.floor(index / HALL_COLUMNS);
  const x = (column - (HALL_COLUMNS - 1) / 2) * HALL_GAP_X;
  const z = (row - (HALL_ROWS - 1) / 2) * HALL_GAP_Z;
  return { center: [x, 0, z] };
}

/* ==========================================================================
   纯函数：线束路径
   ========================================================================== */

/**
 * 把投影层的 `LinkModel` 折成世界坐标的线束。
 *
 * 三类特殊情况都按诚实原则处理：
 *
 * - 端点不在本场景（跨办公室 / 已折叠）→ 拉一条到房间中心的**高架弧线**，
 *   让「有依赖但画不全」这件事可见，而不是静默丢弃；
 * - `truncated` 用琥珀点线（由组件按 state 着色），这里只给几何；
 * - 同房间的 `idle` 走 0.25u 低位，跨房间走高架。
 */
export function placeLinks(rooms: readonly RoomPlacement[]): LinkPlacement[] {
  const deskIndex = new Map<string, { position: [number, number, number]; room: RoomPlacement }>();
  for (const room of rooms) {
    for (const desk of room.desks) {
      deskIndex.set(desk.agent.id, { position: desk.position, room });
    }
  }
  const out: LinkPlacement[] = [];
  for (const room of rooms) {
    for (const link of room.office.links) {
      const from = deskIndex.get(link.from);
      const to = deskIndex.get(link.to);
      // 自环（投影层用它表达「受控截断」）：从 Leader 桌上方拉一小段点线。
      if (link.from === link.to) {
        const anchor = from?.position ?? room.center;
        out.push({
          link,
          from: [anchor[0], 1.4, anchor[2]],
          to: [anchor[0] + 1.6, 1.4, anchor[2] - 1.2],
          elevated: false,
          officeId: room.office.id,
        });
        continue;
      }
      if (!from && !to) continue;
      const a = from?.position ?? room.center;
      const b = to?.position ?? room.center;
      const sameRoom = from !== undefined && to !== undefined && from.room === to.room;
      out.push({
        link,
        from: [a[0], sameRoom ? 0.25 : 2.2, a[2]],
        to: [b[0], sameRoom ? 0.25 : 2.2, b[2]],
        elevated: !sameRoom,
        officeId: sameRoom ? room.office.id : null,
      });
    }
  }
  return out;
}

/* ==========================================================================
   公开入口：整座工厂
   ========================================================================== */

/** 把办公室大盘折成整座工厂的布局（纯函数，无副作用）。 */
export function buildFactoryLayout(offices: readonly OfficeModel[], hidden: number): FactoryLayout {
  const rooms = offices.slice(0, MAX_RENDERED_OFFICES).map((office, index) => {
    const slot = hallSlot(index);
    return placeRoom(office, slot.center);
  });
  const extent = {
    halfWidth: ((HALL_COLUMNS - 1) / 2) * HALL_GAP_X + ROOM_WIDTH / 2 + 22,
    halfDepth: ((HALL_ROWS - 1) / 2) * HALL_GAP_Z + ROOM_DEPTH / 2 + 26,
  };
  return {
    rooms,
    links: placeLinks(rooms),
    hiddenOffices: hidden + Math.max(0, offices.length - MAX_RENDERED_OFFICES),
    extent,
  };
}
