/**
 * TAP 汇总解析与「0 fail 0 skip」强校验（M7 / F-07 巨石拆解）。
 *
 * 本模块是从 `src/orchestration/integration.ts` 抽出的**纯逻辑**：
 * 零 `node:*` 依赖、零 I/O、零子进程，只做「字符串进、判决出」。
 * 之所以值得单独成文件：
 *  - 它是全量回归门禁唯一的判据来源（`integration.ts` 的 `full-regression`），
 *    解析错了整条「非绿即拒」的红线就变成摆设，因此需要一份可独立运行、
 *    不需要起 Git / 数据库 / 子进程就能逐条回归的单测；
 *  - 它原本和 2500 行的集成引擎混在一起，任何一次门禁改动都要重新理解这一整段。
 *
 * 调用方（`integration.ts`）通过 re-export 保持 100% 向后兼容：所有既有导入路径
 * `import { parseRegressionTap } from './integration.ts'` 继续有效。
 *
 * 安全红线（**不得弱化**，任何一条被放宽都是「伪造绿灯」的入口）：
 *  1. 只认**最后一个** `1..N` 计划行之后的那一段汇总；输出开头伪造 `# pass 999`
 *     不算数；
 *  2. `tests` / `pass` / `fail` / `skipped` / `cancelled` / `todo` 六项**缺任意一项**
 *     即返回 `null`——没有完整汇总就是「无法证明通过」，绝不按 0 补齐；
 *  3. 自洽恒等式 `pass + fail + skipped + cancelled + todo === tests`，伪造
 *     「pass 大于 tests」或「少报 fail」的块被恒等式直接拆穿；
 *  4. `fail` / `skipped` / `cancelled` / `todo` 任一项大于 0 都判失败。`todo` 与
 *     `skip` 同判：未执行的用例就是未验证，把全部用例改成 `test.todo()` 不能凑出绿灯；
 *  5. `tests <= 0` 与 `tests < expectedMinTests` 一律判失败（疑似未真正执行）。
 *
 * **本模块不覆盖、也不要假装覆盖的一条通道**（2026-11-23 实测记录，防止有人误以为这里
 * 万无一失）：候选测试可以在 `process.on('exit')` 里追加一整块伪造汇总，并在同一钩子里把
 * `process.exitCode` 置 0。实测里 Node 26.13.1 先打印真实汇总（`fail 1`）、再打印伪造块，
 * 段首还带着自己的 `1..1` 计划行，于是「最后一个完整汇总块」正是伪造的那块，退出码也是 0，
 * 本解析器会判绿。这是**任何**只看子进程 stdout 的解析器的固有上限——候选控制着子进程的
 * 全部输出，解析器无法分辨最后一块是谁写的。
 *
 * 所以本模块只保证一件事：**解析器自身不会制造假绿灯**（乐观前缀、缺项、恒等式、skip /
 * todo 计数、用例数下界都按最严格一侧）。伪造 stdout 加改退出码这一层由别处兜底，且**不是**
 * 本波次新增的：RSI 的 `auditCandidateDiff` 对新增行里的 `RSI_RESULT` 回执字面量判
 * `STDOUT_RECEIPT_FORGERY`，对硬编码题号 / 题库路径判 `HARDCODED_OVERFIT_OR_SECRET_ACCESS`；
 * 手写的 `# pass N` 与 `process.exitCode = 0` 不在这两条规则里，落在人工 diff 评审与
 * `allowedPaths` / TCB 判定上。回归见 `tests/tap-parser.test.ts` 第八组用例——它记录的是
 * 当前真实判定，不是「不知道」。
 */

/** 一份自洽的 TAP 汇总块。字段名刻意与 TAP 汇总行对齐（`# fail 0` → `failed`）。 */
export interface ParsedRegressionTap {
  /** 汇总块里的 `# tests`（候选断言总数）。 */
  readonly tests: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cancelled: number;
  readonly todo: number;
}

/** 六项汇总键：完整汇总块必须**全部**出现，缺一项即不可用。 */
export const TAP_SUMMARY_KEYS = ['tests', 'pass', 'fail', 'skipped', 'cancelled', 'todo'] as const;

type TapSummaryKey = typeof TAP_SUMMARY_KEYS[number];

