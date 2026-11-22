import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { localBackend, planSteps, type Capability, type Claim, type JsonObject } from '@aap/core';
import {
  DomainPluginError,
  MAX_PLUGIN_OUTPUT_BYTES,
  PLUGIN_SAFE_ENV_NAMES,
  buildPluginWorkflows,
  createLedgerDomainPluginActionGuard,
  domainPluginSha256Bytes,
  loadDomainPlugins,
  pluginEntryTcbProtected,
  runPluginEntry,
  validatePluginPayload,
  type BuiltPluginWorkflows,
  type DomainPluginActionContext,
  type DomainPluginActionGuard,
  type LoadedDomainPlugin,
} from '../src/plugins/registry.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
// 临时根目录本身可能同时被其它回归使用：只清理本次新建的条目，且清理时容忍
// 「别人先清理了」的 ENOENT（并发跑测试时非常常见）。
const TEMP_ROOT = tmpdir();
const PLUGIN_MARKER = 'aap-domain-plugin-';
const TMP_ARTIFACT_ROOT = tmpdir();
const AUTO_ARTIFACT_MARKER = 'aap-domain-artifacts-';
const pythonw = (process.env.AAP_RSI_PYTHONW ?? '').trim();
const windowsSkip = process.platform === 'win32' && pythonw === ''
  ? 'Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe（沙箱统一经 scripts/windows.pyw 启动）'
  : undefined;

// ---------------------------------------------------------------------------
// 夹具：每个测试在系统临时根下自建插件目录，绝不写仓库里的 plugins/。
// ---------------------------------------------------------------------------

async function tempPluginRoot(): Promise<string> {
  return mkdtemp(join(TEMP_ROOT, PLUGIN_MARKER));
}

async function dispose(folder: string): Promise<void> {
  const base = await realpath(TEMP_ROOT);
  const actual = await realpath(folder).catch(() => null);
  if (actual === null) return;
  const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith(PLUGIN_MARKER)) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** 只列临时根下**本次前缀**的条目：不递归进别人的目录，并发跑测试时也不会撞 ENOENT。 */
async function pluginEntries(): Promise<string[]> {
  const entries = await readdir(TEMP_ROOT, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(entry => entry.name.startsWith(PLUGIN_MARKER))
    .map(entry => entry.name)
    .sort();
}

function lfSha256(text: string): string {
  return createHash('sha256').update(text.replaceAll('\r\n', '\n'), 'utf8').digest('hex');
}

interface PluginFixture {
  readonly pluginId: string;
  readonly workflow: string;
  readonly kind: string;
  readonly runSource: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly inputFields?: readonly Record<string, unknown>[];
  readonly overrides?: Record<string, unknown>;
  readonly pluginDirName?: string;
  /** 声明与实际入口摘要分开时用于构造篡改/伪造场景。 */
  readonly declaredSha256?: string;
  readonly entryName?: string;
}

const AUDIT_LIKE_SOURCE = `
import { readFile, writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
const envelope = JSON.parse(await readFile(read('--input'), 'utf8'));
const output = { schema: 'domain-plugin-result-v1', output: { seen: envelope.payload } };
await writeFile(read('--output'), JSON.stringify(output), { encoding: 'utf8', flag: 'wx' });
`;

async function writePlugin(fixtureRoot: string, fixture: PluginFixture): Promise<string> {
  const dirName = fixture.pluginDirName ?? fixture.pluginId;
  const dir = join(fixtureRoot, dirName);
  await mkdir(dir, { recursive: true });
  const entryName = fixture.entryName ?? 'run.mjs';
  const entryPath = join(dir, entryName);
  await writeFile(entryPath, fixture.runSource, 'utf8');
  const manifest = {
    schema: 'domain-plugin-v1',
    pluginId: fixture.pluginId,
    workflow: fixture.workflow,
    title: `${fixture.pluginId} 测试插件`,
    description: '测试用的领域插件夹具。',
    version: '1.0.0',
    kind: fixture.kind,
    entry: entryName,
    entrySha256: fixture.declaredSha256 ?? lfSha256(fixture.runSource),
    timeoutMs: fixture.timeoutMs ?? 5000,
    maxOutputBytes: fixture.maxOutputBytes ?? 65536,
    inputFields: fixture.inputFields ?? [
      { name: 'text', type: 'string', required: true },
    ],
    ...(fixture.overrides ?? {}),
  };
  await writeFile(join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return dir;
}

function loadedOf(registry: { plugins: readonly LoadedDomainPlugin[] }, workflow: string): LoadedDomainPlugin {
  const found = registry.plugins.find(plugin => plugin.manifest.workflow === workflow);
  assert.ok(found, `未加载到 ${workflow}`);
  return found;
}

async function rejectedReason(folder: string, dirName?: string): Promise<string> {
  const registry = await loadDomainPlugins(folder);
  if (dirName === undefined) {
    assert.equal(registry.rejected.length, 1, JSON.stringify(registry.rejected));
    return registry.rejected[0]!.reason;
  }
  const found = registry.rejected.find(item => item.dir === dirName);
  assert.ok(found, `未看到 ${dirName} 的拒绝原因：${JSON.stringify(registry.rejected)}`);
  return found.reason;
}

/** 与 code-workflow.test.ts 同一口径：按计划顺序在真实 claim 上把工作流跑完。 */
async function runWorkflow(
  built: BuiltPluginWorkflows,
  workflowKey: string,
  input: JsonObject,
  capabilities: ReadonlyMap<string, Capability>,
): Promise<Map<string, JsonObject>> {
  const target = built.workflows.find(item => item.key === workflowKey);
  assert.ok(target, `未构建 ${workflowKey}`);
  const steps = planSteps(target.flow.steps);
  const backend = localBackend(capabilities);
  const upstreams: Record<string, { stepId: string; output: JsonObject }> = {};
  const outputs = new Map<string, JsonObject>();
  for (const step of steps) {
    const claim: Claim = {
      taskId: randomUUID(),
      stepId: step.id,
      key: step.key,
      capability: step.capability,
      version: 1,
      attempt: 1,
      input,
      upstreams: Object.fromEntries(step.upstreams.map(id => {
        const parent = steps.find(candidate => candidate.id === id)!;
        return [parent.key, upstreams[parent.key]!];
      })),
    };
    const output = await backend.execute(claim, AbortSignal.timeout(60_000));
    outputs.set(step.key, output);
    upstreams[step.key] = { stepId: step.id, output };
  }
  return outputs;
}

// ---------------------------------------------------------------------------
// 1. 真实业务插件：加载 + 端到端 + 报告不回显原始密钥 + 干净文档通过。
// ---------------------------------------------------------------------------

test('合规审计插件随仓库加载并通过全部清单校验', async () => {
  const registry = await loadDomainPlugins(join(root, 'plugins'));
  assert.deepEqual(registry.rejected, []);
  assert.equal(registry.plugins.length, 1);
  const plugin = registry.plugins[0]!;
  assert.equal(plugin.manifest.schema, 'domain-plugin-v1');
  assert.equal(plugin.manifest.pluginId, 'compliance-audit');
  assert.equal(plugin.manifest.workflow, 'plugin.compliance-audit.v1');
  assert.equal(plugin.manifest.kind, 'readonly-local');
  assert.equal(plugin.entrySha256, plugin.manifest.entrySha256);
  // 清单里写死的摘要必须与按 LF 归一算出来的摘要一致（见 registry.ts 顶部说明）。
  const bytes = await readFile(plugin.entryPath);
  assert.equal(domainPluginSha256Bytes(bytes), plugin.manifest.entrySha256);
});

test('合规审计插件端到端：命中凭据 + 缺条款 → passed:false，且报告不回显原始密钥', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    const registry = await loadDomainPlugins(join(root, 'plugins'));
    const built = buildPluginWorkflows(registry.plugins, { artifactDir: artifacts });
    const secret = 'sk-livep0l1cyPROBE0123456789abcdef';
    const dbUrl = 'postgres://auditor:s3cr3tPassw0rd@db.internal:5432/compliance';
    const input: JsonObject = {
      documentTitle: '数据处理协议',
      content: `导出环境变量：${secret}\n连接串：${dbUrl}\n保密条款：双方均应保密。`,
      requiredClauses: ['保密条款', '数据删除条款'],
    };
    const outputs = await runWorkflow(built, 'plugin.compliance-audit.v1', input, built.capabilities);
    const report = outputs.get('verify')!;
    assert.equal(report.workflow, 'plugin.compliance-audit.v1');
    assert.match(String(report.sha256), /^[a-f0-9]{64}$/);
    assert.equal(report.fileSha256, report.sha256);
    assert.equal(typeof report.artifactId, 'string');

    // 产物文件：可读、稳定、带 sha256，并且结构与报告一致。
    const path = join(artifacts, `${String(report.artifactId)}.json`);
    const delivered = await readFile(path, 'utf8');
    const parsed = JSON.parse(delivered) as Record<string, unknown>;
    assert.equal(parsed.schema, 'domain-plugin-report-v1');
    assert.equal(parsed.workflow, 'plugin.compliance-audit.v1');
    assert.equal(parsed.entrySha256, registry.plugins[0]!.manifest.entrySha256);
    const audit = parsed.output as Record<string, unknown>;
    assert.equal(audit.schema, 'compliance-audit-v1');
    assert.equal(audit.passed, false);
    assert.deepEqual(audit.missingClauses, ['数据删除条款']);
    const hits = audit.secretHits as { type: string; line: number; masked: string }[];
    assert.ok(hits.length >= 2, JSON.stringify(hits));
    assert.deepEqual([...new Set(hits.map(hit => hit.type))].sort(),
      ['api-key', 'database-url']);
    // 硬红线：报告与落盘产物都不得出现任何原始密钥片段。
    for (const needle of [secret, 'livep0l1cyPROBE', 's3cr3tPassw0rd', dbUrl]) {
      assert.equal(delivered.includes(needle), false, `产物回显了原始密钥：${needle}`);
    }
    for (const hit of hits) assert.match(hit.masked, /^<redacted:\d+chars>$/);
    assert.equal(typeof audit.summary, 'string');
  } finally {
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('合规审计插件端到端：干净文档 + 条款齐全 → passed:true', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    const registry = await loadDomainPlugins(join(root, 'plugins'));
    const built = buildPluginWorkflows(registry.plugins, { artifactDir: artifacts });
    const input: JsonObject = {
      documentTitle: '合规声明',
      content: '本文件不含任何凭据。\n保密条款：双方均应保密。\n数据删除条款：终止后三十日内删除。',
      requiredClauses: ['保密条款', '数据删除条款'],
    };
    const outputs = await runWorkflow(built, 'plugin.compliance-audit.v1', input, built.capabilities);
    const report = outputs.get('verify')!;
    const path = join(artifacts, `${String(report.artifactId)}.json`);
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { output: Record<string, unknown> };
    assert.equal(parsed.output.passed, true);
    assert.deepEqual(parsed.output.secretHits, []);
    assert.deepEqual(parsed.output.missingClauses, []);
    assert.deepEqual(report.checks instanceof Array, true);
  } finally {
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

async function disposeTmp(folder: string, prefix: string): Promise<void> {
  const base = await realpath(tmpdir());
  const actual = await realpath(folder).catch(() => null);
  if (actual === null) return;
  const inside = actual !== base && actual.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  if (!inside || !basename(actual).startsWith(prefix)) {
    throw new Error(`拒绝清理非本次临时目录：${actual}`);
  }
  await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------------------------------------------------------------------------
// 2. 入口摘要：篡改 1 字节立即 fail-closed（加载时拒载、执行前拒跑）。
// ---------------------------------------------------------------------------

test('入口被篡改 1 字节：加载期拒载，且原因码可分支', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'tamper', workflow: 'plugin.tamper.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE,
    });
    const clean = await loadDomainPlugins(folder);
    assert.equal(clean.plugins.length, 1);
    assert.deepEqual(clean.rejected, []);

    const entry = join(folder, 'tamper', 'run.mjs');
    const original = await readFile(entry, 'utf8');
    await writeFile(entry, original.replace('envelope.payload', 'envelope.payload '), 'utf8');
    assert.equal(await rejectedReason(folder), 'plugin_entry_sha256_mismatch');

    const strict = await loadDomainPlugins(folder, { strict: true }).then(
      () => null, (error: unknown) => error);
    assert.ok(strict instanceof DomainPluginError);
    assert.equal(strict.reason, 'plugin_entry_sha256_mismatch');
  } finally {
    await dispose(folder);
  }
});

test('加载后篡改入口：每次执行前实时核验，拒跑且不启动子进程', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'tamper', workflow: 'plugin.tamper.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.tamper.v1');
    // 先确认未被篡改时能正常跑。
    const ok = await runPluginEntry(plugin, { text: 'hello' }, { pythonw });
    assert.deepEqual(ok.output.seen, { text: 'hello' });

    await writeFile(plugin.entryPath, `${AUDIT_LIKE_SOURCE}\n// tampered\n`, 'utf8');
    await assert.rejects(
      () => runPluginEntry(plugin, { text: 'hello' }, { pythonw }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_entry_sha256_mismatch',
    );
  } finally {
    await dispose(folder);
  }
});

