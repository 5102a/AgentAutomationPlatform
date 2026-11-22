import { isTcbProtected } from './policy.ts';

export const stages = [
  { id: '01-cursor-query', title: '重连只读取事件游标' },
  { id: '02-drain-backlog', title: '积压事件连续分页' },
  { id: '03-aap-phase-01', title: 'AAP 全项目任务清单持久化' },
  { id: '04-aap-phase-02', title: 'AAP 第二阶段通用任务内核' },
  { id: '05-aap-phase-03', title: 'AAP 第三阶段执行契约与适配器' },
  { id: '06-aap-phase-04', title: 'AAP 第四阶段决策权限、预算与对账' },
  { id: '07-aap-phase-05', title: 'AAP 第五阶段真实 Trace 自迭代与独立评测' },
  { id: '08-aap-phase-06', title: 'AAP 第六阶段 ACP 与非 ACP 业务真实交付' },
  { id: '09-aap-phase-07', title: 'AAP 第七阶段 SDK、观测与备份恢复' },
  { id: '10-aap-phase-08', title: 'AAP 第八阶段发布包、隔离在途回滚与全架构联验' },
] as const;
export const heartbeatStage = '11-sse-heartbeat';
export const previewCacheStage = '12-preview-cache';
export const harnessContextStage = '13-harness-context';
export const harnessSkillsStage = '14-harness-skills';
export const harnessGuardrailsStage = '15-harness-guardrails';
export const continuousTopics = [
  { id: heartbeatStage, title: 'SSE 空闲连接缺少心跳', evidence: 'task-review', mode: 'patch' },
  { id: previewCacheStage, title: '产物预览的禁止缓存响应头被覆盖', evidence: 'public-preview', mode: 'patch' },
  { id: harnessContextStage, title: '优化工程上下文与模块导航结构', evidence: 'task-review', mode: 'scoped' },
  { id: harnessSkillsStage, title: '构建仓库级 AI Skills 体系', evidence: 'task-review', mode: 'scoped' },
  { id: harnessGuardrailsStage, title: '建立可执行工程 Harness 护栏检查', evidence: 'task-review', mode: 'scoped' },
] as const;
export const continuousStages = continuousTopics.map(topic => topic.id);
export type ContinuousStage = typeof continuousStages[number];
export type ScopedStage = typeof harnessContextStage | typeof harnessSkillsStage | typeof harnessGuardrailsStage;
export type StageId = typeof stages[number]['id'] | ContinuousStage;

export function isContinuousStage(stage: string): stage is ContinuousStage {
  return continuousStages.some(id => id === stage);
}

// A controlled, open-ended topic: the agent may edit any path inside the registered
// allowlist, but nothing else. Patch topics keep their exact expected bytes.
export function isScopedStage(stage: string): stage is ScopedStage {
  return stage === harnessContextStage || stage === harnessSkillsStage || stage === harnessGuardrailsStage;
}

export function isPatchStage(stage: string): stage is StageId {
  return stage === '01-cursor-query' || stage === '02-drain-backlog' ||
    stage === heartbeatStage || stage === previewCacheStage;
}

export interface ScopedTopicSpec {
  // Entries ending in '/' allow every relative path below that directory; the
  // others are exact relative file paths.
  readonly allowedPaths: readonly string[];
  readonly brief: string;
}

