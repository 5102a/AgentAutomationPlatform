#!/usr/bin/env node
/**
 * WebArena-Verified 官方容器端到端实机运行器（纯 node:* + AAP L2 browser_task + 零侵入 HAR 1.2 代理 + 官方 eval-tasks 确定性判分）。
 *
 * 用法：
 *   node mcp/browser_task/benchmarks/adapters/webarena-verified-runner.mjs \
 *     --site shopping_admin \
 *     --ids 11,42,63,108,157,184,193,200,212,214,488,491 \
 *     --public-port 7780 --upstream-port 17780 \
 *     --provider ai --out-dir .local/eval/wa-admin-run1
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { resolveBrowserConfigPath } from '../../../shared/aap-paths.mjs';
import { startWebArenaHarProxy } from './webarena-har-proxy.mjs';
import {
  convertWebArenaTasksToAapRegistry,
  extractWebArenaAgentResponse,
} from './webarena-verified-adapter.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROWSER_MCP_ENTRY = path.resolve(__dirname, '..', '..', 'aap-browser.mjs');

const SITE_DEFAULTS = {
  shopping_admin: {
    publicPort: 7780,
    upstreamPort: 17780,
    placeholder: '__SHOPPING_ADMIN__',
    defaultPathPrefix: '/admin',
    autoLoginHeader: { 'X-M2-Admin-Auto-Login': 'admin:admin1234' },
  },
  reddit: {
    publicPort: 9999,
    upstreamPort: 19999,
    placeholder: '__REDDIT__',
    defaultPathPrefix: '',
    autoLoginHeader: null,
    defaultLogin: { username: 'MarvelsGrantMan136', password: 'test1234' },
  },
  shopping: {
    publicPort: 7770,
    upstreamPort: 17770,
    placeholder: '__SHOPPING__',
    defaultPathPrefix: '',
    autoLoginHeader: null,
    defaultLogin: { username: 'emma.lopez@gmail.com', password: 'Password.123' },
  },
  gitlab: {
    publicPort: 8023,
    upstreamPort: 18023,
    placeholder: '__GITLAB__',
    defaultPathPrefix: '',
    autoLoginHeader: null,
    defaultLogin: { username: 'byteblaze', password: 'hello1234' },
  },
};

function parseArgs(argv) {
  const opts = {
    input: path.resolve(__dirname, 'webarena-verified-valid.json'),
    site: 'shopping_admin',
    sites: null,
    ids: null,
    limit: 0,
    publicPort: null,
    upstreamPort: null,
    urlPathPrefix: null,
    provider: 'ai',
    timeoutMs: 180_000,
    maxSteps: 35,
    outDir: path.resolve('.local/eval/wa-run'),
    useAutoLoginHeader: true,
    loginUrl: null,
    loginUsername: null,
    loginPassword: null,
    resetAfterMutateCmd: null,
    skipEval: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--input' && argv[i + 1]) opts.input = path.resolve(argv[++i]);
    else if (a === '--site' && argv[i + 1]) opts.site = argv[++i].trim().toLowerCase();
    else if (a === '--sites' && argv[i + 1]) opts.sites = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--ids' && argv[i + 1]) opts.ids = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--public-port' && argv[i + 1]) opts.publicPort = Number(argv[++i]);
    else if (a === '--upstream-port' && argv[i + 1]) opts.upstreamPort = Number(argv[++i]);
    else if (a === '--url-path-prefix' && argv[i + 1]) opts.urlPathPrefix = argv[++i];
    else if (a === '--provider' && argv[i + 1]) opts.provider = argv[++i].trim();
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Math.max(15_000, Number(argv[++i]) || 180_000);
    else if (a === '--max-steps' && argv[i + 1]) opts.maxSteps = Math.max(5, Number(argv[++i]) || 35);
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a === '--no-auto-login-header') opts.useAutoLoginHeader = false;
    else if (a === '--login-url' && argv[i + 1]) opts.loginUrl = argv[++i];
    else if (a === '--login-username' && argv[i + 1]) opts.loginUsername = argv[++i];
    else if (a === '--login-password' && argv[i + 1]) opts.loginPassword = argv[++i];
    else if (a === '--reset-after-mutate-cmd' && argv[i + 1]) opts.resetAfterMutateCmd = argv[++i];
    else if (a === '--skip-eval') opts.skipEval = true;
  }
  return opts;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function percentile(values, p = 95) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function parseMcpResult(res) {
  if (res?.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
  const text = (res?.content || []).filter(c => c?.type === 'text').map(c => c.text).join('\n').trim();
  try { return JSON.parse(text); } catch { return { rawText: text }; }
}

async function performSiteLoginIfNeeded(client, site, origin, opts) {
  if (!opts.loginUsername || !opts.loginPassword) return;
  const loginStepsBySite = {
    reddit: {
      startUrl: opts.loginUrl || `${origin}/login`,
      steps: [
        { op: 'fill', selector: '#login-username', value: opts.loginUsername },
        { op: 'fill', selector: '#login-password', value: opts.loginPassword },
        { op: 'click', selector: 'button[type="submit"]' },
        { op: 'wait', ms: 1200 },
      ],
    },
    shopping: {
      startUrl: opts.loginUrl || `${origin}/customer/account/login/`,
      steps: [
        { op: 'fill', selector: '#email', value: opts.loginUsername },
        { op: 'fill', selector: '#pass', value: opts.loginPassword },
        { op: 'click', selector: '#send2' },
        { op: 'wait', ms: 1500 },
      ],
    },
    shopping_admin: {
      startUrl: opts.loginUrl || `${origin}/admin`,
      steps: [
        { op: 'fill', selector: '#username', value: opts.loginUsername },
        { op: 'fill', selector: '#login', value: opts.loginPassword },
        { op: 'click', selector: 'button.action-login' },
        { op: 'wait', ms: 1500 },
      ],
    },
    gitlab: {
      startUrl: opts.loginUrl || `${origin}/users/sign_in`,
      steps: [
        { op: 'fill', selector: '#user_login', value: opts.loginUsername },
        { op: 'fill', selector: '#user_password', value: opts.loginPassword },
        { op: 'click', selector: 'button[data-testid="sign-in-button"]' },
        { op: 'wait', ms: 1500 },
      ],
    },
  };
  const plan = loginStepsBySite[site];
  if (!plan) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await client.callTool({
      name: 'browser_batch',
      arguments: {
        startUrl: plan.startUrl,
        provider: opts.provider,
        steps: plan.steps,
        timeoutMs: 20_000,
      },
    }, undefined, { timeout: 45_000 });
    if (!res?.isError) return;
    const detail = JSON.stringify(parseMcpResult(res));
    // 已处于登录态（跳转到主页/Dashboard/My Account）时无需重试
    if (!/502|503|not responding|timeout/i.test(detail)) {
      if (attempt === 0) console.error(`[INFO] Pre-login check for ${site}:`, detail.slice(0, 220));
      return;
    }
    console.error(`[WARN] Pre-login transient error for ${site} (attempt ${attempt + 1}/3), retrying in 4s...`);
    await new Promise(r => setTimeout(r, 4000));
  }
}

async function runOfficialEvalTasks(configPath, outDir, taskIds) {
  const evalArgs = [
    'eval-tasks',
    '--config', configPath,
    '--output-dir', outDir,
    '--task-ids', taskIds.join(','),
  ];
  const execOpts = {
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  };
  try {
    const { stdout, stderr } = await execFileAsync('uvx', ['webarena-verified', ...evalArgs], execOpts);
    return { stdout, stderr };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const { stdout, stderr } = await execFileAsync('webarena-verified', evalArgs, execOpts);
      return { stdout, stderr };
    }
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const activeSites = (opts.sites && opts.sites.length > 0) ? opts.sites : [opts.site];
  const isMultiSite = activeSites.length > 1;
  const siteSpecs = activeSites.map(siteName => {
    const cfg = SITE_DEFAULTS[siteName];
    if (!cfg) throw new Error(`Unsupported site: ${siteName}`);
    const publicPort = (!isMultiSite && opts.publicPort) ? opts.publicPort : cfg.publicPort;
    const upstreamPort = (!isMultiSite && opts.upstreamPort) ? opts.upstreamPort : cfg.upstreamPort;
    const pathPrefix = (!isMultiSite && opts.urlPathPrefix !== null) ? opts.urlPathPrefix : cfg.defaultPathPrefix;
    const publicOrigin = `http://127.0.0.1:${publicPort}`;
    const siteBaseUrl = `${publicOrigin}${pathPrefix}`;
    const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
    return { siteName, cfg, publicPort, upstreamPort, publicOrigin, siteBaseUrl, upstreamOrigin };
  });

  const rawDataset = JSON.parse(await readFile(opts.input, 'utf8'));
  const siteMap = Object.fromEntries(siteSpecs.map(s => [s.cfg.placeholder, s.siteBaseUrl]));
  const registry = convertWebArenaTasksToAapRegistry(rawDataset, {
    siteMap,
    sites: activeSites,
    ids: opts.ids,
    limit: opts.limit || null,
    maxSteps: opts.maxSteps,
  });
  const activeSet = new Set(activeSites);
  let tasks = registry.tasks.filter(t => {
    if (!Array.isArray(t.sites) || t.sites.length === 0) return false;
    if (!t.sites.every(s => activeSet.has(s))) return false;
    return isMultiSite ? (t.sites.length === activeSites.length) : (t.sites.length === 1 && t.sites[0] === activeSites[0]);
  });
  if (opts.ids && opts.ids.length > 0) {
    const order = new Map(opts.ids.map((id, idx) => [String(id), idx]));
    tasks = tasks.sort((a, b) => (order.get(String(a.externalTaskId)) ?? 999999) - (order.get(String(b.externalTaskId)) ?? 999999));
  }
  if (tasks.length === 0) throw new Error(`No tasks matched sites=${activeSites.join(',')}`);

  await mkdir(opts.outDir, { recursive: true });
  const waConfigPath = path.join(opts.outDir, 'wa-config.json');
  const waConfig = {
    environments: Object.fromEntries(siteSpecs.map(s => [
      s.siteName,
      { urls: [s.siteBaseUrl, s.publicOrigin], active_url_idx: 0 },
    ])),
  };
  await writeFile(waConfigPath, JSON.stringify(waConfig, null, 2) + '\n', 'utf8');

  const proxies = [];
  for (const s of siteSpecs) {
    const proxyHeaders = opts.useAutoLoginHeader && s.cfg.autoLoginHeader ? s.cfg.autoLoginHeader : null;
    const p = await startWebArenaHarProxy({
      targetOrigin: s.upstreamOrigin,
      listenHost: '127.0.0.1',
      listenPort: s.publicPort,
      publicOrigin: s.publicOrigin,
      extraRequestHeaders: proxyHeaders,
    });
    proxies.push({ ...s, proxy: p });
  }
  const setAllRecording = enabled => proxies.forEach(x => x.proxy.setRecording(enabled));
  const resetAllProxies = () => proxies.forEach(x => x.proxy.reset());
  const exportMergedHar = () => {
    const merged = proxies.flatMap(x => x.proxy.exportHar().log.entries);
    merged.sort((a, b) => String(a.startedDateTime || '').localeCompare(String(b.startedDateTime || '')));
    return {
      log: {
        version: '1.2',
        creator: { name: 'AAP WebArena HAR Proxy', version: '1.0.0' },
        entries: merged,
      },
    };
  };

  const runStateDir = path.join(opts.outDir, '.aap-run-state');
  await mkdir(runStateDir, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BROWSER_MCP_ENTRY],
    env: {
      ...process.env,
      AAP_BROWSER_TASK_CONFIG: resolveBrowserConfigPath(process.env),
      AAP_DATA_DIR: runStateDir,
    },
  });
  const client = new Client({ name: 'aap-webarena-verified-runner', version: '1.0.0' });
  await client.connect(transport);

  const runResults = [];
  const loginAllSites = async () => {
    setAllRecording(false);
    for (const s of proxies) {
      const loginUsername = (!isMultiSite && opts.loginUsername) ? opts.loginUsername : s.cfg.defaultLogin?.username;
      const loginPassword = (!isMultiSite && opts.loginPassword) ? opts.loginPassword : s.cfg.defaultLogin?.password;
      if (loginUsername && loginPassword) {
        await performSiteLoginIfNeeded(client, s.siteName, s.publicOrigin, {
          ...opts,
          loginUsername,
          loginPassword,
          loginUrl: isMultiSite ? null : opts.loginUrl,
        });
      }
    }
  };

  try {
    await loginAllSites();

    for (let idx = 0; idx < tasks.length; idx += 1) {
      const task = tasks[idx];
      const taskId = String(task.externalTaskId);
      const taskDir = path.join(opts.outDir, taskId);
      await mkdir(taskDir, { recursive: true });

      resetAllProxies();
      setAllRecording(true);
      const t0 = Date.now();
      let rawRes;
      let execError = null;
      try {
        rawRes = await client.callTool({
          name: 'browser_task',
          arguments: {
            session: 'existing',
            provider: opts.provider,
            startUrl: task.startUrl,
            goal: task.goal,
            timeoutMs: opts.timeoutMs,
            returnImages: false,
          },
        }, undefined, { timeout: opts.timeoutMs + 30_000 });
      } catch (err) {
        execError = String(err?.message || err);
      } finally {
        setAllRecording(false);
      }
      const elapsedMs = Date.now() - t0;
      const sc = rawRes ? parseMcpResult(rawRes) : {};
      const okCall = !execError && !rawRes?.isError;
      const agentResp = extractWebArenaAgentResponse(sc?.answer ?? sc?.rawText ?? null, {
        fallbackTaskType: task.expectedTaskType || 'RETRIEVE',
        ok: okCall,
        error: execError || (rawRes?.isError ? (sc?.error?.message || sc?.error?.code || 'BROWSER_TASK_ERROR') : null),
      });

      const har = exportMergedHar();
      await writeFile(path.join(taskDir, 'agent_response.json'), JSON.stringify(agentResp, null, 2) + '\n', 'utf8');
      await writeFile(path.join(taskDir, 'network.har'), JSON.stringify(har, null, 2) + '\n', 'utf8');

      const record = {
        taskId,
        id: task.id,
        site: activeSites.join('+'),
        expectedTaskType: task.expectedTaskType,
        elapsedMs,
        harEntries: har.log.entries.length,
        okCall,
        traceId: sc?.traceId || null,
        usage: sc?.usage || null,
        agentResponse: agentResp,
        error: execError || (rawRes?.isError ? sc?.error : null),
      };
      runResults.push(record);
      console.log(JSON.stringify({
        progress: `${idx + 1}/${tasks.length}`,
        taskId,
        type: task.expectedTaskType,
        elapsedMs,
        harEntries: record.harEntries,
        status: agentResp.status,
        retrievedPreview: agentResp.retrieved_data !== null ? JSON.stringify(agentResp.retrieved_data).slice(0, 80) : null,
        error: record.error ? (typeof record.error === 'string' ? record.error.slice(0, 120) : record.error.code) : null,
      }));

      if (task.expectedTaskType === 'MUTATE' && opts.resetAfterMutateCmd && idx < tasks.length - 1) {
        const shellCmd = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
        const shellArgs = process.platform === 'win32'
          ? ['-NoProfile', '-Command', opts.resetAfterMutateCmd]
          : ['-c', opts.resetAfterMutateCmd];
        await execFileAsync(shellCmd, shellArgs, {
          windowsHide: true,
          timeout: 180_000,
        }).catch(err => console.error(`[WARN] reset cmd failed after task ${taskId}:`, err?.message || err));
        await loginAllSites();
      }
    }
  } finally {
    await client.close().catch(() => {});
    for (const x of proxies) await x.proxy.close().catch(() => {});
  }

  let officialEval = null;
  if (!opts.skipEval) {
    const taskIds = runResults.map(r => r.taskId);
    const evalCmdOut = await runOfficialEvalTasks(waConfigPath, opts.outDir, taskIds).catch(err => ({
      error: String(err?.message || err),
      stdout: err?.stdout || '',
      stderr: err?.stderr || '',
    }));
    const verdicts = [];
    for (const r of runResults) {
      const p = path.join(opts.outDir, r.taskId, 'eval_result.json');
      try {
        const er = JSON.parse(await readFile(p, 'utf8'));
        verdicts.push({
          taskId: r.taskId,
          status: er.status,
          score: er.score,
          evaluators: (er.evaluators_results || []).map(ev => ({
            evaluator: ev.evaluator_name,
            status: ev.status,
            score: ev.score,
            assertions: ev.assertions,
          })),
        });
      } catch (err) {
        verdicts.push({ taskId: r.taskId, status: 'MISSING', score: 0, error: String(err?.message || err) });
      }
    }
    const passed = verdicts.filter(v => String(v.status).toUpperCase() === 'PASS' || Number(v.score) >= 1).length;
    officialEval = {
      passed,
      total: verdicts.length,
      passRate: `${passed}/${verdicts.length}`,
      passPct: verdicts.length ? Number(((passed / verdicts.length) * 100).toFixed(2)) : 0,
      verdicts,
      ...(evalCmdOut.error ? { evalError: evalCmdOut.error, stderr: evalCmdOut.stderr?.slice(0, 600) } : {}),
    };
  }

  const elapsedList = runResults.map(r => r.elapsedMs);
  const summary = {
    generatedAt: new Date().toISOString(),
    site: activeSites.join('+'),
    provider: opts.provider,
    taskCount: runResults.length,
    medianElapsedMs: median(elapsedList),
    p95ElapsedMs: percentile(elapsedList, 95),
    officialEval: officialEval ? {
      passed: officialEval.passed,
      total: officialEval.total,
      passRate: officialEval.passRate,
      passPct: officialEval.passPct,
    } : null,
    results: runResults,
    verdicts: officialEval?.verdicts || [],
  };
  const summaryPath = path.join(opts.outDir, 'aap-wa-summary.json');
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify({
    summaryPath,
    site: summary.site,
    taskCount: summary.taskCount,
    medianElapsedMs: summary.medianElapsedMs,
    p95ElapsedMs: summary.p95ElapsedMs,
    officialEval: summary.officialEval,
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
