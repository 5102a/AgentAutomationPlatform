import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import type {
  CreateDevTrackInput, DevTrackListView, DevTrackPreviewStopView, DevTrackPreviewView, DevTrackView,
  IntegrationBatchListView, IntegrationRejectView, TriggerIntegrationResponseView,
} from '@aap/sdk';
import { uuid } from '../../contracts.ts';
import { DevTrackError, type PgDevTracks } from '../../postgres/dev-tracks.ts';
import {
  IntegrationError, type IntegrationBatchResult, type IntegrationTrackInput,
} from '../../orchestration/integration.ts';
import { TrackPreviewError } from '../../orchestration/track-preview.ts';
import {
  asDevTrackView, asIntegrationBatchView, asIntegrationResultView, asPreviewView,
  previewStateOf, runningPreviewFallback, stoppedPreviewStateOf,
} from './projections.ts';
import { noStore, prefix, type ApiContext } from './shared.ts';

// ---------------------------------------------------------------------------
// M7 Wave 2A：多版本并行开发（②）、隔离预览试跑（②）与集成合流（③）的 HTTP 入口。
//
// 六条入口的 fail-closed 边界（每条都写在对应路由上）：
//  - 未装配 `PgDevTracks` → `/dev-tracks*` 与 `/integrations*` 整组 503；
//  - 未装配预览引擎 → 启动/停止两条 503（列表与创建**不受影响**：没有引擎不代表
//    没有开发版本，把列表也关掉会让运维彻底看不见轨道）；
//  - 未装配集成执行器 → POST /integrations 503 且**绝不建批次**（见 CreateApiOptions）。
//
// 幂等的两种形状在这里刻意分开：
//  - 建轨道：同一 `idempotency-key` 返回同一行（仓储保证），重复键冲突 409；
//  - 启停预览：靠资源状态天然幂等——启动时已运行返回当前预览，停止时未运行返回
//    `alreadyStopped: true`，不需要也不接受幂等键。
//
// 汇总（`summary`）自 M7 Wave 2A 起由仓储的 `GROUP BY` 下推给出，不再把命中行拉回
// 内存、也不再受 1000 行截断（F-18）。
// ---------------------------------------------------------------------------

/** 标题类文本：允许空格（中文标题常带空格），但不接受 NUL / 控制字符。 */
const PLAIN_TEXT = '^[^\\u0000-\\u001f\\u007f]+$';
const plainText = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: PLAIN_TEXT });
/** 与迁移 015 的 `track_key` / `batch_key` CHECK 逐字一致。 */
const BUSINESS_KEY = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const businessKey = Type.String({ minLength: 1, maxLength: 64, pattern: BUSINESS_KEY });
/** 提交 SHA：写死 40 位小写十六进制，与仓储的 `requireSha40` 同口径。 */
const commitSha = Type.String({ minLength: 40, maxLength: 40, pattern: '^[a-f0-9]{40}$' });
/** 幂等键：1..200 个可打印字符（与仓储的 1..200 约束一致）。 */
const IDEMPOTENCY_KEY_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/;

const devTrackStatus = Type.Union([
  Type.Literal('developing'), Type.Literal('verifying'), Type.Literal('verified'),
  Type.Literal('rework_required'), Type.Literal('abandoned'), Type.Literal('integrated'),
]);
const integrationBatchStatus = Type.Union([
  Type.Literal('pending'), Type.Literal('gating'), Type.Literal('merging'),
  Type.Literal('regressing'), Type.Literal('ready_for_release'), Type.Literal('released'),
  Type.Literal('failed'), Type.Literal('aborted'),
]);
/** 列表上限：1..200（设计稿口径），仓储层自己的上界是 1000（这里更严）。 */
const LIST_LIMIT_PATTERN = '^[1-9][0-9]{0,2}$';
const DEV_TRACKS_DEFAULT_LIMIT = 50;
const DEV_TRACKS_MAX_LIMIT = 200;

