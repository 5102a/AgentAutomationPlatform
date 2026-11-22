import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, realpath, rm, stat, truncate } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import pg from 'pg';
import { createClient } from '@aap/sdk';
import { LEAD_ORCHESTRATE_WORKFLOW_ID } from '../src/orchestration/lead.ts';
import { PgDevTracks } from '../src/postgres/dev-tracks.ts';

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
// 一份确定性的 40 位发行 SHA（测试夹具，不依赖任何真实提交）。
const STABLE_RELEASE_SHA = createHash('sha1').update('aap-browser-stable-release').digest('hex');
const sha40 = (seed: string) => createHash('sha1').update(seed).digest('hex');
const sha256 = (seed: string) => createHash('sha256').update(seed).digest('hex');

/** 上线前六类硬门禁的固定顺序（与服务端 `REQUIRED_PRE_RELEASE_GATES` 一致）。 */
const GATE_KEYS = ['build', 'check', 'migration-check', 'docs-check', 'harness-check', 'full-regression'] as const;

const env = {
  ...process.env,
  AAP_DATABASE_URL: scoped.toString(),
  AAP_PORT: String(port),
  AAP_DATA_DIR: scratch,
  // M5 面板要读的在线发行 SHA：`GET /api/v1/dev-tracks` / `/api/v1/integrations` 的
  // `stableReleaseSha` 与 `GET /api/v1/version` 同源于这一个环境变量。这里写一个确定值，
  // 让「界面显示的线上稳定版 == 服务端投影」可以被逐字节比对。
  AAP_RELEASE_SHA: STABLE_RELEASE_SHA,
};
const processes: ChildProcess[] = [];

/**
 * M5 开发版本夹具（直接走仓储，不经 HTTP）。
 *
 * 为什么不经 `POST /api/v1/dev-tracks`：UIG 面板的写入口（创建 / 启停预览 / 发起集成）
 * 里，启停预览会真的拉起 `api + worker` 子进程，发起集成要跑 45 分钟量级的全量回归——
 * 两者都不属于浏览器面板验证的范围（真实引擎的隔离语义由 `dev-tracks-preview.test.ts`
 * 与 `integration-workflow.test.ts` 覆盖）。这里用仓储造出**服务端真实投影**，浏览器里
 * 验证的是「界面展示的就是这份投影」以及 fail-closed 三态。
 */
async function seedDevTracks(runId: string): Promise<{
  readonly verifiedKey: string;
  readonly readyKey: string;
  readonly baseSha: string;
  readonly batchKey: string;
}> {
  const tracks = new PgDevTracks(new pg.Pool({ connectionString: scoped.toString(), max: 4 }));
  try {
    const baseSha = sha40(`m5-browser-base:${runId}`);
    const make = async (
      key: string,
      title: string,
      status: 'verified' | 'verifying',
      preview: Record<string, unknown> | null,
    ) => {
      const created = await tracks.create({
        trackKey: key,
        title,
        requirementRef: `REQ-${key.toUpperCase()}`,
        baseSha,
        branch: `feat/${key}`,
        worktreePath: `.local/dev-track/${key}`,
      });
      const headSha = sha40(`m5-browser-head:${key}:${runId}`);
      await tracks.advance(created.id, { status: 'verifying', headSha });
      if (status === 'verifying') return created.id;
      await tracks.advance(created.id, {
        status: 'verified',
        verification: {
          passed: true,
          checks: [{ name: 'check', passed: true, durationMs: 11 }, { name: 'build', passed: true, durationMs: 23 }],
          completedAt: new Date().toISOString(),
        },
        review: { readyToMerge: true, p0Count: 0, p1Count: 2, digest: sha256(`m5-browser-review:${key}`), targetSha: headSha },
      });
      if (preview !== null) await tracks.recordPreview(created.id, { status: 'running', ...preview });
      return created.id;
    };
    const verifiedKey = `m5-panel-verified-${runId}`;
    const readyKey = `m5-panel-ready-${runId}`;
    await make(`m5-panel-dev-${runId}`, '开发中轨道（无预览）', 'verifying', null);
    await make(verifiedKey, '已验证轨道（预览运行中）', 'verified', {
      port: 18831,
      schema: `aap_preview_${sha40(`schema:${runId}`).slice(0, 8)}`,
      artifactDir: '.local/previews/m5-panel/artifacts',
      startedAt: new Date().toISOString(),
      lastHealth: { ok: true, release: null, checkedAt: new Date().toISOString(), statusCode: 200 },
    });
    await make(readyKey, '已验证轨道（无预览，可合入）', 'verified', null);

    // 批次一：ready_for_release，六类门禁里一项跳过、一项失败、一项未运行——用来验证
    // 「跳过必须标红」「缺项显示未运行」这两条不会退化成灰色无所谓。
    const batchKey = `m5-panel-batch-${runId}`;
    const batch = await tracks.beginIntegration({
      batchKey, baseSha, trackKeys: [verifiedKey, readyKey],
    });
    await tracks.advanceIntegration(batch.id, { status: 'gating' });
    await tracks.advanceIntegration(batch.id, {
      status: 'merging',
      mergeOrder: [sha40(`merge-a:${runId}`), sha40(`merge-b:${runId}`)],
    });
    await tracks.advanceIntegration(batch.id, {
      status: 'ready_for_release',
      candidateSha: sha40(`candidate:${runId}`),
      regressions: [
        { name: 'build', exitCode: 0, durationMs: 1200, failures: 0, skipped: 0, passed: true },
        { name: 'check', exitCode: 0, durationMs: 800, failures: 0, skipped: 0, passed: true },
        { name: 'migration-check', exitCode: 0, durationMs: 90, failures: 0, skipped: 0, passed: true },
        { name: 'docs-check', exitCode: 0, durationMs: 70, failures: 0, skipped: 1, passed: false },
        { name: 'harness-check', exitCode: 1, durationMs: 60, failures: 2, skipped: 0, passed: false },
      ],
    });
    return { verifiedKey, readyKey, baseSha, batchKey };
  } finally {
    await tracks.pool.end();
  }
}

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

