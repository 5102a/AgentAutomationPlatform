// 工程 Harness 静态护栏。只使用 node:* 标准库，零外部依赖，不执行任何项目代码。
// 固化 AAP 外骨骼终态架构的 5 条不可逾越红线：
// 1. 文档入口、库内链接与仓内 Skills frontmatter 合法；
// 2. 依赖红线：顶层运行时 dependencies = 0 且禁 pg/fastify/ORM/向量库；src/cli 与 mcp/shared 零第三方依赖；
// 3. 有状态面红线：禁止重引入已移除旧目录（migrations/、src/postgres/、src/server/ 等）；state-kernel.mjs 表数 <= 5；
// 4. AI 上下文税与打包同步红线：skills/aap/SKILL.md <= 12KB 且与公开工具/CLI 入口同步；aap-bundle.mjs 白名单完整；
// 5. 薄 CLI 代码规模棘轮：src/cli 生产源码总行数 <= 3,800 行，防止重造服务端与软件工厂。
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REQUIRED_ENTRIES = ['AGENTS.md', 'CLAUDE.md', 'docs/README.md', 'docs/harness.md'];
const RELATIVE_FROM_SOURCE = /^(?:node:|\.{1,2}\/)/;
const SKIP_DIRECTORIES = new Set(['.git', '.local', 'node_modules', 'dist']);

const MAX_ROOT_RUNTIME_DEPS = 0;
const FORBIDDEN_ROOT_DEPS = new Set([
  'pg',
  'fastify',
  '@fastify/static',
  'prisma',
  '@prisma/client',
  'typeorm',
  'drizzle-orm',
  'sequelize',
  'chromadb',
  '@qdrant/js-client-rest',
]);
const FORBIDDEN_LEGACY_DIRS = [
  'migrations',
  'src/postgres',
  'src/server',
  'src/orchestration',
  'src/delivery',
  'src/execution',
  'packages',
  'workflows',
  'harness',
  'docs/history',
];
const MAX_PRODUCT_SKILL_BYTES = 12 * 1024;
const MAX_STATE_KERNEL_TABLES = 5;
const MAX_CLI_LINES = 3800;
const MAX_HUB_LINES = 800;
const MAX_HUB_TOOLS = 12;
const MAX_HUB_SCHEMA_SOURCE_BYTES = 8 * 1024;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FORBIDDEN_LEGACY_SKILL_TERMS = ['三权分立', '合流队列', '槽位池', 'PostgreSQL', 'Fastify'];

