import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

/**
 * sonner 在模块求值时用 `document.createElement('style')` 注入自己的样式表。
 * 服务端下发的是 `default-src 'self'` 的 CSP，这个注入会被浏览器拒绝并记一条
 * console.error——而 `tests/browser.e2e.ts` 把「除刻意制造外不得有任何 console.error」
 * 写成了硬断言。CSP 是服务端安全边界，不改；改的是注入方式：样式改由构建期把
 * `sonner/dist/styles.css` 静态打进主样式表（见 `main.tsx` 的 import），运行时注入
 * 在这里被替换为 no-op。
 *
 * 只在确认识别到 sonner 的模块时改写，其它文件原样返回；匹配不到就什么也不做，
 * 未来 sonner 若自行去掉注入，这个插件会静默失效而不是破坏别的代码。
 */
function stripSonnerRuntimeCss(): Plugin {
  // 逐字对齐 sonner 源码：注意这里是 `==` 而不是 `===`。
  const INSERT_CSS_GUARD = "if (!code || typeof document == 'undefined') return";
  return {
    name: 'aap-strip-sonner-runtime-css',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replaceAll('\\', '/');
      if (!normalized.includes('/sonner/dist/index')) return undefined;
      if (!code.includes('function __insertCSS') || !code.includes(INSERT_CSS_GUARD)) return undefined;
      return { code: code.replace(INSERT_CSS_GUARD, 'return'), map: null };
    },
  };
}

/** `node_modules/<包名>/` 形态的统一匹配前缀（Windows 与 POSIX 分隔符都覆盖）。 */
const NM = String.raw`[\\/]node_modules[\\/]`;

/**
 * UIG 构建配置。
 *
 * 离线零外链：样式与字体全部由本地打包（Tailwind v4 在构建期生成 CSS），
 * 运行时不向任何 CDN 取资源——`tests/browser.e2e.ts` 统计全部失败响应，
 * 一次 Google Fonts 的超时就会让断言变红。
 *
 * 分包以「改动频率」而不是「目录」为界：React 全家桶几乎不动，Radix/图标
 * 随组件库升级，查询与状态层随业务演进。三者分开后，一次业务改动只会让
 * 最小的那个 chunk 失效。
 *
 * **引擎不写进 `manualChunks`**（M6 Phase 3/4 的实测结论）：
 *
 *   Rolldown 会把「同时被首屏 chunk 与懒加载 chunk 引用」的共享模块（React 运行时、
 *   `react/jsx-runtime`、`use-sync-external-store`…）搬进 `manualChunks` 指定的那个
 *   兄弟分组。曾经把 `@xyflow/react` 及其依赖钉进 `engine-flow`，结果 React 本体被
 *   搬了过去，首屏 `index.html` 直接 `modulepreload` 了整个 `engine-flow`
 *   （242KB raw），懒加载边界形同虚设。
 *
 *   因此拓扑引擎的归属交给 Rolldown 按 `import()` 边界自动切分：`views/topology-view.tsx`
 *   里的 `lazy(() => import(...))` 已经切出一个独立懒加载 chunk
 *   （实测 `topology-screen-*.js`，267KB raw / 85KB gz，含引擎与视图），首屏只静态
 *   引用 `index` 与 `vendor-*`。下面的 `FLOW_ENGINE_SCOPE` 只把引擎从兜底的
 *   `vendor` 里摘出来，**不指定分组名**。
 *
 * `engine-3d` **不预分组**（Phase 4 的实测结论，取代 Phase 3 准备阶段的写法）：
 * 原因与 `engine-flow` 完全相同——预分组会把共享模块（React 运行时、
 * `react-reconciler`、`react/jsx-runtime`）搬进引擎分组，而首屏 `index` 引用它们，
 * 于是 `index.html` 直接 `modulepreload` 整块 3D 引擎（实测 1.18MB raw / 318KB gz）。
 * 因此 3D 引擎也显式返回 `undefined`，由 Rolldown 按 `import()` 边界切分。
 */
