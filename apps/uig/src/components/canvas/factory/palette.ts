import type { FigureMood, Tone } from '../../../lib/projection.ts';

/**
 * 2.5D 现代温馨等轴测办公室调色板（对标现代体素可视化办公室画风）。
 *
 * 视觉纪律：
 * - 外部夜空底盘为静谧深海蓝（`#0E1D31`），室内为温润橡木木地板与深蓝灰切面墙；
 * - 各职能/任务区以柔和莫兰迪色彩地毯区分，团队编排办公室配有玻璃隔断围栏；
 * - 灰紫 `unknown`（`#8C87A8`）依然是唯一不发光的状态未知色，绝不复用琥珀或红。
 */

export const PALETTE = {
  /** 外部夜空背景与雾色（深海蓝，不再是死黑）。 */
  base: '#0E1D31',
  /** 木地板基色（用于材质叠色，贴图自身携带完整木纹色阶）。 */
  floor: '#FFFFFF',
  /** 木地板厚台侧边（深橡木）。 */
  floorTrim: '#8E6139',
  /** 外底盘托板。 */
  floorBase: '#18283F',
  /** 切面墙体：深蓝灰两面，带来明暗转折层次。 */
  wall: '#2C3B56',
  wallLight: '#364766',
  wallCap: '#465B7F',
  wallSkirt: '#1C2940',
  /** 办公家具：参考图同款浅米白桌面 + 深炭灰桌腿/椅身。 */
  deskTop: '#DCE1EA',
  deskLeg: '#323E52',
  chair: '#2B3446',
  monitorFrame: '#1C2433',
  /** 室内软装色。 */
  sofa: '#2E6E5E',
  sofaDark: '#23564A',
  pillowGold: '#E8B647',
  pillowCream: '#DCE3EC',
  woodCabinet: '#7D5436',
  woodLight: '#A8744B',
  plantPot: '#C2744E',
  plantLeaf: '#3F8F4F',
  plantLeafLight: '#58AD64',
  lampShade: '#F9E6BE',
  lampGlow: '#FFD98E',
  fridge: '#D3DCE6',
  counter: '#C9B9A6',
  coffeeBody: '#2A313E',
  skin: '#F5CCA3',
  /** 语义状态色。 */
  emerald: '#2FDDA0',
  cyan: '#38D3FF',
  violet: '#9B7BFF',
  amber: '#FFC24B',
  danger: '#FF5C7A',
  /** 灰紫：503 状态未知 —— 唯一不发光的状态色。 */
  unknown: '#8C87A8',
  steel: '#6B82A3',
  scrap: '#424E66',
} as const;

/** 办公室地毯配色方案（参考图同款：青绿、砖红、天蓝、薰衣草紫、暖赭金、深海蓝）。 */
export interface RugTheme {
  readonly fill: string;
  readonly border: string;
  readonly hair: string;
  readonly shirt: string;
}

export const RUG_THEMES: readonly RugTheme[] = [
  { fill: '#2B6E68', border: '#54A39B', hair: '#2EB872', shirt: '#1E8C55' }, // 研发青绿
  { fill: '#8B4B44', border: '#C77A72', hair: '#E67A3C', shirt: '#C95E26' }, // 内容砖红
  { fill: '#285D8F', border: '#5A9BD4', hair: '#EBB63E', shirt: '#C49022' }, // 测试天蓝
  { fill: '#644B91', border: '#9B7FD1', hair: '#9A6CE8', shirt: '#7A4EC7' }, // 设计绛紫
  { fill: '#8A7138', border: '#C9AA5F', hair: '#D94D8A', shirt: '#B5386F' }, // 运营暖金
  { fill: '#244A7C', border: '#5287C9', hair: '#3B82F6', shirt: '#2563EB' }, // 主控深蓝
];

/** 团队编排（Leader/CEO）办公室专用深蓝地毯方案。 */
export const LEADER_RUG_THEME: RugTheme = {
  fill: '#234473',
  border: '#4E82C4',
  hair: '#3B82F6',
  shirt: '#2563EB',
};

/** 语义色 → 十六进制。与 `styles/tokens.css` 的角色层同义。 */
export const TONE_COLOR: Record<Tone, string> = {
  ready: PALETTE.emerald,
  running: PALETTE.cyan,
  attention: PALETTE.amber,
  danger: PALETTE.danger,
  neutral: PALETTE.steel,
  muted: PALETTE.unknown,
};

/** 小人动作 → 状态胶囊圆点 & 屏幕微光色。 */
export const MOOD_COLOR: Record<FigureMood, string> = {
  idle: PALETTE.emerald,
  type: PALETTE.emerald,
  review: PALETTE.amber,
  celebrate: PALETTE.emerald,
  blocked: PALETTE.danger,
  stuck: PALETTE.unknown,
  queue: PALETTE.amber,
  carry: PALETTE.cyan,
};

/** 只有「状态未知」的小人不发光。 */
export const MOOD_GLOWS: Record<FigureMood, boolean> = {
  idle: true,
  type: true,
  review: true,
  celebrate: true,
  blocked: true,
  stuck: false,
  queue: true,
  carry: true,
};

/** 小人动作的中文名：HUD、右侧面板与抽屉共用一份。 */
export const MOOD_LABEL: Record<FigureMood, string> = {
  idle: '待命中',
  type: '工作中',
  review: '待验收',
  celebrate: '已交付',
  blocked: '异常阻塞',
  stuck: '状态未知',
  queue: '等待中',
  carry: '交付中',
};

/** 是否发光（0 表示灰紫不发光）。 */
export function glowOf(mood: FigureMood): number {
  return MOOD_GLOWS[mood] ? 1.2 : 0;
}

/** 按稳定字符串哈希挑选一套地毯与角色外观配色，保证刷新后角色外观不变。 */
export function rugThemeFor(seed: string, isTeam: boolean): RugTheme {
  if (isTeam) return LEADER_RUG_THEME;
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return RUG_THEMES[Math.abs(hash) % RUG_THEMES.length]!;
}
