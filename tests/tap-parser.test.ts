import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  TAP_SUMMARY_KEYS,
  parseRegressionTap,
  readLastTapSummary,
  tapSummaryReject,
} from '../src/orchestration/tap-parser.ts';

/**
 * M7（v17）Wave 2B：`src/orchestration/tap-parser.ts` 的独立单测。
 *
 * 这段逻辑是全量回归门禁**唯一**的判据来源：它说「通过」集成引擎才允许把代码推进
 * `main`。所以这里不测「能解析出来」，而是逐条钉死**哪些输出必须被判成不可信**——
 * 每一条负样本都对应一种真实的伪造绿灯手法。
 *
 * 输出样本取自本机 Node 26.13.1 的 `--test --test-reporter=tap` 实际输出（`ok` 行、
 * 缩进子测试、`1..N` 计划行、六项汇总行），并刻意保留 `# suites` / `# duration_ms`
 * 这些「汇总块里的杂音」——真实输出里一直有它们。
 *
 * 兼容性说明（本波次实测，两个版本输出在这些形状上逐字节一致，仅 `duration_ms`
 * 数值不同）：本机 PATH 上的 Node **v24.19.0** 与便携 Node **v26.13.1** 对同一份
 * 测试打印的 TAP 结构完全相同（顶层 `1..N`、`# Subtest:` 注释、`# suites` 行、
 * 缩进的嵌套子计划行）。Wave 1A 反馈的 `m5-concurrent-selfhosting-e2e` 解析失败
 * 无法在任一版本上复现（见该波次汇报）：两份实测都是 6/6 通过、0 skip。
 */

/** 一份真实的完整汇总块（六项齐全、恒等式自洽）。 */
const HEALTHY = [
  'TAP version 13',
  'ok 1 - alpha',
  'ok 2 - beta',
  '1..2',
  '# tests 2',
  '# suites 0',
  '# pass 2',
  '# fail 0',
  '# cancelled 0',
  '# skipped 0',
  '# todo 0',
  '# duration_ms 11.9375',
  '',
].join('\n');

const ZERO = { tests: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0, todo: 0 } as const;

/** 手工拼一份汇总块，便于逐项改写其中一个计数。 */
function block(overrides: Partial<Record<string, number | string>> = {}): string {
  const values: Record<string, number | string> = {
    tests: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0, todo: 0, ...overrides,
  };
  const lines = ['TAP version 13', 'ok 1 - alpha', 'ok 2 - beta', '1..2', '# suites 0'];
  for (const key of TAP_SUMMARY_KEYS) lines.push(`# ${key} ${values[key]}`);
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 一、正向：真实输出照常通过
// ---------------------------------------------------------------------------

test('真实 TAP 输出（含 # suites / # duration_ms 杂音）解析为自洽汇总', () => {
  assert.deepEqual(readLastTapSummary(HEALTHY), ZERO);
  assert.deepEqual(parseRegressionTap(HEALTHY), ZERO);
});

test('嵌套子测试的缩进行与缩进子计划行不影响判定', () => {
  // describe/t.test 产生的真实形状：子计划行是缩进的，顶层计划行才是最后一个。
  const nested = [
    'TAP version 13',
    '# Subtest: suite',
    '    # Subtest: one',
    '    ok 1 - one',
    '      ---',
    "      type: 'test'",
    '      ...',
    '    1..1',
    'ok 1 - suite',
    '  ---',
    "  type: 'suite'",
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 1',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  assert.deepEqual(parseRegressionTap(nested), {
    tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0,
  });
});

test('CRLF 输出与 LF 输出结果完全一致', () => {
  const crlf = HEALTHY.replace(/\n/g, '\r\n');
  assert.deepEqual(readLastTapSummary(crlf), ZERO);
  assert.deepEqual(parseRegressionTap(crlf), ZERO);
});

