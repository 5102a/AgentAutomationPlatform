# WEB-03 高缩放 / 弹窗 / 移动视口标注复验（KR1.4 L8 离线合成口径）

本切片在 [WEB-03 标注原位复验说明](../web-review.md) 的基础上，为高设备像素比（DPR 1.5/2/3）、捏合缩放与滚动后的同状态重开、合成模态/浮层遮挡、隐藏/移除/歧义目标、390px 移动视口以及直连 `browser_inspect` 的部分缺失回执补充离线无头 DOM 回归，并修复 `review` 复验在目标离开可见视口时误报 `resolved` 的 fail-open 缺口。

全部验证在纯内存合成 DOM 夹具中完成（`node:vm` 序列化真实页面函数），不启动浏览器、不加载扩展、不访问网络、不读写用户 Profile、不驱动桌面。原生系统弹窗无法在无头夹具中自动驱动，以合成 `dialog:modal` 与浮层元素代表；真机移动端、软键盘、真实原生弹窗与真实高 DPI 渲染均不在本切片验证范围内。

## 覆盖矩阵

| 验证面 | 用例 | 合成夹具与断言要点 |
| --- | --- | --- |
| DPR 1.5 / 2 / 3 | viewport 1 | 390×844 画布 CSS 像素不随 DPR 放大，几何与标签在 DPR 间逐字段一致，标签夹在可视区内且不重叠 |
| 捏合缩放与滚动重开 | viewport 2 | `visualViewport` 缩放/偏移后标签重新夹取；绑定节点移动后框跟随；恢复 scale/offset 后回到原位；清理后监听归零 |
| 弹窗 top layer + 移动视口 | viewport 3 | 合成 `dialog:modal` 宿主挂载标注层与引导层并 `showPopover()`；引导卡夹在 390×844 内；锚点离开可视区即隐藏，恢复同一视口后原位重现 |
| 视口外不可比（0 误报核心） | viewport 4 | 目标完全在 `visualViewport` 外、与 `visualViewport` 部分相交但中心点在可视区外、超出布局视口、滚动离开视口时给出 `needs_review` + `target_outside_viewport`，`comparison.comparable=false`、`passed=null`、`after=null`；视口内命中列表为空时给出 `needs_review` + `target_occluded` 且不可比；回到原位后恢复 `resolved` |
| 合成遮挡与 AAP 图层豁免 | viewport 5 | 390×844 DPR 3 + `mobileVerified` 下，用户浮层与模态遮挡给出 `target_occluded` 且不可比；`__aap_ui_annotations`、`__aap_live_guide_root`、`aap-review-ink` 位于命中列表顶部不算遮挡 |
| 上下文变化与同状态重开 | viewport 6 | DPR、`visualViewport` scale/offset、窗口宽度、移动/桌面模式变化均判 `context_changed` 且 `passed=null`；同状态恢复（含滚动后重开）恢复 `resolved` |
| 隐藏 / 移除 / 缺失 / 歧义 | viewport 7 | 390×844 DPR 3 下标注缺失原因覆盖 `target_hidden`、`target_not_found`、`invalid_box`；绑定节点隐藏后标 missing 且不追新节点；走查复验对不可见、零尺寸、移除、缺失与歧义目标均 `needs_review`、`passed=null` |
| 直连 `browser_inspect` 部分缺失 | viewport 8 | 部分目标缺失时回执顶层与 `screenshot.annotationsMissing` 一致且截图 1 次、结束后清理图层；全部缺失时 `isError=true`、错误含 `No annotation targets were visible in the viewport` 与具体原因、不触发截图 |
| 不可比矩阵 0 误报 | viewport 9 | 16 类不可比场景（含部分相交中心在外、视口内空命中）逐一断言 `needs_review` / `comparable=false` / `passed=null`，误报计数恒为 0；正对照同状态复验 `resolved` 且 `passed=true` |

已有 `mcp/browser_task/web03-annotation-recheck.test.mjs` 的 16 个状态保持不变并继续通过。

## 改动清单

- [web03-viewport-fixtures.mjs](../../mcp/browser_task/web03-viewport-fixtures.mjs)：新增共享无头 DOM 夹具（标注层、引导层、`reviewAudit` 复验三套），支持 DPR、`visualViewport`、合成模态/浮层、移动 UA/screen/touch/coarse 模拟与可变命中列表、目标矩形和可见性。
- [web03-viewport-recheck.test.mjs](../../mcp/browser_task/web03-viewport-recheck.test.mjs)：新增 9 个状态回归，并登记到 `package.json` 的 `test:mcp-unit`；复核收尾补充「部分相交但中心点在可视区外」与「视口内命中列表为空」断言，钉住中心点约束与空命中 fail-closed 两个分支。
- [review-audit.mjs](../../mcp/browser_task/review-audit.mjs)：`op: "verify"` 增加可见视口约束——目标矩形必须与当前可见视口（`visualViewport` 偏移/宽高为准，缺省用 `innerWidth/innerHeight`）相交且中心命中点落在可见视口内，否则判 `target_outside_viewport`（`status: "needs_review"`、`comparison.comparable=false`、`comparison.passed=null`）；视口内命中列表为空时按 `target_occluded` fail-closed。`mobile-viewport`、`responsive-width` 页面级规则不套用该目标约束。
- [web-review.md](../web-review.md)：同步不可比原因与验证范围说明。
- [README.md](../README.md)：登记本页入口。
- [package.json](../../package.json)：将 `mcp/browser_task/web03-viewport-recheck.test.mjs` 加入 `test:mcp-unit`。

