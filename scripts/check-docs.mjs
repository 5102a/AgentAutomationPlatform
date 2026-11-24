import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function markdownIn(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownIn(path);
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  }));
  return paths.flat();
}

function prose(source) {
  let fenced = false;
  return source.split(/\r?\n/).flatMap((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      return [];
    }
    return fenced ? [] : [{ line, number: index + 1 }];
  });
}

function headings(source) {
  const seen = new Map();
  return new Set(prose(source).flatMap(({ line }) => {
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1];
    if (!heading) return [];
    const slug = heading.toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replace(/\s/g, '-');
    const previous = seen.get(slug) ?? 0;
    seen.set(slug, previous + 1);
    return [previous === 0 ? slug : `${slug}-${previous}`];
  }));
}

const files = [join(root, 'README.md'), join(root, 'AGENTS.md'), ...await markdownIn(join(root, 'docs'))];const source = new Map(await Promise.all(files.map(async file => [file, await readFile(file, 'utf8')])));
let validated = 0;
const broken = [];
for (const [file, body] of source) {
  for (const { line, number } of prose(body)) {
    for (const match of line.matchAll(/\[[^\]\n]+\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g)) {
      const target = match[1].replace(/^<|>$/g, '');
      if (/^(?:https?:\/\/|mailto:)/i.test(target)) continue;
      try {
        const [pathname, fragment] = target.split('#', 2).map(decodeURIComponent);
        if (isAbsolute(pathname) || /^[a-z]:|^\\/i.test(pathname)) throw new Error('需要仓库相对链接');
        const destination = pathname ? resolve(dirname(file), pathname) : file;
        const fromRoot = relative(root, destination);
        if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
          throw new Error('链接超出仓库');
        }
        await stat(destination).catch(() => { throw new Error('目标不存在'); });
        if (fragment && destination.endsWith('.md')) {
          const markdown = source.get(destination) ?? await readFile(destination, 'utf8');
          if (!headings(markdown).has(fragment)) throw new Error('标题锚点不存在');
        }
        validated += 1;
      } catch (error) {
        broken.push(`${relative(root, file)}:${number} ${target}（${error.message}）`);
      }
    }
  }
}
if (broken.length) {
  console.error(broken.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`已校验 ${files.length} 份 Markdown 和 ${validated} 个库内链接。`);
}

// ---------------------------------------------------------------------------
// 正文里的库内路径（反引号代码片段）
//
// 链接校验只能挡住 `[文字](../path)` 这种形态。文档里绝大多数“落点”写成
// `` `src/rsi/plan.ts` ``，删文件时这类引用不会被任何门禁发现——上一轮裁剪之后
// 就留下了大量指向已删除子系统的正文引用。这里对确定性可判的形态做存在性校验，
// 判据刻意保守（宁可漏检也不误报）：
// - 只认以仓库顶级目录开头的片段（`src/` `packages/` `scripts/` `migrations/`
//   `harness/` `tests/` `docs/` `apps/` `.agents/`）；
// - 必须带扩展名或写成 `dir/` 目录前缀；
// - 含空格、通配符、尖括号、花括号、`$`、`=`、`...`、`|`、方法调用括号的一律跳过；
// - 依仓库根解析（与正文引用习惯一致），不依文档所在目录。
//
// 历史设计记录与快照永不跟着代码改，它们的库内路径必须被允许“当时存在、今天已删”。
// 这类文件在头部显式声明 `<!-- docs:archived-design -->`：只跳过正文路径校验，
// 链接与锚点仍然全部校验。快照文件（releases.md 等）同理，绝不因为裁剪去重写历史。
// ---------------------------------------------------------------------------
const ARCHIVED_DESIGN_MARKER = '<!-- docs:archived-design -->';
const PATH_ROOTS = ['src/', 'packages/', 'scripts/', 'migrations/', 'harness/', 'tests/', 'docs/', 'apps/', '.agents/'];
const UNSAFE_PATH_CHARS = /[\s*<>{}|$=`'"()\[\]]|\.\.\./;
const EXTENSION = /\.[A-Za-z0-9]{1,8}$/;
const pathProblems = [];
let pathsChecked = 0;
let archivedFiles = 0;
for (const [file, body] of source) {
  if (body.includes(ARCHIVED_DESIGN_MARKER)) {
    archivedFiles += 1;
    continue;
  }
  for (const { line, number } of prose(body)) {
    // 同一行显式声明「已移除 / 已归档」时，允许正文点到那个已不存在的路径：
    // 归档说明本身就必须能引用被删对象，否则无法把“它去哪了”写清楚。
    const archivedLine = /已移除|已归档|移除/.test(line);
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      if (archivedLine) continue;
      const raw = match[1].trim().replace(/[，。；、]+$/, '');
      if (UNSAFE_PATH_CHARS.test(raw)) continue;
      if (!PATH_ROOTS.some(prefix => raw.startsWith(prefix))) continue;
      const isDirectory = raw.endsWith('/');
      if (!isDirectory && !EXTENSION.test(raw)) continue;
      const destination = resolve(root, raw);
      const fromRoot = relative(root, destination);
      if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
        pathProblems.push(`${relative(root, file)}:${number} ${raw}（路径超出仓库）`);
        continue;
      }
      pathsChecked += 1;
      try {
        await stat(destination);
      } catch {
        pathProblems.push(`${relative(root, file)}:${number} ${raw}（文件已不存在，若是历史设计请标注为“已归档”）`);
      }
    }
  }
}
if (pathProblems.length) {
  console.error(pathProblems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `已校验 ${pathsChecked} 处正文库内路径（${archivedFiles} 份归档设计记录按声明跳过）。`,
  );
}
