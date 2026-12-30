#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
$work = [IO.Directory]::CreateTempSubdirectory('liup-node-').FullName
foreach ($name in 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA') {
    Set-Item "env:$name" $work
}
$env:LIUP_STATE_DIR = Join-Path $work 'state'
$env:LIUP_NATIVE_RULES_DIR = Join-Path $work 'rules'
foreach ($name in 'prefix', 'cache', 'logs_dir', 'userconfig', 'globalconfig') {
    Set-Item "env:npm_config_$name" (Join-Path $work $name)
}
node --test
if ($LASTEXITCODE) { throw 'Node tests failed.' }
