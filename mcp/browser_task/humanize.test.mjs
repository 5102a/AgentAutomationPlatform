import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createHumanizeController,
  generateHumanMousePath,
  generateSmoothScrollSteps,
  generateTypingPlan,
  normalizeHumanize,
} from './humanize.mjs';
import { dispatchPointerAction } from './pointer-actions.mjs';
import { readReplicaConflicts, resolveEffectiveParallel } from './browser-task-parallel.mjs';
import { browserTargetIdentity } from './stagehand/facade/target-identity.js';
import { runInNewContext } from 'node:vm';

test('normalizeHumanize 正确解析布尔、预设字符串、对象与非法输入', () => {
  assert.equal(normalizeHumanize(undefined), null);
  assert.equal(normalizeHumanize(false), null);
  assert.equal(normalizeHumanize('off'), null);
  assert.equal(normalizeHumanize({ enabled: false }), null);
  assert.equal(normalizeHumanize({ preset: 'off' }), null);

  const demo = normalizeHumanize(true);
  assert.equal(demo.enabled, true);
  assert.equal(demo.preset, 'demo');
  assert.equal(demo.cursor, true);
  assert.equal(demo.typing, true);
  assert.equal(demo.scrolling, true);
  assert.equal(demo.pacing, true);
  assert.equal(demo.speed, 1);

  const slow = normalizeHumanize('slow');
  assert.equal(slow.preset, 'slow');
  assert.ok(slow.moveMaxMs > demo.moveMaxMs);

  const custom = normalizeHumanize({ preset: 'natural', speed: 1.5, typing: false, seed: 42 });
  assert.equal(custom.preset, 'natural');
  assert.equal(custom.speed, 1.5);
  assert.equal(custom.typing, false);
  assert.equal(custom.cursor, true);
  assert.equal(custom.seed, 42);

  assert.throws(() => normalizeHumanize('invalid_preset'), /Invalid humanize preset/);
  assert.throws(() => normalizeHumanize({ speed: 10 }), /humanize\.speed/);
});

test('generateHumanMousePath 生成带弯曲弧度、视口钳制且精准落点的轨迹', () => {
  const from = { x: 100, y: 120 };
  const to = { x: 640, y: 420 };
  const cfg = normalizeHumanize({ preset: 'demo', seed: 12345 });
  const pathA = generateHumanMousePath(from, to, cfg, { viewport: { w: 1280, h: 720 } });
  const pathB = generateHumanMousePath(from, to, cfg, { viewport: { w: 1280, h: 720 } });

  assert.ok(pathA.length >= 10, `expected >=10 path points, got ${pathA.length}`);
  // 确定性 seed 可复现
  assert.deepEqual(pathA, pathB);
  // 终点严格落到目标坐标
  assert.equal(pathA.at(-1).x, to.x);
  assert.equal(pathA.at(-1).y, to.y);
  // 所有点均在视口范围内
  for (const pt of pathA) {
    assert.ok(pt.x >= 1 && pt.x <= 1279, `x out of viewport: ${pt.x}`);
    assert.ok(pt.y >= 1 && pt.y <= 719, `y out of viewport: ${pt.y}`);
  }
  // 至少存在显著法向弯曲，不是纯直线
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const maxPerp = Math.max(...pathA.map(pt => Math.abs((pt.x - from.x) * dy - (pt.y - from.y) * dx) / dist));
  assert.ok(maxPerp >= 4, `expected curved trajectory (max perpendicular offset >= 4px), got ${maxPerp}`);
});

test('generateTypingPlan 保留 Unicode/中文字符并受总时长封顶约束', () => {
  const cfg = normalizeHumanize({ preset: 'demo', seed: 7 });
  const shortText = '你好, AAP 🚀!';
  const shortPlan = generateTypingPlan(shortText, cfg);
  assert.equal(shortPlan.map(p => p.chunk).join(''), shortText);
  // 逗号后停顿应大于常规字符平均或至少合理延迟
  assert.ok(shortPlan.some(p => p.chunk === ',' && p.delayMs >= 45));
  assert.equal(shortPlan.at(-1).delayMs, 0);

  const longText = 'This is a very long paragraph for automated demo video showcase testing. '.repeat(6);
  const longPlan = generateTypingPlan(longText, cfg);
  assert.equal(longPlan.map(p => p.chunk).join(''), longText);
  const totalMs = longPlan.reduce((acc, item) => acc + item.delayMs, 0);
  assert.ok(totalMs <= cfg.maxTypingTotalMs + 200, `long typing exceeded cap: ${totalMs}ms`);
});

