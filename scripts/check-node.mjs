#!/usr/bin/env node
/**
 * Node 版本前置守卫（零第三方依赖）。
 *
 * 版本区间只认 `package.json` 的 `engines.node`（支持 `>=A.B.C` 或 `>=A.B.C <D`），
 * 确保运行环境具备原生 `node:sqlite` 与默认开启的 TypeScript 类型擦除能力（Node >=22.18.0）。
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
      ? `低于最低版本：AAP 依赖 Node ${minimum}+ 原生 \`node:sqlite\` 与内置 TypeScript 支持。`
      : `高于允许区间：构建与测试只在登记区间内验证过。`,
    `修复：\`nvm install ${minimum} && nvm use ${minimum}\`（或任意满足 ${range} 的版本）后重跑。`,
  ].join('\n'),
);
process.exit(1);
