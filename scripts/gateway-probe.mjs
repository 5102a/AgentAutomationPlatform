/**
 * 网关连通性压力测试。
 *
 * benchmark 里失败任务的共同特征：modelRequests 为 null，150 秒超时。
 * 那意味着请求从未真正到达模型——问题在任务启动到发出第一个请求之间。
 *
 * 这个脚本直接用一次最小对话请求打网关，连续多次，看是否会出现
 * "连不上但不报错、只是挂着"的情况。
 */
import path from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';

const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 6);

const config = JSON.parse(await readFile(CONFIG, 'utf8'));
const url = config.gatewayUrl;
const model = config.model;

// 凭据文件的结构是 { env: { ANTHROPIC_AUTH_TOKEN } }，不是顶层字段
const credPath = config.credentialSettings;
let token = null;
try {
  const cred = JSON.parse(await readFile(credPath, 'utf8'));
  token = cred.env?.ANTHROPIC_AUTH_TOKEN ?? cred.apiKey ?? cred.token ?? cred.key ?? null;
} catch (e) {
  console.log('凭据读取失败: ' + String(e?.message ?? e).slice(0, 100));
}
console.log(`网关: ${url}`);
console.log(`模型: ${model}`);
console.log(`凭据: ${token ? '已读取（' + token.length + ' 字符）' : '无'}\n`);

for (let i = 1; i <= N; i += 1) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(token && { 'x-api-key': token }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        model,
        max_tokens: 32,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      }),
      signal: controller.signal,
    });
    const body = await res.text();
    const ms = Date.now() - t0;
    console.log(`#${i} ${res.status} ${ms}ms  ${body.slice(0, 100).replace(/\n/g, ' ')}`);
  } catch (error) {
    const ms = Date.now() - t0;
    console.log(`#${i} FAIL ${ms}ms  ${String(error?.message ?? error).slice(0, 100)}`);
  } finally {
    clearTimeout(timer);
  }
}
