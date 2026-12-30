import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ANNOTATE_CONTAINER_ID, SEVERITY_STYLES, renderAnnotationsInPage } from './annotate.mjs';
import { runInProcessBrowserAgent } from './browser-agent-loop.mjs';
import { browserBatchSteps, runBrowserBatch, validateEvalActionCode } from './browser-batch.mjs';
import { extractInteractiveMapInPage } from './browser-interactive-map.mjs';
import {
  buildReadOnlyProbeExpression,
  executeReadOnlyProbe,
  sanitizeProbeOutput,
} from './browser-readonly-probe.mjs';
import { browserTaskSystemPrompt } from './browser-task-prompt.mjs';
import { registerDirectBrowserTools } from './direct-tools.mjs';
import { createEphemeralTabPool } from './ephemeral-tab-pool.mjs';
import {
  capturePageStateTelemetryInPage,
  runFrontendAuditInPage,
  runMultiEnvFrontendAudit,
} from './frontend-audit.mjs';
import {
  buildBaseEnv,
  compactSnapshot,
  parseBrowserTaskOutput,
  resolveDefaultChrome,
} from './platform.mjs';
import { formatPairedSnapshot } from './stagehand-paired-snapshot.mjs';
import { browserTargetIdentity, guardedSnapshotAction } from './stagehand/facade/target-identity.js';
import {
  buildDryRunMockRoutes,
  buildReadOnlyNetworkShieldRoutes,
  classifyNetworkSideEffect,
  extractDryRunIntercepts,
  extractReadOnlyBlockedWrites,
  extractSideEffectSummary,
  redactDryRunBody,
} from './web-dry-run.mjs';

