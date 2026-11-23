import type { FastifyInstance } from 'fastify';
import { Type } from 'typebox';
import type {
  DomainPluginCatalogView, DomainPluginSummaryView, ReapWorkersResult, WorkerHeartbeatView,
  WorkerListView,
} from '@aap/sdk';
import {
  DEFAULT_STALE_AFTER_MS, WorkerRegistryError, type PgWorkerRegistry,
} from '../../postgres/workers.ts';
import type { DomainPluginRegistry } from '../../plugins/registry.ts';
import { noStore, prefix, type ApiContext } from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：Worker 池（M4 ①）与领域插件只读目录（M4 ③）。
//
// Worker 排水与僵尸租约回收是**运维动作**但不改变「放行什么」——它们只影响谁在干活，
// 不会让任何任务跳过验收。因此这两条不挂高危凭据（与自动放行 / 优化器审批不同），
// 保持既有的本机工作台或 SDK 头语义即可。
// ---------------------------------------------------------------------------

/** 与 `PgWorkerRegistry.reapDeadWorkerLeases` 接受的区间保持同一个上下界。 */
const WORKERS_REAP_MIN_MS = 5000;
const WORKERS_REAP_MAX_MS = 3_600_000;
/** 列表查询阈值与回收阈值同区间：单侧更宽会让「列出更久失联」不可表达。 */
const WORKERS_STALE_MIN_MS = WORKERS_REAP_MIN_MS;
const WORKERS_STALE_MAX_MS = WORKERS_REAP_MAX_MS;

const workersQuery = Type.Object({
  staleAfterMs: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,6}$' })),
}, { additionalProperties: false });
const workersReapBody = Type.Object({
  staleAfterMs: Type.Optional(Type.Integer({
    minimum: WORKERS_REAP_MIN_MS, maximum: WORKERS_REAP_MAX_MS,
  })),
}, { additionalProperties: false });
const SAFE_TEXT = '^[^\\u0000-\\u001f\\u007f\\s](?:[^\\u0000-\\u001f\\u007f]*[^\\u0000-\\u001f\\u007f\\s])?$';
/** Worker 标识：非空、无首尾空白、不含 NUL / 控制字符，最长 200（与 014 的 CHECK 一致）。 */
const workerIdParams = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200, pattern: SAFE_TEXT }),
});

