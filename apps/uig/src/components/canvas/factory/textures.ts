import {
  CanvasTexture,
  DataTexture,
  NearestFilter,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  type Texture,
} from 'three';
import { PALETTE } from './palette.ts';

/**
 * 程序化贴图：全部用 Canvas2D 现画，**零外部资产**。
 *
 * 为什么不用 drei 的环境预设或贴图文件：编辑器的 CSP 是
 * `default-src 'self'`，发行校验逐文件 SHA-256 且要求完全离线；drei 的
 * `Environment` 预设会去拉 CDN 的 HDR，直接违反离线红线。地砖网格在
 * 设计稿 §4.4 里也明确要求「网格线不做 emissive」——它必须看起来像被灯照到的
 * 金属地面，而不是自己发光的电路板。
 */

/** 一格地砖的世界尺寸（1u 网格的两倍，保证贴图密度与小人比例协调）。 */
export const FLOOR_TILE_WORLD = 4;

/**
 * 无 DOM 环境（SSR、单测、Worker）的兜底贴图。
 *
 * 这里以前写的是 `new CanvasTexture(undefined as unknown as HTMLCanvasElement)`：
 * 那个强转把一个**不存在的** canvas 硬塞进 `CanvasTexture`，类型检查被绕过，
 * 运行时拿到的是一个 `image === undefined` 的纹理——任何 `texture.image.width`
 * 的读取都会炸，而且报错点离这里很远。
 *
 * 改成 `DataTexture`：它是一个类型完整的真实纹理（1×1 全透明 RGBA），
 * `image` 是一个真实的 `{ data, width, height }`，渲染器按正常路径处理即可。
 * 同时显式 `needsUpdate = true`，否则 1×1 数据不会上传到 GPU。
 */
function createFallbackTexture(): Texture {
  const texture = new DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, RGBAFormat, UnsignedByteType);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/**
 * 深空金属网格地砖。
 *
 * 尺寸 256×256：一个 tile 里画 8×8 个小格 + 4 道粗网格 + 四角角标。
 * `NearestFilter` 关掉 mipmap 模糊，让远处的地砖仍然是硬边网格——这比
 * 线性过滤更接近「金属板」的观感，也更便宜。
 */
export function createFloorTexture(): Texture {
  const size = 256;
  const canvas = typeof document === 'undefined' ? null : document.createElement('canvas');
  // 服务端 / 无头环境没有 DOM：返回 1×1 兜底纹理，绝不抛错、也绝不伪造 canvas。
  if (canvas === null) return createFallbackTexture();
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return new CanvasTexture(canvas);

  // 底色：深曜石。四个角略亮，模拟金属板受光不均。
  ctx.fillStyle = PALETTE.floor;
  ctx.fillRect(0, 0, size, size);
  const wash = ctx.createRadialGradient(size / 2, size / 2, 8, size / 2, size / 2, size * 0.72);
  wash.addColorStop(0, 'rgba(24, 37, 58, 0.55)');
  wash.addColorStop(1, 'rgba(7, 11, 18, 0)');
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, size, size);

  // 细网格：8×8，1px 暗钢线。绝不发光。
  ctx.strokeStyle = PALETTE.floorGrid;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  for (let i = 1; i < 8; i += 1) {
    const at = Math.round((i / 8) * size) + 0.5;
    ctx.moveTo(at, 0);
    ctx.lineTo(at, size);
    ctx.moveTo(0, at);
    ctx.lineTo(size, at);
  }
  ctx.stroke();

  // 粗网格：把整块砖切成 2×2 的四块面板，交界处更亮一档。
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#1B2C45';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, size - 2, size - 2);
  ctx.beginPath();
  ctx.moveTo(size / 2, 0);
  ctx.lineTo(size / 2, size);
  ctx.moveTo(0, size / 2);
  ctx.lineTo(size, size / 2);
  ctx.stroke();

  // 四角微细角标：工业面板的识别符号（不发光，只是明度差）。
  ctx.strokeStyle = '#233A55';
  ctx.lineWidth = 2;
  const tick = 14;
  for (const [x, y, dx, dy] of [
    [6, 6, 1, 1],
    [size - 6, 6, -1, 1],
    [6, size - 6, 1, -1],
    [size - 6, size - 6, -1, -1],
  ] as const) {
    ctx.beginPath();
    ctx.moveTo(x, y + dy * tick);
    ctx.lineTo(x, y);
    ctx.lineTo(x + dx * tick, y);
    ctx.stroke();
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.magFilter = NearestFilter;
  texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.anisotropy = 4;
  return texture;
}

/**
 * 全息屏的扫描线贴图（带自发光 alpha）。
 *
 * 只给 `<meshBasicMaterial map=… transparent>` 用：它不是「网格」，而是
 * 「屏幕上的光」，所以允许亮——但强度由材质 `opacity` 与 Bloom 阈值共同约束。
 */
export function createHoloTexture(): Texture {
  const width = 64;
  const height = 64;
  const canvas = typeof document === 'undefined' ? null : document.createElement('canvas');
  // 与地砖同口径：无 DOM 时给 1×1 兜底纹理，不做 `undefined as unknown as …` 强转。
  if (canvas === null) return createFallbackTexture();
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return new CanvasTexture(canvas);
  ctx.fillStyle = 'rgba(56, 211, 255, 0.12)';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = 'rgba(56, 211, 255, 0.42)';
  for (let y = 0; y < height; y += 4) ctx.fillRect(0, y, width, 1);
  ctx.fillStyle = 'rgba(200, 245, 255, 0.5)';
  ctx.fillRect(0, 0, width, 1);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  return texture;
}

/** 一张贴图在给定世界尺寸下应当重复多少次（保持每格 1u 的密度）。 */
export function repeatOf(worldSize: number, tile = FLOOR_TILE_WORLD): number {
  return Math.max(1, worldSize / tile);
}
