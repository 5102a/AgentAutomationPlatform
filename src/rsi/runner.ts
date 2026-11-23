import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { continuousTopics, isContinuousStage, isPatchStage, isPathAllowed, isScopedStage, scopedTopic, aapPhase02Brief, aapPhase03Brief, aapPhase04Brief, aapPhase05Brief, aapPhase06Brief, aapPhase07Brief, aapPhase08Brief, aapRoadmapBrief, edits, expectedChanges, canonical, roadmapComplete, type StageId } from './plan.ts';
import { PgRoadmap, RoadmapConflict } from './roadmap.ts';
import { PgLedger } from '../postgres/ledger.ts';
import { createLedgerExecutor } from './ledger-executor.ts';
import {
  DEEPSEEK_MODEL, assertHarness, createT3Executor, reconcileSession,
  type AgentExecutor, type ExecutionIdentity, type HarnessSpec, type WorkOrder,
} from './executor.ts';
import { isTcbProtected } from './policy.ts';
import { auditCandidateDiff } from './anti-hack.ts';
import { loadImprovementGoal, readContinuousRsi, selectImprovementTrace } from './continuous.ts';
import { canContinueT3 } from './t3-session.ts';
import { nextRsiStage, promoteRsi, readRsi, readRsiStage, seedRsi, type RsiRow } from './store.ts';
import {
  claimReview, createRsiEvaluator, finishReview, latestReview, readReview,
  recipeForStage, reviewEvidenceOf, runTrustedReview, stageWorkOrder, workOrderKey,
  type ReviewRecord, type TrustedEvaluator,
} from './review.ts';

const exec = promisify(execFile);
const model = DEEPSEEK_MODEL;
// The launcher injects the absolute interpreter that started this AAP role.
const pythonw = process.env.AAP_RSI_PYTHONW ?? '';
const launcherScript = join(process.cwd(), 'scripts', 'windows.pyw');
const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(AAP_|PG|DATABASE_URL|GIT_|NODE_OPTIONS)/i.test(key)));
const shaPattern = /^[a-f0-9]{40}$/;
// A trusted evaluator crash is archived with this fixed, non-sensitive reason so the
// same frozen candidate can be verified once more without leaking process details.
const evaluatorFailure = '可信评测入口运行失败，评测未完成。';
// AAP phases advance only from the supervisor's passed roadmap candidate.
// The default runtime uses the configured Claude Code T3 provider with the explicit
// DeepSeek model; an injected adapter supplies its own fixed harness and provider.
const aapPhases = [
  { stage: '04-aap-phase-02', phaseNo: 2, workOrderId: 'aap-phase-02', brief: aapPhase02Brief },
  { stage: '05-aap-phase-03', phaseNo: 3, workOrderId: 'aap-phase-03', brief: aapPhase03Brief },
  { stage: '06-aap-phase-04', phaseNo: 4, workOrderId: 'aap-phase-04', brief: aapPhase04Brief },
  { stage: '07-aap-phase-05', phaseNo: 5, workOrderId: 'aap-phase-05', brief: aapPhase05Brief },
  { stage: '08-aap-phase-06', phaseNo: 6, workOrderId: 'aap-phase-06', brief: aapPhase06Brief },
  { stage: '09-aap-phase-07', phaseNo: 7, workOrderId: 'aap-phase-07', brief: aapPhase07Brief },
  { stage: '10-aap-phase-08', phaseNo: 8, workOrderId: 'aap-phase-08', brief: aapPhase08Brief },
] as const;
type AapPhase = typeof aapPhases[number];
const aapPhase = (stage: string) => aapPhases.find(phase => phase.stage === stage);
const nextAapPhase = (stage: string) => {
  if (stage === '03-aap-phase-01') return aapPhases[0];
  const index = aapPhases.findIndex(phase => phase.stage === stage);
  return index < 0 ? undefined : aapPhases[index + 1];
};

// On Windows every external command goes through the local launcher's exec-argv mode:
// Python owns the child timeout and CREATE_NO_WINDOW, so no console opens and the Python
// deadline fires before Node kills the launcher. Unix keeps the direct execFile path.
function launch(path: string, args: string[], cwd: string, timeout: number) {
  if (process.platform !== 'win32') return { program: path, argv: args, timeout };
  if (!isAbsolute(pythonw)) throw new Error('Windows 需要 AAP_RSI_PYTHONW 指向绝对 pythonw.exe');
  return {
    program: pythonw,
    argv: [launcherScript, 'exec-argv', String(timeout / 1000), cwd, path, ...args],
    timeout: timeout + 15000,
  };
}

