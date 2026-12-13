#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertAllowedFlags, CliUsageError, flagBool, parseArgv } from './args.ts';
import type { CliContext } from './context.ts';
import {
  emitResult,
  EXIT_OK,
  formatError,
  type OutputStream,
} from './format.ts';
import { runDoctorCommand } from './commands/doctor.ts';
import { runMcpCommand } from './commands/mcp.ts';
import { runRecipeCommand } from './commands/recipe.ts';
import { runTraceCommand, type ChooseOne } from './commands/trace.ts';
import { formatLocalVersions, runUpdateCommand } from './commands/update.ts';
import { collectLocalVersions } from './update-engine.ts';

/**
 * AAP 外骨骼 CLI 极简统一入口（纯本机、零常驻服务、零数据库依赖）。
 *
 * 只保留 6 个核心外挂运维与确定性资产命令域：
 * - `mcp`     ：本机 MCP 目录、统一外骨骼 Hub / Browser / Computer 接入安装与运行
 * - `doctor`  ：全链路体检、状态内核自检、僵死锁回收与磁盘配额滚动 GC
 * - `update`  ：版本状态、检查、热切升级（含扩展自动重载）与一键回滚
 * - `recipe`  ：确定性执行配方与安全拦截策略管理（`state/aap.db`）
 * - `trace`   ：Browser Use / Computer Use 脱敏 Trace 浏览与根因聚类分析
 * - `version` ：离线查看 CLI / MCP / Chrome 扩展 / Skill / Native Host 全组件版本
 */

export const CLI_HELP = `AAP CLI — Personal Agent 物理外骨骼极简命令行入口

用法：
  aap <命令域> [子命令] [参数] [全局选项]
  aap <命令域> --help    查看该命令域的详细参数、选项与示例

全局选项：
  --json                 输出纯 JSON（机器与 Agent 自动化友好）
  -h, --help             查看帮助信息

核心命令域：
  mcp                    本机 MCP 目录与客户端接入：list | config <名称> | install <名称...|--all> [--client <Agent|all>] | serve <名称>
  doctor                 全链路环境体检、状态内核自检、僵死锁自愈与滚动 GC：doctor [--fix] [--gc] [--dry-run] [--json]
  update                 统一版本检查、无感热切升级与回滚：status | check | apply | rollback
  recipe                 确定性执行配方与安全策略（state/aap.db）：list | show | save | compile-from-trace | prune | approve | reconcile | policy-set | policy-mode | remove | policies
  trace                  全系统执行轨迹浏览、单条诊断、优化分析与运行态事件：list | show <id> | analyze | runtime | suggest
  version                查看本机全部组件版本与当前激活快照（--json）

退出码：
  0 成功 | 2 参数错误 | 5 网络错误 | 1 执行失败
`;

