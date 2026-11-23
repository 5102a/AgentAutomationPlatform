import fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { JsonObject } from '@aap/core';
import fastifyStatic from '@fastify/static';

// ---------------------------------------------------------------------------
// 业务域路由模块（M7 Wave 2A 的拆分目标）。
//
// `src/server/http.ts` 此前是 2,511 行的巨石：装配、中间件、错误映射、协议投影与
// 七组路由全挤在一处，任何一个域的改动都要在同一个文件里找上下文。拆分后本文件只保留
// **装配与边界**（Fastify 实例、onRequest 护栏、错误处理器、静态与事件流），
// 各域路由住在 `src/server/routes/` 下，按域一个文件。
//
// 拆分是纯搬家：所有对外导出（`createApi`、`CreateApiOptions`、`PreviewEngine`、
// `IntegrationRunner`、`REQUIRED_MIGRATIONS_BY_CAPABILITY`、`requiredMigrationVersions`、
// `missingMigrationsMessage`、`RegisteredWorkflow`）签名不变，因此既有导入点
// （测试、`src/server/main.ts`、`scripts/rsi-eval.mjs`）零改动。
//
// TCB 同步：`src/server/routes/` 整体登记进 `src/rsi/policy.ts` 的
// `TCB_IMMUTABLE_PATHS`。拆出去的路由文件与 `http.ts` 同为信任边界——漏登记就等于
// 让候选通过「把代码挪进 routes/」绕过 TCB 保护。
// ---------------------------------------------------------------------------

import { once } from 'node:events';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { clipInput, jsonlInput } from '../contracts.ts';
import type { IntegrationRejectView } from '@aap/sdk';
import {
  acceptsCodeReviewInput, acceptsCodeWorktreeInput,
  codeReviewInput, codeReviewWorkflow, codeWorktreeInput, codeWorktreeWorkflow,
} from '../orchestration/code-workflow.ts';
import {
  AUTO_POLICY_LOCK as AUTO_POLICY_LOCK_FROM_REPO,
  AUTO_POLICY_LOCK_KEY as AUTO_POLICY_LOCK_KEY_FROM_REPO,
  AutoPolicyError,
} from '../postgres/auto-policy.ts';
import type { Source } from '../mv/source.ts';
import { defaultUigActiveFile } from './release-info.ts';
import { PgRoadmap } from '../rsi/roadmap.ts';
import { mvWorkflow } from '../mv/workflow.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { acceptsLlmBriefInput, llmBriefInput, llmBriefWorkflow } from '../local/llm-workflow.ts';
import {
  acceptsLlmTournamentInput, llmTournamentInput, llmTournamentWorkflow,
} from '../local/llm-tournament-workflow.ts';
import { acceptsLeadOrchestrateInput, leadOrchestrateInput, leadOrchestrateWorkflow } from '../orchestration/lead.ts';
import { ApprovalConflict, ApprovalMissing, PgApprovals } from '../postgres/approvals.ts';
import { ContextAccessDenied, ContextMissing, PgSharedContext } from '../postgres/context.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks, TaskConflict, TaskMissing } from '../postgres/tasks.ts';
import { WorkerRegistryError } from '../postgres/workers.ts';
import { DevTrackError } from '../postgres/dev-tracks.ts';
import { IntegrationError } from '../orchestration/integration.ts';
import { TrackPreviewError } from '../orchestration/track-preview.ts';
import {
  BUILTIN_WORKFLOW_CAPABILITIES, builtinWorkflowEntry, createWorkflowRegistry,
  type RegisteredWorkflow as RegistryWorkflow,
} from '../orchestration/workflow-registry.ts';
import {
  createOpsGuard, resolveOpsTokenFromEnv, type OpsGuard,
} from './routes/auth.ts';
import {
  REQUIRED_MIGRATIONS_BY_CAPABILITY,
  missingMigrationsMessage,
  requiredMigrationVersions,
  type ApiContext,
  type RegisteredWorkflow,
} from './routes/shared.ts';
import type { CreateApiOptions, IntegrationRunner, PreviewEngine } from './routes/contracts.ts';
import { registerRuntimeRoutes } from './routes/runtime.ts';
import { registerTaskRoutes } from './routes/tasks.ts';
import { registerAutoPolicyRoutes, autoPolicyStatusOf } from './routes/auto-policy.ts';
import { registerWorkerRoutes } from './routes/workers.ts';
import {
  devTrackStatusOf, integrationStatusOf, previewStatusOf, registerDevTrackRoutes,
} from './routes/dev-tracks.ts';
import { registerOptimizerRoutes } from './routes/optimizer.ts';
import { registerConcurrencyRoutes } from './routes/concurrency.ts';