test('LF 归一：CRLF 与 LF 视为同一份插件，逐字节改写仍会被发现', () => {
  const lf = 'export const a = 1;\nexport const b = 2;\n';
  const crlf = lf.replaceAll('\n', '\r\n');
  assert.equal(domainPluginSha256Bytes(Buffer.from(lf)), domainPluginSha256Bytes(Buffer.from(crlf)));
  assert.notEqual(
    domainPluginSha256Bytes(Buffer.from(lf)),
    domainPluginSha256Bytes(Buffer.from(lf.replace('1', '2'))),
  );
});

// ---------------------------------------------------------------------------
// 3. 路径穿越与命名空间冲突：立即拒载。
// ---------------------------------------------------------------------------

test('入口路径穿越（../ 与绝对路径）立即拒载', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'escape', workflow: 'plugin.escape.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, overrides: { entry: '../run.mjs' },
    });
    assert.equal(await rejectedReason(folder), 'plugin_entry_path_invalid');

    await writePlugin(folder, {
      pluginId: 'absolute', workflow: 'plugin.absolute.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, pluginDirName: 'absolute',
      overrides: { entry: 'C:/Windows/System32/evil.mjs' },
    });
    const registry = await loadDomainPlugins(folder);
    assert.deepEqual(
      registry.rejected.filter(item => item.dir === 'absolute').map(item => item.reason),
      ['plugin_entry_path_invalid'],
    );
  } finally {
    await dispose(folder);
  }
});

