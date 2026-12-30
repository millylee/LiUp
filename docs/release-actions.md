# Windows x64 发布与验收

Windows CI 在每次分支推送、PR 和手动运行时使用 GitHub 托管的 Windows x64。发布打包工作流在新稳定标签推送时校验事件中的标签、当前远端标签对象、实际提交、Cargo.toml 和 Cargo.lock 版本，以及该提交是否在远端 main 的历史中。轻量与附注标签均须通过。默认分支上的独立草稿工作流再次核对来源，拒绝重跑和重用现有草稿或正式版。若中断后已留下草稿，维护者应先查看草稿和运行记录，再决定如何处理。

## 演练、下载和复核

1. 在 GitHub Actions 手动从 main 运行 **Windows release build**。演练执行同一套源码归档、Windows 打包、校验和安装测试。检查完毕后下载 `release-input-1`。草稿工作流的两个 job 都会跳过。
2. 核对运行页的提交、事件和运行次数。下载到空目录，从可信源码检出运行 `node scripts/release-files.mjs verify <下载目录>`。命令核对精确文件集合、版本、两套归档逐文件摘要、安装器内嵌 ZIP 与尾部摘要、未签名载荷和草稿输入。用 `Get-FileHash -Algorithm SHA256` 独立核对 `SHA256SUMS.txt`、`draft-input.json` 中的摘要，以及自己下载的每一份文件。
3. 查看归档中的 LICENSE、THIRD-PARTY.md、THIRD-PARTY.txt、补充许可索引及截图。对照[分发说明](../THIRD-PARTY.md)核对链接范围、素材授权和所需署名。包内不分发 VC 运行库。确认截图、示例和输出无私有信息。自动扫描覆盖常见路径和凭据模式，截图和材料授权仍由维护者核验。

## 更新首次安装固定摘要

现有 v0.2.1 标签、安装脚本、固定命令和发行资产继续可用。准备新版本时，先在 main 更新 Cargo.toml、Cargo.lock 及所有随 Windows 包分发的内容，再完成一次 main 演练。随后只修改 `install.ps1` 与 `INSTALL.md` 中的版本、可信 URL、安装器长度和摘要。根据下载的候选安装器填入脚本的 `$size` 与小写 `$sha`，再把脚本 UTF-8 文本的 SHA256 固定到 INSTALL.md 命令中。保留脚本的下载、大小、摘要和签名流程原样。

~~~powershell
$setup = Get-Item -LiteralPath ./liup-windows-x64-setup.exe
$setup.Length
(Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$script = [IO.File]::ReadAllText((Resolve-Path -LiteralPath ./install.ps1))
[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($script)))
~~~

`install.ps1` 和 `INSTALL.md` 都进源码 ZIP，但不进 Windows 包或安装器。更新固定摘要后再跑一次 main 演练。核对安装器与上一次逐字节一致，再使用该 main 提交作为新稳定标签的来源。若 Runner 镜像或工具链升级导致摘要变化，先按最新演练重新确认候选与固定值。标签打包会校验实际安装器和源归档中的固定值，摘要不同即停止。维护者应保留旧标签，待新版正式发行且原始脚本下载复核通过后，再向用户提供新命令。

## 离线签名并完成发行

1. 从稳定标签构建运行下载并复核产物。草稿仅附安装器、绿色包、源码 ZIP、两份 CSV 和初版 SHA256SUMS.txt。`draft-input.json` 和 `update-payload.json` 保留在 Actions 产物里。核对草稿的标签、构建运行链接、六个文件和摘要。等草稿 job 完成后再操作草稿。
2. 在获授权的离线签名机上，由维护者的现有签名流程读取已核对的 `update-payload.json`，只添加符合发行期限的 `expires` Unix 毫秒字段，然后对最终内层 JSON 的 UTF-8 原字节做 Ed25519 签名。外层 JSON 的 `payload` 和 `signature` 分别装入原字节与签名的标准 Base64。把 `liup-windows-x64.json` 带回验收目录。正式私钥始终留在原签名机，GitHub Actions 无需签名材料。[签名格式](windows.md)。
3. 将签名文件放入已复核的下载目录，从可信源码运行 `node scripts/release-files.mjs seal <下载目录>`。脚本用现有内置公钥验签，核对有效期、安装器、载荷字段及所有归档，更新 SHA256SUMS.txt 以包含签名文件。执行 `node scripts/release-files.mjs verify-final <下载目录>` 再核对一遍。签名只覆盖更新载荷，程序仍按现行方式分发。
4. 由维护者在同一草稿中上传签名清单并用最终校验表替换初版。下载草稿资产重新检查每个 SHA256 以及签名，然后手动审阅并正式发布。发布后从正式版本页复核每个下载资产，并从该标签取得 `install.ps1` 校验文档中的固定摘要，再对外切换首次安装说明。
