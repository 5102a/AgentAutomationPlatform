import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OPS_TOKEN_HEADER } from '@aap/sdk';
import { createOpsGuard, resolveOpsTokenFromEnv } from '../src/server/routes/auth.ts';
import { isTcbProtected } from '../src/execution/tcb-policy.ts';

/**
 * M7 Wave 2A：后端收敛与安全加固回归。
 */

// ---------------------------------------------------------------------------
// 1. 高危运维写接口的独立凭据通道
// ---------------------------------------------------------------------------

test('createOpsGuard：未配置凭据时保持既有语义，配置后 CLI/SDK 必须带匹配凭据', () => {
  const origin = 'http://127.0.0.1:8786';

  // 未配置：既有的「本机同源浏览器或 SDK 头」语义原样保留，既有回归零改动。
  const legacy = createOpsGuard({ origin, opsToken: undefined });
  assert.equal(legacy({ origin, sdkClient: undefined, opsToken: undefined }), null, '同源浏览器放行');
  assert.equal(legacy({ origin: undefined, sdkClient: 'sdk', opsToken: undefined }), null, 'SDK 路径放行');
  assert.deepEqual(
    legacy({ origin: undefined, sdkClient: undefined, opsToken: undefined }),
    { status: 403, message: '写入请求须来自本机工作台或 SDK。' },
    '既无来源又无 SDK 头必须拒绝（不伪造凭据）',
  );
  assert.equal(
    legacy({ origin: 'http://evil.example', sdkClient: 'sdk', opsToken: undefined })?.status,
    403,
    '跨源浏览器即使带 SDK 头也必须拒绝',
  );

  // 配置后：SDK 路径必须额外携带匹配凭据。
  const guarded = createOpsGuard({ origin, opsToken: 'secret-token' });
  assert.equal(guarded({ origin, sdkClient: undefined, opsToken: undefined }), null, '同源浏览器不受影响（UIG 面板）');
  assert.deepEqual(
    guarded({ origin: undefined, sdkClient: 'sdk', opsToken: undefined }),
    {
      status: 403,
      message: `高危运维操作需要 ${OPS_TOKEN_HEADER} 请求头（本机已配置 AAP_OPS_TOKEN）。`,
    },
    '仅带 x-aap-client: sdk 一律拒绝',
  );
  assert.deepEqual(
    guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'wrong' }),
    { status: 403, message: '高危运维操作的凭据不正确。' },
  );
  assert.equal(guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'secret-token' }), null);

  // 定长比对：长度差异不构成旁路（等长、不等长、超长输入都必须被拒且行为一致）。
  for (const wrong of ['secret-toke', 'secret-tokenn', 's'.repeat(4096), '']) {
    assert.equal(
      guarded({ origin: undefined, sdkClient: 'sdk', opsToken: wrong })?.status,
      403,
      `不匹配的凭据必须 403：${JSON.stringify(wrong.slice(0, 12))}`,
    );
  }
  // 前缀相同的凭据同样拒绝（不是 startsWith 判定）。
  assert.equal(guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'secret-token' + 'x' })?.status, 403);
  // 跨源浏览器在配置分支下同样拒绝。
  assert.deepEqual(
    guarded({ origin: 'http://evil.example', sdkClient: undefined, opsToken: 'secret-token' }),
    { status: 403, message: '高危运维操作不接受跨源浏览器请求。' },
  );
});

test('resolveOpsTokenFromEnv：空白串与未设置一律视为未配置', () => {
  assert.equal(resolveOpsTokenFromEnv({}), undefined);
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: '' }), undefined);
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: '   ' }), undefined, '空白不能当成一把可用的钥匙');
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: ' tok ' }), 'tok', '首尾空白被去掉');
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: 'tok' }), 'tok');
});

// ---------------------------------------------------------------------------
// 2. TCB：拆出去的路由目录同样受保护
// ---------------------------------------------------------------------------

test('TCB 红线覆盖 src/server/routes/ 整个目录前缀', () => {
  // 目录前缀本身与其中任何一个文件都必须命中——漏登记就等于给候选留了「把代码挪进
  // routes/ 就能绕过 TCB」的后门。
  assert.equal(isTcbProtected('src/server/routes/'), true);
  for (const file of [
    'src/server/routes/auth.ts',
    'src/server/routes/contracts.ts',
    'src/server/routes/optimizer.ts',
    'src/server/routes/runtime.ts',
    'src/server/routes/shared.ts',
    'src/server/routes/tasks.ts',
    'src/server/routes/workers.ts',
    'src/server/routes/some-future-domain.ts',
  ]) {
    assert.equal(isTcbProtected(file), true, `${file} 必须受 TCB 保护`);
    assert.equal(isTcbProtected(file.toUpperCase()), true, `${file} 的大小写变体同样命中`);
    assert.equal(isTcbProtected(`./${file}`), true, `${file} 的 ./ 前缀同样命中`);
  }
  // fail-closed 不等于「什么都拦」：相邻但不同的目录仍可正常受理。
  assert.equal(isTcbProtected('src/server/observability.ts'), false);
  assert.equal(isTcbProtected('src/server/routes-extra/x.ts'), false);
});