test('入口经符号链接/目录联接逃出插件目录立即拒载', async (t) => {
  const folder = await tempPluginRoot();
  const outside = await mkdtemp(join(TEMP_ROOT, 'aap-domain-plugin-outside-'));
  try {
    const realEntry = join(outside, 'outside.mjs');
    await writeFile(realEntry, AUDIT_LIKE_SOURCE, 'utf8');
    const dir = join(folder, 'linked');
    await mkdir(dir, { recursive: true });
    // 优先用文件符号链接（POSIX / 开启开发者模式的 Windows）；Windows 无特权时
    // 退回目录联接（junction）——它同样会把入口的真实路径解析到插件目录之外，
    // 对「realpath 围栏」是同一种逃逸方式。
    let entryName = 'run.mjs';
    let kind = 'symlink';
    try {
      const { symlink } = await import('node:fs/promises');
      await symlink(realEntry, join(dir, 'run.mjs'), 'file');
    } catch {
      kind = 'junction';
      try {
        const { symlink } = await import('node:fs/promises');
        await symlink(outside, join(dir, 'escape'), 'junction');
        entryName = 'escape/outside.mjs';
      } catch {
        t.diagnostic('当前环境既不能创建文件符号链接也不能创建目录联接，跳过逃逸场景');
        return;
      }
    }
    const manifest = {
      schema: 'domain-plugin-v1', pluginId: 'linked', workflow: 'plugin.linked.v1',
      title: '符号链接插件', description: '入口经符号链接或目录联接指向插件目录之外。', version: '1.0.0',
      kind: 'readonly-local', entry: entryName,
      entrySha256: lfSha256(AUDIT_LIKE_SOURCE), timeoutMs: 5000, maxOutputBytes: 65536,
      inputFields: [{ name: 'text', type: 'string', required: true }],
    };
    await writeFile(join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    t.diagnostic(`逃逸载体：${kind}`);
    assert.equal(await rejectedReason(folder), 'plugin_symlink_escape');
  } finally {
    await dispose(folder);
    await disposeTmp(outside, 'aap-domain-plugin-outside-');
  }
});

// ---------------------------------------------------------------------------
// 3.5 `plugins/` 在 TCB 内的同时，自有插件目录的正常入口必须能加载
//      （M4 Wave 3B：P1-11 与 `src/plugins/registry.ts` 的唯一跨分支耦合）。
// ---------------------------------------------------------------------------

test('plugins/ 在 TCB 内，但合法插件目录自身的入口正常加载并执行', async (t) => {
  // 1) 红线本身不动：RSI / code-worktree 视角下整个 plugins/ 仍然受保护。
  for (const path of [
    'plugins/',
    'plugins/compliance-audit/run.mjs',
    'plugins/compliance-audit/plugin.json',
    'plugins/any-other/run.mjs',
    'PLUGINS/compliance-audit/run.mjs',
  ]) {
    assert.equal(isTcbProtected(path), true, `${path} 必须持续受 TCB 保护`);
  }

  // 2) 注册中心的判定边界：本插件自身目录之内的普通入口放行。
  assert.equal(pluginEntryTcbProtected('plugins/compliance-audit/run.mjs', 'compliance-audit'), false);
  assert.equal(
    pluginEntryTcbProtected('plugins/compliance-audit/lib/nested/deep.mjs', 'compliance-audit'), false,
  );

  // 3) 任何越界/变形一律 fail-closed（均为 true）。
  for (const [entry, dirName] of [
    // 指向仓库受保护目录
    ['plugins/compliance-audit/src/rsi/policy.ts', 'compliance-audit'],
    ['plugins/compliance-audit/scripts/windows.pyw', 'compliance-audit'],
    ['plugins/compliance-audit/migrations/0001.sql', 'compliance-audit'],
    ['plugins/compliance-audit/package.json', 'compliance-audit'],
    ['plugins/compliance-audit/packages/core/src/index.ts', 'compliance-audit'],
    ['plugins/compliance-audit/apps/uig/src/main.tsx', 'compliance-audit'],
    ['plugins/compliance-audit/harness/general/x.mjs', 'compliance-audit'],
    ['plugins/compliance-audit/.agents/skills/x/SKILL.md', 'compliance-audit'],
    // 指向另一个插件目录
    ['plugins/other-plugin/run.mjs', 'compliance-audit'],
    // 目录名大小写不同 / 是父目录 / 不是 plugins/
    ['plugins/Compliance-Audit/run.mjs', 'compliance-audit'],
    ['plugins/run.mjs', 'compliance-audit'],
    ['plugins/', 'compliance-audit'],
    ['src/plugins/compliance-audit/run.mjs', 'compliance-audit'],
    ['plugins/compliance-audit', 'compliance-audit'],
    // 非法形态
    ['plugins/compliance-audit/../other-plugin/run.mjs', 'compliance-audit'],
    ['plugins\\compliance-audit\\run.mjs', 'compliance-audit'],
    ['/plugins/compliance-audit/run.mjs', 'compliance-audit'],
    ['C:/plugins/compliance-audit/run.mjs', 'compliance-audit'],
    ['plugins/compliance-audit//run.mjs', 'compliance-audit'],
    ['plugins/compliance-audit/./run.mjs', 'compliance-audit'],
  ] as const) {
    assert.equal(pluginEntryTcbProtected(entry, dirName), true, `${entry} @ ${dirName} 必须判为受保护`);
  }

  // 4) 真实仓库插件：加载与执行全链路仍然正常（TCB 判定没有误伤合法入口）。
  const registry = await loadDomainPlugins(join(root, 'plugins'));
  assert.deepEqual(registry.rejected, []);
  const audit = loadedOf(registry, 'plugin.compliance-audit.v1');
  assert.equal(audit.pluginDirName, 'compliance-audit');
  assert.match(audit.entryPath.replaceAll('\\', '/'), /\/plugins\/compliance-audit\/run\.mjs$/);
  if (!windowsSkip) {
    const result = await runPluginEntry(audit, {
      documentTitle: 'TCB 边界回归',
      content: '本文件不含任何凭据。',
      requiredClauses: ['保密条款'],
    }, { pythonw });
    assert.equal(result.output.passed, false, '缺少条款时复算结果应为不通过');
  } else {
    t.diagnostic(windowsSkip);
  }
});

test('插件目录内伪造与仓库顶层同名的子目录（src/scripts/…）一律拒载', async () => {
  const folder = await tempPluginRoot();
  try {
    // 物理上确实落在插件目录内，但相对路径首段伪装成仓库保留命名空间：
    // 必须由 TCB 判据拦下，而不是「在插件目录里就一律放行」。
    for (const [pluginId, entry] of [
      ['fake-src', 'src/evil.mjs'],
      ['fake-scripts', 'scripts/evil.mjs'],
      ['fake-packages', 'packages/evil.mjs'],
      ['fake-migrations', 'migrations/evil.mjs'],
      ['fake-harness', 'harness/evil.mjs'],
    ] as const) {
      const nested = join(folder, pluginId, ...entry.split('/'));
      await mkdir(join(folder, pluginId), { recursive: true });
      await mkdir(join(nested, '..'), { recursive: true });
      await writeFile(nested, AUDIT_LIKE_SOURCE, 'utf8');
      const manifest = {
        schema: 'domain-plugin-v1', pluginId, workflow: `plugin.${pluginId}.v1`,
        title: `${pluginId} 伪装插件`, description: '在插件目录内伪装仓库受保护路径。', version: '1.0.0',
        kind: 'readonly-local', entry,
        entrySha256: lfSha256(AUDIT_LIKE_SOURCE), timeoutMs: 5000, maxOutputBytes: 65536,
        inputFields: [{ name: 'text', type: 'string', required: true }],
      };
      await writeFile(join(folder, pluginId, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      assert.equal(
        await rejectedReason(folder, pluginId), 'plugin_entry_tcb_protected',
        `${entry} 必须被 TCB 判据拦下`,
      );
      await rm(join(folder, pluginId), { recursive: true, force: true });
    }
  } finally {
    await dispose(folder);
  }
});

test('命名空间冲突（local./mv./agent. 与非法前缀）立即拒载', async () => {
  const folder = await tempPluginRoot();
  try {
    for (const [pluginId, workflow] of [
      ['evil', 'local.evil.v1'],
      ['evil', 'mv.evil.v1'],
      ['evil', 'agent.evil.v1'],
      ['evil', 'rsi.evil.v1'],
      ['evil', 'domain-evil.v1'],
    ] as const) {
      await writePlugin(folder, {
        pluginId, workflow, kind: 'readonly-local', runSource: AUDIT_LIKE_SOURCE,
        pluginDirName: pluginId, overrides: { workflow },
      });
      const reason = await rejectedReason(folder, pluginId);
      assert.ok(
        reason === 'plugin_workflow_reserved' || reason === 'plugin_workflow_namespace_mismatch',
        `${workflow} 的拒绝原因异常：${reason}`,
      );
      await rm(join(folder, pluginId), { recursive: true, force: true });
    }
  } finally {
    await dispose(folder);
  }
});

test('工作流与插件 ID 不匹配、目录名与 pluginId 不一致均拒载', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'alpha', workflow: 'plugin.beta.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE,
    });
    assert.equal(await rejectedReason(folder), 'plugin_workflow_namespace_mismatch');

    await writePlugin(folder, {
      pluginId: 'alpha', workflow: 'plugin.alpha.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, pluginDirName: 'renamed',
    });
    const registry = await loadDomainPlugins(folder);
    assert.deepEqual(
      registry.rejected.map(item => [item.dir, item.reason]),
      [['alpha', 'plugin_workflow_namespace_mismatch'], ['renamed', 'plugin_id_directory_mismatch']],
    );
  } finally {
    await dispose(folder);
  }
});

