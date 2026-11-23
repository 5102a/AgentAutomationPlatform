import { memo, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { CatmullRomCurve3, MeshBasicMaterial, MeshStandardMaterial, RingGeometry, Vector3, type Mesh } from 'three';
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

export const LinkBundle = memo(function LinkBundle({ link, still = false }: LinkBundleProps) {
  const state = link.link.state;
  const color = STATE_COLOR[state];
  /** `useFrame` 内复用的位置缓冲：只在挂载时分配一次。 */
  const reusable = useMemo(() => new Vector3(), []);
  const dot = useRef<Mesh>(null);

  // 向上拱起的弧线：同房间低位小弧，跨房间高架大弧。
  const curve = useMemo(() => {
    const a = new Vector3(link.from[0], link.from[1], link.from[2]);
    const b = new Vector3(link.to[0], link.to[1], link.to[2]);
    const lift = link.elevated ? 0.9 + a.distanceTo(b) * 0.045 : 0.24;
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y += lift;
    return new CatmullRomCurve3([a, mid, b], false, 'catmullrom', 0.4);
  }, [link.from, link.to, link.elevated]);

  /**
   * truncated：只取前 55% 的一段曲线，再由两枚短虚线块补出「点线」语义。
   * 所有采样都在 `useMemo` 里完成，`useFrame` 不再碰几何。
   */
  const drawn = useMemo(() => {
    if (state !== 'truncated') return [curve];
    const points: Vector3[] = [];
    for (let index = 0; index <= 8; index += 1) {
      points.push(curve.getPoint((0.55 * index) / 8));
    }
    return [new CatmullRomCurve3(points, false, 'catmullrom', 0.4)];
  }, [curve, state]);

  /** 端环、断点与虚线位置：全部预计算（不在渲染体内每次 new）。 */
  const geometry = useMemo(
    () => ({
      tubeRadial: state === 'blocked' ? RADIUS * 0.7 : RADIUS,
      from: new Vector3(link.from[0], link.from[1], link.from[2]),
      to: new Vector3(link.to[0], link.to[1], link.to[2]),
      mid: curve.getPoint(0.5),
      dashes: state === 'truncated' ? [0.62, 0.74].map(t => curve.getPoint(t)) : [],
    }),
    [curve, link.from, link.to, state],
  );

  useFrame(clock => {
    if (still || state !== 'active') return;
    const mesh = dot.current;
    if (!mesh) return;
    const t = (clock.clock.elapsedTime * 0.5) % 1;
    // 复用同一个 Vector3：零分配。
    curve.getPoint(t, reusable);
    mesh.position.copy(reusable);
  });

  const ringOpacity = state === 'idle' ? 0.55 : 0.9;
  const mat = tubeMat(state);

  return (
    <group>
      {drawn.map((tube, index) => (
        <mesh key={index} material={mat}>
          <tubeGeometry args={[tube, TUBE_STEPS, geometry.tubeRadial, TUBE_RADIAL, false]} />
        </mesh>
      ))}

      {/* 两端小圆环：端点语义，静态。 */}
      {[geometry.from, geometry.to].map((point, index) => (
        <mesh
          key={index}
          geometry={RING_GEO}
          material={flatMat(color, ringOpacity)}
          position={point}
          rotation={[-Math.PI / 2, 0, 0]}
        />
      ))}

      {/* truncated：两枚短虚线块，明确「点线」。 */}
      {geometry.dashes.map((point, index) => (
        <mesh key={index} geometry={DASH_GEO} material={flatMat(color)} position={point} />
      ))}

      {/* active：沿路径流动的数据光点（仅在 active 时挂载）。 */}
      {state === 'active' ? <mesh ref={dot} geometry={DOT_GEO} material={flatMat('#BFEEFF', 0.95)} /> : null}

      {/* blocked：断点处一枚小红柱，显式表达「断在这里」。 */}
      {state === 'blocked' ? <mesh geometry={BREAK_GEO} material={flatMat(PALETTE.danger)} position={geometry.mid} /> : null}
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
  const curve = useMemo(() => {
    const a = new Vector3(from[0], 0.03, from[2]);
    const b = new Vector3(to[0], 0.03, to[2]);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    return new CatmullRomCurve3([a, mid, b], false, 'catmullrom', 0.2);
  }, [from, to]);

  return (
    <mesh material={flatMat(PALETTE.steel, 0.22)}>
      <tubeGeometry args={[curve, 20, 0.03, 5, false]} />
    </mesh>
  );
});
