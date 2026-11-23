import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JsonObject, JsonValue } from '@aap/core';
import type { Pool } from 'pg';
import type { PgApprovals } from '../../postgres/approvals.ts';
import type { PgAutoPolicy } from '../../postgres/auto-policy.ts';
import type { PgSharedContext } from '../../postgres/context.ts';
import type { PgDevTracks } from '../../postgres/dev-tracks.ts';
import type { PgRerun } from '../../postgres/rerun.ts';
import type { PgTasks } from '../../postgres/tasks.ts';
import type { PgTraceTree } from '../../postgres/trace-tree.ts';
import type { PgWorkerRegistry } from '../../postgres/workers.ts';
import type { DomainPluginRegistry } from '../../plugins/registry.ts';
import type { Source } from '../../mv/source.ts';
import type { PgRoadmap } from '../../rsi/roadmap.ts';
import type { WorkflowRegistry } from '../../orchestration/workflow-registry.ts';
import { opsGuardRequestOf, type OpsGuard } from './auth.ts';
import type {
  CreateApiOptions, IntegrationRunner, PreviewEngine, RegisteredWorkflow,
} from './contracts.ts';

export type { CreateApiOptions, IntegrationRunner, PreviewEngine, RegisteredWorkflow };
export type { FastifyInstance, FastifyReply, FastifyRequest };

// ---------------------------------------------------------------------------
// M7 Wave 2A：路由拆分后的公共上下文与序列化辅助。
//
// 拆分的硬约束（拆错就退回巨石）：
// 1. **零重复**：同一段投影 / 校验 / 状态映射只许存在于一个模块。这里放的是
//    「两个以上路由域都要用」的那一小撮；单一域专用的留在各自的域模块里。
// 2. **无环**：本文件与各域模块只 `import type` 彼此的公开类型；运行期只有装配方
//    （`src/server/http.ts`）认识所有域模块。
// 3. **行为不变**：拆分不改任何状态码、字段名、文案。
// ---------------------------------------------------------------------------

export const prefix = '/api/v1';

/** 装配完成后交给各域路由的上下文；字段与既有 `createApi` 内部变量一一对应。 */
export interface ApiContext {
  readonly tasks: PgTasks;
  readonly source: Source | null;
  readonly options: CreateApiOptions;
  readonly origin: string;
  readonly authority: string;
  readonly releaseSha: string | null;
  readonly uigActiveFile: string;
  readonly observabilityPool: Pool | null;
  /** 工作流发现列表用的原始条目（含插件工作流，顺序即对外顺序）。 */
  readonly workflows: readonly RegisteredWorkflow[];
  /** 唯一的工作流真相源（派单与重规划都问它）。 */
  readonly registry: WorkflowRegistry;
  readonly contexts: PgSharedContext;
  readonly approvals: PgApprovals;
  readonly rerun: PgRerun;
  readonly traceTree: PgTraceTree | null;
  readonly autoPolicy: PgAutoPolicy | null;
  readonly workers: PgWorkerRegistry | null;
  readonly plugins: DomainPluginRegistry | null;
  readonly optimizerPool: Pool | null;
  readonly devTracks: PgDevTracks | null;
  readonly previewManager: PreviewEngine | null;
  readonly integrationRunner: IntegrationRunner | null;
  readonly integrationRepoRoot: () => string;
  readonly integrationHandlerTimeoutMs: () => number;
  readonly resolveRegressionDatabaseUrl: () => string | null;
  readonly roadmap: PgRoadmap;
  /**
   * ACP 母片工作流的持久化键。`/workbench` 的 `workflow` 字段一直是它，与「这次装了
   * 哪些工作流」无关，因此由装配方单独给出，而不是从注册表里取第 0 项。
   */
  readonly clipWorkflowKey: string;
  /** 高危运维写路由的独立凭据守卫（未配置时保持既有语义）。 */
  readonly opsGuard: OpsGuard;
}

/** 各域路由的注册签名。`app` 是 `createApi` 里同一个 Fastify 实例。 */
export type RouteRegistrar = (app: FastifyInstance, context: ApiContext) => void;