export type {
  CreateApiOptions, IntegrationRunner, PreviewEngine, RegisteredWorkflow,
} from './routes/contracts.ts';
export {
  REQUIRED_MIGRATIONS_BY_CAPABILITY, missingMigrationsMessage, requiredMigrationVersions,
} from './routes/shared.ts';
export { OPS_TOKEN_HEADER } from './routes/auth.ts';

const prefix = '/api/v1';

// ---------------------------------------------------------------------------
// 自动放行策略的 advisory lock 键一致性守卫（M7 Wave 2A：随路由拆分保留在本文件）。
//
// 路由体搬进了 `src/server/routes/auto-policy.ts`，但**这两个常量必须留在这里**：
// `tests/auto-policy.test.ts` 对 `src/server/http.ts` 做静态核对（本文件不得出现
// 会话级咨询锁的调用形态，且必须保留 `92614012` 与 `AUTO_POLICY_LOCK_FROM_REPO`），
// 那是「HTTP 边界与仓储共用同一把锁」这条约束的回归基线。把守卫挪进路由文件会让
// 测试看不见它，等于悄悄放弃一条已有的硬断言。
//
// 这里**只做一致性核对**，不再由 HTTP 层自己加锁：advisory lock 按会话持有，HTTP
// 层若先占一条池连接持会话锁、再让仓储从同一池取第二条连接执行
// `pg_advisory_xact_lock`，两条连接之间互斥，会形成自死锁。锁、熔断复核与 accept
// 现在统一收在 `PgAutoPolicy.autoReleaseAtomically` 的单连接单事务里。
//
// 单参 bigint 锁与双参 (int, int) 锁**属于不同键空间**：两边一旦写岔，熔断与策略
// 写入会互不阻塞，而所有功能测试照样通过（曾经出现的 P2 锁键空间不一致就是这样
// 漏掉的）。导入仓储的常量做逐值比较，写岔任何一侧都会在模块加载时立即失败。
// ---------------------------------------------------------------------------
const AUTO_POLICY_LOCK = 92614012;
const AUTO_POLICY_LOCK_KEY = 1;
if (AUTO_POLICY_LOCK !== AUTO_POLICY_LOCK_FROM_REPO || AUTO_POLICY_LOCK_KEY !== AUTO_POLICY_LOCK_KEY_FROM_REPO) {
  throw new Error(
    'HTTP 层与自动放行策略仓储的 advisory lock 键不一致：'
    + `HTTP=(${AUTO_POLICY_LOCK}, ${AUTO_POLICY_LOCK_KEY})、`
    + `仓储=(${AUTO_POLICY_LOCK_FROM_REPO}, ${AUTO_POLICY_LOCK_KEY_FROM_REPO})。`,
  );
}

