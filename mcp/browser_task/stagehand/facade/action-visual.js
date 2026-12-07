import { resolveXPathGeometryInPage } from '../../safe-scroll.mjs';

function opLabelMeta(op = 'click', options = {}) {
    const isLeftClick = op === 'click' || op === 'dblclick';
    const isRightClick = op === 'right_click';
    const isDrag = op === 'drag';
    const isKeyOp = op === 'press' || op === 'type' || op === 'fill';
    const mouseLabel = op === 'click' ? 'LEFT CLICK'
        : op === 'dblclick' ? 'DOUBLE CLICK'
        : op === 'right_click' ? 'RIGHT CLICK'
        : op === 'hover' ? 'HOVER'
        : op === 'drag' ? 'DRAG'
        : op === 'scroll' ? 'SCROLL'
        : op === 'fill' ? 'INPUT'
        : op === 'type' ? 'TYPE'
        : op === 'select' ? 'SELECT'
        : op === 'press' ? (options.key ? `KEY: ${options.key}` : 'KEY PRESS')
        : String(op || 'CLICK').toUpperCase();
    const keyHudText = op === 'press'
        ? `Key: ${options.key || 'Key'}`
        : op === 'type' || op === 'fill'
            ? (op === 'fill' ? 'Fill Input' : 'Type')
            : isRightClick
                ? 'Right Click'
                : isLeftClick
                    ? (op === 'dblclick' ? 'Double Click' : 'Left Click')
                    : isDrag
                        ? 'Drag & Drop'
                        : op === 'select'
                            ? 'Select Option'
                            : null;
    const hudKind = isKeyOp ? 'keyboard' : 'mouse';
    return { isLeftClick, isRightClick, isDrag, isKeyOp, mouseLabel, keyHudText, hudKind };
}

/**
 * 在页面内瞬时或平滑更新虚拟光标位置（拟人模式下每帧传 instant: true 关闭 CSS transition，
 * 让虚拟指针与真实 CDP mouseMoved 轨迹 100% 同步跟手）。
 */
export async function moveVirtualCursor(page, {
    x,
    y,
    label,
    showCursor = true,
    showActionHud = true,
    instant = true,
} = {}) {
    if (!showCursor || !Number.isFinite(x) || !Number.isFinite(y)) return;
    try {
        await page.evaluate(({ x, y, label, showActionHud, instant }) => {
            let cursor = document.getElementById('__browser_task_virtual_pointer');
            if (!cursor) {
                cursor = document.createElement('aap-visual');
                cursor.id = '__browser_task_virtual_pointer';
                cursor.setAttribute('aria-hidden', 'true');
                Object.assign(cursor.style, {
                    all: 'initial', display: 'block', position: 'fixed', pointerEvents: 'none', zIndex: '2147483647',
                    left: '0', top: '0', width: '0', height: '0',
                    transition: instant ? 'none' : 'transform 110ms ease-out',
                    willChange: 'transform',
                });
                cursor.innerHTML =
                    '<svg id="__aap_ptr_svg" width="28" height="28" viewBox="0 0 28 28" style="display:block;transform-origin:4px 2px;transition:transform 75ms ease-out;filter:drop-shadow(0 2px 5px rgba(15,23,42,0.45));">' +
                    '<path d="M4 2 L4 22 L9.5 17 L13.5 25 L16.8 23.4 L12.8 15.5 L20 15.5 Z" fill="#155eef" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>' +
                    '</svg>' +
                    '<div id="__aap_ptr_badge" style="position:absolute;left:22px;top:18px;background:rgba(21,94,239,0.94);color:#fff;font:700 10px/1.2 system-ui,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.35);display:none;"></div>';
                (document.documentElement || document.body).append(cursor);
            } else {
                cursor.style.transition = instant ? 'none' : 'transform 110ms ease-out';
            }
            const badge = cursor.querySelector('#__aap_ptr_badge');
            if (badge) {
                if (showActionHud && label) {
                    badge.style.display = 'block';
                    badge.textContent = label;
                } else if (label === '') {
                    badge.style.display = 'none';
                }
            }
            clearTimeout(cursor.__browserTaskTimeout);
            cursor.__browserTaskTimeout = setTimeout(() => cursor.remove(), 5000);
            cursor.style.transform = 'translate(' + Math.round(x - 4) + 'px,' + Math.round(y - 2) + 'px)';
        }, { x, y, label, showActionHud, instant });
    } catch {}
}

