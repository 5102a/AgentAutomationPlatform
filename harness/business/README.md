# 业务 Task-Agent 可变脚手架层

本目录是 M3（v12）业务 Task-Agent Harness 子轨的**可变层**，作用域标识为 `business`，允许的仓库相对路径只有 `harness/business/` 一个前缀。

## 定位

业务子轨与 Coding Harness（`general`、`repo-aap`）以及工作台自迭代（`uig`）**物理隔离**：三边各有独立目录前缀，互不包含、互不覆盖。本层只承载三类资产：

| 资产 | 位置 | 形态 |
| --- | --- | --- |
| 业务 Task-Agent 提示词模板 | 本目录内 | 纯文本模板，无插值以外的执行语义 |
| 摘要格式约定 | 本目录内 | 面向业务交付的结构化摘要样式 |
| 声明式策略 | `policies/` | 纯 JSON，由固定白名单解析器读取 |

本层**不得**承载平台源码、评测脚本、账本或迁移；这些属于 TCB（可信计算基），永久不可由自改进通道修改。

## 物理边界与守卫

本层只能靠「行为描述」说明边界，**不得写出任何具体的源码目录或模块路径字面量**：`harness-check` 的 `checkBusinessHarnessScope` 会把本层里出现的平台源码目录、包目录、工作台源码目录与仓内技能目录前缀一律判为越界。理由与通用层去实体化相同——本层要能被静态核验为「不承载、不引用平台实现」，路径字面量一旦出现，就无法靠静态检查与平台源码分开。需要指代时只写职责，例如「作用域判定策略模块」「业务子轨仓储」「反作弊审计模块」「统计门禁模块」「业务策略加载函数」「候选补丁审计函数」。

- **作用域判定**：可变层作用域策略模块的 `isMutableHarnessPath(path, 'business')` 只放行 `harness/business/` 前缀。越界到通用层、仓内基准层、工作台源码、平台服务源码、包目录、测试目录或迁移目录一律拒绝；命中 TCB 清单或非法路径形态（反斜杠、绝对路径、盘符、`.`/`..`/空段）按受保护处理，宁可多拦。
- **落盘读取**：业务子轨仓储的 `loadBusinessBriefPolicy` 在读取前先做作用域校验，再用 `realpath` 重新核对真实路径仍落在本目录内，防止符号链接/目录联接把读取引到本层之外。
- **补丁审计**：`auditBusinessCandidate` 复用既有反作弊审计模块的 `auditCandidateDiff`，对候选补丁做 TCB/作用域、伪造回执、硬编码题号与环境变量读取、Occam's Razor 行数上限四项硬审计。
- **统计门禁**：`evaluateBusinessCandidateGate` 直接调用统计门禁模块的 `evaluateStatisticalGate`，与 Coding 轨道共用盲测/配对 Bootstrap/Ladder 阈值/成本包络，但题库、指标与预算独立登记。

## 声明式策略

`policies/default-brief-policy.json` 是业务摘要的默认策略，Schema 为 `business-brief-policy-v1`：

```json
{
  "schema": "business-brief-policy-v1",
  "maxBulletCount": 5,
  "maxSummaryChars": 1200,
  "requireActionItems": true,
  "redactSensitivePatterns": true
}
```

解析规则是**零代码执行面**的白名单：

- 只接受上表的五个字段，缺一个、多一个、或多个 `schema` 都 fail-closed；
- `maxBulletCount` 为 1–20 的整数，`maxSummaryChars` 为 1–8000 的整数；
- `requireActionItems` 与 `redactSensitivePatterns` 必须是布尔值；
- 未知字段、非 JSON、超长文件一律拒绝，不做静默截断或补默认值。

## 验证

```text
node scripts/check-harness.mjs
node --test --test-isolation=none tests/rsi-business-track.test.ts
```

回归用例覆盖合法加载、未知字段、值域越界、符号链接逃逸、越界路径、补丁审计与统计门禁的 fail-closed 行为。
