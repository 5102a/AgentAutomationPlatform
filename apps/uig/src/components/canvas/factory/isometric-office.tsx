import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Crown } from 'lucide-react';
import type { DistrictId, DistrictModel, FigureMood, OfficeModel } from '../../../lib/projection.ts';
import { TASK_STATUS_LABELS } from '../../../lib/projection.ts';
import type { WallMetrics } from './textures.ts';

/**
 * 固定斜俯视角 · 超清零锯齿 2.5D 流程阶段办公工作台（纯 HiDPI 2D Canvas + 原生 HTML 名牌层）。
 *
 * 设计原则（完全对齐参考图质感与 AAP 真实业务）：
 * 1. **固定斜俯视角、全屏铺满**：不可旋转/翻转，始终以黄金 2:1 等轴测视角完整铺满画布，零浪费黑边；
 * 2. **零锯齿超高清 + 0% 空闲 GPU**：以 `Math.max(2, devicePixelRatio)` 超采样矢量渲染，
 *    仅在数据、尺寸、悬停或运行中打字态变化时绘制，完全不加载 Three.js / WebGL；
 * 3. **固定 6 大流程阶段工位区**：主控编排室 → 分诊调度部 → 代码研发部 → 交叉评审部 → 验收预览部 → 发布交付部，
 *    每个固定区域内部实时并行展示该阶段下的真实任务与 Agent（1–3 个并行工位，多出以角标标明，绝不虚构数据）。
 */

export type StageZoneId = 'orchestrate' | 'triage' | 'build' | 'review' | 'accept' | 'deliver';

export interface StageAgentSlot {
  readonly id: string;
  readonly office: OfficeModel | null;
  readonly label: string;
  readonly statusText: string;
  readonly mood: FigureMood;
  readonly tone: 'running' | 'attention' | 'ready' | 'danger' | 'neutral';
  readonly isLeader: boolean;
  readonly hairColor: string;
  readonly shirtColor: string;
  readonly u: number;
  readonly v: number;
}

export type StageStatusFilter = 'all' | 'running' | 'review' | 'queued' | 'failed';

export interface StageZoneSpec {
  readonly id: StageZoneId;
  readonly stepBadge: string;
  readonly title: string;
  readonly subtitle: string;
  readonly districtId: DistrictId;
  readonly glassEnclosed?: boolean;
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  readonly rugFill: string;
  readonly rugBorder: string;
  readonly accent: string;
  readonly defaultHair: string;
  readonly defaultShirt: string;
}

export interface StageZoneModel {
  readonly spec: StageZoneSpec;
  readonly offices: readonly OfficeModel[];
  readonly slots: readonly StageAgentSlot[];
  readonly extraCount: number;
  readonly runningCount: number;
}

export interface IsometricOfficeProps {
  readonly offices: readonly OfficeModel[];
  readonly districts: readonly DistrictModel[];
  readonly metrics: WallMetrics;
  readonly selectedId: string | null;
  readonly viewMode: 'panorama' | 'follow';
  readonly statusFilter: StageStatusFilter;
  readonly showFlowLines: boolean;
  readonly zoomScale: number;
  readonly sidebarOpen: boolean;
  readonly onSelectOffice: (office: OfficeModel) => void;
  readonly onSelectDistrict: (district: DistrictModel) => void;
  readonly onClearSelection: () => void;
}

/** 世界逻辑尺寸（W=沿后墙向右下方，D=沿左墙向左下方）。 */
const WORLD_W = 14.2;
const WORLD_D = 10.6;
const WALL_H = 2.68;
const FLOOR_THICK = 0.46;
const ISO_COS = 0.885;
const ISO_SIN = 0.455;

/** 6 个固定拟人组织职能区（序号 + 部门名 + 语义职责，连成完整 AAP 流程流向）。 */
const STAGE_ZONES: readonly StageZoneSpec[] = [
  {
    id: 'orchestrate',
    stepBadge: '①',
    title: '主控编排室',
    subtitle: '定目标 · 拆计划',
    districtId: 'dispatch',
    glassEnclosed: true,
    u0: 0.75,
    u1: 4.55,
    v0: 0.6,
    v1: 3.55,
    rugFill: '#284B7E',
    rugBorder: '#4E82C6',
    accent: '#5FE6FF',
    defaultHair: '#2F6CD4',
    defaultShirt: '#3E7BE6',
  },
  {
    id: 'triage',
    stepBadge: '②',
    title: '分诊调度部',
    subtitle: '派队列 · 控并发',
    districtId: 'pg',
    u0: 1.0,
    u1: 4.35,
    v0: 4.05,
    v1: 6.75,
    rugFill: '#245F5A',
    rugBorder: '#469C91',
    accent: '#2FDDA0',
    defaultHair: '#259B69',
    defaultShirt: '#36B87F',
  },
  {
    id: 'build',
    stepBadge: '③',
    title: '代码研发部',
    subtitle: '并行写码 · 造产物',
    districtId: 'workshop',
    u0: 5.25,
    u1: 8.8,
    v0: 1.0,
    v1: 3.8,
    rugFill: '#276191',
    rugBorder: '#4F9AD4',
    accent: '#38D3FF',
    defaultHair: '#E5A935',
    defaultShirt: '#F0BC4D',
  },
  {
    id: 'review',
    stepBadge: '④',
    title: '交叉评审部',
    subtitle: '查红线 · 验逻辑',
    districtId: 'gates',
    u0: 4.85,
    u1: 8.2,
    v0: 4.25,
    v1: 6.95,
    rugFill: '#854B45',
    rugBorder: '#BA756D',
    accent: '#FF9E7D',
    defaultHair: '#D96432',
    defaultShirt: '#E67A45',
  },
  {
    id: 'accept',
    stepBadge: '⑤',
    title: '验收预览部',
    subtitle: '起沙箱 · 待拍板',
    districtId: 'preview',
    u0: 8.5,
    u1: 11.85,
    v0: 3.9,
    v1: 6.45,
    rugFill: '#5E4086',
    rugBorder: '#9470C2',
    accent: '#B894FF',
    defaultHair: '#8C52E0',
    defaultShirt: '#A168F0',
  },
  {
    id: 'deliver',
    stepBadge: '⑥',
    title: '发布交付部',
    subtitle: '打包 · 上线 · 回滚',
    districtId: 'gates',
    u0: 9.45,
    u1: 12.95,
    v0: 1.05,
    v1: 3.8,
    rugFill: '#856B34',
    rugBorder: '#BC9D55',
    accent: '#FFC45C',
    defaultHair: '#D44D85',
    defaultShirt: '#E3669A',
  },
];

/** 部门之间的业务流转主干连线（①→②→③→④→⑤→⑥）。 */
const STAGE_FLOW_LINKS: ReadonlyArray<readonly [StageZoneId, StageZoneId]> = [
  ['orchestrate', 'triage'],
  ['triage', 'build'],
  ['build', 'review'],
  ['review', 'accept'],
  ['accept', 'deliver'],
];

const AGENT_SWATCHES: ReadonlyArray<{ hair: string; shirt: string }> = [
  { hair: '#259B69', shirt: '#36B87F' },
  { hair: '#E5A935', shirt: '#F0BC4D' },
  { hair: '#8C52E0', shirt: '#A168F0' },
  { hair: '#D96432', shirt: '#E67A45' },
  { hair: '#2F6CD4', shirt: '#3E7BE6' },
  { hair: '#D44D85', shirt: '#E3669A' },
];

/** 把真实任务归类到 6 个固定流程阶段工位区。 */
function classifyOfficeStage(office: OfficeModel): StageZoneId {
  const wf = office.workflow.toLowerCase();
  if (office.isTeam || wf.includes('lead-orchestrate')) return 'orchestrate';
  if (office.status === 'queued') return 'triage';
  if (office.status === 'review') return 'accept';
  if (wf.includes('code-review') || office.title.includes('交叉评审') || office.title.includes('评审')) {
    return 'review';
  }
  if (office.status === 'running' || wf.includes('code-worktree') || wf.includes('tournament')) {
    return 'build';
  }
  if (office.status === 'delivered') return 'deliver';
  if (office.status === 'failed' || office.status === 'rejected') return 'build';
  return 'deliver';
}

function shortAgentLabel(title: string, fallback: string): string {
  const cleaned = title
    .replace(/^v\d+\s*/i, '')
    .replace(/^(Wave\s*\d+|视觉验收|端到端闭环验证|交叉评审\s*\d+\/\d+)[:：\s-]*/i, '')
    .trim();
  const text = cleaned || title || fallback;
  return text.length > 9 ? `${text.slice(0, 8)}…` : text;
}

function officeTone(status: OfficeModel['status']): StageAgentSlot['tone'] {
  switch (status) {
    case 'running':
      return 'running';
    case 'review':
      return 'attention';
    case 'delivered':
      return 'ready';
    case 'failed':
    case 'rejected':
      return 'danger';
    default:
      return 'neutral';
  }
}