test('generateSmoothScrollSteps 满足位移守恒且呈现 easeOutCubic 先快后慢', () => {
  const cfg = normalizeHumanize({ preset: 'demo', seed: 9 });
  const steps = generateSmoothScrollSteps(120, 640, cfg);
  assert.ok(steps.length >= 6);
  const sumX = steps.reduce((acc, s) => acc + s.dx, 0);
  const sumY = steps.reduce((acc, s) => acc + s.dy, 0);
  assert.equal(sumX, 120);
  assert.equal(sumY, 640);
  // 前半程位移应显著大于后半程（easeOut 减速感）
  const half = Math.floor(steps.length / 2);
  const firstHalfY = steps.slice(0, half).reduce((acc, s) => acc + s.dy, 0);
  const secondHalfY = steps.slice(half).reduce((acc, s) => acc + s.dy, 0);
  assert.ok(firstHalfY > secondHalfY, `expected eased deceleration (${firstHalfY} > ${secondHalfY})`);
});

test('createHumanizeController 驱动真实 CDP 曲线点击、拖拽、滚轮与脱敏打字', async () => {
  const cdpCalls = [];
  const evalCalls = [];
  const page = {
    sendCDP: async (method, params) => {
      cdpCalls.push({ method, params });
      return {};
    },
    evaluate: async (fn, args) => {
      evalCalls.push(args);
      if (args === undefined) return { w: 1280, h: 720 };
      return null;
    },
  };

  const ctrl = createHumanizeController(page, { preset: 'natural', speed: 4, seed: 99 }, {
    getVisualOptions: () => ({ showCursor: true, showActionHud: true }),
  });

  // 1. 曲线点击
  await dispatchPointerAction(page, { op: 'pointer_click', x: 520, y: 310, button: 'left', clickCount: 1 }, { humanize: ctrl });
  const moves = cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved');
  const presses = cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
  const releases = cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased');
  assert.ok(moves.length >= 3, `expected multi-step mouseMoved, got ${moves.length}`);
  assert.equal(moves.at(-1).params.x, 520);
  assert.equal(moves.at(-1).params.y, 310);
  assert.equal(presses.length, 1);
  assert.equal(releases.length, 1);
  assert.deepEqual(ctrl.getCursorPos(), { x: 520, y: 310 });

  // 2. 曲线拖拽
  cdpCalls.length = 0;
  await dispatchPointerAction(page, { op: 'pointer_drag', fromX: 200, fromY: 200, toX: 500, toY: 360, steps: 6 }, { humanize: ctrl });
  const dragMoves = cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved' && c.params.buttons === 1);
  assert.equal(dragMoves.length, 6);
  assert.equal(dragMoves.at(-1).params.x, 500);
  assert.equal(dragMoves.at(-1).params.y, 360);

  // 3. 平滑滚轮
  cdpCalls.length = 0;
  await dispatchPointerAction(page, { op: 'pointer_wheel', x: 500, y: 360, deltaX: 0, deltaY: 480 }, { humanize: ctrl });
  const wheelEvents = cdpCalls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel');
  assert.ok(wheelEvents.length >= 5);
  assert.equal(wheelEvents.reduce((acc, e) => acc + e.params.deltaY, 0), 480);

  // 4. 逐字输入 + 密码框 HUD 脱敏
  cdpCalls.length = 0;
  evalCalls.length = 0;
  await ctrl.typeViaCdp('Ab中', { isSecret: true, op: 'fill' });
  const keyDowns = cdpCalls.filter(c => c.method === 'Input.dispatchKeyEvent' && c.params.type === 'keyDown');
  const inserts = cdpCalls.filter(c => c.method === 'Input.insertText');
  assert.equal(keyDowns.map(k => k.params.text).join(''), 'Ab');
  assert.equal(inserts.map(i => i.params.text).join(''), '中');
  assert.ok(evalCalls.some(a => a?.state === 'type' && a.hint === '填写'));
  assert.ok(!JSON.stringify(evalCalls).includes('Ab中'));
});

test('createHumanizeController 响应 AbortSignal 立即中断', async () => {
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  const page = { sendCDP: async () => ({}), evaluate: async () => ({ w: 1280, h: 720 }) };
  const ctrl = createHumanizeController(page, true, { signal: ac.signal });
  await assert.rejects(() => ctrl.moveTo(400, 400), /cancelled/);
});

