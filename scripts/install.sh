#!/usr/bin/env bash
# AAP (Agent Automation Platform) universal macOS / Linux installer.
# Downloads the latest SHA-256 verified release from GitHub Releases, activates
# the standalone `aap` CLI shim & MCP runtimes, and registers detected AI clients.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.sh | bash
#
# Optional environment variables:
#   AAP_UPDATE_REPO   GitHub repository owner/repo (default: 5102a/AgentAutomationPlatform)
#   AAP_VERSION       Release tag to install, e.g. v0.1.110 (default: latest)
#   AAP_CLIENT        MCP client to register: all|claude|claude-desktop|codex|cursor|windsurf|vscode|antigravity|pi|omp|none (default: all)
#   AAP_DATA_DIR      Custom data directory (default: ~/.local/share/aap)
#   AAP_PAIR_CHROME   Set to 1 to also initialize Chrome Native Messaging Host

set -euo pipefail

REPO="${AAP_UPDATE_REPO:-5102a/AgentAutomationPlatform}"
VERSION="${AAP_VERSION:-latest}"
CLIENT="${AAP_CLIENT:-all}"
DATA_DIR="${AAP_DATA_DIR:-${HOME}/.local/share/aap}"
UPDATE_HOME="${AAP_UPDATE_HOME:-${DATA_DIR}/updates}"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found in PATH." >&2
    exit 1
  fi
}

require_cmd node
require_cmd curl
require_cmd tar

NODE_VER="$(node -p 'process.versions.node')"
NODE_OK="$(node -e 'const [M=0,m=0]=process.versions.node.split(".").map(Number); process.stdout.write((M>22||(M===22&&m>=18))?"1":"0")')"
if [ "$NODE_OK" != "1" ]; then
  echo "Error: Node.js >= 22.18.0 is required (found v${NODE_VER})." >&2
  echo "Install via nvm (nvm install 22 && nvm use 22) or https://nodejs.org/" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aap-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

API_URL="https://api.github.com/repos/${REPO}/releases/latest"
if [ "$VERSION" != "latest" ]; then
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *)  TAG="v${VERSION}" ;;
  esac
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/${TAG}"
fi

echo "==> Fetching AAP release metadata from ${REPO} (${VERSION})..."
AUTH_ARGS=()
if [ -n "${GITHUB_TOKEN:-}" ]; then
  AUTH_ARGS=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
fi

RELEASE_JSON="${TMP_DIR}/release.json"
curl -fsSL \
  -H "Accept: application/vnd.github+json" \
  -H "User-Agent: aap-installer" \
  "${AUTH_ARGS[@]}" \
  "$API_URL" -o "$RELEASE_JSON"

MANIFEST_URL="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const a=(r.assets||[]).find(x=>x.name==="release-manifest.json"); if(!a) process.exit(1); process.stdout.write(a.browser_download_url);' "$RELEASE_JSON")"
TAG_NAME="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(r.tag_name||"");' "$RELEASE_JSON")"

MANIFEST_FILE="${TMP_DIR}/release-manifest.json"
curl -fsSL -H "User-Agent: aap-installer" "${AUTH_ARGS[@]}" "$MANIFEST_URL" -o "$MANIFEST_FILE"

PLATFORM_ASSET="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(m.components.cli.asset);' "$MANIFEST_FILE")"
PLATFORM_SHA="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(m.components.cli.sha256);' "$MANIFEST_FILE")"
PLATFORM_URL="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const name=process.argv[2]; const a=(r.assets||[]).find(x=>x.name===name); if(!a) process.exit(1); process.stdout.write(a.browser_download_url);' "$RELEASE_JSON" "$PLATFORM_ASSET")"

echo "==> Downloading ${PLATFORM_ASSET} (${TAG_NAME})..."
PLATFORM_TGZ="${TMP_DIR}/${PLATFORM_ASSET}"
curl -fsSL -H "User-Agent: aap-installer" "${AUTH_ARGS[@]}" "$PLATFORM_URL" -o "$PLATFORM_TGZ"

echo "==> Verifying SHA-256 checksum..."
ACTUAL_SHA="$(node -e 'const fs=require("fs"),c=require("crypto"); const h=c.createHash("sha256"); h.update(fs.readFileSync(process.argv[1])); process.stdout.write(h.digest("hex"));' "$PLATFORM_TGZ")"
if [ "$ACTUAL_SHA" != "$PLATFORM_SHA" ]; then
  echo "Error: SHA-256 mismatch for ${PLATFORM_ASSET} (expected ${PLATFORM_SHA}, got ${ACTUAL_SHA})." >&2
  exit 1
fi

STAGE_DIR="${TMP_DIR}/platform"
mkdir -p "$STAGE_DIR"
tar -xzf "$PLATFORM_TGZ" -C "$STAGE_DIR"

echo "==> Installing AAP ${TAG_NAME} via verified update engine..."
export AAP_DATA_DIR="$DATA_DIR"
export AAP_UPDATE_HOME="$UPDATE_HOME"
export AAP_UPDATE_REPO="$REPO"

UPDATE_CMD=(node "${STAGE_DIR}/dist/cli/index.js" update --source github --repo "$REPO" --version "$TAG_NAME")
if [ "$CLIENT" != "none" ]; then
  if ! "${UPDATE_CMD[@]}" --client "$CLIENT"; then
    echo "==> No supported AI client config directory found yet; completing standalone install without client registration..."
    "${UPDATE_CMD[@]}"
  fi
else
  "${UPDATE_CMD[@]}"
fi

if [ "${AAP_PAIR_CHROME:-0}" = "1" ]; then
  NATIVE_SETUP="${UPDATE_HOME}/current/mcp/browser_task/setup-stagehand-native.mjs"
  if [ -f "$NATIVE_SETUP" ]; then
    echo "==> Initializing Chrome Native Messaging Host..."
    node "$NATIVE_SETUP" --init
  fi
fi

BIN_DIR="${UPDATE_HOME}/bin"
EXT_DIR="${UPDATE_HOME}/extensions/stagehand/current"
echo ""
echo "✅ AAP ${TAG_NAME} installed successfully!"
echo "   CLI binary      : ${BIN_DIR}/aap"
echo "   Chrome extension: ${EXT_DIR}"
echo ""
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    echo "Add AAP to your PATH (append to ~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"${BIN_DIR}:\$PATH\""
    echo ""
    ;;
esac
echo "Next steps:"
echo "  1. Verify environment : ${BIN_DIR}/aap doctor"
echo "  2. (Optional L2)      : export ANTHROPIC_API_KEY=\"sk-ant-...\""
echo "  3. (Optional Chrome)  : node \"${UPDATE_HOME}/current/mcp/browser_task/setup-stagehand-native.mjs\" --init"
echo "                          Then load unpacked extension from: ${EXT_DIR}"
