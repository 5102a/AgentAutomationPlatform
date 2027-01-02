# AAP — Agent Automation Platform

**English** · [简体中文](README.zh-CN.md)

AAP gives personal AI agents access to browsers and native desktop apps through MCP, with Browser Use and Computer Use equally weighted. Try the CLI offline first, then choose which clients, profiles and permissions to connect.

[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Code of conduct](CODE_OF_CONDUCT.md)

Further reading in Chinese · [Architecture](docs/architecture.md) · [Usage guide](docs/usage-guide.md) · [CLI reference](docs/cli.md) · [Documentation index](docs/README.md)

## Why AAP?

- Connect Claude Code, Claude Desktop, Codex, Cursor, Windsurf, VS Code, Antigravity, Pi or OMP. The [Hub](mcp/hub.mjs) exposes 10 tools with a combined schema under 5 KB. The [Supervisor](mcp/supervisor.mjs) keeps the stdio connection open across worker changes.
- No separate database server, always-on system service or root runtime dependencies. Clients launch AAP on demand. An open MCP session can keep processes alive.
- Inspect pages, run deterministic batches and replay recipes without a second model. Optional autonomous tasks can use a provider that supports the Anthropic Messages API.
- Pair a Chrome profile through an MV3 extension and Native Messaging Host. AAP groups task tabs and cleans up temporary tabs. Tab groups share the profile's account permissions.

## Capability surfaces

- **Browser Use** (`aap_browser_use`): real authenticated Chrome sessions through a paired MV3 extension, or isolated headless sessions when unpaired.
- **Computer Use** (`aap_computer_use`): native desktop control, equally weighted with Browser Use. macOS is the first-priority platform; Windows stays supported with the stable windowless baseline; Linux desktop is not implemented.
- **Browser extension** (with Browser Use): the MV3 extension [`mcp/browser_task/stagehand-extension/`](mcp/browser_task/stagehand-extension/) (AAP Stagehand Runtime) pairs through the Native Messaging Host and exposes real signed-in Chrome tabs over CDP to `aap_browser_use`. It also provides the pairing panel, Header Profiles and mock routes. Without pairing, Browser Use falls back to isolated headless sessions.

## Quick Start

### Prerequisites

Use Node.js 22.18.0 or later and `tar`. Check Node before downloading anything.

```sh
node --version
```

### First call without client registration

Open a fresh shell in an empty directory with no other AAP path overrides. Use a separate temporary data folder for the SQLite database. Choose the command for your shell.

**Bash**

```bash
AAP_DATA_DIR="$(mktemp -d)" && export AAP_DATA_DIR && echo "$AAP_DATA_DIR"
```

**PowerShell**

```powershell
$env:AAP_DATA_DIR = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))).FullName
$env:AAP_DATA_DIR
```