// ---------------------------------------------------------------------------
// 工作流装配：内置两份"永远在"（JSONL 汇总、LLM 摘要）+ 主 Agent 编排，
// 其余按装配条件（ACP 母片、受控编码、插件、调用方追加）逐项并入。
//
// 能力位（`supportsRerun` / `subtaskEligible`）不在这里声明：它是
// `BUILTIN_WORKFLOW_CAPABILITIES` 的职责，`builtinWorkflowEntry` 缺登记就直接抛错。
// 这是 M7 Wave 1A 立的规矩，接线时必须走它，否则「注册了但不知道能不能重跑」的
// 半接线状态会重新出现。
// ---------------------------------------------------------------------------
function assembleWorkflows(
  source: Source | null,
  options: CreateApiOptions,
): readonly RegisteredWorkflow[] {
  const builtin = [
    {
      title: '本地 JSON 行汇总', inputSchema: jsonlInput, flow: jsonlWorkflow(),
      accepts: acceptsJsonlInput,
    },
    {
      title: '受控 LLM 摘要', inputSchema: llmBriefInput, flow: llmBriefWorkflow(),
      accepts: acceptsLlmBriefInput,
    },
    {
      title: '受控高并发锦标赛', inputSchema: llmTournamentInput, flow: llmTournamentWorkflow(),
      accepts: acceptsLlmTournamentInput,
    },
    {
      title: '主 Agent 树状编排', inputSchema: leadOrchestrateInput, flow: leadOrchestrateWorkflow(),
      accepts: acceptsLeadOrchestrateInput,
    },
    // 受控编码与只读交叉评审只有在显式开启时才暴露：隔离环境没有 git 基线与
    // T3 执行入口，静默接单只会把任务卡在执行期失败。
    ...(options.enableCodeWorkflows === true ? [
      {
        title: '受控隔离编码', inputSchema: codeWorktreeInput, flow: codeWorktreeWorkflow(),
        accepts: acceptsCodeWorktreeInput,
      },
      {
        title: '只读交叉评审', inputSchema: codeReviewInput, flow: codeReviewWorkflow(),
        accepts: acceptsCodeReviewInput,
      },
    ] : []),
  ];
  // The ACP workflow is only registered when a confirmed source is configured.
  // A machine without AAP_ACP_RUN_ROOT still serves the non-ACP workflows.
  const acp: RegisteredWorkflow[] = source
    ? [{
      title: 'ACP 短片', inputSchema: clipInput, flow: mvWorkflow(),
      accepts: (input: unknown) => acceptsClipInput(input),
      prepare: (input: JsonObject, previous?: JsonObject) => {
        if (previous && previous.sourceRef !== source.sourceRef) throw new TaskConflict('原计划冻结的 ACP 母片不可用。');
        return { targetSeconds: input.targetSeconds, sourceRef: source.sourceRef };
      },
    }]
    : [];
  return [...acp, ...builtin, ...(options.workflows ?? [])];
}

/** ACP 输入的边界判定：只做形状校验，母片引用由 `prepare` 冻结。 */
function acceptsClipInput(input: unknown): boolean {
  return Check(clipInput, input);
}

/**
 * 把调用方给的工作流条目补成注册表条目。
 *
 * 内置键（`BUILTIN_WORKFLOW_CAPABILITIES` 里登记过的）走 `builtinWorkflowEntry`：
 * 缺能力位直接抛错，不给「注册了但不知道能不能重跑」留半接线状态。
 *
 * 非内置键（`plugin.<id>.v<n>` 这类由插件目录加载的）在 HTTP 边界上的两个能力位
 * **一律取 false**——这是刻意的 fail-closed：
 *  - HTTP 层从来不用这两个位做判定（派单/重规划只看 `accepts` 与 `flow`）；
 *  - 插件是否可重跑/可否当子任务由插件沙箱与编排层的白名单决定，HTTP 层替它声称
 *    「能重跑」等于凭空给出一条未经验证的路径。
 */
function toRegistryEntries(
  workflows: readonly RegisteredWorkflow[],
): readonly RegistryWorkflow[] {
  return workflows.map(item => {
    if (item.flow.key in BUILTIN_WORKFLOW_CAPABILITIES) {
      return builtinWorkflowEntry({
        flow: item.flow,
        title: item.title,
        inputSchema: item.inputSchema,
        accepts: item.accepts,
        ...(item.prepare === undefined ? {} : { prepare: item.prepare }),
      });
    }
    return {
      key: item.flow.key,
      ...item,
      supportsRerun: false,
      subtaskEligible: false,
    };
  });
}

