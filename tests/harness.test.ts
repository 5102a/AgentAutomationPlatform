import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts', 'check-harness.mjs');

const SKIP_NAMES = new Set(['.git', '.local', 'node_modules', 'dist', 'test-results', '__pycache__']);
const skipEntry = (name: string) => SKIP_NAMES.has(name) || name === '.env' || name.startsWith('.env.');

interface Run {
  code: number;
  output: string;
}

function runHarness(target: string): Promise<Run> {
  return new Promise<Run>(resolve => {
    execFile(process.execPath, [script, '--root', target], { windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (!error) return resolve({ code: 0, output });
        const code = typeof error.code === 'number' ? error.code : 1;
        resolve({ code, output: `${output}${error.message}` });
      });
  });
}

async function copyRepository(): Promise<{ base: string; root: string }> {
  const base = await mkdtemp(join(tmpdir(), 'aap-harness-'));
  const target = join(base, 'repo');
  const skillRoots = ['.agents', '.claude'].map(dir => join(root, dir, 'skills') + sep);
  try {
    await cp(root, target, {
      recursive: true,
      force: true,
      // Local Skill junctions point outside the repository. Never copy or traverse them.
      filter: async source => !skipEntry(basename(source)) && !(
        skillRoots.some(prefix => source.startsWith(prefix)) && (await lstat(source)).isSymbolicLink()
      ),
    });
    return { base, root: target };
  } catch (error) {
    await dispose(base);
    throw error;
  }
}

async function dispose(folder: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder);
  const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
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

test('guardrail checks the shared Skill manifest without loading external Skills', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const file = join(folder, '.harness', 'skills.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    const guide = join(folder, 'AGENTS.md');
    const expectFailure = async (pattern: RegExp) => {
      const result = await runHarness(folder);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, pattern);
    };

    const { 'skill-evaluator': fingerprint, ...other } = manifest.skills;
    for (const [change, error] of [
      [{ schema: '1' }, /schema/],
      [{ skills: other }, /skill-evaluator/],
      [{ skills: { ...other, 'skill-evaluator': fingerprint.slice(1) } }, /skill-evaluator/],
      [{ skills: { ...manifest.skills, 'mcp-and-benchmark': fingerprint } }, /mcp-and-benchmark/],
      [{ skills: { ...other, 'skill-evaluator': 'F'.repeat(64) } }, /skill-evaluator/],
      [{ skills: { ...other, 'skill-evaluator': [fingerprint] } }, /skill-evaluator/],
      [{ guide: '../AGENTS.md' }, /guide/],
      [{ check: 'scripts/check-docs.mjs' }, /skills\.json 的 check/],
    ] as const) {
      await writeFile(file, JSON.stringify({ ...manifest, ...change }));
      await expectFailure(error);
    }
    await writeFile(file, '{');
    await expectFailure(/skills\.json.*JSON/);
    await rm(file);
    await expectFailure(/skills\.json.*普通文件/);
    await writeFile(file, JSON.stringify(manifest));
    const valid = await runHarness(folder);
    assert.equal(valid.code, 0, valid.output);
    const body = await readFile(guide, 'utf8');
    await writeFile(guide, body.replace('](.harness/skills.json)', '](README.md)'));
    await expectFailure(/AGENTS\.md.*\.harness\/skills\.json/);
    await writeFile(guide, body);
    await rm(join(folder, 'scripts/check-harness.mjs'));
    await expectFailure(/scripts\/check-harness\.mjs/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects static/dynamic/require third-party imports in src/cli', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    for (const [file, body] of [
      ['static.ts', "import pg from 'pg';\nexport const client = pg;\n"],
      ['dynamic.ts', "export const load = () => import('fastify');\n"],
      ['required.ts', 'export const client = require("pg");\n'],
    ] as const) {
      const target = join(folder, 'src', 'cli', file);
      await writeFile(target, body, 'utf8');
      const blocked = await runHarness(folder);
      assert.notEqual(blocked.code, 0, `${file}: ${blocked.output}`);
      assert.match(blocked.output, /违规引入外部依赖/);
      await rm(target, { force: true });
    }
    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects forbidden heavy dependencies and resurrected legacy directories', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const pkgPath = join(folder, 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as Record<string, unknown>;
    await writeFile(pkgPath, JSON.stringify({ ...pkg, dependencies: { pg: '^8.0.0' } }, null, 2), 'utf8');
    const depBlocked = await runHarness(folder);
    assert.notEqual(depBlocked.code, 0);
    assert.match(depBlocked.output, /违规引入已退役重型依赖：pg/);
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');

    for (const dir of ['migrations', 'packages', 'workflows']) {
      await mkdir(join(folder, dir), { recursive: true });
      const dirBlocked = await runHarness(folder);
      assert.notEqual(dirBlocked.code, 0);
      assert.match(dirBlocked.output, new RegExp(`已退役目录重新出现：${dir}`));
      await rm(join(folder, dir), { recursive: true, force: true });
    }
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects oversized product SKILL.md, third-party imports in mcp/shared, and >5 tables in state-kernel', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const skillPath = join(folder, 'skills', 'aap', 'SKILL.md');
    const originalSkill = await readFile(skillPath, 'utf8');
    await writeFile(skillPath, `${originalSkill}\n${'x'.repeat(13000)}\n`, 'utf8');
    const skillBlocked = await runHarness(folder);
    assert.notEqual(skillBlocked.code, 0);
    assert.match(skillBlocked.output, /超过外挂简洁性红线/);
    await writeFile(skillPath, originalSkill, 'utf8');

    const badSharedSub = join(folder, 'mcp', 'shared', 'nested', 'bad.mjs');
    await mkdir(join(folder, 'mcp', 'shared', 'nested'), { recursive: true });
    await writeFile(badSharedSub, "import fastify from 'fastify';\nexport default fastify;\n", 'utf8');
    const sharedBlocked = await runHarness(folder);
    assert.notEqual(sharedBlocked.code, 0);
    assert.match(sharedBlocked.output, /违规引入第三方依赖/);
    await rm(join(folder, 'mcp', 'shared', 'nested'), { recursive: true, force: true });

    const kernelPath = join(folder, 'mcp', 'shared', 'state-kernel.mjs');
    const origKernel = await readFile(kernelPath, 'utf8');
    // 注释里的 CREATE TABLE 不应误报
    await writeFile(kernelPath, `${origKernel}\n// CREATE TABLE IF NOT EXISTS comment_only (id TEXT);\n`, 'utf8');
    const commentPass = await runHarness(folder);
    assert.equal(commentPass.code, 0, commentPass.output);
    // 真实 CREATE [TEMP] TABLE 超出 5 表红线必须拦截
    await writeFile(
      kernelPath,
      `${origKernel}\nconst EXTRA_DDL = \`CREATE TABLE extra_1 (id TEXT); CREATE TEMP TABLE extra_2 (id TEXT);\`;\n`,
      'utf8',
    );
    const tableBlocked = await runHarness(folder);
    assert.notEqual(tableBlocked.code, 0);
    assert.match(tableBlocked.output, /超过硬红线/);
  } finally {
    await dispose(base);
  }
});

