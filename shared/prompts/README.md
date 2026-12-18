# PromptEnvelope 合同

本页维护 PromptEnvelope 的运行合同，适用于本目录和其他目录中的生产者、装配器与编译器。

## 核心放置与边界合同

- [prompt-envelope/types.ts](prompt-envelope/types.ts) 与 [prompt-envelope/placement.ts](prompt-envelope/placement.ts) 是运行时 placement 及其派生策略的唯一真相来源；上述合同变更时同步更新撰写参考文档。
- 运行时事实、工具能力、会话历史、压缩状态与当轮政策覆盖（`policy-turn-overlay`）均由 Host 生成投影，不转化为用户可编辑的提示词模块。
- 人格与导入提示词内容不得宣称或伪造 Host 未授予的权限、工具成功、工作区事实或会话历史。
- placement 的排序、可变性（`mutability`）、缓存亲和（`cacheAffinity`）、访问策略（`accessPolicy`）及 Provider 中立语义须一体维护；合同变更同步更新生产者与编译器测试。
- 稳定政策与人格指令须与每轮变动的路径、文件及请求分开，避免无关上下文变化破坏缓存身份。

## 模型调优与模块匹配

- [模型调优规则](modelTuning.ts)按实际渠道、模型和后端解析。`modelMatchers` 中任一条件即可命中，支持 `backendType:native_agent`、`apiProvider:渠道`、`*` 与 `?` 通配（如 `gpt*`）、精确模型名和 `渠道::模型`。规则从通用到具体合并，同等精度按配置顺序应用。显式字段覆盖前序值，traits 与采样参数按字段合并。采样按字段依次合并渠道默认、命中规则、本轮激活模块和显式人格参数。模块按实际装配顺序合并。
- 家族指引、traits 和自定义正文合成为一个 `persona-system` 块。本地模块默认 `activationScope: 'referenced'`，从人格、场景画像和回合引用中选择。`'global'` 允许已启用模块跨预设装配。引用已找到但条件未命中时，模块记入 `skippedPromptModuleIds`，本轮正文和采样参数均跳过该模块。
- `modelMatchers`、`sceneMatchers`、`tagMatchers` 的每个非空维度都须命中，同一数组内任一模式即可。场景和标签支持精确值与 `*`。场景标识包括 `chat`、`secretary`、`extension:<插件>`、`slot:<插件>/<槽位>`、`profile:<插件>/<画像>`，也接受槽位和画像的局部 ID。插件标识可用包 ID 或安装实例 ID。
- 宿主指令块停用集合取顶层 `disabledHostPromptBlockIds`、各条命中规则和激活模块的 `disabledPromptBlockIds` 并集。配置预览保留停用项的正文和开关状态，主对话 Token 统计只计算实际生效的项。

## 场景装配与预览

- 项目槽位、插件私有回合与秘书使用相同的 `persona-system` 编译入口。角色正文、场景模块及模型调优进入稳定前缀，秘书的当轮自身状态仍在用户消息尾部。插件模块与槽位的声明方式见[插件作者指南](../../plugins/README.md#场景会话与提示词资产)。
- 场景与插件回合的 `envelopeMode` 默认 `collab`。`autonomous` 使用角色和模块正文，保留上下文与工具边界，以及技术调优规则。`bare` 仅组装场景与显式角色模块、显式挂载的同包技能及本轮上下文，工具定义独立按授权声明。两种模式均沿用显式宿主块开关，采样参数独立合并。配置预览、草稿和账本共用实际正文的装配与分段。
- 场景装配优先检查 `metadata.extensionAssistantApp = { extensionId, appId }`（宿主原生对话工作面），其次检查项目会话的 `metadata.workspaceSlot = { extensionId, slotId }`。宿主按当前安装、已注册工作区与集合槽位装配场景；旧会话只有集合 ID 时，仅在集合独占一个插件槽位且归属明确时恢复该场景。
- `previewDraftPromptContext` 支持按 `extensionId`、`slotId`、`appId`、`sessionProfileId`、`envelopeMode`、`agentProfileId`、`backendType`、`apiProvider`、`model` 与可选 `workspacePath`（传入时校验集合挂载关系）预览草稿上下文。命中时回传 `scene`，含安装实例、包 ID、插件名、槽位与默认值合并后的同包 `selectedMcpServerIds`。草稿与账本的 `effectivePromptSegments` 均以 `scene-contract` 标记场景模块，每段的 `scene` 提供归属，`content` 提供实际编译的正文。

## 摘要与辅助上下文

- 摘要指令依次取会话覆盖、人格自定义指令、同场景插件压缩模块及宿主默认。宿主资产可用相同的安装实例限定模块 ID 覆盖场景摘要正文。当前引用链中已激活的本地副本也可用其来源或 `extends` 指向该包内模块，按装配顺序取最后一个。摘要模型单独匹配表达风格，以纯文本取样。账本的 `contextPolicy.compactionPrompt` 提供模式、来源、标题与指令。
- `getAgentContextPreview({ profileId, workspacePath?, extensionId?, slotId?, sessionProfileId?, envelopeMode? })` 的 `auxiliary` 投影压缩配置及宿主自动审批审查器，独立估算提示词和工具开销。自动审批提示词和审查工具定义来自宿主只读声明。
