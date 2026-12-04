// 工程 Harness 静态护栏。只使用 node:* 标准库，零外部依赖，不执行任何项目代码。
// 依次校验：文档入口与库内链接、Skills frontmatter、core 依赖红线、UIG 依赖红线、
// 数据库迁移序号与登记一致性、迁移零停机静态安全门禁、通用可变层作用域、
// 业务可变层路径隔离、通用 Memory 容量与去实体化。
// 全部通过时打印中文摘要并以 0 退出，否则列出违规项并以 1 退出。
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkMigrationsDirectory } from './check-migration-safety.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REQUIRED_ENTRIES = ['AGENTS.md', 'CLAUDE.md', 'docs/README.md', 'docs/harness.md'];
const RELATIVE_FROM_SOURCE = /^(?:node:|\.{1,2}\/)/;
const FORBIDDEN_UIG_BARE = /^(?:pg|fastify)(?:\/|$)/;
const SKIP_DIRECTORIES = new Set(['.git', '.local', 'node_modules', 'dist']);
// 通用可变层悬载到外部独立 OOD 微仓时必须无实体：不得出现 AAP 专属路径前缀。
const GENERAL_FORBIDDEN = ['src/rsi/', 'src/server/', 'src/postgres/', 'apps/uig/', '.agents/skills/'];
// 业务可变层与平台实现物理隔离：不得引用平台源码、包目录或工作台实现。
// 与通用层同型，但按 `docs/m3-plan.md` 板块 ④ 的口径覆盖 `src/`、`packages/`、`apps/uig/`，
// 并同样拒绝仓内技能目录（`.agents/skills/`）。
const BUSINESS_FORBIDDEN = ['src/', 'packages/', 'apps/uig/', '.agents/skills/'];
const MEMORY_MAX_ENTRIES = 20;
const MEMORY_MAX_CHARS = 6000;
const MEMORY_ENTRY_MAX_CHARS = 400;
const MEMORY_SOURCE_PATH =
  /\b(?:src|packages|apps|migrations|scripts|tests)\/[A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|sql|pyw)\b/;
const MEMORY_TASK_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MEMORY_DRIVE_PATH = /[A-Za-z]:\\/;

function parseRoot(argv) {
  let root = DEFAULT_ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) throw new Error('--root 需要目录参数');
      root = value;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new Error('--root 需要目录参数');
      root = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return resolve(root);
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

// 违规项统一用 / 分隔，跨平台可读且可被测试稳定匹配。
function shownPath(root, path) {
  return relative(root, path).split(sep).join('/');
}

// 路径守卫只看文本内容，因此匹配前先构造一个「等价写法视图」：
// - 反斜杠按分隔符处理，Windows 写法 `src\rsi\policy.ts`、`apps\uig\src` 不得被放过；
// - NFKC 把全角/兼容字符折回 ASCII，`ｓｒｃ／ｒｓｉ` 这类写法同样命中；
// - 重复分隔符折叠成一个，`src//rsi/` 与 `src/rsi/` 等价；
// - 零宽字符从**匹配视图**里剔除：`src​/rsi/` 与 `src/rsi/` 判为同一前缀；
// - 统一小写，大小写翻转不能成为绕过手段。
// 只在匹配视图里剔除零宽字符，报告仍用原文，所以不掩盖文件里真实存在的内容。
// 软连字符、U+200B–U+200F 各类零宽/方向标记、U+2060 词连接符、BOM。
// 用显式转义，避免源码里出现肉眼不可见的字面量。
const ZERO_WIDTH = /[\u00AD\u200B-\u200F\u2060\uFEFF]/g;
function normalizedForScope(source) {
  return source
    .replace(/\\/g, '/')
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

// 二进制载荷不参与文本判定就等于盲区：通用层与业务层只应承载纯文本、脚本或 JSON。
// 判据是**字节本身**：NUL 字节，或按严格 UTF-8 解码失败（存在非法字节序列）。
// 不能拿「解码结果里出现 U+FFFD」反推字节非法——文件里本来就写着替换字符是合法
// UTF-8，那样会把描述它的文档和编码测试夹具挡在 CI 外。
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });
function binaryPayload(bytes) {
  if (bytes.includes(0)) return true;
  try {
    STRICT_UTF8.decode(bytes);
    return false;
  } catch {
    return true;
  }
}

