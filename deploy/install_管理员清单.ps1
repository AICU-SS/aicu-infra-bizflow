# ============================================================
# BizFlow｜管理员 PowerShell 一键清单（兜底脚本）
# ------------------------------------------------------------
# 适用场景：
#   A) Docker Desktop 安装器提示「WSL 未启用」，要求你重启/启用组件
#   B) 重启后想一次性让环境干净可用
#   C) 想跳过 GUI 全部命令行搞定
# 使用方法：
#   1) 右键「开始菜单 → 终端(管理员)」 或 「PowerShell(管理员)」
#   2) cd 到本文件所在目录：
#        cd e:\code\bscode\deploy
#   3) 执行：
#        powershell -ExecutionPolicy Bypass -File .\install_管理员清单.ps1
#        （或直接把里面的命令一段段复制进管理员窗口）
# 执行顺序：启用组件 → 装内核 → 装 Ubuntu → 初始化 WSL2 → 验证 Docker CLI/daemon → 启动 compose
# ============================================================

$ErrorActionPreference = "Continue"
function Step($msg) { Write-Host ""; Write-Host "==> $msg" -ForegroundColor Cyan }
function Ok($msg)  { Write-Host "    ✅ $msg" -ForegroundColor Green }
function Warn($msg){ Write-Host "    ⚠️  $msg" -ForegroundColor Yellow }
function Fail($msg){ Write-Host "    ❌ $msg" -ForegroundColor Red }

# ------------------------------------------------------------------
# Step 1：启用「适用于 Linux 的 Windows 子系统」+「虚拟机平台」（需重启）
# ------------------------------------------------------------------
Step "Step 1/7：启用 WSL / VirtualMachinePlatform 系统组件"
$rebootRequired = $false

$wsl = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux
if ($wsl.State -ne 'Enabled') {
  Write-Host "    启用 Microsoft-Windows-Subsystem-Linux..."
  $r = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -NoRestart -All
  if ($r.RestartNeeded) { $rebootRequired = $true }
} else { Ok "WSL 已启用" }

$vmp = Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform
if ($vmp.State -ne 'Enabled') {
  Write-Host "    启用 VirtualMachinePlatform..."
  $r = Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -NoRestart -All
  if ($r.RestartNeeded) { $rebootRequired = $true }
} else { Ok "VirtualMachinePlatform 已启用" }

if ($rebootRequired) {
  Fail "组件已启用，但需要 重启 才能生效。"
  Warn "👉 请现在 重启电脑；重启后再重新跑本脚本（会跳过 Step 1）。";
  $choice = Read-Host "是否现在重启？(y/N)"
  if ($choice -match '^[yY]$') { Restart-Computer }
  exit 0
}
Ok "系统组件已启用且无需重启（之前已重启过）"

# ------------------------------------------------------------------
# Step 2：安装 WSL2 内核更新包（x64）
# ------------------------------------------------------------------
Step "Step 2/7：安装/更新 WSL2 Linux 内核"
wsl --update 2>&1 | Out-String | Write-Host
# 把 WSL2 设为默认
wsl --set-default-version 2 2>&1 | Out-Null
Ok "WSL2 默认内核已就绪"

# ------------------------------------------------------------------
# Step 3：安装 Ubuntu（WSL 默认发行版；Docker Desktop 可复用它）
# ------------------------------------------------------------------
Step "Step 3/7：安装 Ubuntu 默认发行版（Microsoft Store / wsl --install 在线）"
$list = wsl --list --quiet 2>$null
if ($list -match 'Ubuntu') {
  Ok "已检测到 Ubuntu 发行版"
} else {
  Warn "未检测到 Ubuntu；调用 wsl --install --no-distribution 已在 Step1 做过。"
  Warn "如你想一键安装 Ubuntu：执行  wsl --install -d Ubuntu（需要 Microsoft Store 网络可用）"
  Warn "  或打开 Microsoft Store 搜索 Ubuntu 22.04 LTS → 获取 → 打开 → 设置用户名/密码（任一用户均可，不影响 Docker Desktop）"
}

