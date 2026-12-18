# Code signing policy

## Windows 下载与验证

请从[鸿宝书发布页](https://github.com/MaoWuStudio/HBS/releases)下载对应版本的 Windows x64 安装包和同名 `.sha256` 文件。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256 -LiteralPath .\HongBaoShu-Setup-1.0.0.exe` 计算摘要，文件名应与实际版本一致。若摘要不符，请停止安装并通过[安全渠道](https://github.com/MaoWuStudio/HBS/security/advisories/new)报告。

首发安装包没有 Windows Authenticode 签名，系统可能显示“未知发布者”。同一发布页提供的摘要可帮助发现下载损坏，无法独立证明首次安装包的发布者身份。安装后，HBS 使用随包公钥验证 Ed25519 更新清单，并核对安装包的 SHA-512。更新前会复查当前渠道的版本。

## 发布责任

- [StarSkyChiba638](https://github.com/StarSkyChiba638) 和 [NovEt-Chan](https://github.com/NovEt-Chan) 负责提交和审查。合入外部贡献前，至少一位维护者审查改动。维护者可以直接推送日常改动。
- 两位维护者是发布批准人。启用 Windows 代码签名服务后，每次签名请求须由其中一位人工核对源码标签、构建记录、产物范围及版本并批准。参与签名的团队成员须为源码平台与签名服务启用多因素认证。
- 签名范围限于本项目维护的产物。保留上游文件的原始署名和许可，详见[第三方声明](https://github.com/MaoWuStudio/HBS/blob/main/third_party/THIRD-PARTY-NOTICES.md)。数据处理见[隐私说明](privacy.md)。

## Windows releases

Download HBS from [GitHub Releases](https://github.com/MaoWuStudio/HBS/releases). The initial Windows installer has no Authenticode signature. Windows may show an unknown publisher. A matching SHA-256 checksum alone cannot establish the publisher's identity. Installed clients verify Ed25519 update metadata and the installer's SHA-512 digest.

**Committers and reviewers** are [StarSkyChiba638](https://github.com/StarSkyChiba638) and [NovEt-Chan](https://github.com/NovEt-Chan). Either maintainer reviews external contributions before merge. Both maintainers serve as **release approvers**. Once Windows code signing is enabled, each signing request requires manual approval by one maintainer after checking the source tag, build, files and versions. The signing team must use MFA on the source hosting and signing platforms. See the [privacy policy](privacy.md).
