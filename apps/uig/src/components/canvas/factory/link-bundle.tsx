import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { CatmullRomCurve3, Vector3 } from 'three';
import type { Group, Mesh } from 'three';
import type { LinkModel } from '../../../lib/projection.ts';
import type { LinkPlacement } from './factory-layout.ts';
import { PALETTE, TONE_COLOR } from './palette.ts';

/**
 * 立体发光连线——「线组合」。
 *
 * 每条关系画成 **3 根并排细光管 + 两端小环**（设计稿 §4.4 的 `LinkBundle`），
 * 而不是一条单线：线束的粗细、根数与端点环共同表达「这是一束真实依赖」。
 *
 * 四种状态（`LinkModel.state`）的视觉口径：
 *
 * | 状态 | 管色 | 结构 | 光点流动 |
 * | --- | --- | --- | --- |
 * | `idle` | 暗青 | 完整三管 | 无 |
 * | `active` | 亮青 | 完整三管 | 有（沿路径流动） |
 * | `blocked` | 警示红 | 中间断开 | 无 |
 * | `truncated` | 琥珀 | 点线（短段 + 空隙） | 无 |
 *
 * 线束只出现在真实关系处（不画装饰性线缆），且只占画面很小一块面积。
 */

const RADIUS = 0.014;
const BUNDLE_OFFSET = 0.028;
/** 沿曲线的采样段数：8 段足够顺滑，代价远低于每帧重算。 */
const SEGMENTS = 14;

const STATE_COLOR: Record<LinkModel['state'], string> = {
  idle: '#1F5F7A',
  active: PALETTE.cyan,
  blocked: PALETTE.danger,
  truncated: PALETTE.amber,
};

export interface LinkBundleProps {
  link: LinkPlacement;
  still?: boolean;
}

export function LinkBundle({ link, still = false }: LinkBundleProps) {
  const state = link.link.state;
  const color = STATE_COLOR[state];
  const glowing = state === 'active' || state === 'blocked' || state === 'truncated';
  const flow = useRef<Group>(null);
  const dot = useRef<Mesh>(null);

  // 向上拱起的弧线：同房间走低位小弧，跨房间走高架大弧。
  const curve = useMemo(() => {
    const a = new Vector3(...link.from);
    const b = new Vector3(...link.to);
    const lift = link.elevated ? 0.9 + a.distanceTo(b) * 0.045 : 0.28;
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y += lift;
    return new CatmullRomCurve3([a, mid, b], false, 'catmullrom', 0.4);
  }, [link.from, link.to, link.elevated]);

  // 3 根并排细管：横向偏移 ±BUNDLE_OFFSET 与中线。
  const tubes = useMemo(() => {
    const offsets = [-BUNDLE_OFFSET, 0, BUNDLE_OFFSET];
    const dir = new Vector3(...link.to).sub(new Vector3(...link.from));
    const lateral = new Vector3(-dir.z, 0, dir.x);
    if (lateral.lengthSq() < 1e-6) lateral.set(1, 0, 0);
    lateral.normalize();
    return offsets.map(offset => {
      const shift = lateral.clone().multiplyScalar(offset);
      const points = Array.from({ length: SEGMENTS + 1 }, (_, index) =>
        curve.getPoint(index / SEGMENTS).add(shift),
      );
      return new CatmullRomCurve3(points, false, 'catmullrom', 0.4);
    });
  }, [curve, link.from, link.to]);

  // truncated：只画前 60% 的短段，再用两段小点补出「点线」语义。
  const drawn = state === 'truncated' ? tubes.map(tube => partial(tube, 0, 0.55)) : tubes;

  useFrame(state_ => {
    if (still) return;
    const dotMesh = dot.current;
    if (dotMesh && state === 'active') {
      // 光点沿路径循环流动；位置只由时间决定（可复现）。
      const t = (state_.clock.elapsedTime * 0.55) % 1;
      const point = curve.getPoint(t);
      dotMesh.position.copy(point);
    }
    const bundle = flow.current;
    if (bundle && state === 'active') {
      // 整束的极轻微呼吸，避免看起来像静止的塑料管。
      const pulse = 0.85 + Math.abs(Math.sin(state_.clock.elapsedTime * 2.2)) * 0.35;
      bundle.scale.set(1, pulse * 0.04 + 0.98, 1);
    }
  });

  return (
    <group>
      <group ref={flow}>
        {drawn.map((tube, index) => (
          <mesh key={index}>
            <tubeGeometry args={[tube, 24, RADIUS, 6, false]} />
            <meshStandardMaterial
              color={color}
              emissive={color}
              emissiveIntensity={glowing ? 2.1 : 0.5}
              roughness={0.3}
              metalness={0.1}
              transparent
              opacity={state === 'blocked' ? 0.9 : 0.82}
              toneMapped={glowing}
            />
          </mesh>
        ))}
      </group>
      {/* 端点小环 */}
      {[link.from, link.to].map((point, index) => (
        <mesh
          key={index}
          position={point}
          rotation={[-Math.PI / 2, 0, 0]}
        >
          <torusGeometry args={[0.055, 0.009, 6, 16]} />
          <meshStandardMaterial color={color} emissive={color} emissiveIntensity={glowing ? 1.8 : 0.5} toneMapped={glowing} />
        </mesh>
      ))}
      {/* active：沿线流动的数据光点 */}
      {state === 'active' ? (
        <mesh ref={dot}>
          <sphereGeometry args={[0.032, 10, 8]} />
          <meshBasicMaterial color={PALETTE.cyan} toneMapped={false} />
        </mesh>
      ) : null}
      {/* blocked：断口两侧的红色小旗（显式表达「断在这」）。 */}
      {state === 'blocked' ? (
        <mesh position={curve.getPoint(0.5)}>
          <boxGeometry args={[0.03, 0.11, 0.03]} />
          <meshStandardMaterial color={TONE_COLOR.danger} emissive={TONE_COLOR.danger} emissiveIntensity={2.2} toneMapped={false} />
        </mesh>
      ) : null}
    </group>
  );
}

/**
 * 取曲线的一段（用于 truncated 的短段）。
 * 用采样点重建一条子曲线，避免依赖 `getPointAt` 的弧长表。
 */
function partial(curve: CatmullRomCurve3, from: number, to: number): CatmullRomCurve3 {
  const points: Vector3[] = [];
  const steps = 8;
  for (let index = 0; index <= steps; index += 1) {
    points.push(curve.getPoint(from + ((to - from) * index) / steps));
  }
  return new CatmullRomCurve3(points, false, 'catmullrom', 0.4);
}

/** 大厅地面上的低位引导光轨：连接外围街区与核心办公区。 */
export function CorridorTrack({
  from,
  to,
  still = false,
}: {
  from: [number, number, number];
  to: [number, number, number];
  still?: boolean;
}) {
  const rail = useMemo(() => {
    const a = new Vector3(...from);
    const b = new Vector3(...to);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    mid.y = 0.03;
    return new CatmullRomCurve3([a.clone().setY(0.03), mid, b.clone().setY(0.03)], false, 'catmullrom', 0.2);
  }, [from, to]);

  return (
    <mesh>
      <tubeGeometry args={[rail, 32, 0.045, 6, false]} />
      <meshStandardMaterial
        color={PALETTE.steel}
        emissive={PALETTE.cyan}
        emissiveIntensity={still ? 0.25 : 0.5}
        transparent
        opacity={0.32}
        roughness={0.4}
      />
    </mesh>
  );
}
