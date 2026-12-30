#Requires -Version 7.0
# Always start release builds in a new or empty directory, including from source ZIPs.
[CmdletBinding()]
param(
    [string]$WorkDirectory = (Join-Path ([IO.Path]::GetTempPath()) "liup-$([guid]::NewGuid())"),
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Build this package on Windows.' }

$work = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkDirectory)
if ([IO.Directory]::Exists($work) -and (Get-ChildItem -LiteralPath $work -Force | Select-Object -First 1)) {
    throw "Choose an empty build directory: $work"
}
$project = Split-Path -Parent $PSScriptRoot
$providers = @('npm', 'winget', 'scoop', 'choco', 'native', 'github')
$target = Join-Path $work 'build'
$temp = Join-Path $work 'tmp'
$prefixes = [ordered]@{}
$prefixes[$HOME] = '/user'
if ($env:CARGO_HOME) { $prefixes[$env:CARGO_HOME] = '/cargo' }
$prefixes[$project] = '/build/src'
$prefixes[$work] = '/build'
$flags = @(
    # rustc applies the last matching rule. Keep nested paths first in priority.
    foreach ($path in ($prefixes.Keys | Sort-Object Length)) {
        "--remap-path-prefix=$path=$($prefixes[$path])"
    }
    '-C'
    'link-arg=/Brepro'
    '-C'
    'strip=symbols'
    '-C'
    'link-arg=/DEBUG:NONE'
)
$settings = @{
    CARGO_TARGET_DIR = $target
    CARGO_ENCODED_RUSTFLAGS = $flags -join [char]31
    # C assert() embeds paths outside rustc's remapping, including UTF-16 in tree-sitter.
    CFLAGS_x86_64_pc_windows_msvc = '/DNDEBUG'
    'CFLAGS_x86_64-pc-windows-msvc' = '/DNDEBUG'
    TEMP = $temp
    TMP = $temp
    LIUP_STATE_DIR = Join-Path $work 'state'
    LIUP_NATIVE_RULES_DIR = Join-Path $work 'rules'
}

