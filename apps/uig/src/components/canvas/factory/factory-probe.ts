/**
 * 工厂画质探针（`high` / `low` / `off`）。
 *
 * 判定顺序写死在 `docs/m6-uig-plan.md` §4.5，逐条对应：
 *
 * ```
 * 用户手动覆盖（localStorage）
 *   → VITE_AAP_FACTORY_QUALITY（构建期显式指定）
 *   → prefers-reduced-motion ? low
 *   → 离屏 canvas 拿不到 WebGL2/WebGL 上下文 ? off
 *   → navigator.deviceMemory < 4 ? low
 *   → high
 * ```
 *
 * 三条纪律：
 *
 * 1. **绝不向 window 抛异常**：`browser.e2e.ts` 的 `pageErrors` 是零容忍断言，
 *    任何 WebGL 初始化失败都必须在这里被吃掉并降级。
 * 2. **绝不在无 DOM 环境崩溃**：单测与 Node 侧调用返回 `off`，因为那里本来就
 *    没有画布。
 * 3. **探针结果只在模块作用域算一次**（`probeFactoryQuality` 有缓存），避免每次
 *    渲染都建一个离屏 canvas。
 */

export type FactoryQuality = 'high' | 'low' | 'off';

/** localStorage 里用户手动覆盖质量的键。 */
export const QUALITY_STORAGE_KEY = 'aap.uig.factory.quality';

const VALID: readonly FactoryQuality[] = ['high', 'low', 'off'];

function isQuality(value: unknown): value is FactoryQuality {
  return typeof value === 'string' && (VALID as readonly string[]).includes(value);
}

/** 构建期显式覆盖：`VITE_AAP_FACTORY_QUALITY=off|low|high`。 */
function buildTimeQuality(): FactoryQuality | null {
  try {
    const raw = import.meta.env?.VITE_AAP_FACTORY_QUALITY;
    return isQuality(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** 用户手动覆盖：任何异常（隐私模式、配额、坏 JSON）都退化为「没有覆盖」。 */
export function readUserQuality(): FactoryQuality | null {
  try {
    const raw = localStorage.getItem(QUALITY_STORAGE_KEY);
    return isQuality(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** 写入用户覆盖；传 `null` 清除。写失败静默——它只是本地偏好。 */
export function writeUserQuality(value: FactoryQuality | null): void {
  try {
    if (value === null) localStorage.removeItem(QUALITY_STORAGE_KEY);
    else localStorage.setItem(QUALITY_STORAGE_KEY, value);
  } catch {
    /* 隐私模式下忽略。 */
  }
}

/**
 * 离屏探测 WebGL 能力。
 *
 * 返回 `'webgl2'` / `'webgl1'` / `null`。取到上下文之后**立刻释放**（`loseContext`
 * 与移除 canvas），否则每次探针都会占一个浏览器 WebGL 上下文（Chrome 上限约 16 个，
 * 耗尽后所有 canvas 都会创建失败）。
 */
export function probeWebGL(): 'webgl2' | 'webgl1' | null {
  if (typeof document === 'undefined') return null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const attributes: WebGLContextAttributes = { failIfMajorPerformanceCaveat: false, antialias: false };
    const gl2 = canvas.getContext('webgl2', attributes) as WebGL2RenderingContext | null;
    if (gl2) {
      gl2.getExtension('WEBGL_lose_context')?.loseContext();
      return 'webgl2';
    }
    const gl1 = canvas.getContext('webgl', attributes) as WebGLRenderingContext | null;
    if (gl1) {
      gl1.getExtension('WEBGL_lose_context')?.loseContext();
      return 'webgl1';
    }
    return null;
  } catch {
    return null;
  } finally {
    canvas?.remove();
  }
}

function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function deviceMemory(): number | null {
  const value = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

let cached: FactoryQuality | null = null;

/** 计算（并缓存）当前环境的质量档位。 */
export function probeFactoryQuality(): FactoryQuality {
  if (cached !== null) return cached;
  cached = computeQuality();
  return cached;
}

function computeQuality(): FactoryQuality {
  const user = readUserQuality();
  if (user !== null) return user;
  const build = buildTimeQuality();
  if (build !== null) return build;
  // 无 DOM（Node、SSR、测试）：没有画布可画，直接降级。
  if (typeof document === 'undefined') return 'off';
  if (prefersReducedMotion()) return 'low';
  if (probeWebGL() === null) return 'off';
  const memory = deviceMemory();
  if (memory !== null && memory < 4) return 'low';
  return 'high';
}

/** 清空缓存（单测与 HUD 手动切换时用）。 */
export function resetQualityCache(): void {
  cached = null;
}

/** 质量档位的中文名（HUD 切换按钮与降级提示条共用）。 */
export const QUALITY_LABEL: Record<FactoryQuality, string> = {
  high: '高画质',
  low: '标准',
  off: '拓扑降级',
};

/**
 * WebGL 上下文丢失的安全网。
 *
 * 监听画布元素上的 `webglcontextlost` 并**阻止默认行为**（阻止默认会让浏览器
 * 有机会恢复），然后回调调用方降级。不向 window 抛任何东西。
 */
export function watchContextLoss(
  canvas: HTMLCanvasElement | null,
  onLost: () => void,
): () => void {
  if (canvas === null) return () => {};
  const handler = (event: Event) => {
    event.preventDefault();
    onLost();
  };
  canvas.addEventListener('webglcontextlost', handler, { passive: false });
  return () => canvas.removeEventListener('webglcontextlost', handler);
}
