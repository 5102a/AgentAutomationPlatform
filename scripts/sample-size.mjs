/**
 * 样本量规划：要证明 99.99%，需要跑多少次？
 *
 * "99.99% 稳定"是一个可以被数据证伪的命题，也可以被数据支持的命题——
 * 但支持它需要的样本量远比直觉大。0 次失败在 1000 次样本上只能说明
 * 失败率上界约 0.3%（95% 置信），离 0.01% 差两个数量级。
 *
 * 这个脚本不算新数据，只把"要多少样本"算清楚，避免用不足的样本得出
 * "已经达到 99.99%"这种结论。
 *
 * 用法：node scripts/sample-size.mjs [--observed 2/480]
 */
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

function wilsonUpper(failures, total, z) {
  if (total === 0) return 1;
  const p = failures / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.min(1, (center + margin) / denom);
}

/** 要证明失败率 ≤ target，在 0 失败的前提下需要多少样本（Wilson 上界）。 */
function samplesForTarget(target, z = 2.576) {
  // 0 失败时上界约为 z²/(n+z²)，解 n 得 n ≈ z²(1-target)/target
  return Math.ceil((z * z * (1 - target)) / target);
}

const observed = argOf('--observed', '');
const m = /^(\d+)\s*\/\s*(\d+)$/.exec(observed.trim());
const failures = m ? Number(m[1]) : null;
const total = m ? Number(m[2]) : null;

const targets = [
  { label: '99%', rate: 0.01 },
  { label: '99.9%', rate: 0.001 },
  { label: '99.99%', rate: 0.0001 },
];

console.log('要证明的失败率上限 → 零失败所需样本量（99% 置信，z=2.576）\n');
for (const t of targets) {
  const n = samplesForTarget(t.rate);
  console.log(`  ≤ ${(t.rate * 100).toFixed(4)}%（${t.label} 可靠）  需要 ${n.toLocaleString()} 次零失败`);
}

if (failures !== null && total) {
  const upper99 = wilsonUpper(failures, total, 2.576);
  const upper95 = wilsonUpper(failures, total, 1.96);
  console.log(`\n当前样本：${total} 次，${failures} 次失败`);
  console.log(`  失败率点估计   ${((failures / total) * 100).toFixed(4)}%`);
  console.log(`  95% 置信上界   ${(upper95 * 100).toFixed(4)}%`);
  console.log(`  99% 置信上界   ${(upper99 * 100).toFixed(4)}%`);
  for (const t of targets) {
    const verdict = upper99 <= t.rate ? '已达到' : '未达到';
    console.log(`  ${t.label} 目标：${verdict}`);
  }
  // 达到 99.99% 还差多少
  const needed = samplesForTarget(0.0001);
  if (total < needed) {
    console.log(`\n要支撑 99.99%，还需要累计约 ${needed.toLocaleString()} 次零失败样本（当前 ${total}）。`);
    console.log('注意：这只是"零失败"前提下的样本需求；一旦出现失败，需要更多样本才能把上界压回目标。');
  }
} else {
  console.log('\n（传入 --observed 失败数/总数 可评估当前样本的置信上界）');
}
