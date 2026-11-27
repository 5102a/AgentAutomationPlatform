#!/usr/bin/env node
/**
 * 控制变量 A/B 基准对比脚本：
 * 在同一真实桌面任务上对比 Baseline 与各优化组合（Grid+Batch / +OCR / Full），
 * 输出结构化指标对比表，验证共性正收益、排除反向优化。
 */
import { runDesktopAgentTask } from '../agent-loop.mjs';
import { HelperClient } from '../helper-client.mjs';
import { loadComputerConfig, resolveGatewayAuthToken, resolveHelperCommand } from '../platform.mjs';
import { createDesktopTrace } from '../trace.mjs';

const config = await loadComputerConfig(process.env);
const authToken = await resolveGatewayAuthToken(config, process.env);
const helper = new HelperClient(resolveHelperCommand(config, process.env));

const PROFILES = [
  { name: 'Baseline (raw vision)', ablation: { ocr: false, pruneOcrText: false, grid: false, batch: false } },
  { name: '+Grid +Batch', ablation: { ocr: false, pruneOcrText: false, grid: true, batch: true } },
  { name: '+OCR (unpruned)', ablation: { ocr: true, pruneOcrText: false, grid: true, batch: true } },
  { name: 'Full (OCR+Prune+Grid+Batch)', ablation: { ocr: true, pruneOcrText: true, grid: true, batch: true } },
];

try {
  let winSnap = await helper.call('list_windows');
  let cg = winSnap.windows.find(w => w.appName === 'ChatGPT');
  if (!cg) {
    await helper.call('perform_action', { action: 'open_app', appName: 'ChatGPT' });
    await new Promise(r => setTimeout(r, 800));
    winSnap = await helper.call('list_windows');
    cg = winSnap.windows.find(w => w.appName === 'ChatGPT');
  }
  if (!cg) {
    console.error('ChatGPT window not found among visible windows.');
    process.exit(1);
  }

  const results = [];
  for (const profile of PROFILES) {
    // Reset to known state: click "概览" if currently on "分析" so every run starts identically
    const cap = await helper.call('capture', {
      mode: 'window',
      windowId: cg.windowId,
      compositeWindow: true,
      maxDimension: 1280,
      format: 'jpeg',
      includeBase64: false,
      includeOcr: true,
    });
    const overviewBtn = (cap.ocrElements || []).find(e => e.text === '概览');
    if (overviewBtn) {
      await helper.call('perform_action', {
        action: 'click',
        x: overviewBtn.center.x,
        y: overviewBtn.center.y,
        button: 'left',
        restoreCursor: true,
      });
      await new Promise(r => setTimeout(r, 300));
    }

    const trace = await createDesktopTrace(config.traceRoot);
    await trace.record('task_started', { profile: profile.name, ablation: profile.ablation });

    const res = await runDesktopAgentTask({
      helper,
      config,
      authToken,
      trace,
      goal: '当前在 ChatGPT「使用情况」页。请进入「分析」标签页，确保时间范围为「30 天」且维度为「按模型」（如已是则直接核验），读取最近 30 天按模型使用量排名第 2 的模型名称及占比并调用 finish 返回。',
      targetApp: 'ChatGPT',
      targetWindowId: cg.windowId,
      background: false,
      fidelity: 'auto',
      maxSteps: 8,
      timeoutMs: 75_000,
      ablation: profile.ablation,
    });

    const row = {
      profile: profile.name,
      completed: Boolean(res.completed),
      correctRank2: /gpt-6\.2-sol/i.test(String(res.answer || '')) && /19\.7%/.test(String(res.answer || '')),
      totalMs: res.timings?.totalMs ?? 0,
      modelMs: res.timings?.modelMs ?? 0,
      observeMs: res.timings?.observeMs ?? 0,
      actionMs: res.timings?.actionMs ?? 0,
      modelRequests: res.modelRequests ?? 0,
      steps: res.steps ?? 0,
      inputTokens: res.usage?.inputTokens ?? 0,
      ocrIdHits: res.metrics?.counts?.targeting?.ocrId ?? 0,
      rawCoordHits: res.metrics?.counts?.targeting?.rawCoord ?? 0,
      errors: res.metrics?.counts?.errorCount ?? 0,
      traceId: res.traceId,
    };
    results.push(row);
    console.log('PROFILE_DONE:', JSON.stringify(row));
  }

  console.log('\n=== ABLATION SUMMARY ===');
  console.log(JSON.stringify(results, null, 2));
} finally {
  await helper.close();
}
