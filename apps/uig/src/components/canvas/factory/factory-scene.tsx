import { Suspense, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, OrbitControls } from '@react-three/drei';
import { Vector3, type OrthographicCamera } from 'three';
import type { FactoryLayout } from './factory-layout.ts';
import { PALETTE } from './palette.ts';
import type { WallMetrics } from './textures.ts';
import type { FactoryQuality } from './factory-probe.ts';
import type { DistrictModel, OfficeModel } from '../../../lib/projection.ts';
import { OfficeRoom } from './office-room.tsx';
import { LinkBundle, CorridorTrack } from './link-bundle.tsx';
import { InfrastructureDistricts } from './infrastructure-districts.tsx';
import { OfficeShell } from './office-shell.tsx';

/**
 * 工厂 3D 场景（温馨等轴测体素办公室 × 外围基础设施翼区）。
 *
 * ## 相机
 *
 * - **正交相机 + 等距俯角**，眼位在 `CAMERA_OFFSET`（距原点约 251u）上；正交相机的
 *   缩放由 `camera.zoom` 决定，与相机到目标的距离无关，但距离决定近裁剪面把谁切掉，
 *   所以沿同一条视线退到足够远，保证 `+z` 一侧的门禁翼区不被裁掉。
 * - 视口自适应按**含翼区的整片厂区**反算 zoom（不是按办公平层），并把右侧约
 *   286px 的常驻侧栏从可用宽度里扣掉：主体建筑在自由区域里居中，被侧栏盖住的
 *   那一侧不再压着画面中心。
 *
 * ## 光照：清爽三光（本地光源，零 CDN HDR）
 *
 * 1. 半球补光 `#DFEEFF → #7B5D3E @0.98`：给木地板与深蓝灰墙一个自然的天地色过渡；
 * 2. 主暖白平行光 `#FFF4E3 @1.32`，只在高画质档投影（`shadows` 也随之开关）；
 * 3. 冷蓝轮廓补光 `#8CC2F5 @0.48`：从背面勾出体素边缘，暗部结构才读得出来。
 *
 * 旧版还有 `RoomEnvironment` + `PMREMGenerator` 的程序化环境贴图与多段后处理
 * （`EffectComposer` 四 Pass 全屏 Bloom），两者都已移除：前者在首帧同步预卷积
 * 六面立方体贴图（明显卡顿），后者每帧多出数百万像素的全屏填充。温馨画风不需要
 * 全屏泛光，结构可读性由三光与语义色自发光条直接给出。
 *
 * ## 按需渲染（On-Demand Rendering）
 *
 * `frameloop` 默认 `demand`：**没有变化就一帧都不画**，空闲 GPU 占用回到 0。
 * 需要持续出帧的只有两种情况：
 *
 * - `hasActiveMotion`（有 `type` / `celebrate` 的小人在动）且非 `low` 档 → `always`；
 * - 场景里仍有 `active` 线束流光或在跑的工位呼吸灯 —— 由 `MotionDriver` 每帧
 *   `invalidate()` 自持渲染，动画停下后组件卸载、自然停帧。
 *
 * 相机插值、拖拽 / 滚轮缩放、数据刷新都显式 `invalidate()`：交互时如丝般顺滑，
 * 一停手立刻回到 0 占用。空池的待命装置刻意做成静态，不再自转——否则空池
 * 观感换来的是永远回不去的空闲 GPU 占用。
 *
 * ## 数据边界
 *
 * 场景内的所有交互都通过 props 回调上抛，**组件内部不发任何请求**。
 * 场景内只剩一块 `<Html>`：空池时的中文引导牌（它本来就只在空池时存在）。
 */

/**
 * 相机位姿。
 *
 * **距离必须足够远**：正交相机的缩放由 `zoom` 决定，与相机到目标的距离无关，
 * 但位于相机平面之后的物体会被近裁剪面切掉。旧值 `(20, 22, 20)` 到原点只有
 * 35u，`+z` / `+x` 一侧的预览舱街区恰好落在相机背后（实测它的门牌是 0×0）。
 * 沿同一条视线方向退到 240u 之外，全部街区都在相机前方。
 *
 * **取景中心偏 +z**：翼区在 z 轴上前后铺开，几何中心并不在原点。
 */
