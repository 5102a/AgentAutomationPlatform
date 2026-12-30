import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const controls = new WeakMap();
export const pageControl = page => controls.get(page);

// Serialized into the task tab. No typed content or cursor coordinates leave the tab.
export function controlInPage({ id, expect, close, sample, hidePanel, binding }) {
  if (close) return window[id]?.close();
  if (!window[id]) {
    const scope = new AbortController();
    const keys = new Set();
    const pointers = new Set();
    let composing = false, acknowledged = 0, seq = 0, last = 0, reason = '', command = '';
    let pending = [], plannedMoves = [], ownPointer = null, nativeDrag = false;
    let ownTouch = null, compatibilityMouse = null;
    let movement = [], changed = 0, observer;
    let host, label, lock, ticker, pinned = false, stopped = false, returning = false;
    let actions = [];
    const hide = () => {
      clearInterval(ticker);
      ticker = undefined;
      host?.remove();
      host = label = lock = undefined;
      actions = [];
    };
    const editing = () => document.documentElement?.getAttribute('data-aap-annotation-lock') === 'true';
    const update = () => {
      if (document.visibilityState !== 'visible' || editing()) {
        if (host) host.style.display = 'none';
        return;
      }
      if (!host) {
        host = document.createElement('div');
        host.style.cssText = 'all:initial;position:fixed;left:50%;top:16px;transform:translateX(-50%);width:max-content;max-width:calc(100% - 16px);z-index:2147483647';
        const root = host.attachShadow({ mode: 'closed' });
        const style = document.createElement('style');
        style.textContent = `
          button { display:inline-flex; align-items:center; justify-content:center; gap:6px;
            border:0; border-radius:9px; min-width:34px; height:34px; padding:0;
            background:transparent; color:inherit; font:600 14px/1 system-ui,sans-serif; cursor:pointer }
          button:hover { background:#ffffff24 }
          button:focus-visible { outline:2px solid #b7afff; outline-offset:1px }
          button[aria-pressed=true] { color:#c3baff; background:#ffffff24 }
          button[title="停止"] { color:#ff978e }
          button[title="交还"] { padding-inline:15px; background:white; color:#212434 }
          button[title="交还"]:hover { background:#efedff }
        `;
        const box = document.createElement('div');
        box.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:4px;flex-wrap:wrap;background:#1b1f2fef;color:#f9faff;box-shadow:0 5px 18px #11132938;backdrop-filter:blur(12px);border:1px solid #ffffff40;border-radius:14px;padding:7px 9px;font:12px/1.4 system-ui,sans-serif;font-variant-numeric:tabular-nums';
        label = document.createElement('span');
        // Keep all hit targets stationary from pointerdown through click.
        label.style.cssText = 'display:grid;place-items:center;flex:none;width:80px;height:34px;padding:0 7px;white-space:nowrap';
        box.append(label);
        const paths = {
          pause: 'M5 10H19V21H5ZM8 10V7a4 4 0 0 1 8 0V10M12 14V17',
          resume: 'M1 1 15 9 1 17Z',
          stop: 'M5 5H19V19H5Z',
        };
        for (const [title, op] of [['锁定','pause'], ['交还','resume'], ['停止','stop']]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.title = title;
          button.setAttribute('aria-label', title);
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          const path = document.createElementNS(svg.namespaceURI, 'path');
          svg.setAttribute('viewBox', op === 'resume' ? '0 0 16 18' : '0 0 24 24');
          svg.setAttribute('width', op === 'resume' ? '14' : '18');
          svg.setAttribute('height', '18');
          svg.setAttribute('aria-hidden', 'true');
          path.setAttribute('d', paths[op]);
          path.setAttribute('stroke', 'currentColor');
          path.setAttribute('stroke-width', op === 'resume' ? '1.5' : '2');
          path.setAttribute('stroke-linejoin', 'round');
          path.setAttribute('fill', 'none');
          svg.append(path);
          button.append(svg);
          if (op === 'resume') button.append(title);
          if (op === 'pause') lock = button;
          button.addEventListener('click', e => {
            if (!e.isTrusted || stopped || editing() || document.visibilityState !== 'visible') return;
            command = op === 'pause' && pinned ? 'resume' : op;
            touch('manual');
          });
          actions.push(button);
          box.append(button);
        }
        root.append(style, box);
        document.documentElement.append(host);
      }
      // A mobile page can overflow horizontally. Center on the visible
      // viewport, even when the fixed containing block is wider.
      const viewport = window.visualViewport;
      const width = Math.min(document.documentElement.clientWidth, viewport?.width ?? Infinity);
      if (width > 0) {
        host.style.left = ((viewport?.offsetLeft || 0) + width / 2) + 'px';
        host.style.maxWidth = Math.max(1, width - 16) + 'px';
        host.style.top = ((viewport?.offsetTop || 0) + 16) + 'px';
      }
      host.style.display = 'block';
      const seconds = Math.max(0, Math.ceil((3000 - (performance.now() - last)) / 1000));
      const busy = composing || pointers.size || keys.size;
      const panelState = stopped ? 'stopped' : pinned ? 'locked' : busy || seconds ? 'manual' : 'checking';
      if (host.getAttribute('data-aap-control') !== panelState) host.setAttribute('data-aap-control', panelState);
      if (stopped) {
        for (const button of actions) button.remove();
        actions = [];
        label.textContent = '已停止';
        return;
      }
      lock.title = pinned ? '解锁' : '锁定';
      lock.setAttribute('aria-label', lock.title);
      lock.setAttribute('aria-pressed', String(pinned));
      // Resume only requests a handback. Recovery still requires a quiet,
      // stable page, identity checks and a fresh observation.
      const countdown = returning ? seconds + 's 后复查' : '手动接管 · ' + seconds + 's';
      label.textContent = pinned ? '已锁定' : busy ? '手动操作中'
        : seconds ? countdown : '等待复查';
    };
    const touch = kind => {
      plannedMoves = [];
      seq++;
      last = performance.now();
      reason = kind;
      returning = kind === 'manual' && command === 'resume';
      if (kind === 'manual' || kind === 'keydown') {
        if (command === 'pause') pinned = true;
        if (command === 'resume') pinned = false;
        if (command === 'toggle') { pinned = !pinned; command = pinned ? 'pause' : 'resume'; }
        if (command === 'stop') stopped = true;
      }
      if (binding && typeof window[binding] === 'function') window[binding](stopped ? 'stop' : pinned ? 'pause' : kind);
      update();
      if (!ticker) ticker = setInterval(update, 250);
      if (!observer) {
        observer = new MutationObserver(() => { changed = performance.now(); });
        observer.observe(document, { childList: true, subtree: true, characterData: true });
      }
    };
    let cancellingPress = false;
    const receive = event => {
      // Chromium can synthesize a click on <html> even with clickCount:0.
      // Suppress only our out-of-viewport cancellation, never a user click.
      if (cancellingPress && event.clientX === -1 && event.clientY === -1
          && ['click','auxclick','contextmenu','pointerup','mouseup'].includes(event.type)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (event.type === 'click') {
        // Only the actual review button can release the lock. A CustomEvent
        // dispatched by a site during some unrelated trusted click cannot.
        if (!event.isTrusted || stopped || document.visibilityState !== 'visible') return;
        const ink = document.getElementById?.('aap-review-ink');
        const resume = ink?.shadowRoot?.querySelector('button[data-action="resume"]');
        if (resume && typeof ink[Symbol.for('aap.review.ink')] === 'function'
            && event.composedPath?.()[0] === resume && !resume.disabled) {
          command = 'resume';
          touch('manual');
        }
        return;
      }
      if (stopped) return;
      const type = event.type;
      if (['auxclick','contextmenu','mouseup'].includes(type)) return;
      if (type !== 'blur' && document.visibilityState !== 'visible') return;
      if (type === 'aap-control') {
        if (['pause', 'stop'].includes(event.detail) && command !== 'stop') {
          command = event.detail;
          touch('manual');
        }
        return;
      }
      if (!event.isTrusted) return;
      if (type === 'blur') {
        if (event.target === window) { keys.clear(); pointers.clear(); composing = false; }
        return;
      }
      // Chromium changes a pressed pointer into a native drag by emitting
      // dragstart followed by pointercancel (often at 0,0), not pointerup.
      if (type === 'dragstart') {
        nativeDrag = ownPointer !== null && !pointers.size;
        return;
      }
      if (type === 'dragend') {
        ownPointer = null;
        nativeDrag = false;
        return;
      }
      if (type === 'pointercancel' && nativeDrag && ownPointer === event.pointerId) {
        ownPointer = null;
        return;
      }
      let clientX = event.clientX, clientY = event.clientY;
      if (event.currentTarget && event.currentTarget !== window && Number.isFinite(clientX)) {
        let child = event.currentTarget;
        while (child !== window && child.frameElement) {
          const frame = child.frameElement, rect = frame.getBoundingClientRect();
          clientX = rect.left + (clientX + frame.clientLeft) * rect.width / (frame.offsetWidth || rect.width || 1);
          clientY = rect.top + (clientY + frame.clientTop) * rect.height / (frame.offsetHeight || rect.height || 1);
          child = child.parent;
        }
      }
      // Pointer IDs stay stable for one contact, even when scrolling turns
      // pointerup into pointercancel at (0,0) or moves are coalesced.
      if (event.pointerType === 'touch' && ownTouch !== null && ownTouch === event.pointerId
          && ['pointermove', 'pointerup', 'pointercancel'].includes(type)) {
        if (type !== 'pointermove') {
          ownTouch = null;
          if (type === 'pointerup') {
            compatibilityMouse = { x: clientX, y: clientY, until: performance.now() + 500 };
          }
        }
        return;
      }
      if (compatibilityMouse && event.pointerType === 'mouse' && event.sourceCapabilities?.firesTouchEvents
          && performance.now() < compatibilityMouse.until
          && Math.abs(clientX - compatibilityMouse.x) <= 1 && Math.abs(clientY - compatibilityMouse.y) <= 1) {
        if (type === 'pointerup') compatibilityMouse = null;
        return;
      }
      // Delayed or coalesced pointer samples can arrive after the dispatch
      // acknowledgement. Only consume the next exact point on our own path.
      if (type === 'pointermove' && event.pointerType !== 'touch' && plannedMoves.length) {
        const i = plannedMoves.findIndex(p => p.buttons === event.buttons
          && Math.abs(clientX - p.x) <= 1 && Math.abs(clientY - p.y) <= 1);
        if (i >= 0) {
          plannedMoves.splice(0, i + 1);
          return;
        }
      }
      const at = performance.now();
      pending = pending.filter(item => item.until > at && item.events.length);
      for (const expected of pending) {
        if (!expected.events.includes(type)) continue;
        if (type.startsWith('pointer') && Boolean(expected.touch) !== (event.pointerType === 'touch')) continue;
        const matches = type.startsWith('pointer') || type === 'wheel'
          ? Math.abs(clientX - expected.x) <= 1 && Math.abs(clientY - expected.y) <= 1
          : type.startsWith('key') ? event.key === expected.key || Boolean(expected.code && event.code === expected.code)
            : event.data === expected.text || event.data == null && expected.key != null;
        if (matches) {
          if (expected.touch) ownTouch = event.pointerId;
          else if (type === 'pointerdown') ownPointer = event.pointerId;
          if (type === 'pointerup') ownPointer = null;
          expected.events.splice(expected.events.indexOf(type), 1);
          return;
        }
      }
      if (type === 'pointermove') {
        const now = performance.now();
        movement = movement.filter(t => t > now - 450);
        movement.push(now);
        if (!event.buttons && movement.length < 4) return;
      }
      if (type === 'keydown') {
        keys.add(event.code || event.key);
        if (event.altKey && event.shiftKey && !event.repeat && command !== 'stop') {
          if (event.code === 'KeyX') command = 'stop';
          if (event.code === 'KeyP') command = 'toggle';
        }
      }
      if (type === 'keyup') keys.delete(event.code || event.key);
      if (type === 'pointerdown') { ownPointer = null; pointers.add(event.pointerId); }
      if (type === 'pointerup' || type === 'pointercancel') pointers.delete(event.pointerId);
      if (type === 'compositionstart') composing = true;
      if (type === 'compositionend') composing = false;
      touch(type);
    };
    const types = ['click','auxclick','contextmenu','mouseup','dragstart','dragend','pointerdown','pointermove','pointerup','pointercancel','wheel','keydown','keyup',
      'beforeinput','compositionstart','compositionend','blur','aap-control'];
    const mounted = new WeakSet();
    const listeners = { capture: true, passive: true, signal: scope.signal };
    function watch(win) {
      let doc;
      try { doc = win === window ? document : win.document; } catch { return; }
      if (!doc || mounted.has(doc)) return;
      mounted.add(doc);
      for (const type of types) win.addEventListener(type, receive, {
        ...listeners, passive: !['click','auxclick','contextmenu','pointerup','mouseup'].includes(type),
      });
      const visit = frame => { if (frame.contentWindow) watch(frame.contentWindow); };
      doc.addEventListener?.('load', e => {
        if (e.target?.localName === 'iframe' || e.target?.localName === 'frame') visit(e.target);
      }, listeners);
      for (const frame of doc.querySelectorAll?.('iframe,frame') ?? []) visit(frame);
      // Uninspectable frames cannot relay keystrokes. Keep the task locked
      // until the user returns focus to the parent and explicitly releases it.
      win.addEventListener('blur', event => {
        if (event.target !== win) return;
        setTimeout(() => {
          if (scope.signal.aborted || document.visibilityState !== 'visible') return;
          const focused = doc.activeElement;
          if (!['iframe','frame'].includes(focused?.localName)) return;
          if (!focused.contentDocument) {
            command = 'pause';
            touch('manual');
          } else visit(focused);
        }, 0);
      }, { signal: scope.signal });
    }
    watch(window);
    const invalidateBackground = () => {
      if (binding && typeof window[binding] === 'function') window[binding]('recheck');
    };
    document.addEventListener?.('visibilitychange', invalidateBackground, { signal: scope.signal });
    window.addEventListener('pagehide', () => {
      invalidateBackground();
      window[id]?.close();
    }, { signal: scope.signal });
    Object.defineProperty(window, id, { configurable: true, value: {
      close() { hide(); scope.abort(); observer?.disconnect(); delete window[id]; },
      interrupted: () => seq > acknowledged || editing(),
      cancelling(value) { cancellingPress = value; },
      poll(next, inspect, hidden) {
        if (hidden) { hide(); acknowledged = seq; }
        if (next?.completed) pending = pending.filter(item => item.dispatch !== next.completed);
        else if (next?.moves) plannedMoves = next.moves;
        else if (next) {
          plannedMoves = [];
          const at = performance.now();
          pending = pending.filter(item => item.until > at && item.events.length).slice(-15);
          // A throttled compositor may hold touchStart for seconds. Arm one
          // exact coordinate only for this dispatch, up to the next input.
          pending = pending.filter(item => !item.touch);
          if (next.events.length) pending.push({ ...next, until: next.touch ? Infinity
            : at + (next.dispatch ? 12000 : next.events.includes('pointermove') ? 2000 : 350) });
        }
        const locked = document.documentElement?.getAttribute('data-aap-annotation-lock') === 'true';
        const state = {
          seq, reason, command, locked, background: document.visibilityState === 'hidden', stamp: performance.timeOrigin,
          busy: Boolean(keys.size || pointers.size || composing || locked),
          quiet: performance.now() - last, stable: performance.now() - changed,
        };
        command = '';
        if (inspect) {
          const account = document.querySelector('[data-account-id],[data-user-id],[aria-label*="Account"],[aria-label*="帐号"]');
          const value = account?.dataset.accountId || account?.dataset.userId || account?.ariaLabel || '';
          let hash = 0;
          for (const ch of value) hash = Math.imul(31, hash) + ch.charCodeAt(0) | 0;
          state.account = hash;
          state.origin = location.origin;
          state.auth = Boolean(document.querySelector('input[type=password],input[autocomplete=one-time-code],iframe[src*="captcha"]'));
        }
        return state;
      },
    } });
  }
  return window[id].poll(expect, sample, hidePanel);
}

function expectedInput(method, p) {
  if (method === 'Input.dispatchTouchEvent' && p.type === 'touchStart') {
    const point = p.touchPoints[0];
    return { events: ['pointerdown'], touch: true, x: point.x, y: point.y };
  }
  const events = {
    mousePressed: ['pointerdown'], mouseReleased: ['pointerup'], mouseMoved: ['pointermove'],
    mouseWheel: ['wheel'], keyDown: ['keydown','beforeinput'], rawKeyDown: ['keydown','beforeinput'],
    char: ['beforeinput'], keyUp: ['keyup'],
  }[p.type] ?? (method === 'Input.insertText' ? ['beforeinput'] : []);
  return { events, x: p.x, y: p.y, key: p.key, code: p.code, text: p.text };
}

export async function attachControl(page, { signal, trace, protectedTask = false } = {}) {
  if (controls.has(page)) throw new Error('CONTROL_ALREADY_ATTACHED');
  const id = '__aap_' + randomUUID();
  const binding = '__aapInput_' + randomUUID().replaceAll('-', '');
  const emergency = new AbortController();
  let bound = false, backgroundUntil = 0, generation = 0;
  let pathInFlight = false;
  async function moveAlong(points, buttons, dispatch) {
    if (!bound || points.length > 256) return dispatch();
    const moves = points.map(({x,y}) => ({x,y,buttons}));
    await check({ moves });
    pathInFlight = true;
    try {
      return await dispatch();
    } finally {
      pathInFlight = false;
      if (!closed && state === 'active' && !signal?.aborted) await check({ moves: [] });
    }
  }
  let state = 'active', epoch = 0, reason = '', manual = false, closed = false;
  let last, baseline, unsafe = false, interruptedAt = 0;
  const status = () => ({ state, epoch, reason });
  function transition(next, why) {
    if (state === 'stopped' || closed) return;
    if (next !== 'active') {
      interruptedAt = performance.now();
      if (state === 'active') epoch++;
    }
    const changed = state !== next;
    state = next;
    reason = why;
    if (next !== 'active') cancelHeld();
    if (next === 'stopped') emergency.abort(new Error('BROWSER_CONTROL_STOPPED'));
    if (changed) void trace?.record('browser_control', status())?.catch(() => {});
  }
  function command(op) {
    if (op === 'stop') transition('stopped', 'emergency_stop');
    else if (op === 'pause' || op === 'resume' || op === 'toggle') {
      manual = op === 'toggle' ? !manual : op === 'pause';
      transition(manual ? 'locked' : 'paused', 'manual');
    }
    return status();
  }
  const fail = code => { throw new Error('BROWSER_CONTROL_' + code); };
  async function poll(expect, sample = false, hidePanel = false) {
    signal?.throwIfAborted();
    if (state === 'stopped' || closed) fail('STOPPED');
    // Subsequent per-character probes use one short CDP request. A navigation
    // discards the listener and requires installation in the new document.
    let data;
    const ticket = generation;
    if (last && bound) {
      const result = await page.sendCDP('Runtime.evaluate', {
        expression: 'window[' + JSON.stringify(id) + ']?.poll(' + JSON.stringify(expect ?? null) + ',' + sample + ',' + hidePanel + ')',
        returnByValue: true,
      });
      data = result?.result?.value;
    }
    data ??= await page.evaluate(controlInPage, { id, expect, sample, hidePanel, binding });
    if (!Number.isFinite(data?.seq)) fail('UNAVAILABLE');
    if (data.command) command(data.command);
    if (data.locked || data.busy || (data.seq && (data.seq !== last?.seq || data.stamp !== last?.stamp))) {
      transition(manual || data.locked ? 'locked' : 'paused', data.locked ? 'annotation' : data.reason);
    }
    last = data;
    // Cache invisible pointer animation only. Every real action still polls.
    backgroundUntil = bound && data.background && ticket === generation ? performance.now() + 100 : 0;
    if (state === 'stopped' || closed) fail('STOPPED');
    return data;
  }
  async function check(expect) {
    await poll(expect);
    if (state !== 'active') { await cleanup; fail('TAKEOVER'); }
  }
  async function recover(observe) {
    await poll();
    if (state === 'active') return null;
    await drainInputs();
    if (unsafe || protectedTask) fail('RECONCILE_REQUIRED');
    for (;;) {
      const data = await poll(undefined, true);
      if (!manual && !data.busy && performance.now() - interruptedAt >= 3000
          && (!data.seq || data.quiet >= 3000) && data.stable >= 500) {
        if (data.auth || baseline.auth || baseline.account !== data.account || baseline.origin !== data.origin) {
          fail('IDENTITY_OR_AUTH_CHANGED');
        }
        const clean = await poll(undefined, true, true);
        if (clean.seq !== data.seq || clean.busy || manual) continue;
        const next = await observe();
        const after = await poll(undefined, true);
        if (manual || after.busy || after.stamp !== data.stamp || data.seq !== after.seq
            || after.account !== data.account || after.auth || after.stable < 500) continue;
        transition('active', 'reobserved');
        return next;
      }
      await delay(125, undefined, { signal });
    }
  }
  // Stagehand 3.7 routes both locator typing and page.sendCDP through this tab session.
  const target = page.mainSession?.send ? page.mainSession : page;
  const prop = target === page ? 'sendCDP' : 'send';
  const original = target[prop];
  const held = new Map();
  const pendingInputs = new Set();
  let cleanup = Promise.resolve();
  function cancelHeld() {
    if (!held.size) return;
    const releases = [...held.values()].reverse();
    held.clear();
    cleanup = cleanup.then(async () => {
      // No ordinary release on a target. Abort HTML5 drag before lifting
      // outside the viewport. Never reuse keyDown text or modifier commands.
      const mouse = releases.some(item => item.type === 'mouseReleased');
      const cancelling = value => page.evaluate(({ id, value }) => window[id]?.cancelling(value), { id, value });
      if (mouse) {
        await cancelling(true).catch(() => { unsafe = true; });
        try { await original.call(target, 'Input.cancelDragging', {}); }
        catch { unsafe = true; }
      }
      for (const release of releases) {
        const method = release.type === 'touchCancel' ? 'Input.dispatchTouchEvent'
          : release.type === 'keyUp' ? 'Input.dispatchKeyEvent' : 'Input.dispatchMouseEvent';
        try { await original.call(target, method, release); }
        catch { unsafe = true; }
      }
      if (mouse) await cancelling(false).catch(() => { unsafe = true; });
    });
  }
  async function drainInputs() {
    await Promise.allSettled([...pendingInputs]);
    cancelHeld();
    await cleanup;
  }
  let dispatchSeq = 0;
  const guarded = async function (method, params = {}, ...rest) {
    const mouse = method === 'Input.dispatchMouseEvent' && ['mousePressed', 'mouseReleased'].includes(params.type);
    const key = method === 'Input.dispatchKeyEvent' && ['rawKeyDown', 'keyDown', 'keyUp'].includes(params.type);
    const contact = method === 'Input.dispatchTouchEvent' && params.type !== 'touchMove';
    let dispatch;
    if (method.startsWith('Input.') || method === 'DOM.setFileInputFiles') {
      if (state === 'active' && params.type === 'mouseMoved' && (pathInFlight || performance.now() < backgroundUntil)) {
        signal?.throwIfAborted();
      } else {
        const expected = expectedInput(method, params);
        // The native bridge can queue a press or keystroke beyond 350 ms. Retire its exact match on acknowledgement.
        if (mouse || key || expected.events.includes('beforeinput')) {
          dispatch = ++dispatchSeq;
          expected.dispatch = dispatch;
        }
        await check(expected);
      }
    }
    if (!contact && !dispatch) return original.call(this, method, params, ...rest);
    const { button = 'left', code, windowsVirtualKeyCode, location } = params;
    const token = contact ? 'touch' : mouse ? 'mouse:' + button : 'key:' + (code || params.key || windowsVirtualKeyCode);
    const down = contact ? params.type === 'touchStart' : params.type !== 'keyUp' && params.type !== 'mouseReleased';
    const previous = held.get(token);
    if (!down) held.delete(token);
    const operation = (async () => {
      try {
        const result = await original.call(this, method, params, ...rest);
        if (down && (mouse || key || contact)) held.set(token, contact ? { type: 'touchCancel', touchPoints: [] } : mouse
          ? { type: 'mouseReleased', button, x: -1, y: -1, buttons: 0, clickCount: 0 }
          : { type: 'keyUp', key: params.key, code, windowsVirtualKeyCode, location });
        return result;
      } catch (error) {
        if (!down && previous) held.set(token, previous);
        throw error;
      } finally {
        if (dispatch && !closed) await poll({ completed: dispatch }).catch(() => {
          if (!closed && !signal?.aborted && state === 'active') transition('paused', 'input_unverified');
        });
        if (closed || state !== 'active') cancelHeld();
      }
    })();
    pendingInputs.add(operation);
    try { return await operation; }
    finally { pendingInputs.delete(operation); }
  };
  function onInput(event) {
    if (event.name !== binding || closed) return;
    generation++;
    backgroundUntil = 0;
    if (event.payload === 'recheck') return;
    if (event.payload === 'stop' || event.payload === 'pause') command(event.payload);
    else {
      const kind = /^(pointerdown|pointermove|pointerup|pointercancel|wheel|keydown|keyup|beforeinput|compositionstart|compositionend|manual)$/.test(event.payload)
        ? event.payload : 'input';
      transition(manual ? 'locked' : 'paused', kind);
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    await drainInputs();
    if (target[prop] === guarded) target[prop] = original;
    if (bound) {
      target.off('Runtime.bindingCalled', onInput);
      await page.sendCDP('Runtime.removeBinding', { name: binding }).catch(() => {});
    }
    controls.delete(page);
    await page.evaluate(controlInPage, { id, close: true }).catch(() => {});
  }
  async function switchTarget(changeTab) {
    await check();
    await drainInputs();
    await page.evaluate(controlInPage, { id, close: true });
    if (bound) await page.sendCDP('Runtime.removeBinding', { name: binding });
    try {
      return await changeTab();
    } finally {
      if (bound) await page.sendCDP('Runtime.addBinding', { name: binding });
      baseline = await poll(undefined, true);
    }
  }
  const control = { id, moveAlong, stopSignal: emergency.signal, switchTarget, status, command, check, recover, close, uncertain() { unsafe = true; } };
  controls.set(page, control);
  try {
    if (target.on && target.off && page.sendCDP) {
      await page.sendCDP('Runtime.addBinding', { name: binding });
      target.on('Runtime.bindingCalled', onInput);
      bound = true;
    }
    baseline = await poll(undefined, true);
    if (original) target[prop] = guarded;
    return control;
  } catch (error) {
    await close();
    throw error;
  }
}
