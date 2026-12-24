# PowerShell entry point. OutDir is the primary set; alternates are its siblings.
[CmdletBinding()]
param(
    [string]$OutDir = (Join-Path $PSScriptRoot '..\Yejian\Assets.xcassets\AppIcon.appiconset'),
    [switch]$Preview
)
$ErrorActionPreference = 'Stop'
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
node (Join-Path $PSScriptRoot 'generate-appicon.cjs') $OutDir
if ($LASTEXITCODE -ne 0) { throw 'Could not generate the app icons. Check Node and sharp.' }
if ($Preview) {
    $dir = Join-Path $PSScriptRoot '..\..\..\..\.tools'
    [System.IO.Directory]::CreateDirectory($dir) | Out-Null
    Copy-Item -LiteralPath (Join-Path $OutDir 'icon-ios-marketing-1024x1024@1x.png') -Destination (Join-Path $dir 'ios-appicon-preview.png')
}
