// 原生桌面助手（Desktop Helper）查找与 macOS 版本/签名诊断的零依赖共享逻辑。
// CLI doctor、computer_use/platform.mjs 与安装脚本共用同一套候选顺序，保证查找口径一致。
import { execFile } from 'node:child_process';
import { access, constants, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DESKTOP_HELPER_BIN = 'aap-desktop-helper';
export const MACOS_HELPER_APP_NAME = 'AAP Desktop Helper.app';

export function macosHelperAppDir(home = homedir()) {
  return path.join(home, 'Applications', MACOS_HELPER_APP_NAME);
}

export function macosHelperAppBinary(home = homedir(), binName = DESKTOP_HELPER_BIN) {
  return path.join(macosHelperAppDir(home), 'Contents', 'MacOS', binName);
}

/**
 * 候选顺序：macOS 优先已安装的 AAP Desktop Helper.app（独立 TCC 身份），
 * 其次各 Computer MCP 目录下的预编译 bin、Rust release / debug 构建产物。
 */
export function desktopHelperCandidates({ computerDirs, platform = process.platform, arch = process.arch, home = homedir() }) {
  const binName = platform === 'win32' ? `${DESKTOP_HELPER_BIN}.exe` : DESKTOP_HELPER_BIN;
  const candidates = [];
  if (platform === 'darwin') candidates.push(macosHelperAppBinary(home, binName));
  for (const dir of computerDirs) {
    candidates.push(path.join(dir, 'bin', `${platform}-${arch}`, binName));
    if (platform === 'darwin') {
      candidates.push(path.join(dir, 'helper', 'target', 'release', binName));
      candidates.push(path.join(dir, 'helper', 'target', 'debug', binName));
    }
  }
  return [...new Set(candidates)];
}

export async function executableFile(file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  return access(file, constants.X_OK).then(() => true, () => false);
}

function parseCodesign(text) {
  const pick = key => new RegExp(`^${key}=(.+)$`, 'm').exec(text)?.[1]?.trim() ?? null;
  return {
    identifier: pick('Identifier'),
    signature: pick('Signature') ?? pick('Authority'),
    teamId: pick('TeamIdentifier'),
  };
}

export async function inspectDesktopHelper(file, platform = process.platform) {
  const result = { path: file, version: null, identifier: null, signature: null, teamId: null };
  if (platform !== 'darwin') return result;
  const suffix = `/Contents/MacOS/${DESKTOP_HELPER_BIN}`;
  if (file.endsWith(suffix)) {
    const plist = await readFile(path.join(file.slice(0, -suffix.length), 'Contents', 'Info.plist'), 'utf8').catch(() => '');
    result.version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
  }
  try {
    const { stderr } = await execFileAsync('/usr/bin/codesign', ['-dv', '--verbose=2', file], { windowsHide: true, timeout: 5000 });
    Object.assign(result, parseCodesign(String(stderr ?? '')));
  } catch (error) {
    Object.assign(result, parseCodesign(String(error?.stderr ?? '')));
  }
  return result;
}

/**
 * 生成 doctor 的 desktop-helper 检查项：就绪时给出路径、bundle 版本与签名；缺失时给出下一步。
 */
export async function collectDesktopHelperCheck({ computerDirs, platform = process.platform, arch = process.arch, home = homedir() }) {
  const binName = platform === 'win32' ? `${DESKTOP_HELPER_BIN}.exe` : DESKTOP_HELPER_BIN;
  const candidates = desktopHelperCandidates({ computerDirs, platform, arch, home });
  let found;
  for (const file of candidates) {
    if (await executableFile(file)) {
      found = file;
      break;
    }
  }
  if (!found) {
    return {
      id: 'desktop-helper',
      status: 'warn',
      summary: `未找到已编译的 ${binName}`,
      detail: candidates[0],
      fixHint: platform === 'win32'
        ? '运行 aap mcp install aap_computer_use 构建原生助手'
        : '运行 node mcp/computer_use/setup-macos.mjs --install --wait 安装 AAP Desktop Helper.app 并引导 TCC 权限；无 Rust 工具链时改用包含预编译 helper 的正式发布包（aap update --client all）',
    };
  }
  const info = await inspectDesktopHelper(found, platform);
  const signature = info.signature === 'adhoc' ? 'ad-hoc' : (info.signature ?? '未签名');
  const meta = platform === 'darwin'
    ? [info.version ? `v${info.version}` : '版本未知', signature, info.identifier].filter(Boolean).join(' · ')
    : '';
  return {
    id: 'desktop-helper',
    status: 'ok',
    summary: `${binName} 已就绪${meta ? `（${meta}）` : ''}`,
    detail: found,
  };
}
