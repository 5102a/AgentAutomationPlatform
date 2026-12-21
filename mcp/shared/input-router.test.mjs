import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAapHub, HUB_TOOLS } from '../hub.mjs';
import { normalizeSpeedTier, resolveSharedGatewayConfig, resolveTaskModelProfile } from './gateway-auth.mjs';
import { classifyLiveControlIntent, classifyLiveUtterance, normalizeTaskCommandInput, resolveVoiceSttConfig, transcribeVoiceInput } from './input-router.mjs';
import { openStateKernel } from './state-kernel.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIVE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'aap-live.mjs');

test('resolveSharedGatewayConfig and resolveTaskModelProfile support fast/accurate tiers and arbitrary model IDs', () => {
  assert.equal(normalizeSpeedTier('FAST'), 'fast');
  assert.equal(normalizeSpeedTier('invalid', 'accurate'), 'accurate');

  const gw = resolveSharedGatewayConfig({
    config: {
      model: 'claude-sonnet-4-5',
      fastModel: 'Deepseek V4.1 Flash 1214',
      accurateModel: 'D1.3 Ultra',
      thinkingEffort: 'medium',
    },
    env: {},
  });
  assert.equal(gw.fastModel, 'Deepseek V4.1 Flash 1214');
  assert.equal(gw.accurateModel, 'D1.3 Ultra');
  assert.equal(gw.speedTier, 'auto');

  const autoSimple = resolveTaskModelProfile({ gatewayConfig: gw, complexity: 'standard', highVisualFidelity: false });
  assert.equal(autoSimple.effectiveTier, 'fast');
  assert.equal(autoSimple.model, 'Deepseek V4.1 Flash 1214');
  assert.equal(autoSimple.thinking, 'off');
  assert.equal(autoSimple.enableSnapshotDelta, true);
  assert.equal(autoSimple.recommendedDesktopFidelity, 'auto');

  const autoComplex = resolveTaskModelProfile({ gatewayConfig: gw, complexity: 'complex', highVisualFidelity: false });
  assert.equal(autoComplex.effectiveTier, 'accurate');
  assert.equal(autoComplex.model, 'D1.3 Ultra');
  assert.equal(autoComplex.thinking, 'medium');
  assert.equal(autoComplex.enableSnapshotDelta, false);

  const explicitFast = resolveTaskModelProfile({
    gatewayConfig: gw,
    speedTier: 'fast',
    explicitModel: 'Deepseek V4.1 Flash 1214',
  });
  assert.equal(explicitFast.requestedTier, 'fast');
  assert.equal(explicitFast.recommendedDesktopFidelity, 'fast');
  assert.equal(explicitFast.model, 'Deepseek V4.1 Flash 1214');

  const explicitAccurate = resolveTaskModelProfile({
    gatewayConfig: gw,
    speedTier: 'accurate',
    explicitModel: 'D1.3 Ultra',
    explicitThinking: 'high',
  });
  assert.equal(explicitAccurate.effectiveTier, 'accurate');
  assert.equal(explicitAccurate.model, 'D1.3 Ultra');
  assert.equal(explicitAccurate.thinking, 'high');
  assert.equal(explicitAccurate.recommendedDesktopFidelity, 'high');
});

test('classifyLiveUtterance classifies Chinese/English abort, slash controls, URLs, and domains', () => {
  assert.equal(classifyLiveUtterance('停止操作！').kind, 'abort');
  assert.equal(classifyLiveUtterance('stop').kind, 'abort');
  assert.equal(classifyLiveUtterance('取消').kind, 'abort');

  const ctrl = classifyLiveUtterance('/model D1.3 Ultra');
  assert.equal(ctrl.kind, 'control');
  assert.equal(ctrl.controlAction, 'model');
  assert.equal(ctrl.controlArg, 'D1.3 Ultra');

  const browserGoal = classifyLiveUtterance('打开 https://example.com/orders?a=1，查看状态。');
  assert.equal(browserGoal.kind, 'goal');
  assert.equal(browserGoal.routeDomain, 'browser');
  assert.equal(browserGoal.startUrl, 'https://example.com/orders?a=1');

  const desktopGoal = classifyLiveUtterance('在记事本窗口中输入 hello 并保存');
  assert.equal(desktopGoal.kind, 'goal');
  assert.equal(desktopGoal.routeDomain, 'desktop');
});

