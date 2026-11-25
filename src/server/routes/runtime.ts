import type { FastifyInstance } from 'fastify';
import { goalBody } from '../../contracts.ts';
import { CODE_DELIVERY } from '../../delivery/protocol.ts';
import { readRsi } from '../../rsi/store.ts';
import { continuousWorkOrders } from '../../rsi/continuous.ts';
import { readObservability } from '../observability.ts';
import { readUigReleaseInfo } from '../release-info.ts';
import {
  missingMigrationsMessage, noStore, prefix, requiredMigrationVersions, type ApiContext,
} from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：运行期只读面（健康、版本、工作台、RSI 概览、可观测性、工作流发现）。
//
// 这一组全是只读投影，没有一条写路径，因此不经过 `denyOps`。它们依赖的仓储在未
// 装配时各有各的语义：`/health` 按已装配能力求迁移门槛，`/rsi` 等直接读库，
// 而 `/observability` 的 `databasePool` 字段在未注入池时整体省略（向后兼容）。
// ---------------------------------------------------------------------------

export function registerRuntimeRoutes(app: FastifyInstance, context: ApiContext): void {
  const { tasks, releaseSha, uigActiveFile, observabilityPool, roadmap } = context;
  const instanceId = process.env.AAP_SERVICE_INSTANCE_ID ?? '';
  const managedInstance = process.env.AAP_MANAGED === '1'
    && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(instanceId);

  app.get(`${prefix}/health`, async (_, reply) => {
    // 就绪门槛按**实际装配的能力**求所需迁移集合，一次查询核对全部版本号。
    //
    // 之前是两次独立查询：`version=2` 无条件查、`version=13` 只在装配自动放行时查。
    // 于是「装配了 workers / devTracks 却只迁移到 013」的服务照样报健康，直到第一次
    // 请求撞上 `worker_heartbeats` / `dev_tracks` 不存在的 500（F-08h）。改为表化后，
    // 新增能力只需在表里登记一行，不会再出现漏检；缺失时错误消息逐条列出缺哪个号，
    // 运维不必去猜「还需要跑几次迁移」。
    //
    // 拒绝走显式 500 而不是抛错：全局错误处理器会把 5xx 翻成「请查看本机日志」的通用
    // 文案，缺迁移号这一条对运维最有用的信息会被抹掉。响应体只有 `message` 一个字段，
    // 与既有 500 形状一致（成功体仍然是逐字段不变的 `{ ok, release }`）。
    const requiredVersions = requiredMigrationVersions({
      workers: context.workers,
    });
    const installed = new Set((await tasks.pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations WHERE version = ANY($1::int[])', [requiredVersions],
    )).rows.map(row => row.version));
    const missing = requiredVersions.filter(version => !installed.has(version));
    if (missing.length > 0) {
      return reply.code(500).send({ message: missingMigrationsMessage(missing, requiredVersions) });
    }
    if (managedInstance) noStore(reply).header('x-aap-service-instance', instanceId);
    return { ok: true, release: releaseSha };
  });

  // 只读版本回执：启动器用它确认实际运行的发行 SHA，与数据库身份无关。
  // `uig` 是独立 UIG 发版通道的活动指针投影：它只报告 `.local/releases/uig-active.json`
  // 的内容，指针缺失或不可读时平稳返回 null（绝不 500）。注意它描述的是**指针**，
  // 切换指针后仍需重启服务才会真正换掉 `AAP_UI_DIR` 所服务的 UI。
  app.get(`${prefix}/version`, async (_, reply) =>
    noStore(reply).send({
      release: releaseSha,
      uig: uigActiveFile === null ? null : await readUigReleaseInfo(uigActiveFile),
    }));

  app.get(`${prefix}/workbench`, async (_, reply) => noStore(reply).send({
    // `workflow` 恒为 ACP 母片工作流的键（与既有行为逐字一致）：它描述的是**这个服务
    // 对着哪条母片接单**，与插件工作流是否注册无关。
    workflow: context.clipWorkflowKey,
    source: context.source
      ? {
        title: context.source.title,
        aspect: context.source.aspect,
        confirmedAt: context.source.confirmedAt,
      }
      : { title: '', aspect: '', confirmedAt: '' },
    tasks: await tasks.list(),
  }));

  app.get(`${prefix}/rsi`, async (_, reply) => noStore(reply).send(await readRsi(tasks.pool)));
  app.get(`${prefix}/aap/improvements`, async (_, reply) =>
    noStore(reply).send(await continuousWorkOrders(tasks.pool)));
  app.get(`${prefix}/aap/roadmap`, async (_, reply) => noStore(reply).send(await roadmap.snapshot()));
  app.get(`${prefix}/observability`, async (_, reply) =>
    noStore(reply).send(
      await readObservability(tasks.pool, { pool: observabilityPool })));

  // 工作流目录向秘书提供派单 Schema，代码交付同时公开必需的目标契约。
  // 元数据。顺序即注册顺序（内置在前、插件在后），调用方不需要自己排序。
  app.get(`${prefix}/workflows`, async () =>
    context.workflows.map(({ flow, title, inputSchema }) => ({ id: flow.key, title, inputSchema,
      ...(flow.snapshot || flow.key === CODE_DELIVERY ? { goalSchema: goalBody } : {}),
      ...(flow.snapshot ? { snapshotId: flow.snapshot.id, revision: flow.snapshot.revision,
        appliesWhen: flow.snapshot.appliesWhen, excludedWhen: flow.snapshot.excludedWhen, delivery: flow.snapshot.delivery } : {}),
    })));
}