## 红 → 绿证据

1. 可复现红跑（基线实现 + 最终测试，仓库外临时副本）：
   - 用 `git show origin/main:mcp/browser_task/review-audit.mjs` 覆盖副本实现，保留当前分支的 `mcp/browser_task/web03-viewport-recheck.test.mjs`。
   - 命令：`node --test mcp/browser_task/web03-viewport-recheck.test.mjs`
   - 退出码 `1`：9 tests / 7 pass / 2 fail（viewport 4 与 viewport 9 均返回 `status: "resolved"`，预期 `needs_review`）。
   - 说明：首轮实现期间的中间态红跑记录（8 tests / 5 pass / 3 fail，含两个未归档的夹具缺陷版本）无法从提交树复现，已作废，不再作为红跑口径；本条目为可从提交树复现的红跑记录。
2. 修复 `mcp/browser_task/review-audit.mjs` 后转绿：
   - 命令：`node --test mcp/browser_task/web03-viewport-recheck.test.mjs`
   - 结果：9 tests / 9 pass / 0 fail，退出码 `0`。
3. 复核 Minor 1 变异探针（仓库外临时副本，真实退出码）：
   - M3（删除中心点约束、仅保留矩形相交）：退出码 `1`，9 tests / 7 pass / 2 fail；viewport 4 与 viewport 9 均将部分相交中心在外的目标误报为 `resolved`。
   - M4（视口内空命中不再 fail-closed）：退出码 `1`，9 tests / 7 pass / 2 fail；viewport 4 与 viewport 9 均将空命中目标误报为 `resolved`。
4. 关联回归：
   - 命令：`node --test mcp/browser_task/annotate.test.mjs mcp/browser_task/guide-overlay.test.mjs mcp/browser_task/review-audit.test.mjs mcp/browser_task/review-ink.test.mjs mcp/browser_task/review-png.test.mjs mcp/browser_task/review-service.test.mjs mcp/browser_task/stagehand-paired-tools.test.mjs mcp/browser_task/web03-annotation-recheck.test.mjs mcp/browser_task/web03-viewport-recheck.test.mjs`
   - 结果：74 tests / 74 pass / 0 fail，退出码 `0`。

## 验证命令与结果

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| 上述 9 个定向测试文件 `node --test ...` | `0` | 74 tests / 74 pass / 0 fail |
| `pnpm --config.verify-deps-before-run=false run build` | `0` | `check-node` 与 `tsc --build tsconfig.build.json` 通过 |
| `pnpm --config.verify-deps-before-run=false run check` | `0` | `check-node` 与 `tsc -p tsconfig.json` 通过 |
| `pnpm --config.verify-deps-before-run=false run check:docs` | `0` | 44 份 Markdown、450 个库内链接、90 处正文库内路径（0 违规） |
| `pnpm --config.verify-deps-before-run=false run check:harness` | `0` | 测试归类 122、库内链接 474、薄 CLI 3799/3800 行、外骨骼红线通过 |
| `git diff --check` | `0` | 无空白错误 |

> 环境说明：本工作树通过目录联接复用主检出的 `node_modules`，pnpm 11 默认运行前依赖检查会因外部真实路径拒绝执行（`ERR_PNPM_UNSAFE_MODULES_DIR`）。因此门禁以 `--config.verify-deps-before-run=false` 运行 `package.json` 中同一脚本并记录真实退出码；交付前已移除工作树内的临时目录联接，仓库不含任何依赖目录改动。

## 已知边界与残余风险

- **未运行真实无头 Chrome 或配对扩展 E2E**：本切片验证的是序列化页面函数在合成 DOM 上的行为；`visualViewport` 在真实浏览器中的 `offsetLeft/offsetTop/width/height` 换算与 `elementsFromPoint` 返回顺序未在本轮重新实测。
- **原生弹窗与系统级图层未自动化**：`alert/confirm/prompt` 等原生对话框无法被无头 DOM 驱动，仅以 `dialog:modal` 与合成浮层代表遮挡与 top layer 行为。
- **真机移动端未覆盖**：390px 移动视口使用模拟 UA、`screen`、`matchMedia` 与 `maxTouchPoints`；真机捏合手势、软键盘、安全区、滚动惯性未验证。
- **滚动位置不入上下文比较**：`review-service` 复验前会恢复捕获时的滚动位置；如未来调用方绕过恢复逻辑，滚动差异本身不会触发 `context_changed`，仅由目标是否可见/命中判定兜底。
- **`target_outside_viewport` 为新增原因字符串**：此前该情形误报为 `resolved`；如外部调用方对 `reason` 做穷举匹配需同步纳入。现有 16 状态与 `review-audit`/`review-service`/`review-ink` 回归未依赖旧行为，全部通过。
