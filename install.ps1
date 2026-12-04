$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue) -or
    -not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Host "[缺少依赖] 请先安装带 npm 的 Node.js (>= 18): https://nodejs.org/"
  exit 1
}

& node (Join-Path $PSScriptRoot "serena-mcp.mjs") @args --setup
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& npm install -g $PSScriptRoot
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "[完成] 可以用 serena-mcp --no-tunnel . 启动当前项目。"
