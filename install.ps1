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

function Expand-GitHubRepo([string]$Repo, [string]$Destination) {
    $base = ($Repo.TrimEnd("/") -replace "\.git$", "")
    $zip = Join-Path ([IO.Path]::GetTempPath()) ("repo-" + [guid]::NewGuid().ToString("N") + ".zip")
    $staging = Join-Path ([IO.Path]::GetTempPath()) ("repo-" + [guid]::NewGuid().ToString("N"))
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $previous = $ProgressPreference
        $ProgressPreference = "SilentlyContinue"
        try {
            Invoke-WebRequest "$base/archive/HEAD.zip" -OutFile $zip -UseBasicParsing
        } finally {
            $ProgressPreference = $previous
        }
        Expand-Archive -Path $zip -DestinationPath $staging -Force
        $root = Get-ChildItem $staging -Directory | Select-Object -First 1
        if ($root -eq $null) { Fail "The downloaded archive is empty." }
        if (Test-Path $Destination) { Remove-Item -Recurse -Force $Destination }
        New-Item -ItemType Directory -Force -Path $Destination | Out-Null
        Get-ChildItem -Force $root.FullName | ForEach-Object { Move-Item $_.FullName -Destination $Destination -Force }
    } finally {
        Remove-Item -Recurse -Force $zip, $staging -ErrorAction SilentlyContinue
    }
}

function Install-PortableNode {
    $dir = Join-Path $env:LOCALAPPDATA "VencordNode"
    if (Test-Path (Join-Path $dir "node.exe")) {
        return $dir
    }

    $arch = switch ($env:PROCESSOR_ARCHITECTURE) {
        "ARM64" { "arm64" }
        "x86" { "x86" }
        default { "x64" }
    }

    Write-Host "Node.js was not found. Downloading a portable copy (one time, no admin needed) ..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $previous = $ProgressPreference
    $ProgressPreference = "SilentlyContinue"
    $zip = $null
    $staging = $null
    try {
        $index = Invoke-RestMethod "https://nodejs.org/dist/index.json" -UseBasicParsing
        $release = @($index | Where-Object { $_.lts })[0]
        if ($release -eq $null) {
            throw "Could not find a Node.js LTS release."
        }
        $version = $release.version
        $name = "node-$version-win-$arch"
        $base = "https://nodejs.org/dist/$version"
        $zip = Join-Path ([IO.Path]::GetTempPath()) "$name.zip"
        $staging = Join-Path ([IO.Path]::GetTempPath()) "$name-extract"

        if (Test-Path $staging) {
            Remove-Item -LiteralPath $staging -Recurse -Force
        }

        Invoke-WebRequest "$base/$name.zip" -OutFile $zip -UseBasicParsing
        $sums = (Invoke-WebRequest "$base/SHASUMS256.txt" -UseBasicParsing).Content -split "`n"
        $line = $sums | Where-Object { $_ -match "\s$([regex]::Escape($name))\.zip$" } | Select-Object -First 1
        if ($line -eq $null) {
            throw "Node.js did not publish a checksum for $name.zip."
        }
        $expected = ($line -split "\s+")[0].ToLowerInvariant()
        $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) {
            throw "The Node.js download failed its checksum check."
        }

        Expand-Archive -LiteralPath $zip -DestinationPath $staging -Force
        if (Test-Path $dir) {
            Remove-Item -LiteralPath $dir -Recurse -Force
        }
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Get-ChildItem -LiteralPath (Join-Path $staging $name) -Force | Move-Item -Destination $dir -Force
    } finally {
        $ProgressPreference = $previous
        if ($zip) {
            Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        }
        if ($staging) {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    return $dir
}

function Ensure-Node {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) {
        $dir = Install-PortableNode
        $env:PATH = "$dir;$env:PATH"
        $node = Get-Command node -ErrorAction SilentlyContinue
    }
    if (-not $node) {
        throw "Node.js could not be installed."
    }

    $env:COREPACK_ENABLE_DOWNLOAD_PROMPT = "0"
    $pnpmDir = Join-Path $env:LOCALAPPDATA "VencordPnpm"
    if (Test-Path (Join-Path $pnpmDir "pnpm.cmd")) {
        $env:PATH = "$pnpmDir;$env:PATH"
    }
    if (Get-Command pnpm -ErrorAction SilentlyContinue) {
        return
    }

    $nodeDir = Split-Path -Parent $node.Source
    $corepack = Join-Path $nodeDir "corepack.cmd"
    if (Test-Path $corepack) {
        try { & $corepack enable | Out-Null } catch { }
    } else {
        $corepackJs = Join-Path $nodeDir "node_modules\corepack\dist\corepack.js"
        if (Test-Path $corepackJs) {
            try { & (Join-Path $nodeDir "node.exe") $corepackJs enable | Out-Null } catch { }
        }
    }

    if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
        $npm = Join-Path $nodeDir "npm.cmd"
        if (Test-Path $npm) {
            New-Item -ItemType Directory -Path $pnpmDir -Force | Out-Null
            $env:npm_config_prefix = $pnpmDir
            $previousEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                $npmOutput = & $npm install -g pnpm@12 --no-fund --no-audit --loglevel=error 2>&1
                $npmCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $previousEap
            }
            if ($npmCode -ne 0) {
                throw "Could not install pnpm: $npmOutput"
            }
            $env:PATH = "$pnpmDir;$env:PATH"
        }
    }
}

Ensure-Node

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
    Write-Host "Downloading Vencord into $VencordDir ..."
    try {
        Expand-GitHubRepo "https://github.com/Vendicated/Vencord" $VencordDir
    } catch {
        Fail "Could not download Vencord. Check your internet connection. $_"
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

$env:VENCORD_HASH = "unknown"
$env:VENCORD_REMOTE = "Vendicated/Vencord"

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
