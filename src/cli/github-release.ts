import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { ReleaseAssetEntry, ReleaseManifest } from './update-engine.ts';

const exec = promisify(execFile);
const DIGEST = /^[a-f0-9]{64}$/;
export const DEFAULT_GITHUB_API = 'https://api.github.com';

export interface GitHubReleaseAsset {
  readonly name: string;
  readonly url: string;
  readonly browser_download_url: string;
}

interface GitHubReleaseResponse {
  readonly tag_name: string;
  readonly assets: readonly GitHubReleaseAsset[];
}

async function readGitCredentialToken(repo: string): Promise<string | undefined> {
  return new Promise(resolveToken => {
    const child = spawn('git', ['credential', 'fill'], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill();
      resolveToken(undefined);
    }, 4000);
    timer.unref();
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.on('error', () => { clearTimeout(timer); resolveToken(undefined); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        resolveToken(undefined);
        return;
      }
      const match = /^password=(.+)$/m.exec(stdout);
      resolveToken(match?.[1]?.trim() || undefined);
    });
    child.stdin.end(`protocol=https\nhost=github.com\npath=${repo}.git\n\n`);
  });
}

async function readGhKeyringToken(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    // 刻意屏蔽 GH_TOKEN/GITHUB_TOKEN，直接读取 gh keyring 中的已登录账号凭据作为降级
    const cleanEnv: NodeJS.ProcessEnv = { ...env };
    delete cleanEnv.GH_TOKEN;
    delete cleanEnv.GITHUB_TOKEN;
    const { stdout } = await exec('gh', ['auth', 'token'], { env: cleanEnv, windowsHide: true, timeout: 4000 });
    const token = stdout.trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 收集去重后的候选 GitHub 凭据链（按优先级）：
 * 1. 显式环境变量 AAP_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN
 * 2. gh CLI keyring（屏蔽 env 干扰，避免无仓库权限的细粒度 PAT 阻塞访问）
 * 3. 本机 git credential helper
 */
export async function resolveGitHubTokenCandidates(
  env: NodeJS.ProcessEnv,
  repo?: string,
  { allowExternalFallback = true }: { readonly allowExternalFallback?: boolean } = {},
): Promise<readonly string[]> {
  const candidates: string[] = [];
  const pushUnique = (val?: string) => {
    const trimmed = val?.trim();
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  };

  pushUnique(env.AAP_GITHUB_TOKEN);
  pushUnique(env.GITHUB_TOKEN);
  pushUnique(env.GH_TOKEN);

  if (allowExternalFallback) {
    pushUnique(await readGhKeyringToken(env));
    if (repo) {
      pushUnique(await readGitCredentialToken(repo));
    }
  }
  return candidates;
}

export async function fetchGitHubRelease(options: {
  readonly repo: string;
  readonly version?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly manifest: ReleaseManifest;
  readonly assets: ReadonlyMap<string, GitHubReleaseAsset>;
  readonly token?: string;
}> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBaseUrl ?? env.AAP_GITHUB_API_URL ?? DEFAULT_GITHUB_API).replace(/\/+$/, '');
  // 单元测试指向自定义 mock API 且已显式传 AAP_GITHUB_TOKEN 时，不污染测试环境的本机 keyring
  const isCustomApi = apiBase !== DEFAULT_GITHUB_API;
  const tokenCandidates = await resolveGitHubTokenCandidates(env, options.repo, {
    allowExternalFallback: !isCustomApi || !(env.AAP_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN),
  });

  const endpoint = options.version
    ? `${apiBase}/repos/${options.repo}/releases/tags/${encodeURIComponent(options.version)}`
    : `${apiBase}/repos/${options.repo}/releases/latest`;

  const tryList: Array<string | undefined> = tokenCandidates.length > 0 ? [...tokenCandidates] : [undefined];
  let activeToken: string | undefined;
  let res: Response | null = null;
  let lastHeaders: Record<string, string> = {};

  for (const candidate of tryList) {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'aap-cli-updater',
      ...(candidate ? { Authorization: `Bearer ${candidate}` } : {}),
    };
    const attempt = await fetchImpl(endpoint, { headers });
    res = attempt;
    lastHeaders = headers;
    activeToken = candidate;
    if (attempt.ok) break;
    // 401/403/404 时继续尝试下一个候选凭据（例如从无权限细粒度 PAT 自动降级到 keyring / git credential）
    if (![401, 403, 404].includes(attempt.status)) break;
  }

  if (!res || !res.ok) {
    const status = res?.status ?? 0;
    // 公开仓库在共享出口 IP 遇到 api.github.com 限流（403/429）且无可用 token 时，自动降级走 github.com 直链下载
    if (!activeToken && apiBase === DEFAULT_GITHUB_API && (status === 403 || status === 429)) {
      const directManifestUrl = options.version
        ? `https://github.com/${options.repo}/releases/download/${encodeURIComponent(options.version)}/release-manifest.json`
        : `https://github.com/${options.repo}/releases/latest/download/release-manifest.json`;
      const directRes = await fetchImpl(directManifestUrl, { headers: { 'User-Agent': 'aap-cli-updater' }, redirect: 'follow' });
      if (directRes.ok) {
        const manifest = (await directRes.json()) as ReleaseManifest;
        if (manifest?.schemaVersion !== 1 || (manifest.minReaderVersion ?? 1) > 1 || !manifest.components) {
          throw new Error('远端 release-manifest.json 格式无效或 schemaVersion 不受支持。');
        }
        const tagBase = `https://github.com/${options.repo}/releases/download/${encodeURIComponent(manifest.release)}`;
        const directAssets = new Map<string, GitHubReleaseAsset>();
        const registerAsset = (name: string) => {
          const url = `${tagBase}/${encodeURIComponent(name)}`;
          directAssets.set(name, { name, url, browser_download_url: url });
        };
        registerAsset('release-manifest.json');
        registerAsset(manifest.components.cli.asset);
        for (const item of Object.values(manifest.components.mcp)) registerAsset(item.asset);
        for (const item of Object.values(manifest.components.extension)) registerAsset(item.asset);
        for (const item of Object.values(manifest.components.skill)) registerAsset(item.asset);
        return { manifest, assets: directAssets };
      }
    }
    const hint = (status === 401 || status === 403 || status === 404) && !activeToken
      ? '（如为私有仓库或触发 GitHub API 限流，请配置 GITHUB_TOKEN 或登录 gh auth login）'
      : '';
    throw new Error(`查询 GitHub Release 失败（HTTP ${status}）：${endpoint}${hint}`);
  }

  const release = (await res.json()) as GitHubReleaseResponse;
  const assets = new Map<string, GitHubReleaseAsset>();
  for (const asset of release.assets ?? []) {
    assets.set(asset.name, asset);
  }
  const manifestAsset = assets.get('release-manifest.json');
  if (!manifestAsset) {
    throw new Error(`GitHub Release ${release.tag_name} 缺少 release-manifest.json 资产。`);
  }
  const manifestRes = await fetchImpl(activeToken ? manifestAsset.url : manifestAsset.browser_download_url, {
    headers: {
      ...lastHeaders,
      Accept: 'application/octet-stream',
    },
  });
  if (!manifestRes.ok) {
    throw new Error(`下载 release-manifest.json 失败（HTTP ${manifestRes.status}）。`);
  }
  const manifest = (await manifestRes.json()) as ReleaseManifest;
  if (manifest?.schemaVersion !== 1 || (manifest.minReaderVersion ?? 1) > 1 || !manifest.components) {
    throw new Error('远端 release-manifest.json 格式无效或 schemaVersion 不受支持。');
  }
  return { manifest, assets, ...(activeToken ? { token: activeToken } : {}) };
}

export async function downloadAndVerifyAsset(
  asset: GitHubReleaseAsset,
  expected: ReleaseAssetEntry,
  destFile: string,
  options: { readonly token?: string; readonly fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.token ? asset.url : asset.browser_download_url;
  const headers: Record<string, string> = {
    Accept: 'application/octet-stream',
    'User-Agent': 'aap-cli-updater',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
  };
  const res = await fetchImpl(url, { headers });
  if (!res.ok) {
    throw new Error(`下载资产 ${asset.name} 失败（HTTP ${res.status}）。`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length !== expected.bytes) {
    throw new Error(`资产 ${asset.name} 大小不符（预期 ${expected.bytes}，实际 ${bytes.length}）。`);
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (!DIGEST.test(expected.sha256) || actualSha !== expected.sha256) {
    throw new Error(`资产 ${asset.name} SHA-256 校验失败（预期 ${expected.sha256}，实际 ${actualSha}）。`);
  }
  await mkdir(dirname(destFile), { recursive: true });
  await writeFile(destFile, bytes);
}
