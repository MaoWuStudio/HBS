<div align="center">
  <a href="https://maowu.studio">
    <img src="public/brand/hongbaoshu-app-icon.png" alt="HongBaoShu (HBS)" width="80">
  </a>
  <h1>HongBaoShu (HBS)</h1>
  <p>A free, open-source, local-first AI agent harness and desktop workspace.</p>
  <p>
    <a href="LICENSE"><img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-B0542F?style=flat-square"></a>
    <a href="https://maowu.studio/hongbaoshu.html#download"><img alt="Platform: Windows & Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-211F1C?style=flat-square"></a>
    <a href="https://discord.gg/bfBDuAcdR"><img alt="Discord" src="https://img.shields.io/badge/chat-Discord-5865F2?style=flat-square"></a>
  </p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="#hbs-sdk">HBS SDK</a> ·
    <b>English</b> ·
    <a href="https://maowu.studio">Website & Live Demo</a> ·
    <a href="docs/manual/en-US/index.md">Manual</a> ·
    <a href="https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace">Marketplace</a> ·
    <a href="https://github.com/MaoWuStudio/HBS/discussions">Discussions</a>
  </p>
</div>

[![HBS Desktop Workspace](.github/assets/workbench-preview.png)](https://maowu.studio/#demo)

---

### Highlights

- **Self-built Agent Harness runtime** — Desktop, background tasks, and Linux Headless (e.g. Terminal-Bench) share the zero-dependency [Harness Core](packages/harness-core/README.md): parallel/serial tool scheduling, programmatic tool orchestration, dual-estimator context compaction, in-turn steering, and crash recovery.
- **Native provider protocols, BYOK** — The desktop app builds on the [AI protocol package](packages/ai/README.md) with OpenAI Responses, Anthropic Messages, Google Gemini and Vertex AI integrations, 14 presets (DeepSeek, Qwen, Kimi, Zhipu, MiniMax, xAI, local Ollama, etc.), multi-key failover and prompt-cache session affinity.
- **Native sandboxing & Computer Use** — File I/O, terminal, built-in browser, and desktop Computer Use (Windows UI Automation / Linux AT-SPI & Wayland Portal, auto-pausing on mouse movement), governed by three approval modes and OS-level command sandboxing (Windows Broker / Linux Bubblewrap).
- **Dual-model collaboration & workspaces** — Pair a planning/review model with an execution model and fan out parallel subagents across integrated Browser (with local offline web translation), Terminal, Diff, Office, and Secretary surfaces.
- **Open plugin ecosystem & local-first** — Built-in [Official Plugin Marketplace](https://github.com/MaoWuStudio/HongBaoShu-Plugin-Marketplace) compatible with `Agent Plugins 1.0` and Claude Code, Codex, and Cursor skills & MCP manifests (no arbitrary post-install scripts); local SQLite & OS-keychain storage, telemetry off by default, 11 UI languages.

### Installation

Download **Windows 10/11 (x64)** and **Linux (AppImage / `.deb`)** installers from [GitHub Releases](https://github.com/MaoWuStudio/HBS/releases/latest) or the [download page](https://maowu.studio/hongbaoshu.html#download) (macOS planned), or try the [interactive web demo](https://maowu.studio/#demo) in your browser.

Type `/help` in the app anytime, or read the [English Manual](docs/manual/en-US/index.md) and [FAQ](docs/manual/en-US/getting-started/faq.md).

> [!NOTE]
> Initial Windows builds verify updates with Ed25519 signatures and do not yet carry an Authenticode certificate. Windows may show "Unknown publisher" on first install—verify the SHA-256 checksum on the release page before running. See [Code Signing Policy](docs/code-signing.md) and [Privacy Policy](docs/privacy.md).

### HBS SDK

Both TypeScript packages have zero external runtime dependencies. Install [AI](https://www.npmjs.com/package/@hongbaoshu/ai) or [Harness Core](https://www.npmjs.com/package/@hongbaoshu/harness-core) independently with npm, or install both in your project.

```sh
npm install @hongbaoshu/ai @hongbaoshu/harness-core
```

Use ESM imports for both packages. These examples run offline without the desktop app.

| Goal | Entry point | Examples |
| --- | --- | --- |
| Call a model or stream a response | [`@hongbaoshu/ai`](packages/ai/README.md) · `createModel` | [Single request](examples/agent/basic-chat.mts) · [Stream cancellation](examples/agent/streaming.mts) |
| Schedule tools in your own agent | [`@hongbaoshu/harness-core`](packages/harness-core/README.md) · `createHarnessToolLoop` | [Parallel reads and a serial write](examples/agent/tool-orchestration.mts) |
| Run a conversation | [`@hongbaoshu/harness-core`](packages/harness-core/README.md) · `createHarnessCore` | [Tool results](examples/agent/tool-calling.mts) · [Session recovery](examples/agent/persistent-agent.mts) |

To work from source, fork or clone this repository. At the root of a fresh SDK-only checkout, use the [repository's Node.js version](.node-version). Skip the first command in an existing development environment.

```sh
npm ci --ignore-scripts --no-audit --workspace @hongbaoshu/ai --workspace @hongbaoshu/harness-core
npm run build:ai
npm run build:harness-core
node examples/agent/tool-calling.mts
```

Run `npm run pack:sdk` to build and verify both tarballs. Copy either or both to another project and install them with `npm install ./<filename>.tgz` using the filenames printed by the command.

### Development

```powershell
npm ci
npm run dev
```

- **Engineering**: [Contributing & Setup](CONTRIBUTING.md) · [Architecture](ARCHITECTURE.md) · [Native Command Broker](native/runtime-command-broker/README.md) · [Docs Index](docs/README.md)
- **Packages & SDK**: [Plugin Authoring](plugins/README.md) · [`@hongbaoshu/frontend-api`](packages/frontend-api/README.md) · [HBS SDK](#hbs-sdk)

### License

Core source code is licensed under [MPL-2.0](LICENSE) (commercial use permitted); the public plugin contract `@hongbaoshu/frontend-api` is licensed under Apache-2.0 (third-party plugins may be open-source, proprietary, or commercial). See [LICENSING.md](LICENSING.md), [OUTPUT-POLICY.md](OUTPUT-POLICY.md), [TRADEMARK.md](TRADEMARK.md), and [Third-Party Notices](third_party/THIRD-PARTY-NOTICES.md).

### Community & Sponsorship

Maintained by Maowu Studio ([NovEt](https://github.com/NovEt-Chan), [Xu Ye](https://github.com/StarSkyChiba638)).

- **Community**: [Discussions](https://github.com/MaoWuStudio/HBS/discussions) · [Issues](https://github.com/MaoWuStudio/HBS/issues) · [Discord](https://discord.gg/bfBDuAcdR) · [More Channels](https://maowu.studio/contact.html#community)
- **Security & Business**: Report vulnerabilities privately via [GitHub Security Advisories](https://github.com/MaoWuStudio/HBS/security/advisories/new) or `security@maowu.studio`; business inquiries: `business@maowu.studio`
- **Sponsor**: [Patreon](https://www.patreon.com/cw/maowustudio) · [Afdian](https://afdian.com/a/maowustudio) ([Support Policy](https://maowu.studio/support.html))
