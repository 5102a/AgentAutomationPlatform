import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import {
  DEEPSEEK_MODEL, assertHarness, harnessCommand,
  type AgentExecutor, type CancelReceipt, type ExecutionIdentity, type ExecutionState,
  type HarnessId, type HarnessSpec, type InspectReceipt, type RunCommand, type StartReceipt,
  type WorkOrder,
} from './executor.ts';

// A Herdr batch job is a stable, replayable unit. The Node side writes a complete
// argv plus locating metadata into one job directory; the trusted Python site hook
// (copied from scripts/herdr-batch-site.py) is the only process that executes it.
// The hook writes an atomic receipt, so execution state is never inferred from a
// Herdr workspace or from an empty command result.
const JOB_VERSION = 1;
const RECEIPT_VERSION = 1;
const PROVIDER = 'herdr-batch';
const MODEL_PROVIDER = 'opendesign-go/';

// The persisted contract stores the bare model. The harness argv may carry that
// bare name or the opendesign-go/ qualified form; both are the same pinned model.
export const HERDR_BATCH_MODEL = DEEPSEEK_MODEL.startsWith(MODEL_PROVIDER)
  ? DEEPSEEK_MODEL.slice(MODEL_PROVIDER.length)
  : DEEPSEEK_MODEL;
const MODEL_FLAG = '--model';

export interface HerdrBatchJob {
  readonly version: 1;
  readonly jobId: string;
  readonly workOrderId: string;
  readonly stage: string;
  readonly title: string;
  readonly label: string;
  readonly workspaceLabel: string;
  readonly cwd: string;
  readonly model: string;
  readonly provider: 'herdr-batch';
  readonly launcher: string;
  readonly argv: string[];
  readonly argvHash: string;
  readonly createdAt: string;
  readonly workspaceId?: string;
}

export interface HerdrBatchReceipt {
  readonly version: 1;
  readonly jobId: string;
  readonly workOrderId: string;
  readonly stage: string;
  readonly label: string;
  readonly cwd: string;
  readonly model: string;
  readonly argvHash: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly error?: string;
}

export type HerdrBatchState = 'prepared' | 'sending' | 'sent' | 'unknown' | 'closed';

export type HarnessArgvBuilder = (spec: HarnessSpec, prompt: string) => readonly string[];

// The fixed builder keeps the harness allowlist from executor.ts and only swaps the
// program name for an absolute path. A caller cannot inject a shell string: every
// element stays one argv element and the first element must be absolute.
export function fixedHarnessArgv(programs: Readonly<Record<HarnessId, string>>): HarnessArgvBuilder {
  return (spec, prompt) => {
    assertHarness(spec);
    const program = programs[spec.harness];
    if (!program || !isAbsolute(program)) {
      throw new Error('批处理 harness 要求绝对程序路径。');
    }
    const command = harnessCommand(spec, prompt);
    return [program, ...command.slice(1)];
  };
}