/**
 * 在页面内触发指针按压缩放态 + 扩散水波纹点击光环 + 底部动作 HUD。
 */
export async function triggerVirtualCursorPress(page, {
    x,
    y,
    op = 'click',
    key,
    showCursor = true,
    showActionHud = true,
    pressed = true,
} = {}) {
    if (!showCursor && !showActionHud) return;
    const { isLeftClick, isRightClick, isDrag, isKeyOp, mouseLabel, keyHudText, hudKind } = opLabelMeta(op, { key });
    const hasPoint = Number.isFinite(x) && Number.isFinite(y);
    try {
        await page.evaluate(({ hasPoint, x, y, showCursor, showActionHud, pressed, isLeftClick, isRightClick, isDrag, isKeyOp, mouseLabel, keyHudText, hudKind }) => {
            const cursor = document.getElementById('__browser_task_virtual_pointer');
            if (cursor && showCursor) {
                const svg = cursor.querySelector('#__aap_ptr_svg');
                if (svg) {
                    svg.style.transform = pressed ? 'scale(0.84)' : 'scale(1)';
                }
                const badge = cursor.querySelector('#__aap_ptr_badge');
                if (badge && pressed) {
                    badge.style.display = showActionHud ? 'block' : 'none';
                    badge.textContent = mouseLabel;
                }
                clearTimeout(cursor.__browserTaskTimeout);
                cursor.__browserTaskTimeout = setTimeout(() => cursor.remove(), 5000);
            }
            if (pressed && showCursor && hasPoint && (isLeftClick || isRightClick || isDrag || isKeyOp)) {
                let ring = document.getElementById('__browser_task_click_ring');
                if (ring) ring.remove();
                ring = document.createElement('aap-visual');
                ring.id = '__browser_task_click_ring';
                ring.setAttribute('aria-hidden', 'true');
                const color = isRightClick ? '#f97316' : isDrag ? '#8b5cf6' : isLeftClick ? '#ef4444' : '#155eef';
                const bg = isRightClick ? 'rgba(249,115,22,0.22)' : isDrag ? 'rgba(139,92,246,0.22)' : isLeftClick ? 'rgba(239,68,68,0.18)' : 'rgba(21,94,239,0.16)';
                Object.assign(ring.style, {
                    all: 'initial', display: 'block', position: 'fixed', pointerEvents: 'none', zIndex: '2147483646', boxSizing: 'border-box',
                    left: Math.round(x - 22) + 'px', top: Math.round(y - 22) + 'px', width: '44px', height: '44px',
                    border: '3px solid ' + color, borderRadius: '50%',
                    background: bg,
                    boxShadow: '0 0 0 4px ' + bg,
                    animation: 'aapClickRipple 560ms cubic-bezier(0.16, 1, 0.3, 1) forwards',
                });
                ring.innerHTML =
                    '<style>' +
                    '@keyframes aapClickRipple{0%{transform:scale(0.38);opacity:0.98;}65%{transform:scale(1.12);opacity:0.65;}100%{transform:scale(1.48);opacity:0;}}' +
                    '@keyframes aapClickPulseDot{0%{transform:translate(-50%,-50%) scale(1);opacity:0.95;}100%{transform:translate(-50%,-50%) scale(0.2);opacity:0;}}' +
                    '</style>' +
                    '<span style="position:absolute;left:50%;top:50%;width:10px;height:10px;border-radius:50%;background:' + color + ';animation:aapClickPulseDot 420ms ease-out forwards;"></span>';
                (document.documentElement || document.body).append(ring);
                setTimeout(() => { if (ring.isConnected) ring.remove(); }, 650);
            }
            if (pressed && showActionHud && keyHudText) {
                let hud = document.getElementById('__browser_task_action_hud');
                if (!hud) {
                    hud = document.createElement('aap-visual');
                    hud.id = '__browser_task_action_hud';
                    hud.setAttribute('aria-hidden', 'true');
                    Object.assign(hud.style, {
                        all: 'initial', display: 'inline-flex', alignItems: 'center', gap: '7px',
                        position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)',
                        zIndex: '2147483647', pointerEvents: 'none',
                        background: 'rgba(15, 23, 42, 0.90)', color: '#f8fafc',
                        border: '1px solid rgba(148, 163, 184, 0.45)', borderRadius: '999px',
                        padding: '6px 16px', font: '600 13px/1.3 system-ui, -apple-system, sans-serif',
                        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', whiteSpace: 'nowrap',
                        backdropFilter: 'blur(6px)',
                    });
                    (document.documentElement || document.body).append(hud);
                }
                const iconSvg = hudKind === 'keyboard'
                    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h8"/></svg>'
                    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;"><rect x="6" y="2" width="12" height="20" rx="6"/><path d="M12 6v4"/></svg>';
                const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                hud.innerHTML = iconSvg + '<span>' + esc(keyHudText) + '</span>';
                clearTimeout(hud.__browserTaskTimeout);
                hud.__browserTaskTimeout = setTimeout(() => hud.remove(), 1800);
            }
        }, { hasPoint, x: x ?? 0, y: y ?? 0, showCursor, showActionHud, pressed, isLeftClick, isRightClick, isDrag, isKeyOp, mouseLabel, keyHudText, hudKind });
    } catch {}
}