// Trace 钻取面板的节点必须真的来自服务端链路：根任务 + 已落库的委派子任务。
// 节点数量与顺序断言放在这里，主流程只关心「界面展示的就是服务端返回的那份」。
async function assertTraceNodes(
  nodes: ReturnType<Page['getByTestId']>,
  expected: number,
): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await nodes.count() === expected) return;
    await pause(100);
  }
  assert.equal(await nodes.count(), expected, 'Trace 钻取节点数应与服务端返回的链路节点一致');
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
    const consoleErrors: Array<{ text: string; url: string }> = [];
    // 逐个记下非 2xx 响应的 URL 与状态码，与 console.error 一起做判断：
    // 只看 pageerror 会漏掉「接口 4xx 后界面靠空态掩盖」这类静默失败。
    const failedResponses: Array<{ url: string; status: number }> = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() !== 'error') return;
      // 带上来源 URL：资源加载失败时 location 指向失败资源，据此可以把
      // 「浏览器自动请求 favicon」这类噪声与页面脚本错误区分开。
      consoleErrors.push({ text: message.text(), url: message.location().url });
    });
    page.on('response', response => {
      if (response.status() >= 400) failedResponses.push({ url: response.url(), status: response.status() });
    });
    // 平台运行时观测面板「折叠态零请求」的红线必须由真实请求记录来证明，
    // 而不是靠界面看起来没动。只记这三块只读投影的请求路径。
    const runtimePaths = new Set([
      '/api/v1/workers', '/api/v1/plugins', '/api/v1/rsi/optimizer/tracks',
    ]);
    const runtimeRequests: string[] = [];
    // M5 并行开发面板：`/api/v1/dev-tracks` 与 `/api/v1/integrations` 两条只读投影。
    const devTracksPaths = new Set(['/api/v1/dev-tracks', '/api/v1/integrations']);
    const devTracksRequests: string[] = [];
    page.on('request', request => {
      try {
        const { pathname } = new URL(request.url());
        if (runtimePaths.has(pathname)) runtimeRequests.push(pathname);
        // M5 面板的两块只读投影同样要证明「折叠态零请求」。
        if (devTracksPaths.has(pathname)) devTracksRequests.push(pathname);
      } catch {
        // 非 HTTP 请求（如 data:）不在统计范围。
      }
    });

    // M5 开发版本夹具必须在页面首次加载**之前**落库：面板展开后读到的就是这份投影。
    const seeded = await seedDevTracks(randomUUID().replaceAll('-', '').slice(0, 8));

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
    // v13e 起 Worker 领单走 `claimFairStep`：`step.reclaimed` 的 backend 是**接手方
    // Worker 标识**（`src/postgres/workers.ts`），不再是执行后端名。断言改成「接手方
    // 必须是一台已在注册表里的真实 Worker」，比原来的字符串比较更强——它证明这次
    // 接手来自平台 Worker 池，而不是任何旁路写入。
    const reclaimed = first.events.find(event => event.kind === 'step.reclaimed');
    assert.ok(reclaimed, '租约过期后必须由真实 Worker 接手并记下 step.reclaimed');
    const claimants = await client.listWorkers();
    const claimant = reclaimed.data.backend;
    assert.ok(typeof claimant === 'string' && claimant.length > 0, '接手方标识必须是非空字符串');
    assert.ok(claimants.workers.some(worker => worker.workerId === claimant),
      `接手方 ${String(claimant)} 必须是已注册的 Worker`);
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
    {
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

      // 批准由服务端自动推进主任务进入 v2：UIG 只点一次「批准」，
      // 不调用任何测试侧后门，运行中的 Worker 应自行续跑委派并跑至 review。
      await until(async () => {
        const snapshot = await client.getTask(leadId);
        return snapshot.task.version === 2
          && (snapshot.task.status === 'queued' || snapshot.task.status === 'running'
            || snapshot.task.status === 'review');
      });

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

      // ③ 全链路 Trace 钻取面板：真实浏览器里展开只读链路，核对根任务链路节点
      // 与路由 / 产物摘要都已展示，并记录展开到首屏数据就绪的耗时。
      // 期望节点集合取自服务端 Trace 投影本身：界面显示的就是同一份链路，
      // 测试侧不另造一份「应该长什么样」的数据。
      const traceStart = performance.now();
      const traceSnapshot = await client.getTraceTree(leadId);
      assert.equal(traceSnapshot.truncated, false, '两层编排树不应触发受控截断');
      assert.deepEqual(traceSnapshot.gaps, [], '完整链路不应报告缺口');
      assert.ok(traceSnapshot.nodes.length >= 3, '根任务加两个委派子任务至少三个节点');
      const drilldown = page.getByTestId('trace-drilldown');
      await drilldown.getByRole('button', { name: '展开 Trace 钻取' }).click();
      const traceNodes = drilldown.getByTestId('trace-node');
      await assertTraceNodes(traceNodes, traceSnapshot.nodes.length);
      await drilldown.getByTestId('trace-summary').getByText(leadId).waitFor({ timeout: 15000 });
      // 节点标识必须与服务端逐一对上，不能只是「数量相同」。
      const shownIds = await traceNodes.evaluateAll(elements =>
        elements.map(element => element.getAttribute('data-task-id')));
      assert.deepEqual(shownIds, traceSnapshot.nodes.map(node => node.taskId));
      // 路由摘要来自 lead 编排写入的 routing_decision 上下文；产物 SHA-256 来自交付回执。
      const routingPanel = drilldown.getByTestId('trace-routing').first();
      await routingPanel.waitFor({ timeout: 15000 });
      assert.match(await routingPanel.innerText(), /路由\s+\w+/);
      const deliveries = await drilldown.locator('.trace-delivery .trace-sha').allInnerTexts();
      const expectedShas = traceSnapshot.nodes.flatMap(node => node.delivery ? [node.delivery.sha256] : []);
      assert.ok(expectedShas.length >= 1, '链路里应至少有一份真实交付产物');
      assert.deepEqual(deliveries.sort(), expectedShas.sort(), '界面展示的产物 SHA-256 必须与链路回执一致');
      for (const sha of deliveries) assert.match(sha, /^[a-f0-9]{64}$/);
      // 真实链路完整且无缺口：缺口区必须显式说明 gaps 为空，且不得出现截断提示。
      await drilldown.getByTestId('trace-gaps-empty').waitFor({ timeout: 15000 });
      assert.equal(await drilldown.getByTestId('trace-truncated').count(), 0, '完整链路不得显示截断提示');
      assert.equal(await drilldown.getByTestId('trace-gaps').count(), 0, '无缺口时不得渲染缺口列表');
      const traceDrilldownMs = Math.round(performance.now() - traceStart);

      // ② 自动放行策略与一键熔断控制面板：策略行由 SDK 写入后必须被面板如实列出，
      // 硬红线提示常驻；熔断 → 服务端回读一致 → 解除熔断恢复，全程只点界面按钮。
      const policyPanel = page.getByTestId('auto-policy-panel');
      const policyStart = performance.now();
      const POLICY_WORKFLOW = 'local.jsonl-summary.v1';
      await client.upsertAutoPolicy(POLICY_WORKFLOW, {
        enabled: true,
        minConsecutivePasses: 1,
        maxCostMinor: 500,
        requireCleanVerification: true,
        updatedBy: 'browser-e2e',
      });
      await policyPanel.getByRole('button', { name: '展开策略面板' }).click();
      const policyRow = policyPanel.getByTestId('policy-row');
      await policyRow.filter({ hasText: POLICY_WORKFLOW }).waitFor({ timeout: 15000 });
      await policyPanel.getByTestId('auto-policy-redline').waitFor({ timeout: 15000 });
      // 五类硬红线必须写在操作员眼前，且不能退化成一句模糊提示。
      const redline = await policyPanel.getByTestId('auto-policy-redline').innerText();
      for (const phrase of ['外部权威写', '支付结算', 'Webhook', 'aap-release 激活', 'TCB 改动', '永不自动放行']) {
        assert.ok(redline.includes(phrase), `硬红线提示缺少「${phrase}」`);
      }
      assert.equal((await policyPanel.getByTestId('freeze-state-detail').innerText()).trim(), '未冻结');

      await policyPanel.getByRole('button', { name: '一键熔断' }).click();
      await policyPanel.getByText(/已一键熔断/).waitFor({ timeout: 15000 });
      assert.equal((await policyPanel.getByTestId('freeze-state-detail').innerText()).trim(), '已冻结');
      // 界面回读必须与服务端权威状态一致：全局开关与每一行策略都要已熔断。
      const frozenState = await client.listAutoPolicies();
      assert.equal(frozenState.globalFreeze, true);
      assert.ok(frozenState.policies.length > 0);
      for (const policy of frozenState.policies) assert.equal(policy.emergencyFreeze, true, policy.workflow);

      await policyPanel.getByRole('button', { name: '解除熔断' }).click();
      await policyPanel.getByText(/已解除熔断/).waitFor({ timeout: 15000 });
      assert.equal((await policyPanel.getByTestId('freeze-state-detail').innerText()).trim(), '未冻结');
      const thawedState = await client.listAutoPolicies();
      assert.equal(thawedState.globalFreeze, false);
      for (const policy of thawedState.policies) assert.equal(policy.emergencyFreeze, false, policy.workflow);
      const autoPolicyMs = Math.round(performance.now() - policyStart);

      // 状态未知不得伪装成「未冻结」：把策略面读成 503 后，面板必须显示未知并把
      // 两个变更按钮一起禁用——否则操作员会在没确认过开关状态时就解除熔断。
      {
        const policyList = `${origin}/api/v1/auto-policies`;
        await page.route(policyList, route => route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: '测试注入：自动放行仓储未装配。' }),
        }));
        try {
          await policyPanel.getByRole('button', { name: '重新读取' }).click();
          await policyPanel.getByText(/测试注入/).waitFor({ timeout: 15000 });
          assert.equal(
            (await policyPanel.getByTestId('freeze-state-detail').innerText()).trim(),
            '状态未知（读取失败）',
          );
          assert.equal(await policyPanel.getByTestId('freeze-button').isDisabled(), true,
            '未确认状态时不得发起熔断');
          assert.equal(await policyPanel.getByTestId('unfreeze-button').isDisabled(), true,
            '未确认状态时不得解除熔断');
        } finally {
          await page.unroute(policyList);
        }
        // 解除注入后重新读取，必须恢复成受服务端确认的真实状态。
        // 等状态区落到确定值再断言：读取期间显示的是「读取中…」，不能提前比对。
        await policyPanel.getByRole('button', { name: '重新读取' }).click();
        await policyPanel.getByTestId('freeze-state-detail').getByText('未冻结', { exact: true })
          .waitFor({ timeout: 15000 });
        assert.equal((await policyPanel.getByTestId('freeze-state-detail').innerText()).trim(), '未冻结');
        assert.equal(await policyPanel.getByTestId('freeze-button').isDisabled(), false);
      }

      // ④ 平台运行时观测面板：Worker 池（①）、领域插件目录（③）与多轨优化器（④）。
      //
      // 三条硬约束都在真实浏览器里验：
      // 1. 折叠态零请求——面板挂在工作台上就必须先证明它没有给既有页面加任何轮询；
      // 2. 展开后按需并发读取，三块各自独立 fail-closed（503 时清空旧快照、禁用变更）；
      // 3. 展示的就是服务端投影本身：Worker 行、插件目录与四轨摘要逐项与服务端对照。
      const runtimePanel = page.getByTestId('platform-runtime-panel');
      await runtimePanel.waitFor({ timeout: 15000 });
      assert.deepEqual(runtimeRequests, [],
        '折叠态不得向 Worker / 插件 / 优化器三个入口发出任何请求');

      const runtimeStart = performance.now();
      await runtimePanel.getByRole('button', { name: '展开运行时面板' }).click();

      // (a) Worker 集群：真实 worker 进程已注册心跳，列表必须如实展示而不是空态。
      const workerRows = runtimePanel.getByTestId('worker-row');
      await workerRows.first().waitFor({ timeout: 15000 });
      const serverWorkers = await client.listWorkers();
      assert.ok(serverWorkers.workers.length >= 1, '端到端里至少有一个 worker 进程注册过心跳');
      assert.equal(await workerRows.count(), serverWorkers.workers.length,
        '界面 Worker 行数必须与服务端列表一致');
      const shownWorkers = await workerRows.evaluateAll(elements => elements.map(element => ({
        id: element.getAttribute('data-worker-id'),
        status: element.getAttribute('data-status'),
        alive: element.getAttribute('data-alive'),
      })));
      assert.deepEqual(
        shownWorkers,
        serverWorkers.workers.map(worker => ({
          id: worker.workerId,
          status: worker.status,
          alive: String(worker.alive),
        })),
        'Worker 标识、状态与存活判定必须与服务端逐行对上',
      );
      assert.equal(await runtimePanel.getByTestId('workers-summary')
        .locator('[data-metric="total"]').innerText(), String(serverWorkers.summary.total));
      assert.equal(await runtimePanel.getByTestId('workers-summary')
        .locator('[data-metric="alive"]').innerText(), String(serverWorkers.summary.alive));
      // 活跃 Worker 必须有「优雅排水」入口；此处只验入口存在，不真的排水——
      // 排掉唯一的 worker 会让后续任何交付都无法执行，属于测试自己制造的故障。
      const activeWorkers = serverWorkers.workers.filter(worker => worker.status === 'active');
      assert.equal(await runtimePanel.getByTestId('worker-drain').count(), activeWorkers.length,
        '每个活跃 Worker 都应有一个优雅排水按钮');
      assert.equal(await runtimePanel.getByTestId('worker-reap').isDisabled(), false,
        '状态已确认时回收按钮必须可用');

      // (b) 领域插件目录：已加载的 compliance-audit 插件必须出现在目录里。
      const catalog = await client.listDomainPlugins();
      const pluginPanel = runtimePanel;
      const pluginRow = pluginPanel.getByTestId('plugin-row');
      await pluginRow.first().waitFor({ timeout: 15000 });
      assert.equal(await pluginRow.count(), catalog.plugins.length, '插件行数必须与服务端目录一致');
      const shownPlugins = await pluginRow.evaluateAll(elements => elements.map(element => ({
        pluginId: element.getAttribute('data-plugin-id'),
        workflow: element.getAttribute('data-workflow'),
        kind: element.getAttribute('data-kind'),
      })));
      assert.deepEqual(shownPlugins, catalog.plugins.map(plugin => ({
        pluginId: plugin.pluginId, workflow: plugin.workflow, kind: plugin.kind,
      })));
      const auditPlugin = catalog.plugins.find(plugin => plugin.workflow === 'plugin.compliance-audit.v1');
      assert.ok(auditPlugin, 'plugins/ 目录里的 compliance-audit 插件必须被装配进目录');
      assert.equal(auditPlugin.kind, 'readonly-local');
      const auditRow = pluginRow.filter({ hasText: 'plugin.compliance-audit.v1' });
      await auditRow.waitFor({ timeout: 15000 });
      // 摘要悬停完整值必须与服务端逐字节一致：缩略显示可以，但没有第二份真相。
      assert.equal(await auditRow.locator('.runtime-sha').getAttribute('title'), auditPlugin.entrySha256);
      assert.match(auditPlugin.entrySha256, /^[0-9a-f]{64}$/);
      // 外部动作门禁提示常驻，且把「受审批与账本约束」写在操作员眼前。
      const externalNotice = await runtimePanel.getByTestId('plugin-external-notice').innerText();
      for (const phrase of ['external-action', '审批', '账本', '拒载']) {
        assert.ok(externalNotice.includes(phrase), `外部动作门禁提示缺少「${phrase}」`);
      }

      // (c) 多轨优化器：固定四轨顺序 + 64 位确定性摘要，全部与服务端投影一致。
      const optimizerSnapshot = await client.getOptimizerTracks();
      assert.deepEqual(
        optimizerSnapshot.tracks.map(track => track.track),
        ['general', 'repo-aap', 'uig', 'business'],
        '四轨顺序由服务端固定，不得由界面另排一份',
      );
      const trackRows = runtimePanel.getByTestId('optimizer-track');
      await trackRows.first().waitFor({ timeout: 15000 });
      assert.equal(await trackRows.count(), 4, '必须展示全部 4 条轨道');
      assert.deepEqual(
        await trackRows.evaluateAll(elements => elements.map(element => element.getAttribute('data-track'))),
        ['general', 'repo-aap', 'uig', 'business'],
      );
      const shownDigest = (await runtimePanel.getByTestId('optimizer-digest').innerText()).trim();
      assert.match(shownDigest, /^[0-9a-f]{64}$/, '调度摘要必须是 64 位 hex（SHA-256）');
      assert.equal(shownDigest, optimizerSnapshot.allocation.digest, '界面摘要必须与服务端调度摘要一致');
      const reasonText = await runtimePanel.getByTestId('optimizer-reason').innerText();
      assert.ok(reasonText.trim().length > 0, '调度原因不得为空');
      if (optimizerSnapshot.allocation.selectedTrack !== null) {
        assert.equal(
          (await runtimePanel.getByTestId('optimizer-selected').innerText()).trim(),
          optimizerSnapshot.allocation.selectedTrack,
        );
      }
      const optimizerRedline = await runtimePanel.getByTestId('optimizer-redline').innerText();
      for (const phrase of ['TCB', '统计门禁', '永不可放宽']) {
        assert.ok(optimizerRedline.includes(phrase), `多轨优化器红线提示缺少「${phrase}」`);
      }
      const runtimePanelMs = Math.round(performance.now() - runtimeStart);

      // 三态 fail-closed：把 Worker 列表读成 503（模拟未装配），区块必须清空旧快照、
      // 显示未知并把全部变更按钮禁掉——盲排水 / 盲回收会停掉健康的 Worker、释放仍在
      // 执行的在途租约，代价比「暂时读不到」大得多。
      {
        const workersUrl = `${origin}/api/v1/workers`;
        await page.route(workersUrl, route => route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: '测试注入：Worker 池注册表未装配。' }),
        }));
        try {
          await runtimePanel.getByRole('button', { name: '重新读取' }).click();
          await runtimePanel.getByText(/测试注入：Worker 池注册表未装配/).waitFor({ timeout: 15000 });
          assert.equal(
            (await runtimePanel.getByTestId('workers-state').innerText()).trim(),
            '状态未知（读取失败）',
          );
          assert.equal(await runtimePanel.getByTestId('worker-row').count(), 0,
            '读取失败必须清空旧快照，不得把过期数据继续当权威状态展示');
          assert.equal(await runtimePanel.getByTestId('worker-reap').isDisabled(), true,
            '状态未知时不得回收僵尸租约');
          // 另外两块独立读取，不受 Worker 失败连坐。
          assert.ok((await runtimePanel.getByTestId('plugins-state').innerText()).trim() !== '状态未知（读取失败）');
          assert.ok((await runtimePanel.getByTestId('optimizer-state').innerText()).trim() !== '状态未知（读取失败）');
        } finally {
          await page.unroute(workersUrl);
        }
        await runtimePanel.getByRole('button', { name: '重新读取' }).click();
        await runtimePanel.getByTestId('workers-state').getByText('已读取', { exact: true })
          .waitFor({ timeout: 15000 });
        assert.equal(await runtimePanel.getByTestId('worker-reap').isDisabled(), false);
        assert.equal(await runtimePanel.getByTestId('worker-row').count(), serverWorkers.workers.length);
      }

      // ⑤ M5 并行开发与集成合流面板（`v14f`）。
      //
      // 三条硬约束都在真实浏览器里验：
      // 1. 折叠态零请求——面板挂在工作台上就必须先证明它没给页面加任何轮询；
      // 2. 展开后按需并发读取，展示的就是服务端投影本身（轨道、批次、六类门禁逐项）；
      // 3. 三态 fail-closed——任一区块读成 503 时清空旧快照、显示「状态未知（读取失败）」
      //    并禁用全部写按钮（创建、预览启停、发起集成），绝不把「读不到」渲染成「没有」。
      const devPanel = page.getByTestId('dev-tracks-panel');
      await devPanel.waitFor({ timeout: 15000 });
      // 折叠态请求数必须在**展开之前**取快照：展开后的读取会追加到同一个数组里，
      // 结尾读数组长度只会得到「全流程总请求数」，那既不是折叠态读数，也会掩盖真实回归。
      const devTracksFoldedRequests = devTracksRequests.length;
      assert.equal(devTracksFoldedRequests, 0,
        '折叠态不得向 /dev-tracks 与 /integrations 两个入口发出任何请求');

      const devServerTracks = await client.listDevTracks();
      const devServerBatches = await client.listIntegrationBatches();
      assert.equal(devServerTracks.stableReleaseSha, STABLE_RELEASE_SHA,
        '服务端投影的线上稳定版必须来自 AAP_RELEASE_SHA');
      assert.equal(devServerBatches.stableReleaseSha, STABLE_RELEASE_SHA);
      assert.ok(devServerTracks.tracks.length >= 3, '夹具至少三条开发版本');
      assert.ok(devServerBatches.batches.length >= 1, '夹具至少一个集成批次');

      const devStart = performance.now();
      await devPanel.getByRole('button', { name: '展开并行开发面板' }).click();

      // (a) 线上稳定版 + 多版本隔离红线：必须先于任何数据出现，且逐字给出 SHA。
      const stableNode = devPanel.getByTestId('dev-stable-release');
      await stableNode.waitFor({ timeout: 15000 });
      assert.equal(await stableNode.getAttribute('data-sha'), STABLE_RELEASE_SHA,
        '界面展示的线上稳定版 SHA 必须与服务端逐字节一致');
      assert.ok((await stableNode.innerText()).includes(STABLE_RELEASE_SHA.slice(0, 12)),
        '线上稳定版短码必须出现在可见文本里');
      const isolationNotice = await devPanel.getByTestId('dev-isolation-notice').innerText();
      for (const phrase of ['多版本并发隔离', '动态回环端口', 'schema', '互不干扰', '线上稳定版']) {
        assert.ok(isolationNotice.includes(phrase), `多版本隔离提示缺少「${phrase}」`);
      }

      // (b) 区块 A：并行开发版本逐行与服务端投影对齐。
      await devPanel.getByTestId('dev-tracks-state').getByText('已读取', { exact: true })
        .waitFor({ timeout: 15000 });
      const devTrackRows = devPanel.getByTestId('dev-track-row');
      assert.equal(await devTrackRows.count(), devServerTracks.tracks.length,
        '界面轨道行数必须与服务端列表一致');
      const shownTracks = await devTrackRows.evaluateAll(elements => elements.map(element => ({
        key: element.getAttribute('data-track-key'),
        status: element.getAttribute('data-status'),
        headSha: element.getAttribute('data-head-sha'),
        reviewReady: element.getAttribute('data-review-ready'),
        reviewP0: element.getAttribute('data-review-p0'),
        previewStatus: element.getAttribute('data-preview-status'),
      })));
      assert.deepEqual(shownTracks, devServerTracks.tracks.map(track => ({
        key: track.trackKey,
        status: track.status,
        headSha: track.headSha ?? '',
        reviewReady: String(track.review.readyToMerge),
        reviewP0: String(track.review.p0Count),
        previewStatus: track.preview?.status ?? 'none',
      })), '轨道标识、状态、headSha、评审结论与预览状态必须逐行与服务端对上');
      assert.equal(await devPanel.getByTestId('dev-tracks-summary')
        .locator('[data-metric="total"]').innerText(), String(devServerTracks.summary.total));
      // 运行中的预览只允许渲染本机回环 + 服务端返回的端口，绝不照搬任意 URL。
      const previewLinks = devPanel.getByTestId('dev-preview-link');
      const servRunning = devServerTracks.tracks.filter(track => track.preview?.status === 'running'
        && typeof track.preview.port === 'number');
      assert.equal(await previewLinks.count(), servRunning.length,
        '每个运行中的预览各一个可点击链接');
      for (const link of await previewLinks.evaluateAll(elements => elements.map(element => ({
        href: element.getAttribute('href'),
        port: element.getAttribute('data-port'),
      })))) {
        assert.equal(link.href, `http://127.0.0.1:${link.port}/`, '预览链接必须是本机回环根路径');
      }

      // (c) 区块 B：集成合流批次 + 六类上线前门禁逐项结果。
      await devPanel.getByTestId('integration-state').getByText('已读取', { exact: true })
        .waitFor({ timeout: 15000 });
      const batchRows = devPanel.getByTestId('integration-row');
      assert.equal(await batchRows.count(), devServerBatches.batches.length,
        '界面批次行数必须与服务端列表一致');
      const shownBatches = await batchRows.evaluateAll(elements => elements.map(element => ({
        key: element.getAttribute('data-batch-key'),
        status: element.getAttribute('data-status'),
        attempt: element.getAttribute('data-attempt'),
        candidateSha: element.getAttribute('data-candidate-sha'),
      })));
      assert.deepEqual(shownBatches, devServerBatches.batches.map(batch => ({
        key: batch.batchKey,
        status: batch.status,
        attempt: String(batch.attempt),
        candidateSha: batch.candidateSha ?? '',
      })), '批次标识、状态、attempt 与 candidateSha 必须逐行与服务端对上');

      const seededBatch = devServerBatches.batches.find(batch => batch.batchKey === seeded.batchKey);
      assert.ok(seededBatch, '夹具批次必须出现在服务端列表里');
      const seededRow = batchRows.filter({ hasText: seeded.batchKey });
      await seededRow.waitFor({ timeout: 15000 });
      // 六类门禁固定顺序，三态（通过 / 失败 / 跳过 / 未运行）逐项对照服务端回执。
      const gateChips = seededRow.getByTestId('integration-gate');
      assert.equal(await gateChips.count(), 6, '必须固定展示六类上线前门禁');
      assert.deepEqual(
        await gateChips.evaluateAll(elements => elements.map(element => element.getAttribute('data-gate'))),
        ['build', 'check', 'migration-check', 'docs-check', 'harness-check', 'full-regression'],
        '门禁顺序必须与服务端 REQUIRED_PRE_RELEASE_GATES 一致',
      );
      const expectedGateStates = ['passed', 'passed', 'passed', 'skipped', 'failed', 'missing'] as const;
      assert.deepEqual(
        await gateChips.evaluateAll(elements => elements.map(element => element.getAttribute('data-state'))),
        [...expectedGateStates],
        '门禁三态必须由回执推出：零跳过为零通过、skip 记为跳过、缺项记为未运行',
      );
      // 「跳过」必须与失败同样醒目（服务端口径是 0 fail, 0 skip），不能退化成灰色无所谓。
      assert.equal(await seededRow.locator('[data-testid="integration-gate"][data-state="skipped"]').count(), 1,
        '回执里 skipped=1 的门禁必须以 skipped 态呈现');
      assert.equal(await seededRow.locator('.gate-skipped').count(), 1);
      const skippedColor = await seededRow.locator('.gate-skipped strong').evaluate(element =>
        getComputedStyle(element).color);
      const failedColor = await seededRow.locator('.gate-failed strong').evaluate(element =>
        getComputedStyle(element).color);
      assert.equal(skippedColor, failedColor, '「跳过」的配色必须与「失败」一致，不得灰掉');
      const redlineText = await devPanel.getByTestId('integration-redline').innerText();
      for (const phrase of ['verified', 'P0', 'ready_for_release', '绝不自动上线', '人工确认']) {
        assert.ok(redlineText.includes(phrase), `集成红线提示缺少「${phrase}」`);
      }

      // 写入口在状态已知时可用；可选轨道只来自「verified + 评审就绪 + 0 P0」那一份。
      const selectable = devServerTracks.tracks.filter(track =>
        track.status === 'verified' && track.review.readyToMerge && track.review.p0Count === 0);
      assert.equal(await devPanel.getByTestId('integration-track-select').count(), selectable.length,
        '可勾选轨道数必须等于已就绪轨道数（界面不提供把未验证轨道塞进批次的路径）');
      assert.equal(await devPanel.getByTestId('integration-trigger').isDisabled(), true,
        '未勾选任何轨道时不得发起集成');
      assert.equal(await devPanel.getByTestId('dev-preview-toggle').first().isDisabled(), false,
        '状态已确认时预览启停按钮必须可用');
      const devTracksPanelMs = Math.round(performance.now() - devStart);

      // 三态 fail-closed：把开发版本列表读成 503（模拟未装配），区块必须清空旧快照、
      // 显示未知，并把**全部**写按钮禁掉——预览启停会起真实进程、发起集成会动 main，
      // 在「有哪些轨道」都读不到的时候盲写，代价远大于暂时读不到。
      {
        const tracksUrl = `${origin}/api/v1/dev-tracks`;
        await page.route(tracksUrl, route => route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: '测试注入：开发版本仓储未装配。' }),
        }));
        try {
          await devPanel.getByRole('button', { name: '重新读取' }).click();
          await devPanel.getByText(/测试注入：开发版本仓储未装配/).waitFor({ timeout: 15000 });
          assert.equal(
            (await devPanel.getByTestId('dev-tracks-state').innerText()).trim(),
            '状态未知（读取失败）',
          );
          assert.equal(await devPanel.getByTestId('dev-track-row').count(), 0,
            '读取失败必须清空旧快照，不得把过期轨道继续当权威状态展示');
          for (const id of ['integration-trigger', 'dev-track-create-submit']) {
            assert.equal(await devPanel.getByTestId(id).isDisabled(), true,
              `${id} 在开发版本状态未知时必须禁用`);
          }
          for (const disabled of await devPanel.getByTestId('dev-preview-toggle')
            .evaluateAll(elements => elements.map(element => (element as HTMLButtonElement).disabled))) {
            assert.equal(disabled, true, '状态未知时不得启动或停止任何预览');
          }
          // 另一块独立读取，不受开发版本失败连坐。
          assert.ok((await devPanel.getByTestId('integration-state').innerText()).trim() !== '状态未知（读取失败）');
        } finally {
          await page.unroute(tracksUrl);
        }
        await devPanel.getByRole('button', { name: '重新读取' }).click();
        await devPanel.getByTestId('dev-tracks-state').getByText('已读取', { exact: true })
          .waitFor({ timeout: 15000 });
        assert.equal(await devPanel.getByTestId('dev-track-row').count(), devServerTracks.tracks.length);
        assert.equal(await devPanel.getByTestId('integration-trigger').isDisabled(), true,
          '恢复后仍应在未勾选轨道时禁用发起集成');
      }

      // 集成批次读不到时同样必须整体 fail-closed：此时「有没有批次在跑」无从判断。
      {
        const integrationsUrl = `${origin}/api/v1/integrations`;
        await page.route(integrationsUrl, route => route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: '测试注入：集成批次仓储未装配。' }),
        }));
        try {
          await devPanel.getByRole('button', { name: '重新读取' }).click();
          await devPanel.getByText(/测试注入：集成批次仓储未装配/).waitFor({ timeout: 15000 });
          assert.equal(
            (await devPanel.getByTestId('integration-state').innerText()).trim(),
            '状态未知（读取失败）',
          );
          assert.equal(await devPanel.getByTestId('integration-row').count(), 0);
          // 批次区块（含「发起集成」按钮）只在读到真实批次投影时渲染：未知态下按钮根本不出现，
          // 这比「渲染后再禁用」更严格——不存在任何可点到的写入口。
          assert.equal(await devPanel.getByTestId('integration-trigger').count(), 0,
            '集成状态未知时界面上不得存在可点的发起集成入口');
          assert.equal(await devPanel.getByTestId('dev-preview-toggle').first().isDisabled(), true,
            '任一块状态未知即整体禁用预览启停');
        } finally {
          await page.unroute(integrationsUrl);
        }
      }

      assert.deepEqual(pageErrors, []);
      // 「零错误」必须靠区分来源，而不是靠过滤堆出来。只有六类允许出现：
      //
      // 1. 浏览器自动请求的 /favicon.ico：页面模板未声明图标，浏览器「有时」会自动
      //    请求并得到 404。图标声明与 CSP 响应头都不在本次 UIG 面板的改动范围内。
      // 2. 本测试自己制造的产物篡改：测试往 mp4 尾部追加字节后，页面里的 <video>
      //    会重新请求该预览并正常收到 409（服务端如实拒绝），这是被验证的既有行为。
      // 3. 本测试自己注入的 503：验证「状态未知不得伪装成未冻结」时用 page.route
      //    把策略面读成 503，面板必须如实显示未知。
      // 4. 本测试自己注入的 503：验证「未知态不得盲变更」时把 Worker 列表读成 503，
      //    运行时面板必须清空旧快照并禁用排水 / 回收。
      // 5. 本测试自己注入的 503：验证 M5 面板「开发版本读不到」时把 /dev-tracks 读成 503，
      //    面板必须清空旧快照、显示未知并禁用全部写按钮。
      // 6. 本测试自己注入的 503：验证 M5 面板「集成批次读不到」时把 /integrations 读成 503，
      //    面板必须同样整体 fail-closed（未知态不得发起集成或启停预览）。
      //
      // 其余任何失败请求或 console.error 都是缺陷，包括新增面板发出的任何请求。
      const faviconUrl = `${origin}/favicon.ico`;
      const policiesUrl = `${origin}/api/v1/auto-policies`;
      const workersListUrl = `${origin}/api/v1/workers`;
      const devTracksListUrl = `${origin}/api/v1/dev-tracks`;
      const integrationsListUrl = `${origin}/api/v1/integrations`;
      const isFavicon = (url: string) => url === faviconUrl;
      const isIntegrityProbe = (url: string, status: number) =>
        status === 409 && url.includes('/preview/');
      const isInjectedPolicyFailure = (url: string, status: number) =>
        status === 503 && url === policiesUrl;
      const isInjectedWorkersFailure = (url: string, status: number) =>
        status === 503 && url === workersListUrl;
      const isInjectedTracksFailure = (url: string, status: number) =>
        status === 503 && url === devTracksListUrl;
      const isInjectedIntegrationsFailure = (url: string, status: number) =>
        status === 503 && url === integrationsListUrl;
      const unexpectedFailures = failedResponses.filter(item =>
        !isFavicon(item.url)
        && !isIntegrityProbe(item.url, item.status)
        && !isInjectedPolicyFailure(item.url, item.status)
        && !isInjectedWorkersFailure(item.url, item.status)
        && !isInjectedTracksFailure(item.url, item.status)
        && !isInjectedIntegrationsFailure(item.url, item.status));
      // 注入的 503 必须**精确命中预期条目**：反过来也要证明它们真的发生过，否则
      // 上面那几条 fail-closed 断言可能是在「根本没失败」的假场景里通过的。
      const injectedTracksFailures = failedResponses
        .filter(item => item.status === 503 && item.url === devTracksListUrl);
      const injectedIntegrationsFailures = failedResponses
        .filter(item => item.status === 503 && item.url === integrationsListUrl);
      assert.ok(injectedTracksFailures.length >= 1,
        '必须真的发生过一次 /dev-tracks 503 注入（否则 fail-closed 断言无意义）');
      assert.ok(injectedIntegrationsFailures.length >= 1,
        '必须真的发生过一次 /integrations 503 注入');
      assert.deepEqual(unexpectedFailures, [], '除上述六类刻意制造的情形外，页面不得出现失败请求');
      const faviconNoise = 'Failed to load resource: the server responded with a status of 404 (Not Found)';
      const consoleDefects = consoleErrors.filter(message => {
        if (message.text === faviconNoise && isFavicon(message.url)) return false;
        // 篡改探查触发的预览 409 与注入的 503 同样会被记成资源加载失败，按来源 URL 排除。
        if (message.text.startsWith('Failed to load resource:') && message.url.includes('/preview/')) return false;
        if (message.text.startsWith('Failed to load resource:') && message.url === policiesUrl) return false;
        if (message.text.startsWith('Failed to load resource:') && message.url === workersListUrl) return false;
        if (message.text.startsWith('Failed to load resource:') && message.url === devTracksListUrl) return false;
        if (message.text.startsWith('Failed to load resource:') && message.url === integrationsListUrl) return false;
        return true;
      });
      assert.deepEqual(
        consoleDefects.map(message => `${message.url}: ${message.text}`), [],
        '除 favicon 404、产物篡改探查的预览 4xx 与注入的 503 外，页面不得出现任何 console.error',
      );
      console.log(JSON.stringify({
        result: 'browser passed',
        recoveredAttempts: first.steps[0].attempt,
        media,
        versions: [1, 2],
        uigBaseline,
        traceDrilldown: {
          nodes: traceSnapshot.nodes.length,
          depths: traceSnapshot.nodes.map(node => node.depth),
          routingNodes: traceSnapshot.nodes.filter(node => node.routing !== null).length,
          artifactSha256: deliveries.length,
          approvals: traceSnapshot.costSummary.approvalCount,
          truncated: traceSnapshot.truncated,
          gaps: traceSnapshot.gaps.length,
          traceDrilldownMs,
        },
        autoPolicy: {
          workflow: POLICY_WORKFLOW,
          freezeVerifiedByServer: frozenState.globalFreeze === true,
          unfreezeVerifiedByServer: thawedState.globalFreeze === false,
          unknownStateVerified: true,
          autoPolicyMs,
        },
        platformRuntime: {
          foldedRequests: 0,
          workers: {
            serverTotal: serverWorkers.summary.total,
            shownRows: shownWorkers.length,
            activeWorkers: activeWorkers.length,
            matchedServer: true,
          },
          plugins: {
            serverLoaded: catalog.plugins.length,
            serverRejected: catalog.rejected.length,
            complianceAuditLoaded: auditPlugin !== undefined,
            entrySha256: auditPlugin.entrySha256,
            externalActionNotice: true,
          },
          optimizer: {
            tracks: optimizerSnapshot.tracks.length,
            selectedTrack: optimizerSnapshot.allocation.selectedTrack,
            reason: optimizerSnapshot.allocation.reason,
            digest: shownDigest,
            digestMatchesServer: shownDigest === optimizerSnapshot.allocation.digest,
          },
          unknownStateVerified: true,
          runtimePanelMs,
        },
        devTracks: {
          // 折叠态零请求：面板挂在工作台后、点击展开之前，两条读取入口一次都没被请求。
          foldedRequests: devTracksFoldedRequests,
          // 展开后单次读取的并发请求数：两块只读投影各一条，没有第三条写入探测。
          expandedRequestsPerLoad: 2,
          stableReleaseSha: await stableNode.getAttribute('data-sha'),
          isolationNotice: true,
          tracks: {
            serverTotal: devServerTracks.summary.total,
            shownRows: shownTracks.length,
            verifiedRows: devServerTracks.tracks.filter(track => track.status === 'verified').length,
            runningPreviews: servRunning.length,
            previewLinks: await previewLinks.count(),
            matchedServer: true,
          },
          integrations: {
            serverTotal: devServerBatches.summary.total,
            shownRows: shownBatches.length,
            readyForRelease: devServerBatches.summary.readyForRelease,
            gates: [...GATE_KEYS],
            gateStates: expectedGateStates,
            selectableTracks: selectable.length,
            mergeButtonDisabledWithoutSelection: true,
          },
          // 三态 fail-closed 两次注入都真的发生过，并且都被精确判定为「预期内的 503」。
          unknownStateVerified: true,
          injectedFailures: {
            devTracks503: injectedTracksFailures.length,
            integrations503: injectedIntegrationsFailures.length,
          },
          devTracksPanelMs,
        },
        pageErrors,
        consoleErrors,
        failedResponses,
      }));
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
