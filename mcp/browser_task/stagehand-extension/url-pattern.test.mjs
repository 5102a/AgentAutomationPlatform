import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

/**
 * mock 路由的 URL 匹配（matchUrlPattern）专项测试。
 *
 * 这个函数只有一个职责：判断某个请求 URL 是否该被 mock 拦截。
 * 它出错的两个方向都很危险，而且都不会当场报错：
 *
 *   - **逃逸（该拦没拦）**：测试里本来声明"写请求已被 mock 拦截"，
 *     结果请求打到了真实后端，删掉了真实数据。
 *   - **误伤（不该拦却拦）**：把只读请求也拦了，测试通过但产品真实链路从没被验证过。
 *
 * 所以这里既打"必须命中"，也打"必须不命中"。
 */

let sandbox;

async function load() {
  if (sandbox) return sandbox;
  const source = await readFile(new URL('./worker.js', import.meta.url), 'utf8');
  const event = { addListener() {}, removeListener() {} };
  sandbox = runInNewContext(
    `${source}\nmatchUrlPattern;`,
    {
      chrome: {
        tabs: { onCreated: event, onRemoved: event, onUpdated: event },
        debugger: { onEvent: event, onDetach: event },
        windows: {},
        tabGroups: {},
        runtime: { onMessage: event, onInstalled: event, onStartup: event },
        alarms: { onAlarm: event, create() {}, clear: async () => {} },
        scripting: {},
        storage: { local: {} },
        downloads: { onChanged: event },
      },
      setTimeout, clearTimeout, TextEncoder, btoa,
      crypto: globalThis.crypto,
    },
  );
  return sandbox;
}

// ---- 该命中的 ----

test('通配符跨越路径分隔符（`*/api/*` 能拦住任意前缀的接口）', async () => {
  const m = await load();
  assert.equal(m('*/api/*', 'http://127.0.0.1:8789/api/tasks'), true);
  assert.equal(m('*/api/*', 'https://example.com/v1/api/tasks'), true);
  assert.equal(m('*/api/*', 'http://localhost:3000/api/a/b/c'), true);
});

test('精确 URL 原样匹配', async () => {
  const m = await load();
  assert.equal(m('http://127.0.0.1:8789/api/health', 'http://127.0.0.1:8789/api/health'), true);
});

test('模式中的正则元字符按字面量处理，不当成通配', async () => {
  const m = await load();
  // 点号必须是字面量：`/api/v1.0` 不应匹配 `/api/v1X0`
  assert.equal(m('*/api/v1.0/*', 'http://x/api/v1.0/tasks'), true);
  assert.equal(m('*/api/v1.0/*', 'http://x/api/v1X0/tasks'), false, '点号被当成任意字符会导致误伤');
});

// ---- 必须不命中的（逃逸风险）----

test('不相关域的请求不会被 mock 拦走', async () => {
  const m = await load();
  assert.equal(m('*/api/*', 'https://cdn.example.com/assets/logo.png'), false);
  assert.equal(m('*/api/*', 'http://127.0.0.1:5174/src/main.tsx'), false);
});

test('相似前缀不会被当成命中', async () => {
  const m = await load();
  assert.equal(m('*/api/*', 'http://x/apiv2/tasks'), false, '`api` 与 `apiv2` 是不同段');
  assert.equal(m('*/api/*', 'http://x/myapi/tasks'), false);
});

test('空模式与空 URL 不产生意外命中', async () => {
  const m = await load();
  assert.equal(m('', ''), true, '空模式配空 URL 是自身相等，不构成逃逸');
  assert.equal(m('', 'http://x/api/a'), false, '空模式不得匹配任意 URL');
  assert.equal(m('*/api/*', ''), false);
  assert.equal(m(undefined, 'http://x/api/a'), false);
  assert.equal(m('*/api/*', null), false);
});

test('查询串与端口参与匹配，不会因为只看 host 而漏拦', async () => {
  const m = await load();
  assert.equal(m('*api/tasks?mode=dry*', 'http://127.0.0.1:8789/api/tasks?mode=dry&x=1'), true);
  assert.equal(m('*:9999/*', 'http://127.0.0.1:9999/api/x'), true);
});

test('模式里的锚定符号被转义，不会绕过开头/结尾约束', async () => {
  const m = await load();
  // ^ 和 $ 若未转义会变成锚点，导致模式匹配任何东西
  assert.equal(m('*^/api/*', 'http://x/v1/api/tasks'), false);
  assert.equal(m('*$/api/*', 'http://x/v1/api/tasks'), false);
});

test('斜杠与协议差异不会被模糊放过', async () => {
  const m = await load();
  assert.equal(m('https://x/api/*', 'http://x/api/a'), false, '协议不同不应命中');
});
