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
 * 2.5D 可视化办公室布局引擎（纯函数）。
 *
 * 与旧版松散黑盒大厂房不同，新版采用**自适应紧凑平层布局**：
 * - 根据真实办公室数量自动选择 `2×2` / `3×2` / `3×3` / `4×3` 地毯阵列，
 *   确保画面像参考图那样紧凑饱满、没有大片空洞；
 * - 室内四周留出合理走廊：左前角摆弧形沙发休息区，右前角摆瓷砖茶水间，
 *   后墙配全景落地夜景窗与四块数据监控大屏；
 * - 五座平台基础设施紧贴大平层外缘分布，点击即可聚焦，503 诚实熄灯。
 */

export const ROOM_WIDTH = 7.4;
export const ROOM_DEPTH = 5.6;
export const ROOM_WALL_HEIGHT = 1.65;
export const ROOM_WALL_THICKNESS = 0.14;

export const HALL_COLUMNS = 4;
export const HALL_ROWS = Math.ceil(MAX_RENDERED_OFFICES / HALL_COLUMNS);
export const HALL_GAP_X = 8.4;
export const HALL_GAP_Z = 6.6;

const DESK_GAP_X = 2.3;
const DESK_ROW_GAP = 2.2;
const TIER2_SCALE = 0.84;

export const MAX_DESKS_PER_OFFICE = 12;

export interface DistrictAnchor {
  readonly id: DistrictId;
  readonly center: [number, number, number];
  readonly rotationY: number;
}

/**
 * 基础设施前院五联功能坞：
 *
 * 全部归零旋转（`rotationY = 0`）并沿主办公楼前缘（`+z`）等距排成一条笔直的
 * 生产线：分诊前台 → PG 中控 → Worker 机房 → 隔离预览舱 → 门禁发布港。
 * 每座坞统一为 `8.2 × 5.8` 规整建筑台面，与主楼前缘保留 `2.0u` 正交连廊带。
 */
export function computeDistrictLayout(halfWidth: number, halfDepth: number): readonly DistrictAnchor[] {
  const dockZ = halfDepth + 4.9;
  const stepX = Math.max(9.2, Math.min(10.2, (halfWidth * 2 - 2.4) / 4));
  return [
    { id: 'dispatch', center: [-2 * stepX, 0, dockZ], rotationY: 0 },
    { id: 'pg', center: [-stepX, 0, dockZ], rotationY: 0 },
    { id: 'workshop', center: [0, 0, dockZ], rotationY: 0 },
    { id: 'preview', center: [stepX, 0, dockZ], rotationY: 0 },
    { id: 'gates', center: [2 * stepX, 0, dockZ], rotationY: 0 },
  ];
}

/** 静态回退锚点（供未拿到动态布局前的聚焦定位使用）。 */
export const DISTRICT_LAYOUT: readonly DistrictAnchor[] = computeDistrictLayout(21.7, 15.6);

export interface DeskPlacement {
  agent: AgentModel;
  position: [number, number, number];
  tier: number;
  scale: number;
}

export interface RoomPlacement {
  office: OfficeModel;
  center: [number, number, number];
  width: number;
  depth: number;
  desks: DeskPlacement[];
  hiddenDesks: number;
  skirtColor: string;
}

export interface LinkPlacement {
  link: LinkModel;
  from: [number, number, number];
  to: [number, number, number];
  elevated: boolean;
  officeId: string | null;
}

export interface FactoryLayout {
  rooms: RoomPlacement[];
  links: LinkPlacement[];
  hiddenOffices: number;
  /** 办公平层木地板的半宽 / 半深（含走廊、休息区、茶水间边距）。 */
  extent: { halfWidth: number; halfDepth: number };
  /** 紧贴当前平层外缘的五座基础设施锚点。 */
  districtAnchors: readonly DistrictAnchor[];
}

function deskColumns(count: number): number {
  return Math.max(1, Math.min(3, count));
}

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

