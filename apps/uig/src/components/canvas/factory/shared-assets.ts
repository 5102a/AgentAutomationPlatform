import {
  BoxGeometry,
  CylinderGeometry,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  SphereGeometry,
} from 'three';

/**
 * 共享几何体与材质缓存池。
 *
 * 为什么必须集中缓存：
 * 以前每个 `TaskDesk` / `VoxelAgent` / `OfficeRoom` 在 React 每次渲染时都各自声明
 * `<boxGeometry>` 和 `<meshStandardMaterial>`，12 间办公室 × 多张桌子会产生数百份
 * 重复 GPU Buffer 与 Shader Program 变体；现在相同尺寸与配色共享同一实例，显存与
 * 首帧编译耗时成倍下降。
 */

const boxCache = new Map<string, BoxGeometry>();
const cylCache = new Map<string, CylinderGeometry>();
const planeCache = new Map<string, PlaneGeometry>();
const sphereCache = new Map<string, SphereGeometry>();
const stdMatCache = new Map<string, MeshStandardMaterial>();
const basicMatCache = new Map<string, MeshBasicMaterial>();

export function boxGeo(w: number, h: number, d: number): BoxGeometry {
  const key = `${w.toFixed(3)}x${h.toFixed(3)}x${d.toFixed(3)}`;
  let geo = boxCache.get(key);
  if (!geo) {
    geo = new BoxGeometry(w, h, d);
    boxCache.set(key, geo);
  }
  return geo;
}

export function cylGeo(rt: number, rb: number, h: number, seg = 12): CylinderGeometry {
  const key = `${rt.toFixed(3)}:${rb.toFixed(3)}:${h.toFixed(3)}:${seg}`;
  let geo = cylCache.get(key);
  if (!geo) {
    geo = new CylinderGeometry(rt, rb, h, seg);
    cylCache.set(key, geo);
  }
  return geo;
}

export function planeGeo(w: number, h: number): PlaneGeometry {
  const key = `${w.toFixed(3)}x${h.toFixed(3)}`;
  let geo = planeCache.get(key);
  if (!geo) {
    geo = new PlaneGeometry(w, h);
    planeCache.set(key, geo);
  }
  return geo;
}

export function sphereGeo(r: number, seg = 10): SphereGeometry {
  const key = `${r.toFixed(3)}:${seg}`;
  let geo = sphereCache.get(key);
  if (!geo) {
    geo = new SphereGeometry(r, seg, Math.max(6, Math.round(seg * 0.75)));
    sphereCache.set(key, geo);
  }
  return geo;
}

export function stdMat(
  color: string,
  roughness = 0.72,
  metalness = 0.08,
  emissive = '#000000',
  emissiveIntensity = 0,
  opacity = 1,
): MeshStandardMaterial {
  const key = `${color}|${roughness.toFixed(2)}|${metalness.toFixed(2)}|${emissive}|${emissiveIntensity.toFixed(2)}|${opacity.toFixed(2)}`;
  let mat = stdMatCache.get(key);
  if (!mat) {
    mat = new MeshStandardMaterial({
      color,
      roughness,
      metalness,
      emissive,
      emissiveIntensity,
      transparent: opacity < 0.999,
      opacity,
    });
    stdMatCache.set(key, mat);
  }
  return mat;
}

export function basicMat(color: string, opacity = 1): MeshBasicMaterial {
  const key = `${color}|${opacity.toFixed(2)}`;
  let mat = basicMatCache.get(key);
  if (!mat) {
    mat = new MeshBasicMaterial({
      color,
      transparent: opacity < 0.999,
      opacity,
    });
    basicMatCache.set(key, mat);
  }
  return mat;
}
