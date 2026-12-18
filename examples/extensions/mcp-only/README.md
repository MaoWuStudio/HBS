# MCP-only 示例

此包提供 `echo` 示例工具。示例服务端通过官方 TypeScript SDK 的 stdio 入口运行，版本范围限于 `2026-07-28`。

作者从本源码构建：准备 `@modelcontextprotocol/server@2.5.0`、`@modelcontextprotocol/core@2.5.0`、`zod` 和 `esbuild`，然后 `node build.mjs <输出目录>`。在 HBS 仓库可直接运行 `node examples/extensions/mcp-only/build.mjs`，复用已经安装的依赖；输出为 `build/examples/mcp-only`。

在「插件 → 添加 → 从本地安装」（或直接拖拽到插件页）选择**构建输出目录**，不要安装含未构建源码的目录。输出内含服务运行代码和依赖许可，安装时不需要 npm，也不执行构建脚本。HBS 将 `node` 解析到已有 Host Node runtime，并绑定此安装的来源与数据目录；这是本示例的运行依赖，不是所有插件的语言或工程限制。

在当前会话/智能体的工具配置中按已有流程使用服务，调用 `echo`，输入 `{"text":"hello"}`，应得到 `hello`。安装不自动授予执行权限。停用后不能发起新调用；重新启用恢复。此工具无持久化数据，不要求事务、修订号或业务回执框架。

标准远程服务可以使用 `streamable-http` 配置。HBS 源码仓库中的作者指南是 `plugins/README.md`，认证方式见 `electron/services/tools/mcp/README.md` 的远程认证小节。