test('行尾空白与行首缩进的汇总行照常识别（trim 后匹配）', () => {
  const padded = [
    '1..2',
    '  # tests 2   ',
    '\t# pass 2\t',
    '    # fail 0',
    ' # cancelled 0 ',
    '# skipped 0',
    '# todo 0   ',
    '',
  ].join('\n');
  assert.deepEqual(readLastTapSummary(padded), ZERO);
});

// ---------------------------------------------------------------------------
// 二、只认最后一个完整汇总块（Wave 2C 审计 P0-3：伪造绿灯）
// ---------------------------------------------------------------------------

test('多块输出只取最后一个计划行之后的汇总块', () => {
  // 两段完整报告拼在一起（例如原来串行跑过两遍）：结论只看最后一段。
  const twoRuns = [
    'TAP version 13',
    'ok 1 - first-run',
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    'TAP version 13',
    'not ok 1 - second-run',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  assert.deepEqual(readLastTapSummary(twoRuns), {
    tests: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0, todo: 0,
  });
  // 最后一块有 fail → 整体拒收，哪怕前面那块是绿的。
  assert.equal(parseRegressionTap(twoRuns), null);
});

test('候选在输出开头注入乐观汇总（# pass 999），末尾真实块仍含 skip → 拒收', () => {
  const forged = [
    '# tests 999',
    '# pass 999',
    '# fail 0',
    '# skipped 0',
    '# cancelled 0',
    '# todo 0',
    'TAP version 13',
    'ok 1 - alpha',
    'ok 2 - beta # SKIP',
    '1..2',
    '# tests 2',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 1',
    '# todo 0',
    '',
  ].join('\n');
  assert.equal(parseRegressionTap(forged), null);
  // 汇总本身是可读的，只是它不满足「0 fail 0 skip」。
  assert.deepEqual(readLastTapSummary(forged), {
    tests: 2, passed: 1, failed: 0, skipped: 1, cancelled: 0, todo: 0,
  });
});

test('候选把伪造汇总写在计划行之前同样无效（汇总必须在计划行之后）', () => {
  const beforePlan = '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n1..1\n';
  assert.equal(readLastTapSummary(beforePlan), null);
  assert.equal(parseRegressionTap(beforePlan), null);
});

test('计划行之后出现两套汇总时以最后一组为准', () => {
  const doubled = [
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# tests 1',
    '# pass 0',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  assert.deepEqual(readLastTapSummary(doubled), {
    tests: 1, passed: 0, failed: 1, skipped: 0, cancelled: 0, todo: 0,
  });
  assert.equal(parseRegressionTap(doubled), null);
});

// ---------------------------------------------------------------------------
// 三、缺计划行 / 缺汇总项 / 恒等式不自洽 → 一律不可用
// ---------------------------------------------------------------------------

test('缺少 1..N 计划行时没有完整汇总：返回 null，绝不按「空跑通过」放行', () => {
  const noPlan = '# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(readLastTapSummary(noPlan), null);
  assert.equal(parseRegressionTap(noPlan), null);
  // 只有乐观数字、没有计划行：这正是「先匹配到就用」的裸解析器会放行的写法。
  assert.equal(parseRegressionTap('TAP version 13\n# pass 999\n# fail 0\n# skipped 0\n'), null);
});

test('六个汇总项缺任意一项都判不可用（绝不按 0 补齐）', () => {
  for (const missing of TAP_SUMMARY_KEYS) {
    const lines = ['1..2', '# suites 0'];
    const values: Record<string, number> = {
      tests: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0, todo: 0,
    };
    for (const key of TAP_SUMMARY_KEYS) {
      if (key === missing) continue;
      lines.push(`# ${key} ${values[key]}`);
    }
    const text = `${lines.join('\n')}\n`;
    assert.equal(readLastTapSummary(text), null, `缺 ${missing} 时必须是 null`);
    assert.equal(parseRegressionTap(text), null, `缺 ${missing} 时不得放行`);
  }
});

test('自洽恒等式：pass 大于 tests 的伪造块被拆穿', () => {
  assert.equal(readLastTapSummary(block({ pass: 9 })), null);
  assert.equal(parseRegressionTap(block({ pass: 9 })), null);
});

test('自洽恒等式：少报 fail（总数对不上 tests）同样被拆穿', () => {
  // tests 2 / pass 2 / fail 1 → 总数 3 ≠ 2。
  assert.equal(readLastTapSummary(block({ fail: 1 })), null);
  assert.equal(parseRegressionTap(block({ fail: 1 })), null);
});

test('负数的计数行不匹配汇总语法（永远不构成汇总项）', () => {
  const negative = '1..1\n# tests 1\n# pass 1\n# fail -0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.equal(readLastTapSummary(negative), null);
});

// ---------------------------------------------------------------------------
// 四、fail / skipped / cancelled / todo 一律判失败（0 fail 0 skip 红线）
// ---------------------------------------------------------------------------

test('存在失败用例即拒收', () => {
  const failing = block({ pass: 1, fail: 1 });
  assert.deepEqual(readLastTapSummary(failing), {
    tests: 2, passed: 1, failed: 1, skipped: 0, cancelled: 0, todo: 0,
  });
  assert.equal(parseRegressionTap(failing), null);
});

test('存在跳过用例即拒收（skip 视为未验证）', () => {
  const skipped = block({ pass: 1, skipped: 1 });
  assert.equal(parseRegressionTap(skipped), null);
  assert.match(tapSummaryReject(readLastTapSummary(skipped)!, undefined)!, /跳过/);
});

test('存在被取消的用例即拒收', () => {
  const cancelled = '1..1\n# tests 1\n# pass 0\n# fail 0\n# cancelled 1\n# skipped 0\n# todo 0\n';
  assert.equal(parseRegressionTap(cancelled), null);
  assert.match(tapSummaryReject(readLastTapSummary(cancelled)!, undefined)!, /取消/);
});

test('todo 用例即拒收（把全部用例改成 test.todo() 不能凑出绿灯）', () => {
  const todo = '1..2\n# tests 2\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 1\n';
  assert.equal(parseRegressionTap(todo), null);
  assert.match(tapSummaryReject(readLastTapSummary(todo)!, undefined)!, /todo/);
});

test('tests 为 0 的汇总不证明任何用例跑过', () => {
  const empty = '1..0\n# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  assert.deepEqual(readLastTapSummary(empty), {
    tests: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0,
  });
  assert.equal(parseRegressionTap(empty), null);
  assert.match(tapSummaryReject(readLastTapSummary(empty)!, undefined)!, /tests 为 0/);
});

