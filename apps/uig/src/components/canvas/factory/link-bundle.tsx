import { memo, useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { CatmullRomCurve3, MeshBasicMaterial, MeshStandardMaterial, RingGeometry, TubeGeometry, Vector3, type Mesh } from 'three';
import type { LinkModel } from '../../../lib/projection.ts';
import type { LinkPlacement } from './factory-layout.ts';
import { PALETTE } from './palette.ts';
import { boxGeo, sphereGeo } from './shared-assets.ts';

/**
 * 柔和低位依赖连线（单根顺滑圆弧管）。
 *
 * 旧版每条关系画 3 根并排粗管 + 两端环 + 呼吸缩放，顶点数与 draw call 都是现在的
 * 三倍，视觉上也乱。本版收敛为：
 *
 * - **一根** `tubeGeometry` 顺滑圆弧，管径按状态决定粗细（blocked 更细）；
 * - 两端各一个小圆环（保留「这是一条真实连接的端点」的语义）；
 * - `truncated` 只画前半段 + 两枚短虚线块，明确「这里被截断」；
 * - `blocked` 在中点插一枚小红柱，表示断点。
 *
 * 性能铁律：
 * - 曲线采样点全部在 `useMemo` 里算好；`useFrame` 内**复用预分配的 Vector3**
 *   （`curve.getPoint(t, reusable)`），绝不 `new Vector3()`；
 * - 只有 `!still && state === 'active'` 时才移动光点，其余状态零逐帧开销；
 * - 圆环 / 方块几何与全部材质来自模块级缓存，同一状态的所有连线共享同一份实例。
 */

/** 管径：主光管比旧版细一档，避免在等距投影下糊成一团。 */
const RADIUS = 0.02;
const TUBE_STEPS = 26;
const TUBE_RADIAL = 6;

const STATE_COLOR: Record<LinkModel['state'], string> = {
  idle: '#2E7A96',
  active: PALETTE.cyan,
  blocked: PALETTE.danger,
  truncated: PALETTE.amber,
};

const STATE_GLOW: Record<LinkModel['state'], number> = {
  idle: 0.45,
  active: 1.9,
  blocked: 1.7,
  truncated: 1.2,
};

/* ---- 模块级材质缓存（同一状态的所有连线共享） ---- */

const tubeMats = new Map<string, MeshStandardMaterial>();

/**
 * 光管材质。`stdMat` 不暴露 `toneMapped`，而发光件必须关掉它才能进 Bloom——
 * 因此这里自带一份按颜色缓存的实例（每种状态一份，不是每条线一份）。
 */
function tubeMat(state: LinkModel['state']): MeshStandardMaterial {
  const hit = tubeMats.get(state);
  if (hit) return hit;
  const color = STATE_COLOR[state];
  const mat = new MeshStandardMaterial({
    color,
    emissive: color,
    emissiveIntensity: STATE_GLOW[state],
    roughness: 0.34,
    metalness: 0.08,
    transparent: true,
    opacity: state === 'idle' ? 0.6 : 0.85,
    toneMapped: state === 'active',
  });
  tubeMats.set(state, mat);
  return mat;
}

const flatMats = new Map<string, MeshBasicMaterial>();

/** 不发光的小件（端环 / 断点 / 虚线块）共享的纯色材质。 */
function flatMat(color: string, opacity = 1): MeshBasicMaterial {
  const key = `${color}|${opacity.toFixed(2)}`;
  const hit = flatMats.get(key);
  if (hit) return hit;
  const mat = new MeshBasicMaterial({ color, transparent: opacity < 0.999, opacity, toneMapped: false });
  flatMats.set(key, mat);
  return mat;
}

/** 端环几何：所有连线同一个尺寸（线宽不随状态变化）。 */
const RING_GEO = new RingGeometry(0.045, 0.062, 16);
/** 光点几何：所有 active 连线共享。 */
const DOT_GEO = sphereGeo(0.034, 8);
/** 虚线 / 断点小方块。 */
const DASH_GEO = boxGeo(0.035, 0.035, 0.035);
const BREAK_GEO = boxGeo(0.026, 0.1, 0.026);

export interface LinkBundleProps {
  link: LinkPlacement;
  still?: boolean;
}

/** truncated 只取前 55% 的曲线，再由两枚短虚线块补出「点线」语义。 */
function truncatedCurve(curve: CatmullRomCurve3): CatmullRomCurve3 {
  const points: Vector3[] = [];
  for (let index = 0; index <= 8; index += 1) {
    points.push(curve.getPoint((0.55 * index) / 8));
  }
  return new CatmullRomCurve3(points, false, 'catmullrom', 0.4);
}

export const LinkBundle = memo(function LinkBundle({ link, still = false }: LinkBundleProps) {
  const state = link.link.state;
  const color = STATE_COLOR[state];
  /** `useFrame` 内复用的位置缓冲：只在挂载时分配一次。 */
  const reusable = useMemo(() => new Vector3(), []);
  const dot = useRef<Mesh>(null);

  /**
   * 依赖一律取**标量**：`link.from` / `link.to` 每次投影都是新数组，按数组做依赖会让
   * 每次轮询都重建曲线与管状几何（顶点 buffer + 上传 GPU），这正是首帧之后最顽固的
   * 抖动来源。坐标值不变时下面所有 `useMemo` 都命中缓存。
   */
  const fromX = link.from[0];
  const fromY = link.from[1];
  const fromZ = link.from[2];
  const toX = link.to[0];
  const toY = link.to[1];
  const toZ = link.to[2];
  const elevated = link.elevated;
  const blocked = state === 'blocked';

  // 向上拱起的弧线：同房间低位小弧，跨房间高架大弧。
  const curve = useMemo(() => {
    const a = new Vector3(fromX, fromY, fromZ);
    const b = new Vector3(toX, toY, toZ);
    const lift = elevated ? 0.9 + a.distanceTo(b) * 0.045 : 0.24;
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y += lift;
    return new CatmullRomCurve3([a, mid, b], false, 'catmullrom', 0.4);
  }, [fromX, fromY, fromZ, toX, toY, toZ, elevated]);

  /**
   * truncated：只取前 55% 的一段曲线，再由两枚短虚线块补出「点线」语义。
   *
   * 曲线、管状几何、端环 / 断点 / 虚线位置一起在这里算完并缓存：`TubeGeometry`
   * 才是真正的开销（26×7 顶点 + GPU 上传），不能留在 JSX 的 `args` 里——那里每次
   * 渲染都是新数组，React Three Fiber 会当作参数变化重建整份几何。
   */
  const shape = useMemo(() => {
    const curves = state === 'truncated'
      ? [truncatedCurve(curve)]
      : [curve];
    const tubeRadial = blocked ? RADIUS * 0.7 : RADIUS;
    return {
      tubes: curves.map(item => new TubeGeometry(item, TUBE_STEPS, tubeRadial, TUBE_RADIAL, false)),
      from: new Vector3(fromX, fromY, fromZ),
      to: new Vector3(toX, toY, toZ),
      mid: curve.getPoint(0.5),
      dashes: state === 'truncated' ? [0.62, 0.74].map(t => curve.getPoint(t)) : [],
    };
  }, [curve, state, blocked, fromX, fromY, fromZ, toX, toY, toZ]);

  /** 轮询重建几何时必须自己回收旧的顶点 buffer（R3F 不会替我们释放 `geometry` 属性）。 */
  useEffect(() => () => {
    for (const tube of shape.tubes) tube.dispose();
  }, [shape]);

  const phaseRef = useRef(0);

  useFrame((_, delta) => {
    if (still || state !== 'active') return;
    const mesh = dot.current;
    if (!mesh) return;
    // 本地累计相位（上限 100ms），免疫 frameloop 切换导致的全局 clock 归零跳变。
    phaseRef.current = (phaseRef.current + Math.min(delta, 0.1) * 0.5) % 1;
    // 复用同一个 Vector3：零分配。
    curve.getPoint(phaseRef.current, reusable);
    mesh.position.copy(reusable);
  });

  const ringOpacity = state === 'idle' ? 0.55 : 0.9;
  const mat = tubeMat(state);

  return (
    <group>
      {shape.tubes.map((tube, index) => (
        <mesh key={index} geometry={tube} material={mat} dispose={null} />
      ))}

      {/* 两端小圆环：端点语义，静态。 */}
      {[shape.from, shape.to].map((point, index) => (
        <mesh
          key={index}
          geometry={RING_GEO}
          material={flatMat(color, ringOpacity)}
          position={point}
          rotation={[-Math.PI / 2, 0, 0]}
        />
      ))}

      {/* truncated：两枚短虚线块，明确「点线」。 */}
      {shape.dashes.map((point, index) => (
        <mesh key={index} geometry={DASH_GEO} material={flatMat(color)} position={point} />
      ))}

      {/* active：沿路径流动的数据光点（仅在 active 时挂载）。 */}
      {state === 'active' ? <mesh ref={dot} geometry={DOT_GEO} material={flatMat('#BFEEFF', 0.95)} /> : null}

      {/* blocked：断点处一枚小红柱，显式表达「断在这里」。 */}
      {state === 'blocked' ? <mesh geometry={BREAK_GEO} material={flatMat(PALETTE.danger)} position={shape.mid} /> : null}
    </group>
  );
});

/**
 * 大厅地面上的低位引导光轨：连接外围街区与核心办公区。
 *
 * 极轻量的静态地板微光条——没有动画、没有光点、没有逐帧写入；它只是把「外围街区
 * 从哪个方向接到大厅」这条真实空间关系画出来。
 */
export const CorridorTrack = memo(function CorridorTrack({
  from,
  to,
}: {
  from: [number, number, number];
  to: [number, number, number];
  still?: boolean;
}) {
  /** 同样按标量记忆化：上位按 `districts / extent` 重算时数组引用会变，坐标值通常不变。 */
  const fromX = from[0];
  const fromZ = from[2];
  const toX = to[0];
  const toZ = to[2];

  const tube = useMemo(() => {
    const a = new Vector3(fromX, 0.03, fromZ);
    const b = new Vector3(toX, 0.03, toZ);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    const curve = new CatmullRomCurve3([a, mid, b], false, 'catmullrom', 0.2);
    return new TubeGeometry(curve, 20, 0.03, 5, false);
  }, [fromX, fromZ, toX, toZ]);

  /** 位置变化后回收旧几何，避免每次轮询都漏一份顶点 buffer。 */
  useEffect(() => () => tube.dispose(), [tube]);

  return <mesh geometry={tube} material={flatMat(PALETTE.steel, 0.22)} dispose={null} />;
});
