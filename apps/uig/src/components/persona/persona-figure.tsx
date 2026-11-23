import { cn } from '../ui/cn.ts';
import type { FigureMood, Tone } from '../../lib/projection.ts';

/**
 * 程序化体素小人（正视图 SVG）。
 *
 * 与 `docs/m6-uig-plan.md` §4.4 的口径对齐，但这里是**DOM 版本**：2.5D 画布（Phase 4）
 * 会用同一套几何参数渲染 3D 版本，所以这套比例是两边共享的口径——
 * 头 0.34u、面罩占头部正面约 62%、头身比 1 : 2.4、四关节。
 *
 * 为什么必须是 SVG 而不是图片：离线发行禁止任何外部资产，而且配色必须跟着
 * `tokens.css` 的语义色走，换皮肤不改代码。
 */

const TONE_FILL: Record<Tone, { body: string; mask: string; glow: string }> = {
  ready: { body: 'var(--emerald-500)', mask: 'var(--emerald-300)', glow: 'var(--emerald-glow)' },
  running: { body: 'var(--cyan-500)', mask: 'var(--cyan-300)', glow: 'var(--cyan-glow)' },
  attention: { body: '#8A6B22', mask: 'var(--state-attention-fg)', glow: 'rgba(255, 196, 92, 0.5)' },
  danger: { body: '#8A2C39', mask: 'var(--state-danger-fg)', glow: 'rgba(255, 106, 118, 0.45)' },
  neutral: { body: 'var(--obsidian-600)', mask: 'var(--cyan-300)', glow: 'rgba(120, 168, 214, 0.28)' },
  muted: { body: 'var(--obsidian-700)', mask: '#8C87A8', glow: 'rgba(140, 135, 168, 0.3)' },
};

const MOOD_GLYPH: Record<FigureMood, string> = {
  idle: '静息',
  type: '敲击',
  review: '待检',
  celebrate: '交付',
  blocked: '阻塞',
  stuck: '失联',
  queue: '排队',
  carry: '搬运',
};

export interface PersonaFigureProps {
  /** 语义色：由任务状态 / 街区状态推出。 */
  tone?: Tone;
  mood?: FigureMood;
  /** Leader 金冠：只有 `agent.lead-orchestrate.v1` 的根任务才有。 */
  isLeader?: boolean;
  /** 工牌短码（任务 ID 短码 + 版本）：只进无障碍名，不画进 SVG。 */
  badge?: string | null;
  size?: number;
  className?: string;
}

export function PersonaFigure({
  tone = 'neutral',
  mood = 'idle',
  isLeader = false,
  badge = null,
  size = 56,
  className,
}: PersonaFigureProps) {
  const fill = TONE_FILL[tone];
  const dim = mood === 'stuck' || mood === 'blocked';
  const still = mood === 'idle' || dim;
  return (
    <figure
      className={cn('persona-figure', className)}
      data-tone={tone}
      data-mood={mood}
      data-leader={isLeader ? 'true' : undefined}
      style={{ inlineSize: size, blockSize: size * 1.44 }}
    >
      {/* 工牌短码走 `aria-label` 而不是画在 SVG 里：图形里那 3.5 单位的字号在任何
          一档 size 下都低于 11px 可读下限（见工牌注释），而读屏用户仍能拿到它。 */}
      <svg
        viewBox="0 0 46 66"
        role="img"
        aria-label={`体素小人 · ${MOOD_GLYPH[mood]}${badge ? ` · 工牌 ${badge}` : ''}`}
      >
        <defs>
          <radialGradient id={`persona-mask-${tone}-${mood}`} cx="50%" cy="42%" r="62%">
            <stop offset="0%" stopColor={fill.mask} stopOpacity="0.98" />
            <stop offset="100%" stopColor={fill.mask} stopOpacity="0.42" />
          </radialGradient>
        </defs>
        {/* 地面投影：让小人「站在」桌旁而不是浮着。 */}
        <ellipse cx="23" cy="62.5" rx="13" ry="2.6" fill="rgba(5,8,15,0.55)" />
        {/* 皇冠：三层圆角方块叠成，唯一标识 Leader。 */}
        {isLeader && (
          <g className="persona-crown" fill="#FFC24B">
            <rect x="16" y="2.4" width="14" height="2.6" rx="1.3" />
            <rect x="17.6" y="5.2" width="10.8" height="2.1" rx="1" opacity="0.86" />
            <rect x="19.4" y="7.5" width="7.2" height="1.7" rx="0.8" opacity="0.7" />
          </g>
        )}
        {/* 头：略扁的近球（用圆角矩形近似 1u 网格上的体素头）。 */}
        <rect x="11.5" y={isLeader ? 9.4 : 7.4} width="23" height="19" rx="7.5" fill={fill.body} />
        {/* 发光面罩：占头部正面约 62%。 */}
        <rect
          x="14.6"
          y={isLeader ? 13.2 : 11.2}
          width="16.8"
          height="11.8"
          rx="5.4"
          fill={`url(#persona-mask-${tone}-${mood})`}
          className={still ? 'persona-mask persona-mask-still' : 'persona-mask'}
        />
        {/* 面罩上的一道光缝：不发光时（stuck）转灰紫。 */}
        <rect
          x="18"
          y={isLeader ? 17.4 : 15.4}
          width="9.6"
          height="1.5"
          rx="0.75"
          fill={dim ? '#8C87A8' : 'rgba(242,247,255,0.86)'}
        />
        {/* 身体：圆角胶囊。 */}
        <rect x="13.6" y={isLeader ? 29.6 : 27.6} width="18.8" height="18.4" rx="7" fill={fill.body} />
        {/* 胸前工牌：只画一块空白牌面。
            这里**不写短码文字**：SVG 的 `viewBox` 是 46×66，工牌只有 9.2×5.4 单位，
            在最小的 34px 小人上折算下来字号不足 3 CSS px（Wave B 前是 `fontSize=3.5`），
            属于纯噪声。要提到 11px 字号就得撑到 15 单位宽，直接溢出牌面。短码本身在
            成员卡的元信息与抽屉的「任务」一行里都是真实文本，信息一点不少。 */}
        <g>
          <rect x="18.4" y={isLeader ? 32.6 : 30.6} width="9.2" height="5.4" rx="1.6" fill="rgba(7,11,18,0.72)" stroke="rgba(120,186,235,0.32)" strokeWidth="0.6" />
        </g>
        {/* 四肢：四段胶囊，只有 4 个关节。 */}
        <rect x="9.4" y={isLeader ? 30.4 : 28.4} width="4.2" height="13" rx="2.1" fill={fill.body} opacity="0.86" />
        <rect x="32.4" y={isLeader ? 30.4 : 28.4} width="4.2" height="13" rx="2.1" fill={fill.body} opacity="0.86" />
        <rect x="16.4" y="48.4" width="5" height="12.4" rx="2.5" fill={fill.body} opacity="0.8" />
        <rect x="24.6" y="48.4" width="5" height="12.4" rx="2.5" fill={fill.body} opacity="0.8" />
        {/* 天线小球：心跳闪烁；stuck 时慢速红闪（CSS 侧区分）。 */}
        <circle cx="23" cy={isLeader ? 5.2 : 3.4} r="1.9" fill={dim ? '#FF5C7A' : fill.mask} className="persona-antenna" />
      </svg>
    </figure>
  );
}

/** 小人动作的中文名（供抽屉与图例复用）。 */
export function moodLabel(mood: FigureMood): string {
  return MOOD_GLYPH[mood];
}