/**
 * 三套差异化相机预设（方位角 + 俯角 + 目标中心 + 缩放全部独立）：
 * - `panorama`（全景）：经典 45° 等轴测俯瞰，整栋办公楼 + 前院 5 联基础设施坞完整入画；
 * - `offices`（办公区）：明显转向偏正面 + 压低俯角 + 推近对准中央工位群，看清小人与监控墙；
 * - `infra`（基础设施）：偏左前视角横扫前院 5 联设备带（分诊 → PG → 机房 → 预览舱 → 门禁）。
 */
const CAMERA_OFFSET_PANORAMA = new Vector3(145, 148, 145);
const CAMERA_OFFSET_OFFICES = new Vector3(84, 108, 186);
const CAMERA_OFFSET_INFRA = new Vector3(-68, 122, 188);
const CAMERA_OFFSET_FOCUS = CAMERA_OFFSET_OFFICES.clone().setLength(230);

/**
 * 相机俯角与允许的摆动范围：覆盖三套预设机位并各留余量（约 34°–72°），
 * 保证 `OrbitControls` 与预设终点永远一致，插值必然收敛且空闲 0 GPU。
 */
const MIN_POLAR = (34 * Math.PI) / 180;
const MAX_POLAR = (72 * Math.PI) / 180;

function presetCameraPose(
  preset: SceneProps['viewPreset'],
  halfDepth: number,
): { target: Vector3; offset: Vector3; factor: number } {
  switch (preset) {
    case 'offices':
      return {
        target: new Vector3(0, 0, -2.1),
        offset: CAMERA_OFFSET_OFFICES,
        factor: 1.66,
      };
    case 'infra':
      return {
        target: new Vector3(-0.8, 0, halfDepth + 4.0),
        offset: CAMERA_OFFSET_INFRA,
        factor: 1.38,
      };
    default:
      return {
        target: new Vector3(0, 0, 2.8),
        offset: CAMERA_OFFSET_PANORAMA,
        factor: 1.08,
      };
  }
}

/**
 * 把「目标点 + 期望相机位姿」的俯角夹进 `OrbitControls` 允许的范围。
 *
 * 这是上面那条纪律的结构性保障：插值的终点必须始终是控制器可达的位姿，
 * 否则插值永远到不了终点（`animatingRef` 永不关闭），按需渲染也永远停不下来。
 */
function clampToPolar(target: Vector3, position: Vector3): void {
  const offset = position.clone().sub(target);
  const radius = offset.length();
  if (!(radius > 0)) return;
  const polar = Math.acos(Math.min(1, Math.max(-1, offset.y / radius)));
  const clamped = Math.min(MAX_POLAR, Math.max(MIN_POLAR, polar));
  if (Math.abs(clamped - polar) < 1e-6) return;
  const azimuth = Math.atan2(offset.x, offset.z);
  const horizontal = Math.sin(clamped) * radius;
  offset.set(Math.sin(azimuth) * horizontal, Math.cos(clamped) * radius, Math.cos(azimuth) * horizontal);
  position.copy(target).add(offset);
}

/** 宽屏档（≥1180px）右侧常驻侧栏占用的像素宽度：侧栏 286px + 两倍内边距。 */
const SIDEBAR_WIDTH = 318;
/**
 * 抽屉打开时右侧被占用的像素宽度：抽屉 410px（`--drawer-w`）+ 两倍内边距。
 *
 * 聚焦（点选任何对象）几乎总会同时打开抽屉，此时按侧栏宽度让位是不够的——
 * 焦点对象会被抽屉压掉大半。两档按实际遮挡宽度分别让位。
 */
