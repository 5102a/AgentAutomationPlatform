#!/usr/bin/env node
/**
 * Node 版本前置守卫（零第三方依赖）。
 *
 * 为什么需要单独一步：`pnpm test` 用的是 `node --test --test-isolation=none`，
 * 该选项在 Node 22 上直接报 `bad option`——报错信息指向"未知参数"而不是"版本不对"，
 * 很容易被误当成脚本坏了。这里在跑任何门禁之前先给一句可执行的结论。
 *
 * 版本区间只认 `package.json` 的 `engines.node`（`>=A.B.C <D` 形式），不另写一份，
 * 避免守卫与声明漂移。
 */
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const range = String(pkg.engines?.node ?? '');
const current = process.versions.node;

const parse = value => value.split('.').map(part => Number.parseInt(part, 10));
const compare = (left, right) => {
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  return 0;
};

const minimum = />=\s*([0-9]+\.[0-9]+\.[0-9]+)/.exec(range)?.[1];
const below = /<\s*([0-9]+\.[0-9]+\.[0-9]+)/.exec(range)?.[1];

if (!minimum) {
  console.error(`无法从 package.json 的 engines.node 解析最低版本：${range || '（缺失）'}`);
  process.exit(1);
}

const tooOld = compare(current, minimum) < 0;
const tooNew = below !== undefined && compare(current, below) >= 0;
if (!tooOld && !tooNew) process.exit(0);

console.error(
  [
    `当前 Node 为 v${current}，项目要求 ${range}（见 package.json 的 engines.node 与 .node-version）。`,
    tooOld
      ? `低于最低版本：\`node --test --test-isolation=none\` 等选项在旧版本上不存在，报错会表现为 "bad option" 而不是版本问题。`
      : `高于允许区间：构建与测试只在登记区间内验证过。`,
    `修复：\`nvm install ${minimum} && nvm use ${minimum}\`（或任意 ${range} 内的版本）后重跑。`,
  ].join('\n'),
);
process.exit(1);
