# HBS 文档索引

| 查什么 | 维护入口 |
| --- | --- |
| 产品操作和工具参考 | [中文手册](manual/zh-CN/index.md) · [English manual](manual/en-US/index.md) · [参考页生成源](../scripts/manual/generate-reference.ts) |
| 会话找回与启动故障 | [常见问题](manual/zh-CN/使用帮助/常见问题.md) · [FAQ](manual/en-US/getting-started/faq.md) |
| 本地开发与 Windows 打包发布 | [环境与启动](../CONTRIBUTING.md#环境与启动) · [CI 与发布准备](../CONTRIBUTING.md#ci-与发布准备) |
| 发布者、签名责任与网络访问 | [代码签名政策](code-signing.md) · [隐私说明](privacy.md) |
| 进程边界、领域归属、Provider/工具循环与运行合同 | [架构与运行合同](../ARCHITECTURE.md) |
| 定向检查与跨模块验证 | [验证指南](../CONTRIBUTING.md#验证) |
| 依赖 `overrides` 与 `postinstall` 安装补丁 | [依赖安全与安装补丁](conventions/dependency-patches.md) |
| 测试套件组织、建文件原则、`test-support/` 边界与卫生检查 | [测试工程与套件组织规范](conventions/testing.md) |
| PromptEnvelope 层级与装配 | [PromptEnvelope](../shared/prompts/README.md) |
| 插件清单、示例、随包插件、官方扩展与页面桥 | [插件作者指南](../plugins/README.md) |
| 随包工作面与独立安装 | [浏览器](../plugins/browser/README.md) · [终端](../plugins/terminal/README.md) · [Diff](../plugins/diff/README.md) · [Office](../plugins/office/README.md) · 候选 [Documents](../plugins/documents/README.md)（另随包提供 `browser-control`、`computer-use`） |
| MCP 发现、认证、调用和恢复 | [MCP 接入规范](../electron/services/tools/mcp/README.md) |
| 语音模型与渠道 | [判断新型号能否直接使用](../electron/services/voice/README.md#判断新型号能否直接使用) · [新增实时语音协议或型号](../electron/services/voice/README.md#新增实时语音协议或型号) |
| 单次模型调用、流式事件、工具声明与响应解码 | [AI 协议包](../packages/ai/README.md) |
| 会话循环、工具调度、压缩与中断恢复 | [Harness Core](../packages/harness-core/README.md) |
| 前端契约与原生运行边界 | [Frontend API](../packages/frontend-api/README.md)、[Native Command Broker](../native/runtime-command-broker/README.md)、[桌面平台边界](../ARCHITECTURE.md#桌面平台边界) |
| 许可、第三方来源与分发 | [许可说明](../LICENSING.md)、[产出说明](../OUTPUT-POLICY.md)、[品牌政策](../TRADEMARK.md)、[第三方声明](../third_party/THIRD-PARTY-NOTICES.md) |
