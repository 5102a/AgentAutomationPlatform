import {
  CanvasTexture,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  type Texture,
} from 'three';

/**
 * 程序化 2D Canvas 贴图库（零外链、全缓存、低显存占用）。
 *
 * 性能核心：
 * - 木地板、茶水间瓷砖、夜景落地窗、数据监控大屏、地毯中文标签、角色头顶胶囊全部
 *   由 Canvas2D 一次性绘制并上传 GPU，带缓存复用；
 * - 取代大量 drei `<Html>` DOM 节点，彻底消灭每帧 WebGL→DOM layout thrashing。
 */

export const FLOOR_TILE_WORLD = 6;

function createFallbackTexture(): Texture {
  const texture = new DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, RGBAFormat, UnsignedByteType);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function makeCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

/* ==========================================================================
   1. 温润浅橡木拼花木地板（缓存单例）
   ========================================================================== */

let cachedWoodFloor: Texture | null = null;

export function getWoodFloorTexture(): Texture {
  if (cachedWoodFloor) return cachedWoodFloor;
  const surface = makeCanvas(512, 512);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  const plankColors = ['#D4A068', '#CC965D', '#DAA870', '#C68E54', '#D09B63', '#D7A36B'];
  const rows = 8;
  const rowH = canvas.height / rows;

  ctx.fillStyle = '#B57E48';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (let row = 0; row < rows; row += 1) {
    const y = row * rowH;
    const offset = (row % 2 === 0 ? 0 : 128) + ((row * 53) % 96);
    const cols = 3;
    const colW = canvas.width / 2;
    for (let c = -1; c < cols; c += 1) {
      const x = c * colW + (offset % colW) - colW;
      const color = plankColors[(row * 5 + c + 12) % plankColors.length]!;
      ctx.fillStyle = color;
      ctx.fillRect(x + 1, y + 1, colW - 2, rowH - 2);

      // 细腻木纹纤维线条（柔和低对比，增加温润质感）
      ctx.strokeStyle = 'rgba(130, 82, 38, 0.14)';
      ctx.lineWidth = 1;
      for (let g = 0; g < 5; g += 1) {
        const gy = y + 8 + g * ((rowH - 14) / 5);
        ctx.beginPath();
        ctx.moveTo(x + 4, gy);
        ctx.bezierCurveTo(x + colW * 0.35, gy + 2, x + colW * 0.65, gy - 2, x + colW - 4, gy);
        ctx.stroke();
      }

      // 轻微亮边模拟清漆反光
      ctx.fillStyle = 'rgba(255, 240, 215, 0.08)';
      ctx.fillRect(x + 2, y + 2, colW - 4, 4);
    }
    // 水平板缝
    ctx.fillStyle = 'rgba(98, 60, 28, 0.35)';
    ctx.fillRect(0, y, canvas.width, 1.5);
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.anisotropy = 4;
  cachedWoodFloor = texture;
  return texture;
}

/** 保持兼容导出名。 */
export function createFloorTexture(): Texture {
  return getWoodFloorTexture();
}

export function repeatOf(worldSize: number, tile = FLOOR_TILE_WORLD): number {
  return Math.max(1, worldSize / tile);
}

/* ==========================================================================
   2. 茶水间浅灰方格瓷砖贴图（缓存单例）
   ========================================================================== */

let cachedTileFloor: Texture | null = null;

export function getTileFloorTexture(): Texture {
  if (cachedTileFloor) return cachedTileFloor;
  const surface = makeCanvas(256, 256);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  ctx.fillStyle = '#C6CFD9';
  ctx.fillRect(0, 0, 256, 256);

  const cells = 4;
  const step = 256 / cells;
  for (let r = 0; r < cells; r += 1) {
    for (let c = 0; c < cells; c += 1) {
      ctx.fillStyle = (r + c) % 2 === 0 ? '#CDD5DF' : '#C2CBD6';
      ctx.fillRect(c * step + 1, r * step + 1, step - 2, step - 2);
    }
  }
  ctx.strokeStyle = 'rgba(90, 106, 126, 0.28)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= cells; i += 1) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 256);
    ctx.moveTo(0, p);
    ctx.lineTo(256, p);
    ctx.stroke();
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  cachedTileFloor = texture;
  return texture;
}

/* ==========================================================================
   3. 后墙全景城市夜景落地窗贴图（缓存单例）
   ========================================================================== */

let cachedCityWindow: Texture | null = null;

export function getCityWindowTexture(): Texture {
  if (cachedCityWindow) return cachedCityWindow;
  const surface = makeCanvas(512, 256);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  // 夜空渐变
  const sky = ctx.createLinearGradient(0, 0, 0, 256);
  sky.addColorStop(0, '#13284A');
  sky.addColorStop(0.55, '#254C7E');
  sky.addColorStop(0.88, '#4F7DAE');
  sky.addColorStop(1, '#7CA2C9');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 512, 256);

  // 远景建筑剪影
  const buildings = [
    [12, 110, 42, 146],
    [60, 72, 48, 184],
    [116, 126, 38, 130],
    [164, 58, 56, 198],
    [228, 96, 44, 160],
    [280, 64, 52, 192],
    [340, 108, 46, 148],
    [396, 80, 54, 176],
    [458, 118, 42, 138],
  ] as const;

  buildings.forEach(([x, y, w, h], idx) => {
    ctx.fillStyle = idx % 2 === 0 ? '#1C365C' : '#244570';
    ctx.fillRect(x, y, w, h);
    // 细小暖白建筑窗灯
    for (let wy = y + 10; wy < 246; wy += 14) {
      for (let wx = x + 6; wx < x + w - 8; wx += 10) {
        if (((wx * 7 + wy * 13 + idx * 5) % 11) > 4) {
          ctx.fillStyle = ((wx + wy) % 3 === 0) ? 'rgba(255, 236, 179, 0.72)' : 'rgba(186, 224, 255, 0.55)';
          ctx.fillRect(wx, wy, 5, 7);
        }
      }
    }
  });

  // 玻璃柔和斜向高光
  ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.beginPath();
  ctx.moveTo(80, 0);
  ctx.lineTo(155, 0);
  ctx.lineTo(70, 256);
  ctx.lineTo(-5, 256);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(310, 0);
  ctx.lineTo(355, 0);
  ctx.lineTo(270, 256);
  ctx.lineTo(225, 256);
  ctx.closePath();
  ctx.fill();

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  cachedCityWindow = texture;
  return texture;
}

