import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  canonicalJson,
  isSensitiveEnvKey,
  planSteps,
  SECRET_ENV_NAME_PATTERN,
  stripSensitiveEnv,
  work,
  type WorkQueue,
} from '@aap/core';
import { chooseRange } from '../src/mv/source.ts';
import { mediaArgv } from '../src/mv/workflow.ts';

test('plans have separately addressable steps and reject forward or cyclic dependencies', () => {
  const steps = planSteps([
    { key: 'data', capability: 'select', needs: [] },
    { key: 'clip', capability: 'render', needs: ['data'] },
    { key: 'qc', capability: 'verify', needs: ['data', 'clip'] },
  ]);
  assert.deepEqual(steps[2].upstreams, [steps[0].id, steps[1].id]);
  assert.throws(() => planSteps([
    { key: 'a', capability: 'select', needs: ['b'] },
    { key: 'b', capability: 'render', needs: ['a'] },
  ]), /尚未定义/);
});

test('a new target can change the selected whole-verse range', () => {
  const ranges = [
    { id: 'invalid', start: 0, end: 8, lineCount: 1 },
    { id: 'first', start: 40.083, end: 67.85, lineCount: 4 },
    { id: 'second', start: 133.5, end: 154.267, lineCount: 3 },
  ];
  assert.equal(chooseRange(ranges, 30).id, 'first');
  assert.equal(chooseRange(ranges, 21).id, 'second');
  assert.throws(() => chooseRange(ranges.slice(0, 1), 30), /没有/);
});

test('媒体工具走可取消的独立 argv，不用 shell 字符串', () => {
  const script = resolve('scripts/windows.pyw');
  const exe = resolve('tools/ffmpeg.exe');
  const marker = resolve('.local/media-cancel');
  const argv = mediaArgv(script, exe, ['-i', resolve('media/source.mp4')], resolve('.'), marker);
  // The fixed launcher prefix and every media argument stay separate elements.
  assert.deepEqual(argv.slice(0, 6), [script, 'media-argv', '150', resolve('.'), marker, exe]);
  assert.deepEqual(argv.slice(6), ['-i', resolve('media/source.mp4')]);
  assert.throws(() => mediaArgv(script, 'ffmpeg.exe', [], resolve('.'), marker), /绝对/);
  assert.throws(() => mediaArgv(script, exe, [], resolve('.'), 'cancel'), /绝对/);
});

test('a Worker uses the injected execution backend and records its identity', async () => {
  const stop = new AbortController();
  const claim = { taskId: 'task', stepId: 'step', key: 'run', capability: 'fixture.echo',
    version: 2, attempt: 1, input: { message: 'hello' }, upstreams: {} };
  const queue: WorkQueue = {
    async claim(lease, backendId) {
      assert.ok(lease > 0);
      assert.equal(backendId, 'test-backend');
      return claim;
    },
    async renew() { return true; },
    async finish(job, result) {
      assert.equal(job, claim);
      assert.deepEqual(result, { output: { message: 'hello' } });
      stop.abort();
      return true;
    },
  };
  await work(queue, {
    id: 'test-backend',
    async execute(job, signal) {
      assert.equal(job, claim);
      signal.throwIfAborted();
      return job.input;
    },
  }, stop.signal);
});

// ---------------------------------------------------------------------------
// M7 Wave 1A：`canonicalJson` 是全部层共用的确定性序列化底座。这些用例锁死它的
// 语义——键序、undefined 跳过、递归、以及「同一份逻辑输入算出同一串字节」——
// 因为历史摘要与幂等判断都建立在这个不变量上。
// ---------------------------------------------------------------------------

test('canonicalJson 稳定排序键、跳过 undefined、递归规范化数组与嵌套对象', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  // 键序与插入顺序无关。
  assert.equal(
    canonicalJson({ z: { y: 1, x: 2 }, a: [3, { d: 4, c: 5 }] }),
    '{"a":[3,{"c":5,"d":4}],"z":{"x":2,"y":1}}',
  );
  // 数组顺序保留，对象键排序。
  assert.equal(canonicalJson([{ b: 1, a: 2 }, { d: 3, c: 4 }]), '[{"a":2,"b":1},{"c":4,"d":3}]');
  // 值为 undefined 的键整体跳过，且不会退化成 "undefined"。
  assert.equal(canonicalJson({ a: 1, b: undefined, c: 3 }), '{"a":1,"c":3}');
  assert.equal(canonicalJson({ nested: { keep: 1, drop: undefined } }), '{"nested":{"keep":1}}');
  // 基础类型交给 JSON.stringify。
  assert.equal(canonicalJson('text'), '"text"');
  assert.equal(canonicalJson(12), '12');
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson(true), 'true');
  // 不可序列化值落成 'null'，绝不产出非法 JSON。
  assert.equal(canonicalJson(undefined), 'null');
  assert.equal(canonicalJson({ f: () => 1 }), '{"f":null}');
  // 顶层空容器。
  assert.equal(canonicalJson({}), '{}');
  assert.equal(canonicalJson([]), '[]');
});