const DRAWER_WIDTH = 442;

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
  /**
   * 手动缩放系数（来自 HUD 的缩放胶囊），默认 `1`。
   *
   * 它是**在视口自适应之上的倍率**：`1` 表示整片厂区恰好铺满可用画面，
   * 因此换分辨率、换视野档位都不会让缩放按钮失去意义。
   */
  zoomScale?: number;
  /** 后墙 4 块监控大屏的真实读数；缺省时由办公室状态现场统计。 */
  metrics?: WallMetrics;
  /** 是否有 running / celebrate 动画需要持续推进（决定 `always` 档）。 */
  hasActiveMotion?: boolean;
  onSelectOffice?: (office: OfficeModel) => void;
  onSelectAgent?: (office: OfficeModel, agentId: string) => void;
  onSelectDistrict?: (district: DistrictModel) => void;
  /** 点空白地面：取消选中并收起抽屉。 */
  onClearSelection?: () => void;
  onReady?: () => void;
  onLost?: () => void;
}

/** `zoomScale` 的夹取范围：与 HUD 的缩放胶囊口径一致。 */
const ZOOM_MIN = 0.55;
const ZOOM_MAX = 2.4;

/**
 * 场景内 `<Html>` 的层级上限。
 *
 * 全部压到 `[4, 0]`：必须永远在 HUD 胶囊（`--z-overlay`）与抽屉（`--z-drawer`）
 * 之下。drei 的层级是相对 canvas 容器的绝对 z-index。
 */
const PLATE_Z: [number, number] = [4, 0];

/**
 * 相机聚焦动画：把 `controls.target` 与相机位置平滑推向目标。
 *
 * 按需渲染的两个关键点都在这里：
 * 1. 聚焦 / 预设 / 视口 / 缩放变化时 `invalidate()` 唤醒一帧；
 * 2. 插值进行中每帧再 `invalidate()`，直到到达终点自动停帧——用户不会被
 *    「镜头卡在半路」欺骗，停手后也不再有空转的 GPU 开销。
 */
