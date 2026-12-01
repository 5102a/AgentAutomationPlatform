/**
 * 命令行路由参数的规范化。
 *
 * Git Bash（MSYS）会把看起来像 POSIX 绝对路径的参数重写成 Windows 路径：
 *   node script.mjs /projects   →   实参变成 C:/Program Files/Git/projects
 *
 * 这个坑在审计脚本里反复出现（dom-audit、nav-profile、page-diag、repeat-route
 * 各踩过一次），每次表现都是"导航到无效地址然后全红"，看起来像产品坏了。
 *
 * 统一放在这里，所有接受路由参数的脚本都用它。
 */
export function normalizeRoute(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '/';
  // MSYS 把单个 / 或相对段重写到 Git 安装目录下
  if (/Git[\\/]/i.test(text)) {
    const tail = text.split(/Git[\\/]/i).pop() ?? '';
    return tail ? '/' + tail.replace(/^\/+/, '') : '/';
  }
  if (/^(home|\/)$/i.test(text)) return '/';
  // 其它盘符形态说明参数已经被整体替换，回退到根
  if (/^[A-Za-z]:[\\/]/.test(text)) return '/';
  return text.startsWith('/') ? text : '/' + text;
}

/** 把逗号分隔的路由列表规范化并去重。 */
export function normalizeRoutes(rawList, { fallback = ['/'] } = {}) {
  const list = String(rawList ?? '').split(',').map(normalizeRoute).filter(Boolean);
  return list.length ? [...new Set(list)] : fallback;
}