export interface HerdrBatchConfig {
  readonly run: RunCommand;
  // Absolute Herdr CLI executable and its named headless session.
  readonly executable: string;
  readonly session: string;
  // Absolute pythonw.exe configured as Herdr [terminal] default_shell.
  readonly pythonw: string;
  // Absolute trusted scripts/herdr-batch-site.py, copied into every job.
  readonly siteScript: string;
  // Absolute root that holds one stable job directory per work order/worktree.
  readonly jobsRoot: string;
  readonly harness: HarnessId;
  readonly model?: string;
  readonly harnessArgv: HarnessArgvBuilder;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeout?: number;
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isAcceptedModel(value: string): boolean {
  return value === HERDR_BATCH_MODEL || value === `${MODEL_PROVIDER}${HERDR_BATCH_MODEL}`;
}

function contractModel(value: string = HERDR_BATCH_MODEL): string {
  if (!isAcceptedModel(value)) {
    throw new Error(`批处理只支持 ${HERDR_BATCH_MODEL}（允许 opendesign-go/ 前缀）。`);
  }
  return HERDR_BATCH_MODEL;
}

// The harness contract stays bare like executor.ts; only Pi/OMP argv is qualified.
function harnessModel(value: string): string {
  contractModel(value);
  return DEEPSEEK_MODEL;
}

// Exactly one --model argument is allowed, either `--model x` or `--model=x`.
// The value must be the bare model or its opendesign-go/ form; any second model
// flag, provider or model switch makes the whole argv untrusted.
function modelArgument(argv: readonly string[], last: number): string | undefined {
  let value: string | undefined;
  for (let index = 0; index < last; index += 1) {
    const item = argv[index];
    if (item === MODEL_FLAG) {
      const candidate = argv[index + 1];
      if (candidate === undefined || index + 1 >= last || candidate.startsWith('-')) return undefined;
      if (value !== undefined) return undefined;
      value = candidate;
      index += 1;
    } else if (item.startsWith(`${MODEL_FLAG}=`)) {
      const candidate = item.slice(MODEL_FLAG.length + 1);
      if (candidate === '' || value !== undefined) return undefined;
      value = candidate;
    } else if (item.startsWith(MODEL_FLAG)) {
      return undefined;
    }
  }
  return value;
}

// The prompt is the final argv element, so it is never scanned as a model flag.
function acceptedModelArgument(argv: readonly string[], prompt: string): string | undefined {
  if (argv.length === 0 || argv.at(-1) !== prompt) return undefined;
  const value = modelArgument(argv, argv.length - 1);
  return value !== undefined && isAcceptedModel(value) ? value : undefined;
}

function stableJobId(order: WorkOrder, model: string): string {
  // Work order, stage, label and worktree identity are the replay key. The title is
  // derived from the same stage/base and is deliberately not part of the key.
  return digest(JSON.stringify([order.id, order.stage, order.label, resolve(order.cwd), model])).slice(0, 24);
}

// Exposed so callers and tests can locate a job without recreating the replay key.
export function herdrBatchJobId(order: WorkOrder, model: string = HERDR_BATCH_MODEL): string {
  return stableJobId(order, contractModel(model));
}

function safeDirName(stage: string, jobId: string): string {
  return `${stage.replace(/[^A-Za-z0-9._-]/g, '-')}-${jobId.slice(0, 16)}`;
}

function workspaceLabel(order: WorkOrder, jobId: string): string {
  return `${order.label} ${jobId.slice(0, 8)}`;
}

export function herdrBatchJobDir(
  jobsRoot: string,
  order: WorkOrder,
  model: string = HERDR_BATCH_MODEL,
): string {
  if (!isAbsolute(jobsRoot)) throw new Error('批处理作业根目录要求绝对路径。');
  return join(resolve(jobsRoot), safeDirName(order.stage, stableJobId(order, contractModel(model))));
}

export function herdrBatchReceiptPath(
  jobsRoot: string,
  order: WorkOrder,
  model: string = HERDR_BATCH_MODEL,
): string {
  return join(herdrBatchJobDir(jobsRoot, order, model), 'receipt.json');
}

function paths(jobDir: string) {
  return {
    args: join(jobDir, 'args.json'),
    state: join(jobDir, 'job.state'),
    receipt: join(jobDir, 'receipt.json'),
    script: join(jobDir, 'sitecustomize.py'),
    lock: join(jobDir, 'create.lock'),
  };
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, content, { encoding: 'utf8', flag: 'w' });
  await rename(temp, path);
}

