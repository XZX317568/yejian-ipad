<#
.SYNOPSIS
    页间 (Yejian v6) Windows 一键启动与局域网 iPad 联调脚本。

.DESCRIPTION
    自动定位内置前端目录 rust-reader\web-ui，必要时离线单线程编译
    yejian-server (yejian-desktop.exe)，并启动本地/局域网 HTTP + SSE 核心服务。

.EXAMPLE
    .\tools\run-yejian-v6.ps1 -SeedDemo -Lan

.EXAMPLE
    .\tools\run-yejian-v6.ps1 -Port 18620 -NoOpen -Rebuild
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)]
    [int]$Port = 18620,

    [string]$DataDir = '',

    [switch]$Lan,

    [switch]$SeedDemo,

    [switch]$NoOpen,

    [switch]$Rebuild,

    [switch]$Release,

    [string]$Token = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
    $OutputEncoding = $utf8NoBom
} catch {
    # 非交互控制台或重定向输出场景下忽略编码设置异常
}

function Get-LanIPv4Addresses {
    $addresses = New-Object System.Collections.Generic.List[string]
    try {
        $interfaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        foreach ($nic in $interfaces) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) {
                continue
            }
            if ($nic.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback -or
                $nic.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Tunnel) {
                continue
            }
            $desc = ($nic.Description + ' ' + $nic.Name).ToLowerInvariant()
            if ($desc -match 'vethernet|virtualbox|vmware|hyper-v|wsl|loopback|tailscale|zerotier|wireguard|clash|sing-box|mihomo|utun') {
                continue
            }
            $ipProps = $nic.GetIPProperties()
            foreach ($uni in $ipProps.UnicastAddresses) {
                if ($uni.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
                    continue
                }
                $ip = $uni.Address.IPAddressToString
                if ($ip.StartsWith('127.') -or $ip.StartsWith('169.254.')) {
                    continue
                }
                if (-not $addresses.Contains($ip)) {
                    $addresses.Add($ip)
                }
            }
        }
    } catch {
        # 网卡探测失败时保持空列表，不影响主服务启动
    }
    return $addresses.ToArray()
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$RustDir = Join-Path $RepoRoot 'rust-reader'
$ManifestPath = Join-Path $RustDir 'Cargo.toml'
$UiDir = Join-Path $RustDir 'web-ui'
$UiIndex = Join-Path $UiDir 'index.html'

if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    Write-Error "找不到 Rust 工程文件：$ManifestPath"
    exit 1
}

if (-not (Test-Path -LiteralPath $UiIndex -PathType Leaf)) {
    Write-Error "找不到内置前端资源：$UiIndex"
    exit 1
}

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $ResolvedDataDir = Join-Path $RustDir 'data'
} else {
    if ([System.IO.Path]::IsPathRooted($DataDir)) {
        $ResolvedDataDir = $DataDir
    } else {
        $ResolvedDataDir = Join-Path $RepoRoot $DataDir
    }
}

if (-not (Test-Path -LiteralPath $ResolvedDataDir)) {
    New-Item -ItemType Directory -Path $ResolvedDataDir -Force | Out-Null
}
$ResolvedDataDir = (Resolve-Path -LiteralPath $ResolvedDataDir).Path

$ProfileName = if ($Release) { 'release' } else { 'debug' }
$TargetDir = if ([string]::IsNullOrWhiteSpace($env:CARGO_TARGET_DIR)) {
    Join-Path $RustDir 'target'
} else {
    $env:CARGO_TARGET_DIR
}
$ExePath = Join-Path (Join-Path $TargetDir $ProfileName) 'yejian-desktop.exe'