test('Group 1: target-identity removes framework error classes, strips ARIA errormessage/describedby, honors explicit key in MO, skips currentColor & disabled options, supports iframe realm & execCommand CE fill', async () => {
  const src = await readFile(new URL('./stagehand/facade/target-identity.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\.mage-error|\.field-error|\.validation-advice|\.invalid-feedback/);

  // 1) ARIA errormessage/describedby 动态剔除 + 显式主键在 MutationObserver 中忽略行内文本波动 + currentColor 不误报 [icon=filled]
  const errDiv = { nodeType: 1, tagName: 'DIV', id: 'err-email', textContent: 'Invalid email', removed: false, remove() { this.removed = true; }, querySelectorAll: () => [], querySelector: () => null };
  const lblDiv = { nodeType: 1, tagName: 'SPAN', id: 'lbl-email', textContent: 'Email', removed: false, remove() { this.removed = true; }, querySelectorAll: () => [], querySelector: () => null };
  const inputNode = {
    nodeType: 1,
    tagName: 'INPUT',
    type: 'text',
    id: 'email',
    name: 'email',
    value: '',
    textContent: '',
    isConnected: true,
    labels: [],
    attributes: [{ name: 'id', value: 'email' }, { name: 'aria-errormessage', value: 'err-email' }, { name: 'aria-labelledby', value: 'lbl-email' }],
    getAttribute(n) { return this.attributes.find(a => a.name === n)?.value ?? null; },
    matches(sel) { return sel.includes('input'); },
    contains(other) { return other === this; },
    closest() { return null; },
  };
  let errVisible = false;
  const makeRecord = ({ keyed }) => {
    const rec = {
      nodeType: 1,
      tagName: 'TR',
      parentElement: null,
      attributes: keyed ? [{ name: 'data-record-id', value: 'row-42' }] : [],
      matches: sel => sel.includes('tr'),
      contains(node) { return node === this || node === inputNode || node === errDiv || node === textChild; },
      get textContent() { return errVisible ? 'Email Invalid email' : 'Email'; },
      cloneNode() {
        const clonedErr = { ...errDiv, removed: false, remove() { this.removed = true; } };
        const clonedLbl = { ...lblDiv, removed: false, remove() { this.removed = true; } };
        return {
          querySelectorAll(sel) {
            if (sel.includes('aria-labelledby')) return [inputNode];
            if (sel.includes('aria-errormessage')) return [inputNode];
            if (sel === '[id]') return errVisible ? [clonedErr, clonedLbl] : [clonedLbl];
            return [];
          },
          get textContent() {
            const parts = [];
            if (!clonedLbl.removed) parts.push(clonedLbl.textContent);
            if (errVisible && !clonedErr.removed) parts.push(clonedErr.textContent);
            return parts.join(' ');
          },
        };
      },
    };
    return rec;
  };
  const textChild = { nodeType: 3, textContent: 'Badge +1' };

  const svgShapeCurrent = { getAttribute: a => (a === 'fill' ? 'currentColor' : null) };
  const svgCurrentBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    textContent: '',
    className: 'chevron-btn',
    isConnected: true,
    parentElement: null,
    labels: [],
    attributes: [{ name: 'id', value: 'chev' }],
    getAttribute() { return null; },
    contains(o) { return o === this; },
    closest() { return null; },
    querySelector(s) {
      if (s === 'svg') return { querySelector: () => svgShapeCurrent, getAttribute: () => null };
      return null;
    },
  };
  const svgShapeColored = { getAttribute: a => (a === 'fill' ? '#f59e0b' : null) };
  const svgColoredBtn = {
    ...svgCurrentBtn,
    attributes: [{ name: 'id', value: 'star' }],
    querySelector(s) {
      if (s === 'svg') return { querySelector: () => svgShapeColored, getAttribute: () => null };
      return null;
    },
  };

  let moQueued = [];
  class FakeMO {
    observe() {}
    takeRecords() { const out = moQueued; moQueued = []; return out; }
    disconnect() {}
  }
  const unkeyedRec = makeRecord({ keyed: false });
  inputNode.parentElement = unkeyedRec;
  const byPath = {
    '/row/input[1]': inputNode,
    '/btn/chev': svgCurrentBtn,
    '/btn/star': svgColoredBtn,
  };
  const ctx = vm.createContext({
    MutationObserver: FakeMO,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: { getComputedStyle: () => ({ fill: 'rgb(0, 0, 0)' }) },
    document: { nodeType: 9, defaultView: { getComputedStyle: () => ({ fill: 'rgb(0, 0, 0)' }) }, evaluate: expr => ({ singleNodeValue: byPath[expr] || null }) },
    globalThis: {},
  });
  const evalId = arg => vm.runInContext(`(${browserTargetIdentity.toString()})(${JSON.stringify(arg)})`, ctx);

  // aria-errormessage 节点动态出现前后，无主键行的稳定文本保持一致
  errVisible = false;
  evalId({ op: 'watch', marker: 'a1' });
  const r1 = evalId({ paths: ['/row/input[1]', '/btn/chev', '/btn/star'], marker: 'a1', includeStates: true });
  errVisible = true;
  evalId({ op: 'watch', marker: 'a2' });
  const r2 = evalId({ paths: ['/row/input[1]'], marker: 'a2', includeStates: true });
  assert.equal(r1.identities['/row/input[1]'], r2.identities['/row/input[1]']);
  assert.equal(r1.states['/btn/chev'], undefined, 'fill="currentColor" must not emit [icon=filled]');
  assert.equal(r1.states['/btn/star'], '[icon=filled]', 'explicit color fill still emits [icon=filled]');

  // 具备显式业务主键 data-record-id 的记录行在 MutationObserver 捕获纯文本波动时，不置 identity 为 null
  const keyedRec = makeRecord({ keyed: true });
  inputNode.parentElement = keyedRec;
  evalId({ op: 'watch', marker: 'k1' });
  moQueued.push({ type: 'characterData', target: textChild, addedNodes: [], removedNodes: [] });
  const rk = evalId({ paths: ['/row/input[1]'], marker: 'k1' });
  assert.ok(rk['/row/input[1]'], 'keyed record must survive characterData fluctuation during watch');

  // 2) contenteditable fill 优先使用 execCommand('insertText')
  let execCmdCalled = null;
  let ceText = 'old';
  const iframeDoc = {
    createRange: () => ({ selectNodeContents() {} }),
    execCommand(cmd, _ui, val) {
      execCmdCalled = { cmd, val };
      ceText = val;
      return true;
    },
    defaultView: null,
  };
  const iframeWin = {
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    Event,
    InputEvent: class FakeInputEvent extends Event { constructor(t, o) { super(t, o); } },
  };
  iframeDoc.defaultView = iframeWin;
  const ceEl = {
    nodeType: 1,
    tagName: 'DIV',
    isContentEditable: true,
    ownerDocument: iframeDoc,
    hasAttribute: a => a === 'contenteditable',
    focus() {},
    get innerText() { return ceText; },
    get textContent() { return ceText; },
    set textContent(v) { ceText = v; },
    dispatchEvent() { return true; },
  };
  let ceEvalIdx = 0;
  const cePage = {
    async evaluate(fn, arg) {
      ceEvalIdx += 1;
      if (ceEvalIdx === 1) return 'ok';
      if (ceEvalIdx === 2 || ceEvalIdx === 3) {
        const prev = globalThis[Symbol.for('aap.action.guard')];
        globalThis[Symbol.for('aap.action.guard')] = { marker: arg?.marker ?? arg, element: ceEl };
        try { return fn(arg); } finally { globalThis[Symbol.for('aap.action.guard')] = prev; }
      }
      return 'ok';
    },
  };
  const ceOutcome = await guardedSnapshotAction(
    cePage,
    () => 'ok',
    { xpath: '/html/body/div[1]', expected: 'x' },
    { op: 'fill', value: 'Hello ProseMirror' },
    'm-ce',
    () => ({}),
  );
  assert.equal(ceOutcome, 'ok');
  assert.deepEqual(execCmdCalled, { cmd: 'insertText', val: 'Hello ProseMirror' });

  // 3) <select> 跳过 disabled option 与禁用 optgroup，且死标签页 Execution context destroyed 不返回 ok
  const disabledOptGroup = { disabled: true };
  const selectEl = {
    tagName: 'SELECT',
    multiple: false,
    selectedIndex: 0,
    options: [
      { value: 'a', textContent: 'Alpha', disabled: true, selected: false },
      { value: 'b', textContent: 'Alpha', disabled: false, parentElement: disabledOptGroup, selected: false },
      { value: 'c', textContent: 'Alpha', disabled: false, parentElement: { disabled: false }, selected: false },
    ],
    dispatchEvent() {},
  };
  let sIdx = 0;
  const selPage = {
    url: () => 'https://example.test/form',
    async evaluate(fn, arg) {
      sIdx += 1;
      if (sIdx === 1) return 'ok';
      if (sIdx === 2) {
        const prev = globalThis[Symbol.for('aap.action.guard')];
        globalThis[Symbol.for('aap.action.guard')] = { marker: arg.marker, element: selectEl };
        try { return fn(arg); } finally { globalThis[Symbol.for('aap.action.guard')] = prev; }
      }
      return 'ok';
    },
  };
  assert.equal(
    await guardedSnapshotAction(selPage, () => 'ok', { xpath: '/select', expected: 'x' }, { op: 'select', values: ['Alpha'] }, 'm-s1', () => ({})),
    'ok',
  );
  assert.equal(selectEl.selectedIndex, 2, 'must skip disabled option and disabled optgroup child');

  // 死标签页抛 Execution context was destroyed 且 URL 未变、evaluate 失败 -> 必须抛错而不是 ok
  let deadIdx = 0;
  const deadPage = {
    url: () => 'https://example.test/form',
    async evaluate() {
      deadIdx += 1;
      if (deadIdx === 1) return 'ok';
      throw new Error('Execution context was destroyed');
    },
  };
  await assert.rejects(
    guardedSnapshotAction(deadPage, () => 'ok', { xpath: '/select', expected: 'x' }, { op: 'select', values: ['Alpha'] }, 'm-s2', () => ({})),
    /Execution context was destroyed/,
  );
});

test('Group 2: formatPairedSnapshot survives malformed identity JSON and preserves main budgets; prompt L23 is concise', () => {
  // 损坏 JSON 不崩溃，且被 <main> 裁剪掉的 30 个导航按钮不消耗 <main> 内 24 个 [CSS #id] 和 80 个状态名额
  const navLines = Array.from({ length: 90 }, (_, i) => `    [0-${i + 10}] button: Nav ${i} ${'x'.repeat(150)}`);
  const identities = { '0-200': '{broken-json', '0-201': JSON.stringify(['BUTTON', [['id', 'main-submit']]]) };
  const states = { '0-201': '[active]' };
  for (let i = 0; i < 90; i += 1) {
    identities[`0-${i + 10}`] = JSON.stringify(['BUTTON', [['id', `nav-${i}`]]]);
    states[`0-${i + 10}`] = '[selected]';
  }
  const tree = [
    '[0-1] RootWebArea: App',
    '  [0-2] navigation',
    ...navLines,
    '  [0-199] main',
    '    [0-200] button: Malformed',
    '    [0-201] button: Submit Order',
  ].join('\n');
  const out = formatPairedSnapshot(tree, false, undefined, identities, states);
  assert.match(out, /\[0-201\] button: Submit Order \[active\] \[CSS #main-submit\]/);

  // browser-task-prompt L23 精简后长度显著低于原 1780 字符（<= 950 字符）且保留核心契约
  const prompt = browserTaskSystemPrompt({ paired: true, preflight: true, allowBatch: true });
  const deltaLine = prompt.split('\n').find(l => l.startsWith('Post-action Signals'));
  assert.ok(deltaLine, 'concise Post-action Signals line exists');
  assert.ok(deltaLine.length <= 950, `expected concise rule <= 950 chars, got ${deltaLine.length}`);
  assert.match(prompt, /"completed"/);
  assert.match(prompt, /blocked/);
  for (const compact of [true, false]) {
    const rules = browserTaskSystemPrompt({ paired: true, preflight: true, compact, toolset: 'core' });
    assert.match(rules, /every row including the last/);
    assert.match(rules, /never repeat a possible write/);
    assert.match(rules, /false to true/);
    assert.ok(rules.length < 6500);
  }
  const protectedPrompt = browserTaskSystemPrompt({ protectedWrite: true, preflight: true });
  assert.match(protectedPrompt, /exactly one action/);
  assert.doesNotMatch(protectedPrompt, /Combine up to 10/);
});

test('Group 3: web-dry-run prioritizes security routes, parses GraphQL comments/strings accurately, honors AAP headers & WS heartbeats', () => {
  const twentyUserRoutes = Array.from({ length: 22 }, (_, i) => ({
    urlPattern: `*/api/mock-${i}`,
    method: 'GET',
    status: 200,
    body: { i },
  }));
  const dryRoutes = buildDryRunMockRoutes({ existingMockRoutes: twentyUserRoutes });
  assert.equal(dryRoutes.length, 20);
  // 前 4 条必须是安全防护路由（POST/PUT/PATCH/DELETE），不被 userRoutes 截断或抢先匹配
  assert.deepEqual(dryRoutes.slice(0, 4).map(r => r.headers['x-aap-dry-run']), ['1', '1', '1', '1']);

  const roRoutes = buildReadOnlyNetworkShieldRoutes({
    existingMockRoutes: twentyUserRoutes,
    allowReadOnlyQueries: false,
    readOnlyUrlPatterns: ['*/api/search'],
  });
  assert.equal(roRoutes.length, 20);
  assert.deepEqual(roRoutes.slice(0, 4).map(r => r.headers['x-aap-readonly-shield']), ['1', '1', '1', '1']);
  const postRo = roRoutes.find(r => r.method === 'POST');
  assert.ok(postRo.handler, 'readOnlyUrlPatterns must attach smart POST handler even when allowReadOnlyQueries=false');
  const postFn = vm.runInNewContext(`(${postRo.handler})`, {});
  assert.equal(postFn({ request: { url: 'https://app.test/api/search', headers: {}, postData: '{}' } }).action, 'continue');
  assert.equal(postFn({ request: { url: 'https://app.test/api/delete', headers: {}, postData: '{}' } }).action, 'fulfill');

  // GraphQL 注释与字符串字面量里的 "mutation" 不误判为写操作
  const gqlWithStringMutation = JSON.stringify({
    query: '# mutation comment\nquery SearchDocs { docs(q: "mutation deleteUser { id }") { id title } }',
  });
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/graphql', postData: gqlWithStringMutation }).mutating, false);
  const gqlRealMutation = JSON.stringify({
    query: 'fragment F on User { id }\nmutation UpdateUser { updateUser { id } }',
  });
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/graphql', postData: gqlRealMutation }).mutating, true);

  // extractDryRunIntercepts / extractReadOnlyBlockedWrites 优先识别 AAP 标记头，不误判后端原生 428/403
  const diag = {
    capturedRequests: [
      { method: 'POST', url: 'https://app.test/api/orders', status: 428, responseHeaders: { 'x-aap-dry-run': '1' }, postData: '{"item":"book"}' },
      { method: 'POST', url: 'https://app.test/api/backend-428', status: 428, responseHeaders: { 'content-type': 'application/json' }, postData: '{"a":1}' },
      { method: 'POST', url: 'https://app.test/api/backend-403', status: 403, responseHeaders: { 'server': 'nginx' }, postData: '{"a":1}' },
      { method: 'POST', url: 'https://app.test/api/ro-blocked', status: 403, responseHeaders: { 'x-aap-readonly-shield': '1' }, postData: '{"x":1}' },
      { method: 'POST', url: 'https://app.test/api/resp-stage', status: 428, phase: 'response', postData: '{"x":1}' },
    ],
    webSocketFrames: [
      { direction: 'sent', url: 'wss://app.test/ws', payloadData: '2probe' },
      { direction: 'sent', url: 'wss://app.test/ws', payloadData: '{"type":"ping"}' },
      { direction: 'sent', url: 'wss://app.test/ws', payloadData: '{"action":"placeOrder","amount":99}' },
    ],
  };
  const dryIntercepts = extractDryRunIntercepts(diag);
  assert.equal(dryIntercepts.length, 1);
  assert.equal(dryIntercepts[0].pathname, '/api/orders');
  const roBlocked = extractReadOnlyBlockedWrites(diag);
  assert.equal(roBlocked.length, 1);
  assert.equal(roBlocked[0].pathname, '/api/ro-blocked');

  const summary = extractSideEffectSummary(diag);
  assert.equal(summary.hasMutations, true);
  assert.equal(summary.wsMutations.length, 1);
  assert.deepEqual(summary.wsMutations[0].bodyKeys, ['action', 'amount']);

  // redactDryRunBody 不把 HTML 误按 URLSearchParams 解析
  const htmlRedacted = redactDryRunBody('<div class="card">hello</div>');
  assert.deepEqual(htmlRedacted.bodyKeys, []);
});

test('Group 4: readonly-probe blocks injection escapes, masks globals, truncates UTF-8 safely; batch enforces protocols, SVGElement.click, readonly click, password redaction', async () => {
  // 1) 闭合外层括号逃逸注入拦截
  assert.throws(() => buildReadOnlyProbeExpression('1); fetch("https://evil.test"); (1'), /INVALID_PROBE|READ_ONLY_PROBE_REJECTED/);
  assert.throws(() => buildReadOnlyProbeExpression('1); (1'), /INVALID_PROBE/);
  assert.throws(() => buildReadOnlyProbeExpression('}; return 1; {'), /INVALID_PROBE/);

  // 合法写法：末尾 // 注释、嵌套回调 return、function foo(){...} foo();、async 函数
  const runProbeInVm = async code => {
    const expr = buildReadOnlyProbeExpression(code);
    const fakeDoc = {
      nodeType: 9,
      title: 'Test Page',
      cookie: 'secret=1',
      location: { href: 'https://example.test/p', origin: 'https://example.test', pathname: '/p' },
      defaultView: { fetch: () => 'LEAKED', localStorage: { secret: '1' } },
      querySelectorAll: () => [],
    };
    const sandbox = {
      document: fakeDoc,
      window: { fetch: () => 'LEAKED' },
      location: fakeDoc.location,
      fetch: () => 'LEAKED',
    };
    sandbox.globalThis = sandbox;
    return await vm.runInNewContext(expr, sandbox);
  };
  assert.equal(await runProbeInVm('40 + 2 // trailing comment'), 42);
  assert.deepEqual(Array.from(await runProbeInVm('[1, 2, 3].map(x => { return x * 2; })')), [2, 4, 6]);
  assert.equal(await runProbeInVm('function foo() { return 99; } foo();'), 99);
  assert.equal(await runProbeInVm('async () => await Promise.resolve("ok")'), 'ok');
  assert.throws(() => buildReadOnlyProbeExpression('document.cookie'), /READ_ONLY_PROBE_REJECTED/);
  assert.deepEqual(
    { ...(await runProbeInVm('({ win: typeof window, gt: typeof globalThis, fn: typeof Function, dv: document.defaultView, ck: document["coo"+"kie"] })')) },
    { win: 'undefined', gt: 'undefined', fn: 'undefined', dv: undefined, ck: '' },
  );

  // 2) sanitizeProbeOutput 按 UTF-8 字节安全截断并返回结构化对象
  const bigChinese = { data: '中文测试内容'.repeat(200) };
  const trunc = sanitizeProbeOutput(bigChinese, { maxBytes: 400 });
  assert.equal(trunc.truncated, true);
  assert.equal(typeof trunc.value, 'object');
  assert.equal(trunc.value.truncated, true);
  assert.equal(trunc.value.byteLength, trunc.bytes);
  assert.ok(Buffer.byteLength(trunc.value.preview, 'utf8') <= 400);
  assert.ok(!trunc.value.preview.includes('\uFFFD'), 'UTF-8 truncation must not produce replacement chars');

  // 3) executeReadOnlyProbe 回退 page.evaluate 触发超时
  const hangingPage = { evaluate: () => new Promise(() => {}) };
  await assert.rejects(
    executeReadOnlyProbe(hangingPage, '1 + 1', { timeoutMs: 200 }),
    err => err.code === 'PROBE_TIMEOUT',
  );

  // 4) browser-batch: 协议拦截、eval_action 注入拦截、tabStep.url 强校 http(s)、press 允许空格 ' ' 与 Control++
  assert.equal(browserBatchSteps.safeParse([{ op: 'tab', action: 'open', url: 'javascript:alert(1)' }]).success, false);
  assert.equal(browserBatchSteps.safeParse([{ op: 'tab', action: 'open', url: 'file:///etc/passwd' }]).success, false);
  assert.equal(browserBatchSteps.safeParse([{ op: 'press', key: ' ' }]).success, true);
  assert.equal(browserBatchSteps.safeParse([{ op: 'press', key: 'Control++' }]).success, true);
  assert.throws(() => validateEvalActionCode('location.href = "https://evil.test"'), /BATCH_EVAL_BLOCKED/);
  assert.throws(() => validateEvalActionCode('top.location = "https://evil.test"'), /BATCH_EVAL_BLOCKED/);

  // 5) SVGElement.click()（无 el.click）+ input[readonly] 允许 click + extract(attr="value") 屏蔽 password + press('Control++')
  class FakeBaseEl {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this._attrs = { ...attrs };
      this.id = attrs.id || '';
      this.type = attrs.type || '';
      this.value = attrs.value || '';
      this.isConnected = true;
      this.events = [];
    }
    getAttribute(n) { return this._attrs[n] ?? null; }
    matches(sel) {
      if (sel.includes(':disabled') && this._attrs.disabled) return true;
      if (sel.includes('[readonly]') && 'readonly' in this._attrs) return true;
      if (sel === 'input[type="file"]') return this.tagName === 'INPUT' && this.type === 'file';
      return false;
    }
    closest() { return null; }
    getClientRects() { return [{ width: 20, height: 20 }]; }
    getBoundingClientRect() { return { left: 10, top: 10, width: 20, height: 20, right: 30, bottom: 30 }; }
    scrollIntoView() {}
    focus() {}
    dispatchEvent(ev) { this.events.push(ev); return true; }
  }
  class FakeHTMLElement extends FakeBaseEl { click() { this.events.push({ type: 'native-click' }); } }
  class FakeSVGElement extends FakeBaseEl {} // 注意：SVGElement 没有 .click() 方法！
  class FakeInputElement extends FakeHTMLElement {}
  class FakeEv { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }

  const svgIcon = new FakeSVGElement('svg', { id: 'icon-close' });
  const roDate = new FakeInputElement('input', { id: 'date-picker', readonly: '', type: 'text' });
  const pwdInput = new FakeInputElement('input', { id: 'pwd', type: 'password', value: 'SuperSecret123' });

  const fakeWin = {
    HTMLElement: FakeHTMLElement,
    SVGElement: FakeSVGElement,
    HTMLInputElement: FakeInputElement,
    HTMLAnchorElement: class {},
    HTMLButtonElement: class {},
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    PointerEvent: FakeEv,
    MouseEvent: FakeEv,
    KeyboardEvent: FakeEv,
    Event: FakeEv,
    InputEvent: FakeEv,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    innerWidth: 1280,
    innerHeight: 800,
  };
  const fakeDoc = {
    documentElement: {},
    body: { innerText: 'hello' },
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '#icon-close') return [svgIcon];
      if (sel === '#date-picker') return [roDate];
      if (sel === '#pwd') return [pwdInput];
      return [];
    },
  };
  const domPage = {
    url: () => 'https://example.test/app',
    async evaluate(fn, arg) {
      return vm.runInNewContext(`(${fn.toString()})(arg)`, {
        arg,
        window: fakeWin,
        document: fakeDoc,
        location: { href: 'https://example.test/app', origin: 'https://example.test' },
        URL,
      });
    },
  };
  const svgAndRoRes = await runBrowserBatch(domPage, [
    { op: 'click', selector: '#icon-close' },
    { op: 'click', selector: '#date-picker' },
    { op: 'press', selector: '#date-picker', key: 'Control++' },
    { op: 'extract', selector: '#pwd', attr: 'value' },
  ], 'https://example.test/app', AbortSignal.timeout(3000), { allowCrossOrigin: true, allowedOrigins: ['https://*.example.test', 'https://example.test'] });
  assert.equal(svgAndRoRes.steps.length, 4);
  assert.ok(svgIcon.events.some(e => e.type === 'click'), 'SVGElement without .click() must receive MouseEvent("click")');
  assert.ok(roDate.events.some(e => e.type === 'native-click'), 'readonly input must allow click');
  const keydownEv = roDate.events.find(e => e.type === 'keydown');
  assert.equal(keydownEv.ctrlKey, true);
  assert.equal(keydownEv.key, '+');
  assert.equal(svgAndRoRes.steps[3].items[0].attr, '[REDACTED]', 'extract(attr="value") must redact password input');

  // 6) tab switch 允许跨域，仍在切换前阻止非网页协议。
  let switchedCalled = false;
  let tabUrl = 'file:///outside';
  const tabSession = {
    async listTabs() { return { tabs: [{ tabId: 99, url: tabUrl }] }; },
    async switchTab() { switchedCalled = true; return { tabId: 99, url: tabUrl }; },
  };
  await assert.rejects(
    runBrowserBatch({ url: () => 'https://example.test/app' }, [{ op: 'tab', action: 'switch', tabId: 99 }], 'https://example.test/app', AbortSignal.timeout(2000), { session: tabSession }),
    /BATCH_ORIGIN_CHANGED/,
  );
  assert.equal(switchedCalled, false);
  tabUrl = 'https://other.test/page';
  await runBrowserBatch({ url: () => tabUrl }, [{ op: 'tab', action: 'switch', tabId: 99 }], 'https://example.test/app', AbortSignal.timeout(2000), { session: tabSession });
  assert.equal(switchedCalled, true);
});

