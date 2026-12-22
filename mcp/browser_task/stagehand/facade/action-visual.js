import { resolveXPathGeometryInPage } from '../../safe-scroll.mjs';

export async function moveVirtualCursor(page, { x, y, label, showCursor = true, showActionHud = true, instant = true } = {}) {
    if (!showCursor || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const op = label === 'DRAGGING' ? 'drag' : label === 'HOVER' ? 'hover' : 'move';
    await showBrowserAction(page, { x, y }, op, null, { phase: 'move', instant, showActionHud });
}

export async function triggerVirtualCursorPress(page, { x, y, op = 'click', pressed = true, button, showCursor, showActionHud } = {}) {
    await showBrowserAction(page, { x, y }, op, null, { phase: pressed ? 'down' : 'up', button, showCursor, showActionHud });
}

export async function updateActionHud(page, { op = 'scroll', showActionHud, showCursor = false } = {}) {
    await showBrowserAction(page, null, op, null, { phase: 'hud', showActionHud, showCursor });
}

// Only static module functions enter the source. Steps and page data stay in the evaluate argument.
export function withActionCursor(action) {
    const dispatch = new Function('input', `"use strict";
        const show = (${showBrowserAction.toString()});
        return (${action.toString()})(input, (node, op) => {
            try {
                const rect = node.getBoundingClientRect();
                if (!(rect.width > 0 && rect.height > 0)) return;
                let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
                for (let win = node.ownerDocument.defaultView; win !== window; win = win.parent) {
                    const frame = win.frameElement;
                    const box = frame.getBoundingClientRect();
                    x += box.left + frame.clientLeft;
                    y += box.top + frame.clientTop;
                }
                void show(null, { x, y }, op, null, { phase: 'feedback' });
            } catch { /* Detached targets must not interrupt dispatch. */ }
        });`);
    return Object.defineProperty(dispatch, 'name', { value: action.name });
}

// batch-sources.js serializes this function alone. Keep the page renderer and
// the fixed vocabulary here so neither keys nor input previews enter the DOM.
export async function showBrowserAction(page, target, op = 'click', xpath = null, options = {}) {
    const showCursor = options.showCursor !== false;
    const showActionHud = options.showActionHud !== false;
    if (!showCursor && !showActionHud && options.phase !== 'up') return;
    const actions = {
        move: ['idle', ''], hover: ['hover', '悬停'], wait: ['wait', '等待'],
        click: ['press', '点击'], dblclick: ['press', '双击'], right_click: ['press', '右键'],
        check: ['idle', '勾选'], select: ['idle', '选择'], drag: ['drag', '拖动'],
        type: ['type', '输入'], fill: ['type', '填写'], press: ['idle', '按键'],
        scroll: ['idle', '滚动'],
    };
    const [state, hint] = Object.hasOwn(actions, op) ? actions[op] : actions.move;
    let point = null;
    if (xpath && typeof resolveXPathGeometryInPage === 'function') {
        point = await page.evaluate(resolveXPathGeometryInPage, { xpath, mode: 'center' }).catch(() => null);
    }
    if (!point) point = typeof target?.centroid === 'function' ? await target.centroid({ timeout: 600 }).catch(() => null) : target;
    const hasPoint = Number.isFinite(point?.x) && Number.isFinite(point?.y);

    function render({ x, y, state, hint, showCursor, showActionHud, instant, phase, button }) {
        const overlay = (id, styles) => {
            const node = document.createElement('aap-visual');
            node.id = id;
            node.setAttribute('aria-hidden', 'true');
            Object.assign(node.style, {
                all: 'initial', position: 'fixed', display: 'block', pointerEvents: 'none',
                zIndex: '2147483647', ...styles,
            });
            (document.documentElement || document.body).append(node);
            return node;
        };
        const expire = (node, delay) => {
            clearTimeout(node.__browserTaskTimeout);
            node.__browserTaskTimeout = setTimeout(() => { node.__aapRelease?.(); node.remove(); }, delay);
        };
        const cursorId = '__browser_task_virtual_pointer';
        const ringId = '__browser_task_click_ring';
        const hudId = '__browser_task_action_hud';
        const atPoint = Number.isFinite(x) && Number.isFinite(y);
        let cursor = document.getElementById(cursorId);
        const oldHud = document.getElementById(hudId);
        const movingDrag = phase === 'move' && state === 'drag';
        if (!movingDrag) {
            cursor?.__aapRelease?.();
            oldHud?.__aapRelease?.();
            document.getElementById(ringId)?.remove();
            oldHud?.remove();
        }
        if (phase === 'up') return;
        if (!showCursor && phase !== 'hud') cursor?.remove();

        function showHint(deferred = false) {
            if (!showActionHud || !hint) return;
            const hud = overlay(hudId, {
                bottom: '18px', left: '50%', transform: 'translateX(-50%)', color: '#fff',
                background: '#202538e6', padding: '4px 12px', borderRadius: '99px',
                font: '500 12px/1.4 system-ui,sans-serif', whiteSpace: 'nowrap',
            });
            hud.textContent = hint;
            hud.style.display = deferred ? 'none' : 'block';
            expire(hud, deferred ? 5000 : 1250);
            return hud;
        }
        let setState = () => {};
        if (showCursor && (atPoint || cursor)) {
            if (!cursor) {
                cursor = overlay(cursorId, { left: '0', top: '0', width: '0', height: '0', willChange: 'transform' });
                // SVG nodes avoid HTML sinks on pages enforcing Trusted Types.
                const svgNode = (parent, tag, attrs) => {
                    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
                    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
                    parent.append(el);
                    return el;
                };
                const svg = svgNode(cursor, 'svg', { id: '__aap_ptr_svg', viewBox: '0 0 18 18' });
                Object.assign(svg.style, {
                    position: 'absolute', width: '18px', height: '18px', left: '0', top: '0',
                    overflow: 'visible', pointerEvents: 'none',
                });
                const wing = svgNode(svg, 'g', { id: '__aap_wing' });
                Object.assign(wing.style, { transformOrigin: '2px 2px', transition: 'transform 120ms ease-out' });
                svgNode(wing, 'path', {
                    d: 'M1.86,3.12Q1.15,1.15 3.12,1.86L15.58,6.35Q17.76,7.14 15.62,8.05L10.92,10.05Q10.31,10.31 10.05,10.92L8.05,15.62Q7.14,17.76 6.35,15.58Z',
                    fill: '#111111', stroke: 'white', 'stroke-width': 2,
                    'stroke-linejoin': 'round', 'paint-order': 'stroke fill',
                });
                const badge = svgNode(svg, 'g', { id: '__aap_ptr_badge', transform: 'translate(19 19) scale(.7)' });
                svgNode(badge, 'circle', { r: 9, stroke: '#fff', 'stroke-width': 1.8 });
                svgNode(badge, 'path', { fill: 'none', stroke: '#fff', 'stroke-width': 1.5, 'stroke-linecap': 'round' });
            }
            if (atPoint) {
                cursor.style.transition = instant ? 'none' : 'transform 110ms ease-out';
                cursor.style.transform = 'translate(' + (x - 2) + 'px,' + (y - 2) + 'px)';
            }
            setState = next => {
                cursor.setAttribute('data-state', next);
                const wing = cursor.querySelector('#__aap_wing');
                const badge = cursor.querySelector('#__aap_ptr_badge');
                wing.style.transition = next === 'press' || next === 'idle' ? 'none' : 'transform 120ms ease-out';
                wing.style.transform = next === 'press' ? 'scale(.84)' : next === 'hover' ? 'rotate(9deg) scale(1.06)' : next === 'drag' ? 'rotate(-12deg)' : 'none';
                const icons = {
                    type: 'M-3 -5H3M0 -5V5M-3 5H3',
                    drag: 'M-5 0H5M0 -5V5M-2 -3L0 -5 2 -3M-2 3L0 5 2 3M-3 -2L-5 0 -3 2M3 -2L5 0 3 2',
                    wait: 'M0 -5A5 5 0 1 1 -5 0',
                };
                badge.style.display = icons[next] ? 'inline' : 'none';
                badge.setAttribute('fill', next === 'wait' ? '#6756f1' : '#202538');
                const glyph = badge.querySelector('path');
                glyph.setAttribute('d', icons[next] || 'M0 0');
                glyph.getAnimations?.().forEach(a => a.cancel());
                if (next === 'wait') glyph.animate?.([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 1000, iterations: Infinity });
            };
            if (phase !== 'down' && !movingDrag) setState(state === 'press' ? 'idle' : state);
            const lifetime = phase === 'hud' && (state === 'wait' || state === 'type') ? 180000 : 5000;
            expire(cursor, lifetime);
            cursor.__fade?.cancel();
            cursor.__fade = cursor.animate?.([{ opacity: 1 }, { opacity: 0 }], {
                delay: lifetime - 250, duration: 250, fill: 'forwards',
            });
            if (phase === 'feedback' && state === 'press') {
                cursor.querySelector('#__aap_wing').animate?.(
                    [{ transform: 'scale(.8)' }, { transform: 'none' }], { duration: 180 });
            }
        }
        if (phase === 'hud') showHint();
        if (phase !== 'down' || !atPoint) return;
        const hiddenHud = showCursor ? null : showHint(true);
        const owner = showCursor ? cursor : hiddenHud;
        if (!owner) return;

        // A preview is only a destination. No button is held until the page
        // receives the matching native down. Clear in the release event itself,
        // before the next paint or the next host round trip.
        setState('idle');
        const scope = new AbortController();
        const listen = { capture: true, passive: true, signal: scope.signal };
        let pointerId, ring, hud;
        const finish = () => {
            scope.abort();
            ring?.remove();
            hud?.remove();
            hiddenHud?.remove();
            delete owner.__aapRelease;
            setState('idle');
        };
        owner.__aapRelease = finish;
        const start = event => {
            if (!event.isTrusted || pointerId !== undefined || event.pointerType !== 'mouse'
                || event.button !== button || Math.abs(event.clientX-x) > 1 || Math.abs(event.clientY-y) > 1) return;
            pointerId = event.pointerId;
            setState(state);
            hud = hiddenHud || showHint();
            if (hud) hud.style.display = 'block';
            if (!showCursor || state !== 'press') return;
            ring = overlay(ringId, {
                left: Math.round(x - 16) + 'px', top: Math.round(y - 16) + 'px',
                width: '32px', height: '32px', border: '2px solid #6756f1',
                borderRadius: '50%', boxSizing: 'border-box', background: '#6756f125', zIndex: '2147483646',
            });
        };
        window.addEventListener('pointerdown', start, listen);
        if (state === 'drag') {
            window.addEventListener('pointermove', event => {
                if (cursor && event.isTrusted && event.pointerId === pointerId) {
                    cursor.style.transform = 'translate(' + (event.clientX - 2) + 'px,' + (event.clientY - 2) + 'px)';
                }
            }, listen);
        }
        for (const type of ['pointerup', 'pointercancel']) {
            window.addEventListener(type, e => {
                if (e.isTrusted && e.pointerId === pointerId) finish();
            }, listen);
        }
        window.addEventListener('mouseup', e => {
            if (e.isTrusted && e.button === button) finish();
        }, listen);
        for (const type of ['blur', 'pagehide', 'dragend', 'drop']) {
            window.addEventListener(type, e => {
                if (e.isTrusted && (type !== 'blur' || e.target === window)) finish();
            }, listen);
        }
        document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); }, listen);
    }

    const args = {
        x: hasPoint ? point.x : null, y: hasPoint ? point.y : null, showCursor, showActionHud, state, hint,
        button: options.button === 'right' || op === 'right_click' ? 2 : options.button === 'middle' ? 1 : 0,
    };
    try {
        if (!page) return render({ ...args, phase: 'feedback', instant: state !== 'drag' });
        if (!options.phase) {
            // The caller may still reject this target. Do not imply dispatch.
            if (showCursor && hasPoint) {
                await page.evaluate(render, { ...args, state: 'idle', phase: 'move', instant: false });
                await new Promise(resolve => setTimeout(resolve, 120));
            }
            return;
        }
        await page.evaluate(render, { ...args, phase: options.phase, instant: options.instant !== false });
    } catch {
        // Detached documents must never prevent the underlying operation.
    }
}
