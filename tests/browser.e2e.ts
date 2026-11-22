import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

      assert.deepEqual(pageErrors, []);
      // 「零错误」必须靠区分来源，而不是靠过滤堆出来。只有三类允许出现：
      //
      // 1. 浏览器自动请求的 /favicon.ico：页面模板未声明图标，浏览器「有时」会自动
      //    请求并得到 404。图标声明与 CSP 响应头都不在本次 UIG 面板的改动范围内。
      // 2. 本测试自己制造的产物篡改：测试往 mp4 尾部追加字节后，页面里的 <video>
      //    会重新请求该预览并正常收到 409（服务端如实拒绝），这是被验证的既有行为。
      // 3. 本测试自己注入的 503：验证「状态未知不得伪装成未冻结」时用 page.route
      //    把策略面读成 503，面板必须如实显示未知。
      //
      // 其余任何失败请求或 console.error 都是缺陷，包括新增面板发出的任何请求。
      const faviconUrl = `${origin}/favicon.ico`;
      const policiesUrl = `${origin}/api/v1/auto-policies`;
      const isFavicon = (url: string) => url === faviconUrl;
      const isIntegrityProbe = (url: string, status: number) =>
        status === 409 && url.includes('/preview/');
      const isInjectedPolicyFailure = (url: string, status: number) =>
        status === 503 && url === policiesUrl;
      const unexpectedFailures = failedResponses.filter(item =>
        !isFavicon(item.url)
        && !isIntegrityProbe(item.url, item.status)
        && !isInjectedPolicyFailure(item.url, item.status));
      assert.deepEqual(unexpectedFailures, [], '除上述三类刻意制造的情形外，页面不得出现失败请求');
      const faviconNoise = 'Failed to load resource: the server responded with a status of 404 (Not Found)';
      const consoleDefects = consoleErrors.filter(message => {
        if (message.text === faviconNoise && isFavicon(message.url)) return false;
        // 篡改探查触发的预览 409 与注入的 503 同样会被记成资源加载失败，按来源 URL 排除。
        if (message.text.startsWith('Failed to load resource:') && message.url.includes('/preview/')) return false;
        if (message.text.startsWith('Failed to load resource:') && message.url === policiesUrl) return false;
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
