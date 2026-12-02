import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CliUsageError, flagBool, flagNonNegativeInt, flagString, parseArgv } from '../args.ts';
import type { CliContext } from '../context.ts';
import {
  installServiceDaemon, readServiceDaemonStatus, resolveDaemonPythonPath, uninstallServiceDaemon,
} from '../daemon.ts';
import { emitResult, EXIT_ERROR, EXIT_OK } from '../format.ts';
import { resolveRepoLauncher, resolveServiceHostRoot, type LauncherRunResult } from '../launcher.ts';
import { readJsonSafe, resolveRepoRoot } from '../update-engine.ts';

/**
 * 本机进程生命周期、校验、发版与备份命令域（全部无控制台隐藏链执行）：
 * - `aap service start|stop [--no-wait] [--wait-ms N]`
 * - `aap service build | test | docs-check | harness-check | check-config | migrate`
 * - `aap release <subcommand> [...passthrough args]`
 *   （支持 status / pack / verify / activate / rollback）
 * - `aap backup --out <dir>`
 * - `aap restore --from <dir> --artifacts <dir>`
 */

const SERVICE_MODES = new Set([
  'status',
  'start',
  'stop',
  'restart',
  'install-daemon',
  'uninstall-daemon',
  'daemon-status',
  'build',
  'test',
  'docs-check',
  'harness-check',
  'check-config',
  'migrate',
]);

const RELEASE_SUBCOMMANDS = new Set([
  'status',
  'pack',
  'verify',
  'activate',
  'rollback',
]);

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '' || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function reportLauncherResult(
  ctx: CliContext,
  launcherArgs: readonly string[],
  result: LauncherRunResult,
): number {
  const stdoutText = result.stdout.trim();
  const stderrText = result.stderr.trim();
  const parsedData = tryParseJson(stdoutText);

  if (ctx.json) {
    emitResult(ctx, {
      ok: result.exitCode === 0,
      command: launcherArgs,
      exitCode: result.exitCode,
      ...(parsedData !== undefined ? { data: parsedData } : {}),
      stdout: stdoutText,
      stderr: stderrText,
      ...(result.detached ? { detached: true } : {}),
      ...(result.pid !== undefined ? { pid: result.pid } : {}),
    });
  } else {
    if (stdoutText !== '') {
      ctx.stdout.write(stdoutText + '\n');
    }
    if (stderrText !== '') {
      ctx.stderr.write(stderrText + '\n');
    }
  }
  return result.exitCode;
}

async function executeLauncher(ctx: CliContext, launcherArgs: readonly string[]): Promise<number> {
  return reportLauncherResult(ctx, launcherArgs, await ctx.runLauncher(launcherArgs));
}

interface ServiceReceipt {
  readonly ok: boolean;
  readonly ready?: unknown;
  readonly requested?: unknown;
  readonly stopped?: unknown;
  readonly message?: unknown;
}

function isServiceReceipt(value: unknown): value is ServiceReceipt {
  return value !== null && typeof value === 'object' && 'ok' in value && typeof value.ok === 'boolean';
}

async function runServiceLifecycle(
  ctx: CliContext,
  action: 'start' | 'stop',
  rawRest: readonly string[],
): Promise<number> {
  const parsed = parseArgv(rawRest);
  const unknownFlag = Object.keys(parsed.flags).find(name => name !== 'no-wait' && name !== 'wait-ms');
  const extraArgument = unknownFlag ? `--${unknownFlag}` : parsed.positionals[0];
  if (extraArgument !== undefined) {
    throw new CliUsageError(`未知 service ${action} 参数：${extraArgument}`);
  }

  const noWait = flagBool(parsed, 'no-wait');
  const waitMs = flagNonNegativeInt(parsed, 'wait-ms', { min: 1 });
  const launcherArgs = [`service-${action}`];
  if (noWait) launcherArgs.push('--no-wait');
  if (waitMs !== undefined) launcherArgs.push('--wait-ms', String(waitMs));

  const launched = await ctx.runLauncher(launcherArgs);
  const receipt = tryParseJson(launched.stdout);
  if (isServiceReceipt(receipt)) {
    const complete = action === 'start' ? receipt.ready === true : receipt.stopped === true;
    const accepted = noWait && receipt.requested === true;
    const message = typeof receipt.message === 'string' ? receipt.message : undefined;
    if (!receipt.ok) {
      if (ctx.json) emitResult(ctx, receipt);
      else ctx.stderr.write((message || launched.stderr.trim() || 'AAP 服务操作失败。') + '\n');
      return launched.exitCode || EXIT_ERROR;
    }
    if (launched.exitCode === EXIT_OK && (complete || accepted)) {
      const finishedMessage = action === 'start' ? 'AAP 服务已就绪。' : 'AAP 服务已停止。';
      emitResult(ctx, receipt, message || (complete ? finishedMessage : 'AAP 服务请求已受理。'));
      return EXIT_OK;
    }
  }

  return reportLauncherResult(ctx, launcherArgs, {
    ...launched,
    exitCode: launched.exitCode || EXIT_ERROR,
    stderr: launched.stderr.trim() || '本机启动器未返回符合本次服务操作的生命周期回执。',
  });
}