/**
 * 更新底部操作提示 HUD（打字预览、快捷键、滚动方向等）。
 */
export async function updateActionHud(page, { text, kind, showActionHud = true } = {}) {
    if (!showActionHud || !text) return;
    try {
        await page.evaluate(({ text, kind }) => {
            let hud = document.getElementById('__browser_task_action_hud');
            if (!hud) {
                hud = document.createElement('aap-visual');
                hud.id = '__browser_task_action_hud';
                hud.setAttribute('aria-hidden', 'true');
                Object.assign(hud.style, {
                    all: 'initial', display: 'inline-flex', alignItems: 'center', gap: '7px',
                    position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)',
                    zIndex: '2147483647', pointerEvents: 'none',
                    background: 'rgba(15, 23, 42, 0.90)', color: '#f8fafc',
                    border: '1px solid rgba(148, 163, 184, 0.45)', borderRadius: '999px',
                    padding: '6px 16px', font: '600 13px/1.3 system-ui, -apple-system, sans-serif',
                    boxShadow: '0 6px 20px rgba(0,0,0,0.35)', whiteSpace: 'nowrap',
                    backdropFilter: 'blur(6px)',
                });
                (document.documentElement || document.body).append(hud);
            }
            const cleanText = String(text).replace(/^(?:⌨|🖱|▾)\s*/u, '');
            const isKey = kind === 'keyboard' || /^⌨/u.test(String(text));
            const iconSvg = isKey
                ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h8"/></svg>'
                : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="flex:none;"><rect x="6" y="2" width="12" height="20" rx="6"/><path d="M12 6v4"/></svg>';
            const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            hud.innerHTML = iconSvg + '<span>' + esc(cleanText) + '</span>';
            clearTimeout(hud.__browserTaskTimeout);
            hud.__browserTaskTimeout = setTimeout(() => hud.remove(), 1800);
        }, { text, kind });
    } catch {}
}

