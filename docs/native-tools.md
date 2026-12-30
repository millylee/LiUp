# 跟踪脚本安装的软件

`native` 是随 LiUp 分发的渠道插件。用 `liup scan --provider native` 检查已安装的软件，或在 Web 的「脚本安装」渠道查看结果。它根据厂商的安装目录、启动文件和版本记录识别本机实例。仅有一个同名 PATH 命令不足以确认安装来源。

| 工具 | 如何检查和更新 |
| --- | --- |
| Codex CLI（`codex`） | 识别脚本管理的安装，按当前平台核对官方放出的版本和安装资产。用 `liup update codex --provider native` 重新运行官方安装脚本。[Windows 脚本](https://chatgpt.com/codex/install.ps1) · [macOS / Linux 脚本](https://chatgpt.com/codex/install.sh) |
| Claude Code（`claude`） | 识别本机正在使用的原生版本，按用户的 `latest` 或 `stable` 渠道检查。用 `liup update claude --provider native` 将同一渠道传给官方安装脚本。检测到受管的更新策略或无法确认渠道时保留相应说明。[Windows 脚本](https://claude.ai/install.ps1) · [macOS / Linux 脚本](https://claude.ai/install.sh) · [发布渠道](https://code.claude.com/docs/en/setup#configure-release-channel) |
| Antigravity CLI（`agy`） | 检查默认安装位置，查询与平台匹配的官方更新清单。Google 的安装脚本发现已有 `agy` 时会直接退出，因此 LiUp 只显示可用版本。需要立即升级时使用厂商提供的 `agy update`。[Windows 脚本](https://antigravity.google/cli/install.ps1) · [macOS / Linux 脚本](https://antigravity.google/cli/install.sh) · [手动更新](https://antigravity.google/docs/cli/commands/changelog/) |

安装动作会以当前账户权限下载并执行厂商脚本。LiUp 要求下载地址及其重定向全程使用 HTTPS。它先将完整脚本写到临时目录，再交给指定的解释器，结束后清理临时文件并重新读取安装版本。

## 添加一款工具

将一个 UTF-8 JSON 文件放入当前用户的规则目录，然后重新扫描。每个文件声明一款软件，可以只写实际支持的平台。只添加自己信任的规则，确认厂商脚本会更新同一安装目录。若修改了脚本地址、参数或安装路径，请在新扫描结果中选择更新。

| 系统 | 默认规则目录 |
| --- | --- |
| Windows | `%APPDATA%\liup\rules.d\` |
| macOS、Linux | `$XDG_CONFIG_HOME/liup/rules.d/`，未设置 `XDG_CONFIG_HOME` 时为 `~/.config/liup/rules.d/` |

可以设置 `LIUP_NATIVE_RULES_DIR` 指向自己的规则目录。使用桌面或 Web 时，在启动对应前端的环境中设置该变量。规则 ID 须唯一，包括内置的 `codex`、`claude`、`antigravity`。跟踪新工具无需重新编译或修改 LiUp。

下面用虚构的 Example CLI 展示一份跨平台规则。假设厂商脚本在安装根目录下写入 `bin/`、`VERSION` 和 `installer.json`，其中 `VERSION` 包含一行版本号，例如 `1.2.3`。将示例中的地址、路径和字段换成厂商实际提供的值。

```json
{
  "schema": 1,
  "id": "example-cli",
  "name": "example",
  "platforms": {
    "win32": {
      "root": "${LOCALAPPDATA}/example-cli",
      "executable": "bin/example.exe",
      "markers": ["installer.json"],
      "versionFile": "VERSION",
      "installer": {
        "runner": "powershell",
        "url": "https://example.org/cli/install.ps1"
      }
    },
    "linux": {
      "root": "~/.local/share/example-cli",
      "executable": "bin/example",
      "markers": ["installer.json"],
      "versionFile": "VERSION",
      "installer": {
        "runner": "sh",
        "url": "https://example.org/cli/install.sh"
      }
    },
    "darwin": {
      "root": "~/.local/share/example-cli",
      "executable": "bin/example",
      "markers": ["installer.json"],
      "versionFile": "VERSION",
      "installer": {
        "runner": "sh",
        "url": "https://example.org/cli/install.sh"
      }
    }
  },
  "release": {
    "url": "https://example.org/cli/latest.json",
    "field": "tag_name",
    "prefix": "v"
  }
}
```

如果该地址返回 `{"tag_name":"v1.3.0"}`，检查结果会显示 `1.2.3 → 1.3.0`。用 `liup update example --provider native` 更新对应的安装。首次配置时可以省略 `installer`，先核对 `liup scan --provider native --json` 中的名称、路径和版本。

## 字段

| 字段 | 用途 |
| --- | --- |
| `schema`、`id`、`name` | 规则格式为 `1`。`id` 以小写字母开头，只含小写字母、数字及连字符，最多 64 位。`name` 是列表和 `liup update` 使用的软件名。 |
| `platforms` | Windows 为 `win32`、macOS 为 `darwin`、Linux 为 `linux`。 |
| `root`、`executable`、`markers` | `root` 指向绝对安装根目录，可使用 `~/`、`${HOME}` 或 Windows 的 `${LOCALAPPDATA}`。`executable` 和可选的 `markers` 是相对根目录的文件路径。选择厂商安装记录作为标记，有助于确认该实例确实由此脚本管理。 |
| `versionFile`、`versionField` | 相对根目录的文本文件写有本地版本。若为 JSON，使用 `versionField` 指定版本字段。 |
| `versionArgs`、`versionPrefix` | 无版本文件时，可用 `["--version"]` 或 `["-V"]` 代替 `versionFile`。此模式必须提供至少一个 `markers`，并确认该版本命令可以安全地在扫描时运行。若输出为 `example 1.2.3`，设置 `"versionPrefix":"example "`。 |
| `release.url`、`field`、`prefix` | 指定返回版本文本或 JSON 的 HTTPS 地址。对于 JSON 指定版本字段，例如 `tag_name` 或 `release.version`。可用 `prefix` 去除固定的标签前缀，再以 SemVer 比较版本。 |
| `installer` | 可选。Windows 使用 `powershell`，macOS / Linux 使用 `sh` 或 `bash`。选择厂商明确支持重复执行升级的 HTTPS 脚本。`args` 逐项传参，`env` 可将厂商支持的安装路径变量设为 `{root}`。 |

对于使用多份安装记录、需识别活动二进制文件或需按策略选择发布渠道的软件，可在独立渠道插件中实现识别和更新逻辑。[Node 渠道插件开发指南](node-provider.md)