const harnessContextBrief = `优化工程上下文与模块导航结构。你是 DeepSeek 开发执行者，当前隔离工作树只做工程 Harness 选题 13-harness-context，基线已通过独立评测。先读 AGENTS.md、README.md、docs/README.md、docs/architecture.md、docs/agent-workflow.md，确认真实已有的文档结构再动手。

目标：为后续开发 Agent 构建 AI 友好的工程上下文与模块导航，让新 Agent 检出仓库后能按任务类型直接找到正确源码入口和边界。要求：
1 新建 docs/harness.md 作为工程 Harness 总览与上下文地图，正文不少于 400 字，必须包含五个部分：① 分层上下文读取顺序，按新增工作流、修改任务契约、扩展 RSI 选题、改动 UIG、发布与回滚等任务类型分别说明先读什么；② 核心模块边界与依赖红线；③ Windows 无控制台执行契约；④ 数据库迁移不可变契约；⑤ 常用验证与发布命令速查。
2 模块边界部分必须使用真实存在的仓库相对 Markdown 链接覆盖 packages/core/src/index.ts、packages/sdk/src/index.ts、apps/uig/src/main.tsx、src/postgres/tasks.ts、src/rsi/runner.ts、src/server/http.ts，并明确写出：packages/core 零第三方运行时依赖；apps/uig 只依赖 @aap/sdk；src/execution 隔离外部协议；src/mv 只读 ACP 素材。
3 Windows 部分写出 pythonw.exe scripts/windows.pyw、CREATE_NO_WINDOW 与 windowsHide: true 的完整隐藏进程链要求。
4 迁移部分写明既有迁移文件不可修改，结构变更只能追加新迁移并在 src/postgres/migrate.ts 登记。
5 更新 AGENTS.md 与 docs/README.md 的导航入口，使 docs/harness.md 可从这两处直接到达；确认 CLAUDE.md 仍指向 @AGENTS.md，不要改变其指向。
6 保持既有文档与源码链接全部有效，不得新增死链、绝对路径链接或越界链接。

只允许修改下列白名单内的仓库相对路径，不得改动源码、脚本、测试或迁移。验证由监督进程独立完成，你不得自行运行命令或提交。完成后报告改动文件与验证方法，勿自行提交。`;

const harnessSkillsBrief = `构建仓库级 AI Skills 体系。你是 DeepSeek 开发执行者，当前隔离工作树只做工程 Harness 选题 14-harness-skills。先读 AGENTS.md、docs/README.md、docs/harness.md、docs/agent-workflow.md、src/server/http.ts、src/rsi/plan.ts，确认真实入口与文档风格再动手。

目标：把仓库里反复用到的操作固化为可被 AI 直接加载的 Skills。要求：
1 在 .agents/skills/ 下创建四个 Skill 目录与文件：.agents/skills/add-workflow/SKILL.md、.agents/skills/add-rsi-topic/SKILL.md、.agents/skills/release-and-rollback/SKILL.md、.agents/skills/db-migration/SKILL.md。
2 每个 SKILL.md 第一行必须是 ---，随后是标准 YAML frontmatter：name 必须与所在目录名完全一致，description 为至少 10 个字符的中文触发说明，再以单独一行 --- 结束。
3 每个 SKILL.md 正文必须包含：触发条件、权威源码入口、分步操作规范、验证命令、禁止事项与边界红线。权威源码入口必须使用从该 SKILL.md 所在目录出发的真实相对 Markdown 链接（例如 ../../../src/server/http.ts），禁止死链与绝对路径，每个文件至少包含一个有效相对文件链接。
4 更新 AGENTS.md 和 docs/harness.md，增加「仓库级 Skills 索引」章节，用有效相对链接指向上述全部四个 SKILL.md。
5 保持既有文档链接有效，不新增死链或绝对路径链接。

只允许修改下列白名单内的仓库相对路径，不得改动源码、脚本、测试或迁移。验证由监督进程独立完成，你不得自行运行命令或提交。完成后报告改动文件与验证方法，勿自行提交。`;