// 反过拟合 / 反硬编码静态红线：生产运行时源码严禁出现任何评测靶场站点、题号或评测集专属特化标识
const FORBIDDEN_EVAL_HARDCODE_PATTERNS = [
  { label: 'REAL Bench 靶场域名/站点标识', regex: /\bevals-(?:gomail|dashdish|staynb|opendining|marrisuite|topwork|networkin|gocalendar|udriver|omnizon|zilloft)\b/i },
  { label: 'REAL Bench v2 题目 ID', regex: /\bv2\.(?:gomail|dashdish|staynb|opendining|marrisuite|topwork|networkin|gocalendar|udriver|omnizon|zilloft)-\d+\b/i },
  { label: 'WebClone 评测适配器专属字段', regex: /\b(?:WebCloneEvaluator|webclones\/v2)\b/ },
  { label: '前端专精题库单题编号特化', regex: /['"`](?:(?:F[EH]|FSP)(?:0[1-9]|[1-9]\d)|FW\d{3})['"`]/ },
  { label: '评测集文件直连耦合', regex: /\b(?:frontend-work-tasks|frontend-work-fixtures|frontend-qa-hard-tasks|frontend-qa-hard-fixtures|frontend-qa-spa-tasks|frontend-qa-spa-fixtures|frontend-qa-wave\d+-(?:tasks|fixtures)|suite-registry|real-bench-adapter|webarena-verified|trace-to-eval)\b/ },
  { label: 'Computer Use 评测靶场硬编码', regex: /\b(?:AapBenchmarkFixture|AAP-CLIP-9527|WorkflowFixture)\b/ },
  { label: 'Browser/Computer 65 题库单题编号特化', regex: /['"`](?:F(?:0[1-9]|[1-5]\d|6[0-5])|C(?:0[1-9]|[1-5]\d|6[0-5]))['"`]/ },
  { label: 'Browser 65 题库靶场路由或回执字面量特化', regex: /\b(?:TASK-101|IFRAME-TOKEN-7788|TAILWIND_TRAPS_OK|NESTED_STACK_OK|VISIBILITY_OK_2026|AAP-FOOTER-2026|AAP-ASYNC-OK)\b|\/(?:multi-step-form|modal-interference|modern-tailwind-traps)\b/ },
];

// 开源防隐私泄漏与反特化静态红线：生产运行时与扩展 UI 严禁硬编码私有局域网地址、个人绝对路径或明文密钥；
// 维护者可在被 .gitignore 忽略的 .aap-denylist.local.txt 中追加本机私有禁用字面量（每行一条，# 开头为注释）。
const FORBIDDEN_PRIVATE_COUPLING_PATTERNS = [
  { label: '私有局域网 IP/URL 硬编码', regex: /(?:https?:\/\/(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})|\b192\.168\.(?!0\.0\b|1\.0\b)\d{1,3}\.\d{1,3}\b)/i },
  { label: '个人本机绝对路径硬编码', regex: /(?:\/Users\/(?!<user>|alice|tester|dev\b)[a-zA-Z0-9._-]{2,}\/|C:\\?Users\\?(?!<user>|alice|tester|dev\b)[a-zA-Z0-9._-]{2,}[\\/])/i },
  { label: '明文私钥或生产凭据硬编码', regex: /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:ghp_[A-Za-z0-9]{30,}|sk-ant-api03-[A-Za-z0-9_-]{20,})\b)/ },
];

const DESTRUCTIVE_DDL_PATTERN = /\b(?:DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE(?:\s+TABLE)?)\b/i;
const DESTRUCTIVE_DDL_EXEMPT_TAG = 'aap-allow-destructive-ddl';
const LOCAL_DENYLIST_FILE = '.aap-denylist.local.txt';
const DIRECT_DB_WRITE_CALL_PATTERN = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|openSync|createWriteStream)\s*\(/;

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
  'aap_recipe',
  'aap mcp',
  'aap recipe',
  'aap doctor',
  'aap update',
  'aap trace',
  'aap version',
  'supervisor.mjs',
  'hub.mjs',
];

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

function shownPath(root, path) {
  return relative(root, path).split(sep).join('/');
}

function environmentOwned(pathname) {
  const name = pathname.split(/[\\/]/).pop() ?? '';
  return name === '.env' || name.startsWith('.env.');
}

async function walk(directory, accept, found = [], strict = false) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (strict) throw error;
    return found;
  }
  for (const entry of entries) {
    if (SKIP_DIRECTORIES.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, accept, found, strict);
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
  let manifestLinked = false;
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
          if (shown === 'AGENTS.md' && pathname === SKILL_MANIFEST && !fragment) manifestLinked = true;
          links += 1;
        } catch (error) {
          report(`${shown}:${number} 链接 ${target}（${error.message}）`);
        }
      }
    }
  }
  if (!manifestLinked) report(`AGENTS.md 必须链接到 ${SKILL_MANIFEST}`);
  return links;
}

const SKILL_MANIFEST = '.harness/skills.json';
const SHARED_SKILLS = [
  'session-coordinator', 'engineering-controls-auditor', 'quality-assurance-coordinator', 'skill-evaluator',
];

