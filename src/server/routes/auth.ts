import { createHash, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------
// M7 Wave 2A（RSI P0-5）：高危运维写接口的独立凭据通道。
//
// 背景：`src/server/http.ts` 的 `onRequest` 护栏只区分「本机同源浏览器」与
// 「带 `x-aap-client: sdk` 的无 Origin 调用」。SDK 头是一个**自报**标识——任何能在
// 本机起 HTTP 请求的进程都能加上它。于是冻结/解冻自动放行、逐行改策略、对任务触发
// 自动放行、批准优化器元提案这些「一次点击改变生产行为」的入口，实际上只靠
// 「能连上 127.0.0.1」这一条就把守。这是 P0-5 的全部内容。
//
// 本模块只做鉴权判定，不碰业务：路由模块在写库之前调用它，拒绝就 403 立刻返回。
// 三条判定口径（与 `CreateApiOptions.opsToken` 的注释逐字对应）：
//
// 1. **已配置 opsToken**：无 `Origin` 头（CLI / SDK 路径）访问高危路由时，仅带
//    `x-aap-client: sdk` 一律 403，必须额外携带匹配的 `x-aap-ops-token`；本机同源
//    浏览器请求（`Origin === origin`）保持可用，UIG 面板不受影响。
// 2. **未配置 opsToken**：保持既有的 `localSdk || caller === origin` 语义，既有
//    回归与开发态零改动——**不**伪造任何凭据，也不假装已加固。
// 3. 任何其它来源（跨源 Origin、既无 Origin 又无 SDK 头）在两个分支下都是 403。
//
// 比对用「先 SHA-256 再 `timingSafeEqual`」：`timingSafeEqual` 对不等长输入会直接
// 抛错，长度差异本身就是一个可观测的旁路；先哈希到固定 32 字节，长度维度被抹平，
// 剩下的逐字节比较才是常数时间。
// ---------------------------------------------------------------------------

/** 高危运维写接口要求的请求头名（对外契约，改名即破坏 SDK 与运维脚本）。 */
export const OPS_TOKEN_HEADER = 'x-aap-ops-token';

/** SDK 自报头名；单独出现时**不再**够用于高危路由（见文件头第 1 条）。 */
const SDK_CLIENT_HEADER = 'x-aap-client';

/**
 * 读环境变量里的运维凭据：去首尾空白后非空才生效。
 *
 * 空白串（`" "`）与未设置一律视为「未配置」，绝不把空白当成一个真实的凭据值——
 * 那会让 `x-aap-ops-token: ""` 变成一把可用的钥匙。
 */
export function resolveOpsTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.AAP_OPS_TOKEN;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 定长常数时间比对：两侧先 SHA-256，长度差异因此不构成旁路。 */
function constantTimeEquals(expected: string, actual: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(expected), digest(actual));
}

/** 高危鉴权判定的输入：只取真正参与判定的三个请求字段。 */
export interface OpsGuardRequest {
  readonly origin: string | undefined;
  readonly sdkClient: string | undefined;
  readonly opsToken: string | undefined;
}

export interface OpsGuardOptions {
  /** 本机工作台同源地址（`http://127.0.0.1:<port>`）。 */
  readonly origin: string;
  /** 已配置的运维凭据；`undefined` 表示未配置（走兼容分支）。 */
  readonly opsToken: string | undefined;
}

/** 拒绝原因：`forbidden` 一律 403，文案区分「缺凭据」与「凭据不符」便于运维排查。 */
export interface OpsDenial {
  readonly status: 403;
  readonly message: string;
}

/** 守卫函数签名：返回 `null` 表示放行，否则返回要回给调用方的 403。 */
export type OpsGuard = (request: OpsGuardRequest) => OpsDenial | null;

/**
 * 构造高危路由的守卫函数。返回 `null` 表示放行，否则返回要回给调用方的 403。
 *
 * 返回函数而不是常量，是因为 `origin` 与 `opsToken` 来自装配期（端口与 env），
 * 路由模块不该自己去读它们。
 */
export function createOpsGuard(options: OpsGuardOptions): OpsGuard {
  const configured = options.opsToken !== undefined && options.opsToken !== '';
  const expected = options.opsToken ?? '';
  return request => {
    // 本机工作台同源浏览器：两个分支下都放行（UIG 面板的写入口靠这条）。
    if (request.origin === options.origin) return null;
    if (configured) {
      // 浏览器来源已由上面处理；到这里只剩「无 Origin」或「跨源 Origin」。
      if (request.origin !== undefined) {
        return { status: 403, message: '高危运维操作不接受跨源浏览器请求。' };
      }
      if (request.opsToken === undefined || request.opsToken === '') {
        return {
          status: 403,
          message: `高危运维操作需要 ${OPS_TOKEN_HEADER} 请求头（本机已配置 AAP_OPS_TOKEN）。`,
        };
      }
      if (!constantTimeEquals(expected, request.opsToken)) {
        return { status: 403, message: '高危运维操作的凭据不正确。' };
      }
      return null;
    }
    // 未配置凭据：保持既有语义（CLI / SDK 带 `x-aap-client: sdk` 且无 Origin）。
    if (request.origin === undefined && request.sdkClient === 'sdk') return null;
    return { status: 403, message: '写入请求须来自本机工作台或 SDK。' };
  };
}

/**
 * 从 Fastify 请求里取三个判定字段。
 *
 * Fastify 的头值可能是 `string | string[] | undefined`（重复头）；数组形态一律按
 * 「不是合法单值」处理（映射为 `undefined`），绝不用第一项凑合——重复头本身就是
 * 可疑输入，把它当成正常值等于给绕过留门。
 */
export function opsGuardRequestOf(request: {
  readonly headers: Record<string, string | string[] | undefined>;
}): OpsGuardRequest {
  const single = (value: string | string[] | undefined): string | undefined =>
    typeof value === 'string' ? value : undefined;
  return {
    origin: single(request.headers.origin),
    sdkClient: single(request.headers[SDK_CLIENT_HEADER]),
    opsToken: single(request.headers[OPS_TOKEN_HEADER]),
  };
}
