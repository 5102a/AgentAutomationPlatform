import { execFile } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';
import { CliUsageError, flagString, requireArg, type ParsedArgs } from '../args.ts';
import type { CliContext } from '../context.ts';
import { emitResult, EXIT_OK, renderTable } from '../format.ts';
import {
  defaultRepositoriesFile,
  listRegisteredRepositories,
  registerRepository,
  removeRegisteredRepository,
} from '../../delivery/repo-registry.ts';

const execFileAsync = promisify(execFile);

async function resolveGitToplevel(dir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: resolve(dir),
      windowsHide: true,
      timeout: 5000,
    });
    const root = stdout.trim();
    if (!root) throw new Error('empty git toplevel');
    return resolve(root);
  } catch (error) {
    throw new CliUsageError(
      `目标目录不是有效的 Git 仓库：${resolve(dir)}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
}

/**
 * 本机多项目 Git 仓库注册表（离线可用；服务端动态路由外部项目工作树时读取）：
 * - `aap repo list [--json]`
 * - `aap repo register [path] [--name <alias>] [--json]`
 * - `aap repo remove <name> [--json]`
 */
export async function runRepoCommand(
  ctx: CliContext,
  action: string | undefined,
  rest: readonly string[],
  args: ParsedArgs,
): Promise<number> {
  const sub = action ?? 'list';
  const file = defaultRepositoriesFile(ctx.env);

  if (sub === 'list' || sub === 'ls') {
    const repos = await listRegisteredRepositories(ctx.env);
    const table = renderTable(
      ['仓库名', '本地路径', '登记时间'],
      repos.map(r => [r.name, r.path, r.registeredAt]),
    );
    emitResult(ctx, { file, total: repos.length, repositories: repos }, `已登记仓库（${file}，共 ${repos.length} 个）\n${table}`);
    return EXIT_OK;
  }

  if (sub === 'register' || sub === 'add') {
    const rawPath = rest[0]?.trim() || process.cwd();
    const gitRoot = await resolveGitToplevel(rawPath);
    const explicitName = flagString(args, 'name')?.trim();
    const repoName = explicitName || basename(gitRoot);
    let saved;
    try {
      saved = await registerRepository(repoName, gitRoot, ctx.env);
    } catch (error) {
      throw new CliUsageError(error instanceof Error ? error.message : String(error));
    }
    emitResult(ctx, { file, repository: saved }, `已登记仓库 ${saved.name} -> ${saved.path}`);
    return EXIT_OK;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const name = requireArg(rest[0], 'repositoryName');
    const removed = await removeRegisteredRepository(name, ctx.env);
    if (!removed) throw new CliUsageError(`未找到已登记仓库：${name}`);
    emitResult(ctx, { file, name, removed: true }, `已移除仓库登记：${name}`);
    return EXIT_OK;
  }

  throw new CliUsageError(`未知 repo 子命令：${sub}。支持：list、register [path] [--name <alias>]、remove <name>`);
}