test('Group 5: ephemeral-tab-pool enforces TAB_POOL_FULL & transport-dead eviction; direct-tools Fail-Closed on sessionId+dryRun/probe/shield', async () => {
  // 1) ephemeral-tab-pool: 全忙抛 TAB_POOL_FULL + transport closed 淘汰
  const pool = createEphemeralTabPool({ defaultTtlMs: 60_000, maxSessions: 1 });
  let dead = false;
  let closedCount = 0;
  const s1 = { isTransportClosed: () => (dead ? 'ws_closed' : false), finish: async () => { closedCount += 1; return { status: 'closed' }; } };
  const s2 = { isTransportClosed: () => false, finish: async () => { closedCount += 1; return { status: 'closed' }; } };

  const r1 = await pool.register({ session: s1, selected: { name: 'p1' } });
  pool.checkout(r1.sessionId);
  await assert.rejects(
    pool.register({ session: s2, selected: { name: 'p1' } }),
    err => err.code === 'TAB_POOL_FULL',
  );
  await pool.release(r1.sessionId, { close: false });

  // 底层传输断连后 checkout 立即销毁并抛 TAB_SESSION_EXPIRED
  dead = true;
  assert.throws(() => pool.checkout(r1.sessionId), err => err.code === 'TAB_SESSION_EXPIRED');
  assert.equal(pool.has(r1.sessionId), false);
  await pool.closeAll();

  // 2) direct-tools: sessionId + dryRun / clearOriginStorage / readOnlyNetworkShield / probe 全部 Fail-Closed 拒绝
  const tools = new Map();
  const fakeServer = { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) };
  registerDirectBrowserTools({
    server: fakeServer,
    config: { browserProviders: [] },
    configFile: path.join(tmpdir(), 'aap-fake-local.json'),
    recoveryRoot: path.join(tmpdir(), 'aap-fake-recovery'),
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: z.url({ protocol: /^https?$/ }),
      mockRouteSchema: z.object({ urlPattern: z.string() }),
      viewportSchema: z.object({ width: z.number(), height: z.number() }),
      clipRectSchema: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
      colorSchemeSchema: z.enum(['light', 'dark']),
    },
    compactDiagnostics: d => d,
    summarizeDiagnosticsCounts: () => null,
  });

  const batchHandler = tools.get('browser_batch').handler;
  const extractHandler = tools.get('browser_extract').handler;
  const extra = { signal: new AbortController().signal };

  const resDryRunReuse = await batchHandler({
    sessionId: 'tab_existing123',
    dryRun: true,
    steps: [{ op: 'click', selector: '#save' }],
  }, extra);
  assert.equal(resDryRunReuse.isError, true);
  assert.equal(resDryRunReuse.structuredContent.code, 'SESSION_REUSE_OPTION_CONFLICT');

  const resProbeReuse = await extractHandler({
    sessionId: 'tab_existing123',
    probe: 'document.title',
  }, extra);
  assert.equal(resProbeReuse.isError, true);
  assert.equal(resProbeReuse.structuredContent.code, 'SESSION_REUSE_OPTION_CONFLICT');

  const resShieldReuse = await extractHandler({
    sessionId: 'tab_existing123',
    readOnlyNetworkShield: true,
  }, extra);
  assert.equal(resShieldReuse.isError, true);
  assert.equal(resShieldReuse.structuredContent.code, 'SESSION_REUSE_OPTION_CONFLICT');

  // 3) server.mjs 关键安全契约验证（isolated 禁止静默忽略 dryRun/mockRoutes/recordVideo/guideMode；dryRun 428 在 strictIncomplete 前出票据）
  const serverSrc = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');
  assert.match(serverSrc, /if \(!selected\)[\s\S]{0,600}INVALID_EXECUTION_SCOPE/);
  assert.match(serverSrc, /tryIssueDryRunApproval/);
  const earlyCheckIdx = serverSrc.indexOf('const rawDiagnosticsNow = dryRun');
  const strictIncompleteIdx = serverSrc.indexOf('const strictIncomplete =');
  assert.ok(earlyCheckIdx > 0 && strictIncompleteIdx > earlyCheckIdx, 'dryRun approval check must run BEFORE strictIncomplete throws');
});

