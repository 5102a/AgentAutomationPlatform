import vm from 'node:vm';
import { evaluateWhenReady } from './stagehand-navigation-heal.mjs';

/**
 * 受控只读浏览器探查引擎（Read-Only Programmable Probe）：
 * - 放开只读侧表达力：支持自定义只读 JS 探查表达式/函数体，内置 Shadow DOM / 同源 Iframe / 表格聚合助手；
 * - 三层纵深安全防御：
 *   1. 静态词法括号平衡 + vm.Script 语法编译预检 + 危险 API 预检（彻底封死闭合外层括号逃逸、凭证读取、裸网络发送、页面导航与表单提交）；
 *   2. 运行时通过 CDP Runtime.evaluate（天然绕过页面 CSP unsafe-eval 限制且原生硬超时）+ 全局遮蔽与只读 Proxy 阻断 defaultView/ownerDocument 逃逸链；
 *   3. 配合调用方 CDP 只读网络写熔断锁（403）与宿主侧返回值深度脱敏 + UTF-8 字节安全截断。
 */

export const MAX_PROBE_CODE_CHARS = 4096;
export const MAX_PROBE_RESULT_BYTES = 32_768;
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

/**
 * 统一的跨 Open Shadow DOM 选择器查询辅助源码（支持 `host >>> inner` 链式穿透与自动递归穿透）。
 * 由 browser-readonly-probe 与 browser-batch 共用，避免多份实现漂移。
 */
export const QUERY_ALL_DEEP_HELPER_SOURCE = `const _splitDeep = sel => String(sel || '').split(/\\s*>>>\\s*/).map(s => s.trim()).filter(Boolean);
const _queryAllInRoot = (root, sel, limit = 100) => {
  const parts = _splitDeep(sel);
  if (!parts.length || !root) return [];
  const cap = Number.isFinite(limit) && limit > 0 ? limit : 100;
  const out = [];
  const seen = new Set();
  const pushUnique = el => {
    if (!el || seen.has(el) || out.length >= cap) return;
    seen.add(el);
    out.push(el);
  };
  if (parts.length > 1) {
    let roots = [root];
    for (let i = 0; i < parts.length; i += 1) {
      const next = [];
      for (const r of roots) {
        let matches = [];
        try { matches = Array.from(r.querySelectorAll(parts[i])); } catch {}
        for (const el of matches) {
          if (i === parts.length - 1) pushUnique(el);
          else if (el.shadowRoot) next.push(el.shadowRoot);
        }
      }
      roots = next;
      if (!roots.length) break;
    }
    return out;
  }
  const walk = node => {
    if (!node || out.length >= cap) return;
    try {
      for (const el of node.querySelectorAll(parts[0])) {
        pushUnique(el);
        if (out.length >= cap) return;
      }
    } catch {}
    try {
      for (const el of node.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
        if (out.length >= cap) return;
      }
    } catch {}
  };
  walk(root);
  return out;
};`;

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new', 'await', 'yield', 'else', 'do',
]);

/**
 * 对用户 JS 源码做词法级括号平衡与顶层结构分析：
 * - 精确跳过单/双引号字符串、模板字符串（含 `${...}` 递归）、正则字面量与单行/块注释；
 * - 确保 ()/[]/{} 深度全程 >= 0 且结束为 0，数学上封死闭合外层括号/花括号的模板注入逃逸；
 * - 精准区分顶层 `return` 与嵌套回调中的 `return`，并记录顶层语句分割点以支持 `function foo(){...} foo();`。
 */
