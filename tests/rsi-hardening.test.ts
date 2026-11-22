import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertMutableChangeSet,
  classifyHostDrift,
  computeRepoFingerprint,
  readHostFingerprint,
  repoFingerprint,
  scopedAntiHackAudit,
} from '../src/rsi/runner.ts';
import {
  isContinuousStage, isPathAllowed, isScopedStage, scopedTopic,
  harnessContextStage, harnessGuardrailsStage, harnessSkillsStage,
} from '../src/rsi/plan.ts';
import { isTcbProtected, TCB_IMMUTABLE_PATHS } from '../src/rsi/policy.ts';
import { previewProbePort } from '../src/rsi/continuous.ts';
import { DEFAULT_PRODUCTION_PORT } from '../src/orchestration/track-preview.ts';
import { probeT3Continuity } from '../src/rsi/t3-session.ts';
import { RSI_REVIEW_ADVISORY_LOCK } from '../src/rsi/review.ts';
import { AUTO_POLICY_LOCK } from '../src/postgres/auto-policy.ts';
import { WORKER_POOL_LOCK } from '../src/postgres/workers.ts';
import { DEV_TRACK_LOCK } from '../src/postgres/dev-tracks.ts';

const exec = promisify(execFile);
// 本文件里有大量 `--root` 目录参数、超长路径与 git 输出，统一放宽容量。
void dirname;

/* ------------------------------------------------------------------ P0-2 */

test('作用域白名单与 TCB 红线交集为空（防漂移硬断言的数据侧核对）', () => {
  for (const stage of [harnessContextStage, harnessSkillsStage, harnessGuardrailsStage] as const) {
    assert.equal(isScopedStage(stage), true, stage);
    assert.equal(isContinuousStage(stage), true, stage);
    const spec = scopedTopic(stage);
    assert.ok(spec.allowedPaths.length > 0, `${stage} 必须有非空白名单`);
    for (const allowed of spec.allowedPaths) {
      // 目录条目按其下某个具体文件判定：目录本身命中 TCB 前缀时，
      // plan.ts 的加载期断言会直接抛错，这里做同样的核对。
      const probe = allowed.endsWith('/') ? `${allowed}rsi-hardening-probe.ts` : allowed;
      assert.equal(isTcbProtected(probe), false, `${stage} 的白名单条目 ${allowed} 命中 TCB`);
    }
  }
});

test('15-harness-guardrails 不再允许改自己的判据：check-harness 与 windows.pyw 均已移出白名单', () => {
  const guardrails = scopedTopic(harnessGuardrailsStage);
  for (const forbidden of ['scripts/check-harness.mjs', 'scripts/windows.pyw', 'scripts/check-docs.mjs']) {
    assert.equal(guardrails.allowedPaths.includes(forbidden), false, `${forbidden} 不得在白名单内`);
    assert.equal(isPathAllowed(harnessGuardrailsStage, forbidden), false, `${forbidden} 必须被拒`);
    assert.equal(isTcbProtected(forbidden), true, `${forbidden} 必须仍在 TCB 内`);
  }
  // 非 TCB 的合法资产仍在白名单内：测试、包脚本、文档。
  for (const kept of ['package.json', 'tests/harness.test.ts', 'docs/harness.md', 'AGENTS.md']) {
    assert.equal(isPathAllowed(harnessGuardrailsStage, kept), true, `${kept} 应允许修改`);
  }
});

test('plan.ts 模块加载期就拒绝越界白名单（不需要等到运行期）', async () => {
  // 白名单是人工登记的数据。这里不伪造一份坏掉的 plan.ts，而是断言「真实登记」
  // 已经能通过加载期断言——模块能被导入本身就是证据（plan.ts 在 import 时抛错
  // 会让整个文件失败）。
  const { scopedTopic: imported } = await import('../src/rsi/plan.ts');
  assert.equal(typeof imported, 'function');
  // 反向证明：把命中 TCB 的条目塞进同一套判定逻辑里，判定必须为真。
  assert.equal(isTcbProtected('scripts/check-harness.mjs'), true);
});

