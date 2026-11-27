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

try {
  let health = await helper.call('health');
  if (health.ready) {
    console.log('✅ macOS 权限已就绪（辅助功能 + 屏幕录制均已授权）。');
    process.exit(0);
  }

  console.log('正在触发 macOS 系统授权注册并打开对应设置页...');
  health = await helper.call('request_permissions', { openSettings });

  const printStatus = h => {
    console.log(`  - 辅助功能 (Accessibility): ${h.accessibilityTrusted ? '✅ 已授权' : '❌ 未授权'}`);
    console.log(`  - 屏幕录制 (Screen Recording): ${h.screenRecordingGranted ? '✅ 已授权' : '❌ 未授权'}`);
  };
  printStatus(health);

  if (health.ready) {
    console.log('✅ 授权完成！');
    process.exit(0);
  }

  console.log('\n说明：系统已自动将当前宿主应用加入权限列表，只需在打开的「系统设置」中拨动开关即可。');
  console.log('若从 T3 Code / Claude / Codex 等客户端内使用，也可以直接在对话中调用 desktop_windows({ promptPermissions: true }) 为该客户端一键注册。');

  if (!wait) {
    console.log('\n授权完成后可再次运行本命令，或加 --wait 自动等待权限生效：');
    console.log('  node mcp/computer_use/setup-macos.mjs --wait');
    process.exit(1);
  }

  console.log('\n等待授权生效中（每 1.5 秒检查一次，按 Ctrl+C 退出；屏幕录制授权后可能需要重启当前终端）...');
  const deadline = Date.now() + 180_000;
  let openedScreenPane = !health.accessibilityTrusted ? false : true;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500));
    const current = await helper.call('health');
    if (current.accessibilityTrusted && !current.screenRecordingGranted && !openedScreenPane && openSettings) {
      openedScreenPane = true;
      console.log('✅ 辅助功能已生效，正在为你自动打开「屏幕录制」设置页...');
      await helper.call('request_permissions', { openSettings: true });
    }
    if (current.ready) {
      printStatus(current);
      console.log('✅ 两项 macOS 权限已全部就绪！');
      process.exit(0);
    }
  }
  console.error('⏱ 等待超时，请完成开关勾选后重试。');
  process.exit(1);
} finally {
  await helper.close();
}
