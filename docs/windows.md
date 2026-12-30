# Windows x64 安装和维护

本地候选 0.2.1。请保留安装器，以便卸载或恢复。**候选阶段，尚未发布。Windows 程序没有 Authenticode 发布者签名。** 随附 SHA256SUMS.txt 用于检查文件是否变动。仅在通过独立可信渠道核实安装器摘要及来源后运行。同一位置下载的摘要本身不能证明来源。

## 安装和启动

源码根目录的 INSTALL.md 提供经摘要校验的 PowerShell 安装命令和使用条件。v0.2.1 稳定版发布前无法从公网安装。命令固定版本，不能用于跟踪后续版本。脚本将已验证的安装器保存在安装树外，供重复安装或卸载时核对使用。

需要 Windows x64、系统 UCRT 和 Microsoft Visual C++ x64 运行库（VCRUNTIME140.dll）。桌面需要 Direct3D 11。六个官方渠道、Web、自更新需要 PATH 中的 Node.js x64，支持基线为 24.2.0。自更新执行时显式检查此下限。依据 [Node.js ESM 文档](https://nodejs.org/api/esm.html#importmetamain)，24 系列从 24.2.0 开始提供 import.meta.main，22.18.0 的回移不代表此产品支持 22 系列。建议安装 24 系列最新安全修订版，构建验证用 24.16.0。各渠道的工具要求见 [README](../README.md)。安装器不联网补装依赖。请以当前普通用户运行，无需提权。

1. 双击 liup-windows-x64-setup.exe，在终端核对目标目录和版本，输入 YES。也可使用下列命令。安装位置固定在当前用户的 LOCALAPPDATA 下，拒绝目录联接和符号链接。
2. 安装器不改 PATH、注册表、计划任务或系统设置，不创建桌面或开始菜单快捷方式，也不会注册到“已安装的应用”。需要快捷方式时可自行指向安装目录下的 liup.exe，参数为 open desktop。该快捷方式由用户管理。
3. 请使用根目录入口。把安装目录加入当前终端 PATH 即可直接使用 liup。安装器不修改用户环境，关闭终端即结束此项设置。绿色版仍可独立解压运行，使用新空目录手动换版。

~~~powershell
Get-FileHash .\liup-windows-x64-setup.exe -Algorithm SHA256
.\liup-windows-x64-setup.exe --silent
$dir = Join-Path $env:LOCALAPPDATA 'Programs\LiUp'
& "$dir\liup.exe" --version
& "$dir\liup.exe" plugin list
& "$dir\liup.exe" open desktop
& "$dir\liup.exe" web --port 0 --no-open
~~~

## 查新、升级和卸载

- 安装版在桌面“后台设置”同时开启托盘常驻和后台检查，启动后及每个检查周期在独立线程检查 LiUp。复用现有定时器，不创建系统任务。仅请求最新稳定版信息和签名清单，不请求安装器。无发行公钥时启动一次检查后停止本次会话的自身查新，不影响其他渠道。
- 发现经验证的高版本后，窗口上方显示精确变更和“复制更新命令”。若打开通知，会按目标版本去重提醒。复制和点击提醒都不会安装。退出托盘与 Web 后，在 PowerShell 粘贴命令重新检查，并输入最新展示的目标版号确认。关闭后台检查会隐藏提示，不再调度查新。

- 从安装目录运行 `liup self-update --check` 仅查新，`liup self-update` 自动选择最新稳定版本，展示当前版、目标版和摘要。输入完整目标版号后才下载安装器，其他输入取消。下载断流或校验失败时不执行残包，重新运行需再次确认并完整下载。旧的无公钥构建在联网前拒绝。早期同版候选内容不同，请备份并使用原安装器卸载旧候选后再安装正式版。普通软件扫描和 GitHub 绿色软件插件不会升级 LiUp 自身。
- 退出全部桌面窗口，若已启用常驻，请从托盘菜单退出。停止 Web 服务，等待批量任务和 CLI 退出。在安装树之外运行新版安装器即可手动升级。程序从不强杀进程。若仍提示占用，请关闭占用文件的终端或程序后重试。
- 从安装树外运行同版或新版安装器 `liup-windows-x64-setup.exe --uninstall`，核对后输入 YES。只删除固定官方相对路径中与记录摘要一致的文件、安装记录和启动器。额外文件、用户修改的应用文件及非空目录保留。启动器遭修改、记录不符、发现重解析点或占用时拒绝。不会删除绿色副本、独立插件、用户自建快捷方式、状态目录、历史、忽略项、通知或渠道配置。
- 程序树位于 app，根目录 liup.exe 是固定转发入口，升级时保持不变，实际 CLI、桌面、插件及查新策略随 app 更新。启动器协议变更时需先卸载再安装。请将个人插件和规则放在单独目录。升级前若程序树有额外或改动文件，先备份并移出或恢复原版。不要自行编辑 .liup-install.json。

### 切换与恢复

安装和卸载独占 .liup-lock，CLI、Web 宿主与桌面进程持共享句柄，冲突立即失败。升级解包到同卷新目录，保存每个文件的 SHA256。旧 app 改名 .previous，新目录移到 app，核对全量摘要并实际执行 app 下的 liup.exe --version。读回不符会尝试原位回滚并再次读回旧版。旧目录改名 .retired-进程号才算提交。正常提交后按旧清单回收。

中途退出请重新运行可信安装器。同目录存在 .previous 时先恢复旧版，尚未确认的 app 会改名 .interrupted-进程号保留。因中断、占用或外部修改残留的 .stage-、.download-、.interrupted-、.retired- 目录不当作可启动版本，不自动递归清空。先确认当前版本和用户文件并备份，再单独检查残留目录。若只剩部分记录、目录归属不明或恢复失败，请停止写入，保留整个目录排查。此方案处理进程退出，不承诺掉电时文件系统持久性或抵御已经能改写同一用户程序目录的恶意进程。

## 后续发布接口（约定）

| 项 | 约定 |
| --- | --- |
| 资产 | 本版约定标签 v0.2.1，通用标签 vX.Y.Z，liup-windows-x64-setup.exe、liup-windows.zip、liup-0.2.1-source.zip（通用 liup-X.Y.Z-source.zip）、SHA256SUMS.txt、liup-windows-x64.json。最后一项由正式签名流程在构建并验收安装器后生成。 |
| 校验 | UTF-8，SHA256SUMS.txt 每行小写 64 位 SHA256、两个空格、相对文件名，排除自身。manifest.csv 与 windows-manifest.csv 首行为 path,sha256，分别覆盖源码和绿色包，路径以 / 分隔。 |
| 静默模式 | --silent 安装或升级。--uninstall --silent 卸载。自更新调用 --silent --from X.Y.Z --to X.Y.Z，在锁内复核当前版本，目标必须等于安装器版本且严格更高。 |
| 退出码 | 安装器 0 表示成功，1 为占用、校验、降级、依赖或 I/O 失败，2 为参数或目标版本错误，3 为交互取消。相同版本且清单一致时校验并读回，不重置配置。同版异内容、旧版覆盖或旧版卸载均拒绝。 |
| 信任根 | 自更新脚本固定仓库标识文件的 SHA256 和 Ed25519 公钥（DER SPKI 的标准 Base64）。不接受运行时传入的公钥、镜像、插件或本地清单。系统 HTTPS 验证保持开启。 |

本版更新公钥的 DER SPKI SHA256 为 `211b1aa2d90e407efc82ecfa3f63ba381dea11a36cc02f28618b38eeff9d6848`。签名密钥由本机 Windows DPAPI 当前用户保护。备份须独立加密并验证恢复能力，单独复制密文无法保证跨账户或重装后可用。密钥遗失或更换时应重新核对信任根并手动安装新构建。

通过 GitHub API 的 releases/latest 取非预发布、非草稿稳定标签。仅接受指定仓库同一标签下唯一且已上传的两个固定文件名。API 不跟随跳转。每件资产仅允许一次到 release-assets.githubusercontent.com 的 HTTPS 发布资产路径跳转。清单至多 16 KiB，安装器至多 128 MiB。

签名清单文件名为 liup-windows-x64.json。外层为 JSON 对象，payload 为 UTF-8 JSON 原字节的标准 Base64，signature 为这些原字节的 Ed25519 签名的标准 Base64。内层包含 schema 数字 1、repository 与源码 windows/repository.txt 的公开仓库标识完全相同（安装后见 maintenance/repository.txt）、platform 为 windows-x64、version 为不含 v 的稳定版号、asset 为安装器文件名、size 为字节数、sha256 为完整安装器的小写摘要、expires 为过期 Unix 毫秒数。验签后核对字段，确认后重新检查有效期、长度、摘要、PE 机器类型，执行后再读回版本。要求本地时钟可信。内嵌 ZIP 的尾部摘要只检查损坏，不能代替签名。若引入 Authenticode，须相应调整安装器尾部格式与验包工具后重新验收。