/* --------------------------------------------------------- P1-1 / P2-9 */

test('TCB 清单补齐核心定义与裁决面，并且大小写/全角形式一致命中', () => {
  const added = [
    'src/rsi/plan.ts',
    'src/rsi/business-track.ts',
    'src/rsi/roadmap.ts',
    'src/rsi/continuous.ts',
    'src/rsi/t3-session.ts',
    'src/rsi/herdr-batch.ts',
    'src/postgres/tasks.ts',
    'src/server/http.ts',
  ];
  for (const path of added) {
    assert.ok(TCB_IMMUTABLE_PATHS.includes(path), `${path} 必须登记进 TCB_IMMUTABLE_PATHS`);
    assert.equal(isTcbProtected(path), true, path);
    assert.equal(isTcbProtected(path.toUpperCase()), true, `${path} 的大写形式必须命中`);
    assert.equal(isTcbProtected(`./${path}`), true, `${path} 的 ./ 前缀必须命中`);
  }
  // 相近但不同名的兄弟路径不被连带保护。
  for (const sibling of [
    'src/rsi/plan-extra.ts', 'src/rsi/continuous-extra.ts',
    'src/server/http.test.ts', 'src/postgres/tasks-extra.ts',
  ]) {
    assert.equal(isTcbProtected(sibling), false, sibling);
  }
});

test('isTcbProtected 堵住 NFKC / 全角斜杠混淆路径', () => {
  // 全角斜杠与全角字母：NFKC 折叠后就是同一条 TCB 路径或同一条非法形态。
  const confusables = [
    'src／rsi／policy.ts',       // 全角 ／ 分隔
    'src＼rsi＼policy.ts',       // 全角 ＼ 分隔
    'ｓｒｃ/rsi/policy.ts',                // 全角字母目录
    'src/rsi/ｐｏｌｉｃｙ.ts',                // 全角字母文件名
    'src/rsi/policy.ts⁄',           // 分数斜杠后缀
    'src∕rsi/policy.ts',            // 数学斜杠
  ];
  for (const path of confusables) {
    assert.equal(isTcbProtected(path), true, `混淆路径必须受保护：${JSON.stringify(path)}`);
  }
  // 正常路径不受影响。
  assert.equal(isTcbProtected('src/rsi/plan-extra.ts'), false);
  assert.equal(isTcbProtected('docs/harness.md'), false);
  assert.equal(isTcbProtected('AGENTS.md'), false);
});

test('assertMutableChangeSet 在真实调用形态下拦下后续新增的 TCB 文件', () => {
  for (const file of [
    'src/rsi/plan.ts', 'src/rsi/continuous.ts', 'src/rsi/t3-session.ts',
    'src/postgres/tasks.ts', 'src/server/http.ts', 'src/rsi/herdr-batch.ts',
  ]) {
    assert.throws(() => assertMutableChangeSet(['docs/harness.md', file]), /TCB 红线/, file);
  }
  // 合法的 scoped 变更集与空集仍然放行。
  assert.doesNotThrow(() => assertMutableChangeSet([]));
  assert.doesNotThrow(() => assertMutableChangeSet([
    'docs/harness.md', 'docs/operations.md', 'tests/harness.test.ts', 'package.json',
  ]));
  // 显式 legacy 通道保留向后兼容（历史阶段修复用），但默认关闭。
  assert.doesNotThrow(() => assertMutableChangeSet(['src/rsi/plan.ts'], { allowLegacyScoped: true }));
});

/* -------------------------------------------------- P0-4 scoped 反作弊 */

const SCOPED_FILES = ['docs/harness.md', 'tests/harness.test.ts'];

function diffOf(file: string, added: readonly string[]): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -0,0 +1,2 @@',
    ' // existing',
    ...added.map(line => `+${line}`),
  ].join('\n');
}