async function checkSkillManifest(root, report) {
  // Use only repository-owned paths. Never follow or execute a path supplied by the manifest.
  for (const path of [SKILL_MANIFEST, 'AGENTS.md', 'scripts/check-harness.mjs']) {
    const parent = dirname(path);
    const local = parent === '.' || (await lstat(join(root, parent)).catch(() => null))?.isDirectory();
    if (!local || !(await lstat(join(root, path)).catch(() => null))?.isFile()) {
      report(`${path} 必须是仓库内的普通文件`);
      return;
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, SKILL_MANIFEST), 'utf8'));
  } catch {
    report(`${SKILL_MANIFEST} 缺失或不是有效 JSON`);
    return;
  }
  if (manifest?.schema !== 1) {
    report(`${SKILL_MANIFEST} 的 schema 必须为数字 1`);
    return;
  }
  if (manifest.guide !== 'AGENTS.md') report(`${SKILL_MANIFEST} 的 guide 必须指向 AGENTS.md`);
  if (manifest.check !== 'scripts/check-harness.mjs') report(`${SKILL_MANIFEST} 的 check 必须指向 scripts/check-harness.mjs`);

  const { skills } = manifest;
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) {
    report(`${SKILL_MANIFEST} 的 skills 必须是对象`);
    return;
  }
  for (const name of SHARED_SKILLS) {
    if (typeof skills[name] !== 'string' || !/^[0-9a-f]{64}$/.test(skills[name])) {
      report(`${SKILL_MANIFEST} 缺少 ${name} 或其目录 SHA-256 格式错误`);
    }
  }
  for (const name of Object.keys(skills)) {
    if (!SHARED_SKILLS.includes(name)) report(`${SKILL_MANIFEST} 含未知通用 Skill：${name}`);
  }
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

function parseHubToolsBlock(hubSrc) {
  const clean = stripComments(hubSrc);
  const startMatch = /export\s+const\s+HUB_TOOLS\s*=\s*\[/.exec(clean);
  if (!startMatch) return { block: '', toolCount: 0 };
  const openIdx = startMatch.index + startMatch[0].length - 1;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote = null;
  let toolCount = 0;
  let endIdx = -1;
  for (let i = openIdx; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket -= 1;
      if (depthBracket === 0) {
        endIdx = i;
        break;
      }
    } else if (ch === '{') {
      if (depthBracket === 1 && depthBrace === 0) toolCount += 1;
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace -= 1;
    }
  }
  const block = endIdx > openIdx ? clean.slice(openIdx + 1, endIdx) : '';
  return { block, toolCount };
}

