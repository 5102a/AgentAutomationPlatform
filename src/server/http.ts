import fastify, { type FastifyReply } from 'fastify';
import type { JsonObject } from '@aap/core';
import fastifyStatic from '@fastify/static';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import {
  clipInput, decisionBody, jsonlInput, replanBody, submitBody, uuid, type Replan, type Submit,
} from '../contracts.ts';
import type { TaskDecision } from '@aap/sdk';
import type { Source } from '../mv/source.ts';
import { artifactExtension, artifactFile, fileSha256 } from '../artifacts.ts';
import { readRsi } from '../rsi/store.ts';
import { continuousWorkOrders } from '../rsi/continuous.ts';
import { readObservability } from './observability.ts';
import { PgRoadmap } from '../rsi/roadmap.ts';
import { mvWorkflow } from '../mv/workflow.ts';
import { acceptsJsonlInput, jsonlWorkflow } from '../local/workflow.ts';
import { PgTasks, TaskConflict, TaskMissing, type Workflow } from '../postgres/tasks.ts';

const idParams = Type.Object({ id: uuid });
const prefix = '/api/v1';

export interface RegisteredWorkflow {
  readonly title: string;
  readonly inputSchema: object;
  readonly flow: Workflow;
  readonly accepts: (input: unknown) => boolean;
  readonly prepare?: (input: JsonObject, previous?: JsonObject) => JsonObject;
}

