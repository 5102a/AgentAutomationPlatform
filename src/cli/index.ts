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
import { runTraceCommand } from './commands/trace.ts';
import { runMcpCommand } from './commands/mcp.ts';
import { runUpdateCommand } from './commands/update.ts';
import { runDoctorCommand } from './commands/doctor.ts';
import { runAuditCommand } from './commands/audit.ts';
import { runEndToEndCommand } from './commands/run.ts';
import { runPresetCommand } from './commands/presets.ts';
import { runCapabilitiesCommand } from './commands/capabilities.ts';
import { runBatchCommand } from './commands/batch.ts';
import { runDeliverCommand } from './commands/deliver.ts';
import { runMemoryCommand } from './commands/memory.ts';
import { runRepoCommand } from './commands/repo.ts';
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

命令域（产品能力 — 安装 AAP CLI 后开箱即用）：
  run "<目标>"          端到端泛任务交付统一入口（支持 --preset / --spec、自动推荐工作流、等待与自动验收；收口后默认自动提炼经验）
  deliver               复杂任务（如前后端全栈/多模块）DAG 编排交付：init "<目标>" | (--plan <plan.json> | --preset <name>) [--integrate] [--no-learn] [--retries 0..3] [--report <file.md>] [--resume-from <prev-result.json>]
  batch                 批量并发泛任务端到端交付：batch --from <tasks.json> [--concurrency N] [--auto-accept]
  repo                  多项目 Git 仓库注册表（跨项目动态路由）：list | register [path] [--name <alias>] | remove <name>
  preset                可复用泛任务预设库：list | show <name> | save <name> | capture <name> | remove <name>
  memory                跨会话经验记忆库（aap run 自动检索注入与正负反馈）：list | add | learn --from-task <id> | search | stats | prune | compact | remove
  capabilities          一键能力发现（离线输出全部工作流、预设、MCP 与入口契约，Agent 首选）
  workflow              工作流目录与推荐：list [--local|--all] | show <id> [--local] | recommend "<目标>" [--local] |
                        route "<目标>" [--workflow <id>] | enable <id> | disable <id> | add <file> | remove <id>
  trace                 全量 Trace 归档与根因/优化分析：list [--source workflow|browser|desktop|all] [--limit N] | analyze [--days N] [--emit-plan <file.json>]
  doctor                本机全链路自检与自愈：doctor [--fix] [--json]（含 t3-providers 实例一致性）
  audit                 离线架构健康度与收敛性量化审计：audit [--max-lines N] [--json]（core/sdk 纯净度、CLI 分层、文件复杂度、记忆库健康，输出 0..100 分与 convergent|warning|drifted）
  task                  任务管理：list | get | submit | cancel | archive | unarchive | delete | tree |
                        trace | routing | rerun-plan | rerun | replan | decide | preview | watch
  status [taskId]       Workflow 实例总览与任务 DAG
                        选项：--watch|-w  --interval <ms>  --task <id>  --limit <N>  --all
  inbox                 查看「待我决定」收件箱（待审批 + 待验收）
  approval              人工审批：list | decide <approvalId>
  context               共享上下文：list | get | write
  mcp                   本机 MCP 目录：list | config | install | serve
  update                统一版本检查、一键升级与回滚：status | check | apply | rollback
  version               发行版本信息（支持 --local / --all 查看全组件版本）
  health                健康探针与迁移完整性

命令域（本机服务与运行运维）：
  service               本机服务启停与状态（Windows、Linux、macOS）：
                        status | start | stop | restart [--no-wait] [--wait-ms N] |
                        check-config | migrate
  worker                多 Worker 池：list | drain <workerId> | reap
  observability         任务分布、连接池水位与路线图遥测
  backup / restore      隔离数据备份与恢复

