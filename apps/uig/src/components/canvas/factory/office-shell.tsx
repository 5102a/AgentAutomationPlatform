import { memo, useEffect, useMemo } from 'react';
import { PALETTE } from './palette.ts';
import { boxGeo, cylGeo, planeGeo, sphereGeo, stdMat } from './shared-assets.ts';
import {
  getCityWindowTexture,
  getMonitorWallTexture,
  getRugTexture,
  getTileFloorTexture,
  getWoodFloorTexture,
  repeatOf,
  type WallMetrics,
} from './textures.ts';

/**
 * 现代温馨 2.5D 等轴测办公室内景建筑壳（参考图风格）。
 *
 * 包含：
 * - 厚实浅橡木拼花木地板大台面（带侧边木厚边 + 外托底盘）；
 * - L 型深蓝灰切面后墙/左墙（带顶沿压线与踢脚线）；
 * - 后墙全景城市夜景落地窗（窗框格栅 + 城市夜景天际线贴图）；
 * - 后墙 4 块实时数据监控大屏（消费真实任务遥测数据，非假图）；
 * - 左墙装饰画、双排实木书柜与床头暖光台灯；
 * - 左前角「休息区」（圆形墨绿地毯、弧形布艺沙发、抱枕、圆茶几、落地拱形灯）；
 * - 右前角「茶水间」（浅灰瓷砖、咖啡水吧台、银白双门冰箱、圆桌四圆凳）；
 * - 室内角落分层体素绿植、落地暖光灯与一只可爱小橘猫。
 *
 * 性能设计：全部使用 `shared-assets.ts` 缓存的几何体与材质 + 静态 `memo`，
 * 零动态 `pointLight`、零 `useFrame`、零 `<Html>`。
 */

export interface OfficeShellProps {
  readonly halfWidth: number;
  readonly halfDepth: number;
  readonly metrics: WallMetrics;
  readonly onClearSelection?: () => void;
}

const WALL_H = 5.4;
const WALL_T = 0.48;

/** 体素盆栽绿植（共享几何，低多边形）。 */
const PottedPlant = memo(function PottedPlant({
  position,
  scale = 1,
}: {
  position: [number, number, number];
  scale?: number;
}) {
  return (
    <group position={position} scale={scale}>
      <mesh geometry={cylGeo(0.42, 0.3, 0.65, 8)} material={stdMat(PALETTE.plantPot, 0.78, 0.05)} position={[0, 0.325, 0]} castShadow />
      <mesh geometry={cylGeo(0.36, 0.36, 0.08, 8)} material={stdMat('#4A3728', 0.95, 0)} position={[0, 0.63, 0]} />
      <mesh geometry={cylGeo(0.06, 0.08, 0.72, 6)} material={stdMat('#5A3D28', 0.9, 0)} position={[0, 0.95, 0]} />
      <mesh geometry={boxGeo(0.88, 0.42, 0.88)} material={stdMat(PALETTE.plantLeaf, 0.82, 0.02)} position={[0, 1.32, 0]} castShadow />
      <mesh geometry={boxGeo(0.68, 0.36, 0.68)} material={stdMat(PALETTE.plantLeafLight, 0.78, 0.02)} position={[0.04, 1.66, -0.04]} castShadow />
      <mesh geometry={boxGeo(0.42, 0.28, 0.42)} material={stdMat('#6AC276', 0.75, 0.02)} position={[-0.04, 1.94, 0.04]} />
    </group>
  );
});

/** 暖光落地灯（用自发光灯罩 + 地面柔和暖光晕圆盘，零 pointLight 开销）。 */
const FloorLamp = memo(function FloorLamp({ position }: { position: [number, number, number] }) {
  return (
    <group position={position}>
      <mesh geometry={cylGeo(0.38, 0.42, 0.08, 12)} material={stdMat('#424B5E', 0.5, 0.4)} position={[0, 0.04, 0]} />
      <mesh geometry={cylGeo(0.05, 0.05, 2.25, 8)} material={stdMat('#7E6B55', 0.45, 0.45)} position={[0, 1.18, 0]} />
      <mesh
        geometry={cylGeo(0.32, 0.46, 0.58, 12)}
        material={stdMat(PALETTE.lampShade, 0.4, 0, PALETTE.lampGlow, 0.85)}
        position={[0, 2.48, 0]}
      />
      {/* 柔和地面暖光晕，代替高成本实时 pointLight */}
      <mesh
        geometry={cylGeo(1.8, 1.8, 0.01, 16)}
        material={stdMat(PALETTE.lampGlow, 1, 0, PALETTE.lampGlow, 0.35, 0.14)}
        position={[0, 0.012, 0]}
      />
    </group>
  );
});

