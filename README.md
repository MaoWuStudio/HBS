<div align="center">
  <a href="https://maowu.studio">
    <img src="public/brand/hongbaoshu-app-icon.png" alt="鸿宝书 HBS" width="80">
  </a>
  <h1>鸿宝书（HBS）</h1>
  <p>运行在你自己电脑上的开源、免费 AI 工作台与 Agent Harness。</p>
  <p>
    <a href="LICENSE"><img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-B0542F?style=flat-square"></a>
    <a href="https://maowu.studio/hongbaoshu.html#download"><img alt="Platform: Windows & Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-211F1C?style=flat-square"></a>
    <a href="https://discord.gg/bfBDuAcdR"><img alt="Discord" src="https://img.shields.io/badge/chat-Discord-5865F2?style=flat-square"></a>
  </p>
  <p>
    <b>简体中文</b> ·
    <a href="README.en.md">English</a> ·
    <a href="#hbs-sdk">HBS SDK</a> ·
    <a href="https://maowu.studio">官网与在线体验</a> ·
    <a href="https://maowu.studio/docs.html">使用手册</a> ·
    <a href="https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace">插件市场</a> ·
    <a href="https://github.com/MaoWuStudio/HBS/discussions">Discussions</a>
  </p>
</div>

[![鸿宝书桌面工作台](.github/assets/workbench-preview.png)](https://maowu.studio/#demo)

---

### 特性

- **自研 Agent Harness 运行时** — 桌面端、后台任务与 Linux Headless（如 Terminal-Bench 评测）共用零外部运行时依赖的 [Harness Core](packages/harness-core/README.zh-CN.md)，内置并行/串行工具调度、按需工具目录与脚本编排、双估算器上下文压缩、转向插话（Steering）及中断会话恢复。
- **原生协议直连，自带密钥** — 桌面端在 [AI 协议包](packages/ai/README.zh-CN.md)基础上接入 OpenAI Responses、Anthropic Messages、Gemini（Interactions / GenerateContent）与 Vertex AI 等原生协议，内置 DeepSeek、通义、Kimi、智谱、MiniMax、xAI 与本机 Ollama 等 14 家预设及任意兼容端点，支持多密钥故障切换与会话缓存粘性。
- **原生沙箱与受控执行** — 读写文件、执行终端、操作内置浏览器与桌面窗口（Windows UI Automation / Linux AT-SPI & Wayland Portal，检测到你移动鼠标即自动停手），由「请求批准 / 帮我批准 / 完全访问」三档权限及 Windows 命令 Broker / Linux Bubblewrap 原生沙箱隔离保护。
- **双模协作与多工作面** — 支持规划审查模型与执行模型分工、并行子智能体与长任务编排；随包集成浏览器（含本地离线网页翻译）、终端、Diff、Office 与个人秘书工作面。
- **开放插件生态与本地优先** — 内置[官方插件市场](https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace)，兼容 `Agent Plugins 1.0` 及 Claude Code、Codex、Cursor 的技能与 MCP 清单（安装仅复制文件，不静默执行安装脚本）；会话与系统凭据库密钥留在本地，遥测默认关闭，内置 11 种界面语言。

### 下载与安装

前往 [GitHub Releases](https://github.com/MaoWuStudio/HBS/releases/latest) 或[官网下载页](https://maowu.studio/hongbaoshu.html#download) 获取 **Windows 10/11 (x64)** 与 **Linux (AppImage / `.deb`)** 安装包（macOS 规划中），或直接在浏览器免安装[在线体验](https://maowu.studio/#demo)。

应用内输入 `/help` 可打开说明，详见[中文手册](docs/manual/zh-CN/index.md)与[常见问题](docs/manual/zh-CN/使用帮助/常见问题.md)。

> [!NOTE]
> Windows 首版使用 Ed25519 校验更新清单，尚无 Authenticode 代码签名，首次安装若提示“未知发布者”，核对发布页 SHA-256 后即可运行。详见[代码签名政策](docs/code-signing.md)与[隐私说明](docs/privacy.md)。

### HBS SDK

两个 TypeScript 包都没有外部运行时依赖。可以用 npm 单独安装 [AI](https://www.npmjs.com/package/@hongbaoshu/ai) 或 [Harness Core](https://www.npmjs.com/package/@hongbaoshu/harness-core)，也可以在项目中一起安装。

```sh
npm install @hongbaoshu/ai @hongbaoshu/harness-core
```

两个包都通过 ESM 导入。下表的示例可离线运行，无需启动桌面应用。

| 想做什么 | 入口 | 示例 |
| --- | --- | --- |
| 接入模型、读取流式响应 | [`@hongbaoshu/ai`](packages/ai/README.zh-CN.md) · `createModel` | [单次请求](examples/agent/basic-chat.mts) · [流式取消](examples/agent/streaming.mts) |
| 在已有 Agent 中调度工具 | [`@hongbaoshu/harness-core`](packages/harness-core/README.zh-CN.md) · `createHarnessToolLoop` | [并行读取与串行写入](examples/agent/tool-orchestration.mts) |
| 运行完整会话 | [`@hongbaoshu/harness-core`](packages/harness-core/README.zh-CN.md) · `createHarnessCore` | [工具回传](examples/agent/tool-calling.mts) · [中断恢复](examples/agent/persistent-agent.mts) |

也可直接 Fork 或克隆本仓库。在仅用于 SDK 的全新检出目录中，用 [指定版本的 Node.js](.node-version) 从根目录运行下列命令。已有开发环境请跳过第一行。

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm run build:ai
npm run build:harness-core
node examples/agent/tool-calling.mts
```

要在其他项目中试用本地改动，运行 `npm run pack:sdk` 获取两个[经过验证的本地安装包](CONTRIBUTING.md#sdk-验证与本地打包)。

### 从源码构建

```powershell
npm ci
npm run dev   # Windows 也可直接双击 启动工作台.bat
```

- **工程文档**：[开发环境与验证](CONTRIBUTING.md) · [架构与运行合同](ARCHITECTURE.md) · [原生命令沙箱](native/runtime-command-broker/README.md) · [文档索引](docs/README.md)
- **扩展与包**：[插件作者指南](plugins/README.md) · [`@hongbaoshu/frontend-api`](packages/frontend-api/README.md) · [HBS SDK](#hbs-sdk)

### 许可

主程序与核心运行时采用 [MPL-2.0](LICENSE)（允许免费商用），公开插件接口 `@hongbaoshu/frontend-api` 采用 Apache-2.0（独立插件可闭源或收费）。详见[许可说明](LICENSING.md)、[产出说明](OUTPUT-POLICY.md)、[品牌政策](TRADEMARK.md)与[第三方声明](third_party/THIRD-PARTY-NOTICES.md)。

### 社区与赞助

由 Maowu Studio（[NovEt](https://github.com/NovEt-Chan)、[许叶](https://github.com/StarSkyChiba638)）维护。

- **交流与反馈**：[Discussions](https://github.com/MaoWuStudio/HBS/discussions) · [Issues](https://github.com/MaoWuStudio/HBS/issues) · [Discord](https://discord.gg/bfBDuAcdR) · [QQ 群 `1139656694` 与微信群](https://maowu.studio/contact.html#community)
- **安全与商务**：安全漏洞请走[私密上报](https://github.com/MaoWuStudio/HBS/security/advisories/new)或 `security@maowu.studio`；商务合作 `business@maowu.studio`，综合联络 `contact@maowu.studio`
- **赞助研发**：[爱发电](https://afdian.com/a/maowustudio) · [Patreon](https://www.patreon.com/cw/maowustudio)（纯捐赠不附带专属功能或优先排期，详见[支持说明](https://maowu.studio/support.html)）