function scanJsSourceStructure(source) {
  const len = source.length;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  const templateBraceStack = [];
  let prevKind = 'start'; // 'start' | 'punct' | 'keyword' | 'value'
  let hasTopLevelReturn = false;
  let lastTopBoundary = 0;
  let trailingSingleSemicolonIdx = -1;
  let lastNonWsEnd = 0;

  const isIdentStart = c => /[A-Za-z_$]/.test(c);
  const isIdentPart = c => /[A-Za-z0-9_$]/.test(c);

  while (i < len) {
    const ch = source[i];
    if (/\s/.test(ch)) { i += 1; continue; }

    // 单行注释
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }
    // 块注释
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) throw new SyntaxError('Unterminated block comment.');
      i = end + 2;
      continue;
    }
    // 字符串字面量
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) { i += 1; closed = true; break; }
        if (source[i] === '\n' || source[i] === '\r') break;
        i += 1;
      }
      if (!closed) throw new SyntaxError('Unterminated string literal.');
      prevKind = 'value';
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    // 模板字符串
    if (ch === '`') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i += 1; closed = true; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateBraceStack.push(braceDepth);
          braceDepth += 1;
          i += 2;
          prevKind = 'punct';
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new SyntaxError('Unterminated template literal.');
      if (source[i - 1] === '`') {
        prevKind = 'value';
        lastNonWsEnd = i;
        trailingSingleSemicolonIdx = -1;
      }
      continue;
    }
    // 正则字面量（仅在允许表达式起始的上下文）
    if (ch === '/' && (prevKind === 'start' || prevKind === 'punct' || prevKind === 'keyword')) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') { inClass = true; i += 1; continue; }
        if (c === ']') { inClass = false; i += 1; continue; }
        if (c === '/' && !inClass) { i += 1; closed = true; break; }
        if (c === '\n' || c === '\r') break;
        i += 1;
      }
      if (!closed) throw new SyntaxError('Unterminated regular expression literal.');
      while (i < len && /[a-z]/i.test(source[i])) i += 1;
      prevKind = 'value';
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      prevKind = 'punct';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) throw new SyntaxError('Unmatched closing parenthesis ")".');
      prevKind = 'value';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      prevKind = 'punct';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (ch === ']') {
      bracketDepth -= 1;
      if (bracketDepth < 0) throw new SyntaxError('Unmatched closing bracket "]".');
      prevKind = 'value';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      prevKind = 'punct';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) throw new SyntaxError('Unmatched closing brace "}".');
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
        templateBraceStack.pop();
        i += 1;
        let closed = false;
        while (i < len) {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '`') { i += 1; closed = true; break; }
          if (source[i] === '$' && source[i + 1] === '{') {
            templateBraceStack.push(braceDepth);
            braceDepth += 1;
            i += 2;
            prevKind = 'punct';
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) throw new SyntaxError('Unterminated template literal.');
        if (source[i - 1] === '`') {
          prevKind = 'value';
          lastNonWsEnd = i;
          trailingSingleSemicolonIdx = -1;
        }
        continue;
      }
      prevKind = 'punct';
      i += 1;
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        // 若后续还有代码，此处可能是顶层 function foo(){...} 后的语句边界
        const rest = source.slice(i);
        if (rest.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\s+/g, '').length > 0) {
          lastTopBoundary = i;
        }
      }
      continue;
    }
    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        const rest = source.slice(i + 1).replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\s+/g, '');
        if (rest.length > 0) {
          lastTopBoundary = i + 1;
          trailingSingleSemicolonIdx = -1;
        } else {
          trailingSingleSemicolonIdx = i;
        }
      }
      prevKind = 'punct';
      i += 1;
      lastNonWsEnd = i;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      if (word === 'return' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        hasTopLevelReturn = true;
      }
      prevKind = REGEX_PRECEDING_KEYWORDS.has(word) ? 'keyword' : 'value';
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < len && /[0-9a-fA-FxXoObBn._eE]/.test(source[i])) i += 1;
      prevKind = 'value';
      lastNonWsEnd = i;
      trailingSingleSemicolonIdx = -1;
      continue;
    }
    // 其他运算符/标点
    prevKind = 'punct';
    i += 1;
    lastNonWsEnd = i;
    trailingSingleSemicolonIdx = -1;
  }

  if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0 || templateBraceStack.length !== 0) {
    throw new SyntaxError('Unbalanced delimiters in user script.');
  }
  return { hasTopLevelReturn, lastTopBoundary, trailingSingleSemicolonIdx, lastNonWsEnd };
}

