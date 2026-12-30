#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$WorkDirectory,
    [string]$Provenance,
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
$work = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkDirectory)
if (Test-Path -LiteralPath $work) { throw 'Choose a new release work directory.' }
if ($work.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use a build directory outside the source tree.'
}
Push-Location -LiteralPath $root
try {
    $version = node scripts/release-files.mjs version
    git --no-optional-locks diff --no-ext-diff --quiet --
    if ($Provenance) {
        $origin = Get-Content -LiteralPath $Provenance -Raw | ConvertFrom-Json
        git --no-optional-locks diff --cached --quiet HEAD --
        if ($origin.version -cne $version -or $origin.commit -cne (git rev-parse HEAD)) {
            throw 'Checkout differs from the validated event.'
        }
    } else {
        $tree = git write-tree
        $origin = @{ mode = 'local'; version = $version; commit = $tree; refTip = $tree; runId = 0; runAttempt = 0 }
    }

    # git ls-files --stage is a whitelist of the exact index. Restrict paths and
    # reject symlinks, submodules, unmerged entries and filesystem reparse points.
    $paths = foreach ($entry in (git -c core.quotePath=false ls-files --stage)) {
        if ($entry -cnotmatch '^100(?:644|755) [a-f0-9]{40} 0\t([\w./-]+)$') { throw 'Unexpected index entry.' }
        $name = $Matches[1]
        $full = Join-Path $root $name
        $item = Get-Item -LiteralPath $full -Force
        if ($item.PSIsContainer) { throw 'Unexpected source entry.' }
        for ($node = $item; $node.FullName -ne $root; $node = (Get-Item -LiteralPath (Split-Path $node.FullName) -Force)) {
            if ($node.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected source link.' }
        }
        $name
    }
    $dist = Join-Path $work 'dist'
    $null = New-Item -ItemType Directory -Path $dist
    $source = Join-Path $dist "liup-$version-source.zip"
    $zip = [IO.Compression.ZipFile]::Open($source, 'Create')
    try {
        foreach ($name in $paths) {
            $zentry = $zip.CreateEntry($name)
            $zentry.LastWriteTime = [DateTimeOffset]::UnixEpoch.AddYears(30)
            $stream = $zentry.Open()
            try {
                $inputFile = [IO.File]::OpenRead((Join-Path $root $name))
                try { $inputFile.CopyTo($stream) } finally { $inputFile.Dispose() }
            } finally { $stream.Dispose() }
        }
    } finally { $zip.Dispose() }
    node scripts/check-release.mjs $source
    # Build the distributed source itself in a fresh directory without Git.
    $buildSource = Join-Path $work 'source'
    Expand-Archive -LiteralPath $source -DestinationPath $buildSource
    $buildWork = Join-Path $work 'package'
    $binaries = & (Join-Path $buildSource 'scripts/package-windows.ps1') -WorkDirectory $buildWork -Test:$Test
    foreach ($name in 'liup-windows.zip', 'liup-windows-x64-setup.exe') {
        $path = Join-Path $buildWork "build/release/$name"
        if ($path -notin $binaries) { throw "Missing package output $name." }
        Copy-Item -LiteralPath $path -Destination $dist
    }
    $context = Join-Path $work 'context.json'
    $origin | ConvertTo-Json -Compress | Set-Content -LiteralPath $context -Encoding utf8
    node scripts/release-files.mjs assemble $dist $context
} finally { Pop-Location }
