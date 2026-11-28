import { acceptsDeliveryInput, codeDeliveryInput, codeDeliveryWorkflow } from '../delivery/protocol.ts';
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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { clipInput, jsonlInput } from '../contracts.ts';
import {
  acceptsCodeReviewInput, acceptsCodeWorktreeInput,
  codeReviewInput, codeReviewWorkflow, codeWorktreeInput, codeWorktreeWorkflow,
} from '../orchestration/code-workflow.ts';
import type { Source } from '../mv/source.ts';
import { defaultUigActiveFile } from './release-info.ts';
import { PgRoadmap } from '../rsi/roadmap.ts';
import { mvWorkflow } from '../mv/workflow.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { acceptsLlmBriefInput, llmBriefInput, llmBriefWorkflow } from '../local/llm-workflow.ts';
import { acceptsLeadOrchestrateInput, leadOrchestrateInput, leadOrchestrateWorkflow } from '../orchestration/lead.ts';
import { ApprovalConflict, ApprovalMissing, PgApprovals } from '../postgres/approvals.ts';
import { ContextAccessDenied, ContextMissing, PgSharedContext } from '../postgres/context.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks, TaskConflict, TaskMissing } from '../postgres/tasks.ts';
import { WorkerRegistryError } from '../postgres/workers.ts';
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
import type { CreateApiOptions } from './routes/contracts.ts';
import { registerRuntimeRoutes } from './routes/runtime.ts';
import { registerTaskRoutes } from './routes/tasks.ts';
import { registerWorkerRoutes } from './routes/workers.ts';
import { registerOptimizerRoutes } from './routes/optimizer.ts';

export type {
  CreateApiOptions, RegisteredWorkflow,
} from './routes/contracts.ts';
export {
  REQUIRED_MIGRATIONS_BY_CAPABILITY, missingMigrationsMessage, requiredMigrationVersions,
} from './routes/shared.ts';
export { OPS_TOKEN_HEADER } from './routes/auth.ts';

const prefix = '/api/v1';

// ---------------------------------------------------------------------------
// 工作流装配：内置一份"永远在"（JSONL 汇总）+ 主 Agent 编排，
// 其余按装配条件（ACP 母片、受控编码、LLM 摘要的能力位、调用方追加）逐项并入。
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
  if (options.includeBuiltinWorkflows === false) {
    return [...(options.workflows ?? [])];
  }
  // 主 Agent 编排可派发的子工作流必须与本次装配的能力位同源：子工作流的 Worker
  // 能力没挂载时，派单成功只会把子任务永久留在 queued（主任务最终以
  // `delivery_missing` 失败）。这里只从 `options` 派生，绝不另读 `process.env`，
  // 否则测试/预览实例的开关与真实能力位会不一致。
  const enabledSubtasks: readonly string[] = [
    'local.jsonl-summary.v1',
    ...(options.enableLlmBrief === true ? ['local.llm-brief.v1'] : []),
    ...(options.enableCodeWorkflows === true
      ? ['agent.code-worktree.v1', 'agent.code-review.v1'] : []),
  ];
  const builtin = [
    ...(options.enableCodeDelivery === true ? [{
      title: '代码交付（设计、开发、评审、验收）', inputSchema: codeDeliveryInput,
      flow: codeDeliveryWorkflow(), accepts: acceptsDeliveryInput,
    }] : []),
    {
      title: '本地 JSON 行汇总', inputSchema: jsonlInput, flow: jsonlWorkflow(),
      accepts: acceptsJsonlInput,
    },
    ...(options.enableLlmBrief === true ? [
      // LLM 摘要与受控编码同一理由：Worker 只在 AAP_LLM_BRIEF_ENABLED=1 时挂载
      // `local.llm-brief.*` 能力，未开启就注册只会派单成功、任务永远 queued。
      {
        title: '受控 LLM 摘要', inputSchema: llmBriefInput, flow: llmBriefWorkflow(),
        accepts: acceptsLlmBriefInput,
      },
    ] : []),
    {
      title: '主 Agent 树状编排', inputSchema: leadOrchestrateInput, flow: leadOrchestrateWorkflow(),
      accepts: (input: unknown) => acceptsLeadOrchestrateInput(input, enabledSubtasks),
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
    // PUT、POST 与 DELETE 同为写入口，受同一条本机来源约束。
    if ((request.method === 'POST' || request.method === 'PUT' || request.method === 'DELETE') && caller !== origin && !localSdk) {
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
    // Worker 注册表的错误同样是入参问题：ID 非法/未注册、阈值越界都属于 400，
    // 不是服务端故障。未注册的 Worker 在排水入口单独翻成 404（见该路由）。
    if (error instanceof WorkerRegistryError) {
      return reply.code(400).send({ message: error.message });
    }
    if (error && typeof error === 'object' && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode < 500) {
      const validation = (error as { validation?: Array<{ instancePath?: string; message?: string }> }).validation;
      const first = Array.isArray(validation) && validation.length > 0 ? validation[0] : undefined;
      const detail = first ? `（${first.instancePath || '/'} ${first.message ?? ''}）` : '';
      return reply.code(error.statusCode).send({ message: `请求参数或内容格式无效${detail}。` });
    }
    request.log.error(error);
    return reply.code(500).send({ message: '服务暂时无法完成操作，请查看本机日志。' });
  });

  const hasStaticUi = Boolean(options.uiDir && existsSync(join(options.uiDir, 'index.html')));
  if (hasStaticUi && options.uiDir) {
    await app.register(fastifyStatic, { root: options.uiDir, index: false });
    app.get('/', async (_, reply) => reply.header('cache-control', 'no-store').sendFile('index.html'));
  } else {
    // 仅注册 reply.sendFile 能力供 /api/v1/tasks/:id/preview/:version 流式回传产物，不暴露静态目录。
    await app.register(fastifyStatic, { root: options.artifactDir, serve: false });
    app.get('/', async (_, reply) => reply.header('cache-control', 'no-store').send({
      service: 'aap',
      mode: 'cli-first',
      api: prefix,
      hint: '使用 aap status --watch 在终端实时观测任务状态 DAG。',
    }));
  }

  const context: ApiContext = {
    tasks, source, options, origin, authority, releaseSha,
    uigActiveFile: hasStaticUi ? uigActiveFile : null, observabilityPool,
    workflows, registry,
    contexts: options.contexts ?? new PgSharedContext(tasks.pool),
    approvals: options.approvals ?? new PgApprovals(tasks.pool),
    rerun: options.rerun ?? new PgRerun(tasks.pool, tasks),
    traceTree: options.traceTree ?? null,
    workers: options.workers ?? null,
    optimizerPool: options.optimizerPool ?? null,
    roadmap: new PgRoadmap(tasks.pool),
    clipWorkflowKey: mvWorkflow().key,
    opsGuard,
  };

  registerRuntimeRoutes(app, context);
  registerTaskRoutes(app, context);
  registerWorkerRoutes(app, context);
  registerOptimizerRoutes(app, context);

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