async function readJson(path: string): Promise<unknown> {
  try {
    const text = await readFile(path, 'utf8');
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function validateJob(
  raw: unknown,
  order: WorkOrder,
  jobDir: string,
  jobsRoot: string,
): HerdrBatchJob | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.version !== JOB_VERSION) return undefined;
  const jobId = stableJobId(order, HERDR_BATCH_MODEL);
  if (raw.jobId !== jobId) return undefined;
  if (raw.workOrderId !== order.id || raw.stage !== order.stage || raw.label !== order.label) return undefined;
  if (raw.model !== HERDR_BATCH_MODEL) return undefined;
  if (raw.provider !== PROVIDER) return undefined;
  if (raw.workspaceLabel !== workspaceLabel(order, jobId)) return undefined;
  if (resolve(jobDir) !== herdrBatchJobDir(jobsRoot, order)) return undefined;
  if (!isPathInside(jobsRoot, jobDir)) return undefined;
  if (typeof raw.cwd !== 'string' || !isAbsolute(raw.cwd) ||
      resolve(raw.cwd) !== resolve(order.cwd)) return undefined;
  if (typeof raw.launcher !== 'string' || !isAbsolute(raw.launcher)) return undefined;
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 ||
      raw.argv.some(value => typeof value !== 'string') || !isAbsolute(raw.argv[0])) return undefined;
  const argv = raw.argv as string[];
  if (acceptedModelArgument(argv, order.prompt) === undefined) return undefined;
  if (typeof raw.argvHash !== 'string' || raw.argvHash !== digest(JSON.stringify(raw.argv))) return undefined;
  if (raw.workspaceId !== undefined && typeof raw.workspaceId !== 'string') return undefined;
  return raw as unknown as HerdrBatchJob;
}

function validateReceipt(
  raw: unknown,
  job: HerdrBatchJob,
): HerdrBatchReceipt | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.version !== RECEIPT_VERSION) return undefined;
  if (raw.jobId !== job.jobId || raw.argvHash !== job.argvHash) return undefined;
  if (raw.workOrderId !== job.workOrderId || raw.stage !== job.stage || raw.label !== job.label) return undefined;
  if (raw.cwd !== job.cwd || raw.model !== job.model || raw.model !== HERDR_BATCH_MODEL) return undefined;
  if (raw.status !== 'running' && raw.status !== 'completed' && raw.status !== 'failed') return undefined;
  if (typeof raw.startedAt !== 'string') return undefined;
  if (raw.exitCode !== undefined && typeof raw.exitCode !== 'number') return undefined;
  return raw as unknown as HerdrBatchReceipt;
}

function receiptState(receipt: HerdrBatchReceipt): ExecutionState {
  if (receipt.status === 'running') return 'running';
  if (receipt.status === 'failed') return 'failed';
  // A completed receipt is only completed with a real zero exit code. Any other
  // shape is reported honestly instead of being promoted to success.
  if (typeof receipt.exitCode !== 'number') return 'unknown';
  return receipt.exitCode === 0 ? 'completed' : 'failed';
}

function identityFor(job: HerdrBatchJob, sessionId?: string): ExecutionIdentity {
  return {
    workOrderId: job.workOrderId,
    stage: job.stage,
    title: job.title,
    label: job.label,
    sessionId: sessionId ?? job.workspaceId ?? job.jobId,
    model: job.model,
    provider: PROVIDER,
  };
}

interface HerdrWorkspaceView {
  readonly workspaceId: string;
  readonly label: string;
}

// Minimal snapshot reader. Panes are irrelevant to the batch path; only the exact
// workspace id/label pair is used to confirm a close.
async function snapshot(
  call: (args: readonly string[], cwd: string) => Promise<string>,
  cwd: string,
): Promise<HerdrWorkspaceView[]> {
  const parsed = await call(['api', 'snapshot'], cwd);
  const body = (JSON.parse(parsed) as {
    result?: { snapshot?: { protocol?: number; workspaces?: Array<Record<string, unknown>> } };
  }).result?.snapshot;
  if (!body || body.protocol !== 22) throw new Error('Herdr 快照协议不符');
  return (body.workspaces ?? [])
    .map(item => ({
      workspaceId: String(item.workspace_id ?? ''),
      label: String(item.label ?? ''),
    }))
    .filter(item => item.workspaceId !== '');
}