# ------------------------------------------------------------------
# Step 4：如果还没装 Docker Desktop → 启动下载好的安装器
# ------------------------------------------------------------------
Step "Step 4/7：Docker Desktop 安装检查"
$cliStandard = "$env:ProgramFiles\Docker\Docker\resources\bin\docker.exe"
if (Test-Path $cliStandard) {
  Ok "检测到 Docker Desktop 已安装：$cliStandard"
} else {
  $installer = Join-Path $env:USERPROFILE "Downloads\Docker-Desktop-Installer-4.88.1.exe"
  if (Test-Path $installer) {
    Warn "未检测到安装产物，启动安装器：$installer"
    Start-Process -FilePath $installer -ArgumentList 'install --accept-license --quiet' -Verb RunAs -Wait
  } else {
    Fail "安装器不存在：$installer；请重新在普通用户 PowerShell 跑 Trae 给的 wget 下载命令。"
    exit 1
  }
}

# ------------------------------------------------------------------
# Step 5：刷新当前会话 PATH → 检查 docker CLI 是否可用
# ------------------------------------------------------------------
Step "Step 5/7：刷新 PATH → 验证 docker CLI"
$env:PATH = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) {
  # 补标准路径
  $p = "$env:ProgramFiles\Docker\Docker\resources\bin"
  if (Test-Path (Join-Path $p 'docker.exe')) {
    $env:PATH = "$p;$env:PATH"
  }
}
try {
  $v = & docker --version 2>&1
  Ok "docker $v"
} catch {
  Fail "docker CLI 仍然不可用。请确认 Docker Desktop 安装完成后再试。"
  exit 1
}
try {
  $v = & docker compose version 2>&1
  Ok "docker compose $v"
} catch {
  Fail "docker compose 子命令不可用。"
  exit 1
}

# ------------------------------------------------------------------
# Step 6：启动 Docker Desktop daemon（GUI 启动一次；无需登录也能用）
# ------------------------------------------------------------------
Step "Step 6/7：尝试启动 Docker Desktop（后台等待 daemon）"
$dd = "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe"
$proc = Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue
if (-not $proc -and (Test-Path $dd)) {
  Start-Process $dd
  Warn "已启动 Docker Desktop 窗口：请在桌面上完成首次启动向导（无需登录，右下角齿轮可跳过）。"
}
# 最多等 3 分钟 daemon
Write-Host "    等 daemon 起来（最多 3 分钟）..." -ForegroundColor DarkYellow
$deadline = (Get-Date).AddMinutes(3)
$ok = $false
while ((Get-Date) -lt $deadline) {
  try {
    $null = & docker info 2>&1
    $ok = $true; break
  } catch { Start-Sleep -Seconds 5 }
}
if ($ok) {
  Ok "Docker daemon 已就绪（Linux 容器 / WSL2 后端）"
} else {
  Fail "daemon 超时未就绪。请打开 Docker Desktop 窗口查看报错（常见是 WSL2 内核未装 → 跑 wsl --update）"
  Fail "  或打开 Docker Desktop → 设置 → 引擎：确认启用了 Use the WSL 2 based engine。"
  exit 1
}

# ------------------------------------------------------------------
# Step 7：cd 到 deploy → docker compose up -d（拉起 PG/Redis/EMQX）
# ------------------------------------------------------------------
Step "Step 7/7：cd deploy → docker compose up -d，等待 healthy"
$proj = "e:\code\bscode\deploy"
if (-not (Test-Path (Join-Path $proj 'docker-compose.yml'))) {
  Fail "找不到 docker-compose.yml 在 $proj"
  exit 1
}
Set-Location $proj
Write-Host "    执行：docker compose up -d"
& docker compose up -d 2>&1 | Out-String | Write-Host
Start-Sleep -Seconds 5
& docker compose ps 2>&1 | Out-String | Write-Host

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host "  所有中间件已启动，接下来你可以在另一个终端（无需管理员）：" -ForegroundColor Green
Write-Host "    cd e:\code\bscode" -ForegroundColor Green
Write-Host "    go run ./cmd/server" -ForegroundColor Green
Write-Host "  然后按 docs/本地验证记录.md 「二、步骤 3~5」跑接口联调。" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green
