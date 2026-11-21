import { useEffect, useState, type FormEvent } from 'react';
import { createClient, type CreateTask, type JsonObject, type WorkflowInfo } from '@aap/sdk';

const client = createClient();

export function GoalTaskForm({ disabled, dispatch }: { disabled: boolean; dispatch: (task: CreateTask) => void }) {
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void client.listWorkflows(controller.signal).then(setWorkflows).catch(() => {
      if (!controller.signal.aborted) setProblem('暂时无法读取可用工作流。');
    });
    return () => controller.abort();
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const lines = (key: string) => value(key).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    try {
      const input: unknown = JSON.parse(value('input'));
      if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('任务输入必须是 JSON 对象。');
      const objective = value('objective');
      const acceptance = lines('acceptance');
      const constraints = lines('constraints');
      if (!objective || !acceptance.length) throw new Error('请填写目标和至少一项验收条件。');
      setProblem('');
      dispatch({ workflow: value('workflow'), title: value('title'), input: input as JsonObject, goal: { objective, acceptance, ...(constraints.length ? { constraints } : {}) } });
    } catch (error) {
      if (error instanceof SyntaxError) setProblem('任务输入不是有效的 JSON。');
      else setProblem(error instanceof Error ? error.message : '无法读取任务输入。');
    }
  }

  return <details className="goal-form">
    <summary>新建通用目标任务</summary>
    <form onSubmit={submit}>
      <label>工作流<select name="workflow" aria-label="工作流" required>
        {workflows.map(flow => <option key={flow.id} value={flow.id}>{flow.title}</option>)}
      </select></label>
      <label>通用任务名称<input name="title" maxLength={100} required /></label>
      <label>任务目标<textarea name="objective" rows={2} maxLength={1500} required /></label>
      <label>验收条件（每行一项）<textarea name="acceptance" rows={2} required /></label>
      <label>约束（可选）<textarea name="constraints" rows={2} /></label>
      <label>工作流输入（JSON）<textarea name="input" aria-label="工作流输入（JSON）" rows={3} defaultValue="{}" required /></label>
      {problem && <p className="notice" role="alert">{problem}</p>}
      <button type="submit" className="primary" disabled={disabled || !workflows.length}>派发通用任务</button>
    </form>
  </details>;
}
