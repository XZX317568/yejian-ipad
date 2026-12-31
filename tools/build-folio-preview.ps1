#Requires -Version 7.0
# Run from the worktree. Build a side-by-side, debug signed arm64 preview.
[CmdletBinding()]
param(
    [string]$AndroidSdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }),
    [string]$JavaHome = $(Join-Path $env:ProgramFiles 'Android\Android Studio\jbr'),
    [switch]$Emulator,
    [switch]$Distribution,
    [switch]$WebOnly
)
$ErrorActionPreference = 'Stop'
if ($Distribution -and $Emulator) { throw 'Distribution is arm64 only.' }
$root = Split-Path -Parent $PSScriptRoot
$rr = Join-Path $root 'rust-reader'
$android = Join-Path $rr 'platform\android'
$tools = Join-Path $AndroidSdk 'build-tools\36.0.0'
$llvm = (Join-Path $AndroidSdk 'ndk\28.2.13676358\toolchains\llvm\prebuilt\windows-x86_64').Replace('\','/')
$env:JAVA_HOME = $JavaHome
$env:ANDROID_HOME = $AndroidSdk
$abi = if ($Emulator) { 'x86_64' } else { 'arm64-v8a' }
$target = if ($Emulator) { 'x86_64-linux-android' } else { 'aarch64-linux-android' }
$build = if ($Emulator) { 'app\build\folio-emulator' } else { 'app\build' }
if (!$WebOnly) {
    if (!$env:LIBCLANG_PATH) { $env:LIBCLANG_PATH = Split-Path (Get-Command clang).Source }
    if (!(Test-Path (Join-Path $env:LIBCLANG_PATH 'libclang.dll'))) { throw 'Set LIBCLANG_PATH to a directory containing libclang.dll.' }
    $argsName = 'BINDGEN_EXTRA_CLANG_ARGS_' + $target.Replace('-', '_')
    $clangArgs = '--target={1}24 --sysroot="{0}/sysroot" -resource-dir="{0}/lib/clang/19" -isystem "{0}/sysroot/usr/include/{1}"' -f $llvm, $target
    [Environment]::SetEnvironmentVariable($argsName,$clangArgs,'Process')
    & (Join-Path $PSScriptRoot 'build-rust-android.ps1') -AndroidSdk $AndroidSdk -Abi $abi -SkipGradle
}
$so = Join-Path $android "$build\generated\yejianJni\debug\$abi\libyejian_android.so"
if (!(Test-Path $so)) { throw 'Missing JNI. Run without -WebOnly.' }
& (Join-Path $android 'gradlew.bat') -p $android :app:assembleDebug -PfolioPreview=true "-PfolioDistribution=$($Distribution.IsPresent.ToString().ToLowerInvariant())" "-PfolioEmulator=$($Emulator.IsPresent.ToString().ToLowerInvariant())" --offline --max-workers=1 --no-daemon
if ($LASTEXITCODE) { throw 'Gradle assembleDebug failed' }
if ($Distribution) { $build = 'app\build\folio-distribution' }
$apk = Join-Path $android "$build\outputs\apk\debug\app-debug.apk"
& (Join-Path $tools 'zipalign.exe') -c -P 16 4 $apk
if ($LASTEXITCODE) { throw 'APK alignment failed' }
& (Join-Path $tools 'apksigner.bat') verify $apk
if ($LASTEXITCODE) { throw 'APK signature check failed' }
$info = & (Join-Path $tools 'aapt.exe') dump badging $apk
if ($LASTEXITCODE -or !($info -match "^package: name='app\.yejian\.reader\.mobile\.folio'")) { throw 'Unexpected package identity.' }
$zip = [System.IO.Compression.ZipFile]::OpenRead($apk)
try {
    $native = $zip.GetEntry("lib/$abi/libyejian_android.so")
    if (!$native -or $native.CompressedLength -ne $native.Length) { throw 'Missing or compressed JNI' }
    $web = Join-Path $rr 'web-ui'
    $files = @(Get-ChildItem $web -Recurse -File | Where-Object { $_.FullName -notmatch '\\tests\\' })
    $assets = @($zip.Entries | Where-Object {$_.Name -and $_.FullName.StartsWith('assets/web-ui/')})
    if ($files.Count -ne $assets.Count) { throw 'Packaged asset inventory differs' }
    foreach ($file in $files) {
        $name = 'assets/web-ui/' + [IO.Path]::GetRelativePath($web,$file.FullName).Replace('\','/')
        $entry = $zip.GetEntry($name)
        if (!$entry -or $name.EndsWith('.log')) { throw "Invalid asset: $name" }
        $s = $entry.Open()
        $copy = [IO.MemoryStream]::new()
        try {
            $s.CopyTo($copy)
            if (![Linq.Enumerable]::SequenceEqual([byte[]]$copy.ToArray(),[IO.File]::ReadAllBytes($file.FullName))) {
                throw "Stale asset: $name"
            }
        } finally { $s.Dispose(); $copy.Dispose() }
    }
    Write-Host "Folio preview: $apk ($($assets.Count) assets)"
} finally { $zip.Dispose() }