async function runServiceRestart(
  ctx: CliContext,
  rawRest: readonly string[],
): Promise<number> {
  const parsed = parseArgv(rawRest);
  const unknownFlag = Object.keys(parsed.flags).find(name => name !== 'no-wait' && name !== 'wait-ms');
  const extraArgument = unknownFlag ? `--${unknownFlag}` : parsed.positionals[0];
  if (extraArgument !== undefined) {
    throw new CliUsageError(`未知 service restart 参数：${extraArgument}`);
  }
  const noWait = flagBool(parsed, 'no-wait');
  const waitMs = flagNonNegativeInt(parsed, 'wait-ms', { min: 1 });

  const stopArgs = ['service-stop'];
  if (waitMs !== undefined) stopArgs.push('--wait-ms', String(waitMs));
  const stopped = await ctx.runLauncher(stopArgs);
  const stopReceipt = tryParseJson(stopped.stdout);
  const stopOk = isServiceReceipt(stopReceipt) ? stopReceipt.ok : stopped.exitCode === EXIT_OK;
  if (!stopOk) {
    if (ctx.json) emitResult(ctx, { ok: false, phase: 'stop', stop: stopReceipt ?? stopped.stdout.trim() });
    else ctx.stderr.write((stopped.stderr.trim() || 'AAP 服务停止失败，已中止重启。') + '\n');
    return stopped.exitCode || EXIT_ERROR;
  }

  const startArgs = ['service-start'];
  if (noWait) startArgs.push('--no-wait');
  if (waitMs !== undefined) startArgs.push('--wait-ms', String(waitMs));
  const started = await ctx.runLauncher(startArgs);
  const startReceipt = tryParseJson(started.stdout);
  const startOk = isServiceReceipt(startReceipt) ? startReceipt.ok : started.exitCode === EXIT_OK;
  if (!startOk) {
    if (ctx.json) emitResult(ctx, { ok: false, phase: 'start', stop: stopReceipt, start: startReceipt ?? started.stdout.trim() });
    else ctx.stderr.write((started.stderr.trim() || 'AAP 服务重启拉起失败。') + '\n');
    return started.exitCode || EXIT_ERROR;
  }

  emitResult(
    ctx,
    { ok: true, restarted: true, stop: stopReceipt, start: startReceipt },
    noWait ? 'AAP 服务已停止并触发后台重启。' : 'AAP 服务已重启并就绪。',
  );
  return EXIT_OK;
}

