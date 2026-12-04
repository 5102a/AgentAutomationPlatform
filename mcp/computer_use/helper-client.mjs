import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import readline from 'node:readline';

function runMacClipboard(action, text, { timeoutMs = 5_000, signal } = {}) {
  if (action === 'clipboard_read') {
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/pbpaste', [], {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: Math.max(1000, Math.min(timeoutMs, 10_000)),
        signal,
        env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8' },
      }, (err, stdout) => {
        if (err) return reject(err);
        resolve({ action: 'clipboard_read', text: stdout ?? '' });
      });
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/pbcopy', [], {
      stdio: ['pipe', 'ignore', 'pipe'],
      signal,
      env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8' },
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('pbcopy timed out.'));
    }, Math.max(1000, Math.min(timeoutMs, 10_000)));
    timer.unref?.();
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ action: 'clipboard_write', written: Buffer.byteLength(String(text ?? ''), 'utf8') });
      else reject(new Error(`pbcopy exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
    child.stdin.end(String(text ?? ''), 'utf8');
  });
}

function readBinaryStamp(command) {
  if (typeof command !== 'string' || !isAbsolute(command)) return null;
  try {
    const info = statSync(command);
    return `${Math.trunc(info.mtimeMs)}:${info.size}`;
  } catch {
    return null;
  }
}

/**
 * 管理常驻 Desktop Helper 子进程（NDJSON over stdio）。
 * - 单进程串行或并发请求按 id 精准匹配；
 * - 异常退出时拒绝在途请求并在下次调用自动重启；
 * - 检测到原生 Helper 二进制更新且当前空闲时自动热重启；
 * - 全程设置 windowsHide: true，遵守 AAP 跨平台隐藏链约束。
 */
export class HelperClient {
  constructor(launchSpec, { requestTimeoutMs = 20_000 } = {}) {
    this.launchSpec = launchSpec;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.rl = null;
    this.binaryStamp = null;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.closed = false;
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  ensureStarted() {
    if (this.closed) throw new Error('HelperClient has been closed.');
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      // 空闲时检查 Helper 二进制是否已重编/更新，若是则无缝重启到新版
      if (this.pending.size === 0 && this.binaryStamp) {
        const latestStamp = readBinaryStamp(this.launchSpec.command);
        if (latestStamp && latestStamp !== this.binaryStamp) {
          const stale = this.child;
          this.child = null;
          this.rl?.close();
          this.rl = null;
          try { stale.stdin.end(); } catch {}
          try { stale.kill('SIGTERM'); } catch {}
        } else {
          return;
        }
      } else {
        return;
      }
    }

    this.binaryStamp = readBinaryStamp(this.launchSpec.command);
    const child = spawn(this.launchSpec.command, this.launchSpec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    let stderrTail = '';
    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.event && !msg.id) {
        for (const listener of this.eventListeners) {
          try { listener(msg); } catch {}
        }
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(msg.error?.message || 'Desktop helper returned an error.');
        err.code = msg.error?.code || 'HELPER_ERROR';
        entry.reject(err);
      }
    });

    const failAll = reason => {
      // 已被 poisonAndRestart 摘除的旧子进程异步退出时，绝不误伤新启动子进程的 pending 请求
      if (this.child !== child) return;
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        const err = new Error(`${reason}${stderrTail ? ` (${stderrTail.trim()})` : ''}`);
        err.code = 'HELPER_EXITED';
        entry.reject(err);
      }
      if (this.child === child) {
        this.child = null;
        this.rl = null;
      }
    };

    child.on('error', err => failAll(`Helper process error: ${err.message}`));
    child.on('exit', (code, signal) => {
      rl.close();
      failAll(`Helper process exited (code=${code}, signal=${signal})`);
    });
  }

  poisonAndRestart(reason = 'HELPER_TIMEOUT') {
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    const err = new Error(`Desktop helper poisoned and restarted (${reason}).`);
    err.code = reason;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    if (child && child.exitCode === null && !child.killed) {
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 600);
      forceKill.unref?.();
    }
  }

  async call(method, params = {}, { timeoutMs = this.requestTimeoutMs, signal, _retried = false } = {}) {
    if (signal?.aborted) {
      const err = new Error('Desktop helper call aborted.');
      err.code = 'ABORTED';
      throw err;
    }
    this.ensureStarted();
    const id = randomUUID();
    const payload = JSON.stringify({ id, method, params }) + '\n';
    const isReadOnlyMethod = ['health', 'ping', 'list_windows', 'capture', 'accessibility_tree', 'ocr'].includes(method);

    try {
      return await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          const err = new Error(`Desktop helper call '${method}' aborted.`);
          err.code = 'ABORTED';
          reject(err);
        };
        const timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          cleanup();
          const err = new Error(`Desktop helper call '${method}' timed out after ${timeoutMs}ms.`);
          err.code = isReadOnlyMethod ? 'HELPER_TIMEOUT' : 'HELPER_TIMEOUT_AFTER_DISPATCH';
          err.effect = isReadOnlyMethod ? 'not_dispatched' : 'unknown';
          reject(err);
        }, timeoutMs);
        timer.unref?.();

        signal?.addEventListener('abort', onAbort, { once: true });
        this.pending.set(id, {
          timer,
          resolve: value => {
            cleanup();
            resolve(value);
          },
          reject: err => {
            cleanup();
            reject(err);
          },
        });

        this.child.stdin.write(payload, err => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id);
            cleanup();
            reject(err);
          }
        });
      });
    } catch (err) {
      if (err?.code === 'HELPER_TIMEOUT' || err?.code === 'HELPER_TIMEOUT_AFTER_DISPATCH') {
        this.poisonAndRestart(err.code);
        if (isReadOnlyMethod && !_retried && !signal?.aborted) {
          return await this.call(method, params, { timeoutMs, signal, _retried: true });
        }
      }
      if (
        process.platform === 'darwin'
        && method === 'perform_action'
        && (params?.action === 'clipboard_read' || params?.action === 'clipboard_write')
        && /Unsupported action:\s*clipboard_(?:read|write)/i.test(String(err?.message ?? ''))
      ) {
        return await runMacClipboard(params.action, params.text, { timeoutMs, signal });
      }
      throw err;
    }
  }

  async close() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.rl?.close();
    this.rl = null;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.stdin.end();
      } catch {}
      child.kill('SIGTERM');
    }
  }
}