const harnessGuardrailsBrief = `强化并回归既有工程 Harness 护栏检查。你是 DeepSeek 开发执行者，当前隔离工作树只做工程 Harness 选题 15-harness-guardrails。先读 AGENTS.md、package.json、tests/harness.test.ts、docs/operations.md，确认真实结构再动手。

重要边界：scripts/check-harness.mjs 与 scripts/windows.pyw 是永久不可自改的 TCB 红线（它们是验收判据与隐藏进程链本身），本选题不得修改它们，也不得修改 migrations/。你只能在白名单内的非 TCB 文件上工作。

目标：在不触碰 TCB 的前提下让工程护栏可回归、可执行。要求：
1 扩充 tests/harness.test.ts：使用 node:test 与 node:assert/strict，spawn/execFile 必须带 windowsHide: true。必须覆盖至少三类用例：① scripts/check-harness.mjs 在本仓库以退出码 0 结束；② 在临时目录副本中给 packages/core/src 注入外部包 import，断言脚本返回非 0 退出码；③ 破坏 .agents/skills/*/SKILL.md 的 frontmatter，断言脚本返回非 0 退出码。每个用例结束必须清理临时目录，失败路径也要清理。
2 确认 package.json 的 scripts["check:harness"] 仍为 node scripts/check-harness.mjs，scripts.test 中仍登记 tests/harness.test.ts；若登记缺失可补齐，但不得改动其它已有脚本或新增依赖。
3 更新 docs/operations.md 与 docs/harness.md，补充 harness-check 的校验入口、退出码约定与失败处理顺序，保持全部链接有效。
4 保持既有文档与源码链接全部有效，不得新增死链、绝对路径链接或越界链接。

只允许修改下列白名单内的仓库相对路径，不得改动其他源码、脚本、测试或迁移。验证由监督进程独立完成，你不得自行运行命令或提交。完成后报告改动文件与验证方法，勿自行提交。`;

const scopedSpecs: Readonly<Record<ScopedStage, ScopedTopicSpec>> = {
  [harnessContextStage]: {
    allowedPaths: [
      'AGENTS.md', 'CLAUDE.md', 'README.md', 'docs/README.md', 'docs/architecture.md',
      'docs/agent-workflow.md', 'docs/harness.md',
    ],
    brief: harnessContextBrief,
  },
  [harnessSkillsStage]: {
    allowedPaths: ['.agents/skills/', 'AGENTS.md', 'docs/README.md', 'docs/harness.md', 'docs/agent-workflow.md'],
    brief: harnessSkillsBrief,
  },
  [harnessGuardrailsStage]: {
    // 白名单里刻意不含 scripts/check-harness.mjs 与 scripts/windows.pyw：
    // 两者都是 TCB 红线（验收判据与隐藏进程链本身），候选不得触碰。留下的
    // 只是可以合法演进的工程资产：测试、包脚本、文档。
    allowedPaths: [
      'package.json', 'tests/harness.test.ts',
      'docs/harness.md', 'docs/operations.md', 'docs/agent-workflow.md', 'AGENTS.md',
    ],
    brief: harnessGuardrailsBrief,
  },
};

// 防漂移硬断言：模块加载期就核对「作用域白名单」与「TCB 红线」没有交集。
//
// 这是本轮 P0-2 的根因：15-harness-guardrails 的白名单曾把 check-harness.mjs 与
// windows.pyw 放进去，「候选可改自己的判据」这条硬边界就静默失效了。作用域白名单
// 是人工登记的数据，很容易在下一次选题演进时被顺手扩大；把交叉检测放进模块
// 加载期，任何一次写入都会让进程直接起不来，而不是带着漏洞跑一整轮。
for (const [stage, spec] of Object.entries(scopedSpecs) as Array<[ScopedStage, ScopedTopicSpec]>) {
  for (const allowed of spec.allowedPaths) {
    // 目录条目自带结尾斜杠，它本身不是一条合法的仓库相对文件路径（会出现空段），
    // 因此按其下的一个代表性文件判定：该文件命中 TCB，说明整个目录都在 TCB 内。
    const probe = allowed.endsWith('/') ? `${allowed}__tcb_drift_probe__` : allowed;
    if (isTcbProtected(probe)) {
      throw new Error(`作用域白名单越界：${stage} 允许修改的 ${allowed} 命中 TCB 红线，拒绝启动。`);
    }
  }
}

