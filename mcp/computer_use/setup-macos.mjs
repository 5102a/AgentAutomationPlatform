#!/usr/bin/env node
import { HelperClient } from './helper-client.mjs';
import { loadComputerConfig, resolveHelperCommand } from './platform.mjs';

const args = new Set(process.argv.slice(2));
const wait = args.has('--wait');
const openSettings = !args.has('--no-open');

if (process.platform !== 'darwin') {
  console.log(`当前平台为 ${process.platform}，无需 macOS TCC 权限引导。`);
  process.exit(0);
}

const config = await loadComputerConfig(process.env);
const helperSpec = resolveHelperCommand(config, process.env);
const helper = new HelperClient(helperSpec);

function printStatus(health) {
  console.log(`  - 辅助功能 (Accessibility): ${health.accessibilityTrusted ? '已授权' : '未授权'}`);
  console.log(`  - 屏幕录制 (Screen Recording): ${health.screenRecordingGranted ? '已授权' : '未授权'}`);
}

async function requestNextPermission() {
  const health = await helper.call('request_permissions', { openSettings });
  printStatus(health);
  for (const hint of health.hints) console.log(hint);
  return health;
}

async function guide() {
  const before = await helper.call('health');
  if (before.ready) {
    printStatus(before);
    return 0;
  }

  console.log('请按 macOS 提示为系统指定的应用授权。要为 MCP 客户端授权，请从该客户端发起引导。');
  let health = await requestNextPermission();
  if (health.ready) {
    return 0;
  }

  if (!wait) {
    console.log('完成当前授权后可在同一宿主再次运行本命令，或加 --wait 继续引导下一项。');
    return 1;
  }

  console.log('等待权限生效。辅助功能生效后会请求缺失的录屏权限。按 Ctrl+C 退出等待。');
  const deadline = Date.now() + 180_000;
  let awaitingAccessibility = !health.accessibilityTrusted;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500));
    health = await helper.call('health');
    if (awaitingAccessibility && health.accessibilityTrusted && !health.screenRecordingGranted) {
      awaitingAccessibility = false;
      health = await requestNextPermission();
    }
    if (health.ready) {
      printStatus(health);
      return 0;
    }
  }
  printStatus(health);
  console.error('等待超时。若开关已开启，请先从同一客户端回验。若 macOS 提示退出并重新打开应用，完成后重连 MCP 再回验。');
  return 1;
}

try {
  process.exitCode = await guide();
} finally {
  await helper.close();
}
