import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { flagBool, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import { resolveAapDataDir } from '../aap-home.ts';
import { readAvailableT3Instances } from '../t3-provider-catalog.ts';
import { readMergedWorkflowCatalog, type MergedWorkflowCatalog } from '../workflow-store.ts';
import {
  collectLocalVersions,
  readJsonSafe,
  resolveBrowserConfigPath,
  resolveGitHubTokenCandidates,
  resolveUpdateHome,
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

/** 本机 T3 Code 设置目录：优先显式 T3CODE_HOME / AAP_RSI_T3_HOME，否则 ~/.t3。 */
function resolveT3Home(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.T3CODE_HOME?.trim() || env.AAP_RSI_T3_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), '.t3');
}

export interface T3ProvidersCheckResult {
  readonly status: 'ok' | 'warn';
  readonly summary: string;
  readonly detail: string;
  readonly fixHint?: string;
}

interface T3Reference {
  readonly workflow: string;
  readonly instance: string;
  readonly source: string;
}

function refLabel(ref: unknown): string {
  if (!ref || typeof ref !== 'object') return '';
  const entry = ref as { key?: unknown; revision?: unknown };
  return typeof entry.key === 'string' ? `${entry.key}@${String(entry.revision ?? 1)}` : '';
}

function collectReferences(
  workflow: MergedWorkflowCatalog['workflows'][number],
  providersByKey: ReadonlyMap<string, Record<string, unknown>>,
  t3Providers: MergedWorkflowCatalog['t3Providers'],
): T3Reference[] {
  const nodes = Array.isArray(workflow.raw.nodes) ? workflow.raw.nodes as Array<Record<string, unknown>> : [];
  const result: T3Reference[] = [];
  for (const node of nodes) {
    const provider = providersByKey.get(refLabel(node.provider));
    // 与 compileDeliveryCatalog 的绑定规则一致：节点显式 t3/backupT3 优先，否则回落到 Provider 的 defaultT3/backupT3。
    const primary = refLabel(node.t3) || (provider ? refLabel(provider.defaultT3) : '');
    const nodeBackups = Array.isArray(node.backupT3) ? node.backupT3 : null;
    const providerBackups = provider && Array.isArray(provider.backupT3) ? provider.backupT3 : [];
    const backups = (nodeBackups ?? providerBackups).map((ref: unknown) => refLabel(ref));
    for (const id of new Set([primary, ...backups])) {
      if (!id) continue;
      const entry = t3Providers.find(item => refLabel(item) === id) as { instance?: unknown } | undefined;
      if (typeof entry?.instance !== 'string' || entry.instance.trim() === '') continue;
      result.push({ workflow: workflow.id, instance: entry.instance.trim(), source: id });
    }
  }
  return result;
}

/**
 * t3-providers 一致性检查：比对已启用工作流引用的实例与 T3 运行时目录。
 * 只产出 ok/warn，绝不改变 doctor 的 report.ok 与退出码语义。
 */