/**
 * 读取 TAP 输出里**最后一个**完整汇总块（位于 `1..N` 计划行之后）。
 *
 * 为什么必须是「最后一个完整块」而不是「第一个出现的数字」：候选测试自己在 stdout
 * 开头打印 `# pass 999` / `# fail 0` 就能把「先匹配到就用」的解析器骗成绿灯（Wave 2C
 * 审计 P0-3）。这里先定位最后一个 `1..N` 计划行，再只在它之后的文本里统计六个汇总项，
 * 六项缺任意一项即返回 null——没有完整汇总就是「无法证明通过」。
 *
 * 自洽恒等式 `passed + failed + skipped + cancelled + todo === tests` 同时校验：
 * 伪造一份「pass 数大于 tests」或「少报 failed」的块会被恒等式直接拆穿。
 *
 * 兼容性（本机 Node 24.19.0 与 26.13.1 的 `--test-reporter=tap` 输出在下面这些形状上
 * 逐字节一致，见 `tests/tap-parser.test.ts`）：
 *  - 换行按 `/\r?\n/` 切分，CRLF 输出（Windows 上某些子进程）与 LF 等价；
 *  - 每行先 `trim()` 再匹配，因此嵌套子测试的缩进（`    # Subtest:` / 缩进汇总行）
 *    和行尾空白都不影响判定；
 *  - 汇总项之间可以有任意杂音行（`# suites 0`、`# duration_ms`、失败用例的诊断块）；
 *  - 缩进的 `1..N`（嵌套 `t.test()` 产生的子计划行）同样被识别为计划行——它标记的
 *    是「下一个完整块的起点」，取最后一个即可，与真实顶层计划行的语义一致。
 */
export function readLastTapSummary(stdout: string): ParsedRegressionTap | null {
  if (typeof stdout !== 'string' || stdout === '') return null;
  const lines = stdout.split(/\r?\n/);
  let planIndex = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^1\.\.\d+\s*$/.test(lines[index]!.trim())) {
      planIndex = index;
      break;
    }
  }
  // 汇总块必须在计划行之后：没有计划行的输出不是 TAP 的完整报告。
  if (planIndex < 0) return null;
  const found = new Map<TapSummaryKey, number>();
  for (const line of lines.slice(planIndex + 1)) {
    const match = /^#\s*(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)\s*$/.exec(line.trim());
    if (!match) continue;
    const key = match[1] as TapSummaryKey;
    // 同一键出现多次时以**最后一次**为准（汇总块里的键唯一；重复出现说明更靠后的
    // 那段才是最终结论）。
    found.set(key, Number(match[2]));
  }
  for (const key of TAP_SUMMARY_KEYS) {
    if (found.get(key) === undefined) return null;
  }
  const summary: ParsedRegressionTap = {
    tests: found.get('tests')!,
    passed: found.get('pass')!,
    failed: found.get('fail')!,
    skipped: found.get('skipped')!,
    cancelled: found.get('cancelled')!,
    todo: found.get('todo')!,
  };
  const total = summary.passed + summary.failed + summary.skipped + summary.cancelled + summary.todo;
  // 自洽恒等式：候选无法通过「只把 fail 写成 0」就蒙混过关。
  if (total !== summary.tests) return null;
  return summary;
}

/**
 * 逐条说明一份 TAP 汇总为什么不能当作「0 fail 0 skip」的证据；全部满足时返回 null。
 *
 * 返回的是**给回执看的理由文案**，不是布尔：门禁把这句话直接写进 `detail`，
 * 排障时能一眼看出是「有 fail」还是「用例数不够」，而不是只有一个「不可用」。
 */
export function tapSummaryReject(
  summary: ParsedRegressionTap,
  expectedMinTests: number | undefined,
): string | null {
  if (summary.tests <= 0) return 'TAP 汇总的 tests 为 0，无法证明任何用例真的跑过';
  if (summary.failed > 0) return `TAP 汇总显示 ${summary.failed} 个失败用例`;
  if (summary.skipped > 0) return `TAP 汇总显示 ${summary.skipped} 个跳过用例（skip 视为未验证）`;
  if (summary.cancelled > 0) return `TAP 汇总显示 ${summary.cancelled} 个被取消的用例`;
  // `todo` 用例同样不执行：把全部用例改成 `test.todo()` 就能凑出「0 fail 0 skip」。
  // 判据与 skip 一致——未执行即未验证（否则这条就是 P0-3 想堵的伪造绿灯的另一种写法）。
  if (summary.todo > 0) return `TAP 汇总显示 ${summary.todo} 个 todo 用例（未执行即未验证）`;
  if (expectedMinTests !== undefined && summary.tests < expectedMinTests) {
    return `TAP 汇总只有 ${summary.tests} 个用例，少于测试文件数 ${expectedMinTests}（疑似未真正执行）`;
  }
  return null;
}

/**
 * 解析 Node test runner 的 TAP 汇总，并强校验「0 fail 0 skip」。
 *
 * 返回 null 表示**无法证明通过**（缺计划行、缺汇总项、恒等式不自洽、存在 fail/skip/
 * cancelled/todo、或用例数少于 `expectedMinTests`），调用方必须按失败处理，绝不降级为绿灯。
 */
export function parseRegressionTap(
  stdout: string,
  options: { readonly expectedMinTests?: number } = {},
): ParsedRegressionTap | null {
  const summary = readLastTapSummary(stdout);
  if (summary === null) return null;
  return tapSummaryReject(summary, options.expectedMinTests) === null ? summary : null;
}