function Assert-NoBuildPath($file) {
    $bytes = [IO.File]::ReadAllBytes($file)
    # UTF-16 strings can begin at even or odd byte offsets.
    foreach ($decoded in @(
        [Text.Encoding]::UTF8.GetString($bytes)
        [Text.Encoding]::Unicode.GetString($bytes)
        [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1)
    )) {
        $normalized = $decoded.Replace('/', '\')
        foreach ($path in $prefixes.Keys) {
            if ($normalized.IndexOf($path.Replace('/', '\'), [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                throw "Local path found in $file"
            }
        }
    }
}

$saved = @{}
Push-Location -LiteralPath $project
try {
    if ('host: x86_64-pc-windows-msvc' -notin (rustc -vV)) { throw 'Use x64 MSVC Rust.' }
    $null = [IO.Directory]::CreateDirectory($temp)
    foreach ($name in $settings.Keys) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $settings[$name])
    }
    Write-Verbose "Target $target | $($flags -join ' ') | CFLAGS $env:CFLAGS_x86_64_pc_windows_msvc"
    & node (Join-Path $PSScriptRoot 'check-release.mjs') .
    if ($LASTEXITCODE) { throw 'Source release check failed.' }
    $messages = & cargo build --locked --release --features desktop --bins --message-format=json-render-diagnostics
    if ($LASTEXITCODE -ne 0) { throw 'LiUp build failed.' }
    $binary = $messages | ForEach-Object { ConvertFrom-Json $_ } |
        Where-Object { $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'liup' -and $_.executable } |
        Select-Object -Last 1 -ExpandProperty executable
    if (!$binary -or [IO.Path]::GetFileName($binary) -ne 'liup.exe') { throw 'Windows liup.exe executable missing.' }
    $release = Split-Path -Parent $binary
    if ([IO.Path]::GetFullPath($release) -ne (Join-Path $target 'release')) {
        throw "Unexpected Cargo output directory: $release"
    }
    Assert-NoBuildPath $binary
    Assert-NoBuildPath (Join-Path $release 'desktop.exe')
    Assert-NoBuildPath (Join-Path $release 'liup-setup.exe')
    Assert-NoBuildPath (Join-Path $release 'liup-launcher.exe')
    if ($Test) {
        & cargo fmt --check
        if ($LASTEXITCODE) { throw 'Format check failed.' }
        & cargo test --locked --release --features desktop --bin desktop
        if ($LASTEXITCODE) { throw 'Desktop tests failed.' }
        & cargo test --locked
        if ($LASTEXITCODE) { throw 'Core tests failed.' }
    }
    $files = [ordered]@{ 'liup.exe' = $binary }
    $files['maintenance/launcher.exe'] = Join-Path $release 'liup-launcher.exe'
    foreach ($name in 'self-update.mjs','repository.txt') {
        $files["maintenance/$name"] = Join-Path $project "windows/$name"
    }
    $desktop = Join-Path $release 'plugins/desktop'
    $null = New-Item -ItemType Directory -Force -Path $desktop
    Copy-Item -LiteralPath (Join-Path $release 'desktop.exe') -Destination $desktop -Force
    Copy-Item -LiteralPath (Join-Path $project 'desktop/plugin.json') -Destination $desktop -Force
    foreach ($file in 'desktop.exe', 'plugin.json') {
        $files["plugins/desktop/$file"] = Join-Path $desktop $file
    }
    $assetsToStage = @(
        'README.md', 'assets/LiUp.ico', 'LICENSE', 'RELEASE.md', 'THIRD-PARTY.md',
        'docs/build.md', 'docs/windows.md', 'docs/core-plan.md', 'docs/release-actions.md', 'docs/screenshots/desktop.png', 'docs/screenshots/web.png',
        'sdk/node/provider.d.ts', 'docs/node-provider.md', 'docs/native-tools.md', 'docs/github-releases.md',
        'plugins/native/rules/codex.json', 'plugins/native/rules/claude.json', 'plugins/native/rules/antigravity.json'
    )
    foreach ($id in $providers) {
        $source = Join-Path $project "plugins/$id"
        $manifest = Get-Content -LiteralPath (Join-Path $source 'plugin.json') -Raw | ConvertFrom-Json
        if ($manifest.id -ne $id -or $manifest.kind -ne 'provider' -or $manifest.runtime -ne 'node' -or $manifest.api -ne 'node-provider-v2') {
            throw "Unexpected official plugin manifest in $source"
        }
        $assets = Get-ChildItem -LiteralPath $source -File | Where-Object {
            $_.Name -eq 'plugin.json' -or ($_.Extension -in '.mjs', '.ps1' -and $_.Name -notlike '*.test.mjs')
        }
        if ($manifest.entry -notin $assets.Name) { throw "Missing entry for $id" }
        foreach ($asset in $assets) {
            $assetsToStage += "plugins/$id/$($asset.Name)"
        }
    }

    $webManifest = Get-Content -LiteralPath (Join-Path $project 'plugins/web/plugin.json') -Raw | ConvertFrom-Json
    if ($webManifest.id -ne 'web' -or $webManifest.kind -ne 'frontend' -or $webManifest.protocol -ne 1 -or $webManifest.runtime -ne 'node' -or $webManifest.entry -ne 'server.mjs') {
        throw 'Unexpected official Web frontend manifest.'
    }
    foreach ($asset in @('plugin.json', 'server.mjs', 'index.html', 'app.js', 'style.css', 'app-icon.svg', 'liup-light.svg', 'palette.css')) {
        $assetsToStage += "plugins/web/$asset"
    }
    foreach ($relative in $assetsToStage) {
        $staged = Join-Path $release $relative
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $staged)
        Copy-Item -LiteralPath (Join-Path $project $relative) -Destination $staged -Force
        $files[$relative] = $staged
    }

    $files['THIRD-PARTY.txt'] = Join-Path $release 'THIRD-PARTY.txt'
    & (Join-Path $PSScriptRoot 'notices.ps1') -Destination $files['THIRD-PARTY.txt']
    if (Compare-Object -CaseSensitive (Get-Content "$project/windows/files.txt") @($files.Keys)) {
        throw 'Installer payload allowlist differs from the portable bundle.'
    }

    # Use the official file list so locally added plugins stay out of the ZIP.
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archivePath = Join-Path $release 'liup-windows.zip'
    $temporary = Join-Path $release ([IO.Path]::GetRandomFileName())
    try {
        $zip = [IO.Compression.ZipFile]::Open($temporary, 'Create')
        try {
            foreach ($file in $files.GetEnumerator()) {
                # A checkout's mtimes must not change the pinned setup digest.
                $entry = $zip.CreateEntry($file.Key)
                $entry.LastWriteTime = [DateTimeOffset]::UnixEpoch.AddYears(30)
                $stream = $entry.Open()
                try {
                    $inputFile = [IO.File]::OpenRead($file.Value)
                    try { $inputFile.CopyTo($stream) } finally { $inputFile.Dispose() }
                } finally { $stream.Dispose() }
            }
        } finally { $zip.Dispose() }
        & node (Join-Path $PSScriptRoot 'check-release.mjs') $temporary
        if ($LASTEXITCODE) { throw 'Bundle release check failed.' }
        if ([IO.File]::Exists($archivePath)) {
            [IO.File]::Replace($temporary, $archivePath, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($temporary, $archivePath)
        }
        Write-Output $archivePath
        $setup = Join-Path $release 'liup-windows-x64-setup.exe'
        & node (Join-Path $PSScriptRoot 'make-setup.mjs') (Join-Path $release 'liup-setup.exe') $archivePath $setup
        if ($LASTEXITCODE) { throw 'Installer verification failed.' }
        Write-Output $setup
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
} finally {
    foreach ($name in $saved.Keys) {
        if ($null -eq $saved[$name]) { Remove-Item -LiteralPath "env:$name" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    }
    Pop-Location
}
