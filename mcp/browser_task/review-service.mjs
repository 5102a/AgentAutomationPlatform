import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { privateCapture, saveEvidence } from './review-evidence.mjs';
import { maskReviewPng } from './review-png.mjs';
import path from 'node:path';
import { z } from 'zod';
import { runFrontendAuditInPage } from './frontend-audit.mjs';
import { reviewAudit } from './review-audit.mjs';
import { reviewInk } from './review-ink.mjs';

const point = z.object({ x: z.number().finite(), y: z.number().finite() });
const rectangle = point.extend({ width: z.number().nonnegative(), height: z.number().nonnegative() });
const styleValues = z.record(z.string().max(80), z.union([z.number(), z.string().max(300)]));
const mark = z.object({
  domBinding: z.literal(false).optional(),
  id: z.string().trim().min(1).max(128).optional(),
  kind: z.enum(['pick', 'rect', 'roundRect', 'ellipse', 'polygon', 'line', 'polyline', 'curve', 'arrow',
    'doubleArrow', 'pen', 'highlight', 'text', 'callout', 'note', 'number', 'mask', 'spotlight', 'redact']),
  selector: z.string().max(1024).optional(), box: rectangle.optional(),
  points: z.array(point).min(2).max(8192).optional(), label: z.string().max(1024).optional(),
  color: z.string().max(40).optional(), width: z.number().min(1).max(60).optional(),
  opacity: z.number().min(0).max(1).optional(), fontSize: z.number().min(6).max(150).optional(),
  fontFamily: z.enum(['system-ui', 'serif', 'monospace']).optional(),
  fill: z.boolean().optional(), dash: z.boolean().optional(), severity: z.string().max(32).optional(),
  expected: styleValues.optional(),
}).refine(m => m.selector || m.box || m.points, 'A mark requires selector, box or points');
export const reviewSchema = z.strictObject({
  op: z.enum(['open', 'list', 'clear', 'capture', 'render', 'audit', 'measure', 'preview', 'reset', 'verify']),
  freeze: z.boolean().optional(), afterTask: z.boolean().optional(), tool: z.string().max(32).optional(),
  marks: z.array(mark).max(100).optional(), selector: z.string().max(512).optional(),
  selectors: z.array(z.string().max(512)).max(20).optional(),
  styles: styleValues.optional(), limit: z.number().int().min(1).max(100).optional(),
  reportId: z.string().uuid().optional(), issueIds: z.array(z.string().max(160)).min(1).max(100).optional(),
  clip: rectangle.optional(), waitMs: z.number().int().min(0).max(5000).optional(),
  keepOverlay: z.boolean().optional(), reproduce: z.string().max(1000).optional(),
});

const titles = {
  'loading-feedback': '加载提示', 'empty-feedback': '空状态', 'error-feedback': '错误反馈',
  'table-actions': '表格操作', 'table-headers': '表头', 'form-label': '表单标签', 'form-error': '输入错误',
  'dialog-name': '弹窗标题', 'dialog-focus': '弹窗焦点', 'dialog-actions': '关闭入口',
  'interaction-keyboard': '键盘可达性', 'interaction-feedback': '交互反馈', 'interaction-hit': '控件遮挡',
  'mobile-viewport': '移动视口', 'responsive-width': '横向溢出', 'resource-image': '图片资源', 'small-touch-target': '点击范围',
  'missing-accessible-name': '无障碍名称', 'img-missing-alt': '图片说明', overflowNodes: '内容溢出',
  clippedTextNodes: '文字截断', overlaps: '元素重叠', contrastIssues: '对比度', brokenImages: '图片异常',
};

export function auditCaptions(marks, issues) {
  const groups = new Map();
  const byMark = new Map(issues.map(i => [i.markId, i]));
  for (const m of marks) {
    const issue = byMark.get(m.id);
    if (!issue || !m.box || issue.rule === 'annotation') continue;
    let key = [m.box.x,m.box.y,m.box.width,m.box.height].map(Math.round).join('/');
    for (const [candidate, group] of groups) {
      const r = group[0].m.box;
      const dx = Math.min(r.x+r.width, m.box.x+m.box.width) - Math.max(r.x, m.box.x);
      const dy = Math.min(r.y+r.height, m.box.y+m.box.height) - Math.max(r.y, m.box.y);
      if (dx > 0 && dy > 0 && dx*dy >= .6 * Math.max(r.width*r.height, m.box.width*m.box.height)) {
        key = candidate;
        break;
      }
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ m, issue });
  }
  const out = [];
  for (const group of [...groups.values()].sort((a,b) => a[0].m.box.y - b[0].m.box.y)) {
    const number = out.length + 1;
    for (const { issue } of group) issue.pin = number;
    const done = group.every(({issue}) => issue.status === 'resolved');
    const color = done ? '#028569' : group.some(({issue}) => issue.judgment === 'program') ? '#dd4858' : '#7054dc';
    const title = [...new Set(group.map(({issue}) => titles[issue.rule] ?? issue.rule))].join(' · ');
    out.push({ ...group[0].m, width: 2, color, caption: true, label: '#' + number + ' ' + title });
  }
  return out;
}

