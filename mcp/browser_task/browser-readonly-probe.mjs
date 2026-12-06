/**
 * 受控只读浏览器探查引擎（Read-Only Programmable Probe）：
 * - 放开只读侧表达力：支持自定义只读 JS 探查表达式/函数体，内置 Shadow DOM / 同源 Iframe / 表格聚合助手；
 * - 三层纵深安全防御：
 *   1. 静态语法与危险 API 预检（禁止凭证读取、裸网络发送、页面导航与表单提交）；
 *   2. 运行时通过 CDP Runtime.evaluate（天然绕过页面 CSP unsafe-eval 限制且原生硬超时）+ 只读 Proxy 遮蔽敏感全局变量；
 *   3. 配合调用方 CDP 只读网络写熔断锁（403）与宿主侧返回值深度脱敏 + 字节上限裁剪。
 */

export const MAX_PROBE_CODE_CHARS = 4096;
export const MAX_PROBE_RESULT_BYTES = 32_768;
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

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
 * 静态校验只读探查脚本：拦截显式凭证读取、直接发请求、页面跳转或表单提交。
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

/**
 * 对探查返回值执行递归深度脱敏（抹除敏感键与 JWT 字符串）并强制限制序列化体积。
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
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxBytes) {
    return { value: sanitized, truncated: false, bytes };
  }
  return {
    value: serialized.slice(0, Math.max(512, maxBytes - 128)),
    truncated: true,
    bytes,
    maxBytes,
  };
}

/**
 * 构造在页面上下文中通过 CDP Runtime.evaluate 执行的受控只读探查表达式：
 * - 自动遮蔽危险全局标识符（fetch/XMLHttpRequest/WebSocket/localStorage/sessionStorage/indexedDB/open）；
 * - 代理 document 屏蔽 cookie 与 document.write；
 * - 注入 helpers：{ queryDeep, queryAllDeep, text, table, frames }，原生穿透开放 Shadow DOM 与同源 Iframe。
 */
