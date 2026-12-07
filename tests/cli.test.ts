import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertAllowedFlags,
  CliUsageError,
  flagBool,
  flagEnum,
  flagNonNegativeInt,
  parseArgv,
} from '../src/cli/args.ts';
import { EXIT_OK, EXIT_USAGE, renderTable } from '../src/cli/format.ts';
import { runCli } from '../src/cli/index.ts';

function createCapture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk: string) { out += chunk; } },
    stderr: { write(chunk: string) { err += chunk; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('parseArgv：正确区分位置参数、键值选项、布尔标志与 -- 终止扫描', () => {
  const parsed = parseArgv([
    'recipe', 'save', 'daily-sync',
    '--domain', 'browser',
    '--steps=[]',
    '--json',
    '--force',
    '-h',
  ]);
  assert.deepEqual(parsed.positionals, ['recipe', 'save', 'daily-sync']);
  assert.equal(parsed.flags.domain, 'browser');
  assert.equal(parsed.flags.steps, '[]');
  assert.equal(parsed.flags.json, true);
  assert.equal(parsed.flags.force, true);
  assert.equal(parsed.flags.help, true);
  assert.equal(flagBool(parsed, 'force'), true);
  assert.equal(flagBool(parseArgv(['--dry-run=false']), 'dry-run', true), false);
});

test('flagNonNegativeInt：缺省返回 undefined、接受 0 与上界、拒绝负数/小数/越界/非数字', () => {
  assert.equal(flagNonNegativeInt(parseArgv([]), 'limit'), undefined);
  assert.equal(flagNonNegativeInt(parseArgv(['--limit', '0']), 'limit', { max: 10 }), 0);
  assert.equal(flagNonNegativeInt(parseArgv(['--limit', '10']), 'limit', { max: 10 }), 10);
  for (const bad of ['-1', '1.5', '11', 'abc', '']) {
    assert.throws(
      () => flagNonNegativeInt(parseArgv(['--limit', bad]), 'limit', { max: 10 }),
      CliUsageError,
    );
  }
});

test('flagEnum：可选枚举缺省放行、越界即用法错误', () => {
  const allowed = ['browser', 'desktop'] as const;
  assert.equal(flagEnum(parseArgv([]), 'domain', allowed), undefined);
  assert.equal(flagEnum(parseArgv(['--domain', 'browser']), 'domain', allowed), 'browser');
  assert.throws(() => flagEnum(parseArgv(['--domain', 'mobile']), 'domain', allowed), CliUsageError);
});

test('renderTable：单元格内换行与制表符归一化为单空格，保持单行对齐', () => {
  const table = renderTable(['列A', '列B'], [['line1\nline2', 'a\tb']]);
  const lines = table.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[2]!, /line1 line2/);
  assert.match(lines[2]!, /a b/);
});

test('runCli：--help、无参数与命令域级 --help 返回 0 并展示精简外骨骼命令域', async () => {
  const io = createCapture();
  const code = await runCli(['--help', '--json'], { stdout: io.stdout, stderr: io.stderr });
  assert.equal(code, EXIT_OK, io.err);
  const body = JSON.parse(io.out) as { ok: boolean; domains: string[]; usage: string };
  assert.equal(body.ok, true);
  assert.deepEqual(body.domains, ['mcp', 'doctor', 'update', 'recipe', 'trace', 'version']);

  const domainIo = createCapture();
  const domainCode = await runCli(['recipe', '--help'], { stdout: domainIo.stdout, stderr: domainIo.stderr });
  assert.equal(domainCode, EXIT_OK, domainIo.err);
  assert.match(domainIo.out, /aap recipe/);
});

test('runCli：未知命令域统一返回 exit 2 并输出结构化 JSON 错误', async () => {
  const io = createCapture();
  const code = await runCli(['unknown-domain', '--json'], { stdout: io.stdout, stderr: io.stderr });
  assert.equal(code, EXIT_USAGE);
  const parsed = JSON.parse(io.err) as { ok: boolean; kind: string; message: string };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.kind, 'usage_error');
  assert.match(parsed.message, /未知命令域/);
});

