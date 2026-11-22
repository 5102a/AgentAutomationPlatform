import { Suspense, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, OrbitControls } from '@react-three/drei';
import { Color, Vector3 } from 'three';
import type { FactoryLayout } from './factory-layout.ts';
import { DISTRICT_LAYOUT } from './factory-layout.ts';
import { PALETTE } from './palette.ts';
import { createFloorTexture, repeatOf } from './textures.ts';
import type { FactoryQuality } from './factory-probe.ts';
import type { AgentModel, DistrictModel, OfficeModel } from '../../../lib/projection.ts';
import { OfficeRoom } from './office-room.tsx';
import { LinkBundle, CorridorTrack } from './link-bundle.tsx';
import { InfrastructureDistricts } from './infrastructure-districts.tsx';
import { SelectiveBloom } from './factory-post.tsx';

/**
 * 工厂 3D 场景（切面大厅 × 体素积木 × 线组合）。
 *
 * 相机与光照（设计稿 §4.1）：
 *
 * - **正交相机 + 等距 35.26° 俯角**，方位 `[24, 20, 24]`，`polarAngle` 夹在 29°–41°，
 *   禁止翻到地下；`OrbitControls` 带阻尼，但旋转与缩放都有上下限；
 * - **冷主光（directionalLight）+ 青蓝轮廓光（directionalLight）+ 半球补光（ambientLight）**，
 *   **绝不用 drei 的环境预设组件**（它会去拉 CDN 的 HDR 贴图，违反离线红线）。
 *
 * 性能与降级：
 *
 * - `document.hidden` 时暂停逐帧渲染（`frameloop` 由外层切到 `never`）；
 * - `low` 档跳过所有动画、跳过 Bloom；
 * - 场景内的所有交互都通过 props 回调上抛，**组件内部不发任何请求**。
 */

const CAMERA_TARGET = new Vector3(0, 0, 0);
const CAMERA_OFFSET = new Vector3(20, 22, 20);

export interface SceneProps {
  layout: FactoryLayout;
  districts: readonly DistrictModel[];
  quality: FactoryQuality;
  /** 当前选中的实体 ID（用于房间 / 小人描边）。 */
  selectedId: string | null;
  /** 相机聚焦目标（平滑插值过去）。 */
  focus: [number, number, number] | null;
  /** 视角预设：全景 / 办公区 / 基础设施。 */
  viewPreset: 'panorama' | 'offices' | 'infra';
  onSelectOffice?: (office: OfficeModel) => void;
  onSelectAgent?: (office: OfficeModel, agentId: string) => void;
  onSelectDistrict?: (district: DistrictModel) => void;
  onReady?: () => void;
  onLost?: () => void;
}

