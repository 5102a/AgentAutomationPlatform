import { useQuery } from '@tanstack/react-query';
import { createClient, type Improvement } from '@aap/sdk';
import { ImprovementsView } from './improvements-view.tsx';

const client = createClient();

/** 候选队列的读取间隔（沿用迁移前手写 `setInterval` 的 5000ms）。 */
const IMPROVEMENTS_SYNC_MS = 5000;

/**
 * 自迭代候选队列（工作台详情页顶部的流程总览）。
 *
 * 迁移前这里是手写 `setInterval(..., 5000)` + `AbortController`：逻辑本身没错，
 * 但它是全站**唯一**不走 TanStack Query 的定时读取，因此既不受全局策略
 * （后台标签页不轮询、失败不重试）约束，也无法与其它投影共享缓存与取消语义。
 * 现在改成 `useQuery`：行为逐项等价，且后台标签页自动暂停。
 *
 * 等价性对照（逐项与迁移前一致）：
 * - 每 5s 读一次，`refetchIntervalInBackground: false`——标签页不可见时不发请求；
 * - 读取进行中且尚无快照时展示「读取中…」，与 `ImprovementsView` 的既有三态一致；
 * - **失败时保留上一份成功快照**并同时给出错误横幅，与迁移前一致。
 *
 * 最后一条是这一处**有意不**走 fail-closed 的地方：候选队列是只读看板（不驱动任何
 * 写操作，也不作为运维判断依据），偶发一次 5s 轮询失败就把整块清空，反而让读者
 * 以为「工单消失了」。旧实现就是保留旧列表 + 错误提示，这里逐字保持不变。
 */
export function Improvements() {
  const query = useQuery({
    queryKey: ['improvements'],
    queryFn: ({ signal }) => client.listImprovements(signal),
    refetchInterval: IMPROVEMENTS_SYNC_MS,
    refetchIntervalInBackground: false,
  });

  // `query.data` 在失败后仍保留上一份成功结果——这正是迁移前手写轮询的形态。
  const orders: Improvement[] | null = query.data ?? null;
  const error = query.isError ? '候选队列暂时无法读取。' : '';

  return <ImprovementsView orders={orders} error={error} />;
}
