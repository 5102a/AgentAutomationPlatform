import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Vector2 } from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

/**
 * 克制的 Selective Bloom（仅 `high` 档）。
 *
 * 参数口径来自设计稿 §4.7：`threshold 0.82` / `strength 0.38` / `radius 0.5`。
 * 阈值定得高是刻意的——只有**霓虹踢脚 / 面罩 / 线束 / 金冠 / 激光门**这些
 * `emissiveIntensity ≥ 2` 的材质能被捕捉，地砖与墙面永远不会泛光（它们是被照亮的
 * 漫反射材质，亮度远在阈值之下）。
 *
 * 初始化异常（没有 WebGL2、渲染目标不可用、驱动拒绝）时**静默回落为普通渲染**：
 * 不抛异常、不 console.error —— `browser.e2e.ts` 对两者都零容忍。
 */
export function SelectiveBloom() {
  const { gl, scene, camera, size, viewport } = useThree();
  const composer = useRef<EffectComposer | null>(null);
  const failed = useRef(false);

  useEffect(() => {
    if (failed.current) return;
    try {
      const instance = new EffectComposer(gl);
      instance.addPass(new RenderPass(scene, camera));
      instance.addPass(
        new UnrealBloomPass(
          // 半分辨率：Bloom 本身是低频信号，减半几乎无损，省一半填充成本。
          new Vector2(size.width / 2, size.height / 2),
          0.38, // strength
          0.5, // radius
          0.82, // threshold
        ),
      );
      instance.addPass(new OutputPass());
      instance.setSize(size.width * viewport.dpr, size.height * viewport.dpr);
      composer.current = instance;
    } catch {
      failed.current = true;
      composer.current = null;
    }
    return () => {
      composer.current?.dispose();
      composer.current = null;
    };
  }, [gl, scene, camera, size.width, size.height, viewport.dpr]);

  useEffect(() => {
    try {
      composer.current?.setSize(size.width * viewport.dpr, size.height * viewport.dpr);
    } catch {
      composer.current = null;
    }
  }, [size.width, size.height, viewport.dpr]);

  useFrame(() => {
    const instance = composer.current;
    if (!instance) return;
    try {
      instance.render();
    } catch {
      // 渲染中途失败（例如上下文丢失）→ 永久退回普通渲染。
      failed.current = true;
      composer.current = null;
    }
  }, 1);

  return null;
}
