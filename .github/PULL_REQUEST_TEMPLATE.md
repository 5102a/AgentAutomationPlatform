<!-- 用一种语言替换花括号。只勾选属实项，标注未测或不适用的原因。Fill in one language. Check only verified items and explain omissions. -->

[场景与评审模板 / PR and review templates](https://github.com/5102a/AgentAutomationPlatform/blob/main/docs/pr-review.md#templates) · [贡献指南 / Contributing](https://github.com/5102a/AgentAutomationPlatform/blob/main/CONTRIBUTING.md) · [安全问题私报 / Report privately](https://github.com/5102a/AgentAutomationPlatform/blob/main/SECURITY.md)

## Summary / 目的

- {Issue or context, change and impact / 关联问题、改动与影响}
- {Risk, preserved behavior and rollback / 风险、保留行为与回退}

## Type of Change / 类型

- [ ] Bug fix / 缺陷
- [ ] New feature / 功能
- [ ] Harness, CI, docs or governance / 检查、文档或治理
- [ ] Refactoring without behavior changes / 等效重构

治理与运行时分开提 PR。 / Separate governance from runtime changes.

## Verification / 验证

- {base/head SHA, platform, regression case and expected vs actual / 版本、平台、回归样例、预期与实测}
- [ ] `pnpm run build`
- [ ] `pnpm run check`
- [ ] `pnpm run check:docs`
- [ ] `pnpm run check:harness`
- [ ] `pnpm test`
- [ ] `pnpm run test:mcp-unit`
- [Checks / 检查](https://github.com/5102a/AgentAutomationPlatform/blob/main/CONTRIBUTING.md#verify-and-submit) — {`pnpm run verify`, post-commit meta gate, manual suites, exit codes and gaps / 全量检查、提交后元门禁、专项手测、退出码与未测原因}

## Checklist / 提交前核对

- [ ] Exclude secrets, tokens, private domains, local paths and raw traces / 不含凭据、令牌、私域名、本机路径和原始轨迹
- [ ] Preserve limits / 保持架构约束 — 0 root runtime dependencies, `state-kernel.mjs` ≤ 5 tables, `src/cli` ≤ 3800 lines
- [ ] Sync docs, examples, Skill and tests for public CLI/MCP changes / 接口变更同步文档、样例、Skill 和测试