// 环境文件（.env、.env.*）由运行环境拥有，可能不出现在受控副本中。它们仍要满足
// 仓库相对路径与不越界的要求，但不强制在磁盘上存在。
function environmentOwned(pathname) {
  const name = pathname.split(/[\\/]/).pop() ?? '';
  return name === '.env' || name.startsWith('.env.');
}

// 只读遍历，跳过构建产物与运行时目录，避免把机器状态当成仓库契约。
async function walk(directory, accept, found = []) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (SKIP_DIRECTORIES.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, accept, found);
    else if (entry.isFile() && accept(entry.name)) found.push(path);
  }
  return found;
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

// 只解析本仓库使用的简单 frontmatter：顶格键值行、可选引号与缩进续行，
// 不引入 YAML 依赖。无法识别时返回 null，由调用方报告为违规。
function frontmatter(source) {
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return null;
  const fields = new Map();
  let current = null;
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      // 缩进续行并入上一个键；折叠/块标量只取正文，不解释 YAML 语义。
      if (!current) return null;
      const text = line.trim();
      if (text !== '>' && text !== '|') {
        const merged = fields.get(current);
        fields.set(current, merged ? `${merged} ${text}` : text);
      }
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) return null;
    current = match[1];
    let value = match[2].trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (value === '>' || value === '|') value = '';
    fields.set(current, value);
  }
  return fields;
}