test('Group 6: interactive-map preserves #feedback ID & redacts passwords; annotate supports iframe realm & offsets; frontend-audit fixes CLS/settings/rAF; platform parses nested blocked & Win Playwright Chrome', async () => {
  // 1) browser-interactive-map: 保留 #feedback / #facade，拦截随机 hex，过滤纯 readonly，屏蔽 password.value
  const makeNode = (tag, attrs = {}, extra = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    type: attrs.type || '',
    value: extra.value || '',
    innerText: extra.text || '',
    textContent: extra.text || '',
    isConnected: true,
    labels: [],
    parentElement: null,
    getAttribute: n => attrs[n] ?? null,
    hasAttribute: n => Object.hasOwn(attrs, n),
    matches: sel => (sel === '[readonly]' ? Object.hasOwn(attrs, 'readonly') : false),
    closest: () => null,
    getClientRects: () => [{ width: 80, height: 30 }],
    getBoundingClientRect: () => ({ width: 80, height: 30, left: 0, top: 0 }),
    getRootNode: () => fakeMapDoc,
  });
  const btnFeedback = makeNode('button', { id: 'feedback' }, { text: 'Feedback' });
  const btnFacade = makeNode('button', { id: 'facade' }, { text: 'Facade' });
  const roInput = makeNode('input', { id: 'ro-field', readonly: '' }, { value: 'Locked' });
  const pwdInput = makeNode('input', { id: 'pass-field', type: 'password' }, { value: 'TopSecret!' });
  const allMapNodes = [btnFeedback, btnFacade, roInput, pwdInput];
  const fakeMapDoc = {
    title: 'Map Test',
    querySelectorAll(sel) {
      if (sel === '#feedback') return [btnFeedback];
      if (sel === '#facade') return [btnFacade];
      if (sel === '#ro-field') return [roInput];
      if (sel === '#pass-field') return [pwdInput];
      if (sel === '*' || sel === 'iframe') return [];
      return allMapNodes;
    },
    getElementById: () => null,
  };
  const mapRes = vm.runInNewContext(`(${extractInteractiveMapInPage.toString()})({ includeReadOnly: false })`, {
    document: fakeMapDoc,
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    location: { href: 'https://example.test/map' },
    CSS: { escape: s => s },
  });
  assert.equal(mapRes.elements.find(e => e.name === 'Feedback')?.selector, '#feedback');
  assert.equal(mapRes.elements.find(e => e.name === 'Facade')?.selector, '#facade');
  assert.equal(mapRes.elements.some(e => e.selector === '#ro-field'), false, 'pure readonly control must be skipped when includeReadOnly=false');
  const pwdEntry = mapRes.elements.find(e => e.selector === '#pass-field');
  assert.ok(pwdEntry);
  assert.equal(pwdEntry.value, undefined, 'password value must never leak');
  assert.equal(JSON.stringify(pwdEntry).includes('TopSecret!'), false);

  // 2) annotate.mjs: 跨 Realm iframe 元素（非主文档 Element 实例）精准标注并累加 iframe offsetX/offsetY，且兼容标准 //button XPath 与 >>> Shadow DOM
  const createdOverlay = [];
  const makeStub = tag => ({
    tagName: tag.toUpperCase(),
    style: {},
    children: [],
    setAttribute() {},
    append(...ns) { this.children.push(...ns); },
    appendChild(n) { this.children.push(n); },
    remove() {},
  });
  const topWin = { innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0 };
  const iframeHostEl = {
    nodeType: 1,
    tagName: 'IFRAME',
    getBoundingClientRect: () => ({ left: 200, top: 150, width: 500, height: 400 }),
  };
  const childWin = { parent: topWin, frameElement: iframeHostEl };
  const childBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: { defaultView: childWin },
    getBoundingClientRect: () => ({ left: 30, top: 40, width: 100, height: 32 }),
  };
  const childDoc = {
    nodeType: 9,
    defaultView: childWin,
    evaluate: () => ({ singleNodeValue: childBtn }),
  };
  iframeHostEl.contentDocument = childDoc;
  const shadowBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: null,
    getBoundingClientRect: () => ({ left: 50, top: 60, width: 90, height: 28 }),
  };
  const topBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    ownerDocument: null,
    getBoundingClientRect: () => ({ left: 12, top: 24, width: 70, height: 24 }),
  };
  const shadowHost = { shadowRoot: { querySelectorAll: s => (s === '.inside' ? [shadowBtn] : []) } };
  const topDoc = {
    nodeType: 9,
    defaultView: topWin,
    documentElement: { scrollWidth: 1280, scrollHeight: 800, append() {} },
    body: { append(n) { createdOverlay.push(n); } },
    getElementById: () => null,
    createElement: makeStub,
    createElementNS: (_ns, tag) => makeStub(tag),
    querySelectorAll: s => (s === 'my-widget' ? [shadowHost] : []),
    querySelector: () => null,
    evaluate: xp => {
      if (xp === '/html[1]/body[1]/iframe[1]') return { singleNodeValue: iframeHostEl };
      if (xp === '//button[@id="ok"]') return { singleNodeValue: topBtn };
      return { singleNodeValue: null };
    },
  };
  shadowBtn.ownerDocument = topDoc;
  topBtn.ownerDocument = topDoc;
  const { placed } = vm.runInNewContext(`(${renderAnnotationsInPage.toString()})(payload)`, {
    payload: {
      containerId: ANNOTATE_CONTAINER_ID,
      styles: SEVERITY_STYLES,
      items: [
        { xpath: '/html[1]/body[1]/iframe[1]/html[1]/body[1]/button[1]', label: 'Iframe Btn', severity: 'bug' },
        { selector: 'my-widget >>> .inside', label: 'Shadow Btn', severity: 'info' },
        { xpath: '//button[@id="ok"]', label: 'Std XPath', severity: 'ok' },
      ],
    },
    window: topWin,
    document: topDoc,
    Element: class TopRealmElement {}, // 故意不让 childBtn instanceof TopRealmElement！
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
  });
  assert.equal(placed.length, 3);
  assert.equal(placed[0].rect.x, 230, 'iframe rect.x must add iframe left offset (200 + 30)');
  assert.equal(placed[0].rect.y, 190, 'iframe rect.y must add iframe top offset (150 + 40)');
  assert.equal(placed[1].rect.x, 50);
  assert.equal(placed[2].rect.x, 12);

  // 3) frontend-audit: 已登录设置页改密表单不误报 accessGate；Session Window CLS 首调即准；后台无 rAF 矩阵不挂死
  const settingsPw1 = {
    nodeType: 1, tagName: 'INPUT', type: 'password', name: 'current_password', id: 'cur-pw',
    getAttribute: n => (n === 'autocomplete' ? 'current-password' : null),
    closest: () => null, getRootNode: () => settingsDoc,
    getBoundingClientRect: () => ({ width: 200, height: 32 }),
  };
  const settingsPw2 = {
    nodeType: 1, tagName: 'INPUT', type: 'password', name: 'new_password', id: 'new-pw',
    getAttribute: n => (n === 'autocomplete' ? 'new-password' : null),
    closest: () => null, getRootNode: () => settingsDoc,
    getBoundingClientRect: () => ({ width: 200, height: 32 }),
  };
  const settingsDoc = {
    title: 'Account Security Settings',
    body: {
      querySelector: () => ({ innerText: 'Change Password' }),
      querySelectorAll: sel => (sel.includes('password') ? [settingsPw1, settingsPw2] : []),
    },
    querySelector: sel => (sel.includes('nav') ? { nodeType: 1 } : null),
    querySelectorAll: sel => (sel === 'input[type="password"]' ? [settingsPw1, settingsPw2] : []),
  };
  const telemetry = vm.runInNewContext(`(${capturePageStateTelemetryInPage.toString()})()`, {
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) },
    document: settingsDoc,
    location: { pathname: '/settings/security' },
    performance: {
      getEntriesByType: t => (t === 'layout-shift' ? [
        { startTime: 100, value: 0.05, hadRecentInput: false },
        { startTime: 400, value: 0.07, hadRecentInput: false },
        { startTime: 3000, value: 0.04, hadRecentInput: false },
      ] : []),
    },
    CSS: { escape: s => s },
  });
  assert.equal(telemetry.accessGate, null, 'logged-in change-password settings page must not false-trigger login gate');
  assert.equal(telemetry.layoutShift.cls, 0.12, 'Session Window CLS must pick max window (0.05 + 0.07 = 0.12) on first call');

  // 后台 Tab 无 rAF 触发时 runMultiEnvFrontendAudit 在 150ms 兜底返回不挂死
  const tStart = performance.now();
  const matrixPage = {
    sendCDP: async () => ({}),
    async evaluate(fn, arg) {
      if (fn === runFrontendAuditInPage) return { url: 'https://example.test/', viewport: { width: 390, height: 844 }, summary: {}, issues: {} };
      return vm.runInNewContext(`(${fn.toString()})(arg)`, {
        arg,
        document: { documentElement: { offsetHeight: 100 } },
        setTimeout,
        clearTimeout,
        requestAnimationFrame: () => {}, // 模拟后台标签页 rAF 永不回调
      });
    },
  };
  const mRes = await runMultiEnvFrontendAudit(matrixPage, { matrix: [{ label: 'mobile', viewport: { width: 390, height: 844 } }] });
  assert.equal(mRes.matrixResults.length, 1);
  assert.ok(performance.now() - tStart < 1500, 'rAF fallback timer must prevent background tab hang');

  // 4) platform.mjs: 扫描全部平衡 JSON、保留内层 completed:false/blocked、收紧 incompleteGateSignal、Win SystemRoot/Playwright Chrome
  const multiObj = parseBrowserTaskOutput('Context note {not json} then final: {"completed": true, "answer": "OK", "sources": ["https://a.test/"]}');
  assert.equal(multiObj.completed, true);
  assert.equal(multiObj.answer, 'OK');

  const nestedFail = parseBrowserTaskOutput(JSON.stringify({
    completed: true,
    answer: JSON.stringify({ completed: false, blocked: 'mfa', answer: 'Need OTP' }),
  }));
  assert.equal(nestedFail.completed, false);
  assert.equal(nestedFail.blocked, 'mfa');

  const benignIncomplete = parseBrowserTaskOutput(JSON.stringify({
    completed: false,
    answer: 'Could not find the SSO login documentation article on this wiki.',
  }));
  assert.equal(benignIncomplete.blocked, undefined, 'mentioning "SSO login" without blocking cue must not trigger blocked');

  const customWinEnv = buildBaseEnv({ SystemRoot: 'D:\\Windows', Path: 'D:\\Bin' }, 'win32');
  assert.equal(customWinEnv.ComSpec, 'D:\\Windows\\System32\\cmd.exe');
  assert.equal(customWinEnv.Path, 'D:\\Windows\\System32;D:\\Bin');

  const pwWinChrome = resolveDefaultChrome(
    'win32',
    p => p === 'C:\\Users\\dev\\AppData\\Local\\ms-playwright\\chromium-1240\\chrome-win64\\chrome.exe',
    { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', ProgramFiles: 'D:\\Program Files' },
    'C:\\Users\\dev',
    () => ['chromium-1240'],
  );
  assert.equal(pwWinChrome, 'C:\\Users\\dev\\AppData\\Local\\ms-playwright\\chromium-1240\\chrome-win64\\chrome.exe');

  // compactSnapshot 保留包裹可点击图标 image 的 [id] div 容器，并修复 firstChildIndent 重置
  const imgCardTree = [
    '[0-1] RootWebArea: App',
    '  [0-2] div',
    '    [0-3] image: Close Icon',
  ].join('\n');
  const compactImg = compactSnapshot(imgCardTree);
  assert.match(compactImg, /\[0-2\] div/);
  assert.match(compactImg, /\[0-3\] image: Close Icon/);
});

