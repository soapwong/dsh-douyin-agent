<#
.SYNOPSIS
  检查或将 dsh-plugin-douyin 安装到 DeepSeek Harness 指定 profile（默认仅只读检查）。

.EXAMPLE
  .\scripts\install-local.ps1 -Profile desktop
  .\scripts\install-local.ps1 -Profile desktop -Install
#>
param(
  [ValidateSet('desktop', 'web', 'headless')]
  [string]$Profile = 'desktop',
  [switch]$Install
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistServer = Join-Path $RepoRoot 'dist\index.js'
$DistClient = Join-Path $RepoRoot 'dist\client.js'
$PatchFile = Join-Path $RepoRoot 'cordis.patch.yml'

Write-Host "=== dsh-plugin-douyin 本地安装检查 ===" -ForegroundColor Cyan
Write-Host "项目目录: $RepoRoot"
Write-Host "目标 Profile: $Profile"

if (-not (Test-Path $DistServer) -or -not (Test-Path $DistClient)) {
  Write-Host "[WARN] 尚未构建 dist 产物，请先运行: npm run build" -ForegroundColor Yellow
  exit 1
}
if (-not (Test-Path $PatchFile)) {
  Write-Host "[FAIL] 缺少 cordis.patch.yml" -ForegroundColor Red
  exit 1
}

$dshCmd = Get-Command dsh -ErrorAction SilentlyContinue
if (-not $dshCmd) {
  Write-Host "[FAIL] 未在 PATH 中找到 dsh 命令，请先安装 DeepSeek Harness。" -ForegroundColor Red
  exit 1
}

Write-Host "[OK] 检测到 DSH CLI: $($dshCmd.Source)" -ForegroundColor Green
Write-Host "[OK] 已就绪产物: dist/index.js, dist/client.js, cordis.patch.yml" -ForegroundColor Green

if (-not $Install) {
  Write-Host "`n当前为只读检查模式，未改动任何 DSH 配置。"
  Write-Host "如需安装到 '$Profile' profile，请追加 -Install 参数：" -ForegroundColor Cyan
  Write-Host "  .\scripts\install-local.ps1 -Profile $Profile -Install"
  exit 0
}

$pkgDir = Join-Path $env:USERPROFILE '.dsh\douyin-agent\packages'
New-Item -ItemType Directory -Force -Path $pkgDir | Out-Null
$tgzName = (npm pack --pack-destination $pkgDir | Select-Object -Last 1).Trim()
$tgzPath = Join-Path $pkgDir $tgzName

Write-Host "`n正在执行: dsh plugin --profile $Profile add $tgzPath" -ForegroundColor Cyan
& dsh plugin --profile $Profile add $tgzPath
Write-Host "`n安装完成！请完全退出并重新启动 DeepSeek Harness，然后进入「设置 → 抖音助手」。" -ForegroundColor Green
