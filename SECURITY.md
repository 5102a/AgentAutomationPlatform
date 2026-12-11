# Security Policy

## Local-First Privacy Architecture

AAP (Agent Automation Platform) is designed as a **local-only physical exoskeleton** with zero background daemons and zero telemetry:

- **No Remote Data Collection**: All state (`state/aap.db`), cross-process leases (`leases/`), traces, screenshots, and recordings remain strictly on your local machine under `~/.local/share/aap/` (or `$AAP_DATA_DIR`).
- **Secret Isolation**:
  - Sensitive local files (`.env`, `local.json`, `stagehand-native-*.json` pairing secrets, Chrome profile data) are never exported or committed.
  - Subprocess environments strip inherited API keys and proxy variables before spawning browser helper processes.
  - Trace logs and dry-run diffs automatically redact sensitive tokens and authorization headers.
- **Bounded Write Execution & HITL Guardrails**:
  - High-risk browser mutations support `dryRun: true` previews, deterministic operation idempotency ledgers (`operationId`), and point-scoped CDP write-gate locks after explicit human approval.
  - Desktop Computer Use enforces sensitive-window guards (password/elevation prompts) and immediate human-takeover abort (`Ctrl+Alt+F12` or floating Stop button).

## Note on Chrome Extension `manifest.json` `key`

[mcp/browser_task/stagehand-extension/manifest.json](mcp/browser_task/stagehand-extension/manifest.json) contains a `"key"` field. Per the [Chrome Extensions Manifest Specification](https://developer.chrome.com/docs/extensions/reference/manifest/key), this is a **base64-encoded RSA public key** (not a private key or secret) used solely to guarantee a deterministic Extension ID across machines so Chrome's Native Messaging Host `allowed_origins` matches cleanly without manual ID reconfiguration.

## Supported Versions

Security fixes are released on the latest `main` branch and published via SHA-256 verified GitHub Releases (`aap update`).

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities. Instead:

1. Use **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab), or contact the maintainers privately.
2. Include reproduction steps, affected component/version (`aap version --json`), and impact assessment.
3. We aim to acknowledge reports within 72 hours and coordinate a verified patch release.
