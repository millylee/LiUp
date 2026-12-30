# LiUp v0.2.1 · Windows x64 稳定版

安装版已接入托盘定时查新，发现可信稳定版后可复制命令，在退出托盘后输入版号确认下载。[当前用户安装器](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows-x64-setup.exe)支持静默安装、重复校验、跨进程占用检查、回滚和保留用户状态的卸载。本版的[更新清单](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows-x64.json)已使用 Ed25519 签名。安装版发现更高稳定版时会用内置公钥验签。首次安装和卸载见 [INSTALL.md](INSTALL.md)。

使用[绿色版 ZIP](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows.zip)时，请按 [README](README.md) 对照同批 [SHA256SUMS.txt](https://github.com/millylee/LiUp/releases/download/v0.2.1/SHA256SUMS.txt) 校验后完整解压。Windows 程序未做 Authenticode 签名。不要从未知来源运行安装脚本，也不要混用其他版本的插件目录。

- 在命令行使用 `liup`，可输出表格、JSON 或逐行事件。桌面和 Web 使用同一个宿主。没有旧命令别名。
- 按安装实例展示 npm、WinGet、Scoop、Chocolatey 和脚本安装工具。支持单项及批量更新、仅重试失败项、按实例忽略候选版本、持久化历史、写入前复核、并发互斥和写入后验证。各渠道允许的操作见 [使用说明](README.md)。
- 桌面按窗口缩放比例渲染字标。Web 按页展示清单，扫描期间可以搜索、筛选、查看详情。两端共用字标和色板。
- Windows 桌面可手动开启托盘常驻、周期检查和新版本通知。默认关闭即退出。通知按实例和目标版本去重，点击提示会重新核对候选。设置和已提示目标仅保存在本机状态目录，请勿随分发包附带。
- 若候选版本变化，锁定版本模式会停止。跟随最新版模式可能装入比首次看到更新的版本。刷新失败时请先重扫，不要根据旧清单重复执行。
- 仅提供 Windows x64 包。未验证其他架构、无图形加速的桌面环境、真实软件升级或提权流程。历史仅保存在本机当前用户的状态目录。

构建和验证方法见 [构建说明](docs/build.md)。本项目使用 [BSD 2-Clause](LICENSE)，第三方材料及待核对项见 [第三方说明](THIRD-PARTY.md)。
