# BizFlow 运营验证台 · 一键启动（PowerShell 版）
# 用法：右键「使用 PowerShell 运行」，或在终端执行 .\start.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $bases = Join-Path $env:LOCALAPPDATA 'Doubao\User Data\sandbox_runtime\bases'
  if (Test-Path $bases) {
    $hit = Get-ChildItem -Path $bases -Directory -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName 'node\node.exe' } |
      Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($hit) { return $hit }
  }
  foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe")) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

Write-Host ''
Write-Host '  BizFlow 运营验证台  正在启动...' -ForegroundColor Cyan
Write-Host ''

$node = Find-Node
if (-not $node) {
  Write-Host '  [x] 没有找到 node.exe。' -ForegroundColor Red
  Write-Host '      装一个 Node 18+（https://nodejs.org），或用 $env:NODE 指定路径后重试。'
  Read-Host '按回车退出'
  exit 1
}

Write-Host ("  Node: {0}" -f $node)
Write-Host ("  版本: {0}" -f (& $node -v))

# 依赖探测：本 MVP 用 Node 内置 node:sqlite（Node >= 22.5）
& $node -e "require('node:sqlite')" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host '  [x] 这个 Node 没有内置 node:sqlite，无法开库。' -ForegroundColor Red
  Write-Host '      需要 Node 22.5 及以上（本机实测 v22.23.2 免 flag 可用），装好重跑即可，无需 npm install。'
  Read-Host '按回车退出'
  exit 1
}
Write-Host '  依赖检查：node:sqlite 可用（SQLite 走内置模块，无需 npm install）'
Write-Host ''

$url = 'http://127.0.0.1:8787'
Start-Job -ScriptBlock {
  param($u)
  Start-Sleep -Seconds 2
  Start-Process $u
} -ArgumentList $url | Out-Null

& $node server.js