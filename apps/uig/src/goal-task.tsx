import { useEffect, useState, type FormEvent } from 'react';
import { createClient, type CreateTask, type JsonObject, type WorkflowInfo } from '@aap/sdk';
import { Button } from './components/ui/button.tsx';
import { Field, Textarea } from './components/ui/input.tsx';
import { StatusUnknown } from './components/ui/status-unknown.tsx';

const client = createClient();

/**
 * 通用目标任务表单。
 *
 * `tests/browser.e2e.ts` 只用到短片表单（`任务名称` / `目标时长（秒）`），
 * 这里不构成冲突；但表单元素的可及名必须保持原样，避免 `getByRole('button',
 * { name: '派发通用任务' })` 这类未来断言失效。
 */
export function GoalTaskForm({ disabled, dispatch }: { disabled: boolean; dispatch: (task: CreateTask) => void }) {
  const [workflows, setWorkflows] = useState<WorkflowInfo[]>([]);
  const [problem, setProblem] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void client
      .listWorkflows(controller.signal)
      .then(next => {
        setWorkflows(next);
        setLoadFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadFailed(true);
          setProblem('暂时无法读取可用工作流。');
        }
      });
    return () => controller.abort();
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const lines = (key: string) =>
      value(key)
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
    try {
      const input: unknown = JSON.parse(value('input'));
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        throw new Error('任务输入必须是 JSON 对象。');
      const objective = value('objective');
      const acceptance = lines('acceptance');
      const constraints = lines('constraints');
      if (!objective || !acceptance.length) throw new Error('请填写目标和至少一项验收条件。');
      setProblem('');
      dispatch({
        workflow: value('workflow'),
        title: value('title'),
        input: input as JsonObject,
        goal: { objective, acceptance, ...(constraints.length ? { constraints } : {}) },
      });
    } catch (error) {
      if (error instanceof SyntaxError) setProblem('任务输入不是有效的 JSON。');
      else setProblem(error instanceof Error ? error.message : '无法读取任务输入。');
    }
  }

  if (loadFailed) {
    return <StatusUnknown className="mt-3.5" detail={problem} note="通用目标任务入口暂不可用；短片派单不受影响。" />;
  }

  return (
    <details className="goal-form">
      <summary>新建通用目标任务</summary>
      <form onSubmit={submit}>
        <Field label="工作流">
          <select name="workflow" aria-label="工作流" required>
            {workflows.map(flow => (
              <option key={flow.id} value={flow.id}>
                {flow.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="通用任务名称">
          <input name="title" maxLength={100} required />
        </Field>
        <Field label="任务目标">
          <Textarea name="objective" rows={2} maxLength={1500} required />
        </Field>
        <Field label="验收条件（每行一项）">
          <Textarea name="acceptance" rows={2} required />
        </Field>
        <Field label="约束（可选）">
          <Textarea name="constraints" rows={2} />
        </Field>
        <Field label="工作流输入（JSON）">
          <Textarea name="input" aria-label="工作流输入（JSON）" rows={3} defaultValue="{}" required />
        </Field>
        {problem && (
          <p className="notice" role="alert">
            {problem}
          </p>
        )}
        <Button type="submit" variant="primary" block disabled={disabled || !workflows.length}>
          派发通用任务
        </Button>
      </form>
    </details>
  );
}