export function scopedTopic(stage: ScopedStage): ScopedTopicSpec {
  return scopedSpecs[stage];
}

// Only normalized, repository-relative paths can match a scoped allowlist. Any
// escape attempt (absolute path, drive letter, backslash, '.'/'..' segment, empty
// segment) and the local sandbox configuration are rejected before matching.
export function isPathAllowed(stage: string, relativePath: string): boolean {
  if (!isScopedStage(stage) || !relativePath) return false;
  if (relativePath.includes('\\') || relativePath.startsWith('/') ||
      /^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('.claude/')) return false;
  if (relativePath.split('/').some(part => part === '' || part === '.' || part === '..')) return false;
  return scopedSpecs[stage].allowedPaths.some(allowed => allowed.endsWith('/')
    ? relativePath.startsWith(allowed) && relativePath.length > allowed.length
    : relativePath === allowed);
}

// 第八阶段是当前八阶段路线图的终点。通过后不再派发新阶段，也不新增阶段。
export const ROADMAP_FINAL_PHASE = 8;
export function roadmapComplete(phaseNo: number) {
  return phaseNo >= ROADMAP_FINAL_PHASE;
}

const tasks = 'src/postgres/tasks.ts';
const http = 'src/server/http.ts';
const method = `  async eventCursor(id: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ event_seq: number }>(
      'SELECT event_seq FROM tasks WHERE id=$1', [id]);
    if (!row) throw new TaskMissing('任务不存在。');
    return row.event_seq;
  }

`;

export function edits(stage: StageId) {
  if (stage === previewCacheStage) return [{
    file: http,
    before: "return reply.header('cache-control', 'no-store').type(type).sendFile(file.name, options.artifactDir);",
    after: "return reply.header('cache-control', 'no-store').type(type).sendFile(file.name, options.artifactDir, { cacheControl: false });",
  }];
  if (stage === heartbeatStage) return [
    { file: http, before: '    let cursor = after;\n', after: '    let cursor = after;\n    let heartbeatAt = Date.now() + 5000;\n' },
    {
      file: http,
      before: '      if (events.length < 100) await pause(400, undefined, { signal: stop.signal });',
      after: `      const now = Date.now();
      if (events.length) {
        heartbeatAt = now + 5000;
      } else if (!stop.signal.aborted && now >= heartbeatAt && now < deadline) {
        if (!stream.write(': heartbeat\\n\\n')) {
          await once(stream, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) });
        }
        heartbeatAt = now + 5000;
      }
      if (events.length < 100) await pause(400, undefined, { signal: stop.signal });`,
    },
  ];
  return stage === '01-cursor-query' ? [
    { file: tasks, before: '  async eventsAfter(id: string, seq: number) {', after: method + '  async eventsAfter(id: string, seq: number) {' },
    { file: http, before: 'const current = await tasks.snapshot(request.params.id);', after: 'const current = await tasks.eventCursor(request.params.id);' },
    { file: http, before: 'Number(last) > current.cursor', after: 'Number(last) > current' },
  ] : [
    { file: http, before: 'await pause(400, undefined, { signal: stop.signal });', after: 'if (events.length < 100) await pause(400, undefined, { signal: stop.signal });' },
  ];
}

export function canonical(source: string) {
  return source.replaceAll('\r\n', '\n').trimEnd();
}

export function expectedChanges(stage: StageId, baseline: Record<string, string>) {
  const changes = { ...baseline };
  for (const {file, before, after} of edits(stage)) {
    const source = changes[file];
    if (source.split(before).length !== 2) throw new Error('基线未找到唯一改进点');
    changes[file] = source.replace(before, after);
  }
  return changes;
}

