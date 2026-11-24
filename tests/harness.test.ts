import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts', 'check-harness.mjs');

// 构建产物、运行时目录、Git 元数据和环境文件都不属于静态契约；测试副本也不需要它们。
const SKIP_NAMES = new Set(['.git', '.local', 'node_modules', 'dist', 'test-results', '__pycache__']);
const skipEntry = (name: string) => SKIP_NAMES.has(name) || name === '.env' || name.startsWith('.env.');

interface Run {
  code: number;
  output: string;
}

// 统一通过 execFile 启动并固定 windowsHide，避免在 Windows 上弹出控制台。
function runHarness(target: string): Promise<Run> {
  return new Promise<Run>(resolve => {
    execFile(process.execPath, [script, '--root', target], { windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (!error) return resolve({ code: 0, output });
        // 退出码非零时 Node 给出数字 code；启动失败等其它错误一律按失败处理。
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ code, output: `${output}${error.message}` });
      });
  });
}

// 复制仓库的可校验区域。目标目录由 cp 新建，避免“目标已存在时合并还是嵌套”的平台差异。
async function copyRepository(): Promise<{ base: string; root: string }> {
  const base = await mkdtemp(join(tmpdir(), 'aap-harness-'));
  const target = join(base, 'repo');
  await cp(root, target, {
    recursive: true,
    force: true,
    filter: source => !skipEntry(basename(source)),
  });
  return { base, root: target };
}

// 与 release 测试一致：只删除本次 mkdtemp 在临时根内创建的目录。
async function dispose(folder: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder);
  const inside = actual !== base &&
    actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith('aap-harness-')) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true });
}

test('guardrail passes on the current repository', async () => {
  const result = await runHarness(root);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /工程 Harness 检查通过/);
});

