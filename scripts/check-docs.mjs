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

const files = [join(root, 'README.md'), join(root, 'AGENTS.md'), ...await markdownIn(join(root, 'docs'))];
const source = new Map(await Promise.all(files.map(async file => [file, await readFile(file, 'utf8')])));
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