test('runCli：aap mcp list --json 发现统一 Hub(aap) 及 Browser/Computer MCP', async () => {
  const io = createCapture();
  const code = await runCli(['mcp', 'list', '--json'], { stdout: io.stdout, stderr: io.stderr });
  assert.equal(code, EXIT_OK, io.err);
  const data = JSON.parse(io.out) as { servers: Array<{ name: string; supported: boolean }> };
  assert.ok(data.servers.some(s => s.name === 'aap' && s.supported));
  assert.ok(data.servers.some(s => s.name === 'aap_browser_use' && s.supported));
  const expectedDesktopSupported = process.platform === 'darwin' || process.platform === 'win32';
  assert.ok(data.servers.some(s => s.name === 'aap_computer_use' && s.supported === expectedDesktopSupported));
});

test('runCli：aap recipe 增查删与策略查询走单文件 SQLite 状态内核', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aap-cli-recipe-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: dataDir };

  const saveIo = createCapture();
  const saveCode = await runCli(
    ['recipe', 'save', 'smoke-flow', '--domain', 'desktop', '--steps', '[{"type":"sleep","ms":10}]', '--description', '冒烟配方', '--json'],
    { env, stdout: saveIo.stdout, stderr: saveIo.stderr },
  );
  assert.equal(saveCode, EXIT_OK, saveIo.err);
  assert.equal(JSON.parse(saveIo.out).recipe.name, 'smoke-flow');

  const showIo = createCapture();
  const showCode = await runCli(['recipe', 'show', 'smoke-flow', '--json'], { env, stdout: showIo.stdout, stderr: showIo.stderr });
  assert.equal(showCode, EXIT_OK, showIo.err);
  assert.equal(JSON.parse(showIo.out).recipe.domain, 'desktop');

  const policiesIo = createCapture();
  const policiesCode = await runCli(['recipe', 'policies', '--json'], { env, stdout: policiesIo.stdout, stderr: policiesIo.stderr });
  assert.equal(policiesCode, EXIT_OK, policiesIo.err);
  assert.ok(JSON.parse(policiesIo.out).policies.length >= 2);

  const rmIo = createCapture();
  const rmCode = await runCli(['recipe', 'remove', 'smoke-flow', '--json'], { env, stdout: rmIo.stdout, stderr: rmIo.stderr });
  assert.equal(rmCode, EXIT_OK, rmIo.err);
  assert.equal(JSON.parse(rmIo.out).deleted, true);

  // 验证 JIT 过滤与 prune --dry-run
  const bSave = createCapture();
  assert.equal(await runCli(
    ['recipe', 'save', 'erp-flow', '--domain', 'browser', '--steps', '[{"op":"goto","url":"https://erp.test/orders"},{"op":"read","selector":"h1"}]', '--json'],
    { env, stdout: bSave.stdout, stderr: bSave.stderr },
  ), EXIT_OK, bSave.err);

  const listIo = createCapture();
  assert.equal(await runCli(['recipe', 'list', '--origin', 'https://erp.test/orders/1', '--json'], { env, stdout: listIo.stdout, stderr: listIo.stderr }), EXIT_OK, listIo.err);
  const listed = JSON.parse(listIo.out) as { recipes: Array<{ name: string; healthScore: number }> };
  assert.deepEqual(listed.recipes.map(r => r.name), ['erp-flow']);
  assert.equal(typeof listed.recipes[0].healthScore, 'number');

  const pruneIo = createCapture();
  assert.equal(await runCli(['recipe', 'prune', '--dry-run', '--json'], { env, stdout: pruneIo.stdout, stderr: pruneIo.stderr }), EXIT_OK, pruneIo.err);
  const pruned = JSON.parse(pruneIo.out) as { ok: boolean; dryRun: boolean; activeCount: number };
  assert.equal(pruned.ok, true);
  assert.equal(pruned.dryRun, true);
  assert.equal(pruned.activeCount, 1);

  // 验证 compile-from-trace --dry-run 允许省略 --name 且不写 aap.db；缺失文件显式报 ENOENT
  const traceDir = join(dataDir, 'mcp', 'computer_use', 'traces');
  await mkdir(traceDir, { recursive: true });
  await writeFile(
    join(traceDir, 'cu_dryrun_001.jsonl'),
    [
      JSON.stringify({ ts: new Date().toISOString(), event: 'trace_started', domain: 'desktop', tool: 'desktop_batch' }),
      JSON.stringify({ ts: new Date().toISOString(), event: 'batch_step', step: 1, action: 'ax_press', elementId: 'e1', appName: 'Calculator', ok: true }),
    ].join('\n') + '\n',
    'utf8',
  );
  const dryIo = createCapture();
  assert.equal(
    await runCli(['recipe', 'compile-from-trace', 'cu_dryrun_001', '--domain', 'desktop', '--dry-run', '--json'], { env, stdout: dryIo.stdout, stderr: dryIo.stderr }),
    EXIT_OK,
    dryIo.err,
  );
  const dryRes = JSON.parse(dryIo.out) as { ok: boolean; dryRun: boolean; extractedSteps: number };
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.extractedSteps, 1);

  // 未写入 aap.db，列表仍只有 erp-flow
  const afterDryList = createCapture();
  assert.equal(await runCli(['recipe', 'list', '--json'], { env, stdout: afterDryList.stdout, stderr: afterDryList.stderr }), EXIT_OK, afterDryList.err);
  assert.deepEqual((JSON.parse(afterDryList.out) as { recipes: Array<{ name: string }> }).recipes.map(r => r.name), ['erp-flow']);

  // 缺失 Trace 文件显式报 ENOENT
  const enoentIo = createCapture();
  assert.equal(
    await runCli(['recipe', 'compile-from-trace', 'cu_missing_999', '--domain', 'desktop', '--dry-run', '--json'], { env, stdout: enoentIo.stdout, stderr: enoentIo.stderr }),
    EXIT_USAGE,
  );
  assert.match(enoentIo.err, /ENOENT/);

  // 未知选项拦截
  const badRecipeFlag = createCapture();
  assert.equal(await runCli(['recipe', 'list', '--bogus', '--json'], { env, stdout: badRecipeFlag.stdout, stderr: badRecipeFlag.stderr }), EXIT_USAGE);
});