export const DOMAIN_HELP: Readonly<Record<string, string>> = {
  mcp: `aap mcp — 本机 MCP 目录与宿主客户端接入

用法：
  aap mcp list [--json]
  aap mcp config <名称>
  aap mcp install <名称...> [--client <Agent|all>] [--json]
  aap mcp install --all [--client <Agent|all>] [--json]
  aap mcp serve <名称>

说明：
  - 支持统一精简外骨骼入口 aap（mcp/hub.mjs，9 核心工具 / <4.5KB Schema）以及 aap_browser_use / aap_computer_use。
  - 默认通过 supervisor.mjs 挂载，支持更新期间零断连热重载与坏版本自动回滚。
`,
  doctor: `aap doctor — 本机全链路环境体检与零运维自愈

用法：
  aap doctor [--fix] [--gc] [--dry-run] [--json]

说明：
  - 巡检 Node 版本、独立 CLI 垫片、updates/current/mcp 热重载指针、Chrome Native Host、在线扩展 /ready、
    Desktop Helper、GitHub 凭据链、状态内核 state/aap.db（≤5 表）、跨进程僵死锁与磁盘配额。
  - --fix 同步执行客户端修复、扩展热重载、僵死锁回收与磁盘配额 GC；--gc 仅执行产物滚动清理。
`,
  update: `aap update — 统一版本观测、无感热更新与一键回滚

用法：
  aap update status [--json]
  aap update check [--source github|local|git] [--version <tag>] [--repo <owner/repo>]
                   [--manifest <path>] [--only <cli,mcp,extension,native-host,skill>] [--json]
  aap update [apply] [--source github|local|git] [--version <tag>] [--repo <owner/repo>]
                     [--manifest <path>] [--only <list>] [--client <Agent|all>]
                     [--dry-run] [--force] [--skip-build] [--json]
  aap update rollback [--to <release>] [--json]
`,
  recipe: `aap recipe — 确定性执行配方与安全拦截策略管理（托管于 ~/.local/share/aap/state/aap.db）

用法：
  aap recipe list [--domain browser|desktop] [--origin <url|app>] [--all] [--json]
  aap recipe show <name> [--json]
  aap recipe save <name> --domain browser|desktop --steps '<JSON数组>' [--description <说明>] [--json]
  aap recipe compile-from-trace <traceId> [--name <name>] [--domain desktop|browser] [--description <说明>] [--merge] [--dry-run] [--json]
  aap recipe prune [--dry-run] [--json]
  aap recipe approve <approvalId> [--reject] [--json]
  aap recipe reconcile <operationId> --effect <applied|not_dispatched> [--json]
  aap recipe policy-mode [standard|strict] [--json]
  aap recipe policy-set <ruleId> --pattern <正则> --action <allow|require_approval|require_human_approval|deny> [--domain all|browser|desktop] [--risk low|medium|high|critical] [--description <说明>] [--disable|--remove] [--json]
  aap recipe remove <name> [--json]
  aap recipe policies [--domain browser|desktop] [--all] [--json]
`,
  trace: `aap trace — 全系统执行轨迹浏览、单条根因诊断、优化分析与运行态事件

用法：
  aap trace list [--source all|hub|browser|desktop] [--aap-version <ver>] [--tool <name>] [--status ok|failed|blocked] [--operation <id>] [--recipe <name>] [--anomaly <tag>] [--limit N] [--json]
  aap trace show <traceId> [--source all|hub|browser|desktop] [--tree] [--events] [--limit N] [--json]
  aap trace analyze [--source all|hub|browser|desktop] [--aap-version <ver>] [--tool <name>] [--by-version] [--days N] [--since <Nh|Nd>] [--compare <vA>..<vB>] [--include-localhost] [--json]
  aap trace suggest --sample <file> [--mode rules|prepare|system-one|replay] [--receipt <file>] [--json]  默认离线，replay 须提供本地回执，外发需宿主注入已授权客户端
  aap trace runtime [--component <name>] [--kind <name>] [--limit N] [--json]

说明：
  - 统一聚合 Hub / Browser Use / Computer Use 脱敏轨迹与运行态生命周期事件（Supervisor/Helper/CLI 更新）。
`,
  version: `aap version — 离线查看本机 CLI / MCP / Chrome 扩展 / Skill / Native Host 版本

用法：
  aap version [--json]
`,
};

const CLI_DOMAINS = [
  'mcp', 'doctor', 'update', 'recipe', 'trace', 'version',
] as const;

export interface RunCliOptions {
  readonly chooseOne?: ChooseOne;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: OutputStream;
  readonly stderr?: OutputStream;
}

function wantsJsonOnError(argv: readonly string[]): boolean {
  return argv.some(token => token === '--json' || token === '--json=true');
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
      const topic = domain === 'help' ? action : domain;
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

    const ctx: CliContext = {
      json,
      stdout,
      stderr,
      env,
    };

    switch (domain) {
      case 'mcp':
        return await runMcpCommand(ctx, action, rest, parsed);
      case 'doctor':
        return await runDoctorCommand(ctx, parsed);
      case 'update':
        return await runUpdateCommand(ctx, action, rest, parsed);
      case 'recipe':
        return await runRecipeCommand(ctx, action, rest, parsed);
      case 'trace':
        await runTraceCommand(ctx, action, rest, parsed, options.chooseOne);
        return EXIT_OK;
      case 'version': {
        assertAllowedFlags(parsed, [], 'aap version');
        const local = await collectLocalVersions({ env: ctx.env });
        emitResult(ctx, local, formatLocalVersions(local));
        return EXIT_OK;
      }
      default:
        throw new CliUsageError(`未知命令域：${domain}。支持：${CLI_DOMAINS.join(', ')}。运行 aap --help 查看用法。`);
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