const idParams = Type.Object({ id: uuid });
const devTracksQuery = Type.Object({
  status: Type.Optional(devTrackStatus),
  baseSha: Type.Optional(commitSha),
  limit: Type.Optional(Type.String({ pattern: LIST_LIMIT_PATTERN })),
}, { additionalProperties: false });
const devTrackCreateBody = Type.Object({
  trackKey: businessKey,
  title: plainText(200),
  requirementRef: plainText(200),
  baseSha: commitSha,
  branch: plainText(200),
  worktreePath: plainText(1000),
  changedPaths: Type.Optional(Type.Array(plainText(1000), { maxItems: 500 })),
  taskId: Type.Optional(Type.Union([uuid, Type.Null()])),
}, { additionalProperties: false });
// 启停预览的请求体：两个都是可选布尔，缺省语义由服务端固定（启动保留 schema 由
// `keepSchema` 决定；停止时不允许追溯改变启动时的声明，见 stop 路由）。
const devTrackPreviewStartBody = Type.Object({
  keepSchema: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const devTrackPreviewStopBody = Type.Object({
  dropSchema: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
const integrationsQuery = Type.Object({
  status: Type.Optional(integrationBatchStatus),
  limit: Type.Optional(Type.String({ pattern: LIST_LIMIT_PATTERN })),
}, { additionalProperties: false });
const integrationCreateBody = Type.Object({
  batchKey: businessKey,
  trackKeys: Type.Array(businessKey, { minItems: 1, maxItems: 16 }),
  baseSha: Type.Optional(commitSha),
}, { additionalProperties: false });

type DevTracksQuery = { status?: DevTrackStatusInput; baseSha?: string; limit?: string };
type IntegrationsQuery = { status?: IntegrationBatchStatusInput; limit?: string };
type DevTrackStatusInput = 'developing' | 'verifying' | 'verified' | 'rework_required'
  | 'abandoned' | 'integrated';
type IntegrationBatchStatusInput = 'pending' | 'gating' | 'merging' | 'regressing'
  | 'ready_for_release' | 'released' | 'failed' | 'aborted';

/**
 * `DevTrackError.reason` → HTTP 状态。
 *
 * 只有「入参形态不合法」是 400；状态机与业务键冲突都是 409（请求本身没问题，
 * 是当前资源状态不允许）；`not_found` 是 404。没有兜底 500——新增原因码时
 * TypeScript 会在这里报错，逼实现者显式登记，而不是让它悄悄变成 400。
 */
function devTrackStatusOf(reason: DevTrackError['reason']): 400 | 404 | 409 {
  switch (reason) {
    case 'invalid_input':
      return 400;
    case 'not_found':
      return 404;
    case 'invalid_transition':
    case 'review_stale':
    case 'track_key_conflict':
    case 'batch_key_conflict':
    case 'integration_failure_not_recorded':
    case 'integration_not_ready':
    case 'attempt_exhausted':
    // 批次建行时的库内准入拒绝（轨道未 verified / 评审不干净 / 基线分叉）：请求本身
    // 合法，是当前资源状态不允许，与 HTTP 层的 409 准入守卫同一档。
    case 'track_not_integrable':
      return 409;
  }
}

/**
 * `TrackPreviewError.reason` → HTTP 状态。
 *
 * - 400：入参、产物目录、插件目录、数据库连接串等前置不满足（调用方/本机配置问题）；
 * - 404：轨道没有运行中的预览（停止一个不存在的东西——但 stop 路由抢先做了幂等处理，
 *   这里是直接调用引擎时的兜底）；
 * - 409：容量已满、已在运行（都是「当前状态不允许这次操作」）；
 * - 502：无法起服务、探活失败、强杀失败——外部进程的真实故障。
 */
function previewStatusOf(reason: TrackPreviewError['reason']): 400 | 404 | 409 | 502 {
  switch (reason) {
    case 'invalid_input':
    case 'main_js_missing':
    case 'artifact_not_confined':
    case 'plugin_dir_rejected':
    case 'database_url_missing':
    case 'schema_invalid':
      return 400;
    case 'not_running':
      return 404;
    case 'preview_capacity_exceeded':
    case 'already_running':
      return 409;
    case 'port_unavailable':
    case 'schema_not_isolated':
    case 'migrate_failed':
    case 'health_failed':
    case 'start_failed':
    case 'stop_failed':
    case 'kill_failed':
      return 502;
  }
}

/**
 * `IntegrationError.reason` → HTTP 状态。
 *
 * - 409：准入被拒、基线漂移、`main` 被他人推进、锁被占用、合流冲突、回归未通过——
 *   全部是「当前仓库/批次状态不允许推进」，**绝不**悄悄放行；
 * - 503：缺隔离回归库、缺少再整合执行器——本机配置缺失；
 * - 502：其余引擎内部失败（工作树建不起来、校验脚本不可信等）。
 */
function integrationStatusOf(reason: IntegrationError['reason']): 409 | 502 | 503 {
  switch (reason) {
    case 'track_not_integrable':
    case 'integration_busy':
    case 'lock_lost':
    case 'base_drift':
    case 'main_moved':
    case 'repo_dirty':
    case 'base_unresolvable':
    case 'merge_conflict':
    case 'integration_check_failed':
    case 'reintegration_review_rejected':
    case 'review_stale':
    case 'regression_failed':
    case 'regression_incomplete':
      return 409;
    case 'regression_database_missing':
    case 'reintegration_unavailable':
      return 503;
    case 'batch_invalid':
    case 'worktree_setup_failed':
    case 'reintegration_failed':
      return 502;
  }
}

/** 准入守卫的拒绝项 → 协议投影（`code` 是稳定原因码，`detail` 只做人类可读说明）。 */
function asRejectView(item: {
  readonly trackKey: string; readonly code: string; readonly detail: string;
}): IntegrationRejectView {
  return { trackKey: item.trackKey, code: item.code, detail: item.detail };
}

export function registerDevTrackRoutes(app: FastifyInstance, context: ApiContext): void {
  const { devTracks, previewManager, integrationRunner, rerun, releaseSha } = context;

  const requireDevTracks = (reply: FastifyReply): PgDevTracks | null => {
    if (!devTracks) {
      void reply.code(503).send({ message: '当前服务未装配开发版本仓储。' });
      return null;
    }
    return devTracks;
  };
  const requirePreviewManager = (reply: FastifyReply): ApiContext['previewManager'] => {
    if (!previewManager) {
      void reply.code(503).send({ message: '当前服务未装配隔离预览引擎。' });
      return null;
    }
    return previewManager;
  };

  app.get<{ Querystring: DevTracksQuery }>(`${prefix}/dev-tracks`, {
    schema: { querystring: devTracksQuery },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const limit = request.query.limit === undefined ? DEV_TRACKS_DEFAULT_LIMIT : Number(request.query.limit);
    // 边界先拒一次：`limit=0` / `limit=999` 语义清楚是入参问题，不该落到仓储抛错变 500。
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_TRACKS_MAX_LIMIT) {
      return reply.code(400).send({ message: `limit 必须是 1 到 ${DEV_TRACKS_MAX_LIMIT} 的整数。` });
    }
    const filter = {
      ...(request.query.status === undefined ? {} : { status: request.query.status }),
      ...(request.query.baseSha === undefined ? {} : { baseSha: request.query.baseSha }),
    };
    // 两次读取：当前页（受 `limit` 约束）与汇总（**由数据库 GROUP BY 下推**）。
    // 汇总不按 `limit` 截断，也不再有 1000 行的读取上限：它回答的是「总共有多少个
    // 开发版本」，而不是「这一页有多少个」。F-18 之前这里是一次 `limit: 1000` 的
    // 完整行读取再内存计数——超过 1000 条就静默少算，还白白传输 1000 行 jsonb。
    const [page, summary] = await Promise.all([
      tracks.list({ ...filter, limit }),
      tracks.summarizeTracks(filter),
    ]);
    const view: DevTrackListView = {
      tracks: page.map(asDevTrackView),
      summary,
      stableReleaseSha: releaseSha,
    };
    return noStore(reply).send(view);
  });

  app.post<{ Body: CreateDevTrackInput }>(`${prefix}/dev-tracks`, {
    schema: { body: devTrackCreateBody },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const rawKey = request.headers['idempotency-key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    // 幂等键给了就必须合法：悄悄丢弃一个格式错误的键会把「重复提交」变成「重复创建」。
    if (idempotencyKey !== '' && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return reply.code(400).send({ message: 'Idempotency-Key 必须是 1 到 200 个可打印字符。' });
    }
    // 幂等命中判定是仓储的第二条读路径（业务键 `trackKey` 之外的另一列）：
    // `findTrackByIdempotencyKey` 只读 `dev_tracks(idempotency_key)` 的唯一索引列，
    // 本层不再自己拼这条 SQL。
    const existing = idempotencyKey === '' ? null : await tracks.findTrackByIdempotencyKey(idempotencyKey);
    const created = await tracks.create({
      trackKey: request.body.trackKey,
      title: request.body.title.trim(),
      requirementRef: request.body.requirementRef.trim(),
      baseSha: request.body.baseSha,
      branch: request.body.branch.trim(),
      worktreePath: request.body.worktreePath.trim(),
      ...(request.body.changedPaths === undefined ? {} : { changedPaths: request.body.changedPaths }),
      ...(request.body.taskId === undefined ? {} : { taskId: request.body.taskId }),
      ...(idempotencyKey === '' ? {} : { idempotencyKey }),
    });
    // 201 只在真的新建时给出；同幂等键命中已有行是 200（与 POST /tasks 的形状一致）。
    return reply.code(existing === null ? 201 : 200).header('cache-control', 'no-store')
      .send(asDevTrackView(created));
  });

  app.post<{ Params: { id: string }; Body: { keepSchema?: boolean } }>(
    `${prefix}/dev-tracks/:id/preview/start`,
    { schema: { params: idParams, body: devTrackPreviewStartBody } },
    async (request, reply) => {
      const tracks = requireDevTracks(reply);
      if (!tracks) return reply;
      const manager = requirePreviewManager(reply);
      if (!manager) return reply;
      // 轨道必须存在：否则会起一个没有任何归属的预览实例（端口/schema/进程都成了孤儿）。
      const track = await tracks.get(request.params.id);
      if (!track) return reply.code(404).send({ message: `轨道 ${request.params.id} 不存在。` });

      const running = manager.listRunningPreviews().find(item => item.trackId === track.id) ?? null;
      if (running !== null) {
        // 已在运行：返回当前预览而不是报错。同时把已知状态再写回一次仓储，保证
        // 「运行中」这件事在库里也是最新的（进程可能是在另一次请求里起来的）。
        const recorded = await tracks.recordPreview(track.id, previewStateOf(running));
        const view: DevTrackPreviewView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? runningPreviewFallback(running),
        };
        return noStore(reply).send(view);
      }

      // 先落 `starting`：预览是长操作（含建 schema、跑迁移、起两个进程、探活），
      // 中途失败时运维要能看到「刚才有人试过启动」而不是一条没有任何痕迹的空记录。
      const startingAt = new Date().toISOString();
      await tracks.recordPreview(track.id, {
        status: 'starting',
        ...(typeof track.preview?.schema === 'string' ? { schema: track.preview.schema } : {}),
        startedAt: startingAt,
      });
      try {
        const started = await manager.startPreview({
          trackId: track.id,
          worktreePath: track.worktreePath,
          ...(request.body.keepSchema === true ? { dropSchemaOnStop: false } : {}),
        });
        const recorded = await tracks.recordPreview(track.id, previewStateOf(started));
        const view: DevTrackPreviewView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? runningPreviewFallback(started),
        };
        return reply.code(201).header('cache-control', 'no-store').send(view);
      } catch (error) {
        // 失败也要如实写回：`failed` + 原因码。绝不把失败吞掉、也不留下一行 `starting`。
        const reason = error instanceof TrackPreviewError ? error.reason : 'start_failed';
        const detail = error instanceof Error ? error.message : String(error);
        await tracks.recordPreview(track.id, {
          status: 'failed',
          ...(typeof track.preview?.schema === 'string' ? { schema: track.preview.schema } : {}),
          startedAt: startingAt,
          error: `${reason}: ${detail.slice(0, 2000)}`,
        }).catch(() => undefined);
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { dropSchema?: boolean } }>(
    `${prefix}/dev-tracks/:id/preview/stop`,
    { schema: { params: idParams, body: devTrackPreviewStopBody } },
    async (request, reply) => {
      const tracks = requireDevTracks(reply);
      if (!tracks) return reply;
      const manager = requirePreviewManager(reply);
      if (!manager) return reply;
      const track = await tracks.get(request.params.id);
      if (!track) return reply.code(404).send({ message: `轨道 ${request.params.id} 不存在。` });

      const running = manager.listRunningPreviews().find(item => item.trackId === track.id) ?? null;
      if (running === null) {
        // 幂等停止：本来就没在跑。仍把状态回写成 `stopped`（它是事实），并如实告诉
        // 调用方这次没有可清理的东西——绝不伪造 `schemaDropped: true`。
        // 已经是 `stopped` 时保留原有的 `stoppedAt`：重复点停止不该刷新停机时间。
        const previous = track.preview;
        const stoppedAt = typeof previous?.stoppedAt === 'string' ? previous.stoppedAt : new Date().toISOString();
        const recorded = await tracks.recordPreview(track.id, {
          ...stoppedPreviewStateOf(previous, {}),
          stoppedAt,
        });
        const view: DevTrackPreviewStopView = {
          track: asDevTrackView(recorded),
          preview: asPreviewView(recorded.preview) ?? {
            status: 'stopped', port: null, baseUrl: null, schema: null, artifactDir: null,
            apiPid: null, workerPid: null, health: null, startedAt: null,
            stoppedAt, error: null,
          },
          alreadyStopped: true,
          schemaDropped: false,
          artifactRemoved: false,
          portReleased: true,
          errors: [],
        };
        return noStore(reply).send(view);
      }

      // **schema 的保留/丢弃在启动时就已定死**（`keepSchema` 传给引擎，引擎据此决定
      // `dropSchemaOnStop`），停机路径没有改口入口，引擎也不会把该标志投影给调用方。
      // 因此这里不假装能推翻它：照常停机，**如实回报**实际结果；调用方要求的形态没有
      // 兑现时，把这条事实写进 `errors`（例如要求保留却被删掉），绝不静默掩盖。
      const dropSchema = request.body.dropSchema !== false;
      const outcome = await manager.stopPreview(track.id);
      const retentionMismatch = dropSchema !== outcome.schemaDropped
        ? [dropSchema
          ? '预览 schema 未被删除（该实例启动时声明了 keepSchema，需人工 DROP SCHEMA 清理）。'
          : '预览 schema 已被删除（保留 schema 必须在启动时用 keepSchema: true 声明，停机无法追溯改变）。']
        : [];
      const errors = [...outcome.errors, ...retentionMismatch];
      const recorded = await tracks.recordPreview(
        track.id,
        stoppedPreviewStateOf(track.preview, errors.length ? { error: errors.join('；') } : {}),
      );
      const view: DevTrackPreviewStopView = {
        track: asDevTrackView(recorded),
        preview: asPreviewView(recorded.preview) ?? {
          status: 'stopped', port: outcome.port, baseUrl: null, schema: outcome.schema,
          artifactDir: null, apiPid: null, workerPid: null, health: null, startedAt: null,
          stoppedAt: new Date().toISOString(), error: null,
        },
        alreadyStopped: false,
        schemaDropped: outcome.schemaDropped,
        artifactRemoved: outcome.artifactRemoved,
        portReleased: outcome.portReleased,
        errors: [...errors],
      };
      return noStore(reply).send(view);
    },
  );

  // -------------------------------------------------------------------------
  // M5 / v14d ③：集成批次的列表与触发。
  //
  // 触发是**长事务**（含全量回归）：本层同步执行并返回终态，不引入后台队列。
  // handler 超时取 `REGRESSION_TIMEOUT_MS + 120s`，不是 Fastify 默认值。
  // 本层绝不调用 `aap-release`：集成最多产出 `ready_for_release`。
  // -------------------------------------------------------------------------
  app.get<{ Querystring: IntegrationsQuery }>(`${prefix}/integrations`, {
    schema: { querystring: integrationsQuery },
  }, async (request, reply) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const limit = request.query.limit === undefined ? DEV_TRACKS_DEFAULT_LIMIT : Number(request.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEV_TRACKS_MAX_LIMIT) {
      return reply.code(400).send({ message: `limit 必须是 1 到 ${DEV_TRACKS_MAX_LIMIT} 的整数。` });
    }
    const filter = request.query.status === undefined ? {} : { status: request.query.status };
    const [page, summary] = await Promise.all([
      tracks.listIntegrations({ ...filter, limit }),
      tracks.summarizeIntegrations(filter),
    ]);
    const view: IntegrationBatchListView = {
      batches: page.map(asIntegrationBatchView),
      summary,
      stableReleaseSha: releaseSha,
    };
    return noStore(reply).send(view);
  });

  const runIntegrationGuarded = async (
    request: {
      readonly body: { batchKey: string; trackKeys: string[]; baseSha?: string };
      readonly headers: Record<string, string | string[] | undefined>;
    },
    reply: FastifyReply,
  ) => {
    const tracks = requireDevTracks(reply);
    if (!tracks) return reply;
    const unique = new Set(request.body.trackKeys);
    if (unique.size !== request.body.trackKeys.length) {
      // 重复轨道是语义拒绝而不是格式错误：准入守卫本身也要判 `track_duplicate`，
      // 这里先拒一次只是为了在**建批次之前**就挡下，避免留下一条必然失败的批次行。
      const rejects: IntegrationRejectView[] = request.body.trackKeys
        .filter((key, index, list) => list.indexOf(key) !== index)
        .map(key => asRejectView({ trackKey: key, code: 'track_duplicate', detail: `轨道 ${key} 在批次内重复。` }));
      return reply.code(409).send({
        message: '批次内存在重复轨道。', accepts: false, rejects,
      });
    }
    const baseSha = request.body.baseSha;
    // 准入守卫：只读，不建批次、不碰 main。任一拒绝立刻 409 并逐条回传原因码。
    const guard = await tracks.assertIntegrable(request.body.trackKeys, {
      ...(baseSha === undefined ? {} : { baseSha }),
    });
    if (!guard.ok) {
      const rejects = guard.rejects.map(asRejectView);
      const response: TriggerIntegrationResponseView = {
        accepted: false, batch: null, result: null, rejects,
      };
      return noStore(reply).code(409).send(response);
    }
    if (!integrationRunner) {
      // 没有执行器就**不建批次**：一条永远不会被推进的 pending 行比一句明确的
      // 503 更难排查（运维会以为「集成卡住了」而不是「本机没装集成」）。
      return reply.code(503).send({
        message: '当前服务未装配集成执行器：准入已通过，但不会建批次。请配置 integrationRunner 后重试。',
        accepts: true,
        rejects: [],
      });
    }
    // 批次基线：显式给出则用之；否则取全部轨道共同的开发基线。
    //
    // 缺省路径必须先证明「共同」：`assertIntegrable` 只在调用方给出 `baseSha` 时判
    // `base_sha_diverged`，不给时它无从比较。若直接取第一条轨道的基线，跨基线的轨道
    // 会带着一个不属于自己的批次基线进入合流——那是「盲合」，M5 明令禁止。因此这里
    // 逐条比对，不一致就按同一原因码拒绝（绝不自动 rebase，也不挑一个看起来对的）。
    let effectiveBaseSha: string;
    if (baseSha !== undefined) {
      effectiveBaseSha = baseSha;
    } else {
      const declared = guard.tracks.map(track => track.baseSha);
      const shared = declared[0]!;
      const divergent = guard.tracks.filter(track => track.baseSha !== shared);
      if (divergent.length > 0) {
        const response: TriggerIntegrationResponseView = {
          accepted: false,
          batch: null,
          result: null,
          rejects: divergent.map(track => asRejectView({
            trackKey: track.trackKey,
            code: 'base_sha_diverged',
            detail: `轨道基线 ${track.baseSha} 与本批次基线 ${shared} 不一致；跨基线合流必须先 rebase。`,
          })),
        };
        return noStore(reply).code(409).send(response);
      }
      effectiveBaseSha = shared;
    }
    const rawKey = request.headers['idempotency-key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (idempotencyKey !== '' && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return reply.code(400).send({ message: 'Idempotency-Key 必须是 1 到 200 个可打印字符。' });
    }
    if (idempotencyKey !== '') {
      const existingId = await tracks.findBatchByIdempotencyKey(idempotencyKey);
      const existing = existingId === null ? null : await tracks.getIntegration(existingId);
      if (existing) {
        // 幂等命中：返回已有批次，**不重跑集成**。重跑会在 `main` 上再叠一个候选提交，
        // 那正是「一次点击推两次」的来源。
        const response: TriggerIntegrationResponseView = {
          accepted: true, batch: asIntegrationBatchView(existing), result: null, rejects: [],
        };
        return noStore(reply).send(response);
      }
    }
    // 批次 id 在**调用引擎之前**生成：引擎用它派生临时分支、工作树与资源锁 owner。
    const batchId = randomUUID();
    // 长事务：handler 超时与引擎侧取消共用同一个信号，框架掐断时引擎也能及时停手。
    const signal = AbortSignal.timeout(context.integrationHandlerTimeoutMs());
    let result: IntegrationBatchResult;
    try {
      result = await integrationRunner({
        repoRoot: context.integrationRepoRoot(),
        ...(context.options.integrationInstallRoot === undefined
          ? {} : { installRoot: context.options.integrationInstallRoot }),
        // 回归库只认显式配置：缺 `AAP_M5_REGRESSION_DATABASE_URL` 时**不传**，
        // 让引擎 fail-closed 报 `regression_database_missing`——绝不回落到生产库。
        ...(context.resolveRegressionDatabaseUrl() === null
          ? {}
          : { regressionDatabaseUrl: context.resolveRegressionDatabaseUrl() as string }),
        store: tracks,
        // 串行仲裁复用 `PgRerun` 的资源锁（`integration:main` 是资源键，不是进程锁）。
        locks: rerun,
        batch: {
          batchId,
          batchKey: request.body.batchKey,
          baseSha: effectiveBaseSha,
          tracks: guard.tracks.map((track): IntegrationTrackInput => ({
            trackId: track.id,
            trackKey: track.trackKey,
            status: track.status,
            baseSha: track.baseSha,
            headSha: track.headSha,
            reviewReadyToMerge: track.reviewReadyToMerge,
            reviewP0Count: track.reviewP0Count,
            verificationPassed: track.verification.passed && track.verification.checks.every(check => check.passed),
          })),
        },
        signal,
      });
    } catch (error) {
      // 失败批次由引擎写库（`advanceIntegration` 到 `failed`）；这里只把错误交给
      // 全局处理器翻成稳定状态码 + 原因码，绝不吞掉、也绝不伪造成功。
      // 幂等键同样补写：失败的批次再提交一次不该被当成「新批次」重复跑。
      if (idempotencyKey !== '') {
        await tracks.bindBatchIdempotencyKey(batchId, idempotencyKey).catch(() => undefined);
      }
      throw error;
    }
    if (idempotencyKey !== '') {
      await tracks.bindBatchIdempotencyKey(batchId, idempotencyKey).catch(() => undefined);
    }
    const latest = await tracks.getIntegration(batchId);
    const response: TriggerIntegrationResponseView = {
      accepted: true,
      batch: latest === null ? null : asIntegrationBatchView(latest),
      result: asIntegrationResultView(result),
      rejects: [],
    };
    return noStore(reply).code(200).send(response);
  };

  app.post<{ Body: { batchKey: string; trackKeys: string[]; baseSha?: string } }>(
    `${prefix}/integrations`,
    {
      schema: { body: integrationCreateBody },
      // 设计稿要求：不是 Fastify 默认的 60s，否则每次门禁都会被框架先掐断。
      handlerTimeout: context.integrationHandlerTimeoutMs(),
    },
    async (request, reply) => runIntegrationGuarded(request, reply),
  );
}

export {
  devTrackStatusOf, integrationStatusOf, previewStatusOf,
};