/**
 * 每个可选能力所依赖的**最低迁移版本号**。
 *
 * 一处权威、一张表：新增一个依赖新迁移的仓储时，在这里登记一行即可，`/health`
 * 会自动把它并入就绪门槛。此前门槛散落在路由体里（`version=2` 无条件、`version=13`
 * 只看自动放行），装配了 Worker 池或开发版本仓储却只迁移到 013 的服务照样报健康，
 * 第一次请求才落 500（F-08h）。
 *
 * `tasks` 是基线（`tasks` / `plans` 表），任何装配都必须满足，因此在
 * `requiredMigrationVersions` 里无条件计入。
 *
 * M7 Wave 2A 刻意**不**登记 `optimizerGovernance: 17`：优化器治理路由（提案落库与
 * 批准）复用同一份 `optimizerPool`，而 017 是「只追加」的治理表；登记进门槛会让
 * 装配了只读优化器投影、库停在 015 的既有测试整条 `/health` 变 500，而那几条治理
 * 路由本来就在缺表时 fail-closed（503 + 明确文案）。门槛只描述「装配即必须」的硬
 * 依赖，不描述「路由存在即必须」。
 */
export const REQUIRED_MIGRATIONS_BY_CAPABILITY = {
  tasks: 2,
  autoPolicy: 13,
  workers: 14,
  devTracks: 15,
} as const;

/**
 * 求本次装配**实际需要**的迁移版本号集合（升序去重，便于日志与错误消息逐条列出）。
 *
 * 只按已装配的能力求集合：没装配自动放行策略的服务不该被 013 卡住健康检查，
 * 反之装配了就必须卡住——这是「能力可用」与「表真的在」同一件事的要求。
 */
export function requiredMigrationVersions(
  assembly: { readonly autoPolicy?: unknown; readonly workers?: unknown; readonly devTracks?: unknown },
): number[] {
  const versions = new Set<number>([REQUIRED_MIGRATIONS_BY_CAPABILITY.tasks]);
  if (assembly.autoPolicy) versions.add(REQUIRED_MIGRATIONS_BY_CAPABILITY.autoPolicy);
  if (assembly.workers) versions.add(REQUIRED_MIGRATIONS_BY_CAPABILITY.workers);
  if (assembly.devTracks) versions.add(REQUIRED_MIGRATIONS_BY_CAPABILITY.devTracks);
  return [...versions].sort((left, right) => left - right);
}

/**
 * 就绪失败的错误文案：逐条列出缺哪个迁移号（三位补零，与迁移文件命名一致）。
 *
 * 文案由 `requiredMigrationVersions` 的结果拼成，绝不写死「需要 013」这类句子——
 * 那样每新增一项能力都得再改一次提示，漏改时运维拿到的仍是旧结论。
 */
export function missingMigrationsMessage(missing: readonly number[], required: readonly number[]): string {
  return `数据库需要先迁移：缺少迁移 ${missing.map(version => String(version).padStart(3, '0')).join('、')}`
    + `（已装配能力所需的版本号 ${required.join('、')}）。`;
}

export function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function jsonArrayOf(value: readonly unknown[]): JsonValue[] {
  // 引擎产出的 `reintegration` / `conflictReport` 全是普通 JSON 记录（数字、字符串、
  // 布尔与对象），这里做一次结构化复制得到协议声明的 `JsonValue[]`；绝不凭空构造元素。
  return JSON.parse(JSON.stringify(value)) as JsonValue[];
}

export function jsonObjectOf(value: Record<string, unknown> | null): JsonObject | null {
  return value === null ? null : JSON.parse(JSON.stringify(value)) as JsonObject;
}

export function hasSqlState(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    /^[0-9A-Z]{5}$/.test((error as { code: string }).code),
  );
}

export function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

/**
 * 高危运维写路由的统一守卫入口。
 *
 * 拒绝时**直接发送** 403 并返回 `true`，调用方据此早退；放行时返回 `false`。
 * 域名模块里的写法保持一致：
 *
 * ```ts
 * if (denyOps(request, reply, context.opsGuard)) return reply;
 * ```
 */
export function denyOps(
  request: FastifyRequest,
  reply: FastifyReply,
  guard: OpsGuard,
): boolean {
  const denial = guard(opsGuardRequestOf(request));
  if (denial === null) return false;
  void reply.code(denial.status).send({ message: denial.message });
  return true;
}

/** 未装配某项能力时统一回 503 并说明「未装配」，绝不返回空数据冒充能力已就绪。 */
export function requireCapability<T>(
  value: T | null,
  reply: FastifyReply,
  message: string,
): T | null {
  if (value === null) {
    void reply.code(503).send({ message });
    return null;
  }
  return value;
}