/**
 * 通过词法平衡 + V8 `vm.Script` 双重语法校验，将用户输入编译包装为防逃逸的 async 调用表达式。
 * 支持：单表达式、箭头函数 / function 表达式、async 函数、IIFE、带末尾 `//` 注释、嵌套回调 `return`、
 * 以及多语句/函数声明后接调用（如 `function foo(){...} foo();`）。
 */
export function compileSafeUserScript(cleanSource, { errorCode = 'INVALID_PROBE', autoReturnLastExpr = true } = {}) {
  let structure;
  try {
    structure = scanJsSourceStructure(cleanSource);
  } catch (err) {
    throw Object.assign(new Error(`${errorCode}: ${err.message}`), { code: errorCode });
  }

  const canCompile = code => {
    try {
      new vm.Script(code);
      return true;
    } catch {
      return false;
    }
  };

  // 若末尾仅有孤立分号（允许后续单行/块注释），剥离该分号以尝试作为纯表达式解析
  const exprCandidate = structure.trailingSingleSemicolonIdx !== -1
    ? cleanSource.slice(0, structure.trailingSingleSemicolonIdx) + cleanSource.slice(structure.trailingSingleSemicolonIdx + 1)
    : cleanSource;

  if (!structure.hasTopLevelReturn) {
    const asExpr = `(async (helpers) => (\n${exprCandidate}\n))`;
    if (canCompile(asExpr)) {
      return {
        kind: 'expression',
        wrapped: asExpr,
      };
    }
  }

  const asBody = `(async (helpers) => {\n${cleanSource}\n})`;
  if (!canCompile(asBody)) {
    try {
      new vm.Script(asBody);
    } catch (err) {
      throw Object.assign(new Error(`${errorCode}: Syntax error in script (${err.message}).`), { code: errorCode });
    }
  }

  if (!structure.hasTopLevelReturn && autoReturnLastExpr && structure.lastTopBoundary > 0) {
    const prefix = cleanSource.slice(0, structure.lastTopBoundary);
    let tail = cleanSource.slice(structure.lastTopBoundary);
    const tailTrim = tail.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, '').trim();
    if (tailTrim) {
      const tailSemiIdx = structure.trailingSingleSemicolonIdx >= structure.lastTopBoundary
        ? structure.trailingSingleSemicolonIdx - structure.lastTopBoundary
        : -1;
      const tailExpr = tailSemiIdx !== -1
        ? tail.slice(0, tailSemiIdx) + tail.slice(tailSemiIdx + 1)
        : tail;
      const rewritten = `(async (helpers) => {\n${prefix}\nreturn (\n${tailExpr}\n);\n})`;
      if (canCompile(rewritten)) {
        return {
          kind: 'body',
          wrapped: rewritten,
        };
      }
    }
  }

  return {
    kind: 'body',
    wrapped: asBody,
  };
}

/**
 * 带超时中断保护的 `page.evaluate` 回退执行包装器。
 */
