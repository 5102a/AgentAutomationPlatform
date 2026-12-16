import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAapDataDir, resolveBrowserConfigPath, resolveComputerConfigPath, resolveUpdateHome } from '../aap-home.ts';
import { assertAllowedFlags, flagBool, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  loadSharedModule,
  type ArtifactGcModule,
  type CrossProcessLeaseModule,
  type GatewayAuthModule,
  type StateKernelModule,
} from '../shared-loader.ts';
import {
  collectLocalVersions,
  readJsonSafe,
  resolveGitHubRepo,
  resolveGitHubTokenCandidates,
  triggerExtensionReloads,
} from '../update-engine.ts';

export interface DoctorCheckItem {
  readonly id: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly summary: string;
  readonly detail?: string;
  readonly fixHint?: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly fixed: readonly string[];
  readonly checks: readonly DoctorCheckItem[];
}

async function fileExists(target: string): Promise<boolean> {
  return access(target).then(() => true, () => false);
}

export async function runDoctorChecks(
  env: NodeJS.ProcessEnv = process.env,
  { fix = false, gc = false, dryRun = false }: { readonly fix?: boolean; readonly gc?: boolean; readonly dryRun?: boolean } = {},
): Promise<DoctorReport> {
  const runGc = Boolean(gc || fix);
  const checks: DoctorCheckItem[] = [];
  const fixed: string[] = [];
  const updateHome = resolveUpdateHome(env);
  const local = await collectLocalVersions({ updateHome, env });

  // 1. Node 版本检查
  const nodeVer = process.versions.node;
  const [major = 0, minor = 0] = nodeVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  checks.push({
    id: 'node',
    status: nodeOk ? 'ok' : 'fail',
    summary: `Node v${nodeVer}`,
    ...(nodeOk ? {} : { fixHint: '需要 Node >=22.18.0（支持原生 node:sqlite 与内置 TS 执行）' }),
  });

  // 2. CLI 独立垫片与激活快照
  const shimPath = join(updateHome, 'bin', process.platform === 'win32' ? 'aap.cmd' : 'aap');
  const shimReady = await fileExists(shimPath);
  checks.push({
    id: 'cli-shim',
    status: shimReady && local.activeUpdate ? 'ok' : 'warn',
    summary: local.activeUpdate
      ? `${local.activeUpdate.release} (${shimReady ? '独立垫片就绪' : '缺少垫片'})`
      : `仅源码态 (v${local.cli.version})`,
    detail: shimPath,
    ...(shimReady ? {} : { fixHint: '运行 aap update --client all 生成独立 CLI 垫片' }),
  });

  // 3. MCP 固定 current 指针与 Supervisor / Hub 热重载入口
  const currentMcpDir = join(updateHome, 'current', 'mcp');
  const supervisorFile = join(currentMcpDir, 'supervisor.mjs');
  const catalogFile = join(currentMcpDir, 'catalog.mjs');
  const hubFile = join(currentMcpDir, 'hub.mjs');
  const genFile = join(currentMcpDir, '.generation');
  const hasCurrentMcp = await fileExists(supervisorFile) && await fileExists(catalogFile) && await fileExists(hubFile);
  let discoveredCount = 0;
  let discoveredNames: string[] = [];
  if (hasCurrentMcp) {
    try {
      const catalog = await import(`${pathToFileURL(catalogFile).href}?doctor=${Date.now()}`) as {
        list(): Promise<Array<{ name: string; version: string; supported: boolean; defaultInstall?: boolean }>>;
        install(servers: readonly unknown[], client: string | undefined, envObj: NodeJS.ProcessEnv): Promise<unknown>;
      };
      const servers = (await catalog.list()).filter(s => s.supported && s.defaultInstall !== false);
      discoveredCount = servers.length;
      discoveredNames = servers.map(s => `${s.name}@${s.version}`);
      if (fix && !dryRun && servers.length > 0) {
        await catalog.install(servers, 'all', env).then(
          () => fixed.push('已刷新全部 AI 客户端 MCP 配置至 Supervisor 固定入口'),
          err => checks.push({ id: 'mcp-client-fix', status: 'warn', summary: `刷新客户端 MCP 配置失败：${err instanceof Error ? err.message : String(err)}` }),
        );
      }
    } catch {
      discoveredCount = 0;
    }
  }
  const hasGen = await fileExists(genFile);
  checks.push({
    id: 'mcp-current',
    status: hasCurrentMcp && discoveredCount > 0 && hasGen ? 'ok' : 'warn',
    summary: hasCurrentMcp && discoveredCount > 0
      ? `${discoveredCount} 个 MCP 就绪 (${discoveredNames.join(', ')})`
      : '尚未建立固定 updates/current/mcp 热重载指针',
    detail: currentMcpDir,
    ...(hasCurrentMcp && discoveredCount > 0
      ? {}
      : { fixHint: '运行 aap update --client all 初始化固定 MCP 热重载入口' }),
  });

  // 4. Native Messaging Host 固定路径检查
  const browserConfigPath = resolveBrowserConfigPath(env);
  const launcherFile = join(dirname(browserConfigPath), 'stagehand-native-host', 'launcher.txt');
  const launcherText = await readFile(launcherFile, 'utf8').catch(() => '');
  const expectedCurrentPrefix = join(updateHome, 'current', 'mcp', 'browser_task');
  const nativePinned = Boolean(
    launcherText && (process.platform === 'win32'
      ? launcherText.toLowerCase().includes(expectedCurrentPrefix.toLowerCase())
      : launcherText.includes(expectedCurrentPrefix)),
  );
  checks.push({
    id: 'native-host',
    status: !launcherText ? 'warn' : nativePinned ? 'ok' : 'warn',
    summary: !launcherText
      ? '尚未注册 Chrome Native Host'
      : nativePinned
        ? '已固定指向 updates/current/mcp/browser_task'
        : '已注册但仍指向具体快照/源码路径',
    detail: launcherFile,
    ...(nativePinned ? {} : { fixHint: '运行 aap update --only native-host --force 切换至固定路径' }),
  });

  // 5. Chrome 扩展版本与在线 /ready 探测
  const extVer = local.extension.stagehand.installedVersion;
  const browserConfig = await readJsonSafe<{
    gatewayUrl?: string;
    browserProviders?: Array<{ name: string; enabled?: boolean; transport?: string }>;
  }>(browserConfigPath);
  const nativeProviders = (browserConfig?.browserProviders ?? []).filter(
    p => p.enabled !== false && p.transport === 'stagehand-native',
  );
  const onlineProviders: string[] = [];
  for (const provider of nativeProviders) {
    const prefix = join(dirname(browserConfigPath), `stagehand-native-${provider.name}`);
    const pairing = await readJsonSafe<{ token?: string; instance?: string }>(`${prefix}.json`);
    const endpoint = await readJsonSafe<{ port?: number; instance?: string }>(`${prefix}.endpoint.json`);
    if (!pairing?.token || !endpoint?.port || pairing.instance !== endpoint.instance) continue;
    try {
      const res = await fetch(`http://127.0.0.1:${endpoint.port}/ready`, {
        headers: { authorization: `Bearer ${pairing.token}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) onlineProviders.push(provider.name);
    } catch {
      // offline
    }
  }
  const hasHeadlessProviders = nativeProviders.some(p => (p as { headless?: boolean }).headless === true);
  if (fix && !dryRun && (onlineProviders.length > 0 || hasHeadlessProviders)) {
    const reloaded = await triggerExtensionReloads(env).catch(() => []);
    const okReloads = reloaded.filter(r => r.reloaded).map(r => r.provider);
    if (okReloads.length > 0) fixed.push(`已触发扩展热重载/无头实例重启：${okReloads.join(', ')}`);
  }
  checks.push({
    id: 'extension',
    status: extVer ? (onlineProviders.length > 0 || nativeProviders.length === 0 ? 'ok' : 'warn') : 'warn',
    summary: extVer
      ? `v${extVer}（在线 ${onlineProviders.length}/${nativeProviders.length}${onlineProviders.length ? `: ${onlineProviders.join(', ')}` : ''}）`
      : '扩展尚未同步到 updates/extensions/stagehand/current',
    detail: local.extension.stagehand.currentDir,
  });

  // 6. 原生 Desktop Helper 可用性（Windows / macOS）
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const binName = process.platform === 'win32' ? 'aap-desktop-helper.exe' : 'aap-desktop-helper';
    const helperRel = join('bin', `${process.platform}-${process.arch}`, binName);
    const candidates = [
      join(currentMcpDir, 'computer_use', helperRel),
      join(local.repoRoot, 'mcp', 'computer_use', helperRel),
      ...(process.platform === 'darwin'
        ? [
            join(local.repoRoot, 'mcp', 'computer_use', 'helper', 'target', 'release', binName),
            join(local.repoRoot, 'mcp', 'computer_use', 'helper', 'target', 'debug', binName),
            join(homedir(), 'Applications', 'AAP Desktop Helper.app', 'Contents', 'MacOS', binName),
          ]
        : []),
    ];
    let foundHelper: string | null = null;
    for (const c of candidates) {
      if (await fileExists(c)) {
        foundHelper = c;
        break;
      }
    }
    checks.push({
      id: 'desktop-helper',
      status: foundHelper ? 'ok' : 'warn',
      summary: foundHelper ? `${binName} 已就绪` : `未找到已编译的 ${binName}`,
      detail: foundHelper ?? candidates[0],
      ...(foundHelper ? {} : {
        fixHint: process.platform === 'win32'
          ? '运行 aap mcp install aap_computer_use 构建原生助手'
          : '运行 cd mcp/computer_use/helper && cargo build --release 构建 macOS 原生助手',
      }),
    });
  }

  // 7. GitHub Releases 凭据链可用性
  const ghRepo = await resolveGitHubRepo(local.repoRoot, undefined, env, updateHome);
  const tokens = await resolveGitHubTokenCandidates(env, ghRepo);
  checks.push({
    id: 'github-auth',
    status: tokens.length > 0 ? 'ok' : 'warn',
    summary: tokens.length > 0 ? `已就绪（${tokens.length} 个候选凭据源，支持失败自动降级）` : '未检测到 GitHub Token（私有仓需登录 gh auth login）',
  });

  // 8. 极小有状态内核（state/aap.db）完整性、表数上限与 Recipe JIT 生命周期新陈代谢巡检
  const kernelMod = await loadSharedModule<StateKernelModule>('state-kernel.mjs', env).catch(() => null);
  if (kernelMod) {
    try {
      const k = kernelMod.openStateKernel({ env });
      const h = k.inspectHealth();
      const applyGc = runGc && !dryRun;
      const prune = k.pruneRecipes({ dryRun: !applyGc });
      const sweep = k.sweepStaleLedger?.({ dryRun: !applyGc }) ?? null;
      k.close();
      const pendingJit = prune.archived.length + prune.deleted.length;
      const expApr = sweep?.expiredApprovals.length ?? 0;
      const impOps = sweep?.cleanedImplicitDispatching.length ?? 0;
      const unresOps = sweep?.unresolvedExplicitOperations ?? 0;
      const pendingLedger = expApr + impOps;
      if (applyGc && pendingJit > 0) fixed.push(`Recipe JIT 维护：归档 ${prune.archived.length} 条沉睡配方，清理 ${prune.deleted.length} 条过期僵尸配方`);
      if (applyGc && pendingLedger > 0) fixed.push(`状态账本清理：过期审批 ${expApr} 条，回收过期隐式 dispatching 操作 ${impOps} 条`);
      const jitSummary = prune.totalCount === 0 ? '' : `；配方池 活跃 ${prune.activeCount}/归档 ${prune.archivedCount}/熔断 ${prune.disabledCount}${pendingJit > 0 ? (applyGc ? `（本次归档 ${prune.archived.length}、清理 ${prune.deleted.length}）` : `（待归档 ${prune.archived.length}、待清理 ${prune.deleted.length}）`) : ''}`;
      const ledgerSummary = pendingLedger === 0 && unresOps === 0 ? '' : `；账本${pendingLedger > 0 ? `${applyGc ? '已清理' : '待清理'}过期审批 ${expApr}/隐式残留 ${impOps}` : ''}${unresOps > 0 ? `${pendingLedger > 0 ? '，' : ''}待对账显式操作 ${unresOps} 条` : ''}`;
      checks.push({
        id: 'state-kernel',
        status: h.ok && (runGc || pendingLedger === 0) ? 'ok' : 'warn',
        summary: h.ok ? `aap.db 健康（${h.tableCount}/${h.maxTables} 张表${h.recoveredFromCorruption ? '，已自动隔离损坏库重建' : ''}${jitSummary}${ledgerSummary}）` : `aap.db 校验异常（${h.tableCount}/${h.maxTables} 张表）`,
        detail: h.dbPath,
        ...(!runGc && (pendingJit > 0 || pendingLedger > 0) ? { fixHint: '运行 aap doctor --gc 清理过期审批、隐式残留并执行 Recipe JIT 新陈代谢' } : {}),
      });
    } catch (err) {
      checks.push({
        id: 'state-kernel',
        status: 'warn',
        summary: `状态内核检查失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 9. 跨进程僵死锁扫描与自愈
  const leaseMod = await loadSharedModule<CrossProcessLeaseModule>('cross-process-lease.mjs', env).catch(() => null);
  if (leaseMod) {
    const res = await leaseMod.sweepStaleLeases(leaseMod.resolveAapLeasesDir(env), { fix: fix && !dryRun });
    const totalStale = res.stale.length;
    const totalCleaned = res.cleaned.length;
    if (totalCleaned > 0) fixed.push(`已回收 ${totalCleaned} 个陈旧/僵死锁文件`);
    checks.push({
      id: 'locks-and-leases',
      status: totalStale > totalCleaned ? 'warn' : 'ok',
      summary: totalStale === 0
        ? '无陈旧或僵死锁文件'
        : (totalCleaned > 0 ? `检测到 ${totalStale} 个僵死锁，已清理 ${totalCleaned} 个` : `检测到 ${totalStale} 个僵死锁`),
      ...(totalStale > totalCleaned ? { fixHint: '运行 aap doctor --fix 自动回收僵死锁' } : {}),
    });
  }

  // 10. 磁盘配额与零运维滚动 GC（截图 / 成品录屏 / MCP Trace / index.jsonl 轮转）
  const gcMod = await loadSharedModule<ArtifactGcModule>('artifact-gc.mjs', env).catch(() => null);
  if (gcMod) {
    const browserRoot = dirname(resolveBrowserConfigPath(env));
    const computerRoot = dirname(resolveComputerConfigPath(env));
    const hubTracesDir = join(resolveAapDataDir(env), 'traces', 'hub');
    const runtimeTracesDir = join(resolveAapDataDir(env), 'traces', 'runtime');
    const gcTargets = gcMod.buildDefaultGcTargets({ browserRoot, computerRoot, hubTracesDir, runtimeTracesDir });
    const gcRes = await gcMod.pruneExpiredArtifacts({ targets: gcTargets, dryRun: !runGc || dryRun });
    let rotatedCount = 0;
    if (runGc) {
      for (const idxFile of [
        join(browserRoot, 'browser-recovery', 'traces', 'index.jsonl'),
        join(computerRoot, 'traces', 'index.jsonl'),
        join(hubTracesDir, 'index.jsonl'),
        join(runtimeTracesDir, 'events.jsonl'),
        join(updateHome, 'history.jsonl'),
      ]) {
        const r = await gcMod.rotateJsonlIfOversized(idxFile, { maxBytes: 10 * 1024 * 1024, keepLines: 5000, dryRun });
        if (r.rotated) rotatedCount += 1;
      }
      if (!dryRun && (gcRes.deleted > 0 || rotatedCount > 0)) {
        fixed.push(`滚动 GC 已清理 ${gcRes.deleted} 个过期/超配额产物（释放 ${(gcRes.freedBytes / (1024 * 1024)).toFixed(1)} MB），轮转 ${rotatedCount} 份索引`);
      }
    }
    const mb = (gcRes.freedBytes / (1024 * 1024)).toFixed(1);
    checks.push({
      id: 'disk-quotas-gc',
      status: !runGc && gcRes.deleted > 0 ? 'warn' : 'ok',
      summary: gcRes.deleted === 0
        ? '托管截图/录屏/Trace 均在配额内'
        : (runGc && !dryRun
          ? `已清理 ${gcRes.deleted} 项过期产物（释放 ${mb} MB）`
          : `发现 ${gcRes.deleted} 项可回收过期产物（约 ${mb} MB${dryRun ? '，dry-run' : ''}）`),
      ...(!runGc && gcRes.deleted > 0 ? { fixHint: '运行 aap doctor --gc 或 aap doctor --fix 执行滚动清理' } : {}),
    });
  }

  // 11. L2 子模型网关状态（可选：仅配置 L2 端点或凭据时探测连通性；未配置时 L0/L1 零模型工具照常完全可用）
  const gwMod = await loadSharedModule<GatewayAuthModule>('gateway-auth.mjs', env).catch(() => null);
  if (gwMod) {
    const computerCfg = await readJsonSafe<Record<string, unknown>>(resolveComputerConfigPath(env));
    const mergedCfg = { ...(computerCfg ?? {}), ...(browserConfig ?? {}) };
    const resolved = gwMod.resolveSharedGatewayConfig({ config: mergedCfg, env });
    if (!resolved.configured) {
      checks.push({
        id: 'l2-gateway',
        status: 'ok',
        summary: 'L2 子模型未配置（L0/L1 零模型工具与确定性 Recipe 已完全可用）',
        detail: `${resolved.gatewayUrl} (${resolved.model})`,
        fixHint: '如需启用 browser_task / desktop_task 自治闭环，请设置 ANTHROPIC_API_KEY 或在 local.json 配置 gatewayUrl',
      });
    } else {
      const gw = await gwMod.probeL2Gateway({ gatewayUrl: resolved.gatewayUrl, env })
        .catch(() => ({ available: false, gatewayUrl: resolved.gatewayUrl, reason: 'probe_error' }));
      checks.push({
        id: 'l2-gateway',
        status: gw.available ? 'ok' : 'warn',
        summary: gw.available
          ? `L2 模型端点可达（${gw.gatewayUrl} / ${resolved.model}）`
          : `L2 模型端点暂不可达（${gw.gatewayUrl}；L0/L1 零模型工具仍完全可用）`,
        detail: gw.gatewayUrl,
        ...(gw.available ? {} : { fixHint: '检查 ANTHROPIC_BASE_URL / AAP_GATEWAY_URL / local.json 网络连通性' }),
      });
    }
  }

  const ok = checks.every(item => item.status !== 'fail');
  return { ok, fixed, checks };
}

export async function runDoctorCommand(
  ctx: CliContext,
  args: ParsedArgs,
): Promise<number> {
  assertAllowedFlags(args, ['fix', 'gc', 'dry-run'], 'aap doctor');
  const fix = flagBool(args, 'fix', false);
  const gc = flagBool(args, 'gc', false);
  const dryRun = flagBool(args, 'dry-run', false);
  const report = await runDoctorChecks(ctx.env, { fix, gc, dryRun });
  const table = renderTable(
    ['检查项', '状态', '摘要', '建议'],
    report.checks.map(c => [
      c.id,
      c.status === 'ok' ? 'OK' : c.status === 'warn' ? 'WARN' : 'FAIL',
      c.summary,
      c.fixHint ?? '-',
    ]),
  );
  const lines = [
    `AAP 环境体检：${report.ok ? '健康' : '存在阻断项'}`,
    table,
    ...(report.fixed.length > 0 ? ['\n自动修复回执：', ...report.fixed.map(f => `- ${f}`)] : []),
  ];
  emitResult(ctx, report, lines.join('\n'));
  return report.ok ? EXIT_OK : 1;
}