test('BOOLEAN_FLAGS 完整覆盖 --tree/--events/--merge/--reject/--include-localhost 且不吞掉后续位置参数', () => {
  const showParsed = parseArgv(['trace', 'show', '--events', '--tree', 'cu_12345678']);
  assert.deepEqual(showParsed.positionals, ['trace', 'show', 'cu_12345678']);
  assert.equal(showParsed.flags.events, true);
  assert.equal(showParsed.flags.tree, true);

  const approveParsed = parseArgv(['recipe', 'approve', '--reject', 'apr_12345678']);
  assert.deepEqual(approveParsed.positionals, ['recipe', 'approve', 'apr_12345678']);
  assert.equal(approveParsed.flags.reject, true);

  const mergeParsed = parseArgv(['recipe', 'compile-from-trace', '--merge', 'cu_12345678', '--name', 'r1']);
  assert.deepEqual(mergeParsed.positionals, ['recipe', 'compile-from-trace', 'cu_12345678']);
  assert.equal(mergeParsed.flags.merge, true);

  const locParsed = parseArgv(['trace', 'analyze', '--include-localhost', 'extra']);
  assert.deepEqual(locParsed.positionals, ['trace', 'analyze', 'extra']);
  assert.equal(locParsed.flags['include-localhost'], true);

  const disParsed = parseArgv(['recipe', 'policy-set', '--disable', 'custom:rule']);
  assert.deepEqual(disParsed.positionals, ['recipe', 'policy-set', 'custom:rule']);
  assert.equal(disParsed.flags.disable, true);

  assert.throws(() => assertAllowedFlags(parseArgv(['--unknown']), ['limit'], 'test'), CliUsageError);
});

