import { mkdir, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { maskReviewPng } from './review-png.mjs';

// Check on both sides of capture. Never transmit a cross-origin frame bitmap
// to the page to implement freeze. Mask opaque frames in exported evidence.
export function reviewPrivacy(mobile = false) {
  const masks = [];
  let hasFrame = false;
  const inspect = root => {
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) inspect(node.shadowRoot);
      const frame = node.matches('iframe,frame,object,embed');
      if (!frame && !node.matches('input[type=password],input[autocomplete=one-time-code],input[autocomplete^=cc-],[data-aap-private]')) continue;
      hasFrame ||= frame;
      const { x, y, width, height } = node.getBoundingClientRect();
      if (width && height) masks.push({ x, y, width, height });
    }
  };
  inspect(document);
  const visual = mobile && globalThis.visualViewport;
  return { width: visual?.width || innerWidth, height: visual?.height || innerHeight, masks, hasFrame,
    offsetX: visual?.offsetLeft || 0, offsetY: visual?.offsetTop || 0,
    editor: !!document.getElementById('aap-review-ink'), zoom: visualViewport?.scale || 1 };
}

export async function privateCapture(evaluate, capture, userMasks = [], freeze = false, mobile = false) {
  const before = await evaluate(reviewPrivacy, mobile);
  if (freeze && (before.masks.length || before.hasFrame || before.editor)) {
    throw Error('Freeze requires a clean viewport without private fields, frames or another editor');
  }
  const original = await capture();
  const after = await evaluate(reviewPrivacy, mobile);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw Error('Viewport or private fields moved during capture');
  const masks = [...before.masks, ...userMasks];
  if (masks.length && (before.zoom !== 1 || before.offsetX || before.offsetY)) throw Error('Reset pinch zoom to capture private fields safely');
  const bytes = masks.length ? maskReviewPng(original, { ...before, masks }) : original;
  return { bytes, size: { width: before.width, height: before.height }, masked: masks.length };
}

const statuses = { open: '待修复', reopened: '重新打开', resolved: '已解决', needs_review: '待确认' };
const cell = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[|<>\\`*_\[\]]/g, c => '&#' + c.charCodeAt(0) + ';');
function markdown(report) {
  const { issues, history, screenshots, context } = report;
  const lines = ['# Web 走查报告', '', cell(report.url) + ' · ' + context.width + ' × ' + context.height +
    ' · ' + report.at, '', '报告编号 `' + report.id + '`', ''];
  if (context.mobileVerified) {
    const { screen, visualViewport, metaViewport } = context;
    lines.push('移动模拟 · ' + cell(context.mobilePlatform) + ' · 屏幕 ' + screen.width + ' × ' + screen.height
      + ' · DPR ' + context.dpr + ' · ' + cell(context.orientation),
      '手机 UA · 触点 ' + context.maxTouchPoints + ' · 粗指针 · 无悬停',
      '视口声明 · ' + (!metaViewport.present ? '缺失' : metaViewport.deviceWidth ? 'width=device-width' : '已声明')
        + (metaViewport.initialScale == null ? '' : ' · initial-scale=' + metaViewport.initialScale), '');
    if (visualViewport) lines.push('可视区域 ' + visualViewport.width + ' × ' + visualViewport.height
      + ' · 缩放 ' + visualViewport.scale, '');
  }
  if (report.reproduce) lines.push('复现步骤　' + cell(report.reproduce), '');
  if (report.truncated) lines.push('部分候选项超出本次采集上限。', '');
  const prev = history.at(-1);
  if (prev && /^[0-9a-f-]{36}$/.test(prev.reportId)) {
    const img = 'review-' + prev.reportId + '-annotated.png';
    lines.push('| 上次 | 本次 |','|---|---|','| ![上次](' + img + ') | ![本次](' + screenshots.annotated + ') |', '');
  } else lines.push('![标注](' + screenshots.annotated + ')','');
  lines.push('[原图](' + screenshots.original + ')' + (screenshots.detail ? ' · [局部](' + screenshots.detail + ')' : ''), '');
  if (issues.length) {
    lines.push('| 编号 | 检查项 | 期望 | 状态 |', '|---|---|---|---|');
    for (const item of issues) {
      const label = report.marks.find(m => m.id === item.markId)?.label;
      const expected = typeof item.expected === 'string' ? item.expected : JSON.stringify(item.expected);
      lines.push('| ' + [item.pin || item.id, item.rule === 'annotation' ? label || '标注' : item.rule,
        expected, item.checked === false ? '本轮未复验' : statuses[item.status]].map(cell).join(' | ') + ' |');
    }
  }
  if (report.related?.length) lines.push('', '本轮还发现 ' + report.related.length + ' 项关联候选，详见结构化报告。');
  if (report.measurements) for (const m of report.measurements) lines.push('', cell(m.target.selector) + ' · ' + m.box.width + ' × ' + m.box.height);
  lines.push('', '[结构化报告](review-' + report.id + '.json)', '');
  return lines.join('\n');
}

export async function saveEvidence(directory, report, images) {
  await mkdir(directory, { recursive: true });
  const created = [];
  const persist = async (name, data) => {
    const file = path.join(directory, name);
    await writeFile(file, data, { flag: 'wx', mode: 0o600 });
    created.push(file);
    return file;
  };
  try {
    const prefix = 'review-' + report.id;
    const screenshots = {};
    report.screenshots = {};
    for (const [key, bytes] of Object.entries(images)) {
      const name = prefix + '-' + key + '.png';
      report.screenshots[key] = name;
      screenshots[key] = await persist(name, bytes);
    }
    const markdownPath = await persist(prefix + '.md', markdown(report));
    const reportPath = await persist(prefix + '.json', JSON.stringify(report, null, 2));
    return { ...report, reportId: report.id, reportPath, markdownPath, screenshots };
  } catch (error) {
    await Promise.allSettled(created.map(file => unlink(file)));
    throw error;
  }
}