/** 实木书柜（带彩色体素书本）。 */
const Bookshelf = memo(function Bookshelf({
  position,
  rotationY = 0,
}: {
  position: [number, number, number];
  rotationY?: number;
}) {
  const bookColors = ['#D95B5B', '#4B8ED9', '#E6B84C', '#4EA874', '#9A6CE8'];
  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      <mesh geometry={boxGeo(2.2, 2.8, 0.72)} material={stdMat(PALETTE.woodCabinet, 0.76, 0.04)} position={[0, 1.4, 0]} castShadow />
      {[0.65, 1.42, 2.18].map((y, rowIdx) => (
        <group key={y} position={[0, y, 0.14]}>
          <mesh geometry={boxGeo(1.96, 0.56, 0.52)} material={stdMat('#5A3A24', 0.88, 0)} />
          {bookColors.map((col, idx) => (
            <mesh
              key={idx}
              geometry={boxGeo(0.28, 0.42 + ((idx + rowIdx) % 2) * 0.08, 0.42)}
              material={stdMat(col, 0.7, 0.05)}
              position={[-0.72 + idx * 0.36, -0.04, 0.06]}
            />
          ))}
        </group>
      ))}
    </group>
  );
});

/** 左前角休息区：圆形墨绿地毯 + 弧形布艺沙发 + 抱枕 + 茶几 + 拱形落地灯。 */
const LoungeCorner = memo(function LoungeCorner({ position }: { position: [number, number, number] }) {
  const rugTex = useMemo(() => getRugTexture('休息区', '#275E56', '#4E9A8E', { shape: 'circle' }), []);
  return (
    <group position={position}>
      {/* 圆形休息区地毯 */}
      <mesh position={[0, 0.016, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[7.4, 7.4]} />
        <meshStandardMaterial map={rugTex} transparent roughness={0.92} metalness={0} />
      </mesh>
      {/* 三段拼接弧形墨绿布艺沙发 */}
      {[
        { pos: [-2.1, 0.46, -0.4] as [number, number, number], rot: 0.78 },
        { pos: [-1.15, 0.46, -1.85] as [number, number, number], rot: 0.25 },
        { pos: [0.55, 0.46, -2.15] as [number, number, number], rot: -0.22 },
      ].map((seg, i) => (
        <group key={i} position={seg.pos} rotation={[0, seg.rot, 0]}>
          <mesh geometry={boxGeo(1.9, 0.52, 1.15)} material={stdMat(PALETTE.sofa, 0.85, 0.02)} castShadow />
          <mesh geometry={boxGeo(1.9, 0.75, 0.3)} material={stdMat(PALETTE.sofaDark, 0.85, 0.02)} position={[0, 0.46, -0.44]} castShadow />
        </group>
      ))}
      {/* 暖黄与米白抱枕 */}
      <mesh geometry={boxGeo(0.55, 0.5, 0.24)} material={stdMat(PALETTE.pillowGold, 0.8, 0)} position={[-1.05, 0.94, -1.68]} rotation={[0.15, 0.3, 0.08]} />
      <mesh geometry={boxGeo(0.5, 0.46, 0.24)} material={stdMat(PALETTE.pillowCream, 0.8, 0)} position={[-0.35, 0.92, -1.88]} rotation={[0.12, -0.1, -0.06]} />
      {/* 白色圆形茶几 + 桌面小书与小绿植 */}
      <mesh geometry={cylGeo(1.22, 1.22, 0.14, 18)} material={stdMat('#E4E8EE', 0.55, 0.05)} position={[0.15, 0.58, 0.15]} castShadow />
      <mesh geometry={cylGeo(0.22, 0.3, 0.54, 10)} material={stdMat('#A6835B', 0.7, 0.05)} position={[0.15, 0.27, 0.15]} />
      <mesh geometry={boxGeo(0.42, 0.09, 0.32)} material={stdMat('#D86258', 0.7, 0)} position={[-0.25, 0.7, 0.35]} rotation={[0, 0.4, 0]} />
      <mesh geometry={boxGeo(0.36, 0.08, 0.28)} material={stdMat('#4A8ED6', 0.7, 0)} position={[0.35, 0.69, 0.45]} rotation={[0, -0.3, 0]} />
      <PottedPlant position={[0.5, 0.64, -0.25]} scale={0.42} />
      {/* 黑色落地灯 */}
      <FloorLamp position={[-2.95, 0, -1.45]} />
    </group>
  );
});

/** 右前角茶水间：浅灰瓷砖 + 水吧咖啡台 + 银色冰箱 + 圆桌四圆凳。 */
const PantryCorner = memo(function PantryCorner({ position }: { position: [number, number, number] }) {
  const tileTex = useMemo(() => {
    const tex = getTileFloorTexture().clone();
    tex.repeat.set(3, 2.5);
    tex.needsUpdate = true;
    return tex;
  }, []);
  useEffect(() => () => tileTex.dispose(), [tileTex]);
  const labelTex = useMemo(() => getRugTexture('茶水间', 'rgba(0,0,0,0)', 'rgba(0,0,0,0)', { shape: 'rect' }), []);

  return (
    <group position={position}>
      {/* 茶水间瓷砖地台 */}
      <mesh position={[0, 0.018, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[8.6, 6.8]} />
        <meshStandardMaterial map={tileTex} roughness={0.68} metalness={0.05} />
      </mesh>
      {/* 瓷砖区文字标注（与 512×416 纹理保持等比 1.23，避免文字拉伸） */}
      <mesh position={[-1.4, 0.025, 2.1]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[4.2, 3.4]} />
        <meshBasicMaterial map={labelTex} transparent opacity={0.78} />
      </mesh>
      {/* 橱柜与水吧台 */}
      <mesh geometry={boxGeo(4.8, 1.15, 1.1)} material={stdMat('#DDD5C9', 0.68, 0.06)} position={[0.3, 0.58, -2.5]} castShadow />
      <mesh geometry={boxGeo(4.9, 0.1, 1.18)} material={stdMat(PALETTE.woodLight, 0.65, 0.04)} position={[0.3, 1.18, -2.5]} />
      {/* 意式咖啡机 */}
      <mesh geometry={boxGeo(0.75, 0.85, 0.65)} material={stdMat(PALETTE.coffeeBody, 0.45, 0.35)} position={[-0.2, 1.62, -2.5]} castShadow />
      <mesh geometry={boxGeo(0.26, 0.22, 0.06)} material={stdMat('#38D3FF', 0.3, 0, '#38D3FF', 0.8)} position={[-0.2, 1.78, -2.16]} />
      {/* 水槽与水龙头 */}
      <mesh geometry={boxGeo(0.85, 0.06, 0.58)} material={stdMat('#6D7A8C', 0.4, 0.5)} position={[1.45, 1.24, -2.5]} />
      <mesh geometry={cylGeo(0.05, 0.05, 0.45, 8)} material={stdMat('#98A5B8', 0.3, 0.7)} position={[1.45, 1.44, -2.72]} />
      {/* 银色双门冰箱 + 小黄便签 */}
      <mesh geometry={boxGeo(1.25, 2.55, 1.15)} material={stdMat(PALETTE.fridge, 0.42, 0.25)} position={[3.35, 1.28, -2.45]} castShadow />
      <mesh geometry={boxGeo(0.08, 0.55, 0.08)} material={stdMat('#7C8A9E', 0.3, 0.6)} position={[2.9, 1.68, -1.84]} />
      <mesh geometry={boxGeo(0.24, 0.24, 0.02)} material={stdMat('#F7D959', 0.7, 0)} position={[3.45, 1.75, -1.86]} />
      {/* 茶水间圆桌 + 四把木凳 */}
      <mesh geometry={cylGeo(1.02, 1.02, 0.12, 16)} material={stdMat('#E6EBF1', 0.5, 0.05)} position={[-1.0, 0.76, 0.35]} castShadow />
      <mesh geometry={cylGeo(0.16, 0.28, 0.72, 10)} material={stdMat('#8A95A6', 0.45, 0.35)} position={[-1.0, 0.36, 0.35]} />
      <PottedPlant position={[-1.0, 0.82, 0.35]} scale={0.35} />
      {[
        [-1.0, 1.75],
        [-1.0, -1.05],
        [-2.35, 0.35],
        [0.35, 0.35],
      ].map(([sx, sz], i) => (
        <group key={i} position={[sx, 0, sz]}>
          <mesh geometry={cylGeo(0.32, 0.32, 0.1, 10)} material={stdMat('#D48C48', 0.7, 0.04)} position={[0, 0.48, 0]} castShadow />
          <mesh geometry={cylGeo(0.08, 0.14, 0.46, 8)} material={stdMat('#5A6475', 0.6, 0.2)} position={[0, 0.23, 0]} />
        </group>
      ))}
    </group>
  );
});

/** 办公室小橘白体素猫（参考图灵魂彩蛋，低多边形共享材质）。 */
const OfficeCat = memo(function OfficeCat({ position }: { position: [number, number, number] }) {
  return (
    <group position={position} rotation={[0, 0.55, 0]}>
      <mesh geometry={boxGeo(0.46, 0.32, 0.64)} material={stdMat('#F5EFE6', 0.85, 0)} position={[0, 0.24, 0]} castShadow />
      <mesh geometry={boxGeo(0.48, 0.18, 0.34)} material={stdMat('#E48B3C', 0.85, 0)} position={[0, 0.34, -0.08]} />
      <mesh geometry={boxGeo(0.38, 0.34, 0.36)} material={stdMat('#E48B3C', 0.85, 0)} position={[0, 0.44, 0.36]} castShadow />
      <mesh geometry={boxGeo(0.28, 0.18, 0.04)} material={stdMat('#F5EFE6', 0.85, 0)} position={[0, 0.36, 0.54]} />
      {/* 猫耳 */}
      <mesh geometry={boxGeo(0.1, 0.12, 0.08)} material={stdMat('#E48B3C', 0.85, 0)} position={[-0.12, 0.65, 0.34]} />
      <mesh geometry={boxGeo(0.1, 0.12, 0.08)} material={stdMat('#E48B3C', 0.85, 0)} position={[0.12, 0.65, 0.34]} />
      {/* 竖起的小尾巴 */}
      <mesh geometry={boxGeo(0.1, 0.42, 0.1)} material={stdMat('#E48B3C', 0.85, 0)} position={[0, 0.48, -0.36]} rotation={[-0.35, 0, 0]} />
    </group>
  );
});

export const OfficeShell = memo(function OfficeShell({
  halfWidth,
  halfDepth,
  metrics,
  onClearSelection,
}: OfficeShellProps) {
  const width = halfWidth * 2;
  const depth = halfDepth * 2;

  const woodTex = useMemo(() => {
    const tex = getWoodFloorTexture().clone();
    tex.repeat.set(repeatOf(width, 6.5), repeatOf(depth, 6.5));
    tex.needsUpdate = true;
    return tex;
  }, [width, depth]);
  useEffect(() => () => woodTex.dispose(), [woodTex]);

  const cityWindowTex = useMemo(() => getCityWindowTexture(), []);
  const monLine = useMemo(() => getMonitorWallTexture('line', metrics), [metrics]);
  const monBar = useMemo(() => getMonitorWallTexture('bar', metrics), [metrics]);
  const monDonut = useMemo(() => getMonitorWallTexture('donut', metrics), [metrics]);
  const monList = useMemo(() => getMonitorWallTexture('list', metrics), [metrics]);

  const winWidth = Math.min(13.5, width * 0.34);
  const winCenterX = -halfWidth + winWidth / 2 + 4.2;
  const monitorStartX = winCenterX + winWidth / 2 + 2.8;
  const monitorGap = Math.min(4.4, Math.max(3.2, (halfWidth - monitorStartX - 1.4) / 3.6));

  return (
    <group>
      {/* ---- 主暖橡木地板台面（点空白处取消选中） ---- */}
      <mesh
        position={[0, 0, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow
        onClick={() => onClearSelection?.()}
      >
        <planeGeometry args={[width, depth]} />
        <meshStandardMaterial map={woodTex} color={PALETTE.floor} roughness={0.78} metalness={0.04} />
      </mesh>

      {/* ---- 木地板厚实侧边底座（顶面落于 y=-0.008，避免与 y=0 木地板共面 Z-fighting） ---- */}
      <mesh position={[0, -0.368, 0]}>
        <boxGeometry args={[width + 0.16, 0.72, depth + 0.16]} />
        <meshStandardMaterial color={PALETTE.floorTrim} roughness={0.82} metalness={0.05} />
      </mesh>
      <mesh position={[0, -0.82, 0]}>
        <boxGeometry args={[width + 0.8, 0.22, depth + 0.8]} />
        <meshStandardMaterial color={PALETTE.floorBase} roughness={0.9} metalness={0.12} />
      </mesh>

      {/* ---- 后墙 (-z)：深蓝灰现代墙体 + 顶压线 + 踢脚线 ---- */}
      <mesh position={[0, WALL_H / 2, -halfDepth - WALL_T / 2]} receiveShadow>
        <boxGeometry args={[width + WALL_T * 2, WALL_H, WALL_T]} />
        <meshStandardMaterial color={PALETTE.wall} roughness={0.82} metalness={0.08} />
      </mesh>
      <mesh position={[0, WALL_H + 0.08, -halfDepth - WALL_T / 2]}>
        <boxGeometry args={[width + WALL_T * 2 + 0.1, 0.16, WALL_T + 0.1]} />
        <meshStandardMaterial color={PALETTE.wallCap} roughness={0.7} metalness={0.12} />
      </mesh>
      <mesh position={[0, 0.16, -halfDepth + 0.03]}>
        <boxGeometry args={[width, 0.32, 0.08]} />
        <meshStandardMaterial color={PALETTE.wallSkirt} roughness={0.8} metalness={0.08} />
      </mesh>

      {/* ---- 左墙 (-x)：深蓝灰现代墙体 + 顶压线 + 踢脚线 ---- */}
      <mesh position={[-halfWidth - WALL_T / 2, WALL_H / 2, 0]} receiveShadow>
        <boxGeometry args={[WALL_T, WALL_H, depth]} />
        <meshStandardMaterial color={PALETTE.wallLight} roughness={0.82} metalness={0.08} />
      </mesh>
      <mesh position={[-halfWidth - WALL_T / 2, WALL_H + 0.08, 0]}>
        <boxGeometry args={[WALL_T + 0.1, 0.16, depth + 0.1]} />
        <meshStandardMaterial color={PALETTE.wallCap} roughness={0.7} metalness={0.12} />
      </mesh>
      <mesh position={[-halfWidth + 0.03, 0.16, 0]}>
        <boxGeometry args={[0.08, 0.32, depth]} />
        <meshStandardMaterial color={PALETTE.wallSkirt} roughness={0.8} metalness={0.08} />
      </mesh>

      {/* ---- 后墙左段：全景城市夜景落地窗 ---- */}
      <group position={[winCenterX, 2.85, -halfDepth + 0.04]}>
        <mesh>
          <planeGeometry args={[winWidth, 3.65]} />
          <meshBasicMaterial map={cityWindowTex} />
        </mesh>
        {/* 深色铝合金窗框与横竖格栅 */}
        <mesh geometry={boxGeo(winWidth + 0.3, 0.18, 0.16)} material={stdMat('#1B273A', 0.5, 0.35)} position={[0, 1.88, 0.04]} />
        <mesh geometry={boxGeo(winWidth + 0.3, 0.18, 0.16)} material={stdMat('#1B273A', 0.5, 0.35)} position={[0, -1.88, 0.04]} />
        <mesh geometry={boxGeo(winWidth, 0.1, 0.12)} material={stdMat('#1B273A', 0.5, 0.35)} position={[0, 0.25, 0.05]} />
        {[-0.5, -0.17, 0.17, 0.5].map((ratio, idx) => (
          <mesh
            key={idx}
            geometry={boxGeo(0.12, 3.8, 0.14)}
            material={stdMat('#1B273A', 0.5, 0.35)}
            position={[winWidth * ratio, 0, 0.05]}
          />
        ))}
      </group>

      {/* ---- 后墙右段：4 块实时数据监控大屏墙 ---- */}
      {[monLine, monBar, monDonut, monList].map((tex, idx) => {
        const mx = monitorStartX + idx * monitorGap;
        if (mx > halfWidth - 1.5) return null;
        const mw = Math.min(3.4, monitorGap - 0.5);
        return (
          <group key={idx} position={[mx, 2.9, -halfDepth + 0.08]}>
            <mesh geometry={boxGeo(mw + 0.2, 2.25, 0.12)} material={stdMat('#172336', 0.5, 0.3)} />
            <mesh position={[0, 0, 0.07]}>
              <planeGeometry args={[mw, 2.04]} />
              <meshBasicMaterial map={tex} />
            </mesh>
          </group>
        );
      })}

      {/* ---- 左墙软装：挂画 + 书柜 + 边柜台灯 ---- */}
      <group position={[-halfWidth + 0.06, 2.95, -halfDepth * 0.42]} rotation={[0, Math.PI / 2, 0]}>
        <mesh geometry={boxGeo(2.3, 1.8, 0.1)} material={stdMat('#D7C2A3', 0.7, 0.05)} />
        <mesh geometry={planeGeo(2.0, 1.5)} material={stdMat('#E89D5A', 0.8, 0)} position={[0, 0, 0.06]} />
        <mesh geometry={planeGeo(2.0, 0.65)} material={stdMat('#5A8FB8', 0.8, 0)} position={[0, 0.42, 0.065]} />
      </group>
      <Bookshelf position={[-halfWidth + 0.58, 0, -halfDepth + 1.8]} rotationY={Math.PI / 2} />
      <Bookshelf position={[-halfWidth + 0.58, 0, -halfDepth * 0.08]} rotationY={Math.PI / 2} />
      {/* 边柜 + 暖光小台灯 */}
      <group position={[-halfWidth + 0.65, 0, halfDepth * 0.18]}>
        <mesh geometry={boxGeo(1.1, 1.05, 1.5)} material={stdMat(PALETTE.woodCabinet, 0.75, 0.04)} position={[0, 0.525, 0]} castShadow />
        <mesh geometry={cylGeo(0.22, 0.32, 0.42, 10)} material={stdMat(PALETTE.lampShade, 0.4, 0, PALETTE.lampGlow, 0.9)} position={[0, 1.38, 0]} />
      </group>

      {/* ---- 左前角：休息区（圆形地毯 + 弧形沙发 + 茶几） ---- */}
      <group position={[-halfWidth + 4.3, 0, halfDepth - 3.5]} scale={0.84}>
        <LoungeCorner position={[0, 0, 0]} />
      </group>

      {/* ---- 右前角：茶水间（瓷砖 + 咖啡台 + 冰箱 + 圆桌） ---- */}
      <group position={[halfWidth - 4.4, 0, halfDepth - 3.3]} scale={0.84}>
        <PantryCorner position={[0, 0, 0]} />
      </group>

      {/* ---- 点缀绿植、暖光落地灯与小橘猫 ---- */}
      <PottedPlant position={[-halfWidth + 1.3, 0, halfDepth * 0.28]} scale={1.04} />
      <PottedPlant position={[halfWidth - 1.3, 0, -halfDepth + 1.4]} scale={1.0} />
      <PottedPlant position={[0, 0, halfDepth - 1.3]} scale={0.95} />
      <FloorLamp position={[halfWidth - 1.3, 0, halfDepth * 0.02]} />
      <OfficeCat position={[-1.8, 0, halfDepth - 3.9]} />
    </group>
  );
});
