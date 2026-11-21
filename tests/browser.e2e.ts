import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, realpath, rm, stat, truncate } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import { advanceLeadApprovalStep, LEAD_ORCHESTRATE_WORKFLOW_ID } from '../src/orchestration/lead.ts';
import { PgApprovals } from '../src/postgres/approvals.ts';
import { PgTasks } from '../src/postgres/tasks.ts';

const database = process.env.AAP_TEST_DATABASE_URL;
const chrome = process.env.AAP_CHROME;
assert.ok(database && chrome, 'Set AAP_TEST_DATABASE_URL and AAP_CHROME before running browser checks');

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const address = socket.address();
assert.ok(address && typeof address !== 'string');
const { port } = address;
await new Promise<void>((done, fail) => socket.close(error => error ? fail(error) : done()));
const origin = `http://127.0.0.1:${port}`;
const temp = await realpath(tmpdir());
const scratch = await mkdtemp(join(temp, 'aap-browser-'));
const schema = `aap_browser_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Pool({ connectionString: database });
const scoped = new URL(database);
scoped.searchParams.set('options', `-c search_path=${schema}`);
const env = { ...process.env, AAP_DATABASE_URL: scoped.toString(), AAP_PORT: String(port), AAP_DATA_DIR: scratch };
const processes: ChildProcess[] = [];

function launch(args: string[]) {
  const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  processes.push(child);
  child.stdout.on('data', buffer => process.stdout.write(buffer));
  child.stderr.on('data', buffer => process.stderr.write(buffer));
  return child;
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'exit');
  child.kill();
  await stopped;
}

async function until(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await pause(100);
  }
  throw new Error('Service did not reach the expected state');
}

try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const migration = launch(['dist/server/main.js', 'migrate']);
  const [migrated] = await once(migration, 'exit');
  assert.equal(migrated, 0);
  launch(['dist/server/main.js', 'api']);
  await until(async () => fetch(origin + '/api/v1/health').then(response => response.ok, () => false));

  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, locale: 'zh-CN' });
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin);
    await page.getByText('本机已连接').waitFor();
    await page.getByLabel('任务名称', { exact: true }).fill('桌面闭环验收');
    await page.getByLabel('目标时长（秒）', { exact: true }).fill('30');
    await page.getByRole('button', { name: '派发短片任务' }).click();
    await page.getByRole('heading', { name: '桌面闭环验收', exact: true }).waitFor();
    const id = new URL(page.url()).searchParams.get('task');
    assert.ok(id);
    const taskUrl = `${origin}/api/v1/tasks/${id}`;
    const client = createClient({ baseUrl: origin });
    const detail = () => client.getTask(id);
    const [workflow] = await client.listWorkflows();
    assert.equal(workflow.id, 'mv.excerpt.v1');
    assert.equal(workflow.inputSchema.type, 'object');
    const sameTask = await client.createTask({
      workflow: 'mv.excerpt.v1', title: '桌面闭环验收', input: { targetSeconds: 30 },
    }, id);
    assert.equal(sameTask.id, id);

    const leaseProbe = launch(['--input-type=module', '-e', `
      import pg from 'pg';
      import { PgTasks } from './dist/postgres/tasks.js';
      const pool = new pg.Pool({connectionString:process.env.AAP_DATABASE_URL});
      if (!await new PgTasks(pool).claim(1800)) process.exit(1);
      setInterval(() => {}, 30000);
    `]);
    await until(async () => (await detail()).steps[0].status === 'running');
    await stop(leaseProbe);
    launch(['dist/server/main.js', 'worker']);
    await page.getByRole('heading', { name: '技术验收' }).waitFor({ timeout: 125000 });
    const first = await detail();
    assert.equal(first.task.status, 'review');
    assert.equal(first.steps[0].attempt, 2);
    assert.ok(first.events.some(event => event.kind === 'step.reclaimed' &&
      event.data.backend === (process.env.AAP_EXECUTION_BACKEND ?? 'local')));
    assert.equal(first.steps.find(step => step.key === 'select')?.output?.seconds, 27.767);

    assert.ok(first.delivery);
    const range = await fetch(origin + first.delivery.previewUrl, { headers: { Range: 'bytes=0-127' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 128);
    const video = page.locator('video');
    await page.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 2);
    await video.evaluate(async element => {
      if (!(element instanceof HTMLVideoElement)) throw new Error('Preview is not a video element');
      element.muted = true;
      await element.play();
    });
    await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 0.15);
    const media = await video.evaluate(element => {
      if (!(element instanceof HTMLVideoElement)) throw new Error('Preview is not a video element');
      element.pause();
      return { duration: element.duration, width: element.videoWidth, height: element.videoHeight };
    });
    assert.ok(Math.abs(media.duration - 27.767) < 0.15);
    assert.deepEqual([media.width, media.height], [1080, 1920]);
    await page.screenshot({ path: process.env.AAP_TEST_SCREENSHOT ?? join(scratch, 'uig.png') });

    await page.getByRole('button', { name: '退回', exact: true }).click();
    await page.getByRole('main').getByText('已退回', { exact: true }).waitFor();
    await page.getByText('修改计划', { exact: true }).click();
    await page.getByLabel('新的目标时长（秒）').fill('21');
    await page.getByRole('button', { name: '重新派发' }).click();
    await page.getByText('计划 v2 · 目标 21 秒').waitFor();
    await page.getByRole('button', { name: '通过并交付' }).waitFor({ timeout: 125000 });
    const second = await detail();
    assert.equal(second.steps.find(step => step.key === 'select' && step.version === 2)?.output?.seconds, 20.767);
    assert.notEqual(second.delivery?.sha256, first.delivery.sha256);
    const blocked = await fetch(taskUrl + '/decision', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.org' },
      body: JSON.stringify({ version: 2, sha256: second.delivery?.sha256, decision: 'accept' }),
    });
    assert.equal(blocked.status, 403);

    const artifactId = second.steps.find(step => step.key === 'verify' && step.version === 2)?.output?.artifactId;
    assert.ok(typeof artifactId === 'string' && /^[a-f0-9-]{36}$/.test(artifactId));
    const clip = join(scratch, 'artifacts', artifactId + '.mp4');
    const originalBytes = (await stat(clip)).size;
    await appendFile(clip, 'test-corruption');
    try {
      assert.ok(second.delivery);
      await assert.rejects(client.decideTask(id, {
        version: 2, sha256: second.delivery.sha256, decision: 'accept',
      }), { status: 409 });
      assert.equal((await detail()).task.status, 'review');
    } finally {
      await truncate(clip, originalBytes);
    }

    await page.getByRole('button', { name: '通过并交付' }).click();
    await page.getByRole('main').getByText('已交付', { exact: true }).waitFor();
    assert.equal((await detail()).task.status, 'delivered');

    // M1/M2 UIG「待我决定」聚合收件箱 + 树状任务审批续跑 + 任务树决策效率基线采集
    const scopedPool = new pg.Pool({ connectionString: scoped.toString() });
    try {
      const leadId = randomUUID();
      const approvalTitle = '批准浏览器闭环树状委派';
      await client.createTask({
        workflow: LEAD_ORCHESTRATE_WORKFLOW_ID,
        title: '浏览器决策闭环编排',
        input: {
          projectId: 'proj-browser-e2e',
          requireApproval: true,
          approvalTitle,
          approvalReason: '验证 UIG 待我决定收件箱一键审批与任务树联动',
          maxDepth: 2,
          subtasks: [
            {
              key: 'extract',
              title: '浏览器子任务-提取',
              workflow: 'local.jsonl-summary.v1',
              input: { lines: ['{"k":1}', '{"k":2}'] },
            },
            {
              key: 'aggregate',
              title: '浏览器子任务-聚合',
              workflow: 'local.jsonl-summary.v1',
              input: { lines: ['{"total":3}'] },
              needs: ['extract'],
            },
          ],
        },
      }, leadId);

      // 等待 Worker 执行到 delegate 产生 pending 审批项
      await until(async () => {
        const inbox = await client.getDecisionInbox();
        return inbox.pendingApprovals.some(item => item.taskId === leadId);
      });

      const approvalStart = performance.now();
      const inboxSection = page.locator('#decision-inbox');
      const approvalCard = inboxSection.locator('.inbox-card', { hasText: approvalTitle });
      await approvalCard.waitFor({ timeout: 15000 });
      await approvalCard.getByRole('button', { name: '批准' }).click();
      await inboxSection.getByText(`已批准「${approvalTitle}」`).waitFor({ timeout: 15000 });
      const approvalDecisionMs = Math.round(performance.now() - approvalStart);

      // 批准后推进主任务进入 v2，让运行中的 Worker 自动委派并跑至 review
      const pgTasks = new PgTasks(scopedPool);
      const pgApprovals = new PgApprovals(scopedPool);
      const advanced = await advanceLeadApprovalStep(pgTasks, pgApprovals, leadId);
      assert.equal(advanced.version, 2);

      await until(async () => (await client.getTask(leadId)).task.status === 'review');

      const reviewStart = performance.now();
      const reviewCard = inboxSection.locator('.inbox-review-card', { hasText: '浏览器决策闭环编排' });
      await reviewCard.waitFor({ timeout: 15000 });
      await reviewCard.click();
      await page.locator('main').getByText('浏览器子任务-提取').first().waitFor({ timeout: 15000 });
      await page.locator('main').getByText('浏览器子任务-聚合').first().waitFor({ timeout: 15000 });
      await page.getByRole('button', { name: '通过并交付' }).click();
      await page.getByRole('main').getByText('已交付', { exact: true }).waitFor({ timeout: 15000 });
      const reviewDecisionMs = Math.round(performance.now() - reviewStart);

      assert.equal((await client.getTask(leadId)).task.status, 'delivered');
      const uigBaseline = {
        approvalClicks: 1,
        approvalDecisionMs,
        reviewClicks: 2,
        reviewDecisionMs,
        totalDecisionClicks: 3,
        totalDecisionMs: approvalDecisionMs + reviewDecisionMs,
      };
      assert.deepEqual(pageErrors, []);
      console.log(JSON.stringify({
        result: 'browser passed',
        recoveredAttempts: first.steps[0].attempt,
        media,
        versions: [1, 2],
        uigBaseline,
      }));
    } finally {
      await scopedPool.end();
    }
  } finally {
    await browser.close();
  }
} finally {
  await Promise.all(processes.map(stop));
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
  const owned = await realpath(scratch);
  assert.equal(dirname(owned), temp);
  assert.ok(basename(owned).startsWith('aap-browser-'));
  await rm(owned, { recursive: true, force: true });
}