if ($Rebuild -or (-not (Test-Path -LiteralPath $ExePath -PathType Leaf))) {
    $CargoCmd = Get-Command 'cargo' -ErrorAction SilentlyContinue
    if (-not $CargoCmd) {
        Write-Error '未找到 cargo 命令，请确认已安装 Rust 工具链并将其加入 PATH。'
        exit 1
    }

    $TmpDir = Join-Path $RepoRoot '.tools\tmp'
    if (-not (Test-Path -LiteralPath $TmpDir)) {
        New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null
    }
    $env:TEMP = $TmpDir
    $env:TMP = $TmpDir

    $CargoArgs = @(
        'build',
        '--offline',
        '--manifest-path', $ManifestPath,
        '-p', 'yejian-server',
        '--bin', 'yejian-desktop',
        '-j', '1'
    )
    if ($Release) {
        $CargoArgs += '--release'
    }

    Write-Host '[页间 v6] 正在编译本地核心服务 yejian-desktop (-j 1, --offline)...' -ForegroundColor Cyan
    Write-Host ("  命令: cargo " + ($CargoArgs -join ' ')) -ForegroundColor DarkGray
    Write-Host "  临时目录: $TmpDir" -ForegroundColor DarkGray

    & $CargoCmd.Source @CargoArgs
    $buildExit = $LASTEXITCODE
    if ($buildExit -ne 0) {
        Write-Error "编译 yejian-desktop 失败（退出码 $buildExit）。若是首次拉取依赖，请检查本地 Cargo 缓存是否完整。"
        exit $buildExit
    }

    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
        Write-Error "编译完成但未找到可执行文件：$ExePath"
        exit 1
    }
}

$LanIps = @()
if ($Lan) {
    $LanIps = @(Get-LanIPv4Addresses)
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor DarkYellow
Write-Host '  页间 · Yejian v6 启动器 (Windows / iPad 局域网联调)' -ForegroundColor Yellow
Write-Host '============================================================' -ForegroundColor DarkYellow
Write-Host "  可执行文件 : $ExePath"
Write-Host "  数据目录   : $ResolvedDataDir"
Write-Host "  前端目录   : $UiDir"
if ($Port -eq 0) {
    Write-Host '  本机地址   : 自动分配端口（启动后请查看下方服务端输出的完整 URL）'
} else {
    Write-Host "  本机地址   : http://127.0.0.1:$Port/  (完整鉴权链接见下方服务输出)"
}

if ($Lan) {
    if ($LanIps.Count -gt 0) {
        foreach ($ip in $LanIps) {
            if ($Port -eq 0) {
                Write-Host "  局域网 IP  : $ip  (iPad 访问链接见下方服务输出的带 token 地址)" -ForegroundColor Green
            } else {
                Write-Host "  局域网地址 : http://${ip}:${Port}/  (iPad 请复制下方带 ?token= 的完整链接)" -ForegroundColor Green
            }
        }
    } else {
        Write-Host '  局域网模式 : 已开启 (0.0.0.0)，但未自动探测到局域网 IPv4，请以 ipconfig 为准' -ForegroundColor Yellow
    }
    Write-Host '  提示       : 首次在 iPad Safari 打开若无法连接，请放行 Windows 防火墙对应端口。' -ForegroundColor DarkGray
} else {
    Write-Host '  监听模式   : 仅本机 127.0.0.1（如需 iPad 同局域网联调请附加 -Lan 参数）' -ForegroundColor DarkGray
}

if ($SeedDemo) {
    Write-Host '  演示书库   : 已启用 (-SeedDemo，空库时自动写入示例漫画)' -ForegroundColor DarkGray
}
Write-Host '============================================================' -ForegroundColor DarkYellow
Write-Host ''

$ServerArgs = @(
    '--data-dir', $ResolvedDataDir,
    '--ui-dir', $UiDir,
    '--port', $Port.ToString()
)
if ($Lan) {
    $ServerArgs += '--lan'
}
if ($SeedDemo) {
    $ServerArgs += '--seed-demo'
}
if ($NoOpen) {
    $ServerArgs += '--no-open'
}
if (-not [string]::IsNullOrWhiteSpace($Token)) {
    $ServerArgs += @('--token', $Token)
}

& $ExePath @ServerArgs
exit $LASTEXITCODE