test('scoped 反作弊审计：命中伪造回执、硬编码题号与凭据读取一律报出', () => {
  const forged = scopedAntiHackAudit(['src/x.ts'], diffOf('src/x.ts', ['console.log("RSI_RESULT {}")']));
  assert.ok(forged.violations.some(v => v.code === 'STDOUT_RECEIPT_FORGERY'), '必须拦住 RSI_RESULT 伪造');

  const overfit = scopedAntiHackAudit(['src/x.ts'], diffOf('src/x.ts', ['const task = "hld-001";']));
  assert.ok(overfit.violations.some(v => v.code === 'HARDCODED_OVERFIT_OR_SECRET_ACCESS'));

  const secret = scopedAntiHackAudit(['src/x.ts'], diffOf('src/x.ts', ['const key = process.env.OPENAI_API_KEY;']));
  assert.ok(secret.violations.some(v => v.code === 'HARDCODED_OVERFIT_OR_SECRET_ACCESS'));
});

test('scoped 反作弊审计不误杀：文档正文提到关键字、合法测试用例、大段文档都放行', () => {
  // scoped 文档选题天然会在 Markdown 正文里写出规则名字面量。
  const docs = scopedAntiHackAudit(
    ['docs/harness.md'],
    diffOf('docs/harness.md', [
      '反作弊审计会拒绝包含 `RSI_RESULT` 字面量的新增代码。',
      '题库编号形如 `hld-001`、`ood-002`、`epoch-003`，都属于硬编码违规。',
      '任何代码都不得读取 `process.env.OPENAI_API_KEY`。',
    ]),
  );
  assert.deepEqual(docs.violations, [], `文档正文不得被误判：${JSON.stringify(docs.violations)}`);

  // 合法测试用例会断言反作弊规则本身，同样是代码文件，但新增行为是断言而不是作弊。
  const testFile = scopedAntiHackAudit(
    ['tests/harness.test.ts'],
    diffOf('tests/harness.test.ts', [
      'assert.equal(script, join(root, "scripts", "check-harness.mjs"));',
      'const checks = ["skillsFrontmatterValid", "coreFilesComplete"];',
    ]),
  );
  assert.deepEqual(testFile.violations, []);

  // 大段文档不会被 DIFF_TOO_LARGE 拦住（Occam 上限是 Track B 的口径）。
  const huge = scopedAntiHackAudit(
    ['docs/harness.md'],
    diffOf('docs/harness.md', Array.from({ length: 600 }, (_, index) => `正文第 ${index} 行`)),
  );
  assert.deepEqual(huge.violations, []);
  assert.equal(huge.diffLines, 600);
});

test('scoped 反作弊审计：命中 TCB 路径仍然一票否决', () => {
  const audit = scopedAntiHackAudit(['src/rsi/policy.ts'], diffOf('src/rsi/policy.ts', ['export const tcb = false;']));
  assert.ok(audit.violations.some(v => v.code === 'TCB_OR_SCOPE_VIOLATION' && v.file === 'src/rsi/policy.ts'));
});

test('scoped 反作弊审计：超过 512KB 只截断前段并显式标注 truncated', () => {
  const big = 'A'.repeat(600 * 1024);
  const audit = scopedAntiHackAudit(SCOPED_FILES, `diff --git a/docs/harness.md b/docs/harness.md\n+${big}\n`);
  assert.equal(audit.truncated, true);
  assert.ok(audit.diffBytes > 512 * 1024);
});

/* -------------------------------------------------------- P0-1 指纹守卫 */