test('重名插件/工作流冲突：后来者被拒绝，合法者保留', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'dup', workflow: 'plugin.dup.v1', kind: 'readonly-local', runSource: AUDIT_LIKE_SOURCE,
    });
    await writePlugin(folder, {
      pluginId: 'dup', workflow: 'plugin.dup.v1', kind: 'readonly-local', runSource: AUDIT_LIKE_SOURCE,
      pluginDirName: 'dup-copy', overrides: { pluginId: 'dup' },
    });
    const registry = await loadDomainPlugins(folder);
    assert.equal(registry.plugins.length, 1);
    assert.equal(registry.rejected.length, 1);
    assert.equal(registry.rejected[0]!.dir, 'dup-copy');
    // 目录名与 pluginId 的校验先触发，这一条本身就是一层冲突防线。
    assert.ok(['plugin_id_directory_mismatch', 'plugin_id_conflict', 'plugin_workflow_conflict']
      .includes(registry.rejected[0]!.reason), registry.rejected[0]!.reason);
  } finally {
    await dispose(folder);
  }
});

// ---------------------------------------------------------------------------
// 4. 环境变量隔离：实测子进程读不到任何平台凭据。
// ---------------------------------------------------------------------------

const ENV_PROBE_SOURCE = `
import { readFile, writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
const envelope = JSON.parse(await readFile(read('--input'), 'utf8'));
const names = [
  'AAP_DATABASE_URL', 'AAP_TEST_DATABASE_URL', 'AAP_RSI_PYTHONW', 'PGPASSWORD', 'PGHOST',
  'PGUSER', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'T3CODE_HOME', 'GIT_TERMINAL_PROMPT', 'NODE_OPTIONS',
];
const seen = Object.fromEntries(names.map(name => [name, process.env[name] === undefined ? null : 'present']));
const output = {
  schema: 'domain-plugin-result-v1',
  output: { seen, envNames: Object.keys(process.env).sort(), cwdName: process.cwd(), pluginId: envelope.pluginId },
};
await writeFile(read('--output'), JSON.stringify(output), { encoding: 'utf8', flag: 'wx' });
`;

test('环境变量隔离：父进程注入的假凭据全部为 undefined', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'envprobe', workflow: 'plugin.envprobe.v1', kind: 'readonly-local',
      runSource: ENV_PROBE_SOURCE,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.envprobe.v1');
    const polluted: Record<string, string> = {
      AAP_DATABASE_URL: 'postgres://leak:leak@127.0.0.1:1/leak',
      AAP_TEST_DATABASE_URL: 'postgres://leak:leak@127.0.0.1:1/leak-test',
      PGPASSWORD: 'pg-leak-password',
      PGHOST: 'leak-host',
      PGUSER: 'leak-user',
      DATABASE_URL: 'postgres://leak:leak@127.0.0.1:1/leak',
      ANTHROPIC_API_KEY: 'sk-ant-leak-000000000000',
      ANTHROPIC_BASE_URL: 'https://leak.invalid',
      OPENAI_API_KEY: 'sk-openai-leak-00000000',
      DEEPSEEK_API_KEY: 'deepseek-leak-000000',
      DEEPSEEK_MODEL: 'deepseek-v4.1-flash',
      T3CODE_HOME: '/leak/home',
      GIT_TERMINAL_PROMPT: '1',
      NODE_OPTIONS: '--require=leak',
      PATH: process.env.PATH ?? '',
      PATHEXT: process.env.PATHEXT ?? '.EXE',
      ComSpec: process.env.ComSpec ?? 'C:/Windows/system32/cmd.exe',
      SystemRoot: process.env.SystemRoot ?? 'C:/Windows',
      WINDIR: process.env.WINDIR ?? 'C:/Windows',
      TEMP: process.env.TEMP ?? tmpdir(),
      TMP: process.env.TMP ?? tmpdir(),
      AAP_RSI_PYTHONW: pythonw,
    };
    const result = await runPluginEntry(plugin, { text: 'probe' }, { pythonw, baseEnv: polluted });
    const seen = result.output.seen as Record<string, string | null>;
    for (const name of Object.keys(polluted)) {
      if (['PATH', 'PATHEXT', 'ComSpec', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'].includes(name)) continue;
      if (name === 'AAP_RSI_PYTHONW') continue;
      assert.equal(seen[name], null, `${name} 泄漏进了插件进程`);
    }
    const envNames = result.output.envNames as string[];
    // Windows 与 POSIX 都会由运行库在**进程创建时**补上几个登录态变量
    // （Windows 实测：HOMEDRIVE/HOMEPATH/USERPROFILE/USERNAME/USERDOMAIN/LOGONSERVER/
    // SYSTEMDRIVE；Windows 10+ 还会补 SYSTEMROOT）。这些由操作系统写入、进程自身
    // 无法拒绝，但它们既不是平台凭据也不是可调用的入口。真正的红线是：平台凭据
    // 与 NODE_OPTIONS/GIT_* 这类「能被用来加载代码、跳转凭据库」的变量一个都不许有。
    const OS_INJECTED = new Set([
      'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'LOGONSERVER', 'SYSTEMDRIVE',
    ]);
    const FORBIDDEN_ENV = /^(?:AAP_|PG|DATABASE_URL$|ANTHROPIC_|OPENAI_|DEEPSEEK_|T3CODE_|GIT_|NODE_OPTIONS$|API_KEY$|.*_KEY$|.*_TOKEN$|.*_SECRET$)/i;
    assert.ok(envNames.length > 0);
    for (const name of envNames) {
      assert.equal(
        PLUGIN_SAFE_ENV_NAMES.has(name.toUpperCase()) || OS_INJECTED.has(name.toUpperCase()),
        true, `插件进程继承了非白名单变量 ${name}`,
      );
      assert.equal(FORBIDDEN_ENV.test(name), false, `插件进程继承了敏感变量 ${name}`);
    }
    // cwd 是隔离临时目录，不是插件发布目录，也不是仓库根。
    const cwd = String(result.output.cwdName);
    assert.equal(cwd.startsWith(tmpdir()), true, `插件 cwd 不在临时根下：${cwd}`);
    assert.notEqual(resolve(cwd), resolve(plugin.dir));
  } finally {
    await dispose(folder);
  }
});

// ---------------------------------------------------------------------------
// 5. 超时强杀：死循环插件被强杀，不留僵尸进程与临时目录。
// ---------------------------------------------------------------------------