test('classifyLiveControlIntent distinguishes pause/resume/cancel/amend/clarify and falls back to goal routing', () => {
  assert.equal(classifyLiveControlIntent('暂停').kind, 'pause');
  assert.equal(classifyLiveControlIntent('暂停操作！').kind, 'pause');
  assert.equal(classifyLiveControlIntent('pause').kind, 'pause');
  assert.equal(classifyLiveControlIntent('继续').kind, 'resume');
  assert.equal(classifyLiveControlIntent('继续执行').kind, 'resume');
  assert.equal(classifyLiveControlIntent('resume').kind, 'resume');
  assert.equal(classifyLiveControlIntent('停止操作！').kind, 'cancel');
  assert.equal(classifyLiveControlIntent('取消').kind, 'cancel');
  assert.equal(classifyLiveControlIntent('stop').kind, 'cancel');
  assert.equal(classifyLiveControlIntent('/stop').kind, 'cancel');
  assert.equal(classifyLiveControlIntent('/pause').kind, 'pause');
  assert.equal(classifyLiveControlIntent('/resume').kind, 'resume');

  const viewport = classifyLiveControlIntent('把桌面视口改成移动视口');
  assert.equal(viewport.kind, 'amend');
  assert.equal(viewport.scope, 'viewport');
  assert.equal(viewport.value, 'mobile');
  const mobileToDesktop = classifyLiveControlIntent('把移动视口改成桌面视口');
  assert.equal(mobileToDesktop.kind, 'amend');
  assert.equal(mobileToDesktop.scope, 'viewport');
  assert.equal(mobileToDesktop.value, 'desktop');
  const desktopViewport = classifyLiveControlIntent('切换到桌面视口');
  assert.equal(desktopViewport.kind, 'amend');
  assert.equal(desktopViewport.scope, 'viewport');
  assert.equal(desktopViewport.value, 'desktop');
  const mobileViewport = classifyLiveControlIntent('改成手机视口');
  assert.equal(mobileViewport.kind, 'amend');
  assert.equal(mobileViewport.scope, 'viewport');
  assert.equal(mobileViewport.value, 'mobile');
  for (const ordinaryGoal of [
    '帮我检查移动视口下的页面布局',
    '打开移动视口文档',
    '修复 desktop viewport 回归问题',
  ]) {
    const classified = classifyLiveControlIntent(ordinaryGoal);
    assert.equal(classified.kind, 'goal', `ordinary goal misclassified: ${ordinaryGoal} -> ${classified.kind}`);
  }

  const lane = classifyLiveControlIntent('改到泳道 lane-b');
  assert.equal(lane.kind, 'amend');
  assert.equal(lane.scope, 'lane');
  assert.equal(lane.value, 'lane-b');
  const ambiguousLane = classifyLiveControlIntent('改到另一个泳道');
  assert.equal(ambiguousLane.kind, 'clarify');
  assert.equal(ambiguousLane.reason, 'ambiguous_lane');

  const clarify = classifyLiveControlIntent('不对，换成那个');
  assert.equal(clarify.kind, 'clarify');
  assert.equal(clarify.reason, 'ambiguous_target');
  const clarifyButton = classifyLiveControlIntent('改一下那个按钮');
  assert.equal(clarifyButton.kind, 'clarify');
  assert.equal(clarifyButton.reason, 'ambiguous_target');

  const amendGoal = classifyLiveControlIntent('不对，改到浏览器打开订单页');
  assert.equal(amendGoal.kind, 'amend');
  assert.equal(amendGoal.scope, 'goal');
  assert.equal(amendGoal.value, '浏览器打开订单页');

  const goal = classifyLiveControlIntent('打开 https://example.com 查看状态');
  assert.equal(goal.kind, 'goal');
  assert.equal(goal.routeDomain, 'browser');
  const desktopGoal = classifyLiveControlIntent('在记事本窗口输入 hello 并保存');
  assert.equal(desktopGoal.kind, 'goal');
  assert.equal(desktopGoal.routeDomain, 'desktop');
});

test('normalizeTaskCommandInput flags text abort/pause controls and dedupes repeated voice chunks', async () => {
  const textStop = await normalizeTaskCommandInput({ goal: '停止操作', env: {} });
  assert.equal(textStop.inputSource, 'text');
  assert.equal(textStop.aborted, true);
  assert.equal(textStop.abortSource, 'text');
  assert.equal(textStop.resolvedGoal, '');
  assert.equal(textStop.controlIntent.kind, 'cancel');

  const textPause = await normalizeTaskCommandInput({ goal: '暂停', env: {} });
  assert.equal(textPause.aborted, true);
  assert.equal(textPause.abortSource, 'text');
  assert.equal(textPause.controlIntent.kind, 'pause');

  const duplicated = await normalizeTaskCommandInput({
    goal: '__voice__',
    voice: {
      chunks: [
        '打开记事本',
        '打开记事本',
        { id: 'c1', text: '并保存' },
        { id: 'c1', text: '并保存' },
        { text: '并保存' },
      ],
    },
    env: {},
  });
  assert.equal(duplicated.inputSource, 'voice');
  assert.equal(duplicated.resolvedGoal, '打开记事本 并保存');
  assert.equal(duplicated.controlIntent.kind, 'goal');

  const nonAdjacent = await normalizeTaskCommandInput({
    goal: '__voice__',
    voice: { chunks: ['打开记事本', '保存', '打开记事本'] },
    env: {},
  });
  assert.equal(nonAdjacent.resolvedGoal, '打开记事本 保存');
});

