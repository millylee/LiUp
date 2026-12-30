# 源码与 Windows 包的第三方材料

## 源码范围

LiUp 自有代码沿用 [BSD 2-Clause](LICENSE)。再分发源码时须保留原版权声明、许可条件和免责声明。鲤鱼图形、字标与应用图标来自 LiUp 项目提供的 SVG 与 ICO 素材。文档截图来自 LiUp 的演示数据。仓库不含字体文件。

Cargo.toml 和 Cargo.lock 声明依赖及锁定版本，仓库不含第三方 crate 的实现或编译产物。为生成分发声明，[许可索引](scripts/licenses/index.json) 记录了另附的许可原文、标准文本及来源。这些材料保留各自的许可与署名。

## Windows 二进制再分发

随包文档或其他材料须重现 LiUp 的原版权声明、许可条件和免责声明，并根据实际包含的第三方代码附带所需许可与声明。**分发二进制前需核对最终链接范围、运行库和下列待确认的署名。** 本说明记录工程证据，未作法律审查。

## 生成方式

Rust 标准库按实际工具链附带 COPYRIGHT-library.html 原文和 MIT、Apache 2.0 文本，见 THIRD-PARTY.txt 末尾。构建需要 MSVC、Windows SDK 与着色器编译器，包中不提供这些工具。图标、字标和截图沿用仓库素材，仓库不含独立的素材授权书，发布者仍须确认素材使用权。

安装器内嵌原样 Windows ZIP，使用同一份许可材料。安装器还直接使用 anyhow、semver、sha2 和 zip 0.6.6，均附 crate 许可。Windows 导入表包含 VCRUNTIME140.dll 和 UCRT API，运行库由用户系统提供。包内没有 Microsoft 运行库 DLL 或其再发行安装器，未核验将其捆绑再分发的授权。

Windows ZIP 中的 THIRD-PARTY.txt 由源码 scripts/notices.ps1 在打包时生成。按 Cargo.lock 和 Windows x64 MSVC 的 desktop 元数据列出 545 个第三方 crate，含构建、宏和测试依赖。索引含版本、许可表达式、crate 与仓库地址、Cargo 作者字段、正文来源和编号，原始文件 SHA256 相同的正文复用编号。作者字段可能为空，不能直接当作版权声明。完整链接范围仍需结合最终二进制复核。

- CLI 和核心使用 clap、serde、serde_json、unicode-width、command-group 等。桌面使用 GPUI 0.2.2、gpui-component 0.5.1、async-channel、resvg、image 等。Windows 构建使用 tauri-winres。Web 和渠道脚本使用 Node 内建模块。未捆绑 Rust 工具链、Node、浏览器、PowerShell、包管理器或厂商更新脚本。
- 515 个包直接收录 crate 根目录的许可类文件，包含部分仅有署名及链接的声明。下列 30 个包另行补充。源码 scripts/licenses/index.json 按包名和锁定版本记录来源 URL、正文文件、嵌套路径和 SHA256。脚本校验补充材料并拒绝缺少正文引用或已过期的映射。升级依赖后须重查嵌套材料、源文件头和实际使用范围。自动收集不能保证声明完全。
- 下述范围按 Windows desktop 依赖图保守收录。blade-macros、dtor-proc-macro、profiling-procmacros、rust-i18n-macro、stacksafe-macro 为编译期宏。其他依赖和宏生成的代码具体保留情况受特性、条件编译和链接优化影响。

## 缺少根目录正文的 30 项

1. 根据 crate 内 .cargo_vcs_info.json 的提交取对应上游文件，共 23 项。blade-graphics、blade-macros、blade-util，dtor 与 dtor-proc-macro，gpu-alloc、gpu-alloc-ash、gpu-alloc-types，lyon、lyon_algorithms、lyon_geom、lyon_path、lyon_tessellation，naga，profiling 与 profiling-procmacros，spirv，stacksafe 与 stacksafe-macro，svg_fmt，taffy，tree-sitter 和 tree-sitter-json。逐版本 URL 和原文见索引。保留上游署名及简短的 Apache 声明，附[完整 Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0.txt)。svg_fmt 上游仅找到 MIT 正文，双许可声明以 crate 为准。
2. rust-i18n-macro、rust-i18n-support 3.1.5 的记录提交 a6b110e5 未能取得 LICENSE。采用[同版本标签](https://github.com/longbridge/rust-i18n/tree/5624dcb1dd62c9b1a8eae5e9a10b957fd5932ff1)的 Longbridge MIT 文件，与 [rust-i18n 3.1.5 主包](https://docs.rs/crate/rust-i18n/3.1.5/source/LICENSE)中的原文逐字节一致。两个子包内的全部 9 个 Rust 源文件和两份 Cargo.toml.orig 均与该标签下对应源码及 Cargo.toml 一致。此比对仅覆盖已发布子包中的上述文件。
3. hexf-parse 0.2.1 与 workspace-hack 0.1.0 按各自 Cargo.toml 的 CC0-1.0 声明附[标准文本](https://creativecommons.org/publicdomain/zero/1.0/legalcode.txt)。后者为仅有占位库的依赖，未附提交标识。mac 0.1.1 的[对应标签](https://github.com/reem/rust-mac/tree/0.1.1)和 crate 无独立许可文件，清单与 README 声明 MIT/Apache-2.0，附两份标准文本。
4. convert_case 0.4.0 的[记录提交](https://github.com/rutrum/convert-case/tree/300d9eef9e8c970e15f324afbc3df8b6a4ebbf71)没有许可文件，清单声明 MIT。Windows x64 的 cargo tree -i convert_case 只有 derive_more 0.99.20 这一条过程宏依赖。该宏在构建主机执行，未随包提供宏库或 convert_case 源码。保留清单作者和 [SPDX MIT 模板](https://raw.githubusercontent.com/spdx/license-list-data/v3.26.0/text/MIT.txt)，不套用其他版本的版权年份。若另行分发该库或其代码，须重新核对署名。
5. seahash 4.1.0 的[清单](https://docs.rs/crate/seahash/4.1.0/source/Cargo.toml)声明 MIT。GPUI 0.2.2 的 Windows 剪贴板读写调用 ClipboardString::text_hash，按桌面程序实际包含处理。上游记录提交 94b632ae 的 LICENSE 未能取得。[Debian 同版本源码描述](https://deb.debian.org/debian/pool/main/r/rust-seahash/rust-seahash_4.1.0-1.dsc)中的原始归档 SHA256 与 Cargo.lock 一致。采用其 [debian/copyright](https://deb.debian.org/debian/pool/main/r/rust-seahash/rust-seahash_4.1.0-1.debian.tar.xz) 对上游文件的署名及 MIT 条款，省略联系地址和 Debian 打包文件条目。署名来源为 Debian，未经上游另行确认。

## 八个包的嵌套材料

- 按可能进入程序的组件收录 regex-syntax 的 Unicode 表、tree-sitter 的 ICU/Unicode、ring 的 fiat 和 once_cell 两份许可、tracing-core 的 spin。rustybuzz 的 Microsoft USE 生成材料也保留声明，未随包提供生成脚本。
- fontdb 测试字体、markup5ever_rcdom 的 HTML/XML 测试集和 funcparserlib 辅助工具、tiff 测试图片的声明单独标记为测试来源。两个 ZIP 都未附这些测试资源。收录声明不表示 LiUp 自身或其他组件采用其许可。