export async function showBrowserAction(page, target, op = 'click', xpath = null, options = {}) {
    // 须保持函数体自包含（会被 batch-sources.js 通过 .toString() 注入隔离执行器，不得强依赖外部闭包变量）
    const showCursor = options.showCursor !== false;
    const showActionHud = options.showActionHud !== false;
    if (!showCursor && !showActionHud) return;
    let point = null;
    if (xpath && typeof resolveXPathGeometryInPage === 'function') {
        point = await page.evaluate(resolveXPathGeometryInPage, { xpath, mode: 'center' }).catch(() => null);
    }
    if (!point) {
        point = typeof target?.centroid === 'function' ? await target.centroid({ timeout: 600 }).catch(() => null) : target;
    }
    const hasPoint = Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
    const isLeftClick = op === 'click' || op === 'dblclick';
    const isRightClick = op === 'right_click';
    const isDrag = op === 'drag';
    const isKeyOp = op === 'press' || op === 'type' || op === 'fill';
    const mouseLabel = op === 'click' ? 'LEFT CLICK'
        : op === 'dblclick' ? 'DOUBLE CLICK'
        : op === 'right_click' ? 'RIGHT CLICK'
        : op === 'hover' ? 'HOVER'
        : op === 'drag' ? 'DRAG'
        : op === 'scroll' ? 'SCROLL'
        : op === 'fill' ? 'INPUT'
        : op === 'type' ? 'TYPE'
        : op === 'select' ? 'SELECT'
        : op === 'press' ? (options.key ? `KEY: ${options.key}` : 'KEY PRESS')
        : String(op || 'CLICK').toUpperCase();
    const keyHudText = op === 'press'
        ? `Key: ${options.key || 'Key'}`
        : op === 'type' || op === 'fill'
            ? (op === 'fill' ? 'Fill Input' : 'Type')
            : isRightClick
                ? 'Right Click'
                : isLeftClick
                    ? (op === 'dblclick' ? 'Double Click' : 'Left Click')
                    : isDrag
                        ? 'Drag & Drop'
                        : op === 'select'
                            ? 'Select Option'
                            : null;

    try {
        // 第 1 步：先移动虚拟鼠标到目标点（不提前出光环，避免光环先出、鼠标后到）
        if (showCursor && hasPoint) {
            await page.evaluate(({ x, y, showActionHud, mouseLabel }) => {
                let ring = document.getElementById('__browser_task_click_ring');
                if (ring) ring.remove();
                let cursor = document.getElementById('__browser_task_virtual_pointer');
                if (!cursor) {
                    cursor = document.createElement('aap-visual');
                    cursor.id = '__browser_task_virtual_pointer';
                    cursor.setAttribute('aria-hidden', 'true');
                    Object.assign(cursor.style, {
                        all: 'initial', display: 'block', position: 'fixed', pointerEvents: 'none', zIndex: '2147483647',
                        left: '0', top: '0', width: '0', height: '0',
                        transition: 'transform 110ms ease-out',
                    });
                    cursor.innerHTML =
                        '<svg id="__aap_ptr_svg" width="28" height="28" viewBox="0 0 28 28" style="display:block;transform-origin:4px 2px;transition:transform 75ms ease-out;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.45));">' +
                        '<path d="M4 2 L4 22 L9.5 17 L13.5 25 L16.8 23.4 L12.8 15.5 L20 15.5 Z" fill="#155eef" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>' +
                        '</svg>' +
                        '<div id="__aap_ptr_badge" style="position:absolute;left:22px;top:18px;background:#155eef;color:#fff;font:700 10px/1.2 system-ui,sans-serif;padding:2px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.35);"></div>';
                    (document.documentElement || document.body).append(cursor);
                }
                const badge = cursor.querySelector('#__aap_ptr_badge');
                if (badge) {
                    badge.style.display = showActionHud ? 'block' : 'none';
                    badge.textContent = mouseLabel;
                }
                clearTimeout(cursor.__browserTaskTimeout);
                cursor.__browserTaskTimeout = setTimeout(() => cursor.remove(), 4000);
                cursor.style.transform = 'translate(' + Math.round(x - 4) + 'px,' + Math.round(y - 2) + 'px)';
            }, { x: point.x, y: point.y, showActionHud, mouseLabel });
            // 等待鼠标滑动动画到达目标坐标，再同步点亮光环
            await new Promise(r => setTimeout(r, 120));
        }

        // 第 2 步：鼠标到达瞬间，在尖端同步点亮扩散水波纹光环与底部按键/操作 HUD
        await page.evaluate(({ hasPoint, x, y, showCursor, showActionHud, isLeftClick, isRightClick, isDrag, isKeyOp, keyHudText }) => {
            if (showCursor && hasPoint && (isLeftClick || isRightClick || isDrag || isKeyOp)) {
                let ring = document.getElementById('__browser_task_click_ring');
                if (ring) ring.remove();
                ring = document.createElement('aap-visual');
                ring.id = '__browser_task_click_ring';
                ring.setAttribute('aria-hidden', 'true');
                const color = isRightClick ? '#f97316' : isDrag ? '#8b5cf6' : isLeftClick ? '#ef4444' : '#155eef';
                const bg = isRightClick ? 'rgba(249,115,22,0.20)' : isDrag ? 'rgba(139,92,246,0.20)' : isLeftClick ? 'rgba(239,68,68,0.18)' : 'rgba(21,94,239,0.14)';
                Object.assign(ring.style, {
                    all: 'initial', display: 'block', position: 'fixed', pointerEvents: 'none', zIndex: '2147483646', boxSizing: 'border-box',
                    left: Math.round(x - 20) + 'px', top: Math.round(y - 20) + 'px', width: '40px', height: '40px',
                    border: '3px solid ' + color, borderRadius: '50%',
                    background: bg,
                    boxShadow: '0 0 0 4px ' + bg,
                    animation: 'aapClickRipple 560ms cubic-bezier(0.16, 1, 0.3, 1) forwards',
                });
                ring.innerHTML =
                    '<style>@keyframes aapClickRipple{0%{transform:scale(0.4);opacity:0.95;}65%{transform:scale(1.1);opacity:0.65;}100%{transform:scale(1.45);opacity:0;}}</style>' +
                    '<span style="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:8px;height:8px;border-radius:50%;background:' + color + ';"></span>';
                (document.documentElement || document.body).append(ring);
                setTimeout(() => { if (ring.isConnected) ring.remove(); }, 850);
            }
            if (showActionHud && keyHudText) {
                let hud = document.getElementById('__browser_task_action_hud');
                if (!hud) {
                    hud = document.createElement('aap-visual');
                    hud.id = '__browser_task_action_hud';
                    hud.setAttribute('aria-hidden', 'true');
                    Object.assign(hud.style, {
                        all: 'initial', display: 'block', position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)',
                        zIndex: '2147483647', pointerEvents: 'none',
                        background: 'rgba(15, 23, 42, 0.88)', color: '#f8fafc',
                        border: '1px solid rgba(148, 163, 184, 0.45)', borderRadius: '999px',
                        padding: '6px 14px', font: '600 13px/1.3 system-ui, -apple-system, sans-serif',
                        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', whiteSpace: 'nowrap',
                    });
                    (document.documentElement || document.body).append(hud);
                }
                hud.textContent = keyHudText;
                clearTimeout(hud.__browserTaskTimeout);
                hud.__browserTaskTimeout = setTimeout(() => hud.remove(), 1600);
            }
        }, { hasPoint, x: point?.x ?? 0, y: point?.y ?? 0, showCursor, showActionHud, isLeftClick, isRightClick, isDrag, isKeyOp, keyHudText });
    } catch {}
}
