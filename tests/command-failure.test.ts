import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeCommandFailure } from '../src/server/main.ts';

// 真实事故回归：claude 在退出码 0 时也会把 `[claude-code:unrecognized_model]` 写到
// stderr 当无害警告；一旦它同时是超时，旧实现会用 stderr 覆盖超时原因，把 30 分钟
// 超时伪装成模型配置错误。以下断言只读纯函数，不启动任何子进程。

test('describeCommandFailure：超时文案先于进程名与 stderr 噪声', () => {
  const message = describeCommandFailure('/usr/local/bin/claude', {
    message: '外部命令执行超时（1800000ms）',
    stderr: '[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash"}\n',
  });
  assert.equal(
    message,
    '外部命令执行超时（1800000ms）（claude）：[claude-code:unrecognized_model] {"model":"deepseek-v4.1-flash"}',
  );
});

test('describeCommandFailure：超时且无 detail 时省略冒号后缀，仍保留进程名', () => {
  const message = describeCommandFailure('C:\\tools\\claude.cmd', {
    message: '外部命令执行超时（30000ms）',
    stderr: '   ',
    stdout: '',
  });
  assert.equal(message, '外部命令执行超时（30000ms）（claude.cmd）');
});

test('describeCommandFailure：普通失败保留既有文案，detail 取 stderr', () => {
  const message = describeCommandFailure('/opt/bin/claude', {
    message: '外部命令退出异常（code=1, signal=null）',
    stderr: 'Error: boom\n',
  });
  assert.equal(message, '外部命令执行失败（claude）：Error: boom');
  // stdout 是兜底：stderr 为空时用它，避免丢掉唯一线索。
  assert.equal(
    describeCommandFailure('claude', { message: '外部命令退出异常（code=1, signal=null）', stdout: 'only-stdout' }),
    '外部命令执行失败（claude）：only-stdout',
  );
});

test('describeCommandFailure：无 detail 时回退原始 message，再回退纯失败文案', () => {
  const message = '外部命令退出异常（code=null, signal=SIGKILL）';
  assert.equal(describeCommandFailure('claude', { message }), message);
  assert.equal(describeCommandFailure('/usr/bin/claude', {}), '外部命令执行失败（claude）');
});