test('guardrail rejects a Skill whose frontmatter name mismatches its directory', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const skill = join(folder, '.agents', 'skills', 'mcp-and-benchmark', 'SKILL.md');
    const source = await readFile(skill, 'utf8');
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

test('guardrail rejects benchmark site or task-ID hardcoding in production MCP runtime', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const badSiteFile = join(folder, 'mcp', 'browser_task', 'overfit-site.mjs');
    await writeFile(badSiteFile, "export const isTarget = url => url.includes('evals-gomail');\n", 'utf8');
    const siteBlocked = await runHarness(folder);
    assert.notEqual(siteBlocked.code, 0, siteBlocked.output);
    assert.match(siteBlocked.output, /触发反过拟合红线/);
    await rm(badSiteFile, { force: true });

    const badTaskIdFile = join(folder, 'mcp', 'shared', 'overfit-task.mjs');
    await writeFile(badTaskIdFile, "export const special = id => id === 'FE08' || id === 'FH04';\n", 'utf8');
    const idBlocked = await runHarness(folder);
    assert.notEqual(idBlocked.code, 0, idBlocked.output);
    assert.match(idBlocked.output, /触发反过拟合红线/);
    await rm(badTaskIdFile, { force: true });

    // 覆盖 .cs 与 src/cli/.ts 以及 Computer Use 靶场与泛化 frontend-qa-waveN 红线
    const badCs = join(folder, 'mcp', 'computer_use', 'helper-win', 'Overfit.cs');
    await writeFile(badCs, 'class X { string s = "AapBenchmarkFixture"; }\n', 'utf8');
    const csBlocked = await runHarness(folder);
    assert.notEqual(csBlocked.code, 0, csBlocked.output);
    assert.match(csBlocked.output, /触发反过拟合红线/);
    await rm(badCs, { force: true });

    const badCli = join(folder, 'src', 'cli', 'overfit-wave.ts');
    await writeFile(badCli, 'export const tag = "frontend-qa-wave9-tasks";\n', 'utf8');
    const cliBlocked = await runHarness(folder);
    assert.notEqual(cliBlocked.code, 0, cliBlocked.output);
    assert.match(cliBlocked.output, /触发反过拟合红线/);
    await rm(badCli, { force: true });

    // 开源防泄漏与反特化红线：严禁在生产源码中硬编码私有局域网 IP/URL、个人绝对路径或本地黑名单受禁词条
    const badLeak = join(folder, 'mcp', 'browser_task', 'private-leak.mjs');
    await writeFile(badLeak, 'export const gw = "http://192.168.31.99/api/v1";\nexport const p = "C:\\\\Users\\\\john_doe\\\\secret.txt";\n', 'utf8');
    const leakBlocked = await runHarness(folder);
    assert.notEqual(leakBlocked.code, 0, leakBlocked.output);
    assert.match(leakBlocked.output, /触发开源防泄漏\/反特化红线/);
    await rm(badLeak, { force: true });

    // 可选本地防泄漏黑名单 .aap-denylist.local.txt 生效
    const localDenyPath = join(folder, '.aap-denylist.local.txt');
    const badCustom = join(folder, 'mcp', 'browser_task', 'custom-deny.mjs');
    await writeFile(localDenyPath, '# local custom denylist\nsecret-internal-gateway.invalid\n', 'utf8');
    await writeFile(badCustom, 'export const host = "https://secret-internal-gateway.invalid";\n', 'utf8');
    const denyBlocked = await runHarness(folder);
    assert.notEqual(denyBlocked.code, 0, denyBlocked.output);
    assert.match(denyBlocked.output, /触发本地防泄漏黑名单/);
    await rm(badCustom, { force: true });
    await rm(localDenyPath, { force: true });

    // 状态内核防旁路红线：非 state-kernel.mjs 生产模块严禁直接导入 node:sqlite / DatabaseSync
    const badBypass = join(folder, 'mcp', 'browser_task', 'bypass-db.mjs');
    await writeFile(badBypass, "import { DatabaseSync } from 'node:sqlite';\nexport const open = () => new DatabaseSync(':memory:');\n", 'utf8');
    const bypassBlocked = await runHarness(folder);
    assert.notEqual(bypassBlocked.code, 0, bypassBlocked.output);
    assert.match(bypassBlocked.output, /触发状态内核防旁路红线/);
    await rm(badBypass, { force: true });

    // 破坏性 DDL 红线：state-kernel.mjs 严禁无豁免执行 DROP TABLE / DROP COLUMN
    const kernelPath = join(folder, 'mcp', 'shared', 'state-kernel.mjs');
    const origKernel = await readFile(kernelPath, 'utf8');
    await writeFile(kernelPath, `${origKernel}\nconst BAD_MIG = 'DROP TABLE recipes;';\n`, 'utf8');
    const ddlBlocked = await runHarness(folder);
    assert.notEqual(ddlBlocked.code, 0, ddlBlocked.output);
    assert.match(ddlBlocked.output, /触发破坏性 DDL 红线/);
    await writeFile(kernelPath, origKernel, 'utf8');

    const restored = await runHarness(folder);
    assert.equal(restored.code, 0, restored.output);
  } finally {
    await dispose(base);
  }
});

