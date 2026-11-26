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
import { runMcpCommand } from './commands/mcp.ts';
import { runUpdateCommand } from './commands/update.ts';
import {
  runApprovalCommand,
  runContextCommand,
  runInbox,
} from './commands/decisions.ts';
import { runWorkerCommand } from './commands/runtime.ts';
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
  aap <命令域> --help    查看该命令域的详细参数、选项与示例（如 aap task --help）

全局选项：
  --api <url>           AAP 服务地址（默认 AAP_API_URL 或 http://127.0.0.1:\${AAP_PORT:-8786}，禁止 localhost）
  --ops-token <token>   高危运维凭据（默认读取 AAP_OPS_TOKEN）
  --json                输出纯 JSON（机器与 Agent 自动化友好）
  -h, --help            查看帮助信息（可与具体命令域组合：aap task --help）

命令域：
  status [taskId]       终端实时状态 DAG（健康 + 遥测 + 待我决定 + 任务/步骤 DAG）
                        选项：--watch|-w  --interval <ms>  --task <id>  --limit <N>  --all
  health                健康探针与迁移完整性
  version               发行版本信息（支持 --local / --all 查看全组件版本）
  update                统一版本检查、一键升级与回滚：status | check | apply | rollback
  observability         任务分布、连接池水位与路线图遥测
  workbench             查看工作台快照
  workflow              工作流发现：list | show <workflowId>
  task                  任务管理：list | get | submit | tree | trace | routing | rerun-plan |
                        rerun | replan | decide | preview | watch
  inbox                 查看「待我决定」收件箱（待审批 + 待验收）
  approval              人工审批：list | decide <approvalId>
  context               共享上下文：list | get | write
  worker                多 Worker 池：list | drain <workerId> | reap
  rsi                   自迭代治理：status | improvements | roadmap | tracks |
                        audit-proposal | proposals | record-proposal | approve-proposal
  mcp                   本机 MCP 目录：list | config | install | serve
  service               本机服务启停（Windows、Linux、macOS）
                        start [--no-wait] [--wait-ms N] 默认等待本实例就绪
                        stop  [--no-wait] [--wait-ms N] 默认等待本机监督器停机完成
                        --no-wait 仅等待本机监督器受理请求
                        其他子命令：build | test | docs-check | harness-check |
                        check-config | migrate
  release               不可变发行管理：status | pack | verify | activate | rollback
  backup / restore      隔离数据备份与恢复

Agent 快速闭环（推荐始终加 --json）：
  1. 发现可用工作流与输入 Schema：
     aap workflow list --json
     aap workflow show <workflowId> --json
  2. 派单并等待进入待验收/终态（--idempotency-key 可省略，省略时自动生成 UUID）：
     aap task submit --workflow <workflowId> --title "<标题>" --input '<JSON>' --wait --timeout-ms 300000 --json
  3. 预览交付产物并验收收口：
     aap task preview <taskId> --json
     aap task decide <taskId> --decision accept --json

退出码：
  0 成功 | 2 参数错误 | 3 API 4xx | 4 API 5xx/503 | 5 网络不可达 | 1 未知错误
`;

export const DOMAIN_HELP: Readonly<Record<string, string>> = {
  mcp: `AAP 本机 MCP 目录

  aap mcp list
  aap mcp config <名称>
  aap mcp install <名称...> [--client <Agent|all>]
  aap mcp install --all [--client <Agent|all>]
  aap mcp serve <名称>
`,
  update: `aap update — 统一版本观测、一键更新与回滚（CLI / MCP / Chrome 扩展 / 产品 Skill / Native Host）

用法：
  aap update status [--json]
  aap update check [--source github|local|git] [--version <tag>] [--repo <owner/repo>]
                   [--manifest <path>] [--only <cli,mcp,extension,native-host,skill>] [--json]
  aap update [apply] [--source github|local|git] [--version <tag>] [--repo <owner/repo>]
                     [--manifest <path>] [--only <list>] [--client <Agent|all>]
                     [--dry-run] [--force] [--skip-build] [--json]
  aap update rollback [--to <release>] [--json]
