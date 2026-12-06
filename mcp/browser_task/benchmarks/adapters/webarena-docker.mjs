#!/usr/bin/env node
/**
 * WebArena-Verified 跨平台 Docker 容器管理脚本（纯 node:*，支持 Windows / macOS / Linux）。
 *
 * 镜像说明：
 *   am1n3e/webarena-verified-{shopping_admin,reddit,shopping,gitlab}:latest 均为 linux/amd64 单架构镜像。
 *   在 arm64 宿主机（如 Apple Silicon Mac 或 ARM Linux）上，本脚本自动附加 `--platform linux/amd64`
 *   （Mac 需在 OrbStack / Docker Desktop 启用 Rosetta 2 x86_64 转译）。
 *
 * 用法：
 *   node mcp/browser_task/benchmarks/adapters/webarena-docker.mjs ps
 *   node mcp/browser_task/benchmarks/adapters/webarena-docker.mjs images
 *   node mcp/browser_task/benchmarks/adapters/webarena-docker.mjs pull <shopping_admin|reddit|shopping|gitlab|all>
 *   node mcp/browser_task/benchmarks/adapters/webarena-docker.mjs reset <shopping_admin|reddit|shopping|gitlab>
 *   node mcp/browser_task/benchmarks/adapters/webarena-docker.mjs stop [site]
 *
 * 环境变量：
 *   WA_DOCKER_CMD   可选，自定义 docker 前缀命令（如 "sudo docker" 或 "wsl docker"），默认 "docker"
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const WEBARENA_DOCKER_SITES = Object.freeze({
  shopping_admin: {
    container: 'webarena_verified_shopping_admin',
    image: 'am1n3e/webarena-verified-shopping_admin:latest',
    ports: ['17780:80', '17781:8877'],
    externalSiteUrl: 'http://127.0.0.1:7780',
  },
  reddit: {
    container: 'webarena_verified_reddit',
    image: 'am1n3e/webarena-verified-reddit:latest',
    ports: ['19999:80', '19998:8877'],
    externalSiteUrl: 'http://127.0.0.1:9999',
  },
  shopping: {
    container: 'webarena_verified_shopping',
    image: 'am1n3e/webarena-verified-shopping:latest',
    ports: ['17770:80', '17771:8877'],
    externalSiteUrl: 'http://127.0.0.1:7770',
  },
  gitlab: {
    container: 'webarena_verified_gitlab',
    image: 'am1n3e/webarena-verified-gitlab:latest',
    ports: ['18023:8023', '18024:8877'],
    externalSiteUrl: 'http://127.0.0.1:8023',
  },
});

export function buildDockerRunArgs(site, { arch = process.arch } = {}) {
  const cfg = WEBARENA_DOCKER_SITES[site];
  if (!cfg) throw new Error(`Unknown site: ${site}`);
  const args = ['run', '-d', '--name', cfg.container];
  if (arch !== 'x64') args.push('--platform', 'linux/amd64');
  for (const mapping of cfg.ports) args.push('-p', mapping);
  args.push('-e', `WA_ENV_CTRL_EXTERNAL_SITE_URL=${cfg.externalSiteUrl}`);
  args.push(cfg.image);
  return args;
}

export function buildDockerPullArgs(site, { arch = process.arch } = {}) {
  const cfg = WEBARENA_DOCKER_SITES[site];
  if (!cfg) throw new Error(`Unknown site: ${site}`);
  const args = ['pull'];
  if (arch !== 'x64') args.push('--platform', 'linux/amd64');
  args.push(cfg.image);
  return args;
}

function parseDockerPrefix(env = process.env) {
  const raw = String(env.WA_DOCKER_CMD || 'docker').trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  return { bin: parts[0] || 'docker', prefixArgs: parts.slice(1) };
}

async function runDocker(args, { ignoreError = false, timeout = 120_000 } = {}) {
  const { bin, prefixArgs } = parseDockerPrefix();
  try {
    const { stdout, stderr } = await execFileAsync(bin, [...prefixArgs, ...args], {
      windowsHide: true,
      timeout,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (ignoreError) return { ok: false, stdout: '', stderr: String(err?.stderr || err?.message || err) };
    throw err;
  }
}

async function main() {
  const action = (process.argv[2] || 'ps').trim().toLowerCase();
  const site = (process.argv[3] || '').trim().toLowerCase();
  const allSites = Object.keys(WEBARENA_DOCKER_SITES);

  if (process.arch !== 'x64' && (action === 'pull' || action === 'reset')) {
    console.error(`[INFO] Host arch=${process.arch}; using --platform linux/amd64 (macOS Apple Silicon requires OrbStack/Docker Desktop Rosetta 2).`);
  }

  if (action === 'ps') {
    const res = await runDocker(['ps', '--filter', 'name=webarena_verified', '--format', '{{.Names}} | {{.Status}} | {{.Ports}}']);
    if (res.stdout) console.log(res.stdout);
    return;
  }
  if (action === 'images') {
    const res = await runDocker(['images', 'am1n3e/*']);
    if (res.stdout) console.log(res.stdout);
    return;
  }
  if (action === 'pull') {
    const targets = site === 'all' ? allSites : [site];
    for (const s of targets) {
      if (!WEBARENA_DOCKER_SITES[s]) throw new Error(`Unknown site: ${s}`);
      console.log(`PULLING ${s}...`);
      const res = await runDocker(buildDockerPullArgs(s), { timeout: 1_800_000 });
      if (res.stdout) console.log(res.stdout);
    }
    return;
  }
  if (action === 'reset') {
    const cfg = WEBARENA_DOCKER_SITES[site];
    if (!cfg) throw new Error(`Unknown site: ${site}`);
    await runDocker(['rm', '-f', cfg.container], { ignoreError: true });
    await runDocker(buildDockerRunArgs(site));
    console.log(`STARTED ${site}`);
    return;
  }
  if (action === 'stop') {
    const targets = site ? [site] : allSites;
    const containers = targets.map(s => {
      const cfg = WEBARENA_DOCKER_SITES[s];
      if (!cfg) throw new Error(`Unknown site: ${s}`);
      return cfg.container;
    });
    await runDocker(['rm', '-f', ...containers], { ignoreError: true });
    console.log(`STOPPED ${site || 'all'}`);
    return;
  }

  console.error('Usage: node webarena-docker.mjs {ps|images|pull <site|all>|reset <site>|stop [site]}');
  process.exit(2);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main().catch(err => {
    console.error(err?.stderr || err?.message || err);
    process.exit(1);
  });
}