/**
 * 构造 API 服务（Fastify 实例，未 listen）。
 *
 * 本函数只做**装配与边界**：
 *  1. 解析装配选项与运行时来源（发行 SHA、UIG 指针、集成库地址等）；
 *  2. 建工作流注册表（`createWorkflowRegistry`，唯一真相源）；
 *  3. 注册 `onRequest` 安全头与来源护栏、全局错误处理器、静态文件；
 *  4. 依次调用各域路由模块（`src/server/routes/*`）；
 *  5. 返回实例，由调用方 `listen` 或 `inject`。
 */
export async function createApi(tasks: PgTasks, source: Source | null, options: CreateApiOptions) {
  const authority = `127.0.0.1:${options.port}`;
  const origin = `http://${authority}`;
  // 发行启动器注入已验证的发行 SHA；未设活动发行时保持为空，不伪造版本。
  const releaseSha = typeof process.env.AAP_RELEASE_SHA === 'string' &&
    /^[a-f0-9]{40}$/.test(process.env.AAP_RELEASE_SHA) ? process.env.AAP_RELEASE_SHA : null;
  /**
   * 独立 UIG 活动指针的只读来源。装配侧可以显式给出（预览实例与隔离测试必须给，
   * 否则会读到宿主上生产通道的指针）；缺省按 `defaultUigActiveFile` 的优先级解析。
   */
  const uigActiveFile = options.uigActiveFile !== undefined
    ? options.uigActiveFile
    : defaultUigActiveFile();
  /**
   * 只读可观测性的连接池探针来源。装配侧显式给出（生产传进程内的 `pg.Pool`），
   * 未给出时 `databasePool` 字段整体省略——旧版消费方与既有测试因此零破坏。
   */
  const observabilityPool = options.observabilityPool ?? null;

  const workflows = assembleWorkflows(source, options);
  const registry = createWorkflowRegistry(toRegistryEntries(workflows));
  if (registry.size !== workflows.length) throw new Error('工作流注册 ID 重复。');

  /**
   * 集成引擎直接使用真实 `PgDevTracks` 作为批次仓储（Wave 3B 摘除临时适配层）。
   *
   * 两侧如今逐字段同形：引擎发 `pending → gating → merging → regressing →
   * ready_for_release`，仓储的 `INTEGRATION_TRANSITIONS` 全部允许（P0-1 已在
   * `src` 侧根治），`beginIntegration` 采用引擎给的批次 id（P0-4），
   * `markTracksIntegrated` 原生接受批次 UUID 作证据。因此不再需要任何中间态补跳。
   */
  const devTracks = options.devTracks ?? null;
  /**
   * 集成工作树的仓库根。缺省读 `AAP_CODE_REPO_ROOT`，再缺省 cwd——与 worker 侧
   * `createCodeExecutors` 的解析口径一致，绝不从请求里取（那等于让调用方决定在哪个
   * 仓库上写 `main`）。
   */
  const integrationRepoRoot = (): string => resolve(
    options.integrationRepoRoot ?? process.env.AAP_CODE_REPO_ROOT ?? '.',
  );
  /**
   * 集成路由的 handler 超时：缺省 `REGRESSION_TIMEOUT_MS + 120s`（45 分钟 + 2 分钟）。
   * 显式配置必须是正的安全整数，非法值直接回落到默认——这里是「别被框架掐断」的
   * 保护网，不因一个手误把门禁变成 60 秒超时。
   */
  const integrationHandlerTimeoutMs = (): number => {
    const fallback = 45 * 60_000 + 120_000;
    const configured = options.integrationHandlerTimeoutMs;
    return Number.isSafeInteger(configured) && (configured as number) > 0 ? (configured as number) : fallback;
  };
  /**
   * 隔离回归库连接串。显式注入优先，其次 `AAP_M5_REGRESSION_DATABASE_URL`；
   * 两者都没有时返回 null，让引擎 fail-closed——**绝不**回落到 `AAP_DATABASE_URL`
   * （那会把全量回归写进生产库）。
   */
  const resolveRegressionDatabaseUrl = (): string | null => {
    const explicit = (options.integrationDatabaseUrl ?? '').trim();
    if (explicit !== '') return explicit;
    const fromEnv = (process.env.AAP_M5_REGRESSION_DATABASE_URL ?? '').trim();
    return fromEnv === '' ? null : fromEnv;
  };

  // 高危运维写路由的独立凭据：显式配置优先，其次 `AAP_OPS_TOKEN`（去空白后非空才生效）。
  const opsToken = options.opsToken !== undefined
    ? (options.opsToken.trim() === '' ? undefined : options.opsToken.trim())
    : resolveOpsTokenFromEnv();
  const opsGuard: OpsGuard = createOpsGuard({ origin, opsToken });

  const app = fastify({
    bodyLimit: 262144, logger: true,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('content-security-policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (request.headers.host !== authority) {
      return reply.code(403).send({ message: '请通过本机工作台地址访问。' });
    }
    // 全来源护栏：写请求只能来自本机同源浏览器或显式声明的 SDK。
    //
    // 高危运维路由（自动放行、优化器批准）在各自的 handler 里**再**经过 `opsGuard`，
    // 那里才是「配置了 AAP_OPS_TOKEN 就要求独立凭据」的地方。两条护栏是叠加的：
    // 这里挡来源，那里挡身份，绝不互相替代。
    const caller = request.headers.origin;
    const localSdk = caller === undefined && request.headers['x-aap-client'] === 'sdk';
    // PUT 与 POST 同为写入口，受同一条本机来源约束。
    if ((request.method === 'POST' || request.method === 'PUT') && caller !== origin && !localSdk) {
      return reply.code(403).send({ message: '写入请求须来自本机工作台或 SDK。' });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof TaskConflict || error instanceof ApprovalConflict) {
      return reply.code(409).send({ message: error.message });
    }
    if (error instanceof TaskMissing || error instanceof ApprovalMissing || error instanceof ContextMissing) {
      return reply.code(404).send({ message: error.message });
    }
    if (error instanceof ContextAccessDenied) {
      return reply.code(403).send({ message: error.message });
    }
    // 自动放行策略的错误分两类：入参非法是 400，策略冲突（不可逆硬豁免、熔断期间
    // 逐行解冻）是 409。两条都不允许落到 500，也不泄露内部细节。
    if (error instanceof AutoPolicyError) {
      return reply.code(autoPolicyStatusOf(error.message)).send({ message: error.message });
    }
    // Worker 注册表的错误同样是入参问题：ID 非法/未注册、阈值越界都属于 400，
    // 不是服务端故障。未注册的 Worker 在排水入口单独翻成 404（见该路由）。
    if (error instanceof WorkerRegistryError) {
      return reply.code(400).send({ message: error.message });
    }
    // 开发版本的错误分三档：入参非法 400、不存在 404、状态机/键冲突 409。
    // 原因码随响应体一起给出——调用方按 `reason` 分流，不解析中文文案。
    if (error instanceof DevTrackError) {
      const status = devTrackStatusOf(error.reason);
      return reply.code(status).send({ message: error.message, reason: error.reason });
    }
    // 预览引擎的错误：容量满与「已在运行/未运行」是状态冲突（409），入参与目录/产物
    // 约束是 400，其余（起不来、探活失败、强杀失败）是 502——那是外部进程的真实故障，
    // 不是调用方的错。
    if (error instanceof TrackPreviewError) {
      const status = previewStatusOf(error.reason);
      return reply.code(status).send({
        message: error.message, reason: error.reason,
        ...(error.details ? { details: error.details as JsonObject } : {}),
      });
    }
    // 集成引擎的错误：准入被拒是 409 且带完整 `rejects`；基线漂移/被他人推进同样是
    // 409（那是「现状与批次声明不符」）；锁被占用是 409；缺隔离回归库是 503（本机
    // 配置缺失，不是调用方的错）；其余集成失败是 502。
    if (error instanceof IntegrationError) {
      const status = integrationStatusOf(error.reason);
      return reply.code(status).send({
        message: error.message,
        reason: error.reason,
        ...('rejects' in error && Array.isArray((error as { rejects?: unknown }).rejects)
          ? { rejects: (error as { rejects: IntegrationRejectView[] }).rejects }
          : {}),
        ...(error.worktreePath === undefined ? {} : { worktreePath: error.worktreePath }),
      });
    }
    if (error && typeof error === 'object' && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: '请求参数或内容格式无效。' });
    }
    request.log.error(error);
    return reply.code(500).send({ message: '服务暂时无法完成操作，请查看本机日志。' });
  });

  await app.register(fastifyStatic, { root: options.uiDir, index: false });
  app.get('/', async (_, reply) => reply.header('cache-control', 'no-store').sendFile('index.html'));

  const context: ApiContext = {
    tasks, source, options, origin, authority, releaseSha, uigActiveFile, observabilityPool,
    workflows, registry,
    contexts: options.contexts ?? new PgSharedContext(tasks.pool),
    approvals: options.approvals ?? new PgApprovals(tasks.pool),
    rerun: options.rerun ?? new PgRerun(tasks.pool, tasks),
    traceTree: options.traceTree ?? null,
    autoPolicy: options.autoPolicy ?? null,
    workers: options.workers ?? null,
    plugins: options.plugins ?? null,
    optimizerPool: options.optimizerPool ?? null,
    devTracks,
    previewManager: options.previewManager ?? null,
    integrationRunner: options.integrationRunner ?? null,
    integrationRepoRoot,
    integrationHandlerTimeoutMs,
    resolveRegressionDatabaseUrl,
    roadmap: new PgRoadmap(tasks.pool),
    clipWorkflowKey: mvWorkflow().key,
    opsGuard,
  };

  registerRuntimeRoutes(app, context);
  registerTaskRoutes(app, context);
  registerAutoPolicyRoutes(app, context);
  registerWorkerRoutes(app, context);
  registerDevTrackRoutes(app, context);
  registerOptimizerRoutes(app, context);
  registerConcurrencyRoutes(app, context);

  registerEventStream(app, tasks);
  return app;
}