test('guardrail rejects a third-party import injected into core', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    await writeFile(join(folder, 'packages', 'core', 'src', 'violation.ts'),
      "import pg from 'pg';\nexport const client = pg;\n", 'utf8');
    const result = await runHarness(folder);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /packages\/core\/src\/violation\.ts/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects a Skill whose frontmatter no longer names its directory', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const skill = join(folder, '.agents', 'skills', 'add-workflow', 'SKILL.md');
    const source = await readFile(skill, 'utf8');
    // 只改 name，保留其余正文，确认失败来自 frontmatter 校验而非链接或正文。
    const broken = source.replace(/^name: .*$/m, 'name: wrong-skill');
    assert.notEqual(broken, source);
    await writeFile(skill, broken, 'utf8');
    const result = await runHarness(folder);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /name 必须等于目录名/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects dynamic import() and require() of forbidden modules in core', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // 只扫静态 `from '...'` 会留下空洞：动态 import 与 require 在运行期同样拿到被禁依赖。
    for (const [file, body] of [
      ['dynamic-import.ts', "export const load = () => import('pg');\n"],
      ['double-quoted.ts', 'export const load = () => import("fastify");\n'],
      ['awaited.ts', "export async function load() {\n  return await import('pg');\n}\n"],
      ['required.ts', 'export const client = require("pg");\n'],
    ] as const) {
      const path = join(folder, 'packages', 'core', 'src', file);
      await writeFile(path, body, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${file}: ${blocked.output}`);
      assert.match(blocked.output, new RegExp(`packages/core/src/${file.replace('.', '\\.')}`), file);
      assert.match(blocked.output, /只允许 node: 标准库或包内相对路径/, file);
      await rm(path, { force: true });
    }
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects dynamic import() of pg or server src inside UIG', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    await mkdir(join(folder, 'apps', 'uig', 'src'), { recursive: true });
    for (const [file, body, message] of [
      ['dynamic-pg.ts', "export const load = async () => await import('pg');\n",
        /UIG 不得直接使用数据库或 HTTP 服务端依赖/],
      ['dynamic-fastify.ts', 'export const load = async () => await import("fastify");\n',
        /UIG 不得直接使用数据库或 HTTP 服务端依赖/],
      // 相对路径的动态导入必须按真实解析位置判断，否则 `await import('../../../src/...')`
      // 就成了绕开「UIG 不得依赖服务端 src/ 源码」的后门。
      ['dynamic-src.ts',
        "export const load = async () => await import('../../../src/server/http.ts');\n",
        /UIG 不得依赖服务端 src\/ 源码/],
      ['required-src.ts', "export const load = () => require('../../../src/mv/source.ts');\n",
        /UIG 不得依赖服务端 src\/ 源码/],
    ] as const) {
      const path = join(folder, 'apps', 'uig', 'src', file);
      await writeFile(path, body, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${file}: ${blocked.output}`);
      assert.match(blocked.output, new RegExp(`apps/uig/src/${file.replaceAll('.', '\\.')}`), file);
      assert.match(blocked.output, message, file);
      await rm(path, { force: true });
    }
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail ignores import-looking examples written inside comments', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    await mkdir(join(folder, 'apps', 'uig', 'src'), { recursive: true });
    // 注释里讲「不要这样写」是合法的文档写法，不能被当成真实导入判违规；
    // 同时同一文件里的真实导入仍要被拦下，证明剔除只作用在注释上。
    await writeFile(join(folder, 'apps', 'uig', 'src', 'documented.ts'),
      [
        '// 反例（仅文档）：await import(\'pg\')',
        '/**',
        ' * 反例（仅文档 JSDoc 续行）：require(\'fastify\')',
        ' * 反例（仅文档 JSDoc 续行）：import(\'../../../src/server/http.ts\')',
        ' */',
        'export const safe = 1;',
        '',
      ].join('\n'), 'utf8');
    const documented = await runHarness(folder);
    assert.equal(documented.code, 0, documented.output);

    // 字符串里写着 import 也不是导入：裁定必须依赖状态机，不能只看出现关键词。
    await writeFile(join(folder, 'apps', 'uig', 'src', 'documented.ts'),
      [
        "export const help = '禁止：await import(\\'pg\\')';",
        'export const doc = "也不要 require(\\"fastify\\")";',
        '',
      ].join('\n'), 'utf8');
    const strings = await runHarness(folder);
    assert.equal(strings.code, 0, strings.output);

    // 以 `*` 开头的续行在 JS 里是合法的乘法续行，不是注释：
    // 那里藏一句动态导入必须照样命中，否则「行首是 *」就成了新的后门。
    await writeFile(join(folder, 'apps', 'uig', 'src', 'documented.ts'),
      [
        'export const scale = 2',
        "  * 0 + Number(import('pg').name.length);",
        '',
      ].join('\n'), 'utf8');
    const continuation = await runHarness(folder);
    assert.notEqual(continuation.code, 0, continuation.output);
    assert.match(continuation.output, /apps\/uig\/src\/documented\.ts/);
    assert.match(continuation.output, /UIG 不得直接使用数据库或 HTTP 服务端依赖/);

    await writeFile(join(folder, 'apps', 'uig', 'src', 'documented.ts'),
      [
        '// 反例（仅文档）：await import(\'pg\')',
        "export const load = async () => await import('pg');",
        '',
      ].join('\n'), 'utf8');
    const blocked = await runHarness(folder);
    assert.notEqual(blocked.code, 0, blocked.output);
    assert.match(blocked.output, /apps\/uig\/src\/documented\.ts/);
    assert.match(blocked.output, /UIG 不得直接使用数据库或 HTTP 服务端依赖/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects product-specific paths leaking into the general harness layer', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    assert.match(baseline.output, /通用层文件 \d+ 个、业务层文件 \d+ 个、通用 Memory 条目 0 条/);
    // 通用层不得出现 AAP 专属前缀，否则无法原样挂载到外部独立微仓。
    await writeFile(join(folder, 'harness', 'general', 'bad-tool.txt'),
      '参见 src/rsi/plan.ts 的实现。\n', 'utf8');
    const result = await runHarness(folder);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /harness\/general\/bad-tool\.txt/);
    assert.match(result.output, /通用层不得实体化/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects product-specific paths leaking into the business harness layer', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    assert.match(baseline.output, /业务层文件 \d+ 个/);
    // 业务层与平台实现物理隔离：出现平台源码前缀即视为越界。
    await writeFile(join(folder, 'harness', 'business', 'bad-brief.txt'),
      '摘要模板见 src/rsi/plan.ts 的实现。\n', 'utf8');
    const result = await runHarness(folder);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, /harness\/business\/bad-brief\.txt/);
    assert.match(result.output, /业务层不得引用平台源码/);

    // 包目录、工作台源码与仓内技能目录同样拦截，四类前缀等价。
    for (const [file, token] of [
      ['bad-packages.txt', 'packages/core/src/index.ts'],
      ['bad-uig.txt', 'apps/uig/src/main.tsx'],
      ['bad-skills.txt', '.agents/skills/add-workflow/SKILL.md'],
    ] as const) {
      const path = join(folder, 'harness', 'business', file);
      await writeFile(path, `参考 ${token}\n`, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, file);
      assert.match(blocked.output, new RegExp(`harness/business/${file.replace('.', '\\.')}`));
      await rm(path, { force: true });
    }

    // 移除违规文件后重新通过，证明失败来自新增内容本身。
    await rm(join(folder, 'harness', 'business', 'bad-brief.txt'), { force: true });
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects Windows-style backslash paths in both harness layers', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // 反斜杠写法是同一批禁用前缀的等价形式：只拦正斜杠等于给 Windows 写法留后门。
    for (const [layer, file, token, message] of [
      ['general', 'bad-backslash.txt', 'src\\rsi\\policy.ts', /通用层不得实体化/],
      ['general', 'bad-backslash-app.txt', 'apps\\uig\\src', /通用层不得实体化/],
      ['business', 'bad-backslash.txt', 'src\\rsi\\policy.ts', /业务层不得引用平台源码/],
      ['business', 'bad-backslash-pkg.txt', 'packages\\core\\src', /业务层不得引用平台源码/],
      ['business', 'bad-backslash-skill.txt', '.agents\\skills\\add-workflow', /业务层不得引用平台源码/],
    ] as const) {
      const path = join(folder, 'harness', layer, file);
      await writeFile(path, `参考 ${token}\n`, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${layer}/${file}`);
      assert.match(blocked.output, new RegExp(`harness/${layer}/${file.replace('.', '\\.')}`), `${layer}/${file}`);
      assert.match(blocked.output, message, `${layer}/${file}`);
      await rm(path, { force: true });
    }
    // 删除违规文件后重新通过，证明失败来自新增内容本身。
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);

    // 归一不得靠「多删字符」来实现：文件里出现重复分隔符时，禁用前缀仍要命中；
    // 而全角写法经 NFKC 折回后同样命中。两条都证明匹配发生在归一后的文本上。
    for (const [layer, file, content] of [
      ['general', 'bad-doubled.txt', 'src//rsi//policy.ts\n'],
      ['business', 'bad-doubled.txt', 'src//rsi//policy.ts\n'],
      ['business', 'bad-fullwidth.txt', 'ｓｒｃ／ｒｓｉ／ｐｏｌｉｃｙ．ｔｓ\n'],
    ] as const) {
      const path = join(folder, 'harness', layer, file);
      await writeFile(path, content, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${layer}/${file}`);
      assert.match(blocked.output, new RegExp(`harness/${layer}/${file.replace('.', '\\.')}`), `${layer}/${file}`);
      await rm(path, { force: true });
    }
    const clean = await runHarness(folder);
    assert.equal(clean.code, 0, clean.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects binary payloads that hide forbidden prefixes from text matching', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // NUL 字节把禁用前缀藏进「不是文本」的区间：跳过二进制等于让护栏失效。
    for (const [layer, file] of [
      ['general', 'bad-binary.bin'],
      ['business', 'bad-binary.bin'],
    ] as const) {
      const path = join(folder, 'harness', layer, file);
      await writeFile(path, Buffer.concat([
        Buffer.from('src/r'), Buffer.from([0]), Buffer.from('si/policy.ts\n'),
      ]));
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${layer}/${file}`);
      assert.match(blocked.output, new RegExp(`harness/${layer}/${file.replace('.', '\\.')}`), `${layer}/${file}`);
      assert.match(blocked.output, /二进制载荷/, `${layer}/${file}`);
      await rm(path, { force: true });
    }
    // 非法 UTF-8 字节序列同样不是可判定的文本，必须显式报违规而不是静默跳过。
    const invalid = join(folder, 'harness', 'business', 'bad-utf8.txt');
    await writeFile(invalid, Buffer.from([0xff, 0xfe, 0x73, 0x72, 0x63, 0x2f]));
    const invalidResult = await runHarness(folder);
    assert.notEqual(invalidResult.code, 0, invalidResult.output);
    assert.match(invalidResult.output, /二进制载荷/);
    await rm(invalid, { force: true });
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail accepts legitimate text that merely contains replacement characters', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // U+FFFD 写在文件里是合法 UTF-8。按「解码结果含替换字符 ⇒ 字节非法」反推会把
    // 描述替换字符的文档和编码夹具挡在 CI 外——判据必须是字节本身。
    for (const [layer, file] of [
      ['general', 'legit-replacement.txt'],
      ['business', 'legit-replacement.txt'],
    ] as const) {
      const path = join(folder, 'harness', layer, file);
      await writeFile(path, '替换字符渲染示例：�\n', 'utf8');
      const result = await runHarness(folder);
      assert.equal(result.code, 0, `${layer}/${file}: ${result.output}`);
      await rm(path, { force: true });
    }
    // 中文正文、emoji 等正常多字节文本同样不应被当成二进制。
    const prose = join(folder, 'harness', 'business', 'legit-utf8.md');
    await writeFile(prose, '# 业务说明\n\n目标与验收标准：全部通过 ✅\n', 'utf8');
    const proseResult = await runHarness(folder);
    assert.equal(proseResult.code, 0, proseResult.output);
    await rm(prose, { force: true });
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects zero-width characters used to split forbidden prefixes', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // 零宽字符插在前缀中间，原文 includes 匹配不到，但语义上是同一个路径。
    for (const [layer, file, content, message] of [
      ['general', 'zw.txt', 'apps/​uig/src\n', /通用层不得实体化/],
      ['business', 'zw.txt', 'src​/rsi/policy.ts\n', /业务层不得引用平台源码/],
      ['business', 'zw-bom.txt', '﻿packages/core/src\n', /业务层不得引用平台源码/],
      ['general', 'zw-soft-hyphen.txt', 'ap­ps/uig/src\n', /通用层不得实体化/],
    ] as const) {
      const path = join(folder, 'harness', layer, file);
      await writeFile(path, content, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${layer}/${file}`);
      assert.match(blocked.output, new RegExp(`harness/${layer}/${file.replace('.', '\\.')}`), `${layer}/${file}`);
      assert.match(blocked.output, message, `${layer}/${file}`);
      await rm(path, { force: true });
    }
    const clean = await runHarness(folder);
    assert.equal(clean.code, 0, clean.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects a non-zero-downtime migration added to the tree', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const baseline = await runHarness(folder);
    assert.equal(baseline.code, 0, baseline.output);
    // 零停机静态门禁已并入 harness-check：新增一份删表迁移必须让整条护栏失败，
    // 而不是只能靠单独运行 `node scripts/check-migration-safety.mjs` 才被发现。
    // 序号与锚点都从 migrations/ 目录现算而不是写死：迁移只追加，后续落地 017/018
    // 不会与真迁移撞号，断言里的「N 份」也不会过期。
    const existing = (await readdir(join(folder, 'migrations')))
      .filter(name => name.endsWith('.sql'))
      .sort();
    assert.ok(existing.length > 0, 'migrations 目录为空');
    const lastMigration = existing.at(-1)!;
    const lastVersion = Number(/^(\d+)_/.exec(lastMigration)?.[1]);
    assert.ok(Number.isInteger(lastVersion), `最后一份迁移缺少序号：${lastMigration}`);
    const nextVersion = lastVersion + 1;
    const migrationName = `${String(nextVersion).padStart(3, '0')}_drop_worker_heartbeats.sql`;
    const migration = join(folder, 'migrations', migrationName);
    await writeFile(migration, 'DROP TABLE worker_heartbeats;\n', 'utf8');
    const result = await runHarness(folder);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, new RegExp(`migrations/${migrationName}`.replaceAll('.', '\\.')));
    assert.match(result.output, /\[drop-table\]/);

    // 换成只做加列的安全迁移后重新通过，证明失败来自 DDL 本身而非新增文件名。
    // 同时补登记到 migrate.ts：迁移登记一致性是另一道独立判据，必须一起满足。
    const migrateFile = join(folder, 'src', 'postgres', 'migrate.ts');
    const migrateSource = await readFile(migrateFile, 'utf8');
    const registerAnchor = `'${lastMigration}'`;
    assert.ok(migrateSource.includes(registerAnchor), migrateSource);
    await writeFile(migrateFile,
      migrateSource.replace(registerAnchor,
        `${registerAnchor}, '${migrationName}'`), 'utf8');
    await writeFile(migration, 'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS probe int;\n', 'utf8');
    const safe = await runHarness(folder);
    assert.equal(safe.code, 0, safe.output);
    assert.match(safe.output, /零停机静态门禁通过/);
    assert.match(safe.output, new RegExp(`迁移 ${existing.length + 1} 份`));
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects over-capacity or entity-bearing general memory entries', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const memory = join(folder, 'harness', 'general', 'memory', 'entries.json');
    // 具体源码路径属于实体化内容，必须去实体化后再登记。
    await writeFile(memory, JSON.stringify({
      version: 1,
      maxEntries: 20,
      maxChars: 6000,
      entries: [{ id: 'leak', pattern: '修改 src/server/http.ts', guidance: '同步验证。' }],
    }), 'utf8');
    const leaked = await runHarness(folder);
    assert.notEqual(leaked.code, 0, leaked.output);
    assert.match(leaked.output, /具体源码文件路径/);

    // 超过 20 条同样拒绝，容量上限属于硬约束。
    await writeFile(memory, JSON.stringify({
      version: 1,
      maxEntries: 20,
      maxChars: 6000,
      entries: Array.from({ length: 21 }, (_, index) => ({
        id: `entry-${index}`, pattern: '通用模式', guidance: '通用做法。',
      })),
    }), 'utf8');
    const crowded = await runHarness(folder);
    assert.notEqual(crowded.code, 0, crowded.output);
    assert.match(crowded.output, /不得超过 20/);

    // 恢复合法内容后重新通过，证明失败来自新增条目本身。
    await writeFile(memory, JSON.stringify({
      version: 1, maxEntries: 20, maxChars: 6000, entries: [],
    }), 'utf8');
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

// ---------------------------------------------------------------------------
// docs-check：正文里的库内路径
//
// 链接校验挡不住 `` `src/foo.ts` `` 这种正文引用——上一轮裁剪之后正是它留下了
// 大量指向已删除子系统的路径。这里锁定三条语义，避免以后把它改回「只看链接」：
// 1. 普通文档里写一个不存在的路径 → 失败；
// 2. 同行显式写出「已归档 / 已移除」→ 放行（归档说明必须能引用被删对象）；
// 3. 头部声明 `<!-- docs:archived-design -->` 的历史文档 → 正文路径整体跳过，
//    但链接与锚点仍然校验。
// ---------------------------------------------------------------------------
const docsScript = (folder: string) => join(folder, 'scripts', 'check-docs.mjs');

function runDocs(folder: string): Promise<Run> {
  return new Promise<Run>(resolve => {
    execFile(process.execPath, [docsScript(folder)], { windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (!error) return resolve({ code: 0, output });
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ code, output: `${output}${error.message}` });
      });
  });
}

