import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runCli } from '../src/cli/index.ts';

const execFileAsync = promisify(execFile);
import {
  applyUpdate,
  checkUpdate,
  collectLocalVersions,
  compareSemver,
  fetchGitHubRelease,
  planUpdate,
  pruneOldSnapshots,
  rollbackUpdate,
  switchPlatformAndInstallShim,
  syncCurrentMcpTree,
  triggerExtensionReloads,
  type ReleaseManifest,
} from '../src/cli/update-engine.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk: string) { out += chunk; } },
    stderr: { write(chunk: string) { err += chunk; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('compareSemver：正确比较主次修订号与预发布标签', () => {
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('v0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
  assert.equal(compareSemver('1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1);
});

test('collectLocalVersions 与 aap version：离线读取全组件版本', async () => {
  const updateHome = await mkdtemp(join(tmpdir(), 'aap-update-local-'));
  try {
    const local = await collectLocalVersions({ repoRoot: REPO_ROOT, updateHome });
    assert.match(local.cli.version, /^\d+\.\d+\.\d+/);
    assert.ok(local.mcp.aap_browser_use);
    assert.match(local.mcp.aap_browser_use.version, /^\d+\.\d+\.\d+/);
    assert.match(local.extension.stagehand.repoVersion ?? '', /^\d+\.\d+\.\d+/);
    assert.match(local.skill.aap.repoVersion ?? '', /^\d+\.\d+\.\d+/);
    assert.equal(local.nativeHost.protocolVersion, 1);

    const io = capture();
    const code = await runCli(['version', '--json'], {
      env: { ...process.env, AAP_UPDATE_HOME: updateHome, AAP_REPO_ROOT: REPO_ROOT },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out);
    assert.equal(parsed.cli.version, local.cli.version);
    assert.equal(parsed.mcp.aap_browser_use.version, local.mcp.aap_browser_use.version);
  } finally {
    await rm(updateHome, { recursive: true, force: true });
  }
});

test('packBundle + verifyBundle：打包、校验并拦截篡改资产', async () => {
  const bundleDir = await mkdtemp(join(tmpdir(), 'aap-bundle-verify-'));
  try {
    const { packBundle, verifyBundle } = await import('../scripts/aap-bundle.mjs') as {
      packBundle(opts: { root: string; outDir: string; releaseTag: string; requireDarwinHelper?: boolean }): Promise<{ manifest: ReleaseManifest }>;
      verifyBundle(dir: string, expected?: { release?: string; gitSha?: string }): Promise<{ ok: boolean; verifiedAssets: number }>;
    };
    const emptyRoot = join(bundleDir, 'empty-root');
    await mkdir(emptyRoot, { recursive: true });
    await assert.rejects(
      () => packBundle({ root: emptyRoot, outDir: join(bundleDir, 'empty-out'), releaseTag: 'v9.9.9-test', requireDarwinHelper: true }),
      /缺少预编译 macOS helper：mcp\/computer_use\/bin\/darwin-arm64\/aap-desktop-helper/,
    );
    const { manifest } = await packBundle({ root: REPO_ROOT, outDir: bundleDir, releaseTag: 'v9.9.9-test' });
    assert.equal(manifest.release, 'v9.9.9-test');
    assert.ok(manifest.components.cli.sha256.length === 64);
    assert.ok(manifest.components.mcp.aap_browser_use);
    assert.ok(manifest.components.extension.stagehand);
    assert.ok(manifest.components.skill?.aap);

    const verified = await verifyBundle(bundleDir);
    assert.equal(verified.ok, true);
    assert.ok(verified.verifiedAssets >= 4);
    await assert.rejects(verifyBundle(bundleDir, { release: 'v2.0.0' }), /标签/);
    await assert.rejects(verifyBundle(bundleDir, { gitSha: 'f'.repeat(40) }), /提交/);

    // 篡改扩展资产字节后，verifyBundle 必须 fail-closed
    const extAssetPath = join(bundleDir, manifest.components.extension.stagehand.asset);
    const original = await readFile(extAssetPath);
    const tampered = Buffer.from(original);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    await writeFile(extAssetPath, tampered);
    await assert.rejects(() => verifyBundle(bundleDir), /SHA-256 校验失败/);
  } finally {
    await rm(bundleDir, { recursive: true, force: true });
  }
});

test('Mac Doctor prefers the installed App Bundle, then release and debug helpers, and reports version/signature', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-doctor-helper-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: dir, AAP_UPDATE_HOME: dir, AAP_REPO_ROOT: REPO_ROOT, HOME: dir };
  const target = join(dir, 'current', 'mcp', 'computer_use', 'helper', 'target');
  const helper = (kind: string) => join(target, kind, 'aap-desktop-helper');
  for (const kind of ['release', 'debug']) {
    await mkdir(join(target, kind), { recursive: true });
    await writeFile(helper(kind), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  for (const kind of ['release', 'debug']) {
    const io = capture();
    assert.equal(await runCli(['doctor', '--json'], { env, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
    const check = JSON.parse(io.out).checks.find((item: { id: string }) => item.id === 'desktop-helper');
    assert.equal(check.detail, helper(kind));
    assert.equal(check.status, 'ok');
    assert.match(check.summary, /已就绪/);
    await rm(helper(kind));
    if (kind === 'release') await mkdir(helper(kind));
  }
  const appDir = join(dir, 'Applications', 'AAP Desktop Helper.app');
  const appBin = join(appDir, 'Contents', 'MacOS', 'aap-desktop-helper');
  await mkdir(join(appDir, 'Contents', 'MacOS'), { recursive: true });
  await writeFile(appBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeFile(join(appDir, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key><string>9.9.9</string></dict></plist>');
  const io = capture();
  assert.equal(await runCli(['doctor', '--json'], { env, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
  const check = JSON.parse(io.out).checks.find((item: { id: string }) => item.id === 'desktop-helper');
  assert.equal(check.detail, appBin);
  assert.equal(check.status, 'ok');
  assert.match(check.summary, /v9\.9\.9/);
});

test('aap doctor 巡检外骨骼状态内核、僵死锁与磁盘配额（无已退役 t3-providers 检查）', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-doctor-exo-'));
  const updateHome = join(workDir, 'updates');
  const dataDir = join(workDir, 'data');
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AAP_UPDATE_HOME: updateHome,
    AAP_DATA_DIR: dataDir,
    AAP_REPO_ROOT: REPO_ROOT,
    AAP_BROWSER_TASK_CONFIG: join(workDir, 'browser', 'local.json'),
    AAP_GITHUB_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
  };
  try {
    const io = capture();
    const code = await runCli(['doctor', '--gc', '--dry-run', '--json'], { env: baseEnv, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const json = JSON.parse(io.out) as {
      ok: boolean;
      checks: Array<{ id: string; status: string; summary: string }>;
    };
    assert.equal(json.ok, true);
    assert.ok(json.checks.some(c => c.id === 'state-kernel' && c.status === 'ok'));
    assert.ok(json.checks.some(c => c.id === 'locks-and-leases' && c.status === 'ok'));
    assert.ok(json.checks.some(c => c.id === 'disk-quotas-gc' && c.status === 'ok'));
    assert.equal(json.checks.some(c => c.id === 't3-providers'), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('GitHub Releases 更新闭环：check -> apply -> 扩展自动重载 -> rollback，以及 SHA 篡改拦截', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-update-e2e-'));
  const updateHome = join(workDir, 'updates');
  const bundleV1 = join(workDir, 'bundle-v1');
  const bundleV2 = join(workDir, 'bundle-v2');
  const browserConfigDir = join(workDir, 'browser-cfg');
  const browserConfigFile = join(browserConfigDir, 'local.json');

  let reloadCount = 0;
  let serveTamperedAsset = false;

  // 1. 准备两套真实打包资产（v1.0.1 与 v1.0.2）
  const { packBundle } = await import('../scripts/aap-bundle.mjs') as {
    packBundle(opts: { root: string; outDir: string; releaseTag: string }): Promise<{ manifest: ReleaseManifest }>;
  };
  const v1 = await packBundle({ root: REPO_ROOT, outDir: bundleV1, releaseTag: 'v1.0.1' });
  const v2 = await packBundle({ root: REPO_ROOT, outDir: bundleV2, releaseTag: 'v1.0.2' });

  // 2. 启动本机 Mock Native Host（验证 POST /reload 自动触发）
  const token = 'a'.repeat(64);
  const instance = '11111111-2222-3333-4444-555555555555';
  const nativeServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/ready' && req.headers.authorization === `Bearer ${token}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/reload' && req.headers.authorization === `Bearer ${token}`) {
      reloadCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, reloading: true }));
      return;
    }
    res.writeHead(404).end();
  });
  nativeServer.listen(0, '127.0.0.1');
  await once(nativeServer, 'listening');
  const nativePort = (nativeServer.address() as { port: number }).port;

  await mkdir(browserConfigDir, { recursive: true });
  await writeFile(browserConfigFile, JSON.stringify({
    browserProviders: [{ name: 'ai', enabled: true, transport: 'stagehand-native', profileDirectoryName: 'Default' }],
  }));
  await writeFile(join(browserConfigDir, 'stagehand-native-ai.json'), JSON.stringify({ version: 1, instance, token }));
  await writeFile(join(browserConfigDir, 'stagehand-native-ai.endpoint.json'), JSON.stringify({ instance, port: nativePort }));

  // 3. 启动本机 Mock GitHub Releases API
  const releases = new Map<string, { dir: string; manifest: ReleaseManifest }>([
    ['v1.0.1', { dir: bundleV1, manifest: v1.manifest }],
    ['v1.0.2', { dir: bundleV2, manifest: v2.manifest }],
  ]);
  const ghServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const origin = `http://127.0.0.1:${(ghServer.address() as { port: number }).port}`;
    const renderRelease = (tag: string, manifest: ReleaseManifest) => {
      const names = [
        'release-manifest.json',
        manifest.components.cli.asset,
        ...Object.values(manifest.components.mcp).map(m => m.asset),
        ...Object.values(manifest.components.extension).map(e => e.asset),
        ...Object.values(manifest.components.skill ?? {}).map(s => s.asset),
      ];
      return {
        tag_name: tag,
        assets: names.map(name => ({
          name,
          url: `${origin}/download/${tag}/${name}`,
          browser_download_url: `${origin}/download/${tag}/${name}`,
        })),
      };
    };

    if (url.pathname.includes('/commits/')) {
      const ref = decodeURIComponent(url.pathname.split('/commits/')[1]!);
      const item = releases.get(ref.replace(/^refs\/tags\//, ''));
      res.writeHead(item ? 200 : 404).end(JSON.stringify({ sha: item?.manifest.gitSha }));
      return;
    }
    if (url.pathname === '/repos/5102a/AgentAutomationPlatform/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(renderRelease('v1.0.2', v2.manifest)));
      return;
    }
    const tagMatch = /^\/repos\/5102a\/AgentAutomationPlatform\/releases\/tags\/(.+)$/.exec(url.pathname);
    if (tagMatch?.[1]) {
      const found = releases.get(decodeURIComponent(tagMatch[1]));
      if (!found) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(renderRelease(found.manifest.release, found.manifest)));
      return;
    }
    const dlMatch = /^\/download\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (dlMatch?.[1] && dlMatch[2]) {
      const found = releases.get(dlMatch[1]);
      if (!found) {
        res.writeHead(404).end();
        return;
      }
      const bytes = await readFile(join(found.dir, dlMatch[2]));
      if (serveTamperedAsset && dlMatch[2].endsWith('.tar.gz')) {
        const corrupted = Buffer.from(bytes);
        corrupted[0] = (corrupted[0] ?? 0) ^ 0xaa;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(corrupted);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
      return;
    }
    res.writeHead(404).end();
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  const apiBaseUrl = `http://127.0.0.1:${(ghServer.address() as { port: number }).port}`;

  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AAP_DATA_DIR: workDir,
    AAP_UPDATE_HOME: updateHome,
    AAP_REPO_ROOT: REPO_ROOT,
    AAP_BROWSER_TASK_CONFIG: browserConfigFile,
    AAP_GITHUB_API_URL: apiBaseUrl,
    AAP_UPDATE_REPO: '5102a/AgentAutomationPlatform',
    AAP_GITHUB_TOKEN: 'test-token',
    AAP_SKIP_GLOBAL_BIN: '1',
  };

  try {
    // check 远端最新 v1.0.2
    const checked = await checkUpdate({ source: 'github', env: testEnv, apiBaseUrl });
    assert.equal(checked.targetRelease, 'v1.0.2');
    assert.ok(checked.plan.length >= 3);

    // 资产被篡改时必须拒绝升级且不写 state.json
    serveTamperedAsset = true;
    await assert.rejects(
      () => applyUpdate({ source: 'github', version: 'v1.0.1', only: ['extension'], env: testEnv, apiBaseUrl }),
      /SHA-256 校验失败/,
    );
    serveTamperedAsset = false;

    // 正常安装 v1.0.1（仅 cli + extension + skill，避免测试期间重复跑 npm ci）
    const appliedV1 = await applyUpdate({
      source: 'github',
      version: 'v1.0.1',
      only: ['cli', 'extension', 'skill'],
      env: testEnv,
      apiBaseUrl,
    });
    assert.equal(appliedV1.release, 'v1.0.1');
    assert.equal(appliedV1.extensionReloads.length, 1);
    assert.equal(appliedV1.extensionReloads[0]?.reloaded, true);
    assert.equal(reloadCount, 1);
    const installedSkill = await readFile(join(updateHome, 'skills', 'aap', 'current', 'SKILL.md'), 'utf8');
    assert.match(installedSkill, /name:\s*aap/);

    // 升级到 v1.0.2
    const appliedV2 = await applyUpdate({
      source: 'github',
      version: 'v1.0.2',
      only: ['cli', 'extension'],
      env: testEnv,
      apiBaseUrl,
    });
    assert.equal(appliedV2.release, 'v1.0.2');
    assert.equal(reloadCount, 2);
    assert.ok(appliedV2.cliBinPath);

    // 验证完全脱离源码仓库的独立 CLI 垫片可直接在 /tmp 运行
    const detachedCmd = process.platform === 'win32'
      ? { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', appliedV2.cliBinPath!, 'version', '--json'] }
      : { file: appliedV2.cliBinPath!, args: ['version', '--json'] };
    const detachedOut = await execFileAsync(detachedCmd.file, detachedCmd.args, {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...(process.platform === 'win32' ? {
          USERPROFILE: process.env.USERPROFILE,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          SystemRoot: process.env.SystemRoot,
        } : {}),
        AAP_DATA_DIR: workDir,
        AAP_UPDATE_HOME: updateHome,
      },
      windowsHide: true,
    });
    const detachedJson = JSON.parse(detachedOut.stdout);
    assert.equal(detachedJson.activeUpdate.release, 'v1.0.2');

    // 验证 state.json 已写入双版本信封并生成 .last-good
    const stateRaw = JSON.parse(await readFile(join(updateHome, 'state.json'), 'utf8')) as { schemaVersion: number; minReaderVersion: number };
    assert.equal(stateRaw.schemaVersion, 1);
    assert.equal(stateRaw.minReaderVersion, 1);

    // 验证独立 CLI 垫片在存在 HTTP_PROXY 且 NO_PROXY 仅含 CIDR 127.0.0.0/8 时，仍能直连 127.0.0.1（不被 Node 26 undici 送进代理）
    const shimContent = await readFile(appliedV2.cliBinPath!, 'utf8');
    assert.match(shimContent, /127\.0\.0\.1,localhost,::1/);
    const doctorWithCidrProxy = await execFileAsync(
      detachedCmd.file,
      process.platform === 'win32'
        ? ['/d', '/c', appliedV2.cliBinPath!, 'doctor', '--json']
        : ['doctor', '--json'],
      {
        cwd: workDir,
        timeout: 60_000,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...(process.platform === 'win32' ? {
            USERPROFILE: process.env.USERPROFILE,
            ComSpec: process.env.ComSpec,
            PATHEXT: process.env.PATHEXT,
            SystemRoot: process.env.SystemRoot,
          } : {}),
          // No account helpers or interactive prompts in the detached doctor process.
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: join(workDir, 'empty.gitconfig'),
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          GH_CONFIG_DIR: join(workDir, 'gh'),
          GH_PROMPT_DISABLED: '1',
          AAP_DATA_DIR: workDir,
          AAP_UPDATE_HOME: updateHome,
          AAP_BROWSER_TASK_CONFIG: browserConfigFile,
          HTTP_PROXY: 'http://127.0.0.1:1',
          http_proxy: 'http://127.0.0.1:1',
          NO_PROXY: 'localhost,127.0.0.0/8',
          no_proxy: 'localhost,127.0.0.0/8',
        },
        windowsHide: true,
      },
    );
    const proxyDoctorJson = JSON.parse(doctorWithCidrProxy.stdout) as { checks: Array<{ id: string; status: string; summary: string }> };
    const extCheck = proxyDoctorJson.checks.find(c => c.id === 'extension');
    assert.equal(extCheck?.status, 'ok', JSON.stringify(extCheck));
    assert.match(extCheck?.summary ?? '', /在线 1\/1/);

    // 回滚到 v1.0.1
    const rolled = await rollbackUpdate({ updateHome, env: testEnv });
    assert.equal(rolled.fromRelease, 'v1.0.2');
    assert.equal(rolled.toRelease, 'v1.0.1');
    assert.equal(reloadCount, 3);

    // CLI 命令集成验证：aap update status --json
    const io = capture();
    const code = await runCli(['update', 'status', '--json'], {
      env: testEnv,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const statusJson = JSON.parse(io.out);
    assert.equal(statusJson.activeUpdate.release, 'v1.0.1');

    // 验证 planUpdate 升级/降级判定
    const localAfter = await collectLocalVersions({ repoRoot: REPO_ROOT, updateHome, env: testEnv });
    const fakeFuture: ReleaseManifest = {
      ...v2.manifest,
      release: 'v2.0.0',
      components: {
        ...v2.manifest.components,
        cli: { ...v2.manifest.components.cli, version: '2.0.0' },
      },
    };
    const plan = planUpdate(localAfter, fakeFuture, { only: ['cli'] });
    assert.equal(plan[0]?.action, 'upgrade');

    // 验证 syncCurrentMcpTree 聚合多 MCP 固定 current 指针 + .generation 热重载通知 + 回滚切换
    const snapV1Mcp = join(updateHome, 'snapshots', 'v1.0.1', 'mcp');
    const snapV2Mcp = join(updateHome, 'snapshots', 'v1.0.2', 'mcp');
    for (const [snapDir, bundleDir, manifest] of [
      [snapV1Mcp, bundleV1, v1.manifest],
      [snapV2Mcp, bundleV2, v2.manifest],
    ] as const) {
      for (const [name, entry] of Object.entries(manifest.components.mcp)) {
        const dest = join(snapDir, name);
        await mkdir(dest, { recursive: true });
        const tarBin = process.platform === 'win32'
          ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
          : 'tar';
        await execFileAsync(tarBin, ['-xzf', join(bundleDir, entry.asset), '-C', dest], { windowsHide: true });
      }
    }

    const syncedV1 = await syncCurrentMcpTree(updateHome, join(updateHome, 'snapshots', 'v1.0.1'), {
      release: 'v1.0.1',
      gitSha: v1.manifest.gitSha,
    });
    assert.ok(syncedV1);
    assert.ok(syncedV1.syncedDirs.includes('browser_task'));
    assert.ok(syncedV1.syncedDirs.includes('computer_use'));
    const gen1 = JSON.parse(await readFile(syncedV1.generationFile, 'utf8'));
    assert.equal(gen1.release, 'v1.0.1');
    const browserRealV1 = await realpath(join(syncedV1.currentMcpDir, 'browser_task'));
    assert.ok(browserRealV1.includes('v1.0.1'));

    const syncedV2 = await syncCurrentMcpTree(updateHome, join(updateHome, 'snapshots', 'v1.0.2'), {
      release: 'v1.0.2',
      gitSha: v2.manifest.gitSha,
    });
    assert.ok(syncedV2);
    const gen2 = JSON.parse(await readFile(syncedV2.generationFile, 'utf8'));
    assert.equal(gen2.release, 'v1.0.2');
    assert.notEqual(gen2.generation, gen1.generation);
    const browserRealV2 = await realpath(join(syncedV2.currentMcpDir, 'browser_task'));
    assert.ok(browserRealV2.includes('v1.0.2'));

    // 验证通过 junction 聚合后的 updates/current/mcp/catalog.mjs 在 Windows/POSIX 上均可发现全部 MCP 且返回稳定 current 入口
    const currentCatalogMod = await import(`${pathToFileURL(join(syncedV2.currentMcpDir, 'catalog.mjs')).href}?t=${Date.now()}`) as {
      list(): Promise<Array<{ name: string; entry: string }>>;
    };
    const discovered = await currentCatalogMod.list();
    assert.ok(discovered.some(item => item.name === 'aap_browser_use'));
    assert.ok(discovered.some(item => item.name === 'aap_computer_use'));
    const realCurrentMcpDir = await realpath(syncedV2.currentMcpDir);
    for (const item of discovered) {
      assert.ok(
        item.entry.startsWith(syncedV2.currentMcpDir) || item.entry.startsWith(realCurrentMcpDir),
        `expected stable current path, got ${item.entry}`,
      );
    }

    // 验证 aap doctor --json 在隔离环境下正常运行并返回完整检查项
    const doctorIo = capture();
    const doctorCode = await runCli(['doctor', '--json'], {
      env: testEnv,
      stdout: doctorIo.stdout,
      stderr: doctorIo.stderr,
    });
    assert.equal(doctorCode, 0, doctorIo.err);
    const doctorJson = JSON.parse(doctorIo.out) as { ok: boolean; checks: Array<{ id: string; status: string }> };
    assert.equal(doctorJson.ok, true);
    assert.ok(doctorJson.checks.some(c => c.id === 'mcp-current' && c.status === 'ok'));

    // 验证 fetchGitHubRelease 在前一个 Token 返回 404 时自动降级到下一个候选 Token
    const seenAuths: string[] = [];
    const fallbackRes = await fetchGitHubRelease({
      repo: '5102a/AgentAutomationPlatform',
      version: 'v1.0.2',
      apiBaseUrl: 'https://mock.github.local',
      env: {
        ...testEnv,
        AAP_GITHUB_TOKEN: 'bad-pat-token',
        GITHUB_TOKEN: 'good-oauth-token',
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
        const href = String(url);
        if (href.includes('/commits/')) return Response.json({ sha: v2.manifest.gitSha });
        if (href.includes('/releases/tags/')) {
          seenAuths.push(auth);
          if (auth === 'Bearer bad-pat-token') {
            return new Response('Not Found', { status: 404 });
          }
          return new Response(JSON.stringify({
            tag_name: 'v1.0.2',
            assets: [{ name: 'release-manifest.json', url: 'https://mock.github.local/m.json', browser_download_url: 'https://mock.github.local/m.json' }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify(v2.manifest), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(fallbackRes.manifest.release, 'v1.0.2');
    assert.equal(fallbackRes.token, 'good-oauth-token');
    assert.deepEqual(seenAuths, ['Bearer bad-pat-token', 'Bearer good-oauth-token']);

    // 验证 aap trace list / analyze --source browser --json 可读取统一 ts + elapsedMs + errorSummary 契约
    const browserTracesDir = join(browserConfigDir, 'browser-recovery', 'traces');
    await mkdir(browserTracesDir, { recursive: true });
    const traceBaseMs = Date.now();
    await writeFile(join(browserTracesDir, 'index.jsonl'), [
      'null', '[]', '"invalid record"', '{',
      JSON.stringify({
        traceId: 'tr_demo_001',
        tool: 'browser_task',
        ok: true,
        elapsedMs: 1200,
        ts: new Date(traceBaseMs).toISOString(),
      }),
      JSON.stringify({
        traceId: 'tr_demo_002',
        tool: 'browser_extract',
        ok: false,
        elapsedMs: 850,
        errorCode: 'BROWSER_EXTRACT_FAILED',
        errorSummary: 'Browser went outside the site registered for this session',
        ts: new Date(traceBaseMs - 1000).toISOString(),
      }),
      JSON.stringify({
        traceId: 'tr_timeout', tool: 'browser_task', ok: false, elapsedMs: 150036,
        errorCode: 'TASK_TIMEOUT_OR_CANCELLED',
        errorSummary: 'Browser task cancelled or timed out (budget 150s, complexity=explicit)',
        ts: new Date(traceBaseMs - 2000).toISOString(),
      }),
    ].join('\n') + '\n');
    const traceIo = capture();
    const traceCode = await runCli(['trace', 'list', '--source', 'browser', '--json'], {
      env: testEnv,
      stdout: traceIo.stdout,
      stderr: traceIo.stderr,
    });
    assert.equal(traceCode, 0, traceIo.err);
    const traceJson = JSON.parse(traceIo.out) as { total: number; traces: Array<{ traceId: string; domain: string; tool: string; recordedAt: string }> };
    assert.equal(traceJson.total, 3);
    assert.ok(traceJson.traces.every(t => t.recordedAt.length > 0));
    assert.ok(traceJson.traces.some(t => t.traceId === 'tr_demo_001' && t.domain === 'browser' && t.tool === 'browser_task'));

    const analyzeIo = capture();
    const analyzeCode = await runCli(['trace', 'analyze', '--source', 'browser', '--days', '7', '--json'], {
      env: testEnv,
      stdout: analyzeIo.stdout,
      stderr: analyzeIo.stderr,
    });
    assert.equal(analyzeCode, 0, analyzeIo.err);
    const analyzeJson = JSON.parse(analyzeIo.out) as { totalTraces: number; succeeded: number; failed: number; failureClusters: Array<{ category: string; sampleError: string }>; suggestedCommands: string[] };
    assert.equal(analyzeJson.totalTraces, 3);
    assert.equal(analyzeJson.succeeded, 1);
    assert.equal(analyzeJson.failed, 2);
    assert.ok(analyzeJson.failureClusters.some(c => /BROWSER_EXTRACT_FAILED.*outside the site/.test(c.sampleError)));
    assert.equal(analyzeJson.failureClusters.find(c => c.sampleError.startsWith('TASK_TIMEOUT_OR_CANCELLED'))?.category, 'timeout');
    assert.deepEqual(analyzeJson.suggestedCommands, ['aap trace show tr_demo_002 --tree --json']);
  } finally {
    ghServer.close();
    nativeServer.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('triggerExtensionReloads：headless provider 走无头重启而非 POST /reload，桌面 provider 仍走 /reload', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-headless-reload-'));
  const browserConfigFile = join(workDir, 'local.json');
  const token = 'b'.repeat(64);
  const instance = '22222222-3333-4444-5555-666666666666';
  const fetchedUrls: string[] = [];
  const restarted: string[] = [];

  await writeFile(browserConfigFile, JSON.stringify({
    browserProviders: [
      { name: 'devbox-headless', enabled: true, transport: 'stagehand-native', headless: true },
      { name: 'desktop-chrome', enabled: true, transport: 'stagehand-native' },
    ],
  }));
  await writeFile(join(workDir, 'stagehand-native-desktop-chrome.json'), JSON.stringify({ version: 1, instance, token }));
  await writeFile(join(workDir, 'stagehand-native-desktop-chrome.endpoint.json'), JSON.stringify({ instance, port: 19999 }));

  try {
    const results = await triggerExtensionReloads(
      { ...process.env, AAP_BROWSER_TASK_CONFIG: browserConfigFile },
      (async (url: string | URL | Request) => {
        fetchedUrls.push(String(url));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      {
        restartHeadless: async provider => {
          restarted.push(provider);
        },
      },
    );
    assert.deepEqual(restarted, ['devbox-headless']);
    assert.deepEqual(fetchedUrls, ['http://127.0.0.1:19999/reload']);
    assert.deepEqual(results, [
      { provider: 'devbox-headless', reloaded: true, method: 'headless-restart' },
      { provider: 'desktop-chrome', reloaded: true, method: 'reload' },
    ]);

    // 验证不传自定义 restartHeadless 时，会把 --skip-register / --force-reload-extension 与 AAP_UPDATE_HOME 传给 headless-profile.mjs
    const fakeUpdateHome = join(workDir, 'fake-updates');
    const fakeHeadlessDir = join(fakeUpdateHome, 'current', 'mcp', 'browser_task');
    const recordedFile = join(workDir, 'headless-invoked.json');
    await mkdir(fakeHeadlessDir, { recursive: true });
    await writeFile(join(fakeHeadlessDir, 'headless-profile.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(recordedFile)}, JSON.stringify({ argv: process.argv.slice(2), updateHome: process.env.AAP_UPDATE_HOME, config: process.env.AAP_BROWSER_TASK_CONFIG }));`,
      'console.log(JSON.stringify({ ok: true }));',
      '',
    ].join('\n'));
    const scriptResults = await triggerExtensionReloads(
      { ...process.env, AAP_BROWSER_TASK_CONFIG: browserConfigFile },
      (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
      { updateHome: fakeUpdateHome, skipRegister: true, forceReloadExtension: true },
    );
    assert.equal(scriptResults.find(r => r.provider === 'devbox-headless')?.reloaded, true);
    const invoked = JSON.parse(await readFile(recordedFile, 'utf8')) as { argv: string[]; updateHome: string; config: string };
    assert.deepEqual(invoked.argv, ['restart', 'devbox-headless', '--skip-register', '--force-reload-extension', '--json']);
    assert.equal(invoked.updateHome, resolve(fakeUpdateHome));
    assert.equal(invoked.config, browserConfigFile);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Windows aap.cmd 垫片在运行期间被就地覆写时不会偏移续读或重复执行，且正确透传退出码', {
  skip: process.platform !== 'win32' ? 'Windows-only cmd.exe self-overwrite regression test' : false,
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-cmd-self-overwrite-'));
  const updateHome = join(workDir, 'updates');
  const snapshotDir = join(workDir, 'snapshot');
  const entryDir = join(snapshotDir, 'platform', 'dist', 'cli');
  const markerFile = join(workDir, 'runs.txt');
  await mkdir(entryDir, { recursive: true });

  // 模拟一个会就地改写正在运行的 aap.cmd（改变长度并插入干扰行）且支持指定退出码的 CLI 入口
  await writeFile(join(entryDir, 'index.js'), [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "const [cmdPath, marker, exitCodeRaw] = process.argv.slice(2);",
    "appendFileSync(marker, 'run\\n');",
    "writeFileSync(cmdPath, ['@echo off', 'rem ' + 'X'.repeat(300), 'echo SHOULD_NOT_RUN', ''].join('\\r\\n'));",
    "process.exit(Number(exitCodeRaw || '0'));",
    '',
  ].join('\n'));

  try {
    const { cliBinPath } = await switchPlatformAndInstallShim(updateHome, snapshotDir);
    const cmdExe = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    const okRun = await execFileAsync(cmdExe, ['/d', '/c', cliBinPath, cliBinPath, markerFile, '0'], {
      cwd: workDir,
      windowsHide: true,
    });
    assert.equal(okRun.stderr.trim(), '');
    assert.doesNotMatch(okRun.stdout, /SHOULD_NOT_RUN/);
    const runsAfterOk = (await readFile(markerFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(runsAfterOk.length, 1);

    // 恢复垫片并验证非 0 退出码透传
    await switchPlatformAndInstallShim(updateHome, snapshotDir);
    await assert.rejects(
      () => execFileAsync(cmdExe, ['/d', '/c', cliBinPath, cliBinPath, markerFile, '7'], {
        cwd: workDir,
        windowsHide: true,
      }),
      (err: unknown) => {
        const e = err as { code?: number; stderr?: string };
        assert.equal(e.code, 7);
        assert.equal((e.stderr ?? '').trim(), '');
        return true;
      },
    );
    const runsAfterFail = (await readFile(markerFile, 'utf8')).trim().split(/\r?\n/);
    assert.equal(runsAfterFail.length, 2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('local 热更新：--only mcp,extension 无需 dist/ 且同版本重复热切自动生成不可变新快照生效', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-local-hotupdate-'));
  const fakeRepo = join(workDir, 'repo');
  const updateHome = join(workDir, 'updates');
  const browserConfigFile = join(workDir, 'browser-local.json');
  try {
    // 构造一个没有 dist/ 的最小本地仓库（验证 --only mcp,extension 不强依赖 CLI 构建产物）
    await mkdir(join(fakeRepo, 'scripts'), { recursive: true });
    await mkdir(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension'), { recursive: true });
    await mkdir(join(fakeRepo, 'mcp', 'shared'), { recursive: true });
    const bundleSrc = await readFile(join(REPO_ROOT, 'scripts', 'aap-bundle.mjs'), 'utf8');
    await writeFile(join(fakeRepo, 'scripts', 'aap-bundle.mjs'), bundleSrc, 'utf8');
    await writeFile(join(fakeRepo, 'package.json'), JSON.stringify({ name: 'aap-test', version: '0.1.99' }), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'mcp.json'), JSON.stringify({
      name: 'aap_browser_use',
      version: '1.4.34',
      entry: 'aap-browser.mjs',
      platforms: [process.platform],
    }), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'aap-browser.mjs'), '// v1\n', 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-native-host.mjs'), '// host v1\n', 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-native-state.mjs'),
      await readFile(join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-native-state.mjs'), 'utf8'), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'),
      await readFile(join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'), 'utf8'), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension', 'worker.js'), '// ext v1\n', 'utf8');
    await writeFile(browserConfigFile, JSON.stringify({ browserProviders: [] }), 'utf8');

    const env = {
      ...process.env,
      AAP_DATA_DIR: workDir,
      AAP_UPDATE_HOME: updateHome,
      AAP_BROWSER_TASK_CONFIG: browserConfigFile,
      AAP_SKIP_GLOBAL_BIN: '1',
    };

    const first = await applyUpdate({
      source: 'local',
      only: ['extension'],
      repoRoot: fakeRepo,
      updateHome,
      env,
    });
    assert.equal(first.ok, true);
    assert.equal(first.release, 'v0.1.99');
    assert.equal(await readFile(join(first.extensionCurrentDir, 'worker.js'), 'utf8'), '// ext v1\n');

    // 修改扩展代码但不改根 package.json 版本号，再次执行 --source local，必须派生新的本地快照并生效 v2
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension', 'worker.js'), '// ext v2\n', 'utf8');
    const second = await applyUpdate({
      source: 'local',
      only: ['extension'],
      repoRoot: fakeRepo,
      updateHome,
      env,
    });
    assert.equal(second.ok, true);
    assert.match(second.release, /^v0\.1\.99-local\.\d+$/);
    assert.notEqual(second.snapshotDir, first.snapshotDir);
    assert.equal(await readFile(join(second.extensionCurrentDir, 'worker.js'), 'utf8'), '// ext v2\n');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('pruneOldSnapshots keeps newest snapshots plus protected releases and ignores staging dirs', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-prune-snaps-'));
  try {
    const snaps = join(workDir, 'snapshots');
    await mkdir(snaps, { recursive: true });
    const names = ['v0.1.1', 'v0.1.2', 'v0.1.3', 'v0.1.4', 'v0.1.5', '.staging-v0.1.6'];
    const base = Date.now() - 10_000;
    for (let i = 0; i < names.length; i += 1) {
      const dir = join(snaps, names[i]!);
      await mkdir(dir, { recursive: true });
      const ts = new Date(base + i * 1000);
      await utimes(dir, ts, ts);
    }
    const removed = await pruneOldSnapshots(workDir, { keep: 2, preserve: ['v0.1.1'] });
    assert.deepEqual([...removed].sort(), ['v0.1.2', 'v0.1.3']);
    const remaining = (await readdir(snaps)).sort();
    assert.deepEqual(remaining, ['.staging-v0.1.6', 'v0.1.1', 'v0.1.4', 'v0.1.5']);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('rollbackUpdate 拦截路径穿越版本名，且 --only 局部更新继承未选组件版本', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-update-sec-'));
  const updateHome = join(workDir, 'updates');
  const fakeRepo = join(workDir, 'repo');
  const browserConfigFile = join(workDir, 'browser-local.json');
  try {
    for (const badTarget of ['../escape', '..\\escape', '..', '.', 'a/b', 'v1;rm']) {
      await assert.rejects(
        () => rollbackUpdate({ toRelease: badTarget, updateHome }),
        /非法的回滚目标版本名/,
      );
    }

    // 验证 --only extension 不会覆写已保存的 cli / mcp 版本，且不降级高版本 schemaVersion
    await mkdir(join(fakeRepo, 'scripts'), { recursive: true });
    await mkdir(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension'), { recursive: true });
    await mkdir(join(fakeRepo, 'mcp', 'shared'), { recursive: true });
    await writeFile(join(fakeRepo, 'scripts', 'aap-bundle.mjs'), await readFile(join(REPO_ROOT, 'scripts', 'aap-bundle.mjs'), 'utf8'), 'utf8');
    await writeFile(join(fakeRepo, 'package.json'), JSON.stringify({ name: 'aap-test', version: '0.2.0' }), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'mcp.json'), JSON.stringify({ name: 'aap_browser_use', version: '1.9.9', entry: 'aap-browser.mjs', platforms: [process.platform] }), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'aap-browser.mjs'), '// ok\n', 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-native-host.mjs'), '// ok\n', 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-native-state.mjs'), await readFile(join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-native-state.mjs'), 'utf8'), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'), await readFile(join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'), 'utf8'), 'utf8');
    await writeFile(join(fakeRepo, 'mcp', 'browser_task', 'stagehand-extension', 'worker.js'), '// ext\n', 'utf8');
    await writeFile(browserConfigFile, JSON.stringify({ browserProviders: [] }), 'utf8');

    // 预置一个 schemaVersion: 2（minReaderVersion: 1）的既有 state.json
    await mkdir(updateHome, { recursive: true });
    await writeFile(join(updateHome, 'state.json'), JSON.stringify({
      schemaVersion: 2,
      minReaderVersion: 1,
      futureField: 'keep-me',
      current: {
        release: 'v0.1.50',
        gitSha: '1'.repeat(40),
        source: 'local',
        updatedAt: new Date().toISOString(),
        snapshotDir: join(updateHome, 'snapshots', 'v0.1.50'),
        components: { cli: '0.1.50', mcp: { aap_browser_use: '1.1.0' }, extension: { stagehand: '0.1.0' }, skill: { aap: '0.1.0' }, nativeHostSha256: 'abc' },
      },
    }), 'utf8');

    const env = { ...process.env, AAP_DATA_DIR: workDir, AAP_UPDATE_HOME: updateHome, AAP_BROWSER_TASK_CONFIG: browserConfigFile, AAP_SKIP_GLOBAL_BIN: '1' };
    await applyUpdate({ source: 'local', only: ['extension'], repoRoot: fakeRepo, updateHome, env });
    const nextState = JSON.parse(await readFile(join(updateHome, 'state.json'), 'utf8')) as {
      schemaVersion: number;
      futureField: string;
      current: { components: { cli: string; mcp: Record<string, string>; nativeHostSha256: string } };
    };
    assert.equal(nextState.schemaVersion, 2);
    assert.equal(nextState.futureField, 'keep-me');
    assert.equal(nextState.current.components.cli, '0.1.50');
    assert.equal(nextState.current.components.mcp.aap_browser_use, '1.1.0');
    assert.equal(nextState.current.components.nativeHostSha256, 'abc');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Wave 4 corner-case audit: pruneOldSnapshots protects live pointers, doctor --fix --dry-run is read-only, packBundle works under /test/ path, clients.mjs TOML multiline & isolation', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'aap-wave4-audit-'));
  try {
    // 1. pruneOldSnapshots must protect snapshot referenced by live current/platform even beyond keep
    const uh = join(workDir, 'uh');
    const snaps = join(uh, 'snapshots');
    await mkdir(join(snaps, 'v0.1.0', 'platform'), { recursive: true });
    await mkdir(join(snaps, 'v0.1.1'), { recursive: true });
    await mkdir(join(snaps, 'v0.1.2'), { recursive: true });
    await mkdir(join(uh, 'current'), { recursive: true });
    const base = Date.now() - 20_000;
    for (const [i, n] of ['v0.1.0', 'v0.1.1', 'v0.1.2'].entries()) {
      const ts = new Date(base + i * 2000);
      await utimes(join(snaps, n), ts, ts);
    }
    await symlink(join(snaps, 'v0.1.0', 'platform'), join(uh, 'current', 'platform'), process.platform === 'win32' ? 'junction' : 'dir');
    const removed = await pruneOldSnapshots(uh, { keep: 1 });
    assert.deepEqual([...removed], ['v0.1.1']);
    assert.ok((await readdir(snaps)).includes('v0.1.0'), 'live current/platform target snapshot must never be pruned');

    // 2. packBundle filters relative paths so a parent directory named "test" never empties tarballs
    const nestedRepo = join(workDir, 'test', 'my-repo');
    await mkdir(join(nestedRepo, 'dist', 'cli'), { recursive: true });
    await mkdir(join(nestedRepo, 'mcp', 'shared'), { recursive: true });
    await mkdir(join(nestedRepo, 'mcp', 'browser_task', 'stagehand-extension'), { recursive: true });
    await mkdir(join(nestedRepo, 'scripts'), { recursive: true });
    await writeFile(join(nestedRepo, 'package.json'), JSON.stringify({ name: 'aap-nested', version: '0.3.0' }), 'utf8');
    await writeFile(join(nestedRepo, 'dist', 'cli', 'index.js'), '// cli\n', 'utf8');
    await writeFile(join(nestedRepo, 'scripts', 'windows.pyw'), '# pyw\n', 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'hub.mjs'), '// hub\n', 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'shared', 'aap-paths.mjs'), '// shared\n', 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'browser_task', 'mcp.json'), JSON.stringify({ name: 'aap_browser_use', version: '1.0.0', entry: 'aap-browser.mjs' }), 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'browser_task', 'aap-browser.mjs'), '// mcp\n', 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'browser_task', 'stagehand-native-host.mjs'), '// host\n', 'utf8');
    await writeFile(join(nestedRepo, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'), await readFile(join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension', 'manifest.json'), 'utf8'), 'utf8');
    const bundleMod = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'aap-bundle.mjs')).href) as {
      packBundle(opts: { root: string; outDir: string }): Promise<{ manifest: { components: { cli: { bytes: number }; mcp: Record<string, { bytes: number }> } } }>;
    };
    const packed = await bundleMod.packBundle({ root: nestedRepo, outDir: join(workDir, 'out') });
    assert.ok(packed.manifest.components.cli.bytes > 100);
    assert.ok(packed.manifest.components.mcp.aap_browser_use!.bytes > 100);

    // 3. mcp/clients.mjs supports single-quoted TOML, inline comments, multiline args, and error isolation
    const clientsMod = await import(pathToFileURL(join(REPO_ROOT, 'mcp', 'clients.mjs')).href) as {
      renderClient(target: { client: string; file: string; format: string }, before: string | null, servers: unknown[]): string;
      installClients(targets: Array<{ client: string; file: string; format: string }>, servers: unknown[], opts?: { isolateErrors?: boolean }): Promise<Array<{ client: string; status: string }>>;
    };
    const tomlBefore = [
      "[mcp_servers.aap]",
      "command = 'C:\\Python\\pythonw.exe' # inline comment",
      "args = [",
      "  'C:\\old\\mcp\\stdio.pyw',",
      "  'C:\\old\\node.exe',",
      "  'C:\\old\\mcp\\supervisor.mjs',",
      "  'aap',",
      "  'C:\\old\\mcp\\hub.mjs',",
      "]",
      "tool_timeout_sec = 130",
      "",
    ].join('\n');
    const renderedToml = clientsMod.renderClient(
      { client: 'codex', file: join(workDir, 'config.toml'), format: 'toml' },
      tomlBefore,
      [{ name: 'aap', entry: 'C:\\new\\mcp\\hub.mjs', spec: { command: 'C:\\Py\\pythonw.exe', args: ['C:\\new\\mcp\\stdio.pyw', 'C:\\new\\node.exe', 'C:\\new\\mcp\\supervisor.mjs', 'aap', 'C:\\new\\mcp\\hub.mjs'] } }],
    );
    assert.ok(renderedToml.includes('C:\\\\new\\\\mcp\\\\hub.mjs'));
    assert.equal(renderedToml.includes('C:\\old\\mcp\\hub.mjs'), false, 'multiline args remainder must be cleanly replaced');
    assert.ok(renderedToml.includes('tool_timeout_sec = 130'));

    const brokenJson = join(workDir, 'broken.json');
    const goodJson = join(workDir, 'good.json');
    await writeFile(brokenJson, '{ invalid json', 'utf8');
    await writeFile(goodJson, '{}', 'utf8');
    const receipts = await clientsMod.installClients(
      [
        { client: 'pi', file: brokenJson, format: 'json' },
        { client: 'claude', file: goodJson, format: 'json' },
      ],
      [{ name: 'aap', entry: '/mcp/hub.mjs', spec: { command: 'node', args: ['/mcp/supervisor.mjs', 'aap', '/mcp/hub.mjs'] } }],
      { isolateErrors: true },
    );
    assert.equal(receipts.find(r => r.client === 'pi')?.status, 'error');
    assert.equal(receipts.find(r => r.client === 'claude')?.status, 'installed');

    // 4. aap doctor --fix --dry-run must NOT mutate files or run fixes
    const docIo = capture();
    const docCode = await runCli(['doctor', '--fix', '--dry-run', '--json'], {
      stdout: docIo.stdout,
      stderr: docIo.stderr,
      env: { ...process.env, AAP_DATA_DIR: join(workDir, 'doc-data'), AAP_UPDATE_HOME: join(workDir, 'doc-uh') },
    });
    assert.equal(docCode, 0);
    const docParsed = JSON.parse(docIo.out) as { fixed: string[] };
    assert.equal(docParsed.fixed.length, 0);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});




test('release identity binds requested tag, returned tag and source commit', async () => {
  const tag = 'v2.0.0';
  const sha = 'a'.repeat(40);
  const query = (requested: string, returned: string, release: string, commit: string) => fetchGitHubRelease({
    repo: 'example/aap', version: requested, apiBaseUrl: 'https://fixture.invalid',
    env: { AAP_GITHUB_TOKEN: 'fixture' },
    fetchImpl: async url => {
      if (String(url).includes('/commits/')) return Response.json({ sha });
      if (String(url).includes('/releases/')) return Response.json({ tag_name: returned,
        assets: [{ name: 'release-manifest.json', url: 'https://fixture.invalid/manifest' }] });
      return Response.json({ schemaVersion: 1, components: {}, release, gitSha: commit });
    },
  });
  await assert.rejects(query('v1.0.0', tag, tag, sha), /标签/);
  await assert.rejects(query(tag, tag, 'v1.0.0', sha), /标签/);
  await assert.rejects(query(tag, tag, tag, 'b'.repeat(40)), /提交/);
});

test('isolated candidates reject conflicts, recover interrupted activation and verify rollback contents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aap-candidates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const updateHome = join(root, 'updates');
  const browser = join(root, 'local.json');
  const env = { ...process.env, AAP_DATA_DIR: root, AAP_UPDATE_HOME: updateHome, AAP_SKIP_GLOBAL_BIN: '1',
    AAP_BROWSER_TASK_CONFIG: browser };
  const config = JSON.stringify({ browserProviders: [], sentinel: 'preserve' });
  await writeFile(browser, config);
  const { packBundle } = await import('../scripts/aap-bundle.mjs');
  const candidate = async (release: string, version: string, message: string) => {
    const repo = join(root, release);
    const outDir = join(repo, 'bundle');
    const extension = join(repo, 'mcp', 'browser_task', 'stagehand-extension');
    await mkdir(extension, { recursive: true });
    await mkdir(join(repo, 'dist', 'cli'), { recursive: true });
    await mkdir(join(repo, 'mcp', 'shared'), { recursive: true });
    await mkdir(join(repo, 'scripts'));
    await writeFile(join(repo, 'scripts', 'windows.pyw'), '# fixture');
    await writeFile(join(repo, 'package.json'), JSON.stringify({ version }));
    await writeFile(join(repo, 'dist', 'cli', 'index.js'), 'console.log(' + JSON.stringify(message) + ')');
    await writeFile(join(repo, 'mcp', 'browser_task', 'stagehand-native-host.mjs'), '// fixture');
    await writeFile(join(extension, 'manifest.json'), await readFile(join(REPO_ROOT, 'mcp/browser_task/stagehand-extension/manifest.json')));
    const { manifestPath } = await packBundle({ root: repo, outDir, releaseTag: release, gitSha: 'c'.repeat(40) });
    return { manifestPath, env, only: ['cli'] as const };
  };
  const a = await candidate('v2.0.0', '1.0.0', 'A');
  const b = await candidate('v2.1.0', '1.1.0', 'B');
  const conflict = await candidate('v2.0.1', '1.0.0', 'conflict');
  await assert.rejects(applyUpdate({ ...a, only: ['native-host'] }), /Native Host/);
  const first = await applyUpdate(a);
  const entry = join(updateHome, 'current', 'platform', 'dist', 'cli', 'index.js');
  const call = async () => (await execFileAsync(process.execPath, [entry], { windowsHide: true, env })).stdout.trim();
  const state = () => readFile(join(updateHome, 'state.json'), 'utf8');
  let active = await state();
  assert.equal(await call(), 'A');
  assert.equal(first.plan[0]?.toVersion, '1.0.0');
  assert.deepEqual((await applyUpdate(a)).applied, []);
  assert.equal(await state(), active);
  await assert.rejects(applyUpdate(conflict), /同版/);
  await assert.rejects(applyUpdate({ ...a, version: 'v9.0.0' }), /标签/);

  await rm(first.cliBinPath!);
  await applyUpdate(a);
  assert.ok((await readFile(first.cliBinPath!, 'utf8')).includes('index.js'));
  await writeFile(first.cliBinPath!, 'truncated');
  await applyUpdate(a);
  assert.match(await readFile(first.cliBinPath!, 'utf8'), /index\.js/);
  const intermediate = await candidate('v2.0.2', '1.0.1', 'unused');
  await applyUpdate({ ...intermediate, only: ['extension'] });
  await assert.rejects(applyUpdate(conflict), /同版/);
  await applyUpdate(b);
  await rollbackUpdate({ env });
  assert.equal(await call(), 'A');
  assert.equal(JSON.parse(await state()).current.release, 'v2.0.2');
  await applyUpdate(a);

  active = await state();
  // The pointer switches before the shim is inspected. Inject a failure at that boundary.
  const shim = first.cliBinPath!;
  const shimBody = await readFile(shim);
  await rm(shim);
  await mkdir(shim);
  await assert.rejects(applyUpdate(b));
  assert.equal(await realpath(join(updateHome, 'current', 'platform')), await realpath(join(first.snapshotDir, 'platform')));
  assert.equal(await state(), active);
  assert.equal(await readFile(browser, 'utf8'), config);
  assert.equal(await call(), 'A');
  await rm(shim, { recursive: true });
  await writeFile(shim, shimBody, { mode: 0o755 });
  // Simulate process death after switching the fixed pointer, before committing state.json.
  const crash = [
    "import { checkpoint } from " + JSON.stringify(new URL('../mcp/shared/update-snapshot.mjs', import.meta.url).href),
    "import { switchPlatformAndInstallShim } from " + JSON.stringify(new URL('../src/cli/update-engine.ts', import.meta.url).href),
    "const [home, snap] = process.argv.slice(1)",
    "await checkpoint(home, {}, new Set(['cli']))",
    "await switchPlatformAndInstallShim(home, snap)",
    "process.exit(73)",
  ].join(';\n');
  await assert.rejects(execFileAsync(process.execPath, ['--input-type=module', '-e', crash, updateHome,
    join(updateHome, 'snapshots', 'v2.1.0')], { windowsHide: true, env }), { code: 73 });
  assert.equal(await call(), 'B');
  assert.equal(await state(), active);
  assert.deepEqual((await applyUpdate(a)).applied, []);
  assert.equal(await call(), 'A');
  assert.equal(await state(), active);
  assert.equal(await readFile(browser, 'utf8'), config);
  assert.ok(!(await readdir(updateHome)).includes('.activation'));

  await applyUpdate(b);
  assert.equal(await call(), 'B');
  await rollbackUpdate({ env });
  assert.equal(await call(), 'A');
  await rollbackUpdate({ env });
  await rollbackUpdate({ env, toRelease: 'v2.0.2' });
  assert.equal(await call(), 'A');
  assert.equal(JSON.parse(await state()).current.sources.cli, 'v2.0.0');
  await rollbackUpdate({ env });
  const oldEntry = join(first.snapshotDir, 'platform', 'dist', 'cli', 'index.js');
  const oldContent = await readFile(oldEntry);
  await writeFile(oldEntry, 'corrupt');
  await assert.rejects(rollbackUpdate({ env }), /快照/);
  assert.equal(await call(), 'B');
  assert.equal(await readFile(browser, 'utf8'), config);
  assert.equal((await readdir(join(updateHome, 'snapshots'))).some(name => name.startsWith('.staging-')), false);
  await writeFile(oldEntry, oldContent);
  const partial = { ...env, AAP_UPDATE_HOME: join(root, 'partial') };
  await applyUpdate({ ...a, env: partial, only: ['extension'] });
  await applyUpdate({ ...b, env: partial });
  await assert.rejects(rollbackUpdate({ env: partial }), /缺少.*cli/);
  assert.equal((await collectLocalVersions({ env: partial })).activeUpdate?.release, 'v2.1.0');

  // Exercise an existing registration with a fixture setup script, never the system host.
  const fakeMcp = join(updateHome, 'current', 'mcp', 'browser_task');
  const launcher = join(root, 'stagehand-native-host');
  await mkdir(fakeMcp, { recursive: true });
  await mkdir(launcher, { recursive: true });
  await writeFile(join(launcher, 'launcher.txt'), fakeMcp);
  await writeFile(join(fakeMcp, 'stagehand-native-host.mjs'), '// fixture');
  const setup = join(fakeMcp, 'setup-stagehand-native.mjs');
  await writeFile(setup, 'process.exit(9)');
  const host = { ...b, only: ['native-host'] as const, force: true };
  await assert.rejects(applyUpdate(host), /外部注册未完成/);
  assert.equal(JSON.parse(await state()).current.components.nativeHostSha256, '');
  await writeFile(setup, 'process.exit(0)');
  const retry = await applyUpdate({ ...host, force: false });
  assert.match(retry.applied[0]!, /^native-host@/);
  assert.deepEqual((await applyUpdate({ ...host, force: false })).applied, []);
  await writeFile(setup, 'process.exit(9)');
  await assert.rejects(rollbackUpdate({ env }), /注册未完成/);
  assert.equal(JSON.parse(await state()).current.components.nativeHostSha256, '');
  assert.equal(await call(), 'A');
});
