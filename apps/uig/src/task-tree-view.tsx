import { GitFork, Link2 } from 'lucide-react';
import type {
  ContextScope,
  ContextVisibility,
  JsonObject,
  SharedContextView,
  TaskTreeNode,
  TaskTreeView as TaskTreeData,
} from '@aap/sdk';
import { taskStatusLabels } from './labels.ts';
import { Card } from './components/ui/card.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';

const scopeLabels: Record<ContextScope, string> = {
  task: '任务级',
  project: '项目级',
};

const visibilityLabels: Record<ContextVisibility, string> = {
  scoped: '受限可见',
  project_shared: '项目共享',
};

function summarizeJson(payload: JsonObject, maxChars = 180): string {
  const raw = JSON.stringify(payload);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}…`;
}

/**
 * 子任务分支。委派子任务的标题必须原样出现在 `main` 里——e2e 用
 * `page.locator('main').getByText('浏览器子任务-提取')` 定位它们，
 * 所以标题文本不能被截断成缩略或塞进 `title` 属性。
 */
function TreeNodeBranch({
  nodes,
  selectedTaskId,
  onSelectTask,
}: {
  nodes: readonly TaskTreeNode[];
  selectedTaskId?: string | null;
  onSelectTask: (taskId: string) => void;
}) {
  return (
    <ul className="tree-nodes">
      {nodes.map(node => (
        <li key={node.task.id} className="tree-node-item">
          <button
            type="button"
            className={selectedTaskId === node.task.id ? 'tree-node-btn active' : 'tree-node-btn'}
            onClick={() => onSelectTask(node.task.id)}
            aria-current={selectedTaskId === node.task.id ? 'true' : undefined}
          >
            <div className="tree-node-main">
              <strong>{node.task.title}</strong>
              <span className="mini-label">
                v{node.task.version} · {node.task.workflow}
                {node.delegation ? ` · 委派键 ${node.delegation.key}` : ''}
              </span>
              {node.dependencies.length > 0 && (
                <span className="mini-label">
                  依赖：{node.dependencies.map(dep => `${dep.taskId.slice(0, 8)}… v${dep.version}`).join('、')}
                </span>
              )}
            </div>
            <span className={`status ${node.task.status}`}>{taskStatusLabels[node.task.status]}</span>
          </button>
          {node.children.length > 0 && (
            <TreeNodeBranch nodes={node.children} selectedTaskId={selectedTaskId} onSelectTask={onSelectTask} />
          )}
        </li>
      ))}
    </ul>
  );
}

export interface TaskTreeViewProps {
  tree: TaskTreeData | null;
  contexts: readonly SharedContextView[];
  onSelectTask: (taskId: string) => void;
  selectedTaskId?: string | null;
  projectId?: string | null;
  loading?: boolean;
  error?: string;
}

export function TaskTreeView({
  tree,
  contexts,
  onSelectTask,
  selectedTaskId,
  projectId,
  loading,
  error,
}: TaskTreeViewProps) {
  const dependencies = tree?.dependencies ?? [];
  const children = tree?.children ?? [];

  return (
    <Card className="tree-panel" aria-label="任务树与共享上下文">
      <div className="work-heading">
        <div>
          <h2>任务树与共享上下文</h2>
          {tree && (
            <div className="mini-label">
              共 {tree.totalTasks} 个任务 · 最大深度 {tree.maxDepth}
              {projectId ? ` · 项目 ${projectId}` : ''}
            </div>
          )}
        </div>
        {loading && !tree && <span className="mini-label">读取中…</span>}
      </div>

      {error && (
        <p role="alert" className="notice tree-alert">
          {error}
        </p>
      )}

      <div className="tree-sections">
        <div className="tree-section">
          <h3>上游依赖（{dependencies.length}）</h3>
          {dependencies.length > 0 ? (
            <ul className="tree-deps">
              {dependencies.map(dep => (
                <li key={`${dep.taskId}:${dep.version}`}>
                  <button type="button" className="tree-chip" onClick={() => onSelectTask(dep.taskId)} title={dep.taskId}>
                    <Link2 aria-hidden="true" size={12} />
                    <span>{dep.taskId.slice(0, 8)}…</span>
                    <code>v{dep.version}</code>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">当前任务无上游依赖。</p>
          )}
        </div>

        <div className="tree-section">
          <h3>委派子任务（{children.length}）</h3>
          {children.length > 0 ? (
            <TreeNodeBranch nodes={children} selectedTaskId={selectedTaskId} onSelectTask={onSelectTask} />
          ) : (
            <EmptyState
              icon={<GitFork aria-hidden="true" size={20} />}
              title="当前任务尚未委派子任务"
              description="编排工作流在 delegate 步骤产生子任务后，这里会按委派层级展开。"
            />
          )}
        </div>

        <div className="tree-section">
          <h3>已授权共享上下文（{contexts.length}）</h3>
          {contexts.length > 0 ? (
            <ul className="context-list">
              {contexts.map(ctx => (
                <li key={ctx.id} className="context-card">
                  <div className="context-head">
                    <div className="context-identity">
                      <strong className="context-key">{ctx.key}</strong>
                      <code className="context-ver">v{ctx.version}</code>
                      <span className={`context-tag scope-${ctx.scope}`}>
                        {scopeLabels[ctx.scope]} · {ctx.scope}
                      </span>
                      <span className={`context-tag vis-${ctx.visibility}`}>
                        {visibilityLabels[ctx.visibility]} · {ctx.visibility}
                      </span>
                    </div>
                    {ctx.authorTaskId && (
                      <button
                        type="button"
                        className="inbox-task-jump"
                        onClick={() => onSelectTask(ctx.authorTaskId!)}
                        title={ctx.authorTaskId}
                      >
                        来源任务 {ctx.authorTaskId.slice(0, 8)}…
                      </button>
                    )}
                  </div>
                  <p className="context-summary">
                    <code>{summarizeJson(ctx.payload)}</code>
                  </p>
                  <details className="context-raw">
                    <summary>展开完整 JSON</summary>
                    <pre>{JSON.stringify(ctx.payload, null, 2)}</pre>
                  </details>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">
              {projectId
                ? '当前任务暂无已授权读取的共享上下文。'
                : '当前任务未绑定项目标识（projectId），无外置共享上下文。'}
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}