test('normalizeTaskCommandInput defaults to text-first and converts voice transcript/chunks/HTTP/command STT back into text', async t => {
  // 1. Text-first passthrough (0ms)
  const textOnly = await normalizeTaskCommandInput({ goal: 'Read page title', env: {} });
  assert.equal(textOnly.inputSource, 'text');
  assert.equal(textOnly.aborted, false);
  assert.equal(textOnly.abortSource, null);
  assert.equal(textOnly.resolvedGoal, 'Read page title');
  assert.equal(textOnly.sttLatencyMs, 0);

  // 2. Voice transcript & chunks merge
  const fromChunks = await normalizeTaskCommandInput({
    goal: '__voice__',
    voice: { chunks: ['打开', { text: '记事本并输入' }, 'Hello World'] },
    env: {},
  });
  assert.equal(fromChunks.inputSource, 'voice');
  assert.equal(fromChunks.aborted, false);
  assert.equal(fromChunks.abortSource, null);
  assert.equal(fromChunks.resolvedGoal, '打开 记事本并输入 Hello World');

  // 3. Voice barge-in abort
  const voiceAbort = await normalizeTaskCommandInput({
    voice: { transcript: '停止操作' },
    env: {},
  });
  assert.equal(voiceAbort.inputSource, 'voice');
  assert.equal(voiceAbort.aborted, true);
  assert.equal(voiceAbort.abortSource, 'voice');

  // 4. Local HTTP mock Whisper STT server
  let seenAuth = '';
  let seenBodyText = '';
  const sttServer = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seenBodyText = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '打开 https://example.com 提取标题' }));
    });
  });
  await new Promise(resolve => sttServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => sttServer.close(() => resolve())));
  const port = sttServer.address().port;

  const audioBase64 = Buffer.from('RIFF_FAKE_WAV_DATA').toString('base64');
  const httpVoice = await normalizeTaskCommandInput({
    voice: {
      audioBase64,
      mimeType: 'audio/wav',
      sttUrl: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      sttApiKey: 'test-stt-token',
      language: 'zh',
    },
    env: {},
  });
  assert.equal(httpVoice.inputSource, 'voice');
  assert.equal(httpVoice.sttBackend, 'http');
  assert.equal(httpVoice.resolvedGoal, '打开 https://example.com 提取标题');
  assert.equal(seenAuth, 'Bearer test-stt-token');
  assert.match(seenBodyText, /name="file"; filename="speech\.wav"/);
  assert.match(seenBodyText, /RIFF_FAKE_WAV_DATA/);

  // 5. Local sttCommand execution with windowsHide: true
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-stt-cmd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audioFile = path.join(dir, 'sample.wav');
  const sttScript = path.join(dir, 'fake-stt.mjs');
  await writeFile(audioFile, 'fake-audio', 'utf8');
  await writeFile(sttScript, 'console.log("clicked save via local stt: " + process.argv[2]);', 'utf8');

  const cmdRes = await transcribeVoiceInput({
    audioPath: audioFile,
    sttCommand: process.execPath,
    sttArgs: [sttScript],
  }, { env: {} });
  assert.equal(cmdRes.sttBackend, 'command');
  assert.ok(cmdRes.transcript.includes('clicked save via local stt:'));

  // 6. Error checks
  await assert.rejects(() => normalizeTaskCommandInput({ env: {} }), { code: 'MISSING_TASK_GOAL' });
  await assert.rejects(
    () => transcribeVoiceInput({ audioBase64 }, { env: {} }),
    { code: 'VOICE_STT_NOT_CONFIGURED' },
  );
  await assert.rejects(
    () => normalizeTaskCommandInput({ voice: { transcript: '   ', chunks: [] }, env: {} }),
    { code: 'INVALID_VOICE_INPUT' },
  );
  assert.throws(
    () => resolveVoiceSttConfig({ sttUrl: 'file:///tmp/stt' }, {}),
    { code: 'INVALID_VOICE_STT_URL' },
  );
});

