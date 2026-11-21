// 纯确定性、只读、零外部依赖的项目环境快照工具（仅使用 Node.js 内置模块）。
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const GENERATOR_ID = 'env-snapshot-v1';
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_ENTRIES = 80;
const DEFAULT_MAX_OUTPUT_CHARS = 4000;

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.local', 'coverage', '.next', '.turbo',
]);
const KNOWN_CONFIG_FILES = [
  'Cargo.toml', 'Dockerfile', 'Makefile', 'README.md', 'go.mod',
  'package-lock.json', 'pnpm-lock.yaml', 'pyproject.toml', 'tsconfig.json', 'yarn.lock',
];
const SENSITIVE_NAME_RE = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$|secret|password)/i;

const compareLex = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const positiveInt = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const countKeys = (value) => (isPlainObject(value) ? Object.keys(value).length : 0);

async function readPackageSummary(rootPath) {
  let pkg;
  try {
    pkg = JSON.parse(await readFile(join(rootPath, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(pkg)) return null;

  const summary = {};
  if (typeof pkg.name === 'string' && pkg.name.trim()) summary.name = pkg.name.trim();
  if (typeof pkg.type === 'string' && pkg.type.trim()) summary.type = pkg.type.trim();
  if (isPlainObject(pkg.engines)) {
    const engines = {};
    for (const key of Object.keys(pkg.engines).sort(compareLex)) {
      if (typeof pkg.engines[key] === 'string') engines[key] = pkg.engines[key];
    }
    if (Object.keys(engines).length > 0) summary.engines = engines;
  }
  summary.scripts = isPlainObject(pkg.scripts) ? Object.keys(pkg.scripts).sort(compareLex) : [];
  summary.dependenciesCount = countKeys(pkg.dependencies);
  summary.devDependenciesCount = countKeys(pkg.devDependencies);
  summary.peerDependenciesCount = countKeys(pkg.peerDependencies);
  return summary;
}

async function detectConfigFiles(rootPath) {
  const found = [];
  for (const name of KNOWN_CONFIG_FILES) {
    try {
      if ((await stat(join(rootPath, name))).isFile()) found.push(name);
    } catch {
      // 文件不存在时静默忽略
    }
  }
  return found;
}

async function scanTree(rootPath, maxDepth, maxEntries) {
  const tree = [];
  let truncated = false;

  async function visit(dirPath, prefix, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareLex(a.name, b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink() || SENSITIVE_NAME_RE.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (tree.length >= maxEntries) { truncated = true; return; }
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        tree.push(`${relPath}/`);
        if (depth < maxDepth) {
          await visit(join(dirPath, entry.name), relPath, depth + 1);
          if (truncated) return;
        }
      } else if (entry.isFile()) {
        if (tree.length >= maxEntries) { truncated = true; return; }
        tree.push(prefix ? `${prefix}/${entry.name}` : entry.name);
      }
    }
  }

  await visit(rootPath, '', 1);
  return { tree, truncated };
}

function enforceOutputBudget(snapshot, maxOutputChars) {
  const exceeds = () => JSON.stringify(snapshot, null, 2).length > maxOutputChars;
  if (!exceeds()) return snapshot;

  snapshot.truncated = true;
  while (snapshot.tree.length > 0 && exceeds()) snapshot.tree.pop();
  const scripts = snapshot.packageSummary?.scripts;
  while (Array.isArray(scripts) && scripts.length > 0 && exceeds()) scripts.pop();
  return snapshot;
}

export async function collectEnvSnapshot(rootDir = process.cwd(), options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const rootPath = resolve(rootDir || process.cwd());
  const maxDepth = positiveInt(opts.maxDepth, DEFAULT_MAX_DEPTH);
  const maxEntries = positiveInt(opts.maxEntries, DEFAULT_MAX_ENTRIES);
  const maxOutputChars = positiveInt(opts.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS);

  const [packageSummary, configFiles, scan] = await Promise.all([
    readPackageSummary(rootPath),
    detectConfigFiles(rootPath),
    scanTree(rootPath, maxDepth, maxEntries),
  ]);

  return enforceOutputBudget(
    {
      generatedBy: GENERATOR_ID,
      nodeVersion: process.version,
      platform: process.platform,
      packageSummary,
      configFiles,
      tree: scan.tree,
      truncated: scan.truncated,
    },
    maxOutputChars,
  );
}

export function formatSnapshotMarkdown(snapshot, maxChars = DEFAULT_MAX_OUTPUT_CHARS) {
  const limit = positiveInt(maxChars, DEFAULT_MAX_OUTPUT_CHARS);
  const header = [
    '# Environment Snapshot',
    `- Runtime: Node ${snapshot?.nodeVersion ?? 'unknown'} (${snapshot?.platform ?? 'unknown'})`,
  ];

  const pkg = snapshot?.packageSummary;
  if (isPlainObject(pkg)) {
    const label = [pkg.name || '(unnamed)', pkg.type ? `type=${pkg.type}` : ''].filter(Boolean).join(', ');
    const scripts = Array.isArray(pkg.scripts) && pkg.scripts.length > 0 ? pkg.scripts.join(', ') : '(none)';
    header.push(`- Package: ${label} | deps: ${pkg.dependenciesCount ?? 0} prod / ${pkg.devDependenciesCount ?? 0} dev`);
    header.push(`- Scripts: ${scripts}`);
    if (isPlainObject(pkg.engines)) {
      const engines = Object.entries(pkg.engines)
        .sort(([a], [b]) => compareLex(a, b))
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      if (engines) header.push(`- Engines: ${engines}`);
    }
  }

  const configs = Array.isArray(snapshot?.configFiles) ? snapshot.configFiles : [];
  header.push(`- Configs: ${configs.length > 0 ? configs.join(', ') : '(none)'}`);

  const tree = Array.isArray(snapshot?.tree) ? [...snapshot.tree] : [];
  const render = (items, isTruncated) => {
    const suffix = isTruncated ? ', truncated' : '';
    const body = items.length > 0 ? items.join('\n') : '(empty)';
    return `${header.join('\n')}\n- Tree (${items.length} entries${suffix}):\n\`\`\`text\n${body}\n\`\`\``;
  };

  let output = render(tree, Boolean(snapshot?.truncated));
  if (output.length > limit) {
    while (tree.length > 0 && output.length > limit) {
      tree.pop();
      output = render(tree, true);
    }
  }
  return output.length <= limit ? output : output.slice(0, limit);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const current = resolve(fileURLToPath(import.meta.url));
  const invoked = resolve(entry);
  return process.platform === 'win32'
    ? current.toLowerCase() === invoked.toLowerCase()
    : current === invoked;
}

async function runCli(argv) {
  let targetDir = process.cwd();
  let jsonMode = false;
  let positionalSet = false;

  for (const arg of argv) {
    if (arg === '--json') jsonMode = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else if (!positionalSet) { targetDir = arg; positionalSet = true; }
    else throw new Error(`Unexpected argument: ${arg}`);
  }

  const snapshot = await collectEnvSnapshot(targetDir);
  const output = jsonMode ? JSON.stringify(snapshot, null, 2) : formatSnapshotMarkdown(snapshot);
  process.stdout.write(`${output}\n`);
}

if (isMainModule()) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`env-snapshot error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