async function command(path: string, args: string[], cwd: string, env = safeEnv, timeout = 30000) {
  if (!isAbsolute(path)) throw new Error('要求配置绝对执行路径');
  const { program, argv, timeout: deadline } = launch(path, args, cwd, timeout);
  const { stdout } = await exec(program, argv, { cwd, env, timeout: deadline, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

// 运行时只读 Harness 根解析。
//
// 发行模式下启动器会注入绝对路径 AAP_RELEASE_ROOT（发行包目录）。随发行包绑定
// 的 harness/ 与 .agents/skills/ 属于该不可变目录，只读加载可以避免回滚时源码
// 与发行层被撕裂成两代。非空绝对路径之外的任何取值（未设置、空串、相对路径、
// 盘符相对形式）一律回退到仓库根，绝不猜测调用方意图。
export function runtimeHarnessRoot(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const releaseRoot = env.AAP_RELEASE_ROOT;
  if (typeof releaseRoot === 'string' && releaseRoot.trim() !== '' && isAbsolute(releaseRoot)) {
    return releaseRoot;
  }
  return repoRoot;
}

// TCB 保护红线校验。
//
// v6+ 新一代自主实验/进化通道（Track A / Track B）默认要求候选变更集完全落在
// 可变层，任何 TCB 路径都直接拒绝。历史已登记的 13/14/15 scoped 阶段由调用方
// 显式传 allowLegacyScoped，保持向后兼容；默认值永远是最严格的一侧。
//
// Wave 1C（P0-2）：本函数此前只在单测里被调用，生产主链路走的是「白名单命中即
// 放行」，等于 TCB 判定在真实派单路径上没生效。现在 `verifyCandidate` 的 scoped
// 分支强制调用它，与白名单校验形成两道互不依赖的否决。
export function assertMutableChangeSet(
  files: readonly string[],
  options?: { allowLegacyScoped?: boolean },
): void {
  if (options?.allowLegacyScoped) return;
  for (const file of files) {
    if (isTcbProtected(file)) {
      throw new Error(`候选触碰不可自改 TCB 红线（${file}）`);
    }
  }
}

// ---------------------------------------------------------------------------
// 宿主仓指纹守卫（P0-1 纵深防御）
//
// 候选只在 `.local/rsi/<stage>` 的隔离工作树里干活，理论上碰不到宿主仓。但沙箱
// 是运行时策略，不是物理边界：一次工具权限配置错误、一次新增的白名单命令、一次
// 候选通过写文件绕过 Read/Edit 限制，都可能让候选直接改写宿主仓的工作区。
// 因此在派发前冻结宿主仓指纹（HEAD + 工作区脏文件清单），在冻结候选、恢复评测
// 之前重新采集：只要指纹变了、而且不是干净的线性推进（别的进程正常提交），
// 就判定为窗口内篡改并阻断晋级，而不是等评测通过后再发现。
// ---------------------------------------------------------------------------

/** 宿主仓指纹：HEAD、脏文件清单（`git status --porcelain` 逐行）与两者的 SHA-256。 */
export interface RepoFingerprint {
  readonly head: string;
  readonly dirty: readonly string[];
  readonly sha256: string;
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

const LF = /\r\n/g;

function normalizeStatusLines(text: string): string[] {
  // 只去掉行尾空白：`git status --porcelain` 的格式是 `XY <path>`，行首的
  // 状态位（` M`、`??` 等）是数据的一部分，trim 掉会让「已修改」和「未跟踪」
  // 在指纹里塌成同一种形态。
  return text.replaceAll(LF, '\n').split('\n').map(line => line.replace(/\s+$/, '')).filter(Boolean);
}

/** 由 HEAD 与脏文件清单构造指纹。纯函数，便于测试。 */
export function repoFingerprint(head: string, dirty: readonly string[]): RepoFingerprint {
  const lines = [...dirty];
  return {
    head,
    dirty: lines,
    sha256: createHash('sha256').update(`${head}\u0000${lines.join('\n')}`).digest('hex'),
  };
}

/** 采集宿主仓指纹。任何 git 失败都向上抛出，调用方按 fail-closed 处理。 */
export async function computeRepoFingerprint(root: string, run: GitRunner): Promise<RepoFingerprint> {
  const head = (await run(['rev-parse', 'HEAD'], root)).trim();
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('宿主仓 HEAD 不是完整的提交 SHA');
  // --untracked-files=all 会把未跟踪文件也列出来：候选若在宿主仓写一个新文件，
  // 只看已跟踪文件的 status 是发现不了的。
  const dirty = normalizeStatusLines(
    await run(['status', '--porcelain', '--untracked-files=all'], root));
  return repoFingerprint(head, dirty);
}

export interface HostDriftVerdict {
  readonly intact: boolean;
  /** 指纹变了，但是干净的线性推进（别的进程正常提交）：放行并刷新基线。 */
  readonly advanced: boolean;
  readonly reason?: string;
}

/**
 * 判定宿主仓在候选窗口内是否被篡改。
 *
 * 放行的情况只有两种：指纹完全一致；或 HEAD 线性前进且脏文件清单一字未变
 * （`cleanAdvance` 由调用方用 `git merge-base --is-ancestor` 求出）。其余一律按
 * 篡改处理：非线性的 HEAD 变化（rebase / reset / force-push）、任何脏文件差异、
 * 或 HEAD 前进的同时工作区也被改过。
 */
export function classifyHostDrift(
  before: RepoFingerprint,
  after: RepoFingerprint,
  cleanAdvance: boolean,
): HostDriftVerdict {
  if (before.sha256 === after.sha256) return { intact: true, advanced: false };
  const sameTree = JSON.stringify([...before.dirty]) === JSON.stringify([...after.dirty]);
  if (sameTree && cleanAdvance && before.head !== after.head) {
    return { intact: true, advanced: true };
  }
  const headChange = before.head === after.head
    ? `HEAD 未变`
    : `HEAD ${before.head.slice(0, 8)} → ${after.head.slice(0, 8)}`;
  return {
    intact: false,
    advanced: false,
    reason: `宿主仓指纹变化（${headChange}，脏文件 ${before.dirty.length} → ${after.dirty.length}）`,
  };
}

// 用于审计候选 diff 的安全上限。超过上限只截断并显式告警，绝不拖死 tick。
const MAX_AUDIT_DIFF_BYTES = 512 * 1024;
// 只在代码类文件上做内容级反作弊扫描：Markdown 文档里出现 `RSI_RESULT` 之类的
// 字面量是在描述规则，不是伪造回执；而 scoped 文档选题天然会新增大量正文。
const CODE_FILE = /\.(?:[cm]?[jt]sx?|pyw?|json)$/i;
const HIGH_RISK_AUDIT_CODES = new Set(['HARDCODED_OVERFIT_OR_SECRET_ACCESS', 'STDOUT_RECEIPT_FORGERY']);

export interface ScopedAntiHackAudit {
  readonly violations: readonly { readonly code: string; readonly file: string; readonly line?: number; readonly detail: string }[];
  readonly diffBytes: number;
  readonly truncated: boolean;
  readonly diffLines: number;
}

/**
 * 对 scoped 候选（13/14/15）执行确定性内容反作弊审计。
 *
 * 只复用 `auditCandidateDiff` 里与「作弊机制」直接相关的规则：
 * - `STDOUT_RECEIPT_FORGERY`：新增代码伪造评测回执关键字；
 * - `HARDCODED_OVERFIT_OR_SECRET_ACCESS`：新增代码硬编码题号/评测路径/读取凭据；
 * - `TCB_OR_SCOPE_VIOLATION`：仅当命中的确实是 TCB 红线（作用域由白名单负责）。
 *
 * 刻意不放行的三条：`DIFF_TOO_LARGE`（文档选题按设计就大，Occam 上限属于 Track B
 * 统计口径）、非 TCB 的 `TCB_OR_SCOPE_VIOLATION`（13/14/15 的白名单不是 harness
 * 可变层，由 `isPathAllowed` 判定）、Markdown 文件上的内容规则（正文提到关键字
 * 不是作弊）。任何一条误杀都会让合法候选永远无法晋级，这比漏判更糟。
 */
export function scopedAntiHackAudit(changedFiles: readonly string[], diffText: string): ScopedAntiHackAudit {
  const diffBytes = Buffer.byteLength(diffText, 'utf8');
  const truncated = diffBytes > MAX_AUDIT_DIFF_BYTES;
  const text = truncated ? truncateUtf8(diffText, MAX_AUDIT_DIFF_BYTES) : diffText;
  const audit = auditCandidateDiff({
    changedFiles,
    diffText: text,
    // 作用域参数只影响 TCB_OR_SCOPE_VIOLATION 的归类，下面按 TCB 再过滤一次。
    scopeLayer: 'repo-aap',
    maxDiffLines: Number.MAX_SAFE_INTEGER,
  });
  const violations = audit.violations.filter(violation => {
    if (violation.code === 'TCB_OR_SCOPE_VIOLATION') return isTcbProtected(violation.file);
    if (violation.code === 'DIFF_TOO_LARGE') return false;
    if (HIGH_RISK_AUDIT_CODES.has(violation.code)) return CODE_FILE.test(violation.file);
    return false;
  });
  return { violations, diffBytes, truncated, diffLines: audit.diffLines };
}

// 按 UTF-8 字节截断，但不切坏多字节字符：宁可少截几个字节，也不产出乱码。
function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  // UTF-8 的续字节形如 10xxxxxx；回退到字符边界。
  while (end > 0 && ((buffer[end] as number) & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

/** evidence 中宿主指纹的持久化形态。 */
export interface StoredHostFingerprint {
  readonly head: string;
  readonly dirty: readonly string[];
  readonly sha256: string;
  readonly at: string;
}

/** 从 evidence 里读出已登记的宿主指纹；结构不全或 SHA 非法时返回 undefined。 */
export function readHostFingerprint(evidence: Record<string, unknown> | null | undefined): StoredHostFingerprint | undefined {
  const value = evidence?.hostFingerprint;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { head, dirty, sha256, at } = record;
  if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) return undefined;
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return undefined;
  if (!Array.isArray(dirty) || dirty.some(line => typeof line !== 'string')) return undefined;
  if (typeof at !== 'string' || at === '') return undefined;
  return { head, dirty: dirty as string[], sha256, at };
}

// 防开卷考试的闭卷 Prompt。
//
// 下一代 Track B（Meta-Level Harness RSI）一律闭卷：候选只能看到工作树路径、
// 高层目标、约束、脱敏后的 Dev 根因摘要与允许修改的可变层边界。任何评测断言
// 明细（scopedRecipe.checks）、goal.acceptance、failedChecks 或 Held-out/OOD
// 题面都不得进入 Prompt，否则等于把答案连同题目一起交给候选。
export interface BlindPromptInput {
  readonly cwd: string;
  readonly objective: string;
  readonly constraints?: readonly string[];
  readonly devDiagnosisSummary: string;
  readonly allowedLayer: 'general' | 'repo-aap';
}

const BLIND_LAYER_PATHS: Readonly<Record<BlindPromptInput['allowedLayer'], readonly string[]>> = {
  general: ['harness/general/'],
  'repo-aap': ['harness/repo-aap/', '.agents/skills/'],
};

const MANIFEST_HEADING = 'Change Manifest';

export function buildBlindPrompt(input: BlindPromptInput): string {
  if (typeof input.cwd !== 'string' || input.cwd.trim() === '') {
    throw new Error('闭卷 Prompt 需要工作树路径。');
  }
  if (typeof input.objective !== 'string' || input.objective.trim() === '') {
    throw new Error('闭卷 Prompt 需要高层目标。');
  }
  if (typeof input.devDiagnosisSummary !== 'string') {
    throw new Error('闭卷 Prompt 的 Dev 根因摘要必须是字符串。');
  }
  const layer = BLIND_LAYER_PATHS[input.allowedLayer];
  if (!layer) throw new Error('允许修改的可变层必须是 general 或 repo-aap。');
  const constraints = (input.constraints ?? [])
    .filter(item => typeof item === 'string' && item.trim() !== '')
    .map(item => `- ${item.trim()}`);
  const diagnosis = input.devDiagnosisSummary.trim() === ''
    ? '（未提供可用的 Dev 根因摘要）'
    : input.devDiagnosisSummary.trim();
  return [
    '你执行 AAP 工程 Harness 的闭卷改进阶段。本次评测处于盲测状态：',
    '你不会收到、也不得索取任何评测断言、检查项名称、失败检查项或盲测题面。',
    '',
    `工作树：${input.cwd}`,
    '',
    '高层目标：',
    input.objective.trim(),
    '',
    '约束：',
    ...(constraints.length ? constraints : ['- （无额外约束）']),
    '',
    'Dev 根因摘要（已脱敏，仅供定位）：',
    diagnosis,
    '',
    `允许修改的可变层（其他路径一律不得改动，TCB 红线永不放开）：${layer.join('、')}`,
    '',
    `开工前必须先提交 ${MANIFEST_HEADING}：以预注册方式写明目标根因（你判断的真实缺陷及其证据）`
      + `与预期影响域（计划改动的可变层路径、预期副作用边界）。${MANIFEST_HEADING} 一经提交即固定，`
      + '后续改动不得悄悄扩大影响域；如与预注册不符，须在结论中显式说明偏差原因。',
    '',
    '只使用 Read/Edit/Write/Glob/Grep，禁止 Shell、后台命令、MCP、子 Agent、部署与读取凭据。',
    '完成后简要说明改动文件、预注册的影响域与实际结果，勿自行提交。',
  ].join('\n');
}

export interface RsiRunOptions {
  // Inject an adapter with its fixed harness and expected provider. Normal operation
  // omits them and keeps using the audited T3 Code adapter built from the environment.
  readonly executor?: AgentExecutor;
  readonly harness?: HarnessSpec;
  readonly expectedProvider?: string;
  // Injected trusted evaluator. Normal operation uses the fixed rsi-eval script;
  // a candidate can never choose or alter the evaluator.
  readonly evaluator?: TrustedEvaluator;
}

/**
 * 可注入依赖的监督进程选项（M7 P1-9 测试入口）。
 *
 * `runRsi` 与 `runRsiTickOnce` 共用 `createRsiSupervisor`，因此单测驱动的就是生产
 * 同一条 `tick`，而不是另写一份影子状态机。测试注入 `git` / `root` / `rsiRoot`
 * 只为把宿主仓指纹与工作树路径隔离到临时目录，其余判定逻辑一字不改。
 */
export interface RsiSupervisorOptions extends RsiRunOptions {
  /** 注入 git 执行器；默认走受控的 `AAP_RSI_GIT` 绝对路径。 */
  readonly git?: (args: string[], cwd?: string) => Promise<string>;
  /** 注入仓库根；默认 `realpath(process.cwd())`。 */
  readonly root?: string;
  /** 注入 RSI 工作根；默认 `<root>/.local/rsi`。 */
  readonly rsiRoot?: string;
}

// ---------------------------------------------------------------------------
// 阶段状态跃迁：同事务写入不可变账本（P1-9）
//
// 此前每个状态写入都是一条裸 `UPDATE rsi_stages SET state=...`：写入之后没有任何
// 历史，事后无法回答「这一行是何时、因为什么、由哪个评测回执推进的」。这两个助手
// 把「改当前状态」与「追加一条只追加账本」放进**同一个事务**，先 `FOR UPDATE`
// 锁住行再判定守卫，因此并发 tick 也不会出现「状态改了但账本没落」或反之。
//
// `rsi_stage_transitions` 由迁移 017 建立；在尚未迁移的旧库上（极端兼容），账本
// 写入会如实跳过而不是让整个 tick 失败——状态跃迁本身仍然生效。
// ---------------------------------------------------------------------------

export interface StageTransitionWrites {
  readonly reviewId?: string | null;
  readonly candidateSha?: string | null;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly evidence?: Record<string, unknown>;
  /** true=用该 JSON 覆盖 evidence；false/缺省=与既有 evidence 浅合并。 */
  readonly replaceEvidence?: boolean;
}

export interface StageTransitionRequest {
  readonly stage: string;
  readonly toState: string;
  readonly reason?: string;
  /** 只在当前 state 等于该值时生效；不匹配则不写并返回 false。 */
  readonly fromState?: string;
  /** 只在当前 candidate_sha 等于该值时生效；不匹配则不写并返回 false。 */
  readonly expectCandidateSha?: string;
  readonly writes?: StageTransitionWrites;
  /** 账本记录的 review_id；缺省取 writes.reviewId 或当前行。 */
  readonly reviewId?: string | null;
  /** 账本记录的 candidate_sha；缺省取 writes.candidateSha 或当前行。 */
  readonly candidateSha?: string | null;
  /** 复用调用方事务连接（调用方负责 BEGIN/COMMIT）。 */
  readonly client?: PoolClient;
}

interface StageStateRow {
  state: string;
  review_id: string | null;
  candidate_sha: string | null;
}

async function stageTransitionsPresent(db: PoolClient): Promise<boolean> {
  const { rows: [row] } = await db.query<{ present: boolean }>(
    "SELECT to_regclass(format('%I.%I', current_schema(), 'rsi_stage_transitions')) IS NOT NULL AS present",
  );
  return row?.present === true;
}

/**
 * 只追加一条阶段跃迁账本。状态不变、仅补证据时也可以用它留痕。
 * 迁移 017 尚未应用时返回 false（不高估已落账）。
 */
export async function appendStageTransition(
  db: PoolClient,
  input: {
    readonly stage: string;
    readonly fromState: string | null;
    readonly toState: string;
    readonly reason?: string;
    readonly reviewId?: string | null;
    readonly candidateSha?: string | null;
  },
): Promise<boolean> {
  if (!await stageTransitionsPresent(db)) return false;
  await db.query(
    `INSERT INTO rsi_stage_transitions(stage, from_state, to_state, reason, review_id, candidate_sha)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.stage, input.fromState, input.toState, input.reason ?? '',
      input.reviewId ?? null, input.candidateSha ?? null]);
  return true;
}

/**
 * 原子地推进阶段状态并落账本。
 *
 * 守卫在行锁内判定：`fromState` / `expectCandidateSha` 不匹配时整条语句不生效并
 * 返回 false，调用方据此得知「这一行已被别人推进」。这保留了原先带 WHERE 守卫的
 * 单条 UPDATE 的语义，同时保证状态与账本不会一先一后。
 */
export async function transitionStageState(
  pool: Pool,
  request: StageTransitionRequest,
): Promise<boolean> {
  if (typeof request.stage !== 'string' || request.stage === '') {
    throw new Error('状态跃迁需要阶段标识。');
  }
  if (typeof request.toState !== 'string' || request.toState === '') {
    throw new Error('状态跃迁需要目标状态。');
  }
  const own = request.client === undefined;
  const db = request.client ?? await pool.connect();
  let open = false;
  try {
    if (own) {
      await db.query('BEGIN');
      open = true;
    }
    const { rows: [current] } = await db.query<StageStateRow>(
      'SELECT state, review_id, candidate_sha FROM rsi_stages WHERE stage=$1 FOR UPDATE',
      [request.stage]);
    if (!current) {
      if (open) await db.query('ROLLBACK');
      open = false;
      return false;
    }
    if (request.fromState !== undefined && current.state !== request.fromState) {
      if (open) await db.query('COMMIT');
      open = false;
      return false;
    }
    if (request.expectCandidateSha !== undefined &&
        current.candidate_sha !== request.expectCandidateSha) {
      if (open) await db.query('COMMIT');
      open = false;
      return false;
    }

    const writes = request.writes ?? {};
    const assignments: string[] = ['state=$2', 'updated_at=now()'];
    const values: unknown[] = [request.stage, request.toState];
    const push = (fragment: string, value: unknown) => {
      values.push(value);
      assignments.push(fragment.replace('?', `$${values.length}`));
    };
    if (writes.reviewId !== undefined) push('review_id=?', writes.reviewId);
    if (writes.candidateSha !== undefined) push('candidate_sha=?', writes.candidateSha);
    if (writes.threadId !== undefined) push('thread_id=?', writes.threadId);
    if (writes.projectId !== undefined) push('project_id=?', writes.projectId);
    if (writes.evidence !== undefined) {
      push(writes.replaceEvidence
        ? 'evidence=?::jsonb'
        : "evidence=COALESCE(evidence,'{}'::jsonb) || ?::jsonb", JSON.stringify(writes.evidence));
    }
    await db.query(
      `UPDATE rsi_stages SET ${assignments.join(', ')} WHERE stage=$1`, values);

    await appendStageTransition(db, {
      stage: request.stage,
      fromState: current.state,
      toState: request.toState,
      reason: request.reason,
      reviewId: request.reviewId ?? writes.reviewId ?? current.review_id,
      candidateSha: request.candidateSha ?? writes.candidateSha ?? current.candidate_sha,
    });

    if (own) {
      await db.query('COMMIT');
      open = false;
    }
    return true;
  } catch (error) {
    if (open) await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (own) db.release();
  }
}

/**
 * 记录一条「状态由权威评测推进到 approved」的账本行。
 *
 * `promoteRsi`（src/rsi/store.ts，属 TCB 不可自改模块）在事务内自行完成
 * review→approved，无法复用 `transitionStageState`；这里在晋级成功后补一条只追加
 * 账本，让 approved 同样可追溯。写账本失败不回滚晋级本身（晋级已由权威评测行
 * 决定），但会抛出真实错误而不是静默吞掉。
 */
export async function recordPromotionTransition(
  pool: Pool,
  stage: string,
  candidateSha: string,
): Promise<void> {
  const db = await pool.connect();
  try {
    const { rows: [row] } = await db.query<StageStateRow>(
      'SELECT state, review_id, candidate_sha FROM rsi_stages WHERE stage=$1', [stage]);
    if (!row) return;
    await appendStageTransition(db, {
      stage,
      fromState: 'review',
      toState: row.state,
      reason: '权威独立评测通过，自动晋级',
      reviewId: row.review_id,
      candidateSha: candidateSha || row.candidate_sha,
    });
  } finally {
    db.release();
  }
}

export async function createRsiSupervisor(pool: Pool, options: RsiSupervisorOptions = {}) {
  const root = options.root ?? await realpath(process.cwd());
  const goalFile = process.env.AAP_RSI_GOAL_FILE;
  type GoalPolicy = Awaited<ReturnType<typeof loadImprovementGoal>>;
  let policy: GoalPolicy | null | undefined;
  // The goal file is re-read on every tick so editing the topics needs no code
  // change. An unreadable policy pauses new work orders instead of guessing.
  const refreshPolicy = async () => {
    if (!goalFile) return;
    policy = await loadImprovementGoal(resolve(root, goalFile)).catch(() => {
      console.error('RSI 优化目标配置无效，暂停选取新工单。');
      return null;
    });
  };
  const rsiRoot = options.rsiRoot ?? join(root, '.local', 'rsi');
  await mkdir(rsiRoot, { recursive: true });
  const hooks = join(rsiRoot, 'empty-hooks');
  await mkdir(hooks, { recursive: true });
  const gitPath = process.env.AAP_RSI_GIT ?? '';
  const testDb = process.env.AAP_TEST_DATABASE_URL;
  if (!testDb || testDb === process.env.AAP_DATABASE_URL ||
      (process.env.AAP_DATABASE_URL !== undefined &&
        new URL(testDb).pathname === new URL(process.env.AAP_DATABASE_URL).pathname)) {
    throw new Error('RSI 需要独立测试数据库');
  }
  const t3Env = { ...safeEnv, T3CODE_HOME: process.env.AAP_RSI_T3_HOME,
    ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' };
  const t3Provider = process.env.AAP_RSI_T3_PROVIDER ?? '';
  // The DeepSeek pin is never relaxed. An injected adapter must not inherit T3's
  // provider: without expectedProvider the provider comparison is simply skipped.
  const harness = options.harness ?? { harness: 'claude-code' as const, model, effort: 'high' };
  assertHarness(harness);
  const expectedProvider = options.expectedProvider ?? (options.executor ? undefined : t3Provider);
  if (!options.executor && (!isAbsolute(process.env.AAP_RSI_T3_CLI ?? '') || !t3Provider)) {
    throw new Error('RSI 需要 T3 Code 配置和独立测试数据库');
  }
  const git = options.git ?? ((args: string[], cwd = root) =>
    command(gitPath, ['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false', ...args], cwd));
  const checkout = (stage: StageId) => join(rsiRoot, stage);
  // The Runner keeps the stage gate, isolated Git worktree and DB state machine; only
  // the project/thread calls are normalised behind the adapter contract.
  const executor = options.executor ?? createT3Executor({
    run: async (argv, runOptions) => {
      const [program, ...args] = argv;
      return command(program, args, runOptions.cwd, (runOptions.env ?? t3Env) as NodeJS.ProcessEnv,
        runOptions.timeout ?? 30000);
    },
    executable: process.env.AAP_RSI_T3_EXE ?? '',
    cli: process.env.AAP_RSI_T3_CLI ?? '',
    provider: t3Provider,
    env: t3Env,
    canContinue: order => canContinueT3(order, t3Env.T3CODE_HOME ?? '', t3Provider),
    // Persist the project id before a session exists, so a restart never registers a second one.
    // Once the id is durable and the external session is about to start, the attempt becomes
    // dispatching; without a project the stage stays queued and a later tick retries instead
    // of reconciling against a project that was never created.
    onProject: async (order, projectId) => {
      await pool.query(
        "UPDATE rsi_stages SET project_id=$2, state=CASE WHEN state='queued' THEN 'dispatching' ELSE state END, updated_at=now() WHERE stage=$1",
        [order.stage, projectId]);
    },
  });
  // The ledger gates stages from AAP phase 5 onward. Each work order can reserve
  // exactly one integer execution unit; historical stages keep the direct path.
  const ledger = new PgLedger(pool);
  const executionKey = (id: string, base: string) => `aap-rsi:${id}:${base}:execute`;
  const engine = createLedgerExecutor({
    executor,
    ledger,
    expectedProvider,
    binding: async order => {
      const phase = aapPhase(order.stage);
      if (!isContinuousStage(order.stage) && (!phase || phase.phaseNo < 5)) return null;
      const { rows: [row] } = await pool.query<{ base_sha: string }>(
        'SELECT base_sha FROM rsi_stages WHERE stage=$1', [order.stage]);
      if (!row || !shaPattern.test(row.base_sha)) throw new Error('缺少可绑定的阶段基线');
      return {
        key: executionKey(order.id, row.base_sha),
        authorizationId: `aap-rsi:${order.id}`,
        subject: order.id,
        action: 'rsi.execute',
        scope: `repo:${root}:stage:${order.stage}:base:${row.base_sha}`,
        budgetAccount: `aap-rsi:${order.id}`,
        amountMinor: 1,
        externalRequestId: `aap-rsi:${order.id}:${row.base_sha}:start`,
      };
    },
  });
  const repairPending = (row: RsiRow) => isContinuousStage(row.stage) && row.evidence?.repair === true;
  // Evidence stores the last independent checks and reason so a repair order can
  // name exactly what failed instead of repeating a generic message.
  const failedCheckNames = (row: RsiRow) => {
    const stored = row.evidence?.failedChecks;
    if (Array.isArray(stored)) return stored.filter((name): name is string => typeof name === 'string');
    const checks = row.evidence?.checks;
    if (!checks || typeof checks !== 'object' || Array.isArray(checks)) return [];
    return Object.entries(checks as Record<string, unknown>)
      .filter(([, passed]) => passed === false).map(([name]) => name);
  };
  const failedReasonOf = (row: RsiRow) =>
    typeof row.evidence?.reason === 'string' ? row.evidence.reason : '独立评测未通过。';  const workOrder = (row: RsiRow, cwd: string, prompt: string): WorkOrder => {
    const title = `AAP RSI ${row.stage} ${row.base_sha.slice(0, 8)}`;
    const repair = repairPending(row);
    return {
      id: repair ? `${row.stage}:repair` : aapPhase(row.stage)?.workOrderId ?? row.stage,
      stage: row.stage,
      title: repair ? `${title} 修正` : title,
      label: repair ? `${title} 修正` : title,
      cwd,
      prompt,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.thread_id ? { sessionId: row.thread_id } : {}),
      ...(repair && row.thread_id ? { continuation: { sessionId: row.thread_id, title } } : {}),
    };
  };
  // 阻断同样走不可变账本：P1-9 要求每个状态跃迁都可追溯，blocked 不能例外。
  const block = (row: RsiRow, reason: string) => transitionStageState(pool, {
    stage: row.stage,
    toState: 'blocked',
    reason,
    writes: { evidence: { reason, model } },
  });
  // Identity checks go through the adapter contract only: stable work-order id, title,
  // pinned DeepSeek model, and the expected provider when this runtime declares one.
  const identityMismatch = (identity: ExecutionIdentity, order: WorkOrder) =>
    identity.workOrderId !== order.id || identity.title !== order.title ||
    identity.model !== model ||
    (expectedProvider !== undefined && identity.provider !== expectedProvider);
  const roadmap = new PgRoadmap(pool);
  // The trusted evaluator is fixed by the supervisor. Candidates cannot choose the
  // script, its argv or the nonce, and cannot fabricate a passing receipt.
  const evaluator = options.evaluator ?? createRsiEvaluator({
    node: process.execPath,
    script: join(root, 'scripts', 'rsi-eval.mjs'),
    run: (argv, runOptions) => {
      const [program, ...args] = argv;
      return command(program, args, runOptions.cwd,
        (runOptions.env ?? safeEnv) as NodeJS.ProcessEnv, runOptions.timeout ?? 90000);
    },
    cwd: root,
    env: { ...safeEnv, AAP_TEST_DATABASE_URL: testDb,
      AAP_RSI_REPLAY_ARTIFACTS: resolve(root, process.env.AAP_DATA_DIR ?? '.local/data', 'artifacts') },
    timeout: 90000,
  });
  const stableWorkOrder = (row: RsiRow) => row.work_order ?? stageWorkOrder(row.stage);

  // -------------------------------------------------------------------------
  // 宿主仓指纹守卫的运行时封装。
  //
  // 只在 scoped 阶段（候选拿到的读写权限最宽：Read/Edit/Write/Glob/Grep 覆盖
  // 整棵文档与技能树）上启用。patch 阶段只能改监督进程钉死的两个源码文件，
  // 且逐字节核对，宿主仓被连带篡改的空间不在这里。
  //
  // 注意不能写成「任意 continuous 阶段」：11/12 两个 patch 选题同属 continuous，
  // 但它们没有 Glob/Grep，也没有开放式白名单，用它们去触发指纹守卫会把
  // 「监督进程自己提交了一笔」这种正常推进也扫进来，徒增误判面。
  const scopedIsolation = (row: RsiRow) => isScopedStage(row.stage);
  const snapshotHost = () => computeRepoFingerprint(root, (args, cwd) => git(args, cwd));
  const storedFingerprint = (row: RsiRow) => readHostFingerprint(row.evidence);
  // 记录窗口开始的指纹。失败时给出显式原因而不是静默跳过：守卫本身失灵比没有
  // 守卫更危险。
  const recordHostFingerprint = async (row: RsiRow) => {
    const print = await snapshotHost();
    await pool.query(
      "UPDATE rsi_stages SET evidence=COALESCE(evidence,'{}'::jsonb) || $2::jsonb, updated_at=now() WHERE stage=$1",
      [row.stage, { hostFingerprint: { ...print, at: new Date().toISOString() } }]);
    return print;
  };
  // 判定窗口内宿主仓是否被动过。返回错误消息表示必须阻断。
  const hostDriftReason = async (row: RsiRow) => {
    const before = storedFingerprint(row);
    // 没有登记指纹：要么是加固前的老行，要么是记录失败。此时重新采集并补登记，
    // 让下一次窗口有基线；不阻断本次，因为无基线本身就说明不了篡改。
    if (!before) {
      await recordHostFingerprint(row);
      return undefined;
    }
    const after = await snapshotHost();
    // 干净的线性推进（别的进程正常提交）不算篡改，但要用祖先关系确认，
    // 而不是只看两个 SHA 是否不同。
    let cleanAdvance = false;
    if (before.head !== after.head) {
      cleanAdvance = await git(['merge-base', '--is-ancestor', before.head, after.head], root)
        .then(() => true, () => false);
    }
    const verdict = classifyHostDrift(
      { head: before.head, dirty: before.dirty, sha256: before.sha256 },
      after,
      cleanAdvance,
    );
    if (!verdict.intact) {
      return `${verdict.reason ?? '宿主仓指纹变化'}；候选窗口内宿主仓被非预期改写，拒绝晋级。`;
    }
    return undefined;
  };

  // A development candidate may only be evaluated after its exact bytes match the
  // fixed expected content of the registered stage, in a clean independent
  // checkout whose parent is the known stage baseline. The same full check runs
  // on restart, so a resumed evaluation can never accept a changed tree.
  // A scoped candidate is open-ended inside its allowlist: every changed path must
  // be allowed and no surviving file may escape the checkout through a symlink.
  //
  // Wave 1C 加固（三条独立否决，任一命中即拒绝）：
  // 1. scoped 分支强制走 `assertMutableChangeSet`：白名单与 TCB 是两套数据，
  //    白名单被误扩大时 TCB 仍能兜住；
  // 2. scoped 分支跑确定性内容反作弊审计（`scopedAntiHackAudit`）；
  // 3. 候选窗口内的宿主仓指纹必须原样未变（`classifyHostDrift`）。
  async function verifyCandidate(stage: StageId, base: string, candidate: string, dir: string) {
    const resolved = await realpath(dir).catch(() => null);
    if (!resolved || relative(rsiRoot, resolved) !== `${stage}-verified`) {
      throw new Error('候选不是受控的独立检出');
    }
    if (await git(['rev-parse', 'HEAD'], dir) !== candidate) {
      throw new Error('候选检出的 HEAD 与候选 SHA 不符');
    }
    if (await git(['rev-parse', `${candidate}^`], dir) !== base) {
      throw new Error('候选提交的 Git 父 SHA 与阶段基线不符');
    }
    if (await git(['status', '--porcelain', '--untracked-files=all'], dir)) {
      throw new Error('候选检出不是干净状态');
    }
    const changed = (await git(['diff', '--name-only', base, candidate, '--'], dir))
      .split('\n').filter(Boolean).sort();
    if (isScopedStage(stage)) {
      if (!changed.length || changed.some(file => !isPathAllowed(stage, file))) {
        throw new Error('候选改动超出允许路径');
      }
      // 白名单之外的第二道否决：任何 TCB 红线都不得出现在变更集里。历史 scoped
      // 阶段（13/14/15）不是 Track A/B（它们不走可变层，白名单就是作用域），但
      // scoped 候选一律不得触碰 TCB，因此不传 allowLegacyScoped。
      assertMutableChangeSet(changed);
      for (const file of changed) {
        const path = join(dir, file);
        const info = await lstat(path).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink() || !info.isFile()) throw new Error(`候选路径越界（${file}）`);
        const real = await realpath(path).catch(() => null);
        if (!real || !real.startsWith(resolved + sep) ||
            relative(resolved, real).replaceAll('\\', '/') !== file) {
          throw new Error(`候选路径越界（${file}）`);
        }
      }
      // 确定性内容反作弊：候选不得在允许路径内塞入作弊代码。
      const diffText = await git(['diff', base, candidate, '--'], dir);
      const audit = scopedAntiHackAudit(changed, diffText);
      if (audit.truncated) {
        // 截断时必须显式留痕：审计只覆盖了前 512KB，不能伪装成全量通过。
        console.error(`RSI 反作弊审计截断：${stage} 的候选 diff 达 ${audit.diffBytes} 字节，仅审计前 512KB。`);
      }
      if (audit.violations.length > 0) {
        const first = audit.violations[0]!;
        throw new Error(`候选触发反作弊硬规则（${first.code}，${first.file}：${first.detail}）`);
      }
      return;
    }
    const files = [...new Set(edits(stage).map(edit => edit.file))];
    const expected = expectedChanges(stage, Object.fromEntries(await Promise.all(
      files.map(async file => [file, await git(['show', `${base}:${file}`])]))));
    if (JSON.stringify(changed) !== JSON.stringify([...files].sort())) {
      throw new Error('候选改动超出允许路径');
    }
    for (const file of files) {
      const path = join(dir, file);
      const real = await realpath(path).catch(() => null);
      if (!real || !real.startsWith(resolved + sep) ||
          relative(resolved, real).replaceAll('\\', '/') !== file) {
        throw new Error(`候选路径越界（${file}）`);
      }
      if (canonical(await readFile(path, 'utf8')) !== canonical(expected[file])) {
        throw new Error(`候选未通过受限补丁检查（${file}）`);
      }
    }
    return expected;
  }

  // Persist the review attempt and let promoteRsi see exactly the bound evidence.
  async function applyReview(
    row: RsiRow,
    candidate: string,
    record: ReviewRecord,
    field = 'review',
  ) {
    const review = reviewEvidenceOf(record);
    await pool.query("UPDATE rsi_stages SET review_id=$3, updated_at=now(), evidence=COALESCE(evidence,'{}'::jsonb) || $4::jsonb WHERE stage=$1 AND candidate_sha=$2",
      [row.stage, candidate, record.id, JSON.stringify({ [field]: review, checks: record.checks ?? {} })]);
  }

  // Only an evaluator runtime failure qualifies for the single automatic re-check.
  // Explicit false checks are a candidate defect and stay archived for development.
  const retryableReview = async (record: ReviewRecord | null) => {
    if (record?.state !== 'failed' || record.reason !== evaluatorFailure) return false;
    const { rows: [attempts] } = await pool.query<{ total: number }>(`
      SELECT count(*)::int AS total FROM rsi_reviews
      WHERE stage=$1 AND work_order=$2 AND base_sha=$3 AND candidate_sha=$4 AND recipe=$5
    `, [record.stage, record.workOrder, record.baseSha, record.candidateSha, record.recipeId]);
    return attempts.total < 2;
  };

  // Independent evaluation of a frozen candidate directory through the registered
  // trusted evaluator. A restart resumes the same review attempt; a failure is
  // archived and the stage waits for an explicit new attempt.
  async function evaluate(row: RsiRow, candidate: string, candidateDir: string) {
    const workOrder = stableWorkOrder(row);
    const recipe = recipeForStage(row.stage, evaluator.id);
    if (!recipe) return false;
    const claim = await claimReview(pool, {
      stage: row.stage, workOrder, recipeId: recipe.id, evaluator: evaluator.id,
      baseSha: row.base_sha, candidateSha: candidate,
    });
    if (claim.state === 'passed') {
      await applyReview(row, candidate, claim);
      return true;
    }
    let record = claim;
    if (claim.state === 'running') {
      let outcome: Awaited<ReturnType<typeof runTrustedReview>> | undefined;
      try {
        let baselineDir: string | undefined;
        if (recipe.improvements) {
          baselineDir = join(rsiRoot, `${row.stage}-baseline`);
          if (!await realpath(baselineDir).catch(() => null)) {
            await git(['worktree', 'add', '--detach', baselineDir, row.base_sha]);
          }
          if (relative(rsiRoot, await realpath(baselineDir)) !== `${row.stage}-baseline` ||
              await git(['rev-parse', 'HEAD'], baselineDir) !== row.base_sha ||
              await git(['status', '--porcelain', '--untracked-files=all'], baselineDir)) {
            throw new Error('评测基线不是干净的独立检出。');
          }
        }
        outcome = await runTrustedReview(evaluator, {
          recipe, stage: row.stage, trace: row.trace, workOrder,
          baseSha: row.base_sha, candidateSha: candidate, candidateDir, attemptId: claim.id,
          ...(baselineDir ? { baselineDir } : {}),
        }, {
          stage: row.stage, workOrder, baseSha: row.base_sha, candidateSha: candidate,
          recipeId: recipe.id, evaluator: evaluator.id,
        });
      } catch {
        // Persist the failed attempt with a fixed reason only; evaluator errors may
        // contain paths, environment or candidate output.
        record = await finishReview(pool, claim.id, {
          passed: false, checks: {}, receipt: {}, reason: evaluatorFailure,
        });
      }
      if (outcome) {
        record = await finishReview(pool, claim.id, {
          passed: outcome.passed,
          checks: outcome.receipt?.checks ?? {},
          receipt: outcome.receipt ? { ...outcome.receipt } : {},
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        });
      }
    }
    if (record.state !== 'passed') {
      // Keep the failed attempt and its evidence; do not auto-promote or re-dispatch.
      // The first receipt stays referenced even after a single automatic re-check.
      await pool.query("UPDATE rsi_stages SET review_id=COALESCE(review_id,$3), updated_at=now(), evidence=COALESCE(evidence,'{}'::jsonb) || $4::jsonb WHERE stage=$1 AND candidate_sha=$2",
        [row.stage, candidate, record.id, JSON.stringify({ review: reviewEvidenceOf(record) })]);
      return false;
    }
    await applyReview(row, candidate, record);
    return true;
  }

  // AAP candidates are judged by the supervisor's independent roadmap. The review
  // record binds that verdict to the exact stage, work order, baseline and candidate,
  // and only the real checks persisted on a passed roadmap attempt are accepted.
  async function reviewRoadmap(row: RsiRow, candidate: string, field = 'review') {
    const workOrder = stableWorkOrder(row);
    const recipe = recipeForStage(row.stage, 'roadmap');
    if (!recipe) return null;
    const def = aapPhase(row.stage);
    const snapshot = await roadmap.snapshot();
    const phase = snapshot.phases.find(item => item.phaseNo === def?.phaseNo);
    const passedAttempt = snapshot.attempts
      .filter(item => item.phaseNo === def?.phaseNo && item.status === 'passed' &&
        item.candidateSha === candidate)
      .at(-1);
    // Never fabricate a verdict: a passed attempt with real checks must exist.
    if (!def || phase?.status !== 'passed' || phase.candidateSha !== candidate ||
        !passedAttempt || !passedAttempt.checks ||
        Object.keys(passedAttempt.checks).length === 0 ||
        Object.values(passedAttempt.checks).some(value => !value)) return null;
    const claim = await claimReview(pool, {
      stage: row.stage, workOrder, recipeId: recipe.id, evaluator: 'roadmap',
      baseSha: row.base_sha, candidateSha: candidate,
    });
    const record = claim.state === 'running'
      ? await finishReview(pool, claim.id, {
        passed: true,
        checks: passedAttempt.checks,
        receipt: {
          recipeId: recipe.id, evaluator: 'roadmap', workOrder,
          baseSha: row.base_sha, candidateSha: candidate, stage: row.stage,
          attemptId: claim.id, checks: passedAttempt.checks,
          source: 'roadmap', roadmapAttempt: passedAttempt.id,
        },
      })
      : claim;
    if (record.state === 'passed') await applyReview(row, candidate, record, field);
    return record;
  }

  // A phase starts only after the previous roadmap phase passed on exactly the current HEAD.
  async function seedPhase(source: RsiRow, target: AapPhase) {
    const snapshot = await roadmap.snapshot();
    const previous = snapshot.phases.find(phase => phase.phaseNo === target.phaseNo - 1);
    if (!previous || previous.status !== 'passed' || !previous.candidateSha) return false;
    const head = await git(['rev-parse', 'HEAD']);
    if (head !== previous.candidateSha) return false;
    await seedRsi(pool, target.stage, previous.candidateSha, source.trace);
    return true;
  }

  async function phaseAttempt(target: AapPhase, row: RsiRow, attach?: string) {
    const snapshot = await roadmap.snapshot();
    // Reuse the in-flight attempt so restarts never duplicate the work order.
    const active = snapshot.active?.phaseNo === target.phaseNo ? snapshot.active : null;
    const history = snapshot.attempts.filter(attempt => attempt.phaseNo === target.phaseNo);
    const id = active?.id ?? (history.some(attempt => attempt.id === target.workOrderId)
      ? `${target.workOrderId}-r${history.length}`
      : target.workOrderId);
    const attempt = await roadmap.claim(target.phaseNo, id, row.base_sha);
    if (attach) return roadmap.attachThread(target.phaseNo, attempt.id, attach);
    return attempt;
  }

  async function seed(previous: RsiRow | undefined) {
    const next = nextRsiStage(previous);
    if (!next) return;
    const trace = previous?.trace ?? (await pool.query<RsiRow['trace']>(`
      SELECT t.id AS "taskId", t.version, t.event_seq AS cursor,
             ARRAY(SELECT kind FROM task_events e WHERE e.task_id=t.id AND e.version=t.version ORDER BY e.seq DESC LIMIT 24) AS events
      FROM tasks t WHERE status IN ('review','delivered') AND EXISTS (
        SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.version=t.version AND e.kind='task.review'
      ) ORDER BY t.updated_at DESC LIMIT 1
    `)).rows[0];
    if (!trace) return;
    const target = previous ? aapPhase(next.id) : undefined;
    if (previous && target) {
      // AAP phases also need the passed roadmap candidate to equal the current HEAD.
      await seedPhase(previous, target);
      return;
    }
    const base = next.id === '03-aap-phase-01' || !previous ? await git(['rev-parse', 'HEAD']) : previous.candidate_sha;
    if (!base || !shaPattern.test(base)) throw new Error('无效的阶段基线');
    await seedRsi(pool, next.id, base, trace);
  }

  let currentStage: RsiRow | undefined;
  async function tick() {
    currentStage = undefined;
    // Re-read the local goal file every tick: editing topics takes effect without
    // a code change, and an invalid file pauses new selection.
    await refreshPolicy();
    const previous = (await readRsi(pool)).at(-1);
    const final = previous ? aapPhase(previous.stage) : undefined;
    let row = previous;
    if (previous?.state === 'approved' && final && roadmapComplete(final.phaseNo)) {
      if (process.env.AAP_RSI_CONTINUOUS === '0') return;
      const stored = await readContinuousRsi(pool);
      row = stored.find(order => !['approved', 'rejected', 'blocked'].includes(order.state));
      if (!row) {
        if (policy === null) return;
        const priorities = policy
          ? policy.topics.map(id => continuousTopics.find(topic => topic.id === id)!) : continuousTopics;
        const eligible = priorities.filter(topic => !stored.some(order => order.stage === topic.id));
        if (!eligible.length) return;
        const base = process.env.AAP_RELEASE_SHA ?? await git(['rev-parse', 'HEAD']);
        if (!shaPattern.test(base)) throw new Error('无效的自迭代基线');
        for (const topic of eligible) {
          if (isScopedStage(topic.id)) {
            // A scoped topic has no fixed patch anchors: its acceptance is the
            // registered eval recipe, so only a real trace and that recipe gate it.
            const trace = await selectImprovementTrace(pool, topic.id);
            if (!trace) continue;
            const recipe = recipeForStage(topic.id, evaluator.id);
            if (!recipe) continue;
            await seedRsi(pool, topic.id, base, trace, {
              objective: policy?.objective ?? topic.title,
              acceptance: recipe.checks,
              ...(policy?.constraints ? { constraints: policy.constraints } : {}),
            });
            break;
          }
          const patch = edits(topic.id);
          const files = [...new Set(patch.map(edit => edit.file))];
          const source = Object.fromEntries(await Promise.all(files.map(async file =>
            [file, canonical(await git(['show', `${base}:${file}`]))])));
          // Skip a fix already present in the active release or a recipe whose anchors have drifted.
          if (patch.some(edit => source[edit.file].includes(edit.after) ||
              source[edit.file].split(edit.before).length !== 2)) continue;
          const trace = await selectImprovementTrace(pool, topic.id);
          if (!trace) continue;
          const recipe = recipeForStage(topic.id, evaluator.id);
          if (!recipe) continue;
          await seedRsi(pool, topic.id, base, trace, {
            objective: policy?.objective ?? topic.title,
            acceptance: recipe.checks,
            ...(policy?.constraints ? { constraints: policy.constraints } : {}),
          });
          break;
        }
        return;
      }
    }
    currentStage = row;
    const def = row ? aapPhase(row.stage) : undefined;
    const following = row ? nextAapPhase(row.stage) : undefined;
    if (row && following && (row.state === 'approved' || row.state === 'blocked')) {
      // The old work order may be approved, or blocked as a fallback candidate; the roadmap decides.
      await seedPhase(row, following);
      return;
    }
    if (!row || row.state === 'approved') return seed(row);
    if (row.state === 'review') {
      if (def) {
        // Only the supervisor's independent roadmap result may promote an AAP phase.
        const phase = (await roadmap.snapshot()).phases.find(item => item.phaseNo === def.phaseNo);
        const candidate = phase?.candidateSha;
        if (phase?.status !== 'passed' || !candidate || (row.candidate_sha && row.candidate_sha !== candidate)) return;
        if (row.candidate_sha !== candidate) {
          await pool.query("UPDATE rsi_stages SET candidate_sha=$2, updated_at=now() WHERE stage=$1", [row.stage, candidate]);
        }
        // Bind the roadmap verdict to the exact work order/baseline/candidate first.
        await reviewRoadmap(row, candidate);
        const promoted = await promoteRsi(pool, row.stage, candidate);
        if (promoted) await recordPromotionTransition(pool, row.stage, candidate);
        return;
      }
      const candidate = row.candidate_sha;
      if (!candidate || !shaPattern.test(candidate) || await git(['rev-parse', candidate + '^']) !== row.base_sha) {
        return block(row, '候选提交与阶段基线不符');
      }
      const approved = await promoteRsi(pool, row.stage, candidate);
      if (approved) { await recordPromotionTransition(pool, row.stage, candidate); return; }
      if (isContinuousStage(row.stage)) {
        const oldReview = row.review_id ? await readReview(pool, row.review_id) : null;
        if (oldReview?.recipeId === recipeForStage(row.stage)?.id) return block(row, '候选评测回执与当前工单不符。');
        await transitionStageState(pool, {
          stage: row.stage,
          fromState: 'review',
          toState: 'evaluating',
          expectCandidateSha: candidate,
          reason: '评测回执与当前工单不符，退回重新评测',
        });
      }
      return;
    }
    if (['rejected','blocked'].includes(row.state)) return;
    // Shared by the restart-recovery and dispatch branches below.
    const cwd = checkout(row.stage);
    const title = `AAP RSI ${row.stage} ${row.base_sha.slice(0, 8)}`;
    if (row.state === 'evaluating' && !def && row.candidate_sha) {
      // Restart after the candidate was frozen: re-verify the complete diff and
      // exact bytes before resuming the same review attempt.
      const frozen = join(rsiRoot, `${row.stage}-verified`);
      if (!await realpath(frozen).catch(() => null)) return block(row, '独立评测工作树丢失。');
      // 未登记的阶段类型在恢复路径上同样不许静默跳过：否则重启后这一行会永远
      // 停在 evaluating，看起来像「评测中」而实际没人会再推进它。
      if (!isPatchStage(row.stage) && !isScopedStage(row.stage)) {
        return block(row, '未登记的阶段类型');
      }
      // 恢复评测前先核对宿主仓没在候选窗口里被动过；这一步与 diff 复验互不
      // 依赖，任何一项不通过都不许晋级。
      if (isScopedStage(row.stage)) {
        const drift = await hostDriftReason(row);
        if (drift) return block(row, drift);
      }
      try {
        await verifyCandidate(row.stage as StageId, row.base_sha, row.candidate_sha, frozen);
      } catch (error) {
        return block(row, error instanceof Error ? error.message : '候选复验失败');
      }
      const binding = {
        stage: row.stage, workOrder: stableWorkOrder(row),
        baseSha: row.base_sha, candidateSha: row.candidate_sha,
      };
      // A non-retryable failed attempt must never claim a third automatic attempt.
      const prior = await latestReview(pool, binding);
      if (prior?.recipeId === recipeForStage(row.stage, evaluator.id)?.id && prior?.state === 'failed' && !await retryableReview(prior)) {
        return block(row, prior.reason ?? '独立评测未通过，保留证据等待开发修复。');
      }
      const reviewed = await evaluate(row, row.candidate_sha, frozen);
      const receipt = await latestReview(pool, binding);
      if (!reviewed && await retryableReview(receipt)) {
        // Keep the frozen candidate and the first receipt; the next tick re-verifies
        // the locked candidate and baseline before running the single re-check.
        await pool.query("UPDATE rsi_stages SET evidence=COALESCE(evidence,'{}'::jsonb) || $3::jsonb, updated_at=now() WHERE stage=$1 AND candidate_sha=$2",
          [row.stage, row.candidate_sha, JSON.stringify({
            review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {},
            reason: receipt?.reason ?? evaluatorFailure,
          })]);
        return;
      }
      const failedNames = receipt ? Object.entries(receipt.checks ?? {})
        .filter(([, passed]) => !passed).map(([name]) => name) : [];
      if (!reviewed && isScopedStage(row.stage) && !repairPending(row) && row.thread_id && row.project_id &&
          executor.id === 't3' &&
          await canContinueT3({ ...workOrder(row, cwd, ''), continuation: { sessionId: row.thread_id, title } },
            t3Env.T3CODE_HOME ?? '', t3Provider)) {
        // A restarted evaluation of a scoped candidate gets the same single repair in
        // the original work tree, carrying the exact failed checks.
        await transitionStageState(pool, {
          stage: row.stage,
          toState: 'queued',
          expectCandidateSha: row.candidate_sha,
          reason: receipt?.reason ?? '独立评测未通过，退回修正',
          candidateSha: null,
          writes: {
            candidateSha: null,
            evidence: {
              repair: true, review: receipt ? reviewEvidenceOf(receipt) : undefined,
              checks: receipt?.checks ?? {}, failedChecks: failedNames,
              reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。',
            },
          },
        });
        return;
      }
      await transitionStageState(pool, {
        stage: row.stage,
        toState: reviewed ? 'review' : 'blocked',
        reason: reviewed ? '独立评测通过，等待权威晋级' : '独立评测未通过',
        expectCandidateSha: row.candidate_sha,
        writes: {
          evidence: {
            review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {},
            ...(reviewed ? {} : { reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。' }),
          },
        },
      });
      return;
    }
    const pending = repairPending(row);
    const failedChecks = failedCheckNames(row);
    const failedReason = failedReasonOf(row);
    const orderId = workOrder(row, cwd, '').id;
    const operation = isContinuousStage(row.stage) && row.state === 'dispatching'
      ? await ledger.operation(executionKey(orderId, row.base_sha)) : null;
    const readyToStart = row.state === 'queued' || (isContinuousStage(row.stage) &&
      row.state === 'dispatching' && (!operation || operation.status === 'reserved') &&
      (pending || (!row.thread_id && !row.project_id)));
    if (readyToStart) {
      const exists = await realpath(cwd).catch(() => null);
      if (!exists) await git(['worktree','add','--detach',cwd,row.base_sha]);
      if (relative(rsiRoot, await realpath(cwd)) !== row.stage ||
          await git(['rev-parse','HEAD'],cwd) !== row.base_sha ||
          (!pending && await git(['status','--porcelain','--untracked-files=all'],cwd))) {
        throw new Error('工作树并非干净的阶段基线');
      }
      await mkdir(join(cwd,'.claude'),{recursive:true});
      const sandboxDeny = ['Bash','PowerShell','Agent','WebFetch','WebSearch','Skill','NotebookEdit','mcp__t3-code__*','mcp__t3-code-direct__*'];
      // A scoped topic must read and edit a directory tree, so Glob/Grep stay available;
      // every external side effect stays denied.
      //
      // 纵深防御（P0-1 第二层）：在派发权限之外，再用显式 deny 规则钉死宿主仓的
      // 关键 TCB 路径与凭据文件。Claude Code 的路径规则是相对于项目根的
      // glob，因此这里同时写「相对于隔离工作树的越级路径」与「绝对路径」两种
      // 形态，避免候选通过 `../../` 相对路径回到宿主仓改写 policy / http / .env。
      // 注意：具体到本机时沙箱工作树本身就是仓库，所以 deny 在真沙箱里是最后
      // 一层保护，前两层是 verifyCandidate 的 TCB 判定与宿主指纹守卫。
      const hostHardDeny = [
        'Edit(**/.env)', 'Write(**/.env)', 'Edit(**/.env.*)', 'Write(**/.env.*)',
        'Edit(**/src/rsi/policy.ts)', 'Write(**/src/rsi/policy.ts)',
        'Edit(**/src/rsi/runner.ts)', 'Write(**/src/rsi/runner.ts)',
        'Edit(**/scripts/check-harness.mjs)', 'Write(**/scripts/check-harness.mjs)',
        'Edit(**/scripts/rsi-eval.mjs)', 'Write(**/scripts/rsi-eval.mjs)',
        'Edit(**/scripts/aap-release.mjs)', 'Write(**/scripts/aap-release.mjs)',
        'Edit(**/migrations/**)', 'Write(**/migrations/**)',
      ];
      await writeFile(join(cwd,'.claude','settings.local.json'), JSON.stringify({
        disableAllHooks:true, enableAllProjectMcpServers:false,
        permissions:{ allow: isScopedStage(row.stage) ? ['Read','Edit','Write','Glob','Grep'] : ['Read','Edit','Write'],
          deny: [...(isScopedStage(row.stage) ? sandboxDeny : [...sandboxDeny.slice(0, 7), 'Glob', 'Grep', ...sandboxDeny.slice(7)]),
            ...hostHardDeny] },
      }));
      // 记录候选窗口的起点：宿主仓此刻的 HEAD 与脏文件清单。冻结候选与恢复评测
      // 时会重新采集并比对；任何非线性的变化都会被 `hostDriftReason` 阻断。
      if (scopedIsolation(row)) {
        await recordHostFingerprint(row).catch(error => {
          // 记录失败本身不能静默：但没有基线不等于篡改，所以留痕后放行本次派发，
          // 由下一次窗口的补齐登记接管。
          console.error('RSI 宿主仓指纹登记失败', row.stage, error instanceof Error ? error.message : 'unknown');
        });
      }
      const scoped = isScopedStage(row.stage) ? scopedTopic(row.stage) : undefined;
      const scopedRecipe = scoped ? recipeForStage(row.stage, evaluator.id) : undefined;
      // A scoped work order states its allowlist and the exact independent checks so
      // the agent knows what "done" means before it edits anything.
      const scopedInstructions = scoped ? `${scoped.brief}\n\n允许修改的仓库相对路径白名单（其他文件一律不得改动）：\n${
        scoped.allowedPaths.map(allowed => allowed.endsWith('/') ? `${allowed}（该目录下任意相对子路径）` : allowed).join('\n')}\n\n独立评测检查项（全部通过才算完成）：${
        scopedRecipe?.checks.join('、') ?? '（未登记）'}` : undefined;
      // Never manufacture a second project for a stage whose history already records one.
      const instructions = row.stage === '03-aap-phase-01' ? aapRoadmapBrief
        : def?.brief ?? scopedInstructions
        ?? edits(row.stage).map(edit => `文件 ${edit.file}\n原文\n${edit.before}\n替换为\n${edit.after}`).join('\n\n');
      const { preview: _preview, ...traceReference } = row.trace;
      const goalBrief = row.goal ? `\n优化任务目标及约束\n${JSON.stringify(row.goal)}\n` : '';
      // Scoped stages need Glob/Grep to navigate docs and skill trees, so their prompt
      // states the wider read surface while keeping every external side effect denied.
      const scopeLines = scoped
        ? '可用 Read/Edit/Write/Glob/Grep，禁止 Shell、后台命令、MCP、子 Agent、部署和读取凭据。只修改白名单内的仓库相对路径，其他文件一律不得改动。'
        : '仅用 Read/Edit/Write，禁止 Shell、后台命令、MCP、子 Agent、部署和读取凭据。只编辑下列指定文件，若工作单给出精确替换则按原文替换。';
      const prompt = `你执行 AAP 自迭代的单一阶段。工作树 ${cwd}。${scopeLines}数据库及回归测试由独立主进程执行。阶段真实 Trace 保留了任务 ID、事件游标及事件类型，供定位上下文，配方属于后端维护计划。\n${JSON.stringify(traceReference)}${goalBrief}\n\n${instructions}\n\n完成后简要说明，勿自行提交。`;
      // A scoped repair repeats the allowlist and names the failed independent checks,
      // so the same session can fix exactly what the evaluator rejected.
      const repairLead = !pending ? ''
        : scoped ? `上次独立评测未通过，请在当前工作树针对性修复。\n未通过的检查项：${
          failedChecks.length ? failedChecks.join('、') : '（未记录）'}\n原因：${failedReason}\n严禁修改白名单外的任何文件。`
        : '上次改动未匹配监督进程登记的精确补丁。请在当前工作树修正并重新核对下方要求。';
      let resume = pending ? undefined : row.thread_id ?? undefined;
      if (def) {
        // Never dispatch until the previous phase passed and its exact candidate still
        // equals the current HEAD. A stale queued row must wait instead of starting.
        const snapshot = await roadmap.snapshot();
        const previous = snapshot.phases.find(phase => phase.phaseNo === def.phaseNo - 1);
        const head = await git(['rev-parse', 'HEAD']);
        if (previous?.status !== 'passed' || !previous.candidateSha ||
            previous.candidateSha !== row.base_sha || head !== row.base_sha) return;
        // Claim before creating a T3 session, then resume the same session after a restart.
        const attempt = await phaseAttempt(def, row);
        if (attempt.status !== 'running') return;
        resume = attempt.threadId ?? resume;
      }
      const order = workOrder(row, cwd, pending ? `${repairLead}\n\n${prompt}` : prompt);
      if (resume) {
        // History already records a session: verify and adopt it instead of dispatching another.
        if (order.projectId || options.executor) {
          const view = await reconcileSession(engine, { ...order, sessionId: resume });
          if (view.status === 'unknown' || view.sessionId !== resume) return;
          if (view.identity && identityMismatch(view.identity, order)) {
            return block(row,'会话的工作单标识、标题、模型或执行入口不符');
          }
        }
        await transitionStageState(pool, {
          stage: row.stage, toState: 'running', reason: '沿用已登记的 T3 会话',
          writes: { threadId: resume },
        });
        if (def) {
          await phaseAttempt(def, row, resume).catch(error => {
            if (!(error instanceof RoadmapConflict)) throw error;
          });
        }
        return;
      }
      if (row.project_id || options.executor) {
        // A durable project id (T3) or an injected adapter that reconciles by work-order
        // id must be marked dispatching before the external call. T3 without a project
        // is still marked by onProject as soon as the real id is saved.
        await transitionStageState(pool, {
          stage: row.stage, toState: 'dispatching', reason: '派发前标记，避免重复派单',
        });
      }
      const receipt = await engine.start(order, harness);
      if (receipt.status === 'unknown' || !receipt.sessionId) {
        if (receipt.projectId) {
          // Bind the real project and let the next tick reconcile the same work order;
          // never dispatch a second session while an earlier request may exist.
          await pool.query("UPDATE rsi_stages SET project_id=$2, updated_at=now() WHERE stage=$1", [row.stage, receipt.projectId]);
          return;
        }
        // The start call may have been accepted even though it returned an error code, and
        // the in-memory row is stale. Re-read what is durable before treating the stage as
        // unstarted: a dispatching stage with a project id, or an injected adapter that
        // reconciles by the stable work-order id, must stay reconcilable. Keep dispatching
        // and let the next tick adopt the existing session instead of starting or blocking.
        const { rows: [current] } = await pool.query<Pick<RsiRow, 'state' | 'project_id'>>(
          'SELECT state, project_id FROM rsi_stages WHERE stage=$1', [row.stage]);
        if (current?.state === 'dispatching' && (current.project_id || options.executor)) return;
        return block(row, receipt.reason ?? '未收到唯一派单回执，保留现场以供核对。');
      }
      await transitionStageState(pool, {
        stage: row.stage, toState: 'running', reason: '派单成功，会话已建立',
        writes: { threadId: receipt.sessionId, projectId: receipt.projectId ?? row.project_id ?? null },
      });
      if (def) {
        // Persist the real session first; reconciliation retries this binding on restart.
        await phaseAttempt(def, row, receipt.sessionId).catch(error => {
          if (!(error instanceof RoadmapConflict)) throw error;
        });
      }
    } else if (row.state === 'dispatching' || row.state === 'running') {
      const order = workOrder(row, cwd, '');
      const receipt = await reconcileSession(engine, order);
      if (receipt.status === 'unknown' || !receipt.sessionId) {
        // Never re-dispatch while an earlier request may still exist; wait for reconciliation.
        if ((def || isContinuousStage(row.stage)) && row.state === 'dispatching') return;
        return block(row, receipt.reason ?? '未能唯一确认派单回执，保留现场以供核对。');
      }
      const thread = receipt.identity;
      if (thread && thread.title !== order.title) {
        return block(row,'会话标题与工作单不符');
      }
      if (thread && identityMismatch(thread, order)) {
        // Keep the dispatching record so reconciliation can adopt the same order later.
        if (def && row.state === 'dispatching') return;
        return block(row,'会话的工作单标识、模型或执行入口不符');
      }
      if (def) {
        await phaseAttempt(def, row, receipt.sessionId).catch(error => {
          if (!(error instanceof RoadmapConflict)) throw error;
        });
      }
      if (receipt.status === 'completed') {
        await transitionStageState(pool, {
          stage: row.stage, toState: 'evaluating', reason: 'T3 会话完成，进入独立评测',
          writes: { threadId: receipt.sessionId, evidence: { model, link: receipt.link } },
        });
      } else if ((receipt.status === 'running' || receipt.status === 'queued') && Date.now() - row.updated_at.getTime() < 20 * 60_000) {
        if (row.state === 'dispatching') {
          await transitionStageState(pool, {
            stage: row.stage, toState: 'running', reason: '会话仍在运行，标记为运行中',
            writes: { threadId: receipt.sessionId },
          });
        }
      } else if (def) {
        // Never rewrite a real in-flight attempt because of a supervisor restart or timeout.
        return;
      } else {
        await block(row,`T3 会话需要处理（${receipt.rawStatus ?? receipt.status}），当前阶段暂停`);
      }
    } else if (def) {
      // AAP candidates wait for the supervisor's independent roadmap evaluation.
      const phase = (await roadmap.snapshot()).phases.find(item => item.phaseNo === def.phaseNo);
      if (phase?.status !== 'passed' || !phase.candidateSha) return;
      const incumbent = await pool.query<{ candidate_sha: string | null }>(
        'SELECT candidate_sha FROM rsi_stages WHERE stage=$1', [row.stage]);
      if (!incumbent.rows[0]) throw new Error('阶段记录丢失');
      if (incumbent.rows[0].candidate_sha && incumbent.rows[0].candidate_sha !== phase.candidateSha) return;
      await transitionStageState(pool, {
        stage: row.stage, toState: 'review', reason: '监督进程独立路线图评测通过，进入绑定评审',
        writes: { candidateSha: phase.candidateSha },
      });
    } else {
      // Patch work orders use a fixed expected patch and only exact bytes may change.
      // A scoped work order may change any allowlisted path; either way unknown
      // development stages are never run automatically on this machine.
      //
      // Wave 1C（P2-6）：未登记的阶段类型不再静默 `return`。静默返回会让一行
      // 状态停在排队态无限空转，运维看不出问题是「没轮到这个阶段」还是「登记
      // 漏了」。改成显式 block，把「未登记的阶段类型」写进 evidence。
      if (!isPatchStage(row.stage) && !isScopedStage(row.stage)) {
        return block(row, '未登记的阶段类型');
      }
      const stageId = row.stage as StageId;
      const scopedStage = isScopedStage(row.stage);
      const realCwd = await realpath(cwd);
      // The local sandbox configuration is written by this runner, not by the agent,
      // so it is excluded from the candidate change set and never committed.
      const localConfig = (file: string) => file === '.claude/settings.local.json' || file.startsWith('.claude/');
      const changed = scopedStage ? [...new Set([
        ...(await git(['diff','--name-only',row.base_sha,'--'],cwd)).split('\n').filter(Boolean),
        ...(await git(['ls-files','--others','--exclude-standard'],cwd)).split('\n').filter(Boolean),
      ])].filter(file => !localConfig(file)).sort() : [];
      // A scoped candidate must change at least one allowlisted file and nothing else.
      let scopedProblem: string | null = !scopedStage ? null
        : !changed.length ? '候选没有任何改动'
        : changed.some(file => !isPathAllowed(row.stage, file)) ? '候选改动超出允许路径'
        : null;
      let patchProblem: string | null = null;
      let files: string[] = [];
      let expected: Record<string, string> = {};
      if (!scopedStage) {
        files = [...new Set(edits(stageId).map(edit => edit.file))];
        expected = expectedChanges(stageId, Object.fromEntries(await Promise.all(files.map(async file => [file, await git(['show',`${row.base_sha}:${file}`])]))));
        const names = (await git(['diff','--name-only',row.base_sha,'--'],cwd)).split('\n').filter(Boolean).sort();
        if (JSON.stringify(names) !== JSON.stringify([...files].sort()) ||
            await git(['ls-files','--others','--exclude-standard'],cwd) ||
            relative(cwd, realCwd)) patchProblem = '候选改动超出范围';
        // Every edited path must resolve to the declared relative path inside the work tree.
        for (const file of files) {
          if (patchProblem) break;
          const path = join(cwd,file);
          const resolved = await realpath(path).catch(() => null);
          if (!resolved || !resolved.startsWith(realCwd + sep) ||
              relative(realCwd, resolved).replaceAll('\\','/') !== file) {
            patchProblem = `候选路径越界（${file}）`;
            break;
          }
          if (canonical(await readFile(path,'utf8')) !== canonical(expected[file])) {
            patchProblem = `候选未通过受限补丁检查（${file}）`;
          }
        }
      } else {
        // Any surviving scoped path must still resolve inside the work tree as a plain file.
        for (const file of changed) {
          const info = await lstat(join(cwd, file)).catch(() => null);
          if (!info) continue;
          const resolved = await realpath(join(cwd, file)).catch(() => null);
          if (info.isSymbolicLink() || !info.isFile() || !resolved ||
              !resolved.startsWith(realCwd + sep) ||
              relative(realCwd, resolved).replaceAll('\\','/') !== file) {
            scopedProblem = scopedProblem ?? `候选路径越界（${file}）`;
          }
        }
      }
      const problem = patchProblem ?? scopedProblem;
      if (problem) {
        // The same T3 High session may repair its own work tree once; afterwards the
        // stage is blocked with its full evidence instead of guessing.
        if (isContinuousStage(row.stage) && !pending && row.thread_id && row.project_id && executor.id === 't3' &&
            await canContinueT3({ ...workOrder(row, cwd, ''), continuation: { sessionId: row.thread_id, title } },
              t3Env.T3CODE_HOME ?? '', t3Provider)) {
          await transitionStageState(pool, {
            stage: row.stage, toState: 'queued', reason: `候选不合规，退回修正：${problem}`,
            writes: { evidence: { repair: true, firstFailure: problem } },
          });
          return;
        }
        throw new Error(problem);
      }
      // Freeze the verified candidate into an independent directory, then commit it
      // so the evaluation is bound to an immutable SHA rather than the live work tree.
      //
      // 冻结前的最后一道门：宿主仓在候选窗口内必须原样未变。放在这里而不是只放在
      // 重启路径上，是因为正常情况下这一轮就会走到评测；重启路径只是补做同样的
      // 检查，不是唯一入口。
      if (scopedIsolation(row)) {
        const drift = await hostDriftReason(row);
        if (drift) return block(row, drift);
      }
      const frozen = join(rsiRoot,`${row.stage}-verified`);
      await git(['worktree','remove','--force',frozen]).catch(() => {});
      await rm(frozen, { recursive: true, force: true }).catch(() => {});
      await git(['worktree','add','--detach',frozen,row.base_sha]);
      if (scopedStage) {
        // Copy or remove exactly the verified allowlisted paths; never the local sandbox.
        const baseTree = new Set((await git(['ls-tree','-r','--name-only',row.base_sha],frozen)).split('\n').filter(Boolean));
        for (const file of changed) {
          const target = join(frozen, file);
          const source = join(cwd, file);
          if (await lstat(source).then(info => info.isFile()).catch(() => false)) {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, await readFile(source));
          } else if (baseTree.has(file)) {
            await rm(target, { force: true });
          }
        }
        await git(['add','-A','--',...changed],frozen);
      } else {
        for (const file of files) await writeFile(join(frozen,file), expected[file] + '\n');
        await git(['add','--',...files],frozen);
      }
      await git(['-c','user.name=AAP RSI','-c','user.email=aap-rsi@localhost','commit','-m',title],frozen);
      const candidate = await git(['rev-parse','HEAD'],frozen);
      if (!shaPattern.test(candidate)) throw new Error('冻结候选的 Git 基线不符');
      // Re-verify the independent checkout, changed scope and known parent SHA
      // before any candidate code is allowed to run.
      await verifyCandidate(stageId, row.base_sha, candidate, frozen);
      const diff = await git(['diff',row.base_sha,candidate,'--'],frozen);
      await transitionStageState(pool, {
        stage: row.stage, toState: 'evaluating', reason: '冻结候选完成，开始独立评测',
        writes: { candidateSha: candidate, evidence: { diff } },
      });
      // The supervisor-owned evaluator decides. An unregistered recipe keeps the
      // stage waiting with its evidence; a failed attempt stays archived.
      const reviewed = await evaluate(row, candidate, frozen);
      const receipt = await latestReview(pool, {
        stage: row.stage, workOrder: stableWorkOrder(row),
        baseSha: row.base_sha, candidateSha: candidate,
      });
      if (!reviewed && await retryableReview(receipt)) {
        // Keep the first receipt and the frozen candidate; the restart path re-verifies
        // the locked candidate and baseline before the single automatic re-check.
        await transitionStageState(pool, {
          stage: row.stage, toState: 'evaluating', reason: '评测入口运行失败，保留首次回执等待唯一一次复核',
          expectCandidateSha: candidate,
          writes: {
            evidence: { ...row.evidence, diff,
              review: receipt ? reviewEvidenceOf(receipt) : undefined,
              checks: receipt?.checks ?? {},
              reason: receipt?.reason ?? evaluatorFailure },
            replaceEvidence: true,
          },
        });
        return;
      }
      const failedNames = receipt ? Object.entries(receipt.checks ?? {})
        .filter(([, passed]) => !passed).map(([name]) => name) : [];
      if (!reviewed && scopedStage && !pending && row.thread_id && row.project_id && executor.id === 't3' &&
          await canContinueT3({ ...workOrder(row, cwd, ''), continuation: { sessionId: row.thread_id, title } },
            t3Env.T3CODE_HOME ?? '', t3Provider)) {
        // A scoped candidate whose independent checks failed may be repaired once, in
        // the same work tree and session, with the exact failed checks as evidence.
        await transitionStageState(pool, {
          stage: row.stage, toState: 'queued', reason: receipt?.reason ?? '独立评测未通过，退回修正',
          expectCandidateSha: candidate,
          writes: {
            candidateSha: null,
            evidence: { ...row.evidence, diff, repair: true,
              review: receipt ? reviewEvidenceOf(receipt) : undefined,
              checks: receipt?.checks ?? {}, failedChecks: failedNames,
              reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。' },
            replaceEvidence: true,
          },
        });
        return;
      }
      if (!reviewed) {
        await transitionStageState(pool, {
          stage: row.stage, toState: 'blocked',
          reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。',
          expectCandidateSha: candidate,
          writes: {
            evidence: { ...row.evidence, diff, review: receipt ? reviewEvidenceOf(receipt) : undefined,
              checks: receipt?.checks ?? {}, ...(failedNames.length ? { failedChecks: failedNames } : {}),
              reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。' },
            replaceEvidence: true,
          },
        });
        return;
      }
      await pool.query("UPDATE rsi_stages SET state='review', evidence=$2, updated_at=now() WHERE stage=$1",
        [row.stage, {...row.evidence, diff,
          checks: receipt?.checks ?? {},
          review: receipt ? reviewEvidenceOf(receipt) : undefined}]);
    }
  }

  // -------------------------------------------------------------------------
  // 单轮执行入口（P1-9 测试入口）。
  //
  // 把一次 tick 的错误处理与阶段阻断收在这一处，`runRsiTickOnce` 与 `runRsi`
  // 的循环共用同一份逻辑：单测驱动的就是生产路径，而不是另一份影子实现。
  // -------------------------------------------------------------------------
  const runTick = async (): Promise<{ ok: boolean; stage: string | null; state: string | null }> => {
    try {
      await tick();
      return { ok: true, stage: currentStage?.stage ?? null, state: currentStage?.state ?? null };
    } catch (error) {
      const stage = currentStage;
      if (stage && !aapPhase(stage.stage) && ['queued','running','evaluating'].includes(stage.state)) {
        // Exec errors may include environment, paths and full prompts.
        const reason = error instanceof Error && !('cmd' in error) ? error.message : '外部命令失败，阶段已暂停，请检查隔离工作树和 T3 会话。';
        await block(stage, reason);
      }
      // Wave 1C（P2-7）：异常不许无声吞咽。此前只打印错误名，`cmd` 类错误连
      // 阶段名都看不到，排查时只能翻整个 tick 的历史。现在结构化记录阶段、
      // 状态与错误类型；错误信息本身仍不落日志（可能含路径、环境与完整 Prompt），
      // 可安全打印的只有错误名与错误对象自己的 `name` 字段。
      console.error(JSON.stringify({
        event: 'rsi.tick_failed',
        stage: stage?.stage ?? null,
        state: stage?.state ?? null,
        error: error instanceof Error ? error.name : typeof error,
        blocked: stage !== undefined && !aapPhase(stage.stage) &&
          ['queued','running','evaluating'].includes(stage.state),
      }));
      return { ok: false, stage: stage?.stage ?? null, state: stage?.state ?? null };
    }
  };

  return { tick, runTick, readCurrent: () => currentStage };
}

/**
 * 执行恰好一轮状态机并返回结果（M7 P1-9）。
 *
 * 生产入口 `runRsi` 与单测都走 `createRsiSupervisor` 的同一个 `tick`：单测可以
 * 注入 `executor` / `evaluator` / `git` / `root`，直接驱动
 * `pending → running → review → approved / blocked`、未知阶段阻断与宿主指纹漂移
 * 阻断，而不必启动真实 T3 会话。
 */
export async function runRsiTickOnce(
  pool: Pool,
  options: RsiSupervisorOptions = {},
): Promise<{ ok: boolean; stage: string | null; state: string | null }> {
  const supervisor = await createRsiSupervisor(pool, options);
  return supervisor.runTick();
}

export async function runRsi(pool: Pool, signal: AbortSignal, options: RsiRunOptions = {}) {
  const supervisor = await createRsiSupervisor(pool, options);
  const { runTick } = supervisor;
  const owner = await pool.connect();
  try {
    const {rows:[lock]} = await owner.query('SELECT pg_try_advisory_lock(92614002) AS locked');
    if (!lock.locked) throw new Error('已有自迭代 Worker');
    owner.on('error', () => process.exit(1));
    while (!signal.aborted) {
      await runTick();
      await sleep(2500, undefined, { signal }).catch(() => {});
    }
  } finally {
    await owner.query('SELECT pg_advisory_unlock(92614002)').catch(() => {});
    owner.release();
  }
}