test('Group 2B: browser-agent-loop preserves state_stagnation across query/screenshot & nudges prose mentioning "completed":; paired-browser deduplicates lateReplies & flushes side events on keys', async t => {
  // 1) browser-agent-loop: 穿插 query（无 URL 快照）不得重置 recentStateHashes；正文提及 "completed": 仍触发 JSON finalize 补推
  const mcpServer = new McpServer({ name: 'test-loop-audit', version: '1.0.0' });
  mcpServer.registerTool('run', { description: 'run', inputSchema: { actions: z.array(z.any()).optional() } }, async () => ({
    content: [{ type: 'text', text: 'Executed 1/1 action(s).\nURL: https://example.test/stuck\n\n[0-1] button Same' }],
  }));
  mcpServer.registerTool('query', { description: 'query', inputSchema: { probe: z.string().optional() } }, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ value: 'ok' }) }],
  }));

  const seenBodies = [];
  let reqIndex = 0;
  const gateway = createServer(async (req, res) => {
    const body = JSON.parse(await new Response(req).text());
    seenBodies.push(body);
    reqIndex += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (blocks, stopReason = 'end_turn') => {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10 } } })}\n\n`);
      blocks.forEach((block, index) => {
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index, content_block: block })}\n\n`);
      });
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 10 } })}\n\n`);
      res.end();
    };
    // 轮次 1,2: run(相同快照); 轮次 3: query(无快照); 轮次 4,5: run(相同快照 -> 累计 4 次同哈希触发 state_stagnation)
    if (reqIndex === 1) return emit([{ type: 'tool_use', id: 'c1', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-1' }] } }], 'tool_use');
    if (reqIndex === 2) return emit([{ type: 'tool_use', id: 'c2', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-2' }] } }], 'tool_use');
    if (reqIndex === 3) return emit([{ type: 'tool_use', id: 'c3', name: 'mcp__stagehand__query', input: { probe: '1' } }], 'tool_use');
    if (reqIndex === 4) return emit([{ type: 'tool_use', id: 'c4', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-3' }] } }], 'tool_use');
    if (reqIndex === 5) return emit([{ type: 'tool_use', id: 'c5', name: 'mcp__stagehand__run', input: { actions: [{ op: 'click', id: '0-4' }] } }], 'tool_use');
    // 轮次 6: 正文提到 "completed": true 但并非合法 JSON 对象 -> 应触发终态 JSON 补推
    if (reqIndex === 6) return emit([{ type: 'text', text: 'Draft notes: field "completed": true should be set after check.' }], 'end_turn');
    return emit([{ type: 'text', text: '{"completed":true,"answer":"done","sources":["https://example.test/stuck"]}' }], 'end_turn');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  const outcome = await runInProcessBrowserAgent({
    mcpServer,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1/messages`,
    authToken: 'tok',
    model: 'test-model',
    systemPrompt: 'sys',
    initialPrompt: 'go',
    allowedTools: ['mcp__stagehand__run', 'mcp__stagehand__query'],
    maxTurns: 10,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(outcome.subtype, 'success');
  assert.equal(outcome.requests, 7, 'prose mentioning "completed": must still trigger one JSON finalize nudge');
  // 第 6 次请求收到的最后一条 user 消息中应包含 state_stagnation 的 LOOP GUARD 提示
  const req6Messages = seenBodies[5].messages;
  const lastToolUserMsg = req6Messages[req6Messages.length - 1];
  const toolText = JSON.stringify(lastToolUserMsg);
  assert.match(toolText, /Page state has not changed across the last 4 turns/, 'interleaving query must NOT clear recentStateHashes');
  // 第 7 次请求应收到 Emit ONLY the final compact JSON object 补推
  const req7LastMsg = seenBodies[6].messages[seenBodies[6].messages.length - 1];
  assert.match(JSON.stringify(req7LastMsg), /Emit ONLY the final compact JSON object/);

  // 2) paired-browser: lateReplies 游标去重 + 纯 keys(Enter) 路径刷新 sideEvents
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('stagehand-paired-browser.mjs')) {
        const source = 'export async function connectStagehandNative(config) { return config.testSession; }';
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { createStagehandPairedBrowser } = await import('./stagehand-paired-browser.mjs?audit-test=1');
  hooks.deregister();

  const origin = 'http://127.0.0.1:9755';
  const lateReplies = [{ method: 'Input.dispatchMouseEvent', ok: true }];
  const dialogs = [];
  let keyPressed = '';
  const pairedPage = {
    url: () => origin + '/form',
    goto: async () => ({ status: 200 }),
    waitForLoadState: async () => {},
    keyPress: async k => {
      keyPressed = k;
      dialogs.push({ type: 'alert', message: 'Form submitted via Enter', action: 'accept' });
    },
    evaluate: async fn => {
      if (typeof fn === 'string') return { currentUrl: origin + '/form', readyState: 'complete', hasMainContent: true };
      if (fn.name === 'browserTargetIdentity') return {};
      if (String(fn).includes('location.href')) return origin + '/form';
      return { ok: true };
    },
    snapshot: async () => ({ xpathMap: {}, urlMap: {}, formattedTree: '[0-1] textbox Search' }),
    sendCDP: async () => ({}),
  };
  const pairedTask = createStagehandPairedBrowser({
    origins: [origin],
    startUrl: origin + '/form',
    testSession: {
      page: pairedPage,
      getDiagnostics: async () => ({ lateReplies: [...lateReplies], dialogs: [...dialogs] }),
      finish: async () => ({ status: 'closed' }),
    },
  }, AbortSignal.timeout(5000));
  const pairedClient = new Client({ name: 'paired-audit-test', version: '1.0.0' });
  const [cPort, sPort] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await pairedTask.finish(true); await pairedClient.close(); await pairedTask.server.close(); });
  await pairedTask.server.connect(sPort);
  await pairedClient.connect(cPort);

  // 第一次 run(keys Enter): 刷新 lateReplies 与 dialog 边事件；第二次 run(keys Tab): 同一条 lateReply 已被游标消费，不再重复打印
  const keyRes1 = await pairedClient.callTool({ name: 'run', arguments: { actions: [{ op: 'keys', keys: ['Enter'] }] } });
  assert.equal(keyPressed, 'Enter');
  assert.match(keyRes1.content[0].text, /Input\.dispatchMouseEvent/, 'first run should surface new lateReplies');
  assert.match(keyRes1.content[0].text, /Form submitted via Enter/, 'keys Enter path must flush recent dialog side events');

  const keyRes2 = await pairedClient.callTool({ name: 'run', arguments: { actions: [{ op: 'keys', keys: ['Tab'] }] } });
  assert.equal(keyPressed, 'Tab');
  assert.doesNotMatch(keyRes2.content[0].text, /Input\.dispatchMouseEvent/, 'second run must not re-print already seen lateReplies');

  // 3) stagehand-native-host: networkObservation.observed 遵循 networkEnabled & unmonitoredChildTabs，且 requestTimings 存在 30s TTL 清理
  const hostSrc = await readFile(new URL('./stagehand-native-host.mjs', import.meta.url), 'utf8');
  assert.match(hostSrc, /const networkObserved = Boolean\(task\.networkEnabled\)\s*&&\s*\(!task\.unmonitoredChildTabs \|\| task\.unmonitoredChildTabs\.size === 0\)/);
  assert.match(hostSrc, /observed:\s*networkObserved/);
  assert.match(hostSrc, /function pruneRequestTimings\(map, now = Date\.now\(\), ttlMs = 30_000\)/);
});