`,
  task: `aap task — 任务全生命周期管理

用法：
  aap task list [--status queued|running|review|delivered|rejected|failed] [--workflow <wf>]
  aap task get <taskId>
  aap task submit --workflow <wf> --title <标题> (--input <json> | --input-file <path|->)
                  [--goal <json> | --goal-file <path|->] [--idempotency-key <uuid>]
                  [--wait] [--timeout-ms <ms>]
  aap task preview <taskId> [--version <N>] [--out <filePath>]
  aap task decide <taskId> --decision accept|reject [--version <N>] [--sha256 <hex>]
  aap task respond <taskId> --input <json>
  aap task watch <taskId> [--after <seq>] [--no-reconnect] [--until-terminal]
  aap task replan <taskId> [--version <N>] [--input <json> | --input-file <path|->]
                  [--goal <json> | --goal-file <path|->]
  aap task rerun-plan <taskId> [--from-version <N>]
  aap task rerun <taskId> [--from-version <N>]
  aap task tree <taskId>
  aap task trace <taskId> [--max-depth <N>] [--max-nodes <N>]
  aap task routing <taskId> --project <projectId>

说明：
  - --input 与 --input-file 二选一；--input-file - 表示从 stdin 读取 JSON 对象。
  - --idempotency-key 可省略（自动生成小写 UUID）；重试同一请求时请复用相同 UUID（大写 UUID 会自动转小写）。
  - --wait 会订阅事件流直到任务进入 review / delivered / rejected / failed；配合 --json 返回完整任务快照（任务 ID 在 .task.id）。
  - decide 省略 --version 与 --sha256 时会自动读取任务当前版本与交付物摘要。

示例：
  # 只读代码评审
  aap task submit --workflow agent.code-review.v1 --title "评审最新提交" \\
    --input '{"projectId":"my-repo","baseSha":"<40位SHA>","targetCommitSha":"<40位SHA>","allowedPaths":["src/"]}' \\
    --wait --timeout-ms 300000 --json

  # 受控隔离编码（不自动 push）
  aap task submit --workflow agent.code-worktree.v1 --title "补齐文案" \\
    --input '{"projectId":"my-repo","worktreeLabel":"i18n-fix","allowedPaths":["src/locales/"],"prompt":"补齐缺失翻译并提交"}' \\
    --wait --timeout-ms 600000 --json

  # 预览与验收
  aap task preview <taskId> --json
  aap task decide <taskId> --decision accept --json
`,
  workflow: `aap workflow — 工作流发现与输入 Schema 查询

用法：
  aap workflow list [--json]
  aap workflow show <workflowId> [--json]
  aap workflow show local.jsonl-summary.v1 --json   # 查看 JSON 格式的 inputSchema

说明：
  - 派单前先调用 workflow show <workflowId> --json 读取严格 inputSchema 与字段说明。
`,
  status: `aap status — 终端实时状态 DAG 观测

用法：
  aap status [taskId] [--task <id>] [--watch|-w] [--interval <ms>] [--limit <N>] [--all] [--max-ticks <N>]

说明：
  - --limit 范围 1..50（默认 5）；--interval 最小 200ms（默认 1500ms）。
  - 配合 --watch --json 每轮输出一行 NDJSON 快照。
`,
  approval: `aap approval — 人工审批管理

用法：
  aap approval list [--status pending|all] [--task <taskId>]
  aap approval decide <approvalId> --decision approved|rejected|cancelled [--by <actor>] [--note <text>]
`,
  context: `aap context — 共享上下文读写

用法：
  aap context list <taskId> --project <projectId> [--scope task|project] [--scope-id <id>] [--key <key>] [--latest-only]
  aap context get <taskId> <contextId> --project <projectId>
  aap context write --scope task|project --scope-id <id> --project <projectId> --key <key>
                    (--payload <json> | --payload-file <path|->) [--author-task <id>] [--visibility scoped|project_shared]
