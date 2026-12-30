#Requires -Version 7.4
# Windows x64, current user. See INSTALL.md for the script digest and trust model.
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $PSVersionTable.PSVersion -lt [version]'7.4' -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Use PowerShell 7.4+ on native Windows x64.'
}

$api = 'https://api.github.com/repos/millylee/LiUp/releases/tags/v0.2.1'
$assets = 'https://github.com/millylee/LiUp/releases/download/v0.2.1/'
$name = 'liup-windows-x64-setup.exe'
$size = 9552009
$sha = 'c0966612fb503bd9192ddbd4a043eef1c26df7c5124244a828a77b0167ac4ad8'

function Assert-Directory([IO.DirectoryInfo]$Dir) {
    while ($Dir) {
        if (!$Dir.Exists -or ($Dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Missing directory or unexpected link.'
        }
        $Dir = $Dir.Parent
    }
}

function Read-ReleaseBytes([string]$Url, [int]$Limit, [bool]$AllowCDN) {
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient -ArgumentList $handler
    try {
        $client.MaxResponseContentBufferSize = $Limit
        $client.Timeout = [TimeSpan]::FromSeconds(90)
        $client.DefaultRequestHeaders.UserAgent.ParseAdd('LiUp/0.2.1')
        while ($true) {
            $response = $client.GetAsync($Url).GetAwaiter().GetResult()
            try {
                if ($AllowCDN -and [int]$response.StatusCode -in 301,302,303,307,308) {
                    $AllowCDN = $false
                    $next = $response.Headers.Location
                    if (!$next.IsAbsoluteUri -or $next.OriginalString -cnotmatch
                        '^https://release-assets\.githubusercontent\.com/github-production-release-asset/[0-9]+/[0-9a-fA-F-]+(?:\?[^#\s\\]*)?\z') {
                        throw 'Unexpected asset redirect.'
                    }
                    $Url = $next.AbsoluteUri
                    continue
                }
                if ([int]$response.StatusCode -ne 200 -or $response.Content.Headers.ContentEncoding.Count) {
                    throw "Release download failed (HTTP $([int]$response.StatusCode))."
                }
                return ,$response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
            } finally { $response.Dispose() }
        }
    } finally { $client.Dispose() }
}

$base = $env:LOCALAPPDATA
if ($base -notmatch '^[a-z]:\\[^\\]' -or $base -match '[. ](?:\\|$)|[/]|:.+:' -or
    [IO.Path]::GetFullPath($base) -cne $base -or [IO.DriveInfo]::new($base.Substring(0,3)).DriveType -ne 'Fixed') {
    throw 'Expected a canonical local user directory.'
}
Assert-Directory $base

$json = [Text.Encoding]::UTF8.GetString((Read-ReleaseBytes $api 1MB $false))
$release = ConvertFrom-Json -InputObject $json -AsHashtable -Depth 32
if ($release.tag_name -cne 'v0.2.1' -or $release.draft -isnot [bool] -or $release.draft -or
    $release.prerelease -isnot [bool] -or $release.prerelease -or $release.assets -isnot [array]) {
    throw 'Expected the published v0.2.1 stable release.'
}
foreach ($file in $name,'liup-windows-x64.json') {
    $found = @($release.assets | Where-Object { $_.name -ceq $file })
    if ($found.Count -ne 1 -or $found[0].state -cne 'uploaded' -or
        $found[0].browser_download_url -cne ($assets + $file)) {
        throw 'Missing, duplicate or unexpected release asset.'
    }
    if ($file -eq $name -and ($found[0].size -ne $size -or $found[0].digest -cne "sha256:$sha")) {
        throw 'Unexpected setup metadata.'
    }
}

$cache = Join-Path $base 'LiUp-Installers'
$dir = Join-Path $cache 'v0.2.1'
foreach ($folder in $cache,$dir) {
    if (![IO.Directory]::Exists($folder)) { $null = [IO.Directory]::CreateDirectory($folder) }
    Assert-Directory $folder
}
$path = Join-Path $dir $name
if (![IO.File]::Exists($path)) {
    $bytes = Read-ReleaseBytes ($assets + $name) $size $true
    if ($bytes.Length -ne $size -or [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)) -ne $sha) {
        throw 'Setup length or SHA256 mismatch.'
    }
    # Only publish a complete, verified file. Never replace an existing installer.
    $part = Join-Path $dir ([IO.Path]::GetRandomFileName())
    $out = [IO.File]::Open($part,'CreateNew','Write','None')
    try { $out.Write($bytes); $out.Flush($true) } finally { $out.Dispose() }
    [IO.File]::Move($part,$path)
}

Assert-Directory $dir
if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -or
    [IO.Directory]::GetFileSystemEntries($dir).Count -ne 1) {
    throw 'Unexpected link or additional file in installer directory.'
}
# Hold the read lease across verification and execution, including on cache hits.
$lease = [IO.File]::Open($path,'Open','Read','Read')
try {
    if ($lease.Length -ne $size -or [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($lease)) -ne $sha) {
        throw 'Cached setup length or SHA256 mismatch.'
    }
    $start = [Diagnostics.ProcessStartInfo]::new($path,'--silent')
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $dir
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "Setup failed (exit $($process.ExitCode))." }
    } finally { $process.Dispose() }
} finally { $lease.Dispose() }
Write-Output "LiUp 0.2.1 installed. Keep this verified setup for uninstall: $path"
