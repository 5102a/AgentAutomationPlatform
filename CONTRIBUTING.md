# Contributing to AAP

## Start with one change

Open a pull request against `main`. Keep one intent per branch and separate governance from runtime fixes. For a fork, clone your fork as `origin`, then run `git remote add upstream https://github.com/5102a/AgentAutomationPlatform.git` once. If you cloned the project directly, substitute `origin` for `upstream` below.

```bash
git fetch upstream main
git switch -c fix/update-replay upstream/main
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:deps
pnpm run verify
```

Use Node.js 22.18+ and the pnpm version pinned in [package.json](package.json). The commands install locked development dependencies and run local checks. Full `pnpm run setup` activates components and can register clients. See the [first-call guide](README.md) before using it.

Use exactly one ASCII slash in the short branch name `type/short-topic`. Choose `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `build`, `perf`, `style` or `revert`. Use lowercase English letters and digits in the topic, include at least one letter and separate words with single hyphens. Use `docs/branch-naming` for documentation or `fix/update-replay` for a bug fix. Avoid `fix/update/replay`, `fix/123` and `myChanges`. Omit author and tool names. Leave published branches and history intact.

## Write reviewable commits

Use the same set of types for `type(scope): summary`. The scope is optional and must contain no spaces or parentheses. Add `!` before the colon for a breaking change and explain it in a `BREAKING CHANGE:` footer. Follow the colon with one space and a nonempty summary in any language, for example `fix(update): restore the active CLI after a failed switch` or `docs: 更新安装说明`. Reviewers look for a clear account of the change and any risks. CI checks the structure of the first line of each new non-merge commit, including bot commits. It identifies merges by parent count.

For [governance changes](docs/control-partition.md), use `chore(harness):`, `ci:` or `build(gate):` on every commit in the PR, including branch syncs. For example, `ci: verify the pull request against the base checker`. This extra [meta-gate](scripts/check-meta-gate.mjs) rule applies to merges and bots too. A prefix records intent and does not grant approval.

## Keep the boundary clear

- Follow nearby TypeScript and Node.js ESM conventions. Use descriptive camelCase functions, PascalCase types and explicit imports. Keep argument handling in [the CLI](src/cli/index.ts), tool routing in [the hub](mcp/hub.mjs), and OS-specific behavior in the relevant adapter. Keep root runtime dependencies empty. Review lockfile changes and exclude generated builds, local state and recordings.
- Preserve public names and JSON semantics. Update the [CLI guide](docs/cli.md), [product Skill](skills/aap/SKILL.md), examples and tests together when a contract changes. Follow the [architecture limits](docs/harness.md).
- Await asynchronous work, propagate failures and preserve exit codes. Use `windowsHide: true` for spawned processes and the [Windows launcher](scripts/windows.pyw) for cancellable process trees. Stop only owned tasks and release leases, tabs and temporary files in cleanup paths. Reconcile uncertain writes before retrying.
- Use isolated test data and a mock source. Never commit profile data, secrets or raw traces. Redact local paths and account details from failure reports. Follow [SECURITY.md](SECURITY.md) for sensitive reports.

The [Harness tests](tests/harness.test.ts) use the existing TypeScript parser in `src/cli` and production `mcp/shared` files. They check top-level function and type declaration names and explicit `windowsHide: true` on named child-process imports and their `promisify` wrappers. Reviewers check module ownership, indirect launch paths, cleanup and data handling.

Keep [English](README.md) and [Simplified Chinese](README.zh-CN.md) instructions, examples and limitations in sync when changing either README.

## Verify and submit

1. Reproduce the problem, add a focused failure case and verify the fix. Register new test files in the [test inventory](docs/harness.md). For updates or persistent changes, show a damaged or interrupted candidate, recovery of the active pointer, state and configuration, and a working call after recovery.
2. Run `pnpm run verify` and, after committing, `node scripts/check-meta-gate.mjs --base upstream/main --head HEAD --branch "$(git branch --show-current)"`. The local meta-gate uses your working copy of the checker. PR CI runs the exact base checker against the event’s branch name and commit range, including `git diff --check`. A modified checker also runs after the base check. The first command builds, type-checks, checks docs and architecture, and runs CLI and MCP unit suites. Windows tree cancellation and shim exit codes require Windows and Python 3 with pythonw. A native desktop build also needs the .NET Framework compiler on Windows or Rust on macOS. The macOS desktop helper job runs `cargo test --locked` and `cargo build --release --locked` on `mcp/computer_use/helper`, then bundles and verifies `AAP Desktop Helper.app`.
3. Run affected manual suites separately. `pnpm run test:browser-mcp` needs an isolated paired browser. `pnpm run test:computer-mcp` needs a dedicated graphical desktop and permissions. Keep real accounts and shared input out of tests.
4. Push with `git push -u origin HEAD` and open a draft PR against the project’s `main` with scope, commands, outcomes and remaining gaps. For failures include the first failing step, platform, minimal reproduction and sanitized error. Mark unrun checks explicitly.
5. [CI](.github/workflows/ci.yml) requires the Ubuntu Node 22 and 24 jobs, including production dependency audits. The Windows regression job, the macOS desktop helper cargo job and `CI Complete` are also required. Sync with current `main`, verify the latest review, and resolve every thread before merging. Check the merged commit on `main`. Releases are separate.

## Respond to automated reviews

See [review roles and configuration](docs/pr-review.md) for the scope of each review and how to read the results.

**Automated review is paused.** Resolve open discussions and wait for the required business checks. The workflow described below applies when automated review is enabled.

For the maintainer’s own same-repository PRs, the [review workflow](.github/workflows/pr-agent-review.yml) checks the public diff for correctness, session isolation and recovery. Mark the draft ready for review. Later pushes by the maintainer trigger another review while the PR remains ready. GitHub Actions posts line comments and updates a single PR summary. Cloud review continues when the workstation is offline.

For a cancellation bug, include separate cases for a call stopped before dispatch and a write with an unknown outcome. Use isolated inputs. After verifying and committing an eligible fix, local Codex can reply as the maintainer in the open bot thread. The bot can close its own thread only after verifying the fix. If someone replies manually, a maintainer checks the regression evidence and closes the discussion. Incomplete evidence and disputed findings require a maintainer. Forks require independent maintainer review and cannot use the credentialed workflow. Bot comments do not grant approval.
