// 防改闸元门禁（Meta-Gate）：拦截业务 PR 偷偷削弱类型检查、跳过测试、净减少测试断言或未经治理声明修改受保护门禁文件。
// 零外部依赖，仅使用 node:* 与 git CLI。
// 用法：node scripts/check-meta-gate.mjs --base <base_ref> [--head <head_ref> --branch <short_name>] [--allow-governance] [--root <dir>]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

const PROTECTED_GOVERNANCE_PATHS = [
  'scripts/check-harness.mjs',
  'scripts/check-docs.mjs',
  'scripts/aap-bundle.mjs',
  'docs/harness.md',
  'scripts/check-meta-gate.mjs',
  '.github/CODEOWNERS',
  'docs/control-partition.md',
];
const PROTECTED_GOVERNANCE_PREFIXES = ['.github/workflows/'];

const TYPES = 'feat|fix|docs|refactor|test|chore|ci|build|perf|style|revert';
const BRANCH_RE = new RegExp('^(?:' + TYPES + ')/(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$');
const SUBJECT_RE = new RegExp('^(?:' + TYPES + ')(?:\\([^\\s()]+\\))?!?: \\S.*$');

function newCommits(root, base, head) {
  // %s 会把首段折叠为一行。按 NUL 分隔记录，保留原始首行及分支短名的空白。
  const log = runGit(root, ['log', '--no-show-signature', '-z', '--format=%H%x00%P%x00%B', base + '..' + (head || 'HEAD'), '--']);
  const fields = log.split('\0');
  const commits = [];
  for (let i = 0; i < fields.length - 1; i += 3) {
    commits.push({
      sha: fields[i],
      merge: fields[i + 1].includes(' '),
      subject: fields[i + 2].split(/\r?\n/, 1)[0],
    });
  }
  return commits;
}

function checkPullRequest({ root, base, head }, commits, violations) {
  for (const { sha, merge, subject } of commits) {
    if (!merge && !SUBJECT_RE.test(subject)) {
      violations.push(sha.slice(0, 12) + ' 提交标题应为 type(scope): summary，scope 可省略。');
    }
  }
  try {
    runGit(root, ['diff', '--check', base + '...' + head, '--']);
  } catch {
    violations.push('请用 git diff --check 检查新增空白错误或冲突标记。');
  }
}

const GOVERNANCE_COMMIT_RE = /^(?:chore\(harness\)|ci|build\(gate\))(?:\([^)]+\))?:\s+/i;

