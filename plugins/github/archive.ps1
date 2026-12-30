param(
    [ValidateSet('guard', 'extract', 'move', 'occupancy')][string]$Operation,
    [string]$Target,
    [string]$Archive,
    [string]$Member
)

$ErrorActionPreference = 'Stop'
function Assert-PlainPath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    $drive = [IO.DriveInfo]::new($root)
    if ($drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'Fixed local drive required.' }
    $current = $root
    foreach ($component in $full.Substring($root.Length).Split('\')) {
        if (!$component) { continue }
        $current = [IO.Path]::Combine($current, $component)
        if ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Reparse point rejected.'
        }
    }
}

Assert-PlainPath (Split-Path -LiteralPath $Target)
if ($Operation -eq 'guard') {
    Assert-PlainPath $Target
    if ($Archive) { Assert-PlainPath $Archive }
    if ($Member) { Assert-PlainPath $Member }
    exit
}
if ($Operation -eq 'move') {
    Assert-PlainPath $Target
    Assert-PlainPath (Split-Path -LiteralPath $Archive)
    [IO.Directory]::Move($Target, $Archive)
    exit
}
if ($Operation -eq 'occupancy') {
    Assert-PlainPath $Target
    $probe = [IO.File]::Open($Target, 'Open', 'Read', 'None')
    $probe.Dispose()
    exit
}
Assert-PlainPath $Archive
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($Archive)
try {
    if ($zip.Entries.Count -gt 4096) { throw 'Too many ZIP entries.' }
    $seen = [Collections.Generic.Dictionary[string,bool]]::new([StringComparer]::OrdinalIgnoreCase)
    $total = 0L
    $entry = $null
    foreach ($candidate in $zip.Entries) {
        $name = $candidate.FullName
        $directory = $name.EndsWith('/')
        $key = $name.TrimEnd('/')
        if ($name.Length -gt 240 -or !$key -or $name.EndsWith('//')) { throw 'Invalid ZIP path.' }
        foreach ($part in $key.Split('/')) {
            if ($part -cnotmatch '^[A-Za-z0-9._ -]+$' -or $part -match '[. ]$' -or
                $part -match '^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(\.|$)') { throw 'Invalid ZIP path.' }
        }
        if ($seen.ContainsKey($key)) { throw 'Duplicate ZIP path.' }
        $seen.Add($key, $directory)
        $attr = $candidate.ExternalAttributes
        $unixType = ($attr -shr 16) -band 0xf000
        if (($attr -band 0x400) -or $unixType -notin @(0, 0x4000, 0x8000) -or
            ($unixType -eq 0x4000 -and !$directory) -or
            ($unixType -eq 0x8000 -and $directory) -or
            (($attr -band 0x10) -and !$directory)) { throw 'Unsafe ZIP entry type.' }
        $total += $candidate.Length
        if ($candidate.Length -gt 67108864 -or $total -gt 268435456 -or
            ($directory -and $candidate.Length -ne 0)) { throw 'ZIP size limit exceeded.' }
        if ($name -ceq $Member -and !$directory) { $entry = $candidate }
    }
    foreach ($name in $seen.Keys) {
        $parent = $name
        while (($index = $parent.LastIndexOf('/')) -ge 0) {
            $parent = $parent.Substring(0, $index)
            if ($seen.ContainsKey($parent) -and !$seen[$parent]) { throw 'ZIP file/directory conflict.' }
        }
    }
    if (!$entry -or $entry.Length -eq 0) { throw 'Executable member missing.' }
    # The destination comes from the local recipe. ZIP names never become write paths.
    $inputStream = $entry.Open()
    try {
        $output = [IO.File]::Open($Target, 'CreateNew', 'Write', 'None')
        try {
            $buffer = New-Object byte[] 65536
            $length = 0L
            while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                $length += $count
                if ($length -gt $entry.Length) { throw 'ZIP entry exceeds declared size.' }
                $output.Write($buffer, 0, $count)
            }
            if ($length -ne $entry.Length) { throw 'ZIP entry is incomplete.' }
        } finally { $output.Dispose() }
    } finally { $inputStream.Dispose() }
} finally { $zip.Dispose() }