export const aapRoadmapBrief = "实施 AAP 第一阶段「全项目任务清单持久化」。你是 DeepSeek 开发执行者，当前工作树只做第一阶段。先读 AGENTS.md、src/rsi/runner.ts、src/rsi/store.ts、migrations、tests/postgres.test.ts 和 src/server/http.ts。\n\n将八个阶段登记成可持久恢复的有序路线图，阶段完成须由独立评测证据驱动。顺序是：\n1 全项目任务清单、依赖、基线、回执与重启续跑\n2 通用任务内核、跨任务依赖、动态委派和恢复\n3 T3 Code/Herdr/本地执行契约、统一 DeepSeek 与 AsterGate\n4 权限、预算、幂等、撤权与对账\n5 真实 Trace 驱动的隔离自迭代和独立评测\n6 ACP 与非 ACP 业务真实交付\n7 UIG、SDK、可观测性、备份与恢复\n8 发布、在途回滚与架构总验收\n\n实现要求：\n- 建立 PostgreSQL 迁移和小的服务端仓储模块，持久化全部阶段、每阶段依赖、工作单/执行尝试、当前基线 SHA、T3 会话、候选 SHA、评测证据、错误与时间。使用唯一约束与事务行锁保护同阶段并发，稳定工作单 ID 实现同请求重放。阻止后续阶段因重启、重复回执或旧候选提前开始。\n- 支持用上一项已通过独立验收的候选作为下一阶段基线。失败保留尝试和证据，下一次修复用新的尝试，限制同一时刻可运行的阶段，不能清空失败或用同一个 ID 覆盖历史。基线、候选和评测结果必须绑定同一次尝试。初始状态全部待办（可将第一阶段显示为当前，但不要伪造验收）。已有两次 SSE 改动历史仍留在 rsi_stages。\n- 提供 GET /api/v1/aap/roadmap 只读入口，返回阶段、当前激活工作及尝试记录。API 沿用现有本机 Host 校验。不要增加通用 shell 或公网写入接口。\n- 写隔离 PostgreSQL 回归用例，至少确保预置顺序/依赖、第一阶段评测前禁止推进、错 SHA 不得晋级、重复与并发回执、失败重试留档、重建仓储对象后从原队列恢复、第二阶段只继承已验证基线。独立评测由监督进程运行。\n- 复用现有 PgTasks/RSI 约定和 migrate 文件列表。允许修改 migrations/004_aap_roadmap.sql、src/postgres/migrate.ts、src/rsi 下新的 roadmap.ts、src/server/http.ts、新的 tests/roadmap.test.ts 和 README.md。优先小实现，别改任务原行为或做第二阶段的执行。勿自动提交。\n- Windows 只用 Read/Edit/Write，禁 shell、外部网络/MCP、另派 Agent、执行测试、登录与部署。不要读取 .env 或其他工作树。完成后报告调用点与验证方法。";

