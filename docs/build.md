# Windows 构建与自测

使用完整源码目录，源码 ZIP 解压后无需 Git 或外部发布工装。候选环境为 Windows 11 x64、MSVC C++ x64 构建工具、Rust/Cargo 1.95.0（x86_64-pc-windows-msvc、edition 2024、含 rustfmt）、Windows SDK（含 fxc.exe，必要时在子进程设置 GPUI_FXC_PATH）、PowerShell 7.7。打包检查和集成测试还用到 Node.js 24.16.0 和标准 npm 布局。仅运行解压包参见 [运行前提](../README.md)。

## 从空目录打包

在源码根目录的 PowerShell 7 中运行。首次需要下载 Cargo.lock 中的依赖，缓存完备时可在新开的子进程中设置 CARGO_NET_OFFLINE=true。建议使用短路径并保持工具链默认配置，避免自定义编译参数、构建缓存代理和交叉编译设置。

~~~powershell
$work = Join-Path ([IO.Path]::GetTempPath()) "liup-$([guid]::NewGuid())"
./scripts/package-windows.ps1 -WorkDirectory $work -Test -Verbose
Get-FileHash -LiteralPath "$work/build/release/liup-windows.zip" -Algorithm SHA256
~~~

脚本拒绝非空工作目录。省略 -WorkDirectory 时会新建随机临时目录并输出 ZIP 与安装器路径。每次使用新的工作目录，失败的输出也保留供排查。仅在脚本成功后使用该次输出。默认仅打包，-Test 还运行下面的格式检查和 Rust 测试。

- 从第一条 cargo build --locked --release --features desktop --bins 开始，脚本指定独立的 build 作为 CARGO_TARGET_DIR，工作目录内另有 tmp、state 和 rules。CARGO_ENCODED_RUSTFLAGS 按路径长度映射用户目录、显式 Cargo 主目录、项目和工作目录至 /user、/cargo、/build/src 和 /build，并传递 -C link-arg=/Brepro。
- 对 x64 MSVC 的 CFLAGS_x86_64_pc_windows_msvc 及连字符拼法设置 /DNDEBUG，关闭 C 标准 assert，避免 tree-sitter 引入 UTF-16 绝对路径。发布时仍检查四个 EXE 的 UTF-8 和 UTF-16LE 数据中有无上述目录。检查仅覆盖指定前缀，无法穷尽其他工具链路径。脚本在退出时恢复所设进程环境和当前目录，无需更改系统环境。
- -Test 在同一配置下运行 cargo fmt --check、cargo test --locked --release --features desktop --bin desktop、cargo test --locked。打包时另外校验补充许可，纳入官方插件、图标、文档、原 LICENSE 和第三方材料。分发限制见[第三方说明](../THIRD-PARTY.md)。
- 打包需要随 Rust 工具链安装的 rust-docs，其中的标准库声明及许可会附在 THIRD-PARTY.txt 末尾。归档统一使用 2000-01-01 的条目时间。使用相同工具链从两个干净目录构建，逐文件及整包核对 SHA256。其他工具链可能产生不同字节。

首次安装信任链的两个文件仅随源码提供。先完成全部入包文件的构建和验收，再把最终安装器长度和 SHA256 固定在 install.ps1，最后在 INSTALL.md 的命令中固定脚本 UTF-8 字节的 SHA256。两者都不嵌入安装器。发布前从远端干净检出重新打包并核对两个固定值。任何差异都须停止发布并复核。脚本本身和安装器必须与用户取得命令时信任的版本完全一致。

[GitHub Actions 发布流程](release-actions.md)说明如何演练打包、更新固定摘要和离线签署清单。

安装器由 scripts/make-setup.mjs 连接 Rust 启动程序、原样绿色 ZIP、8 字节小端 ZIP 长度和前面全部数据的 32 字节 SHA256。生成脚本回读并分区检查。官方文件集合须与 windows/files.txt 一致。安装、恢复和签名接口参见 [Windows 维护说明](windows.md)。

## 分发检查

脚本在构建前检查源目录，打包后检查临时 ZIP，通过才输出成品。发布链接关闭调试符号，保留程序正常诊断。检查其他交付件可在源码目录运行下列命令。

~~~powershell
node scripts/check-release.mjs . ../liup-0.2.1-source.zip ../liup-windows.zip
node --test scripts/check-release.test.mjs
~~~

检查本项目生成的普通单卷 ZIP，不接受归档注释、扩展字段、重复条目或嵌套 ZIP。检查文件名、内容与可读二进制中的 UTF-8 和两个偏移的 UTF-16LE 字串，匹配本机环境标识、常见用户目录、私网地址、符号及部分凭据模式。可用进程变量 LIUP_PRIVATE_MARKERS 追加竖线分隔的私有标识（至少四个字符），不要写入仓库。署名匹配仅豁免原始 LICENSE 和固定公开仓库标识文件的完整摘要。根目录 .git 与 target 不属于源码交付范围。命中时停止出包，核查并从来源修正。另需人工逐张检查界面截图、示例数据和资产，核对许可声明。模式检查无法识别所有地址、标识、编码、图像内容或嵌入的压缩数据。

## Node 测试

没有 package.json 安装步骤。从源码根目录执行下列命令，测试环境只在新进程生效。

~~~powershell
pwsh -NoProfile -Command {
    $work = Join-Path ([IO.Path]::GetTempPath()) "liup-node-$([guid]::NewGuid())"
    New-Item -ItemType Directory -Path $work -ErrorAction Stop | Out-Null
    $env:TEMP = $env:TMP = $env:HOME = $env:USERPROFILE = $env:APPDATA = $env:LOCALAPPDATA = $work
    $env:LIUP_STATE_DIR = Join-Path $work 'state'
    $env:LIUP_NATIVE_RULES_DIR = Join-Path $work 'rules'
    foreach ($name in 'prefix','cache','logs_dir','userconfig','globalconfig') {
        Set-Item "env:npm_config_$name" (Join-Path $work $name)
    }
    node --test
    exit $LASTEXITCODE
}
~~~

测试通过临时目录、模拟进程和本机测试注册表覆盖更新。不要用日常全局 npm 目录试跑写操作。

## 解压检查

使用独立 PowerShell 7 子进程执行 `pwsh -NoProfile -File scripts/test-install.ps1 -Setup <本次安装器> -Previous <旧版安装器>`。仅使用受信的本地构建，旧版须使用相同安装协议。脚本只在随机临时目录下模拟用户环境，保留现场。省略 -Previous 时跳过跨版本测试。

1. 用 Expand-Archive 解压到空目录，运行 `.\liup.exe --version` 和 `.\liup.exe plugin list --json`，确认六个渠道和两个界面、无诊断。不要把构建目录当作解压目录。
2. 若要测试更新，另建临时插件目录，仅复制解压后的 plugins/desktop、plugins/web 并添加[示例渠道](node-provider.md)。模拟写入仅改变临时版本文件。将 LIUP_PLUGIN_DIR、LIUP_STATE_DIR、LIUP_NATIVE_RULES_DIR 和用户数据目录指向隔离路径。先检查插件列表，确保没有真实渠道。
3. 用 `.\liup.exe scan --stream`、`.\liup.exe open desktop`、`.\liup.exe web --port 0 --no-open` 分别检查扫描、筛选、详情与状态。以受控版本文件验证单次更新、重复请求、候选变化、失败后只读和重扫恢复。对大清单记录帧间隔和长任务，分别报告。
4. 另开临时进程移除 PATH 中的 Node，核对版本和插件发现仍可用、官方渠道和 Web 报错。不要修改系统 PATH。
