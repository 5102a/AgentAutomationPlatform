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
 */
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
          // React 运行时与调度器：最稳定的一层。
          if (/node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react';
          // 状态与数据层：随业务接口演进。
          if (/node_modules[\\/](?:@tanstack|zustand)[\\/]/.test(id)) return 'vendor-data';
          // 视觉基础件：组件库、图标、交互原语、通知。
          if (
            /node_modules[\\/](?:@radix-ui|lucide-react|cmdk|sonner|class-variance-authority|clsx|tailwind-merge)[\\/]/.test(
              id,
            )
          ) {
            return 'vendor-ui';
          }
          return 'vendor';
        },
      },
    },
  },
});