async function runServiceStatus(ctx: CliContext): Promise<number> {
  let hostRoot = resolve(ctx.env.AAP_LAUNCHER_ROOT?.trim() || ctx.env.AAP_HOST_ROOT?.trim() || resolveRepoRoot(ctx.env));
  if (!ctx.env.AAP_LAUNCHER_ROOT?.trim() && !ctx.env.AAP_HOST_ROOT?.trim()
    && !existsSync(join(hostRoot, '.local', 'service'))
    && (existsSync(join(process.cwd(), '.local', 'service')) || existsSync(join(process.cwd(), '.local', 'releases')))) {
    hostRoot = resolve(process.cwd());
  }
  const apiUrl = (ctx.env.AAP_API_URL?.trim() || `http://127.0.0.1:${ctx.env.AAP_PORT?.trim() || '8786'}`).replace(/\/+$/, '');
  const [current, active] = await Promise.all([
    readJsonSafe<{ instanceId?: string; pid?: number }>(join(hostRoot, '.local', 'service', 'current.json')),
    readJsonSafe<{ sha?: string; previousSha?: string; activatedAt?: string }>(join(hostRoot, '.local', 'releases', 'active.json')),
  ]);
  const instanceState = current?.instanceId
    ? await readJsonSafe<{
      autoRestart?: boolean;
      restarts?: Record<string, number>;
      pendingRestarts?: string[];
      crashLoop?: { specKey: string; count: number; windowSeconds: number; lastExitCode: number };
    }>(join(hostRoot, '.local', 'service', current.instanceId, 'state.json'))
    : null;

  let health: { ok: boolean; release?: string } | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${apiUrl}/api/v1/health`, { signal: controller.signal });
      if (res.ok) {
        health = (await res.json()) as { ok: boolean; release?: string };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    health = null;
  }

  const running = Boolean(health?.ok);
  const restarts = instanceState?.restarts ?? {};
  const totalRestarts = Object.values(restarts).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
  const payload = {
    running,
    apiUrl,
    hostRoot,
    pid: current?.pid ?? null,
    instanceId: current?.instanceId ?? null,
    activeRelease: active?.sha ?? null,
    runningRelease: health?.release ?? null,
    activatedAt: active?.activatedAt ?? null,
    autoRestart: instanceState?.autoRestart ?? null,
    restarts,
    ...(instanceState?.pendingRestarts?.length ? { pendingRestarts: instanceState.pendingRestarts } : {}),
    ...(instanceState?.crashLoop ? { crashLoop: instanceState.crashLoop } : {}),
  };
  const restartSuffix = totalRestarts > 0 ? `，累计隔离自愈重启 ${totalRestarts} 次` : '';
  const summary = running
    ? `AAP 服务运行中（${apiUrl}，PID=${payload.pid ?? 'unknown'}，release=${(payload.runningRelease ?? '-').slice(0, 12)}${restartSuffix}）`
    : `AAP 服务未运行（${apiUrl}，当前激活发行=${(payload.activeRelease ?? '-').slice(0, 12)}）`;
  emitResult(ctx, payload, summary);
  return EXIT_OK;
}

async function runServiceDaemon(
  ctx: CliContext,
  action: 'install-daemon' | 'uninstall-daemon' | 'daemon-status',
  rawRest: readonly string[],
): Promise<number> {
  const parsed = parseArgv(rawRest);
  const allowed = new Set(['dry-run', 'platform', 'python']);
  const unknownFlag = Object.keys(parsed.flags).find(name => !allowed.has(name));
  const extraArgument = unknownFlag ? `--${unknownFlag}` : parsed.positionals[0];
  if (extraArgument !== undefined) {
    throw new CliUsageError(`未知 service ${action} 参数：${extraArgument}`);
  }
  const dryRun = flagBool(parsed, 'dry-run');
  const platformOverride = flagString(parsed, 'platform') as NodeJS.Platform | undefined;
  const targetPlatform = platformOverride ?? process.platform;
  if (targetPlatform !== 'win32' && targetPlatform !== 'darwin' && targetPlatform !== 'linux') {
    throw new CliUsageError(`不支持的平台：${targetPlatform}（可选：win32 / darwin / linux）`);
  }
  const { launcherPath } = resolveRepoLauncher(import.meta.url, ctx.env);
  const hostRoot = resolveServiceHostRoot(launcherPath, ctx.env);
  const pythonPath = flagString(parsed, 'python') ?? resolveDaemonPythonPath(ctx.env, targetPlatform);

  const opts = {
    platform: targetPlatform,
    hostRoot,
    launcherPath,
    pythonPath,
    dryRun,
  };
  const result = action === 'install-daemon'
    ? await installServiceDaemon(opts)
    : action === 'uninstall-daemon'
      ? await uninstallServiceDaemon(opts)
      : await readServiceDaemonStatus(opts);

  emitResult(ctx, result, result.message);
  return result.ok ? EXIT_OK : EXIT_ERROR;
}

export async function runServiceCommand(
  ctx: CliContext,
  action: string | undefined,
  rawRest: readonly string[],
): Promise<number> {
  const resolved = action ?? 'status';
  if (!SERVICE_MODES.has(resolved)) {
    throw new CliUsageError(
      `未知 service 子命令：${resolved}。支持：${[...SERVICE_MODES].join('、')}`,
    );
  }

  if (resolved === 'status') return runServiceStatus(ctx);
  if (resolved === 'start' || resolved === 'stop') return runServiceLifecycle(ctx, resolved, rawRest);
  if (resolved === 'restart') return runServiceRestart(ctx, rawRest);
  if (resolved === 'install-daemon' || resolved === 'uninstall-daemon' || resolved === 'daemon-status') {
    return runServiceDaemon(ctx, resolved, rawRest);
  }
  return executeLauncher(ctx, [resolved, ...rawRest]);
}

export async function runReleaseCommand(
  ctx: CliContext,
  action: string | undefined,
  rawRest: readonly string[],
): Promise<number> {
  const sub = action ?? 'status';
  if (!RELEASE_SUBCOMMANDS.has(sub)) {
    throw new CliUsageError(
      `未知 release 子命令：${sub}。支持：${[...RELEASE_SUBCOMMANDS].join('、')}`,
    );
  }
  return executeLauncher(ctx, ['release', sub, ...rawRest]);
}

export async function runBackupCommand(
  ctx: CliContext,
  domain: 'backup' | 'restore',
  rawRest: readonly string[],
): Promise<number> {
  return executeLauncher(ctx, [domain, ...rawRest]);
}
