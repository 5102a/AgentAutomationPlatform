import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback } from 'react';

/**
 * 单个只读投影的三态（与 `PlatformRuntimePanel` / `DevTracksPanel` 的既有口径一致）。
 *
 * `data === null` 表示「还没读到或读取失败」，绝不能当成「空列表」或「健康」。
 * 这是 fail-closed 的核心：把未知说成空，运维会以为能力已装配但没数据。
 */
export interface ProjectionState<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
  error: string;
}

export interface ProjectionOptions<T> {
  queryKey: QueryKey;
  /** 必须原样把 `signal` 传给 SDK，这样取消/替换读取时旧请求会被真正中止。 */
  queryFn: (signal: AbortSignal) => Promise<T>;
  /**
   * 折叠面板传 `open`。`false` 时 TanStack Query **不会**发起任何请求，也不会
   * 在窗口重获焦点时补发——`tests/browser.e2e.ts` 的「折叠态零请求」红线靠它成立。
   */
  enabled: boolean;
  /** 读取失败时的兜底文案（服务端没给 message 时才用）。 */
  fallbackMessage: string;
}

export interface ProjectionResult<T> extends ProjectionState<T> {
  /** 强制重读并把最新快照写入缓存；失败时返回 `null`（不抛，调用点按未知处理）。 */
  reload: () => Promise<T | null>;
}

/**
 * 把「只读投影」包成 TanStack Query。
 *
 * 为什么不用 `data ?? null` 直接渲染：查询失败后 TanStack 会保留上一份
 * `data`，而 fail-closed 要求**立刻作废旧快照**。因此这里在 `isError` 时
 * 一律降级为 `null`，与迁移前手写 `setX({ data: null, failed: true })` 的行为等价。
 */
export function useProjection<T>({
  queryKey,
  queryFn,
  enabled,
  fallbackMessage,
}: ProjectionOptions<T>): ProjectionResult<T> {
  const client = useQueryClient();
  const query = useQuery({ queryKey, queryFn: ({ signal }) => queryFn(signal), enabled });

  // 失败即作废旧快照：绝不把过期数据继续当权威状态展示。
  const data = query.isError ? null : (query.data ?? null);
  const loading = query.isFetching && !query.isError;
  const failed = query.isError;
  const error = query.error
    ? query.error instanceof Error
      ? query.error.message
      : fallbackMessage
    : failed
      ? fallbackMessage
      : '';

  const reload = useCallback(async (): Promise<T | null> => {
    try {
      // `staleTime: 0` 强制真正发一次请求，而不是读到缓存就返回。
      return await client.fetchQuery({ queryKey, queryFn: ({ signal }) => queryFn(signal), staleTime: 0 });
    } catch {
      // 失败时缓存里已经是 error 态，状态由上面的派生值负责呈现。
      return null;
    }
  }, [client, queryKey, queryFn]);

  return { data, loading, failed, error, reload };
}

/** 三态标签：读取中 / 状态未知 / 尚未读取 / 已读到（空串表示已读到）。 */
export function projectionLabel<T>(state: ProjectionState<T>): string {
  if (state.loading) return '读取中…';
  if (state.failed) return '状态未知（读取失败）';
  if (state.data === null) return '尚未读取';
  return '';
}
