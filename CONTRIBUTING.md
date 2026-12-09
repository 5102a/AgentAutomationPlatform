# Contributing to AAP

Thank you for your interest in contributing to **Agent Automation Platform (AAP)**!

## Prerequisites

- **Node.js `>= 22.18.0`** (uses built-in `node:sqlite` and native TypeScript type stripping)
- **pnpm** (`corepack enable` or `npm i -g pnpm`)
- **Windows only**: Python 3 (`pythonw.exe`) for windowless background execution; `.NET Framework 4.x` (`csc.exe`, built into Windows) for the native Desktop Helper
- **macOS only (optional)**: Rust toolchain (`cargo`) if building `mcp/computer_use/helper` from source

## Local Development Setup

```bash
git clone https://github.com/5102a/AgentAutomationPlatform.git
cd AgentAutomationPlatform
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

For day-to-day hot-swapping local MCP / Extension / Native Host changes without pushing a release:

```bash
pnpm run build
aap update --source local --only mcp,extension,native-host --json
```

## Architectural Redlines (Enforced Automatically)

AAP enforces strict architectural guardrails via [scripts/check-harness.mjs](scripts/check-harness.mjs):

1. **Zero root runtime dependencies**: Root `package.json` `dependencies` must remain `{}`; `src/cli/` and `mcp/shared/` must only import `node:*` built-ins and relative modules.
2. **Minimal stateful surface**: Embedded SQLite is strictly capped at `<= 5` tables in [mcp/shared/state-kernel.mjs](mcp/shared/state-kernel.mjs). Do not introduce external databases or always-on background servers.
3. **Low AI context tax**: `mcp/hub.mjs` stays compact (`<= 12` tools, `< 8KB` schema source) and `skills/aap/SKILL.md` stays `<= 12KB`.
4. **No hardcoded private domains, credentials, or benchmark overfitting**: Production runtime code must never hardcode company-specific domains, private gateway ports/names, personal absolute paths, or benchmark fixture IDs.
5. **Cross-platform parity**: Keep MCP & CLI contracts identical across Windows, macOS, and Linux, isolating OS differences in platform adapters.

## Pull Request Checklist

Before opening a pull request, run all static gates and test suites:

```bash
pnpm run build
pnpm run check
pnpm run check:docs
pnpm run check:harness
pnpm test
pnpm run test:mcp-unit
```

When modifying Browser or Desktop runtime behavior, also run the relevant E2E suite:

```bash
pnpm run test:browser-mcp
pnpm run test:computer-mcp
```
