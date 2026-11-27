import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HelperClient } from '../helper-client.mjs';
import { buildWindowsHelper } from '../setup-windows.mjs';

const skip = process.platform !== 'win32' ? 'Windows-only native desktop helper integration test' : false;

test('Windows 原生桌面 Helper：编译、NDJSON 协议、多屏探测与截屏/等待调用', { skip }, async () => {
  const built = await buildWindowsHelper();
  assert.ok(built.exePath.endsWith('aap-desktop-helper.exe'));

  const client = new HelperClient({ command: built.exePath, args: [] }, { requestTimeoutMs: 10_000 });
  try {
    const pong = await client.call('ping');
    assert.equal(pong.pong, true);

    const health = await client.call('health');
    assert.equal(health.platform, 'win32');
    assert.equal(health.accessibilityTrusted, true);
    assert.equal(typeof health.ready, 'boolean');
    assert.ok(Array.isArray(health.hints) && health.hints.length > 0);

    const list = await client.call('list_windows');
    assert.equal(list.platform, 'win32');
    assert.ok(Array.isArray(list.displays) && list.displays.length >= 1);
    assert.ok(list.displays[0].pixelWidth > 0 && list.displays[0].pixelHeight > 0);
    assert.ok(Array.isArray(list.windows));
    assert.equal(typeof list.cursor.x, 'number');
    assert.equal(typeof list.cursor.y, 'number');

    const cur = await client.call('cursor_position');
    assert.equal(typeof cur.x, 'number');
    assert.equal(typeof cur.y, 'number');

    const waited = await client.call('perform_action', { action: 'wait', durationMs: 50 });
    assert.equal(waited.action, 'wait');

    // 若当前桌面已解锁则校验真实 PNG/JPEG 截屏与网格绘制；若锁屏/无交互桌面则明确返回 DESKTOP_UNAVAILABLE。
    if (health.ready) {
      const cap = await client.call('capture', {
        mode: 'full',
        format: 'jpeg',
        maxDimension: 640,
        drawGrid: true,
        includeBase64: true,
      });
      assert.equal(cap.mimeType, 'image/jpeg');
      assert.ok(cap.imageWidth > 0 && cap.imageWidth <= 640);
      assert.ok(cap.base64 && cap.base64.length > 100);
    } else {
      await assert.rejects(
        () => client.call('capture', { mode: 'full', format: 'jpeg', maxDimension: 640, includeBase64: true }),
        err => err.code === 'DESKTOP_UNAVAILABLE',
      );
    }
  } finally {
    await client.close();
  }
});
