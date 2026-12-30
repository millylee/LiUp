#Requires -Version 7.0
# Host metadata includes build and test dependencies as a conservative superset.
param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$target = 'x86_64-pc-windows-msvc'
$metadata = cargo metadata --format-version 1 --locked --features desktop --filter-platform $target
if ($LASTEXITCODE) { throw 'Cannot collect dependency licenses' }
$packages = ($metadata | ConvertFrom-Json -AsHashtable).packages
$licenses = Join-Path $PSScriptRoot 'licenses'
$supplements = Get-Content -LiteralPath "$licenses/index.json" -Raw | ConvertFrom-Json -AsHashtable
$text = [ordered]@{}

function Add-NoticeText($path, $label, $expectedHash) {
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    if ($expectedHash -and $hash -ne $expectedHash) { throw "Unexpected notice hash for $path" }
    if (!$text.Contains($hash)) {
        $body = [IO.File]::ReadAllText($path).Replace("`r`n", "`n").Trim()
        if (!$body) { throw "Empty notice in $path" }
        $text[$hash] = @{ Number = $text.Count + 1; Body = $body }
    }
    "$label #$($text[$hash].Number)"
}

$index = foreach ($p in ($packages | Sort-Object name, version)) {
    if (!$p.source) { continue }
    $key = "$($p.name) $($p.version)"
    $root = Split-Path $p.manifest_path
    $extra = $supplements[$key]
    $ids = @(
        foreach ($file in (Get-ChildItem -LiteralPath $root -File | Sort-Object Name)) {
            if ($file.Name -match '^(licen[sc]e|copying|copyright|unlicense|notice)([._-].*)?$') {
                Add-NoticeText $file.FullName $file.Name
            }
        }
        foreach ($item in $extra.texts) {
            Add-NoticeText (Join-Path $licenses $item.file) $item.source $item.sha256
        }
    )
    if (!$ids) { throw "Review missing license text for $key before packaging" }
    foreach ($item in $extra.nested) {
        $ids += Add-NoticeText (Join-Path $root $item.path) "$($item.scope) - $($item.path)" $item.sha256
    }
    if ($extra) { $supplements.Remove($key) }
    $basis = if ($extra.basis) { $extra.basis } else { 'crate' }
    $authors = ($p.authors -replace '\s*<[^>]*>', '') -join ', '
    "$key | $($p.license) | https://crates.io/crates/$($p.name)/$($p.version) | $($p.repository) | authors: $authors | $basis | $($ids -join ', ')"
}
if ($supplements.Count) { throw "Stale notice records: $($supplements.Keys -join ', ')" }
$sysroot = & rustc --print sysroot
if ($LASTEXITCODE -or !$sysroot) { throw 'Cannot locate the Rust standard library notices' }
$rustDocs = Join-Path $sysroot 'share/doc/rust'
$lines = @(
    "LiUp | Rust dependencies for $target with desktop (including build and dev)"
    'License expressions and authors from Cargo metadata. Authors are not necessarily copyright holders.'
    'Numbered texts follow the index. See THIRD-PARTY.md for scope, templates and unresolved attribution.'
    $index
    foreach ($entry in $text.Values) {
        ''
        "===== #$($entry.Number) ====="
        $entry.Body
    }
    foreach ($relative in 'licenses/MIT.txt','licenses/Apache-2.0.txt','COPYRIGHT-library.html') {
        $body = [IO.File]::ReadAllText((Join-Path $rustDocs $relative))
        if (!$body.Trim()) { throw "Missing Rust notice: $relative" }
        ''
        "===== Rust standard library | $(rustc --version) | $relative ====="
        $body
    }
)
$lines | Set-Content -LiteralPath $Destination -Encoding utf8
