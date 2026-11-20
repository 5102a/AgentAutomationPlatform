import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { aapPhase02Brief, aapPhase03Brief, aapRoadmapBrief, edits, expectedChanges, canonical, type StageId } from './plan.ts';
import { PgRoadmap, RoadmapConflict } from './roadmap.ts';
import { nextRsiStage, promoteRsi, readRsi, type RsiRow } from './store.ts';

const exec = promisify(execFile);
const model = 'deepseek-v4.1-flash';
const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(AAP_|PG|DATABASE_URL|GIT_|NODE_OPTIONS)/i.test(key)));
const shaPattern = /^[a-f0-9]{40}$/;
// AAP phases advance only from the supervisor's passed roadmap candidate.
// Both run on the configured Claude Code T3 provider with the explicit DeepSeek model.
const aapPhases = [
  { stage: '04-aap-phase-02', phaseNo: 2, workOrderId: 'aap-phase-02', effort: 'medium', brief: aapPhase02Brief },
  { stage: '05-aap-phase-03', phaseNo: 3, workOrderId: 'aap-phase-03', effort: 'medium', brief: aapPhase03Brief },
] as const;
type AapPhase = typeof aapPhases[number];
const aapPhase = (stage: string) => aapPhases.find(phase => phase.stage === stage);
const nextAapPhase = (stage: string) => {
  if (stage === '03-aap-phase-01') return aapPhases[0];
  const index = aapPhases.findIndex(phase => phase.stage === stage);
  return index < 0 ? undefined : aapPhases[index + 1];
};