Download `release-manifest.json` and the archive named by `components.cli.asset` from [v0.1.117](https://github.com/5102a/AgentAutomationPlatform/releases/tag/v0.1.117) into the empty directory. This release contains CLI `0.1.117`. Components have their own versions. For a different release, replace both the tag and archive name.

Check the source first. The size and SHA-256 checks rely on a trusted manifest. Run one line at a time and stop on any error.

```sh
node -e "const fs=require('node:fs'), c=require('node:crypto'), m=require('./release-manifest.json'), a=m.components.cli, b=fs.readFileSync(a.asset); if(m.release===process.argv[1] && b.length===a.bytes && c.createHash('sha256').update(b).digest('hex')===a.sha256) console.log(a.asset, a.version); else throw Error('Release mismatch')" v0.1.117
tar -xzf aap-platform-0.1.117.tar.gz
node dist/cli/index.js version --json
node dist/cli/index.js recipe policies --json
```

Expect `cli.version` to match the manifest and `ok: true` with a `policies` array. The policy query initializes local storage. It needs no model key, paired browser or desktop access. This checks only the standalone CLI. Close the test shell before installing. You can then remove just the two directories created for this exercise.

### Install AAP

The CLI manages components. MCP exposes tools to clients. The Skill provides instructions. Full installation can download dependencies, switch active components, link Skills, reload extensions and register detected clients. Use a fresh shell and review the installer before running it. To skip client registration, set `AAP_CLIENT=none` for the release scripts or use `pnpm run setup --client none` from source. Other installation effects still apply.

Full installation needs network access and npm. These commands execute remote code. Review the [Bash](scripts/install.sh) or [PowerShell](scripts/install.ps1) installer first.

**Prebuilt release on macOS or Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
```

**From source** · Use Git and the pnpm version pinned in [package.json](package.json).

```bash
git clone https://github.com/5102a/AgentAutomationPlatform.git
cd AgentAutomationPlatform
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup
```

Source setup builds the CLI, prepares MCP runtimes, activates a local snapshot and runs `aap doctor`. Add the installer’s bin directory to `PATH` if needed. The default is `~/.local/share/aap/updates/bin`.

### Connect a client

Start with `aap mcp config aap` to print the stdio configuration. The install examples below are alternatives and write client settings. Use `claude`, `claude-desktop`, `codex`, `cursor`, `windsurf`, `vscode`, `antigravity`, `pi`, `omp`, or `all`.

`--all` selects the default servers, currently the Hub. `--client all` targets all detected clients. Use explicit server names for the split tools. Check platform support with `aap mcp list --json`.

```bash
aap mcp config aap
aap mcp install aap --client claude
aap mcp install aap --client cursor
aap mcp install aap --client vscode
aap mcp install --all --client all
aap mcp install aap_browser_use --client codex
aap mcp install aap_computer_use --client codex
```

## Configuration

### Tools and model access

The table includes Hub and split-server tools. In the Hub, `aap_discover` lists profiles, tabs and windows. For direct browser extraction and batches, register `aap_browser_use`. For `desktop_windows` and `desktop_act`, use `aap_computer_use`.

| Tier | Examples | Purpose |
| --- | --- | --- |
| L0 | `browser_profiles`, `browser_extract`, `browser_inspect`, `desktop_inspect` | Read the DOM, inspect accessibility data or capture annotated screenshots |
| L1 | `browser_batch`, `desktop_batch`, `aap_recipe`, `browser_headers` | Run deterministic steps, replay recipes, manage header profiles |
| L2 | `browser_task`, `desktop_task` | Plan multi-step tasks with optional model access, session reuse, mock routes and visual checks |
| L3 | `aap_guide`, `browser_guide`, `desktop_guide`, `aap_resume`, `aap_trace` | Guide a human through sensitive steps, resume approvals and inspect traces |

L0 and L1 need no model key. Browser operations still require a configured provider. Desktop operations need an available native helper and the relevant permissions.

### Optional model configuration

An autonomous task can send page text or screenshots to your configured provider and incur charges. Check which data you may share first. Choose one authentication method for an Anthropic Messages compatible endpoint (`/v1/messages`). Inject credentials securely. The Bash examples use placeholders.

**Anthropic**

```bash
export ANTHROPIC_API_KEY="<api-key>"
```

**Compatible gateway** · Check the model ID with your provider. OpenRouter, LiteLLM and self-hosted gateways must expose a compatible endpoint.

```bash
export AAP_GATEWAY_URL="https://gateway.example/v1/messages"
export AAP_GATEWAY_AUTH_TOKEN="<gateway-token>"
export AAP_MODEL="<model-id>"
```

You can also set `ANTHROPIC_BASE_URL` or use `local.json` under `~/.local/share/aap/mcp/{browser_task,computer_use}/`. See [.env.example](.env.example), [browser settings](mcp/browser_task/local.example.json) and [desktop settings](mcp/computer_use/local.example.json).

### Pair Chrome only when needed

Use a dedicated profile for testing. A headless profile can also persist logins. Pairing a signed-in profile gives tasks access to its sessions. The Native Host setup registers a browser integration for the current OS user. With a full installation and default paths, run the following in Bash.

```bash
node ~/.local/share/aap/updates/current/mcp/browser_task/setup-stagehand-native.mjs --init
```

From an already built checkout, `node scripts/setup.mjs --pair-chrome --skip-build` is an alternative that also runs full setup. In Chrome, open `chrome://extensions`, enable Developer mode, select **Load unpacked** and choose `~/.local/share/aap/updates/extensions/stagehand/current`. Each new extension instance pairs automatically on first connection. Select its explicit provider from `aap_discover(topic="profiles")`. Unpairing disables automatic enrollment for that instance. HTTP(S) navigation and downloads have no AAP domain list. Browser permissions and CORS still apply. Manual header profiles apply to ordinary tabs. Use `laneHeaders` for task requests.

## Platform Support

Chrome or Chromium is needed for browser tasks. Headless and paired profiles require separate setup. Desktop control requires an interactive graphical session.

| Platform | Desktop support |
| --- | --- |
| macOS (first priority) | Rust native helper for Accessibility and OCR. Grant Accessibility for control and Screen Recording for capture to the app identified by macOS. |
| Windows | C# Win32 UI Automation and OCR helper, built with `csc.exe`. Install Python 3 with `pythonw.exe` for windowless launches. |
| Linux | Browser tasks are supported. Desktop control is not implemented. |

For macOS desktop control, one command installs the native helper as `~/Applications/AAP Desktop Helper.app` and starts permission guidance. It uses the prebuilt helper shipped in releases or builds it locally with Cargo when missing; failures list the fix. From a release install run the same script under `~/.local/share/aap/updates/current/mcp/computer_use/`; from a repository checkout run this and recheck from your MCP client.

```bash
node mcp/computer_use/setup-macos.mjs --install --wait
```

## Safety and local data

Use `dryRun` where supported. AAP provides approval checks, scoped write locks, an operation ledger and sensitive-window guards. If a write has an unknown outcome, check the destination before retrying. Stop desktop automation with the floating Stop button or `Ctrl+Alt+F12` where available.

The default data root is `~/.local/share/aap/`. Override it with `AAP_DATA_DIR`. If `AAP_UPDATE_HOME` is set, use it in place of the entire `updates` directory in the examples. Protect configuration, pairing files, profiles, traces, screenshots and recordings even when redaction is enabled.

| Primitive | Location | Responsibility |
| --- | --- | --- |
| **Single-File SQLite WAL (`<= 5` tables)** | `state/aap.db` ([state-kernel.mjs](mcp/shared/state-kernel.mjs)) | Idempotent `operations`, HITL `approvals`, compiled `recipes`, `policy_rules`, `kv_meta` |
| **OS Cross-Process File Leases** | `leases/` ([cross-process-lease.mjs](mcp/shared/cross-process-lease.mjs)) | Multi-host desktop input / route write serialization with dead-PID & reboot auto-reclaim |
| **Dual-Version Atomic JSON** | `updates/state.json` ([atomic-fs.mjs](mcp/shared/atomic-fs.mjs)) | Release pointers & configs with `fsync + rename + .last-good` corruption recovery |
| **Rolling Append-Only JSONL + GC** | `traces/*.jsonl` ([artifact-gc.mjs](mcp/shared/artifact-gc.mjs)) | Redacted traces, screenshots, and video recordings with automatic quota & TTL GC |

## Everyday CLI Commands

Check versions and inspect local records after full installation.

```bash
aap version --json
aap trace list --json
aap recipe list --json
```

The following commands change local state. Choose only the one you need. Repair can remove stale data and reload extensions. An update can change all detected client configurations. Rollback requires a usable snapshot.

```bash
aap doctor --fix --gc --json
aap update --client all --json
aap update rollback --json
```

**Recovery on `main`.** These details describe current source, which may differ from the pinned trial release. GitHub updates check the release tag, source commit and archive digests. Stop on a mismatch. Check `aap version --json` and `activeUpdate.sources` for the active component origins. After interruption, the next update or rollback recovers uncommitted local switches under a lease. If registration fails after local activation, check the client settings and Native Host separately before retrying.

## Development & Verification

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:deps
pnpm run verify
```

`setup:deps` installs the two MCP packages from lockfiles with scripts disabled. `verify` runs `check:node`, `build`, `check`, `check:docs`, `check:harness`, `test` and `test:mcp-unit`. Real browser and desktop E2E tests are separate. See [Contributing](CONTRIBUTING.md).

For ordinary bugs, [open an issue](https://github.com/5102a/AgentAutomationPlatform/issues) with your OS, Node and component versions, minimal steps, exit code and redacted error. Report vulnerabilities privately using the [security policy](SECURITY.md).

## License

Released under the [MIT License](LICENSE).
