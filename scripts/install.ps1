# AAP (Agent Automation Platform) universal Windows PowerShell installer.
# Downloads the latest SHA-256 verified release from GitHub Releases, activates
# the standalone `aap` CLI shim & MCP runtimes, and registers detected AI clients.
#
# Usage:
#   irm https://raw.githubusercontent.com/5102a/AgentAutomationPlatform/main/scripts/install.ps1 | iex
#
# Optional environment variables:
#   $env:AAP_UPDATE_REPO  GitHub repository owner/repo (default: 5102a/AgentAutomationPlatform)
#   $env:AAP_VERSION      Release tag to install, e.g. v0.1.110 (default: latest)
#   $env:AAP_CLIENT       MCP client: all|claude|claude-desktop|codex|cursor|windsurf|vscode|antigravity|pi|omp|none (default: all)
#   $env:AAP_DATA_DIR     Custom data directory (default: $HOME\.local\share\aap)
#   $env:AAP_PAIR_CHROME  Set to 1 to also initialize Chrome Native Messaging Host

$ErrorActionPreference = "Stop"

$Repo = if ($env:AAP_UPDATE_REPO) { $env:AAP_UPDATE_REPO } else { "5102a/AgentAutomationPlatform" }
$Version = if ($env:AAP_VERSION) { $env:AAP_VERSION } else { "latest" }
$Client = if ($env:AAP_CLIENT) { $env:AAP_CLIENT } else { "all" }
$DataDir = if ($env:AAP_DATA_DIR) { $env:AAP_DATA_DIR } else { Join-Path $HOME ".local\share\aap" }
$UpdateHome = if ($env:AAP_UPDATE_HOME) { $env:AAP_UPDATE_HOME } else { Join-Path $DataDir "updates" }

$nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
  throw "Node.js >= 22.18.0 is required. Install from https://nodejs.org/ and rerun."
}
$nodeVer = & $nodeCmd.Source -p "process.versions.node"
$nodeOk = & $nodeCmd.Source -e "const [M=0,m=0]=process.versions.node.split('.').map(Number); process.stdout.write((M>22||(M===22&&m>=18))?'1':'0')"
if ($nodeOk -ne "1") {
  throw "Node.js >= 22.18.0 is required (found v$nodeVer)."
}

$pythonwCmd = Get-Command pythonw.exe -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -notmatch 'WindowsApps' } | Select-Object -First 1
if (-not $pythonwCmd -and -not $env:AAP_PYTHONW) {
  Write-Warning "pythonw.exe not found in PATH. Windows hidden (no-console-flash) execution requires Python 3 (pythonw.exe) or AAP_PYTHONW."
}

$tarExe = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Test-Path -LiteralPath $tarExe)) {
  $tarCmd = Get-Command tar -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $tarCmd) { throw "tar.exe is required to extract release archives." }
  $tarExe = $tarCmd.Source
}

$headers = @{
  "Accept" = "application/vnd.github+json"
  "User-Agent" = "aap-installer"
}
if ($env:GITHUB_TOKEN) {
  $headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)"
}

$apiUrl = if ($Version -eq "latest") {
  "https://api.github.com/repos/$Repo/releases/latest"
} else {
  $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  "https://api.github.com/repos/$Repo/releases/tags/$tag"
}

Write-Host "==> Fetching AAP release metadata from $Repo ($Version)..."
$release = Invoke-RestMethod -Uri $apiUrl -Headers $headers
$tagName = $release.tag_name
$manifestAsset = $release.assets | Where-Object { $_.name -eq "release-manifest.json" } | Select-Object -First 1
if (-not $manifestAsset) {
  throw "Release $tagName is missing release-manifest.json."
}

$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("aap-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  $manifestPath = Join-Path $tmpDir "release-manifest.json"
  Invoke-WebRequest -Uri $manifestAsset.browser_download_url -Headers $headers -OutFile $manifestPath
  $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json

  $cliAssetName = $manifest.components.cli.asset
  $cliExpectedSha = $manifest.components.cli.sha256.ToLowerInvariant()
  $cliAsset = $release.assets | Where-Object { $_.name -eq $cliAssetName } | Select-Object -First 1
  if (-not $cliAsset) {
    throw "Release $tagName is missing asset $cliAssetName."
  }

  Write-Host "==> Downloading $cliAssetName ($tagName)..."
  $tgzPath = Join-Path $tmpDir $cliAssetName
  Invoke-WebRequest -Uri $cliAsset.browser_download_url -Headers $headers -OutFile $tgzPath

  Write-Host "==> Verifying SHA-256 checksum..."
  $actualSha = (Get-FileHash -LiteralPath $tgzPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $cliExpectedSha) {
    throw "SHA-256 mismatch for $cliAssetName (expected $cliExpectedSha, got $actualSha)."
  }

  $stageDir = Join-Path $tmpDir "platform"
  New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
  & $tarExe -xzf $tgzPath -C $stageDir
  if ($LASTEXITCODE -ne 0) { throw "Failed to extract $cliAssetName." }

  Write-Host "==> Installing AAP $tagName via verified update engine..."
  $env:AAP_DATA_DIR = $DataDir
  $env:AAP_UPDATE_HOME = $UpdateHome
  $env:AAP_UPDATE_REPO = $Repo

  $cliJs = Join-Path $stageDir "dist\cli\index.js"
  if ($Client -ne "none") {
    & $nodeCmd.Source $cliJs update --source github --repo $Repo --version $tagName --client $Client
    if ($LASTEXITCODE -ne 0) {
      Write-Host "==> No supported AI client config directory found yet; completing standalone install..."
      & $nodeCmd.Source $cliJs update --source github --repo $Repo --version $tagName
      if ($LASTEXITCODE -ne 0) { throw "AAP install failed." }
    }
  } else {
    & $nodeCmd.Source $cliJs update --source github --repo $Repo --version $tagName
    if ($LASTEXITCODE -ne 0) { throw "AAP install failed." }
  }

  if ($env:AAP_PAIR_CHROME -eq "1") {
    $nativeSetup = Join-Path $UpdateHome "current\mcp\browser_task\setup-stagehand-native.mjs"
    if (Test-Path -LiteralPath $nativeSetup) {
      Write-Host "==> Initializing Chrome Native Messaging Host..."
      & $nodeCmd.Source $nativeSetup --init
    }
  }

  $binDir = Join-Path $UpdateHome "bin"
  $extDir = Join-Path $UpdateHome "extensions\stagehand\current"
  Write-Host ""
  Write-Host "AAP $tagName installed successfully!" -ForegroundColor Green
  Write-Host "  CLI bin dir      : $binDir"
  Write-Host "  Chrome extension : $extDir"
  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  1. Add '$binDir' to your User PATH (System Environment Variables), then run: aap doctor"
  Write-Host "  2. (Optional L2)     : setx ANTHROPIC_API_KEY `"sk-ant-...`""
  Write-Host "  3. (Optional Chrome) : node `"$UpdateHome\current\mcp\browser_task\setup-stagehand-native.mjs`" --init"
  Write-Host "                         Then open chrome://extensions -> Load unpacked -> $extDir"
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