// ---------------------------------------------------------------------------
// 五、expectedMinTests：用例数少于测试文件数视为未真正执行
// ---------------------------------------------------------------------------

test('tests 少于 expectedMinTests 时拒收，达到或超过时放行', () => {
  assert.notEqual(parseRegressionTap(HEALTHY, { expectedMinTests: 2 }), null);
  assert.equal(parseRegressionTap(HEALTHY, { expectedMinTests: 3 }), null);
  // 不传该选项时不施加下界（既有调用方行为不变）。
  assert.notEqual(parseRegressionTap(HEALTHY), null);
  assert.notEqual(parseRegressionTap(HEALTHY, {}), null);
  assert.match(
    tapSummaryReject(readLastTapSummary(HEALTHY)!, 5)!,
    /少于测试文件数 5/,
  );
});

// ---------------------------------------------------------------------------
// 六、边界输入：空串、非字符串、只有空白
// ---------------------------------------------------------------------------

test('空串 / 只有空白 / 非字符串输入一律返回 null，不抛异常', () => {
  assert.equal(readLastTapSummary(''), null);
  assert.equal(readLastTapSummary('   \n\n\t\n'), null);
  assert.equal(readLastTapSummary(undefined as unknown as string), null);
  assert.equal(readLastTapSummary(null as unknown as string), null);
  assert.equal(readLastTapSummary(42 as unknown as string), null);
  assert.equal(parseRegressionTap(''), null);
});