function CameraRig({
  focus,
  preset,
  extent,
  zoomScale,
  rightInset,
}: {
  focus: [number, number, number] | null;
  preset: SceneProps['viewPreset'];
  extent: FactoryLayout['extent'];
  zoomScale: number;
  /** 右侧被 HUD 占住的像素宽度（侧栏 / 抽屉），用于取景让位。 */
  rightInset: number;
}) {
  // drei 的 OrbitControls 实例类型由包自身导出，这里按 ref 的泛型取，避免直接依赖 three-stdlib。
  const controls = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const camera = useThree(state => state.camera);
  const size = useThree(state => state.size);
  const invalidate = useThree(state => state.invalidate);

  const desired = useRef({
    target: new Vector3(0, 0, 2.8),
    position: new Vector3(0, 0, 2.8).add(CAMERA_OFFSET_PANORAMA),
  });
  /**
   * 插值开关：只有它才是 `useFrame` 里改相机位姿的许可。
   *
   * 「聚焦 / 预设变化」只负责重新打开插值；用户一旦 `onStart`（按下拖拽或滚轮），
   * 立刻关掉插值，把控制权完整交还给 `OrbitControls` 的阻尼手感。
   */
  const animatingRef = useRef(false);

  /**
   * 侧栏让位：把**投影视锥**向右平移半个预留宽度。
   *
   * 用 `setViewOffset` 而不是平移相机 / 目标，是因为它作用在投影矩阵上：
   * 与 `OrbitControls` 的旋转、缩放、阻尼完全正交。早先的「沿固定屏幕右向量
   * 平移相机」在用户转动方位角之后方向就错了，主体会被甩出自由区域。
   *
   * 方向：`offsetX` 取**正**的半幅宽度（视锥向右扩 → 画面内容左移）。画布从
   * 左侧 56px 的图标栏之后开始，自由区域的中心因此比画布中心更靠左，正号正好
   * 把主体送进那块区域的水平正中。
   */
  useEffect(() => {
    const cam = camera as OrthographicCamera;
    if (typeof cam.setViewOffset !== 'function') return;
    if (rightInset <= 0) {
      cam.clearViewOffset();
    } else {
      cam.setViewOffset(size.width, size.height, rightInset / 2, 0, size.width, size.height);
    }
    cam.updateProjectionMatrix();
    invalidate();
  }, [camera, size.width, size.height, rightInset, invalidate]);

  /**
   * 视口自适应：正交相机必须按视口反算 `zoom`。
   *
   * 取景口径（与旧版的关键差别）：世界跨度按**整片厂区**算，包含贴着平层外缘的
   * 五座翼区；等距投影下 `W×D` 的地面在屏幕上约展开成 `0.707 × (W + D)` 宽、
   * `0.41 × (W + D)` 高的菱形，再给建筑高度与牌面留一点纵向余量，因此分别按
   * 宽、高两个约束取小。
   *
   * 右侧被 HUD 占住的宽度（侧栏 318px / 抽屉 442px）从可用宽度里扣掉，画面再由
   * 上面的 `setViewOffset` 平移半个预留宽度：主体于是落在**自由区域里真正居中**。
   *
   * 各档倍率：
   * - 全景 ×0.96：整片厂区铺满自由区域的可用画面，四周仍留舒展的白；
   * - 办公区 ×1.45：只看中央大平层；
   * - 基础设施 ×1.0：翼区占据画面主体，中央大厅仍可见；
   * - 聚焦 ×3.0：去房间 / 翼区量级，细读数才有 1:1 的摆放空间。
   *
   * 依赖只取标量：`layout.extent` 每次投影都是新对象，按对象做依赖会让每次数据
   * 刷新都重新插值一遍相机（实测空闲时每几秒冒出十帧的根因之一）。
   */
  const halfWidth = extent.halfWidth;
  const halfDepth = extent.halfDepth;

  useEffect(() => {
    const worldW = halfWidth * 2 + 12;
    const worldD = halfDepth * 2 + 16;
    const span = worldW + worldD;
    const screenW = span * 0.707;
    // 0.41 × 跨度的菱形高度 + 约 12u 的建筑 / 牌面纵向余量（墙高 + 吊牌）。
    const screenH = span * 0.41 + 12;
    const usableW = Math.max(280, size.width - rightInset);
    const usableH = Math.max(240, size.height - 24);
    const fit = Math.min(usableW / screenW, usableH / screenH);
    const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(zoomScale) ? zoomScale : 1));
    const pose = presetCameraPose(preset, halfDepth);
    const base = (focus !== null ? fit * 2.65 : fit * pose.factor) * scale;
    camera.zoom = Math.max(0.8, base);
    camera.updateProjectionMatrix();
    // 视口 / 缩放变化都要马上看到结果：按需渲染下不唤醒就是「看不出反应」。
    invalidate();
  }, [camera, size.width, size.height, halfWidth, halfDepth, preset, focus, zoomScale, rightInset, invalidate]);

  // 预设 / 聚焦 / 视口 / 缩放变化时更新「期望位姿」，逐帧插值过去。
  // 侧栏让位由投影层的 `setViewOffset` 负责，这里的位姿只关心「看哪里、看多近」。
  useEffect(() => {
    animatingRef.current = true;
    const pose = presetCameraPose(preset, halfDepth);
    desired.current.target.copy(focus !== null ? new Vector3(focus[0], focus[1], focus[2]) : pose.target);
    desired.current.position
      .copy(desired.current.target)
      .add(focus !== null ? CAMERA_OFFSET_FOCUS : pose.offset);
    // 终点必须是控制器可达的位姿，否则插值永远到不了（见 `clampToPolar` 的注释）。
    clampToPolar(desired.current.target, desired.current.position);
    invalidate();
  }, [focus, preset, halfWidth, halfDepth, zoomScale, invalidate]);

  useFrame((_state, delta) => {
    const control = controls.current;
    // 用户接管后一帧都不许再改相机：否则 `damping` 正在收尾的手感也会被打断。
    if (!control || !animatingRef.current) return;
    // 帧率无关的插值系数：60fps 时等价于 0.12 / 0.1，掉帧也不会「慢动作」。
    const step = Math.max(Math.min(delta, 0.1), 0);
    const targetK = 1 - Math.pow(1 - 0.12, step * 60);
    const posK = 1 - Math.pow(1 - 0.1, step * 60);
    control.target.lerp(desired.current.target, targetK);
    camera.position.lerp(desired.current.position, posK);
    control.update();
    // 到位就收手：**这一帧之后不再请求新帧**，否则按需渲染永远停不下来。
    if (
      control.target.distanceTo(desired.current.target) < 0.05 &&
      camera.position.distanceTo(desired.current.position) < 0.05
    ) {
      animatingRef.current = false;
      return;
    }
    invalidate();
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
      // 俯角范围由相机基准位姿反推（±14°），绝不写死成与位姿冲突的固定角度。
      minPolarAngle={MIN_POLAR}
      maxPolarAngle={MAX_POLAR}
      minDistance={60}
      maxDistance={520}
      target={[0, 0, 0]}
      // 拖拽 / 滚轮每一帧都唤醒渲染：按需渲染下这是「手感顺滑」的开关。
      onChange={() => invalidate()}
      onStart={() => {
        // 拖拽 / 滚轮一按下就交付控制权（这是「不锁死用户」的唯一开关点）。
        animatingRef.current = false;
        invalidate();
      }}
    />
  );
}