test('guardrail detects unclassified tests without running them and keeps manual suites separate', async () => {
  const { base, root: folder } = await copyRepository();
  try {
    const orphan = join(folder, 'mcp', 'browser_task', 'stagehand', 'facade', 'orphan.test.js');
    await writeFile(orphan, "throw new Error('must never execute');\n");
    const blocked = await runHarness(folder);
    assert.notEqual(blocked.code, 0, blocked.output);
    assert.match(blocked.output, /未归类.*orphan\.test\.js/);
    assert.doesNotMatch(blocked.output, /must never execute/);
    await rm(orphan);

    const packagePath = join(folder, 'package.json');
    const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
    const manual = 'mcp/computer_use/test/windows-helper.test.mjs';
    pkg.scripts.verify += ' && node --test ' + manual;
    pkg.scripts.test += ' ' + manual;
    pkg.scripts['test:computer-mcp'] = pkg.scripts['test:computer-mcp'].replace(manual, '');
    pkg.scripts['test:mcp-unit'] += ' tests/missing.test.ts tests/cli.test.ts';
    await writeFile(packagePath, JSON.stringify(pkg));
    const mixed = await runHarness(folder);
    assert.notEqual(mixed.code, 0, mixed.output);
    assert.match(mixed.output, /verify.*手工/);
    assert.match(mixed.output, /手工.*windows-helper/);
    assert.match(mixed.output, /不存在.*missing\.test/);
    assert.match(mixed.output, /重复.*cli\.test/);
  } finally {
    await dispose(base);
  }
});

