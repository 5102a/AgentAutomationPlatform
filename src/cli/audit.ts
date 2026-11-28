import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { CliUsageError } from './args.ts';
import { getMemoryStats, listMemories } from './memory-store.ts';

/**
 * `aap audit` 的离线架构健康度与收敛性量化引擎。
 *
 * 设计约束：
 * - 纯离线：只读目标仓库的源码文件与本机记忆库，不连接 AAP 服务、不依赖数据库，
 *   因此可以在任意机器、任意时刻对一个收工后的仓库做回归体检；
 * - 判定口径与 [scripts/check-harness.mjs](../../scripts/check-harness.mjs) 的静态门禁同型
 *   （core 只允许 `node:` 与相对导入；CLI 不触碰 `pg` / `src/postgres/` / `src/server/`），
 *   但这里产出的是可打分的结构化报告，而不是「有违规就退出非零」的一刀切门禁；
 * - 五项检查里 a/b/c 是红线（违反即 fail），d/e 是可收敛的健康度指标（最多 warn）。
 *   红线 fail 意味着架构已经漂移，任何单点优化都不该先于它；
 * - 报告只描述事实与阈值，不自动修复，避免审计命令隐式改写仓库。
 */

/** 默认单文件行数上限：超过即视为需要拆分的超大文件。 */
export const DEFAULT_AUDIT_MAX_LINES = 800;
/** 记忆库总条数健康阈值：超过即提示需要 prune / compact。 */
export const AUDIT_MEMORY_TOTAL_THRESHOLD = 150;
/** 每条红线 fail 的扣分。 */
export const AUDIT_FAIL_PENALTY = 35;
/** 每项 warn 的扣分。 */
export const AUDIT_WARN_PENALTY = 10;

export type AuditCheckStatus = 'ok' | 'warn' | 'fail';
export type AuditStatus = 'convergent' | 'warning' | 'drifted';
export type AuditCheckName =
  | 'core-purity'
  | 'sdk-purity'
  | 'cli-layering'
  | 'file-complexity'
  | 'memory-health';

export interface AuditCheck {
  readonly name: AuditCheckName;
  readonly status: AuditCheckStatus;
  readonly summary: string;
  readonly metrics: Readonly<Record<string, unknown>>;
}

export interface AuditOversizedFile {
  /** 相对目标仓库根的正斜杠路径，便于跨平台比对与贴进 issue。 */
  readonly path: string;
  readonly lines: number;
}

export interface AuditReport {
  readonly ok: boolean;
  readonly score: number;
  readonly status: AuditStatus;
  readonly repoRoot: string;
  readonly maxLines: number;
  readonly checks: readonly AuditCheck[];
  readonly oversizedFiles: readonly AuditOversizedFile[];
}

export interface AuditOptions {
  /** 目标仓库根；缺省由调用方传入（CLI 用 `resolveRepoRoot`）。 */
  readonly repoRoot: string;
  /** 单文件行数上限，缺省 {@link DEFAULT_AUDIT_MAX_LINES}；必须为正整数。 */
  readonly maxLines?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/** 与 harness 同型的相对导入判据：`node:` 标准库或包内相对路径。 */
const NODE_OR_RELATIVE = /^(?:node:|\.{1,2}\/)/;

/**
 * 剔除注释、并登记「哪些字符位于字符串字面量内」的状态机。
 *
 * 为什么需要 mask：`stripComments` 会原样保留字符串内容，才能让
 * `from 'x'` 这类导入被正则捕获；代价是 `"见 import('pg') 的说明"` 这种
 * 文案里的字样也会被当成导入。真实导入永远写在字符串之外，所以对
 * 起点落在字符串内部的匹配一律丢弃 —— 那只能是说明文字。
 *
 * 与 `scripts/check-harness.mjs` 同型：只按行首关键字剔除不够，以 `*` 开头的
 * 续行在 JS 里是合法的乘法续行，那里藏一句 `import('pg')` 就会成为漏检。
 */
function stripComments(source: string): { body: string; inString: boolean[] } {
  let body = '';
  const inString: boolean[] = [];
  let quote: string | null = null;
  let index = 0;
  const emit = (text: string, inside: boolean): void => {
    for (const char of text) {
      body += char;
      inString.push(inside);
    }
  };
  while (index < source.length) {
    const char = source[index]!;
    if (quote) {
      // 转义序列整体保留，避免 `\'` 被误判成字符串结束。
      if (char === '\\') {
        emit(char + (source[index + 1] ?? ''), true);
        index += 2;
        continue;
      }
      emit(char, true);
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      emit(char, true);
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
        // 块注释保留换行，行号不漂移。
        if (source[index] === '\n') emit('\n', false);
        index += 1;
      }
      index += 2;
      continue;
    }
    emit(char, false);
    index += 1;
  }
  return { body, inString };
}