命令域（AAP 仓库工程专用 — 仅限 AAP 源码仓库内开发/发版使用）：
  service               build | test | docs-check | harness-check
  rsi                   自迭代治理：status | improvements | roadmap | tracks |
                        audit-proposal | proposals | record-proposal | approve-proposal
  release               不可变发行管理：status | pack | verify | activate | rollback
  workbench             查看工作台快照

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
  run: `aap run — Agent-First 端到端泛任务交付统一入口

用法：
  aap run ["<目标描述>"] [--preset <name> | --spec <file.json|->] [--workflow <id>] [--title <标题>]
                         [--repo <path>] [--base-commit <sha>] [--paths <a,b>] [--acceptance <标准1;标准2>]
                         [--input <json>] [--goal <json>] [--idempotency-key <uuid>]
                         [--scale <1..5>] [--scale-strategy best|race] [--save-preset <name>] [--report <file.md>]
                         [--no-learn] [--no-memory] [--no-wait] [--timeout-ms <ms>] [--auto-accept] [--dry-run] [--json]

说明：
  - 省略 --workflow 时自动按目标描述推荐最匹配工作流；在 Git 仓库内自动探测 repository 与 baseCommit。
  - 支持 --preset <name>（复用 aap preset save 沉淀的配方）或 --spec <file.json> 零转义派单。
  - 传 --scale <2..5> 开启高并发多候选缩放（Best-of-N 择优 --scale-strategy best 或投机竞速 race），自动注入差异化探索视角并归档落选候选；
    race 策略胜出后还会尽力取消其余未收口候选，回执 cancelledLosers / cancelledLoserErrors 如实记录结果（失败不阻断交付）。
  - 默认等待任务进入 review/终态，返回结构化 nextAction（下一步可执行命令）；传 --auto-accept 可自动验收收口。
  - 任务收口后默认自动提炼一条结构化经验（成功记目标+工作流+交付摘要，失败记根因）并按 scope+pattern 去重写入本机记忆库；
    --no-learn 显式关闭（--learn 保留向后兼容，语义仍是开启）；--no-wait 与 --dry-run 下任务尚未收口，自动跳过并如实标注。
  - 传 --dry-run 仅预览推荐工作流与自动构造的请求体，不实际派单。
`,
  preset: `aap preset — 本机可复用泛任务预设管理（单任务配方 / DAG 交付计划）

用法：
  aap preset list [--json]
  aap preset show <name> [--json]
  aap preset save <name> (--from <file.json> | --spec <json> | --spec-file <path|->) [--json]
  aap preset save <name> --from-plan <plan.json|-> [--json]
  aap preset capture <name> --from-task <taskId> [--auto-accept] [--json]
  aap preset remove <name> [--json]

说明：
  - save 默认沉淀单任务配方（goal / workflow / paths / acceptance 等），用 aap run --preset <name> 复用。
  - --from-plan 读取交付计划并经 validateDeliverPlan 校验后固化为 DAG 计划预设（list 标为「DAG计划」），
    用 aap deliver --preset <name> 复用；它与 --from / --spec / --spec-file 互斥（同时传退出 2），
    文件不可读或计划不合法同样退出 2。
`,
  batch: `aap batch — 批量并发泛任务端到端交付

用法：
  aap batch --from <tasks.json|-> [--concurrency 1..30] [--auto-accept] [--no-wait] [--dry-run] [--timeout-ms N] [--json]
`,
  deliver: `aap deliver — 复杂任务（前后端全栈 / 多模块）DAG 编排、契约接力、自动合流与端到端验收

用法：
  aap deliver init "<复杂需求目标>" [--template fullstack|modular] [--out <plan.json>] [--json]
  aap deliver (--plan <plan.json|-> | --preset <name>) [--integrate] [--target-branch <branch>] [--no-auto-accept]
              [--no-learn] [--dry-run] [--concurrency 1..16] [--timeout-ms N] [--retries 0..3]
              [--report <file.md>] [--resume-from <prev-result.json>] [--json]

说明：
  - --plan <plan.json|-> 与 --preset <name> 二选一（同时传按用法错误退出 2）；--preset 读取 aap preset save --from-plan
    固化的 deliverPlan 并再次经 validateDeliverPlan 校验后执行（预设不存在或不含 deliverPlan 同样退出 2）。
  - 按 dependsOn 拓扑并发调度，上游节点交付后自动将 candidateSha、改动文件与契约摘要注入下游节点；
  - 传 --integrate 在全部节点交付后按拓扑序自动安全 cherry-pick 合流至目标仓库并执行 finalVerify 验收命令；
  - 收口后默认自动提炼单节点与整单编排经验并回写记忆正负反馈；--no-learn 显式关闭（--learn 保留向后兼容）；
  - 节点级自动重试：计划可用 defaultRetries（全节点默认）、节点用 retries 覆盖，--retries <0..3> 在命令行统一覆盖（优先于两者）；
    节点终态为 failed/rejected/error 且仍有剩余次数时自动重新派单，本轮失败步骤 error 以「[上次尝试失败根因与规避提示]」拼入下次 goal，
    每次重试使用新的幂等键；回执每个节点带 attempts（1 表示首次成功），报告在 attempts>1 时标注「（N次尝试）」。
    --retries 非法取值（非整数或超出 0..3）按用法错误退出 2。
  - --report <file.md> 导出结构化 Markdown 端到端交付报告（概要、拓扑、节点表格、集成合流与 finalVerify 命令/exitCode/输出摘要、沉淀经验条数），
    JSON 回执额外返回 reportFile 绝对路径；--dry-run 下同样生成计划预览报告。
  - --resume-from <prev-result.json> 断点续跑：读取上一轮 aap deliver --json 完整回执，ok=true 且终态为 delivered/review 的节点直接复用
    （保留原 taskId/candidateSha/changedFiles/summary，节点标注 resumed=true），只重新派发失败节点及其下游；上游本轮被重跑时下游必须重跑。
    JSON 回执额外返回 resumedNodes 节点 ID 列表；非法文件或格式按用法错误退出 2。
`,
  repo: `aap repo — 本机多项目 Git 仓库注册表（离线可用，服务端按仓库名动态隔离路由）

用法：
  aap repo list [--json]
  aap repo register [path] [--name <alias>] [--json]
  aap repo remove <name> [--json]
`,
  capabilities: `aap capabilities — Agent-First 一键能力发现（离线可用）

用法：
  aap capabilities [--json]
`,
  memory: `aap memory — 本机跨会话经验记忆库（离线可用，aap run 自动注入相关经验）

用法：
  aap memory list [--scope <scope>] [--tag <tag>] [--json]
  aap memory add --pattern "<触发场景>" --guidance "<可执行经验>" [--scope global|<repo>] [--tags a,b] [--json]
  aap memory learn --from-task <taskId> [--json]
  aap memory search "<目标描述>" [--scope <scope>] [--limit N] [--json]
  aap memory stats [--json]
  aap memory prune [--max-entries N] [--dry-run] [--json]
  aap memory compact [--scope <scope>] [--threshold <0.5..0.95>] [--dry-run] [--json]
  aap memory remove <id> [--json]

说明：
  - learn 从 review / delivered / rejected / failed 任务自动提炼一条结构化经验：成功任务记目标、工作流与交付摘要，
    失败任务记失败步骤根因与复发规避；不写入任务 UUID 与绝对路径。
  - 落库按 scope（仓库名，缺省 global）+ pattern（目标@工作流）去重：命中既有条目即覆盖更新，回执 created=false。
  - prune 淘汰噪声经验：failureHits >= 2 且 successHits === 0 的条目一律移除；给出 --max-entries N 时其余条目按
    成功率与命中数排序裁剪到 N 条。--dry-run 只预览 removedIds / remaining 不落盘，回执字段 remaining 为淘汰后条数。
  - compact 做语义归并：同一 scope 且同状态维度（[成功] / [失败] / 通用互不跨状态合并）内，按 pattern+tags 的
    词元集合（中文二元组 + 英文词元）计算 Jaccard 相似度，>= --threshold（默认 0.65）归并到同簇代表条目并累加
    命中与正负反馈计数、去重合并 tags；--dry-run 只预览 groups / removedCount / remaining 不落盘。
`,
  doctor: `aap doctor — 本机全链路环境体检（CLI / MCP 热重载 / 扩展 / Native Host / Desktop Helper / GitHub 认证 / T3 Provider 实例一致性）

用法：
  aap doctor [--fix] [--json]

说明：
  - t3-providers 检查读取 T3CODE_HOME（默认 ~/.t3）下 userdata/settings.json 的 providerInstances，
    比对已启用工作流引用的 t3Providers.instance；缺失或未启用时输出 WARN，并列出本机可用实例名与映射建议。
  - 该项只产出 OK/WARN，不改变 doctor 的退出码与整体 ok 判定；设置文件缺失时如实 WARN。
`,
  audit: `aap audit — 离线架构健康度与收敛性量化审计（不连接服务，只读源码与本机记忆库）

用法：
  aap audit [--max-lines N] [--json]

说明：
  - 扫描目标仓库（默认 AAP 仓库根，可用 AAP_REPO_ROOT 覆盖），输出结构化报告：
    { ok, score (0..100), status (convergent|warning|drifted), checks[], oversizedFiles[] }。
  - 五项检查：
    a) core-purity   packages/core/src/*.ts 只允许 node: 标准库与相对导入（红线）；
    b) sdk-purity    packages/sdk/src/*.ts 不得导入任何 node: 内置模块（红线）；
    c) cli-layering  src/cli/**/*.ts 不得直接导入 pg、src/postgres/ 或 src/server/（红线）；
    d) file-complexity 统计 src/cli 与 packages/*/src 的文件数、平均/最大行数与超大文件清单；
    e) memory-health 读取本机记忆库，统计总条数、命中、正负反馈与高失败零成功噪声条目。
  - 评分：100 分起扣；任一红线 fail 扣 35 分且 status=drifted、ok=false；
    每项 warn 扣 10 分（无 fail 时为 warning、ok=true）；全 ok 为 convergent、100 分、ok=true。
  - --max-lines N 覆盖超大文件阈值（默认 800，必须为正整数；非法取值退出 2）。
  - 退出码 0 只表示审计执行成功；是否漂移请看 status / ok 字段，便于脚本按结论分流。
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
                [--archived | --all]
  aap task get <taskId>
  aap task submit --workflow <wf> --title <标题> (--input <json> | --input-file <path|->)
                  [--goal <json> | --goal-file <path|->] [--idempotency-key <uuid>]
                  [--wait] [--timeout-ms <ms>]
  aap task preview <taskId> [--version <N>] [--out <filePath>]
  aap task decide <taskId> --decision accept|reject [--version <N>] [--sha256 <hex>]
  aap task cancel <taskId> [--reason <text>]           # 取消 queued/running/review 任务（未完成步骤转 superseded）
  aap task archive <taskId>                            # 归档 delivered / rejected / failed 任务
  aap task unarchive <taskId>                          # 将已归档任务原样恢复到原状态
  aap task delete <taskId>                             # 仅允许删除已归档的任务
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
  - cancel 只接受 queued / running / review；未完成步骤转 superseded、租约被清空、任务转 rejected；
    已 rejected 的任务幂等返回（alreadyCancelled=true），delivered / failed 返回冲突。

示例：
  # 代码快速修复（单节点闭环）
  aap task submit --workflow agent.code-quick-fix.v1 --title "修复边界校验" \\
    --input '{"repository":"my-repo","baseCommit":"<40位SHA>","allowedPaths":["src/"],"originalRequest":"修复空值校验"}' \\
    --goal '{"objective":"修复空值校验","acceptance":["单测通过"]}' \\
    --wait --timeout-ms 300000 --json

  # 标准代码交付（设计 -> 开发 -> 独立评审 -> 验收）
  aap task submit --workflow agent.code-delivery.v1 --title "新增导出接口" \\
    --input '{"repository":"my-repo","baseCommit":"<40位SHA>","allowedPaths":["src/"],"originalRequest":"新增导出接口并兼容旧调用方"}' \\
    --goal '{"objective":"新增导出接口","acceptance":["接口与回归测试通过"]}' \\
    --wait --timeout-ms 600000 --json

  # 预览与验收
  aap task preview <taskId> --json
  aap task decide <taskId> --decision accept --json
`,
  workflow: `aap workflow — 工作流发现、本机启用选择、智能路由与本地工作流管理

用法：
  aap workflow list [--local|--all] [--json]
  aap workflow show <workflowId> [--local] [--json]
  aap workflow recommend "<目标描述>" [--local] [--json]
  aap workflow route "<目标描述>" [--workflow <id>] [--json]
  aap workflow enable <workflowId> [--json]
  aap workflow disable <workflowId> [--json]
  aap workflow add <file.json> [--name <target.json>] [--json]
  aap workflow remove <workflowId> [--json]

说明：
  - 产品内置共享工作流随 aap 安装/更新自动同步；本机自定义与覆盖放在 ~/.local/share/aap/workflows/。
  - 默认 list/show 查询运行中的 AAP 服务；加 --local 或 --all 查看本机已安装的内置+本地目录与启用状态。
  - enable / disable / add / remove 修改本机目录，重启 AAP 服务后生效。
  - route 纯离线诊断：按目标描述从本机合并目录推荐工作流（或 --workflow 显式指定），展开全部 DAG 节点的
    defaultT3 + backupT3 降级链（实例、模型、思考强度、primary/backup），并比对 T3CODE_HOME（默认 ~/.t3）
    userdata/settings.json 的 providerInstances 判定 ready / missingInstances；不连接服务端，不发派单。
    目标为空且未传 --workflow、或指定的工作流不存在时按用法错误退出 2。
  - 派单前先调用 aap workflow show <workflowId> --json 读取严格 inputSchema 与字段说明。
`,
  trace: `aap trace — 全量工作流 / Browser Use / Computer Use Trace 归档浏览、失败根因聚类与流程优化分析

用法：
  aap trace list [--source workflow|browser|desktop|all] [--workflow <id>] [--status <st>] [--limit <N>] [--dir <path>] [--json]
  aap trace analyze [--source workflow|browser|desktop|all] [--days <N>] [--workflow <id>] [--dir <path>] [--emit-plan <file.json>] [--plan-workflow <id>] [--json]

说明：
  - 默认 --source workflow 读取 ~/.local/share/aap/traces/dev/ 下的工作流归档；传 --source all|browser|desktop 可统一聚合 Browser Use 与 Computer Use 的 index.jsonl 轨迹。
  - trace analyze 会聚合成功率、P95 耗时、失败根因聚类与 backupT3 降级热点，输出可执行优化建议，适合定期巡检。
  - --emit-plan <file.json> 把分析结论（高频失败根因 / 慢工作流 / 降级热点，最多 3 个节点，id 为 fix-1..fix-N）翻译成
    可直接喂给 aap deliver --plan <file.json> 执行的合法 DAG 计划，自动递归创建父目录；无异常时生成一个基线巡检与性能基线巩固节点。
    --json 回执额外带 emittedPlanFile（绝对路径）与 emittedPlan；--emit-plan 取值为空或仅传标志本身按用法错误退出 2。
  - --plan-workflow <id> 指定计划节点的工作流，缺省 agent.code-quick-fix.v1。
`,
  status: `aap status — Workflow 实例总览与任务 DAG

用法：
  aap status [taskId] [--task <id>] [--watch|-w] [--interval <ms>] [--limit <N>] [--all] [--max-ticks <N>]

说明：
  - 总览按 Workflow 分组，每个运行实例显示一行阶段。传任务 ID 展开详细 DAG。
  - --limit 范围 1..50（终端默认 50、--json 默认 5）；--interval 最小 200ms（默认 1500ms）。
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
  traces: 'trace',
  presets: 'preset',
  obs: 'observability',
};

const CLI_DOMAINS = [
  'run', 'deliver', 'batch', 'repo', 'preset', 'memory', 'capabilities', 'status', 'health', 'version', 'update', 'doctor', 'audit', 'observability', 'workbench', 'workflow', 'trace',
  'task', 'inbox', 'approval', 'context', 'worker',
  'rsi', 'service', 'release', 'backup', 'restore', 'mcp',
] as const;

const LOCAL_ONLY_DOMAINS = new Set(['service', 'release', 'backup', 'restore', 'mcp', 'update', 'doctor', 'audit', 'capabilities', 'repo', 'trace', 'traces']);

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
    const isLocalWorkflow = (domain === 'workflow' || domain === 'workflows')
      && (flagBool(parsed, 'local', false) || flagBool(parsed, 'all', false)
        || ['enable', 'disable', 'add', 'install', 'remove', 'rm', 'scaffold', 'validate', 'route'].includes(action ?? ''));
    const isLocalPreset = (domain === 'preset' || domain === 'presets') && action !== 'capture';
    const isLocalMemory = domain === 'memory' && action !== 'learn';
    const isLocalDeliver = domain === 'deliver' && action === 'init';
    const isLocalOnly = LOCAL_ONLY_DOMAINS.has(domain)
      || isLocalWorkflow
      || isLocalPreset
      || isLocalMemory
      || isLocalDeliver
      || (domain === 'version' && flagBool(parsed, 'local', false));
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
      case 'doctor':
        return await runDoctorCommand(ctx, parsed);
      case 'audit':
        return await runAuditCommand(ctx, parsed);
      case 'run':
        await runEndToEndCommand(ctx, [action, ...rest].filter((v): v is string => Boolean(v)), parsed);
        return EXIT_OK;
      case 'batch':
        await runBatchCommand(ctx, parsed);
        return EXIT_OK;
      case 'deliver':
        return await runDeliverCommand(ctx, action, rest, parsed);
      case 'repo':
        return await runRepoCommand(ctx, action, rest, parsed);
      case 'preset':
      case 'presets':
        return await runPresetCommand(ctx, action, rest, parsed);
      case 'capabilities':
        return await runCapabilitiesCommand(ctx);
      case 'memory':
        return await runMemoryCommand(ctx, action, rest, parsed);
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
      case 'trace':
      case 'traces':
        await runTraceCommand(ctx, action, rest, parsed);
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
