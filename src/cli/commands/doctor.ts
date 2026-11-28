import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { flagBool, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import { readMergedWorkflowCatalog, type MergedWorkflowCatalog } from '../workflow-store.ts';
import {
  collectLocalVersions,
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

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface T3SettingsShape {
  readonly providerInstances?: Record<string, { readonly driver?: string; readonly enabled?: boolean }>;
}

/** 本机 T3 Code 设置目录：优先显式 T3CODE_HOME / AAP_RSI_T3_HOME，否则 ~/.t3。 */
function resolveT3Home(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.T3CODE_HOME?.trim() || env.AAP_RSI_T3_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), '.t3');
}

function resolveT3SettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveT3Home(env), 'userdata', 'settings.json');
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
 * t3-providers 一致性检查：比对已启用工作流引用的 t3Providers.instance 与本机 T3 providerInstances。
 * 只产出 ok/warn，绝不改变 doctor 的 report.ok 与退出码语义。
 */
export async function checkT3Providers(
  env: NodeJS.ProcessEnv = process.env,
  catalog?: MergedWorkflowCatalog,
): Promise<T3ProvidersCheckResult> {
  const settingsPath = resolveT3SettingsPath(env);
  const settings = await readJsonSafe<T3SettingsShape>(settingsPath);
  const instances = settings?.providerInstances;
  if (!instances || typeof instances !== 'object') {
    return {
      status: 'warn',
      summary: `未找到本机 T3 providerInstances（${settingsPath}）`,
      detail: settingsPath,
      fixHint: '确认 T3 Code 已安装并至少配置一个 Provider 实例（T3CODE_HOME 或 ~/.t3）',
    };
  }
  const available = Object.entries(instances)
    .filter(([, value]) => value?.enabled !== false)
    .map(([name]) => name)
    .sort();
  let merged: MergedWorkflowCatalog;
  try {
    merged = catalog ?? await readMergedWorkflowCatalog({ env });
  } catch (error) {
    return {
      status: 'warn',
      summary: `工作流目录读取失败，无法核对 t3Providers：${error instanceof Error ? error.message : String(error)}`,
      detail: settingsPath,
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
      summary: `已启用工作流未引用 t3Providers（本机 ${available.length} 个可用实例）`,
      detail: settingsPath,
    };
  }
  const missing = referencedInstances.filter(name => !available.includes(name));
  if (missing.length === 0) {
    return {
      status: 'ok',
      summary: `已启用工作流引用的 ${referencedInstances.length} 个实例均已启用（${referencedInstances.join(', ')}）`,
      detail: settingsPath,
    };
  }
  const affected = [...new Set(referenced.filter(item => missing.includes(item.instance))
    .map(item => `${item.workflow}:${item.instance}`))];
  const suggestions = missing.map(name => `${name} → ${available[0] ?? '<本机无可用实例>'}`).join('，');
  return {
    status: 'warn',
    summary: `缺失或未启用的 T3 实例：${missing.join(', ')}（本机可用：${available.join(', ') || '无'}），引用位置：${affected.join(', ')}，映射建议：${suggestions}`,
    detail: settingsPath,
    fixHint: `在 T3 Code 启用缺失实例，或用 aap workflow add 覆盖对应 t3Providers.instance`,
  };
}

export async function runDoctorChecks(
  env: NodeJS.ProcessEnv = process.env,
  { fix = false }: { readonly fix?: boolean } = {},
): Promise<DoctorReport> {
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
  if (fix && onlineProviders.length > 0) {
    const reloaded = await triggerExtensionReloads(env).catch(() => []);
    const okReloads = reloaded.filter(r => r.reloaded).map(r => r.provider);
    if (okReloads.length > 0) fixed.push(`已触发扩展热重载：${okReloads.join(', ')}`);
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

  // 8. 已启用工作流引用的 T3 Provider 实例与本机 T3 设置一致性
  const t3Providers = await checkT3Providers(env);
  checks.push({
    id: 't3-providers',
    status: t3Providers.status,
    summary: t3Providers.summary,
    detail: t3Providers.detail,
    ...(t3Providers.fixHint ? { fixHint: t3Providers.fixHint } : {}),
  });

  const ok = checks.every(item => item.status !== 'fail');
  return { ok, fixed, checks };
}

export async function runDoctorCommand(
  ctx: CliContext,
  args: ParsedArgs,
): Promise<number> {
  const fix = flagBool(args, 'fix', false);
  const report = await runDoctorChecks(ctx.env, { fix });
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