function safeText(s) {
  return s.replace(/(bearer\s+|(?:token|secret|password|authorization|cookie|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/https?:\/\/[^\s?#]+[?#][^\s]*/gi, url => url.split(/[?#]/)[0]);
}
function clean(value) {
  return JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'string' ? safeText(v) : v));
}
function toMarks(input) {
  const marks = z.array(mark).max(100).parse(input).map(m => ({ ...m, id: m.id || randomUUID() }));
  if (new Set(marks.map(m => m.id)).size !== marks.length) throw Error('Duplicate review mark id');
  return marks;
}

// Each run creates an immutable local report. Only a UUID under this profile's
// evidence directory can be supplied for verification, never a page-provided path.
export async function priorReviewEnvironment(directory, reportId) {
  const id = z.string().uuid().parse(reportId);
  const report = JSON.parse(await readFile(path.join(directory, 'review-' + id + '.json'), 'utf8'));
  if (report.id !== id) throw Error('Mismatched review report');
  const { width, height, dpr, dark } = report.context;
  if (report.mobile && !report.viewport?.mobile) throw Error('Legacy mobile report lacks device viewport. Run a new audit.');
  return { viewport: report.viewport ?? { width, height, deviceScaleFactor: dpr, mobile: false },
    colorScheme: dark ? 'dark' : 'light' };
}

export async function isolatedReview(page, input, config) {
  if (['open','capture','list','clear','reset','preview'].includes(input.op) || input.keepOverlay) {
    throw Error('Interactive review requires a retained paired Chrome tab');
  }
  return runReview(page, input, {
    ...config,
    capture: async () => Buffer.from(await page.screenshot({ type: 'png' })),
  });
}

export async function runReview(page, request, { directory, profile, traceId, capture, diagnostics, signal, viewport }) {
  const req = reviewSchema.parse(request);
  const { op, reportId, issueIds } = req;
  const evaluate = async (fn, input) => {
    signal?.throwIfAborted();
    return page.evaluate(fn, input);
  };
  const ink = (op, options) => evaluate(reviewInk, { op, ...options });
  const audit = (op, options) => evaluate(reviewAudit, { op, viewport, ...options });
  const id = randomUUID();
  const file = key => path.join(directory, 'review-' + key + '.json');
  const version = await evaluate(() => ({ url: location.href, epoch: performance.timeOrigin }));
  if (!/^https?:/.test(version.url)) throw Error('Review requires a web page');
  const scope = createHash('sha256').update(JSON.stringify([profile, version.url])).digest('hex');
  const checkPage = async () => {
    if (!await evaluate(v => location.href === v.url && performance.timeOrigin === v.epoch, version)) {
      throw Error('Review interrupted by navigation. Reinspect the current page.');
    }
  };
  if (req.waitMs) await new Promise(resolve => setTimeout(resolve, req.waitMs));
  await checkPage();
  if (op === 'list' || op === 'clear') return clean(await ink(op));
  if (op === 'open') {
    const options = { ...(req.marks && { marks: clean(toMarks(req.marks)) }), tool: req.tool };
    if (req.freeze) {
      if (options.marks?.some(m => m.selector)) throw Error('Frozen marks require viewport coordinates');
      options.frozenPng = (await privateCapture(evaluate, capture, [], true, !!viewport?.mobile)).bytes.toString('base64');
      await checkPage();
    }
    return clean(await ink('open', options));
  }
  if (op === 'preview' || op === 'reset') return audit(op, { selector: req.selector, styles: req.styles });

  let prior;
  if (op === 'verify') {
    if (!reportId) throw Error('Review verification requires a reportId');
    prior = JSON.parse(await readFile(file(reportId), 'utf8'));
    if (prior.id !== reportId || prior.scope !== scope) throw Error('Review target or profile changed');
    if (!!prior.mobile !== !!viewport?.mobile || (prior.mobile && !prior.context?.mobileVerified)) {
      throw Error('Review device mode changed or mobile evidence unavailable. Run a new audit.');
    }
    if (!prior.issues.length || issueIds?.some(key => !prior.issues.some(item => item.id === key))) {
      throw Error('No matching issue to verify');
    }
    if (prior.context) await evaluate(({ scrollX, scrollY }) => {
      window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
    }, prior.context);
  }

  const original = await ink('list');
  if ((original.open || original.frozen) && op !== 'capture') throw Error('Finish or capture the active annotation before replacing it');
  const live = op === 'capture';
  if (live && !original.marks.length) throw Error('No annotations on this page');
  let data;
  let summary;
  let related;
  let history = prior?.history || [];
  const source = live ? 'user' : op === 'audit' ? 'audit' : prior ? 'verification' : 'agent';
  if (live || op === 'render') {
    if (live && original.marks.some(m => m.kind === 'redact' && m.missing)) throw Error('Unresolved privacy mask');
    const marks = clean(toMarks(live ? original.marks : req.marks ?? []));
    if (original.frozen && live) for (const item of marks) item.domBinding = false;
    if (!marks.length) throw Error('Provide marks to render');
    data = await audit('bind', { marks });
    if (original.frozen && live) {
      data.frozen = true;
      data.context = { ...data.context, ...original.viewport };
    }
  } else if (op === 'measure') {
    data = await audit('measure', { selector: req.selector, selectors: req.selectors });
  } else {
    const result = await evaluate(runFrontendAuditInPage, { includeShadow: true, includeIframes: true });
    summary = result.summary;
    const findings = await audit('audit', { audit: { issues: result.issues }, limit: req.limit });
    if (!prior) data = findings;
    else {
      const selected = prior.issues.filter(item => !issueIds || issueIds.includes(item.id)
        || prior.marks.some(m => m.kind === 'redact' && m.id === item.markId));
      data = await audit('verify', { issues: selected, marks: prior.marks });
      const verified = new Map(data.issues.map(item => [item.id, item]));
      data.issues = prior.issues.map(old => {
        const fresh = verified.get(old.id);
        if (!fresh) return { ...old, checked: false };
        const reopened = old.status === 'resolved' && fresh.status === 'open';
        return { ...fresh, checked: true, ...(reopened && { status: 'reopened' }) };
      });
      related = findings.issues.filter(f => !prior.issues.some(p => p.id === f.id));
      history = [...history, { reportId, at: prior.at, screenshots: prior.screenshots,
        results: prior.issues.map(({ id, status }) => ({ id, status })) }].slice(-20);
    }
  }

  const autoMarks = op === 'audit' || (prior && data.issues.every(i => i.rule !== 'annotation'));
  const paint = autoMarks ? auditCaptions(data.marks, data.issues) : data.marks;
  const redactions = paint.filter(m => m.kind === 'redact');
  if (prior?.marks.some(m => m.kind === 'redact' && !redactions.some(n => n.id === m.id && n.target))) {
    throw Error('Cannot safely relocate privacy mask');
  }
  if (redactions.some(m => m.missing || !m.box?.width || !m.box?.height)) throw Error('Unresolved privacy mask');
  const exportFrame = async op => {
    const overlay = await ink(op);
    const masks = overlay.marks.filter(m => m.kind === 'redact');
    if (masks.length !== redactions.length || masks.some(m => m.missing || !m.box)) throw Error('Privacy mask moved');
    await checkPage();
    const image = await privateCapture(evaluate, capture, masks.map(m => m.box), false, !!viewport?.mobile);
    const after = await ink('list');
    if (JSON.stringify(masks) !== JSON.stringify(after.marks.filter(m => m.kind === 'redact'))) {
      throw Error('Privacy mask moved during capture');
    }
    await checkPage();
    return image;
  };
  let completed = false;
  try {
    if (!live) await ink('render', { marks: paint });
    const raw = await exportFrame('hideAll');
    const marked = await exportFrame('hide');
    const images = { original: raw.bytes, annotated: marked.bytes };
    const crop = req.clip ?? data.marks.find(m => m.box && m.box.width && m.box.height &&
      m.box.x + m.box.width > 0 && m.box.y + m.box.height > 0 &&
      m.box.x < marked.size.width && m.box.y < marked.size.height)?.box;
    if (crop) images.detail = maskReviewPng(marked.bytes, { ...marked.size, masks: [], clip: crop });
    if (prior) {
      const painted = new Set(data.marks.map(m => m.id));
      data.marks.push(...prior.marks.filter(m => !painted.has(m.id)));
    }
    const runtime = diagnostics ? Object.fromEntries(['pageErrors','consoleErrors','failedRequests','dialogs']
      .map(key => [key, diagnostics[key]?.length ?? 0])) : undefined;
    const mobile = !!viewport?.mobile;
    const usedViewport = {
      width: mobile ? data.context.screen.width : data.context.width,
      height: mobile ? data.context.screen.height : data.context.height,
      deviceScaleFactor: data.context.dpr, mobile,
      ...(mobile && { mobilePlatform: data.context.mobilePlatform }),
    };
    const report = clean({ ...data, id, scope, viewport: usedViewport, mobile, traceId, source, at: new Date().toISOString(),
      url: new URL(version.url).origin, reproduce: req.reproduce ?? prior?.reproduce, summary,
      runtime, related, history, maskedRegions: Math.max(raw.masked, marked.masked) });
    signal?.throwIfAborted();
    const saved = await saveEvidence(directory, report, images);
    completed = true;
    return saved;
  } finally {
    // Cleanup must still run after cancellation. Never restore marks into a newly navigated document.
    const samePage = await page.evaluate(v => v.epoch === performance.timeOrigin, version).catch(() => false);
    if (samePage) {
      const restore = live ? { op: original.frozen && completed ? 'clear' : 'restore' }
        : completed && req.keepOverlay ? { op: 'restore' }
          : original.marks.length ? { op: 'render', marks: original.marks } : { op: 'clear' };
      await page.evaluate(reviewInk, restore);
    }
  }
}