/* ==========================================================================
   4. 后墙 4 块数据监控大屏贴图（按真实统计值缓存）
   ========================================================================== */

export interface WallMetrics {
  readonly running: number;
  readonly review: number;
  readonly delivered: number;
  readonly failed: number;
  readonly queued: number;
}

const monitorCache = new Map<string, Texture>();

export function getMonitorWallTexture(kind: 'line' | 'bar' | 'donut' | 'list', m: WallMetrics): Texture {
  const key = `${kind}:${m.running}:${m.review}:${m.delivered}:${m.failed}:${m.queued}`;
  const hit = monitorCache.get(key);
  if (hit) {
    // 真 LRU：命中后刷新队尾，防止热点监控贴图被 FIFO 淘汰
    monitorCache.delete(key);
    monitorCache.set(key, hit);
    return hit;
  }

  // 控制缓存规模，避免长期运行内存增长
  if (monitorCache.size > 48) {
    const oldest = monitorCache.keys().next().value;
    if (oldest) {
      monitorCache.get(oldest)?.dispose();
      monitorCache.delete(oldest);
    }
  }

  const surface = makeCanvas(256, 160);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  // 深海蓝数据屏底色
  ctx.fillStyle = '#0D1C2E';
  ctx.fillRect(0, 0, 256, 160);

  // 顶部微亮装饰条
  ctx.fillStyle = '#18314D';
  ctx.fillRect(0, 0, 256, 22);
  ctx.fillStyle = '#38D3FF';
  ctx.fillRect(10, 8, 28, 5);
  ctx.fillStyle = '#2FDDA0';
  ctx.fillRect(44, 8, 16, 5);

  // 微弱参考网格
  ctx.strokeStyle = 'rgba(72, 130, 180, 0.16)';
  ctx.lineWidth = 1;
  for (let y = 44; y < 145; y += 26) {
    ctx.beginPath();
    ctx.moveTo(16, y);
    ctx.lineTo(240, y);
    ctx.stroke();
  }

  const total = Math.max(1, m.running + m.review + m.delivered + m.failed + m.queued);

  if (kind === 'line') {
    const pts = [
      [20, 122],
      [56, 98],
      [92, 110],
      [130, 74 - Math.min(24, m.running * 6)],
      [168, 86 - Math.min(18, m.delivered * 4)],
      [204, 58 - Math.min(16, m.review * 3)],
      [238, 66],
    ] as const;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.strokeStyle = '#2FDDA0';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    ctx.lineTo(238, 144);
    ctx.lineTo(20, 144);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 50, 0, 145);
    grad.addColorStop(0, 'rgba(47, 221, 160, 0.32)');
    grad.addColorStop(1, 'rgba(47, 221, 160, 0.0)');
    ctx.fillStyle = grad;
    ctx.fill();
  } else if (kind === 'bar') {
    const bars = [
      { v: m.running, color: '#38D3FF' },
      { v: m.review, color: '#FFC24B' },
      { v: m.delivered, color: '#2FDDA0' },
      { v: m.queued, color: '#6B82A3' },
      { v: m.failed, color: '#FF5C7A' },
    ];
    const maxV = Math.max(2, ...bars.map(b => b.v));
    bars.forEach((b, i) => {
      const h = Math.max(12, Math.round((b.v / maxV) * 94));
      const x = 28 + i * 42;
      ctx.fillStyle = b.color;
      ctx.fillRect(x, 140 - h, 24, h);
    });
  } else if (kind === 'donut') {
    const cx = 86;
    const cy = 92;
    const r = 42;
    const slices = [
      { v: m.delivered, color: '#2FDDA0' },
      { v: m.running, color: '#38D3FF' },
      { v: m.review, color: '#FFC24B' },
      { v: m.failed, color: '#FF5C7A' },
      { v: m.queued, color: '#6B82A3' },
    ];
    let angle = -Math.PI / 2;
    for (const s of slices) {
      if (s.v <= 0) continue;
      const sweep = (s.v / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, angle, angle + sweep);
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 14;
      ctx.stroke();
      angle += sweep;
    }
    // 右侧图例条
    slices.forEach((s, idx) => {
      const ly = 48 + idx * 20;
      ctx.fillStyle = s.color;
      ctx.fillRect(154, ly, 10, 10);
      ctx.fillStyle = '#9BB2CC';
      ctx.fillRect(170, ly + 2, 46 + (idx % 2) * 18, 6);
    });
  } else {
    // list 监控卡片
    const rows = [
      { color: '#2FDDA0', pct: (m.delivered + m.running) / total },
      { color: '#38D3FF', pct: Math.max(0.25, m.running / total) },
      { color: '#FFC24B', pct: Math.max(0.2, m.review / total) },
      { color: '#FF5C7A', pct: Math.max(0.15, m.failed / total) },
    ];
    rows.forEach((row, idx) => {
      const y = 40 + idx * 28;
      ctx.fillStyle = '#152A42';
      ctx.fillRect(18, y, 220, 18);
      ctx.fillStyle = row.color;
      ctx.fillRect(18, y, 5, 18);
      ctx.fillStyle = '#335375';
      ctx.fillRect(32, y + 6, Math.round(180 * Math.min(1, Math.max(0.18, row.pct))), 6);
    });
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  monitorCache.set(key, texture);
  return texture;
}

