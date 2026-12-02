/**
 * 把仓库当前构建与 MCP 源码部署成本机可用的更新快照，并确保运行中的宿主换上新代码。
 *
 * 这里踩过两个坑，都在本脚本里显式处理：
 *
 * 1) `aap update --source local` 在 CLI 组件被选中时会跑 `cmd.exe /d /c pnpm build`，
 *    cmd 不读 Git Bash 的 PATH，永远拿到系统默认的旧 Node，撞 engines 门禁。
 *    因此先显式用项目自带的 Node 26 完成构建，再用 --skip-build 跳过它那一步。
 *
 * 2) 更新引擎对**已存在的快照目录不做覆盖**。版本号没变时文件不会更新，
 *    于是会出现"版本号升级成功、实际代码还是旧的"，压测时表现为修复明明写了却不生效。
 *    因此部署后按仓库源码重新同步一次 browser_task，并核对关键常量确实到位。
 *
 * 3) 宿主是常驻进程，磁盘文件更新后它不会重新加载。最后必须让扩展 reload，
 *    由 Chrome 重新拉起宿主，新代码才真正生效。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, copyFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WIN_BUNDLED_NODE26 = path.join(ROOT, '.local/node-v26.13.1-win-x64/node.exe');
const NODE26 = process.platform === 'win32' && existsSync(WIN_BUNDLED_NODE26)
  ? WIN_BUNDLED_NODE26
  : process.execPath;
const HOME = os.homedir();
const CURRENT = path.join(HOME, '.local/share/aap/updates/current/mcp/browser_task');

function run(args, opts = {}) {
  return execFileSync(NODE26, args, { cwd: ROOT, encoding: 'utf8', ...opts });
}

function assertContains(file, needle, label) {
  const text = readFileSync(file, 'utf8');
  if (!text.includes(needle)) throw new Error(`${label} 未包含期望内容：${needle}（${file}）`);
  console.log(`  ✓ ${label}`);
}

console.log('1) 用项目自带的 Node 26 构建');
run([path.join(ROOT, 'node_modules/typescript/bin/tsc'), '--build', 'tsconfig.build.json'], { stdio: 'inherit' });

console.log('2) 应用本地更新（跳过引擎自带的构建步骤）');
const apply = run([path.join(ROOT, 'dist/cli/index.js'), 'update', '--source', 'local', '--client', 'all', '--skip-build'], { stdio: 'inherit' });
console.log(apply);

console.log('3) 把 browser_task 源码同步到当前快照（绕过"已存在快照不覆盖"）');
const sourceDir = path.join(ROOT, 'mcp/browser_task');
const targetDir = path.resolve(CURRENT);
if (path.resolve(sourceDir) === targetDir) {
  console.log('  快照就是仓库源码（软链），跳过同步');
} else {
  const entries = readdirSync(sourceDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.json')));
  for (const entry of entries) {
    copyFileSync(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
  }
  console.log(`  已同步 ${entries.length} 个文件 -> ${targetDir}`);
}

console.log('4) 核对关键代码确实到位');
assertContains(path.join(targetDir, 'stagehand-native-host.mjs'), 'Math.max(45_000', '导航超时预算');
assertContains(path.join(targetDir, 'stagehand-native-host.mjs'), 'NAVIGATION_METHODS', '导航方法表');

console.log('\n完成。注意：常驻的 native host 需要重开浏览器连接（或让扩展 reload）才会加载新代码。');