// 死循环插件把 pid 写到输入里给的目录（在隔离运行目录之外，因此运行器清理临时目录后
// 仍能读到它），测试用它在强杀后核对「进程确实死了」，而不只是「命令返回了」。
const HANG_SOURCE = `
import { writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
const envelope = JSON.parse(await readFile(read('--input'), 'utf8'));
writeFileSync(join(envelope.payload.text, 'pid'), String(process.pid), 'utf8');
for (;;) { /* 死循环：只能被外部强杀 */ }
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid: number, deadline: number): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < deadline) {
    if (!alive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !alive(pid);
}

test('死循环插件在 timeoutMs 内被强杀，报 plugin_timeout 且不留僵尸与临时目录', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const marker = await mkdtemp(join(TEMP_ROOT, 'aap-domain-plugin-pid-'));
  const before = new Set(await pluginEntries());
  try {
    await writePlugin(folder, {
      pluginId: 'hang', workflow: 'plugin.hang.v1', kind: 'readonly-local',
      runSource: HANG_SOURCE, timeoutMs: 1000,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.hang.v1');
    const started = Date.now();
    await assert.rejects(
      () => runPluginEntry(plugin, { text: marker }, { pythonw }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_timeout',
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20_000, `强杀耗时异常：${elapsed}ms`);

    // 运行器必须真的清理掉它自己创建的隔离目录（本次新增的条目一个都不剩）。
    const leftovers = (await pluginEntries()).filter(name => !before.has(name) && name !== basename(marker));
    assert.deepEqual(leftovers, [], `运行器残留临时目录：${leftovers.join(', ')}`);

    // 插件确实启动过，且强杀后进程必须消失（不留僵尸）。
    const pidText = await readFile(join(marker, 'pid'), 'utf8').catch(() => null);
    assert.ok(pidText !== null, '插件未写入 pid 标记，无法核对强杀效果');
    const pid = Number(pidText);
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(await waitUntilDead(pid, 10_000), true, `插件进程 ${pid} 在强杀后仍然存活`);
  } finally {
    await dispose(folder);
    await rm(marker, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// 6. 外部副作用插件：缺守卫 fail-closed，注入守卫后先审批后执行。
// ---------------------------------------------------------------------------

test('external-action 插件未注入守卫时注册即 fail-closed', async () => {
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    assert.throws(
      () => buildPluginWorkflows([plugin], { artifactDir: artifacts }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'external_action_guard_required',
    );
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('external-action 插件运行期缺 approvalId 直接拒绝，且不会启动插件', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const calls: string[] = [];
    const guard: DomainPluginActionGuard = {
      id: 'test-guard',
      async authorize(context: DomainPluginActionContext) {
        calls.push(`authorize:${context.approvalId}`);
        return { operationKey: `op:${context.claim.stepId}` };
      },
      async settle(context) {
        calls.push(`settle:${context.approvalId}`);
      },
    };
    const built = buildPluginWorkflows([plugin], { artifactDir: artifacts, externalActionGuard: guard });
    // 缺 approvalId 或编号为空/纯空白：派单边直接拒绝，不会生成计划。
    assert.equal(built.workflows[0]!.accepts({ text: 'x' }), false);
    assert.equal(built.workflows[0]!.accepts({ text: 'x', approvalId: '' }), false);
    assert.equal(built.workflows[0]!.accepts({ text: 'x', approvalId: '   ' }), false);
    // 运行期同一条判据再拦一次（计划里的输入才是权威），且不启动插件也不调守卫。
    await assert.rejects(
      () => runWorkflow(built, 'plugin.charge.v1', { text: 'x', approvalId: '   ' }, built.capabilities),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'external_action_guard_required',
    );
    assert.deepEqual(calls, [], '守卫不应在缺少有效 approvalId 时被调用');

    // 带有效审批编号：先 authorize，再执行，最后 settle。
    const outputs = await runWorkflow(
      built, 'plugin.charge.v1', { text: 'x', approvalId: 'appr-001' }, built.capabilities,
    );
    assert.deepEqual(calls, ['authorize:appr-001', 'settle:appr-001']);
    const report = outputs.get('verify')!;
    assert.deepEqual(report.pluginId, 'charge');
    const action = report.checks as unknown as string[];
    assert.ok(action.includes('外部副作用审批与账本守卫'));
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('external-action 插件执行超时：账本按未知交对账，绝不当作「已失败可释放」', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(TMP_ARTIFACT_ROOT, AUTO_ARTIFACT_MARKER));
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: HANG_SOURCE, timeoutMs: 1000,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const settled: string[] = [];
    const guard: DomainPluginActionGuard = {
      id: 'test-guard',
      async authorize(context: DomainPluginActionContext) {
        return { operationKey: `op:${context.claim.stepId}` };
      },
      async settle(_context, result) {
        settled.push(result.status);
      },
    };
    const built = buildPluginWorkflows([plugin], { artifactDir: artifacts, externalActionGuard: guard });
    // 死循环插件写 pid 到 text 指向的目录；这里给临时根即可。
    await assert.rejects(
      () => runWorkflow(built, 'plugin.charge.v1', { text: TMP_ARTIFACT_ROOT, approvalId: 'appr-1' }, built.capabilities),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_timeout',
    );
    assert.deepEqual(settled, ['unknown'], '超时必须以 unknown 交账本对账，不得报 failed');
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, AUTO_ARTIFACT_MARKER);
  }
});

test('external-action 插件必须声明保留字段 approvalId', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [{ name: 'text', type: 'string', required: true }],
    });
    assert.equal(await rejectedReason(folder), 'plugin_approval_field_required');
  } finally {
    await dispose(folder);
  }
});

test('账本守卫适配器：审批/账本未放行即拒绝，未知状态只做只读对账', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const calls: string[] = [];
    const context: DomainPluginActionContext = {
      plugin,
      claim: {
        taskId: randomUUID(), stepId: randomUUID(), key: 'execute',
        capability: 'plugin.charge.v1.execute', version: 1, attempt: 1,
        input: { text: 'x', approvalId: 'appr-9' }, upstreams: {},
      },
      payload: { text: 'x', approvalId: 'appr-9' },
      approvalId: 'appr-9',
      inputSha256: 'a'.repeat(64),
    };
    const request = () => ({
      key: 'op-1', externalRequestId: 'req-1', authorizationId: 'auth-1', subject: 'worker',
      taskId: context.claim.taskId, domain: 'webhook' as const, action: 'webhook.post',
      scope: 'scope', budgetAccount: 'acct', amountMinor: 1, approvalId: 'appr-9', payload: {},
    });
    const blocked = createLedgerDomainPluginActionGuard({
      async reserve() {
        calls.push('reserve');
        return { status: 'blocked_unapproved', operationKey: 'op-1', reason: '审批未通过' };
      },
      executor: {
        async reconcile() {
          calls.push('reconcile');
          return { status: 'succeeded', operationKey: 'op-1' };
        },
      },
      request,
    });
    await assert.rejects(
      () => blocked.authorize(context),
      (error: unknown) => error instanceof DomainPluginError
        && error.reason === 'external_action_blocked'
        && error.message.includes('审批未通过'),
    );
    assert.deepEqual(calls, ['reserve']);

    const allowed = createLedgerDomainPluginActionGuard({
      async reserve() {
        calls.push('reserve-ok');
        return { status: 'reserved', operationKey: 'op-1' };
      },
      executor: {
        async reconcile() {
          calls.push('reconcile');
          return { status: 'succeeded', operationKey: 'op-1' };
        },
      },
      request,
    });
    assert.deepEqual(await allowed.authorize(context), { operationKey: 'op-1' });
    await allowed.settle(context, { status: 'unknown', outputSha256: 'b'.repeat(64) });
    assert.equal(calls.includes('reconcile'), true, '未知状态必须走只读对账');
  } finally {
    await dispose(folder);
  }
});

// ---------------------------------------------------------------------------
// 7. 输入白名单、产物上限与清单严格性（additionalProperties: false）。
// ---------------------------------------------------------------------------

test('输入只接受清单声明字段，额外键与错类型直接拒绝', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'strict', workflow: 'plugin.strict.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'count', type: 'number', required: false },
        { name: 'flags', type: 'string[]', required: false },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.strict.v1');
    assert.deepEqual(validatePluginPayload(plugin.manifest, { text: 'a' }), { text: 'a' });
    for (const [payload, reason] of [
      [{ text: 'a', extra: 1 }, 'plugin_payload_unknown_field'],
      [{}, 'plugin_payload_missing_field'],
      [{ text: 1 }, 'plugin_payload_type_invalid'],
      [{ text: 'a', count: Number.NaN }, 'plugin_payload_type_invalid'],
      [{ text: 'a', flags: [1] }, 'plugin_payload_type_invalid'],
      ['not-an-object', 'plugin_payload_invalid'],
    ] as const) {
      assert.throws(
        () => validatePluginPayload(plugin.manifest, payload),
        (error: unknown) => error instanceof DomainPluginError && error.reason === reason,
        `payload ${JSON.stringify(payload)} 未得到 ${reason}`,
      );
    }
  } finally {
    await dispose(folder);
  }
});

test('声明了 __proto__ 这类原型名时按普通字段处理，绝不改动原型', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'protofield', workflow: 'plugin.protofield.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [{ name: '__proto__', type: 'string', required: true }],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.protofield.v1');
    // 用 JSON.parse 构造，确保 "__proto__" 是自有数据属性而不是 setter 调用。
    const payload = JSON.parse('{"__proto__":"plain"}') as Record<string, unknown>;
    const validated = validatePluginPayload(plugin.manifest, payload);
    assert.deepEqual(Object.keys(validated), ['__proto__']);
    assert.equal(Object.getOwnPropertyDescriptor(validated, '__proto__')?.value, 'plain');
    assert.equal(Object.getPrototypeOf(validated), Object.prototype);
    // 未声明的原型名同样被当成普通多余键拒绝。
    assert.throws(
      () => validatePluginPayload(plugin.manifest, JSON.parse('{"__proto__":"x","constructor":"y"}')),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_payload_unknown_field',
    );
  } finally {
    await dispose(folder);
  }
});

test('清单严格模式：未知顶层字段/越界 timeoutMs/maxOutputBytes 一律拒载', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'shape', workflow: 'plugin.shape.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, overrides: { unexpected: true },
    });
    assert.equal(await rejectedReason(folder), 'plugin_manifest_schema_invalid');
    await rm(join(folder, 'shape'), { recursive: true, force: true });

    await writePlugin(folder, {
      pluginId: 'shape', workflow: 'plugin.shape.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, timeoutMs: 999,
    });
    assert.equal(await rejectedReason(folder), 'plugin_manifest_schema_invalid');
    await rm(join(folder, 'shape'), { recursive: true, force: true });

    await writePlugin(folder, {
      pluginId: 'shape', workflow: 'plugin.shape.v1', kind: 'readonly-local',
      runSource: AUDIT_LIKE_SOURCE, maxOutputBytes: MAX_PLUGIN_OUTPUT_BYTES + 1,
    });
    assert.equal(await rejectedReason(folder), 'plugin_manifest_schema_invalid');
  } finally {
    await dispose(folder);
  }
});

test('产物超过 maxOutputBytes 时拒绝，而不是把大对象塞给上层', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'big', workflow: 'plugin.big.v1', kind: 'readonly-local',
      runSource: `