/**
 * 动画驱动：把仍在动的轻量动画（线束流光、工位呼吸灯、小人动作）接到按需渲染上。
 *
 * `useFrame` 在 `demand` 档只在有帧被请求时执行；这里每帧主动 `invalidate()`
 * 就是「只要还有东西在动就别停帧」的唯一实现。动画停下后调用方卸载本组件，
 * 于是不会留下任何空转的渲染循环。
 */
function MotionDriver() {
  const invalidate = useThree(state => state.invalidate);
  useFrame(() => {
    invalidate();
  });
  return null;
}

/**
 * 数据变化后主动重绘一帧。
 *
 * `frameloop="demand"` 下，React 重渲染**不会**自动产生新帧：布局、街区投影、
 * 选中态、视角档位、画质或后墙读数变化后必须显式唤醒一次，否则用户看到的是
 * 上一帧的旧画面（这正是「按需渲染」最容易踩的坑）。
 *
 * 依赖用调用方拼好的**原始值签名**（数字 / 字符串），而不是对象引用：
 * 布局与街区对象每次投影都会换新，按引用比较等于每帧重绘，按值与语义比较才正确。
 */
function SceneInvalidator({ signature }: { signature: string }) {
  const invalidate = useThree(state => state.invalidate);
  useEffect(() => {
    invalidate();
  }, [signature, invalidate]);
  return null;
}

/**
 * 指针移动时补帧。
 *
 * 场景里的悬停高亮（地毯边条、小人光环、桌面光条、翼区光标）都是**命令式 ref
 * 切换 `visible`**，不经过 React 状态，因此按需渲染不会自己为它们出帧——不补
 * 这一帧，鼠标移上去画面纹丝不动，看起来就是「悬停坏了」。
 *
 * 只在指针真的在画布上移动 / 按下 / 移出时唤醒；鼠标一停就回到 0 帧。
 */
function PointerRepaint() {
  const gl = useThree(state => state.gl);
  const invalidate = useThree(state => state.invalidate);
  useEffect(() => {
    const canvas = gl.domElement;
    const repaint = () => invalidate();
    canvas.addEventListener('pointermove', repaint, { passive: true });
    canvas.addEventListener('pointerdown', repaint, { passive: true });
    canvas.addEventListener('pointerup', repaint, { passive: true });
    canvas.addEventListener('pointerleave', repaint, { passive: true });
    return () => {
      canvas.removeEventListener('pointermove', repaint);
      canvas.removeEventListener('pointerdown', repaint);
      canvas.removeEventListener('pointerup', repaint);
      canvas.removeEventListener('pointerleave', repaint);
    };
  }, [gl, invalidate]);
  return null;
}

