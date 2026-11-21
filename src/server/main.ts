import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, work } from '@aap/core';
import { herdrBackend } from '../execution/herdr.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { jsonlCapabilities } from '../local/workflow.ts';
import { llmBriefCapabilities } from '../local/llm-workflow.ts';
import { leadOrchestrateCapabilities } from '../orchestration/lead.ts';
import { PgApprovals } from '../postgres/approvals.ts';
import { PgSharedContext } from '../postgres/context.ts';
import { migrate } from '../postgres/migrate.ts';
import { PgRerun } from '../postgres/rerun.ts';
import { PgTasks } from '../postgres/tasks.ts';
import { createApi } from './http.ts';
import { runRsi } from '../rsi/runner.ts';

const mode = process.argv[2];
const connectionString = process.env.AAP_DATABASE_URL;
if (!connectionString || !['migrate', 'api', 'worker', 'rsi'].includes(mode)) {
  throw new Error('请设置 AAP_DATABASE_URL 并选择 migrate、api、worker 或 rsi。');
}
const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 5000 });
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
if (process.env.AAP_MANAGED === '1') {
  process.stdin.once('end', () => stop.abort());
  process.stdin.resume();
}
pool.on('error', error => console.error('postgres idle client', error.message));

try {
  if (mode === 'migrate') {
    await migrate(pool);
    console.log('Database migration verified');
  } else if (mode === 'rsi') {
    await runRsi(pool, stop.signal);
  } else {
    const runRoot = process.env.AAP_ACP_RUN_ROOT;
    // ACP is optional: without AAP_ACP_RUN_ROOT the API/Worker still serve the
    // non-ACP workflow. Configured machines keep the exact existing behaviour.
    const title = process.env.AAP_SOURCE_TITLE ?? 'ACP 母片';
    const source = runRoot ? await readSource(runRoot, title) : null;
    const artifactDir = resolve(process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts');
    const tasks = new PgTasks(pool);
    const contexts = new PgSharedContext(pool);
    const approvals = new PgApprovals(pool);
    const rerun = new PgRerun(pool, tasks);
    if (mode === 'api') {
      const port = Number(process.env.AAP_PORT ?? 8786);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AAP_PORT 必须是有效端口。');
      const app = await createApi(tasks, source, {
        port, artifactDir, uiDir: process.env.AAP_UI_DIR ?? resolve('dist/uig'),
        contexts, approvals, rerun,
      });
      await app.listen({ host: '127.0.0.1', port });
      if (!stop.signal.aborted) {
        await new Promise<void>(done => stop.signal.addEventListener('abort', () => done(), { once: true }));
      }
      await app.close();
    } else {
      const name = process.env.AAP_EXECUTION_BACKEND ?? 'local';
      if (name !== 'local' && name !== 'herdr') throw new Error('AAP_EXECUTION_BACKEND 只支持 local 或 herdr。');
      const options = {
        // Only ACP capabilities read this root; non-ACP steps never touch it.
        runRoot: resolve(runRoot ?? '.'), title, artifactDir,
        ffmpeg: process.env.AAP_FFMPEG ?? 'ffmpeg', ffprobe: process.env.AAP_FFPROBE ?? 'ffprobe',
      };
      const llmBriefEnabled = process.env.AAP_LLM_BRIEF_ENABLED === '1';
      const capabilities = new Map([
        ...(source ? mvCapabilities(source, artifactDir, options) : []),
        ...jsonlCapabilities(artifactDir),
        ...leadOrchestrateCapabilities({ tasks, contexts, approvals, rerun, artifactDir }),
        ...(llmBriefEnabled ? llmBriefCapabilities({
          artifactDir,
          ...(process.env.AAP_LLM_BRIEF_MODEL ? { defaultModel: process.env.AAP_LLM_BRIEF_MODEL } : {}),
          ...(process.env.AAP_LLM_ARCHIVE_ROOT ? { devArchiveRoot: resolve(process.env.AAP_LLM_ARCHIVE_ROOT) } : {}),
        }) : []),
      ]);
      const backend = name === 'herdr'
        ? await herdrBackend(process.env.AAP_HERDR_ENDPOINT ?? '', fileURLToPath(new URL('./step.js', import.meta.url)), options)
        : localBackend(capabilities);
      console.log(JSON.stringify({ event: 'worker.started', backend: backend.id }));
      await work(tasks, backend, stop.signal);
    }
  }
} finally {
  await pool.end();
}