/**
 * `engine-3d` 的包前缀。
 *
 * **与 `FLOW_ENGINE_SCOPE` 同样的处理：命中后显式返回 `undefined`，不指定分组。**
 *
 * 这条结论是 Phase 4 实测出来的（与 Phase 3 的 `engine-flow` 完全同源）：
 * 一旦真的有人引用 `three` / `@react-three/*`，`manualChunks` 预分组就会把
 * **同时被首屏与懒加载 chunk 引用的共享模块**（React 运行时、`react-reconciler`、
 * `react/jsx-runtime`）搬进 `engine-3d`。实测后果：首屏 `index-*.js` 静态
 * `import` 了 `engine-3d`（1.18MB raw / 318KB gz），`index.html` 直接
 * `modulepreload` 了整块 3D 引擎——懒加载边界形同虚设。
 *
 * 返回 `undefined` 后，Rolldown 按 `import()` 边界把这批包留在
 * `factory-scene-*.js` 的依赖闭包里，首屏只剩既有五块（react / data / ui / vendor /
 * index），3D 引擎只在进入工厂视图时下载。
 */
const ENGINE_3D_SCOPE = new RegExp(
  NM +
    String.raw`(?:three|three-stdlib|three-mesh-bvh|camera-controls|troika-[^\\/]+|@react-three|maath|meshline|suspend-react|detect-gpu|glsl-noise|stats-gl|stats\.js|@monogrid|@use-gesture|@mediapipe|tunnel-rat|hls\.js)[\\/]`,
);

/**
 * 拓扑引擎的包前缀。
 *
 * 命中它们时**显式返回 `undefined`**，把归属交还给 Rolldown：
 *
 * - 返回 `'engine-flow'` → React 运行时被一起搬过去，首屏还得 preload 它（实测 242KB）；
 * - 不拦截、落到兜底的 `'vendor'` → 引擎被塞进首屏 vendor（实测 vendor 涨到 276KB）；
 * - 返回 `undefined` → Rolldown 按 `import()` 边界把它留在懒加载 chunk 里，正是我们要的。
 *
 * 结论：这里**不指定分组**，只负责把它从兜底的 `vendor` 里摘出来。
 */
const FLOW_ENGINE_SCOPE = new RegExp(
  NM + String.raw`(?:@xyflow|@dagrejs|dagre|graphlib|classcat|d3-[^\\/]+)[\\/]`,
);

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss(), stripSonnerRuntimeCss()],
  build: {
    outDir: fileURLToPath(new URL('../../dist/uig', import.meta.url)),
    emptyOutDir: true,
    cssCodeSplit: false,
    reportCompressedSize: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // React 运行时与调度器：最稳定的一层，也是互操作 helper 的宿主，必须最先判。
          if (new RegExp(NM + String.raw`(?:react|react-dom|scheduler)[\\/]`).test(id)) return 'vendor-react';
          // 3D 引擎：不指定分组，交给 `import()` 边界自动切分（见 ENGINE_3D_SCOPE 的说明）。
          if (ENGINE_3D_SCOPE.test(id)) return undefined;
          // 拓扑引擎：不指定分组，交给懒加载边界自动切分（见上面的说明）。
          if (FLOW_ENGINE_SCOPE.test(id)) return undefined;
          // 状态与数据层：随业务接口演进。
          if (new RegExp(NM + String.raw`(?:@tanstack|zustand)[\\/]`).test(id)) return 'vendor-data';
          // 视觉基础件：组件库、图标、交互原语、通知。
          if (
            new RegExp(
              NM +
                String.raw`(?:@radix-ui|lucide-react|cmdk|sonner|class-variance-authority|clsx|tailwind-merge)[\\/]`,
            ).test(id)
          ) {
            return 'vendor-ui';
          }
          return 'vendor';
        },
      },
    },
  },
});
