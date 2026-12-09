[CmdletBinding()]
param(
    [switch]$NoInject,
    [string]$VencordDir = ""
)

$ErrorActionPreference = "Stop"
$pluginSource = $PSScriptRoot
$pluginFolder = "soundboardToVoice"

if (-not $VencordDir) {
    $VencordDir = Join-Path $env:USERPROFILE "Vencord"
}

function Fail([string]$Message) {
    throw $Message
}

function Require-Command([string]$Name, [string]$Hint) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        Fail "Missing '$Name'. $Hint"
    }
}

Require-Command git "Install Git from https://git-scm.com/download/win"
Require-Command node "Install Node.js 18 or newer from https://nodejs.org"

$script:UseCorepack = $false
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) {
        Fail "pnpm is not installed. Install Node.js 18+ (it includes corepack), then run this again."
    }
    & corepack enable
    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
        $script:UseCorepack = $true
    }
}

function Invoke-Pnpm([string[]]$PnpmArgs) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($script:UseCorepack) {
            & corepack pnpm @PnpmArgs
        } else {
            & pnpm @PnpmArgs
        }
        if ($LASTEXITCODE -ne 0) {
            Fail "pnpm $($PnpmArgs -join ' ') failed with exit code $LASTEXITCODE"
        }
    } finally {
        $ErrorActionPreference = $previous
    }
}

if (-not (Test-Path (Join-Path $VencordDir "package.json"))) {
    if (Test-Path $VencordDir) {
        Fail "'$VencordDir' exists but is not a Vencord checkout. Move it away or pass -VencordDir <path>."
    }
    Write-Host "Cloning Vencord into $VencordDir ..."
    & git clone https://github.com/Vendicated/Vencord.git $VencordDir
    if ($LASTEXITCODE -ne 0) {
        Fail "Could not clone Vencord. Check your internet connection."
    }
}

if (-not (Test-Path (Join-Path $VencordDir "node_modules"))) {
    Write-Host "Installing Vencord dependencies (first run only) ..."
    Push-Location $VencordDir
    try {
        Invoke-Pnpm @("install")
    } finally {
        Pop-Location
    }
}

$dest = Join-Path $VencordDir "src\userplugins\$pluginFolder"
if (Test-Path $dest) {
    Remove-Item -Recurse -Force $dest
}
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$excluded = @(
    ".git", ".gitignore", ".gitattributes",
    "install.bat", "install.ps1",
    "README.md", "README.ru.md", "LICENSE",
    "docs", "tests", "tools"
)
Get-ChildItem -Force $pluginSource | Where-Object { $excluded -notcontains $_.Name } | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $dest -Recurse -Force
}

Push-Location $VencordDir
try {
    Write-Host "Building Vencord with $pluginFolder ..."
    Invoke-Pnpm @("build", "--dev")
} finally {
    Pop-Location
}

if ($NoInject) {
    Write-Host "Built. Skipping injection because -NoInject was used."
    exit 0
}

$answer = Read-Host "Discord must be closed to inject. Close it now? [Y/n]"
if ($answer -match '^(n|no)$') {
    Write-Host "Skipped injection. Run 'pnpm inject' inside $VencordDir when ready."
    exit 0
}

Get-Process -Name Discord -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2

Push-Location $VencordDir
try {
    Write-Host "Injecting Vencord into Discord ..."
    Invoke-Pnpm @("inject")
} finally {
    Pop-Location
}

$discord = Join-Path $env:LOCALAPPDATA "Discord\Update.exe"
if (Test-Path $discord) {
    Start-Process $discord -ArgumentList "--processStart", "Discord.exe"
}

Write-Host "Done. Open Discord and enable SoundboardToVoice in Settings > Vencord > Plugins."