export function buildReadOnlyProbeExpression(source, { frameSelector = '' } = {}) {
  const cleanSource = validateReadOnlyProbeCode(source);
  const isIife = /\)\s*\(\s*[^)]*\)\s*;?$/.test(cleanSource)
    && /^\s*\(\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>)/.test(cleanSource);
  const isFunctionDef = !isIife
    && /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|^(?:async\s+)?function\b/.test(cleanSource);
  const wrappedUser = isFunctionDef
    ? `(${cleanSource})`
    : isIife
      ? `((helpers) => (${cleanSource.replace(/;\s*$/, '')}))`
      : `((helpers) => {\n${/\breturn\b/.test(cleanSource) ? cleanSource : `return (${cleanSource});`}\n})`;

  return `(async () => {
    const _blocked = name => () => { throw new Error('READ_ONLY_PROBE_BLOCKED: ' + name + ' is disabled in read-only probe.'); };
    const _splitDeep = sel => String(sel || '').split(/\\s*>>>\\s*/).map(s => s.trim()).filter(Boolean);
    const _queryAllInRoot = (root, sel, limit = 100) => {
      const parts = _splitDeep(sel);
      if (!parts.length) return [];
      const out = [];
      const seen = new Set();
      const pushUnique = el => {
        if (!el || seen.has(el) || out.length >= limit) return;
        seen.add(el);
        out.push(el);
      };
      if (parts.length > 1) {
        let roots = [root];
        for (let i = 0; i < parts.length; i++) {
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
        if (!node || out.length >= limit) return;
        try {
          for (const el of node.querySelectorAll(parts[0])) {
            pushUnique(el);
            if (out.length >= limit) return;
          }
        } catch {}
        try {
          for (const el of node.querySelectorAll('*')) {
            if (el.shadowRoot) walk(el.shadowRoot);
            if (out.length >= limit) return;
          }
        } catch {}
      };
      walk(root);
      return out;
    };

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

    const safeDocument = new Proxy(targetDoc, {
      get(target, prop) {
        if (prop === 'cookie') return '';
        if (prop === 'write' || prop === 'writeln' || prop === 'open') return _blocked('document.' + String(prop));
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(_target, prop) {
        throw new Error('READ_ONLY_PROBE_BLOCKED: Setting document.' + String(prop) + ' is forbidden.');
      },
    });

    const _norm = v => String(v ?? '').replace(/\\s+/g, ' ').trim();
    const helpers = Object.freeze({
      doc: safeDocument,
      url: () => String(targetDoc.location?.href || globalThis.location?.href || ''),
      title: () => String(targetDoc.title || ''),
      text: el => _norm(el?.innerText ?? el?.textContent ?? ''),
      queryDeep: sel => _queryAllInRoot(targetDoc, sel, 1)[0] ?? null,
      queryAllDeep: (sel, limit = 100) => _queryAllInRoot(targetDoc, sel, Math.max(1, Math.min(300, Number(limit) || 100))),
      table: (sel = 'table', maxRows = 100) => {
        const tbl = typeof sel === 'string' ? _queryAllInRoot(targetDoc, sel, 1)[0] : sel;
        if (!tbl) return null;
        const headerCells = Array.from(tbl.querySelectorAll('thead th, thead td'));
        const allRows = Array.from(tbl.querySelectorAll('tbody tr, tr'));
        let headers = headerCells.map(c => _norm(c.innerText ?? c.textContent));
        let dataRows = tbl.querySelectorAll('tbody tr').length ? Array.from(tbl.querySelectorAll('tbody tr')) : allRows;
        if (!headers.length && dataRows.length) {
          const firstCells = Array.from(dataRows[0].querySelectorAll('th, td'));
          if (firstCells.some(c => c.tagName === 'TH')) {
            headers = firstCells.map(c => _norm(c.innerText ?? c.textContent));
            dataRows = dataRows.slice(1);
          }
        }
        const cap = Math.max(1, Math.min(300, Number(maxRows) || 100));
        const rows = dataRows.slice(0, cap).map(tr => {
          const cells = Array.from(tr.querySelectorAll('th, td')).map(c => _norm(c.innerText ?? c.textContent));
          if (!headers.length) return cells;
          const obj = {};
          cells.forEach((val, idx) => { obj[headers[idx] || ('col_' + idx)] = val; });
          return obj;
        });
        return { headers, totalRows: dataRows.length, rows };
      },
      frames: () => Array.from(targetDoc.querySelectorAll('iframe')).slice(0, 30).map((f, idx) => {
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
        const sel = f.id ? ('#' + f.id) : (f.getAttribute('name') ? ('iframe[name="' + f.getAttribute('name') + '"]') : ('iframe:nth-of-type(' + (idx + 1) + ')'));
        return { selector: sel, src: String(f.getAttribute('src') || ''), sameOrigin, ...(frameTitle ? { title: frameTitle } : {}), ...(frameUrl ? { url: frameUrl } : {}) };
      }),
    });

    const __run = (async function(document, fetch, XMLHttpRequest, WebSocket, EventSource, localStorage, sessionStorage, indexedDB, open) {
      'use strict';
      const userVal = ${wrappedUser};
      return typeof userVal === 'function' ? await userVal(helpers) : await userVal;
    });
    return await __run(
      safeDocument,
      _blocked('fetch'),
      _blocked('XMLHttpRequest'),
      _blocked('WebSocket'),
      _blocked('EventSource'),
      undefined,
      undefined,
      undefined,
      _blocked('window.open'),
    );
  })()`;
}

/**
 * 在页面上执行受控只读探查脚本：
 * - 优先走 CDP Runtime.evaluate（绕过页面 CSP unsafe-eval 且具备引擎级 timeout 强中断）；
 * - 若测试适配器仅实现 page.evaluate，则回退到 page.evaluate。
 */
export async function executeReadOnlyProbe(page, code, {
  frame = '',
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  maxBytes = MAX_PROBE_RESULT_BYTES,
} = {}) {
  const expression = buildReadOnlyProbeExpression(code, { frameSelector: frame });
  const cappedTimeout = Math.max(200, Math.min(10_000, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS));
  let rawValue;
  if (typeof page.sendCDP === 'function') {
    const res = await page.sendCDP('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      timeout: cappedTimeout,
    });
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description
        || res.exceptionDetails.text
        || 'Read-only probe threw an exception.';
      throw Object.assign(new Error(String(desc).slice(0, 400)), { code: 'PROBE_EXECUTION_FAILED' });
    }
    rawValue = res?.result?.value;
  } else {
    rawValue = await page.evaluate(expr => (0, eval)(expr), expression);
  }
  return sanitizeProbeOutput(rawValue, { maxBytes });
}
