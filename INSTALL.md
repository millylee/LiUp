# Windows x64 一行安装

**v0.2.1 稳定版已发布。** 下方命令固定安装此版本。也可手动下载 [Windows x64 安装器](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows-x64-setup.exe)，核对下文的文件大小和 SHA256 后再运行。请从已核实的官方源码取得整条命令，先阅读 [install.ps1](install.ps1)。命令本身是首次安装的信任起点，切勿使用他人转发的修改版，也不要跳过摘要校验。

在 Windows x64 上用普通用户打开 **PowerShell 7.4 或更新的 x64 版本**。安装前退出桌面、托盘、Web 和 CLI。需要可访问 GitHub、UCRT 和 Microsoft Visual C++ x64 运行库。无需管理员权限、Rust 或 Node 即可安装。

~~~powershell
& { $s = irm 'https://raw.githubusercontent.com/millylee/LiUp/v0.2.1/install.ps1' -MaximumRedirection 0 -ErrorAction Stop; if ($s -isnot [string] -or [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($s))) -ne '5AF6FB63077DA28D022DDD12E359CDDE459154E5CB7F4A0DE681890B02ECC9BF') { throw 'LiUp script mismatch' }; & ([scriptblock]::Create($s)) }
~~~

这条命令核对脚本的 UTF-8 文本 SHA256，再执行脚本。脚本只接受指定仓库的 v0.2.1 正式发布和固定资产地址。它检查 GitHub 提供的安装器大小和摘要，并用脚本中独立固定的长度和 SHA256 校验下载、落盘及复用的安装器。安装器为 `liup-windows-x64-setup.exe`，9552009 字节，SHA256 为 `c0966612fb503bd9192ddbd4a043eef1c26df7c5124244a828a77b0167ac4ad8`。首次安装不依赖已安装的 LiUp。后续自更新使用内置 Ed25519 公钥验证清单。Windows 程序未经 Authenticode 签名。

安装目录是 `%LOCALAPPDATA%\Programs\LiUp`。不改 PATH，不创建快捷方式。Web 与六个官方渠道及自更新需要 PATH 中的 Node.js x64，支持基线 24.2.0，建议使用最新 24 系列修订版。桌面需要 Direct3D 11。分别运行以下命令。

~~~powershell
$liup = Join-Path $env:LOCALAPPDATA 'Programs\LiUp\liup.exe'
& $liup --version
& $liup plugin list
& $liup open desktop
& $liup web --port 0
~~~

- Web 会打开浏览器并自动扫描，按 Ctrl+C 停止服务。渠道依赖和使用方法见 [README](README.md)。
- 断网、拒绝访问、占用或校验不通过时停止。排除原因后可重试。重复执行仍会在线核对该版本并复查缓存，同版异内容和降级会被拒绝。若安装过同版早期候选，请先备份数据并用原安装器卸载。缓存目录发现额外文件或损坏时，先检查并保留可疑目录，再将其移出原位。请勿直接执行残包。
- 以后查新用 `& $liup self-update --check`，升级用 `& $liup self-update`，核对目标版本再确认。固定版本的安装命令不会自动跟随新版。
- 卸载本版前退出所有 LiUp 进程，核对以下缓存安装器的 SHA256 与上文一致再运行。输入 YES 后保留历史、用户配置和修改过的文件。升级后请使用匹配新版的安装器。详见[安装与恢复说明](docs/windows.md)。

~~~powershell
$setup = Join-Path $env:LOCALAPPDATA 'LiUp-Installers\v0.2.1\liup-windows-x64-setup.exe'
if ((Get-FileHash -LiteralPath $setup -ErrorAction Stop).Hash -ne 'c0966612fb503bd9192ddbd4a043eef1c26df7c5124244a828a77b0167ac4ad8') { throw 'LiUp setup mismatch' }
& $setup --uninstall
~~~