/* ==========================================================================
   5. 地毯贴图（带内镶边框 + 清晰中文区名，零 <Html> 开销）
   ========================================================================== */

const rugCache = new Map<string, Texture>();

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function getRugTexture(
  label: string,
  fill: string,
  border: string,
  options: { shape?: 'rect' | 'circle'; subtitle?: string } = {},
): Texture {
  const shape = options.shape ?? 'rect';
  const subtitle = options.subtitle ?? '';
  const key = `${shape}|${fill}|${border}|${label}|${subtitle}`;
  const hit = rugCache.get(key);
  if (hit) {
    rugCache.delete(key);
    rugCache.set(key, hit);
    return hit;
  }

  if (rugCache.size > 128) {
    const oldest = rugCache.keys().next().value;
    if (oldest) {
      rugCache.get(oldest)?.dispose();
      rugCache.delete(oldest);
    }
  }

  const w = 512;
  const h = shape === 'circle' ? 512 : 416;
  const surface = makeCanvas(w, h);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  if (shape === 'circle') {
    const cx = w / 2;
    const cy = h / 2;
    ctx.beginPath();
    ctx.arc(cx, cy, w * 0.48, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx, cy, w * 0.43, 0, Math.PI * 2);
    ctx.strokeStyle = border;
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.font = '600 44px "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(242, 247, 255, 0.88)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(truncateLabel(label, 8), cx, h * 0.82);
  } else {
    // 柔和织物底色
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, w, h);

    // 轻微织物斜纹微理
    ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
    for (let y = 0; y < h; y += 8) {
      ctx.fillRect(0, y, w, 2);
    }

    // 内镶边框线（参考图同款精致双线效果）
    ctx.strokeStyle = border;
    ctx.lineWidth = 5;
    ctx.strokeRect(14, 14, w - 28, h - 28);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 24, w - 48, h - 48);

    // 靠前侧印刷体中文区名
    ctx.font = '700 38px "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(242, 247, 255, 0.92)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(truncateLabel(label, 12), w / 2, h - (subtitle ? 68 : 54));

    if (subtitle) {
      ctx.font = '500 22px "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(220, 232, 248, 0.72)';
      ctx.fillText(truncateLabel(subtitle, 20), w / 2, h - 32);
    }
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.anisotropy = 4;
  rugCache.set(key, texture);
  return texture;
}

