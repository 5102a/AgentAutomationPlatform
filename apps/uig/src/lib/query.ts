import { QueryClient } from '@tanstack/react-query';

/**
 * 全局查询客户端。
 *
 * 三条硬约束来自 `docs/uig-m6-plan.md`，也直接服务于现有的决策时延基线：
 *
 * 1. **后台不轮询**（`refetchIntervalInBackground: false`）：标签页不可见时
 *    不再按 900ms 打本机服务。
 * 2. **拒绝不必要的重取**：窗口聚焦与重连不回灌一轮全量请求；折叠面板靠
 *    `enabled: false`（见调用点）保证零网络，而不是靠 refetch 策略。
 * 3. **失败不重试**：这些只读投影的失败几乎都是「服务端未装配 → 503」，
 *    重试只会把 fail-closed 状态推迟几秒才显示出来。重试交给用户点「重新读取」。
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
        staleTime: 3_000,
        gcTime: 5 * 60_000,
        networkMode: 'always',
      },
      mutations: {
        retry: false,
      },
    },
  });
}

/** 应用唯一的客户端实例。`main.tsx` 把它交给 `QueryClientProvider`。 */
export const queryClient = createQueryClient();

/**
 * 折叠面板的查询约定：
 *
 * ```ts
 * useQuery({ queryKey: ['workers'], queryFn, enabled: open })
 * ```
 *
 * `enabled: false` 时 TanStack Query **不会**发起请求，也不会在窗口重获焦点
 * 时补发——这正是 `tests/browser.e2e.ts` 里「折叠态零请求」红线所依赖的语义。
 * 不要用 `refetchInterval` + 条件函数替代它：那样定时器仍在跑，只是被判断跳过，
 * 请求数看起来为零但行为已经不守恒。
 */
export const FOLDED_QUERY_OPTIONS = { enabled: false } as const;