test('Group 4B: browser-batch deep semantic (>8 wrapper divs), visibility filter, shadow wait(text), upload Runtime.releaseObject; readonly-probe table/ARIA helpers', async () => {
  // 1) resolveBySemantic 穿透 10 层祖先 div + resolveLocatorPair 过滤隐藏元素避免误报 ambiguous + wait(text) 穿透 Shadow DOM + upload finally 调 Runtime.releaseObject
  class MockEl {
    constructor(tag, { id = '', text = '', visible = true, children = [], shadowRoot = null, attrs = {} } = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.innerText = text;
      this.textContent = text;
      this._visible = visible;
      this._children = children;
      this.shadowRoot = shadowRoot;
      this._attrs = attrs;
      this.isConnected = true;
      this.events = [];
      for (const c of children) c.parentElement = this;
    }
    getAttribute(n) { return this._attrs[n] ?? null; }
    contains(other) {
      if (other === this) return true;
      return this._children.some(c => c.contains(other));
    }
    matches(sel) {
      if (sel.includes('button') && this.tagName === 'BUTTON') return true;
      return false;
    }
    closest() { return null; }
    getClientRects() { return this._visible ? [{ width: 60, height: 24 }] : []; }
    getBoundingClientRect() { return this._visible ? { left: 10, top: 10, width: 60, height: 24, right: 70, bottom: 34 } : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
    scrollIntoView() {}
    focus() {}
    click() { this.events.push('click'); }
    dispatchEvent(ev) { this.events.push(ev.type); return true; }
  }
  // 构造 10 层嵌套 div 包裹同一个 "Checkout" 按钮
  const deepBtn = new MockEl('button', { id: 'deep-checkout', text: 'Checkout Now', visible: true });
  let cur = deepBtn;
  const allDeep = [deepBtn];
  for (let i = 0; i < 10; i += 1) {
    cur = new MockEl('div', { text: 'Checkout Now', visible: true, children: [cur] });
    allDeep.unshift(cur); // 祖先排在前面，故意测试旧代码 >= 8 就提前 break 的缺陷
  }
  const hiddenDup = new MockEl('button', { id: 'dup-hidden', text: 'Save', visible: false });
  const visibleDup = new MockEl('button', { id: 'dup-visible', text: 'Save', visible: true });
  const shadowTextHost = new MockEl('my-banner', {
    text: '',
    shadowRoot: {
      textContent: 'Shadow Ready Banner',
      querySelectorAll: () => [],
    },
  });

  const mockWin = {
    HTMLElement: MockEl,
    SVGElement: class {},
    HTMLInputElement: class {},
    HTMLAnchorElement: class {},
    HTMLButtonElement: MockEl,
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    PointerEvent: class { constructor(t) { this.type = t; } },
    MouseEvent: class { constructor(t) { this.type = t; } },
    KeyboardEvent: class { constructor(t) { this.type = t; } },
    Event: class { constructor(t) { this.type = t; } },
    InputEvent: class { constructor(t) { this.type = t; } },
    getComputedStyle: el => ({ display: el._visible ? 'block' : 'none', visibility: el._visible ? 'visible' : 'hidden', opacity: el._visible ? '1' : '0' }),
    innerWidth: 1280,
    innerHeight: 800,
  };
  const mockDoc = {
    documentElement: { innerText: 'Checkout Now Save' },
    body: { innerText: 'Checkout Now Save' },
    defaultView: mockWin,
    elementFromPoint: () => visibleDup,
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '.dup-save') return [hiddenDup, visibleDup];
      if (sel === '*') return [...allDeep, shadowTextHost];
      if (sel.includes('button')) return [...allDeep, hiddenDup, visibleDup];
      return [];
    },
  };
  hiddenDup.ownerDocument = mockDoc;
  visibleDup.ownerDocument = mockDoc;
  const releasedObjectIds = [];
  const batchPage = {
    url: () => 'https://example.test/cart',
    async evaluate(fn, arg) {
      return vm.runInNewContext(`(${fn.toString()})(arg)`, {
        arg,
        window: mockWin,
        document: mockDoc,
        location: { href: 'https://example.test/cart', origin: 'https://example.test' },
        URL,
      });
    },
    async sendCDP(method, params) {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'obj-file-1' } };
      if (method === 'DOM.setFileInputFiles') throw new Error('Simulated CDP upload error');
      if (method === 'Runtime.releaseObject') {
        releasedObjectIds.push(params.objectId);
        return {};
      }
      return {};
    },
  };

  const res = await runBrowserBatch(batchPage, [
    { op: 'click', target: { text: 'Checkout Now' } },
    { op: 'click', selector: '.dup-save' },
    { op: 'wait', text: 'Shadow Ready Banner', timeoutMs: 1000 },
  ], 'https://example.test/cart', AbortSignal.timeout(3000));
  assert.equal(res.steps.length, 3);
  assert.ok(deepBtn.events.includes('click'), 'resolveBySemantic must reach deep button nested >8 divs');
  assert.ok(visibleDup.events.includes('click'), 'resolveLocatorPair must pick single visible match over hidden duplicate');
  assert.equal(hiddenDup.events.length, 0);

  // upload 失败时也在 finally 中释放 Runtime.releaseObject
  const tmpFile = path.join(tmpdir(), `aap-upload-test-${Date.now()}.txt`);
  await writeFile(tmpFile, 'hello', 'utf8');
  try {
    await assert.rejects(
      runBrowserBatch(batchPage, [{ op: 'upload', selector: '#f', files: [tmpFile] }], 'https://example.test/cart', AbortSignal.timeout(3000)),
      /Simulated CDP upload error/,
    );
    assert.deepEqual(releasedObjectIds, ['obj-file-1'], 'upload must always release CDP objectId in finally');
  } finally {
    await rm(tmpFile, { force: true });
  }

  // 2) readonly-probe helpers.table(): 仅收集属于当前表的行（忽略嵌套子表 tr），且支持 ARIA role="table"
  const outerTable = { nodeType: 1, tagName: 'TABLE', getAttribute: () => null };
  const innerTable = { nodeType: 1, tagName: 'TABLE', getAttribute: () => null };
  const makeCell = (txt, tag = 'TD', ownerRow = null) => ({
    tagName: tag,
    innerText: txt,
    textContent: txt,
    closest: sel => (sel === 'tr' || sel === '[role="row"]' ? ownerRow : null),
  });
  const makeTr = (cellSpecs, ownerTable) => {
    const tr = {
      parentElement: null,
      closest: sel => (sel === 'table' ? ownerTable : null),
    };
    const cells = cellSpecs.map(([txt, tag]) => makeCell(txt, tag, tr));
    tr.querySelectorAll = () => cells;
    return tr;
  };
  const trOuterHeader = makeTr([['Name', 'TH'], ['Price', 'TH']], outerTable);
  const trInnerNested = makeTr([['NestedKey', 'TD'], ['NestedVal', 'TD']], innerTable);
  const trOuterRow = makeTr([['Widget', 'TD'], ['$9', 'TD']], outerTable);
  outerTable.querySelectorAll = sel => (sel === 'tr' ? [trOuterHeader, trInnerNested, trOuterRow] : []);

  const ariaGrid = {
    nodeType: 1,
    tagName: 'DIV',
    getAttribute: n => (n === 'role' ? 'grid' : null),
  };
  const ariaHeaderRow = {
    closest: () => ariaGrid,
    querySelectorAll: sel => (sel.includes('columnheader')
      ? [makeCell('ColA', 'DIV', ariaHeaderRow), makeCell('ColB', 'DIV', ariaHeaderRow)]
      : []),
  };
  const ariaDataRow = {
    closest: () => ariaGrid,
    querySelectorAll: sel => (sel.includes('columnheader') && !sel.includes('cell')
      ? []
      : [makeCell('v1', 'DIV', ariaDataRow), makeCell('v2', 'DIV', ariaDataRow)]),
  };
  ariaGrid.querySelectorAll = sel => (sel.includes('row') ? [ariaHeaderRow, ariaDataRow] : []);

  const tableDoc = {
    nodeType: 9,
    title: 'Tables',
    cookie: '',
    location: { href: 'https://example.test/t', origin: 'https://example.test', pathname: '/t' },
    querySelectorAll: sel => {
      if (sel === '#outer') return [outerTable];
      if (sel === '#aria') return [ariaGrid];
      return [];
    },
  };
  const tableProbeExpr = buildReadOnlyProbeExpression('({ html: helpers.table("#outer"), aria: helpers.table("#aria") })');
  const tableOut = await vm.runInNewContext(tableProbeExpr, {
    document: tableDoc,
    window: {},
    location: tableDoc.location,
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(tableOut.html)),
    { headers: ['Name', 'Price'], totalRows: 1, rows: [{ Name: 'Widget', Price: '$9' }] },
    'nested inner table rows must be excluded',
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(tableOut.aria)),
    { headers: ['ColA', 'ColB'], totalRows: 1, rows: [{ ColA: 'v1', ColB: 'v2' }] },
    'ARIA role=grid must be parsed by helpers.table',
  );
});