/** 摄像机聚焦动画：把 `controls.target` 与相机位置平滑推向目标。 */
function CameraRig({
  focus,
  preset,
  extent,
}: {
  focus: [number, number, number] | null;
  preset: SceneProps['viewPreset'];
  extent: FactoryLayout['extent'];
}) {
  // drei 的 OrbitControls 实例类型由包自身导出，这里按 ref 的泛型取，避免直接依赖 three-stdlib。
  const controls = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const camera = useThree(state => state.camera);
  const size = useThree(state => state.size);
  const desired = useRef({ target: CAMERA_TARGET.clone(), position: CAMERA_TARGET.clone().add(CAMERA_OFFSET) });
  /**
   * 插值开关：只有它才是 `useFrame` 里改相机位姿的许可。
   *
   * 之前每帧无条件 `lerp`，用户一拖拽就被下一帧拽回插值终点 —— 镜头像被焊死在预设上。
   * 现在「聚焦 / 预设变化」只负责重新打开插值；用户一旦 `onStart`（按下拖拽或滚轮），
   * 立刻关掉插值，把控制权完整交还给 `OrbitControls` 的阻尼手感。
   */
  const animatingRef = useRef(false);

  // 正交相机必须按视口反算 zoom：写死一个数字会让全厂要么溢出屏幕、要么缩成一个小点。
  // 取景系数 = 需要看到的世界宽度（含外围街区）÷ 视口宽度，再按预设切近切远。
  useEffect(() => {
    const worldWidth = extent.halfWidth * 2 + 46;
    const fit = Math.min(size.width, size.height * 1.55) / worldWidth;
    const zoom = preset === 'offices' ? fit * 2.1 : preset === 'infra' ? fit * 1.25 : fit;
    camera.zoom = Math.max(1.2, zoom);
    camera.updateProjectionMatrix();
  }, [camera, size.width, size.height, extent, preset]);

  // 预设 / 聚焦变化时更新「期望位姿」，逐帧插值过去。
  useEffect(() => {
    const radius = Math.max(extent.halfWidth, extent.halfDepth);
    animatingRef.current = true;
    if (focus !== null) {
      const point = new Vector3(...focus);
      desired.current.target.copy(point);
      // 聚焦时把相机压在目标斜上方，半径缩到房间量级。
      const distance = Math.min(radius * 0.32, 16);
      desired.current.position.copy(point).add(CAMERA_OFFSET.clone().setLength(distance));
      return;
    }
    desired.current.target.copy(CAMERA_TARGET);
    desired.current.position.copy(CAMERA_TARGET).add(CAMERA_OFFSET);
  }, [focus, preset, extent]);

  useFrame((_state, delta) => {
    const control = controls.current;
    // 用户接管后一帧都不许再改相机：否则 `damping` 正在收尾的手感也会被打断。
    if (!control || !animatingRef.current) return;
    // 帧率无关的插值系数：60fps 时等价于原来的 0.12 / 0.1，掉帧也不会「慢动作」。
    const targetK = 1 - Math.pow(1 - 0.12, Math.max(delta, 0) * 60);
    const posK = 1 - Math.pow(1 - 0.1, Math.max(delta, 0) * 60);
    control.target.lerp(desired.current.target, targetK);
    camera.position.lerp(desired.current.position, posK);
    control.update();
    // 足够接近就收手，免得插值残余一直和用户的阻尼抢最后一像素。
    if (
      control.target.distanceTo(desired.current.target) < 0.05 &&
      camera.position.distanceTo(desired.current.position) < 0.05
    ) {
      animatingRef.current = false;
    }
  });

  return (
    <OrbitControls
      ref={controls}
      makeDefault
      enableDamping
      dampingFactor={0.06}
      enablePan
      enableZoom
      enableRotate
      minPolarAngle={(29 * Math.PI) / 180}
      maxPolarAngle={(41 * Math.PI) / 180}
      minDistance={6}
      maxDistance={90}
      target={[0, 0, 0]}
      onStart={() => {
        // 拖拽 / 滚轮一按下就交付控制权（这是「不锁死用户」的唯一开关点）。
        animatingRef.current = false;
      }}
    />
  );
}

