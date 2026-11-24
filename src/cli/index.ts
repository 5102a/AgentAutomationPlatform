#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@aap/sdk';
import { CliUsageError, flagBool, flagString, parseArgv } from './args.ts';
import type { AapClient, CliContext } from './context.ts';
import {
  EXIT_OK,
  formatError,
  type OutputStream,
} from './format.ts';
import { createDefaultLauncherRunner, type LauncherRunner } from './launcher.ts';
import {
  runHealth,
  runObservability,
  runStatus,
  runVersion,
  runWorkbench,
  runWorkflowCommand,
} from './commands/system.ts';
import { runTaskCommand } from './commands/tasks.ts';
import {
  runApprovalCommand,
  runContextCommand,
  runInbox,
} from './commands/decisions.ts';
import {
  runConcurrencyCommand,
  runPluginCommand,
  runPolicyCommand,
  runWorkerCommand,
} from './commands/runtime.ts';
import {
  runIntegrationCommand,
  runTrackCommand,
} from './commands/delivery.ts';
import { runRsiCommand } from './commands/rsi.ts';
import {
  runBackupCommand,
  runReleaseCommand,
  runServiceCommand,
} from './commands/ops.ts';

/**
 * AAP CLI-First 统一入口。
 *
 * 分层边界（硬契约）：
 * - `@aap/sdk` 是唯一的程序接入核心；本 CLI 是面向终端、脚本与外部 Agent 的薄接入层，
 *   所有控制面与业务命令均只经 `@aap/sdk` 发起，不私拼 HTTP、不直连数据库；
 * - 本机服务生命周期由 `scripts/windows.pyw` 监督器管理，Windows 使用无控制台进程链。
 */

export const CLI_HELP = `AAP CLI — Agent Automation Platform 统一命令行接入层（基于 @aap/sdk）

用法：
  aap <命令域> [子命令] [参数] [全局选项]

全局选项：
  --api <url>           AAP 服务地址（默认 AAP_API_URL 或 http://127.0.0.1:\${AAP_PORT:-8786}）
  --ops-token <token>   高危运维凭据（默认读取 AAP_OPS_TOKEN）
  --json                输出纯 JSON（机器与 Agent 自动化友好）
  -h, --help            查看帮助信息

命令域：
  status                平台综合状态（健康 + 发行版本 + 遥测 + 待我决定）
  health                健康探针与迁移完整性
  version               主发行与 UIG 独立通道版本
  observability         任务分布、连接池水位与路线图遥测
  workbench             查看工作台快照
  workflow              工作流发现：list | show <workflowId>
  task                  任务管理：list | get | submit | tree | trace | routing | rerun-plan |
                        rerun | replan | decide | auto-release | preview | watch
  inbox                 查看「待我决定」收件箱（待审批 + 待验收）
  approval              人工审批：list | decide <approvalId>
  context               共享上下文：list | get | write
  worker                多 Worker 池：list | drain <workerId> | reap
  plugin                领域插件目录：list
  policy                自动放行策略：list | set | freeze | unfreeze | audit
  concurrency           并发档位配置中心：get | set | resolve <pointId>
  track                 多版本开发轨道：list | create | preview-start | preview-stop
  integration           集成合流批次：list | create
  rsi                   自迭代治理：status | improvements | roadmap | tracks |
                        audit-proposal | proposals | record-proposal | approve-proposal
  service               本机服务启停（Windows、Linux、macOS）
                        start [--no-wait] [--wait-ms N] 默认等待本实例就绪
                        stop  [--no-wait] [--wait-ms N] 默认等待本实例停止
                        --no-wait 仅等待本机监督器受理请求
                        其他子命令：build | test | browser-test | docs-check |
                        harness-check | check-config | migrate
  release               不可变发行管理：status | pack | verify | activate | rollback | uig-*
  backup / restore      隔离数据备份与恢复

退出码：
  0 成功 | 2 参数错误 | 3 API 4xx | 4 API 5xx/503 | 5 网络不可达 | 1 未知错误
`;

const CLI_DOMAINS = [
  'status', 'health', 'version', 'observability', 'workbench', 'workflow',
  'task', 'inbox', 'approval', 'context', 'worker', 'plugin', 'policy',
  'concurrency', 'track', 'integration', 'rsi', 'service', 'release', 'backup', 'restore',
] as const;

const LOCAL_ONLY_DOMAINS = new Set(['service', 'release', 'backup', 'restore']);

export interface RunCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: OutputStream;
  readonly stderr?: OutputStream;
  readonly fetch?: typeof fetch;
  readonly client?: AapClient;
  readonly runLauncher?: LauncherRunner;
  readonly stdin?: () => Promise<string>;
}

