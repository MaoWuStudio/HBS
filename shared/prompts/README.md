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
- [官方提示词](officialModelPrompts.ts)、traits 和自定义正文合成为一个 `persona-system` 块。官方段落仅用于协作模式，按当前请求的实际型号精确选取。未收录的型号和无版本别名不借用其他版本的段落。未配置的家族默认开启。旧版显式 `enabledOfficialPromptIds` 名单仍按名单生效，空名单表示关闭所有家族。
- HBS 将任务条件 `condition` 与原文 `content` 分开保存，发送时把条件放在原文前。模型根据任务判断何时遵循。切换任务无需额外分类请求，也不靠会话、场景或模块标签筛选官方段落。用户自定义模块的 `tagMatchers` 仍按标签匹配。来源链接、章节名称和界面标签不进入正文。
- 编译后的人格或用户补充指令已包含整段原文或加上条件的完整段落时，跳过该官方段落，保留用户原文。[GPT 强化段落](gptModelPrompts.ts)中的编程和前端指引随已选通用段落一起发送。基础协作和输出风格由人格提供。
- 家族开关提供默认值。型号开关只覆盖该型号，「跟随家族」清除开关例外，保留段落偏好。右上角菜单可恢复默认段落、单个型号、当前家族或全部设置。恢复型号同时重置段落，恢复家族会开启该家族并清除单独选择，恢复全部会开启全局开关和所有家族。其他宿主块、旧规则中的自定义正文和采样参数不受影响。
- Claude 每个型号的开关控制一段 Anthropic API 提示指南原文。Opus 5.6 在需要计算时核算数值，Sonnet 5.6 在网页调研已有充分来源时结束重复检索，Haiku 5.5 在验证代码改动时区分语法检查与实际验证。
- Gemini Helium、4 Neon 和 4 Carbon 共用 Google 的智能体示例。规划相互依赖的步骤时检查操作顺序，排障时依据新证据修正已被推翻的假设。GLM-5.4、5.3、5.3-Flash 在编程时沿用项目代码风格。5.4 在审查代码改动时提出补测建议。
- HBS 根据实际会话和工具决定是否发送有环境要求的段落。Qwen4-Max 的表达指引仅用于主会话。Grok 4.7、4.6、4.3 的网页验证和 GLM-5.3-Flash 的参考图比对要求本轮可执行 `browser`，仅有 `present_browser` 不满足条件。模型在修改网页或用户提供参考图并要求还原界面时遵循相应指引。
- 新版将开关存入 `officialPromptPreferences`，其中 `families` 按家族存默认值，`models` 按规范型号 ID 存开关或 `inherit` 以及 `disabledSectionIds`。旧版 `enabledOfficialPromptIds`、`rules[].officialPrompt`、`disabledGptSectionIds` 与 `disabledOfficialSectionIds` 仍可读取。旧 `enabled` 不开启内容已替换的条目，`builtinFamilyEnabled` 仅为存档兼容保留，DeepSeek 和 Gemini 旧默认文案不再用于对话或摘要。
- 「导出提示词设置」只导出全局开关和各家族、型号、段落选择，格式为 `hbs-model-prompts` v1。「导出完整配置」保留调优规则及运行时停用项。导入可识别两种文件及旧版配置。存在旧规则时可从菜单查看和停用。新自定义指令使用提示词模块。
- 新版条目为 `gemini-workflows`、`grok-web`、`qwen4-max-style` 和 `glm-code`。旧 `enabled-v2` 对这些条目有效，`disabled` 停用，`inherit` 沿用上一级设置。
- 型号列表按已选段落估算启用后的用量，包含任务条件。需要主会话或浏览器的型号显示用量范围。配置预览按实际装配并去重的正文计量，停用 `model-tuning` 后仍可查看原文，计入总量的 Token 为零。摘要仅保留显式的表达选项。
- 本地模块默认 `activationScope: 'referenced'`，从人格、场景画像和回合引用中选择。`'global'` 允许已启用模块跨预设装配。引用已找到但条件未命中时，模块记入 `skippedPromptModuleIds`，本轮正文和采样参数均跳过该模块。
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
