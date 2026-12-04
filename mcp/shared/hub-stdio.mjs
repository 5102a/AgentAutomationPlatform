/**
 * AAP Hub 下游 stdio MCP 子进程通道、进度/取消透传与按需高级参数手册（纯 node:* 零外部依赖）。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const HUB_PROTOCOL_VERSION = '2024-11-05';

export const ADVANCED_TOPICS = {
  'browser.mock': {
    summary: '在 browser_extract / browser_task 的 advanced.mockRoutes 中拦截或改写接口返回',
    example: {
      mockRoutes: [
        { urlPattern: '**/api/orders*', method: 'GET', status: 500, body: { error: 'simulated' }, autoCors: true },
      ],
    },
  },
  'browser.lane': {
    summary: '在 browser_extract / browser_task 的 advanced 中注入灰度泳道请求头',
    example: { lanePreset: 'canary', laneHeaders: { 'x-lane': 'dev-1' }, laneUrlPrefixes: ['https://app.example.com/api'] },
  },
  'browser.video': {
    summary: '在 browser_task / desktop_task 的 advanced.recordVideo 中开启录屏',
    example: { recordVideo: { mode: 'auto', format: 'mp4', fps: 6, speed: 'auto' } },
  },
  'browser.dry_run': {
    summary: '在 browser_batch / browser_task 中传 dryRun: true，拦截非 GET 网络写请求并返回脱敏 Diff 与审批票据，确认后去掉 dryRun 携 approvalId 放行',
    example: {
      startUrl: 'https://app.example.com/orders',
      dryRun: true,
      operationId: 'order-submit-01',
      steps: [{ op: 'click', selector: '#submit-order' }],
    },
  },
  'desktop.advanced': {
    summary: 'desktop_batch 支持 click/double_click/right_click/drag/scroll/type_text/hotkey/key_hold(useScanCode)/ax_press/ax_set_value/focus_app/clipboard_read/clipboard_write/wait',
    example: {
      steps: [
        { action: 'focus_app', appName: 'Notepad' },
        { action: 'hotkey', keys: ['ctrl', 'a'] },
        { action: 'type_text', text: 'hello' },
      ],
    },
  },
};

export function computeDownstreamTimeoutMs(requestedMs) {
  const numeric = Number(requestedMs);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.min(330_000, Math.max(130_000, Math.round(numeric) + 20_000));
  }
  return 130_000;
}

export function parseStructuredPayload(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const raw = res?.content?.[0]?.text;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try { return JSON.parse(raw); } catch {}
  }
  return null;
}

export function createStdioMcpChild(entryPath, { hubVersion = '0.1.93', onExit, onNotification, env = process.env } = {}) {
  const child = spawn(process.execPath, [entryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...env },
  });
  let seq = 0;
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === undefined && typeof msg.method === 'string') {
      onNotification?.(msg);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });
  child.on('exit', (code, sig) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`Downstream MCP exited (code=${code}, signal=${sig})`));
    }
    pending.clear();
    onExit?.();
  });

  const sendRaw = payload => {
    if (child.stdin.destroyed || child.exitCode !== null) return false;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const request = (method, params, { timeoutMs = 130_000, onRequestId } = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Hub timeout' } });
      reject(new Error(`Downstream MCP timeout for ${method}`));
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    onRequestId?.(id);
    if (!sendRaw({ jsonrpc: '2.0', id, method, params })) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new Error(`Downstream MCP stdin closed for ${method}`));
    }
  });

  const ready = request('initialize', {
    protocolVersion: HUB_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'aap_exoskeleton_hub', version: hubVersion },
  }, { timeoutMs: 15_000 }).then(() => {
    sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  return {
    async callTool(name, args, { meta, timeoutMs, onRequestId } = {}) {
      await ready;
      const params = {
        name,
        arguments: args,
        ...(meta && Object.keys(meta).length > 0 ? { _meta: meta } : {}),
      };
      return await request('tools/call', params, { timeoutMs: computeDownstreamTimeoutMs(timeoutMs), onRequestId });
    },
    cancelRequest(requestId, reason = 'Cancelled by client') {
      if (requestId === undefined || requestId === null) return;
      sendRaw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } });
    },
    async close() {
      rl.close();
      try { child.stdin.end(); } catch {}
      if (child.exitCode === null && !child.killed) {
        await new Promise(resolveClose => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch {}
            resolveClose();
          }, 2_000);
          timer.unref?.();
          child.once('exit', () => { clearTimeout(timer); resolveClose(); });
          try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolveClose(); }
        });
      }
    },
  };
}