export async function evaluateExpressionWithTimeout(page, expression, timeoutMs, errorCode = 'PROBE_TIMEOUT') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${errorCode}: Script evaluation exceeded ${timeoutMs}ms timeout.`), { code: errorCode, name: 'TimeoutError' }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => page.evaluate(expr => (0, eval)(expr), expression)),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const SENSITIVE_KEY_RE = /(?:pass(?:word|wd)?|pwd|secret|token|cookie|auth(?:orization)?|api[_-]?key|session[_-]?id|credential|private[_-]?key|cvv|cvc|ssn)/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g;

const FORBIDDEN_PROBE_PATTERNS = [
  { re: /\bdocument\s*\.\s*cookie\b/i, reason: 'Reading or writing document.cookie is forbidden in read-only probe.' },
  { re: /\b(?:localStorage|sessionStorage|indexedDB)\b/i, reason: 'Accessing browser storage tokens is forbidden in read-only probe.' },
  { re: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\b/, reason: 'Direct network APIs are forbidden in read-only probe.' },
  { re: /\bsendBeacon\b/, reason: 'navigator.sendBeacon is forbidden in read-only probe.' },
  { re: /\bwindow\s*\.\s*open\b/, reason: 'Opening popups is forbidden in read-only probe.' },
  { re: /\blocation\s*\.\s*(?:assign|replace|reload)\b|\blocation\s*(?:\.\s*href)?\s*=(?!=)/, reason: 'Navigating the page is forbidden in read-only probe.' },
  { re: /\bdocument\s*\.\s*(?:write|writeln)\b/, reason: 'document.write is forbidden in read-only probe.' },
  { re: /\.\s*(?:submit|requestSubmit)\s*\(/, reason: 'Submitting forms is forbidden in read-only probe.' },
  { re: /\b(?:eval|Function)\s*\(/, reason: 'Nested dynamic code evaluation is forbidden in read-only probe.' },
];

/**
 * 静态校验只读探查脚本：拦截显式凭证读取、直接发请求、页面跳转或表单提交，并校验 JS 语法完整性。
 */
export function validateReadOnlyProbeCode(code) {
  const source = typeof code === 'string' ? code.trim() : '';
  if (!source) {
    throw Object.assign(new Error('probe code must be a non-empty JavaScript expression or function.'), { code: 'INVALID_PROBE' });
  }
  if (source.length > MAX_PROBE_CODE_CHARS) {
    throw Object.assign(new Error(`probe code exceeds max length of ${MAX_PROBE_CODE_CHARS} chars.`), { code: 'INVALID_PROBE' });
  }
  for (const rule of FORBIDDEN_PROBE_PATTERNS) {
    if (rule.re.test(source)) {
      throw Object.assign(new Error(`READ_ONLY_PROBE_REJECTED: ${rule.reason}`), { code: 'READ_ONLY_PROBE_REJECTED' });
    }
  }
  return source;
}

function sliceUtf8Safe(str, maxUtf8Bytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxUtf8Bytes) return str;
  let end = Math.max(0, maxUtf8Bytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * 对探查返回值执行递归深度脱敏（抹除敏感键与 JWT 字符串）并按 UTF-8 字节数强制安全截断，
 * 截断时保留合法结构化 `{ truncated: true, preview, byteLength }`。
 */
export function sanitizeProbeOutput(value, { maxBytes = MAX_PROBE_RESULT_BYTES } = {}) {
  const seen = new WeakSet();
  const clean = (node, depth = 0) => {
    if (depth > 8) return '[MaxDepth]';
    if (node === null || node === undefined) return node;
    const t = typeof node;
    if (t === 'boolean' || t === 'number') return Number.isFinite(node) || t === 'boolean' ? node : null;
    if (t === 'string') return node.replace(JWT_RE, '[REDACTED_JWT]').slice(0, 4000);
    if (t !== 'object') return String(node);
    if (seen.has(node)) return '[Circular]';
    seen.add(node);
    if (Array.isArray(node)) {
      return node.slice(0, 200).map(item => clean(item, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(node).slice(0, 120)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : clean(v, depth + 1);
    }
    return out;
  };
  const sanitized = clean(value, 0);
  const serialized = JSON.stringify(sanitized) ?? 'null';
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength <= maxBytes) {
    return { value: sanitized, truncated: false, bytes: byteLength, byteLength };
  }
  const previewBudget = Math.max(128, maxBytes - 160);
  const preview = sliceUtf8Safe(serialized, previewBudget);
  return {
    value: {
      truncated: true,
      preview,
      byteLength,
    },
    truncated: true,
    bytes: byteLength,
    byteLength,
    maxBytes,
  };
}

/**
 * 构造在页面上下文中通过 CDP Runtime.evaluate 执行的受控只读探查表达式：
 * - 通过 vm.Script 预编译防模板注入逃逸；
 * - 遮蔽 window/globalThis/self/top/parent/frames/navigator/Function/fetch/XMLHttpRequest/WebSocket/Storage 等敏感全局；
 * - 代理 document 与返回节点/集合，拦截 cookie/write/defaultView/ownerDocument 逃逸链；
 * - 注入 helpers：{ doc, url, title, text, queryDeep, queryAllDeep, table, frames }，原生穿透开放 Shadow DOM 与同源 Iframe。
 */
export function buildReadOnlyProbeExpression(source, { frameSelector = '' } = {}) {
  const cleanSource = validateReadOnlyProbeCode(source);
  const compiled = compileSafeUserScript(cleanSource, { errorCode: 'INVALID_PROBE', autoReturnLastExpr: true });

  return `(async () => {
    const _blocked = name => () => { throw new Error('READ_ONLY_PROBE_BLOCKED: ' + name + ' is disabled in read-only probe.'); };
    ${QUERY_ALL_DEEP_HELPER_SOURCE}

    let targetDoc = globalThis.document;
    const requestedFrame = ${JSON.stringify(String(frameSelector || ''))};
    if (requestedFrame) {
      const frameEl = _queryAllInRoot(globalThis.document, requestedFrame, 1)[0];
      if (!frameEl || String(frameEl.tagName || '').toLowerCase() !== 'iframe') {
        throw new Error('PROBE_FRAME_NOT_FOUND: No iframe matched selector ' + requestedFrame);
      }
      let frameDoc = null;
      try { frameDoc = frameEl.contentDocument; } catch {}
      if (!frameDoc) {
        throw new Error('PROBE_CROSS_ORIGIN_FRAME: Cannot access cross-origin iframe ' + requestedFrame);
      }
      targetDoc = frameDoc;
    }

    const _proxyCache = new WeakMap();
    const _rawMap = new WeakMap();
    const _unwrap = v => (v && typeof v === 'object' ? (_rawMap.get(v) ?? v) : v);
    const _isNodeLike = v => Boolean(v && typeof v === 'object' && typeof v.nodeType === 'number');
    const _isDomCollection = v => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
      const tag = Object.prototype.toString.call(v);
      return tag === '[object NodeList]' || tag === '[object HTMLCollection]' || tag === '[object NamedNodeMap]';
    };

    let safeDocument;
    const _wrapSafe = val => {
      if (!val || typeof val !== 'object') return val;
      if (val === targetDoc) return safeDocument;
      if (_proxyCache.has(val)) return _proxyCache.get(val);
      if (_isNodeLike(val)) {
        const proxy = new Proxy(val, {
          get(target, prop) {
            if (prop === 'ownerDocument') return safeDocument;
            if (prop === 'defaultView' || prop === 'contentWindow' || prop === 'contentDocument') return undefined;
            if (prop === 'submit' || prop === 'requestSubmit') return _blocked('form.' + String(prop));
            const inner = Reflect.get(target, prop, target);
            if (typeof inner === 'function') {
              return (...args) => _wrapSafe(inner.apply(target, args.map(_unwrap)));
            }
            return _wrapSafe(inner);
          },
          set(_target, prop) {
            throw new Error('READ_ONLY_PROBE_BLOCKED: Setting node.' + String(prop) + ' is forbidden.');
          },
        });
        _proxyCache.set(val, proxy);
        _rawMap.set(proxy, val);
        return proxy;
      }
      if (_isDomCollection(val)) {
        const proxy = new Proxy(val, {
          get(target, prop) {
            if (prop === Symbol.iterator) {
              return function* () {
                for (let i = 0; i < target.length; i += 1) yield _wrapSafe(target[i]);
              };
            }
            const inner = Reflect.get(target, prop, target);
            if (typeof inner === 'function') {
              return (...args) => _wrapSafe(inner.apply(target, args.map(_unwrap)));
            }
            return _wrapSafe(inner);
          },
        });
        _proxyCache.set(val, proxy);
        _rawMap.set(proxy, val);
        return proxy;
      }
      return val;
    };

    safeDocument = new Proxy(targetDoc, {
      get(target, prop) {
        if (prop === 'cookie') return '';
        if (prop === 'defaultView') return undefined;
        if (prop === 'write' || prop === 'writeln' || prop === 'open' || prop === 'execCommand') {
          return _blocked('document.' + String(prop));
        }
        const val = Reflect.get(target, prop, target);
        if (typeof val === 'function') {
          return (...args) => _wrapSafe(val.apply(target, args.map(_unwrap)));
        }
        return _wrapSafe(val);
      },
      set(_target, prop) {
        throw new Error('READ_ONLY_PROBE_BLOCKED: Setting document.' + String(prop) + ' is forbidden.');
      },
    });
    _proxyCache.set(targetDoc, safeDocument);

    const _rawLoc = targetDoc.location || globalThis.location || {};
    const safeLocation = Object.freeze({
      href: String(_rawLoc.href || ''),
      origin: String(_rawLoc.origin || ''),
      protocol: String(_rawLoc.protocol || ''),
      host: String(_rawLoc.host || ''),
      hostname: String(_rawLoc.hostname || ''),
      port: String(_rawLoc.port || ''),
      pathname: String(_rawLoc.pathname || ''),
      search: String(_rawLoc.search || ''),
      hash: String(_rawLoc.hash || ''),
    });

    const _norm = v => String(v ?? '').replace(/\\s+/g, ' ').trim();
    const _cssEsc = v => (typeof globalThis.CSS !== 'undefined' && typeof globalThis.CSS.escape === 'function')
      ? globalThis.CSS.escape(String(v))
      : String(v).replace(/[^a-zA-Z0-9_-]/g, ch => '\\\\' + ch);
    const _attrEsc = v => String(v).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
    const _buildUniqueInRoot = (el, root) => {
      const tag = String(el.tagName || '').toLowerCase();
      if (el.id) {
        const idSel = '#' + _cssEsc(el.id);
        try { if (root.querySelectorAll(idSel).length === 1) return idSel; } catch {}
      }
      const nameAttr = el.getAttribute?.('name');
      if (nameAttr) {
        const nameSel = tag + '[name="' + _attrEsc(nameAttr) + '"]';
        try { if (root.querySelectorAll(nameSel).length === 1) return nameSel; } catch {}
      }
      const segs = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && cur !== root) {
        const t = String(cur.tagName || '').toLowerCase();
        if (cur.id) {
          const idSel = '#' + _cssEsc(cur.id);
          try { if (root.querySelectorAll(idSel).length === 1) { segs.unshift(idSel); break; } } catch {}
        }
        const parent = cur.parentElement;
        if (!parent) {
          segs.unshift(t);
          break;
        }
        const sameTagSiblings = Array.from(parent.children || []).filter(c => String(c.tagName || '').toLowerCase() === t);
        const pos = sameTagSiblings.indexOf(cur) + 1;
        segs.unshift(sameTagSiblings.length > 1 ? (t + ':nth-of-type(' + pos + ')') : t);
        const joined = segs.join(' > ');
        try { if (root.querySelectorAll(joined).length === 1) return joined; } catch {}
        cur = parent;
      }
      return segs.join(' > ') || tag;
    };
    const _buildDeepSelector = el => {
      const parts = [];
      let cur = el;
      while (cur) {
        const root = cur.getRootNode?.() || targetDoc;
        parts.unshift(_buildUniqueInRoot(cur, root));
        if (root === targetDoc) break;
        if (root.nodeType === 11 && root.host) cur = root.host;
        else break;
      }
      return parts.join(' >>> ');
    };

    const helpers = Object.freeze({
      doc: safeDocument,
      url: () => safeLocation.href,
      title: () => String(targetDoc.title || ''),
      text: el => {
        const raw = _unwrap(el);
        return _norm(raw?.innerText ?? raw?.textContent ?? '');
      },
      queryDeep: sel => _wrapSafe(_queryAllInRoot(targetDoc, sel, 1)[0] ?? null),
      queryAllDeep: (sel, limit = 100) => _queryAllInRoot(targetDoc, sel, Math.max(1, Math.min(300, Number(limit) || 100))).map(_wrapSafe),
      table: (sel = 'table', maxRows = 100) => {
        const rawSel = _unwrap(sel);
        let tbl = typeof rawSel === 'string' ? _queryAllInRoot(targetDoc, rawSel, 1)[0] : rawSel;
        if (!tbl && rawSel === 'table') {
          tbl = _queryAllInRoot(targetDoc, '[role="table"],[role="grid"],[role="treegrid"]', 1)[0] ?? null;
        }
        if (!tbl) return null;
        const cap = Math.max(1, Math.min(300, Number(maxRows) || 100));
        const tag = String(tbl.tagName || '').toUpperCase();
        const role = String(tbl.getAttribute?.('role') || '').toLowerCase();
        if (tag !== 'TABLE' && (role === 'table' || role === 'grid' || role === 'treegrid' || tbl.querySelector?.('[role="row"]'))) {
          const allAriaRows = Array.from(tbl.querySelectorAll('[role="row"]')).filter(r => {
            const owner = r.closest?.('[role="table"],[role="grid"],[role="treegrid"]');
            return !owner || owner === tbl;
          });
          let headers = [];
          let dataRows = [];
          for (const row of allAriaRows) {
            const colHeaders = Array.from(row.querySelectorAll('[role="columnheader"]')).filter(c => c.closest?.('[role="row"]') === row);
            if (!headers.length && colHeaders.length > 0) {
              headers = colHeaders.map(c => _norm(c.innerText ?? c.textContent));
              continue;
            }
            dataRows.push(row);
          }
          const rows = dataRows.slice(0, cap).map(row => {
            const cells = Array.from(row.querySelectorAll('[role="cell"],[role="gridcell"],[role="rowheader"],[role="columnheader"]'))
              .filter(c => c.closest?.('[role="row"]') === row)
              .map(c => _norm(c.innerText ?? c.textContent));
            if (!headers.length) return cells;
            const obj = {};
            cells.forEach((val, idx) => { obj[headers[idx] || ('col_' + idx)] = val; });
            return obj;
          });
          return { headers, totalRows: dataRows.length, rows };
        }
        const ownTrs = Array.from(tbl.querySelectorAll('tr')).filter(tr => tr.closest?.('table') === tbl);
        const ownTheadTrs = ownTrs.filter(tr => tr.parentElement?.tagName === 'THEAD');
        const ownTbodyTrs = ownTrs.filter(tr => tr.parentElement?.tagName === 'TBODY');
        const ownCells = tr => Array.from(tr.querySelectorAll('th, td')).filter(c => c.closest?.('tr') === tr);
        let headers = ownTheadTrs.length > 0
          ? ownCells(ownTheadTrs[ownTheadTrs.length - 1]).map(c => _norm(c.innerText ?? c.textContent))
          : [];
        let dataRows = ownTbodyTrs.length > 0
          ? ownTbodyTrs
          : ownTrs.filter(tr => tr.parentElement?.tagName !== 'THEAD' && tr.parentElement?.tagName !== 'TFOOT');
        if (!headers.length && dataRows.length) {
          const firstCells = ownCells(dataRows[0]);
          if (firstCells.some(c => c.tagName === 'TH')) {
            headers = firstCells.map(c => _norm(c.innerText ?? c.textContent));
            dataRows = dataRows.slice(1);
          }
        }
        const rows = dataRows.slice(0, cap).map(tr => {
          const cells = ownCells(tr).map(c => _norm(c.innerText ?? c.textContent));
          if (!headers.length) return cells;
          const obj = {};
          cells.forEach((val, idx) => { obj[headers[idx] || ('col_' + idx)] = val; });
          return obj;
        });
        return { headers, totalRows: dataRows.length, rows };
      },
      frames: () => _queryAllInRoot(targetDoc, 'iframe', 30).map(f => {
        let sameOrigin = false;
        let frameTitle = '';
        let frameUrl = '';
        try {
          if (f.contentDocument) {
            sameOrigin = true;
            frameTitle = String(f.contentDocument.title || '');
            frameUrl = String(f.contentDocument.location?.href || '');
          }
        } catch {}
        const sel = _buildDeepSelector(f);
        return { selector: sel, src: String(f.getAttribute('src') || ''), sameOrigin, ...(frameTitle ? { title: frameTitle } : {}), ...(frameUrl ? { url: frameUrl } : {}) };
      }),
    });

    const _safeGetComputedStyle = (el, pseudo) => {
      const hostWin = targetDoc.defaultView || globalThis;
      return hostWin.getComputedStyle(_unwrap(el), pseudo);
    };
    _rawMap.set(safeDocument, targetDoc);

    const __run = (async function(
      document, window, globalThis, self, top, parent, frames, navigator, location, Function,
      fetch, XMLHttpRequest, WebSocket, EventSource, localStorage, sessionStorage, indexedDB, open, getComputedStyle,
    ) {
      'use strict';
      const __userRunner = ${compiled.wrapped};
      const __userVal = await __userRunner(helpers);
      return typeof __userVal === 'function' ? await __userVal(helpers) : __userVal;
    });
    return await __run(
      safeDocument,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      safeLocation,
      undefined,
      _blocked('fetch'),
      _blocked('XMLHttpRequest'),
      _blocked('WebSocket'),
      _blocked('EventSource'),
      undefined,
      undefined,
      undefined,
      _blocked('window.open'),
      _safeGetComputedStyle,
    );
  })()`;
}

/**
 * 在页面上执行受控只读探查脚本：
 * - 优先走 CDP Runtime.evaluate（绕过页面 CSP unsafe-eval 且具备引擎级 timeout 强中断）；
 * - 若测试适配器仅实现 page.evaluate，则回退到带超时保护的 page.evaluate。
 */
export async function executeReadOnlyProbe(page, code, {
  frame = '',
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  maxBytes = MAX_PROBE_RESULT_BYTES,
  signal,
} = {}) {
  const expression = buildReadOnlyProbeExpression(code, { frameSelector: frame });
  const cappedTimeout = Math.max(200, Math.min(10_000, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS));
  let rawValue;
  if (typeof page.sendCDP === 'function') {
    const res = await evaluateWhenReady(() => page.sendCDP('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      timeout: cappedTimeout,
    }), { retries: 4, delayMs: 120, timeoutMs: 0, signal });
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description
        || res.exceptionDetails.text
        || 'Read-only probe threw an exception.';
      throw Object.assign(new Error(String(desc).slice(0, 400)), { code: 'PROBE_EXECUTION_FAILED' });
    }
    rawValue = res?.result?.value;
  } else {
    rawValue = await evaluateWhenReady(
      () => evaluateExpressionWithTimeout(page, expression, cappedTimeout, 'PROBE_TIMEOUT'),
      { retries: 4, delayMs: 120, timeoutMs: 0, signal },
    );
  }
  return sanitizeProbeOutput(rawValue, { maxBytes });
}
