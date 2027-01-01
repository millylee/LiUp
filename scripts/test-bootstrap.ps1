#Requires -Version 7.4
# Use only in a new pwsh process, with a trusted local release build.
param(
    [Parameter(Mandatory)][string]$Setup,
    [string]$CandidateVersion
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$scriptText = [IO.File]::ReadAllText("$root/install.ps1")
$command = (Get-Content -LiteralPath "$root/INSTALL.md" | Where-Object { $_.StartsWith('& { $s = irm ') })
$repo = [IO.File]::ReadAllText("$root/windows/repository.txt")
$setupPath = (Resolve-Path -LiteralPath $Setup).Path
$actual = (Get-FileHash -LiteralPath $setupPath).Hash.ToLowerInvariant()
if ($scriptText -cnotmatch '/releases/tags/(v(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2})''') {
    throw 'Missing pinned stable tag'
}
$tag = $Matches[1]
$prefix = "https://raw.githubusercontent.com/$repo/"
$pinnedCommand = '^& \{ \$s = irm ''(' + [regex]::Escape($prefix) + '(?:' + [regex]::Escape($tag) + '|[a-f0-9]{40})/install\.ps1)'' '
if ($command -isnot [string] -or $command -cnotmatch $pinnedCommand) { throw 'Missing immutable pinned command' }
$raw = $Matches[1]
if ($CandidateVersion) {
    if ($CandidateVersion -cnotmatch '^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$') { throw 'Invalid candidate version' }
    $newTag = "v$CandidateVersion"
    # Exercise the published code with in-memory candidate pins.
    $scriptText = $scriptText.Replace("/tags/$tag'", "/tags/$newTag'").Replace("/download/$tag/", "/download/$newTag/")
    $scriptText = $scriptText -creplace '(?m)^\$size = \d+', ('$size = ' + (Get-Item -LiteralPath $setupPath).Length)
    $scriptText = $scriptText -creplace '(?m)^\$sha = ''[a-f0-9]{64}''', ('$sha = ''' + $actual + '''')
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($scriptText)))
    $command = $command -creplace "(?<=-ne ')[A-F0-9]{64}(?=')", $digest
    $tag = $newTag
} elseif (!$scriptText.Contains($actual)) { throw 'Unexpected setup hash' }
$invoke = [scriptblock]::Create($command)
$work = [IO.Directory]::CreateTempSubdirectory('liup-bootstrap-').FullName
$env:TEMP = $env:TMP = $env:HOME = $env:USERPROFILE = $env:APPDATA = $work
$env:LIUP_STATE_DIR = "$work\state"
$env:LIUP_NATIVE_RULES_DIR = "$work\rules"
Write-Output "Sandbox $work"

# Replace only the transport in this test process. Run the documented line and
# unmodified installer, including response size limits, file leases and readback.
Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
public sealed class ReleaseTransport : HttpMessageHandler {
    public static string api, asset, metadata, mode;
    public static byte[] setup;
    public static int downloads;
    const string cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/123/abcd-1234?token=sample";
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) {
        string url = request.RequestUri.AbsoluteUri;
        var reply = new HttpResponseMessage(HttpStatusCode.OK);
        if (mode == "offline") throw new HttpRequestException("Offline fixture");
        if (url == api) reply.Content = new StringContent(metadata);
        else if (url == asset || (url == cdn && mode == "twice")) {
            reply.StatusCode = HttpStatusCode.Found;
            reply.Headers.Location = new Uri(mode == "redirect" ? "https://example.org/other" : cdn);
        } else if (url == cdn) {
            downloads++;
            byte[] data = (byte[])setup.Clone();
            if (mode == "corrupt") data[data.Length-1] ^= 1;
            if (mode == "partial") Array.Resize(ref data, data.Length / 2);
            if (mode == "large") Array.Resize(ref data, data.Length + 1);
            reply.Content = new ByteArrayContent(data);
        } else throw new Exception("Unexpected URL");
        return Task.FromResult(reply);
    }
}
'@
function Invoke-RestMethod($Uri,$MaximumRedirection,$ErrorAction) {
    if ($Uri -cne $raw -or $MaximumRedirection -ne 0) { throw 'Unexpected script URL' }
    if ([ReleaseTransport]::mode -eq 'script') { return $scriptText + ' ' }
    return $scriptText
}
function New-Object($TypeName,$ArgumentList) {
    if ($TypeName -ne 'System.Net.Http.HttpClient' -or $ArgumentList.AllowAutoRedirect) { throw 'Unexpected client' }
    $ArgumentList.Dispose()
    [Net.Http.HttpClient]::new([ReleaseTransport]::new())
}
[ReleaseTransport]::api = "https://api.github.com/repos/$repo/releases/tags/$tag"
[ReleaseTransport]::setup = [IO.File]::ReadAllBytes($setupPath)
$prefix = "https://github.com/$repo/releases/download/$tag/"
$exe = 'liup-windows-x64-setup.exe'
[ReleaseTransport]::asset = $prefix + $exe
$cases = @{
    script='script mismatch'; offline='Offline fixture'; draft='stable release'; prerelease='stable release'
    tag='stable release'; duplicate='release asset'; wrong='release asset'; digest='metadata'
    redirect='redirect'; twice='HTTP 302'; corrupt='SHA256'; partial='length'; large='buffer|limit|缓冲|限制'
    junction='unexpected link'; cache='Cached setup'; denied='denied|拒绝'; relative='canonical'
}
foreach ($mode in @($cases.Keys) + 'success') {
    [ReleaseTransport]::mode = $mode
    [ReleaseTransport]::downloads = 0
    $sandbox = (New-Item -ItemType Directory -Path "$work\$mode").FullName
    $env:LOCALAPPDATA = $sandbox
    $entry = "$sandbox\Programs\LiUp\liup.exe"
    $cache = "$sandbox\LiUp-Installers"
    $release = @{tag_name=$tag;draft=$false;prerelease=$false;assets=@(
        @{name=$exe;state='uploaded';browser_download_url=$prefix+$exe;size=[ReleaseTransport]::setup.Length;digest="sha256:$actual"}
        @{name='liup-windows-x64.json';state='uploaded';browser_download_url=$prefix+'liup-windows-x64.json'}
    )}
    switch ($mode) {
        draft { $release.draft=$true }
        prerelease { $release.prerelease=$true }
        tag { $release.tag_name="$tag-preview" }
        duplicate { $release.assets += $release.assets[0] }
        wrong { $release.assets[0].browser_download_url='https://example.org/another.exe' }
        digest { $release.assets[0].digest='sha256:wrong' }
        relative { $env:LOCALAPPDATA='.' }
        junction {
            $null=New-Item -ItemType Directory "$work\outside"
            $null=New-Item -ItemType Junction -Path $cache -Target "$work\outside"
        }
        cache {
            $null=New-Item -ItemType Directory "$cache\v0.2.1" -Force
            [IO.File]::WriteAllText("$cache\v0.2.1\$exe",'keep')
        }
        denied {
            $acl=Get-Acl -LiteralPath $sandbox
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.WindowsIdentity]::GetCurrent().User,'CreateDirectories','Deny'))
            Set-Acl -LiteralPath $sandbox -AclObject $acl
        }
    }
    [ReleaseTransport]::metadata = ConvertTo-Json $release -Depth 5 -Compress
    if ($mode -eq 'success') {
        & $invoke
        & $invoke
        if ((& $entry --version) -cne ('liup ' + $tag.Substring(1)) -or [ReleaseTransport]::downloads -ne 1) { throw 'Repeat failed' }
        & "$cache\$tag\$exe" --uninstall --silent
        if ($LASTEXITCODE -or (Test-Path $entry)) { throw 'Removal failed' }
    } else {
        $failure = $null
        try { & $invoke } catch { $failure = $_ }
        if (!$failure -or $failure.Exception.Message -notmatch $cases[$mode] -or (Test-Path $entry)) {
            throw "Unexpected result for $mode. $failure"
        }
        if ($mode -eq 'cache' -and [IO.File]::ReadAllText("$cache\v0.2.1\$exe") -cne 'keep') { throw 'Cache overwritten' }
        if ($mode -eq 'junction' -and (Get-ChildItem "$work\outside" -Force)) { throw 'Escaped sandbox' }
    }
    Write-Output "PASS $mode"
}
