import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectReachableSession, selectSession } from './session-routing.mjs';

/**
 * Provider 健康回退。
 *
 * 装了多个 Chrome Profile 的机器上，默认 provider 的窗口关掉时，此前所有任务都会
 * 以 AUTH_OR_PROFILE_REQUIRED 失败，即使另一个 Profile 完全可用。这组用例锁住回退规则。
 */

const URL_ = 'http://127.0.0.1:5174/';

// 默认 provider 覆盖该站点；备用 provider 用空 origins 表示"任意站点都接受"，
// 这样不会触发"多个 provider 同时匹配"的保护性报错。
const providers = [
  { name: 'ai', default: true, profileDirectoryName: 'Profile 1', origins: ['http://127.0.0.1:5174'] },
  { name: 'default', profileDirectoryName: 'Default', origins: [] },
];

test('默认 provider 离线时自动回退到可用的那个', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers, [],
    async p => p.name !== 'ai',   // ai 离线
  );
  assert.equal(session.name, 'default');
  assert.equal(fellBackFrom, 'ai', '必须记录发生了回退，便于诊断');
});

test('首选可用时不回退', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers, [], async () => true,
  );
  assert.equal(session.name, 'ai');
  assert.equal(fellBackFrom, null);
});

test('显式点名 provider 时绝不回退', async () => {
  const { session } = await selectReachableSession(
    URL_, 'existing', 'ai', providers, [], async p => p.name !== 'ai',
  );
  assert.equal(session.name, 'ai', '用户说了用 ai，就连不上也必须用 ai 报错，不能偷换');
});

test('全部离线时返回首选候选，保留原始诊断', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers, [], async () => false,
  );
  assert.equal(session.name, 'ai', '全都探不通时仍返回首选，让上游报真实的连接错误');
  assert.equal(fellBackFrom, null);
});

test('探活抛异常按不可用处理，不会让整次选择失败', async () => {
  const { session } = await selectReachableSession(
    URL_, 'existing', undefined, providers, [],
    async p => { if (p.name === 'ai') throw new Error('socket hang up'); return true; },
  );
  assert.equal(session.name, 'default');
});

test('isolated 会话不参与 provider 选择', async () => {
  const { session } = await selectReachableSession(URL_, 'isolated', undefined, providers, [], async () => true);
  assert.equal(session, null, 'isolated 明确不用任何已配对 Profile');
});

test('原有 selectSession 行为保持不变', () => {
  assert.equal(selectSession(URL_, 'isolated', undefined, providers), null);
  // 两个 provider 都覆盖同一站点且没有默认时，必须要求调用方点名，不能随机选
  assert.throws(
    () => selectSession(URL_, 'existing', undefined, [
      { name: 'a', origins: ['http://127.0.0.1:5174'] },
      { name: 'b', origins: ['http://127.0.0.1:5174'] },
    ]),
    /More than one browser provider/,
  );
  assert.equal(selectSession(URL_, 'existing', undefined, [{ name: 'a', origins: ['http://127.0.0.1:5174'] }]).name, 'a');
  assert.throws(() => selectSession(URL_, 'existing', undefined, []), /No registered browser provider/);
});
