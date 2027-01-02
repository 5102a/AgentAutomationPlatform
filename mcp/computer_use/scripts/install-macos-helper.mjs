#!/usr/bin/env node
/**
 * 安装 macOS 原生桌面助手（AAP Desktop Helper.app）：
 * 1. 优先使用随包预编译二进制 mcp/computer_use/bin/darwin-<arch>/aap-desktop-helper；
 * 2. 其次使用本机 cargo 构建 mcp/computer_use/helper/target/release/aap-desktop-helper；
 * 3. 通过 scripts/bundle-macos-app.mjs 封装并签名到 ~/Applications/AAP Desktop Helper.app。
 * 构建/查找/签名失败全部显式抛错并给出可操作修复提示，不静默吞错。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DESKTOP_HELPER_BIN,
  executableFile,
  macosHelperAppBinary,
  macosHelperAppDir,
} from '../../shared/desktop-helper.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function findCargo(env, home) {
  const dirs = String(env.PATH ?? '').split(path.delimiter).map(value => value.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
  const cargoHome = env.CARGO_HOME?.trim() || path.join(home, '.cargo');
  dirs.push(path.join(cargoHome, 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, 'cargo');
    if (path.isAbsolute(candidate) && await executableFile(candidate)) return candidate;
  }
  return null;
}

export async function installMacosHelper({ computerDir = SCRIPT_ROOT, home = homedir(), env = process.env, force = false } = {}) {
  if (process.platform !== 'darwin') throw new Error('AAP Desktop Helper.app 仅可在 macOS 上安装。');
  const manifest = JSON.parse(await readFile(path.join(computerDir, 'mcp.json'), 'utf8'));
  const prebuilt = path.join(computerDir, 'bin', `darwin-${process.arch}`, DESKTOP_HELPER_BIN);
  const releaseBin = path.join(computerDir, 'helper', 'target', 'release', DESKTOP_HELPER_BIN);
  const prebuiltOk = await executableFile(prebuilt);
  const releaseOk = await executableFile(releaseBin);
  const preferred = env.AAP_MACOS_HELPER_SOURCE?.trim();
  let sourceBin;
  let source;
  if (preferred === 'release' && releaseOk) {
    sourceBin = releaseBin;
    source = 'local-build';
  } else if (preferred === 'prebuilt' && prebuiltOk) {
    sourceBin = prebuilt;
    source = 'prebuilt';
  } else if (prebuiltOk && releaseOk) {
    const [prebuiltInfo, releaseInfo] = await Promise.all([stat(prebuilt), stat(releaseBin)]);
    sourceBin = releaseInfo.mtimeMs > prebuiltInfo.mtimeMs ? releaseBin : prebuilt;
    source = sourceBin === releaseBin ? 'local-build' : 'prebuilt';
  } else if (prebuiltOk) {
    sourceBin = prebuilt;
    source = 'prebuilt';
  } else if (releaseOk) {
    sourceBin = releaseBin;
    source = 'local-build';
  } else {
    const cargo = await findCargo(env, home);
    if (!cargo) {
      throw new Error(
        `未找到 cargo，且没有可用的预编译 macOS helper（已查找 ${prebuilt} 与 ${releaseBin}）。`
        + '修复：安装 Rust 工具链（https://rustup.rs 或 brew install rust）后重试；'
        + '或使用包含预编译 helper 的正式发布包执行 aap update --client all；或按上述路径手动放置可执行二进制。',
      );
    }
    const helperDir = path.join(computerDir, 'helper');
    try {
      await execFileAsync(cargo, ['build', '--release', '--locked', '--manifest-path', path.join(helperDir, 'Cargo.toml')], {
        cwd: helperDir,
        env,
        windowsHide: true,
        timeout: 300000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      const detail = String(error?.stderr || error?.message || error).trim().slice(-1200);
      throw new Error(
        `cargo build --release 构建 macOS helper 失败：${detail}\n`
        + '修复：确认 Xcode 命令行工具（xcode-select --install）与 Rust 工具链可用后重试，或改用包含预编译 helper 的正式发布包。',
      );
    }
    if (!await executableFile(releaseBin)) throw new Error(`cargo build 完成但未找到产物：${releaseBin}`);
    sourceBin = releaseBin;
    source = 'local-build';
  }

  const appPath = macosHelperAppDir(home);
  const binaryPath = macosHelperAppBinary(home, DESKTOP_HELPER_BIN);
  const sourceSha = await sha256File(sourceBin);
  const plist = await readFile(path.join(appPath, 'Contents', 'Info.plist'), 'utf8').catch(() => '');
  const appVersion = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  const appInfo = await stat(binaryPath).catch(() => null);
  const sourceInfo = await stat(sourceBin);
  // codesign 会改写二进制字节，不能比较签名后的哈希；用版本号 + 源产物时间判断是否需要重新封装。
  if (!force && appVersion === String(manifest.version) && appInfo?.isFile() && appInfo.mtimeMs >= sourceInfo.mtimeMs && await executableFile(binaryPath)) {
    return { ok: true, changed: false, source: 'existing', appPath, binaryPath, version: manifest.version, sha256: sourceSha };
  }

  const bundler = path.join(computerDir, 'scripts', 'bundle-macos-app.mjs');
  await mkdir(path.dirname(appPath), { recursive: true });
  try {
    await execFileAsync(process.execPath, [bundler], {
      cwd: computerDir,
      env: {
        ...env,
        AAP_COMPUTER_HELPER_BIN: sourceBin,
        AAP_MACOS_APP_OUT_DIR: path.dirname(appPath),
      },
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().slice(-1200);
    throw new Error(
      `封装/签名 AAP Desktop Helper.app 失败：${detail}\n`
      + '修复：确认 /usr/bin/codesign 可用，或通过 AAP_MACOS_SIGN_IDENTITY 指定有效签名身份后重试。',
    );
  }
  if (!await executableFile(binaryPath)) throw new Error(`App Bundle 生成后未找到可执行入口：${binaryPath}`);
  return { ok: true, changed: true, source, appPath, binaryPath, version: manifest.version, sha256: sourceSha };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await installMacosHelper({ force: process.argv.includes('--force'), env: process.env });
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`✅ ${result.changed ? '已安装' : '已就绪'}: ${result.appPath}`);
      console.log(`   二进制: ${result.binaryPath}`);
      console.log(`   来源: ${result.source}${result.version ? ` · 版本 ${result.version}` : ''}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
