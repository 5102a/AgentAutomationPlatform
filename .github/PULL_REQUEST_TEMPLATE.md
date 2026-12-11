## Summary
<!-- Briefly describe what this PR changes and why. -->

## Type of Change
- [ ] Bug fix
- [ ] New feature
- [ ] Harness / CI / Documentation / Governance
- [ ] Refactoring (no functional change)

## Verification
- [ ] `pnpm run build`
- [ ] `pnpm run check`
- [ ] `pnpm run check:docs`
- [ ] `pnpm run check:harness`
- [ ] `pnpm test`
- [ ] `pnpm run test:mcp-unit`

## Checklist
- [ ] No secrets, tokens, private domains, or local machine paths added
- [ ] Architectural redlines preserved (0 root runtime deps, `state-kernel.mjs <= 5` tables, `src/cli <= 3800` lines)
- [ ] Relevant documentation updated if public CLI/MCP contracts changed