test('scripts/aap-live.mjs --dry-run-route supports text-first and voice-to-text routing with custom models', async () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.AAP_GATEWAY_AUTH_TOKEN;
  delete cleanEnv.ANTHROPIC_API_KEY;

  const { stdout: textOut } = await execFileAsync(process.execPath, [
    LIVE_SCRIPT,
    '--goal', '打开 https://example.com 查看页面标题',
    '--speed', 'fast',
    '--model', 'Deepseek V4.1 Flash 1214',
    '--dry-run-route',
  ], { env: cleanEnv, windowsHide: true });
  const textPlan = JSON.parse(textOut);
  assert.equal(textPlan.inputSource, 'text');
  assert.equal(textPlan.domain, 'browser');
  assert.equal(textPlan.tool, 'browser_task');
  assert.equal(textPlan.args.startUrl, 'https://example.com');
  assert.equal(textPlan.args.advanced.speedTier, 'fast');
  assert.equal(textPlan.args.advanced.model, 'Deepseek V4.1 Flash 1214');

  const { stdout: voiceOut } = await execFileAsync(process.execPath, [
    LIVE_SCRIPT,
    '--voice-transcript', '点击记事本保存按钮',
    '--domain', 'desktop',
    '--app', 'Notepad',
    '--speed', 'accurate',
    '--model', 'D1.3 Ultra',
    '--thinking', 'medium',
    '--dry-run-route',
  ], { env: cleanEnv, windowsHide: true });
  const voicePlan = JSON.parse(voiceOut);
  assert.equal(voicePlan.inputSource, 'voice');
  assert.equal(voicePlan.domain, 'desktop');
  assert.equal(voicePlan.tool, 'desktop_task');
  assert.equal(voicePlan.args.targetApp, 'Notepad');
  assert.equal(voicePlan.args.goal, '点击记事本保存按钮');
  assert.equal(voicePlan.args.advanced.speedTier, 'accurate');
  assert.equal(voicePlan.args.advanced.model, 'D1.3 Ultra');
  assert.equal(voicePlan.args.advanced.thinking, 'medium');

  const { stdout: textAbortOut } = await execFileAsync(process.execPath, [
    LIVE_SCRIPT,
    '--goal', '停止操作',
    '--dry-run-route',
  ], { env: cleanEnv, windowsHide: true });
  const textAbortPlan = JSON.parse(textAbortOut);
  assert.equal(textAbortPlan.inputSource, 'text');
  assert.equal(textAbortPlan.aborted, true);
  assert.equal(textAbortPlan.abortSource, 'text');
  assert.equal(textAbortPlan.resolvedGoal, '');
  assert.equal(textAbortPlan.controlIntent.kind, 'cancel');

  const { stdout: voiceAbortOut } = await execFileAsync(process.execPath, [
    LIVE_SCRIPT,
    '--voice-transcript', '停止操作',
    '--dry-run-route',
  ], { env: cleanEnv, windowsHide: true });
  const voiceAbortPlan = JSON.parse(voiceAbortOut);
  assert.equal(voiceAbortPlan.inputSource, 'voice');
  assert.equal(voiceAbortPlan.aborted, true);
  assert.equal(voiceAbortPlan.abortSource, 'voice');
  assert.equal(voiceAbortPlan.controlIntent.kind, 'cancel');
});

test('HUB_TOOLS stays under 5000B and hub forwards speedTier/model/voice options cleanly', async t => {
  assert.ok(Buffer.byteLength(JSON.stringify(HUB_TOOLS), 'utf8') < 5_000);
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-voice-'));
  const kernel = openStateKernel({ dbPath: path.join(dir, 'aap.db') });
  const calls = [];
  const hub = createAapHub({
    kernel,
    env: { AAP_DATA_DIR: dir },
    probeGateway: async ({ gatewayUrl }) => ({ available: false, gatewayUrl }),
    callDownstream: async (kind, toolName, args) => {
      calls.push({ kind, toolName, args });
      const sc = { ok: true, toolName, args };
      return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
    },
  });
  t.after(async () => {
    await hub.close();
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  });

  const speedTopic = await hub.callTool('aap_discover', { topic: 'pulse.speed' });
  assert.equal(speedTopic.structuredContent.topic, 'pulse.speed');
  const voiceTopic = await hub.callTool('aap_discover', { topic: 'input.voice' });
  assert.equal(voiceTopic.structuredContent.topic, 'input.voice');

  await hub.callTool('browser_task', {
    goal: '__voice__',
    startUrl: 'https://example.com',
    advanced: {
      speedTier: 'fast',
      model: 'Deepseek V4.1 Flash 1214',
      voice: { transcript: '读取当前页标题' },
    },
  });
  assert.equal(calls.at(-1).toolName, 'browser_task');
  assert.equal(calls.at(-1).args.speedTier, 'fast');
  assert.equal(calls.at(-1).args.model, 'Deepseek V4.1 Flash 1214');
  assert.equal(calls.at(-1).args.voice.transcript, '读取当前页标题');
});