const FORBIDDEN_BYPASS_PATTERNS = [
  { label: '@ts-ignore', regex: /@ts-ignore\b/ },
  { label: '@ts-nocheck', regex: /@ts-nocheck\b/ },
  { label: 'eslint-disable', regex: /\beslint-disable(?:-next-line|-line)?\b/ },
  { label: 'test.skip / it.skip / describe.skip', regex: /\b(?:test|it|describe)\.skip\s*\(/ },
  { label: 'skip: true', regex: /\bskip\s*:\s*true\b/ },
];

const TEST_FILE_RE = /(?:^|\/)(?:tests?\/.*|[^/]+\.test)\.(?:ts|mts|cts|js|mjs|cjs)$/i;
const CODE_FILE_RE = /\.(?:ts|mts|cts|js|mjs|cjs)$/i;
const ASSERTION_RE = /\b(?:assert(?:\.[a-zA-Z0-9_]+|\s*\()|expect\s*\()/g;

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_ROOT,
    base: '',
    head: '',
    branch: process.env.AAP_PR_HEAD_REF,
    allowGovernance: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) {
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--head' && argv[i + 1]) {
      opts.head = argv[++i];
    } else if (arg.startsWith('--head=')) {
      opts.head = arg.slice('--head='.length);
    } else if (arg === '--branch' && argv[i + 1]) {
      opts.branch = argv[++i];
    } else if (arg === '--root' && argv[i + 1]) {
      opts.root = argv[++i];
    } else if (arg.startsWith('--root=')) {
      opts.root = arg.slice('--root='.length);
    } else if (arg === '--allow-governance') {
      opts.allowGovernance = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!opts.base) {
    throw new Error('必须指定 --base <base_ref>（例如 --base origin/main 或 --base oss-release）');
  }
  if (opts.branch !== undefined && !opts.head) throw new Error('分支短名检查必须指定 --head');
  if (opts.head && !BRANCH_RE.test(opts.branch ?? '')) {
    throw new Error('分支短名应为 type/short-topic，例如 fix/update-replay。');
  }
  opts.root = resolve(opts.root);
  if (opts.head && runGit(opts.root, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') {
    throw new Error('PR 检查需要完整历史，请先补全浅检出。');
  }
  const commit = ref => runGit(opts.root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  opts.base = commit(opts.base);
  if (opts.head) opts.head = commit(opts.head);
  return opts;
}

function runGit(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isProtectedGovernancePath(relPath) {
  return PROTECTED_GOVERNANCE_PATHS.includes(relPath)
    || PROTECTED_GOVERNANCE_PREFIXES.some(prefix => relPath.startsWith(prefix));
}

function parseUnifiedDiff(diffText) {
  const files = new Map();
  let current = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const path = m ? m[2] : '';
      current = { path, added: [], removed: [] };
      if (path) files.set(path, current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@ ')) continue;
    if (line.startsWith('+')) {
      current.added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      current.removed.push(line.slice(1));
    }
  }
  return files;
}

function countAssertions(lines) {
  let count = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    const matches = line.match(ASSERTION_RE);
    if (matches) count += matches.length;
  }
  return count;
}

function hasGovernanceCommitIntent(root, head, commits) {
  if (commits.length === 0) return false;
  // 若工作区仍有未提交变更且未显式 --allow-governance，不能仅靠历史 commit 蒙混过关
  if (!head) {
    const dirtyProtected = runGit(root, ['status', '--porcelain'])
      .split(/\r?\n/)
      .map(l => l.slice(3).trim())
      .filter(Boolean)
      .some(isProtectedGovernancePath);
    if (dirtyProtected) return false;
  }
  return commits.every(({ subject }) => GOVERNANCE_COMMIT_RE.test(subject));
}

function collectUntrackedFiles(root) {
  const out = runGit(root, ['ls-files', '--others', '--exclude-standard']);
  return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const range = opts.head ? `${opts.base}...${opts.head}` : opts.base;
  const diffArgs = ['diff', '--no-ext-diff', '--find-renames', '--unified=0', range, '--'];
  const diffText = runGit(opts.root, diffArgs);
  const files = parseUnifiedDiff(diffText);
  // Inspect both paths of moves for governance, preserving rename-aware assertion counts.
  const paths = runGit(opts.root, ['diff', '--no-renames', '--name-only', '-z', range, '--']);
  for (const path of paths.split('\0')) {
    if (isProtectedGovernancePath(path) && !files.has(path)) files.set(path, { path, added: [], removed: [] });
  }

  // 本地未指定 --head 时，也将未追踪新文件纳入检查（防止新建文件夹带绕过标记）
  if (!opts.head) {
    for (const relPath of collectUntrackedFiles(opts.root)) {
      if (files.has(relPath)) continue;
      if (!CODE_FILE_RE.test(relPath) && !isProtectedGovernancePath(relPath)) continue;
      try {
        const content = readFileSync(resolve(opts.root, relPath), 'utf8');
        files.set(relPath, { path: relPath, added: content.split(/\r?\n/), removed: [] });
      } catch {}
    }
  }

  const violations = [];
  const commits = newCommits(opts.root, opts.base, opts.head);
  if (opts.head) checkPullRequest(opts, commits, violations);
  const governanceAuthorized = opts.allowGovernance || hasGovernanceCommitIntent(opts.root, opts.head, commits);

  for (const [relPath, entry] of files) {
    if (isProtectedGovernancePath(relPath) && !governanceAuthorized) {
      violations.push(
        `${relPath} 属于受保护门禁/治理路径，未经治理意图声明禁止随业务变更修改（请拆分独立 chore(harness): / ci: / build(gate): 提交，或显式传 --allow-governance）`,
      );
    }

    if (CODE_FILE_RE.test(relPath) && relPath !== 'scripts/check-meta-gate.mjs') {
      for (const addedLine of entry.added) {
        for (const rule of FORBIDDEN_BYPASS_PATTERNS) {
          if (rule.regex.test(addedLine)) {
            violations.push(`${relPath} 新增门禁绕过/静默豁免标记（${rule.label}）：${addedLine.trim().slice(0, 120)}`);
          }
        }
      }
    }

    if (TEST_FILE_RE.test(relPath)) {
      const removedAsserts = countAssertions(entry.removed);
      const addedAsserts = countAssertions(entry.added);
      if (removedAsserts > addedAsserts && !opts.allowGovernance) {
        violations.push(
          `${relPath} 出现测试净断言减少（删除 ${removedAsserts} 处，新增 ${addedAsserts} 处）；业务改动严禁通过删弱测试过关`,
        );
      }
    }
  }

  if (violations.length > 0) {
    console.error(`防改闸元门禁检查失败：${violations.length} 项违规。`);
    for (const v of violations) console.error(`- ${v}`);
    process.exitCode = 1;
    return;
  }

  console.log(`防改闸元门禁检查通过：共审查 ${files.size} 个变更文件（base=${opts.base}${opts.head ? `, head=${opts.head}` : ''}，governanceAuthorized=${governanceAuthorized}）。`);
}

try {
  main();
} catch (err) {
  console.error(`防改闸元门禁检查中断：${err.message}`);
  process.exitCode = 1;
}