/**
 * 渲染循环切换后的补帧。
 *
 * `frameloop` 从 `never`（标签页隐藏）或 `always`（动画结束）切回 `demand` 时，
 * R3F 只改状态、不会自己请求新帧；不补这一帧，用户回到标签页看到的会是
 * 隐藏前的旧画面。`never` 档下 `invalidate()` 本身是空操作，因此这里只在
 * 可渲染的档位唤醒。
 */
function FrameloopRepaint() {
  const frameloop = useThree(state => state.frameloop);
  const invalidate = useThree(state => state.invalidate);
  useEffect(() => {
    if (frameloop === 'never') return;
    invalidate();
    const raf = window.requestAnimationFrame(() => invalidate());
    return () => window.cancelAnimationFrame(raf);
  }, [frameloop, invalidate]);
  return null;
}

/** 由办公室状态现算的后墙读数（`metrics` 未接线时的兜底，仍然全部是真实状态）。 */
function metricsFromLayout(layout: FactoryLayout): WallMetrics {
  let running = 0;
  let review = 0;
  let delivered = 0;
  let failed = 0;
  let queued = 0;
  for (const room of layout.rooms) {
    switch (room.office.status) {
      case 'running':
        running += 1;
        break;
      case 'review':
        review += 1;
        break;
      case 'delivered':
        delivered += 1;
        break;
      case 'failed':
      case 'rejected':
        failed += 1;
        break;
      case 'queued':
        queued += 1;
        break;
    }
  }
  return { running, review, delivered, failed, queued };
}

