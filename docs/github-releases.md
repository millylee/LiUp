# GitHub Releases 绿色软件

在 Windows 的 LiUp 配置目录下创建 `github-releases.json`（默认在 `%APPDATA%/liup`），也可以用进程变量 `LIUP_GITHUB_CONFIG` 指向独立文件。配置是 JSON 数组，每项明确指定可信的公开仓库、当前架构的完整文件名和独立安装目录。以下示例中的路径需替换，目录的父目录须已存在于本地固定磁盘上。

```json
[
  {
    "name": "ripgrep",
    "repo": "BurntSushi/ripgrep",
    "root": "C:\\ProgramData\\LiUpApps\\ripgrep",
    "asset": "ripgrep-{version}-x86_64-pc-windows-msvc.zip",
    "member": "ripgrep-{version}-x86_64-pc-windows-msvc/rg.exe",
    "versionPrefix": "ripgrep ",
    "pins": {
      "16.0.0": "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931"
    }
  }
]
```

扫描和后台检查只读。默认查询 GitHub 的最新正式发行。标签必须是三段数字，如 `15.1.0`，带 `v` 的仓库需添加 `"tagPrefix": "v"`。允许在 `asset` 和 `member` 的目录部分使用 `{version}`。独立程序需支持 `--version`，其第一行应等于 `versionPrefix` 加版本号，允许末尾带 `(rev 十六进制提交号)`。首次安装可配置 `bootstrap` 指定一个已固定哈希的稳定版本，之后继续跟随最新稳定版。

候选资产须有唯一完整文件名、明确的 Windows 架构、可信仓库的下载链接和 GitHub 返回的 SHA-256。核对发布方或其他可信来源后，将该版本的 SHA-256 填入 `pins` 并重新扫描。摘要用于验证所确认的具体资产。同一版本换包时，旧配置会阻止执行。缺少充分依据时界面显示提示。

CLI 使用 `liup scan --provider github` 和 `liup update ripgrep --provider github`。桌面和 Web 使用相同的筛选、忽略、更新确认和历史记录。首次确认可在原本不存在的目录安装，已有目录须有本渠道写入的归属与程序摘要记录才可继续更新。

程序位于安装目录的 `app` 子目录。该目录专用于单个独立 EXE 和纳管记录，ZIP 内其余文件只做安全检查。需要随附 DLL、安装程序或向程序目录写配置的应用不适用。用户数据放在 `app` 外。已核实摘要及 PE 架构的程序在暂存和落位后分别执行 `--version`，后续读取时核验落位文件的摘要。受信任仓库和哈希是执行该命令的前提。

更新冲突、占用或核对失败会停止。程序会尝试恢复旧版。若进程异常退出或自动恢复失败，保留 `.liup-previous`、父目录中的 `.liup-stage-*` 和 `.liup-lock-*` 供人工核对。先保留副本并确认 LiUp 已退出，再将已核对的旧程序目录恢复为 `app`，最后移走相应的暂存和锁。更新目录须由当前用户独占写入。任何持有该目录写权限的其他本机进程都能破坏这一前提。