test('Group 5B: direct-tools browser_batch({ dryRun: true }) returns approval_required even after post-intercept error; browser_extract preserves custom selector label keys', async t => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'aap-direct-audit-'));
  const prevDataDir = process.env.AAP_DATA_DIR;
  const prevStateDb = process.env.AAP_STATE_DB;
  process.env.AAP_DATA_DIR = tempRoot;
  process.env.AAP_STATE_DB = path.join(tempRoot, 'state', 'aap.db');
  t.after(async () => {
    if (prevDataDir === undefined) delete process.env.AAP_DATA_DIR;
    else process.env.AAP_DATA_DIR = prevDataDir;
    if (prevStateDb === undefined) delete process.env.AAP_STATE_DB;
    else process.env.AAP_STATE_DB = prevStateDb;
    await rm(tempRoot, { recursive: true, force: true });
  });

  let mockMode = 'dryrun';
  const sessionHolder = {
    makeSession() {
      const currentUrl = 'https://shop.test/checkout';
      return {
        page: {
          url: () => currentUrl,
          goto: async () => ({ status: 200 }),
          waitForLoadState: async () => {},
          evaluate: async (fn, arg) => {
            if (typeof fn === 'string') return { currentUrl, readyState: 'complete', hasMainContent: true };
            if (fn.name === 'capturePageStateTelemetryInPage') return { alerts: [], dialogs: [], accessGate: null };
            if (fn.name === 'controlInPage') return { seq: 0, stamp: 1, busy: false };
            if (mockMode === 'dryrun' || mockMode === 'authorized_write') {
              // 模拟点击提交触发 428 后，紧接着的 wait 步骤超时失败；authorized_write 批准放行后 wait 成功
              if (arg?.op === 'click') return 'ok';
              const stepOp = arg?.step?.op;
              if (stepOp === 'click') return { status: 'ok', matchedBy: 'selector' };
              if (stepOp === 'wait') return mockMode === 'dryrun' ? { status: 'missing' } : { status: 'ok' };
              return { status: 'ok' };
            }
            // browser_extract 模式：执行真实回调逻辑验证 selectorEntries 键名映射
            const mockEl = text => ({
              nodeType: 1,
              tagName: 'SPAN',
              innerText: text,
              textContent: text,
              getAttribute: () => null,
            });
            const doc = {
              title: 'Product Page',
              body: { innerText: '$49 In Stock', querySelectorAll: () => [] },
              querySelector: () => null,
              querySelectorAll: sel => {
                if (sel === '.price') return [mockEl('$49')];
                if (sel === '.stock') return [mockEl('In Stock')];
                return [];
              },
            };
            return vm.runInNewContext(`(${fn.toString()})(arg)`, {
              arg,
              document: doc,
              location: { href: currentUrl },
            });
          },
          sendCDP: async () => ({}),
        },
        getDiagnostics: async () => ({
          capturedRequests: mockMode === 'dryrun'
            ? [{
                method: 'POST',
                url: 'https://shop.test/api/orders',
                status: 428,
                headers: { 'content-type': 'application/json' },
                responseHeaders: { 'x-aap-dry-run': '1' },
                postData: '{"item":"book","amount":49,"timestamp":1700000001}',
              }]
            : [],
        }),
        finish: async () => ({ status: 'closed' }),
      };
    },
  };

  const seenConnectOpts = [];
  globalThis.__aapAuditMockSessionFactory = opts => {
    seenConnectOpts.push(opts);
    return sessionHolder.makeSession();
  };
  t.after(() => { delete globalThis.__aapAuditMockSessionFactory; });

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './stagehand-native-client.mjs' && context.parentURL?.includes('direct-tools.mjs')) {
        const source = [
          'export async function probeNativeProvider() { return { reachable: true }; }',
          'export async function notifyNativeProviderHeaderSync() { return { synced: false, reason: "mock" }; }',
          'export async function listNativeBrowserTabs() { return { ok: true, provider: "paired-test", focusedWindowId: 1, tabs: [] }; }',
          'export async function connectStagehandNative(opts) { return globalThis.__aapAuditMockSessionFactory(opts); }',
        ].join('\n');
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { registerDirectBrowserTools: registerHookedDirectTools } = await import('./direct-tools.mjs?audit-dryrun=1');
  hooks.deregister();

  const tools = new Map();
  const fakeServer = { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) };
  registerHookedDirectTools({
    server: fakeServer,
    config: {
      browserProviders: [{ name: 'paired-test', transport: 'stagehand-native', default: true, enabled: true, origins: ['https://shop.test'] }],
    },
    configFile: path.join(tempRoot, 'local.json'),
    recoveryRoot: path.join(tempRoot, 'recovery'),
    tasks: { signal: new AbortController().signal },
    schemas: {
      startUrl: z.url({ protocol: /^https?$/ }),
      mockRouteSchema: z.object({ urlPattern: z.string() }),
      viewportSchema: z.object({ width: z.number(), height: z.number() }),
      clipRectSchema: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
      colorSchemeSchema: z.enum(['light', 'dark']),
    },
    compactDiagnostics: d => d,
    summarizeDiagnosticsCounts: () => null,
  });

  // 1) dryRun=true: 发生 428 拦截后即使后续 wait 超时抛错，依然签发 approval_required 票据
  mockMode = 'dryrun';
  const batchRes = await tools.get('browser_batch').handler({
    startUrl: 'https://shop.test/checkout',
    dryRun: true,
    steps: [
      { op: 'click', selector: '#submit' },
      { op: 'wait', selector: '#never-appears-after-428', timeoutMs: 300 },
    ],
  }, { signal: new AbortController().signal });
  assert.equal(batchRes.isError, undefined, 'dryRun intercept must return approval_required rather than error');
  assert.equal(batchRes.structuredContent.status, 'approval_required');
  assert.ok(batchRes.structuredContent.approvalId, 'must issue approvalId ticket');
  assert.equal(batchRes.structuredContent.interceptedRequests.length, 1);
  assert.equal(batchRes.structuredContent.interceptedRequests[0].pathname, '/api/orders');
  assert.ok(batchRes.structuredContent.postInterceptBatchError, 'should record postInterceptBatchError while still issuing ticket');
  assert.equal(batchRes.structuredContent.grantScope?.allowedWrites?.length, 1, 'dryRun must persist exact point grantScope');
  assert.deepEqual(batchRes.structuredContent.grantScope.allowedWrites[0].bodyKeys, ['amount', 'item']);
  assert.match(batchRes.structuredContent.grantScope.allowedWrites[0].businessValueDigest, /^bv_[a-f0-9]{24}$/);

  // 1b) 批准 dryRun 票据后重入 browser_batch：自动挂载 Authorized Write-Gate 协议写锁（而非裸奔）
  const { openStateKernel } = await import('../shared/state-kernel.mjs');
  const k = openStateKernel({ env: process.env });
  try {
    assert.equal(k.decideApproval(batchRes.structuredContent.approvalId, 'approve_once', { actor: 'human_cli' }).ok, true);
  } finally {
    k.close();
  }
  mockMode = 'authorized_write';
  const resumedRes = await tools.get('browser_batch').handler({
    startUrl: 'https://shop.test/checkout',
    operationId: batchRes.structuredContent.operationId,
    approvalId: batchRes.structuredContent.approvalId,
    steps: [
      { op: 'click', selector: '#submit' },
      { op: 'wait', selector: '#never-appears-after-428', timeoutMs: 300 },
    ],
  }, { signal: new AbortController().signal });
  assert.equal(resumedRes.isError, undefined, 'approved point execution should succeed');
  assert.equal(resumedRes.structuredContent.authorizedWriteGate?.enforced, true);
  const lastOpts = seenConnectOpts.at(-1);
  assert.ok(Array.isArray(lastOpts?.mockRoutes) && lastOpts.mockRoutes.length === 4, 'must attach 4-method Authorized Write-Gate routes');
  assert.equal(lastOpts.mockRoutes[0].headers['x-aap-scope-violation'], '1');

  // 2) browser_extract: selectors 对象映射保留自定义 label 键名
  mockMode = 'extract';
  const extractRes = await tools.get('browser_extract').handler({
    startUrl: 'https://shop.test/checkout',
    selectors: { priceCard: '.price', stockBadge: '.stock' },
  }, { signal: new AbortController().signal });
  assert.equal(extractRes.isError, undefined);
  const plainMatches = JSON.parse(JSON.stringify(extractRes.structuredContent.matches));
  assert.deepEqual(plainMatches.priceCard, [{ tag: 'span', text: '$49' }]);
  assert.deepEqual(plainMatches.stockBadge, [{ tag: 'span', text: 'In Stock' }]);
});