export async function checkT3Providers(
  env: NodeJS.ProcessEnv = process.env,
  catalog?: MergedWorkflowCatalog,
): Promise<T3ProvidersCheckResult> {
  const home = resolveT3Home(env);
  const runtimePath = join(home, 'userdata', 'server-runtime.json');
  let merged: MergedWorkflowCatalog;
  try {
    merged = catalog ?? await readMergedWorkflowCatalog({ env });
  } catch (error) {
    return {
      status: 'warn',
      summary: `工作流目录读取失败，无法核对 t3Providers：${error instanceof Error ? error.message : String(error)}`,
      detail: runtimePath,
    };
  }
  const enabledWorkflows = merged.workflows.filter(item => item.enabled);
  // provider 定义按 key@revision 覆盖；工作流节点可能通过 provider 的 defaultT3/backupT3 间接引用。
  const providersByKey = new Map<string, Record<string, unknown>>();
  for (const provider of merged.providers) {
    const id = refLabel(provider);
    if (id) providersByKey.set(id, provider);
  }
  const referenced = enabledWorkflows.flatMap(workflow =>
    collectReferences(workflow, providersByKey, merged.t3Providers));
  const referencedInstances = [...new Set(referenced.map(item => item.instance))].sort();
  if (referencedInstances.length === 0) {
    return {
      status: 'ok',
      summary: '已启用工作流未引用 t3Providers',
      detail: runtimePath,
    };
  }
  let available: string[];
  try {
    available = await readAvailableT3Instances(home, runtimePath, env);
  } catch (error) {
    return {
      status: 'warn',
      summary: `无法验证 T3 实例（${error instanceof Error ? error.message : '查询失败'}）`,
      detail: runtimePath,
      fixHint: '确认本机 T3 服务正在运行，并核对 T3 数据目录和 CLI',
    };
  }
  const missing = referencedInstances.filter(name => !available.includes(name));
  if (missing.length === 0) {
    return {
      status: 'ok',
      summary: `已启用工作流引用的 ${referencedInstances.length} 个 T3 实例均可用（${referencedInstances.join(', ')}）`,
      detail: runtimePath,
    };
  }
  const affected = [...new Set(referenced.filter(item => missing.includes(item.instance))
    .map(item => `${item.workflow}:${item.instance}`))];
  return {
    status: 'warn',
    summary: `T3 实例不可用（${missing.join(', ')}），本机可用（${available.join(', ') || '无'}），引用位置（${affected.join(', ')}）`,
    detail: runtimePath,
    fixHint: '在 T3 Code 检查对应实例的运行状态，或用 aap workflow add 覆盖对应 t3Providers.instance',
  };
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
  const [major = 0, minor = 0, patch = 0] = nodeVer.split('.').map(n => Number.parseInt(n, 10) || 0);
  const nodeOk = major === 26 && (minor > 13 || (minor === 13 && patch >= 1));
  checks.push({
    id: 'node',
    status: nodeOk ? 'ok' : 'fail',
    summary: `Node v${nodeVer}`,
    ...(nodeOk ? {} : { fixHint: '需要 Node >=26.13.1 <27' }),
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

  // 3. MCP 固定 current 指针与 Supervisor 热重载入口
  const currentMcpDir = join(updateHome, 'current', 'mcp');
  const supervisorFile = join(currentMcpDir, 'supervisor.mjs');
  const catalogFile = join(currentMcpDir, 'catalog.mjs');
  const genFile = join(currentMcpDir, '.generation');
  const hasCurrentMcp = await fileExists(supervisorFile) && await fileExists(catalogFile);
  let discoveredCount = 0;
  let discoveredNames: string[] = [];
  if (hasCurrentMcp) {
    try {
      const catalog = await import(`${pathToFileURL(catalogFile).href}?doctor=${Date.now()}`) as {
        list(): Promise<Array<{ name: string; version: string; supported: boolean }>>;
        install(servers: readonly unknown[], client: string | undefined, envObj: NodeJS.ProcessEnv): Promise<unknown>;
      };
      const servers = (await catalog.list()).filter(s => s.supported);
      discoveredCount = servers.length;
      discoveredNames = servers.map(s => `${s.name}@${s.version}`);
      if (fix && servers.length > 0) {
        await catalog.install(servers, 'all', env).then(() => {
          fixed.push('已刷新全部 AI 客户端 MCP 配置至 Supervisor 固定入口');
        }).catch(() => {});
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
  const nativePinned = Boolean(launcherText && launcherText.includes(expectedCurrentPrefix));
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
  if (fix && (onlineProviders.length > 0 || hasHeadlessProviders)) {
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

  // 6. Windows Desktop Helper 可用性
  if (process.platform === 'win32') {
    const helperRel = join('bin', `win32-${process.arch}`, 'aap-desktop-helper.exe');
    const helperCurrent = join(currentMcpDir, 'computer_use', helperRel);
    const helperRepo = join(local.repoRoot, 'mcp', 'computer_use', helperRel);
    const currentReady = await fileExists(helperCurrent);
    const repoReady = await fileExists(helperRepo);
    const helperReady = currentReady || repoReady;
    checks.push({
      id: 'desktop-helper',
      status: helperReady ? 'ok' : 'warn',
      summary: helperReady ? 'aap-desktop-helper.exe 已就绪' : '未找到已编译的 aap-desktop-helper.exe',
      detail: currentReady ? helperCurrent : helperRepo,
      ...(helperReady ? {} : { fixHint: '运行 aap mcp install aap_computer_use 构建原生助手' }),
    });
  }

  // 7. GitHub Releases 凭据链可用性
  const tokens = await resolveGitHubTokenCandidates(env, '5102a/AgentAutomationPlatform');
  checks.push({
    id: 'github-auth',
    status: tokens.length > 0 ? 'ok' : 'warn',
    summary: tokens.length > 0 ? `已就绪（${tokens.length} 个候选凭据源，支持失败自动降级）` : '未检测到 GitHub Token（私有仓需登录 gh auth login）',
  });

  // 8. 已启用工作流引用的实例与 T3 运行时目录的一致性
  const t3Providers = await checkT3Providers(env);
  checks.push({
    id: 't3-providers',
    status: t3Providers.status,
    summary: t3Providers.summary,
    detail: t3Providers.detail,
    ...(t3Providers.fixHint ? { fixHint: t3Providers.fixHint } : {}),
  });

  // 9. 极小有状态内核（state/aap.db）完整性与表数上限巡检
  const dataDir = resolveAapDataDir(env);
  const here = dirname(fileURLToPath(import.meta.url));
  const sharedRoots = [
    resolve(here, '..', '..', '..', 'mcp', 'shared'),
    join(currentMcpDir, 'shared'),
  ];
  const loadShared = async <T>(fileName: string): Promise<T | null> => {
    for (const dir of sharedRoots) {
      try {
        return await import(pathToFileURL(join(dir, fileName)).href) as T;
      } catch {}
    }
    return null;
  };

  const kernelMod = await loadShared<{ openStateKernel(opts?: { env?: NodeJS.ProcessEnv }): { inspectHealth(): { ok: boolean; dbPath: string; tableCount: number; maxTables: number; recoveredFromCorruption: boolean }; close(): void } }>('state-kernel.mjs');
  if (kernelMod) {
    try {
      const k = kernelMod.openStateKernel({ env });
      const h = k.inspectHealth();
      k.close();
      checks.push({
        id: 'state-kernel',
        status: h.ok ? 'ok' : 'warn',
        summary: h.ok
          ? `aap.db 健康（${h.tableCount}/${h.maxTables} 张表${h.recoveredFromCorruption ? '，已自动隔离损坏库重建' : ''}）`
          : `aap.db 校验异常（${h.tableCount}/${h.maxTables} 张表）`,
        detail: h.dbPath,
      });
    } catch (err) {
      checks.push({
        id: 'state-kernel',
        status: 'warn',
        summary: `状态内核检查失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 10. 跨进程僵死锁扫描与自愈
  const leaseMod = await loadShared<{
    resolveAapLeasesDir(e?: NodeJS.ProcessEnv): string;
    sweepStaleLeases(dir: string, opts?: { fix?: boolean }): Promise<{ active: unknown[]; stale: Array<{ path: string; reason: string }>; cleaned: string[] }>;
  }>('cross-process-lease.mjs');
  if (leaseMod) {
    const leaseDirs = [
      leaseMod.resolveAapLeasesDir(env),
      join(dataDir, 'mcp'),
      updateHome,
    ];
    let totalStale = 0;
    let totalCleaned = 0;
    for (const dir of leaseDirs) {
      const res = await leaseMod.sweepStaleLeases(dir, { fix: fix && !dryRun });
      totalStale += res.stale.length;
      totalCleaned += res.cleaned.length;
    }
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

  // 11. 磁盘配额与零运维滚动 GC（截图 / 成品录屏 / MCP Trace / index.jsonl 轮转）
  const gcMod = await loadShared<{
    pruneExpiredArtifacts(opts: Record<string, unknown>): Promise<{ deleted: number; freedBytes: number }>;
    rotateJsonlIfOversized(filePath: string, opts?: Record<string, unknown>): Promise<{ rotated: boolean; droppedLines?: number }>;
  }>('artifact-gc.mjs');
  if (gcMod) {
    const browserRoot = dirname(resolveBrowserConfigPath(env));
    const computerRoot = join(dataDir, 'mcp', 'computer_use');
    const gcTargets = [
      { dir: join(browserRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: join(browserRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: join(browserRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: join(browserRoot, 'browser-recovery', 'traces'), extensions: ['.jsonl'], excludeNames: ['index.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
      { dir: join(computerRoot, 'screenshots'), extensions: ['.png', '.jpg', '.jpeg'], maxAgeMs: 7 * 24 * 3600 * 1000, maxBytes: 300 * 1024 * 1024 },
      { dir: join(computerRoot, 'recordings'), prefixes: ['.frames-'], maxAgeMs: 6 * 3600 * 1000 },
      { dir: join(computerRoot, 'recordings'), extensions: ['.mp4', '.webm', '.html'], maxAgeMs: 14 * 24 * 3600 * 1000, maxBytes: 1024 * 1024 * 1024 },
      { dir: join(computerRoot, 'traces'), extensions: ['.jsonl'], excludeNames: ['index.jsonl'], maxAgeMs: 14 * 24 * 3600 * 1000, maxFiles: 500, maxBytes: 200 * 1024 * 1024 },
    ];
    const gcRes = await gcMod.pruneExpiredArtifacts({ targets: gcTargets, dryRun: !runGc || dryRun });
    let rotatedCount = 0;
    if (runGc) {
      for (const idxFile of [
        join(browserRoot, 'browser-recovery', 'traces', 'index.jsonl'),
        join(computerRoot, 'traces', 'index.jsonl'),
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

  const ok = checks.every(item => item.status !== 'fail');
  return { ok, fixed, checks };
}

export async function runDoctorCommand(
  ctx: CliContext,
  args: ParsedArgs,
): Promise<number> {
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
