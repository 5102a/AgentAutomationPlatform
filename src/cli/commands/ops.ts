import { CliUsageError } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult } from '../format.ts';

/**
 * 本机进程生命周期、校验、发版与备份命令域（全部无控制台隐藏链执行）：
 * - `aap service start [--no-wait] [--wait-ms N] | stop | build | test | browser-test | docs-check | harness-check | check-config | migrate`
 * - `aap release <subcommand> [...passthrough args]`
 *   （支持 status / pack / verify / activate / rollback / uig-status / uig-pack / uig-verify / uig-activate / uig-rollback）
 * - `aap backup --out <dir>`
 * - `aap restore --from <dir> --artifacts <dir>`
 */

const SERVICE_MODES = new Set([
  'start',
  'stop',
  'build',
  'test',
  'browser-test',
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
  'uig-status',
  'uig-pack',
  'uig-verify',
  'uig-activate',
  'uig-rollback',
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

async function executeLauncher(ctx: CliContext, launcherArgs: readonly string[]): Promise<number> {
  const result = await ctx.runLauncher(launcherArgs);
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

async function waitForHealthReady(
  ctx: CliContext,
  waitMs: number,
): Promise<{ readonly ready: boolean; readonly health?: unknown }> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const health = await ctx.client.getHealth();
      if (health.ok) return { ready: true, health };
    } catch {
      // 服务启动中，短暂轮询直至就绪或超时
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return { ready: false };
}

export async function runServiceCommand(
  ctx: CliContext,
  action: string | undefined,
  rawRest: readonly string[],
): Promise<number> {
  if (!action || !SERVICE_MODES.has(action)) {
    throw new CliUsageError(
      `未知 service 子命令：${action ?? '（空）'}。支持：${[...SERVICE_MODES].join('、')}`,
    );
  }

  if (action === 'start') {
    let noWait = false;
    let waitMs = 30_000;
    const passThrough: string[] = [];
    for (let i = 0; i < rawRest.length; i += 1) {
      const token = rawRest[i]!;
      if (token === '--no-wait') {
        noWait = true;
      } else if (token === '--wait-ms' && i + 1 < rawRest.length) {
        const parsed = Number.parseInt(rawRest[i + 1]!, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new CliUsageError(`--wait-ms 需要正整数，收到：${rawRest[i + 1]}`);
        }
        waitMs = parsed;
        i += 1;
      } else {
        passThrough.push(token);
      }
    }

    const launched = await ctx.runLauncher(['start', ...passThrough]);
    if (launched.exitCode !== 0) {
      if (ctx.json) {
        emitResult(ctx, {
          ok: false,
          command: ['start', ...passThrough],
          exitCode: launched.exitCode,
          stdout: launched.stdout.trim(),
          stderr: launched.stderr.trim(),
        });
      } else if (launched.stderr.trim() !== '') {
        ctx.stderr.write(launched.stderr.trim() + '\n');
      }
      return launched.exitCode;
    }

    if (noWait) {
      const payload = {
        ok: true,
        started: true,
        detached: launched.detached ?? true,
        ...(launched.pid !== undefined ? { pid: launched.pid } : {}),
      };
      emitResult(ctx, payload, `已后台拉起 AAP 服务${launched.pid !== undefined ? `（PID ${launched.pid}）` : ''}。`);
      return 0;
    }

    const probe = await waitForHealthReady(ctx, waitMs);
    if (!probe.ready) {
      const msg = `已后台拉起启动器，但在 ${waitMs}ms 内未检测到服务健康就绪（请查看 .local/launcher.log）。`;
      if (ctx.json) {
        emitResult(ctx, {
          ok: false,
          started: true,
          ready: false,
          ...(launched.pid !== undefined ? { pid: launched.pid } : {}),
          message: msg,
        });
      } else {
        ctx.stderr.write(msg + '\n');
      }
      return 1;
    }

    const payload = {
      ok: true,
      started: true,
      ready: true,
      ...(launched.pid !== undefined ? { pid: launched.pid } : {}),
      health: probe.health,
    };
    emitResult(ctx, payload, `AAP 服务已后台启动并健康就绪${launched.pid !== undefined ? `（PID ${launched.pid}）` : ''}。`);
    return 0;
  }

  return executeLauncher(ctx, [action, ...rawRest]);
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