// 静态 import / export from、副作用导入，以及动态 `import(...)` / `require(...)`。
// 只扫静态写法会留一个空洞：`await import('pg')` 与 `require('fastify')` 绕开红线，
// 在运行期照样拿到被禁依赖，所以三种写法必须一视同仁。
// tempered 片段遇到下一条 import/export 或语句分隔符 `;` 即停止，避免把函数体等
// 无关文本里的 from 误判为导入，同时仍能匹配跨行书写的一条导入。
//
// 注释里举例的 `// await import('pg')` 不是导入。剔除按字符状态机走一遍源码：
// 字符串（'、"、`，含转义）内部原样保留，`//` 丢到行尾，`/* */` 整段丢弃但保留换行。
// 只按行首关键字剔除是不够的——以 `*` 开头的续行在 JS 里是合法的乘法续行，
// 那里藏一句 `import('pg')` 就会成为漏检；而保留字符串内部原样，才不会把
// `"见 import('pg') 的说明"` 这类文案当成导入。
// 已知盲区：正则字面量不单独解析，`/.../ ` 里的 `//` 可能被当成注释起点——
// 那个方向只会漏掉后面那段文本，不会凭空造出假导入。
function stripComments(source) {
  let out = '';
  let quote = null;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (quote) {
      out += char;
      if (char === '\\') {
        out += source[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      // 行注释：丢到行尾，保留换行本身，行号不漂移。
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') out += '\n';
        index += 1;
      }
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function specifiers(source) {
  const found = new Set();
  const body = stripComments(source);
  for (const pattern of [
    /\b(?:import|export)\b(?:(?!;|\b(?:import|export)\b)[^'"])*?\bfrom\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*(['"])([^'"\n]+)\1/g,
    // 动态导入与 CommonJS require：`import('pg')`、`import("pg")`、`require('pg')`。
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ]) {
    for (const match of body.matchAll(pattern)) found.add(match[2]);
  }
  return [...found];
}

async function checkRequired(root, report) {
  let count = 0;
  for (const name of REQUIRED_ENTRIES) {
    if (await exists(join(root, name))) count += 1;
    else report(`入口文件缺失：${name}`);
  }
  return count;
}

async function checkLinks(root, report) {
  const files = [];
  for (const name of ['README.md', 'AGENTS.md']) {
    const path = join(root, name);
    if (await exists(path)) files.push(path);
  }
  files.push(...await walk(join(root, 'docs'), name => name.endsWith('.md')));
  files.push(...await walk(join(root, '.agents', 'skills'), name => name === 'SKILL.md'));
  const source = new Map();
  for (const file of files) source.set(file, await readFile(file, 'utf8'));
  let links = 0;
  for (const [file, body] of source) {
    const shown = shownPath(root, file) || file;
    for (const { line, number } of prose(body)) {
      for (const match of line.matchAll(/\[[^\]\n]+\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g)) {
        const target = match[1].replace(/^<|>$/g, '');
        if (/^(?:https?:\/\/|mailto:)/i.test(target)) continue;
        try {
          const [pathname, fragment] = target.split('#', 2).map(decodeURIComponent);
          if (isAbsolute(pathname) || /^[a-z]:|^\\|^\/\//i.test(pathname)) {
            throw new Error('必须使用仓库相对链接');
          }
          const destination = pathname ? resolve(dirname(file), pathname) : file;
          const fromRoot = relative(root, destination);
          if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
            throw new Error('链接超出仓库根目录');
          }
          if (!environmentOwned(pathname) && !await exists(destination)) {
            throw new Error('目标不存在');
          }
          if (fragment && destination.endsWith('.md')) {
            const markdown = source.get(destination) ?? await readFile(destination, 'utf8');
            if (!headings(markdown).has(fragment)) throw new Error('Markdown 锚点不存在');
          }
          links += 1;
        } catch (error) {
          report(`${shown}:${number} 链接 ${target}（${error.message}）`);
        }
      }
    }
  }
  return links;
}

async function checkSkills(root, report) {
  const base = join(root, '.agents', 'skills');
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    report('.agents/skills 目录不存在');
    return 0;
  }
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (!names.length) report('.agents/skills 下没有任何 Skill 目录');
  let count = 0;
  for (const name of names) {
    const shown = `.agents/skills/${name}/SKILL.md`;
    const source = await readFile(join(base, name, 'SKILL.md'), 'utf8').catch(() => null);
    if (source === null) {
      report(`${shown} 不存在`);
      continue;
    }
    const fields = frontmatter(source);
    if (!fields) {
      report(`${shown} 缺少合法的 YAML frontmatter`);
      continue;
    }
    if (fields.get('name') !== name) report(`${shown} 的 name 必须等于目录名 ${name}`);
    const description = (fields.get('description') ?? '').trim();
    if (description.length < 10) report(`${shown} 的 description 至少需要 10 个字符`);
    count += 1;
  }
  return count;
}

async function checkCore(root, report) {
  const manifest = await readFile(join(root, 'packages', 'core', 'package.json'), 'utf8').catch(() => null);
  if (manifest === null) {
    report('packages/core/package.json 不存在');
  } else {
    try {
      const dependencies = JSON.parse(manifest).dependencies;
      if (dependencies && Object.keys(dependencies).length) {
        report('packages/core/package.json 不得声明第三方 dependencies');
      }
    } catch {
      report('packages/core/package.json 不是合法 JSON');
    }
  }
  const files = await walk(join(root, 'packages', 'core', 'src'), name => name.endsWith('.ts'));
  for (const file of files) {
    const shown = shownPath(root, file);
    for (const specifier of specifiers(await readFile(file, 'utf8'))) {
      if (RELATIVE_FROM_SOURCE.test(specifier)) continue;
      report(`${shown} 导入 ${specifier}，core 只允许 node: 标准库或包内相对路径`);
    }
  }
  return files.length;
}

async function checkUig(root, report) {
  const uiRoot = join(root, 'apps', 'uig', 'src');
  // 前端工作台已移除（`975bc96`）：目录不存在时这条护栏没有可检查的对象，
  // 直接返回 0，由汇总行说明「未检出」而不是打印一个容易被误读的「源文件 0 个」。
  const present = await stat(uiRoot).then(entry => entry.isDirectory(), () => false);
  if (!present) return null;
  const serviceRoot = join(root, 'src');
  const files = await walk(uiRoot, name => name.endsWith('.ts') || name.endsWith('.tsx'));
  for (const file of files) {
    const shown = shownPath(root, file);
    for (const specifier of specifiers(await readFile(file, 'utf8'))) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.') || isAbsolute(specifier)) {
        const target = relative(serviceRoot, resolve(dirname(file), specifier));
        if (target !== '..' && !target.startsWith('..' + sep) && !isAbsolute(target)) {
          report(`${shown} 导入 ${specifier}，UIG 不得依赖服务端 src/ 源码`);
        }
        continue;
      }
      if (FORBIDDEN_UIG_BARE.test(specifier)) {
        report(`${shown} 导入 ${specifier}，UIG 不得直接使用数据库或 HTTP 服务端依赖`);
      } else if (specifier === 'src' || specifier.startsWith('src/')) {
        report(`${shown} 导入 ${specifier}，UIG 不得依赖服务端 src/ 源码`);
      }
    }
  }
  return files.length;
}