test('release preflight requires complete exact-commit CI and immutable assets', async () => {
  const { verifiedRun, requireJobs, pendingAssets } = await import(new URL('../scripts/release-assets.mjs', import.meta.url).href) as {
    verifiedRun(runs: object[], sha: string): number;
    requireJobs(jobs: object[]): void;
    pendingAssets(local: Map<string, string>, remote: object[]): string[];
  };
  const sha = 'a'.repeat(40);
  const run = { id: 10, event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success', run_number: 5 };
  assert.equal(verifiedRun([run], sha), 10);
  assert.throws(() => verifiedRun([run], 'b'.repeat(40)), /Missing/);
  assert.throws(() => verifiedRun([{ ...run, event: 'pull_request' }], sha), /Missing/);
  assert.throws(() => verifiedRun([run, { ...run, run_number: 6, conclusion: 'failure' }], sha), /Missing/);
  const jobs = ['Build, Harness & Tests (Node 22)', 'Build, Harness & Tests (Node 24)',
    'macOS desktop helper build & cargo tests', 'Windows process tree and update regressions'].map(name => ({ name, conclusion: 'success' }));
  assert.doesNotThrow(() => requireJobs(jobs));
  assert.throws(() => requireJobs(jobs.filter(job => !job.name.includes('macOS'))), /macOS/);
  assert.throws(() => requireJobs(jobs.slice(0, 3)), /Windows/);
  assert.throws(() => requireJobs([{ ...jobs[0], conclusion: 'skipped' }, ...jobs.slice(1)]), /Node 22/);
  const local = new Map([['cli.tar.gz', 'a'.repeat(64)]]);
  const asset = { name: 'cli.tar.gz', digest: 'sha256:' + 'a'.repeat(64), state: 'uploaded' };
  assert.deepEqual(pendingAssets(local, []), ['cli.tar.gz']);
  assert.deepEqual(pendingAssets(local, [asset]), []);
  assert.throws(() => pendingAssets(local, [{ ...asset, digest: 'sha256:' + 'b'.repeat(64) }]), /Refusing/);
  assert.throws(() => pendingAssets(local, [{ ...asset, digest: null }]), /Refusing/);
});

test('meta-gate checks the short branch and every new non-merge subject against the base', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'aap-harness-'));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, 'empty.config'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const options = { cwd: folder, env, windowsHide: true, encoding: 'utf8' as const };
  const git = (...args: string[]) => execFileSync('git', args, options).trim();
  const gate = (base: string, head: string, branch = 'fix/relay-v2') =>
    spawnSync(process.execPath, [join(root, 'scripts/check-meta-gate.mjs'), '--root', folder, '--base', base, '--head', head],
      { ...options, env: { ...env, AAP_PR_HEAD_REF: branch } });
  try {
    git('init', '-q');
    const tree = git('write-tree');
    const commit = (title: string, ...parents: string[]) =>
      git('commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-m', title);
    const base = commit('unrestricted history');
    const good = commit('fix(sync)!: 修复同步', base);
    const side = commit('docs: #12 document setup', base);
    const merge = commit('Merge side', good, side);
    const ok = gate(base, merge);
    assert.equal(ok.status, 0, ok.stderr);
    for (const branch of ['', 'docs/', 'fix/123', 'feat/a/b', 'user/fix/task', 'refs/heads/fix/task',
      'origin/fix/task', 'Fix/task', 'feat/文', 'feat//a', 'fix/-a', 'fix/a-', 'fix/a--b', 'fix/a_b', 'fix/a b', 'fix/topic\u00a0']) {
      const result = gate(base, good, branch);
      assert.equal(result.status, 1, branch);
      assert.match(result.stderr, /分支短名/);
    }
    for (const title of ['Merge side', 'fix(): x', 'fix( ): x', 'feat:   ', 'docs:no', 'other: x', 'fix:\nbody', 'fix: \u00a0']) {
      const bad = commit(title, base);
      const result = gate(base, commit('test: add coverage', bad));
      assert.equal(result.status, 1, title);
      assert.ok(result.stderr.includes(bad.slice(0, 12)), result.stderr);
    }
    assert.equal(gate('missing-base', good).status, 1);
    await mkdir(join(folder, 'scripts'));
    await writeFile(join(folder, 'scripts/check-meta-gate.mjs'), 'process.exit(0);\n');
    git('add', 'scripts/check-meta-gate.mjs');
    const change = (title: string) => git('commit-tree', git('write-tree'), '-p', base, '-m', title);
    assert.equal(gate(base, change('fix: change gate')).status, 1);
    const governance = change('ci: change gate');
    assert.equal(gate(base, governance, 'ci/branch-checks').status, 0);
    const sync = commit('ci: sync', base);
    const protectedMerge = git('commit-tree', git('write-tree'), '-p', governance, '-p', sync, '-m', 'Merge sync');
    assert.equal(gate(base, protectedMerge, 'ci/branch-checks').status, 1);
  } finally {
    await dispose(folder);
  }
});

