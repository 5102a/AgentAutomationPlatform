export async function showBrowserAction(page, target, highlight = true) {
    const point = typeof target.centroid === 'function' ? await target.centroid({ timeout: 600 }).catch(() => null) : target;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    try {
        await page.evaluate(({ x, y, highlight }) => {
            const base = { all: 'initial', position: 'fixed', pointerEvents: 'none', zIndex: '2147483647', boxSizing: 'border-box' };
            const marker = (id, style) => {
                let node = document.getElementById(id);
                if (!node) {
                    node = document.createElement('div');
                    node.id = id;
                    node.setAttribute('aria-hidden', 'true');
                    Object.assign(node.style, base, style);
                    (document.body || document.documentElement).append(node);
                }
                clearTimeout(node.__browserTaskTimeout);
                node.__browserTaskTimeout = setTimeout(() => node.remove(), 2200);
                return node;
            };
            const hit = document.elementFromPoint(x, y);
            if (highlight && hit && hit !== document.body && hit !== document.documentElement) {
                const target = hit.closest('a,button,input,textarea,select,[role=button],[role=link],[contenteditable]') || hit;
                const rect = target.getBoundingClientRect();
                const outline = marker('__browser_task_target_outline', {
                    border: '2px solid #186fff', borderRadius: '5px',
                    background: '#186fff2b', boxShadow: '0 0 0 2px #fff9',
                });
                Object.assign(outline.style, {
                    left: rect.left + 'px', top: rect.top + 'px',
                    width: rect.width + 'px', height: rect.height + 'px',
                });
            }
            const cursor = marker('__browser_task_virtual_pointer', {
                left: '0', top: '0', width: '25px', height: '25px',
                border: '3px solid white', borderRadius: '50%', background: '#155eef',
                boxShadow: '0 0 0 3px #155eef66, 0 2px 8px #0008',
                transition: 'transform 100ms ease-out',
            });
            cursor.style.transform = 'translate(' + (x - 12) + 'px,' + (y - 12) + 'px)';
        }, { x: point.x, y: point.y, highlight });
    } catch {}
    if (highlight && typeof target.highlight === 'function') {
        await target.highlight({
            durationMs: 420,
            borderColor: { r: 24, g: 111, b: 255, a: 1 },
            contentColor: { r: 24, g: 111, b: 255, a: 0.2 },
        }).catch(() => {});
    }
}