async function checkMigrations(root, report) {
  let entries;
  try {
    entries = await readdir(join(root, 'migrations'), { withFileTypes: true });
  } catch {
    report('migrations 目录不存在');
    return 0;
  }
  const files = entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.sql'))
    .map(entry => entry.name)
    .sort();
  if (!files.length) report('migrations 下没有任何 SQL 迁移');
  let previous = 0;
  for (const name of files) {
    const prefix = /^(\d+)_[^/]*\.sql$/.exec(name)?.[1];
    if (!prefix) {
      report(`migrations/${name} 缺少数字序号前缀`);
      continue;
    }
    const version = Number(prefix);
    if (version <= previous) report(`migrations/${name} 的序号必须严格递增`);
    previous = version;
  }
  const source = await readFile(join(root, 'src', 'postgres', 'migrate.ts'), 'utf8').catch(() => null);
  if (source === null) {
    report('src/postgres/migrate.ts 不存在，无法核对迁移登记');
    return files.length;
  }
  const registered = new Set();
  for (const match of source.matchAll(/['"]([^'"]+\.sql)['"]/g)) registered.add(match[1]);
  for (const name of files) {
    if (!registered.has(name)) report(`migrations/${name} 未在 src/postgres/migrate.ts 的 files 数组中登记`);
  }
  for (const name of registered) {
    if (!files.includes(name)) report(`src/postgres/migrate.ts 登记的 ${name} 在 migrations/ 下不存在`);
  }
  return files.length;
}

// 两个作用域层共用同一套判定：读不到或读到二进制载荷都必须显式报违规，
// 匹配禁用前缀前先把内容归一（反斜杠、兼容字符、重复分隔符、零宽字符、大小写都
// 不得成为绕过）。
function matchesForbidden(source, token) {
  return normalizedForScope(source).includes(token.toLowerCase());
}

const GENERAL_SCOPE_LABEL = '通用层';
const BUSINESS_SCOPE_LABEL = '业务层';

async function checkHarnessScope(root, { dir, forbidden, label, report }) {
  const base = join(root, dir);
  const info = await stat(base).catch(() => null);
  if (!info || !info.isDirectory()) return 0;
  const files = [];
  for (const path of await walk(base, () => true)) {
    if (path.endsWith('.gitkeep')) continue;
    if (path.endsWith('.git')) continue;
    files.push(path);
  }
  const business = label === BUSINESS_SCOPE_LABEL;
  for (const file of files) {
    const shown = shownPath(root, file);
    let bytes;
    try {
      bytes = await readFile(file);
    } catch (error) {
      // 读不到 ≠ 通过：一个打不开的文件会让护栏整段失效。
      const reason = error && typeof error === 'object' && 'code' in error ? error.code : '未知错误';
      report(`${shown} 无法读取（${reason}），${label}只允许可读的纯文本、脚本或 JSON`);
      continue;
    }
    if (binaryPayload(bytes)) {
      // 二进制载荷不参与文本判定就等于盲区：直接判违规，而不是跳过。
      report(`${shown} 含二进制载荷（NUL 或非法 UTF-8 字节），${label}只允许纯文本、脚本或 JSON`);
      continue;
    }
    const source = bytes.toString('utf8');
    for (const token of forbidden) {
      if (matchesForbidden(source, token)) {
        report(business
          ? `${shown} 引用了平台实现路径 ${token}，业务层不得引用平台源码`
          : `${shown} 引用了 AAP 专属路径 ${token}，通用层不得实体化`);
      }
    }
  }
  return files.length;
}

