#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
$lint = [IO.Directory]::CreateTempSubdirectory('liup-actionlint-').FullName
$zip = Join-Path $lint 'actionlint.zip'
$url = 'https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_windows_amd64.zip'
Invoke-WebRequest -Uri $url -OutFile $zip
if ((Get-FileHash -LiteralPath $zip).Hash -ne '6e7241b51e6817ea6a047693d8e6fed13b31819c9a0dd6c5a726e1592d22f6e9') {
    throw 'Unexpected actionlint digest.'
}
Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $lint 'bin')
& (Join-Path $lint 'bin/actionlint.exe') -color
if ($LASTEXITCODE) { throw 'Workflow validation failed.' }