/* ==========================================================================
   6. 头顶状态胶囊 Sprite 贴图（参考图同款：深蓝胶囊 + 发光点 + 白字，零 DOM）
   ========================================================================== */

const badgeCache = new Map<string, Texture>();

export function getBadgeSpriteTexture(
  label: string,
  dotColor: string,
  options: { highlight?: boolean; icon?: 'crown' | 'none'; dark?: boolean } = {},
): Texture {
  const highlight = options.highlight ?? false;
  const icon = options.icon ?? 'none';
  const dark = options.dark ?? false;
  const text = truncateLabel(label, 10);
  const key = `${text}|${dotColor}|${highlight ? 1 : 0}|${icon}|${dark ? 1 : 0}`;
  const hit = badgeCache.get(key);
  if (hit) {
    badgeCache.delete(key);
    badgeCache.set(key, hit);
    return hit;
  }

  if (badgeCache.size > 320) {
    const oldest = badgeCache.keys().next().value;
    if (oldest) {
      badgeCache.get(oldest)?.dispose();
      badgeCache.delete(oldest);
    }
  }

  const w = 320;
  const h = 88;
  const surface = makeCanvas(w, h);
  if (!surface) return createFallbackTexture();
  const { canvas, ctx } = surface;

  ctx.clearRect(0, 0, w, h);

  // 动态测量文字宽度，让胶囊紧致贴合内容
  ctx.font = '600 30px "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif';
  const metrics = ctx.measureText(text);
  const pillW = Math.min(w - 16, Math.max(128, Math.ceil(metrics.width) + 74));
  const pillH = 56;
  const x = (w - pillW) / 2;
  const y = (h - pillH) / 2;
  const r = pillH / 2;

  // 柔和阴影
  ctx.save();
  ctx.fillStyle = 'rgba(5, 11, 22, 0.55)';
  roundRect(ctx, x, y + 4, pillW, pillH, r);
  ctx.fill();
  ctx.restore();

  // 深海蓝胶囊主体
  ctx.fillStyle = dark ? 'rgba(26, 29, 44, 0.94)' : 'rgba(17, 29, 46, 0.93)';
  roundRect(ctx, x, y, pillW, pillH, r);
  ctx.fill();

  // 胶囊描边
  ctx.strokeStyle = highlight ? '#38D3FF' : dark ? 'rgba(140, 135, 168, 0.55)' : 'rgba(130, 180, 225, 0.34)';
  ctx.lineWidth = highlight ? 3 : 2;
  roundRect(ctx, x, y, pillW, pillH, r);
  ctx.stroke();

  // 状态圆点（或 Leader 标志）
  const dotX = x + 28;
  const dotY = y + pillH / 2;
  if (!dark) {
    ctx.beginPath();
    ctx.arc(dotX, dotY, 11, 0, Math.PI * 2);
    ctx.fillStyle = `${dotColor}38`;
    ctx.fill();
  }
  ctx.beginPath();
  ctx.arc(dotX, dotY, 7, 0, Math.PI * 2);
  ctx.fillStyle = dotColor;
  ctx.fill();

  // 文字
  ctx.fillStyle = dark ? '#B8B3CF' : '#F2F7FF';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(icon === 'crown' ? `♛ ${text}` : text, dotX + 18, dotY + 1);

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  badgeCache.set(key, texture);
  return texture;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** 保持兼容导出（供潜在引用）。 */
export function createHoloTexture(): Texture {
  return getMonitorWallTexture('line', { running: 1, review: 1, delivered: 1, failed: 0, queued: 0 });
}