async function checkGeneralHarnessScope(root, report) {
  return checkHarnessScope(root, {
    dir: join('harness', 'general'), forbidden: GENERAL_FORBIDDEN, label: GENERAL_SCOPE_LABEL, report,
  });
}

// 业务可变层与 Coding / UIG 轨道物理隔离：层内不得出现平台实现路径，
// 否则「业务轨只承载业务资产」这条边界就退化成口头约定。
async function checkBusinessHarnessScope(root, report) {
  return checkHarnessScope(root, {
    dir: join('harness', 'business'), forbidden: BUSINESS_FORBIDDEN, label: BUSINESS_SCOPE_LABEL, report,
  });
}

// 通用层 Memory 必须容量受限、结构固定且去实体化，才能跨仓复用而不泄漏具体任务。
async function checkGeneralMemory(root, report) {
  const path = join(root, 'harness', 'general', 'memory', 'entries.json');
  const shown = 'harness/general/memory/entries.json';
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0;
    report(`${shown} 无法读取：${error.message}`);
    return 0;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    report(`${shown} 不是合法 JSON`);
    return 0;
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
    report(`${shown} 缺少 entries 数组`);
    return 0;
  }
  const entries = data.entries;
  if (entries.length > MEMORY_MAX_ENTRIES) {
    report(`${shown} 条目数为 ${entries.length}，不得超过 ${MEMORY_MAX_ENTRIES}`);
  }
  let total = 0;
  entries.forEach((entry, index) => {
    const at = `${shown} 第 ${index + 1} 条`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      report(`${at} 必须是对象`);
      return;
    }
    const fields = ['id', 'pattern', 'guidance'];
    const values = {};
    for (const name of fields) {
      const value = entry[name];
      if (typeof value !== 'string' || !value.trim()) {
        report(`${at} 缺少非空字符串 ${name}`);
        return;
      }
      values[name] = value;
    }
    const chars = fields.reduce((sum, name) => sum + [...values[name]].length, 0);
    total += chars;
    if (chars > MEMORY_ENTRY_MAX_CHARS) {
      report(`${at} 共 ${chars} 字符，单条不得超过 ${MEMORY_ENTRY_MAX_CHARS}`);
    }
    for (const name of ['pattern', 'guidance']) {
      if (MEMORY_SOURCE_PATH.test(values[name])) {
        report(`${at} 的 ${name} 含具体源码文件路径，需去实体化`);
      }
      if (MEMORY_TASK_UUID.test(values[name])) {
        report(`${at} 的 ${name} 含任务 UUID，需去实体化`);
      }
      if (MEMORY_DRIVE_PATH.test(values[name])) {
        report(`${at} 的 ${name} 含具体盘符路径，需去实体化`);
      }
    }
  });
  if (total > MEMORY_MAX_CHARS) {
    report(`${shown} 总字符数 ${total}，不得超过 ${MEMORY_MAX_CHARS}`);
  }
  return entries.length;
}

// 把零停机迁移静态安全门禁并入 harness-check。`checkMigrationsDirectory` 只做词法与
// 结构判定（不连库、不执行迁移），因此可安全地在静态护栏里同步调用。返回问题条数，
// 违规按 `migrations/<file>:<line>:<col> [code] message` 统一登记，便于与独立 CLI 对照。
async function checkMigrationSafety(root, report) {
  const result = await checkMigrationsDirectory(root);
  for (const violation of result.violations) {
    report(`migrations/${violation.filename}:${violation.line}:${violation.column} `
      + `[${violation.code}] ${violation.message}`);
  }
  return result.violations.length;
}

