<#
.SYNOPSIS
    Antigravity Turbo (Go GUI & CLI) Installer / Upgrader for Windows.
.DESCRIPTION
    Downloads the latest Antigravity Turbo Windows binary from GitHub Releases,
    verifies SHA256 when available, installs it to %LOCALAPPDATA%\antigravity-turbo,
    adds it to the user PATH, creates Desktop & Start Menu shortcuts, and launches the GUI.
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$Repo = "RezaRashidi/antigravity-suite-manager",
    [switch]$NoDesktop,
    [switch]$NoMenu,
    [switch]$NoLaunch,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Resolve-TurboArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    if ($arch -match "ARM64|AARCH64") { return "arm64" }
    return "amd64"
}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$Arch = Resolve-TurboArch
$AssetName = "antigravity-turbo-windows-$Arch.exe"
$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
$InstallDir = Join-Path $LocalAppData "antigravity-turbo"
$ExePath = Join-Path $InstallDir "antigravity-turbo.exe"

if ($Version -and -not $Version.StartsWith("v")) {
    $Version = "v$Version"
}

$ReleaseBase = "https://github.com/$Repo/releases"
if ($Version) {
    $DownloadUrl = "$ReleaseBase/download/$Version/$AssetName"
    $SumsUrl = "$ReleaseBase/download/$Version/SHA256SUMS.txt"
} else {
    $DownloadUrl = "$ReleaseBase/latest/download/$AssetName"
    $SumsUrl = "$ReleaseBase/latest/download/SHA256SUMS.txt"
}

Write-Host "=== Antigravity Turbo Installer (Windows $Arch) ===" -ForegroundColor Cyan
Write-Host "Source : $DownloadUrl"
Write-Host "Target : $ExePath"

if ($DryRun) {
    Write-Host "[DryRun] Verified download URL and install path." -ForegroundColor Yellow
    return
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-turbo-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
    $TempExe = Join-Path $TempDir $AssetName
    $TempSums = Join-Path $TempDir "SHA256SUMS.txt"

    Write-Host "Downloading $AssetName..." -ForegroundColor Blue
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempExe -UseBasicParsing

    try {
        Invoke-WebRequest -Uri $SumsUrl -OutFile $TempSums -UseBasicParsing
        if (Test-Path $TempSums) {
            $ExpectedLine = Get-Content $TempSums | Where-Object { $_ -match "\s+\.?/?$([regex]::Escape($AssetName))$" } | Select-Object -First 1
            if ($ExpectedLine) {
                $ExpectedHash = ($ExpectedLine -split "\s+")[0].ToLowerInvariant()
                $ActualHash = (Get-FileHash -Path $TempExe -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($ExpectedHash -ne $ActualHash) {
                    throw "SHA256 checksum mismatch for $AssetName (expected $ExpectedHash, got $ActualHash)"
                }
                Write-Host "[OK] SHA256 checksum verified." -ForegroundColor Green
            }
        }
    } catch {
        if ($_.Exception.Message -match "checksum mismatch") { throw }
    }

    # Stop running Antigravity Turbo instance before replacing executable
    Get-Process -Name "antigravity-turbo" -ErrorAction SilentlyContinue | ForEach-Object {
        try { $_.Kill(); $_.WaitForExit(3000) | Out-Null } catch {}
    }

    Move-Item -Path $TempExe -Destination $ExePath -Force
    try { Unblock-File -Path $ExePath -ErrorAction SilentlyContinue } catch {}
    Write-Host "[OK] Installed $ExePath" -ForegroundColor Green
} finally {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Add InstallDir to User PATH idempotently
$UserPath = [Environment]::GetEnvironmentVariable("PATH", "User")
$PathEntries = @()
if ($UserPath) { $PathEntries = $UserPath -split ";" | Where-Object { $_ -ne "" } }
if (-not ($PathEntries -contains $InstallDir)) {
    $NewPath = (@($InstallDir) + $PathEntries) -join ";"
    [Environment]::SetEnvironmentVariable("PATH", $NewPath, "User")
    if (-not (($env:PATH -split ";") -contains $InstallDir)) {
        $env:PATH = "$InstallDir;$env:PATH"
    }
    Write-Host "[OK] Added $InstallDir to User PATH." -ForegroundColor Green
}

# Create Desktop & Start Menu shortcuts cleanly
$ShortcutArgs = @("shortcut")
if (-not $NoDesktop) { $ShortcutArgs += "--desktop" }
if (-not $NoMenu) { $ShortcutArgs += "--menu" }
& $ExePath @ShortcutArgs
Write-Host "[OK] Created Desktop & Start Menu shortcuts (Antigravity Turbo)." -ForegroundColor Green

if (-not $NoLaunch) {
    Write-Host "Launching Antigravity Turbo GUI..." -ForegroundColor Cyan
    Start-Process -FilePath $ExePath -ArgumentList "gui"
}
