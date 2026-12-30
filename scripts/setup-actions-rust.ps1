#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$toolchain = '1.95.0-x86_64-pc-windows-msvc'
rustup toolchain install $toolchain --profile minimal --component rustfmt,rust-docs
$sdkBin = Join-Path ( [Environment]::GetFolderPath('ProgramFilesX86') ) 'Windows Kits/10/bin'
$fxc = Get-ChildItem -LiteralPath $sdkBin -Directory |
    Where-Object { $_.Name -match '^\d+(?:\.\d+){3}$' } |
    Sort-Object { [version]$_.Name } -Descending |
    ForEach-Object { Join-Path $_.FullName 'x64/fxc.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
if (!$fxc) { throw 'Windows SDK x64 fxc is required.' }
"RUSTUP_TOOLCHAIN=$toolchain" >> $env:GITHUB_ENV
"GPUI_FXC_PATH=$fxc" >> $env:GITHUB_ENV
if (!$env:CARGO_HOME) { "CARGO_HOME=$(Join-Path $HOME '.cargo')" >> $env:GITHUB_ENV }
