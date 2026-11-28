import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export interface RegisteredRepository {
  readonly name: string;
  readonly path: string;
  readonly registeredAt: string;
}

interface RepositoryRegistryFile {
  readonly schemaVersion: 1;
  readonly repositories: Record<string, { readonly path: string; readonly registeredAt: string }>;
}

const VALID_REPO_NAME = /^[A-Za-z0-9._-]{1,120}$/;

export function defaultRepositoriesFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AAP_REPOSITORIES_FILE?.trim();
  if (override) return resolve(override);
  return join(homedir(), '.local', 'share', 'aap', 'repositories.json');
}

async function readRegistry(env: NodeJS.ProcessEnv = process.env): Promise<RepositoryRegistryFile> {
  const file = defaultRepositoriesFile(env);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<RepositoryRegistryFile>;
    const repos = parsed.repositories && typeof parsed.repositories === 'object' && !Array.isArray(parsed.repositories)
      ? parsed.repositories
      : {};
    return { schemaVersion: 1, repositories: { ...repos } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { schemaVersion: 1, repositories: {} };
    }
    throw error;
  }
}

async function writeRegistry(registry: RepositoryRegistryFile, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = defaultRepositoriesFile(env);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
}

export async function listRegisteredRepositories(
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly RegisteredRepository[]> {
  const reg = await readRegistry(env);
  return Object.entries(reg.repositories)
    .map(([name, info]) => ({ name, path: info.path, registeredAt: info.registeredAt }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function registerRepository(
  name: string,
  repoPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RegisteredRepository> {
  const trimmedName = name.trim();
  if (!VALID_REPO_NAME.test(trimmedName)) {
    throw new Error(`仓库标识无效：${name}（仅允许字母、数字、点、下划线与短横线，长度 1..120）`);
  }
  const absPath = resolve(repoPath.trim());
  const now = new Date().toISOString();
  const reg = await readRegistry(env);
  reg.repositories[trimmedName] = { path: absPath, registeredAt: now };
  await writeRegistry(reg, env);
  return { name: trimmedName, path: absPath, registeredAt: now };
}

export async function removeRegisteredRepository(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const trimmed = name.trim();
  const reg = await readRegistry(env);
  if (!(trimmed in reg.repositories)) return false;
  delete reg.repositories[trimmed];
  await writeRegistry(reg, env);
  return true;
}

/**
 * 解析任务输入 `repository` 对应的本地 Git 仓库根目录：
 * 1. 优先命中本机仓库注册表（精准匹配，其次忽略大小写匹配，兼容 Windows）；
 * 2. 若未登记，且与默认仓库名一致或未指定外部映射，则回落 `defaultRepoRoot`（100% 向后兼容）。
 */
export async function resolveRegisteredRepositoryRoot(
  repositoryName: string,
  defaultRepoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const trimmed = repositoryName.trim();
  if (!trimmed) return resolve(defaultRepoRoot);
  const reg = await readRegistry(env);
  const direct = reg.repositories[trimmed];
  if (direct?.path) return resolve(direct.path);
  const lower = trimmed.toLowerCase();
  for (const [key, info] of Object.entries(reg.repositories)) {
    if (key.toLowerCase() === lower && info?.path) {
      return resolve(info.path);
    }
  }
  if (basename(resolve(defaultRepoRoot)).toLowerCase() === lower) {
    return resolve(defaultRepoRoot);
  }
  return resolve(defaultRepoRoot);
}
