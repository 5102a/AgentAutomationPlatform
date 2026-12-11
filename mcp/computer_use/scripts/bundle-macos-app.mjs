#!/usr/bin/env node
/**
 * 将 Rust aap-desktop-helper 封装为独立的 macOS .app Bundle（AAP Desktop Helper.app），
 * 供发包后以 AAP 独立身份（CFBundleIdentifier: com.aap.desktop-helper）向 macOS TCC 申请一次授权，
 * 不再绑定 T3 Code / Terminal / IDE 等宿主客户端。
 */
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_SRC = process.env.AAP_COMPUTER_HELPER_BIN
  || path.join(ROOT, 'helper', 'target', 'release', 'aap-desktop-helper');
const OUT_DIR = process.env.AAP_MACOS_APP_OUT_DIR || path.join(ROOT, 'bin', 'darwin-app');
const APP_DIR = path.join(OUT_DIR, 'AAP Desktop Helper.app');
const CONTENTS_DIR = path.join(APP_DIR, 'Contents');
const MACOS_DIR = path.join(CONTENTS_DIR, 'MacOS');
const EXEC_PATH = path.join(MACOS_DIR, 'aap-desktop-helper');
const BUNDLE_ID = 'com.aap.desktop-helper';
const SIGN_IDENTITY = process.env.AAP_MACOS_SIGN_IDENTITY?.trim() || '-';
const MCP_META = JSON.parse(await readFile(path.join(ROOT, 'mcp.json'), 'utf8'));
const BUNDLE_VERSION = String(MCP_META.version);

if (process.platform !== 'darwin') {
  console.error('bundle-macos-app.mjs 仅支持在 macOS 上运行。');
  process.exit(1);
}

await mkdir(MACOS_DIR, { recursive: true });
await copyFile(BIN_SRC, EXEC_PATH);
await chmod(EXEC_PATH, 0o755);

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>aap-desktop-helper</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>AAP Desktop Helper</string>
  <key>CFBundleDisplayName</key>
  <string>AAP Desktop Helper</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${BUNDLE_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>AAP Desktop Helper uses Accessibility to inspect and operate desktop controls without stealing focus.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>AAP Desktop Helper captures target windows for visual verification during desktop automation.</string>
</dict>
</plist>
`;

await writeFile(path.join(CONTENTS_DIR, 'Info.plist'), infoPlist, 'utf8');

await execFileAsync('/usr/bin/codesign', [
  '--force',
  '--deep',
  '--sign',
  SIGN_IDENTITY,
  '--identifier',
  BUNDLE_ID,
  APP_DIR,
]);

console.log(`✅ 已生成独立 macOS App Bundle: ${APP_DIR}`);
console.log(`   CFBundleIdentifier: ${BUNDLE_ID}`);
console.log(`   签名身份: ${SIGN_IDENTITY === '-' ? 'ad-hoc (-)' : SIGN_IDENTITY}`);
console.log(`   可执行入口: ${EXEC_PATH}`);