export function placeRoom(office: OfficeModel, center: [number, number, number]): RoomPlacement {
  const budget = { left: MAX_DESKS_PER_OFFICE, hidden: 0 };
  const desks: DeskPlacement[] = [];
  const totalCount =
    (office.leader ? 1 : 0) +
    office.squads.reduce(
      (sum, sq) => sum + sq.agents.length + sq.agents.reduce((sub, ag) => sub + ag.children.reduce((c, ch) => c + ch.agents.length, 0), 0),
      0,
    );
  // 按真实工位数量自适应放大人物与办公桌比例：1–2 人紧凑饱满，多人团队自动收紧不拥挤。
  const baseScale = totalCount <= 1 ? 1.98 : totalCount <= 2 ? 1.66 : totalCount <= 4 ? 1.38 : 1.12;
  const hasMultiple = totalCount > 1;
  const startZ = hasMultiple ? -ROOM_DEPTH / 2 + 1.55 : -0.35;

  if (office.leader) {
    budget.left -= 1;
    desks.push({ agent: office.leader, position: [0, 0, startZ], tier: 0, scale: baseScale });
  }

  let cursor = startZ + (office.leader ? DESK_ROW_GAP : 0);
  for (const squad of office.squads) {
    const block = placeBlock(squad.agents, cursor, squad.tier, baseScale, budget);
    desks.push(...block.desks);
    if (squad.agents.length > 0) cursor = block.endZ + DESK_ROW_GAP;
  }

  for (const squad of office.squads) {
    for (const agent of squad.agents) {
      if (agent.children.length === 0) continue;
      for (const child of agent.children) {
        const block = placeBlock(child.agents, cursor, child.tier, baseScale * TIER2_SCALE, budget);
        desks.push(...block.desks);
        if (child.agents.length > 0) cursor = block.endZ + DESK_ROW_GAP * TIER2_SCALE;
      }
    }
  }

  const usedDepth = cursor - startZ;
  const availableZ = ROOM_DEPTH - 2.3;
  const squeezeZ = usedDepth > availableZ ? availableZ / usedDepth : 1;
  const maxAbsX = desks.reduce((max, item) => Math.max(max, Math.abs(item.position[0])), 0);
  const availableHalfX = ROOM_WIDTH / 2 - 1.5;
  const squeezeX = maxAbsX > availableHalfX ? availableHalfX / maxAbsX : 1;

  return {
    office,
    center,
    width: ROOM_WIDTH,
    depth: ROOM_DEPTH,
    desks: desks.map(desk => ({
      ...desk,
      position: [
        center[0] + desk.position[0] * squeezeX,
        0,
        center[2] + startZ + (desk.position[2] - startZ) * squeezeZ,
      ],
    })),
    hiddenDesks: budget.hidden,
    skirtColor: TONE_COLOR[office.tone as Tone] ?? TONE_COLOR.neutral,
  };
}

function gridShape(count: number): { cols: number; rows: number } {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count <= 4) return { cols: 2, rows: Math.ceil(count / 2) };
  if (count <= 9) return { cols: 3, rows: Math.ceil(count / 3) };
  return { cols: HALL_COLUMNS, rows: Math.ceil(count / HALL_COLUMNS) };
}

export function hallSlot(index: number, total = MAX_RENDERED_OFFICES): { center: [number, number, number] } {
  const { cols, rows } = gridShape(Math.max(1, total));
  const column = index % cols;
  const row = Math.floor(index / cols);
  const x = (column - (cols - 1) / 2) * HALL_GAP_X;
  const z = (row - (rows - 1) / 2) * HALL_GAP_Z - 1.8;
  return { center: [x, 0, z] };
}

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
      if (link.from === link.to) {
        const anchor = from?.position ?? room.center;
        out.push({
          link,
          from: [anchor[0], 1.2, anchor[2]],
          to: [anchor[0] + 1.2, 1.2, anchor[2] - 0.9],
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
        from: [a[0], sameRoom ? 0.16 : 1.8, a[2]],
        to: [b[0], sameRoom ? 0.16 : 1.8, b[2]],
        elevated: !sameRoom,
        officeId: sameRoom ? room.office.id : null,
      });
    }
  }
  return out;
}

export function buildFactoryLayout(offices: readonly OfficeModel[], hidden: number): FactoryLayout {
  const visible = offices.slice(0, MAX_RENDERED_OFFICES);
  const count = visible.length;
  const rooms = visible.map((office, index) => {
    const slot = hallSlot(index, count);
    return placeRoom(office, slot.center);
  });

  const { cols, rows } = gridShape(Math.max(4, count));
  const contentW = (cols - 1) * HALL_GAP_X + ROOM_WIDTH;
  const contentD = (rows - 1) * HALL_GAP_Z + ROOM_DEPTH;
  // 留出左/右/后墙走廊以及前侧休息区与茶水间空间，同时保持紧凑饱满
  const halfWidth = Math.max(17.2, contentW / 2 + 5.2);
  const halfDepth = Math.max(13.8, contentD / 2 + 6.0);

  return {
    rooms,
    links: placeLinks(rooms),
    hiddenOffices: hidden + Math.max(0, offices.length - MAX_RENDERED_OFFICES),
    extent: { halfWidth, halfDepth },
    districtAnchors: computeDistrictLayout(halfWidth, halfDepth),
  };
}