test('aap recipe policy-set / policies --all / approve(grantScope) / reconcile 端到端可用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-cli-policy-'));
  const env: NodeJS.ProcessEnv = { ...process.env, AAP_DATA_DIR: dir };
  try {
    // 1. 新增自定义策略规则并验证在 policies 列表中可见
    const setIo = createCapture();
    assert.equal(
      await runCli([
        'recipe', 'policy-set', 'custom:transfer', '--domain', 'browser',
        '--pattern', '转账|wire transfer', '--action', 'require_human_approval',
        '--risk', 'critical', '--description', '大额转账点位确认', '--json',
      ], { env, stdout: setIo.stdout, stderr: setIo.stderr }),
      EXIT_OK,
      setIo.err,
    );
    assert.equal((JSON.parse(setIo.out) as { ok: boolean }).ok, true);

    // 2. 禁用该规则后：默认 policies 隐藏，--all 可见
    const disableIo = createCapture();
    assert.equal(
      await runCli(['recipe', 'policy-set', 'custom:transfer', '--disable', '--json'], { env, stdout: disableIo.stdout, stderr: disableIo.stderr }),
      EXIT_OK,
      disableIo.err,
    );
    const activeIo = createCapture();
    await runCli(['recipe', 'policies', '--domain', 'browser', '--json'], { env, stdout: activeIo.stdout, stderr: activeIo.stderr });
    assert.equal((JSON.parse(activeIo.out) as { policies: Array<{ ruleId: string }> }).policies.some(p => p.ruleId === 'custom:transfer'), false);
    const allIo = createCapture();
    await runCli(['recipe', 'policies', '--domain', 'browser', '--all', '--json'], { env, stdout: allIo.stdout, stderr: allIo.stderr });
    assert.equal((JSON.parse(allIo.out) as { policies: Array<{ ruleId: string; enabled: boolean }> }).policies.find(p => p.ruleId === 'custom:transfer')?.enabled, false);

    // 3. 删除该规则
    const rmIo = createCapture();
    assert.equal(
      await runCli(['recipe', 'policy-set', 'custom:transfer', '--remove', '--json'], { env, stdout: rmIo.stdout, stderr: rmIo.stderr }),
      EXIT_OK,
      rmIo.err,
    );
    assert.equal((JSON.parse(rmIo.out) as { deleted: boolean }).deleted, true);

    // 4. 审批带 grantScope 的票据并展示授权点位摘要 + 人工终端 reconcile 确认不确定写终态
    const { loadSharedModule } = await import('../src/cli/shared-loader.ts');
    const stateMod = await loadSharedModule<{
      openStateKernel(opts: { env: NodeJS.ProcessEnv }): {
        issueApproval(opts: Record<string, unknown>): { approvalId: string };
        upsertOperation(opts: Record<string, unknown>): Record<string, unknown>;
        close(): void;
      };
    }>('state-kernel.mjs', env);
    const kernel = stateMod.openStateKernel({ env });
    let ticketId = '';
    try {
      const ticket = kernel.issueApproval({
        operationId: 'op-cli-reconcile-1',
        kind: 'dry_run_guard',
        actionSummary: 'Pay order',
        grantScope: { allowedWrites: [{ method: 'POST', origin: 'https://shop.test', pathname: '/api/pay', bodyKeys: ['amount'], maxCount: 1 }] },
        requireHumanChannel: true,
      });
      ticketId = ticket.approvalId;
      kernel.upsertOperation({ operationId: 'op-cli-reconcile-1', domain: 'browser', target: 'https://shop.test', state: 'dispatching', effect: 'unknown' });
    } finally {
      kernel.close();
    }
    const aprIo = createCapture();
    assert.equal(await runCli(['recipe', 'approve', ticketId], { env, stdout: aprIo.stdout, stderr: aprIo.stderr }), EXIT_OK, aprIo.err);
    assert.match(aprIo.out, /POST https:\/\/shop\.test\/api\/pay/);

    const recIo = createCapture();
    assert.equal(
      await runCli(['recipe', 'reconcile', 'op-cli-reconcile-1', '--effect', 'applied', '--json'], { env, stdout: recIo.stdout, stderr: recIo.stderr }),
      EXIT_OK,
      recIo.err,
    );
    assert.equal((JSON.parse(recIo.out) as { operation: { effect: string } }).operation.effect, 'applied');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