`,
  worker: `aap worker — 多 Worker 池运维

用法：
  aap worker list [--stale-ms <N>]
  aap worker drain <workerId>
  aap worker reap [--stale-ms <N>]
`,
  rsi: `aap rsi — 自迭代与优化器治理

用法：
  aap rsi status | improvements | roadmap | tracks
  aap rsi proposals [--limit <1..500>]
  aap rsi audit-proposal (--proposal <json> | --proposal-file <path|->)
  aap rsi record-proposal (--proposal <json> | --proposal-file <path|->)
  aap rsi approve-proposal <proposalId> --by <approver> [--ops-token <token>]
`,
  service: `aap service — 本机服务生命周期与工程检查

用法：
  aap service start [--no-wait] [--wait-ms <N>]
  aap service stop [--no-wait] [--wait-ms <N>]
  aap service build | test | docs-check | harness-check | check-config | migrate
`,
  release: `aap release — 本机不可变发行管理

用法：
  aap release status | pack | verify | activate | rollback
`,
  backup: `aap backup / restore — 隔离数据备份与恢复

用法：
  aap backup [args...]
  aap restore [args...]
`,
  restore: `aap backup / restore — 隔离数据备份与恢复

用法：
  aap backup [args...]
  aap restore [args...]
`,
};

const DOMAIN_ALIASES: Readonly<Record<string, string>> = {
  tasks: 'task',
  workflows: 'workflow',
  approvals: 'approval',
  contexts: 'context',
  workers: 'worker',
  obs: 'observability',
};

const CLI_DOMAINS = [
  'status', 'health', 'version', 'update', 'observability', 'workbench', 'workflow',
  'task', 'inbox', 'approval', 'context', 'worker',
  'rsi', 'service', 'release', 'backup', 'restore', 'mcp',
] as const;

const LOCAL_ONLY_DOMAINS = new Set(['service', 'release', 'backup', 'restore', 'mcp', 'update']);

export interface RunCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: OutputStream;
  readonly stderr?: OutputStream;
  readonly fetch?: typeof fetch;
  readonly client?: AapClient;
  readonly runLauncher?: LauncherRunner;
  readonly stdin?: () => Promise<string>;
  readonly signal?: AbortSignal;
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
      const rawTopic = domain === 'help' ? action : domain;
      const topic = rawTopic ? (DOMAIN_ALIASES[rawTopic] ?? rawTopic) : undefined;
      const domainHelp = topic ? DOMAIN_HELP[topic] : undefined;
      if (domainHelp) {
        if (json) {
          stdout.write(JSON.stringify({ ok: true, domain: topic, usage: domainHelp }, null, 2) + '\n');
        } else {
          stdout.write(domainHelp);
        }
        return EXIT_OK;
      }
      if (json) {
        stdout.write(JSON.stringify({ ok: true, usage: CLI_HELP, domains: CLI_DOMAINS }, null, 2) + '\n');
      } else {
        stdout.write(CLI_HELP);
      }
      return EXIT_OK;
    }

    let apiUrl = '';
    let client: AapClient;
    const isLocalOnly = LOCAL_ONLY_DOMAINS.has(domain) || (domain === 'version' && flagBool(parsed, 'local', false));
    if (isLocalOnly) {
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
      ...(options.signal ? { signal: options.signal } : {}),
    };

    switch (domain) {
      case 'mcp':
        return await runMcpCommand(ctx, action, rest, parsed);
      case 'update':
        return await runUpdateCommand(ctx, action, rest, parsed);
      case 'health':
        await runHealth(ctx);
        return EXIT_OK;
      case 'version':
        await runVersion(ctx, parsed);
        return EXIT_OK;
      case 'status':
        await runStatus(ctx, action, parsed);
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