export function resolveApiUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  const fromFlag = explicit?.trim();
  const raw = fromFlag || (env.AAP_API_URL ?? '').trim() || `http://127.0.0.1:${(env.AAP_PORT ?? '').trim() || '8786'}`;
  const normalized = raw.replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new CliUsageError(`无效的 AAP API 地址：${normalized}。示例：http://127.0.0.1:8786`);
  }
  if (parsed.hostname.toLowerCase() === 'localhost') {
    throw new CliUsageError(
      `AAP 服务端安全边界强制 Host 为 127.0.0.1，请改用 http://127.0.0.1:${parsed.port || '8786'} 替代 localhost。`,
    );
  }
  return normalized;
}

function stripGlobalFlags(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--json' || token === '-h' || token === '--help') continue;
    if (token === '--api' || token === '--ops-token') {
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith('--')) i += 1;
      continue;
    }
    if (token.startsWith('--api=') || token.startsWith('--ops-token=')
      || token.startsWith('--json=') || token.startsWith('--help=')) continue;
    out.push(token);
  }
  return out;
}

function wantsJsonOnError(argv: readonly string[]): boolean {
  return argv.some(token => token === '--json' || token === '--json=true');
}

function createPlaceholderClient(): AapClient {
  return new Proxy({} as AapClient, {
    get(_target, prop) {
      return () => {
        throw new Error(`本机运维命令不应调用 SDK 方法 ${String(prop)}`);
      };
    },
  });
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  let fmt = { json: wantsJsonOnError(argv), stdout, stderr };

  try {
    const parsed = parseArgv(argv);
    const json = flagBool(parsed, 'json', false);
    const help = flagBool(parsed, 'help', false);
    fmt = { json, stdout, stderr };

    const [domain, action, ...rest] = parsed.positionals;

    if (help || !domain || domain === 'help') {
      if (json) {
        stdout.write(JSON.stringify({ ok: true, usage: CLI_HELP, domains: CLI_DOMAINS }, null, 2) + '\n');
      } else {
        stdout.write(CLI_HELP);
      }
      return EXIT_OK;
    }

    let apiUrl = '';
    let client: AapClient;
    if (LOCAL_ONLY_DOMAINS.has(domain)) {
      client = options.client ?? createPlaceholderClient();
    } else {
      apiUrl = resolveApiUrl(flagString(parsed, 'api'), env);
      const opsToken = flagString(parsed, 'ops-token') ?? env.AAP_OPS_TOKEN;
      client = options.client ?? createClient({
        baseUrl: apiUrl,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(opsToken && opsToken.trim() !== '' ? { opsToken: opsToken.trim() } : {}),
      });
    }

    const ctx: CliContext = {
      json,
      stdout,
      stderr,
      apiUrl,
      env,
      client,
      runLauncher: options.runLauncher ?? createDefaultLauncherRunner(env),
      ...(options.stdin ? { stdin: options.stdin } : {}),
    };

    switch (domain) {
      case 'health':
        await runHealth(ctx);
        return EXIT_OK;
      case 'version':
        await runVersion(ctx);
        return EXIT_OK;
      case 'status':
        await runStatus(ctx);
        return EXIT_OK;
      case 'observability':
      case 'obs':
        await runObservability(ctx);
        return EXIT_OK;
      case 'workbench':
        await runWorkbench(ctx);
        return EXIT_OK;
      case 'workflow':
      case 'workflows':
        await runWorkflowCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'task':
      case 'tasks':
        await runTaskCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'inbox':
        await runInbox(ctx);
        return EXIT_OK;
      case 'approval':
      case 'approvals':
        await runApprovalCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'context':
      case 'contexts':
        await runContextCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'worker':
      case 'workers':
        await runWorkerCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'plugin':
      case 'plugins':
        await runPluginCommand(ctx, action);
        return EXIT_OK;
      case 'policy':
      case 'policies':
      case 'auto-policy':
        await runPolicyCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'concurrency':
        await runConcurrencyCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'track':
      case 'tracks':
      case 'dev-track':
        await runTrackCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'integration':
      case 'integrations':
        await runIntegrationCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'rsi':
        await runRsiCommand(ctx, action, rest, parsed);
        return EXIT_OK;
      case 'service': {
        const clean = stripGlobalFlags(argv);
        return await runServiceCommand(ctx, clean[1], clean.slice(2));
      }
      case 'release': {
        const clean = stripGlobalFlags(argv);
        return await runReleaseCommand(ctx, clean[1], clean.slice(2));
      }
      case 'backup':
      case 'restore': {
        const clean = stripGlobalFlags(argv);
        return await runBackupCommand(ctx, domain, clean.slice(1));
      }
      default:
        throw new CliUsageError(`未知命令域：${domain}。运行 aap --help 查看全部命令。`);
    }
  } catch (error) {
    return formatError(fmt, error);
  }
}

function isEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    const self = fileURLToPath(moduleUrl);
    if (resolve(argv1) === resolve(self)) return true;
    const realSelf = realpathSync(self);
    const realArgv = realpathSync(resolve(argv1));
    return process.platform === 'win32'
      ? realSelf.toLowerCase() === realArgv.toLowerCase()
      : realSelf === realArgv;
  } catch {
    return false;
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(`未捕获 CLI 异常：${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