async function command(path: string, args: string[], cwd: string, env = safeEnv, timeout = 30000) {
  if (!isAbsolute(path)) throw new Error('要求配置绝对执行路径');
  const { stdout } = await exec(path, args, { cwd, env, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

type Thread = { threadId: string; title: string; status: string; model: string; providerInstanceId: string; link?: string };

export async function runRsi(pool: Pool, signal: AbortSignal) {
  const root = await realpath(process.cwd());
  const rsiRoot = join(root, '.local', 'rsi');
  await mkdir(rsiRoot, { recursive: true });
  const hooks = join(rsiRoot, 'empty-hooks');
  await mkdir(hooks, { recursive: true });
  const gitPath = process.env.AAP_RSI_GIT ?? '';
  const t3Path = process.env.AAP_RSI_T3_EXE ?? '';
  const t3Cli = process.env.AAP_RSI_T3_CLI ?? '';
  const provider = process.env.AAP_RSI_T3_PROVIDER ?? '';
  const testDb = process.env.AAP_TEST_DATABASE_URL;
  const t3Env = { ...safeEnv, T3CODE_HOME: process.env.AAP_RSI_T3_HOME,
    ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1' };
  if (!isAbsolute(t3Cli) || !provider || !testDb || testDb === process.env.AAP_DATABASE_URL ||
      new URL(testDb).pathname === new URL(process.env.AAP_DATABASE_URL!).pathname) {
    throw new Error('RSI 需要 T3 Code 配置和独立测试数据库');
  }
  const git = (args: string[], cwd = root) => command(gitPath, ['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false', ...args], cwd);
  const t3 = (args: string[], cwd: string) => command(t3Path, [t3Cli, ...args], cwd, t3Env);
  const checkout = (stage: StageId) => join(rsiRoot, stage);
  const threads = async (project: string, cwd: string) =>
    JSON.parse(await t3(['thread', 'list', '--json', '--project', project], cwd)) as Thread[];
  const block = (row: RsiRow, reason: string) => pool.query(
    "UPDATE rsi_stages SET state='blocked', evidence=$2, updated_at=now() WHERE stage=$1",
    [row.stage, { reason, model }]);
  const roadmap = new PgRoadmap(pool);

  // A phase starts only after the previous roadmap phase passed on exactly the current HEAD.
  async function seedPhase(source: RsiRow, target: AapPhase) {
    const snapshot = await roadmap.snapshot();
    const previous = snapshot.phases.find(phase => phase.phaseNo === target.phaseNo - 1);
    if (!previous || previous.status !== 'passed' || !previous.candidateSha) return false;
    const head = await git(['rev-parse', 'HEAD']);
    if (head !== previous.candidateSha) return false;
    await pool.query(
      'INSERT INTO rsi_stages(stage,base_sha,trace) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [target.stage, previous.candidateSha, source.trace]);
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
    await pool.query('INSERT INTO rsi_stages(stage,base_sha,trace) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [next.id,base,trace]);
  }

  async function tick() {
    const row = (await readRsi(pool)).at(-1);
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
        return promoteRsi(pool, row.stage, candidate);
      }
      const candidate = row.candidate_sha;
      if (!candidate || !shaPattern.test(candidate) || await git(['rev-parse', candidate + '^']) !== row.base_sha) {
        return block(row, '候选提交与阶段基线不符');
      }
      await promoteRsi(pool, row.stage, candidate);
      return;
    }
    if (['rejected','blocked'].includes(row.state)) return;
    const cwd = checkout(row.stage);
    const title = `AAP RSI ${row.stage} ${row.base_sha.slice(0, 8)}`;
    if (row.state === 'queued') {
      const exists = await realpath(cwd).catch(() => null);
      if (!exists) await git(['worktree','add','--detach',cwd,row.base_sha]);
      if (relative(rsiRoot, await realpath(cwd)) !== row.stage ||
          await git(['rev-parse','HEAD'],cwd) !== row.base_sha ||
          await git(['status','--porcelain','--untracked-files=all'],cwd)) {
        throw new Error('工作树并非干净的阶段基线');
      }
      await mkdir(join(cwd,'.claude'),{recursive:true});
      await writeFile(join(cwd,'.claude','settings.local.json'), JSON.stringify({
        disableAllHooks:true, enableAllProjectMcpServers:false,
        permissions:{ allow:['Read','Edit','Write'], deny:['Bash','PowerShell','Agent','WebFetch','WebSearch','Skill','Glob','Grep','NotebookEdit','mcp__t3-code__*','mcp__t3-code-direct__*'] },
      }));
      // Never manufacture a second project for a stage whose history already records one.
      let project = row.project_id;
      if (!project) {
        const registered = await t3(['project','add','--title',title,cwd],cwd);
        project = /(?:Added|Existing) project ([0-9a-f-]{36})/i.exec(registered)?.[1]
          ?? /\b([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i.exec(registered)?.[1] ?? null;
        if (!project) throw new Error('没有收到 T3 项目标识');
      }
      const instructions = row.stage === '03-aap-phase-01' ? aapRoadmapBrief
        : def?.brief ?? edits(row.stage).map(edit => `文件 ${edit.file}\n原文\n${edit.before}\n替换为\n${edit.after}`).join('\n\n');
      const prompt = `你执行 AAP 自迭代的单一阶段。工作树 ${cwd}。仅用 Read/Edit/Write，禁止 Shell、后台命令、MCP、子 Agent、部署和读取凭据。只编辑下列指定文件，若工作单给出精确替换则按原文替换，否则按文件范围和验收要求实施。数据库及回归测试由独立主进程执行。阶段真实 Trace 保留了任务 ID、事件游标及事件类型，供定位上下文，配方属于后端维护计划。\n${JSON.stringify(row.trace)}\n\n${instructions}\n\n完成后简要说明，勿自行提交。`;
      let resumed = false;
      if (def) {
        // Claim before creating a T3 session, then resume the same session after a restart.
        const attempt = await phaseAttempt(def, row);
        if (attempt.status !== 'running') return;
        if (attempt.threadId) {
          await pool.query("UPDATE rsi_stages SET state='running',project_id=$3,thread_id=$2,updated_at=now() WHERE stage=$1", [row.stage, attempt.threadId, project]);
          resumed = true;
        }
      }
      if (!resumed && row.thread_id) {
        // History already records a session: adopt it instead of dispatching another.
        await pool.query("UPDATE rsi_stages SET state='running',project_id=$3,thread_id=$2,updated_at=now() WHERE stage=$1", [row.stage, row.thread_id, project]);
        resumed = true;
      }
      if (resumed) return;
      await pool.query("UPDATE rsi_stages SET state='dispatching', project_id=$2, updated_at=now() WHERE stage=$1", [row.stage,project]);
      const effort = def?.effort ?? 'high';
      const launch = JSON.parse(await t3(['thread','start','--json','--title',title,'--provider',provider,'--model',model,'--option',`effort=${effort}`,project,prompt],cwd));
      if (typeof launch.threadId !== 'string') throw new Error('未收到 T3 会话标识');
      await pool.query("UPDATE rsi_stages SET state='running',thread_id=$2,updated_at=now() WHERE stage=$1", [row.stage,launch.threadId]);
      if (def) {
        // Persist the real session first; reconciliation retries this binding on restart.
        await phaseAttempt(def, row, launch.threadId).catch(error => {
          if (!(error instanceof RoadmapConflict)) throw error;
        });
      }
    } else if (row.state === 'dispatching' || row.state === 'running') {
      const list = await threads(row.project_id!,cwd);
      const matches = list.filter(t => row.thread_id ? t.threadId === row.thread_id : t.title === title);
      if (matches.length !== 1) {
        // Never re-dispatch while an earlier request may still exist; wait for reconciliation.
        if (def && row.state === 'dispatching') return;
        return block(row,'未能唯一确认派单回执，保留现场以供核对。');
      }
      const thread = matches[0];
      if (def && thread.title !== title) {
        return block(row,'T3 会话标题与工作单不符');
      }
      if (thread.model !== model || thread.providerInstanceId !== provider) {
        // Keep the dispatching record so reconciliation can adopt the same order later.
        if (def && row.state === 'dispatching') return;
        return block(row,'T3 模型或执行入口不符');
      }
      if (def) {
        await phaseAttempt(def, row, thread.threadId).catch(error => {
          if (!(error instanceof RoadmapConflict)) throw error;
        });
      }
      if (thread.status === 'completed') {
        await pool.query("UPDATE rsi_stages SET state='evaluating',thread_id=$2,evidence=$3,updated_at=now() WHERE stage=$1", [row.stage,thread.threadId,{model,link:thread.link}]);
      } else if (['running','pending','queued','starting','waiting'].includes(thread.status) && Date.now() - row.updated_at.getTime() < 20 * 60_000) {
        if (row.state === 'dispatching') await pool.query("UPDATE rsi_stages SET state='running',thread_id=$2 WHERE stage=$1", [row.stage,thread.threadId]);
      } else if (def) {
        // Never rewrite a real in-flight attempt because of a supervisor restart or timeout.
        return;
      } else {
        await block(row,`T3 会话需要处理（${thread.status}），当前阶段暂停`);
      }
    } else if (def) {
      // AAP candidates wait for the supervisor's independent roadmap evaluation.
      const phase = (await roadmap.snapshot()).phases.find(item => item.phaseNo === def.phaseNo);
      if (phase?.status !== 'passed' || !phase.candidateSha) return;
      await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$2, updated_at=now() WHERE stage=$1", [row.stage, phase.candidateSha]);
    } else {
      // Development work orders use a separate code review before running candidate tests.
      if (row.stage === '03-aap-phase-01') return;
      const files = [...new Set(edits(row.stage).map(edit => edit.file))];
      const expected = expectedChanges(row.stage, Object.fromEntries(await Promise.all(files.map(async file => [file, await git(['show',`${row.base_sha}:${file}`])]))));
      const names = (await git(['diff','--name-only',row.base_sha,'--'],cwd)).split('\n').sort();
      if (JSON.stringify(names) !== JSON.stringify([...files].sort()) ||
          await git(['ls-files','--others','--exclude-standard'],cwd) ||
          relative(cwd,await realpath(cwd))) throw new Error('候选改动超出范围');
      for (const file of files) {
        const path = join(cwd,file);
        if (relative(cwd,await realpath(path)).replaceAll('\\','/') !== file || canonical(await readFile(path,'utf8')) !== canonical(expected[file])) {
          throw new Error(`候选未通过受限补丁检查（${file}）`);
        }
      }
      // Test in a separate clean checkout with the verified patch materialized in canonical form.
      const evaluation = join(rsiRoot,`${row.stage}-verified`);
      await git(['worktree','add','--detach',evaluation,row.base_sha]);
      for (const file of files) await writeFile(join(evaluation,file), expected[file] + '\n');
      await symlink(join(root,'node_modules'),join(evaluation,'node_modules'),'junction');
      const env = { ...safeEnv, AAP_TEST_DATABASE_URL:testDb };
      await command(process.execPath,[join(root,'node_modules/typescript/lib/tsc.js'),'-p','tsconfig.json'],evaluation,env,120000);
      const result = await command(process.execPath,['--test','--test-isolation=none','tests/core.test.ts','tests/postgres.test.ts'],evaluation,env,120000);
      const benchmark = await command(process.execPath,[join(root,'scripts/rsi-eval.mjs'),evaluation,row.stage,row.trace.taskId,row.trace.cursor.toString()],root,env,30000);
      await git(['add','--',...files],evaluation);
      await git(['-c','user.name=AAP RSI','-c','user.email=aap-rsi@localhost','commit','-m',title],evaluation);
      const candidate = await git(['rev-parse','HEAD'],evaluation);
      const diff = await git(['diff',row.base_sha,candidate,'--']);
      await pool.query("UPDATE rsi_stages SET state='review', candidate_sha=$2, evidence=$3, updated_at=now() WHERE stage=$1", [row.stage,candidate,{...row.evidence, checks:JSON.parse(benchmark.split('\n').find(line => line.startsWith('RSI_RESULT '))!.slice(11)), tests:result.split('\n').filter(line => /pass|fail|skip/.test(line)).slice(-8),diff}]);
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
        const stage = (await readRsi(pool)).at(-1);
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