test('CLI and shared declarations and direct process launches follow the code conventions', async () => {
  function problems(file: string, text: string) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const errors: string[] = [];
    const launchers = new Set<string>();
    const wrappers = new Set<string>();
    for (const stmt of source.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && !/^[a-z][a-zA-Z0-9]*$/.test(stmt.name.text)) {
        errors.push(stmt.name.text);
      }
      if ((ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isClassDeclaration(stmt))
          && stmt.name && !/^[A-Z][a-zA-Z0-9]*$/.test(stmt.name.text)) {
        errors.push(stmt.name.text);
      }
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const moduleName = stmt.moduleSpecifier.text;
      const names = stmt.importClause?.namedBindings;
      if (!names || !ts.isNamedImports(names)) continue;
      for (const item of names.elements) {
        const imported = (item.propertyName ?? item.name).text;
        if (moduleName === 'node:util' && imported === 'promisify') wrappers.add(item.name.text);
        if (moduleName === 'node:child_process' && /^(?:exec|execFile|spawn)(?:Sync)?$/.test(imported)) {
          launchers.add(item.name.text);
        }
      }
    }
    function mayOverrideHide(expr: ts.Expression): boolean {
      if (ts.isParenthesizedExpression(expr)) return mayOverrideHide(expr.expression);
      if (ts.isConditionalExpression(expr)) return mayOverrideHide(expr.whenTrue) || mayOverrideHide(expr.whenFalse);
      return !ts.isObjectLiteralExpression(expr) || expr.properties.some(affectsHide);
    }
    function affectsHide(p: ts.ObjectLiteralElementLike): boolean {
      if (ts.isSpreadAssignment(p)) return mayOverrideHide(p.expression);
      return !p.name || ts.isComputedPropertyName(p.name) || p.name.getText(source).replace(/['"]/g, '') === 'windowsHide';
    }
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
          && ts.isCallExpression(node.initializer) && wrappers.has(node.initializer.expression.getText(source))
          && launchers.has(node.initializer.arguments[0]?.getText(source))) launchers.add(node.name.text);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && launchers.has(node.expression.text)) {
        const options = node.arguments.find(ts.isObjectLiteralExpression);
        const hide = options?.properties.findLast(affectsHide);
        if (!hide || !ts.isPropertyAssignment(hide) || ts.isComputedPropertyName(hide.name) || hide.initializer.kind !== ts.SyntaxKind.TrueKeyword) {
          errors.push(node.expression.text + ' needs windowsHide: true');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return errors;
  }

  assert.deepEqual(problems('probe.ts', [
    'function Wrong_name() {}', 'type lower = string;',
    "import { spawn as run, execFile } from 'node:child_process';", "run('tool', [], { windowsHide: true, ...opts });",
    "import { promisify as wrap } from 'node:util';", "const runAsync = wrap(execFile); runAsync('tool');",
  ].join('\n')), ['Wrong_name', 'lower', 'run needs windowsHide: true', 'runAsync needs windowsHide: true']);
  for (const dir of ['src/cli', 'mcp/shared']) {
    const folder = join(root, dir);
    for (const file of await readdir(folder, { recursive: true })) {
      if (!/\.(?:ts|[cm]?js)$/.test(file) || file.includes('.test.')) continue;
      const errors = problems(file, await readFile(join(folder, file), 'utf8'));
      assert.deepEqual(errors, [], join(dir, file) + ': ' + errors.join(', '));
    }
  }
});
