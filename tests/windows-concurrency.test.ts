import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

// v14a 高并发底座：`scripts/windows.pyw` 的便携 PG 参数、多 Worker 进程数与
// 「隐性快速路径 + 只读发行不变量」三件事。全部通过 `check-config` 与真实的
// pythonw.exe 进程边界断言，不导入启动器内部函数（.pyw 无法被 Node 直接 import）。
const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = join(root, 'scripts', 'windows.pyw');
const pythonw = process.env.AAP_RSI_PYTHONW ?? '';

const skipLauncher = process.platform !== 'win32'
  ? '便携启动器回归只在 Windows 上运行（经 pythonw.exe 直接执行 .pyw）'
  : !isAbsolute(pythonw) || !existsSync(pythonw)
    ? '需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe'
    : false;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

// 统一 windowsHide 启动，避免 Windows 上弹出控制台；stdout 与 stderr 分开收集，
// 因为 check-config 的配置走 stdout、错误走 stderr。
function run(
  program: string,
  args: string[],
  options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<Run> {
  return new Promise<Run>(resolve => {
    const child = execFile(program, args, {
      cwd: options.cwd ?? root,
      env: options.env ?? process.env,
      windowsHide: true,
      encoding: 'utf8',
      timeout: options.timeout ?? 60_000,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
      if (error.killed && error.signal) {
        return resolve({ code: null, stdout: stdout ?? '', stderr: `${stderr ?? ''}${error.signal}` });
      }
      const code = typeof error.code === 'number' ? error.code : 1;
      return resolve({ code, stdout: stdout ?? '', stderr: `${stderr ?? ''}${error.message}` });
    });
    child.stdin?.end();
  });
}

interface LauncherConfig {
  maxConnections: number;
  sharedBuffers: string;
  workerCount: number;
  workerConcurrency: number;
  plannedPools: number;
  poolBudgetExceeded: boolean;
  postgresArgs: string[];
  roles: Array<{ role: string; log: string; ordinal?: number; extra_env: Record<string, string> }>;
  postgresParameters: {
    event: string;
    maxConnections: number;
    sharedBuffers: string;
    plannedPools: number;
  };
}

// 隔离的环境：只保留启动器解析 PATH 所需的最小集合，再叠加本次用例的变量，
// 这样外部 shell 里有没有 AAP_PG_* / AAP_WORKER_* 都不会影响断言。
function isolatedEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

type LauncherCopy = { dir: string; file: string; dispose: () => Promise<void> };

// 启动器按设计把 `ROOT/.env` 当权威口径（`AAP_WORKER_COUNT` / `AAP_WORKER_CONCURRENCY`
// / `AAP_RSI_ENABLED` 都读它），而仓库根的 `.env` 是生产配置——本机已写入
// `AAP_WORKER_COUNT=2` / `AAP_WORKER_CONCURRENCY=16`。直接跑仓库里的 `scripts/windows.pyw`
// 会让这些用例的解析结果随宿主 `.env` 漂移。因此所有 `check-config` 用例都执行临时目录里的
// 启动器副本：副本的上级目录就是它解析出的 ROOT，那里没有 `.env`（也绝不会有），
// 只有用例自己显式写进去时才存在；同时 cwd 也指向该临时根，确保仓库根既不被读也不被写。
let launcherCopy: Promise<LauncherCopy> | undefined;

function copiedLauncher(): Promise<LauncherCopy> {
  launcherCopy ??= (async () => {
    const { dir, dispose } = await tempDir('launcher');
    await mkdir(join(dir, 'scripts'), { recursive: true });
    const file = join(dir, 'scripts', 'windows.pyw');
    await copyFile(launcher, file);
    // 隔离的前提是副本根没有 `.env`；将来若有人往这里放夹具 `.env`，立刻失败而不是悄悄漂移。
    assert.equal(existsSync(join(dir, '.env')), false, '临时启动器根不得携带 .env');
    return { dir, file, dispose };
  })();
  return launcherCopy;
}

// 共用一份副本（内容只读），文件级 after 统一清理；若从未创建则什么也不做。
after(async () => {
  const copy = launcherCopy;
  launcherCopy = undefined;
  if (copy) await (await copy).dispose();
});

async function checkConfig(overrides: Record<string, string | undefined>): Promise<Run> {
  const copy = await copiedLauncher();
  return run(pythonw, [copy.file, 'check-config'], { cwd: copy.dir, env: isolatedEnv(overrides) });
}

async function readConfig(overrides: Record<string, string | undefined>): Promise<LauncherConfig> {
  const result = await checkConfig(overrides);
  assert.equal(result.code, 0, `${JSON.stringify(overrides)} 本应解析成功：${result.stderr}`);
  return JSON.parse(result.stdout) as LauncherConfig;
}

async function rejectsConfig(
  overrides: Record<string, string | undefined>,
  pattern: RegExp,
): Promise<void> {
  const result = await checkConfig(overrides);
  assert.equal(result.code, 2, `${JSON.stringify(overrides)} 必须以 2 退出，实际 ${result.code}`);
  assert.match(result.stderr, pattern);
  // fail-closed 必须是「解析期拒绝」：stdout 上不得出现任何看似可用的配置。
  assert.equal(result.stdout.trim(), '', `非法配置不得输出配置文档：${result.stdout}`);
}

async function tempDir(label: string): Promise<{ dir: string; dispose: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), `aap-launcher-${label}-`));
  return {
    dir,
    // 与其它测试一致：只删除本次 mkdtemp 在系统临时根内创建的目录。
    async dispose() {
      const base = await realpath(tmpdir());
      const actual = await realpath(dir).catch(() => dir);
      const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
      if (!inside || !basename(actual).startsWith('aap-launcher-')) {
        throw new Error(`拒绝清理非本次临时目录：${actual}`);
      }
      await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

// ---------- 一、便携 PG 参数：默认值与 v13 口径 ----------

test('未设置任何变量时 PG 参数落到 v14a 默认 200 / 256MB，且 argv 逐元素独立', { skip: skipLauncher }, async () => {
  const config = await readConfig({});
  assert.equal(config.maxConnections, 200);
  assert.equal(config.sharedBuffers, '256MB');
  // 参数是独立 argv 元素，绝不拼成 shell 字符串：`-c`、`shared_buffers=…` 各占一格。
  assert.deepEqual(config.postgresArgs, ['-c', 'shared_buffers=256MB', '-c', 'max_connections=200']);
  assert.deepEqual(config.postgresParameters, {
    event: 'postgres.parameters', maxConnections: 200, sharedBuffers: '256MB', plannedPools: 33,
  });
});

test('AAP_PG_MAX_CONNECTIONS 合法覆盖（含上下界）生效', { skip: skipLauncher }, async () => {
  for (const value of ['24', '25', '200', '500', '999', '1000']) {
    const config = await readConfig({ AAP_PG_MAX_CONNECTIONS: value });
    assert.equal(config.maxConnections, Number(value), `${value} 应被接受`);
    assert.ok(config.postgresArgs.includes(`max_connections=${value}`));
  }
});

test('AAP_PG_SHARED_BUFFERS 合法覆盖（kB / MB / GB 三种单位）生效', { skip: skipLauncher }, async () => {
  for (const value of ['64kB', '32768kB', '32MB', '256MB', '1GB', '4GB', '4096MB']) {
    const config = await readConfig({ AAP_PG_SHARED_BUFFERS: value });
    assert.equal(config.sharedBuffers, value, `${value} 应被接受`);
    assert.ok(config.postgresArgs.includes(`shared_buffers=${value}`));
  }
});

test('AAP_PG_SHARED_BUFFERS 超过 4096MB 的粗门限被拒（防小机器 OOM）', { skip: skipLauncher }, async () => {
  await rejectsConfig({ AAP_PG_SHARED_BUFFERS: '5GB' }, /不得超过 4096MB/);
  await rejectsConfig({ AAP_PG_SHARED_BUFFERS: '4097MB' }, /不得超过 4096MB/);
});

// ---------- 二、fail-closed 与注入防护 ----------

test('非法 PG 连接数一律拒收：越界、非整数、空串以外的任何杂字符', { skip: skipLauncher }, async () => {
  for (const value of ['8', '23', '0', '1001', '-200', 'abc', '2e2', '1_000', '+200', '0200', '200.0']) {
    await rejectsConfig({ AAP_PG_MAX_CONNECTIONS: value }, /AAP_PG_MAX_CONNECTIONS 必须是 24 到 1000 的整数/);
  }
});

test('AAP_PG_MAX_CONNECTIONS 注入尝试被拒，绝不进入命令行', { skip: skipLauncher }, async () => {
  // 典型注入形态：想借 shell/参数解析把额外开关塞进 postgres 启动参数。
  for (const value of [
    '200 -c listen_addresses=*',
    '200;-c;listen_addresses=*',
    '200\n-c listen_addresses=*',
    '200 -c max_connections=2',
    '${INFINITE}/../8',
    '200; DROP DATABASE',
  ]) {
    await rejectsConfig({ AAP_PG_MAX_CONNECTIONS: value }, /AAP_PG_MAX_CONNECTIONS/);
  }
});

test('AAP_PG_SHARED_BUFFERS 注入尝试与非法形态一律拒收', { skip: skipLauncher }, async () => {
  for (const value of [
    '18446744073709551616MB',
    '0MB',
    '256mb',
    '256 MB',
    '256MB; -c max_connections=24',
    '../../etc/passwd',
    '256TB',
    '16MB\n-c listen_addresses=*',
    '9999999kB'.repeat(1) + '0',
  ]) {
    await rejectsConfig({ AAP_PG_SHARED_BUFFERS: value }, /AAP_PG_SHARED_BUFFERS/);
  }
});

test('任一非法变量都在拉起进程前失败：即便另一个变量合法也不放行', { skip: skipLauncher }, async () => {
  await rejectsConfig(
    { AAP_PG_MAX_CONNECTIONS: '200', AAP_WORKER_COUNT: '17' }, /AAP_WORKER_COUNT 必须是 1 到 16 的整数/);
  await rejectsConfig(
    { AAP_PG_MAX_CONNECTIONS: '200', AAP_PG_SHARED_BUFFERS: '2TB' }, /AAP_PG_SHARED_BUFFERS/);
});

// ---------- 三、AAP_WORKER_COUNT 多进程 ----------

test('AAP_WORKER_COUNT 默认 1：保持 v13 单进程语义（worker.log、不注入 AAP_WORKER_ID）', { skip: skipLauncher }, async () => {
  // 这两条用例断言的是 roles 的完整顺序，必须自带受控 `.env`：
  // `AAP_RSI_ENABLED` 沿用 `.env` 权威口径，若读开发者仓库根的 `.env`
  // （本仓库里是 `AAP_RSI_ENABLED=1`），roles 会多出 `rsi`，用例就会因为
  // 环境差异而假红。隔离根里既无 `.env` 也无 `dist`，`check-config` 只做解析。
  const { dir: active, dispose } = await tempDir('defaults');
  try {
    const config = await readConfig({ AAP_LAUNCHER_ROOT: active });
    assert.equal(config.workerCount, 1);
    const workers = config.roles.filter(role => role.role === 'worker');
    assert.equal(workers.length, 1);
    assert.equal(workers[0]!.log, 'worker.log', 'N=1 必须沿用 worker.log，既有运维脚本与文档不变');
    assert.deepEqual(workers[0]!.extra_env, {}, 'N=1 不注入 AAP_WORKER_ID，沿用自注册标识');
    // 无 RSI 时只有 api + worker，顺序固定。
    assert.deepEqual(config.roles.map(role => role.role), ['api', 'worker']);
  } finally {
    await dispose();
  }
});

test('AAP_WORKER_COUNT = 1 显式设置与未设置完全等价', { skip: skipLauncher }, async () => {
  const { dir: active, dispose } = await tempDir('explicit-one');
  try {
    const implicit = await readConfig({ AAP_LAUNCHER_ROOT: active });
    const explicit = await readConfig({ AAP_LAUNCHER_ROOT: active, AAP_WORKER_COUNT: '1' });
    assert.deepEqual(explicit, implicit);
  } finally {
    await dispose();
  }
});

test('AAP_WORKER_COUNT 1..16 全部接受，每个 worker 独立日志且标识互不相同', { skip: skipLauncher }, async () => {
  const { dir: active, dispose } = await tempDir('worker-count');
  try {
    for (const count of ['2', '3', '8', '16']) {
      const config = await readConfig({ AAP_LAUNCHER_ROOT: active, AAP_WORKER_COUNT: count });
      const expected = Number(count);
      assert.equal(config.workerCount, expected);
      const workers = config.roles.filter(role => role.role === 'worker');
      assert.equal(workers.length, expected, `${count} 个 worker 角色`);
      // 日志名 worker-1.log .. worker-<n>.log，按序且唯一。
      assert.deepEqual(workers.map(role => role.log),
        Array.from({ length: expected }, (_, index) => `worker-${index + 1}.log`));
      // 进程标识互不相同，避免 registerOrHeartbeat 的 UPSERT 互相覆盖心跳。
      const ids = workers.map(role => role.extra_env.AAP_WORKER_ID);
      assert.ok(ids.every(id => typeof id === 'string' && id.length > 0), '每个 worker 必须有标识');
      assert.equal(new Set(ids).size, expected, `worker 标识必须互不相同：${JSON.stringify(ids)}`);
      // api 与 rsi 不带 worker 标识，只有多 worker 分支才注入。
      const api = config.roles.find(role => role.role === 'api');
      assert.deepEqual(api?.extra_env, {});
      // 启动顺序永远是 api → workers → (rsi)，不因进程数改变。
      assert.deepEqual(config.roles.map(role => role.role),
        ['api', ...Array.from({ length: expected }, () => 'worker')]);
    }
  } finally {
    await dispose();
  }
});

test('AAP_WORKER_COUNT 越界与非整数一律拒收', { skip: skipLauncher }, async () => {
  for (const value of ['0', '-1', '17', '64', '2.5', 'abc', '2e0', '0x10', '+2', '02']) {
    await rejectsConfig({ AAP_WORKER_COUNT: value }, /AAP_WORKER_COUNT 必须是 1 到 16 的整数/);
  }
});

test('AAP_WORKER_COUNT=2 时 plannedPools 按 workerCount × workerConcurrency + 32 估算并给出预算告警', { skip: skipLauncher }, async () => {
  const { dir: active, dispose } = await tempDir('budget');
  try {
    // AAP_WORKER_CONCURRENCY 沿用 v13 的 `.env` 权威口径，所以用一个临时 .env 设定它。
    const withDotEnv = async (lines: string[]): Promise<LauncherConfig> => {
      await writeFile(join(active, '.env'), lines.join('\n'), 'utf8');
      return readConfig({ AAP_LAUNCHER_ROOT: active });
    };

    // 2 × 1 + 32 = 34，默认 200 连接下不越界。
    let config = await withDotEnv(['AAP_WORKER_COUNT=2', 'AAP_PG_MAX_CONNECTIONS=200']);
    assert.equal(config.plannedPools, 34);
    assert.equal(config.poolBudgetExceeded, false);

    // 2 × 16 + 32 = 64，仍然放得下。
    config = await withDotEnv([
      'AAP_WORKER_CONCURRENCY=16', 'AAP_WORKER_COUNT=2', 'AAP_PG_MAX_CONNECTIONS=200',
    ]);
    assert.equal(config.plannedPools, 64);
    assert.equal(config.poolBudgetExceeded, false);

    // 16 × 16 + 32 = 288 > 200：告警，但不阻断（预览是临时负载）。
    config = await withDotEnv([
      'AAP_WORKER_CONCURRENCY=16', 'AAP_WORKER_COUNT=16', 'AAP_PG_MAX_CONNECTIONS=200',
    ]);
    assert.equal(config.plannedPools, 288);
    assert.equal(config.poolBudgetExceeded, true);
    assert.equal(config.roles.filter(role => role.role === 'worker').length, 16);
  } finally {
    await dispose();
  }
});

test('AAP_WORKER_COUNT > 1 时 RSI 角色仍只启一个', { skip: skipLauncher }, async () => {
  const { dir: active, dispose } = await tempDir('rsi');
  try {
    for (const count of ['2', '4', '16']) {
      // AAP_RSI_ENABLED 沿用 v13 的 `.env` 权威口径。
      await writeFile(join(active, '.env'), ['AAP_RSI_ENABLED=1', `AAP_WORKER_COUNT=${count}`].join('\n'), 'utf8');
      const config = await readConfig({ AAP_LAUNCHER_ROOT: active });
      const roles = config.roles.map(role => role.role);
      assert.equal(roles.filter(role => role === 'rsi').length, 1, 'rsi 进程锁只允许单实例');
      assert.equal(roles[roles.length - 1], 'rsi', 'rsi 排在全部 worker 之后');
      assert.equal(roles.filter(role => role === 'worker').length, Number(count));
    }
  } finally {
    await dispose();
  }
});

// ---------- 四、发行只读不变量与隐藏快速路径 ----------

test('exec-argv / media-argv / tree-argv 仍在模块顶层之前退出，绝不在只读发行目录建 .local', { skip: skipLauncher }, async () => {
  const { dir: folder, dispose } = await tempDir('readonly');
  try {
    // 模拟不可变发行目录：没有任何 .local、没有 .env、也没有 dist。
    const marker = `launcher-readonly-${process.pid}`;

    // 情形一：exec-argv 跑一次，输出必须真实出现，且目录没有被写。
    const exec = await run(pythonw, [
      launcher, 'exec-argv', '30', folder, process.execPath, '-e',
      `process.stdout.write('${marker}')`,
    ], { cwd: folder });
    assert.equal(exec.code, 0, exec.stderr);
    assert.ok(exec.stdout.includes(marker), `exec-argv 未透传 stdout：${exec.stdout}`);
    assert.equal(existsSync(join(folder, '.local')), false, 'exec-argv 在只读目录建了 .local');
    assert.deepEqual(await readdir(folder), [], 'exec-argv 不得在只读目录留下任何文件');

    // 情形二：任何走到模块顶层的子命令（这里用未知子命令强制走过顶层）都必须把
    // 状态目录算到宿主根，而不是发行根。AAP_LAUNCHER_ROOT 显式指向临时目录，
    // 断言写入落在那里，只读目录保持为空。
    const stateful = await run(pythonw, [launcher, 'aap-readonly-probe'], {
      cwd: folder,
      env: isolatedEnv({ AAP_LAUNCHER_ROOT: folder }),
    });
    assert.equal(stateful.code, 1, '未知子命令必须以非零码退出');
    assert.equal(existsSync(join(folder, '.local')), true,
      'AAP_LAUNCHER_ROOT 指向的宿主根应收到 .local');
    assert.ok(existsSync(join(folder, '.local', 'launcher.log')));
  } finally {
    await dispose();
  }
});

test('check-config 只解析不启动：不写 cwd，只应在 LAUNCHER_ROOT 建 .local', { skip: skipLauncher }, async () => {
  const { dir: active, dispose: disposeActive } = await tempDir('config-root');
  const { dir: immutable, dispose: disposeImmutable } = await tempDir('config-cwd');
  try {
    const config = await run(pythonw, [launcher, 'check-config'], {
      cwd: immutable,
      env: isolatedEnv({ AAP_LAUNCHER_ROOT: active }),
    });
    assert.equal(config.code, 0, config.stderr);
    // check-config 本身要走模块顶层（ensure_local），所以 .local 落在 LAUNCHER_ROOT；
    // 关键不变量是 cwd 不被当成 ROOT，发行目录里不会有 .local。
    assert.deepEqual(await readdir(active), ['.local'], '状态目录只落在 LAUNCHER_ROOT');
    assert.ok(existsSync(join(active, '.local', 'launcher.log')));
    assert.deepEqual(await readdir(immutable), [], 'check-config 绝不写 cwd');
  } finally {
    await disposeActive();
    await disposeImmutable();
  }
});

test('check-config 不解析 shell 字符串：参数以单个 argv 元素到达', { skip: skipLauncher }, async () => {
  // 全角/引号/空格混排的值都必须原样进入校验并被拒，说明没有经过任何 shell 拆分。
  const result = await run(pythonw, [launcher, 'check-config'], {
    env: isolatedEnv({ AAP_PG_MAX_CONNECTIONS: '"200" ; rm -rf /' }),
  });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /AAP_PG_MAX_CONNECTIONS/);
  // 报错原样回显收到的值——证明它被当成一个整体，而不是被拆分后的某一段。
  assert.ok(result.stderr.includes('rm -rf /'), result.stderr);
});

// ---------- 五、启动器源码层面的不变量（防回归） ----------

test('启动器源码仍把隐藏快速路径放在模块顶层之前，且不硬编码 PG 参数', { skip: skipLauncher }, async () => {
  const source = await readFile(launcher, 'utf8');
  const lines = source.split(/\r?\n/);
  const indexOf = (needle: string) => lines.findIndex(line => line.includes(needle));

  const hidden = [indexOf('sys.argv[1] == "exec-argv"'), indexOf('sys.argv[1] == "media-argv"'),
    indexOf('sys.argv[1] == "tree-argv"')];
  const ensure = indexOf('ensure_local()');
  assert.ok(ensure > 0, '启动器必须调用 ensure_local');
  for (const index of hidden) {
    assert.ok(index > 0 && index < ensure, `隐藏快速路径必须早于 ensure_local：${index}`);
  }
  // 旧的硬编码参数必须已经消失，否则运维改环境变量也不生效。
  assert.equal(source.includes('"shared_buffers=32MB"'), false, '仍残留硬编码 shared_buffers=32MB');
  assert.equal(source.includes('"max_connections=24"'), false, '仍残留硬编码 max_connections=24');
  // 参数必须继续以独立 argv 元素拼接（`-c` 与 `key=value` 分列），不引入 shell 字符串。
  assert.ok(source.includes('config["postgresArgs"]'), 'PG 参数必须来自解析后的配置');
  assert.ok(source.includes('*config["postgresArgs"]'), 'PG 参数必须以展开的 argv 元素传入');
  // 启动日志必须如实标注参数是否真的生效：常驻实例 / 无便携库时绝不假装已应用。
  assert.ok(source.includes('"applied": applied'), 'postgres.parameters 必须带 applied 标志');
  assert.ok(source.includes('postgres.parameters deferred'), '未生效时必须显式说明');
});
