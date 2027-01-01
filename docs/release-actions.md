# Windows x64 发布与验收

Windows CI 在每次分支推送、PR 和手动运行时使用 GitHub 托管的 Windows x64。发布打包工作流在新稳定标签推送时校验事件中的标签、当前远端标签对象、实际提交、Cargo.toml 和 Cargo.lock 版本，以及该提交是否在远端 main 的历史中。轻量与附注标签均须通过。默认分支上的独立草稿工作流再次核对来源，拒绝重跑和重用现有草稿或正式版。若中断后已留下草稿，维护者应先查看草稿和运行记录，再决定如何处理。

## 演练、下载和复核

1. 在 GitHub Actions 手动从 main 运行 **Windows release build**。演练执行同一套源码归档、Windows 打包、校验和安装测试。检查完毕后下载 `release-input-1`。草稿工作流的两个 job 都会跳过。
2. 核对运行页的提交、事件和运行次数。下载到空目录，从可信源码检出运行 `node scripts/release-files.mjs verify <下载目录>`。命令核对精确文件集合、版本、两套归档逐文件摘要、安装器内嵌 ZIP 与尾部摘要、未签名载荷和草稿输入。用 `Get-FileHash -Algorithm SHA256` 独立核对 `SHA256SUMS.txt`、`draft-input.json` 中的摘要，以及自己下载的每一份文件。
3. 查看归档中的 LICENSE、THIRD-PARTY.md、THIRD-PARTY.txt、补充许可索引及截图。对照[分发说明](../THIRD-PARTY.md)核对链接范围、素材授权和所需署名。包内不分发 VC 运行库。确认截图、示例和输出无私有信息。自动扫描覆盖常见路径和凭据模式，截图和材料授权仍由维护者核验。

## 固定待发行的安装器

1. 在 main 更新 Cargo.toml、Cargo.lock 及随 Windows 包分发的内容，移除上次发行的 `windows/release-pin.json`，再运行一次 main 演练。此时 main 的 `install.ps1`、`INSTALL.md` 和对外下载链接继续指向已发布版。
2. 下载演练产物，核对构建的 main 提交和来源，再运行 `node scripts/release-files.mjs candidate-pin <下载目录>`。命令重验产物后输出安装器版本、字节数和 SHA256。把输出保存为 `windows/release-pin.json` 并提交到 main。它和两个首次安装文件都仅进入源码 ZIP。
3. 从含这个固定值的 main 再做一次演练。固定值和安装器逐字段匹配后，用这次成功的 main 提交作为新稳定标签的来源。标签打包和草稿 job 分别重验固定值。若 Runner 或工具链变化导致字节不同，停止并重新核验候选。

## 离线签名并完成发行

1. 从稳定标签构建运行下载并复核产物。草稿仅附安装器、绿色包、源码 ZIP、两份 CSV 和初版 SHA256SUMS.txt。`draft-input.json` 和 `update-payload.json` 保留在 Actions 产物里。核对草稿的标签、构建运行链接、六个文件和摘要。等草稿 job 完成后再操作草稿。
2. 在获授权的离线签名机上，由维护者的现有签名流程读取已核对的 `update-payload.json`，只添加符合发行期限的 `expires` Unix 毫秒字段，然后对最终内层 JSON 的 UTF-8 原字节做 Ed25519 签名。外层 JSON 的 `payload` 和 `signature` 分别装入原字节与签名的标准 Base64。把 `liup-windows-x64.json` 带回验收目录。正式私钥始终留在原签名机，GitHub Actions 无需签名材料。[签名格式](windows.md)。
3. 将签名文件放入已复核的下载目录，从可信源码运行 `node scripts/release-files.mjs seal <下载目录>`。脚本用现有内置公钥验签，核对有效期、安装器、载荷字段及所有归档，更新 SHA256SUMS.txt 以包含签名文件。执行 `node scripts/release-files.mjs verify-final <下载目录>` 再核对一遍。签名只覆盖更新载荷，程序仍按现行方式分发。
4. 由维护者在同一草稿中上传签名清单并用最终校验表替换初版。下载草稿资产重新检查每个 SHA256 以及签名，然后手动审阅并正式发布。发布后从正式版本页复核每个下载资产。

## 切换已发布的首次安装入口

1. 新版已正式发布且下载、签名清单和 SHA256 都核对通过后，才更新 main 的 `install.ps1` 中的版本、可信 URL、安装器字节数及小写 SHA256。用下载的正式安装器检查脚本里的固定值。先单独提交脚本，原文档仍可从旧标签或旧提交下载以前的固定脚本。
2. 使用该脚本提交的完整 SHA 作为 `INSTALL.md` 中 raw URL 的 ref。下载这个不可变 URL，核对脚本 UTF-8 文本 SHA256，写入文档命令，同时更新文档里的版本、大小和安装器摘要。用正式资产再跑一次 `scripts/test-bootstrap.ps1 -Setup <安装器>`（省略候选模式），核对新命令及固定校验，再提交文档和对外下载链接。
3. 保留先前已使用的标签、脚本提交及发行资产。新版标签里的首次安装说明仍是其构建时有效的已发布入口，最新版说明由 main 持续维护。