test('readReplicaConflicts 与 resolveEffectiveParallel 拦截 humanize 多副本并行', () => {
  assert.deepEqual(readReplicaConflicts({ humanize: true }), ['humanize']);
  assert.deepEqual(readReplicaConflicts({ humanize: 'demo' }), ['humanize']);
  assert.deepEqual(readReplicaConflicts({ humanize: { preset: 'slow' } }), ['humanize']);
  assert.deepEqual(readReplicaConflicts({ humanize: false }), []);
  assert.deepEqual(readReplicaConflicts({ humanize: 'off' }), []);
  assert.deepEqual(readReplicaConflicts({ humanize: { enabled: false } }), []);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', humanize: true }, undefined, {}), null);
  assert.equal(resolveEffectiveParallel({ mode: 'readonly', humanize: false }, undefined, {})?.instances, 3);
});

test('target-identity 守卫忽略已失焦旧控件的原生 change 尾事件，但仍拦截焦点劫持 keydown', () => {
  const listeners = new Map();
  const makeInput = (id) => {
    const attrs = [{ name: 'id', value: id }];
    const node = {
      nodeType: 1,
      tagName: 'INPUT',
      id,
      isConnected: true,
      attributes: attrs,
      textContent: '',
      labels: [],
      parentElement: null,
      ownerDocument: null,
      contains: other => other === node,
      getRootNode: () => doc,
      getAttribute: name => (name === 'id' ? id : null),
      setAttribute: () => {},
      removeAttribute: () => {},
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 }),
    };
    return node;
  };
  const prevInput = makeInput('prev');
  const nextInput = makeInput('next');
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible', visibility: 'visible', display: 'block', opacity: '1' }),
  };
  const doc = {
    nodeType: 9,
    defaultView: win,
    activeElement: nextInput,
    body: { nodeType: 1 },
    documentElement: { nodeType: 1, clientWidth: 1280, clientHeight: 720 },
    evaluate: expr => ({ singleNodeValue: expr.includes('prev') ? prevInput : nextInput }),
  };
  prevInput.ownerDocument = doc;
  nextInput.ownerDocument = doc;

  const sandbox = {
    document: doc,
    window: win,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  sandbox.globalThis = sandbox;
  const runId = args => runInNewContext(`(${browserTargetIdentity.toString()})(args)`, { ...sandbox, args });

  runId({ op: 'watch', marker: 'm1' });
  const ids = runId({ paths: ['/html/body/input[2]'], marker: 'm1' });
  const expected = ids['/html/body/input[2]'];
  assert.ok(expected);

  // 挂载对 nextInput 的 fill 守卫
  assert.equal(runId({ op: 'fill', xpath: '/html/body/input[2]', expected, marker: 'g1' }), 'ok');
  // 模拟前一个已失焦输入框 prevInput 触发原生 change 尾事件（activeElement 已是 nextInput）
  let prevented = false;
  listeners.get('change')?.({
    type: 'change',
    target: prevInput,
    composedPath: () => [prevInput],
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
  });
  assert.equal(prevented, false, '已失焦旧控件的原生 change 尾事件不应被误拦');
  // 真实事件送达 nextInput
  listeners.get('keydown')?.({
    type: 'keydown',
    target: nextInput,
    composedPath: () => [nextInput],
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
  });
  assert.equal(runId({ op: 'finish', marker: 'g1' }), 'ok');

  // 反向验证：若焦点确实被劫持到 prevInput 且触发 keydown，守卫必须立刻拦截
  doc.activeElement = prevInput;
  assert.equal(runId({ op: 'fill', xpath: '/html/body/input[2]', expected, marker: 'g2' }), 'ok');
  let hijackBlocked = false;
  listeners.get('keydown')?.({
    type: 'keydown',
    target: prevInput,
    composedPath: () => [prevInput],
    preventDefault: () => { hijackBlocked = true; },
    stopImmediatePropagation: () => {},
  });
  assert.equal(hijackBlocked, true, '焦点劫持到其他控件的 keydown 必须被守卫阻断');
  assert.equal(runId({ op: 'finish', marker: 'g2' }), 'stale');
});


test('natural movement accounts for transport delay but preserves the target and explicit samples', async () => {
  const moves = [];
  const page = {
    async sendCDP(_, p) {
      if (p.type === 'mouseMoved') moves.push([p.x,p.y]);
      await new Promise(resolve => setTimeout(resolve, 45));
    },
    async evaluate() { return { w: 1280, h: 800 }; },
  };
  const ctrl = createHumanizeController(page, { preset: 'natural', seed: 12, speed: 2 });
  await ctrl.moveTo(920, 625);
  assert.deepEqual(moves.at(-1), [920,625]);
  assert.ok(moves.length >= 3);
  moves.length = 0;
  await ctrl.moveTo(100, 120, { steps: 10, allowOvershoot: false });
  assert.ok(moves.length >= 10);
  assert.deepEqual(moves.at(-1), [100,120]);
});
