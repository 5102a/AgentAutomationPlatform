安全问题只走[私密报告](https://github.com/5102a/AgentAutomationPlatform/blob/main/SECURITY.md)。请勿在公开 Issue 或 PR 披露细节。
Report security issues only through [private channels](https://github.com/5102a/AgentAutomationPlatform/blob/main/SECURITY.md). Keep details out of public issues and PRs.

<!-- 用一种语言替换花括号。只勾选属实项，标注未测或不适用的原因。Fill in one language. Check only verified items and explain omissions. -->

[场景与评审模板 / PR and review templates](https://github.com/5102a/AgentAutomationPlatform/blob/main/docs/pr-review.md#templates) · [贡献指南 / Contributing](https://github.com/5102a/AgentAutomationPlatform/blob/main/CONTRIBUTING.md)

## Summary / 目的

- {Issue or context, change and impact / 关联问题、改动与影响}
- {Risk, preserved behavior and rollback / 风险、保留行为与回退}

## Type of Change / 类型

选择主要类型，移除其余选项。 / Select the main type and remove the other options.

- [ ] Bug fix / 缺陷
- [ ] New feature / 功能
- [ ] Harness, CI, docs or governance / 检查、文档或治理
- [ ] Refactoring without behavior changes / 等效重构

治理与运行时分开提 PR。 / Separate governance from runtime changes.

## Verification / 验证

- {base SHA} → {head SHA}
- {未测或不适用的检查及原因，无则填“无” / List untested or inapplicable checks and reasons, or write “none”}

- {platform, regression case and expected vs actual / 平台、回归样例、预期与实测}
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