export function registerWorkerRoutes(app: FastifyInstance, context: ApiContext): void {
  const { workers, plugins } = context;

  // -------------------------------------------------------------------------
  // M4 / v13e ①：Worker 池只读列表、优雅排水与僵尸租约回收。
  //
  // 未注入注册表时整组 503（见 CreateApiOptions.workers 的说明）。列表只做投影：
  // `alive` 与 `summary` 全部由服务端按同一个 `staleAfterMs` 现算，绝不缓存，
  // 否则运维看到的心跳年龄会与实际不符。
  // -------------------------------------------------------------------------
  const requireWorkers = (reply: Parameters<typeof noStore>[0]): PgWorkerRegistry | null => {
    if (!workers) {
      void reply.code(503).send({ message: '当前服务未装配 Worker 池注册表。' });
      return null;
    }
    return workers;
  };

  app.get<{ Querystring: { staleAfterMs?: string } }>(`${prefix}/workers`, {
    schema: { querystring: workersQuery },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    let staleAfterMs = DEFAULT_STALE_AFTER_MS;
    if (request.query.staleAfterMs !== undefined) {
      const parsed = Number(request.query.staleAfterMs);
      // 上界与回收入口同区间：允许「列出更久失联」而拒绝回收的配置不存在。
      if (!Number.isSafeInteger(parsed) || parsed < WORKERS_STALE_MIN_MS || parsed > WORKERS_STALE_MAX_MS) {
        return reply.code(400).send({
          message: `staleAfterMs 必须是 ${WORKERS_STALE_MIN_MS} 到 ${WORKERS_STALE_MAX_MS} 的整数。`,
        });
      }
      staleAfterMs = parsed;
    }
    const snapshot = await registry.listWorkers({ staleAfterMs });
    // `alive` 判定的唯一来源是注册表；这里只做计数，不重新判定，避免两套口径。
    const view: WorkerListView = {
      workers: snapshot.map((worker): WorkerHeartbeatView => ({ ...worker })),
      summary: {
        total: snapshot.length,
        active: snapshot.filter(worker => worker.status === 'active').length,
        draining: snapshot.filter(worker => worker.status === 'draining').length,
        stopped: snapshot.filter(worker => worker.status === 'stopped').length,
        alive: snapshot.filter(worker => worker.alive).length,
      },
      staleAfterMs,
    };
    return noStore(reply).send(view);
  });

  app.post<{ Params: { id: string } }>(`${prefix}/workers/:id/drain`, {
    schema: { params: workerIdParams },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    const id = request.params.id.trim();
    let record: Awaited<ReturnType<PgWorkerRegistry['requestDrain']>>;
    try {
      record = await registry.requestDrain(id);
    } catch (error) {
      // 只把「未注册」翻成 404；其余（入参非法）仍按 400 处理，与全局处理器一致。
      if (error instanceof WorkerRegistryError && /未注册/.test(error.message)) {
        return reply.code(404).send({ message: error.message });
      }
      throw error;
    }
    // 排水是粘性状态，这里如实返回更新后的快照；`alive` 按默认阈值现算，
    // 调用方不需要再发一次列表请求才能看到「它还在不在」。
    const [snapshot] = await registry.listWorkers({
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
    }).then(rows => rows.filter(worker => worker.workerId === record.workerId));
    const view: WorkerHeartbeatView = snapshot ?? { ...record, alive: record.status !== 'stopped' };
    return noStore(reply).send(view);
  });

  app.post<{ Body: { staleAfterMs?: number } }>(`${prefix}/workers/reap`, {
    schema: { body: workersReapBody },
  }, async (request, reply) => {
    const registry = requireWorkers(reply);
    if (!registry) return reply;
    const outcome = await registry.reapDeadWorkerLeases({
      staleAfterMs: request.body.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    });
    const view: ReapWorkersResult = {
      // 顺序固定：回收 SQL 的 RETURNING 顺序不稳定，回执必须可复现。
      reapedWorkers: [...outcome.reapedWorkers].sort(),
      releasedStepCount: outcome.releasedStepCount,
    };
    return noStore(reply).send(view);
  });

  // -------------------------------------------------------------------------
  // M4 / v13e ③：领域插件只读目录。
  //
  // 只回清单里的公开字段与稳定原因码，**绝不**透出插件目录的绝对路径：
  // 目录名足以定位，绝对路径会泄漏宿主机的部署布局。
  // -------------------------------------------------------------------------
  const requirePlugins = (reply: Parameters<typeof noStore>[0]): DomainPluginRegistry | null => {
    if (!plugins) {
      void reply.code(503).send({ message: '当前服务未装配领域插件目录。' });
      return null;
    }
    return plugins;
  };

  app.get(`${prefix}/plugins`, async (_, reply) => {
    const catalog = requirePlugins(reply);
    if (!catalog) return reply;
    const view: DomainPluginCatalogView = {
      plugins: catalog.plugins.map((plugin): DomainPluginSummaryView => ({
        pluginId: plugin.manifest.pluginId,
        workflow: plugin.manifest.workflow,
        title: plugin.manifest.title,
        description: plugin.manifest.description,
        version: plugin.manifest.version,
        kind: plugin.manifest.kind,
        entry: plugin.manifest.entry,
        entrySha256: plugin.entrySha256,
        manifestSha256: plugin.manifestSha256,
        timeoutMs: plugin.manifest.timeoutMs,
        maxOutputBytes: plugin.manifest.maxOutputBytes,
        inputFields: plugin.manifest.inputFields.map(field => ({
          name: field.name,
          type: field.type,
          required: field.required,
          ...(field.description === undefined ? {} : { description: field.description }),
        })),
      })),
      rejected: catalog.rejected.map(item => ({
        dir: item.dir,
        pluginId: item.pluginId,
        reason: item.reason,
        detail: item.detail,
      })),
    };
    return noStore(reply).send(view);
  });
}