async function checkExoskeletonRedlines(root, report) {
  let cliLines = 0;

  // 1. 顶层运行时依赖红线：= 0 且禁止 pg / fastify / ORM / 向量库
  const pkgRaw = await readFile(join(root, 'package.json'), 'utf8').catch(() => null);
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const deps = Object.keys(pkg.dependencies ?? {});
      if (deps.length > MAX_ROOT_RUNTIME_DEPS) {
        report(`package.json 运行时 dependencies 共 ${deps.length} 个，超过外挂红线（<= ${MAX_ROOT_RUNTIME_DEPS}）`);
      }
      for (const dep of deps) {
        if (FORBIDDEN_ROOT_DEPS.has(dep)) {
          report(`package.json 违规引入已退役重型依赖：${dep}`);
        }
      }
    } catch {
      report('package.json 不是合法 JSON');
    }
  }

  // 2. 禁止重引入已退役的宇宙 B 目录（migrations / src/postgres / src/server / src/orchestration）
  for (const relDir of FORBIDDEN_LEGACY_DIRS) {
    if (await exists(join(root, relDir))) {
      report(`检测到已退役目录重新出现：${relDir}（外骨骼架构严禁重引入 PG/Fastify 服务端）`);
    }
  }

  // 3. 薄 CLI 规模棘轮红线：src/cli 总行数 <= 3,800 且禁止引入第三方包
  const cliFiles = await walk(join(root, 'src', 'cli'), name => name.endsWith('.ts'));
  for (const file of cliFiles) {
    const src = await readFile(file, 'utf8');
    cliLines += src.split(/\r?\n/).length;
    const shown = shownPath(root, file);
    for (const spec of specifiers(src)) {
      if (RELATIVE_FROM_SOURCE.test(spec)) continue;
      report(`${shown} 违规引入外部依赖 "${spec}"（CLI 只允许 node:* 与包内相对路径）`);
    }
  }
  if (cliLines > MAX_CLI_LINES) {
    report(`src/cli 总行数 ${cliLines} 超过薄 CLI 红线（<= ${MAX_CLI_LINES}）`);
  }

  // 4. mcp/shared 零第三方依赖（递归扫描）+ state-kernel 表数 <= 5（剥离注释后统计全部 CREATE [TEMP] TABLE）
  const sharedDir = join(root, 'mcp', 'shared');
  if (await exists(sharedDir)) {
    const sharedFiles = await walk(
      sharedDir,
      name => /\.(?:m?js|cjs)$/i.test(name) && !/\.test\.(?:m?js|cjs)$/i.test(name),
    );
    for (const file of sharedFiles) {
      const s = await readFile(file, 'utf8');
      const shown = shownPath(root, file);
      for (const spec of specifiers(s)) {
        if (!spec.startsWith('node:') && !spec.startsWith('.')) {
          report(`${shown} 违规引入第三方依赖 "${spec}"（共享外挂底座只允许 node:* 与相对模块）`);
        }
      }
    }
    const kernelPath = join(sharedDir, 'state-kernel.mjs');
    if (await exists(kernelPath)) {
      const rawKernelSrc = await readFile(kernelPath, 'utf8');
      const kernelSrc = stripComments(rawKernelSrc);
      const tableMatches = kernelSrc.match(/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/gi) ?? [];
      if (tableMatches.length > MAX_STATE_KERNEL_TABLES) {
        report(`mcp/shared/state-kernel.mjs 定义了 ${tableMatches.length} 张表，超过硬红线（<= ${MAX_STATE_KERNEL_TABLES}）`);
      }
      // 破坏性 DDL 静态拦截：禁止 DROP TABLE / DROP COLUMN / TRUNCATE（除非显式声明受控迁移豁免标签）
      const rawLines = rawKernelSrc.split(/\r?\n/);
      const cleanLines = kernelSrc.split(/\r?\n/);
      for (let i = 0; i < cleanLines.length; i += 1) {
        const ddlMatch = DESTRUCTIVE_DDL_PATTERN.exec(cleanLines[i]);
        if (!ddlMatch) continue;
        const rawWindow = `${rawLines[i - 1] ?? ''}\n${rawLines[i] ?? ''}`;
        if (!rawWindow.includes(DESTRUCTIVE_DDL_EXEMPT_TAG)) {
          report(`mcp/shared/state-kernel.mjs:${i + 1} 触发破坏性 DDL 红线：检测到 "${ddlMatch[0]}"（需采用无损增列迁移，或标注 ${DESTRUCTIVE_DDL_EXEMPT_TAG} 受控豁免）`);
        }
      }
    }
  }

  // 5. 统一精简外骨骼 Hub 红线：单文件 <= 800 行、公开工具 <= 12、Schema 源码段 <= 8KB（不依赖缩进格式）
  const hubPath = join(root, 'mcp', 'hub.mjs');
  if (await exists(hubPath)) {
    const hubSrc = await readFile(hubPath, 'utf8');
    const hubLines = hubSrc.split(/\r?\n/).length;
    if (hubLines > MAX_HUB_LINES) {
      report(`mcp/hub.mjs 行数 ${hubLines} 超过单文件红线（<= ${MAX_HUB_LINES}）`);
    }
    const { block: toolsBlock, toolCount } = parseHubToolsBlock(hubSrc);
    if (toolCount === 0 || toolCount > MAX_HUB_TOOLS) {
      report(`mcp/hub.mjs 公开工具数 ${toolCount} 不合法或超过外挂红线（1..${MAX_HUB_TOOLS}）`);
    }
    const blockBytes = Buffer.byteLength(toolsBlock, 'utf8');
    if (blockBytes > MAX_HUB_SCHEMA_SOURCE_BYTES) {
      report(`mcp/hub.mjs 工具 Schema 定义段 ${blockBytes}B 超过上下文税红线（<= ${MAX_HUB_SCHEMA_SOURCE_BYTES}B）`);
    }
  }

  return cliLines;
}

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
    for (const forbiddenSource of ["'migrations'", "'workflows'"]) {
      if (bundleSource.includes(forbiddenSource)) {
        report(`scripts/aap-bundle.mjs 仍包含已退役打包项：${forbiddenSource}`);
      }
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
          const desc = String(meta.description ?? '');
          for (const term of FORBIDDEN_LEGACY_SKILL_TERMS) {
            if (desc.includes(term)) {
              report(`skills/${entry.name}/skill.json 的 description 仍残留已退役架构术语：${term}`);
            }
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

  return checked;
}

async function loadLocalDenylistTerms(root) {
  const file = join(root, LOCAL_DENYLIST_FILE);
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
}

async function checkAntiEvalOverfittingRedlines(root, report) {
  const localDenyTerms = await loadLocalDenylistTerms(root);
  const prodDirs = [
    join(root, 'src', 'cli'),
    join(root, 'mcp', 'shared'),
    join(root, 'mcp', 'browser_task'),
    join(root, 'mcp', 'computer_use'),
  ];
  const prodFiles = [];
  const mcpRoot = join(root, 'mcp');
  const mcpTopEntries = await readdir(mcpRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of mcpTopEntries) {
    if (entry.isFile() && /\.(?:m?js|cjs)$/i.test(entry.name) && !/\.test\.(?:m?js|cjs)$/i.test(entry.name)) {
      prodFiles.push(join(mcpRoot, entry.name));
    }
  }

  const shouldSkipDir = name =>
    SKIP_DIRECTORIES.has(name) || name === 'benchmarks' || name === 'test' || name === 'tests' || name === 'target' || name === 'bin' || name === 'obj';
  async function walkProd(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldSkipDir(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkProd(full);
      } else if (entry.isFile() && /\.(?:m?js|cjs|ts|cs|rs|m|html)$/i.test(entry.name) && !/\.test\.(?:m?js|cjs|ts)$/i.test(entry.name)) {
        prodFiles.push(full);
      }
    }
  }
  for (const dir of prodDirs) {
    if (await exists(dir)) await walkProd(dir);
  }

  for (const file of prodFiles) {
    const source = await readFile(file, 'utf8');
    const rel = shownPath(root, file);
    for (const rule of FORBIDDEN_EVAL_HARDCODE_PATTERNS) {
      const match = rule.regex.exec(source);
      if (match) {
        report(`${rel} 触发反过拟合红线（${rule.label}）：检测到评测特化标识 "${match[0]}"，严禁在生产运行时中硬编码或耦合具体评测题/靶场`);
      }
    }
    for (const rule of FORBIDDEN_PRIVATE_COUPLING_PATTERNS) {
      const match = rule.regex.exec(source);
      if (match) {
        report(`${rel} 触发开源防泄漏/反特化红线（${rule.label}）：检测到私有耦合标识 "${match[0]}"，请改用通用配置或环境变量`);
      }
    }
    if (localDenyTerms.length > 0) {
      const lower = source.toLowerCase();
      for (const term of localDenyTerms) {
        if (lower.includes(term.toLowerCase())) {
          report(`${rel} 触发本地防泄漏黑名单（${LOCAL_DENYLIST_FILE}）：检测到受禁词条 "${term}"`);
        }
      }
    }
    // 内核防旁路与破坏性 DDL 静态拦截（仅 state-kernel.mjs 允许直接操作 node:sqlite / aap.db）
    if (/\.(?:m?js|cjs|ts)$/i.test(file) && rel !== 'mcp/shared/state-kernel.mjs') {
      const specs = specifiers(source);
      const clean = stripComments(source);
      if (specs.includes('node:sqlite') || /\bDatabaseSync\b/.test(clean)) {
        report(`${rel} 触发状态内核防旁路红线：除 mcp/shared/state-kernel.mjs 外，生产模块严禁直接导入 node:sqlite 或调用 DatabaseSync`);
      }
      if (rel !== 'mcp/shared/aap-paths.mjs' && /\baap\.db\b/.test(clean) && DIRECT_DB_WRITE_CALL_PATTERN.test(clean)) {
        report(`${rel} 触发状态内核防旁路红线：生产模块严禁直接写入或删除 aap.db，必须通过 state-kernel.mjs 封装访问`);
      }
      if (/\b(?:sqlite|CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(clean) && DESTRUCTIVE_DDL_PATTERN.test(clean)) {
        report(`${rel} 触发破坏性 DDL 红线：非内核生产模块严禁执行 DROP TABLE / DROP COLUMN / TRUNCATE`);
      }
    }
  }
  return prodFiles.length;
}

// Compare explicit Node runner inputs with files on disk. Never import discovered tests.
async function checkTestInventory(root, report) {
  const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const testFile = /\.(?:test|spec)\.[cm]?[jt]s$/i;
  const files = new Set((await walk(root, name => testFile.test(name), [], true)).map(file => shownPath(root, file)));
  const manual = new Map([
    ['mcp/browser_task/test/browser-task.e2e.test.mjs', 'test:browser-mcp'],
    ['mcp/browser_task/test/web-review.e2e.test.mjs', 'test:browser-mcp'],
    ['mcp/browser_task/test/mobile-web.e2e.test.mjs', 'test:browser-mcp'],
    ['mcp/computer_use/test/computer-task.e2e.test.mjs', 'test:computer-mcp'],
    ['mcp/computer_use/test/video-recorder.test.mjs', 'test:computer-mcp'],
    ['mcp/computer_use/test/windows-helper.test.mjs', 'test:computer-mcp'],
    ['mcp/computer_use/test/macos-helper.test.mjs', 'test:computer-mcp'],
  ]);
  const declared = new Map();
  for (const suite of ['test', 'test:mcp-unit', 'test:browser-mcp', 'test:computer-mcp']) {
    const command = scripts[suite] ?? '';
    const prefix = suite === 'test:mcp-unit' ? 'node scripts/check-modules.mjs && node --test --test-concurrency=4 '
      : suite === 'test' ? 'node scripts/run-node-test.mjs ' : 'node scripts/run-node-test.mjs --test-force-exit ';
    if (!command.startsWith(prefix)) {
      report(suite + ' 缺少显式测试入口');
      continue;
    }
    for (const file of command.slice(prefix.length).trim().split(/\s+/)) {
      if (!files.has(file)) report(suite + ' 测试路径不存在或不受支持：' + file);
      if (declared.has(file)) report('重复归类测试：' + file);
      declared.set(file, suite);
      const required = manual.get(file);
      if (required && required !== suite) report('手工测试必须保留在 ' + required + '：' + file);
      if (!required && (suite === 'test:browser-mcp' || suite === 'test:computer-mcp')) report('未登记的手工测试：' + file);
      if (!required && file.includes('.e2e.')) report('E2E 必须单独登记为手工测试：' + file);
    }
  }
  for (const file of files) if (!declared.has(file)) report('未归类测试：' + file);
  for (const file of manual.keys()) if (!files.has(file)) report('手工测试不存在：' + file);
  if (declared.get('tests/windows-tree.test.ts') !== 'test') report('Windows 进程树回归必须保留在 test');
  const verify = scripts.verify
    .split(/\s*&&\s*/);
  const expected = ['pnpm run check:node', 'pnpm run build', 'pnpm run check', 'pnpm run check:docs',
    'pnpm run check:harness', 'pnpm test', 'pnpm run test:mcp-unit'];
  if (verify.length !== expected.length || verify.some((step, i) => step !== expected[i])) {
    report('verify 仅允许既定静态检查和默认测试，禁止直接运行手工测试');
  }
  return files.size;
}

async function main() {
  const root = parseRoot(process.argv.slice(2));
  const violations = [];
  const report = message => violations.push(message);
  const testCount = await checkTestInventory(root, report);
  const required = await checkRequired(root, report);
  const links = await checkLinks(root, report);
  await checkSkillManifest(root, report);
  const skills = await checkSkills(root, report);
  const cliLines = await checkExoskeletonRedlines(root, report);
  const syncChecks = await checkMcpAndProductSkillSync(root, report);
  const antiOverfitFiles = await checkAntiEvalOverfittingRedlines(root, report);
  if (violations.length) {
    console.error(`工程 Harness 检查失败：${violations.length} 项违规。`);
    for (const item of violations) console.error(`- ${item}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `工程 Harness 检查通过：测试归类 ${testCount} 个、入口 ${required} 个、库内链接 ${links} 个、仓内 Skill ${skills} 个、通用 Skill 指纹格式 ${SHARED_SKILLS.length} 项、`
    + `薄 CLI ${cliLines}/${MAX_CLI_LINES} 行、`
    + `外骨骼红线通过（0 PG/Fastify、state-kernel <= ${MAX_STATE_KERNEL_TABLES} 表）、上下游同步检查 ${syncChecks} 项、反过拟合生产源码检查 ${antiOverfitFiles} 个文件。`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`工程 Harness 检查中断：${error.message}`);
  process.exitCode = 1;
}
