import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertAllowedPage, createCachedProviderProbe, selectReachableSession, selectSession } from './session-routing.mjs';

/**
 * Provider 健康回退。
 *
 * 装了多个 Chrome Profile 的机器上，默认 provider 的窗口关掉时，此前所有任务都会
 * 以 AUTH_OR_PROFILE_REQUIRED 失败，即使另一个 Profile 完全可用。这组用例锁住回退规则。
 */

const URL_ = 'http://127.0.0.1:5174/';

const providers = [
  { name: 'ai', default: true, profileDirectoryName: 'Profile 1', origins: ['http://127.0.0.1:5174'] },
  { name: 'default', profileDirectoryName: 'Default', origins: [] },
];

test('默认 provider 离线时自动回退到可用的那个', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers,
    async p => p.name !== 'ai',   // ai 离线
  );
  assert.equal(session.name, 'default');
  assert.equal(fellBackFrom, 'ai', '必须记录发生了回退，便于诊断');
});

test('首选可用时不回退', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers, async () => true,
  );
  assert.equal(session.name, 'ai');
  assert.equal(fellBackFrom, null);
});

test('显式点名 provider 时绝不回退', async () => {
  const { session } = await selectReachableSession(
    URL_, 'existing', 'ai', providers, async p => p.name !== 'ai',
  );
  assert.equal(session.name, 'ai', '用户说了用 ai，就连不上也必须用 ai 报错，不能偷换');
});

test('一键配对的当前窗口只在显式指定时选用', async () => {
  const current = { name: 'chrome-current', explicitOnly: true, origins: ['*'] };
  const configured = [current, ...providers];
  assert.equal(selectSession(URL_, 'existing', undefined, configured).name, 'ai');
  assert.equal(selectSession(URL_, 'existing', current.name, configured).name, current.name);
  assert.equal(selectSession(URL_, 'auto', undefined, [current]), null);
  const probed = [];
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, configured, async candidate => {
      probed.push(candidate.name);
      return candidate.name === current.name;
    },
  );
  assert.deepEqual(probed, ['ai', 'default']);
  assert.equal(session.name, 'ai');
  assert.equal(fellBackFrom, null);
});

test('全部离线时返回首选候选，保留原始诊断', async () => {
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, providers, async () => false,
  );
  assert.equal(session.name, 'ai', '全都探不通时仍返回首选，让上游报真实的连接错误');
  assert.equal(fellBackFrom, null);
});

test('探活抛异常按不可用处理，不会让整次选择失败', async () => {
  const { session } = await selectReachableSession(
    URL_, 'existing', undefined, providers,
    async p => { if (p.name === 'ai') throw new Error('socket hang up'); return true; },
  );
  assert.equal(session.name, 'default');
});

test('isolated 会话不参与 provider 选择', async () => {
  const { session } = await selectReachableSession(URL_, 'isolated', undefined, providers, async () => true);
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

test('SSO and unlisted sites use the default identity regardless of legacy origins', () => {
  const other = { name: 'other', origins: ['https://other.test'] };
  assert.equal(selectSession('https://other.test', 'existing', undefined, [...providers, other]).name, 'ai');
  assert.doesNotThrow(() => assertAllowedPage('https://sso.other-corp.com/login', []));
  assert.doesNotThrow(() => assertAllowedPage('http://127.0.0.1:9999/f/books', []));
});

test('routing decisions ignore lists without switching disabled or explicit-only identities', () => {
  const url = 'https://outside.example:8443/';
  const named = { name: 'named', origins: [], allowSubdomains: false };
  const off = { name: 'disabled', enabled: false, default: true, origins: ['*'] };
  const auto = { name: 'auto', explicitOnly: true, origins: ['*'] };
  assert.equal(selectSession(url, 'existing', undefined, [auto, off, named]), named);
  assert.equal(selectSession(url, 'existing', 'auto', [auto, off, named]), auto);
  assert.throws(() => selectSession(url, 'existing', 'disabled', [off]), /No registered/);
  assert.throws(() => selectSession(url, 'existing', undefined, [off, auto]), /No registered/);
  assert.throws(() => selectSession(url, 'existing', undefined, [...providers, { ...named, default: true }]), /More than one/);
  assert.throws(() => selectSession('file:///outside', 'existing', 'named', [named]), /HTTP/);
  assert.throws(() => selectSession('https://u:p@outside.example/', 'existing', 'named', [named]), /HTTP/);
});

test('createCachedProviderProbe caches offline provider within TTL and re-probes after expiry or invalidate', async () => {
  let clock = 1000;
  let calls = 0;
  let aiOnline = false;
  const probe = createCachedProviderProbe(
    async p => {
      calls += 1;
      return p.name === 'ai' ? aiOnline : true;
    },
    { negativeTtlMs: 30_000, now: () => clock },
  );

  // First selection probes ai (offline) -> falls back to default
  const r1 = await selectReachableSession(URL_, 'existing', undefined, providers, probe);
  assert.equal(r1.session.name, 'default');
  assert.equal(r1.fellBackFrom, 'ai');
  assert.equal(calls, 2);

  // Second selection within TTL skips probing ai (only probes default)
  clock += 5_000;
  const r2 = await selectReachableSession(URL_, 'existing', undefined, providers, probe);
  assert.equal(r2.session.name, 'default');
  assert.equal(calls, 3);

  // After TTL expires and ai comes back online, re-probe selects ai
  aiOnline = true;
  clock += 30_000;
  const r3 = await selectReachableSession(URL_, 'existing', undefined, providers, probe);
  assert.equal(r3.session.name, 'ai');
  assert.equal(r3.fellBackFrom, null);
});
