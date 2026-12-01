/**
 * 网关流式响应的可靠性：连续多次请求，看是否有"header 到了但事件不来"。
 *
 * 基准里 A02/A08 的 modelRequests 为 null，说明一直没收到 message_start。
 * gateway-probe 之前只测了非流式请求，这里改测流式（Agent 实际用的形态），
 * 并且模拟真实尺寸的 prompt（带 snapshot 文本）。
 */
import path from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';

const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 8);

const config = JSON.parse(await readFile(CONFIG, 'utf8'));
const url = config.gatewayUrl;
const model = config.model;

let token = null;
try {
  const cred = JSON.parse(await readFile(config.credentialSettings, 'utf8'));
  token = cred.env?.ANTHROPIC_AUTH_TOKEN ?? null;
} catch {}

// 模拟 Agent 每轮带的 snapshot 文本（真实请求体量级）
const snapshot = Array.from({ length: 120 }, (_, i) =>
  `[${i + 1}] link "项目 ${i + 1}" -> /projects/${i + 1}`).join('\n');
const system = 'You are a browser agent. Use the provided tools to complete the task.';
const user = `TASK: 只读检查项目分区页面是否正常渲染，返回 JSON。
\nSNAPSHOT:\n${snapshot}`;

console.log(`流式请求 × ${N}（每轮带 ~${(snapshot.length / 1024).toFixed(1)}KB snapshot）\n`);

for (let i = 1; i <= N; i += 1) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  let firstEventMs = null;
  let events = 0;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        model, max_tokens: 64, stream: true, system,
        messages: [{ role: 'user', content: user }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.log(`#${i} HTTP ${res.status} ${Date.now() - t0}ms  ${(await res.text()).slice(0, 80)}`);
      continue;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (buffer.includes('\n')) {
        const idx = buffer.indexOf('\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) {
          events += 1;
          if (firstEventMs === null) firstEventMs = Date.now() - t0;
        }
      }
    }
    console.log(`#${i} ok ${Date.now() - t0}ms  首事件=${firstEventMs ?? '-'}ms  事件数=${events}`);
  } catch (error) {
    const aborted = controller.signal.aborted;
    console.log(`#${i} ${aborted ? 'TIMEOUT' : 'FAIL'} ${Date.now() - t0}ms  首事件=${firstEventMs ?? '未到'}  事件数=${events}  ${String(error?.message ?? error).slice(0, 70)}`);
  } finally {
    clearTimeout(timer);
  }
}
