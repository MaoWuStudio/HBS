# Sharp / libvips Windows x64 来源与源码取得

本目录对应 HBS 当前使用的 `sharp@0.35.6`、`@img/sharp-win32-x64@0.35.6` 和 `libvips 8.18.8`，核对日期为 2026-11-30。原生包声明 `Apache-2.0 AND LGPL-3.0-or-later`；各被包含库仍分别适用自己的许可，见 [NOTICES](NOTICES.md)、[原包声明](README-sharp-win32-x64.md)及 `licenses/`。

## 固定来源及二进制对应关系

| 层级 | 固定来源 |
| --- | --- |
| Sharp JS / 原生 binding / Windows C++ wrapper | [sharp 0.35.6，7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7](https://github.com/lovell/sharp/tree/7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7)；[完整源码归档](https://codeload.github.com/lovell/sharp/tar.gz/7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7) |
| libvips npm 重打包 | [sharp-libvips 1.3.5，2f980c03e4bdb18da89c4761bfd9828d6b4dd158](https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158)；[完整 recipe 归档](https://codeload.github.com/lovell/sharp-libvips/tar.gz/2f980c03e4bdb18da89c4761bfd9828d6b4dd158) |
| Windows web-static 构建及补丁 | [build-win64-mxe v8.18.8，0b873b8e526fafc41840a4007c123213febf04ea](https://github.com/libvips/build-win64-mxe/tree/0b873b8e526fafc41840a4007c123213febf04ea)；[完整 recipe / patches 归档](https://codeload.github.com/libvips/build-win64-mxe/tar.gz/0b873b8e526fafc41840a4007c123213febf04ea) |
| MXE 基础 recipes | [ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f](https://github.com/kleisauke/mxe/tree/ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f)；[完整 recipe 归档](https://codeload.github.com/kleisauke/mxe/tar.gz/ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f) |

Sharp 的固定 [package.json](https://github.com/lovell/sharp/blob/7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7/package.json)选择 libvips npm 1.3.5；该 npm 版本的 gitHead 是上表的 sharp-libvips commit。其 [Windows 脚本](https://github.com/lovell/sharp-libvips/blob/2f980c03e4bdb18da89c4761bfd9828d6b4dd158/build/win.sh)读取固定版本、下载 `vips-dev-x64-web-8.18.8-static.zip`，并将 DLL 打包进 npm 产物。该脚本当时还从 main 取第三方摘要；本目录保留的是 HBS 实际原生包内的声明，不用今日 main 替代它。

HBS 实际 `libvips-42.dll`、官方 [x64 web-static ZIP](https://github.com/libvips/build-win64-mxe/releases/download/v8.18.8/vips-dev-x64-web-8.18.8-static.zip)及 `@img/sharp-libvips-win32-x64@1.3.5` 的该 DLL 完全相同，SHA256 为 `7179d5a0821f8633a47c1077b1a4609c0e6607d3bd98621b386c9742560a882c`。三方 `versions.json` 一致。Sharp 的 [binding.gyp](https://github.com/lovell/sharp/blob/7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7/src/binding.gyp)另外从 libvips C++ 源码构建 `libvips-cpp-8.18.8.dll`，用于 MSVC ABI；不能拿上游 ZIP 中不同的 C++ wrapper 代替这份来源。三个 HBS 原生文件的准确大小／SHA 均记录在 [source-lock.json](source-lock.json)。HBS 没有在本次许可收尾中修改或重编译它们。

## 取得对应的源码和修改

1. 打开 [source-lock.json](source-lock.json) 的 `components`，逐个下载 `url` 指向的源码归档，并校验 `expectedSha256`。该表覆盖原生包 `versions.json` 的 **28 个具名库**，包括 LGPL 库与其他被包含库。28 份归档均已实际下载，SHA256 与固定 recipes 的 checksum 相符。`libexif 0.6.26` 必须使用清单中的 release `.tar.xz`；相同 tag 的 GitHub 自动源码包字节不同。
2. 下载上表的完整 build-win64-mxe、MXE 和 sharp-libvips recipes 归档。构建补丁、静态／web 配置和打包调整在这些固定源码中；不能只取各库未修改的官方 tarball。每个库的 `recipeUrl` 给出对应 recipe，build-win64-mxe 的 `build/overrides.mk`、`build/patches/`、所选 `build/plugins/` 也应保留。
3. librsvg 的源码归档内含 Cargo.lock，但不带 vendor。这里另保留 [该 Cargo.lock](librsvg-Cargo.lock) 和 [rust-source-lock.json](rust-source-lock.json)：352 个 registry crate 均提供准确版本、下载 URL、checksum，并且均实际下载并按 Cargo.lock 校验成功。这个清单包含可选／构建／测试依赖，是源码锁的全集，不能当作实际编入 Windows DLL 的 feature 清单。源档仍保留各文件自己的许可。
4. libvips 内置的 libnsgif 随 libvips 8.18.8 源码一同取得；其独立版权／MIT 声明见 `licenses/vips/libvips/foreign/libnsgif/COPYING`。Sharp binding 和 C++ wrapper 源码使用第一行的 Sharp 完整源码与所选 libvips 源码／headers。

Windows libvips 的上游 recipe 以 Linux OCI 容器交叉编译；其 `build.sh --help` 和 `container/` 描述工具链、目标及构建过程。固定 release 的默认 web 变体禁用 Poppler、FFTW 等 all 变体功能。本次比对的是 web-static 的 DLL，不将可选 all/HEVC 变体的额外 GPL 库列为 HBS 已包含内容。

build-win64-mxe 的基础 Dockerfile 使用名为 `llvm-mingw-20261105` 的 MXE 分支。本清单把核对时的 recipes 固定为上表 MXE commit，并确认其与覆盖清单中的库版本、源码 checksum 相符；这不是捕获了上游 CI 容器构建回执的声明。复建时应固定该 revision，不能跟随分支／latest 自动升级后仍声称是同一源码。

## 已验证范围与发布交付

本目录提供已验证可取得的精确源码及补丁／构建路线和原许可材料。归档下载与 hash 核对不等于完成了位级相同的复建，或证明整个静态工具链 runtime 的源码／notice 闭包已经审完。Rust 锁中的 11 个 crate 没有根目录法律文件，已在 `rust-source-lock.json` 的 `withoutRootLegalFile` 如实列出；其声明许可和准确源档仍可取得，不能由本说明补造权利或版权归属。

HBS 构建配置会对 Sharp / @img 使用 asarUnpack。最终发行包中能否替换 ABI 兼容的 LGPL DLL、实际路径、需要的重链接／构建材料，以及选择的对应源码交付方式和持续可用性，还须在发布物上验收。当前说明不阻止 LGPL 允许的库修改及为调试这种修改而进行的逆向工程，也不扩张 HBS 对其他第三方材料的授权。

发布者须让接收者实际取得所需许可、通知和对应源码／合理取得说明；仅有第三方网址不替代发布者自身的履约责任。若归档来源或所交付二进制变化，应更新这里的版本、hash、材料和验收结果。这里没有承诺尚未建立的长期书面源码提供服务。
