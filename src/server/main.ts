import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { localBackend, work } from '@aap/core';
import { herdrBackend } from '../execution/herdr.ts';
import { readSource } from '../mv/source.ts';
import { mvCapabilities } from '../mv/workflow.ts';
import { migrate } from '../postgres/migrate.ts';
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
    if (!runRoot) throw new Error('请配置 AAP_ACP_RUN_ROOT 指向已确认成片的 ACP 运行目录。');
    const title = process.env.AAP_SOURCE_TITLE ?? 'ACP 母片';
    const source = await readSource(runRoot, title);
    const artifactDir = resolve(process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts');
    const tasks = new PgTasks(pool);
    if (mode === 'api') {
      const port = Number(process.env.AAP_PORT ?? 8786);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AAP_PORT 必须是有效端口。');
      const app = await createApi(tasks, source, { port, artifactDir, uiDir: resolve('dist/uig') });
      await app.listen({ host: '127.0.0.1', port });
      if (!stop.signal.aborted) {
        await new Promise<void>(done => stop.signal.addEventListener('abort', () => done(), { once: true }));
      }
      await app.close();
    } else {
      const name = process.env.AAP_EXECUTION_BACKEND ?? 'local';
      if (name !== 'local' && name !== 'herdr') throw new Error('AAP_EXECUTION_BACKEND 只支持 local 或 herdr。');
      const options = {
        runRoot: resolve(runRoot), title, artifactDir,
        ffmpeg: process.env.AAP_FFMPEG ?? 'ffmpeg', ffprobe: process.env.AAP_FFPROBE ?? 'ffprobe',
      };
      const backend = name === 'herdr'
        ? await herdrBackend(process.env.AAP_HERDR_ENDPOINT ?? '', fileURLToPath(new URL('./step.js', import.meta.url)), options)
        : localBackend(mvCapabilities(source, artifactDir, options));
      console.log(JSON.stringify({ event: 'worker.started', backend: backend.id }));
      await work(tasks, backend, stop.signal);
    }
  }
} finally {
  await pool.end();
}