const REQUIRED_PRODUCT_SKILL_TOKENS = [
  'browser_profiles',
  'browser_extract',
  'browser_batch',
  'browser_inspect',
  'browser_task',
  'browser_guide',
  'browser_trace',
  'desktop_windows',
  'desktop_inspect',
  'desktop_act',
  'desktop_batch',
  'desktop_task',
  'desktop_guide',
  'desktop_trace',
  'aap capabilities',
  'aap recipe',
  'aap run',
  'aap deliver',
  'aap preset',
  'aap memory',
  'aap doctor',
  'aap update',
  'aap trace',
  'supervisor.mjs',
  'hub.mjs',
];

const MAX_PRODUCT_SKILL_BYTES = 12 * 1024;
const MAX_STATE_KERNEL_TABLES = 6;

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Agent-First 上下游防漂移守卫：校验打包白名单、组件语义版本与产品 Skill 工具名覆盖一致性。
async function checkMcpAndProductSkillSync(root, report) {
  let checked = 0;
  const bundlePath = join(root, 'scripts', 'aap-bundle.mjs');
  if (await exists(bundlePath)) {
    const bundleSource = await readFile(bundlePath, 'utf8');
    for (const requiredShared of ['mcp/supervisor.mjs', 'mcp/hub.mjs', 'mcp/shared', 'mcp/catalog.mjs', 'mcp/clients.mjs']) {
      if (!bundleSource.includes(requiredShared)) {
        report(`scripts/aap-bundle.mjs 的 MCP_SHARED_FILES 缺少必需共享项：${requiredShared}`);
      }
    }
    checked += 1;
  }

  const releasePath = join(root, 'scripts', 'aap-release.mjs');
  if (await exists(releasePath)) {
    const releaseSource = await readFile(releasePath, 'utf8');
    if (!releaseSource.includes("'workflows'")) {
      report("scripts/aap-release.mjs 未将 'workflows' 纳入不可变发行白名单");
    }
    checked += 1;
  }

  const mcpDir = join(root, 'mcp');
  if (await exists(mcpDir)) {
    const entries = await readdir(mcpDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestFile = join(mcpDir, entry.name, 'mcp.json');
      if (!await exists(manifestFile)) continue;
      try {
        const meta = JSON.parse(await readFile(manifestFile, 'utf8'));
        if (typeof meta.version !== 'string' || !SEMVER_PATTERN.test(meta.version)) {
          report(`mcp/${entry.name}/mcp.json 版本号无效：${String(meta.version)}`);
        }
        checked += 1;
      } catch {
        report(`mcp/${entry.name}/mcp.json 不是合法 JSON`);
      }
    }
  }

  const productSkillsDir = join(root, 'skills');
  if (await exists(productSkillsDir)) {
    const skillDirs = await readdir(productSkillsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of skillDirs) {
      if (!entry.isDirectory()) continue;
      const skillMetaFile = join(productSkillsDir, entry.name, 'skill.json');
      const skillDocFile = join(productSkillsDir, entry.name, 'SKILL.md');
      if (await exists(skillMetaFile)) {
        try {
          const meta = JSON.parse(await readFile(skillMetaFile, 'utf8'));
          if (typeof meta.version !== 'string' || !SEMVER_PATTERN.test(meta.version)) {
            report(`skills/${entry.name}/skill.json 版本号无效：${String(meta.version)}`);
          }
          if (meta.name && meta.name !== entry.name) {
            report(`skills/${entry.name}/skill.json 的 name(${meta.name}) 与目录名不一致`);
          }
          checked += 1;
        } catch {
          report(`skills/${entry.name}/skill.json 不是合法 JSON`);
        }
      }
      if (await exists(skillDocFile)) {
        const doc = await readFile(skillDocFile, 'utf8');
        const fields = frontmatter(doc);
        if (!fields) {
          report(`skills/${entry.name}/SKILL.md 缺少合法的 YAML frontmatter`);
        } else {
          if (fields.get('name') !== entry.name) {
            report(`skills/${entry.name}/SKILL.md 的 name 必须等于目录名 ${entry.name}`);
          }
          if ((fields.get('description') ?? '').trim().length < 10) {
            report(`skills/${entry.name}/SKILL.md 的 description 至少需要 10 个字符`);
          }
        }
        if (entry.name === 'aap') {
          const byteLen = Buffer.byteLength(doc, 'utf8');
          if (byteLen > MAX_PRODUCT_SKILL_BYTES) {
            report(`skills/aap/SKILL.md 体积 ${byteLen}B 超过外挂简洁性红线（<= ${MAX_PRODUCT_SKILL_BYTES}B）`);
          }
          for (const token of REQUIRED_PRODUCT_SKILL_TOKENS) {
            if (!doc.includes(token)) {
              report(`skills/aap/SKILL.md 缺少关键产品入口/工具说明：${token}（请同步更新产品 Skill 避免上下游漂移）`);
            }
          }
        }
        checked += 1;
      }
    }
  }

  // 外挂架构简洁性红线：mcp/shared 零第三方依赖 + state-kernel 表数 <= 6
  const sharedDir = join(root, 'mcp', 'shared');
  if (await exists(sharedDir)) {
    const sharedEntries = await readdir(sharedDir, { withFileTypes: true }).catch(() => []);
    for (const entry of sharedEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs') || entry.name.endsWith('.test.mjs')) continue;
      const s = await readFile(join(sharedDir, entry.name), 'utf8');
      for (const spec of specifiers(s)) {
        if (!spec.startsWith('node:') && !spec.startsWith('.')) {
          report(`mcp/shared/${entry.name} 违规引入第三方依赖 "${spec}"（共享外挂底座只允许 node:* 与相对模块）`);
        }
      }
    }
    const kernelPath = join(sharedDir, 'state-kernel.mjs');
    if (await exists(kernelPath)) {
      const kernelSrc = await readFile(kernelPath, 'utf8');
      const tableMatches = kernelSrc.match(/CREATE TABLE IF NOT EXISTS\s+[a-zA-Z0-9_]+/gi) ?? [];
      if (tableMatches.length > MAX_STATE_KERNEL_TABLES) {
        report(`mcp/shared/state-kernel.mjs 定义了 ${tableMatches.length} 张表，超过硬红线（<= ${MAX_STATE_KERNEL_TABLES}）`);
      }
    }
    checked += 1;
  }

  return checked;
}

