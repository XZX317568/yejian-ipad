#Requires -Version 7.0
<#
.SYNOPSIS
    Link the embedded server and build the standalone Android WebView APK.
.EXAMPLE
    .\tools\build-rust-android.ps1 -SkipRust
    .\tools\build-rust-android.ps1 -SkipRust -SkipGradle
    .\tools\build-rust-android.ps1 -Profile release
#>
[CmdletBinding()]
param(
    [ValidateSet('debug', 'release')][string]$Profile = 'debug',
    [ValidateSet('arm64-v8a','x86_64')][string]$Abi = 'arm64-v8a',
    [ValidateRange(24, 24)][int]$ApiLevel = 24,
    [string]$AndroidSdk = '',
    [string]$NdkVersion = '28.2.13676358',
    [string]$JavaHome = '',
    [string]$StaticLib = '',
    [switch]$SkipRust,
    [switch]$SkipGradle
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$rustRoot = Join-Path $root 'rust-reader'
$platform = Join-Path $rustRoot 'platform\android'
$Profile = $Profile.ToLowerInvariant()
$Abi = $Abi.ToLowerInvariant()
$triple = 'aarch64-linux-android'
if ($Abi -eq 'x86_64') {
    if (!$SkipGradle -or $Profile -ne 'debug') { throw 'Use build-folio-preview.ps1 -Emulator for x86_64 validation.' }
    $triple = 'x86_64-linux-android'
}
if (!$AndroidSdk) { $AndroidSdk = $env:ANDROID_HOME }
if (!$AndroidSdk) { $AndroidSdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$env:ANDROID_HOME = (Resolve-Path -LiteralPath $AndroidSdk).Path
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:ANDROID_NDK_HOME = Join-Path $env:ANDROID_HOME "ndk\$NdkVersion"
$env:ANDROID_NDK_ROOT = $env:ANDROID_NDK_HOME
$bin = Join-Path $env:ANDROID_NDK_HOME 'toolchains\llvm\prebuilt\windows-x86_64\bin'
$clang = Join-Path $bin 'clang.exe'
if (!(Test-Path -LiteralPath $clang)) { throw "找不到 NDK $NdkVersion 的 clang。" }
if ($StaticLib -and !$SkipRust) { throw '-StaticLib 需要搭配 -SkipRust。' }
if (!$StaticLib) { $StaticLib = Join-Path $rustRoot "target\$triple\$Profile\libyejian_server.a" }

if (!$SkipRust) {
    Push-Location $rustRoot
    try {
        $env:CARGO_TARGET_DIR = Join-Path $rustRoot 'target'
        $arguments = @('ndk', '-t', $Abi, '--platform', "$ApiLevel", 'build', '--offline',
                       '--locked', '-j', '1', '-p', 'yejian-server', '--lib')
        if ($Profile -eq 'release') { $arguments += '--release' }
        & cargo @arguments
        if ($LASTEXITCODE) { throw "cargo ndk 失败 ($LASTEXITCODE)" }
    } finally { Pop-Location }
}
if (!(Test-Path -LiteralPath $StaticLib -PathType Leaf)) { throw "缺少 $Profile 的 libyejian_server.a。" }
$jni = Join-Path $rustRoot 'crates\yejian-server\android\yejian_jni.c'
$build = if ($Abi -eq 'x86_64') { 'app\build\folio-emulator' } else { 'app\build' }
$outDir = Join-Path $platform "$build\generated\yejianJni\$Profile\$Abi"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$so = Join-Path $outDir 'libyejian_android.so'
$link = @(
    "--target=$triple$ApiLevel", '-shared', '-fPIC', '-O2', '-Wl,--no-undefined',
    '-Wl,--gc-sections', '-Wl,--exclude-libs,ALL', '-Wl,-soname,libyejian_android.so',
    '-Wl,-z,max-page-size=16384', '-Wl,-z,common-page-size=16384', '-Wl,--threads=1',
    '-Wl,--strip-debug', $jni, $StaticLib, '-lc++_static', '-lc++abi',
    '-landroid', '-llog', '-lz', '-ldl', '-lm', '-o', $so
)
& $clang @link
if ($LASTEXITCODE) { throw "链接 JNI 失败 ($LASTEXITCODE)" }
$headers = & (Join-Path $bin 'llvm-readelf.exe') '-lW' $so
if ($LASTEXITCODE) { throw '无法检查 ELF。' }
$loads = @($headers | Where-Object { $_ -match '^\s*LOAD\s' })
if (!$loads.Count -or ($loads -notmatch '\s0x4000\s*$')) { throw 'ELF LOAD 段未按 16 KB 对齐。' }
Write-Host "已链接 $Abi / API $ApiLevel / 16 KB ($Profile)"
if ($SkipGradle) { return }

if (!$JavaHome) { $JavaHome = Join-Path $env:ProgramFiles 'Android\Android Studio\jbr' }
if (!(Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe'))) { throw '请用 -JavaHome 指定 Android Studio jbr。' }
$env:JAVA_HOME = $JavaHome
$env:GRADLE_USER_HOME = Join-Path $root '.tools\gradle'
$task = if ($Profile -eq 'release') { ':app:assembleRelease' } else { ':app:assembleDebug' }
& (Join-Path $platform 'gradlew.bat') -p $platform $task --offline --max-workers=1 --no-daemon
if ($LASTEXITCODE) { throw "Gradle 失败 ($LASTEXITCODE)" }
$apkName = if ($Profile -eq 'release') { 'app-release-unsigned.apk' } else { 'app-debug.apk' }
$apk = Join-Path $platform "app\build\outputs\apk\$Profile\$apkName"
$zipalign = Join-Path $env:ANDROID_HOME 'build-tools\36.0.0\zipalign.exe'
& $zipalign -c -P 16 4 $apk
if ($LASTEXITCODE) { throw 'APK 未通过 16 KB 对齐检查。' }
$zip = [System.IO.Compression.ZipFile]::OpenRead($apk)
try {
    $native = @($zip.Entries | Where-Object { $_.FullName -like 'lib/*/*.so' })
    if ($native.Count -ne 1 -or $native[0].FullName -cne "lib/$Abi/libyejian_android.so" -or
        $native[0].Length -ne $native[0].CompressedLength) { throw 'APK 原生库或 ABI 不符。' }
    $web = Join-Path $rustRoot 'web-ui'
    $files = Get-ChildItem -LiteralPath $web -Recurse -File -Force | ForEach-Object {
        [IO.Path]::GetRelativePath($web, $_.FullName).Replace('\','/')
    } | Where-Object { $_ -cnotmatch '(^|/)tests/' }
    if (!($files -clike 'sources/*') -or $files -cnotcontains 'index.html') { throw '缺少内置源或首页。' }
    $packed = @($zip.Entries | Where-Object { $_.FullName.StartsWith('assets/web-ui/') -and $_.Name })
    if ($packed.Count -ne $files.Count) { throw 'APK Web UI 文件数量不符。' }
    foreach ($file in $files) {
        $entry = $zip.GetEntry("assets/web-ui/$file")
        if (!$entry) { throw "APK 缺少 Web UI 文件 $file" }
        $stream = $entry.Open()
        try { $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
        finally { $stream.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $web $file) -Algorithm SHA256).Hash) {
            throw "APK Web UI 内容不符 $file"
        }
    }
    Write-Host "已核对 $($packed.Count) 个 Web UI 文件（含 sources，排除 tests）。"
} finally { $zip.Dispose() }
Write-Host "APK: rust-reader/platform/android/app/build/outputs/apk/$Profile/$apkName"
