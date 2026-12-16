#!/usr/bin/env node
/**
 * AAP 跨平台源码一键引导脚本（纯 node:* 零外部依赖）。
 *
 * 用法：
 *   pnpm run setup
 *   node scripts/setup.mjs [--client claude|cursor|codex|vscode|claude-desktop|windsurf|antigravity|pi|omp|all|none]
 *                          [--pair-chrome] [--profile <name>] [--skip-build] [--json]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    client: 'all',
    pairChrome: false,
    profile: 'default',
    skipBuild: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--client' && argv[i + 1]) {
      opts.client = argv[++i];
    } else if (arg.startsWith('--client=')) {
      opts.client = arg.slice('--client='.length);
    } else if (arg === '--pair-chrome') {
      opts.pairChrome = true;
    } else if (arg === '--profile' && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      opts.profile = arg.slice('--profile='.length);
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log([
        'AAP Source Setup — 跨平台一键构建、本地激活与客户端注册',
        '',
        '用法：',
        '  node scripts/setup.mjs [options]',
        '',
        '选项：',
        '  --client <name|all|none>  注册 MCP 到指定客户端（默认 all；支持 claude/claude-desktop/codex/cursor/windsurf/vscode/antigravity/pi/omp）',
        '  --pair-chrome             初始化默认 Chrome Profile 并注册 Native Messaging Host',
        '  --profile <name>          配合 --pair-chrome 指定 Profile 标识（默认 default）',
        '  --skip-build              跳过 pnpm run build（仅在 dist/cli 已构建时使用）',
        '  --json                    输出 JSON 摘要',
      ].join('\n'));
      process.exit(0);
    }
  }
  return opts;
}

function checkNodeVersion() {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(n => Number.parseInt(n, 10) || 0);
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Error(`Node.js >= 22.18.0 is required (current: v${process.versions.node}).`);
  }
}

function runCommand(cmd, args, { cwd = REPO_ROOT, inherit = true, env = process.env } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  return res;
}

function resolveUpdateHome(env = process.env) {
  if (env.AAP_UPDATE_HOME?.trim()) return path.resolve(env.AAP_UPDATE_HOME.trim());
  const dataDir = env.AAP_DATA_DIR?.trim()
    ? path.resolve(env.AAP_DATA_DIR.trim())
    : path.join(homedir(), '.local', 'share', 'aap');
  return path.join(dataDir, 'updates');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const log = msg => {
    if (!opts.json) console.log(msg);
  };

  checkNodeVersion();

  const cliEntry = path.join(REPO_ROOT, 'dist', 'cli', 'index.js');
  if (!opts.skipBuild || !existsSync(cliEntry)) {
    log('[1/4] Building AAP CLI...');
    const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    if (existsSync(tscBin)) {
      const buildRes = runCommand(process.execPath, [tscBin, '--build', 'tsconfig.build.json'], { inherit: !opts.json });
      if (buildRes.status !== 0) {
        throw new Error(`TypeScript build failed: ${(buildRes.stderr || buildRes.stdout || '').trim()}`);
      }
    } else {
      const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
      const buildRes = runCommand(pnpmCmd, ['run', 'build'], { inherit: !opts.json });
      if (buildRes.status !== 0) {
        throw new Error('Build failed. Run `pnpm install --frozen-lockfile --ignore-scripts` first.');
      }
    }
  } else {
    log('[1/4] Using existing dist/cli/index.js (--skip-build).');
  }

  log('[2/4] Activating local AAP bundle & preparing MCP runtimes...');
  const updateArgs = [cliEntry, 'update', '--source', 'local', '--json'];
  if (opts.client && opts.client !== 'none') {
    updateArgs.push('--client', opts.client);
  }
  let updateRes = runCommand(process.execPath, updateArgs, { inherit: false });
  let clientRegistrationSkipped = false;
  if (updateRes.status !== 0 && opts.client === 'all' && /没有找到支持的/.test(`${updateRes.stderr || ''}${updateRes.stdout || ''}`)) {
    // 全新机器尚未安装任何受支持的 MCP 客户端时，降级为仅本地激活与准备依赖，不阻断安装
    clientRegistrationSkipped = true;
    updateRes = runCommand(process.execPath, [cliEntry, 'update', '--source', 'local', '--json'], { inherit: false });
  }
  if (updateRes.status !== 0) {
    throw new Error(`AAP local activation failed:\n${(updateRes.stderr || updateRes.stdout || '').trim()}`);
  }
  let updatePayload = null;
  try {
    updatePayload = JSON.parse((updateRes.stdout || '').trim());
  } catch {
    updatePayload = { raw: (updateRes.stdout || '').trim() };
  }

  let pairResult = null;
  if (opts.pairChrome) {
    log(`[3/4] Initializing Chrome Native Messaging Host (profile: ${opts.profile})...`);
    const updateHome = resolveUpdateHome(process.env);
    const currentNativeSetup = path.join(updateHome, 'current', 'mcp', 'browser_task', 'setup-stagehand-native.mjs');
    const setupScript = existsSync(currentNativeSetup)
      ? currentNativeSetup
      : path.join(REPO_ROOT, 'mcp', 'browser_task', 'setup-stagehand-native.mjs');
    const pairRes = runCommand(process.execPath, [setupScript, '--init', '--profile', opts.profile], { inherit: false });
    if (pairRes.status !== 0) {
      throw new Error(`Chrome Native Host setup failed:\n${(pairRes.stderr || pairRes.stdout || '').trim()}`);
    }
    pairResult = { ok: true, profile: opts.profile, output: (pairRes.stdout || '').trim() };
  } else {
    log('[3/4] Skipping Chrome Native Host pairing (pass --pair-chrome to enable real logged-in Chrome pairing).');
  }

  log('[4/4] Running AAP environment doctor...');
  const doctorRes = runCommand(process.execPath, [cliEntry, 'doctor', '--json'], { inherit: false });
  let doctorPayload = null;
  try {
    doctorPayload = JSON.parse((doctorRes.stdout || '').trim());
  } catch {
    doctorPayload = { ok: doctorRes.status === 0 };
  }

  const updateHome = resolveUpdateHome(process.env);
  const binDir = path.join(updateHome, 'bin');
  const extensionDir = path.join(updateHome, 'current', 'extension', 'stagehand');
  const mcpConfigRaw = (() => {
    try {
      return JSON.parse(execFileSync(process.execPath, [cliEntry, 'mcp', 'config', 'aap'], { encoding: 'utf8', windowsHide: true }));
    } catch {
      return null;
    }
  })();

  const summary = {
    ok: true,
    binDir,
    extensionDir,
    clientRegistrationSkipped,
    update: updatePayload,
    ...(pairResult ? { chromePairing: pairResult } : {}),
    doctor: doctorPayload,
    mcpConfig: mcpConfigRaw,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log('\n✅ AAP setup complete!\n');
  console.log(`  CLI bin dir       : ${binDir}`);
  console.log(`  Chrome extension  : ${extensionDir}`);
  if (clientRegistrationSkipped) {
    console.log('  MCP clients       : No supported client config directory detected yet.');
    console.log('                      Add the following to any MCP client config, or run `aap mcp install aap --client <name>` later:');
    if (mcpConfigRaw) console.log(JSON.stringify(mcpConfigRaw, null, 2));
  }
  console.log('\nNext steps:');
  if (process.platform === 'win32') {
    console.log(`  1. Add "${binDir}" to your User PATH so \`aap\` works from any terminal.`);
  } else {
    console.log(`  1. Add to your shell profile (~/.zshrc or ~/.bashrc): export PATH="${binDir}:$PATH"`);
  }
  console.log('  2. (Optional, for L2 browser_task / desktop_task) Set ANTHROPIC_API_KEY (or configure ~/.local/share/aap/mcp/*/local.json).');
  console.log('     L0/L1 tools (browser_extract/inspect/batch, desktop_windows/inspect/act/batch, aap_recipe) work immediately with ZERO API key.');
  if (!opts.pairChrome) {
    console.log('  3. (Optional, for real logged-in Chrome profiles) Run: node scripts/setup.mjs --pair-chrome --skip-build');
    console.log(`     Then open chrome://extensions -> Developer mode -> Load unpacked -> select: ${extensionDir}`);
  } else {
    console.log(`  3. Open chrome://extensions -> enable Developer mode -> Load unpacked -> select: ${extensionDir}`);
    console.log('     The extension pairs automatically on first connection. Check aap_discover(topic="profiles") for its provider.');
  }
  if (process.platform === 'darwin') {
    console.log('  4. (Optional, for macOS Desktop Computer Use) Run: node mcp/computer_use/setup-macos.mjs --wait');
  }
}

try {
  main();
} catch (err) {
  console.error(`❌ Setup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
