# LiUp（鲤跃）

LiUp（鲤跃）在本机检查和更新软件。项目和发行包名为 `liup`，终端命令为 `liup`。Windows 发行包自带 GPUI 桌面和 Web 面板，以及 WinGet、Scoop、Chocolatey、npm、脚本安装（`native`）和 GitHub Releases 六个渠道。桌面、Web 与命令行使用同一个检测核心，社区插件可按需添加。

**Windows x64 稳定版 v0.2.1** 已发布。下载[当前用户安装器](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows-x64-setup.exe)或[绿色版 ZIP](https://github.com/millylee/LiUp/releases/download/v0.2.1/liup-windows.zip)，并核对 [SHA256SUMS.txt](https://github.com/millylee/LiUp/releases/download/v0.2.1/SHA256SUMS.txt)。查看[版本说明](RELEASE.md)或按[构建说明](docs/build.md)从源码构建。

使用 **PowerShell 7.4+ x64** 可按[一行安装说明](INSTALL.md)安装 v0.2.1。命令先校验脚本，再由脚本检查发布信息和安装器摘要。请勿将未核验的下载内容直接传给 iex。

## 第一次使用

本版面向 Windows x64，验证环境为 Windows 11 x64 和 Node.js 24.16.0。支持基线为 Node.js 24.2.0 x64，建议使用 24 系列最新修订版，将 node.exe 所在目录加入 PATH 后重新打开终端。没有验证其他大版本的完整兼容性。没有提供 x86、ARM64 原生包。无需 Rust 或单独安装前端依赖。

安装前请阅读[安装与卸载说明](INSTALL.md)，核实安装器来源和 SHA256。需要 UCRT、Microsoft Visual C++ x64 运行库。安装器仅写入当前用户目录，不修改 PATH，不创建快捷方式。保留安装器用于卸载。安装版可在后台设置中同时开启托盘常驻和定时检查，将自动检查 LiUp 稳定版。发现新版后可复制 PowerShell 命令，退出托盘后重新核对并输入版号确认。安装版内置 Ed25519 更新公钥，发现更高稳定版后会验证更新清单。Windows 程序未做 Authenticode 签名。

使用绿色版时，在 PowerShell 中先用 `Get-FileHash .\liup-windows.zip -Algorithm SHA256` 对照随附的 SHA256SUMS.txt，再解压到新目录。进入解压目录执行以下只读检查。

```powershell
.\liup.exe --version
.\liup.exe plugin list
node --version
```

首次扫描可只选已经安装的一个渠道。例如运行 `.\liup.exe scan --provider scoop`。检查结果后，先确认安装范围、来源和候选版本，再决定是否更新。打开 Web 页面会在新会话中自动扫描，扫描可能联网，桌面等待手动扫描。只加载可信插件与规则。

| 入口或渠道 | 运行前提 | 缺少依赖或信息时 |
| --- | --- | --- |
| CLI | 保留完整解压目录。帮助、版本、插件发现可独立运行 | 缺少插件时不会自动安装。没有 Node 时官方渠道扫描报错 |
| GPUI 桌面 | Windows 图形会话和 Direct3D 11 驱动。GPUI 尝试特性级别 11.1、11.0、10.1。界面本身无需 Node | 图形初始化失败可改用 CLI 或 Web。没有 Node 时能打开界面，无法扫描官方渠道 |
| Web | Node、现代浏览器（支持 EventSource）和可用回环端口 | 缺 Node 时服务启动失败。端口冲突可用 `web --port 0` |
| 全部六个渠道 | PATH 中可找到 node.exe，按需安装下列工具，无需全部安装 | 缺 Node 提示 `node runtime missing from PATH`。缺个别包管理器通常仅该渠道 unavailable，其余继续 |
| WinGet | PATH 中的 winget.exe 和可查询的软件源。优先通过 PowerShell 查询，失败回退到 CLI | 缺命令不可用。来源不明、pin 无法确认时不开放更新 |
| Scoop | 可定位的用户 Scoop 根目录、scoop.ps1 和本地 bucket。更新用 pwsh.exe 或 Windows PowerShell | 缺脚本不可用。本地快照可能过期，缺记录或全局安装不能直接更新 |
| Chocolatey | PATH 或安装目录中的 choco.exe，可访问配置源，写入需相应权限 | 缺命令不可用，输出异常报错，固定包不可更新 |
| npm | 标准 npm.cmd 与 npm-cli.js 布局、全局前缀、可访问的 registry | 缺命令或启动布局不支持时不可用，来源不明确仅检测 |
| native | 可加载的规则、匹配的本地安装。查新用厂商网络服务，Windows 脚本更新需要 Windows PowerShell 和临时目录写权限 | 无规则不可用，无匹配安装可返回空清单，脚本或网络失败需检查后重扫 |
| github | 显式配置可信仓库、独立目录和 Windows 绿色 ZIP。执行需要固定版本的 SHA-256 及 Windows PowerShell | 见 [GitHub Releases 配置和恢复](docs/github-releases.md) |

安装程序可能要求额外权限、联网或重启。更新失败或未核实时先重扫，核对实际版本后再操作。程序不会替你安装上述工具。

## 界面预览

以下截图展示早期版本的 Windows 桌面和 Web 面板。alpha 和 beta 为演示渠道，安装路径和软件清单均为虚构示例。

![桌面中核对同名安装的版本与范围](docs/screenshots/desktop.png)

![Web 面板展开安装详情](docs/screenshots/web.png)

见[版本说明](RELEASE.md)、[构建和自测](docs/build.md)、[许可证](LICENSE)及[第三方说明](THIRD-PARTY.md)。

## Windows 发行包

解压完整的 `liup-windows.zip`，保留 `liup.exe` 旁的 `plugins/` 目录。官方插件使用 PATH 中的 Node.js。包管理器渠道调用本机已有的包管理器，脚本安装渠道读取本地安装记录和厂商的版本信息。桌面需要支持 Direct3D 11 的 Windows 图形环境。解压后可双击 `plugins\desktop\desktop.exe`，或在解压目录运行以下命令。

```powershell
.\liup.exe open desktop
```

桌面启动时只发现插件。选择全部或单个渠道后手动扫描，左栏显示渠道进度，中间可搜索名称、版本、范围及 ID，右栏可核对同名安装的范围、来源和完整 ID。按 ID 复制的 PowerShell 命令会重扫并执行更新，候选可能变化。桌面更新需二次确认，跟随最新允许渠道复核时版本变化，锁定版本会拒绝候选漂移。历史保存在本机，单项更新自动复扫对应渠道，多项更新复扫所有渠道。刷新失败后旧数据只读，可重新扫描。写入及复扫期间请等待任务完成后再关闭。

### Windows 托盘与后台检查

桌面默认关闭即退出。进入「后台设置」开启托盘常驻后，关闭主窗口会将 LiUp 收到 Windows 通知区域。图标可能位于通知区域的折叠菜单中。点击图标可恢复主窗口并自动刷新。右键可显示主窗口、立即检查、暂停或恢复后台检查，也可退出 LiUp。更新及其复扫结束前，关闭和退出会提示等待。

后台检查可单独开启，并可选 1、15、30、60 或 240 分钟的周期。已开启的后台检查在桌面启动后开始首轮扫描。暂停允许当前扫描完成；恢复后会安排一轮检查。周期检查和托盘「立即检查」沿用桌面扫描入口，更新仍需确认。渠道失败会在后续检查重试。

开启「更新通知」后，后台检查开启时的成功扫描可通过 Windows 通知区域提示新版本。同一渠道、安装 ID、范围和候选版本只提示一次，忽略的候选跳过。点击提示会先重扫，再定位仍有效的更新。Windows 的勿扰和通知设置可能影响提示显示。常驻、检查、周期、通知和已提示目标保存在当前 LiUp 状态目录，后续启动会恢复。LiUp 同一状态目录只运行一个桌面实例。

启动本地 Web 面板并打开默认浏览器可运行

```powershell
.\liup.exe web
```

默认地址是 `http://127.0.0.1:8765/`。端口已被占用时，LiUp 会提示冲突的地址并退出。可用 `.\liup.exe web --port 9000`（或 `-p 9000`）指定其他端口。加 `--no-open` 可只打印地址，`--port 0` 则明确要求系统分配临时端口。在启动终端按 Ctrl+C 可停止服务。

面板按渠道逐步显示扫描结果。在「全部」里可以先查看已发现的软件，某个渠道查到候选版本后，「可更新」里就会出现对应的软件。重新扫描时，页面会标明哪些渠道已刷新。扫描期间可以搜索、筛选和查看详情，完成后可以选择多项更新。

点击更新并在预览中确认执行后，可以刷新页面或在其他标签页查看同一任务。LiUp 会复核安装实例，并在结束后读取实际版本。任务期间请保持 LiUp 运行。当前扫描和近期进度保存在内存中，点「更新历史」查询持久记录。

WinGet 只对来源明确、可唯一定位且通过 pin 检查的安装开放更新。Chocolatey 支持唯一且未锁定的包。Scoop 支持有 bucket 记录的用户级安装，执行时跟随渠道最新版。npm 使用当前全局目录，要求能从本地安装记录确认注册表来源。部分 npm 版本会省略全局包的来源记录，这些条目仍支持检测。

## 批次、忽略与历史

在桌面安装详情中点「加入批次」，或在 Web 勾选软件。点「预览批次」逐条核对名称、渠道、范围、安装 ID、已装和候选版本。exact 只安装所示版本，latest 采用执行时的渠道最新版，实际版本可能变化。确认执行前可返回或清空。重扫会清空选择。安装器启动后无法安全撤销。

命令行使用 liup scan --json 返回的渠道和完整 ID。以下 PowerShell 7 示例使用虚构 ID。预览和确认分开执行，只确认自己核对过的 JSON。输入上限 4 MiB。

~~~powershell
$plan = liup batch 'alpha:local/tool' 'beta:global/tool'
$plan
# 核对后才运行下一行
$plan | liup batch --stdin --confirm
liup history --json
$retry = liup batch --retry 123456789
$retry
# 再次核对后确认
$retry | liup batch --stdin --confirm
liup ignore --provider alpha --id local/tool --version 2.0
liup ignore --provider alpha --id local/tool --version 2.0 --remove
~~~

整个批次串行持锁。每项先复查身份、可用操作和版本，变更或失效时跳过，写入后复核实装版本。退出码 2 时也要检查逐项结果。历史中仅 failed 可组成重试批次，沿用原目标和模式，重新验证。unverified、中断、重启待定和 stale 请先扫描核实，再重新选择。CLI 单项 update 仍直接执行。

对可执行更新在详情中选择「忽略此版本」。该渠道、安装 ID 和范围的这一候选不再计入可更新数，其他安装与后续版本不受影响。在「全部」查看并取消忽略。桌面重扫或重新打开时刷新历史，Web 打开历史即读取。liup history --id 123456789 按批次查询，单项也是一个批次，时间字段为 Unix 毫秒。当前用户状态目录（Windows 为 %LOCALAPPDATA%\liup，可用绝对路径 LIUP_STATE_DIR 隔离）保存 update.lock 和 journal-v1.json。三端需使用同一状态目录。历史包含本机安装位置、版本及渠道诊断，未加密，不自动清理，请勿随包分发。文件损坏时写入会停止，先备份并检查历史。

## 命令行

下表使用 PATH 中的 `liup`。在 Windows 解压目录运行时可用 `.\liup.exe`。

| 命令 | 用途 |
| --- | --- |
| `liup open desktop` | 启动 Windows 桌面 |
| `liup web` | 启动 Web 面板 |
| `liup scan` | 检查所有渠道，查看本地版本、候选版本和状态 |
| `liup scan --provider scoop` | 只检查指定渠道 |
| `liup scan --provider native` | 检查通过厂商脚本安装的工具 |
| `liup scan --json` | 输出完整的 JSON 报告 |
| `liup scan --stream` | 逐行输出扫描事件（NDJSON） |
| `liup update jj` | 按完整软件名更新一份安装，结束后核对版本 |
| `liup update jj --provider scoop` | 只更新 Scoop 管理的那一份 |
| `liup update codex --provider native` | 用官方安装脚本更新已识别的 Codex CLI |
| `liup plugin list` | 查看已加载的渠道和界面插件 |
| `liup --help`、`liup update --help`、`liup --version` | 查看命令、参数或版本 |

`scan` 和 `plugin list` 在交互终端显示表格，管道与重定向输出 JSON，也可以显式传 `--json`。按名称更新时可用 `--json` 获取结构化结果。若名称匹配多份安装，LiUp 会列出匹配项。用 `--provider <渠道>` 限定渠道，用 `liup update --provider <渠道> --id <安装ID>` 精确指定一份安装。当前版本已是最新时直接显示结果。

扫描不会主动升级软件。渠道可联网查询版本，脚本规则也能执行本地探测命令，请只加载可信插件和规则。未安装的渠道报告 `unavailable`，其他渠道继续检查。

| 官方插件 | 检查范围 |
| --- | --- |
| `winget` | WinGet 清单中可匹配到软件源的安装。清单也可能包含其他方式安装的软件；来源未匹配或版本不完整时显示未知。 |
| `scoop` | 用户及全局 Scoop 安装目录，根据本地 bucket 清单判断。结果取决于 bucket 的刷新时间，固定版本会标明原因。 |
| `choco` | Chocolatey 本地包，通过已配置的软件源查询过期项。被固定的包会保留说明。 |
| `npm` | 当前 npm 全局目录的直接依赖，使用 npm 返回的候选版本。 |
| `github` | 通过[显式配置](docs/github-releases.md)管理可信仓库的 Windows 绿色 ZIP，安装前核对指定版本和摘要。 |
| `native` | 识别 Codex CLI、Claude Code 和 Antigravity CLI 的脚本安装，并加载用户自己的 JSON 规则。 |

脚本安装渠道只在找到对应的本地安装后查询版本。Codex 和 Claude 的安装脚本支持更新，点击更新或运行 `liup update` 时才下载并执行。Antigravity 的安装脚本发现已有 `agy` 会跳过安装，LiUp 会显示候选版本，手动更新可用 `agy update`。添加新工具通常只需增加一个 JSON 文件，配置位置、完整示例和支持边界见[脚本安装规则](docs/native-tools.md)。

## 从源码构建与调试

构建宿主需要 Rust 工具链。Windows 桌面使用 GPUI 0.2.2，需 MSVC C++ 构建工具和 Windows SDK（含 fxc.exe，可用 GPUI_FXC_PATH 指定）。开发时使用 `cargo run --locked --release --features desktop --bin desktop` 并设置 `LIUP_PLUGIN_DIR` 为可信插件目录的绝对路径。Windows 上用 PowerShell 7 运行 `.\scripts\package-windows.ps1` 会在新建的临时目录下生成 `liup.exe`、官方插件和本地构建包 `liup-windows.zip`。脚本输出 ZIP 绝对路径，分发限制见[第三方说明](THIRD-PARTY.md)。在项目目录可以直接用源码插件调试。

```sh
cargo run --locked -- --plugin-dir ./plugins plugin list
cargo run --locked -- --plugin-dir ./plugins scan --provider npm
cargo run --locked -- --plugin-dir ./plugins web
```

插件目录按命令行 `--plugin-dir DIR`、环境变量 `LIUP_PLUGIN_DIR`、可执行文件旁的 `plugins/` 目录依次选择。分发时把 `liup` 或 `liup.exe` 与需要的插件目录放在一起。原生插件须在目标系统上可执行。请只选择可信的插件目录，插件继承当前账户权限和环境变量。

## 增加渠道

官方 Node 渠道插件默认导出一个实现 [SoftwareProvider 接口](sdk/node/provider.d.ts) 的类。每个插件目录包含清单和入口模块。例如，npm 的清单如下。

```json
{"id":"npm","kind":"provider","protocol":1,"runtime":"node","api":"node-provider-v2","entry":"plugin.mjs"}
```

实现 `getAvailability()` 和 `listInstalledSoftware()` 即可提供本地软件清单。支持查询新版时，再实现 `checkForUpdates(items)`。宿主创建类实例，只调用约定的方法，接收同步结果或 Promise。示例、v1 迁移说明和设计依据见 [Node 渠道插件开发指南](docs/node-provider.md)。

### 进程通信协议 v1

原生可执行插件省略 `runtime`。已有 Node 插件可以省略 `api` 继续使用标准输入输出。每个操作启动一次进程，stdin 写入一个 UTF-8 JSON 对象和换行后关闭，stdout 返回一个 JSON 对象。请求和响应各限 8 MiB，CLI 的只读插件操作限时 90 秒，安装操作等待包管理器结束。插件可用退出码 0 和 `{"error":"可展示的简短错误"}` 报告可预期的错误。请对错误文本脱敏，宿主不转发子进程 stderr。

| 操作 | 请求 | 成功响应示例 |
| --- | --- | --- |
| 探测 | `{"protocol":1,"operation":"probe"}` | `{"available":true,"detail":"npm 11"}` |
| 发现 | `{"protocol":1,"operation":"inventory"}` | `{"items":[{"id":"global/demo","name":"demo","installed":"1.0.0","scope":"global"}]}` |
| 检查 | `{"protocol":1,"operation":"check","items":[...]}`，items 为该插件刚刚返回的完整安装数组 | `{"results":[{"id":"global/demo","status":"update_available","candidate":"1.2.0"}]}` |
| 更新 | `{"protocol":1,"operation":"update","item":{...},"expectedCandidate":"1.2.0","mode":"exact"}` | `{"status":"completed"}`。支持此操作的进程插件在 probe 返回 `can_update:true`，在可执行的检查结果中返回 `updateAction`。 |

安装 ID 应在插件内稳定、唯一，并能区分不同安装范围的同名软件。`probe.available=false` 时宿主跳过该渠道；当前工具只支持列清单时返回 `available=true, can_check=false` 并在 `detail` 解释原因。省略 `can_check` 表示支持检查。

批量检查必须为每个输入 ID 返回一条结果。支持 `update_available`、`current`、`not_reported`、`unknown`，均可携带 `detail`。报告可更新时必须给出 `candidate`。插件负责按所属渠道的版本规则比较。宿主验证 ID 对应关系；查询失败后保留本轮已经取得的安装清单，标记版本状态未知。

## 接入 Web 或 GUI

前端可以是启动本地 Web 服务的程序，也可以是桌面程序。放入相同插件目录，使用独立 ID，将清单的 `kind` 设为 `frontend`。例如原生程序的清单如下，Windows 上入口应指向实际的可执行文件名。

```json
{"id":"desktop","kind":"frontend","protocol":1,"entry":"desktop.exe"}
```

用 `liup open desktop` 启动。需要向前端传参时使用 `liup open desktop -- ARG ...`。内置 Web 插件可直接通过 `liup web` 启动。宿主向前端提供下列环境变量。

- `LIUP_BIN` 为当前宿主的绝对路径。前端以参数数组调用它，如 `["plugin", "list", "--json"]`、`["scan", "--stream"]` 或 `["update", "--stdin"]`。
- `LIUP_PLUGIN_DIR` 为本次使用的插件目录，前端启动的宿主进程继承它。

通过 `plugin list --json` 和 `scan --json` 可获得版本化 JSON。扫描返回 `{protocol, providers, diagnostics}`，每个渠道有 `provider, status, detail, items`。退出码 0 表示操作完成（渠道可能明确报告 unavailable），2 表示仍有可读的结果但部分加载或检查失败，1 表示宿主无法完成请求。前端在扫描退出码 2 时也应解析 stdout。列表每一行由 `(provider, item.id)` 标识。同进程 Rust 应用也可以直接使用 `liup_core::Host::load`、`plugins` 和 `scan`。

需要逐步显示结果的前端可以调用 `scan --stream`。stdout 按行输出 JSON（NDJSON），每个事件独占一行。首行 `scan_started` 给出本轮渠道及顺序。每个渠道会发出 `provider_started`，读取清单后通过 `provider_inventory` 提供安装实例，最后用 `provider_finished` 返回该渠道的扫描报告。`scan_finished` 表示本轮正常结束，退出码 2 仍可能包含其他渠道的有效结果。

### 调用单项更新

前端从当前扫描结果取得用户所选的 `provider`、`id`、`installed`、`candidate` 和 `updateAction.mode`，启动 `liup update --stdin`，向标准输入写入一个 UTF-8 JSON 对象并关闭输入。下例使用虚构的安装 ID。

```json
{"provider":"example","id":"global/demo","expectedInstalled":"1.0.0","expectedCandidate":"1.2.0","mode":"exact"}
```

显式 `--stdin` 请求的 stderr 使用 `liup-phase:checking`、`liup-phase:updating` 和 `liup-phase:verifying` 报告阶段。stdout 最终返回 `{status, detail, installed?}`。退出码 0 对应 `updated`、`already_current` 或 `restart_required`。退出码 2 对应 `stale`、`failed`、`busy` 或 `unverified`，前端仍须解析结果。退出码 1 表示输入无效或宿主无法启动。当前用户的 LiUp 状态目录存放进程间更新锁。隔离测试可将 `LIUP_STATE_DIR` 设为临时绝对路径。

## 验证

```sh
cargo test --locked
cargo test --locked --release --features desktop --bin desktop  # Windows
node --test
```

集成测试会创建临时插件目录，启动独立前端进程并通过宿主查询安装清单和更新。npm 测试使用本地测试注册表验证一次真实的版本差异。后续渠道和扩展安排见 [核心开发规划](docs/core-plan.md)。

验证真实 npm 升级时，请将测试进程的 prefix、cache、logs-dir、配置、用户目录和 `LIUP_STATE_DIR` 都指向本次临时目录，只向本地测试注册表发布和安装测试包。对照现有环境时直接读取安装目录的 package.json，避免启动使用真实缓存的 npm 进程。npm 的 `logs-max=0` 会清理已有调试日志，测试须独立设置日志目录。