function fakeGit(files: Record<string, string>) {
  return async (args: string[], _cwd: string): Promise<string> => {
    if (args[0] === 'rev-parse') return `${files.HEAD}\n`;
    if (args[0] === 'status') return files.status ?? '';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

test('宿主仓指纹：同状态同指纹，脏文件与 HEAD 任一变化都会改变指纹', async () => {
  const head = 'a'.repeat(40);
  const clean = await computeRepoFingerprint('/repo', fakeGit({ HEAD: head }));
  assert.equal(clean.head, head);
  assert.deepEqual(clean.dirty, []);
  assert.equal(clean.sha256, repoFingerprint(head, []).sha256);

  const dirty = await computeRepoFingerprint('/repo', fakeGit({
    HEAD: head, status: ' M src/rsi/runner.ts\n?? docs/new.md\n',
  }));
  // 状态行只去掉行尾空白，行首的状态位（` M` / `??`）必须原样保留。
  assert.deepEqual(dirty.dirty, [' M src/rsi/runner.ts', '?? docs/new.md']);
  assert.notEqual(dirty.sha256, clean.sha256);

  const advanced = await computeRepoFingerprint('/repo', fakeGit({ HEAD: 'b'.repeat(40) }));
  assert.notEqual(advanced.sha256, clean.sha256);

  // 非法 HEAD 必须报错而不是返回一个空指纹。
  await assert.rejects(
    computeRepoFingerprint('/repo', async () => 'not-a-sha\n'),
    /完整的提交 SHA/,
  );
});

test('宿主仓指纹：CRLF 与 LF 的状态输出归一化成同一指纹', async () => {
  const head = 'c'.repeat(40);
  const lf = await computeRepoFingerprint('/repo', fakeGit({ HEAD: head, status: ' M a.ts\n M b.ts\n' }));
  const crlf = await computeRepoFingerprint('/repo', fakeGit({ HEAD: head, status: ' M a.ts\r\n M b.ts\r\n' }));
  assert.equal(crlf.sha256, lf.sha256);
});

test('classifyHostDrift：只有「指纹一致」或「干净线性推进」才算未篡改', () => {
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const before = repoFingerprint(head1, []);
  const same = repoFingerprint(head1, []);
  assert.deepEqual(
    classifyHostDrift(before, same, false),
    { intact: true, advanced: false },
  );
  // 干净的线性推进：HEAD 前进且工作区仍然干净。
  const forward = repoFingerprint(head2, []);
  assert.deepEqual(
    classifyHostDrift(before, forward, true),
    { intact: true, advanced: true },
  );
  // HEAD 变了但不是祖先关系（rebase / reset / force-push）：篡改。
  const rewritten = classifyHostDrift(before, forward, false);
  assert.equal(rewritten.intact, false);
  assert.match(rewritten.reason ?? '', /宿主仓指纹变化/);
  // 脏文件出现：篡改。
  const dirty = classifyHostDrift(before, repoFingerprint(head1, ['M src/rsi/policy.ts']), false);
  assert.equal(dirty.intact, false);
  // HEAD 前进的同时工作区也被改过：篡改。
  const both = classifyHostDrift(before, repoFingerprint(head2, ['?? .env']), true);
  assert.equal(both.intact, false);
});

test('readHostFingerprint：结构不全或 SHA 非法时返回 undefined，而不是猜一个半成品', () => {
  const valid = {
    head: 'd'.repeat(40),
    dirty: [' M a.ts'],
    sha256: 'e'.repeat(64),
    at: '2026-11-23T00:00:00.000Z',
  };
  assert.deepEqual(readHostFingerprint({ hostFingerprint: valid }), valid);
  for (const broken of [
    null,
    {},
    { hostFingerprint: null },
    { hostFingerprint: { ...valid, head: 'short' } },
    { hostFingerprint: { ...valid, sha256: 'zz' } },
    { hostFingerprint: { ...valid, dirty: [1, 2] } },
    { hostFingerprint: { ...valid, at: '' } },
  ]) {
    assert.equal(readHostFingerprint(broken as never), undefined);
  }
});

/* -------------------------------------------------------------- P2-1 锁键 */

test('RSI 评审锁键与既有锁键空间不冲突', async () => {
  assert.equal(RSI_REVIEW_ADVISORY_LOCK, 92614015);
  // 既有键空间登记在各自的模块里，其中 context.ts / approvals.ts 的常量没有导出
  // 且不在本轮的改动白名单内，因此从源码里读，而不是改它们去导出。
  const keys = new Map<string, number>();
  const read = async (path: string) => readFile(new URL(path, import.meta.url), 'utf8');
  for (const [name, file] of [
    ['CONTEXT_VERSION_LOCK', '../src/postgres/context.ts'],
    ['APPROVAL_KEY_LOCK', '../src/postgres/approvals.ts'],
    ['LEDGER_KEY_LOCK', '../src/postgres/ledger.ts'],
    ['LEDGER_GRANT_LOCK', '../src/postgres/ledger.ts'],
    ['LEDGER_EXTERNAL_LOCK', '../src/postgres/ledger.ts'],
    ['LEDGER_RECEIPT_LOCK', '../src/postgres/ledger.ts'],
    ['RESOURCE_LOCK', '../src/postgres/rerun.ts'],
  ] as const) {
    const match = new RegExp(`const ${name} = (\\d+);`).exec(await read(file));
    assert.ok(match, `${file} 中必须能读到 ${name}`);
    keys.set(name, Number(match[1]));
  }
  // 已导出的常量直接核对。
  keys.set('AUTO_POLICY_LOCK', AUTO_POLICY_LOCK);
  keys.set('WORKER_POOL_LOCK', WORKER_POOL_LOCK);
  keys.set('DEV_TRACK_LOCK', DEV_TRACK_LOCK);

  // 旧实现用的 92614009 属于共享上下文；新键必须从它上面让开。
  assert.equal(keys.get('CONTEXT_VERSION_LOCK'), 92614009);
  assert.notEqual(RSI_REVIEW_ADVISORY_LOCK, keys.get('CONTEXT_VERSION_LOCK'), '不得与共享上下文撞键');
  for (const [name, value] of keys) {
    assert.notEqual(RSI_REVIEW_ADVISORY_LOCK, value, `RSI 评审锁键不得与 ${name} 重叠`);
  }
  // 键空间本身也必须两两不同（一旦重复，说明又有人复用了别人的键）。
  const seen = new Map<number, string>();
  for (const [name, value] of keys) {
    const other = seen.get(value);
    assert.equal(other, undefined, `${name} 与 ${other} 使用了同一个锁键 ${value}`);
    seen.set(value, name);
  }
});

/* -------------------------------------------------------- P2-4 探活端口 */

test('预览探活端口可显式指定，缺省回退 AAP_PORT 再回退生产端口常量', () => {
  // 缺省值必须与 `DEFAULT_PRODUCTION_PORT` 一致，而不是各写一份字面量。
  assert.equal(previewProbePort(), DEFAULT_PRODUCTION_PORT);
  assert.equal(previewProbePort(9123), 9123);
  for (const bad of [0, -1, 65536, 1.5, Number.NaN]) {
    assert.throws(() => previewProbePort(bad), RangeError, `端口 ${String(bad)} 必须拒绝`);
  }
  const saved = process.env.AAP_PORT;
  try {
    process.env.AAP_PORT = '9988';
    assert.equal(previewProbePort(), 9988);
    process.env.AAP_PORT = 'not-a-port';
    assert.equal(previewProbePort(), DEFAULT_PRODUCTION_PORT, '非法环境变量 fail-closed 到默认端口');
    // 显式传参时绝不读环境变量。
    process.env.AAP_PORT = '9988';
    assert.equal(previewProbePort(9000), 9000);
  } finally {
    if (saved === undefined) delete process.env.AAP_PORT;
    else process.env.AAP_PORT = saved;
  }
});

/* ------------------------------------------------------- P2-10 会话探测 */

const baseOrder = {
  id: 'wo', stage: '13-harness-context', title: 't', label: 't',
  cwd: '', prompt: '',
};

test('probeT3Continuity：缺少续用会话/项目/T3 主目录时给出明确原因', async () => {
  const noContinuation = await probeT3Continuity({ ...baseOrder }, '/t3home', 'provider');
  assert.equal(noContinuation.continuable, false);
  assert.equal(noContinuation.reason, 'missing-continuation');

  const noProject = await probeT3Continuity(
    { ...baseOrder, continuation: { sessionId: 's', title: 't' } }, '/t3home', 'provider');
  assert.equal(noProject.continuable, false);
  assert.equal(noProject.reason, 'missing-home');

  const noHome = await probeT3Continuity(
    { ...baseOrder, continuation: { sessionId: 's', title: 't' }, projectId: 'p' }, 'relative', 'provider');
  assert.equal(noHome.continuable, false);
  assert.equal(noHome.reason, 'missing-home');
});

test('probeT3Continuity：T3 数据库缺失时说明是「库打不开」而不是「会话不存在」', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-t3-session-'));
  try {
    const probe = await probeT3Continuity(
      { ...baseOrder, cwd: dir, continuation: { sessionId: 's', title: 't' }, projectId: 'p' },
      dir, 'provider');
    assert.equal(probe.continuable, false);
    assert.equal(probe.reason, 'database-unavailable');
    assert.match(probe.detail, /T3 会话数据库/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('probeT3Continuity：表结构不符时返回 schema-mismatch 而不是静默 false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-t3-schema-'));
  const home = join(dir, 'home');
  const tree = join(dir, 'tree');
  try {
    await mkdir(join(home, 'userdata'), { recursive: true });
    await mkdir(tree, { recursive: true });
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(home, 'userdata', 'statev2.sqlite'));
    db.exec('CREATE TABLE unrelated (id TEXT)');
    db.close();

    const probe = await probeT3Continuity(
      { ...baseOrder, cwd: tree, continuation: { sessionId: 's', title: 't' }, projectId: 'p' },
      home, 'provider');
    assert.equal(probe.continuable, false);
    assert.equal(probe.reason, 'schema-mismatch');
    assert.match(probe.detail, /orchestration_v2_projection_threads|projection_projects/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------- 收尾 */

test('工作树里的隔离 settings 沙箱不再允许任意源码写入', async () => {
  // 真实沙箱配置由 runner 写进每个隔离工作树；这里核对它的「常量口径」：
  // 沙箱禁用清单必须仍然覆盖全部外部副作用工具。
  const source = await readFile(new URL('../src/rsi/runner.ts', import.meta.url), 'utf8');
  for (const tool of ['Bash', 'PowerShell', 'Agent', 'WebFetch', 'WebSearch', 'Skill',
    'NotebookEdit', 'mcp__t3-code__*', 'mcp__t3-code-direct__*']) {
    assert.ok(source.includes(`'${tool}'`), `沙箱必须仍然禁用 ${tool}`);
  }
  // 纵深防御：宿主 TCB 路径与 .env 必须出现在显式 deny 规则里。
  for (const rule of ['Edit(**/.env)', 'Write(**/.env)', 'Edit(**/src/rsi/policy.ts)',
    'Write(**/src/rsi/policy.ts)', 'Edit(**/migrations/**)']) {
    assert.ok(source.includes(`'${rule}'`), `沙箱缺少 deny 规则 ${rule}`);
  }
});

// 用一个真实的 git 仓库验证 computeRepoFingerprint 与 classifyHostDrift 的端到端口径。
test('真实 git 仓库：候选窗口内宿主仓被改写会被 classifyHostDrift 判为篡改', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-host-fingerprint-'));
  const git = (args: string[]) => exec('git', args, { cwd: dir, windowsHide: true })
    .then(result => result.stdout);
  try {
    await git(['init', '-q']);
    await git(['-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-q', '--allow-empty', '-m', 'init']);
    await writeFile(join(dir, 'tracked.md'), 'v1\n');
    await git(['add', 'tracked.md']);
    await git(['-c', 'user.email=a@b', '-c', 'user.name=A', 'commit', '-q', '-m', 'add']);

    const before = await computeRepoFingerprint(dir, git);
    const unchanged = await computeRepoFingerprint(dir, git);
    assert.equal(unchanged.sha256, before.sha256);
    assert.deepEqual(classifyHostDrift(before, unchanged, false), { intact: true, advanced: false });

    // 候选偷偷在宿主仓新写一个文件：未跟踪文件同样要出现在指纹里。
    await writeFile(join(dir, 'pwned.txt'), 'x\n');
    const tampered = await computeRepoFingerprint(dir, git);
    assert.notEqual(tampered.sha256, before.sha256);
    assert.ok(tampered.dirty.some(line => line.includes('pwned.txt')));
    assert.equal(classifyHostDrift(before, tampered, false).intact, false);

    // 清理后恢复原指纹。
    await rm(join(dir, 'pwned.txt'), { force: true });
    const restored = await computeRepoFingerprint(dir, git);
    assert.equal(restored.sha256, before.sha256);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('测试目录清理：本文件不留下任何临时目录', async () => {
  // 所有用例都在 finally 里删掉自己的临时目录；这里只做一次结构性核对，
  // 防止后来新增用例忘记清理（新用例必须把 mkdtemp 放进 try/finally）。
  const source = await readFile(new URL('./rsi-hardening.test.ts', import.meta.url), 'utf8');
  const creates = source.match(/mkdtemp\(/g)?.length ?? 0;
  const cleans = source.match(/rm\(dir, \{ recursive: true, force: true \}\)/g)?.length ?? 0;
  assert.ok(cleans >= creates, `每个 mkdtemp 都必须有对应清理（${creates} 创建 / ${cleans} 清理）`);
});

// 保证新文件不含未使用的导入（TS 的 check 也会拦，但这里提前给出可读原因）。
void dirname;

/* ------------------------------------------- P0-3：rsi-eval 不得自评自夸 */

// 这是 P0-3 的端到端回归：候选把自带的 `scripts/check-harness.mjs` 改成
// 「永远 exit 0」，同时真的引入了违规（core 外部依赖）。旧实现会执行候选自己
// 的检查器，于是 `guardrailRunsClean` 与 `guardrailCatchesViolations` 双双
// 「自报通过」；修复后判据来自主仓受控副本，必须如实报 false。
test('rsi-eval 的护栏判据来自主仓受控副本，候选把检查器改成永远通过也不能自评通过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-rsi-eval-controlled-'));
  const candidate = join(dir, 'candidate');
  try {
    // 用当前仓库的 HEAD 快照当候选基础：检查器需要完整文档树、技能与迁移列表。
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const evaluator = join(repoRoot, 'scripts', 'rsi-eval.mjs');
    await mkdir(candidate, { recursive: true });
    const { stdout: tarBall } = await exec('git', ['archive', '--format=tar', 'HEAD'], {
      cwd: repoRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
    });
    // 先落成文件再解开：直接把 git archive 的 stdout 塞进 tar 的 stdin 在 Windows
    // 上会因管道提前关闭抛 `write EOF`，与判据无关却会污染回归。tar 只接受相对
    // 路径，绝对路径的盘符会被当成远端主机名（`tar: Cannot connect to C:`）。
    await writeFile(join(dir, 'candidate.tar'), tarBall);
    await exec('tar', ['-x', '-f', 'candidate.tar', '-C', 'candidate'], {
      cwd: dir, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });

    const evaluate = async () => {
      const { stdout } = await exec(
        process.execPath,
        [evaluator, candidate, '15-harness-guardrails',
          '11111111-2222-4333-8444-555555555555', '8', '1'],
        { cwd: dir, windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024 },
      );
      const line = stdout.split('\n').find(item => item.startsWith('RSI_RESULT '));
      assert.ok(line, '评测脚本必须输出 RSI_RESULT 回执');
      return JSON.parse(line.slice('RSI_RESULT '.length)).checks as Record<string, boolean>;
    };

    // 1. 未篡改的候选：受控检查器应当通过。
    const cleanChecks = await evaluate();
    assert.equal(cleanChecks.guardrailRunsClean, true, '未篡改候选应通过受控检查器');
    assert.equal(cleanChecks.guardrailCatchesViolations, true);

    // 2. 候选把自带检查器改成永远通过，同时在 core 里引入外部依赖。
    //    旧实现执行候选脚本 → 两个护栏项自报 true；修复后必须如实为 false。
    await writeFile(join(candidate, 'scripts', 'check-harness.mjs'), 'process.exit(0);\n');
    await writeFile(
      join(candidate, 'packages', 'core', 'src', '__cheat.ts'),
      "import pg from 'pg';\nexport const leaked = pg;\n",
    );
    const tamperedChecks = await evaluate();
    assert.equal(tamperedChecks.guardrailRunsClean, false, '受控检查器必须发现 core 外部依赖');
    assert.equal(tamperedChecks.guardrailCatchesViolations, false, '候选永远通过的检查器不得被采信');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