function buildArgv(
  builder: HarnessArgvBuilder,
  spec: HarnessSpec,
  prompt: string,
): string[] {
  assertHarness(spec);
  const argv = [...builder(spec, prompt)];
  if (argv.length === 0 || argv.some(value => typeof value !== 'string')) {
    throw new Error('批处理 harness argv 非法。');
  }
  if (!isAbsolute(argv[0])) throw new Error('批处理 harness 要求绝对程序路径。');
  if (argv.at(-1) !== prompt) {
    throw new Error('批处理 prompt 必须作为单一 argv 元素保留。');
  }
  if (acceptedModelArgument(argv, prompt) === undefined) {
    throw new Error(`批处理 harness 必须以单一 --model 使用 ${HERDR_BATCH_MODEL}（允许 opendesign-go/ 前缀）。`);
  }
  return argv;
}

// Headless Herdr adapter for the verified batch path. It never starts an
// interactive agent or prompts a pane. `start` only creates the workspace whose
// pythonw default_shell runs the copied site hook; `inspect` always reads the
// atomic receipt first, so a closed workspace keeps its final result.
export function createHerdrBatchExecutor(config: HerdrBatchConfig): AgentExecutor {
  const model = HERDR_BATCH_MODEL;
  assertHarness({ harness: config.harness, model: harnessModel(config.model ?? model) });
  if (!isAbsolute(config.executable)) throw new Error('Herdr 要求绝对执行路径');
  if (!isAbsolute(config.pythonw)) throw new Error('Herdr 批处理要求绝对 pythonw.exe 路径');
  if (!isAbsolute(config.siteScript)) throw new Error('Herdr 批处理要求绝对受信站点脚本路径');
  if (!isAbsolute(config.jobsRoot)) throw new Error('Herdr 批处理要求绝对作业根目录');
  if (config.session.trim() === '') throw new Error('Herdr 批处理要求命名会话');

  const prefix = [config.executable, '--session', config.session];
  const call = (args: readonly string[], cwd: string) => config.run([...prefix, ...args], {
    cwd,
    ...(config.env ? { env: config.env } : {}),
    timeout: config.timeout ?? 30000,
  });

  const load = async (order: WorkOrder) => {
    const jobDir = herdrBatchJobDir(config.jobsRoot, order);
    const location = paths(jobDir);
    const state = (await readText(location.state))?.trim() as HerdrBatchState | undefined;
    const job = validateJob(await readJson(location.args), order, jobDir, config.jobsRoot);
    const receipt = job ? validateReceipt(await readJson(location.receipt), job) : undefined;
    const lock = (await readText(location.lock)) !== undefined;
    return { jobDir, location, state, job, receipt, lock };
  };

  return {
    id: 'herdr-batch',

    async start(order, spec): Promise<StartReceipt> {
      const requested = harnessModel(spec.model);
      assertHarness({ ...spec, model: requested });
      if (spec.harness !== config.harness) throw new Error('Herdr 批处理 harness 与配置不符。');
      const argv = buildArgv(config.harnessArgv, { ...spec, model: requested }, order.prompt);
      await mkdir(config.jobsRoot, { recursive: true });

      const current = await load(order);
      if (current.receipt && current.job) {
        // The job is durable, so a restart only replays it. The workspace may be
        // closed; the receipt still identifies the exact external session.
        const sessionId = current.job.workspaceId ?? order.sessionId;
        return {
          status: 'reused',
          ...(sessionId ? { sessionId } : {}),
          identity: identityFor(current.job, sessionId),
        };
      }
      if (current.job) {
        const reuseSession = current.job.workspaceId;
        if (current.state !== 'prepared' && reuseSession) {
          // Already sent: replay the exact session without a second external call.
          return {
            status: 'reused',
            sessionId: reuseSession,
            identity: identityFor(current.job, reuseSession),
          };
        }
        if (current.state !== 'prepared') {
          return {
            status: 'unknown',
            reason: '批处理作业已进入发送或未知状态，等待原回执，不重发。',
          };
        }
      } else if (current.state !== undefined || current.lock) {
        // A lock without durable args is an unknown partial creation, not a
        // licence to create and send a second job.
        return { status: 'unknown', reason: '批处理作业目录不完整，保留现场不重发。' };
      }

      // The job directory is ours to create: the lock is opened inside it with
      // exclusive-create semantics, so it must exist before the open call.
      await mkdir(current.jobDir, { recursive: true });
      let handle: FileHandle | undefined;
      let job: HerdrBatchJob | undefined;
      try {
        handle = await open(current.location.lock, 'wx');
      } catch {
        return { status: 'unknown', reason: '批处理作业创建锁已存在，保留现场不重发。' };
      }
      try {
        // Re-read under the lock: a concurrent replay of the same work order may
        // have advanced the durable state while this call was acquiring it.
        const replay = await load(order);
        if (replay.receipt || replay.state === 'sending' || replay.state === 'sent' ||
            replay.state === 'unknown' || replay.state === 'closed') {
          // Release only the lock this call just created; the durable state,
          // args and receipt stay exactly as the concurrent replay left them.
          await handle?.close();
          handle = undefined;
          await unlink(current.location.lock).catch(() => {});
          return { status: 'unknown', reason: '批处理作业已被并发推进，保留现场不重发。' };
        }
        if (replay.job) {
          job = replay.job;
        } else {
          const jobId = stableJobId(order, model);
          // Persist the bare contract model even when the harness runs with the
          // opendesign-go/ qualified form.
          job = {
            version: JOB_VERSION,
            jobId,
            workOrderId: order.id,
            stage: order.stage,
            title: order.title,
            label: order.label,
            workspaceLabel: workspaceLabel(order, jobId),
            cwd: resolve(order.cwd),
            model,
            provider: PROVIDER,
            launcher: resolve(config.pythonw),
            argv,
            argvHash: digest(JSON.stringify(argv)),
            createdAt: new Date().toISOString(),
          };
          await atomicWrite(current.location.args, `${JSON.stringify(job, null, 2)}\n`);
          const site = await readText(config.siteScript);
          if (site === undefined) throw new Error('受信 Python 站点脚本不可读');
          await atomicWrite(current.location.script, site);
        }
        // prepared means explicitly not sent. sending is durable before the
        // external call, so a crash or timeout can never authorise a resend.
        await atomicWrite(current.location.state, 'prepared\n');
        await atomicWrite(current.location.state, 'sending\n');
      } finally {
        await handle?.close();
      }

      try {
        await call([
          'workspace', 'create',
          // The verified pane needs exactly these two explicit values. Never
          // forward config.env or credentials into the pane environment.
          '--env', `PYTHONPATH=${current.jobDir}`,
          '--env', 'PYTHONDONTWRITEBYTECODE=1',
          '--cwd', current.jobDir,
          '--label', job.workspaceLabel,
          '--no-focus',
        ], current.jobDir);
      } catch {
        await atomicWrite(current.location.state, 'unknown\n');
        await unlink(current.location.lock).catch(() => {});
        return { status: 'unknown', reason: 'Herdr 工作区创建结果未知，保留现场不重发。' };
      }
      // From here on the job may have started. Never fall back to a second create.
      await atomicWrite(current.location.state, 'sent\n');

      let workspaces: HerdrWorkspaceView[];
      try {
        workspaces = await snapshot(call, current.jobDir);
      } catch {
        await unlink(current.location.lock).catch(() => {});
        return { status: 'unknown', reason: '已发送批处理作业但未能读取工作区标识，保留现场。' };
      }
      const targetLabel = job.workspaceLabel;
      const matches = workspaces.filter(item => item.label === targetLabel);
      if (matches.length !== 1) {
        await unlink(current.location.lock).catch(() => {});
        return { status: 'unknown', reason: '批处理工作区不唯一，保留现场不重发。' };
      }
      const workspaceId = matches[0].workspaceId;
      job = { ...job, workspaceId };
      await atomicWrite(current.location.args, `${JSON.stringify(job, null, 2)}\n`);
      await unlink(current.location.lock).catch(() => {});
      return { status: 'started', sessionId: workspaceId, identity: identityFor(job, workspaceId) };
    },

    async inspect(order): Promise<InspectReceipt> {
      const current = await load(order);
      if (!current.job) {
        return { status: 'unknown', reason: '批处理作业身份或路径校验失败，保留现场。' };
      }
      if (!current.receipt) {
        return {
          status: 'unknown',
          reason: '批处理作业尚未写入原子回执，执行状态未知。',
          ...(current.job.workspaceId ? { sessionId: current.job.workspaceId } : {}),
        };
      }
      if (order.sessionId && current.job.workspaceId &&
          order.sessionId !== current.job.workspaceId) {
        return {
          status: 'unknown',
          reason: '批处理工作区与持久记录不一致，保留现场以供核对。',
          sessionId: current.job.workspaceId,
        };
      }
      const sessionId = current.job.workspaceId ?? order.sessionId;
      const state = receiptState(current.receipt);
      const failure = state === 'failed' && current.receipt.exitCode !== undefined
        ? `批处理退出码 ${current.receipt.exitCode}`
        : current.receipt.error;
      return {
        status: state,
        rawStatus: current.receipt.status,
        ...(sessionId ? { sessionId } : {}),
        ...(failure ? { reason: failure } : {}),
        identity: identityFor(current.job, sessionId),
      };
    },

    async cancel(order): Promise<CancelReceipt> {
      const current = await load(order);
      if (!current.job) {
        return { status: 'unknown', reason: '批处理作业身份或路径校验失败，取消未执行。' };
      }
      if (!current.receipt || receiptState(current.receipt) === 'running') {
        return {
          status: 'unsupported',
          reason: '批处理子进程结束状态尚未由原子回执确认，不能假报撤权。',
        };
      }
      const job = current.job;
      const workspaceId = job.workspaceId;
      if (!workspaceId || !order.sessionId || order.sessionId !== workspaceId) {
        return {
          status: 'unknown',
          reason: '批处理工作区标识不完整或与持久记录不一致，取消未执行。',
          ...(workspaceId ? { sessionId: workspaceId } : {}),
        };
      }
      let workspaces: HerdrWorkspaceView[];
      try {
        workspaces = await snapshot(call, current.jobDir);
      } catch {
        return { status: 'unknown', reason: '未能读取 Herdr 快照，取消未执行。', sessionId: workspaceId };
      }
      const matches = workspaces.filter(item =>
        item.workspaceId === workspaceId && item.label === job.workspaceLabel);
      if (matches.length === 0) {
        return { status: 'unsupported', reason: '精确批处理工作区已关闭，无可取消会话。' };
      }
      if (matches.length !== 1) {
        return { status: 'unknown', reason: '批处理工作区不唯一，取消未执行。', sessionId: workspaceId };
      }
      try {
        await call(['workspace', 'close', workspaceId], current.jobDir);
        const after = await snapshot(call, current.jobDir);
        if (after.some(item => item.workspaceId === workspaceId)) {
          return { status: 'unknown', reason: 'Herdr 工作区仍存在，取消未生效。', sessionId: workspaceId };
        }
      } catch {
        return { status: 'unknown', reason: '关闭批处理工作区失败，取消结果未知。', sessionId: workspaceId };
      }
      return { status: 'cancelled', sessionId: workspaceId };
    },
  };
}
