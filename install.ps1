param(
  [switch]$UseMirror
)

$ErrorActionPreference = "Stop"

$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-whale-widget"

Write-Host "[1/5] Installing plugin to $TargetDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$copyDirs = @("assets", "server", "ui", "scripts", "desktop", "rules")
foreach ($d in $copyDirs) {
  $srcSub = Join-Path $SourceDir $d
  $dstSub = Join-Path $TargetDir $d
  if (Test-Path $srcSub) {
    New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
    Copy-Item -Path (Join-Path $srcSub "*") -Destination $dstSub -Recurse -Force
  }
}

foreach ($f in @("plugin.json", "mcp_config.json", "package.json", "hooks.json", "README.md", "LICENSE")) {
  $srcFile = Join-Path $SourceDir $f
  if (Test-Path $srcFile) {
    Copy-Item -Path $srcFile -Destination (Join-Path $TargetDir $f) -Force
  }
}

Write-Host "[2/5] Configuring local path in rules\AGENTS.md ..." -ForegroundColor Cyan
$rulesPath = Join-Path $TargetDir "rules\AGENTS.md"
if (Test-Path $rulesPath) {
  $content = Get-Content -Raw -Encoding UTF8 $rulesPath
  $content = $content.Replace("__PLUGIN_ROOT__", $TargetDir)
  [System.IO.File]::WriteAllText($rulesPath, $content, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "[3/5] Installing MCP server & UI build dependencies ..." -ForegroundColor Cyan
Push-Location $TargetDir
npm install --no-audit --no-fund
npm run build
Pop-Location

Write-Host "[4/5] Installing Electron runtime for floating desktop widget ..." -ForegroundColor Cyan
Push-Location (Join-Path $TargetDir "desktop")
if ($UseMirror) {
  $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
}
npm install --no-audit --no-fund --ignore-scripts
node node_modules\electron\install.js
Pop-Location

$syncCmd = "node $TargetDir\scripts\sync-quota-hook.mjs"
Write-Host ""
Write-Host "[5/5] Installation complete!" -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor Yellow
Write-Host "  1. Restart Antigravity (or refresh MCP servers) so the plugin activates globally."
Write-Host "  2. Optional: Add this command to Antigravity Settings -> Tool Permissions -> Terminal Commands to skip approval prompts:"
Write-Host "     $syncCmd" -ForegroundColor White