import { readFile, writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
await readFile(read('--input'), 'utf8');
const output = { schema: 'domain-plugin-result-v1', output: { blob: 'x'.repeat(3000) } };
await writeFile(read('--output'), JSON.stringify(output), { encoding: 'utf8', flag: 'wx' });
`, maxOutputBytes: 1024,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.big.v1');
    await assert.rejects(
      () => runPluginEntry(plugin, { text: 'x' }, { pythonw }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_output_limit_exceeded',
    );
  } finally {
    await dispose(folder);
  }
});

test('插件产物必须严格是 { schema: domain-plugin-result-v1, output: object }', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  try {
    for (const [name, body, reason] of [
      ['junk', '{"schema":"domain-plugin-result-v1","output":{"a":1},"extra":2}', 'plugin_output_invalid_shape'],
      ['wrongschema', '{"schema":"nope","output":{"a":1}}', 'plugin_output_invalid_shape'],
      ['notjson', 'not json', 'plugin_output_invalid_json'],
    ] as const) {
      await writePlugin(folder, {
        pluginId: name, workflow: `plugin.${name}.v1`, kind: 'readonly-local',
        runSource: `
import { writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
await writeFile(read('--output'), ${JSON.stringify(body)}, { encoding: 'utf8', flag: 'wx' });
`,
      });
      const registry = await loadDomainPlugins(folder);
      const plugin = loadedOf(registry, `plugin.${name}.v1`);
      await assert.rejects(
        () => runPluginEntry(plugin, { text: 'x' }, { pythonw }),
        (error: unknown) => error instanceof DomainPluginError && error.reason === reason,
        `${name} 未得到 ${reason}`,
      );
      await rm(join(folder, name), { recursive: true, force: true });
    }
  } finally {
    await dispose(folder);
  }
});

// ---------------------------------------------------------------------------
// 8. 工作流定义：命名空间、步骤结构、Schema 与交付步骤。
// ---------------------------------------------------------------------------

test('插件工作流转成标准 WorkflowDefinition：步骤、Schema、命名空间全部就位', async () => {
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    const registry = await loadDomainPlugins(join(root, 'plugins'));
    const built = buildPluginWorkflows(registry.plugins, { artifactDir: artifacts });
    const target = built.workflows.find(item => item.key === 'plugin.compliance-audit.v1');
    assert.ok(target);
    assert.deepEqual(target.flow.steps.map(step => step.key), ['prepare', 'execute', 'verify']);
    assert.equal(target.flow.deliveryStep, 'verify');
    assert.equal(target.flow.steps.at(-1)!.key, target.flow.deliveryStep);
    for (const step of target.flow.steps) {
      assert.ok(step.capability.startsWith('plugin.compliance-audit.v1.'));
      assert.equal(built.capabilities.has(step.capability), true);
    }
    assert.equal(target.inputSchema.additionalProperties, false);
    assert.deepEqual(target.inputSchema.required, ['documentTitle', 'content', 'requiredClauses']);
    assert.equal((target.inputSchema.properties.requiredClauses as { type: string }).type, 'array');
    assert.equal(target.accepts({ documentTitle: 't', content: 'c', requiredClauses: [] }), true);
    assert.equal(target.accepts({ documentTitle: 't', content: 'c' }), false);
    assert.equal(target.accepts({ documentTitle: 't', content: 'c', requiredClauses: [], x: 1 }), false);
    // 平台内置命名空间不可能被插件占用。
    for (const workflow of built.workflows) {
      assert.match(workflow.key, /^plugin\./);
    }
  } finally {
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('同目录多插件：能力键与工作流键全局唯一，重复注册直接报错', async () => {
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    await writePlugin(folder, {
      pluginId: 'one', workflow: 'plugin.one.v1', kind: 'readonly-local', runSource: AUDIT_LIKE_SOURCE,
    });
    await writePlugin(folder, {
      pluginId: 'two', workflow: 'plugin.two.v2', kind: 'readonly-local', runSource: AUDIT_LIKE_SOURCE,
    });
    const registry = await loadDomainPlugins(folder);
    assert.equal(registry.plugins.length, 2);
    const built = buildPluginWorkflows(registry.plugins, { artifactDir: artifacts });
    assert.equal(built.workflows.length, 2);
    assert.equal(built.capabilities.size, 6);
    assert.throws(
      () => buildPluginWorkflows([registry.plugins[0]!, registry.plugins[0]!], { artifactDir: artifacts }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_workflow_conflict',
    );
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('不存在插件根目录时 fail-closed 报 plugin_root_missing', async () => {
  await assert.rejects(
    () => loadDomainPlugins(join(tmpdir(), `aap-domain-plugin-missing-${randomUUID()}`)),
    (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_root_missing',
  );
});

// ---------------------------------------------------------------------------
// 9. P1-1：超时强杀必须带走整棵进程树（Win32 Job Object）。
//
// 事故形态：插件在超时前派生了孙进程（例如它自己再拉起一个辅助进程）。旧实现
// 走 exec-argv，只杀掉直接子进程，孙进程成为孤儿继续跑——既泄漏资源，也可能
// 继续对外部世界产生影响。这里让插件在死循环前先派生一个长期存活的孙进程，
// 断言超时后**孙进程 PID 也必须消失**，且运行器不残留任何临时目录。
// ---------------------------------------------------------------------------

const GRANDCHILD_SOURCE = `
const { writeFileSync } = require('node:fs');
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

const TREE_HANG_SOURCE = `
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
const envelope = JSON.parse(await readFile(read('--input'), 'utf8'));
const root = envelope.payload.text;
// 派生一个长期存活的孙进程，并把它的 PID 交给测试进程核对。
const grandchild = spawn(process.execPath, [join(root, 'grandchild.cjs'), join(root, 'grandchild.pid')], {
  detached: false, windowsHide: true, stdio: 'ignore',
});
writeFile(join(root, 'plugin.pid'), String(process.pid), 'utf8');
writeFile(join(root, 'child.pid'), String(grandchild.pid), 'utf8');
for (;;) { /* 死循环：只能被外部强杀 */ }
`;

test('超时插件派生的孙进程也随整棵进程树一起消失（Job Object）', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const marker = await mkdtemp(join(TEMP_ROOT, 'aap-domain-plugin-tree-'));
  const before = new Set(await pluginEntries());
  try {
    // 孙进程脚本放在插件目录**之外**的标记目录里：它不属于插件，也不应跑完。
    await writeFile(join(marker, 'grandchild.cjs'), GRANDCHILD_SOURCE, 'utf8');
    await writePlugin(folder, {
      pluginId: 'treehang', workflow: 'plugin.treehang.v1', kind: 'readonly-local',
      runSource: TREE_HANG_SOURCE, timeoutMs: 2000,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.treehang.v1');
    const started = Date.now();
    await assert.rejects(
      () => runPluginEntry(plugin, { text: marker }, { pythonw }),
      (error: unknown) => error instanceof DomainPluginError && error.reason === 'plugin_timeout',
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 40_000, `整树强杀耗时异常：${elapsed}ms`);

    // 运行器必须真的清理掉它自己创建的隔离目录。
    const leftovers = (await pluginEntries()).filter(name => !before.has(name) && name !== basename(marker));
    assert.deepEqual(leftovers, [], `运行器残留临时目录：${leftovers.join(', ')}`);

    // 插件自己、以及它派生的孙进程，都必须在强杀后消失。
    const pluginPid = Number((await readFile(join(marker, 'plugin.pid'), 'utf8')).trim());
    const grandchildPid = Number((await readFile(join(marker, 'child.pid'), 'utf8')).trim());
    assert.ok(Number.isInteger(pluginPid) && pluginPid > 0, '插件未写下自己的 PID');
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, '插件未写下孙进程 PID');
    assert.equal(await waitUntilDead(pluginPid, 10_000), true, `插件进程 ${pluginPid} 在强杀后仍然存活`);
    assert.equal(
      await waitUntilDead(grandchildPid, 10_000), true,
      `孙进程 ${grandchildPid} 在强杀后仍然存活（整棵进程树未被回收）`);
    assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
  } finally {
    // 兜底：断言失败时把可能残活的孙进程收掉，避免污染后续用例。
    for (const name of ['plugin.pid', 'child.pid']) {
      const text = await readFile(join(marker, name), 'utf8').catch(() => null);
      const pid = Number((text ?? '').trim());
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ }
      }
    }
    await dispose(folder);
    await rm(marker, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// 10. P1-8：核验与执行之间不再有 TOCTOU 窗口。
//
// 事故形态：旧实现先按路径算摘要、再按同一路径启动子进程；两者之间文件被改写，
// 跑起来的就是未核验的内容。新实现一次性读入内存、核对摘要，执行的是这份字节
// 在本次运行目录里的只读副本。这里不改写文件，而是直接断言「执行的工作目录里
// 存在只读入口副本，且它的内容与已核验字节一致」——这正是消除窗口的机制。
// ---------------------------------------------------------------------------

test('执行的是已核验字节的只读副本，运行目录里不留可写原路径', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const marker = await mkdtemp(join(TEMP_ROOT, 'aap-domain-plugin-copy-'));
  const before = new Set(await pluginEntries());
  try {
    // 插件把自己的 argv[1]（入口路径）、内容摘要与权限回写出来，供测试核对。
    const introspect = `
import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
const envelope = JSON.parse(await readFile(read('--input'), 'utf8'));
const self = await readFile(process.argv[1]);
const info = await stat(process.argv[1]);
const output = {
  schema: 'domain-plugin-result-v1',
  output: {
    entryArg: process.argv[1],
    cwd: process.cwd(),
    sha256: createHash('sha256').update(self).digest('hex'),
    writable: (info.mode & 0o200) !== 0,
    marker: envelope.payload.text,
  },
};
await writeFile(read('--output'), JSON.stringify(output), { encoding: 'utf8', flag: 'wx' });
`;
    await writePlugin(folder, {
      pluginId: 'copied', workflow: 'plugin.copied.v1', kind: 'readonly-local',
      runSource: introspect,
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.copied.v1');
    const result = await runPluginEntry(plugin, { text: marker }, { pythonw });

    const entryArg = String(result.output.entryArg);
    const cwd = String(result.output.cwd);
    // 执行的是运行目录里的副本，而不是插件发布目录里的原文件。
    assert.notEqual(resolve(entryArg), resolve(plugin.entryPath), '不得直接执行插件发布目录里的原文件');
    assert.equal(entryArg.startsWith(tmpdir()), true, `入口副本不在临时根下：${entryArg}`);
    assert.equal(cwd.startsWith(tmpdir()), true, `cwd 不在临时根下：${cwd}`);
    // 副本内容与已核验的入口字节逐字节一致：插件自算的原始 SHA-256 必须等于源码字节，
    // 而 LF 归一口径的摘要又必须等于清单声明的摘要（两者同时成立才说明没被改写）。
    assert.equal(
      result.output.sha256,
      createHash('sha256').update(introspect, 'utf8').digest('hex'),
      '插件实际执行的字节必须正是本次读入内存并核验过的那一份');
    assert.equal(domainPluginSha256Bytes(await readFile(plugin.entryPath)), plugin.manifest.entrySha256);
    assert.equal(result.entrySha256, plugin.manifest.entrySha256);
    // 只读权限（0o444）：平台运行期不会再写它，插件也不该能改。
    if (process.platform !== 'win32') {
      assert.equal(result.output.writable, false, '入口副本必须是只读');
    }
    // 插件发布目录里的原文件未被改动。
    assert.equal(lfSha256(await readFile(plugin.entryPath, 'utf8')), plugin.manifest.entrySha256);

    // 运行目录被清理干净。
    const leftovers = (await pluginEntries()).filter(name => !before.has(name) && name !== basename(marker));
    assert.deepEqual(leftovers, [], `运行器残留临时目录：${leftovers.join(', ')}`);
  } finally {
    await dispose(folder);
    await rm(marker, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// 11. P1-2：授权阶段绝不触发真实外部 dispatch。
//
// 事故形态：`authorize` 直接调 `executor.execute`，而它内部会真的发出外部请求，
// 随后插件自己也执行一次 → 同一笔外部动作被发了两次。授权阶段只允许审批门禁 +
// 账本预留；这里把适配器的 dispatch 计数钉在 0。
// ---------------------------------------------------------------------------

test('authorize 只做审批与账本预留，绝不调用外部 adapter.dispatch', async () => {
  const folder = await tempPluginRoot();
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const context: DomainPluginActionContext = {
      plugin,
      claim: {
        taskId: randomUUID(), stepId: randomUUID(), key: 'execute',
        capability: 'plugin.charge.v1.execute', version: 1, attempt: 1,
        input: { text: 'x', approvalId: 'appr-2' }, upstreams: {},
      },
      payload: { text: 'x', approvalId: 'appr-2' },
      approvalId: 'appr-2',
      inputSha256: 'c'.repeat(64),
    };
    const request = () => ({
      key: 'op-2', externalRequestId: 'req-2', authorizationId: 'auth-2', subject: 'worker',
      taskId: context.claim.taskId, domain: 'acp' as const, action: 'acp.settle-payment',
      scope: 'scope', budgetAccount: 'acct', amountMinor: 5, approvalId: 'appr-2', payload: {},
    });
    // 真实形态的适配器替身：dispatch 一被调用就留下计数。
    let adapterDispatchCount = 0;
    let approvalGateChecks = 0;
    let reserveCalls = 0;
    const guard = createLedgerDomainPluginActionGuard({
      async reserve() {
        // 真实实现里这里是 createGuardedExternalExecutor 的「审批门禁 + PgLedger.reserve」
        // 部分；这里只核对调用路径，不重复实现账本。
        reserveCalls += 1;
        approvalGateChecks += 1;
        return { status: 'reserved', operationKey: 'op-2' };
      },
      executor: {
        // 若授权阶段走到了执行器，它会先 dispatch——必须永不发生。
        async reconcile() {
          adapterDispatchCount += 1;
          return { status: 'succeeded', operationKey: 'op-2' };
        },
      },
      request,
    });
    const authorized = await guard.authorize(context);
    assert.deepEqual(authorized, { operationKey: 'op-2' });
    assert.equal(reserveCalls, 1, '授权阶段必须走一次账本预留');
    assert.equal(approvalGateChecks, 1, '授权阶段必须先过审批门禁');
    assert.equal(adapterDispatchCount, 0, '授权阶段绝不得调用外部 adapter.dispatch');

    // 插件执行成功之后才进入收敛，此时也绝不重发：没有回执编号时走只读对账。
    await guard.settle(context, { status: 'succeeded', outputSha256: 'd'.repeat(64) });
    assert.equal(adapterDispatchCount, 1, '成功收敛在缺少真实回执时只能走只读对账');
  } finally {
    await dispose(folder);
  }
});

// ---------------------------------------------------------------------------
// 12. P1-10：插件外部动作已成功、账本收敛失败时，不得让步骤抛错进入重试。
//
// 事故形态：`settle` 抛错 → 步骤失败 → 队列重试 → 再次 authorize 并重跑插件，
// 同一笔外部动作被真实地又发一次。正确行为是把收敛异常如实记在回执里
// （`settled: false` / `settleStatus: 'unsettled'` / `settleError`）交给对账，
// 步骤本身照常成功。
// ---------------------------------------------------------------------------

test('settle 失败时执行步骤照常成功，并把未收敛状态如实写进回执', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: AUDIT_LIKE_SOURCE,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const calls: string[] = [];
    const guard: DomainPluginActionGuard = {
      id: 'test-guard',
      async authorize(context: DomainPluginActionContext) {
        calls.push(`authorize:${context.approvalId}`);
        return { operationKey: `op:${context.claim.stepId}` };
      },
      async settle(_context, result) {
        calls.push(`settle:${result.status}`);
        throw new Error('账本暂时不可用');
      },
    };
    const built = buildPluginWorkflows([plugin], { artifactDir: artifacts, externalActionGuard: guard });
    // 关键：runWorkflow 会在任何一步抛错时直接失败；这里必须完整跑到 verify。
    const outputs = await runWorkflow(
      built, 'plugin.charge.v1', { text: 'x', approvalId: 'appr-3' }, built.capabilities,
    );
    assert.deepEqual(calls, ['authorize:appr-3', 'settle:succeeded'], '只授权、只收敛一次，绝不因收敛失败重跑');
    const executed = outputs.get('execute')!;
    const action = executed.action as Record<string, unknown>;
    assert.equal(action.approvalId, 'appr-3');
    assert.equal(action.status, 'authorized');
    assert.equal(action.settled, false, '收敛失败必须如实标记为未结算');
    assert.equal(action.settleStatus, 'unsettled');
    assert.match(String(action.settleError), /账本暂时不可用/);
    // 产物链路不受影响：verify 仍写出可验回执，落盘产物里带上外部动作上下文。
    const report = outputs.get('verify')!;
    assert.equal(report.workflow, 'plugin.charge.v1');
    const delivered = JSON.parse(
      await readFile(join(artifacts, `${String(report.artifactId)}.json`), 'utf8'),
    ) as { action?: Record<string, unknown> };
    assert.equal(delivered.action?.settleStatus, 'unsettled');
    assert.equal(delivered.action?.settled, false);
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});

test('settle 成功时回执标记 settled，并带上插件返回的真实回执编号', async (t) => {
  if (windowsSkip) return t.skip(windowsSkip);
  const folder = await tempPluginRoot();
  const artifacts = await mkdtemp(join(tmpdir(), 'aap-domain-artifacts-'));
  try {
    // 这个插件产物里带 receiptId，模拟真实外部系统返回的回执编号。
    const withReceipt = `
import { readFile, writeFile } from 'node:fs/promises';
const args = process.argv.slice(2);
const read = flag => args[args.indexOf(flag) + 1];
await readFile(read('--input'), 'utf8');
const output = { schema: 'domain-plugin-result-v1', output: { receiptId: 'ext-receipt-42', ok: true } };
await writeFile(read('--output'), JSON.stringify(output), { encoding: 'utf8', flag: 'wx' });
`;
    await writePlugin(folder, {
      pluginId: 'charge', workflow: 'plugin.charge.v1', kind: 'external-action',
      runSource: withReceipt,
      inputFields: [
        { name: 'text', type: 'string', required: true },
        { name: 'approvalId', type: 'string', required: true },
      ],
    });
    const registry = await loadDomainPlugins(folder);
    const plugin = loadedOf(registry, 'plugin.charge.v1');
    const settled: { receiptId?: string; outputSha256: string }[] = [];
    const guard: DomainPluginActionGuard = {
      id: 'test-guard',
      async authorize() {
        return { operationKey: 'op-42' };
      },
      async settle(_context, result) {
        settled.push({ ...result });
      },
    };
    const built = buildPluginWorkflows([plugin], { artifactDir: artifacts, externalActionGuard: guard });
    const outputs = await runWorkflow(
      built, 'plugin.charge.v1', { text: 'x', approvalId: 'appr-4' }, built.capabilities,
    );
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.receiptId, 'ext-receipt-42', '回执编号必须来自插件返回的真实值');
    const action = outputs.get('execute')!.action as Record<string, unknown>;
    assert.equal(action.settled, true);
    assert.equal(action.settleStatus, 'settled');
    assert.equal(action.settleError, undefined);
  } finally {
    await dispose(folder);
    await disposeTmp(artifacts, 'aap-domain-artifacts-');
  }
});
