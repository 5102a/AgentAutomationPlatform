import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertAllowedPage, createCachedProviderProbe, extractGoalOrigins, isAuthRedirectUrl, isDomainRestrictionEnabled, selectReachableSession, selectSession, withUnrestrictedOrigins } from './session-routing.mjs';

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

test('一键配对的当前窗口只在显式指定时选用', async () => {
  const current = { name: 'chrome-current', explicitOnly: true, origins: ['*'] };
  const configured = [current, ...providers];
  assert.equal(selectSession(URL_, 'existing', undefined, configured).name, 'ai');
  assert.equal(selectSession(URL_, 'existing', current.name, configured).name, current.name);
  assert.equal(selectSession(URL_, 'auto', undefined, [current]), null);
  const probed = [];
  const { session, fellBackFrom } = await selectReachableSession(
    URL_, 'existing', undefined, configured, [], async candidate => {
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

test('enterprise SSO authOrigins allowed and unconfigured auth redirects throw AUTH_REDIRECT_REQUIRED', () => {
  const ssoProviders = [
    { name: 'corp', default: true, origins: ['https://devops.acme.example'], authOrigins: ['https://id.custom-sso.example'] },
  ];
  const session = selectSession('https://devops.acme.example/dashboard', 'existing', undefined, ssoProviders);
  assert.doesNotThrow(() => assertAllowedPage('https://accounts.acme.example/accounts/page/login', session.origins));
  assert.doesNotThrow(() => assertAllowedPage('https://id.custom-sso.example/oauth2/authorize', session.origins));
  assert.equal(isAuthRedirectUrl('https://sso.other-corp.com/login'), true);
  assert.throws(
    () => assertAllowedPage('https://sso.other-corp.com/login', session.origins),
    /AUTH_REDIRECT_REQUIRED:/,
  );
  assert.throws(
    () => assertAllowedPage('https://evil.example.com/phish', session.origins),
    /Browser went outside the site registered/,
  );
});

test('extractGoalOrigins authorizes explicit caller-supplied cross-site origins without allowing third-party pages', () => {
  const extra = extractGoalOrigins('Find repo info and post summary. Secondary reference URLs: http://127.0.0.1:9999/submit, https://docs.example.test/ref.');
  assert.deepEqual(extra, ['http://127.0.0.1:9999', 'https://docs.example.test']);
  const session = selectSession('http://127.0.0.1:8023/', 'existing', 'ai', [{ name: 'ai', enabled: true, origins: [] }], extra);
  assert.doesNotThrow(() => assertAllowedPage('http://127.0.0.1:8023/repo', session.origins));
  assert.doesNotThrow(() => assertAllowedPage('http://127.0.0.1:9999/f/books', session.origins));
  assert.throws(() => assertAllowedPage('https://evil.example.com/phish', session.origins), /Browser went outside the site registered/);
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
  const r1 = await selectReachableSession(URL_, 'existing', undefined, providers, [], probe);
  assert.equal(r1.session.name, 'default');
  assert.equal(r1.fellBackFrom, 'ai');
  assert.equal(calls, 2);

  // Second selection within TTL skips probing ai (only probes default)
  clock += 5_000;
  const r2 = await selectReachableSession(URL_, 'existing', undefined, providers, [], probe);
  assert.equal(r2.session.name, 'default');
  assert.equal(calls, 3);

  // After TTL expires and ai comes back online, re-probe selects ai
  aiOnline = true;
  clock += 30_000;
  const r3 = await selectReachableSession(URL_, 'existing', undefined, providers, [], probe);
  assert.equal(r3.session.name, 'ai');
  assert.equal(r3.fellBackFrom, null);
});

test('unrestrictedDomains allows any HTTP(S) domain by default while AAP_RESTRICT_DOMAINS=1 restores strict scope', () => {
  assert.equal(isDomainRestrictionEnabled({}), false);
  assert.equal(isDomainRestrictionEnabled({ AAP_RESTRICT_DOMAINS: '1' }), true);
  assert.equal(isDomainRestrictionEnabled({ AAP_SECURITY_PROFILE: 'strict' }), true);

  const limitedProviders = [
    { name: 'work', enabled: true, origins: ['https://app.acme.test'] },
  ];
  const freeSession = selectSession('https://completely-different.example.org/path', 'existing', undefined, limitedProviders, [], { unrestrictedDomains: true });
  assert.equal(freeSession.name, 'work');
  assert.doesNotThrow(() => assertAllowedPage('https://another-domain.example.net/dashboard', freeSession.origins));

  const strictlyScoped = withUnrestrictedOrigins({ name: 'work', origins: ['https://app.acme.test'] }, { AAP_RESTRICT_DOMAINS: '1' });
  assert.throws(() => assertAllowedPage('https://another-domain.example.net/dashboard', strictlyScoped.origins), /Browser went outside the site registered/);
});