function buildStageZones(offices: readonly OfficeModel[]): StageZoneModel[] {
  const buckets = new Map<StageZoneId, OfficeModel[]>();
  for (const spec of STAGE_ZONES) buckets.set(spec.id, []);

  for (const office of offices) {
    const zoneId = classifyOfficeStage(office);
    buckets.get(zoneId)!.push(office);
  }

  return STAGE_ZONES.map((spec, zoneIndex) => {
    const list = buckets.get(spec.id)!;
    // 运行中 / 待验收优先排在前面，其次按更新时间倒序
    const sorted = [...list].sort((a, b) => {
      const rank = (s: OfficeModel['status']) =>
        s === 'running' ? 0 : s === 'review' ? 1 : s === 'queued' ? 2 : s === 'delivered' ? 3 : 4;
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const maxVisible = spec.glassEnclosed ? 2 : 3;
    const shown = sorted.slice(0, maxVisible);
    const extraCount = Math.max(0, sorted.length - shown.length);
    const runningCount = sorted.filter(o => o.status === 'running').length;

    // 靠后排布工位，给地毯最前缘留出充足空白放两行贴地文字（零遮挡）。
    const midU = (spec.u0 + spec.u1) / 2;
    const midV = spec.v0 + (spec.v1 - spec.v0) * 0.37;
    const slots: StageAgentSlot[] = [];

    if (shown.length === 0) {
      // 该阶段当前无工单：坐一位待命值守 Agent（诚实标「待命」，绝不伪装成运行中）
      slots.push({
        id: `standby:${spec.id}`,
        office: null,
        label: spec.title.replace(/(部|室)$/, ''),
        statusText: '待命',
        mood: 'idle',
        tone: 'neutral',
        isLeader: Boolean(spec.glassEnclosed),
        hairColor: spec.defaultHair,
        shirtColor: spec.defaultShirt,
        u: midU,
        v: midV,
      });
    } else if (shown.length === 1) {
      const office = shown[0]!;
      const leadMember = office.leader ?? office.members[0];
      slots.push({
        id: office.id,
        office,
        label: shortAgentLabel(office.title, spec.title),
        statusText: TASK_STATUS_LABELS[office.status],
        mood: leadMember?.mood ?? (office.status === 'delivered' ? 'celebrate' : 'idle'),
        tone: officeTone(office.status),
        isLeader: office.isTeam || Boolean(spec.glassEnclosed),
        hairColor: spec.defaultHair,
        shirtColor: spec.defaultShirt,
        u: midU,
        v: midV,
      });
    } else {
      // 2–3 个并行工位：在同一固定地毯后半区整齐错落并排展示，留空前缘文字区
      const offsets: ReadonlyArray<[number, number]> =
        shown.length === 2
          ? [
              [-0.82, -0.14],
              [0.82, 0.14],
            ]
          : [
              [-0.9, -0.24],
              [0.9, -0.16],
              [0.0, 0.28],
            ];
      shown.forEach((office, idx) => {
        const swatch = idx === 0
          ? { hair: spec.defaultHair, shirt: spec.defaultShirt }
          : AGENT_SWATCHES[(zoneIndex + idx) % AGENT_SWATCHES.length]!;
        const leadMember = office.leader ?? office.members[0];
        const [du, dv] = offsets[idx]!;
        slots.push({
          id: office.id,
          office,
          label: shortAgentLabel(office.title, spec.title),
          statusText: TASK_STATUS_LABELS[office.status],
          mood: leadMember?.mood ?? (office.status === 'delivered' ? 'celebrate' : 'idle'),
          tone: officeTone(office.status),
          isLeader: idx === 0 && (office.isTeam || Boolean(spec.glassEnclosed)),
          hairColor: swatch.hair,
          shirtColor: swatch.shirt,
          u: midU + du,
          v: midV + dv,
        });
      });
    }

    return {
      spec,
      offices: sorted,
      slots,
      extraCount,
      runningCount,
    };
  });
}

/* ==========================================================================
   等轴测 2D 高清矢量绘制原语（全部纯 Canvas2D，零 WebGL / 零锯齿）
   ========================================================================== */

interface Projector {
  unit: number;
  originX: number;
  originY: number;
  p: (u: number, v: number, z?: number) => [number, number];
}

function makeProjector(
  viewW: number,
  viewH: number,
  rightInset: number,
  zoom: number,
  focusUV: [number, number] | null,
): Projector {
  const usableW = Math.max(360, viewW - rightInset);
  const usableH = Math.max(320, viewH);

  // 整座建筑在等轴测平面里的理论跨度
  const minXNorm = -WORLD_D * ISO_COS;
  const maxXNorm = WORLD_W * ISO_COS;
  const minYNorm = -WALL_H - 0.12;
  const maxYNorm = (WORLD_W + WORLD_D) * ISO_SIN + FLOOR_THICK + 0.12;
  const spanX = maxXNorm - minXNorm;
  const spanY = maxYNorm - minYNorm;

  const baseUnit = Math.min((usableW * 0.96) / spanX, (usableH * 0.94) / spanY);
  const unit = baseUnit * zoom;

  let originX = usableW / 2 - ((minXNorm + maxXNorm) / 2) * unit;
  let originY = usableH / 2 - ((minYNorm + maxYNorm) / 2) * unit;

  if (focusUV) {
    const [fu, fv] = focusUV;
    const fx = (fu - fv) * ISO_COS * unit;
    const fy = (fu + fv) * ISO_SIN * unit - 0.45 * unit;
    originX = usableW / 2 - fx;
    originY = usableH / 2 - fy;
  }

  return {
    unit,
    originX,
    originY,
    p: (u: number, v: number, z = 0) => [
      originX + (u - v) * ISO_COS * unit,
      originY + (u + v) * ISO_SIN * unit - z * unit,
    ],
  };
}

function poly(ctx: CanvasRenderingContext2D, pts: ReadonlyArray<[number, number]>, fill?: string | CanvasGradient, stroke?: string, lineWidth = 1): void {
  if (pts.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i]![0], pts[i]![1]);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }
}

/** 绘制等轴测长方体（顶面 + 右前侧 + 左前侧，自动带立体明暗面）。 */
function drawIsoBox(
  ctx: CanvasRenderingContext2D,
  proj: Projector,
  u0: number,
  v0: number,
  z0: number,
  du: number,
  dv: number,
  dz: number,
  topColor: string,
  leftColor: string,
  rightColor: string,
  outline?: string,
): void {
  const u1 = u0 + du;
  const v1 = v0 + dv;
  const z1 = z0 + dz;

  // 左前侧（v = v1 朝左下，面向观众左前方）
  poly(
    ctx,
    [proj.p(u0, v1, z0), proj.p(u1, v1, z0), proj.p(u1, v1, z1), proj.p(u0, v1, z1)],
    leftColor,
    outline,
    0.75,
  );
  // 右前侧（u = u1 朝右下，面向观众右前方）
  poly(
    ctx,
    [proj.p(u1, v0, z0), proj.p(u1, v1, z0), proj.p(u1, v1, z1), proj.p(u1, v0, z1)],
    rightColor,
    outline,
    0.75,
  );
  // 顶面（z = z1）
  poly(
    ctx,
    [proj.p(u0, v0, z1), proj.p(u1, v0, z1), proj.p(u1, v1, z1), proj.p(u0, v1, z1)],
    topColor,
    outline,
    0.75,
  );
}

