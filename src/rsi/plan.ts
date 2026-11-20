import { createPrinter, createScanner, createSourceFile, ScriptTarget, SyntaxKind } from 'typescript';

export const stages = [
  { id: '01-cursor-query', title: '重连只读取事件游标' },
  { id: '02-drain-backlog', title: '积压事件连续分页' },
] as const;
export type StageId = typeof stages[number]['id'];

const tasks = 'src/postgres/tasks.ts';
const http = 'src/server/http.ts';
const method = `  async eventCursor(id: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ event_seq: number }>(
      'SELECT event_seq FROM tasks WHERE id=$1', [id]);
    if (!row) throw new TaskMissing('任务不存在。');
    return row.event_seq;
  }

`;

export function edits(stage: StageId) {
  return stage === '01-cursor-query' ? [
    { file: tasks, before: '  async eventsAfter(id: string, seq: number) {', after: method + '  async eventsAfter(id: string, seq: number) {' },
    { file: http, before: 'const current = await tasks.snapshot(request.params.id);', after: 'const current = await tasks.eventCursor(request.params.id);' },
    { file: http, before: 'Number(last) > current.cursor', after: 'Number(last) > current' },
  ] : [
    { file: http, before: 'await pause(400, undefined, { signal: stop.signal });', after: 'if (events.length < 100) await pause(400, undefined, { signal: stop.signal });' },
  ];
}

// Execute candidate code only after comparing complete sources against this trusted patch.
export function syntax(source: string) {
  const parsed = createSourceFile('candidate.ts', source, ScriptTarget.Latest, true);
  const scanner = createScanner(ScriptTarget.Latest, true, undefined, createPrinter({ removeComments: true }).printFile(parsed));
  const tokens = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push([kind, kind === SyntaxKind.StringLiteral ? scanner.getTokenValue() : scanner.getTokenText()]);
  }
  return JSON.stringify(tokens);
}

export function expectedChanges(stage: StageId, baseline: Record<string, string>) {
  const changes = { ...baseline };
  for (const {file, before, after} of edits(stage)) {
    const source = changes[file];
    if (source.split(before).length !== 2) throw new Error('基线未找到唯一改进点');
    changes[file] = source.replace(before, after);
  }
  return changes;
}