export const aapPhase02Brief = "实施 AAP 第二阶段「通用任务内核」。你是 DeepSeek 开发执行者，当前隔离工作树只做第二阶段，基线已通过第一阶段独立验收。先读 AGENTS.md、packages/core/src/index.ts、src/postgres/tasks.ts 和 tests/postgres.test.ts，确认真实已有实现再动手。\n\n目标：复用已有 PgTasks 和 @aap/core，补齐跨任务依赖与动态委派。要求全部在数据库事务内完成：委派去重（稳定幂等键）、依赖循环校验（拒绝自环与间接环）、防陈旧回执（版本/租约不符不得采纳）、重启后从持久状态恢复。可能需新增迁移，但不得改动既有迁移文件。补隔离 PostgreSQL 回归测试，覆盖并发派发、循环拒绝、陈旧回执和重启恢复。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、访问用户数据或生产环境，也不得执行测试或登录。只用 Read/Edit/Write，Windows 后台命令一律不做。优先小实现，保持既有 PgTasks 行为兼容。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase03Brief = "实施 AAP 第三阶段「执行契约与适配器」。你是 DeepSeek 开发执行者，当前隔离工作树只做第三阶段，基线已通过第二阶段独立验收。先读 AGENTS.md、packages/core/src/index.ts 和 src/rsi/runner.ts，确认真实已有契约再动手，不要扩展阅读。\n\n目标：复用 packages/core 的 ExecutionBackend 与这套 RSI runner，抽出隔离的 AgentExecutor 接口：派单、查状态、恢复、取消与回执，并按工作单幂等。T3 只作为该接口的适配器，现有 runner 派单与对账行为保持兼容。Herdr 优先 headless server + CLI JSON，不依赖桌面；Windows 本地命名管道 API 可作为补充。原生 Claude Code、Codex、Pi、OMP 组合执行时统一显式指定 DeepSeek（模型 deepseek-v4.1-flash，effort high），并保留可替换的本地执行入口、AsterGate 路由能力以及身份与版本回执。所有 Windows 进程走已验证的 pythonw + subprocess.CREATE_NO_WINDOW 隐藏链（绝对程序路径、参数列表），不得仅依赖 windowsHide，也不得弹出后台控制台。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、在候选里安装或检索凭据、用户会话或全局 hooks、读取 .env、访问用户数据或生产环境，也不得执行测试或登录。只用 Read/Edit/Write，Windows 后台命令一律不做。验证由监督进程独立完成，你不得自行运行或提交。改动集中在核心契约、RSI adapters 和小型单元测试；禁止 UI 改动与领域真实副作用。优先小实现，保持既有行为兼容。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase04Brief = "实施 AAP 第四阶段「决策权限、预算与对账」。你是 DeepSeek 开发执行者，当前隔离工作树只做第四阶段，基线已通过第三阶段独立验收；阶段三候选未通过或未等于当前 HEAD 时不得派发本工作单。先读 AGENTS.md、src/rsi/runner.ts、src/rsi/roadmap.ts、src/postgres/tasks.ts 和 migrations，确认真实已有实现再动手。\n\n目标：为每个决定建立可审计的决策权限（谁可批准、晋级、付款、发布）；实现预算占用与结算，事务内预留、幂等扣减、失败释放，禁止超占；使用稳定幂等键保证重复派单与回执只生效一次；提供撤权入口，撤权后立即阻止新的副作用；为取消、超时、外部回执不明等不确定外部操作建立持久对账账本，只能按唯一外部标识收敛，不得猜测成功或重复执行。保留 ACP 未确认承载边界：ACP 的成片确认、发布与付款仍走 ACP 权威入口，本阶段只做账本与授权边界；真实侧效应必须经显式授权，不得自行提交、迁移、付费或发布。新增迁移不得改动既有迁移文件，补隔离 PostgreSQL 测试覆盖并发占用、幂等重放、撤权与不确定回执对账。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、访问用户数据或生产环境；不得执行测试、登录或触发真实外部操作。只用 Read/Edit/Write，Windows 后台命令一律不做。优先小实现，保持既有行为兼容。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase05Brief = "实施 AAP 第五阶段「真实 Trace 驱动的隔离自迭代与独立评测」。你是 DeepSeek 开发执行者，当前隔离工作树只做第五阶段的运行时闭环，基线已通过第四阶段独立验收；第四阶段候选未通过或未等于当前 HEAD 时不得派发本工作单。\n\n目标：从真实 Trace 取证并稳定去重，形成可复现的工作单；DeepSeek 通过可替换执行器只在 Git 隔离目录中修改本工作单允许的文件范围；独立评测必须使用可信测试入口，与开发工作树和凭据隔离，并记录基线 SHA、候选 SHA 和评测回执；只有全部规则通过才晋级，失败保留尝试与证据并留档，重启后按持久状态精确恢复，未知外部操作只沿 inspect 对账且不得重发，并尊重第四阶段的权限、预算、撤权和账本。接入既有 aapPhases 自动晋级，只有阶段四通过且候选等于 HEAD 才派单。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、真实业务副作用、访问用户数据或生产环境；不得执行测试、登录或触发真实外部操作。只用 Read/Edit/Write，Windows 后台命令一律不做。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase06Brief = "实施 AAP 第六阶段「ACP 与非 ACP 业务真实本地交付」。你是 DeepSeek 开发执行者，当前隔离工作树只做第六阶段，基线已通过第五阶段独立验收；第五阶段候选未通过或未等于当前 HEAD 时不得派发本工作单。先读 AGENTS.md、README.md、packages/sdk/src/index.ts、src/server/http.ts、src/postgres/tasks.ts 和现有工作流定义，确认真实已有实现再动手。\n\n目标：让 ACP 与非 ACP 两类业务都通过正常的 SDK/API/Worker 路径完成真实本地交付。复用现有工作流输入 Schema、持久任务、步骤租约、产物边界与验收回执，不新造绕过入口。旧 ACP 任务必须保持兼容，继续走 ACP 权威的成片确认、发布与付款边界。不得付费、不得公开发布、不得访问用户数据或生产环境。补最小隔离 PostgreSQL 回归，覆盖两类业务的正常派单、幂等重放与重启恢复。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、真实付费或公开发布。不得执行测试、登录或触发真实外部副作用。只用 Read/Edit/Write，Windows 后台命令一律不做。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase07Brief = "实施 AAP 第七阶段「SDK、可观测性与备份恢复」。你是 DeepSeek 开发执行者，当前隔离工作树只做第七阶段，基线已通过第六阶段独立验收；第六阶段候选未通过或未等于当前 HEAD 时不得派发本工作单。先读 AGENTS.md、README.md、packages/sdk/src、apps/uig 入口和现有 Trace 与事件存储，确认真实已有实现再动手。\n\n目标：让程序接入与可观测性在既有任务内核之上闭环，并提供可验证的备份与恢复。保持 SDK 独立可用，工作流发现、派单、读快照与事件继续只走公开接口，不把领域逻辑复制到 UI。可观测性使用现有任务事件与 Trace，补齐必要的状态与错误视图，不新增通用 shell 或公网写入入口。备份恢复必须显式、可核对，不破坏已交付产物与幂等回执。新增迁移不得改动既有迁移文件。补最小隔离 PostgreSQL 回归，覆盖派单幂等、事件游标与恢复后状态一致。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、真实付费或公开发布。不得执行测试、登录或触发真实外部副作用。只用 Read/Edit/Write，Windows 后台命令一律不做。完成后报告改动文件与验证方法，勿自动提交。";

