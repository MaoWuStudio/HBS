# HBS 插件作者指南

Skill、MCP 与界面组件可单独安装，也可组合成一个包。新建插件从[可安装示例](#示例与安装)开始。查 `contributes` 用[清单与公开类型](#清单与公开类型)，查 `apps[].requirements` 和消息用[页面桥与可选能力](#页面桥与可选能力)，更新与卸载看[安装生命周期](#更新卸载随包工作面与官方扩展)。

协议与认证见 [MCP 接入规范](../electron/services/tools/mcp/README.md)，可替换前端见 [React 前端契约](../packages/frontend-api/README.md#react-frontend)，许可边界见 [LICENSING.md](../LICENSING.md)。

## 示例与安装

| 示例 | 准备与安装目录 | 验证行为 |
| --- | --- | --- |
| [店铺助手](../examples/extensions/skill-shortcuts) | 直接选择示例目录 | 在插件内管理商品校对，读取本应用的快捷入口。点击发送才请求模型 |
| [Skill-only](../examples/extensions/skill-only) | 直接选择示例目录 | 发现 `brief-summary`，启停随包生效 |
| [纯页面](../examples/extensions/page-only) | 直接选择示例目录 | 侧栏打开隔离工作面、状态保存、主题跟随与多视图 |
| [渡口来信](../examples/extensions/prediction-scenes) | 直接选择示例目录，配置明确的预测模型 | 商店、工坊与角色四选项，切换存档、视角或读档均撤销旧结果。无需 React |
| [MCP-only](../examples/extensions/mcp-only) | `node examples/extensions/mcp-only/build.mjs` → 选择 `build/examples/mcp-only` | 挂载后以 `{"text":"hello"}` 调用 `echo` |
| [章节笔记](../examples/extensions/chapter-notes) | `node examples/extensions/chapter-notes/build.mjs` → 选择 `build/examples/chapter-notes` | 分别授权摘要与关键词，验证关页、取消和重启后领取 |
| [对白索引服务](../examples/extensions/character-service) | `node examples/extensions/character-service/build.mjs` → 选择 `build/examples/character-service` | 在能力路由检查并授权对白角色索引，提供共享业务能力与模型推理适配 |
| [对白阅读器](../examples/extensions/character-reader) | 直接选择示例目录（配合对白索引服务） | 消费共享业务能力与后台任务提取角色名单并确认回执 |
| [命令选择器](../examples/extensions/command-picker) | 直接选择示例目录 | 打开宿主 `commandPickerV1` 选择器并按 `read` 自绘本页快捷栏 |
| [模型选择器](../examples/extensions/model-picker) | 直接选择示例目录 | 打开宿主 `modelPickerV1` 选择器、读取作用域偏好并验证重绑失效 |
| [便笺工作台](../examples/extensions/hello-workbench) | 直接选择示例目录 | 打开便笺、插入草稿、保存 JSON、读取设置快照与主题 |
| [上下文工作台](../examples/extensions/context-workbench) | 直接选择示例目录（实验性上下文策略） | `context-policy:get/update`（带 `expectedRevision`）与 `hbs:context-policy-changed` 刷新 |
| [快捷便笺模板](plugin-author/templates/minimal-page) | 直接选择模板目录 | 免构建侧栏与工作面最小模板，带主题环境与设置 |
| [青岚主题模板](plugin-author/templates/minimal-theme) | 直接选择模板目录 | 免构建浅色/深色主题扩展最小模板 |
| [会话摘要挂件](plugin-author/templates/composer-context) | 直接选择模板目录 | 输入 `/recap 主题` 生成草稿，点击输入框圆环查看当前会话的上下文占用 |
| [原生对话助手](plugin-author/templates/native-assistant) | 直接选择模板目录 | 活动栏打开免 HTML 的宿主原生对话与工作台面板，独立侧栏会话并自动装配 `sessionProfile` |
| [Packet 网关](plugin-author/templates/protocol-adapter) | 安装后在兼容渠道中选择 `template.gateway:packet` | 移除请求中的 `store`，解开流式帧及完整响应的 `packet` 外层 |
| [审阅约定](plugin-author/templates/lifecycle-hooks) | 直接选择模板目录 | 新会话收到审阅提示，命令 Hook 由用户在插件详情单独授信 |

在「插件 → HBS 市场 / 添加」中安装。宿主只复制包内容，不执行 `npm install`、`postinstall` 或构建脚本。

- 市场通过 HTTPS JSON 同步，支持一键安装、ETag 条件请求（`If-None-Match`）、6 小时缓存与离线内置目录。用 `HBS_MARKETPLACE_CATALOG_URL` 覆盖地址。
- 可选择本地目录、拖入文件夹或 ZIP，也可输入 `owner/repo`、GitHub 仓库、子树、清单直链（含 `raw.githubusercontent.com`）、GitHub Release 或 HTTPS ZIP 地址。宿主识别纯技能、MCP 目录及 `.agents`、`.claude-plugin`、`.cursor-plugin`、`.github` 下的 `marketplace.json`。
- 远端 ZIP 受重定向跳数、下载体积、条目数与解压比限制。解压跳过符号链接并记录告警。

## 声明发现与执行

- 包安装、组件启用、用户挂载、当轮准入与执行授权各自维护。已挂载 MCP 进入普通 Core Chat 的规则见 [MCP 准入合同](../electron/services/tools/mcp/README.md#chat-准入与工具可见性)。
- 市场中的独立 HTTP MCP 使用保存回执确认连接，详见[服务身份与认证](../electron/services/tools/mcp/README.md#7-远程-oauth服务配置与回归入口)。
- 三个默认手动选用的内置写作技能以 [writing/skills](writing/skills) 下的 `SKILL.md` 为源，运行 `npm run generate:writing-skills` 投影到 Shared，`npm run check:writing-skills` 校验一致性。[插件编写](plugin-author/skills/hbs-plugin-author)及其[模板](plugin-author/templates)、[交互视图](generative-ui/skills/hbs-generative-ui)分别由 `plugin-author-examples.test.ts` 与 `gen-ui-store-and-tool.test.ts` 同源校验。
- [图像](image-generation/skills/hbs-image-generation/SKILL.md)、[视频](video-generation/skills/hbs-video-generation/SKILL.md)、[音频](audio-generation/skills/hbs-audio-generation/SKILL.md)、[3D](model3d-generation/skills/hbs-3d-generation/SKILL.md) 生成与[本地推理引擎适配](local-model-author/skills/hbs-local-model-author/SKILL.md)指南沿用系统技能清单，正文按需通过 `skills_read` 读取。更新指南时同步 [Shared 投影](../shared/assets)，由 [skills-assets.test.ts](../electron/services/assets/skills-assets.test.ts) 校验同源。秘书按获准使用的工具挂载对应指南，技能与快捷入口不授予执行权限。
- 智能体自建扩展使用 `manage_plugins` 的 `prepare_authoring`（或 `export_theme`）在 `<appStorage>/authoring/plugins/<slug>/src` 下分配稳定受管源码目录并获取本会话窄作用域读写租约，避免污染用户工作区，已装扩展详情提供「打开源码目录」入口。

## 清单与公开类型

根清单 `plugin.json` 遵循 [Agent Plugins 1.0.0 schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)。以下是最小示例。

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "my-helper"
}
```

宿主也可读取无 `$schema` 的 `plugin.json`、`.claude-plugin/plugin.json`、`.codex-plugin/plugin.json`、`.cursor-plugin/plugin.json`、`.github/plugin/plugin.json` 与 `.plugin/plugin.json`，并兼容 Agent Plugins 1.1 草案的顶层 `displayName`、`assets/icon.*` / `logo` 及非敏感 `userConfig` / `variables` 投影。显式声明 `agent-plugins.org/schemas/2.x` 会被拒绝。

### Skill 与 MCP 文件

- `skills/<name>/SKILL.md` 支持自定义 `skills` 目录、数组型 `allowed-tools` 与扩展 `metadata`。重名叶子目录去重并记告警，保留 frontmatter 显示名供 `/skill` 匹配。
- 用清单的 `mcpServers` 引用服务。空对象回退至根 `mcp.json`、`.mcp.json` 或 `mcp_config.json`。支持 VS Code `servers`、顶层平铺、`url` / `serverUrl` / `httpUrl` 与 `streamable-http` / `streamableHttp` / `streamable_http` / `http` 或缺省 `type` 推断。
- stdio 只读安装根为 `PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT` / `CURSOR_PLUGIN_ROOT`，私有数据根为 `PLUGIN_DATA` / `CLAUDE_PLUGIN_DATA`。支持 `${user_config.*}` 与 `${VAR:-default}` 插值，保留路径变量不能覆盖。
- `node` 映射到宿主运行时。裸命令（单个词，如 `npx`、`uvx`）和包内相对可执行文件由宿主受控环境与 Job Object 托管。敏感 `userConfig` 键不写入明文 `settings.json`，凭据、启停与端点覆盖保存在宿主安全库。

### HBS 扩展命名空间

在 `extensions["com.hongbaoshu"]` 设置 `schemaVersion: 1`。编辑器和 CI 可用 [JSON Schema](../packages/frontend-api/schemas/hbs-plugin-extension-v1.schema.json) 校验，[公开类型](../packages/frontend-api/README.md#plugin-entry)从 `@hongbaoshu/frontend-api/plugin` 导入。

- 可选 `displayName`、`minHostVersion` 和 `breaking` 分别声明显示名、最低宿主版本和破坏性更新。图标 `icon` 与深色变体 `iconDark` 用包内相对路径，支持 SVG、PNG、WebP、JPG、JPEG、AVIF、GIF、ICO，未声明时使用占位图标。
- 多语言文案可放在 `i18n.<locale>` 或包内 `locales/<locale>.json`。使用点分键，如 `displayName`、`description`、`apps.<id>.title`、`actions.<id>.label`、`settings.<id>.label`、`settings.<id>.description`、`settings.<id>.options.<value>`、`themes.<id>.label`。单文件或单键异常记 `warning` 并回退默认文案。

`contributes` 字段按[交互与外观](#交互与外观声明)、[会话与工具](#会话与工具声明)、[服务与后台任务](#服务与后台声明)分组。组件错误仅影响依赖它的入口。

### 交互与外观声明

| 字段 | 已实现语义 |
| --- | --- |
| `actions` | `context-bar`、`composer-menu`、`composer-bar`、`activity-bar`，支持 `open-app`、`open-popover` 和写入草稿的 `insert-draft` |
| `slashCommands` | `id`、`label` 和 `action` 必填，可附 `description`、`argumentHint`、`aliases`。[命令](#命令与派遣角色)可展开模板、打开同包应用或调用受控宿主动作 |
| `widgets` | `context-bar`、`activity-bar`、`composer-bar` [原生挂件](#挂件与浮层)，支持 `pill`（默认）、`ring`、`meter`、`dot`，以及与 `actions` 相同的点击命令 |
| `apps` | HTML `entry`（`page` / `surface` / `workspace`）可声明 `resourceRoots`、`requirements` 和 `sidebarSync`，见[页面桥](#页面桥与可选能力)。[原生对话工作面](#场景会话与提示词资产)可省略 HTML |
| `settings` | `boolean`、`string`、`number`、`choice`；页面可读 `#hbs-extension-settings` 快照 |
| `themes` | `light` / `dark` / `paper` / `eink` 基色与经安全校验的 CSS 自定义属性 `tokens`（拒绝 CSS 转义、外链 `url()` 与控制字符） |
| `styles` | 声明包内 `.css` 样式表（`id`、`path`、可选布尔设置开关 `enabledBySetting`；Host 剥离 `@import`/`@font-face`/`@namespace` 与外部 `url()`/`image-set()`，且主窗口执行静态 CSP；启用包即生效、停用即移除） |
| `shellLayout` | 声明默认外壳方位（`sidebarSide`: `'left' \| 'right'`，`dockSide`: `'right' \| 'bottom'`） |
| `controlOverlays` | 声明受控窗口与内置浏览器的呼吸流光边框、微纱罩与游标配色预设（`id`、`label`、`primaryColor`、`activeColor`、`glowRadiusPx`、`breathingPeriodMs`、`shimmerPeriodMs`、`shimmerIntensity`、`veilColor`、`veilOpacity`、`cursorColor`；越界数值由 Host 归一化钳制，由桌面/浏览器控制面消费） |
| `languagePacks` | 声明界面语言包（BCP-47 `id`、显示名 `label`、可选 `fallbackLocale`、包内 JSON 词包 `messages` 及可选 `sourceOverrides`、`pluginMessages`；启用包时挂载至「设置 → 界面语言」并同步内置工作面插件，停用或卸载时自动回退） |
| `docs` | 声明包内只读 Markdown 指南章节（`id`、`title`、`path` 及可选 `locales` 多语言路径映射；支持 `i18n` 键 `docs.<id>.title`），启用后聚合显示在宿主「使用说明」底部「扩展与创作指南」分组及全局搜索中；根目录 `README.<locale>.md` / `README.md` 则在「插件详情 → 说明文档」页签独立展示 |
| `surfaceSlots` / `surfaceViews` | 声明具名扩展插槽或向 `<packageId>:<slotId>` 贡献同契约子视图/皮肤，由 `surfaceSlotsV1` 能力解析 |
| `settingsPage` | 声明由宿主挂载的扩展设置页（当前仅限随包秘书使用 `assistantHubV1`） |
| `controls` | 仅保留实验性 `composer-model-controls` + `contextPolicyV1` |

### 会话与工具声明

| 字段 | 已实现语义 |
| --- | --- |
| `agents` | [只读派遣角色](#命令与派遣角色)，声明 `id`、`name`、`description` 和包内 Markdown `entry`，可附 `thinkingTier`、`inputBudgetTokens`、`contextTurns` |
| `promptModules` | 随包 Markdown 提示词模块。必填 `id`、`name`、`description`、包内相对 `path`，可附 `tags`、`defaultEnabled`、激活条件、采样参数与宿主块开关。展示名和说明使用 `promptModules.<id>.name` 与 `promptModules.<id>.description` 翻译键。 |
| `hooks` | [生命周期 Hooks](#生命周期-hooks) 可提供上下文或在用户单独授信后执行命令 |
| `tools` | 声明 Host 实现的 `browserAutomationV1`、`browserPresentationV1` 与 `desktopAutomationV1` 及包内 JSON 定义（可选绑定同包 `mcpServer`；不执行插件侧 Main 代码） |
| `agentSurfaces` / `capabilityManagement` | 注册独立智能体工作面、限制插件自有资源与指定设置页，见[独立工作面与快捷入口](#独立工作面与快捷入口) |
| `skillPresentation` / `skillSlots` | 设置技能显示名、默认启用、标签与既有消费者槽位（用户覆盖优先） |
| `sessionProfiles` | [命名会话画像](#场景会话与提示词资产)，用 `sessionProfiles.<id>.name` 和 `.description` 本地化。安装快照在 `contributes.sessionProfiles` 提供角色声明。 |
| `workspaceSlots` | 声明插件自有的工作区显示通道（`id`、`name`、可选 `description`）。用户在「工作区设置」中选择显示通道。每个槽位可用 `sessionProfile` 声明项目会话默认值。 |
| `regexRulePacks` | 声明随包正则规则包，启用后并入宿主通用正则管线与隐私保险箱规则集（见 `@hongbaoshu/frontend-api/plugin` 导出的 `HbsPluginRegexRulePack`） |

### 服务与后台声明

| 字段 | 已实现语义 |
| --- | --- |
| `providerAdapters` | 为显式绑定的渠道转换模型目录、请求、SSE 事件、完整响应或错误，见[渠道协议适配器](#渠道协议适配器) |
| `modalityProviders` | 声明同包 MCP 驱动的多模态能力提供方（TTS、STT、生图、生视频、3D 生成），详见[多模态提供方](#多模态提供方) |
| `inferenceEngines` | [托管推理引擎](#托管推理引擎)的本地清单与摘要 |
| `backgroundTasks` | 声明受宿主调度与单独授权管理的后台任务（声明式推理或同包 MCP 服务），详见[托管后台任务](#托管后台任务) |
| `capabilityProviders` / `consumesCapabilities` | 提供或消费[共享业务能力](#共享业务能力) |
| `assistantExtensions` | 向个人秘书提供[跨插件助理贡献](#跨插件助理贡献) |

### 场景会话与提示词资产

以下片段放在 `extensions["com.hongbaoshu"].contributes` 下。示例中的包在自己的 `mcp.json` 里声明了 `storyboard` 服务。

```json
{
  "promptModules": [
    { "id": "story", "name": "场景设定", "description": "本工作面的角色与场景协作约定", "path": "prompts/story.md" }
  ],
  "sessionProfiles": [{
    "id": "director",
    "name": "剧情导演",
    "promptModules": ["story"],
    "excludeBuiltinPromptModules": ["implementation-style", "project-rules"],
    "mcpServers": ["storyboard"],
    "allowedMcpTools": ["read_scene"],
    "defaultTags": ["role:director"],
    "compaction": { "mode": "sliding_window", "keepRecentTurns": 4 }
  }],
  "workspaceSlots": [{
    "id": "studio.story",
    "name": "分镜工作室",
    "sessionProfile": "director"
  }]
}
```

- `workspaceSlots[].sessionProfile` 接受同包画像 ID 或内联配置，两种写法支持相同的提示词、标签、MCP 与压缩字段。画像的 `promptModules`、`compaction.promptModule` 与 `mcpServers` 均以本地 ID 引用同包声明。
- `envelopeMode` 选择 `collab`（默认）、`autonomous` 或 `bare`。角色正文、宿主指令、采样参数与预览的对应关系见 [PromptEnvelope 合同](../shared/prompts/README.md)。
- `builtinTools: { mode, tools? }` 的模式为 `inherit`（默认）、`none`、`allowlist` 或 `denylist`。列表在宿主已准入的内置工具上取交集或差集。`inheritUserPreset` 默认 `full`，`sampling-only` 继承人格采样，`none` 只取宿主渠道、模型与场景自己的采样。后两种模式可通过显式内置工具列表和同包 MCP 选择装配工具。画像 `skills` 使用包内局部 ID，并遵从技能启停。
- 声明 `placement: "workspace"` 和 `hostSurface: "chat"` 的工作面应用无需编写包内 HTML，直接挂载宿主的原生对话流、输入框、右侧工作台面板与独立会话侧栏（可选 `starterPrompts`，支持 `apps.<id>.description` 与 `apps.<id>.starterPrompts.<index>` 本地化）；在该入口新建或分叉的会话记录 `metadata.extensionAssistantApp`，自动装配所绑定的同包 `sessionProfile`（可选声明 `workspaceSlot` 以在侧栏和工作区菜单限定专属项目集合）。停用、卸载或进入安全模式后，历史会话回退至主对话侧栏保留访问。
- 插件模块声明了非空匹配条件时，默认按条件自动激活。`activationScope: "referenced"` 将模块限定在引用链内，`defaultEnabled: false` 关闭自动激活。显式引用仍需满足模型、场景和标签条件（详见[条件与合并顺序](../shared/prompts/README.md)）。
- `excludeBuiltinPromptModules` 可以移除场景中继承的内置预设模块。用户自选预设的挂载、预设里的显式选择以及会话里的逐项覆盖优先。宿主会话元数据中的 `promptModuleOverrides` 以运行时模块 ID 映射到 `true` 或 `false`，同一模块以会话选择为准。
- 停用、卸载或进入安全模式时，后续装配撤下该包的模块和场景默认值。路径、正文或局部引用出错时，宿主记录组件级告警，其余条目独立生效。
- 每次 `agent-runtime:run-turn` 以本轮的 `sessionProfileId` 选择画像。画像模块在前，请求追加的 `promptModules` 在后，同 ID 只装配一次。`tags` 与画像的 `defaultTags` 去重后写入 `metadata.extensionSessionTags`。提供有效的画像或非空模块引用即可省略 `roleInstructions`。
- 未指定 `mcpServers` 的私有画像沿用包内服务默认值。画像和请求同时指定服务或 `allowedMcpTools` 时取交集。工具列表支持原始 MCP 名和宿主映射名，空数组表示该范围内零个工具。槽位画像的工具列表同样约束同包服务。
- `contextBlocks` 的每项包含 `id`、`title`、`content`。默认 `placement: "user-turn-tail"`，位于本轮输入之后，`"runtime-context"` 位于本轮输入之前。正文随当轮外部上下文交给模型，最新采样账本用 `plugin-context` 展示。下一轮省略该数组即清空。
- `compaction.mode` 默认为 `host_summary`，可用 `promptModule` 指定摘要指令。在 `sliding_window` 和 `plugin_managed` 模式下自动摘要关闭，可用正整数 `keepRecentTurns` 指定活动窗口，持久化历史保留完整回合。

### 命令与派遣角色

命令始终有全名 `/<packageId>:<id>`。内置命令及其本地化别名优先。短名或别名在全部启用插件中唯一且无冲突时可直接调用。例如 `{"type":"prompt-template","template":"摘要主题：$ARGUMENTS"}` 会将展开结果放入当前草稿。`$ARGUMENTS` 保留参数全文，`$1` 至 `$9` 读取按空白分隔的位置参数，双引号可包住词组。设置 `submit: true` 后，用户主动执行才会按普通消息发送。另两类动作是 `open-app`（可设 `presentation: "popover"`）和 `host-action`，后者的 `target` 支持 `session.compact`、`session.clear`、`workbench.toggle-dock`、`workbench.open-settings`。

生态包默认发现 `commands/**/*.md` 和 `agents/**/*.md`，也支持清单指定的包内 Markdown 文件或目录。同 ID 的显式声明优先。嵌套命令目录用 `:` 连接。命令 frontmatter 可提供 `description`、`argument-hint` 或 `argumentHint`、`aliases`。角色可提供 `name`、`description` 或 `when-to-use`、`effort`。派遣 ID 为 `plugin:<packageId>:<agentId>`，正文作为附加角色指令，沿用父会话工具与审批约束。`permissionMode`、`hooks`、`mcpServers`、`tools` 提权字段会被忽略并报告诊断。

正文支持 `${PLUGIN_ROOT}`、`${CLAUDE_PLUGIN_ROOT}`、`${CURSOR_PLUGIN_ROOT}` 和 `${user_config.<key>}` 的非敏感设置值。Markdown 内联 shell 语法按文本保留并告警。本地化键分别为 `slashCommands.<id>.label`、`slashCommands.<id>.description`、`agents.<id>.name` 和 `agents.<id>.description`。

输入器中的 `/predict` 和手动预测按钮复用宿主预测服务。加号菜单的命令搜索不占用草稿。宿主将插件短名与个人命令一起消歧，重名时可显式选择带来源的行。用 `/skill` 查看完整技能清单，用 `/mcp` 选择本轮已准入服务、工具或获取外部提示模板。选择工具不执行调用，也不会改写后续回合的偏好。

输入器动作可通过 `allowedPlacements` 声明可供调整的位置，可选 `bar`、`menu`、`more`、`hidden`。声明应包含默认位置，用户总能隐藏按钮。位置只保存稳定标识。交互在当前工作面检查启用状态和输入目标，插入失败时不会把内容转送主聊天。按右方向键、鼠标悬停或长按可发现子操作。只读挂件不需要注册回调。

### 挂件与浮层

挂件可显示静态 `value`，或从同包应用状态读取 `stateBinding: { appId, stateKey, progressKey?, toneKey? }`。进度接受 0–1 比例或 0–100 百分数，色调为 `neutral`、`accent`、`success`、`warning`。使用 `hostBinding` 时选择 `session.context-usage`、`session.rate-limit`、`workspace.git-status`、`mcp.connected-count` 之一。两个绑定互斥，未知读数显示 `—`。

`{"type":"open-popover","appId":"usage","width":280,"height":180}` 以触发按钮或输入框为锚点，按需打开同包应用。尺寸按可用视口定位，声明宽度限制在 240–520 px、高度在 180–560 px。浮层沿用隔离页面桥，`hbs:app-context` 的 `context.surface` 为 `popover`。由遥测挂件打开时，`context.telemetry` 可含 `binding`、`value`、`progress`、`tone`，其中 Git 只传变更数。关闭浮层即回收文档。

### 渠道协议适配器

一个 `contributes.providerAdapters` 条目声明 `id`、`label`、`baseProtocol`（`openai-compatible` 或 `anthropic-messages`）以及至少一项 `catalog`、`declarative` 或 `script`。参见可安装的 [Packet 网关](plugin-author/templates/protocol-adapter/plugin.json) 与[公开类型](../packages/frontend-api/src/plugin.ts)。

`catalog.path` 是所绑定渠道基址下的相对路径。宿主使用渠道自身的认证和代理发送 GET，不跟随重定向。路径由字母、数字、下划线、短横线、波浪线和段内点组成，用斜杠分隔各段。插件不能指定另一个服务地址、认证头或请求正文。`pagination.next` 从原始响应读取游标，`pagination.query` 指定下一页的参数名。空游标结束，重复游标或返回网址时报告失败。停用、切包或进入安全模式会使旧绑定失效。

`catalog.items` 指向数组，`fields.id` 指向每行的模型 ID，其余字段按需映射。各级字段用点相连。通用操作写入 `operations`，按模型返回的能力标记可用 `capabilityMap` 映射。映射只描述服务声明，能否用于媒体生成、实时会话或工具还取决于实际传输与权限。清单加载时离线校验 `examples[].payload` 的映射结果与 `expected`，不启动脚本、不发送样例。刷新和连接测试访问渠道，模型验证会实际调用模型并可能产生费用。

优先用声明规则处理字段差异。`extraBody` 增补或覆盖请求字段，`omitParameters` 移除参数。`outputLimitField` 重命名已发送的 `max_completion_tokens` 或 `max_tokens`，未指定上限时不会补值。`reasoningFieldMap.requestField` 指定接收推理等级的请求字段，`responseDeltaField`、`responseMessageField` 分别指定流式增量和完整消息中的推理文本字段。`toolSchemaPolicy` 可设置 `stripStrict`、`stripDollarSchema` 和 `stripAdditionalProperties`。推理请求先应用声明规则，再运行脚本。

脚本在每次请求独立的 QuickJS 环境运行，使用 `module.exports` 或同名全局函数。输入输出为同步 JSON。仅实现网关实际需要的函数。

| 函数 | 输入 | 返回值 |
| --- | --- | --- |
| `transformRequest` | `{ body, stream, model }` | 请求体，或 `{ body, extraHeaders? }` |
| `transformCatalog` | `{ json }` | 启用 `catalog` 时，按页将去除凭据的响应整理为供 `items` 和 `fields` 读取的对象，不能改写分页 |
| `transformSseEvent` | `{ event?, data, state }` | `{ dataFrames?, state? }`，帧为对应基座协议的标准流式事件（OpenAI chunk / `"[DONE]"` 或 Anthropic `message_start`、`content_block_delta` 等事件对象），状态限当前请求 |
| `transformResponse` | `{ status, bodyText, json? }` | 对应基座协议的标准完整响应对象（Chat Completion 或 Anthropic Message） |
| `transformError` | `{ status, bodyText }` | `{ message, code? }` 或 `null` |

端点、认证和联网均由渠道持有，沙箱仅取得协议数据。工具调用的 ID、名称、增量参数及结束原因应完整传给宿主。用 `configure_provider` 的 `configure` 将 `protocolAdapterId` 设为 `<packageId>:<adapterId>`，再用同一渠道和模型执行 `verify`，检查 `inference.ok`。空串或 `null` 清除绑定。停用插件或进入安全模式后，渠道保留绑定并报告不可用。

### 生命周期 Hooks

在 `contributes.hooks` 中声明 `id`、`name`、`event` 和 `type`。可选 `matcher` 为正则表达式。兼容生态包的 `hooks/hooks.json`，例如下列会话开始提示。

```json
{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "prompt", "prompt": "审阅结论请附文件位置。" }] }] } }
```

支持的事件为 `SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`PostCompact`、`SubagentStart`、`SubagentStop`、`Stop`、`Interrupt`、`PreModelRequest`、`PostModelRequest`、`TurnEnd`、`BeforeCommit`。`PermissionRequest` 由宿主保留，插件声明该事件会收到诊断。

优先使用 `type: "prompt"`，在 `prompt` 中写事件需要补充的上下文，可设 `defaultEnabled`。宿主插值包根和非敏感设置后，按辅助上下文预算投递给该会话的模型请求。关闭会话会清理待发提示。需要运行本机程序时才使用 `type: "command"`，填写 `command`，可附 Windows 专用的 `commandWindows` 和正数 `timeoutSeconds`。用户可在插件详情审阅原文并单独信任该命令；新安装或更新产生新安装代次后，命令须重新授信。授权由宿主存储并绑定命令原文摘要，插件状态、清单和管理工具均不能授予。

命令运行时可读取宿主注入的包根 `PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT` 与私有数据目录 `PLUGIN_DATA` / `CLAUDE_PLUGIN_DATA`。停用、卸载或进入安全模式会撤下插件 Hooks。「智能体 → Hooks」只读展示启用插件提供的条目。

## 页面桥与可选能力

页面运行在 opaque origin 的隔离 iframe 中。CSP 将资源与 `connect-src` 限定到文档专属的 `hbs-extension://<token>`。子资源返回 `access-control-allow-origin: *` 供隔离页面加载模块，token 为不可预测的 128 位值。更新、停用或重载后旧 frame 身份失效。

页面仅通过 `postMessage` 与 `parent` 通信，校验 `event.source === parent` 并按 `requestId` 匹配回执。

1. 监听 `{ channel: 'hbs:app-ready', capabilities, workspaceId?, workspaceName? }`（实际权限以 `ready` 授予值为准）。
2. 发送 `{ channel: 'hbs:app', requestId, type, ...params }`，接收 `{ channel: 'hbs:app-result', requestId, result }`（`{ ok: true, value }` 或 `{ ok: false, error }`）。
3. 免声明的 `state:get` / `state:set` 提供当前插件自身的整对象 JSON 状态读写。

`placement: "workspace", scope: "workbench"` 的应用跨工作区保活。从 `hbs:app-context` 读取 `active`、`queryParams`。使用自有顶栏时设 `chrome: "frameless"`。开启 `sidebarSync` 后，`sidebar` 同步侧栏宽度、收起与悬停状态，配合 `workbenchV1` 可发 `workbench:sidebar-hover`。

活动栏、输入器、加号菜单和上下文栏的动作与交互挂件支持 `quickActions`。动态项通过 `stateBinding.quickActionsKey` 覆盖同 ID 静态项，`open-app.params` 按字符串查询参数传递。

普通有状态应用可声明 `apps[].closeHandshake: true`。收到 `hbs:app-closing` 后刷盘，回传原 `requestId` 与 `settled: true`。更新取消时收到 `hbs:app-close-cancelled` 后恢复编辑。Documents 另有[关闭握手](#documents-消费者需要的规则)。

按用途在 `apps[].requirements` 声明[界面与输入](#界面与输入权限)、[工作区与文件](#工作区与文件权限)、[推理与媒体](#推理与媒体权限)或[服务与任务](#服务与任务权限)能力。

### 界面与输入权限

| 能力 | 访问值 | 页面消息与范围 |
| --- | --- | --- |
| `uiEnvironmentV1` | `read` | `hbs:ui-environment`（tokens、theme、language、可选 `languageMessages`、`fileIconMode`、导航 `shortcuts`） |
| `uiInteractionsV1` | `request` | 请求宿主显示带插件来源的业务确认或通知，详见[公共界面控件](#公共界面控件)。 |
| `workbenchV1` | `self` | `workbench:open-instance` 打开新视图实例、`workbench:shortcut` 快捷键转发；配合领域能力可发 `workbench:action` |
| `shellCustomizationV1` | `read` / `read-write` | `shell-customization:get/update` 与 `hbs:shell-customization-changed`（读写当前插件归属的运行时 CSS 与 `sidebarSide` / `dockSide`；停用包或触发 `Ctrl+Alt+Shift+S` 安全模式即回退宿主默认） |
| `commandPickerV1` | `request` 或 `read` | [宿主命令选择和本页快捷目录](#宿主命令选择和本页快捷目录) |
| `modelPickerV1` | `request` / `read` | [宿主模型选择器](#模型选择与用途路由)提供页面局部选择、重新读取与失效。仅 `read` 允许受限自绘目录，实际推理需另获执行能力。 |
| `predictionV1` | `read` / `read-write` | `prediction:suggest` 接收 `request`，支持补全、下一条指令、场景与最近对话、定向要求、排除项、条数。以 `predictionRequestId` 取消本文档请求。反馈和重置需要写权限，画像按安装实例和 `profileScopeKey` 保存。 |
| `modalityV1` | `read-write`，`modalities` 数组 | `modality:get-capabilities` 返回当前授权且已配置的子模态。支持 `tts-synthesize`、`stt-transcribe`、`image-generate`、`video-generate` 及实时语音 `live-voice-open` / `live-voice-audio` / `live-voice-end-input`。STT 接受包内媒体文件名或 base64 音频，图像参考使用同包媒体；使用同一 `operationId` 调用 `modality:cancel`。 |

### 工作区与文件权限

| 能力 | 访问值 | 页面消息与范围 |
| --- | --- | --- |
| `workspaceSlotsV1` | `read` / `read-write` | `workspace-slots:request` 与 `hbs:workbench-changed`（仅限当前插件自己在 `contributes.workspaceSlots` 声明的通道：读取挂载在本通道的工作区投影、调起宿主原生多目录「工作区设置」新建/编辑弹窗、关联已有工作区、从本通道移出以及进入/退出项目协作态） |
| `browserV1` | `read` / `read-write` | `browser:request` 与 `hbs:workbench-changed`（`scope: 'workbench'` 仅限 Host 随包内置插件，第三方包强制钳制为 `workspace`；原生视口由父壳裁剪定位；读写工作面可给 `open/search/createTab` 传入 `ownerSessionId`，内置秘书可指定秘书家族会话；`inspectImportSources({ sourceId? })` 返回来源及可选密码/Cookie/历史计数，配合 `workbench:action` `{ type: 'open-browser-import' }` 唤起原生导入并在导入后广播 `saved-data` 事件） |
| `terminalV1` | `read` / `read-write` | `terminal:request` 与 `hbs:workbench-changed` 用于用户 PTY 创建、输入、输出和关闭。默认订阅收到完整可见状态。调用 `getState({ outputEvents: 'offsets' })` 后，插件可用 `HbsPluginHostMessage<'offsets'>` 接收增量事件。纯输出事件携带 `baseRevision`、`revision` 和各可见终端的字节水位。消费者在版本断档时重新取状态，按 offset 读取 VT 原文。`scope: 'workbench'` 仅限 Host 随包内置插件，第三方包须绑定工作区且不回退至 `os.homedir()`。 |
| `gitReviewV1` | `read` / `read-write` | `git-review:request`（始终绑定工作区，复用 Git owner 修订与恢复记录） |
| `documentsV1` | `read` / `read-write` | `documents:request` 绑定打开时的工作区，遵循[文档编辑与关闭握手](#documents-消费者需要的规则) |
| `fileLeasesV1` | `read` / `read-write` | 大文件使用 `fileLeasesV1`。通过 `file-leases:pick` 取得当前文档的 `leaseId` 和支持 Range 的 `streamUrl`，支持 `file-leases:list` / `file-leases:revoke` 及拖放推送事件（`type: 'dropped'`）。同包 stdio MCP 从 `_meta.hbsFileLeases` 按 ID 读取原件。读写文档可用 `save-stream-begin/chunk/finish/abort` 分块保存，已挂载的可写槽位可用 `import-file-lease` 导入。 |

### 推理与媒体权限

| 能力 | 访问值 | 页面消息与范围 |
| --- | --- | --- |
| `agentRuntimeV1` | `read-write`，`scope: "extension"` | [`agent-runtime:run-turn`](#文件模型与媒体请求) 接收图片媒体文件名和同包 MCP 本地键。`hbs:workbench-changed` 按 `turnId` 发布增量与终态。用 `agent-runtime:abort-turn` 和 `turnId` 取消。见[私有会话](#插件会话与账号连接)、[角色存档](#多角色与存档)、[记忆](#受管记忆集合) |
| `modalityV1` | `read-write`，`modalities` 数组 | `modality:get-capabilities` 返回授权且已配置的子模态。支持 `tts-synthesize`、`stt-transcribe`（包内媒体文件名或 base64 音频）、[图像与视频](#图片与视频生成)、[3D](#3d-生成)、[实时语音](#文件模型与媒体请求)。取消用 `modality:cancel` 与原 `operationId` |
| `runtimePreviewV1` | `read-write` | 向已打开的会话发布当前应用的活动卡，接收用户选择的动作并回传结果。见[运行预览](#运行预览)。 |
| `viewportSnapshotV1` | `read-write` | `viewport-snapshot:capture` 用独立临时分区打开指定应用或同包视图。页面接收带 `snapshotMode: true` 的 `hbs:app-context`。异步绘制可先将 `document.documentElement.dataset.hbsSnapshotReady` 设为 `'false'`，完成后设为 `'true'`。返回 PNG 媒体回执及像素尺寸。 |
| `mediaPreviewV1` | `read` / `read-write` | `media-preview:open` 唤起宿主顶层多媒体灯箱（图片缩放平移、音视频播放、内嵌资源的 GLB/glTF 及 OBJ、STL、PLY 几何预览、多图导览）或文件预览弹窗（PDF、Office、Markdown、CSV/TSV、代码、压缩包、Notebook）；`read-write` 额外支持 `media-preview:edit-image` 与灯箱原地画笔/裁剪/马赛克标注，编辑、引用与移除动作通过 `hbs:workbench-changed`（`capability: 'mediaPreviewV1'`）回传。仅接受本帧 `hbs-extension://<token>/`、宿主签发的 `hbs-media://`、内联 `base64` 或同帧已授权的 `workspaceSlotsV1` / `assistantHubV1` 来源。 |
| `contextPolicyV1` | `read` / `read-write` | 实验性保留能力 |

### 服务与任务权限

| 能力 | 访问值 | 页面消息与范围 |
| --- | --- | --- |
| `pluginServiceV1` | `read` / `read-write` | `plugin-service:call` 使用包内 MCP 的本地键。只读文档可调用声明了 `readOnlyHint` 的工具或该 requirement 的 `readOnlyTools`。可选 `server` 将文档绑定到一个服务。服务结果的 `structuredContent._hbsEvents` 按服务授权推送到同包页面。写权限可用 `plugin-service:store-media` 将媒体保存到 `${PLUGIN_DATA}/media/`，回执 URL 供当前文档加载。 |
| `assistantHubV1` | `read` / `read-write` | `scope: "workbench"`，用 [秘书页面桥](#秘书页面桥) 管理联系人、历史、消息、审批与跟进 |
| `connectionsV1` | `read` / `read-write`，可选 `providers` 过滤 | `connections:list` 与 `probe-cli` 支持只读；`connect-cli`（另需 `confirmed: true`）、`start-oauth`、`upgrade-scopes`、`cancel-oauth`、`disconnect` 需要 `read-write` |
| `actionProposalsV1` | `read-write` | `action-proposals:create` / `list` / `resolve` / `decisions` / `ack`，按安装实例隔离[提案与回执](#账号与提案) |
| `backgroundTasksV1` | `read` / `read-write` | [托管后台任务](#托管后台任务)的状态与结果查询、资料提交和回执。运行资格由用户另行授予 |
| `businessCapabilitiesV1` | `read` / `read-write` | [共享业务能力](#共享业务能力)的清单查询（`capability:list` / `inspect`）与受控执行（`capability:run` / `status` / `cancel` / `ack`） |
| `automationsV1` | `read` / `read-write` | `automations:dry-run` / `list` / `runs` 读取与单次试查。`create` / `pause` / `resume` / `delete` 管理定时任务，见[账号与提案](#账号与提案) |

### 文件、模型与媒体请求

`workspace-slots:request` 的文件动作接受集合 `id`、`rootIndex`（从 0 开始，默认 0）及 `relativePath`。`list-dir` 返回名称与种类，`stat` 返回种类、大小与修改时间，`read-text` 返回 UTF-8 文本。`write-text`、`mkdir`、`delete-path` 需要写权限。宿主校验当前挂载及规范路径，保护 `.git` 和 `.hongbaoshu`。`resolve-asset-url` 返回本文档的资源 URL。包内静态文件、插件私有媒体、槽位资产与宿主媒体支持单段 HTTP Range。宿主向本包 stdio 服务的 `tools/call._meta.hbsWorkspaceSlots` 提供槽位 ID、项目及可用的规范根目录。

`agent-runtime:run-turn` 可指定 `modelTier`、`responseJsonSchema`、`sampling`、`envelopeMode`、`skills`（显式模型优先。`fast`、`balanced`、`deep` 对应用户在「能力路由 → 插件 → 模型档位」指定的目标。直接请求未分配的档位时沿用默认原生模型。已分配的目标失效会报错，推理强度由 `thinkingTier` 设置）。`ephemeral: true` 使用独立单次采样（同键可并行，可回报模型提出的工具调用）；缺省按安装实例、应用、角色范围和 `sessionKey` 续接持久私有回合，完成事件可带输入、输出、缓存输入 Token 与 `finishReason`。私有会话的列出、归档、移入回收站、恢复、删除和开启新篇章详见[插件会话与账号连接](#插件会话与账号连接)。

TTS、图像与视频结果的 `mediaUrl` 形如 `hbs-extension://<token>/__host-media/<leaseId>`，文档退场时回收。实时语音经 `modality:live-voice-open`（返回操作句柄与采样率）、`live-voice-audio`（PCM16）与 `live-voice-end-input` 交互，音频与转写随 `hbs:workbench-changed` 送达；未配置通道返回 `not_configured`。语音的语言、语速与风格提示随支持选项的渠道生效。

### 宿主命令选择和本页快捷目录

独立页面用 `{"capability":"commandPickerV1","access":"request"}` 申请宿主选择器（并在 `hbs:app-ready` 中核对 `capabilities.commandPickerV1` 与 `ui.services` 中的 `'command-picker'`）。需要在本页自行绘制快捷栏时单独声明 `read`。查看 [普通 JS 示例](../examples/extensions/command-picker/plugin.json) 和 [公开类型](../packages/frontend-api/src/commandPicker.ts)。

- 在当前页面的用户操作中发送 `command-picker:open`，传入 `target`，包括 `objectId`、`inputTarget`、`revision` 及可选的 `projectId`。这些是本页的对象标识，请勿提供宿主会话名或文件路径。传 `layout: true` 可让用户在宿主界面调整位置。
- `command-picker:list` 仅对 `read` 开放。普通页面可见本包插入动作及用户明确共享的个人文本模板。返回项包含显示名、来源、位置和临时 `candidate`，选用时传回 `open` 由宿主再次确认。不可持久化候选。项目、角色或输入切换后调用 `command-picker:invalidate`，重新读取。
- 宿主返回 `{kind:"draft",text}` 或取消。页面应用前还要复核输入版本，仅写入自身的可编辑草稿。秘书的预测入口使用本身的场景服务。选择器不向其他页面开放秘书预测、模型调用、自动化、工具权限或原始工作台内容。主聊天草稿引用仍走 `conversationDraftsV1`。

### 模型选择与用途路由

参见 [独立 HTML 示例](../examples/extensions/model-picker/plugin.json)和[可移植类型](../packages/frontend-api/src/modelPicker.ts)。在 `apps[].requirements` 加入下列声明即可使用宿主对话框。页面读取 `hbs:app-ready.capabilities.modelPickerV1` 和 `ui.services` 中的 `model-picker`。该能力不授予账户管理、模型调用或工作区读取权限。

```json
{"capability":"modelPickerV1","access":"request","purposes":[{"id":"dialogue","label":"角色对话","capabilities":["chat"]}]}
```

- 「插件 → 任务分配」和插件的任务设置共用用途绑定。文字生成、结构化提取和媒体理解可绑定模型档位，档位未指定时显式绑定的任务不可用。按任务或用途、插件、全局能力的顺序查找。上级关闭与仅本机限制始终有效。选择目标不授予共享服务调用权限。
- `model-picker:open` 需在当前页面的用户操作中发出，传 `query` 和可选 `persist`（默认仅在当前文档使用）。用户取消返回 `null`。宿主按安装实例、应用、工作区及业务对象保留偏好。用户可选择固定目标、跟随应用默认、按需匹配、已配置的档位或公共能力路由。声明的用途出现在「能力路由」的插件范围内。持久选择固定目标时，只有用户在宿主界面明确选择同步设置用途默认值，才会同时更新该用途路由。它不会修改其他应用或全局模型。
- `query.scope` 必填 `purpose`、`objectId`、`inputTarget` 与 `stateVersion`，另可传 `roleId`、`sessionKey`、`sessionProfileId` 和成对的 `workspaceSlotId`、`workspaceCollectionId`（需已授权挂载）。`query.requires` 与用途声明的 `capabilities` 合并，默认对话。可用 `localOnly: true` 进一步限制为本机，可用 `parameters` 选择呈现推理档位、上下文及输出容量。用户、渠道及用途已有约束不会因请求而放宽。
- 自绘菜单另用 `access: "read"`，向 `model-picker:list` 传 `query`，返回可见候选的标签、来源类型、能力和可用参数。将候选的 `candidate` 连同原查询交给 `model-picker:open` 预选，最终选择由用户在宿主界面确认。不能把候选直接用于执行。
- `model-picker:read` 传同一查询读取持久偏好，在当前文档取得新的 `ref`。无偏好返回 `null`。固定目标失效时 `available` 为 `false`，请用户重选。编辑、切换角色或读档时，先发 `model-picker:invalidate` 并传 `inputTarget`，丢弃历史回执，递增 `stateVersion` 再读。旧文档句柄、旧安装及版本的绑定不可复用。打包项目只带推荐条件，导入后重新选择。
- 启用上述选择能力的应用在 `agent-runtime:run-turn` 的 `request` 携带 `modelBinding: {ref, scope}`，令 `sessionKey` 对应所选范围的同名字段或缺省时的 `objectId`，并保持 `sessionProfileId` 一致。不能另传 `modelId`、`modelTier` 或 `thinkingTier`。图像生成、图像编辑、视频、TTS 和整段 STT 使用同样的 `request.modelBinding`，不另传视频型号。实时通话通过 `modality:live-voice-open` 的顶层 `modelBinding` 使用已支持的通话渠道，后续音频按 `operationId` 发送。实时通话不进入通用后台任务或用途路由。所有执行仍需对应的 `agentRuntimeV1` 或 `modalityV1` 授权。

### 预测场景与候选

普通文本输入器可使用 `loadPluginUi(ui, 'prediction', url => import(url))` 加载共享控件，再调用 `mountPrediction(textarea, view)`。在输入器上方提供空的 `mount` 容器，输入框和预览层放在同一个 CSS Grid 单元格（1 / 1）。有状态行时把容器放在行尾，无状态行时在输入器外提供定位参照并设置 `floating: true`。所有候选均在插入点显示灰字，长内容在输入框内滚动。组件返回卸载函数，不会写入草稿或请求模型。切换候选时更新视图，按钮通过回调交给输入器执行。见 [HbsPredictionView](../packages/frontend-api/src/pluginUi.ts)。

截图、窗口失焦和短暂隐藏只暂停展示。恢复时核对输入目标、场景版本、权限和草稿。移动光标时暂停采纳，回到原位置可继续。只有用户主动忽略才记录 `dismissed`。

场景查询使用同一个 `predictionV1` 授权，要求有效的 `scene.inputTarget` 和 `scene.stateVersion`。切换对象、参与者、文档、读档版本或撤权后，请放弃原候选及尚未完成的请求。

- `prediction:environment` 传入 `scene` 和 `fields`，只读查询本机时间 `clock`、本场景声明的 `simulationTime`（字段名 `simulation`）及 `historyEnabled`。该请求不会创建宿主会话、联网或消耗模型额度。
- 听写整理需同一文档已获 `predictionV1` 和 `modalityV1` 的 `stt`，随包秘书使用其获准的秘书输入入口。用户在语音设置中允许扩展并选择整理模型后，可用 `prediction:dictation-check` 携带 `scene` 查询 `enabled`。场景还须包含 `objectId` 和 `instanceId`。用 `prediction:dictation` 传同一场景、`predictionRequestId` 和已转写的 `text`。只在 `status` 为 `reviewed` 且输入版本仍匹配时展示备选文字，保留原稿和原始转写。使用 `prediction:cancel` 取消。整理不授予麦克风、录音读取、画像、历史或执行权限。
- `prediction:history` 需要读写权限、用户为对应安装开启历史及场景的 `objectId`。用 `scene.anchorId` 标记当前业务记录。未指定时以对象为锚点。传入 `query.before` 翻页，用 `change` 收藏、删除、受理反馈或清理。`clear` 删除该锚点当前版本，`clear_object` 清理这一应用与业务分区内的历次版本，删除业务对象时请同时调用。历史只提供文字，不恢复可执行句柄。
- 普通下一条建议在上述条件满足时保存，续写仅可凭仍有效的 `receiptId` 和候选序号 `index` 主动收藏。新窗口应先从本机读取，复核版本、草稿与焦点后再展示。参见[公开类型](../packages/frontend-api/src/prediction.ts)。

`prediction:suggest` 返回 `predictionRequestId` 和 `candidates` 字符串数组。无会话的应用需要用户配置可用的预测目标。只投影该角色能看见的事实到 `sceneContext` 和 `recentTurns`。可用 `recentTurns[].messageId` 传入本地消息标识，标识不进入模型输入。随包秘书在撤权后逐条排除已失效或无法确认来源的历史气泡。请勿直接转发整个状态树、执行令牌、隐藏剧情或其他角色的私有记录。输入器持有草稿和发送权。

- 可选 `scene` 包含 `objectId`、`instanceId`、`timelineId`、`participantId`、`inputTarget`、`sessionProfileId` 和 `rolePlay`。宿主按安装、应用和工作区绑定隔离该范围的 `profileScopeKey`。同包 `sessionProfileId` 仅用于校验归属，不导入私有历史、工具和角色指令。省略 `scene` 时仍按安装、应用和工作区绑定隔离。
- 可选的 `scene.workspaceSlotId` 和 `scene.workspaceCollectionId` 成对传入。宿主检查本文档的 `workspaceSlotsV1` 和该插件在项目中的有效挂载。可用 `contextBlocks` 传入已投影的场景资料，每条都要声明 `visibility: "user"`，只有标题和正文用于预测。插件应先按用户视角筛选，宿主无法从纯文本判断剧情可见性。
- `scene.timelineId` 参与预测历史与反馈分区。读档或分叉应换新值。使用下文的[受管角色](#多角色与存档)时，传当前的 `instanceId` 和 `timelineId`，用 `participantId` 指向角色，并设置 `rolePlay: true`。角色预测不会引入现实用户的写作画像。独立场景可参考[预测示例](../examples/extensions/prediction-scenes/ui/scene.mjs)。
- `scene.stateVersion` 记录本轮状态版本，不参加长期画像分区。每个文档同一输入目标仅保留最近一次带场景的请求。读档、换角色、编辑和关页时发送 `prediction:cancel` 并检查本地版本，丢弃过时结果。
- 宿主撤销已返回的场景候选时向原文档发送 `hbs:workbench-changed`，其中 `capability` 为 `predictionV1`。收到 `value.type === "expired"` 后，只移除匹配 `value.receiptId` 的建议，保留用户已编辑的草稿。
- 返回可选 `receiptId` 时，页面可用 `prediction:observe` 回传该句柄及 `event`，包括 `shown`、`switched`、`partial`、`accepted`、`edited`、`sent`、`dismissed`、`expired`。后三者结束回执。写入场景学习反馈时，在结束前通过 `prediction:record-feedback` 的 `request` 附上原 `scene` 和 `receiptId`。重置画像用 `prediction:reset-profile` 携带 `scene` 和 `profileScopeKey`。旧宿主未返回句柄时可仅显示候选。

### 公共界面控件

插件可自由绘制界面，也可在应用的 `requirements` 中按需声明以下两项。旧宿主可忽略可选能力。

```json
[
  { "capability": "uiEnvironmentV1", "access": "read", "optional": true },
  { "capability": "uiInteractionsV1", "access": "request", "optional": true }
]
```

接收经来源校验的 `hbs:app-ready`，检查 `ui.version === 1` 和实际列出的 `modules`、`services`。环境消息继续按[页面桥约定](#页面桥与可选能力)接收，更新文档语言和主题变量。加载例子中的 `ready` 是这次握手的内容，`input` 是已挂载的输入，`onDispose` 由页面登记清理动作。

```js
import { loadPluginUi } from '@hongbaoshu/frontend-api/plugin'

async function bindCalendar(ready, input, onDispose) {
  const ui = ready.ui
  if (ui?.version !== 1 || !ui.modules.includes('calendar')) return
  let disposed = false, detach
  onDispose(() => { disposed = true; detach?.() })
  const calendar = await loadPluginUi(ui, 'calendar', url => import(url))
  if (!disposed) detach = calendar.enhanceDateField(input)
}
```

| v1 模块 | 公开用法 |
| --- | --- |
| `controls` | 给独立的 `text` 或 `search` 输入调用 `enhanceSearch(input, { clearLabel })`，保留可访问名称。给单选框调用 `enhanceSelect(select)`。长列表可传第二个参数 `{ searchLabel, emptyLabel }` 启用搜索面板，传入本地化的搜索提示和无结果文案。选项可通过 `data-hbs-label`、`data-hbs-detail` 和 `data-hbs-keywords` 提供标题、次行和检索词。选中后原控件派发 `input`、`change`。每次挂载返回清理函数。也可只加载样式并使用 `.hbs-button`、`.hbs-input`、`.hbs-select`，按钮可设 `data-variant="primary"` 或 `"danger"`。 |
| `calendar` | `enhanceDateField(input, { end, locale, timeZone })` 支持 `date`、`time`、`datetime-local`，选填的 `end` 是另一个日期输入。点击字段打开面板，可输入时分、点击上下箭头、拖动滑块或悬停滚动。可选的 `timeZone` 回调为纯时间字段的“现在”返回 IANA 时区名，省略时跟随系统。应用自行解释保存的本地时间。确认一段范围时先写两端再派发事件。 |

无构建页面也可以在检查模块可用后，从当前文档的 `/__hbs-ui/v1/` 导入对应的 `controls.mjs`、`calendar.mjs` 并加载同名 CSS。资源由宿主离线提供，路径相对当前文档的资源源解析。使用 `loadPluginUi` 时由调用方提供动态导入函数。不要在阻塞初始页面加载的模块顶层等待握手。加载失败时保留原输入并提示错误。可参考[秘书的挂载与清理](secretary/ui/view.mjs)。

公共主题变量为 `--hbs-color-surface`、`--hbs-color-text`、`--hbs-color-accent`、`--hbs-color-danger`、`--hbs-radius-control`、`--hbs-control-height`、`--hbs-control-padding`、`--hbs-shadow-popup`。局部调整可覆盖这些变量。兼容改版随下次加载生效，依赖公开函数、值、事件和样式入口即可。内部节点、第三方库类名和 React 模板可随版本改变。

仅需确认或通知时可单独声明 `uiInteractionsV1`。通过已有的 `hbs:app` 请求发送，确认服务返回布尔值，通知成功返回 `null`。下例的 `request` 按 `requestId` 匹配回执并取成功结果。

```js
if (ready.ui?.version === 1 && ready.ui.services.includes('confirm')) {
  const accepted = await request('ui:confirm', {
    title: '移除这条草稿？', body: draft.name, label: '移除', tone: 'danger'
  })
  if (accepted && isCurrent(draft)) {
    await removeDraft(draft)
    if (ready.ui.services.includes('notify')) {
      await request('ui:notify', { message: '已移除草稿', tone: 'success' })
    }
  }
}
```

确认使用纯文本标题和正文，按钮文案可选，`tone` 支持 `primary`、`danger`。通知支持 `info`、`success`、`warning`、`error`。来源由宿主标明。已有未决确认时，插件的新请求按取消处理。关闭或重新载入后旧决定失效。确认仅表示一次界面选择，后续操作仍由原接口检查目标、版本与权限。

### 音视频交付到草稿

`conversation-drafts:attach-media` 由用户在导出结果上发起。传入 `destination`、不含目录的 `name`、导出时的 `byteLength` 和 `revision`（`sha256:` 加 64 位小写十六进制），以及当前页面的完整 `hbs-extension://` 资源 `url`。私有媒体须来自同包 `pluginServiceV1` 的 `/__plugin-data/media/`，挂载文件须持有 `workspaceSlotsV1` 签发且仍有效的槽位地址。宿主按文件句柄核验媒体签名、版本和来源权限，复制期间切换目标或撤销授权会阻止投递。

用户发送后，会话根据自身历史记录播放独立副本。相同版本在同一份草稿中只保留一份。插件页面关闭或工作区解除挂载后，旧地址不能发起新的投递。

### 插件会话与账号连接

- **私有会话**。同一安装中各应用的会话、事件和取消操作隔离。`agent-runtime:run-turn` 的 `request.history` 默认为 `append`。`restart` 在当前持久会话开始新活动，旧消息保留，模型从新边界读取。`new-chapter` 归档当前篇章并用同键建立新篇章。正在运行的回合需要先完成或取消。临时推理 `ephemeral: true` 不接受历史策略。
- **生命周期**。`agent-runtime:list-sessions` 按 `state`（默认 `active`，另支持 `archived`、`trashed`、`all`）与 `query` 查询当前应用会话。`archive-session`、`unarchive-session`、`trash-session`、`restore-session`、`delete-session` 均带 `agent-runtime:` 前缀。按 `sessionId` 精确操作，未绑定角色时也可按 `sessionKey` 操作。删除历史需要显式使用 `delete-session`。恢复时保留原归档状态。
- 使用 `agent-runtime:context` [检查装配与请求索引](../packages/frontend-api/src/extensionAgentRuntime.ts)。传入 `{sessionKey, history?, scope?, memoryBudget?}`，返回当前选择的 `preview` 和同键当前篇章的 `requests`。预览包含历史策略和可选的角色记忆选择，查询不会启动推理。索引包含活动、请求、工具声明版本、消息数与已上报用量，省略聊天和指令原文。取消、异常或用量缺失时，不能把缺失值计作零。
- 按篇章回查时，向同一接口传入 `{sessionId, scope?}`。从 `agent-runtime:list-sessions` 取得目标 ID，角色篇章还需携带当前有效且匹配的 `scope`。结果包括 `sessionId`、`state` 和 `requests`。这个查询只读，保留目标篇章的活动或归档状态，不返回当前装配预览。不可混用会话键、历史策略或记忆预算。回收站、其他应用、其他安装和已失效时间线的记录不可读取。

#### 账号与提案

- `connectionsV1` 按安装实例管理。OAuth 默认使用系统浏览器。Google / Microsoft 支持 `mail.read`、`mail.send`、`calendar.read`、`calendar.write`、`drive.read`、`contacts.read`。增量授权复用 `connectionId`。连接摘要含已授 scope 与同域浏览器会话标记，归档或标已读缺修改权限时返回权限错误。
- CLI 连接前展示账号并经用户确认。Google CLI 由本机 CLI 代办固定操作。安装详情在 `app.serviceRequirements` 中显示服务权限并保留 `providers` 过滤。
- `actionProposalsV1` 提交标题、摘要、按钮文案、JSON 载荷、可选草稿与勾选项。`resolve` 时由宿主展示最终草稿与选择项，用户取消则继续待决。页面重开后读取 `decisions`，按 `proposalId` 去重执行，完成后用 `ack` 标为 `executed`。邮件与 PR 确认回执按提案 ID 复用，提交后断连保留待核对状态。
- `automations:dry-run` 返回核查范围、样本数、可能提醒与跳过类别。变更已有任务时传任务 ID 与 `expected_revision`。

### 多角色与存档

[山门见闻](../examples/extensions/role-memory/README.md)展示只使用 `agentRuntimeV1` 的接入方式。[公开类型](../packages/frontend-api/src/memory.ts)定义业务实例、时间线、角色和记忆操作。宿主以文档所属安装和应用为授权边界。同一应用可以管理自己创建的多个角色，插件负责决定当前视角可以获得哪些世界事件。

1. 用 `agent-runtime:instance` 的 `create` 操作提交新的 `instanceId` 和 `subjects: [{subjectId, cardVersion, roleInstructions}]`。同名实例不能覆盖。重开时用 `inspect` 读取当前时间线、已固定的角色卡和保存点。发布新版本的卡时，新存档可使用新实例。
2. 从返回值构造 `scope = {instanceId, timelineId, revision, subjectId}`。把它传给 `agent-runtime:memory`、`agent-runtime:context` 或 `agent-runtime:run-turn` 的 `request.scope`。角色只使用自身私有记忆，不自动继承应用获准的个人集合。带范围的回合使用固定角色指令，不能再传 `roleInstructions`。默认按 3000 个估算 tokens 选择整条记忆，可用 `memoryBudget` 调整，0 关闭本次记忆追加。多角色并发时按 `turnId` 取消，处理事件时核对返回的 `scope` 与 `turnId`。
   在同一时间线移除角色私有记忆后，宿主取消该角色已失效的在途回合，发出不含旧内容的 `turn_failed`。应用应丢弃该回合暂存的增量。下次延续原篇章时，宿主重建活动以隔离旧答复和摘要，原始篇章仍保留。预览根据最近一次请求判断是否需要重建，实际请求按持久会话再次核验。因记忆失效而重建时，`history` 为 `restart`，`restartReason` 为 `memory`。
3. 向 `agent-runtime:instance` 发送 `{action:'checkpoint', instanceId, timelineId, revision}` 保存当前有效私有条目的版本，取得 `checkpointId`。同实例的 `restore` 还需提供该 ID 和**当前**时间线信息。恢复产生新时间线，代次 `revision` 递增，条目在新集合独立计版。旧请求、待整理素材和会话历史不会接入新分支。发生冲突时先重新读取实例，不能给旧结果换上新编号重交。
4. 同步保存世界状态、任务进度和插件自有资料，按视角决定信息传播。宿主保存点只覆盖上述角色记忆。角色私有 Dream 只接收该角色获准了解的素材，不能借此修改世界状态、写入个人偏好或调用模型。自有后台执行和交付需在提交时复核时间线。

### 受管记忆集合

已获 `agentRuntimeV1` 的应用可通过 `agent-runtime:memory` 使用[受管记忆请求](../packages/frontend-api/src/memory.ts)。宿主根据当前文档、安装实例和应用 ID 定位私有集合。调用方不能通过提交其他角色或集合 ID 扩大范围。个人集合需要用户在「记忆与共享」中另行授权，应用仅可读取。重新安装不会沿用旧授权。

```ts
const request: HbsPluginRequest = {
  channel: 'hbs:app', requestId: crypto.randomUUID(), type: 'agent-runtime:memory',
  request: { action: 'assemble', budget: 3000 },
}
```

`search` 返回当前可读条目。`assemble` 返回完整条目的渲染文本、估算成本、选中版本和未选理由。应用自行决定本次推理是否使用结果。`save` 和 `remove` 只操作应用私有集合。编辑时带上读到的 `expectedVersion`，新建时可传 0。共享权被撤销后，应用应丢弃缓存并重新读取。宿主不能替插件清理插件自行复制到外部的内容。内置秘书用 `assistantHubV1` 的 `memory` 管理面核对角色范围、修改授权和预览遗忘影响。

应用可以分两步复用 [Dream 整理](../electron/services/harness/memory/app-dream.ts)。这两个操作都不调用模型、不增加能力授权。

1. 向 `agent-runtime:memory` 发送 `{ action: 'dream_prepare', evidence: [{ id, revision, text, at }] }`。只提供本应用获准学习的素材，`at` 为毫秒时间戳，同一事件修订的 ID 和版本应稳定。无新材料时返回 `pending: false`，否则返回 `snapshot` 和 `prompt`。可用 `instructions` 指定整理准则。只向已有授权的推理任务交付提示词。
2. 解析模型返回的 JSON，提交 `{ action: 'dream_commit', snapshot, result }`。只支持私有事实。每个 `save` 条目的 `kind` 为 `fact`，`refs` 必须指向本批输入的 `seq`。`prune` 只接受已有可整理条目的 ID。素材、授权或版本发生变化时重新准备，提交成功后同一快照不能再次提交。结果中的 `changes` 和 `skipped` 说明生效数和跳过原因。

内置秘书通过 `assistantHubV1` 的 [learning 管理入口](../packages/frontend-api/src/dream.ts)配置角色、审核候选及回退版本。此入口不向其他插件开放。

## 主力浏览器伴侣

工作台级 `browserV1` 的 `companion` 方法接收 `HbsBrowserCompanionRequest`，返回 `HbsBrowserCompanionState`。内置秘书通过 `assistantHubV1` 的 `browserCompanion` 使用相同负载。读取 `status` 可获取 `extensionId`、稳定的 `extensionDir`、按常见安装位置探测的 `browserDetected`、Chrome / Edge 的 `registrations`（registered、missing、broken）与在线 `profiles`。

持有工作台读写权限的页面可以发送 `install_host`、`uninstall_host`、`export_extension`、`reveal_extension_dir` 和 `disconnect_profile`。安装和卸载可指定 `browsers: ['chrome','edge']` 的子集，主窗口及内置浏览器、秘书页面在安装时可指定显式信任的 `extraExtensionIds`。断开需提供 `profileId`。在浏览器扩展管理页加载 `extensionDir`，通过扩展弹窗逐页授权，或打开允许新建受控页的开关。

页面监听既有 `browserV1` 的 `state` 事件，按 `profileId` 和 `tabId` 更新授权标签页。使用 `getPageFrame({target})` 与 `controlPage({target,action})` 读取画面和暂停、接管、恢复、结束、关闭。取消浏览器原生调试条会转入人工控制。普通工具调用 `open` 创建内置页，显式传 `profileId` 才创建伴侣受管页。站点上的 `companionTabAvailable` 表示有已授权页，登录状态由独立证据判断。

## 托管后台任务

在 `contributes.backgroundTasks` 声明任务，在所属应用的 `requirements` 中声明 `backgroundTasksV1`。声明和数据格式见 [公开类型](../packages/frontend-api/src/backgroundTasks.ts) 与[双任务示例](../examples/extensions/chapter-notes/README.md)。任务 ID 在安装内唯一。宿主将 `customCapability` 与包 ID 组合，仅用于本包服务，不创建 Chat 工具。更新时，宿主核对安装来源、执行内容、任务声明及权限，兼容时保留计划、历史和原先的暂停状态。停用会阻止执行。不兼容的旧任务单独保留，重装不能领取旧结果。既有 `automationsV1` 的巡检和试查接口继续使用原计划与权限，迁移时不要将旧订阅视为新任务授权。

1. 提供 `appId`、稳定的 `id`、`version`、标题、用途、`triggers` 和 JSON Schema 格式的 `inputSchema`。声明式任务指定 `capability` 和 `instruction`。结构化提取还需要 `outputSchema`。宿主将指令与外部资料分开发送，校验输出后交付。实时通话仍由前台 `modalityV1` 持有。
2. 页面从 `background:list` 取得本应用的 `items`，用 `background:inspect` 加 `taskId` 查看当前静态配置、授权和不可用原因。配置检查不会发送推理请求。只有用户在任务中心或插件详情授权后，页面才可提交数据。调度在工作台运行期间有效，完整退出后通过持久记录恢复。
3. `background:put` 仅保存 `source`，包含对象 ID、从 1 开始递增的整数修订号与 `data`。复用同一修订时提交完全相同的内容。媒体通过当前文档的 `fileLeasesV1` 租约 ID 提交，声明允许的 `mediaTypes`。宿主校验文件身份并保管本次处理所需的副本。关闭页面后原租约和临时地址失效。任务完成后保留结果与去重摘要，清理原始副本。
4. `background:run` 提交任务与对象 ID，`background:event` 保存资料并触发。定时计划处理已提交的资料。相同版本重复触发会复用已有运行。失败后在任务中心重试安全阶段，避免为重试创建新修订。页面重新打开后重新读取结果及媒体地址，按 `deliveryId` 去重写入，再发送 `background:ack`。停止执行使用 `background:cancel`，带上 `runId` 与 `expectedRevision`。
5. 复杂任务在 `service` 中指定同包 MCP 的 `server` 与操作名。宿主只调用已登记入口。服务端核对请求元数据 `hbsBackgroundTask` 中的任务和运行 ID。每个 `start` 按 `runId` 去重。耗时作业可返回 `running`、`jobId`、0 到 1 的进度和正整数 `pollAfterMs`，通过 `query` 回查。进度重复时自动轮询暂歇，可在任务中心手动核对。只有作业确实停止才通过 `cancel` 返回 `cancelled`。
6. 需要推理时，服务仅能在一次运行中申请一次已登记的模型步骤。通过 `structuredContent` 返回 `needs_inference`、稳定的 `jobId`、`stepId` 和符合输入合同的 `data`。宿主根据用户设置调用模型，将已保存的输出和稳定的 `deliveryId` 交给 `resume`。将业务结果与回执原子保存后返回 `completed` 和同一交付 ID。回执丢失时可再次收到同一交付。没有新内容返回 `unchanged`。无需推理的任务可以省略能力和继续入口。此约定使用普通 MCP 工具调用，不开启 Sampling。
7. 处理 `background_not_authorized`、`background_paused` 或 `background_revision_changed` 时重新查询授权与状态。输入或结果不符合合同时修正数据版本。外部交付状态未知时先回查，不能推定已停止或重发原操作。第三方服务可能自行联网，工作台的本机模型限制和计量只覆盖宿主管理的调用。

## 独立工作面与快捷入口

独立 HTML 应用用 `agentSurfaces: [{ "id": "shop", "skillSlots": ["shop-shortcuts.composer"] }]` 绑定同包应用 ID。应用需声明 `agentRuntimeV1`（随包秘书使用专用的 `assistantHubV1`）。独立会话没有项目归属，受指定工作区限制的资源不会进入这类会话。宿主原生对话和工作区通道继续用 `hostSurface` 和 `workspaceSlots`。普通页面无需注册工作面。

1. 用 `skillSlots` 声明包内消费的 UI 入口，ID 应包含包名以避免与其他扩展冲突。在 `skillPresentation.<技能局部 ID>.slots` 指定默认位置。用户单项选择优先于分组选择和包默认值。快捷入口仅控制放置，不授予技能或工具权限。
2. 用 `capabilityManagement` 逐条声明 `kind`（`skill`、`mcp` 或 `tool`）及包内 `id`。`availability` 默认 `public`，`plugin` 限制为本包注册的工作面。`management` 默认 `host`，`plugin` 由插件自行处理设置。`presentation` 默认 `full`，`summary` 展示摘要，`plugin` 从通用管理列表移除。用 `settingsApp` 指向同包 HTML 应用。服务连接、审批、插件启停、账本和用量仍由宿主管理。展示策略不提供本地加密或模型保密保证。
3. 收到 `hbs:app-ready` 后，通过 `agent-runtime:list-shortcuts` 传入 `slotId` 和可选的 `sessionProfileId`，获取本应用可选的同包技能数组，每项仅含 `id`、`name`。应用按需展示，并在选择前重新读取。需要运行时将局部 ID 放入 `agent-runtime:run-turn` 的 `request.skills`。宿主根据实际应用和会话配置重新校验。其他插件不能借用此入口读取技能。
4. 插件自有偏好使用 `state:get` 和 `state:set` 保存，不能替用户放开宿主限制。跨插件共享请显式声明业务接口。完整示例见[清单](../examples/extensions/skill-shortcuts/plugin.json)和[应用](../examples/extensions/skill-shortcuts/ui/page.js)。

## 共享业务能力

公开类型见 [businessCapabilities.ts](../packages/frontend-api/src/businessCapabilities.ts)。服务方在 `contributes.capabilityProviders` 声明公开操作、用途、输入输出 JSON Schema、`effects` 及可选特性和媒体类型。`contractVersion` 为业务合同版本，当前为 1。`version` 为适配版本，`target.version` 可固定目标包的版本。自定义业务名采用 `包名:操作名`。同包操作省略 `target.packageId`，独立适配填写目标包名和服务键。目标操作需能经 MCP 发现，向宿主返回 `structuredContent`。托管任务的专用操作及仅供 MCP App 使用的工具不在可选范围内。

- 直连操作省略 `input` 和 `output`。需要变换时按目标字段声明 `from` 的来源路径、`values` 枚举、`fallback` 缺省值、`optional` 可选字段、`literal` 常量、`fields` 子对象或 `each` 数组元素。时间转换使用 `seconds-ms`、`ms-seconds` 或带正数帧率 `fps` 的 `frames-ms`。见[分段字幕适配](../examples/extensions/character-service/captions.json)与[核验数据](../examples/extensions/character-service/fixtures.json)。
- 使用者在 `contributes.consumesCapabilities` 声明本包的需求 ID、应用、业务名、合同版本、必要特性和允许的媒体类型。页面在 `requirements` 中申请 `businessCapabilitiesV1`，查询用 `read`，执行用 `read-write`。使用已有消息通道发送 `capability:list`，用 `capability:inspect` 和需求 `id` 看有效状态。运行使用 `capability:run`，携带 `id`、本次业务的 `operationId`、`data` 和可选的本页 `leaseIds`。每条桥请求仍需唯一 `requestId`。
- 以同一 `operationId` 发送 `capability:status` 或 `capability:cancel`。收到 `ready` 后读取 `value`，写入成功再发 `capability:ack`。状态为 `unknown` 时先核对外部结果，避免重复提交。需要关页后继续处理时，另建托管任务，以 `publicCapability` 引用本应用需求 ID，分别申请任务触发和提供方授权。
- 以宿主执行模型步骤时，提供方改用 `target.inference` 与 `instruction`，在 `effects` 中声明 `metered`。实际模型和仅本机限制由能力路由裁决。转写输入中的 `audio` 由宿主根据授权文件填入 Base64，分段及逐词时间统一为毫秒。
- 从[对白索引服务](../examples/extensions/character-service/README.md)和[对白阅读器](../examples/extensions/character-reader/README.md)开始验证。支持不依赖前端框架的页面。只有本机使用的个人 MCP 可在本地草稿指定 `target.packageId` 为 `@profile` 和具体服务 ID，这类绑定不能直接导出。

## 多模态提供方

在 `contributes.modalityProviders` 声明 `id`、`label`、`modalities` 和同包 `mcpServer`，可选 `local`、`models`、`voices`、`capabilities` 描述能力；渠道 ID 为 `plugin:<packageId>:<providerId>`。按模态实现 `hbs_modality_tts`、`hbs_modality_stt`、`hbs_modality_image`、`hbs_modality_video` 或 `hbs_modality_model3d`：stdio 工具从请求私有 `_meta.hbsModalityIo.inputFiles` 读取命名输入，将生成文件写入 `outputPath`，在 `structuredContent` 返回 `mimeType` 和可选时长；转写返回 `text` 及可选 `words`、`segments`、`acousticEvents`（毫秒）。

### 图片与视频生成

页面在 `modalityV1` 获得对应授权后，向 `modality:image-generate` 或 `modality:video-generate` 传入 [request](../packages/frontend-api/src/modality.ts)。[托管后台任务](#托管后台任务)使用 `image.generate`、`image.edit` 或 `video.generate`，在 `inputSchema` 声明需要的字段，随 `source.data` 一起提交。两条路径都可在 `prompt` 同级提供本次参数。

- 图片支持 `size`（像素尺寸）、`imageSize`（分辨率档位）、`aspectRatio`、`quality`、`background` 和 `outputFormat`（`png`、`jpeg`、`webp`）。本地生图服务可传 `seed`。旧的 `size: "2K"` 等写法按 `imageSize` 处理。
- 视频支持 `aspectRatio`、`durationSec`、`resolution`、`generateAudio`、`seed`、`fps` 和 `negativePrompt`。例如 `{ "prompt": "海岸列车", "durationSec": 6, "generateAudio": false }` 仅调整当前片段。具体选项以目标协议为准。

省略参数时使用目标模型适用的全局偏好和模型默认值。显式参数只对本次请求生效，保留本地固定项、用途路由和授权限制。插件不继承主对话的会话设置。页面通过插件媒体文件名引用素材，后台通过 `leaseIds` 提交参考资料。页面结果使用当前文档的 `mediaUrl`，后台按交付回执领取结果。

### 3D 生成

提供方在 `modalities` 声明 `model3d`，按需声明 `capabilities.imageReferences`。工具 `hbs_modality_model3d` 接收 `model`、`prompt` 或命名的 `inputFiles.sourceImage`，可选 `mode`（`textured`、`geometry`）、`faceCount`、`pbr`、`textureResolution`（`2k`、`4k`、`8k`）。白模不使用纹理参数。输入文件只通过本机 stdio 交付。将独立 GLB 2.0 写入宿主的 `outputPath`，返回 `structuredContent.mimeType = "model/gltf-binary"`。材质和缓冲区需内嵌。

调用方申请 `modalityV1` 的 `model3d` 授权，向 `modality:model3d-generate` 传入 `request`。文字使用 `prompt`，图片使用当前插件的 `sourceImageMediaFile`，两者互斥。启用模型选择器时传 `modelBinding`。结果为当前页面持有的 `mediaUrl`、`mimeType` 和 `byteLength`。后台任务使用 `model3d.generate` 并在授权下领取结果。插件自行管理其内部上游任务，宿主重启不会代替插件重新提交。

## 跨插件助理贡献

在 `contributes.assistantExtensions` 下声明可选数组。秘书从已启用的安装实例聚合条目，以包身份隔离相同的局部 ID。卡片与设置跳转只定位贡献方自己的应用。各字段见公开包导出的 `HbsAssistantExtensions`。

| 槽位 | 用途 |
| --- | --- |
| `specialists` | 专职分身的人设、包内提示词文件、工具、MCP 和推理档位 |
| `routineTemplates` | 带频率、监控模式、分身和电话偏好的例程草案，由用户创建 |
| `telephonyProviders` | 外部电话网关声明，预留虚拟号和 SIP 对接 |
| `stickers` | 包内表情包资产，供秘书对话与交互使用 |
| `predictionDirections` | 静态回复方向，含 `id`、`title`、`directionHint` 和可选正整数 `count`。用户在随包秘书的输入器选择一项，宿主核验来源后仅采样一次。贡献方无需申请 `assistantHubV1`，不会收到对话或回执 |
| `cards` | 以 `open-app` 或 `open-popover` 打开连接器 |

### 秘书页面桥

已授权页面通过 `assistant-hub:request` 读取 `snapshot` 或发送 [HbsAssistantHubRequest](../packages/frontend-api/src/assistantHub.ts)。

- **历史**。用 `listThreads`、`readMessages` 取得联系人及可翻页历史。`uiArtifacts` 列出微件摘要，内置秘书可用只读 `resolveUiArtifact` 解析归属。来源引用采用最终显示文本的 UTF-16 偏移。
- **消息与审批**。在 `hbs:workbench-changed` 中按 `sessionId` / `messageId` 合并 `stream` 增量，`revision` 与快照对齐，收到 `history` 后重读。`pendingDecisions` 关联审批与提问，`delegations` 关联真实分身会话。`sendMessage`（附件可传同文档 `leaseId`）、`stopGeneration`、`markRead`、`generateAvatar` 需写权限。
- **跟进与发现**。`followUp` 与 `discovery` 管理持续跟进、日程联动、按需协作、主动发现建议与一次性历史分析。运行回执区分 `unavailable` 和 `verified_unchanged`。四问回执含 `triggerReason`、`checkedScope`、`evidenceSummary`、`externalEffect`。免打扰窗口按配置 IANA 时区计算。
- **意图与浏览器**。`intentSuggestions`、`dryRunIntent`、`proactiveFeedback`、`acknowledgeSleepNotice` 和 `browserSites({ action: 'inspect_import_sources', sourceId? })` 用于意图推荐、试查、反馈和导入探测。

拥有 `assistantHubV1` 读写权限的已启用页面可以发送 `enqueueExtensionEvent`，使用包内稳定的 `eventKey` 去重。`target` 可选主秘书 `chief` 或本包贡献的 `<packageId>/<specialistId>`。`wake: true` 启动后台处理。使用 `proposeExtensionAction` 提交 `title`、`summary`、`actionLabel` 和 JSON `payload`。页面按 `proposalId` 幂等处理 `extension-action-resolved` 事件，其 `decision` 为 `confirm` 或 `dismiss`。

## Documents 消费者需要的规则

Host 持有文档目录、工作副本、修订、批注与撤销，页面通过 `HbsDocumentsMethods` 交互：

- **目录与编辑**：`catalog.*` 管理文档生命周期；`editing.open/read/transact/flush/reload`、`history.undo/redo`、`editing.checkpoint/recover` 基于观察到的 `revision` 操作，冲突时保留本地待处理输入由用户决定；`editing.propose/applyProposal/cancelProposal` 先生成提案再按 `revision` 写回。
- **批注与引用定位**：源码偏移为 UTF-16。`references.resolve` 返回 `{ reference, location }`，仅当 `location?.status === 'exact'`（且当前页面仍在同一 `documentId` 与 `revision`）时跳至 `location.anchor`；`changed` / `unrecorded` / `unavailable` 只打开文档并保留引用原文，不按同文猜测位置。
- **关闭握手**。监听 `hbs:documents-changed` 刷新，按 `hbs:app-context` 打开目标。收到 `hbs:app-closing` 后暂停新输入，结算已接纳的编辑并返回 `hbs:app-close-result`。未提交的输入放在 `pending: [{ documentId, baseRevision, markdown }]` 中。收到不带额外字段的 `hbs:app-close-cancelled` 后恢复编辑。
- **更新失败与重试**。任一视图无法完成保存或返回无效回执时，取消这次更新，已准备关闭的视图也恢复编辑。重试会重新请求当前文档的状态。停用或卸载时，Host 可强制回收没有正常响应的视图并保留已接收的草稿。已关闭视图的失败回执不会影响新打开的文档。

## 更新、卸载、随包工作面与官方扩展

- **更新、后台调度、热重载与卸载**：同来源同包名更新会停止旧实例、原子切换包内容并保留用户设置、启停状态与 `PLUGIN_DATA`；卸载仅移除安装代码，同来源重装自动恢复安装身份与保留数据（缺来源历史记录可在扩展详情手动关联）。远程源插件由用户控制更新策略（新装远程插件默认 `auto-compatible` 自动应用兼容更新，保留已有安装策略，可选 `manual` 手动确认或 `pinned` 锁定版本）；后台更新调度器在启动 20 秒后按 6 小时间隔及窗口聚焦/唤醒/联网事件执行轻量 Git SHA 或 HTTP ETag 探测，跳过未变更归档，仅当 `auto-compatible` 且通过全部安全门禁时静默应用并记入 `recentAutoUpdates` 通知。若远端声明高于当前宿主的 `minHostVersion`、包含 `breaking`/跨主版本变更、新增权限或命令 Hook，或检测到用户修改了本地安装文件，均不静默覆盖，后者由用户选择锁定版本、先备份至 `local-backups` 再更新或覆盖更新。非随包本地源插件默认开启 `devAutoReload: true`（可在详情页手动关闭），在应用启动时自动比对哈希同步离线构建产物并在运行中防抖热更新。
- **随包与候选插件**：[Browser](browser/README.md)、[Terminal](terminal/README.md)、[Diff](diff/README.md)、[Office](office/README.md)（文档技能与各平台转换引擎、Python 运行组件）、`browser-control`（内置与无头浏览器控制）、`computer-use`（Windows 与 Linux X11/Wayland 桌面控制，Windows 默认启用、Linux 默认关闭）和带有 beta 标记的 `secretary` 七个随包插件由 `npm run build:workbench-plugins` 构建并在首次启动时自动安装。随包范围由根目录 [package.json](../package.json) 的 `build.extraResources` 中 `build/plugins` 的文件列表决定。

[Browser](browser/README.md)、[Terminal](terminal/README.md)、[Diff](diff/README.md)、[Office](office/README.md)（文档技能与各平台转换引擎、Python 运行组件）、`browser-control`（内置与无头浏览器控制）、`computer-use`（Windows 与 Linux X11/Wayland 桌面控制，Windows 默认启用、Linux 默认关闭）与 `secretary`（个人秘书）七个随包插件由 `npm run build:workbench-plugins` 构建并在首次启动时自动安装。

[Documents](documents/README.md) 为独立安装的候选文档编辑器包。

## 正文图形

正文中的 `chart` 围栏只包含 JSON。流程、时序或脑图用 `mermaid`。两者都不需要调用模型工具。桌面应用页可以通过已建立的 `hbs:app` 通道发送 `{ type: 'rich-content:render', language: 'chart' | 'mermaid', source: string }`。宿主核对应用文档身份，返回本地生成的 SVG 图片。此请求只处理调用方传入的文本，不读取工作区、会话、网络或草稿。渲染失败或旧宿主不支持时保留原文。

下面的 `request` 由插件提供，负责添加通道名、唯一请求 ID、校验父窗口并从成功的回执中取出 `result.value`。

```ts
import { parseHbsChart, chartObservation, renderRichBlock } from '@hongbaoshu/frontend-api/plugin'

const source = JSON.stringify({
  type: 'line', title: '水位', xUnit: 'min', unit: 'cm', x: [0, 1, 4, 9],
  series: [{ name: 'A', values: [12, 14, null, 17] }],
})
const image = await renderRichBlock(request, 'chart', source)
container.replaceChildren(image)
const observation = chartObservation(parseHbsChart(source), 1, 0)
```

使用仓库内共享的 `renderRichMarkdown` 时，传入 `renderBlock: (language, source) => renderRichBlock(request, language, source)` 可启用两种围栏预览。返回值为图片元素，仅作为图片显示，不将 SVG 字符串作为页面标记插入。需要自定义外观、数据表或引用时，直接使用解析后的数据以及从零开始的行号、系列号。宿主不会把插件选中的数据自动送入对话。

### 图表数据

使用 `type` 选择图形。`title`、`unit`、`xUnit` 可省略。一般图表使用 `x` 数组和 `series: [{name, values}]`。多个系列必须有不同的名称。除直方图外，每组值与横轴条目一一对应。横轴使用同一类型的字符串或有限数字。折线和面积图的数值横轴严格递增，分类标签按原顺序显示。空观测用 `null`，仅在允许缺测的图型中使用。

| 图型 | 数据约定 |
| --- | --- |
| `line`、`area`、`scatter`、`bar`、`horizontalBar` | 数值横轴适用于线、面积、散点。柱条按类别排列。折线、面积、散点、竖柱可加数值 `threshold`。折线、散点和单组竖柱的系列可带同长度的 `low` 与 `high`，给出每个观测的上下界，缺测处三者均为空。 |
| `stackedBar`、`percentBar` | 原始数值必须完整。百分比使用非负值，每个类别的总量须大于零，数据表和引用保留原值。 |
| `pie`、`donut`、`radar` | 使用完整非负数。饼图和环形图只用一个系列，总量须大于零。雷达图至少三个维度，共用数值尺度。 |
| `heatmap`、`boxplot` | 热力图每个系列是一行。箱线图每个值是有序的五数数组 `[下须,Q1,中位数,Q3,上须]` 或空值。 |
| `histogram` | 单系列。给出严格递增的数值分箱边界，边界数量比非负柱高多一项。高度由调用方提供，不自动分箱或计算密度。 |
| `gauge`、`level`、`progress`、`metric` | 直接给出 `value`。前三者按 `min` 和 `max` 的范围显示，默认 0 到 100，越界报错。 |

## 运行预览

在应用的 `requirements` 中声明 `runtimePreviewV1`，访问级别为 `read-write`。检查 `hbs:app-ready` 的授权后，从 `@hongbaoshu/frontend-api/plugin` 导入 `registerRuntimePreview`。把已有的页面桥封装为 `HbsRuntimeTransport`。其中 `request` 发送带唯一请求 ID 的 `hbs:app` 请求，成功时返回回执的 `value`。`subscribe` 只转交父窗口发来的 `hbs:workbench-changed` 中 `capability` 为 `runtimePreviewV1` 的 `value`，并返回取消订阅函数。

```ts
const card = await registerRuntimePreview(transport,
  { title: '渲染预览', phase: 'running', progress: 0 },
  {
    inspect: () => job.summary(),
    frame: () => ({ image: job.pngDataUrl(), state: job.summary() }),
    cancel: () => job.cancel(),
  }, 'main')
await card.update({ progress: job.fraction(), preview: job.thumbnailDataUrl() })
```

每个应用文档同一时间可以持有一个活动。首次发布绑定当时的主会话或侧栏会话，后续更新不能改变目标。完成时用 `settled` 收拢卡片，关闭活动时调用 `card.close()`。文档卸载或重新导航会使旧实例和待处理请求失效。此预览只在本次运行期间保留，需要留档的成果另行交付。进度取 0 到 1，预览图仅接受 PNG、JPEG、WebP 的内联数据地址。优先在已有渲染节点取帧。

直接使用协议时发送 `runtime-preview:update`、`runtime-preview:reply` 或 `runtime-preview:close`。可用动作由 `HbsRuntimePresentation.actions` 指定。收到 `HbsRuntimeCommand` 后按其 `id` 回复 JSON 值或错误。动作的执行结果以应用回复为准。插件卡片的操作由用户发起。向草稿插入内容还需要 `conversationDraftsV1`。模型的运行工具仅绑定本会话的离线交互视图。

## 托管推理引擎

在 Agent Plugin 的 `extensions["com.hongbaoshu"].contributes.inferenceEngines` 中声明 `{id, manifest, sha256}`。相对路径指向 UTF-8 JSON 文件，摘要覆盖文件原始字节。可以使用 `manage_plugins.author_engine` 在空的受管源码目录中创建示例包，再用普通安装工具启用。具体参数见 [模型适配 Skill](local-model-author/skills/hbs-local-model-author/SKILL.md)。

### 引擎安装与验证

- 引擎清单版本为 1。`files` 是 `{file, size, sha256}` 数组，`revision` 为 Hugging Face 提交，`dependencies` 是额外的 `{pin, hashes}` 数组。声明式图片管线填 `pipeline`，自定义引擎填 `adapter: {file, digest}`，可选 `modules: [{file, digest, name, symbols, origin}]`。
- 主对话与秘书共用工具协议和授权。源码索引只提供建议，草稿按提交和摘要核对本轮已读文件。用 [`manage_model_library` 查阅源码和试推理](local-model-author/skills/hbs-local-model-author/SKILL.md#自定义推理)。传入 `engine` 对象，兼容 `arguments_json` 和 `engineJson`，每层只传一种格式。`trial` 取得验证回执后，正式交付仍需调用生成工具。拒绝、取消或结果未确认时停止。
- 适配代码、依赖和模型快照都参与内容标识。升级时重新安装并验证新标识，再切换路由。模型库按 SHA-256 校验并硬链接复用托管权重，外部导入目录不共享。回退时重新安装原插件版本即可复用保留数据。

### 适配器输入与输出

`build(weights, torch)` 返回 `generate(request, generator)`。直接编写或使用 [`component` 和 `sequential` 模板](local-model-author/skills/hbs-local-model-author/SKILL.md#适配代码)。模板需指定输入维度，`analyze` 可预览而不执行。沙箱按 `checkGlobals` 检查全局符号。插件包不接受启动命令。

- 音频 `audioOutput="samples"` 返回时间维在前的单声道或双声道浮点采样，长度为秒数乘采样率。宿主检查长度、非有限值与恒定输出，编码为 PCM16 WAV。单声道串联模板可用 `normalize=true` 将峰值调至 −3 dBFS。
- 视频声明 `size`、`seconds` 和 `fps`，宿主从宽高推导画幅与分辨率。可返回 MP4 字节，或用 `videoOutput="frames"` 返回连续 RGB uint8 帧数组，由宿主锁定 PyAV 并在受限进程内编码。

### 引擎运行环境

插件安装只注册静态声明。模型安装时用户需要信任扩展代码和依赖。插件的安装自检和推理在 Windows AppContainer 或 Linux Bubblewrap 与 seccomp 中运行。进程只能读授权的托管模型和环境，临时写入使用独立目录，推理禁止联网。隔离不可用时终止操作。宿主使用网络下载固定版本的文件与依赖。分发前独立核对源码和模型的授权。内置环境为 x64 Windows / Linux、NVIDIA CUDA 和 Python 3.12，仅加载 Safetensors 权重。

## 仓库验证命令

示例、MCP 与页面集成用例可按改动选择。插件构建与 Frontend API 独立包检查的适用范围见[验证指南](../CONTRIBUTING.md#验证)。

```powershell
npm run test:app -- electron/services/extensions/plugin-author-examples.test.ts electron/services/extensions/plugin-author-mcp.integration.test.ts electron/services/extensions/plugin-author-page.integration.test.ts
```