test('canonicalJson 与 JSON.stringify 的键序差异被抹平，摘要因此可复现', () => {
  const left = { b: [1, { d: 2, c: 3 }], a: 'x' };
  const right = { a: 'x', b: [1, { c: 3, d: 2 }] };
  // 原始 JSON.stringify 会因键序不同产出不同字符串……
  assert.notEqual(JSON.stringify(left), JSON.stringify(right));
  // ……而规范序列化下两者完全相同。
  assert.equal(canonicalJson(left), canonicalJson(right));
  // 键按 UTF-16 码点序（与 `a < b ? -1 : a > b ? 1 : 0` 一致）。
  assert.equal(canonicalJson({ '10': 1, '2': 2, 'A': 3, 'a': 4 }), '{"10":1,"2":2,"A":3,"a":4}');
});

test('顶层 undefined 与「跳过 undefined 键」的边界不混淆', () => {
  // 对象内的 undefined 键被跳过，数组内的 undefined 落成 null（与 JSON 语义一致）。
  assert.equal(canonicalJson({ a: [undefined, 1] }), '{"a":[null,1]}');
  assert.equal(canonicalJson([undefined]), '[null]');
});

// ---------------------------------------------------------------------------
// M7 Wave 1A：敏感环境判定与剥离。各调用方（编码子进程、RSI 代理、插件沙箱、
// 工具命令）此前各写一份黑名单；上收后这份规则是唯一口径，因此逐类锁死。
// ---------------------------------------------------------------------------

test('isSensitiveEnvKey 覆盖平台/服务商前缀与通用密钥后缀', () => {
  const sensitive = [
    'AAP_DATABASE_URL', 'AAP_TEST_DATABASE_URL', 'AAP_RELEASE_SHA', 'AAP_CHROME',
    'PGPASSWORD', 'PGHOST', 'DATABASE_URL',
    'T3CODE_TOKEN', 'GIT_DIR', 'GIT_ASKPASS', 'NODE_OPTIONS',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'MISTRAL_API_KEY',
    'API_KEY', 'MY_KEY', 'SERVICE_TOKEN', 'APP_SECRET', 'DB_PASSWORD',
    'AWS_PASSWORD', 'LOGIN_CREDENTIAL', 'LOGIN_CREDENTIALS', 'SESSION_COOKIE',
    // 大小写不敏感。
    'anthropic_api_key', 'db_password',
  ];
  for (const name of sensitive) assert.equal(isSensitiveEnvKey(name), true, `${name} 应被判为敏感`);

  const benign = ['', 'PATH', 'HOME', 'TEMP', 'COMSPEC', 'PATHEXT', 'WINDIR', 'LANG', 'MONKEY', 'KEYBOARD'];
  for (const name of benign) assert.equal(isSensitiveEnvKey(name), false, `${name} 不应被判为敏感`);

  // 空串与非法输入绝不抛错，也绝不误判为「敏感」（判定只用于剔除）。
  assert.equal(isSensitiveEnvKey(undefined as unknown as string), false);
  assert.ok(SECRET_ENV_NAME_PATTERN instanceof RegExp);
});

test('stripSensitiveEnv 丢弃敏感与 undefined，保留其余并支持白名单例外', () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/aap',
    'AAP_DATABASE_URL': 'postgresql://secret',
    'ANTHROPIC_API_KEY': 'sk-secret',
    'DB_PASSWORD': 'hunter2',
    EMPTY_UNDEFINED: undefined,
    'AAP_RSI_PYTHONW': 'C:/Python/pythonw.exe',
  };
  const stripped = stripSensitiveEnv(env);
  // `AAP_RSI_PYTHONW` 命中 `AAP_` 前缀，默认一样剔除；只有显式白名单才放行。
  assert.deepEqual(stripped, { PATH: '/usr/bin', HOME: '/home/aap' });
  // 入参不被修改（可能是 process.env）。
  assert.equal(env['AAP_DATABASE_URL'], 'postgresql://secret');

  // 白名单例外：即便命中敏感规则也保留（用于已核实的纯本机可执行文件路径）。
  const allowed = stripSensitiveEnv(env, new Set(['AAP_RSI_PYTHONW', 'ANTHROPIC_API_KEY']));
  assert.equal(allowed['AAP_RSI_PYTHONW'], 'C:/Python/pythonw.exe');
  assert.equal(allowed['ANTHROPIC_API_KEY'], 'sk-secret');
  assert.equal(allowed['DB_PASSWORD'], undefined, '白名单外的敏感项仍然剔除');
  assert.equal(allowed['AAP_DATABASE_URL'], undefined);

  // 空对象与缺省输入都返回空对象，不抛错。
  assert.deepEqual(stripSensitiveEnv({}), {});
});