/** 在等轴测地板平面上按透视斜切印字（与参考图地毯前侧文字完全贴合）。 */
function drawIsoFloorText(
  ctx: CanvasRenderingContext2D,
  proj: Projector,
  u: number,
  v: number,
  text: string,
  color: string,
  sizeUnits = 0.34,
  z = 0.02,
): void {
  const [x, y] = proj.p(u, v, z);
  const pxSize = Math.max(10, sizeUnits * proj.unit);
  ctx.save();
  ctx.translate(x, y);
  // 沿 u 轴向右下方倾斜、沿 v 轴向左下方倾斜，贴合等轴测地板平面
  ctx.transform(ISO_COS, ISO_SIN, -ISO_COS, ISO_SIN, 0, 0);
  ctx.font = `700 ${pxSize}px "Microsoft YaHei UI", "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(6, 12, 22, 0.38)';
  ctx.fillText(text, 0.8, 1.0);
  ctx.fillStyle = color;
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

/** 绘制柔和的落地暖光径向光晕。 */
function drawWarmGlow(ctx: CanvasRenderingContext2D, proj: Projector, u: number, v: number, radiusUnits: number, intensity = 0.24): void {
  const [cx, cy] = proj.p(u, v, 0.02);
  const rx = radiusUnits * proj.unit * 1.1;
  const ry = radiusUnits * proj.unit * 0.62;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  g.addColorStop(0, `rgba(255, 224, 152, ${intensity})`);
  g.addColorStop(0.55, `rgba(255, 200, 118, ${intensity * 0.4})`);
  g.addColorStop(1, 'rgba(255, 200, 118, 0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(0, 0, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** 暖橡木地板 + 错缝木板纹理 + 厚实立体侧边剖面。 */
function drawFloorAndWalls(ctx: CanvasRenderingContext2D, proj: Projector, metrics: WallMetrics): void {
  const u = proj.unit;

  // 地板外围柔和落影
  ctx.save();
  ctx.filter = 'blur(14px)';
  poly(
    ctx,
    [
      proj.p(0, 0, -FLOOR_THICK - 0.15),
      proj.p(WORLD_W, 0, -FLOOR_THICK - 0.15),
      proj.p(WORLD_W, WORLD_D, -FLOOR_THICK - 0.15),
      proj.p(0, WORLD_D, -FLOOR_THICK - 0.15),
    ],
    'rgba(2, 6, 14, 0.65)',
  );
  ctx.restore();

  // 地板侧边厚剖面（左前边 + 右前边）
  poly(
    ctx,
    [proj.p(0, WORLD_D, -FLOOR_THICK), proj.p(WORLD_W, WORLD_D, -FLOOR_THICK), proj.p(WORLD_W, WORLD_D, 0), proj.p(0, WORLD_D, 0)],
    '#8B5B33',
  );
  poly(
    ctx,
    [proj.p(WORLD_W, 0, -FLOOR_THICK), proj.p(WORLD_W, WORLD_D, -FLOOR_THICK), proj.p(WORLD_W, WORLD_D, 0), proj.p(WORLD_W, 0, 0)],
    '#6B4223',
  );

  // 主暖橡木地板底面渐变
  const [pTopX, pTopY] = proj.p(0, 0, 0);
  const [pBotX, pBotY] = proj.p(WORLD_W, WORLD_D, 0);
  const woodGrad = ctx.createLinearGradient(pTopX, pTopY, pBotX, pBotY);
  woodGrad.addColorStop(0, '#D7A06A');
  woodGrad.addColorStop(0.5, '#C98F58');
  woodGrad.addColorStop(1, '#B87C46');
  poly(ctx, [proj.p(0, 0, 0), proj.p(WORLD_W, 0, 0), proj.p(WORLD_W, WORLD_D, 0), proj.p(0, WORLD_D, 0)], woodGrad);

  // 细腻拼花木板缝与微明度色差（裁剪在地板区域内）
  ctx.save();
  ctx.beginPath();
  const fPts = [proj.p(0, 0, 0), proj.p(WORLD_W, 0, 0), proj.p(WORLD_W, WORLD_D, 0), proj.p(0, WORLD_D, 0)];
  ctx.moveTo(fPts[0]![0], fPts[0]![1]);
  fPts.slice(1).forEach(pt => ctx.lineTo(pt[0], pt[1]));
  ctx.closePath();
  ctx.clip();

  const plankW = 0.52;
  const plankLen = 2.1;
  for (let row = 0; row * plankW < WORLD_D; row += 1) {
    const v0 = row * plankW;
    const v1 = Math.min(WORLD_D, v0 + plankW);
    const stagger = (row % 3) * 0.7;
    for (let seg = -1; seg * plankLen < WORLD_W + 1; seg += 1) {
      const u0 = Math.max(0, seg * plankLen + stagger);
      const u1 = Math.min(WORLD_W, u0 + plankLen);
      if (u1 <= u0) continue;
      const toneSeed = (row * 17 + seg * 31) & 7;
      if (toneSeed === 0 || toneSeed === 3) {
        poly(ctx, [proj.p(u0, v0), proj.p(u1, v0), proj.p(u1, v1), proj.p(u0, v1)], 'rgba(255, 232, 198, 0.055)');
      } else if (toneSeed === 2 || toneSeed === 6) {
        poly(ctx, [proj.p(u0, v0), proj.p(u1, v0), proj.p(u1, v1), proj.p(u0, v1)], 'rgba(92, 52, 22, 0.06)');
      }
      ctx.beginPath();
      const [sx, sy] = proj.p(u1, v0);
      const [ex, ey] = proj.p(u1, v1);
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.strokeStyle = 'rgba(116, 72, 36, 0.16)';
      ctx.lineWidth = Math.max(0.6, u * 0.014);
      ctx.stroke();
    }
    ctx.beginPath();
    const [lx, ly] = proj.p(0, v1);
    const [rx, ry] = proj.p(WORLD_W, v1);
    ctx.moveTo(lx, ly);
    ctx.lineTo(rx, ry);
    ctx.strokeStyle = 'rgba(112, 68, 32, 0.22)';
    ctx.lineWidth = Math.max(0.7, u * 0.016);
    ctx.stroke();
  }
  ctx.restore();

  // ---- L 型后墙（v = 0）与左墙（u = 0）----
  const wt = 0.34;
  // 左墙外厚度顶面与内墙面
  poly(ctx, [proj.p(-wt, -wt, WALL_H), proj.p(0, 0, WALL_H), proj.p(0, WORLD_D, WALL_H), proj.p(-wt, WORLD_D, WALL_H)], '#344763');
  poly(ctx, [proj.p(-wt, WORLD_D, -FLOOR_THICK), proj.p(0, WORLD_D, -FLOOR_THICK), proj.p(0, WORLD_D, WALL_H), proj.p(-wt, WORLD_D, WALL_H)], '#1F2C41');
  const leftWallGrad = ctx.createLinearGradient(...proj.p(0, 0, WALL_H), ...proj.p(0, WORLD_D, 0));
  leftWallGrad.addColorStop(0, '#2C3D57');
  leftWallGrad.addColorStop(1, '#213047');
  poly(ctx, [proj.p(0, 0, 0), proj.p(0, WORLD_D, 0), proj.p(0, WORLD_D, WALL_H), proj.p(0, 0, WALL_H)], leftWallGrad);
  // 左墙踢脚线
  poly(ctx, [proj.p(0, 0, 0), proj.p(0, WORLD_D, 0), proj.p(0, WORLD_D, 0.16), proj.p(0, 0, 0.16)], '#584435');

  // 后墙外厚度顶面、右端切面与内墙面
  poly(ctx, [proj.p(-wt, -wt, WALL_H), proj.p(WORLD_W, -wt, WALL_H), proj.p(WORLD_W, 0, WALL_H), proj.p(0, 0, WALL_H)], '#3A4F6D');
  poly(ctx, [proj.p(WORLD_W, -wt, -FLOOR_THICK), proj.p(WORLD_W, 0, -FLOOR_THICK), proj.p(WORLD_W, 0, WALL_H), proj.p(WORLD_W, -wt, WALL_H)], '#1B273A');
  const backWallGrad = ctx.createLinearGradient(...proj.p(0, 0, WALL_H), ...proj.p(WORLD_W, 0, 0));
  backWallGrad.addColorStop(0, '#25354D');
  backWallGrad.addColorStop(1, '#1A283C');
  poly(ctx, [proj.p(0, 0, 0), proj.p(WORLD_W, 0, 0), proj.p(WORLD_W, 0, WALL_H), proj.p(0, 0, WALL_H)], backWallGrad);
  // 后墙踢脚线
  poly(ctx, [proj.p(0, 0, 0), proj.p(WORLD_W, 0, 0), proj.p(WORLD_W, 0, 0.16), proj.p(0, 0, 0.16)], '#4D3B2E');

  // ---- 后墙左段：全景城市夜景落地大窗（u: 0.7..5.4, z: 0.36..2.38）----
  drawNightWindow(ctx, proj, 0.75, 5.35, 0.36, 2.38, 4);
  // ---- 后墙右端窄夜景窗（u: 12.85..13.75）----
  drawNightWindow(ctx, proj, 12.85, 13.75, 0.4, 2.32, 1);

  // ---- 后墙中右段：4 块实时数据监控大屏（消费真实 WallMetrics）----
  drawMonitorWall(ctx, proj, metrics);

  // ---- 左墙装饰挂画（v: 2.85..4.15, z: 1.25..2.22）----
  poly(ctx, [proj.p(0.03, 2.95, 1.22), proj.p(0.03, 4.1, 1.22), proj.p(0.03, 4.1, 2.18), proj.p(0.03, 2.95, 2.18)], '#D6C0A1', '#7A6247', 1);
  poly(ctx, [proj.p(0.04, 3.04, 1.3), proj.p(0.04, 4.01, 1.3), proj.p(0.04, 4.01, 2.1), proj.p(0.04, 3.04, 2.1)], '#E69A58');
  poly(ctx, [proj.p(0.045, 3.04, 1.72), proj.p(0.045, 4.01, 1.72), proj.p(0.045, 4.01, 2.1), proj.p(0.045, 3.04, 2.1)], '#5A92BF');
}

function drawNightWindow(ctx: CanvasRenderingContext2D, proj: Projector, u0: number, u1: number, z0: number, z1: number, panes: number): void {
  const skyGrad = ctx.createLinearGradient(...proj.p(u0, 0.02, z1), ...proj.p(u0, 0.02, z0));
  skyGrad.addColorStop(0, '#5A89BA');
  skyGrad.addColorStop(0.55, '#8DB6DE');
  skyGrad.addColorStop(1, '#3B5C87');
  poly(ctx, [proj.p(u0, 0.02, z0), proj.p(u1, 0.02, z0), proj.p(u1, 0.02, z1), proj.p(u0, 0.02, z1)], skyGrad, '#172233', 2);

  // 城市高楼剪影 + 细小窗灯
  const bCount = panes * 3;
  const step = (u1 - u0) / bCount;
  for (let i = 0; i < bCount; i += 1) {
    const bu0 = u0 + i * step + 0.03;
    const bu1 = bu0 + step - 0.06;
    const h = 0.55 + ((i * 7 + 3) % 5) * 0.24;
    const bz1 = Math.min(z1 - 0.14, z0 + h);
    poly(ctx, [proj.p(bu0, 0.025, z0), proj.p(bu1, 0.025, z0), proj.p(bu1, 0.025, bz1), proj.p(bu0, 0.025, bz1)], i % 2 === 0 ? '#2C4263' : '#3C5982');
    // 窗灯微粒
    for (let wz = z0 + 0.18; wz < bz1 - 0.08; wz += 0.22) {
      const [wx, wy] = proj.p((bu0 + bu1) / 2, 0.03, wz);
      ctx.fillStyle = (i + Math.round(wz * 10)) % 3 === 0 ? 'rgba(255, 228, 150, 0.7)' : 'rgba(190, 232, 255, 0.55)';
      ctx.fillRect(wx - 1.5, wy - 1.2, 3, 2.2);
    }
  }

  // 细铝窗格栅
  ctx.strokeStyle = '#182436';
  ctx.lineWidth = Math.max(1.2, proj.unit * 0.04);
  for (let p = 1; p < panes; p += 1) {
    const pu = u0 + ((u1 - u0) * p) / panes;
    ctx.beginPath();
    ctx.moveTo(...proj.p(pu, 0.03, z0));
    ctx.lineTo(...proj.p(pu, 0.03, z1));
    ctx.stroke();
  }
  const midZ = z0 + (z1 - z0) * 0.42;
  ctx.beginPath();
  ctx.moveTo(...proj.p(u0, 0.03, midZ));
  ctx.lineTo(...proj.p(u1, 0.03, midZ));
  ctx.stroke();
}

function drawMonitorWall(ctx: CanvasRenderingContext2D, proj: Projector, metrics: WallMetrics): void {
  const total = Math.max(1, metrics.running + metrics.review + metrics.queued + metrics.delivered + metrics.failed);
  const screens = [
    { u0: 6.1, u1: 7.55, kind: 'line' as const },
    { u0: 7.75, u1: 9.2, kind: 'bar' as const },
    { u0: 9.4, u1: 10.85, kind: 'donut' as const },
    { u0: 11.05, u1: 12.45, kind: 'list' as const },
  ];

  for (const s of screens) {
    // 屏幕外框与暗底
    poly(ctx, [proj.p(s.u0 - 0.06, 0.03, 0.96), proj.p(s.u1 + 0.06, 0.03, 0.96), proj.p(s.u1 + 0.06, 0.03, 2.12), proj.p(s.u0 - 0.06, 0.03, 2.12)], '#111C2D', '#2D4768', 1);
    poly(ctx, [proj.p(s.u0, 0.04, 1.02), proj.p(s.u1, 0.04, 1.02), proj.p(s.u1, 0.04, 2.06), proj.p(s.u0, 0.04, 2.06)], '#0B1626');

    if (s.kind === 'line') {
      const ratios = [
        0.25 + (metrics.queued / total) * 0.6,
        0.35 + (metrics.running / total) * 0.6,
        0.4 + (metrics.review / total) * 0.55,
        0.3 + (metrics.delivered / total) * 0.65,
        0.5 + ((metrics.delivered + metrics.running) / total) * 0.45,
      ];
      ctx.beginPath();
      ratios.forEach((r, i) => {
        const pu = s.u0 + 0.14 + ((s.u1 - s.u0 - 0.28) * i) / (ratios.length - 1);
        const pz = 1.15 + r * 0.72;
        const [x, y] = proj.p(pu, 0.05, pz);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#38D3FF';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    } else if (s.kind === 'bar') {
      const vals = [
        { v: metrics.running, c: '#38D3FF' },
        { v: metrics.review, c: '#FFC45C' },
        { v: metrics.delivered, c: '#2FDDA0' },
        { v: metrics.failed, c: '#FF6A76' },
        { v: metrics.queued, c: '#8E9FB8' },
      ];
      const maxV = Math.max(1, ...vals.map(item => item.v));
      vals.forEach((item, i) => {
        const bu0 = s.u0 + 0.14 + i * 0.24;
        const bh = 0.14 + (item.v / maxV) * 0.68;
        poly(ctx, [proj.p(bu0, 0.05, 1.12), proj.p(bu0 + 0.14, 0.05, 1.12), proj.p(bu0 + 0.14, 0.05, 1.12 + bh), proj.p(bu0, 0.05, 1.12 + bh)], item.c);
      });
    } else if (s.kind === 'donut') {
      const [cx, cy] = proj.p((s.u0 + s.u1) / 2 - 0.22, 0.05, 1.54);
      const r = proj.unit * 0.24;
      const segs = [
        { v: Math.max(0.2, metrics.delivered), c: '#2FDDA0' },
        { v: Math.max(0.15, metrics.review), c: '#FFC45C' },
        { v: Math.max(0.15, metrics.failed), c: '#FF6A76' },
        { v: Math.max(0.15, metrics.running + metrics.queued), c: '#38D3FF' },
      ];
      const sum = segs.reduce((a, b) => a + b.v, 0);
      let angle = -Math.PI / 2;
      for (const seg of segs) {
        const sweep = (seg.v / sum) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(cx, cy, r, angle, angle + sweep);
        ctx.strokeStyle = seg.c;
        ctx.lineWidth = Math.max(3, proj.unit * 0.075);
        ctx.stroke();
        angle += sweep;
      }
      // 右侧图例短条
      [0, 1, 2].forEach(i => {
        const lz = 1.72 - i * 0.22;
        poly(ctx, [proj.p(s.u0 + 0.88, 0.05, lz), proj.p(s.u1 - 0.12, 0.05, lz), proj.p(s.u1 - 0.12, 0.05, lz + 0.07), proj.p(s.u0 + 0.88, 0.05, lz + 0.07)], ['#2FDDA0', '#38D3FF', '#FFC45C'][i]!);
      });
    } else {
      [0, 1, 2, 3].forEach(i => {
        const lz = 1.82 - i * 0.22;
        const len = 0.65 + ((i * 3 + 1) % 3) * 0.18;
        poly(ctx, [proj.p(s.u0 + 0.14, 0.05, lz), proj.p(s.u0 + 0.14 + len, 0.05, lz), proj.p(s.u0 + 0.14 + len, 0.05, lz + 0.08), proj.p(s.u0 + 0.14, 0.05, lz + 0.08)], i === 0 ? '#38D3FF' : '#4E739E');
      });
    }
  }
}

/** 实木书柜（带彩色体素书本，沿左墙摆放）。 */
function drawBookshelf(ctx: CanvasRenderingContext2D, proj: Projector, u0: number, v0: number, dv = 1.35, h = 1.55): void {
  drawIsoBox(ctx, proj, u0, v0, 0, 0.42, dv, h, '#8D613D', '#6D472A', '#56361D', 'rgba(20,12,6,0.35)');
  const books = ['#D95B5B', '#4B8ED9', '#E6B84C', '#4EA874', '#9A6CE8'];
  const layers = h > 1.2 ? [0.35, 0.78, 1.18] : [0.32, 0.68];
  layers.forEach((z, lIdx) => {
    poly(ctx, [proj.p(u0 + 0.425, v0 + 0.08, z), proj.p(u0 + 0.425, v0 + dv - 0.08, z), proj.p(u0 + 0.425, v0 + dv - 0.08, z + 0.28), proj.p(u0 + 0.425, v0 + 0.08, z + 0.28)], '#3F2715');
    const step = (dv - 0.22) / books.length;
    books.forEach((col, i) => {
      const bv0 = v0 + 0.11 + i * step;
      const bh = 0.18 + ((i + lIdx) % 2) * 0.06;
      poly(ctx, [proj.p(u0 + 0.43, bv0, z + 0.02), proj.p(u0 + 0.43, bv0 + step * 0.72, z + 0.02), proj.p(u0 + 0.43, bv0 + step * 0.72, z + 0.02 + bh), proj.p(u0 + 0.43, bv0, z + 0.02 + bh)], col);
    });
  });
}

/** 分层体素盆栽绿植。 */
function drawPlant(ctx: CanvasRenderingContext2D, proj: Projector, u: number, v: number, z = 0, s = 1): void {
  const [bx, by] = proj.p(u, v, z);
  const sc = proj.unit * s;
  // 投影
  ctx.fillStyle = 'rgba(18, 14, 10, 0.22)';
  ctx.beginPath();
  ctx.ellipse(bx, by + sc * 0.03, sc * 0.3, sc * 0.16, 0, 0, Math.PI * 2);
  ctx.fill();
  // 陶土花盆
  drawIsoBox(ctx, proj, u - 0.18 * s, v - 0.18 * s, z, 0.36 * s, 0.36 * s, 0.36 * s, '#634632', '#B9784F', '#965C38');
  // 三层体素绿叶簇
  drawIsoBox(ctx, proj, u - 0.32 * s, v - 0.32 * s, z + 0.36 * s, 0.64 * s, 0.64 * s, 0.28 * s, '#52A95F', '#398047', '#2D6839');
  drawIsoBox(ctx, proj, u - 0.24 * s, v - 0.22 * s, z + 0.62 * s, 0.48 * s, 0.48 * s, 0.24 * s, '#64BF70', '#459652', '#357A41');
  drawIsoBox(ctx, proj, u - 0.14 * s, v - 0.14 * s, z + 0.84 * s, 0.28 * s, 0.28 * s, 0.18 * s, '#7CD686', '#56AB62', '#428D4E');
}

/** 暖光落地灯（带柔和暖光晕）。 */
function drawFloorLamp(ctx: CanvasRenderingContext2D, proj: Projector, u: number, v: number, tall = 1.65): void {
  drawWarmGlow(ctx, proj, u, v, 1.55, 0.26);
  const [bx, by] = proj.p(u, v, 0);
  const [tx, ty] = proj.p(u, v, tall);
  ctx.fillStyle = '#394558';
  ctx.beginPath();
  ctx.ellipse(bx, by, proj.unit * 0.2, proj.unit * 0.11, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#7E6B55';
  ctx.lineWidth = Math.max(1.5, proj.unit * 0.045);
  ctx.beginPath();
  ctx.moveTo(bx, by);
  ctx.lineTo(tx, ty);
  ctx.stroke();
  // 温暖发光灯罩
  const sw = proj.unit * 0.22;
  const sh = proj.unit * 0.34;
  const grad = ctx.createLinearGradient(tx - sw, ty - sh, tx + sw, ty);
  grad.addColorStop(0, '#FFF8DF');
  grad.addColorStop(1, '#F6D38C');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(tx - sw * 0.68, ty - sh);
  ctx.lineTo(tx + sw * 0.68, ty - sh);
  ctx.lineTo(tx + sw, ty);
  ctx.lineTo(tx - sw, ty);
  ctx.closePath();
  ctx.fill();
}

/** 精致双屏工位桌 + 办公椅 + 超清可爱体素员工。 */
function drawWorkstation(
  ctx: CanvasRenderingContext2D,
  proj: Projector,
  slot: StageAgentSlot,
  selected: boolean,
  hovered: boolean,
  typingPhase: number,
  compact: boolean,
): void {
  const sc = compact ? 0.78 : 1.0;
  const { u, v } = slot;

  // 桌面与小人地面柔和阴影
  const [sx, sy] = proj.p(u, v + 0.08, 0.015);
  ctx.fillStyle = 'rgba(8, 14, 24, 0.28)';
  ctx.beginPath();
  ctx.ellipse(sx, sy, proj.unit * 0.95 * sc, proj.unit * 0.54 * sc, 0, 0, Math.PI * 2);
  ctx.fill();

  // ---- 1. 办公椅靠背（在小人身后偏 -v 方向）----
  drawIsoBox(ctx, proj, u - 0.22 * sc, v - 0.66 * sc, 0.04, 0.44 * sc, 0.14 * sc, 0.78 * sc, '#38465D', '#273244', '#1E2736');

  // ---- 2. 可爱体素员工（面向观众左前方，坐在桌后）----
  const dim = slot.mood === 'stuck' || slot.mood === 'blocked';
  const hair = dim ? '#7B7796' : slot.hairColor;
  const shirt = dim ? '#6A6785' : slot.shirtColor;
  const bob = slot.mood === 'type' ? Math.sin(typingPhase * 7.2) * 0.025 : 0;

  // 躯干与双臂
  drawIsoBox(ctx, proj, u - 0.22 * sc, v - 0.46 * sc, 0.46 * sc + bob, 0.44 * sc, 0.34 * sc, 0.44 * sc, shirt, shadeHex(shirt, -14), shadeHex(shirt, -26));
  // 头部（经典 1:1.8 萌系大方头）
  const headZ = 0.9 * sc + bob;
  drawIsoBox(ctx, proj, u - 0.26 * sc, v - 0.48 * sc, headZ, 0.52 * sc, 0.48 * sc, 0.46 * sc, '#F5CBA7', '#F2C096', '#D9A57C');
  // 立体彩色方块发型（顶盖 + 刘海 + 两侧）
  drawIsoBox(ctx, proj, u - 0.28 * sc, v - 0.5 * sc, headZ + 0.36 * sc, 0.56 * sc, 0.52 * sc, 0.18 * sc, shadeHex(hair, 14), hair, shadeHex(hair, -20));
  drawIsoBox(ctx, proj, u - 0.28 * sc, v - 0.5 * sc, headZ + 0.08 * sc, 0.12 * sc, 0.52 * sc, 0.3 * sc, hair, shadeHex(hair, -10), shadeHex(hair, -22));
  // 前额刘海装饰块
  poly(
    ctx,
    [
      proj.p(u - 0.18 * sc, v + 0.02 * sc, headZ + 0.28 * sc),
      proj.p(u + 0.24 * sc, v + 0.02 * sc, headZ + 0.28 * sc),
      proj.p(u + 0.24 * sc, v + 0.02 * sc, headZ + 0.38 * sc),
      proj.p(u - 0.18 * sc, v + 0.02 * sc, headZ + 0.38 * sc),
    ],
    hair,
  );

  // 豆豆眼 + 白色高光 + 腮红（画在脸部左前面 v = v + 0.01）
  const [e1x, e1y] = proj.p(u - 0.06 * sc, v + 0.01 * sc, headZ + 0.18 * sc);
  const [e2x, e2y] = proj.p(u + 0.12 * sc, v + 0.01 * sc, headZ + 0.18 * sc);
  const er = Math.max(1.8, proj.unit * 0.045 * sc);
  ctx.fillStyle = '#182130';
  ctx.beginPath();
  ctx.arc(e1x, e1y, er, 0, Math.PI * 2);
  ctx.arc(e2x, e2y, er, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(e1x - er * 0.3, e1y - er * 0.3, er * 0.35, 0, Math.PI * 2);
  ctx.arc(e2x - er * 0.3, e2y - er * 0.3, er * 0.35, 0, Math.PI * 2);
  ctx.fill();
  // 微笑嘴与粉嫩腮红
  const [mx, my] = proj.p(u + 0.03 * sc, v + 0.01 * sc, headZ + 0.09 * sc);
  ctx.strokeStyle = '#73452E';
  ctx.lineWidth = Math.max(1, proj.unit * 0.022 * sc);
  ctx.beginPath();
  ctx.arc(mx, my - er * 0.1, er * 0.75, 0.2, Math.PI - 0.2);
  ctx.stroke();

  // Leader 金色三层小皇冠
  if (slot.isLeader) {
    drawIsoBox(ctx, proj, u - 0.16 * sc, v - 0.36 * sc, headZ + 0.54 * sc, 0.32 * sc, 0.28 * sc, 0.1 * sc, '#FFE078', '#F2B83B', '#C98F1E');
    drawIsoBox(ctx, proj, u - 0.08 * sc, v - 0.28 * sc, headZ + 0.64 * sc, 0.16 * sc, 0.14 * sc, 0.08 * sc, '#FFF0A8', '#F7C94F', '#D49A24');
  }

  // ---- 3. 浅米白精致双屏办公桌（放在小人前方 v = v + 0.02 .. v + 0.78）----
  const deskU0 = u - 0.82 * sc;
  const deskV0 = v + 0.04 * sc;
  const deskW = 1.64 * sc;
  const deskD = 0.76 * sc;
  const deskH = 0.56 * sc;

  // 四条深灰金属桌腿
  drawIsoBox(ctx, proj, deskU0 + 0.08 * sc, deskV0 + 0.08 * sc, 0, 0.08 * sc, 0.08 * sc, deskH, '#4C586E', '#354052', '#262F3F');
  drawIsoBox(ctx, proj, deskU0 + deskW - 0.16 * sc, deskV0 + 0.08 * sc, 0, 0.08 * sc, 0.08 * sc, deskH, '#4C586E', '#354052', '#262F3F');
  drawIsoBox(ctx, proj, deskU0 + 0.08 * sc, deskV0 + deskD - 0.16 * sc, 0, 0.08 * sc, 0.08 * sc, deskH, '#4C586E', '#354052', '#262F3F');
  drawIsoBox(ctx, proj, deskU0 + deskW - 0.16 * sc, deskV0 + deskD - 0.16 * sc, 0, 0.08 * sc, 0.08 * sc, deskH, '#4C586E', '#354052', '#262F3F');

  // 浅米白立体桌面
  drawIsoBox(ctx, proj, deskU0, deskV0, deskH, deskW, deskD, 0.09 * sc, '#F0EAE0', '#DDD3C3', '#C5B8A5', selected || hovered ? '#5FE6FF' : 'rgba(20, 28, 42, 0.25)');

  const topZ = deskH + 0.09 * sc;
  // 键鼠
  drawIsoBox(ctx, proj, u - 0.36 * sc, deskV0 + 0.14 * sc, topZ, 0.54 * sc, 0.18 * sc, 0.03 * sc, '#39465C', '#273142', '#1D2533');
  drawIsoBox(ctx, proj, u + 0.28 * sc, deskV0 + 0.16 * sc, topZ, 0.14 * sc, 0.16 * sc, 0.03 * sc, '#4A5973', '#2F3A4D', '#202836');

  // 两台超清双屏显示器（背向观众略斜立在桌面前沿，屏幕上带状态语义配色界面）
  const screenGlow =
    slot.tone === 'running'
      ? '#38D3FF'
      : slot.tone === 'ready'
        ? '#2FDDA0'
        : slot.tone === 'attention'
          ? '#FFC45C'
          : slot.tone === 'danger'
            ? '#FF6A76'
            : '#6D86A8';

  [-0.38, 0.34].forEach((duMon, idx) => {
    const mu0 = u + duMon * sc - 0.32 * sc;
    const mv0 = deskV0 + deskD - 0.22 * sc;
    // 显示器底座与支架
    drawIsoBox(ctx, proj, mu0 + 0.24 * sc, mv0 + 0.04 * sc, topZ, 0.14 * sc, 0.1 * sc, 0.14 * sc, '#3A465A', '#263040', '#1C2433');
    // 显示器机身
    drawIsoBox(ctx, proj, mu0, mv0, topZ + 0.12 * sc, 0.62 * sc, 0.08 * sc, 0.42 * sc, '#2A3548', '#1C2536', '#141C2A');
    // 屏幕亮面（面向小人也露出高清代码/图表条，让观众从斜上方一眼看到屏幕内容）
    poly(
      ctx,
      [
        proj.p(mu0 + 0.05 * sc, mv0 + 0.085 * sc, topZ + 0.16 * sc),
        proj.p(mu0 + 0.57 * sc, mv0 + 0.085 * sc, topZ + 0.16 * sc),
        proj.p(mu0 + 0.57 * sc, mv0 + 0.085 * sc, topZ + 0.5 * sc),
        proj.p(mu0 + 0.05 * sc, mv0 + 0.085 * sc, topZ + 0.5 * sc),
      ],
      '#15253B',
    );
    // 屏幕上三条精细色条（代码/图表语义）
    [0.24, 0.34, 0.43].forEach((rz, lineIdx) => {
      const len = (lineIdx === 1 ? 0.34 : 0.42) * sc;
      poly(
        ctx,
        [
          proj.p(mu0 + 0.09 * sc, mv0 + 0.09 * sc, topZ + rz * sc),
          proj.p(mu0 + 0.09 * sc + len, mv0 + 0.09 * sc, topZ + rz * sc),
          proj.p(mu0 + 0.09 * sc + len, mv0 + 0.09 * sc, topZ + (rz + 0.045) * sc),
          proj.p(mu0 + 0.09 * sc, mv0 + 0.09 * sc, topZ + (rz + 0.045) * sc),
        ],
        idx === 0 && lineIdx === 0 ? screenGlow : '#4A79A8',
      );
    });
  });

  // 已交付任务：桌角放一颗晶莹发光的翡翠魔方交付块
  if (slot.tone === 'ready') {
    drawIsoBox(ctx, proj, deskU0 + 0.12 * sc, deskV0 + 0.18 * sc, topZ, 0.2 * sc, 0.2 * sc, 0.2 * sc, '#7BF7C9', '#2FDDA0', '#189E6F');
  }
}

/** 玻璃隔断（分后侧与前侧两遍绘制，制造真实 2.5D 半透明玻璃纵深）。 */
function drawGlassWalls(ctx: CanvasRenderingContext2D, proj: Projector, spec: StageZoneSpec, pass: 'back' | 'front'): void {
  const h = 1.48;
  const drawPanel = (u0: number, v0: number, u1: number, v1: number, posts: number) => {
    poly(ctx, [proj.p(u0, v0, 0.04), proj.p(u1, v1, 0.04), proj.p(u1, v1, h), proj.p(u0, v0, h)], 'rgba(130, 196, 245, 0.16)', 'rgba(30, 42, 58, 0.85)', 1.5);
    ctx.strokeStyle = '#1E2A3C';
    ctx.lineWidth = Math.max(1.2, proj.unit * 0.036);
    for (let i = 0; i <= posts; i += 1) {
      const t = i / posts;
      const pu = u0 + (u1 - u0) * t;
      const pv = v0 + (v1 - v0) * t;
      ctx.beginPath();
      ctx.moveTo(...proj.p(pu, pv, 0.02));
      ctx.lineTo(...proj.p(pu, pv, h));
      ctx.stroke();
    }
    // 顶部细横梁
    ctx.lineWidth = Math.max(1.6, proj.unit * 0.048);
    ctx.beginPath();
    ctx.moveTo(...proj.p(u0, v0, h));
    ctx.lineTo(...proj.p(u1, v1, h));
    ctx.stroke();
  };

  if (pass === 'back') {
    drawPanel(spec.u0, spec.v0, spec.u1, spec.v0, 3);
    drawPanel(spec.u0, spec.v0, spec.u0, spec.v1, 2);
  } else {
    drawPanel(spec.u1, spec.v0, spec.u1, spec.v1, 2);
    // 前侧留出居中出入口
    const gap = 0.85;
    const midU = (spec.u0 + spec.u1) / 2;
    drawPanel(spec.u0, spec.v1, midU - gap / 2, spec.v1, 1);
    drawPanel(midU + gap / 2, spec.v1, spec.u1, spec.v1, 1);
  }
}

/** 左前角休息区（参考图标志性圆形墨绿地毯 + 弧形沙发 + 抱枕 + 拱形落地灯 + 茶几）。 */
function drawLoungeCorner(ctx: CanvasRenderingContext2D, proj: Projector): void {
  const cu = 2.45;
  const cv = 8.45;
  const [cx, cy] = proj.p(cu, cv, 0.015);
  const rx = 1.95 * proj.unit * ISO_COS * 1.12;
  const ry = 1.95 * proj.unit * ISO_SIN * 1.12;

  // 圆形墨绿地毯 + 内镶细圈
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#255E56';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#4B968B';
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * 0.88, ry * 0.88, 0, 0, Math.PI * 2);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(130, 210, 198, 0.35)';
  ctx.stroke();
  ctx.restore();

  drawIsoFloorText(ctx, proj, cu + 0.25, cv + 1.12, '休息区', 'rgba(220, 245, 240, 0.88)', 0.32);

  // 拱形落地暖光晕
  drawWarmGlow(ctx, proj, cu - 0.5, cv - 0.4, 2.1, 0.3);

  // 三段拼接弧形墨绿沙发
  drawIsoBox(ctx, proj, cu - 1.15, cv - 0.8, 0, 0.82, 0.62, 0.36, '#398A7A', '#296E60', '#1F564B');
  drawIsoBox(ctx, proj, cu - 1.15, cv - 0.82, 0.36, 0.82, 0.2, 0.42, '#2F7A6B', '#235E52', '#1A4940');

  drawIsoBox(ctx, proj, cu - 0.35, cv - 1.15, 0, 0.86, 0.62, 0.36, '#398A7A', '#296E60', '#1F564B');
  drawIsoBox(ctx, proj, cu - 0.35, cv - 1.18, 0.36, 0.86, 0.2, 0.42, '#2F7A6B', '#235E52', '#1A4940');

  drawIsoBox(ctx, proj, cu - 1.32, cv - 0.18, 0, 0.66, 0.82, 0.36, '#398A7A', '#296E60', '#1F564B');
  drawIsoBox(ctx, proj, cu - 1.36, cv - 0.18, 0.36, 0.2, 0.82, 0.42, '#2F7A6B', '#235E52', '#1A4940');

  // 暖黄与米白抱枕
  drawIsoBox(ctx, proj, cu - 0.85, cv - 0.56, 0.36, 0.3, 0.16, 0.28, '#F6C65B', '#DFA93B', '#BD8A22');
  drawIsoBox(ctx, proj, cu - 0.1, cv - 0.92, 0.36, 0.3, 0.16, 0.26, '#F2EBDC', '#DFD5C2', '#C5B8A2');

  // 白色圆形茶几 + 两本小书 + 迷你绿植
  const [tx, ty] = proj.p(cu + 0.12, cv - 0.05, 0.32);
  ctx.fillStyle = '#9C7E5C';
  ctx.fillRect(tx - 3, ty, 6, proj.unit * 0.28);
  ctx.fillStyle = '#EBF0F6';
  ctx.beginPath();
  ctx.ellipse(tx, ty, proj.unit * 0.56, proj.unit * 0.3, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#BCC6D4';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  drawIsoBox(ctx, proj, cu - 0.1, cv + 0.02, 0.35, 0.26, 0.2, 0.06, '#DE685E', '#B84A41', '#963831');
  drawIsoBox(ctx, proj, cu + 0.18, cv + 0.08, 0.35, 0.22, 0.18, 0.05, '#4F94DA', '#3776B8', '#2A5C94');
  drawPlant(ctx, proj, cu + 0.22, cv - 0.18, 0.34, 0.44);

  // 沙发旁矮木书柜
  drawBookshelf(ctx, proj, cu - 1.48, cv + 0.42, 0.85, 0.72);

  // 标志性黑色拱形落地灯
  const [lbx, lby] = proj.p(cu - 1.55, cv - 0.65, 0);
  const [ltx, lty] = proj.p(cu - 0.65, cv - 0.65, 1.85);
  ctx.strokeStyle = '#202938';
  ctx.lineWidth = Math.max(1.8, proj.unit * 0.05);
  ctx.beginPath();
  ctx.moveTo(lbx, lby);
  ctx.quadraticCurveTo(lbx - proj.unit * 0.2, lty - proj.unit * 0.5, ltx, lty);
  ctx.stroke();
  ctx.fillStyle = '#FFF3CE';
  ctx.beginPath();
  ctx.ellipse(ltx, lty + proj.unit * 0.1, proj.unit * 0.22, proj.unit * 0.14, 0, Math.PI, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFE4A1';
  ctx.beginPath();
  ctx.ellipse(ltx, lty + proj.unit * 0.1, proj.unit * 0.22, proj.unit * 0.08, 0, 0, Math.PI * 2);
  ctx.fill();
}

/** 右前角茶水间（浅灰格纹瓷砖 + 咖啡水吧 + 贴黄色便签双门冰箱 + 圆桌四凳）。 */
function drawPantryCorner(ctx: CanvasRenderingContext2D, proj: Projector): void {
  const u0 = 9.45;
  const u1 = 13.75;
  const v0 = 7.65;
  const v1 = 10.35;

  // 浅灰瓷砖底面
  poly(ctx, [proj.p(u0, v0, 0.015), proj.p(u1, v0, 0.015), proj.p(u1, v1, 0.015), proj.p(u0, v1, 0.015)], '#C5C9D0', '#969DA8', 1);
  // 瓷砖格纹线
  ctx.strokeStyle = 'rgba(120, 130, 145, 0.35)';
  ctx.lineWidth = 0.8;
  for (let gu = u0 + 0.6; gu < u1; gu += 0.6) {
    ctx.beginPath();
    ctx.moveTo(...proj.p(gu, v0, 0.018));
    ctx.lineTo(...proj.p(gu, v1, 0.018));
    ctx.stroke();
  }
  for (let gv = v0 + 0.6; gv < v1; gv += 0.6) {
    ctx.beginPath();
    ctx.moveTo(...proj.p(u0, gv, 0.018));
    ctx.lineTo(...proj.p(u1, gv, 0.018));
    ctx.stroke();
  }

  drawIsoFloorText(ctx, proj, u0 + 1.3, v1 - 0.42, '茶水间', 'rgba(42, 54, 72, 0.85)', 0.33);

  // 水吧橱柜 + 木台面
  drawIsoBox(ctx, proj, 10.25, 7.82, 0, 2.2, 0.68, 0.72, '#D7A370', '#E2DDD4', '#C4BEB4');
  // 意式咖啡机
  drawIsoBox(ctx, proj, 10.8, 7.9, 0.72, 0.5, 0.44, 0.52, '#465164', '#2C3442', '#1F2530');
  poly(ctx, [proj.p(10.92, 8.35, 1.02), proj.p(11.16, 8.35, 1.02), proj.p(11.16, 8.35, 1.15), proj.p(10.92, 8.35, 1.15)], '#38D3FF');
  // 水槽与水龙头
  poly(ctx, [proj.p(11.68, 7.96, 0.73), proj.p(12.22, 7.96, 0.73), proj.p(12.22, 8.34, 0.73), proj.p(11.68, 8.34, 0.73)], '#6E7A8C');
  // 银白双门冰箱 + 黄色便签
  drawIsoBox(ctx, proj, 12.62, 7.78, 0, 0.8, 0.72, 1.58, '#DCE3EC', '#CBD4DF', '#AEB8C6');
  poly(ctx, [proj.p(12.84, 8.51, 0.96), proj.p(13.08, 8.51, 0.96), proj.p(13.08, 8.51, 1.16), proj.p(12.84, 8.51, 1.16)], '#F7DC5C');

  // 圆桌 + 四把暖木圆凳 + 桌面盆栽
  const tu = 10.95;
  const tv = 9.25;
  const stools: ReadonlyArray<[number, number]> = [
    [tu - 0.7, tv - 0.45],
    [tu + 0.65, tv - 0.35],
    [tu - 0.55, tv + 0.62],
    [tu + 0.62, tv + 0.55],
  ];
  stools.forEach(([su, sv]) => {
    const [sx, sy] = proj.p(su, sv, 0.32);
    ctx.fillStyle = '#5D687A';
    ctx.fillRect(sx - 2, sy, 4, proj.unit * 0.28);
    ctx.fillStyle = '#DF9550';
    ctx.beginPath();
    ctx.ellipse(sx, sy, proj.unit * 0.21, proj.unit * 0.12, 0, 0, Math.PI * 2);
    ctx.fill();
  });
  const [rx, ry] = proj.p(tu, tv, 0.54);
  ctx.fillStyle = '#7E8A9C';
  ctx.fillRect(rx - 3, ry, 6, proj.unit * 0.46);
  ctx.fillStyle = '#EFF3F8';
  ctx.beginPath();
  ctx.ellipse(rx, ry, proj.unit * 0.54, proj.unit * 0.29, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#BAC4D1';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  drawPlant(ctx, proj, tu, tv, 0.56, 0.38);
}

/** 走廊彩蛋：可爱小橘白体素猫。 */
function drawOfficeCat(ctx: CanvasRenderingContext2D, proj: Projector, u: number, v: number): void {
  drawIsoBox(ctx, proj, u - 0.18, v - 0.12, 0.04, 0.38, 0.24, 0.24, '#F5EFE6', '#EAE0D2', '#D4C7B4');
  drawIsoBox(ctx, proj, u - 0.14, v - 0.12, 0.2, 0.22, 0.24, 0.1, '#E68B3C', '#CE7428', '#B25F1B');
  drawIsoBox(ctx, proj, u + 0.14, v - 0.11, 0.14, 0.22, 0.22, 0.22, '#E68B3C', '#F5EFE6', '#D97B2E');
  drawIsoBox(ctx, proj, u - 0.22, v - 0.04, 0.2, 0.08, 0.08, 0.24, '#E68B3C', '#CE7428', '#B25F1B');
}

function shadeHex(hex: string, delta: number): string {
  const raw = hex.replace('#', '');
  if (raw.length !== 6) return hex;
  const r = Math.max(0, Math.min(255, parseInt(raw.slice(0, 2), 16) + delta));
  const g = Math.max(0, Math.min(255, parseInt(raw.slice(2, 4), 16) + delta));
  const b = Math.max(0, Math.min(255, parseInt(raw.slice(4, 6), 16) + delta));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

function slotMatchesFilter(slot: StageAgentSlot, filter: StageStatusFilter): boolean {
  if (filter === 'all') return true;
  if (!slot.office) return filter === 'queued';
  if (filter === 'failed') return slot.office.status === 'failed' || slot.office.status === 'rejected';
  return slot.office.status === filter;
}

/** 地板柔和发光的部门间业务流转箭头（体现 AAP ①→⑥ 流水线拓扑）。 */
function drawStageFlowLines(ctx: CanvasRenderingContext2D, proj: Projector): void {
  const byId = new Map(STAGE_ZONES.map(z => [z.id, z]));
  ctx.save();
  for (const [fromId, toId] of STAGE_FLOW_LINKS) {
    const a = byId.get(fromId);
    const b = byId.get(toId);
    if (!a || !b) continue;
    const [x1, y1] = proj.p((a.u0 + a.u1) / 2, (a.v0 + a.v1) / 2, 0.03);
    const [x2, y2] = proj.p((b.u0 + b.u1) / 2, (b.v0 + b.v1) / 2, 0.03);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const trim = Math.min(dist * 0.34, proj.unit * 1.65);
    const sx = x1 + ux * trim;
    const sy = y1 + uy * trim;
    const ex = x2 - ux * trim;
    const ey = y2 - uy * trim;

    ctx.strokeStyle = 'rgba(56, 211, 255, 0.72)';
    ctx.lineWidth = Math.max(1.6, proj.unit * 0.04);
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.setLineDash([]);

    const head = Math.max(6, proj.unit * 0.16);
    const ang = Math.atan2(ey - sy, ex - sx);
    ctx.fillStyle = '#5FE6FF';
    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - head * Math.cos(ang - 0.45), ey - head * Math.sin(ang - 0.45));
    ctx.lineTo(ex - head * Math.cos(ang + 0.45), ey - head * Math.sin(ang + 0.45));
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

interface PlacedBadge {
  readonly zone: StageZoneModel;
  readonly slot: StageAgentSlot;
  readonly idx: number;
  x: number;
  y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 确定性 2D 碰撞分离：估算所有胶囊名牌的包围盒并迭代推开重叠对，
 * 同时夹取在上下 HUD 之外的安全区域内，确保数学级零重叠。
 */
function resolveBadgeLayout(
  zones: readonly StageZoneModel[],
  projector: Projector,
  viewW: number,
  viewH: number,
  rightInset: number,
): PlacedBadge[] {
  const usableW = Math.max(320, viewW - rightInset);
  const safeTop = 58;
  const safeBottom = Math.max(safeTop + 40, viewH - 68);
  const safeLeft = 14;
  const safeRight = Math.max(safeLeft + 120, usableW - 14);
  const padX = 8;
  const padY = 6;
  const badgeH = 26;

  const items: PlacedBadge[] = [];
  for (const zone of zones) {
    zone.slots.forEach((slot, idx) => {
      const compact = zone.slots.length > 1;
      const headTopZ = (compact ? 1.56 : 1.86) + (slot.isLeader ? 0.16 : 0);
      const [bx, by] = projector.p(slot.u, slot.v - 0.12, headTopZ);
      if (bx < -40 || bx > usableW + 40 || by < -20 || by > viewH + 20) return;
      const extraChars = idx === 0 && zone.extraCount > 0 ? 3 : 0;
      const charCount = [...slot.label].length + [...slot.statusText].length + extraChars + 2;
      const estW = Math.max(82, Math.min(200, charCount * 9.5 + (slot.isLeader ? 36 : 24)));
      items.push({
        zone,
        slot,
        idx,
        x: Math.max(safeLeft + estW / 2, Math.min(safeRight - estW / 2, bx)),
        y: Math.max(safeTop + badgeH, Math.min(safeBottom, by)),
        width: estW,
        height: badgeH,
      });
    });
  }

  // 按垂直坐标排序后做 16 轮松弛推开（确定性、O(N²)，N ≤ 16，耗时 < 0.05ms）
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  for (let iter = 0; iter < 16; iter += 1) {
    let moved = false;
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i]!;
        const b = items[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const minDx = (a.width + b.width) / 2 + padX;
        const minDy = (a.height + b.height) / 2 + padY;
        const overlapX = minDx - Math.abs(dx);
        const overlapY = minDy - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          if (overlapY <= overlapX * 0.85) {
            const push = overlapY / 2 + 1;
            const dir = dy >= 0 ? 1 : -1;
            a.y -= dir * push;
            b.y += dir * push;
          } else {
            const push = overlapX / 2 + 1;
            const dir = dx >= 0 ? 1 : -1;
            a.x -= dir * push;
            b.x += dir * push;
          }
          // 夹回安全区
          a.x = Math.max(safeLeft + a.width / 2, Math.min(safeRight - a.width / 2, a.x));
          b.x = Math.max(safeLeft + b.width / 2, Math.min(safeRight - b.width / 2, b.x));
          a.y = Math.max(safeTop + a.height, Math.min(safeBottom, a.y));
          b.y = Math.max(safeTop + b.height, Math.min(safeBottom, b.y));
        }
      }
    }
    if (!moved) break;
  }

  return items;
}

/* ==========================================================================
   React 组件：超清 2D Canvas + 原生 HTML 名牌层
   ========================================================================== */

export const IsometricOffice = memo(function IsometricOffice({
  offices,
  districts,
  metrics,
  selectedId,
  viewMode,
  statusFilter,
  showFlowLines,
  zoomScale,
  sidebarOpen,
  onSelectOffice,
  onSelectDistrict,
  onClearSelection,
}: IsometricOfficeProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ width: 1200, height: 760 });
  const [hoveredZone, setHoveredZone] = useState<StageZoneId | null>(null);
  const [typingPhase, setTypingPhase] = useState(0);

  const zones = useMemo(() => buildStageZones(offices), [offices]);
  const hasTyping = useMemo(() => zones.some(z => z.slots.some(s => s.mood === 'type')), [zones]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize(prev =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: Math.round(rect.width), height: Math.round(rect.height) },
        );
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 仅在真的有 running 打字态时驱动轻快 12fps 微动；空闲 0 帧 0% GPU。
  useEffect(() => {
    if (!hasTyping) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last > 85) {
        last = now;
        setTypingPhase(now / 1000);
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [hasTyping]);

  const rightInset = size.width >= 1180 && sidebarOpen ? 276 : 0;

  // 「跟随成员」模式：自动聚焦选中成员（或首个活跃成员）所在的职能区
  const followUV = useMemo<[number, number] | null>(() => {
    if (viewMode !== 'follow') return null;
    for (const z of zones) {
      const matched = z.slots.find(s => s.office && s.office.id === selectedId);
      if (matched) return [matched.u, matched.v];
    }
    const active = zones.find(z => z.runningCount > 0)?.slots[0] ?? zones[0]?.slots[0];
    return active ? [active.u, active.v] : null;
  }, [viewMode, zones, selectedId]);

  const effectiveZoom = viewMode === 'follow' ? Math.max(1.45, zoomScale * 1.45) : zoomScale;

  const projector = useMemo(
    () => makeProjector(size.width, size.height, rightInset, effectiveZoom, followUV),
    [size.width, size.height, rightInset, effectiveZoom, followUV],
  );

  // 主 Canvas 高清重绘（HiDPI ≥ 2× 超采样抗锯齿）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.max(2, Math.min(3, window.devicePixelRatio || 2));
    canvas.width = Math.round(size.width * dpr);
    canvas.height = Math.round(size.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // 1. 暖橡木拼花地板 + L 型切面后/左墙 + 城市夜景落地窗 + 4 块实时数据监控大屏
    drawFloorAndWalls(ctx, projector, metrics);

    // 2. 左墙书柜 + 台灯 + 靠墙绿植
    drawBookshelf(ctx, projector, 0.08, 0.72, 1.25, 1.65);
    drawBookshelf(ctx, projector, 0.08, 4.45, 1.3, 1.05);
    drawFloorLamp(ctx, projector, 0.42, 6.25, 1.15);
    drawPlant(ctx, projector, 0.55, 5.15, 0, 0.75);
    drawPlant(ctx, projector, 0.55, 7.25, 0, 1.05);
    drawPlant(ctx, projector, 5.15, 0.45, 0, 0.7);
    drawPlant(ctx, projector, 13.55, 1.95, 0, 0.95);

    // 3. 六大固定流程阶段彩色织物地毯（贴地绘制）
    for (const zone of zones) {
      const { spec } = zone;
      const isHovered = hoveredZone === spec.id;
      const isSelected = selectedId !== null && zone.offices.some(o => o.id === selectedId);
      poly(
        ctx,
        [projector.p(spec.u0, spec.v0, 0.015), projector.p(spec.u1, spec.v0, 0.015), projector.p(spec.u1, spec.v1, 0.015), projector.p(spec.u0, spec.v1, 0.015)],
        spec.rugFill,
        isSelected ? '#5FE6FF' : isHovered ? '#9CEBFF' : spec.rugBorder,
        isSelected || isHovered ? 2.4 : 1.4,
      );
      // 内镶细边框
      const pad = 0.14;
      poly(
        ctx,
        [
          projector.p(spec.u0 + pad, spec.v0 + pad, 0.018),
          projector.p(spec.u1 - pad, spec.v0 + pad, 0.018),
          projector.p(spec.u1 - pad, spec.v1 - pad, 0.018),
          projector.p(spec.u0 + pad, spec.v1 - pad, 0.018),
        ],
        undefined,
        'rgba(255, 255, 255, 0.18)',
        0.9,
      );
      // 地毯前缘清晰印上两行贴地文字：序号+部门名、短语义职责（零遮挡）
      drawIsoFloorText(
        ctx,
        projector,
        (spec.u0 + spec.u1) / 2,
        spec.v1 - 0.52,
        `${spec.stepBadge} ${spec.title}`,
        'rgba(240, 248, 255, 0.94)',
        0.33,
      );
      drawIsoFloorText(
        ctx,
        projector,
        (spec.u0 + spec.u1) / 2,
        spec.v1 - 0.19,
        spec.subtitle,
        'rgba(205, 224, 246, 0.82)',
        0.23,
      );
    }

    // 3b. 可开关的部门间发光业务流转箭头（①→②→③→④→⑤→⑥）
    if (showFlowLines) {
      drawStageFlowLines(ctx, projector);
    }

    // 4. 后排主控编排室的后玻璃隔断 + 角落落地灯与盆栽
    const orch = zones[0]!;
    drawGlassWalls(ctx, projector, orch.spec, 'back');
    drawFloorLamp(ctx, projector, orch.spec.u0 + 0.38, orch.spec.v0 + 0.42, 1.35);
    drawPlant(ctx, projector, orch.spec.u1 - 0.45, orch.spec.v0 + 0.45, 0, 0.72);

    // 5. 按等轴测深度（u + v 从小到大）绘制所有工位与体素小人（零穿模画家算法）
    const orderedWorkstations = zones
      .flatMap(zone =>
        zone.slots.map(slot => ({
          zone,
          slot,
          depth: slot.u + slot.v,
        })),
      )
      .sort((a, b) => a.depth - b.depth);

    for (const item of orderedWorkstations) {
      const compact = item.zone.slots.length > 1;
      const isSel = item.slot.office !== null && selectedId === item.slot.office.id;
      const isHov = hoveredZone === item.zone.spec.id;
      const matched = slotMatchesFilter(item.slot, statusFilter);
      ctx.save();
      if (!matched) ctx.globalAlpha = 0.28;
      drawWorkstation(ctx, projector, item.slot, isSel, isHov, typingPhase, compact);
      ctx.restore();
    }

    // 6. 后排主控编排室的前侧半透明玻璃隔断（覆盖在人物前形成通透纵深感）
    drawGlassWalls(ctx, projector, orch.spec, 'front');

    // 7. 左前休息区 + 右前茶水间 + 走廊小橘猫 + 右侧暖光落地灯 + 角落绿植
    drawLoungeCorner(ctx, projector);
    drawOfficeCat(ctx, projector, 6.25, 7.85);
    drawPlant(ctx, projector, 7.65, 8.95, 0, 0.86);
    drawPantryCorner(ctx, projector);
    drawFloorLamp(ctx, projector, 13.55, 5.75, 1.55);
  }, [projector, size, zones, metrics, hoveredZone, selectedId, typingPhase, statusFilter, showFlowLines]);

  const placedBadges = useMemo(
    () => resolveBadgeLayout(zones, projector, size.width, size.height, rightInset),
    [zones, projector, size.width, size.height, rightInset],
  );

  // 点击画布命中对应的流程阶段区或空白取消选中
  const handleCanvasClick = useCallback(
    (event: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      // 反解等轴测 (u, v)（z = 0 地板面）
      const dx = (x - projector.originX) / (ISO_COS * projector.unit);
      const dy = (y - projector.originY) / (ISO_SIN * projector.unit);
      const u = (dx + dy) / 2;
      const v = (dy - dx) / 2;

      const hit = zones.find(z => u >= z.spec.u0 && u <= z.spec.u1 && v >= z.spec.v0 && v <= z.spec.v1);
      if (!hit) {
        onClearSelection();
        return;
      }
      if (hit.offices[0]) {
        onSelectOffice(hit.offices[0]);
      } else {
        const dist = districts.find(d => d.id === hit.spec.districtId);
        if (dist) onSelectDistrict(dist);
      }
    },
    [projector, zones, districts, onSelectOffice, onSelectDistrict, onClearSelection],
  );

  const handleCanvasMove = useCallback(
    (event: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const dx = (x - projector.originX) / (ISO_COS * projector.unit);
      const dy = (y - projector.originY) / (ISO_SIN * projector.unit);
      const u = (dx + dy) / 2;
      const v = (dy - dx) / 2;
      const hit = zones.find(z => u >= z.spec.u0 && u <= z.spec.u1 && v >= z.spec.v0 && v <= z.spec.v1);
      setHoveredZone(prev => (prev === (hit?.spec.id ?? null) ? prev : (hit?.spec.id ?? null)));
    },
    [projector, zones],
  );

  return (
    <div ref={wrapRef} className="iso-office-wrap">
      <canvas
        ref={canvasRef}
        className="iso-office-canvas"
        style={{ width: size.width, height: size.height, cursor: hoveredZone ? 'pointer' : 'default' }}
        onClick={handleCanvasClick}
        onMouseMove={handleCanvasMove}
        onMouseLeave={() => setHoveredZone(null)}
        aria-label="2.5D 可视化流程办公室画布"
      />

      {/* 原生 HTML 超锐利胶囊名牌层（经 2D 防撞重排，两两零重叠、不压 HUD） */}
      <div className="iso-badges-layer" aria-label="流程阶段工位名牌">
        {placedBadges.map(({ zone, slot, idx, x, y }) => {
          const isSelected = slot.office !== null && selectedId === slot.office.id;
          const isDimmed = !slotMatchesFilter(slot, statusFilter);
          return (
            <button
              key={slot.id}
              type="button"
              className="iso-agent-badge"
              data-tone={slot.tone}
              data-selected={isSelected}
              data-dimmed={isDimmed}
              style={{ left: `${Math.round(x)}px`, top: `${Math.round(y)}px` }}
              onMouseEnter={() => setHoveredZone(zone.spec.id)}
              onMouseLeave={() => setHoveredZone(null)}
              onClick={() => {
                if (slot.office) {
                  onSelectOffice(slot.office);
                } else {
                  const dist = districts.find(d => d.id === zone.spec.districtId);
                  if (dist) onSelectDistrict(dist);
                }
              }}
              title={`${zone.spec.stepBadge} ${zone.spec.title}（${zone.spec.subtitle}）· ${slot.office?.title ?? '当前无在办任务'}（${slot.statusText}）`}
            >
              <i className="iso-badge-dot" data-tone={slot.tone} aria-hidden="true" />
              {slot.isLeader ? <Crown size={11} aria-hidden="true" className="iso-badge-crown" /> : null}
              <span className="iso-badge-name">{slot.label}</span>
              <span className="iso-badge-verb">· {slot.statusText}</span>
              {idx === 0 && zone.extraCount > 0 ? (
                <em className="iso-badge-extra">+{zone.extraCount}</em>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
});