export const aapPhase08Brief = "实施 AAP 第八阶段「发布包、隔离在途回滚与全架构联验」。你是 DeepSeek 开发执行者，当前隔离工作树只做第八阶段，基线已通过第七阶段独立验收；第七阶段候选未通过或未等于当前 HEAD 时不得派发本工作单。先读 AGENTS.md、README.md、packages/core、packages/sdk、src/server 与现有迁移，确认真实已有实现再动手。\n\n目标：产出可核对的发布包（版本、迁移列表与内容摘要、构建入口）；在隔离环境演示在途任务的回滚，不破坏已交付产物、幂等回执、租约与 Trace 历史，恢复后状态一致；对全架构做联验（核心、SDK、服务、工作台、执行器与观测）并保留真实可核对证据。不得引入绕过既有租约、版本与验收回执的旁路。备份/恢复脚本属于另一独立执行单，本工作单不得修改或重写它们。新增迁移不得改动既有迁移文件。\n\n严格禁止：Shell、PowerShell、外部网络/MCP、子 Agent、下载、部署、读取 .env 或凭据、真实付费或公开发布。不得执行测试、登录或触发真实外部副作用。只用 Read/Edit/Write，Windows 后台命令一律不做。完成后报告改动文件与验证方法，勿自动提交。";
