import type { FigureMood, Tone } from '../../../lib/projection.ts';

/**
 * Obsidian Cyber Voxel Office-Factory 的统一调色板。
 *
 * 口径来自 `docs/m6-uig-plan.md` §2.8：深曜石底盘、金属墙体、五类自发光状态色，
 * 以及**唯一不发光**的灰紫「状态未知」。这里的每个常量都被场景、HUD 与 CSS 侧
 * 同时引用——换皮肤只改这一处，不改任何组件。
 *
 * 三条不能破的纪律：
 *
 * 1. 地砖与墙面的网格线**不做自发光**（`FLOOR_GRID` 只用于 Canvas2D 贴图）；
 * 2. 灰紫 `UNKNOWN` 绝不复用琥珀或警示红——它是「不知道」，不是「坏了」；
 * 3. 只有踢脚条 / 面罩 / 线束 / 金冠 / 激光门这五类允许被 Bloom 捕捉，
 *    因此它们的 `emissiveIntensity` 必须显著高于其它材质。
 */

export const PALETTE = {
  /** 画面底盘（场景背景与雾色）。 */
  base: '#070B12',
  /** 地砖底色（深曜石）。 */
  floor: '#080D16',
  /** 地砖网格线（暗钢）—— 只作贴图色，绝不发光。 */
  floorGrid: '#142236',
  /** 墙体金属两面。 */
  wall: '#111B2B',
  wallLight: '#18253A',
  /** 翡翠：已交付 / 门禁通过。 */
  emerald: '#2FE0A6',
  /** 青蓝：执行中 / 链路 / 全息屏。 */
  cyan: '#38D3FF',
  /** 电紫：PG 中控 / 次要结构。 */
  violet: '#9B7BFF',
  /** 琥珀：待验收 / Leader 金冠 / 待审批。 */
  amber: '#FFC24B',
  /** 警示红：失败 / 跳过 / 断链。 */
  danger: '#FF5C7A',
  /** 灰紫：503 状态未知 —— 唯一不发光的状态色。 */
  unknown: '#8C87A8',
  /** 中性金属（未激活的结构件）。 */
  steel: '#5A7699',
  /** 旧稿纸（superseded 步骤）的暗色。 */
  scrap: '#22283A',
} as const;

/** 语义色 → 十六进制。与 `styles/tokens.css` 的角色层同义。 */
export const TONE_COLOR: Record<Tone, string> = {
  ready: PALETTE.emerald,
  running: PALETTE.cyan,
  attention: PALETTE.amber,
  danger: PALETTE.danger,
  neutral: PALETTE.steel,
  muted: PALETTE.unknown,
};

/**
 * 小人动作 → 面罩与天线的发光色。
 *
 * `stuck` 与 `blocked` 的区别是刻意的：前者是「读不到」（灰紫、不发光），
 * 后者是「确实阻塞了」（警示红、发光）。混用会让一次 503 看起来像一次失败。
 */
export const MOOD_COLOR: Record<FigureMood, string> = {
  idle: PALETTE.cyan,
  type: PALETTE.cyan,
  review: PALETTE.amber,
  celebrate: PALETTE.emerald,
  blocked: PALETTE.danger,
  stuck: PALETTE.unknown,
  queue: PALETTE.steel,
  carry: PALETTE.emerald,
};

/** 只有「状态未知」的小人不发光（设计稿 §4.5 的唯一例外）。 */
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

/** 小人动作的中文名：HUD 图例、HTML 兜底文案与抽屉共用一份。 */
export const MOOD_LABEL: Record<FigureMood, string> = {
  idle: '静息',
  type: '敲击',
  review: '待检',
  celebrate: '交付',
  blocked: '阻塞',
  stuck: '失联',
  queue: '排队',
  carry: '搬运',
};

/** 是否应当被后处理（Bloom）捕捉：灰紫未知态一律不发光。 */
export function glowOf(mood: FigureMood): number {
  return MOOD_GLOWS[mood] ? 2.1 : 0;
}
