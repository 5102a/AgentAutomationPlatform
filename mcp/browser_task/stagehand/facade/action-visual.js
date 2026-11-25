export async function showBrowserAction(page, target) {
    const point = typeof target.centroid === 'function' ? await target.centroid({ timeout: 600 }).catch(() => null) : target;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    try {
        await page.evaluate(({ x, y }) => {
            let cursor = document.getElementById('__browser_task_virtual_pointer');
            if (!cursor) {
                cursor = document.createElement('div');
                cursor.id = '__browser_task_virtual_pointer';
                cursor.setAttribute('aria-hidden', 'true');
                Object.assign(cursor.style, {
                    all: 'initial', position: 'fixed', pointerEvents: 'none', zIndex: '2147483647', boxSizing: 'border-box',
                    left: '0', top: '0', width: '25px', height: '25px',
                    border: '3px solid white', borderRadius: '50%', background: '#155eef',
                    boxShadow: '0 0 0 3px #155eef66, 0 2px 8px #0008',
                    transition: 'transform 100ms ease-out',
                });
                (document.body || document.documentElement).append(cursor);
            }
            clearTimeout(cursor.__browserTaskTimeout);
            cursor.__browserTaskTimeout = setTimeout(() => cursor.remove(), 2200);
            cursor.style.transform = 'translate(' + (x - 12) + 'px,' + (y - 12) + 'px)';
        }, { x: point.x, y: point.y });
    } catch {}
}
