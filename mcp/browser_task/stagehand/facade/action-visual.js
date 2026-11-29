export async function showBrowserAction(page, target, op = 'click', xpath = null, options = {}) {
    const showCursor = options.showCursor !== false;
    const showActionHud = options.showActionHud !== false;
    if (!showCursor && !showActionHud) return;
    let point = null;
    if (xpath) {
        point = await page.evaluate(xp => {
            const evalStep = (root, seg) => {
                if (!root || !seg) return null;
                const doc = root.nodeType === 9 ? root : (root.ownerDocument || document);
                const expr = root.nodeType === 9 ? seg : (seg.startsWith('/') ? '.' + seg : './' + seg);
                try {
                    const n = doc.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
                    if (n) return n;
                } catch {}
                return null;
            };
            let el = null;
            if (!xp.includes('//')) el = evalStep(document, xp);
            else {
                const segs = xp.split('//');
                el = evalStep(document, segs[0]);
                for (let i = 1; i < segs.length && el; i++) {
                    const host = el.nodeType === 3 ? el.parentElement : el;
                    if (!host?.shadowRoot) { el = null; break; }
                    el = evalStep(host.shadowRoot, segs[i]);
                }
            }
            if (el?.nodeType === 3) el = el.parentElement;
            if (!el || el.nodeType !== 1) return null;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, xpath).catch(() => null);
    }
    if (!point) {
        point = typeof target?.centroid === 'function' ? await target.centroid({ timeout: 600 }).catch(() => null) : target;
    }
    const hasPoint = Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
    const isLeftClick = op === 'click' || op === 'dblclick';
    const isRightClick = op === 'right_click';
    const isKeyOp = op === 'press' || op === 'type' || op === 'fill';
    const mouseLabel = op === 'click' ? 'LEFT CLICK'
        : op === 'dblclick' ? 'DOUBLE CLICK'
        : op === 'right_click' ? 'RIGHT CLICK'
        : op === 'hover' ? 'HOVER'
        : op === 'drag' ? 'DRAG'
        : op === 'scroll' ? 'SCROLL'
        : op === 'fill' ? 'INPUT'
        : op === 'type' ? 'TYPE'
        : op === 'press' ? (options.key ? `KEY: ${options.key}` : 'KEY PRESS')
        : op.toUpperCase();
    const keyHudText = op === 'press'
        ? `⌨ ${options.key || 'Key'}`
        : op === 'type' || op === 'fill'
            ? `⌨ ${op === 'fill' ? 'Fill Input' : 'Type'}`
            : isRightClick
                ? '🖱 Right Click'
                : isLeftClick
                    ? (op === 'dblclick' ? '🖱 Double Click' : '🖱 Left Click')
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
                        '<svg width="28" height="28" viewBox="0 0 28 28" style="display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.45));">' +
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

        // 第 2 步：鼠标到达瞬间，在尖端同步点亮光环（左键红、右键橙、其他蓝）与底部按键/操作 HUD
        await page.evaluate(({ hasPoint, x, y, showCursor, showActionHud, isLeftClick, isRightClick, isKeyOp, keyHudText }) => {
            if (showCursor && hasPoint && (isLeftClick || isRightClick || isKeyOp)) {
                let ring = document.getElementById('__browser_task_click_ring');
                if (ring) ring.remove();
                ring = document.createElement('aap-visual');
                ring.id = '__browser_task_click_ring';
                ring.setAttribute('aria-hidden', 'true');
                const color = isRightClick ? '#f97316' : isLeftClick ? '#ef4444' : '#155eef';
                const bg = isRightClick ? 'rgba(249,115,22,0.20)' : isLeftClick ? 'rgba(239,68,68,0.18)' : 'rgba(21,94,239,0.14)';
                Object.assign(ring.style, {
                    all: 'initial', display: 'block', position: 'fixed', pointerEvents: 'none', zIndex: '2147483646', boxSizing: 'border-box',
                    left: Math.round(x - 20) + 'px', top: Math.round(y - 20) + 'px', width: '40px', height: '40px',
                    border: '3px solid ' + color, borderRadius: '50%',
                    background: bg,
                    boxShadow: '0 0 0 4px ' + bg,
                });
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
                        border: '1px solid rgba(148, 163, 184, 0.45)', borderRadius: '8px',
                        padding: '6px 14px', font: '600 13px/1.3 system-ui, -apple-system, sans-serif',
                        boxShadow: '0 6px 20px rgba(0,0,0,0.35)', whiteSpace: 'nowrap',
                    });
                    (document.documentElement || document.body).append(hud);
                }
                hud.textContent = keyHudText;
                clearTimeout(hud.__browserTaskTimeout);
                hud.__browserTaskTimeout = setTimeout(() => hud.remove(), 1600);
            }
        }, { hasPoint, x: point?.x ?? 0, y: point?.y ?? 0, showCursor, showActionHud, isLeftClick, isRightClick, isKeyOp, keyHudText });
    } catch {}
}
