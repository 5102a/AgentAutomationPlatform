import { Handle, Position, type NodeProps } from '@xyflow/react';
import { ChevronRight, Crown, Users } from 'lucide-react';
import {
  TASK_NODE_SIZES,
  type GroupNodeData,
  type LeaderNodeData,
  type MemberNodeData,
  type MoreNodeData,
} from './types.ts';
import { shortHash } from '../../../lib/format.ts';

/**
 * 单任务 DAG 的三类任务节点（Leader / 大组 / 小组）+ 一个截断标记。
 *
 * 词汇口径（设计文档 §2.3，**AAP 没有「小组」实体**）：
 * - **Leader** = 根任务，且只有 `agent.lead-orchestrate.v1` 才戴金冠；
 * - **大组** = 委派树的第 1 层（`depth === 1`）；
 * - **小组** = 委派树的第 2 层及更深（画布最多渲染到服务端树深为止）。
 *
 * 节点上的进度、状态灯、产物数全部由 `rollupSteps()` / `countArtifacts()`
 * 从当前版本的步骤算出，`superseded` 不参与分母。
 */

const stepStateLabels: Record<string, string> = {
  queued: '等待',
  running: '执行中',
  done: '完成',
  failed: '失败',
};

/** 状态灯 + 进度条 + 产物/子任务计数：三类任务节点共用。 */
function TaskBody({
  done,
  total,
  stepState,
  artifacts,
  children,
}: {
  done: number;
  total: number;
  stepState: string;
  artifacts?: number;
  children?: number;
}) {
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <div className="topo-task-body">
      <div className="topo-task-progress" role="img" aria-label={`步骤进度 ${done} / ${total}`}>
        <span className="topo-task-progress-fill" data-state={stepState} style={{ width: `${percent}%` }} />
      </div>
      <p className="topo-task-meta">
        <span className="topo-task-state" data-state={stepState}>
          {stepStateLabels[stepState] ?? stepState}
        </span>
        <span>
          {done} / {total} 步
        </span>
        {typeof artifacts === 'number' && <span>产物 {artifacts} 项</span>}
        {typeof children === 'number' && children > 0 && <span>子任务 {children}</span>}
      </p>
    </div>
  );
}

export function LeaderNode({ data, selected }: NodeProps) {
  const leader = data as unknown as LeaderNodeData;
  const size = TASK_NODE_SIZES.leader;
  return (
    <div className="topo-task topo-task-leader" data-state={leader.status} data-selected={selected ? 'true' : 'false'} style={{ width: size.width, height: size.height }}>
      <Handle type="source" position={Position.Right} className="topo-handle" isConnectable={false} />
      <header className="topo-task-head">
        <span className="topo-task-role" data-role="leader">
          {leader.crowned ? <Crown aria-hidden="true" size={12} /> : <Users aria-hidden="true" size={12} />}
          {leader.crowned ? 'Leader' : '根任务'}
        </span>
        <code className="topo-code" title={leader.taskId}>
          {shortHash(leader.taskId, 10)}
        </code>
      </header>
      <h3 className="topo-task-title" title={leader.title}>
        {leader.title}
      </h3>
      <p className="topo-task-workflow" title={leader.workflow}>
        {leader.workflow}
        <span> · v{leader.version}</span>
      </p>
      <TaskBody
        done={leader.done}
        total={leader.total}
        stepState={leader.stepState}
        artifacts={leader.artifacts}
        children={leader.children}
      />
    </div>
  );
}

export function GroupNode({ data, selected }: NodeProps) {
  const group = data as unknown as GroupNodeData;
  const size = TASK_NODE_SIZES.group;
  return (
    <div className="topo-task topo-task-group" data-state={group.status} data-selected={selected ? 'true' : 'false'} style={{ width: size.width, height: size.height }}>
      <Handle type="target" position={Position.Left} className="topo-handle" isConnectable={false} />
      <header className="topo-task-head">
        <span className="topo-task-role" data-role="group">
          <ChevronRight aria-hidden="true" size={11} />
          大组
        </span>
        {group.delegationKey ? <code className="topo-code">{group.delegationKey}</code> : null}
      </header>
      <h3 className="topo-task-title" title={group.title}>
        {group.title}
      </h3>
      <p className="topo-task-workflow">
        v{group.version}
        {group.attempt > 1 ? ` · 第 ${group.attempt} 次接手` : ''}
      </p>
      <TaskBody done={group.done} total={group.total} stepState={group.stepState} artifacts={group.artifacts} children={group.children} />
      <Handle type="source" position={Position.Right} className="topo-handle" isConnectable={false} />
    </div>
  );
}

export function MemberNode({ data, selected }: NodeProps) {
  const member = data as unknown as MemberNodeData;
  const size = TASK_NODE_SIZES.member;
  return (
    <div className="topo-task topo-task-member" data-state={member.status} data-selected={selected ? 'true' : 'false'} style={{ width: size.width, height: size.height }}>
      <Handle type="target" position={Position.Left} className="topo-handle" isConnectable={false} />
      <header className="topo-task-head">
        <span className="topo-task-role" data-role="member">
          小组
        </span>
        {member.delegationKey ? <code className="topo-code">{member.delegationKey}</code> : null}
      </header>
      <h3 className="topo-task-title" title={member.title}>
        {member.title}
      </h3>
      <p className="topo-task-workflow">
        v{member.version}
        {member.attempt > 1 ? ` · 第 ${member.attempt} 次接手` : ''}
      </p>
      <TaskBody done={member.done} total={member.total} stepState={member.stepState} artifacts={member.artifacts} />
      <Handle type="source" position={Position.Right} className="topo-handle" isConnectable={false} />
    </div>
  );
}

/**
 * 截断标记节点。
 *
 * 存在的唯一理由是「不许静默截断」：任务数超过 `DAG_NODE_LIMIT` 时，画布上
 * 必须出现一个显式的「还有 N 个未展开」，并给出服务端确认的总数。
 */
export function MoreNode({ data }: NodeProps) {
  const more = data as unknown as MoreNodeData;
  const size = TASK_NODE_SIZES.more;
  return (
    <div className="topo-task topo-task-more" style={{ width: size.width, height: size.height }}>
      <Handle type="target" position={Position.Left} className="topo-handle" isConnectable={false} />
      <strong>已展开 {more.expandedTasks} / 共 {more.totalTasks}</strong>
      <p>还有 {more.hiddenCount} 个任务未展开（受控上限，不是数据缺失）</p>
    </div>
  );
}