/** 大厅地面：一张大贴图铺满整座工厂（贴图只在这里创建一次）。 */
function HallFloor({ extent }: { extent: FactoryLayout['extent'] }) {
  const texture = useMemo(() => {
    const map = createFloorTexture();
    const size = repeatOf(Math.max(extent.halfWidth, extent.halfDepth) * 2 + 40);
    map.repeat.set(size, size);
    return map;
  }, [extent]);
  // `CanvasTexture` 持有的是显存里的 GPU 纹理，React 卸载组件不会自动回收：
  // 进出工厂视图若干次就会攒下一串泄漏的贴图。必须显式 dispose。
  useEffect(() => () => texture.dispose(), [texture]);
  const width = extent.halfWidth * 2 + 44;
  const depth = extent.halfDepth * 2 + 44;
  return (
    <>
      <mesh position={[0, 0, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[width, depth]} />
        <meshStandardMaterial color={PALETTE.floor} map={texture} roughness={0.94} metalness={0.28} />
      </mesh>
      {/* 地面外沿：一圈极暗的金属边缘，把画面收住。 */}
      <mesh position={[0, -0.02, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[width + 14, depth + 14]} />
        <meshStandardMaterial color={PALETTE.base} roughness={1} metalness={0} />
      </mesh>
    </>
  );
}

/** 程序化光照（本地光源，零 CDN HDR）。 */
function Lights() {
  return (
    <>
      <ambientLight intensity={0.42} color="#8FB8E8" />
      <directionalLight
        position={[-22, 34, 18]}
        intensity={1.45}
        color="#CFE3FF"
        castShadow
        shadow-mapSize-width={2048}
        shadow-mapSize-height={2048}
        shadow-camera-left={-70}
        shadow-camera-right={70}
        shadow-camera-top={70}
        shadow-camera-bottom={-70}
        shadow-camera-near={1}
        shadow-camera-far={220}
        shadow-bias={-0.0008}
      />
      {/* 青蓝轮廓光：从背面勾出体素边缘，是「暗部占 ≥70%」时唯一的结构可读性来源。 */}
      <directionalLight position={[16, 12, -26]} intensity={0.85} color={PALETTE.cyan} />
      {/* 地面对侧的补光：防止切面后墙完全死黑。 */}
      <pointLight position={[0, 18, 34]} intensity={28} distance={120} decay={2} color="#4E7FB4" />
    </>
  );
}

function SceneContents(props: SceneProps) {
  const { layout, districts, quality, selectedId, focus, viewPreset } = props;
  const still = quality === 'low';
  const [hoverFocus, setHoverFocus] = useState<[number, number, number] | null>(null);

  const corridorPairs = useMemo(() => {
    // 引导光轨：从外围街区指向大厅中心（真实空间关系，不是装饰）。
    return DISTRICT_LAYOUT.map(item => ({
      id: item.id,
      from: [item.center[0] * 0.92, 0.03, item.center[2] * 0.92] as [number, number, number],
      to: [item.center[0] * 0.06, 0.03, item.center[2] * 0.06] as [number, number, number],
    }));
  }, []);

  return (
    <>
      <color attach="background" args={[new Color(PALETTE.base)]} />
      <fog attach="fog" args={[PALETTE.base, 120, 320]} />
      <Lights />
      <HallFloor extent={layout.extent} />

      {/* 办公室（切面房间） */}
      {layout.rooms.map(room => (
        <OfficeRoom
          key={room.office.id}
          room={room}
          still={still}
          selectedId={selectedId}
          onSelectOffice={office => {
            props.onSelectOffice?.(office);
            setHoverFocus([room.center[0], 0, room.center[2]]);
          }}
          onSelectAgent={(office, agentId) => {
            const desk = room.desks.find(item => item.agent.id === agentId);
            if (desk) setHoverFocus([desk.position[0], 0, desk.position[2]]);
            props.onSelectAgent?.(office, agentId);
          }}
        />
      ))}

      {/* 线束（同房间低位 / 跨房间高架） */}
      {layout.links.map(link => (
        <LinkBundle key={link.link.id} link={link} still={still} />
      ))}

      {/* 外围五座基础设施街区 */}
      <InfrastructureDistricts
        districts={districts}
        onSelect={district => {
          // 点街区时清掉上一次的工位聚焦，否则相机永远停在那张桌子上。
          setHoverFocus(null);
          props.onSelectDistrict?.(district);
        }}
      />

      {/* 大厅引导光轨 */}
      {corridorPairs.map(pair => (
        <CorridorTrack key={pair.id} from={pair.from} to={pair.to} still={still} />
      ))}

      {/* 没有任何办公室时的中文引导（与 StandbyCenter 一起出现，不让操作员对着一座空厂房发呆）。 */}
      {layout.rooms.length === 0 ? (
        <Html position={[0, 2.9, 0]} center distanceFactor={22} zIndexRange={[9, 0]} style={{ pointerEvents: 'none' }}>
          <div className="factory-empty-hint">
            <strong>工厂待命</strong>
            <span>还没有任何任务：派单后这里会按任务树铺出办公室、Leader 指挥桌与工位。</span>
            <span>每一间办公室 = 一个根任务，每个体素小人 = 一个被派发的 Agent。</span>
          </div>
        </Html>
      ) : null}

      {/* 相机控制：聚焦优先于悬停，悬停优先于预设。 */}
      <CameraRig focus={focus ?? hoverFocus} preset={viewPreset} extent={layout.extent} />

      {/* 后处理：仅 high 档，初始化异常时静默回落 */}
      {quality === 'high' ? <SelectiveBloom /> : null}
    </>
  );
}

/** 空池（没有任何对局 / 任务）时的待命指挥工位 —— 绝不显示一个空荡荡的黑屏。 */
function StandbyCenter() {
  const ring = useRef<import('three').Group>(null);
  useFrame(state => {
    if (ring.current) ring.current.rotation.y = state.clock.elapsedTime * 0.25;
  });
  return (
    <group position={[0, 0.02, 0]}>
      <mesh position={[0, 0.32, 0]} castShadow>
        <boxGeometry args={[3.2, 0.64, 2.2]} />
        <meshStandardMaterial color={PALETTE.wallLight} roughness={0.42} metalness={0.55} />
      </mesh>
      <mesh position={[0, 0.9, -0.6]} rotation={[-Math.PI * 0.4, 0, 0]}>
        <boxGeometry args={[2.2, 1.2, 0.06]} />
        <meshStandardMaterial color={PALETTE.cyan} emissive={PALETTE.cyan} emissiveIntensity={0.9} transparent opacity={0.4} />
      </mesh>
      <group ref={ring} position={[0, 0.7, 0]}>
        <mesh rotation={[-Math.PI / 2, 0, 0]}>
          <torusGeometry args={[2.6, 0.02, 6, 48]} />
          <meshStandardMaterial color={PALETTE.cyan} emissive={PALETTE.cyan} emissiveIntensity={1.4} toneMapped={false} />
        </mesh>
      </group>
    </group>
  );
}

export interface FactorySceneProps extends Omit<SceneProps, 'onReady' | 'onLost'> {
  onReady?: () => void;
  onLost?: () => void;
}

/** 公开入口：Canvas + 场景内容。降级由外层 `factory-screen` 决定。 */
export function FactoryScene({ onReady, onLost, ...scene }: FactorySceneProps) {
  const quality = scene.quality;
  const [hidden, setHidden] = useState(() => (typeof document === 'undefined' ? false : document.hidden));

  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const created = useRef(false);

  return (
    <Canvas
      className="factory-canvas"
      shadows
      dpr={quality === 'low' ? 1 : [1, 1.75]}
      frameloop={hidden ? 'never' : 'always'}
      orthographic
      camera={{ position: [20, 22, 20], zoom: 12, near: 0.1, far: 400 }}
      gl={{ antialias: quality !== 'low', powerPreference: 'high-performance', alpha: false }}
      onCreated={({ gl }) => {
        if (created.current) return;
        created.current = true;
        // WebGL 上下文丢失：捕获并降级，绝不冒泡到 window（e2e 对 pageerror 零容忍）。
        gl.domElement.addEventListener(
          'webglcontextlost',
          event => {
            event.preventDefault();
            onLost?.();
          },
          { passive: false },
        );
        onReady?.();
      }}
      onPointerMissed={() => undefined}
    >
      <Suspense fallback={null}>
        {scene.layout.rooms.length === 0 ? <StandbyCenter /> : null}
        <SceneContents {...scene} />
      </Suspense>
    </Canvas>
  );
}