export async function createApi(tasks: PgTasks, source: Source | null, options: {
  port: number; artifactDir: string; uiDir: string;
  workflows?: readonly RegisteredWorkflow[];
}) {
  const authority = `127.0.0.1:${options.port}`;
  const origin = `http://${authority}`;
  // 发行启动器注入已验证的发行 SHA；未设活动发行时保持为空，不伪造版本。
  const releaseSha = typeof process.env.AAP_RELEASE_SHA === 'string' &&
    /^[a-f0-9]{40}$/.test(process.env.AAP_RELEASE_SHA) ? process.env.AAP_RELEASE_SHA : null;
  const workflow = mvWorkflow();
  const summary = jsonlWorkflow();
  // The ACP workflow is only registered when a confirmed source is configured.
  // A machine without AAP_ACP_RUN_ROOT still serves the non-ACP workflow.
  const workflows: RegisteredWorkflow[] = [
    ...(source ? [{
      title: 'ACP 短片', inputSchema: clipInput, flow: workflow,
      accepts: (input: unknown) => Check(clipInput, input),
      prepare: (input: JsonObject, previous?: JsonObject) => {
        if (previous && previous.sourceRef !== source.sourceRef) throw new TaskConflict('原计划冻结的 ACP 母片不可用。');
        return { targetSeconds: input.targetSeconds, sourceRef: source.sourceRef };
      },
    }] : []),
    { title: '本地 JSON 行汇总', inputSchema: jsonlInput, flow: summary, accepts: acceptsJsonlInput },
    ...(options.workflows ?? []),
  ];
  const registry = new Map(workflows.map(item => [item.flow.key, item]));
  if (registry.size !== workflows.length) throw new Error('工作流注册 ID 重复。');
  const roadmap = new PgRoadmap(tasks.pool);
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
    const caller = request.headers.origin;
    const localSdk = caller === undefined && request.headers['x-aap-client'] === 'sdk';
    if (request.method === 'POST' && caller !== origin && !localSdk) {
      return reply.code(403).send({ message: '写入请求须来自本机工作台或 SDK。' });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof TaskConflict) return reply.code(409).send({ message: error.message });
    if (error instanceof TaskMissing) return reply.code(404).send({ message: error.message });
    if (error && typeof error === 'object' && 'statusCode' in error &&
        typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: '请求参数或内容格式无效。' });
    }
    request.log.error(error);
    return reply.code(500).send({ message: '服务暂时无法完成操作，请查看本机日志。' });
  });

  await app.register(fastifyStatic, { root: options.uiDir, index: false });
  app.get('/', async (_, reply) => reply.header('cache-control', 'no-store').sendFile('index.html'));
  app.get(`${prefix}/health`, async () => {
    const ready = await tasks.pool.query('SELECT 1 FROM schema_migrations WHERE version=2');
    if (!ready.rowCount) throw new Error('数据库需要先迁移。');
    return { ok: true, release: releaseSha };
  });
  // 只读版本回执：启动器用它确认实际运行的发行 SHA，与数据库身份无关。
  app.get(`${prefix}/version`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send({ release: releaseSha }));
  app.get(`${prefix}/workbench`, async (_, reply) => reply.header('cache-control', 'no-store').send({
    workflow: workflow.key,
    source: source
      ? { title: source.title, aspect: source.aspect, confirmedAt: source.confirmedAt }
      : { title: '', aspect: '', confirmedAt: '' },
    tasks: await tasks.list(),
  }));

  app.get(`${prefix}/rsi`, async (_, reply) => reply.header('cache-control', 'no-store').send(await readRsi(tasks.pool)));
  app.get(`${prefix}/aap/improvements`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send(await continuousWorkOrders(tasks.pool)));
  app.get(`${prefix}/aap/roadmap`, async (_, reply) => reply.header('cache-control', 'no-store').send(await roadmap.snapshot()));
  app.get(`${prefix}/observability`, async (_, reply) =>
    reply.header('cache-control', 'no-store').send(await readObservability(tasks.pool)));
  app.get(`${prefix}/workflows`, async () =>
    workflows.map(({ flow, title, inputSchema }) => ({ id: flow.key, title, inputSchema })));
  app.get(`${prefix}/tasks`, async (_, reply) => reply.header('cache-control', 'no-store').send(await tasks.list()));
  app.post<{ Body: Submit }>(`${prefix}/tasks`, { schema: { body: submitBody } }, async (request, reply) => {
    const selected = registry.get(request.body.workflow);
    if (!selected) return reply.code(400).send({ message: '当前服务未注册该工作流。' });
    if (!selected.accepts(request.body.input)) {
      return reply.code(400).send({ message: '请求参数或内容格式无效。' });
    }
    const key = request.headers['idempotency-key'];
    if (!Check(uuid, key)) return reply.code(400).send({ message: '派单缺少有效的 Idempotency-Key。' });
    const input = selected.prepare?.(request.body.input) ?? request.body.input;
    const task = await tasks.submit(key, { title: request.body.title, input, goal: request.body.goal }, selected.flow);
    return reply.code(task.created ? 201 : 200).send({ id: task.id });
  });
  app.get<{ Params: { id: string } }>(`${prefix}/tasks/:id`, { schema: { params: idParams } },
    async (request, reply) => reply.header('cache-control', 'no-store').send(await tasks.snapshot(request.params.id)));

  app.post<{ Params: { id: string }; Body: Replan }>(`${prefix}/tasks/:id/replan`, {
    schema: { params: idParams, body: replanBody },
  }, async request => {
    const current = (await tasks.snapshot(request.params.id)).task.workflow;
    const selected = registry.get(current);
    if (!selected) throw new TaskConflict('当前服务未注册该工作流。');
    if (!selected.accepts(request.body.input)) throw new TaskConflict('请求参数或内容格式无效。');
    return { version: await tasks.replan(request.params.id, request.body.version, selected.flow,
      old => selected.prepare?.(request.body.input, old) ?? request.body.input, undefined, request.body.goal) };
  });

  app.post<{ Params: { id: string }; Body: TaskDecision }>(`${prefix}/tasks/:id/decision`, {
    schema: { params: idParams, body: decisionBody },
  }, async request => {
    if (request.body.decision === 'accept') {
      const receipt = await tasks.artifact(request.params.id, request.body.version);
      if (!receipt || receipt.sha256 !== request.body.sha256) {
        throw new TaskConflict('决定必须绑定当前待验收产物。');
      }
      const file = await artifactFile(options.artifactDir, receipt.artifactId,
        artifactExtension(receipt.workflow));
      const actual = file ? await fileSha256(file.path).catch(() => null) : null;
      if (actual !== receipt.sha256) throw new TaskConflict('交付文件缺失或发生变化，需重新生成并验收。');
    }
    return { status: await tasks.decide(request.params.id, request.body) };
  });

  app.get<{ Params: { id: string; version: string } }>(`${prefix}/tasks/:id/preview/:version`, {
    schema: { params: Type.Object({ id: uuid, version: Type.String({ pattern: '^[1-9][0-9]{0,5}$' }) }) },
  }, async (request, reply) => {
    const accepted = await tasks.artifact(request.params.id, Number(request.params.version));
    if (!accepted) throw new TaskMissing('当前任务没有这版可预览的交付物。');
    // The persisted workflow fixes the extension; never pick another same-id file.
    const file = await artifactFile(options.artifactDir, accepted.artifactId,
      artifactExtension(accepted.workflow));
    if (!file) throw new TaskMissing('产物文件已不可用。');
    const actual = await fileSha256(file.path).catch(() => null);
    if (actual !== accepted.sha256) {
      throw new TaskConflict('产物文件与当前验收回执不一致，需重新生成并验收。');
    }
    // Reject any unexpected resolved name before it reaches the static root.
    if (file.name !== `${accepted.artifactId}.${file.extension}`) {
      throw new TaskMissing('产物文件已不可用。');
    }
    const type = file.extension === 'json' ? 'application/json; charset=utf-8' : 'video/mp4';
    return reply.header('cache-control', 'no-store').type(type).sendFile(file.name, options.artifactDir, { cacheControl: false });
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(`${prefix}/tasks/:id/events`, {
    schema: { params: idParams, querystring: Type.Object({
      after: Type.Optional(Type.String({ pattern: '^[0-9]{1,10}$' })),
    }, { additionalProperties: false }) },
  }, async (request, reply) => {
    const current = await tasks.eventCursor(request.params.id);
    const last = request.headers['last-event-id'] ?? request.query.after ?? '0';
    if (typeof last !== 'string' || !/^\d{1,10}$/.test(last) || Number(last) > current) {
      return reply.code(400).send({ message: '事件游标无效，请重新读取任务快照。' });
    }
    pipeEvents(reply, tasks, request.params.id, Number(last));
    return reply;
  });
  return app;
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