/** 事件流投递（SSE）：与任务仓储的事件游标对齐，20 秒窗口 + 5 秒心跳。 */
function registerEventStream(app: FastifyInstance, tasks: PgTasks): void {
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(`${prefix}/tasks/:id/events`, {
    schema: {
      params: Type.Object({
        id: Type.String({ pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' }),
      }),
      querystring: Type.Object({
        after: Type.Optional(Type.String({ pattern: '^[0-9]{1,10}$' })),
      }, { additionalProperties: false }),
    },
  }, async (request, reply) => {
    const current = await tasks.eventCursor(request.params.id);
    const last = request.headers['last-event-id'] ?? request.query.after ?? '0';
    if (typeof last !== 'string' || !/^\d{1,10}$/.test(last) || Number(last) > current) {
      return reply.code(400).send({ message: '事件游标无效，请重新读取任务快照。' });
    }
    pipeEvents(reply, tasks, request.params.id, Number(last));
    return reply;
  });
}

function pipeEvents(reply: FastifyReply, tasks: PgTasks, id: string, after: number) {
  const stream = new PassThrough();
  const stop = new AbortController();
  reply.raw.once('close', () => stop.abort());
  reply.header('cache-control', 'no-cache, no-transform').header('x-accel-buffering', 'no')
    .type('text/event-stream; charset=utf-8').send(stream);
  const deadline = Date.now() + 20000;
  stream.write('retry: 1000\n: connected\n\n');
  void (async () => {
    let cursor = after;
    let heartbeatAt = Date.now() + 5000;
    while (!stop.signal.aborted && Date.now() < deadline) {
      const events = await tasks.eventsAfter(id, cursor);
      for (const event of events) {
        if (!stream.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) {
          await once(stream, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) });
        }
        cursor = event.seq;
      }
      const now = Date.now();
      if (events.length) {
        heartbeatAt = now + 5000;
      } else if (!stop.signal.aborted && now >= heartbeatAt && now < deadline) {
        if (!stream.write(': heartbeat\n\n')) {
          await once(stream, 'drain', { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]) });
        }
        heartbeatAt = now + 5000;
      }
      if (events.length < 100) await pause(400, undefined, { signal: stop.signal });
    }
  })().catch(error => {
    if (!stop.signal.aborted) reply.log.error(error);
  }).finally(() => stream.end());
}