async function main() {
  const root = parseRoot(process.argv.slice(2));
  const violations = [];
  const report = message => violations.push(message);
  const required = await checkRequired(root, report);
  const links = await checkLinks(root, report);
  const skills = await checkSkills(root, report);
  const coreFiles = await checkCore(root, report);
  const uigFiles = await checkUig(root, report);
  const migrations = await checkMigrations(root, report);
  await checkMigrationSafety(root, report);
  const generalFiles = await checkGeneralHarnessScope(root, report);
  const businessFiles = await checkBusinessHarnessScope(root, report);
  const generalEntries = await checkGeneralMemory(root, report);
  const syncChecks = await checkMcpAndProductSkillSync(root, report);
  if (violations.length) {
    console.error(`工程 Harness 检查失败：${violations.length} 项违规。`);
    for (const item of violations) console.error(`- ${item}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `工程 Harness 检查通过：入口 ${required} 个、库内链接 ${links} 个、Skill ${skills} 个、`
    + `core 源文件 ${coreFiles} 个、`
    + (uigFiles === null ? '前端工作台未检出（已移除）、' : `UIG 源文件 ${uigFiles} 个、`)
    + `迁移 ${migrations} 份`
    + '（零停机静态门禁通过）、'
    + `通用层文件 ${generalFiles} 个、业务层文件 ${businessFiles} 个、`
    + `通用 Memory 条目 ${generalEntries} 条、上下游同步检查 ${syncChecks} 项。`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`工程 Harness 检查中断：${error.message}`);
  process.exitCode = 1;
}