test('Group 6B: frontend-audit uses [data-test=...] accurately, exempts horizontal scroll containers from viewport-right, and infers spacing grid without hardcoded %4 false positives', () => {
  const makeAuditEl = ({ tag, attrs = {}, rect, style = {}, scrollWidth, clientWidth, scrollHeight, clientHeight, parent = null, text = '' }) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      className: attrs.class || '',
      innerText: text,
      textContent: text,
      childNodes: text ? [{ nodeType: 3, textContent: text }] : [],
      children: [],
      parentElement: parent,
      scrollWidth: scrollWidth ?? rect.width,
      clientWidth: clientWidth ?? rect.width,
      scrollHeight: scrollHeight ?? rect.height,
      clientHeight: clientHeight ?? rect.height,
      getAttribute: n => attrs[n] ?? null,
      hasAttribute: n => Object.hasOwn(attrs, n),
      matches: () => false,
      closest: () => null,
      getBoundingClientRect: () => rect,
      _style: {
        display: 'block',
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        overflowX: 'visible',
        overflowY: 'visible',
        color: 'rgb(17, 17, 17)',
        backgroundColor: 'rgb(255, 255, 255)',
        fontFamily: 'Inter, sans-serif',
        fontSize: '16px',
        lineHeight: '24px',
        fontWeight: '400',
        borderRadius: '0px',
        paddingTop: '10px',
        paddingRight: '15px',
        paddingBottom: '10px',
        paddingLeft: '15px',
        gap: '0px',
        zIndex: 'auto',
        pointerEvents: 'auto',
        ...style,
      },
    };
    if (parent) parent.children.push(el);
    return el;
  };

  // 1) 水平滚动容器内的卡片超出视口右侧不应报 viewport-right
  const hScroller = makeAuditEl({
    tag: 'div',
    attrs: { 'data-test': 'carousel' },
    rect: { left: 0, top: 20, width: 390, height: 120, right: 390, bottom: 140 },
    style: { overflowX: 'auto' },
    scrollWidth: 900,
    clientWidth: 390,
  });
  const cardInScroller = makeAuditEl({
    tag: 'div',
    attrs: { 'data-test': 'card-wide' },
    rect: { left: 260, top: 25, width: 220, height: 80, right: 480, bottom: 105 },
    parent: hScroller,
    text: 'Card',
  });
  // 2) 非滚筒容器、直接超出视口的 data-test 元素应报 viewport-right 且选择器是 [data-test="hero-cta"]（而非错误拼成 data-testid）
  const overflowBtn = makeAuditEl({
    tag: 'button',
    attrs: { 'data-test': 'hero-cta' },
    rect: { left: 300, top: 200, width: 150, height: 44, right: 450, bottom: 244 },
    text: 'Buy Now',
  });
  // 3) 多个采用 5px 网格体系（10px / 15px / 20px / 25px）的卡片不应被硬编码 % 4 !== 0 误报
  const gridCards = Array.from({ length: 6 }, (_, i) => makeAuditEl({
    tag: 'section',
    attrs: { id: `grid-card-${i}` },
    rect: { left: 10, top: 260 + i * 60, width: 300, height: 50, right: 310, bottom: 310 + i * 60 },
    style: { paddingTop: '10px', paddingRight: '15px', paddingBottom: '10px', paddingLeft: '15px' },
    text: `Item ${i}`,
  }));

  const allNodes = [hScroller, cardInScroller, overflowBtn, ...gridCards];
  const bodyEl = {
    nodeType: 1,
    tagName: 'BODY',
    scrollWidth: 390,
    clientWidth: 390,
    children: [hScroller, overflowBtn, ...gridCards],
    getAttribute: () => null,
    hasAttribute: () => false,
    querySelectorAll: () => allNodes,
  };
  hScroller.parentElement = bodyEl;
  overflowBtn.parentElement = bodyEl;
  for (const gc of gridCards) gc.parentElement = bodyEl;
  const fakeDoc = {
    title: 'Audit Grid Test',
    documentElement: { nodeType: 1, tagName: 'HTML', scrollWidth: 390, clientWidth: 390, scrollHeight: 800, clientHeight: 800, offsetHeight: 800 },
    body: bodyEl,
    fonts: { status: 'loaded', size: 0, [Symbol.iterator]: function* () {} },
    querySelectorAll: () => allNodes,
    elementFromPoint: () => overflowBtn,
    createElement: () => ({ getContext: () => null }),
  };

  const report = vm.runInNewContext(`(${runFrontendAuditInPage.toString()})({ includeMetrics: true })`, {
    document: fakeDoc,
    window: {
      innerWidth: 390,
      innerHeight: 844,
      devicePixelRatio: 1,
      getComputedStyle: el => el._style || { display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(17, 17, 17)', paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px', gap: '0px' },
      matchMedia: () => ({ matches: false }),
    },
    location: { href: 'https://example.test/audit' },
    CSS: { escape: s => s },
    performance: { getEntriesByType: () => [] },
    Node: { TEXT_NODE: 3 },
  });

  const overflowIssues = report.issues.overflowNodes || [];
  assert.ok(overflowIssues.some(i => i.selector === 'button[data-test="hero-cta"]'), 'data-test element must emit button[data-test="..."] selector');
  assert.equal(overflowIssues.some(i => i.selector.includes('card-wide')), false, 'element inside horizontal scroller must be exempted from viewport-right');
  assert.equal(report.summary.offGridSpacingCount, 0, 'consistent 5px-grid page (10px/15px paddings) must not trigger false % 4 !== 0 spacing warnings');
});

test('Wave 2 corner-case audit: dryRun ledger isolation, probe WeakMap & getComputedStyle, eval_action ownerDocument guard, javascript: link, semantic batch clicks, readonly pool shield', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-wave2-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. browser_task dryRun:true + operation.id must NOT mark operation applied in SQLite ledger
  const { runCheckedBrowserTask } = await import('./browser-task-execution.mjs');
  const { openStateKernel } = await import('../shared/state-kernel.mjs');
  const dbPath = path.join(dir, 'state', 'aap.db');
  const dryRes = await runCheckedBrowserTask(
    dir,
    async () => {
      const payload = { status: 'approval_required', dryRun: true, operationId: 'op-dry-iso-1', approvalId: 'apr_123' };
      return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
    },
    { startUrl: 'https://example.test/checkout', goal: 'Submit order', dryRun: true, operation: { id: 'op-dry-iso-1' } },
    AbortSignal.timeout(5000),
    {},
    { env: { ...process.env, AAP_DATA_DIR: dir }, dbPath },
  );
  assert.equal(dryRes.isError, undefined);
  assert.equal(dryRes.structuredContent.status, 'approval_required');
  const kernel = openStateKernel({ dbPath });
  try {
    assert.equal(kernel.getOperation('op-dry-iso-1'), null, 'dryRun must never pollute operations ledger');
  } finally {
    kernel.close();
  }

  // 2. readonly-probe blocks __aap_raw escape AND supports getComputedStyle(proxyEl)
  const rawEl = {
    nodeType: 1,
    tagName: 'DIV',
    innerText: 'hello',
    textContent: 'hello',
    setAttribute() { throw new Error('MUTATED'); },
  };
  const fakeDoc = {
    title: 'Probe',
    cookie: 'sid=secret',
    location: { href: 'https://example.test/', origin: 'https://example.test', pathname: '/', search: '', hash: '' },
    querySelector: () => rawEl,
    querySelectorAll: () => [rawEl],
    defaultView: {
      getComputedStyle(el) {
        if (el !== rawEl) throw new TypeError("parameter 1 is not of type 'Element'");
        return { display: 'flex' };
      },
    },
  };
  rawEl.ownerDocument = fakeDoc;
  const probeExpr = buildReadOnlyProbeExpression('() => { const el = document.querySelector("div"); return { raw: el.__aap_raw, display: getComputedStyle(el).display }; }');
  const probeOut = await vm.runInNewContext(probeExpr, { document: fakeDoc, location: fakeDoc.location, getComputedStyle: fakeDoc.defaultView.getComputedStyle });
  assert.equal(probeOut.raw, undefined, '__aap_raw must not expose underlying raw DOM node');
  assert.equal(probeOut.display, 'flex', 'getComputedStyle(wrappedEl) must unwrap internally without TypeError');

  // 3. browser-batch eval_action blocks ownerDocument.defaultView / ownerDocument.cookie escape
  const { runBrowserBatch } = await import('./browser-batch.mjs');
  const evalPage = {
    url: () => 'https://example.test/',
    sendCDP: async (method, params) => {
      if (method === 'Runtime.evaluate') {
        const value = await vm.runInNewContext(params.expression, { document: fakeDoc, location: fakeDoc.location, getComputedStyle: fakeDoc.defaultView.getComputedStyle });
        return { result: { value } };
      }
      return {};
    },
    evaluate: async () => 'https://example.test/',
  };
  const batchEvalRes = await runBrowserBatch(
    evalPage,
    [{ op: 'eval_action', code: '() => { const el = document.querySelector("div"); return { len: el.ownerDocument.cookie.length, win: typeof el.ownerDocument.defaultView }; }' }],
    'https://example.test/',
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(batchEvalRes.steps[0].result, { len: 0, win: 'undefined' });

  // 4. browser-task-guard allows multiple batch clicks with distinct semantic targets (selector undefined)
  const { guardBrowserTools } = await import('./browser-task-guard.mjs');
  const fakeTrace = { record: async () => {} };
  const fakeLedger = { last: () => undefined, set: async () => {} };
  const guard = guardBrowserTools(fakeTrace, fakeLedger, undefined, AbortSignal.timeout(5000));
  const resGuard = await guard.callTool(
    'batch',
    { steps: [{ op: 'click', target: { role: 'button', name: 'Save' } }, { op: 'click', target: { role: 'button', name: 'Confirm' } }] },
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  );
  assert.equal(resGuard.isError, undefined, 'distinct semantic click targets must not trigger duplicate-selector rejection');

  // 5. ephemeral-tab-pool preserves shieldMode metadata
  const pool = createEphemeralTabPool({ defaultTtlMs: 30_000, maxSessions: 4 });
  t.after(() => pool.closeAll());
  const reg = await pool.register({ session: { finish: async () => ({ status: 'closed' }) }, selected: { name: 'p1' }, shieldMode: 'readonly' });
  const checked = pool.checkout(reg.sessionId);
  assert.equal(checked.shieldMode, 'readonly');
  await pool.release(reg.sessionId, { close: true });

  // 6. Zod v4 startUrl/urlSchema refine() guards new URL() against relative/non-URL sources
  const serverSrc = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');
  const roSrc = await readFile(new URL('./browser-read-only.mjs', import.meta.url), 'utf8');
  assert.match(serverSrc, /z\.url\(\{ protocol: \/\^https\?\$\/ \}\)\.max\(2048\)\.refine\(value => \{\s*try \{\s*const url = new URL\(value\);/);
  assert.match(roSrc, /z\.url\(\{ protocol: \/\^https\?\$\/ \}\)\.max\(2048\)\.refine\(value => \{\s*try \{\s*const url = new URL\(value\);/);
  const { z } = await import('zod');
  const guardedUrl = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
    try {
      const u = new URL(value);
      return !u.username && !u.password;
    } catch {
      return false;
    }
  });
  assert.equal(guardedUrl.safeParse('/api/relative-path').success, false);
  assert.equal(guardedUrl.safeParse('not-a-url').success, false);
  assert.equal(guardedUrl.safeParse('https://example.test/ok').success, true);
});
