# Changelog

All notable changes to **Agent Automation Platform (AAP)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.128] - 2026-12-31

### Fixed
- `aap mcp serve aap` now starts the Hub on standard input and output and shuts down when the client closes the stream.
- On macOS, `aap doctor` now checks the active installation for executable release and debug builds of the desktop helper before checking the source tree.

## [0.1.127] - 2026-12-30

### Fixed
- Keep unresolved operations available for reconciliation and preserve error codes and dispatch status across the Hub. The SDK now checks uncertain writes before retrying them.
- Improve existing-tab control, delayed input handling and cleanup of isolated browser sessions. Keep request headers and mocks scoped to the intended task.
- Redact sensitive fields in traces and check that a saved trace can still compile before recommending a recipe.

### Changed
- Add per-attempt browser benchmark timings and update the AAP usage guide.

## [0.1.126] - 2026-12-24

### Fixed
- Header imports persist and sync when Chrome rejects a rule update. If saving fails, the dialog keeps the draft available for retry.

## [0.1.125] - 2026-12-22

### Changed
- Browser tasks now show a virtual cursor by default in the task tab, including background actions, batch steps and coordinate input. The cursor fades after inactivity and leaves the system pointer alone.

## [0.1.124] - 2026-12-22

### Fixed
- The Chrome toolbar popup now opens at 540px wide even when Chrome starts with a tiny viewport. Larger Header fields and switches make profiles easier to edit in both light and dark modes.

## [0.1.123] - 2026-12-18

### Fixed
- Action overlays use a compact rounded cursor.

## [0.1.122] - 2026-12-18

### Added
- Web review, human handoff and mobile web benchmarks, including annotations with in-place verification.
- Pointer feedback aligned with input state, and reconciliation for anonymous browser exits.

## [0.1.121] - 2026-12-16

### Changed
- Applied trace-driven optimizations across the Hub, browser, desktop and ledger paths, including Hub zero-LLM fast paths, bounded batch fail-fast and step timeouts, main-world recovery, supervisor idle spindown, replayable step extraction and desktop window rebinding.

## [0.1.120] - 2026-12-16

### Added
- Configurable thinking effort.
- Pulse execution, adaptive routing, voice input and HiDPI/UIA fixes.

### Fixed
- `AAP_MODEL` route priority.
- Reconcile uncertain operations and verify task outcomes across retries.

### Changed
- Harness guard against 65-task benchmark overfitting.

## [0.1.119] - 2026-12-16

### Changed
- Unified header profile import and export with automatic format detection.

## [0.1.117] - 2026-12-16

### Changed
- New browser extension instances register automatically on first connection to a multi-profile Native Host. Select the new provider by name. Unpairing opts that instance out.
- Browser tasks can visit any HTTP(S) site. Existing domain lists no longer limit navigation, redirects or downloads. Review installed profiles and header scopes before updating.
- Built-in browser and desktop approval rules distinguish requests to inspect a high-risk control from requests to use it. Custom policies continue to examine the original input.

## [0.1.115] - Initial Public Open-Source Release

### Highlights
- **Zero-Daemon Physical Exoskeleton**: Unified MCP Hub (`mcp/hub.mjs`, 10 compact tools, `< 5KB` schema) supervised by a hot-reloading stdio supervisor (`mcp/supervisor.mjs`) with zero root runtime dependencies.
- **Browser Use (L0 / L1 / L2)**:
  - Real logged-in Chrome profile pairing via MV3 extension + Native Messaging Host, isolated `AAP` tab groups, stateless orphan-tab reconciler, and opt-in `attachTab` / `browser_tabs` discovery.
  - Per-profile Header Profiles strictly isolated between manual browsing and MCP automation.
  - Read-only DOM/Shadow DOM extraction, annotated visual inspection, deterministic `browser_batch` macros, `dryRun` write previews, point-scoped CDP write locks, and hot-loaded extension modules.
- **Desktop Computer Use (macOS & Windows)**:
  - Native Rust AX/OCR helper on macOS (`mcp/computer_use/helper/`) and C# Win32 UIA/OCR helper on Windows (`mcp/computer_use/helper-win/`).
  - Sensitive-window guardrails and instant human-takeover abort (`Ctrl+Alt+F12`).
- **Four-Primitive Local State Architecture**:
  - Single-file `node:sqlite` WAL state kernel (`<= 5` tables: `operations`, `approvals`, `recipes`, `policy_rules`, `kv_meta`), OS cross-process file leases, dual-version atomic JSON configs, and rolling append-only JSONL traces with automatic GC.
- **Open-Source Readiness & Security**:
  - Resolved upstream Critical/High CVEs in MCP sub-package dependencies (`cross-spawn`, `@fastify/busboy`, `undici`).
  - Portable Windows `pythonw.exe` auto-detection in test suites.
  - Complete MIT license metadata across root, MCP sub-packages, and Rust helper crate, plus `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and GitHub issue/PR templates.
