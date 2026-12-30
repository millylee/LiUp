# 编写 Node 软件检测插件

在 `plugin.json` 中指定 `api: "node-provider-v2"`，在入口模块默认导出一个类。宿主会用零个参数创建实例。JavaScript 作者可以直接写类，TypeScript 作者可以用 `implements SoftwareProvider` 检查签名，构建时输出 JavaScript。类型声明随发行包提供。[SoftwareProvider 接口](../sdk/node/provider.d.ts)

| 公开方法 | 必需 | 返回值与作用 |
| --- | --- | --- |
| `getAvailability()` | 是 | 返回 `{available, detail}`，说明当前机器能否使用该渠道及原因。 |
| `listInstalledSoftware()` | 是 | 返回安装记录数组。每项含稳定的 `id`、软件名 `name`、本地版本 `installed` 和安装范围 `scope`。 |
| `checkForUpdates(items)` | 否 | 为每条输入记录返回一个更新判断。若省略该方法，LiUp 仍列出安装记录，并将更新状态标为未知。 |
| `updateSoftware({item, expectedCandidate, mode})` | 否 | 通过本渠道更新选定的一份安装，返回执行结果。 |

这些方法都支持同步返回值和 Promise。若插件实现了更新查询，但本机包管理器版本较旧，可在 `getAvailability()` 返回 `canCheckForUpdates: false`，并在 `detail` 解释原因。宿主随后跳过更新查询。一次操作对应一个子进程和一个新实例，类字段的生命周期只覆盖这一次调用。

## 一个可运行的例子

在 `plugins/node-local/` 创建 `plugin.json`。这个插件只读取本地 Node.js 的版本。

```json
{"id":"node-local","protocol":1,"kind":"provider","runtime":"node","api":"node-provider-v2","entry":"plugin.mjs"}
```

同目录创建 `plugin.mjs`。

```js
/** @typedef {import('../../sdk/node/provider.js').SoftwareProvider} SoftwareProvider */

/** @implements {SoftwareProvider} */
export default class NodeLocalProvider {
  getAvailability() {
    return { available: true, detail: '仅读取本机 Node.js 版本' };
  }

  listInstalledSoftware() {
    return [{
      id: process.execPath,
      name: 'Node.js',
      installed: process.versions.node,
      scope: process.execPath,
    }];
  }
}
```

在 Windows 发行包目录运行 `.\liup.exe scan --provider node-local` 查看结果。加 `--json` 可取得包含安装路径、版本和状态的完整记录。从源码运行时用 `cargo run -- --plugin-dir ./plugins scan --provider node-local --json`。

## 增加更新检查

在同一个类里添加 `checkForUpdates(items)`。每个输入 ID 对应一条输出。例如，源确认 `1.0.0` 可更新到 `1.2.0` 时，返回 `{id, status: 'update_available', candidate: '1.2.0'}`。其余状态为 `current`、`not_reported` 和 `unknown`。扫描只查询版本。官方 npm 插件演示了怎样批量调用包管理器和解释候选版本。[npm 插件](../plugins/npm/plugin.mjs)

官方入口模块仅导出默认类。命令执行器和路径解析可留在模块内，需要实例状态的成员可用 JavaScript 的 `#` 私有字段或方法。测试可导入同一个类，通过可选构造参数传入测试用的环境或命令执行器。宿主根据固定操作表分派调用，即使第三方类额外定义了公开方法，前端也无法通过 LiUp 请求调用它。插件进程仍具有运行账户的系统权限。

## 错误与兼容性

### 允许单项更新

插件可以只提供检测。要让一项安装显示更新按钮，实现 `updateSoftware`，并在该项的 `checkForUpdates` 结果中提供 `updateAction`。

| 检查结果中的字段 | 界面行为 |
| --- | --- |
| `updateAction: {mode: 'exact'}` | 显示「更新到 1.2.0」。渠道执行时须指定返回的候选版本。 |
| `updateAction: {mode: 'latest'}` | 显示「更新到渠道最新版」。渠道可在安装期间刷新源，宿主最终展示实际版本。 |
| `updateAction: {reason: '此包已锁定'}` | 展示原因。保留原有版本检测结果。 |

宿主仅为 `update_available` 且带有完整候选版本的条目开放执行。点击后，宿主从当前渠道重新取得安装记录，并将这份 `item`、复核后的候选版本 `expectedCandidate` 和操作模式 `mode` 传给插件。插件须检查命令能唯一定位该实例及其来源，尊重锁定和安装范围。运行渠道命令时请分开传递程序和参数。

`updateSoftware` 返回 `{status, detail?}`。操作结束后可返回 `completed`，宿主会再读取本地版本。已达到目标时可返回 `already_current`，安装状态已变化时返回 `stale`，需重启时返回 `restart_required`。已知失败用 `failed`，安装器返回的结果无法核实时用 `unverified`。`detail` 应适合直接显示给用户。退出码、重启语义和源解析均由插件解释。宿主会对同一用户的更新任务加锁，扫描和核对仍沿用各自的超时。

### 兼容已有插件

缺少必需方法、可选方法类型错误或声明的能力与实际方法冲突时，该渠道会返回诊断。宿主也会检查安装 ID 唯一性和更新结果完整性。要向用户展示可处理的渠道错误，可以抛出 `name` 为 `ProviderError` 的 Error，消息须脱敏。其他未处理异常统一显示为 `Provider operation failed`。

`api` 选择 Node 作者接口，`protocol` 选择进程消息格式。此版本的宿主支持以下三种入口。

| 清单 | 宿主如何调用 |
| --- | --- |
| `api: "node-provider-v2"` | 创建默认导出的类，调用上表中对应的方法。需要包含 v2 运行器的 LiUp。 |
| `api: "node-provider-v1"` | 读取默认导出的对象，调用原有的 `probe`、`inventory`、`check`。 |
| 省略 `api` | 执行入口程序，按原有标准输入输出协议通信。 |

将 v1 插件迁到 v2 时，更新清单，把默认导出改为类，并按表中的顺序重命名三个方法。如果旧 `check` 只是占位，直接删掉即可。v1 的能力字段 `can_check` 在 v2 作者接口中写作 `canCheckForUpdates`。前端和原生插件使用的进程协议仍为 v1。

## 设计依据

- webpack 的官方例子用普通类提供约定方法，VS Code 的树视图插件用类实现 Provider 接口。LiUp 同样采用类组织实现，用类型接口描述能力。宿主已经集中处理协议、超时和错误，作者无需安装共享基类。[webpack 插件指南](https://webpack.js.org/contribute/writing-a-plugin/) · [VS Code Tree View API](https://code.visualstudio.com/api/extension-guides/tree-view#tree-data-provider)
- `getAvailability` 返回带原因的记录，`listInstalledSoftware` 明确列举的对象，`checkForUpdates` 沿用更新工具里常见的动作名称。LiUp 使用单独的 `updateSoftware` 执行安装。[Electron autoUpdater](https://www.electronjs.org/docs/latest/api/auto-updater#autoupdatercheckforupdates)
- TypeScript 的 `implements` 在编译期检查实例形状。LiUp 还在运行时检查必需方法，并把进程消息映射到允许调用的方法，纯 JavaScript 插件也适用。[TypeScript 类与接口](https://www.typescriptlang.org/docs/handbook/2/classes.html#implements-clauses)
