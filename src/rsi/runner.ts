import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { continuousTopics, isContinuousStage, isPatchStage, isPathAllowed, isScopedStage, scopedTopic, aapPhase02Brief, aapPhase03Brief, aapPhase04Brief, aapPhase05Brief, aapPhase06Brief, aapPhase07Brief, aapPhase08Brief, aapRoadmapBrief, edits, expectedChanges, canonical, roadmapComplete, type StageId } from './plan.ts';
import { PgRoadmap, RoadmapConflict } from './roadmap.ts';
import { PgLedger } from '../postgres/ledger.ts';
import { createLedgerExecutor } from './ledger-executor.ts';
import {
  DEEPSEEK_MODEL, assertHarness, createT3Executor, reconcileSession,
  type AgentExecutor, type ExecutionIdentity, type HarnessSpec, type WorkOrder,
} from './executor.ts';
import { isTcbProtected } from './policy.ts';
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

export async function runRsi(pool: Pool, signal: AbortSignal, options: RsiRunOptions = {}) {
  const root = await realpath(process.cwd());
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
  const rsiRoot = join(root, '.local', 'rsi');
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
  const git = (args: string[], cwd = root) => command(gitPath, ['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false', ...args], cwd);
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
  const block = (row: RsiRow, reason: string) => pool.query(
    "UPDATE rsi_stages SET state='blocked', evidence=COALESCE(evidence,'{}'::jsonb) || $2::jsonb, updated_at=now() WHERE stage=$1",
    [row.stage, { reason, model }]);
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

  // A development candidate may only be evaluated after its exact bytes match the
  // fixed expected content of the registered stage, in a clean independent
  // checkout whose parent is the known stage baseline. The same full check runs
  // on restart, so a resumed evaluation can never accept a changed tree.
  // A scoped candidate is open-ended inside its allowlist: every changed path must
  // be allowed and no surviving file may escape the checkout through a symlink.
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
        return promoteRsi(pool, row.stage, candidate);
      }
      const candidate = row.candidate_sha;
      if (!candidate || !shaPattern.test(candidate) || await git(['rev-parse', candidate + '^']) !== row.base_sha) {
        return block(row, '候选提交与阶段基线不符');
      }
      const approved = await promoteRsi(pool, row.stage, candidate);
      if (!approved && isContinuousStage(row.stage)) {
        const oldReview = row.review_id ? await readReview(pool, row.review_id) : null;
        if (oldReview?.recipeId === recipeForStage(row.stage)?.id) return block(row, '候选评测回执与当前工单不符。');
        await pool.query("UPDATE rsi_stages SET state='evaluating', updated_at=now() WHERE stage=$1 AND state='review' AND candidate_sha=$2",
          [row.stage, candidate]);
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
      if (!isPatchStage(row.stage) && !isScopedStage(row.stage)) return;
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
        await pool.query("UPDATE rsi_stages SET state='queued', candidate_sha=NULL, evidence=COALESCE(evidence,'{}'::jsonb) || $3::jsonb, updated_at=now() WHERE stage=$1 AND candidate_sha=$2",
          [row.stage, row.candidate_sha, JSON.stringify({
            repair: true, review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {}, failedChecks: failedNames,
            reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。',
          })]);
        return;
      }
      await pool.query("UPDATE rsi_stages SET state=$3, evidence=COALESCE(evidence,'{}'::jsonb) || $4::jsonb, updated_at=now() WHERE stage=$1 AND candidate_sha=$2",
        [row.stage, row.candidate_sha, reviewed ? 'review' : 'blocked', JSON.stringify({
          review: receipt ? reviewEvidenceOf(receipt) : undefined,
          checks: receipt?.checks ?? {},
          ...(reviewed ? {} : { reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。' }),
        })]);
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
      await writeFile(join(cwd,'.claude','settings.local.json'), JSON.stringify({
        disableAllHooks:true, enableAllProjectMcpServers:false,
        permissions:{ allow: isScopedStage(row.stage) ? ['Read','Edit','Write','Glob','Grep'] : ['Read','Edit','Write'],
          deny: isScopedStage(row.stage) ? sandboxDeny : [...sandboxDeny.slice(0, 7), 'Glob', 'Grep', ...sandboxDeny.slice(7)] },
      }));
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
        await pool.query("UPDATE rsi_stages SET state='running',thread_id=$2,updated_at=now() WHERE stage=$1", [row.stage, resume]);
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
        await pool.query("UPDATE rsi_stages SET state='dispatching', updated_at=now() WHERE stage=$1", [row.stage]);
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
      await pool.query("UPDATE rsi_stages SET state='running',project_id=$3,thread_id=$2,updated_at=now() WHERE stage=$1", [row.stage, receipt.sessionId, receipt.projectId ?? row.project_id ?? null]);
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
        await pool.query("UPDATE rsi_stages SET state='evaluating',thread_id=$2,evidence=COALESCE(evidence,'{}'::jsonb) || $3::jsonb,updated_at=now() WHERE stage=$1", [row.stage,receipt.sessionId,{model,link:receipt.link}]);
      } else if ((receipt.status === 'running' || receipt.status === 'queued') && Date.now() - row.updated_at.getTime() < 20 * 60_000) {
        if (row.state === 'dispatching') await pool.query("UPDATE rsi_stages SET state='running',thread_id=$2 WHERE stage=$1", [row.stage,receipt.sessionId]);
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
      await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$2, updated_at=now() WHERE stage=$1", [row.stage, phase.candidateSha]);
    } else {
      // Patch work orders use a fixed expected patch and only exact bytes may change.
      // A scoped work order may change any allowlisted path; either way unknown
      // development stages are never run automatically on this machine.
      if (!isPatchStage(row.stage) && !isScopedStage(row.stage)) return;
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
          await pool.query("UPDATE rsi_stages SET state='queued', evidence=COALESCE(evidence,'{}'::jsonb) || $2::jsonb, updated_at=now() WHERE stage=$1",
            [row.stage, { repair: true, firstFailure: problem }]);
          return;
        }
        throw new Error(problem);
      }
      // Freeze the verified candidate into an independent directory, then commit it
      // so the evaluation is bound to an immutable SHA rather than the live work tree.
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
      await pool.query("UPDATE rsi_stages SET state='evaluating', candidate_sha=$2, evidence=COALESCE(evidence,'{}'::jsonb) || $3::jsonb, updated_at=now() WHERE stage=$1",
        [row.stage, candidate, { diff }]);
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
        await pool.query("UPDATE rsi_stages SET state='evaluating', evidence=$2, updated_at=now() WHERE stage=$1",
          [row.stage, {...row.evidence, diff,
            review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {},
            reason: receipt?.reason ?? evaluatorFailure}]);
        return;
      }
      const failedNames = receipt ? Object.entries(receipt.checks ?? {})
        .filter(([, passed]) => !passed).map(([name]) => name) : [];
      if (!reviewed && scopedStage && !pending && row.thread_id && row.project_id && executor.id === 't3' &&
          await canContinueT3({ ...workOrder(row, cwd, ''), continuation: { sessionId: row.thread_id, title } },
            t3Env.T3CODE_HOME ?? '', t3Provider)) {
        // A scoped candidate whose independent checks failed may be repaired once, in
        // the same work tree and session, with the exact failed checks as evidence.
        await pool.query("UPDATE rsi_stages SET state='queued', candidate_sha=NULL, evidence=$2, updated_at=now() WHERE stage=$1 AND candidate_sha=$3",
          [row.stage, {...row.evidence, diff, repair: true, review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {}, failedChecks: failedNames,
            reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。'}, candidate]);
        return;
      }
      if (!reviewed) {
        await pool.query("UPDATE rsi_stages SET state='blocked', evidence=$2, updated_at=now() WHERE stage=$1",
          [row.stage, {...row.evidence, diff, review: receipt ? reviewEvidenceOf(receipt) : undefined,
            checks: receipt?.checks ?? {}, ...(failedNames.length ? { failedChecks: failedNames } : {}),
            reason: receipt?.reason ?? '独立评测未通过或配方未登记，保留证据等待复验。'}]);
        return;
      }
      await pool.query("UPDATE rsi_stages SET state='review', evidence=$2, updated_at=now() WHERE stage=$1",
        [row.stage, {...row.evidence, diff,
          checks: receipt?.checks ?? {},
          review: receipt ? reviewEvidenceOf(receipt) : undefined}]);
    }
  }

  const owner = await pool.connect();
  try {
    const {rows:[lock]} = await owner.query('SELECT pg_try_advisory_lock(92614002) AS locked');
    if (!lock.locked) throw new Error('已有自迭代 Worker');
    owner.on('error', () => process.exit(1));
    while (!signal.aborted) {
      try {
        await tick();
      } catch (error) {
        const stage = currentStage;
        if (stage && !aapPhase(stage.stage) && ['queued','running','evaluating'].includes(stage.state)) {
          // Exec errors may include environment, paths and full prompts.
          const reason = error instanceof Error && !('cmd' in error) ? error.message : '外部命令失败，阶段已暂停，请检查隔离工作树和 T3 会话。';
          await block(stage,reason);
        }
        console.error('RSI tick failed', error instanceof Error ? error.name : 'unknown');
      }
      await sleep(2500, undefined, { signal }).catch(() => {});
    }
  } finally {
    await owner.query('SELECT pg_advisory_unlock(92614002)').catch(() => {});
    owner.release();
  }
}
