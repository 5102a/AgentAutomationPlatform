#!/usr/bin/env node
/**
 * 跨 Node 版本测试启动器（零外部依赖）：
 * - Node >=24 自动附加 `--test-isolation=none` 提速；
 * - Node 22.18+（LTS）自动省略该参数，保证同一套测试命令在 Node 22/24/26+ 全版本直跑。
 */
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const [major = 0] = process.versions.node.split('.').map(n => Number.parseInt(n, 10) || 0);
const testArgs = ['--test'];
if (major >= 24) {
  testArgs.push('--test-isolation=none');
}
testArgs.push(...args);

const res = spawnSync(process.execPath, testArgs, {
  stdio: 'inherit',
  windowsHide: true,
});
if (res.error) {
  console.error(res.error);
  process.exit(1);
}
process.exit(res.status ?? 1);
