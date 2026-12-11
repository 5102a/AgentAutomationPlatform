import { z } from 'zod';
import { markSyntheticClsWindow } from './frontend-audit.mjs';
import { assertAllowedPage } from './session-routing.mjs';

export function registerPairedDevtoolsTool({ server, handle, config, currentUrl, toolTimings, text }) {
  server.registerTool('devtools', {
    description: 'DevTools / CDP debugging operations on the current authorized task tab: storage_get/storage_set/storage_clear (localStorage, sessionStorage, cookies), network_emulate (offline, latencyMs, downloadKbps, uploadKbps, cacheDisabled), performance_metrics (CDP Performance.getMetrics + navigation timing), emulate_env (viewport/resetViewport, colorScheme light/dark, media, reducedMotion, timezoneId, geolocation, cpuThrottleRate), and inject_css/clear_css (safe live CSS stylesheet patch preview for UI/aesthetic redesign verification without executing arbitrary JS).',
    inputSchema: {
      action: z.enum(['storage_get', 'storage_set', 'storage_clear', 'network_emulate', 'performance_metrics', 'emulate_env', 'inject_css', 'clear_css']),
      scope: z.enum(['localStorage', 'sessionStorage', 'cookies']).optional(),
      key: z.string().max(256).optional(),
      value: z.string().max(4096).optional(),
      css: z.string().min(1).max(24_000).optional().describe('Pure CSS rules to inject when action is "inject_css".'),
      styleId: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/).optional().describe('Optional identifier for an injected live CSS patch (default "default").'),
      offline: z.boolean().optional(),
      latencyMs: z.number().min(0).max(10_000).optional(),
      downloadKbps: z.number().min(-1).max(1_000_000).optional(),
      uploadKbps: z.number().min(-1).max(1_000_000).optional(),
      cacheDisabled: z.boolean().optional(),
      timezoneId: z.string().trim().min(1).max(100).optional(),
      cpuThrottleRate: z.number().min(1).max(20).optional(),
      media: z.enum(['screen', 'print']).optional(),
      reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
      colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
      viewport: z.strictObject({
        width: z.number().int().min(320).max(3840),
        height: z.number().int().min(320).max(2160),
        deviceScaleFactor: z.number().min(1).max(4).optional(),
        mobile: z.boolean().optional(),
      }).optional(),
      resetViewport: z.boolean().optional(),
      geolocation: z.strictObject({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        accuracy: z.number().min(1).max(10000).optional(),
      }).optional(),
    },
  }, handle(async (page, input) => {
    const t0 = performance.now();
    const curUrl = await currentUrl(page);
    assertAllowedPage(curUrl, config.origins);
    let result;
    if (input.action === 'storage_get' || input.action === 'storage_set' || input.action === 'storage_clear') {
      const scope = input.scope || 'localStorage';
      if (scope === 'cookies') {
        if (input.action === 'storage_get') {
          const { cookies = [] } = await page.sendCDP('Network.getCookies', { urls: [curUrl] });
          const filtered = input.key ? cookies.filter(c => c.name === input.key) : cookies;
          result = { scope: 'cookies', cookies: filtered.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path })) };
        } else if (input.action === 'storage_set') {
          if (!input.key) throw new Error('key is required for storage_set.');
          await page.sendCDP('Network.setCookie', { name: input.key, value: input.value ?? '', url: curUrl });
          result = { scope: 'cookies', set: input.key };
        } else {
          if (input.key) {
            await page.sendCDP('Network.deleteCookies', { name: input.key, url: curUrl });
            result = { scope: 'cookies', deleted: input.key };
          } else {
            const { cookies = [] } = await page.sendCDP('Network.getCookies', { urls: [curUrl] });
            for (const c of cookies) await page.sendCDP('Network.deleteCookies', { name: c.name, url: curUrl });
            result = { scope: 'cookies', cleared: cookies.length };
          }
        }
      } else {
        result = await page.evaluate(({ action, scope, key, value }) => {
          const store = scope === 'sessionStorage' ? window.sessionStorage : window.localStorage;
          if (action === 'storage_get') {
            if (key) return { scope, key, value: store.getItem(key) };
            const entries = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) entries[k] = store.getItem(k);
            }
            return { scope, entries };
          }
          if (action === 'storage_set') {
            if (!key) throw new Error('key is required for storage_set.');
            store.setItem(key, value ?? '');
            return { scope, set: key, value: value ?? '' };
          }
          if (key) {
            store.removeItem(key);
            return { scope, removed: key };
          }
          store.clear();
          return { scope, cleared: true };
        }, { action: input.action, scope, key: input.key, value: input.value });
      }
    } else if (input.action === 'network_emulate') {
      if (input.cacheDisabled !== undefined) {
        await page.sendCDP('Network.setCacheDisabled', { cacheDisabled: input.cacheDisabled });
      }
      const offline = Boolean(input.offline);
      const latency = input.latencyMs ?? 0;
      const downloadThroughput = input.downloadKbps === undefined || input.downloadKbps < 0 ? -1 : Math.round((input.downloadKbps * 1024) / 8);
      const uploadThroughput = input.uploadKbps === undefined || input.uploadKbps < 0 ? -1 : Math.round((input.uploadKbps * 1024) / 8);
      await page.sendCDP('Network.emulateNetworkConditions', { offline, latency, downloadThroughput, uploadThroughput });
      result = { offline, latencyMs: latency, downloadThroughput, uploadThroughput, ...(input.cacheDisabled !== undefined ? { cacheDisabled: input.cacheDisabled } : {}) };
    } else if (input.action === 'performance_metrics') {
      await page.sendCDP('Performance.enable', {}).catch(() => {});
      const { metrics = [] } = await page.sendCDP('Performance.getMetrics', {});
      const picked = {};
      for (const m of metrics) {
        if (['Nodes', 'Documents', 'LayoutCount', 'RecalcStyleCount', 'JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'ScriptDuration'].includes(m.name)) {
          picked[m.name] = Math.round(m.value * 1000) / 1000;
        }
      }
      const nav = await page.evaluate(() => {
        const e = performance.getEntriesByType?.('navigation')?.[0];
        if (!e) return null;
        return {
          domContentLoadedMs: Math.round(e.domContentLoadedEventEnd),
          loadEventMs: Math.round(e.loadEventEnd),
          transferSize: e.transferSize ?? 0,
        };
      }).catch(() => null);
      result = { metrics: picked, navigation: nav };
    } else if (input.action === 'emulate_env') {
      const applied = {};
      if (input.timezoneId) {
        await page.sendCDP('Emulation.setTimezoneOverride', { timezoneId: input.timezoneId });
        applied.timezoneId = input.timezoneId;
      }
      if (input.cpuThrottleRate !== undefined) {
        await page.sendCDP('Emulation.setCPUThrottlingRate', { rate: input.cpuThrottleRate });
        applied.cpuThrottleRate = input.cpuThrottleRate;
      }
      if (input.resetViewport) {
        await markSyntheticClsWindow(page, 900);
        await page.sendCDP('Emulation.clearDeviceMetricsOverride', {});
        applied.viewport = 'reset';
      } else if (input.viewport) {
        await markSyntheticClsWindow(page, 900);
        await page.sendCDP('Emulation.setDeviceMetricsOverride', {
          width: input.viewport.width,
          height: input.viewport.height,
          deviceScaleFactor: input.viewport.deviceScaleFactor ?? 1,
          mobile: Boolean(input.viewport.mobile),
        });
        applied.viewport = {
          width: input.viewport.width,
          height: input.viewport.height,
          deviceScaleFactor: input.viewport.deviceScaleFactor ?? 1,
          mobile: Boolean(input.viewport.mobile),
        };
      }
      if (input.media || input.reducedMotion || input.colorScheme) {
        const features = [];
        if (input.reducedMotion) features.push({ name: 'prefers-reduced-motion', value: input.reducedMotion });
        if (input.colorScheme) {
          features.push({
            name: 'prefers-color-scheme',
            value: input.colorScheme === 'no-preference' ? '' : input.colorScheme,
          });
        }
        await page.sendCDP('Emulation.setEmulatedMedia', {
          ...(input.media ? { media: input.media } : {}),
          ...(features.length ? { features } : {}),
        });
        if (input.media) applied.media = input.media;
        if (input.reducedMotion) applied.reducedMotion = input.reducedMotion;
        if (input.colorScheme) applied.colorScheme = input.colorScheme;
      }
      if (input.geolocation) {
        await page.sendCDP('Emulation.setGeolocationOverride', {
          latitude: input.geolocation.latitude,
          longitude: input.geolocation.longitude,
          accuracy: input.geolocation.accuracy ?? 50,
        });
        applied.geolocation = input.geolocation;
      }
      result = { applied };
    } else if (input.action === 'inject_css') {
      const rawCss = typeof input.css === 'string' ? input.css.trim() : '';
      if (!rawCss) throw new Error('css is required for inject_css.');
      if (/<\/?style\b|<script\b|javascript\s*:/i.test(rawCss)) {
        throw new Error('CSS payload contains disallowed HTML/script tokens.');
      }
      const patchId = input.styleId || 'default';
      await markSyntheticClsWindow(page, 900);
      result = await page.evaluate(({ cssText, id }) => {
        const domId = `__aap_live_css_${id}`;
        let el = document.getElementById(domId);
        if (!el || el.tagName !== 'STYLE') {
          el?.remove();
          el = document.createElement('style');
          el.id = domId;
          el.setAttribute('data-aap-live-css', id);
          (document.head || document.documentElement).appendChild(el);
        }
        el.textContent = cssText;
        let ruleCount = 0;
        try { ruleCount = el.sheet?.cssRules?.length ?? 0; } catch {}
        return { applied: true, styleId: id, ruleCount, bytes: cssText.length };
      }, { cssText: rawCss, id: patchId });
    } else if (input.action === 'clear_css') {
      const patchId = input.styleId || null;
      await markSyntheticClsWindow(page, 900);
      result = await page.evaluate(id => {
        const nodes = id
          ? [document.getElementById(`__aap_live_css_${id}`)].filter(Boolean)
          : Array.from(document.querySelectorAll('style[data-aap-live-css]'));
        for (const node of nodes) node.remove();
        return { cleared: nodes.length, ...(id ? { styleId: id } : {}) };
      }, patchId);
    }
    toolTimings.push({ tool: 'devtools', action: input.action, totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify(result));
  }, 'devtools'));
}
