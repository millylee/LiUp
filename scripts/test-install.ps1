#Requires -Version 7.0
# Run in a separate pwsh process. Use only trusted locally built installers.
param(
    [Parameter(Mandatory)][string]$Setup,
    [string]$Previous
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$setupPath = (Resolve-Path -LiteralPath $Setup).Path
$testRoot = (New-Item -Type Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "liup-test-$([guid]::NewGuid())")).FullName
$env:LOCALAPPDATA = $env:APPDATA = $env:TEMP = $env:TMP = $env:USERPROFILE = $env:HOME = $testRoot
$env:LIUP_STATE_DIR = Join-Path $testRoot 'state'
$env:LIUP_NATIVE_RULES_DIR = Join-Path $testRoot 'rules'
$install = Join-Path $testRoot 'Programs/LiUp'
$entry = Join-Path $install 'liup.exe'
$app = Join-Path $install 'app'
$null = New-Item -Type Directory $env:LIUP_STATE_DIR
$state = Join-Path $env:LIUP_STATE_DIR 'journal-v1.json'
'{"ignored":[{"provider":"demo","id":"demo","scope":"test","version":"2"}],"batches":[]}' | Set-Content $state
$hash = (Get-FileHash $state).Hash

function Assert-Execution([string]$label,[int]$expected,[string]$binary,[string[]]$arguments) {
    $detail = & $binary @arguments 2>&1
    if ($LASTEXITCODE -ne $expected) { throw "$label ($LASTEXITCODE) $detail" }
    Write-Output "PASS $label ($expected)"
}
Assert-Execution 'invalid arguments' 2 $setupPath @('--silent','--unknown')
$null = New-Item -Type Directory (Join-Path $testRoot 'Programs'),(Join-Path $testRoot 'outside')
$null = New-Item -Type Junction $install -Target (Join-Path $testRoot 'outside')
Assert-Execution 'reject junction' 1 $setupPath @('--silent')
if (Get-ChildItem (Join-Path $testRoot 'outside') -Force) { throw 'Escaped test root' }
[IO.Directory]::Delete($install)
if ($Previous) {
    Assert-Execution 'previous install' 0 $Previous @('--silent')
    $before = & $entry --version
    Rename-Item -LiteralPath $app -NewName '.previous'
    Assert-Execution 'recover interruption' 0 $Previous @('--silent')
    if ((& $entry --version) -ne $before) { throw 'Recovery mismatch' }
}
Assert-Execution 'install' 0 $setupPath @('--silent')
$actual = & $entry --version
if ($Previous) {
    if ($before -eq $actual) { throw 'Expected new version' }
    Assert-Execution 'reject downgrade' 1 $Previous @('--silent')
    Assert-Execution 'reject stale uninstall' 1 $Previous @('--uninstall','--silent')
}
Assert-Execution 'repeat install' 0 $setupPath @('--silent')
Assert-Execution 'plugins' 0 $entry @('plugin','list','--json')
Assert-Execution 'history' 0 $entry @('history','--json')
foreach ($file in '.liup-lock','app/README.md') {
    $busy = [IO.File]::Open((Join-Path $install $file),'Open','Read','None')
    try {
        Assert-Execution "busy $file" 1 $setupPath @('--silent')
        Assert-Execution "busy uninstall $file" 1 $setupPath @('--uninstall','--silent')
    } finally { $busy.Dispose() }
}
$extra = Join-Path $app 'personal.txt'
$modified = Join-Path $app 'README.md'
'personal' | Set-Content $extra
'modified' | Set-Content $modified
Assert-Execution 'refuse overwrite' 1 $setupPath @('--silent')
Assert-Execution 'uninstall' 0 $setupPath @('--uninstall','--silent')
if ((Test-Path $entry) -or (Test-Path "$app/liup.exe") -or (Get-Content $extra) -ne 'personal' -or
    (Get-Content $modified) -ne 'modified' -or (Get-FileHash $state).Hash -ne $hash) { throw 'Uninstall mismatch' }
Write-Output "PASS $actual removed, user files and state retained"
