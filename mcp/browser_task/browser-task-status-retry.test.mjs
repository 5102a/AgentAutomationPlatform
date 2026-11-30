import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { isTransientStatusReason, readOperationStatus } from './browser-task-recovery.mjs';

/**
 * 对账端点"暂时连不上"必须重试，不能直接升级人工。
 *
 * 此前 STATUS_UNREACHABLE 和 STATUS_NOT_FINAL 都归到 unknown，上游一律按 human 升级，
 * 于是一次网络抖动就把可自愈的任务推给人。这组用例锁住可重试 / 不可重试的边界。
 */

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const operationOf = (statusUrl) => ({ id: 'op-1', statusUrl });
const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('端点连续 502 两次后恢复：重试内部消化，调用方看到最终结果', async () => {
  let hits = 0;
  await withServer((req, res) => {
    hits += 1;
    if (hits <= 2) return json(res, 502, { error: 'bad gateway' });
    json(res, 200, { operationId: 'op-1', state: 'applied' });
  }, async url => {
    const result = await readOperationStatus(operationOf(url), undefined, {});
    assert.equal(result.state, 'applied', '重试后必须拿到真实状态');
    assert.equal(hits, 3, '两次瞬时失败 + 一次成功');
  });
});

test('端点始终不可用：重试到上限后如实报告，不假装成功', async () => {
  let hits = 0;
  await withServer((req, res) => {
    hits += 1;
    json(res, 503, { error: 'unavailable' });
  }, async url => {
    const result = await readOperationStatus(operationOf(url), undefined, {});
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'STATUS_HTTP_503');
    assert.equal(hits, 3, '默认重试 2 次，共 3 次尝试');
  });
});

test('明确的业务性错误不重试，立即返回', async () => {
  let hits = 0;
  await withServer((req, res) => {
    hits += 1;
    json(res, 404, { error: 'not found' });
  }, async url => {
    const result = await readOperationStatus(operationOf(url), undefined, {});
    assert.equal(result.reason, 'STATUS_HTTP_404');
    assert.equal(hits, 1, '404 是确定的业务结果，重试没有意义');
  });
});

test('状态 ID 不匹配不重试：重试也只会得到同样的不匹配', async () => {
  let hits = 0;
  await withServer((req, res) => {
    hits += 1;
    json(res, 200, { operationId: 'someone-else', state: 'applied' });
  }, async url => {
    const result = await readOperationStatus(operationOf(url), undefined, {});
    assert.equal(result.reason, 'STATUS_ID_OR_STATE_MISMATCH');
    assert.equal(hits, 1);
  });
});

test('连接被直接切断时如实报告不可达，且不无限挂起', async () => {
  await withServer((req, res) => {
    req.socket.destroy();
  }, async url => {
    const started = Date.now();
    const result = await readOperationStatus(operationOf(url), undefined, {});
    assert.equal(result.reason, 'STATUS_UNREACHABLE');
    // 默认重试 2 次、退避 400+800ms；给足余量但必须远小于任何挂死阈值
    assert.ok(Date.now() - started < 15_000, '不可达必须在有限时间内返回，不能挂死');
  });
});

test('瞬时可重试的原因判定与实现保持一致', () => {
  assert.equal(isTransientStatusReason('STATUS_UNREACHABLE'), true);
  assert.equal(isTransientStatusReason('STATUS_HTTP_500'), true);
  assert.equal(isTransientStatusReason('STATUS_HTTP_503'), true);
  assert.equal(isTransientStatusReason('STATUS_HTTP_404'), false);
  assert.equal(isTransientStatusReason('STATUS_NOT_FINAL'), false);
  assert.equal(isTransientStatusReason('STATUS_ID_OR_STATE_MISMATCH'), false);
  assert.equal(isTransientStatusReason(undefined), false);
});
