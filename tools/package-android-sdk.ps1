#Requires -Version 7.0
# Local Android SDK packaging for the dependency-free Java shell (no Gradle cache required).
[CmdletBinding()]
param(
    [string]$Sdk = (Join-Path $env:LOCALAPPDATA 'Android/Sdk'),
    [string]$JavaHome = (Join-Path $env:ProgramFiles 'Android/Android Studio/jbr'),
    [string]$Profile = 'debug',
    [int]$VersionCode = 21,
    [string]$VersionName = '1.5.0',
    [string]$OutName = ''
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$OutName) { $OutName = "Sumi-$VersionName-arm64.apk" }
if ($OutName -notmatch '^[A-Za-z0-9._-]+\.apk$' -or $VersionCode -lt 1) { throw 'Invalid package arguments' }
$root = Split-Path -Parent $PSScriptRoot
$android = Join-Path $root 'rust-reader/platform/android/app'
$source = Join-Path $android 'src/main'
$so = Join-Path $android "build/generated/yejianJni/$Profile/arm64-v8a/libyejian_android.so"
$ui = Join-Path $root 'rust-reader/web-ui'
$bin = Join-Path $Sdk 'build-tools/36.0.0'
$androidJar = Join-Path $Sdk 'platforms/android-36/android.jar'
$jdk = Join-Path $JavaHome 'bin'
$env:JAVA_HOME = $JavaHome
$work = Join-Path $android ('build/sdk-' + [guid]::NewGuid().ToString('N'))
$delivery = Join-Path $root 'Delivery'
$apk = Join-Path $delivery $OutName
$appId = 'app.yejian.reader.mobile'
if (Test-Path -LiteralPath $apk) { throw "APK already exists: $apk" }
foreach ($item in @($so,$androidJar,"$jdk/javac.exe","$bin/aapt2.exe","$bin/lib/d8.jar","$bin/lib/apksigner.jar")) {
    if (!(Test-Path -LiteralPath $item -PathType Leaf)) { throw "Missing build input $item" }
}
foreach ($folder in @($work,"$work/classes","$work/dex",$delivery)) { [void][IO.Directory]::CreateDirectory($folder) }
$manifest = [IO.File]::ReadAllText("$source/AndroidManifest.xml").Replace('${applicationId}', $appId).Replace('<manifest xmlns:', ('<manifest package="' + $appId + '" xmlns:')).Replace('<application', '<application android:extractNativeLibs="false"')
[IO.File]::WriteAllText("$work/AndroidManifest.xml", $manifest)
& "$bin/aapt2.exe" compile --dir "$source/res" -o "$work/res.zip"
& "$bin/aapt2.exe" link -I $androidJar --manifest "$work/AndroidManifest.xml" --min-sdk-version 24 --target-sdk-version 36 --version-code $VersionCode --version-name $VersionName -o "$work/base.apk" "$work/res.zip"
$javaSources = @(Get-ChildItem -LiteralPath "$source/java" -File -Recurse -Filter '*.java' | ForEach-Object FullName)
& "$jdk/javac.exe" -J-Xmx512m -encoding UTF-8 -source 17 -target 17 -XDstringConcat=inline -classpath $androidJar -d "$work/classes" @javaSources
& "$jdk/jar.exe" --create --file "$work/app.jar" -C "$work/classes" .
& "$jdk/java.exe" -Xmx768m -cp "$bin/lib/d8.jar" com.android.tools.r8.D8 --release --thread-count 1 --min-api 24 --lib $androidJar --output "$work/dex" "$work/app.jar"
$assets = [ordered]@{}
foreach ($item in (Get-ChildItem -LiteralPath $ui -File -Recurse)) {
    $rel = [IO.Path]::GetRelativePath($ui,$item.FullName).Replace('\','/')
    if ($rel -notmatch '(^|/)tests/' -and $rel -match '^(index\.html|mugi\.svg|(?:css|js|icons|sources)/.+\.(?:js|css|mjs|svg|png|woff2?))$') { $assets["assets/web-ui/$rel"] = $item.FullName }
}
$iconIds = @('Cosmos','Bunny','Whale','Daisy','Moon','Cat','Berry','Peak','Pudding','Ghost','Egg','Letter')
$requiredWeb = @(
    'index.html','mugi.svg','js/mugi.js','js/app-icons.js','css/app-icons.css','icons/catalog.mjs',
    'css/sumi-home.css','css/sumi-shelf.css','css/sumi-library.css','css/sumi-navigation.css',
    'css/sumi-milkfrog-skin.css',
    'js/views/library-controls.js','js/views/library-resume.js','js/views/reader-navigation.js',
    'js/views/reader-failover.js','js/views/migration.js','js/views/migration-core.js',
    'js/views/migration-recovery.js','js/views/migration-sources.js','js/views/migration-install.js',
    'js/views/migration-match.js','js/views/source-checks.js','sources/xkcd.js','sources/peppercarrot.js'
)
foreach ($id in $iconIds) {
    $requiredWeb += "icons/$id.svg"
    $requiredWeb += "icons/$id-dark.svg"
}
foreach ($f in $requiredWeb) {
    if (!$assets.Contains("assets/web-ui/$f")) { throw "Missing web asset: $f" }
}
$webCount = $assets.Count
foreach ($item in (Get-ChildItem -LiteralPath "$root/rust-reader/licenses" -File)) { $assets['assets/licenses/' + $item.Name] = $item.FullName }
$assets['classes.dex'] = "$work/dex/classes.dex"
$assets['lib/arm64-v8a/libyejian_android.so'] = $so
$zip = [IO.Compression.ZipFile]::Open("$work/base.apk",[IO.Compression.ZipArchiveMode]::Update)
try {
    foreach ($key in $assets.Keys) {
        $level = if ($key -like 'lib/*' -or $key -eq 'classes.dex') { [IO.Compression.CompressionLevel]::NoCompression } else { [IO.Compression.CompressionLevel]::Optimal }
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$assets[$key],$key,$level)
    }
} finally { $zip.Dispose() }
& "$bin/zipalign.exe" -P 16 4 "$work/base.apk" "$work/aligned.apk"
# A local development signing identity for future upgrades. Never add it to the APK or source tree.
$local = Join-Path $root '.tools/mobile-signing'
[void][IO.Directory]::CreateDirectory($local)
$ks = Join-Path $local 'yejian.p12'
$proof = Join-Path $local 'local.dpapi'
if ((Test-Path $ks) -ne (Test-Path $proof)) { throw 'Incomplete local signing configuration' }
try {
    if (!(Test-Path $ks)) {
        $env:YEJIAN_LOCAL_SIGN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        & "$jdk/keytool.exe" -genkeypair -storetype PKCS12 -keystore $ks -storepass:env YEJIAN_LOCAL_SIGN -alias yejian -keyalg RSA -keysize 3072 -validity 10000 -dname 'CN=Yejian Android Local' -noprompt
        $protected = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($env:YEJIAN_LOCAL_SIGN),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        [IO.File]::WriteAllBytes($proof,$protected)
    } else {
        $raw = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($proof),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        $env:YEJIAN_LOCAL_SIGN = [Text.Encoding]::UTF8.GetString($raw)
    }
    & "$jdk/java.exe" -jar "$bin/lib/apksigner.jar" sign --ks $ks --ks-key-alias yejian --ks-pass env:YEJIAN_LOCAL_SIGN --v4-signing-enabled false --out "$work/signed.apk" "$work/aligned.apk"
} finally { Remove-Item Env:YEJIAN_LOCAL_SIGN -ErrorAction SilentlyContinue }
& "$jdk/java.exe" -jar "$bin/lib/apksigner.jar" verify --verbose "$work/signed.apk"
& "$bin/zipalign.exe" -c -P 16 4 "$work/signed.apk"
$package = & "$bin/aapt2.exe" dump badging "$work/signed.apk"
$package | Select-String '^(package:|sdkVersion:|targetSdkVersion:|launchable-activity:|native-code:|application-label:|uses-permission:)'
if (!($package -match "^package: name='app.yejian.reader.mobile'")) { throw 'Unexpected package name' }
$manifestTree = (& "$bin/aapt2.exe" dump xmltree --file AndroidManifest.xml "$work/signed.apk") -join "`n"
if ($manifestTree -notmatch 'A: http://schemas\.android\.com/apk/res/android:name\(0x01010003\)="app\.yejian\.reader\.RustActivity"') {
    throw 'Missing RustActivity in compiled AndroidManifest.xml'
}
foreach ($id in $iconIds) {
    if ($manifestTree -notmatch ("app\.yejian\.reader\.Icon" + $id + '"')) {
        throw "Missing launcher activity-alias in compiled manifest: Icon$id"
    }
}
if ($manifestTree -notmatch 'android\.intent\.category\.LAUNCHER') {
    throw 'Missing LAUNCHER category in compiled AndroidManifest.xml'
}
# Verify the delivered label and all 12 compiled Milk Frog adaptive launcher resources.
if ($package -cnotcontains "application-label:'Sumi'" -or
    !($package -cmatch "^application: label='Sumi' icon='res/mipmap-anydpi-v26/ic_launcher.xml'")) {
    throw 'Unexpected Android launcher name or icon'
}
$zip = [IO.Compression.ZipFile]::OpenRead("$work/signed.apk")
try {
    for ($i = 0; $i -lt $iconIds.Count; $i++) {
        $base = if ($i -eq 0) { 'ic_launcher' } else { 'ic_launcher_' + $iconIds[$i].ToLowerInvariant() }
        foreach ($entryName in @(
            "res/mipmap-anydpi-v26/$base.xml",
            "res/mipmap-xxxhdpi-v4/${base}_fg.png",
            "res/mipmap-xxxhdpi-v4/$base.png"
        )) {
            if (!$zip.GetEntry($entryName)) { throw "Missing Milk Frog launcher resource in APK: $entryName" }
        }
    }
    Write-Host 'Verified Sumi launcher and all 12 Milk Frog adaptive icon sets.'
    foreach ($key in $assets.Keys) {
        $e = $zip.GetEntry($key)
        if (!$e -or ($key.StartsWith('lib/') -and $e.Length -ne $e.CompressedLength)) { throw "Missing or incorrectly packaged $key" }
        $stream = $e.Open()
        try { $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash } finally { $stream.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath $assets[$key] -Algorithm SHA256).Hash) { throw "APK content mismatch $key" }
    }
    Write-Host "Verified $webCount application assets, Java bytecode, ARM64 library and licenses."
} finally { $zip.Dispose() }
[IO.File]::Copy("$work/signed.apk", $apk, $false)
Write-Host "APK $apk ($((Get-Item -LiteralPath $apk).Length) bytes)"
Write-Host "SHA256 $((Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash)"
$build = [IO.Path]::GetFullPath((Join-Path $android 'build'))
$resolvedWork = (Resolve-Path -LiteralPath $work).ProviderPath
if ([IO.Path]::GetDirectoryName($resolvedWork) -ne $build -or
    [IO.Path]::GetFileName($resolvedWork) -cnotmatch '^sdk-[0-9a-f]{32}$' -or
    ((Get-Item -LiteralPath $resolvedWork).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    ((Get-Item -LiteralPath $build).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Unexpected packaging scratch directory: $resolvedWork"
}
Remove-Item -LiteralPath $resolvedWork -Recurse -Force