// `copyRepository` 刻意跳过 `.env*`（环境文件不属于静态契约），但文档会引用
// `.env.example` 作为配置模板。docs-check 校验的是「路径存在」，因此副本里补回它。
async function restoreEnvExample(folder: string): Promise<void> {
  await writeFile(join(folder, '.env.example'), await readFile(join(root, '.env.example'), 'utf8'), 'utf8');
}

test('docs-check rejects an inline repo path that no longer exists', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    await restoreEnvExample(folder);
    const baseline = await runDocs(folder);
    assert.equal(baseline.code, 0, baseline.output);

    const target = join(folder, 'docs', 'agent-workflow.md');
    const source = await readFile(target, 'utf8');
    await writeFile(target, `${source}\n入口在 \`src/orchestration/removed-module.ts\`。\n`, 'utf8');
    const blocked = await runDocs(folder);
    assert.notEqual(blocked.code, 0, blocked.output);
    assert.match(blocked.output, /src\/orchestration\/removed-module\.ts/);
    assert.match(blocked.output, /已归档/);

    // 同一行显式标注归档即放行：归档说明本来就必须能写出被删对象的路径。
    await writeFile(target,
      `${source}\n入口 \`src/orchestration/removed-module.ts\` 已归档（合并进 code-workflow.ts）。\n`, 'utf8');
    const annotated = await runDocs(folder);
    assert.equal(annotated.code, 0, annotated.output);

    // 头部声明归档设计记录的文件整体跳过正文路径，但正文路径之外的链接仍然校验。
    const archived = await copyRepository();
    try {
      await restoreEnvExample(archived.root);
      const plan = join(archived.root, 'docs', 'm2-plan.md');
      const body = await readFile(plan, 'utf8');
      assert.match(body, /docs:archived-design/, '归档文档必须保留显式声明');
      await writeFile(plan, `${body}\n设计时的入口 \`src/orchestration/legacy-only.ts\`。\n`, 'utf8');
      const skipped = await runDocs(archived.root);
      assert.equal(skipped.code, 0, skipped.output);
      // 同一份文件里坏掉的 Markdown 链接仍然要报错。
      await writeFile(plan, `${body}\n[坏链接](../src/orchestration/legacy-only.ts)\n`, 'utf8');
      const brokenLink = await runDocs(archived.root);
      assert.notEqual(brokenLink.code, 0, brokenLink.output);
      assert.match(brokenLink.output, /legacy-only\.ts/);
    } finally {
      await dispose(archived.base);
    }
  } finally {
    await dispose(base);
  }
});
