# AAP — Agent Automation Platform

> Cross-host **physical exoskeleton** for personal AI agents — real logged-in Browser Use, native Desktop Computer Use, zero-LLM deterministic recipes, and idempotent safety guardrails.

[中文文档 (Chinese)](README.zh-CN.md) · [Architecture](docs/architecture.md) · [Usage Guide](docs/usage-guide.md) · [CLI Reference](docs/cli.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

---

## Why AAP?

Modern AI coding & personal agents (Claude Code, Claude Desktop, Codex, Cursor, Windsurf, VS Code, Antigravity, Pi, OMP) are great at reasoning and writing code, but lack a reliable, low-overhead way to interact with **real authenticated browsers** and **native desktop apps**.

AAP plugs into any MCP-compatible host with:

- **Zero background daemons, zero database servers, zero root runtime dependencies** — idle background processes = `0`.
- **Ultra-low context tax** — unified [mcp/hub.mjs](mcp/hub.mjs) exposes only 10 compact tools (`< 5KB` schema) via a hot-reloading [mcp/supervisor.mjs](mcp/supervisor.mjs) that never drops stdio connections during upgrades.
- **L0 / L1 work with ZERO API keys** — fast read-only extraction, annotated visual inspection, deterministic batch macros, and compiled recipes run directly under your host agent with zero extra model cost.
- **Optional L2 autonomous sub-agent** — standard Anthropic Messages API compatible (`ANTHROPIC_API_KEY` + optional `ANTHROPIC_BASE_URL` / `AAP_GATEWAY_URL` / `AAP_MODEL`, works with official Anthropic API, OpenRouter, LiteLLM, or any self-hosted proxy).
- **Real Chrome profile pairing + Header Profile management** — operate inside your real logged-in Chrome profiles via an MV3 extension + Native Messaging Host, with isolated AAP tab groups, stateless orphan-tab cleanup, and per-profile request header profiles strictly isolated between manual browsing and MCP runs.
- **Safety-first guardrails** — `dryRun` write previews, point-scoped CDP write locks, idempotent operation ledgers, human-in-the-loop approvals, and desktop sensitive-window / human-takeover protection.

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.18.0`** (uses built-in `node:sqlite` and native TypeScript support)
- **Chrome / Chromium** (optional, for Browser Use)
- **Windows only**: Python 3 (`pythonw.exe`) for windowless background execution

### First call without client registration

Use an empty directory and a fresh shell. Set `AAP_DATA_DIR` to a separate empty absolute directory before the first call to isolate SQLite data. Download `release-manifest.json` and the archive named by `components.cli.asset` from the [same release](https://github.com/5102a/AgentAutomationPlatform/releases/tag/v0.1.116). The example pins release `v0.1.116` and CLI `0.1.115`. For another release, substitute its tag and archive name. Run one line at a time and stop on any error. Verify the source before running code. The digest detects a damaged or mismatched archive and relies on a trusted manifest.

```sh
node -e "const fs=require('node:fs'), c=require('node:crypto'), m=require('./release-manifest.json'), a=m.components.cli, b=fs.readFileSync(a.asset); if(m.release!==process.argv[1] || b.length!==a.bytes || c.createHash('sha256').update(b).digest('hex')!==a.sha256) throw Error('Release mismatch'); console.log(a.asset, a.version)" v0.1.116
tar -xzf aap-platform-0.1.115.tar.gz
node dist/cli/index.js version --json
node dist/cli/index.js recipe policies --json
```

Expect `cli.version` to match the component version and `ok: true` with a `policies` array. Policy lookup initializes local SQLite storage. No model key, client registration, browser pairing or desktop access is needed.

The full installers below register detected clients by default. To skip MCP registration, use `AAP_CLIENT=none` with the Release scripts or `pnpm run setup --client none` from source. Both can still update Skill links, switch active components and reload extensions. The CLI manages components, MCP exposes tools to clients, the extension and Native Host connect a Chrome profile, and the Skill supplies instructions. [Integration and reporting guidance](docs/usage-guide.md) covers local data and permissions.

### Option 1: One-Line Install (Prebuilt Release)

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
```

### Option 2: Install From Source

```bash
git clone https://github.com/5102a/AgentAutomationPlatform.git
cd AgentAutomationPlatform
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

`pnpm run setup` builds the CLI, activates the local snapshot (`~/.local/share/aap/updates/`), prepares MCP sub-package runtimes, registers all detected MCP clients automatically, and runs `aap doctor`.

### Option 3: Register Specific MCP Client or Print Manual JSON

Supported clients: `claude`, `claude-desktop`, `codex`, `cursor`, `windsurf`, `vscode`, `antigravity`, `pi`, `omp`, or `all`.

```bash
# Unified Hub (recommended: 10 tools, <5KB schema)
aap mcp install aap --client claude
aap mcp install aap --client cursor
aap mcp install aap --client vscode

# Or install split Browser + Computer MCP servers separately
aap mcp install --all --client all

# Or print standard MCP stdio JSON for any other client
aap mcp config aap
```

---

## Configuration

### 1. L0 & L1 (Zero Configuration Required)

Tools like `browser_profiles`, `browser_extract`, `browser_inspect`, `browser_batch`, `browser_headers`, `desktop_windows`, `desktop_inspect`, `desktop_act`, `desktop_batch`, `aap_recipe`, and `aap_trace` work **immediately with zero API key or `local.json`**.

### 2. Optional L2 Autonomous Sub-Agent (`browser_task` / `desktop_task`)

AAP's L2 loop speaks the standard **Anthropic Messages API** (`/v1/messages`). Configure via environment variables **or** `~/.local/share/aap/mcp/{browser_task,computer_use}/local.json`:

```bash
# Standard Anthropic API
export ANTHROPIC_API_KEY="sk-ant-..."

# Optional: use any Anthropic-compatible gateway / proxy / model
export AAP_GATEWAY_URL="https://api.anthropic.com/v1/messages"   # or ANTHROPIC_BASE_URL
export AAP_MODEL="claude-sonnet-4-5"
export AAP_GATEWAY_AUTH_TOKEN="..."
```

See [.env.example](.env.example), [mcp/browser_task/local.example.json](mcp/browser_task/local.example.json), and [mcp/computer_use/local.example.json](mcp/computer_use/local.example.json) for all optional overrides.

### 3. Optional: Pair Your Real Logged-In Chrome Profile

Isolated headless browsing works out of the box. To reuse your real logged-in Chrome sessions (with isolated `AAP` tab groups and auto-cleanup):

```bash
# 1. Initialize default profile config & register Chrome Native Messaging Host
node ~/.local/share/aap/updates/current/mcp/browser_task/setup-stagehand-native.mjs --init
# (Or from source repo: pnpm run setup -- --pair-chrome --skip-build)
```

2. Open `chrome://extensions` in Chrome, enable **Developer mode**, click **Load unpacked**, and select:
   `~/.local/share/aap/updates/extensions/stagehand/current`
3. Click the **AAP** extension icon in Chrome to pair the active profile.

### 4. Optional: macOS Desktop Permissions

On macOS, grant Accessibility + Screen Recording permissions once for Computer Use:

```bash
node mcp/computer_use/setup-macos.mjs --wait
```

---

## Architecture & Four-Tier Tool Ladder

| Tier | Tools | Use Case | Cost |
| --- | --- | --- | --- |
| **L0 Eyes** (Read-Only) | `browser_profiles`, `browser_extract`, `browser_inspect`, `desktop_windows`, `desktop_inspect` | DOM/Shadow DOM extraction, annotated UI audit screenshots, pure Accessibility inspection | `< 1s` / 0 LLM |
| **L1 Muscle Memory** (Deterministic) | `browser_batch`, `desktop_batch`, `desktop_act`, `aap_recipe` | Multi-step deterministic macros, compiled trace-to-recipe playback, dry-run previews, video recording | `< 2s` / 0 LLM |
| **L2 Dexterous Hands** (Autonomous) | `browser_task`, `desktop_task`, `browser_headers` | Autonomous multi-step web/desktop workflows with persistent tab sessions, visual diffing, mock routes & header profiles | `5–30s` / Sub-LLM |
| **L3 Collaboration & Black Box** | `browser_guide`, `desktop_guide`, `aap_trace`, `aap_resume` | On-screen human guidance overlays, resumable HITL approvals, unified redacted trace analytics | Real-time |

### Four-Primitive Local Storage (`~/.local/share/aap/`)

| Primitive | Location | Responsibility |
| --- | --- | --- |
| **Single-File SQLite WAL (`<= 5` tables)** | `state/aap.db` ([state-kernel.mjs](mcp/shared/state-kernel.mjs)) | Idempotent `operations`, HITL `approvals`, compiled `recipes`, `policy_rules`, `kv_meta` |
| **OS Cross-Process File Leases** | `leases/` ([cross-process-lease.mjs](mcp/shared/cross-process-lease.mjs)) | Multi-host desktop input / route write serialization with dead-PID & reboot auto-reclaim |
| **Dual-Version Atomic JSON** | `updates/state.json` ([atomic-fs.mjs](mcp/shared/atomic-fs.mjs)) | Release pointers & configs with `fsync + rename + .last-good` corruption recovery |
| **Rolling Append-Only JSONL + GC** | `traces/*.jsonl` ([artifact-gc.mjs](mcp/shared/artifact-gc.mjs)) | Redacted traces, screenshots, and video recordings with automatic quota & TTL GC |

---

## Platform Support

| Platform | Browser Use (Headless + Paired Chrome) | Desktop Computer Use | Notes |
| --- | --- | --- | --- |
| **macOS** | Full | Primary (Rust native AX/OCR helper) | Run `setup-macos.mjs --wait` for TCC permissions |
| **Windows** | Full | Full (C# Win32 UIA/OCR helper, auto-built via built-in `csc.exe`) | Uses `pythonw.exe` + Job Objects for zero console flash |
| **Linux** | Full | Protocol-ready (native desktop helper TBD) | Headless + paired Chrome/Chromium supported |

---

## Everyday CLI Commands

```bash
aap doctor --fix --gc --json           # Health check, stale lease cleanup, disk GC & extension reload
aap version --json                     # Inspect CLI, MCP, Extension & Skill versions
aap update --client all --json         # SHA-256 verified hot-upgrade (zero stdio disconnect)
aap update rollback --json             # Instant rollback to previous snapshot
aap trace list --json                  # Unified cross-domain trace history
aap recipe list --json                 # Manage compiled zero-LLM deterministic recipes
```

---

## Development & Verification

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:deps
pnpm run verify
```

`pnpm run setup:deps` installs locked MCP sub-package dependencies (`mcp/browser_task` and `mcp/computer_use`) with `--ignore-scripts`. `pnpm run verify` runs `check:node`, `build`, `check`, `check:docs`, `check:harness`, `test`, and `test:mcp-unit` in one reproducible command.

---

## License

Released under the [MIT License](LICENSE).