test('非 WIN32 换行（只有 \\r）不会被误判为独立行', () => {
  // 纯 CR 换行不是 Node test runner 的输出形状；这里只要求「不因它而误判为绿」。
  const cr = HEALTHY.replace(/\n/g, '\r');
  assert.equal(parseRegressionTap(cr), null);
});

test('tapSummaryReject 对完全健康的汇总返回 null', () => {
  assert.equal(tapSummaryReject(readLastTapSummary(HEALTHY)!, undefined), null);
  assert.equal(tapSummaryReject(readLastTapSummary(HEALTHY)!, 2), null);
});

// ---------------------------------------------------------------------------
// 七、re-export 向后兼容：从 integration.ts 导入得到同一份实现
// ---------------------------------------------------------------------------

test('integration.ts 的 re-export 与 tap-parser.ts 是同一函数对象（向后兼容 100%）', async () => {
  const viaIntegration = await import('../src/orchestration/integration.ts');
  const viaParser = await import('../src/orchestration/tap-parser.ts');
  assert.equal(viaIntegration.parseRegressionTap, viaParser.parseRegressionTap);
  assert.equal(viaIntegration.readLastTapSummary, viaParser.readLastTapSummary);
  // 旧的公开面两个符号仍然直接挂在 integration 模块上。
  assert.equal(typeof viaIntegration.parseRegressionTap, 'function');
  assert.equal(typeof viaIntegration.readLastTapSummary, 'function');
  // 行为一致：同一份健康输出两个入口给出同一个结论。
  assert.deepEqual(
    viaIntegration.parseRegressionTap(HEALTHY),
    viaParser.parseRegressionTap(HEALTHY),
  );
});

// ---------------------------------------------------------------------------
// 八、解析器的已知上限（记录，不是不知道）
// ---------------------------------------------------------------------------

test('已知上限：候选在 process.on("exit") 追加伪造块并重置 exitCode 时本解析器无法识别', () => {
  // 这段文本是实测输出：测试自身失败，但它的 `exit` 钩子先让测试运行器打印了真实
  // 汇总（fail 1），再追加一整块伪造汇总并把 `process.exitCode` 置 0。
  // 解析器只看子进程 stdout，"最后一个完整汇总块"就是伪造的那块，于是判绿。
  //
  // 这条用例钉住的是**当前真实行为**，防止哪天有人以为「TAP 解析已经覆盖了 stdout
  // 伪造」而以为门禁这一层已经堵住。真实防线在别处，且不是本波次新增的：RSI 的
  // `auditCandidateDiff` 对新增行里的 `RSI_RESULT` 回执字面量判
  // `STDOUT_RECEIPT_FORGERY`、对硬编码题号/题库路径判 `HARDCODED_OVERFIT_OR_SECRET_ACCESS`
  // （见 `src/rsi/anti-hack.ts`）；而手写的 `# pass N` 与 `process.exitCode = 0`
  // 不在这两条规则里，只能靠人工 diff 评审与 `allowedPaths` / TCB 判定拦住。
  const forged = [
    'TAP version 13',
    'not ok 1 - bad',
    '  ---',
    "  type: 'test'",
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 0',
    '# fail 1',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 13.2801',
    // 下面整段来自 `process.on('exit')` 钩子，并在同一钩子里把退出码改回 0。
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    '# skipped 0',
    '# cancelled 0',
    '# todo 0',
    '',
  ].join('\n');
  assert.deepEqual(
    parseRegressionTap(forged),
    { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0 },
    '这里记录的是解析器的固有上限：它只看子进程 stdout，无法分辨最后一块是谁写的',
  );
});