/**
 * 抽取一条源码里的全部模块说明符：静态 import/export、副作用导入、
 * 动态 `import(...)` 与 CommonJS `require(...)`。
 *
 * 四种写法必须一视同仁 —— 只扫静态导入时，`await import('pg')` 与
 * `require('fastify')` 会绕开红线，在运行期照样拿到被禁依赖。
 */
export function importSpecifiers(source: string): readonly string[] {
  const { body, inString } = stripComments(source);
  const found = new Set<string>();
  for (const pattern of [
    /\b(?:import|export)\b(?:(?!;|\b(?:import|export)\b)[^'"])*?\bfrom\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*(['"])([^'"\n]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
  ]) {
    for (const match of body.matchAll(pattern)) {
      // 起点落在字符串内部的只能是说明文字，不是导入。
      if (inString[match.index ?? 0]) continue;
      found.add(match[2]!);
    }
  }
  return [...found];
}

/** 行数口径与编辑器一致：末尾单个换行不算多出来的一行。 */
export function countSourceLines(source: string): number {
  if (source === '') return 0;
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/** 递归收集 `.ts` 源文件（跳过 `.d.ts` 声明文件），返回绝对路径并按字典序稳定排序。 */
async function walkTsFiles(base: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  await visit(base);
  return out.sort();
}

/** 目录不存在时返回空列表而不是报错：审计要在任意子集仓库上都能给出结论。 */
async function readDirIfExists(dir: string): Promise<string[]> {
  const info = await stat(dir).catch(() => null);
  if (!info || !info.isDirectory()) return [];
  return readdir(dir).catch(() => []);
}

function relativePosix(repoRoot: string, file: string): string {
  const rel = relative(repoRoot, file);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/**
 * a) core-purity：`packages/core/src` 只允许 `node:` 标准库与包内相对导入。
 * 这条红线保证核心包永远能在零第三方依赖的运行时里被引用。
 */
async function checkCorePurity(repoRoot: string): Promise<AuditCheck> {
  const files = await walkTsFiles(join(repoRoot, 'packages', 'core', 'src'));
  const violations: Array<{ path: string; specifier: string }> = [];
  const specifierCount = new Set<string>();
  for (const file of files) {
    const specifiers = importSpecifiers(await readFile(file, 'utf8'));
    for (const specifier of specifiers) {
      specifierCount.add(specifier);
      if (!NODE_OR_RELATIVE.test(specifier)) {
        violations.push({ path: relativePosix(repoRoot, file), specifier });
      }
    }
  }
  const summary = files.length === 0
    ? '未发现 packages/core/src，跳过（目标可能不是 AAP 仓库）'
    : violations.length === 0
      ? `packages/core/src 下 ${files.length} 个文件均只使用 node: 标准库或相对导入`
      : `packages/core/src 下 ${violations.length} 处第三方导入：${violations.slice(0, 5).map(v => `${v.path} -> ${v.specifier}`).join('；')}`;
  return {
    name: 'core-purity',
    status: violations.length > 0 ? 'fail' : 'ok',
    summary,
    metrics: {
      files: files.length,
      specifiers: specifierCount.size,
      violations: violations.length,
      violationPaths: [...new Set(violations.map(v => v.path))].slice(0, 20),
    },
  };
}

/**
 * b) sdk-purity：`packages/sdk/src` 不得导入任何 `node:` 内置模块。
 * SDK 需要同时能在 Node、浏览器与其它宿主里被引用，`node:*` 会把它锁死在 Node 运行时。
 */
async function checkSdkPurity(repoRoot: string): Promise<AuditCheck> {
  const files = await walkTsFiles(join(repoRoot, 'packages', 'sdk', 'src'));
  const violations: Array<{ path: string; specifier: string }> = [];
  for (const file of files) {
    for (const specifier of importSpecifiers(await readFile(file, 'utf8'))) {
      if (specifier.startsWith('node:')) violations.push({ path: relativePosix(repoRoot, file), specifier });
    }
  }
  const summary = files.length === 0
    ? '未发现 packages/sdk/src，跳过（目标可能不是 AAP 仓库）'
    : violations.length === 0
      ? `packages/sdk/src 下 ${files.length} 个文件均未导入 node: 内置模块`
      : `packages/sdk/src 下 ${violations.length} 处 node: 导入：${violations.slice(0, 5).map(v => `${v.path} -> ${v.specifier}`).join('；')}`;
  return {
    name: 'sdk-purity',
    status: violations.length > 0 ? 'fail' : 'ok',
    summary,
    metrics: {
      files: files.length,
      violations: violations.length,
      violationPaths: [...new Set(violations.map(v => v.path))].slice(0, 20),
    },
  };
}

/**
 * c) cli-layering：接入层只能经 `@aap/sdk` 与相对模块组合，
 * 不得直接导入 `pg`、`src/postgres/` 或 `src/server/`。
 * 一旦绕过，CLI 就从「薄接入层」退化成第二个服务端实现，分层契约同时失效。
 */
function classifyLayeringViolation(specifier: string, fromFile: string, repoRoot: string): string | null {
  if (specifier === 'pg' || specifier.startsWith('pg/')) return 'pg';
  if (!specifier.startsWith('.')) return null;
  const target = relativePosix(repoRoot, resolve(dirname(fromFile), specifier));
  if (target === 'src/postgres' || target.startsWith('src/postgres/')) return 'src/postgres/';
  if (target === 'src/server' || target.startsWith('src/server/')) return 'src/server/';
  return null;
}

async function checkCliLayering(repoRoot: string): Promise<AuditCheck> {
  const files = await walkTsFiles(join(repoRoot, 'src', 'cli'));
  const violations: Array<{ path: string; specifier: string; rule: string }> = [];
  for (const file of files) {
    for (const specifier of importSpecifiers(await readFile(file, 'utf8'))) {
      const rule = classifyLayeringViolation(specifier, file, repoRoot);
      if (rule) violations.push({ path: relativePosix(repoRoot, file), specifier, rule });
    }
  }
  const summary = files.length === 0
    ? '未发现 src/cli，跳过（目标可能不是 AAP 仓库）'
    : violations.length === 0
      ? `src/cli 下 ${files.length} 个文件均未直接导入 pg / src/postgres/ / src/server/`
      : `src/cli 下 ${violations.length} 处分层越界：${violations.slice(0, 5).map(v => `${v.path} -> ${v.specifier}`).join('；')}`;
  return {
    name: 'cli-layering',
    status: violations.length > 0 ? 'fail' : 'ok',
    summary,
    metrics: {
      files: files.length,
      violations: violations.length,
      violationPaths: [...new Set(violations.map(v => v.path))].slice(0, 20),
      rules: [...new Set(violations.map(v => v.rule))],
    },
  };
}

/**
 * d) file-complexity：统计 CLI 与各包的源文件规模，列出超过 `maxLines` 的超大文件。
 *
 * 这条只给 warn：超大文件是收敛性信号（越拆越慢），但单个文件超限不构成架构漂移，
 * 不该把整个仓库判成 drifted。
 */
async function checkFileComplexity(repoRoot: string, maxLines: number): Promise<{
  check: AuditCheck;
  oversizedFiles: readonly AuditOversizedFile[];
}> {
  const targets: string[] = [join(repoRoot, 'src', 'cli')];
  for (const name of await readDirIfExists(join(repoRoot, 'packages'))) {
    targets.push(join(repoRoot, 'packages', name, 'src'));
  }
  const files: string[] = [];
  for (const target of targets) files.push(...await walkTsFiles(target));
  const unique = [...new Set(files)].sort();

  let totalLines = 0;
  let largest: { path: string; lines: number } | null = null;
  const oversized: AuditOversizedFile[] = [];
  for (const file of unique) {
    const lines = countSourceLines(await readFile(file, 'utf8'));
    totalLines += lines;
    const path = relativePosix(repoRoot, file);
    if (!largest || lines > largest.lines) largest = { path, lines };
    if (lines > maxLines) oversized.push({ path, lines });
  }
  oversized.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));

  const averageLines = unique.length === 0 ? 0 : Math.round(totalLines / unique.length);
  const summary = unique.length === 0
    ? '未发现 src/cli 与 packages/*/src 源文件'
    : oversized.length === 0
      ? `${unique.length} 个文件平均 ${averageLines} 行、最大 ${largest?.lines ?? 0} 行，均未超过 ${maxLines} 行上限`
      : `${unique.length} 个文件中有 ${oversized.length} 个超过 ${maxLines} 行（最大 ${oversized[0]!.lines} 行：${oversized[0]!.path}）`;
  return {
    oversizedFiles: oversized,
    check: {
      name: 'file-complexity',
      status: oversized.length > 0 ? 'warn' : 'ok',
      summary,
      metrics: {
        files: unique.length,
        totalLines,
        averageLines,
        // 与顶层 `maxLines`（阈值）区分开：这里是最长文件的实测行数。
        largestFileLines: largest?.lines ?? 0,
        largestFile: largest?.path ?? null,
        threshold: maxLines,
        oversized: oversized.length,
      },
    },
  };
}

/**
 * e) memory-health：本机记忆库是否仍在可收敛区间。
 *
 * 判据与 `aap memory prune` 一致：`failureHits >= 2 && successHits === 0` 的条目是噪声。
 * 超过总条数阈值、或库内存在噪声，都说明自学习在扩散而不是收敛，给 warn 提醒收口。
 */
/**
 * 噪声条目判据，与 `aap memory prune` 完全一致（`DEFAULT_PRUNE_FAILURE_HITS`）：
 * 失败次数 ≥ 2 且从未成功过。放在这里复用一个常量口径，避免两处阈值悄悄漂移。
 */
const NOISE_FAILURE_HITS_THRESHOLD = 2;

async function checkMemoryHealth(env: NodeJS.ProcessEnv): Promise<AuditCheck> {
  const [stats, entries] = await Promise.all([
    getMemoryStats(env),
    listMemories({ env }),
  ]);
  const noise = entries.filter(
    e => (e.failureHits ?? 0) >= NOISE_FAILURE_HITS_THRESHOLD && (e.successHits ?? 0) === 0,
  ).length;
  const overCapacity = stats.total > AUDIT_MEMORY_TOTAL_THRESHOLD;
  const status: AuditCheckStatus = overCapacity || noise > 0 ? 'warn' : 'ok';
  const problems: string[] = [];
  if (overCapacity) problems.push(`总条数 ${stats.total} 超过阈值 ${AUDIT_MEMORY_TOTAL_THRESHOLD}`);
  if (noise > 0) problems.push(`噪声条目 ${noise} 条（失败 ≥ 2 且从未成功）`);
  const summary = status === 'ok'
    ? `记忆库 ${stats.total} 条（阈值 ${AUDIT_MEMORY_TOTAL_THRESHOLD}），无高失败零成功噪声`
    : `记忆库需要收口：${problems.join('；')}。可用 aap memory prune / compact 处理`;
  return {
    name: 'memory-health',
    status,
    summary,
    metrics: {
      file: stats.file,
      total: stats.total,
      threshold: AUDIT_MEMORY_TOTAL_THRESHOLD,
      totalHits: stats.totalHits,
      totalSuccessHits: stats.totalSuccessHits,
      totalFailureHits: stats.totalFailureHits,
      noiseEntries: noise,
      byScope: stats.byScope,
    },
  };
}

/**
 * 评分：100 分起扣 —— 红线 fail 每次 35 分、warn 每项 10 分，下限 0。
 *
 * 任一红线 fail 即 `drifted` / `ok=false`：架构已经漂移时，分数高低不再重要，
 * 先修红线。只有 warn 时为 `warning` / `ok=true`，因为超限文件与记忆库压力
 * 都属于可以排队处理的收敛性欠账，不阻断日常交付。
 */
export function scoreAuditChecks(checks: readonly AuditCheck[]): {
  ok: boolean;
  score: number;
  status: AuditStatus;
} {
  const failCount = checks.filter(c => c.status === 'fail').length;
  const warnCount = checks.filter(c => c.status === 'warn').length;
  const score = Math.max(0, 100 - failCount * AUDIT_FAIL_PENALTY - warnCount * AUDIT_WARN_PENALTY);
  const status: AuditStatus = failCount > 0 ? 'drifted' : warnCount > 0 ? 'warning' : 'convergent';
  return { ok: status !== 'drifted', score, status };
}

/** 校验并返回行数上限；非法取值一律 `CliUsageError`，让 CLI 稳定退出 2。 */
function resolveMaxLines(maxLines: number | undefined): number {
  if (maxLines === undefined) return DEFAULT_AUDIT_MAX_LINES;
  if (!Number.isSafeInteger(maxLines) || maxLines <= 0) {
    throw new CliUsageError(`参数 --max-lines 需要正整数，收到：${String(maxLines)}`);
  }
  return maxLines;
}

/** 执行五项检查并给出结构化审计报告（纯离线，只读）。 */
export async function runAudit(options: AuditOptions): Promise<AuditReport> {
  const repoRoot = resolve(options.repoRoot);
  const info = await stat(repoRoot).catch(() => null);
  if (!info || !info.isDirectory()) {
    throw new CliUsageError(`目标仓库路径不存在或不是目录：${repoRoot}`);
  }
  const maxLines = resolveMaxLines(options.maxLines);
  const env = options.env ?? process.env;

  const [corePurity, sdkPurity, cliLayering, complexity, memoryHealth] = await Promise.all([
    checkCorePurity(repoRoot),
    checkSdkPurity(repoRoot),
    checkCliLayering(repoRoot),
    checkFileComplexity(repoRoot, maxLines),
    checkMemoryHealth(env),
  ]);
  const checks = [corePurity, sdkPurity, cliLayering, complexity.check, memoryHealth];
  const scored = scoreAuditChecks(checks);
  return {
    ...scored,
    repoRoot,
    maxLines,
    checks,
    oversizedFiles: complexity.oversizedFiles,
  };
}