function SceneContents(props: SceneProps) {
  const { layout, districts, quality, selectedId, focus, viewPreset, zoomScale = 1, hasActiveMotion = false } = props;
  const size = useThree(state => state.size);
  const still = quality === 'low';
  const [hoverFocus, setHoverFocus] = useState<[number, number, number] | null>(null);

  // 取消选中、复位视角或切换预设时必须同步清空内部聚焦点，否则 `focus ?? hoverFocus`
  // 会把相机永远锁在之前点过的办公室。
  useEffect(() => {
    if (selectedId === null || focus === null) {
      setHoverFocus(null);
    }
  }, [selectedId, focus, viewPreset]);

  // 分层信息密度：全景档只留「主门牌」，进到办公区 / 基础设施档才展开细读数。
  const showRoomDetails = viewPreset === 'offices';
  const showDistrictDetails = viewPreset === 'infra';
  /** 全景档给门牌挂紧凑尺寸。 */
  const plateDensity = viewPreset === 'panorama' ? 'panorama' : 'detail';

  /** 后墙监控大屏读数：优先用调用方给的 `observability.tasks.byStatus` 投影。 */
  const wallMetrics = useMemo(
    () => props.metrics ?? metricsFromLayout(layout),
    [props.metrics, layout],
  );

  const corridorPairs = useMemo(() => {
    // 规整正交连廊桥：把前院 5 联基础设施坞（z = halfDepth + 4.9，台面半深 2.9）
    // 笔直接回主办公楼前缘（z = halfDepth），形成整齐的建筑连桥。
    const { halfWidth, halfDepth } = layout.extent;
    return layout.districtAnchors.map(item => {
      const [x, , z] = item.center;
      const clampedX = Math.max(-halfWidth + 1.5, Math.min(halfWidth - 1.5, x));
      const dockBackZ = z - 2.9;
      if (dockBackZ <= halfDepth + 0.15) return { id: item.id, from: null, to: null };
      return {
        id: item.id,
        from: [clampedX, 0.03, dockBackZ] as [number, number, number],
        to: [clampedX, 0.03, halfDepth] as [number, number, number],
      };
    });
  }, [layout.districtAnchors, layout.extent]);

  /**
   * 是否还有需要持续出帧的动画。三个来源都要算上，少一个就会让动画「冻住」：
   * - 小人的打字 / 欢呼动作（`type` / `celebrate`）；
   * - 工位桌角状态灯呼吸（`desk.currentStepStatus === 'running'`，与
   *   `task-desk` 里 `LampPulse` 的挂载条件逐字同源）；
   * - 线束上沿路径流动的数据光点（`link.state === 'active'`）。
   */
  const linkMotion = useMemo(() => layout.links.some(item => item.link.state === 'active'), [layout.links]);
  const deskMotion = useMemo(
    () => layout.rooms.some(room => room.desks.some(desk => desk.agent.desk.currentStepStatus === 'running')),
    [layout.rooms],
  );
  const moving = !still && (hasActiveMotion || linkMotion || deskMotion);

  /**
   * 场景内容的语义签名：按**值**而不是引用比较。
   *
   * 布局与街区对象每次投影都换新引用，用它们做依赖等于「任何一次父组件渲染都
   * 重绘一帧」；这里只把真正会改变画面的量拼进签名：房间身份 / 状态 / 位置、
   * 线束状态、街区摘要、平层外缘的锚点、选中态、视角档、画质与后墙读数。
   */
  const signature = useMemo(() => {
    const rooms = layout.rooms
      .map(room => `${room.office.id}:${room.office.status}:${room.center.join(',')}:${room.desks.length}`)
      .join(',');
    const links = layout.links.map(item => item.link.state).join(',');
    const blocks = districts
      .map(district => `${district.id}:${district.state}:${district.metrics.map(metric => `${metric.key}=${metric.value ?? ''}`).join(';')}`)
      .join(',');
    const anchors = layout.districtAnchors.map(anchor => `${anchor.id}@${anchor.center.join(',')}`).join(',');
    return [
      rooms,
      links,
      blocks,
      anchors,
      `${layout.extent.halfWidth}x${layout.extent.halfDepth}`,
      selectedId ?? '',
      viewPreset,
      quality,
      zoomScale,
      wallMetrics.running,
      wallMetrics.review,
      wallMetrics.delivered,
      wallMetrics.failed,
      wallMetrics.queued,
    ].join('|');
  }, [layout.rooms, layout.links, layout.districtAnchors, layout.extent, districts, selectedId, viewPreset, quality, zoomScale, wallMetrics]);

  return (
    <>
      <color attach="background" args={[PALETTE.base]} />

      {/*
        清爽三光：半球补光给天地色过渡；主暖白平行光负责主体明暗与投影；
        冷蓝轮廓补光从背面勾出体素边缘。高画质档才投影（`shadows` 同开关）。
      */}
      <hemisphereLight args={['#DFEEFF', '#7B5D3E', 0.98]} />
      <directionalLight
        position={[-28, 42, 24]}
        intensity={1.32}
        color="#FFF4E3"
        castShadow={quality === 'high'}
        shadow-mapSize-width={1024}
        shadow-mapSize-height={1024}
        shadow-camera-left={-48}
        shadow-camera-right={48}
        shadow-camera-top={48}
        shadow-camera-bottom={-48}
        shadow-camera-near={2}
        shadow-camera-far={160}
        shadow-bias={-0.0006}
      />
      <directionalLight position={[26, 20, -24]} intensity={0.48} color="#8CC2F5" />

      {/* 办公平层建筑壳：木地板厚台面、L 型切面墙、夜景落地窗、四块监控大屏、
          休息区与茶水间。点地板空白处取消选中。 */}
      <OfficeShell
        halfWidth={layout.extent.halfWidth}
        halfDepth={layout.extent.halfDepth}
        metrics={wallMetrics}
        onClearSelection={props.onClearSelection}
      />

      {/* 办公室（地毯工位区） */}
      {layout.rooms.map(room => (
        <OfficeRoom
          key={room.office.id}
          room={room}
          still={still}
          selectedId={selectedId}
          detailed={showRoomDetails}
          density={plateDensity}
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

      {/* 前院五联基础设施功能坞（规整对齐主楼前缘；办公区近景隐藏吊牌避免抢镜） */}
      <InfrastructureDistricts
        districts={districts}
        anchors={layout.districtAnchors}
        showBadges={viewPreset !== 'offices'}
        detailed={showDistrictDetails}
        selectedId={selectedId}
        density={plateDensity}
        onSelect={district => {
          // 点翼区时清掉上一次的工位聚焦，否则相机永远停在那张桌子上。
          setHoverFocus(null);
          props.onSelectDistrict?.(district);
        }}
      />

      {/* 大厅引导光轨：每座翼区到办公平层外缘的一小段 */}
      {corridorPairs.map(pair =>
        pair.from && pair.to ? <CorridorTrack key={pair.id} from={pair.from} to={pair.to} still={still} /> : null,
      )}

      {/* 没有任何办公室时的中文引导（与 StandbyCenter 一起出现，不让操作员对着一座空厂房发呆）。
          这是全场景唯一一块 `<Html>`，而且只在空池时存在。 */}
      {layout.rooms.length === 0 ? (
        <Html position={[0, 2.9, 0]} center zIndexRange={PLATE_Z} style={{ pointerEvents: 'none' }}>
          <div className="factory-empty-hint">
            <strong>工厂待命</strong>
            <span>还没有任何任务：派单后这里会按任务树铺出办公室、Leader 指挥桌与工位。</span>
            <span>每一间办公室 = 一个根任务，每个体素小人 = 一个被派发的 Agent。</span>
          </div>
        </Html>
      ) : null}

      {/* 相机控制：聚焦优先于悬停，悬停优先于预设。 */}
      <CameraRig
        focus={focus ?? hoverFocus}
        preset={viewPreset}
        extent={layout.extent}
        zoomScale={zoomScale}
        rightInset={size.width >= 1180 ? (selectedId !== null ? DRAWER_WIDTH : SIDEBAR_WIDTH) : 0}
      />

      {/* 按需渲染的两条唤醒通道：数据变化重绘一帧 / 仍有动画时连续出帧 */}
      <SceneInvalidator signature={signature} />
      {moving ? <MotionDriver /> : null}
    </>
  );
}

/**
 * 空池（没有任何对局 / 任务）时的待命指挥工位 —— 绝不显示一个空荡荡的黑屏。
 *
 * 刻意做成**静态**装置：没有 `useFrame`、没有自持 `invalidate()`。空池时画面里
 * 本来就没有任何会动的数据，若这圈光环持续自转，按需渲染就永远回不到 0 GPU——
 * 恰恰是本次要消灭的空闲占用。待命态由中文引导牌表达，不靠动画。
 */
function StandbyCenter() {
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
      <mesh position={[0, 0.7, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <torusGeometry args={[2.6, 0.02, 6, 48]} />
        <meshStandardMaterial color={PALETTE.cyan} emissive={PALETTE.cyan} emissiveIntensity={1.4} toneMapped={false} />
      </mesh>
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
  const hasActiveMotion = scene.hasActiveMotion ?? false;
  const [hidden, setHidden] = useState(() => (typeof document === 'undefined' ? false : document.hidden));

  useEffect(() => {
    const onVisibility = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const created = useRef(false);

  /*
    按需渲染的三档口径：
    - 标签页不可见 → `never`：连一帧都不画（切回时 effect/事件会重新唤醒）；
    - 有活跃动画且非 `low` → `always`：仅小人活跃打字等进行中动作需要连续帧；
    - 其余 → `demand`：只在交互或数据变化时画一帧，空闲 0 GPU。
  */
  const frameloop = hidden ? 'never' : quality !== 'low' && hasActiveMotion ? 'always' : 'demand';

  return (
    <Canvas
      className="factory-canvas"
      shadows={quality === 'high'}
      dpr={quality === 'low' ? 1 : [1, 1.5]}
      frameloop={frameloop}
      orthographic
      camera={{ position: [140, 154, 148], zoom: 12, near: 1, far: 1200 }}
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
      onPointerMissed={() => scene.onClearSelection?.()}
    >
      <Suspense fallback={null}>
        {scene.layout.rooms.length === 0 ? <StandbyCenter /> : null}
        <FrameloopRepaint />
        <PointerRepaint />
        <SceneContents {...scene} />
      </Suspense>
    </Canvas>
  );
}
