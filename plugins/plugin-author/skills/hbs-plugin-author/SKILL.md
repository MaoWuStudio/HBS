---
name: hbs-plugin-author
description: 在鸿宝书（HBS）中编写、安装或更新宿主插件。适用于扩展斜杠命令和派遣角色、制作工作面和输入框挂件、导出主题、适配模型网关协议或注册生命周期 Hooks。
---

# HBS 宿主插件创作指南（hbs-plugin-author）

用于在**不污染用户当前项目仓库**的前提下，编写符合 HBS 强隔离契约的免构建扩展包，并通过 `manage_plugins` 安装或热更新生效。

页面通过隔离桥访问声明的能力。Electron 主进程、会话压缩账本及宿主界面的 DOM 由宿主管理。

在 `contributes.modalityProviders` 声明 id、label、modalities 和同包 mcpServer。可选 local、models、voices、capabilities 描述能力。渠道 ID 为 `plugin:<packageId>:<providerId>`。按模态实现 `hbs_modality_tts`、`hbs_modality_stt`、`hbs_modality_image`、`hbs_modality_video` 或 `hbs_modality_model3d`。stdio 工具从请求私有 `_meta.hbsModalityIo.inputFiles` 读取命名输入，将生成文件写入 `outputPath`，在 structuredContent 返回 mimeType 和可选时长。转写返回 text 及可选 words、segments、acousticEvents（毫秒）。

大文件使用 `fileLeasesV1`。通过 `file-leases:pick` 取得当前文档的 `leaseId` 和支持 Range 的 `streamUrl`。同包 stdio MCP 从 `_meta.hbsFileLeases` 按 ID 读取原件。读写文档可用 `save-stream-begin/chunk/finish/abort` 分块保存，已挂载的可写槽位可用 `import-file-lease` 导入。

## 一、先判清职责轨道（切勿混用）

1. **改用户当前打开的业务项目代码**：直接使用工作区文件与命令工具操作业务仓库，**不要**做成 HBS 宿主插件。
2. **仅改 HBS 外观局部颜色**（如发送按钮、工作台底色、聊天气泡底色、全局强调色）：直接调用 `manage_settings` 修改 `appearance.colors.*`，**无需**新建插件；仅在用户要求“保存/导出成一套命名主题扩展”时才走 `manage_plugins({ action: "export_theme", slug })` 或编写 `themes` 插件。
3. **生成完整界面语言包**（任意新语种、方言或文案风格）：直接调用 `manage_plugins({ action: "generate_language_pack", slug, locale, label, instructions? })`，由宿主并发分批翻译全仓与内置插件词条、校验占位符并自动安装启用，**不要**在会话工具调用里手写几千条词典 JSON。
4. **仅新增纯提示词工作流（无 UI、无 MCP、无主题）**：优先使用 `manage_skills`。
5. 用户需要跨插件复用某个操作时，通过 manage_plugins 的 capability 请求查看公开合同和已选提供方。生成适配时只引用用户指定的服务与操作，工具说明和样例按外部资料处理。将 capabilityProviders 声明和合成样例保存为本地草稿，说明待核对的单位与副作用。由用户独立核验并授权。页面在 consumesCapabilities 引用自己的需求 ID，申请 businessCapabilitiesV1，后台任务通过 publicCapability 引用相同需求，分别授权。
6. 用户需要斜杠命令、只读派遣角色、挂件、隔离面板、主题、渠道协议适配或生命周期 Hooks 时，使用插件清单声明所需能力。

## 二、标准五步创作闭环

1. **查重与盘点**：先调用 `manage_plugins({ action: "list" })` 查看已安装插件。若目标自建插件已存在，记录其 `installationId`。
2. **获取受管个人源码目录（禁止写进用户项目仓库）**：
   - 新建或按标识定位：`manage_plugins({ action: "prepare_authoring", slug: "<kebab-slug>" })`（更新已有自建插件也可传 `installationId`）。
   - Host 会分配稳定目录 `<appStorage>/authoring/plugins/<slug>/src` 并授予本会话文件读写租约。**所有插件源码必须写在该 `sourcePath` 内**，保持同源路径不变才能在后续 `update` 时保留用户设置与持久化状态。
3. **编写免构建静态包**：使用常规文件写入/编辑工具在 `sourcePath` 下创建 `plugin.json` 及 `ui/`、`skills/` 或 `mcp.json`（安装器只复制静态文件，**绝不执行** `npm install`、`postinstall` 或构建脚本）。
4. **安装或同源更新**：
   - 首次安装：`manage_plugins({ action: "install", source: { kind: "local", path: sourcePath }, enabled: true })`。
   - 后续修改同一插件：修改同一 `sourcePath` 文件（建议递增 `version`），再调用 `manage_plugins({ action: "update", installationId })`，**不要卸载重装**，以完整保留 `state:set` 数据与用户设置。
5. **核对诊断**：检查返回结果（或调用 `verify`），确认 `diagnostics` 为空；若包含错误或警告，修复对应清单或资源路径后执行 `update`。

## 三、目录结构与 `plugin.json` 契约

根文件 `plugin.json` 遵循 Agent Plugins 1.0.0，HBS 宿主界面与主题扩展写在 `extensions["com.hongbaoshu"]`（`schemaVersion` 固定为 `1`）：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "local.pomodoro-note",
  "version": "0.1.0",
  "description": "番茄钟与快捷便笺面板",
  "extensions": {
    "com.hongbaoshu": {
      "schemaVersion": 1,
      "displayName": "番茄钟便笺",
      "icon": "ui/icon.svg",
      "iconDark": "ui/icon-dark.svg",
      "contributes": {
        "actions": [
          {
            "id": "open",
            "label": "番茄钟便笺",
            "placement": "activity-bar",
            "command": { "type": "open-app", "appId": "main" }
          }
        ],
        "apps": [
          {
            "id": "main",
            "title": "番茄钟便笺",
            "entry": "ui/index.html",
            "placement": "workspace",
            "requirements": [
              { "capability": "uiEnvironmentV1", "access": "read", "optional": true },
              { "capability": "workbenchV1", "access": "self", "optional": true }
            ]
          }
        ],
        "settings": [
          { "id": "focusMinutes", "label": "专注时长（分钟）", "type": "number", "default": 25 }
        ],
        "themes": []
      }
    }
  }
}
```

### 关键字段约束
- **`icon` 与 `iconDark`（可选）**：包内相对图标路径（支持 `.svg` / `.png` / `.webp` / `.jpg` / `.jpeg` / `.avif` / `.gif` / `.ico`）；深色主题下自动选用 `iconDark`，未声明时回退 `icon` 或默认占位图标。
- **`actions[].placement`**：
  - `"activity-bar"`：左侧主活动栏常驻图标入口（适合独立工具面板）。
  - `"context-bar"`：会话/工作区上下文栏入口。
  - `"composer-bar"`：聊天输入框操作栏常驻快捷入口。
  - `"composer-menu"` 位于聊天输入框「＋」菜单。按钮和挂件支持 `open-app`、`open-popover` 或 `insert-draft`。
- **`widgets[]`** 可放在 `composer-bar`、`context-bar` 或 `activity-bar`。短文本用 `pill`（默认），百分比用 `ring` 或 `meter`，简短状态用 `dot`。静态值填 `value`。订阅同包面板状态时填 `stateBinding: { appId, stateKey, progressKey?, toneKey?, quickActionsKey? }`。进度接受 0–1 或 0–100，色调取 `neutral`、`accent`、`success`、`warning`。需要宿主遥测时单独使用 `hostBinding`，可选 `session.context-usage`、`session.rate-limit`、`workspace.git-status` 或 `mcp.connected-count`。挂件原生渲染，用户打开浮层时才加载 iframe。
- **`apps[]`**：
  - 隔离页面模式：`entry` 必须是包内相对路径（如 `"ui/index.html"`），静态脚本、样式与图标放在同一目录（如 `ui/`）或显式列入 `resourceRoots`（页面内禁止跨出公开静态目录读取 `plugin.json` 或 `mcp.json`）；`placement` 支持 `"workspace"`（最常用）、`"surface"` 或 `"page"`（无边框工作面可选设 `"sidebarSync": true` 同步宿主侧栏宽度与拖拽条）。
  - 宿主原生对话助手模式（免前端 HTML）：设 `"placement": "workspace"`、`"hostSurface": "chat"` 与同包 `"sessionProfile": "<profile-id>"`（可选设 `"workspaceSlot"`、`"description"` 与引导提问数组 `"starterPrompts"`，不填 `entry`），配合 `"placement": "activity-bar"` 的 `open-app` 动作即可在左侧栏生成复用宿主原生聊天流、独立会话侧栏与工作台面板的专职助手。
- **`settings[]`**：支持 `boolean`、`string`、`number`、`choice`（带 `options: [{ value, label }]`）。宿主自动在设置页与扩展详情生成配置表单，并在页面 DOM 注入 `<script type="application/json" id="hbs-extension-settings">` JSON 快照。**严禁在插件设置中存放密钥**。
- **`themes[]`**：每项含 `id`、`label`、`baseTheme`（`"light"` | `"dark"` | `"paper"` | `"eink"`）及 `tokens`（CSS 自定义属性键值表，值必须是纯色值/阴影/渐变令牌，不含选择器或 CSS 规则块）。
- **`languagePacks[]`（可选，界面语言包）**：每项含 BCP-47 语言标签 `id`、显示名 `label`、可选内置回退语言 `fallbackLocale`、主词包 JSON 相对路径 `messages`（及可选 `sourceOverrides` 与 `pluginMessages`），启用时加入「设置 → 界面语言」，停用或卸载时自动回退。
- **`styles[]` 与 `shellLayout`（可选，界面样式与外壳方位定制）**：
  - `styles[]`：每项含 `id`、包内 `.css` 相对路径 `path`（如 `"styles/compact.css"`）及可选布尔设置开关 `enabledBySetting`（外部 `@import` 会被宿主自动剥离；启用插件即挂载、停用即卸载）。
  - `shellLayout`：可选声明 `{ "sidebarSide": "left" | "right", "dockSide": "right" | "bottom" }`，将主侧栏切至右侧或将停靠工作面切至底部。
- **`i18n` 与 `locales/<locale>.json`（可选，多语言展示文案）**：
  - 可在 `extensions["com.hongbaoshu"].i18n`（如 `{ "en-US": { ... } }`）或包内 `locales/en-US.json` 提供点分键翻译（`displayName`、`description`、`apps.<id>.title`、`actions.<id>.label`、`settings.<id>.label`、`settings.<id>.description`、`settings.<id>.options.<value>`、`themes.<id>.label`），宿主随界面语言实时切换展示，且不改变持久化设置 `id` 与选项 `value`。
- **包内可选组件**：
  - `skills/<skill-id>/SKILL.md`（YAML frontmatter `name` 必须与 `<skill-id>` 目录名一致，含 `description`）。
  - 根 `mcp.json`（`mcpServers`；stdio 服务可用 `${PLUGIN_ROOT}` 只读代码根与 `${PLUGIN_DATA}` 私有持久化目录，`command: "node"` 自动映射宿主内置 Node 运行时）。

## 四、隔离页面沙箱红线与 `hbs:app` 通信桥

插件页面运行在 **opaque origin 沙箱 `iframe`** 中，受严格 CSP 保护：
- **禁止外网直连与 CDN**：CSP 为 `default-src 'none'; connect-src hbs-extension:`，禁止引用 `https://` 远程脚本/字体/样式或在页面直接 `fetch` 外网（需联网能力请封装为同包 `mcp.json` 服务）。
- **禁止使用 `localStorage` / `sessionStorage` / `indexedDB`**：opaque origin 下访问浏览器存储会抛 `SecurityError`；持久化状态一律走宿主的 `state:get` / `state:set`。
- **禁止表单原生跳转**：CSP 设置了 `form-action 'none'`，所有 `<form>` 监听 `submit` 时必须调用 `event.preventDefault()`。

### 标准页面桥模板（`ui/app.js`）

```js
const pending = new Map()
let appState = {}
let initialized = false

function readInitialSettings() {
  try {
    const el = document.getElementById('hbs-extension-settings')
    return el?.textContent ? JSON.parse(el.textContent) : {}
  } catch {
    return {}
  }
}

function request(type, fields = {}) {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    parent.postMessage({ channel: 'hbs:app', requestId, type, ...fields }, '*')
  })
}

window.addEventListener('message', async (event) => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const msg = event.data
  if (msg.channel === 'hbs:app-result') {
    const call = pending.get(msg.requestId)
    if (!call) return
    pending.delete(msg.requestId)
    if (msg.result?.ok) call.resolve(msg.result.value)
    else call.reject(new Error(msg.result?.error?.message || '宿主操作失败'))
  }
  if (msg.channel === 'hbs:ui-environment') {
    for (const [key, value] of Object.entries(msg.tokens ?? {})) {
      if (key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value)
      }
    }
    if (msg.theme) document.documentElement.dataset.hbsTheme = msg.theme
    if (msg.language) document.documentElement.lang = msg.language
  }
  if (msg.channel === 'hbs:app-ready' && !initialized) {
    initialized = true
    const settings = readInitialSettings()
    const loaded = await request('state:get')
    appState = loaded?.state && typeof loaded.state === 'object' ? loaded.state : {}
    render(settings)
  }
})

async function saveState(patch) {
  const next = { ...appState, ...patch }
  const saved = await request('state:set', { state: next })
  appState = saved?.state ?? next
}
```

### 按需声明的领域能力（`apps[].requirements`）
仅按实际功能最小化声明（实际是否可用以 `hbs:app-ready` 返回的 `capabilities` 为准）：
- `uiEnvironmentV1`（`access: "read"`）：自动同步宿主四套主题令牌（`light` / `dark` / `paper` / `eink`）与界面语言。
- `workbenchV1`（`access: "self"`）：支持 `request('workbench:open-instance')` 多开视图实例。
- `shellCustomizationV1`（`access: "read"` 或 `"read-write"`）：支持 `request('shell-customization:get')` 与 `request('shell-customization:update', { patch: { css, sidebarSide, dockSide } })` 动态读写本插件归属的运行时样式与外壳方位（传 `null` 清除覆盖；宿主可用 `Ctrl+Alt+Shift+S` 进入安全模式临时跳过）。
- `conversationDraftsV1`（`access: "attach-references"`）：支持 `request('conversation-drafts:attach-reference', { ... })` 将内容附加到聊天输入框草稿（不自动发送）。
- `mediaPreviewV1`（`access: "read"` 或 `"read-write"`）：支持 `request('media-preview:open', { request })` 调起宿主多媒体灯箱或文档预览窗；`read-write` 额外支持 `request('media-preview:edit-image', { request })` 独立画笔/裁剪/打码标注并接收 `hbs:workbench-changed` 回传。
- `documentsV1` / `gitReviewV1` / `terminalV1` / `browserV1`（`access: "read"` 或 `"read-write"`）：访问绑定工作区的文档、Git 变更、终端或内置浏览器。

## 五、宿主语义视觉令牌（适配四套主题）

样式文件一律使用宿主语义 CSS 变量并提供原生系统色回退，切勿写死只适配浅色或深色的固定色值：
- 画布与层级：`var(--app-bg, Canvas)`、`var(--surface-1, Canvas)`、`var(--surface-2, ButtonFace)`、`var(--surface-elevated, Canvas)`
- 文本层级：`var(--text-primary, CanvasText)`、`var(--text-secondary, GrayText)`、`var(--text-tertiary, GrayText)`
- 边框与交互态：`var(--border-subtle, GrayText)`、`var(--border-strong, GrayText)`、`var(--hover)`、`var(--selected)`
- 品牌与语义色：`var(--accent, Highlight)`、`var(--accent-hover)`、`var(--accent-soft)`、`var(--accent-contrast, HighlightText)`、`var(--success)`、`var(--warning)`、`var(--danger)`
- 字体栈：`var(--font-ui, system-ui, sans-serif)`、`var(--font-mono, monospace)`

## 六、输入框命令、派遣角色与遥测浮层

以下 `contributes` 片段可加入上面的便笺清单。圆环读取当前会话占用，点击后打开同包 `main` 面板。浮层沿用标准消息桥，监听 `hbs:app-context` 可取得 `{ surface: "popover", telemetry?: { binding, value?, progress?, tone } }`。未知读数显示 `—`。

```json
{
  "slashCommands": [
    { "id": "recap", "label": "起草摘要请求", "argumentHint": "<主题>", "action": { "type": "prompt-template", "template": "请归纳与「$ARGUMENTS」有关的决定和待办。" } }
  ],
  "widgets": [
    { "id": "usage", "label": "上下文占用", "placement": "composer-bar", "variant": "ring", "hostBinding": "session.context-usage", "command": { "type": "open-popover", "appId": "main", "width": 280, "height": 180 } }
  ]
}
```

让用户用 `/<packageId>:recap` 调用，短名 `/recap` 和 `aliases` 只有无冲突时才可用。`prompt-template` 默认填入草稿。仅当用户要一键发送时设置 `submit: true`。`$ARGUMENTS` 为参数全文，`$1` 至 `$9` 为位置参数，双引号内的词组占一个参数。打开面板可用 `{ "type": "open-app", "appId": "main", "presentation": "popover" }`。宿主动作使用 `host-action`，`target` 可选 `session.compact`、`session.clear`、`workbench.toggle-dock`、`workbench.open-settings`。

已有生态包可直接提供 `commands/**/*.md`、`agents/**/*.md` 或清单指定的包内文件。命令 Markdown 正文就是模板，frontmatter 可写 `description`、`argument-hint`、`aliases`。派遣角色可在 `contributes.agents` 声明 `id`、`name`、`description`、Markdown `entry`，派遣名为 `plugin:<packageId>:<agentId>`。角色正文沿用父会话工具与权限。命令与角色正文可使用 `${PLUGIN_ROOT}` 和非敏感 `${user_config.<key>}`，内联 shell 会原样显示并产生诊断。

## 七、为兼容渠道适配网关

只有字段差异时优先用声明式规则。在 `providerAdapters` 条目中设置 `baseProtocol`（`"openai-compatible"` 或 `"anthropic-messages"`），并将 `extraBody`、`omitParameters`、`reasoningFieldMap` 或 `toolSchemaPolicy` 放在同一个 `declarative` 对象内。推理字段可分别配置 `requestField`、`responseDeltaField`、`responseMessageField`。工具规则支持 `stripStrict`、`stripDollarSchema`、`stripAdditionalProperties`。

```json
{ "providerAdapters": [{ "id": "packet", "label": "Packet 网关", "baseProtocol": "openai-compatible", "declarative": { "omitParameters": ["store"] }, "script": "adapter.js" }] }
```

目录结构也可通过 `catalog` 声明。以 `plugins/plugin-author/templates/protocol-adapter/plugin.json` 的 Packet 网关为例，`path` 只写渠道下的相对路径，`items` 和 `fields.id` 分别指向列表和模型标识。用 `capabilityMap` 映射操作，用 `fields.maxOutputTokens` 读取上限，用 `declarative.outputLimitField` 指定输出上限的请求字段。`pagination.next` 读取原始响应的游标，`pagination.query` 指定参数名。`examples` 在本地校验映射，不联网、不运行脚本。复杂结构可用 `transformCatalog({ json })` 返回供字段映射的对象。刷新目录会联网，实际模型验证可能计费。

仅在请求或返回结构需要转换时添加包内 `.js`。例如网关用 `packet` 包装标准 chunk 或完整响应，同步的 `adapter.js` 可写为

```js
module.exports = {
  transformSseEvent({ data }) {
    return { dataFrames: [data === '[DONE]' ? '[DONE]' : JSON.parse(data).packet] }
  },
  transformResponse({ json }) { return json.packet },
}
```

声明规则先执行，QuickJS 再调用指定函数。可选 `transformRequest({ body, stream, model })` 返回请求体或 `{ body, extraHeaders? }`。`transformSseEvent({ event, data, state })` 可返回多个标准帧并更新当前请求的 `state`。`transformError({ status, bodyText })` 返回 `{ message, code? }` 或 `null`。脚本只处理报文，端点和认证留给宿主；保留工具调用 ID、参数分块和结束标志，确保模型能继续消费工具结果。

安装后用 `configure_provider({ action: "configure", provider, protocolAdapterId: "<packageId>:packet" })` 显式绑定，再用 `configure_provider({ action: "verify", provider, model })` 检查 `inference.ok`。若该渠道需要同时兼容流式与非流式，两种请求模式分别验证。清除绑定用 `protocolAdapterId: null`。

## 八、为生命周期事件提供上下文或运行命令

优先写 `prompt` Hook。宿主将包根和非敏感设置插值后的文本加入匹配会话的辅助上下文预算，全程无需子进程。需要运行已知本机程序时，才声明 `command`。

```json
{ "hooks": [
  { "id": "review-context", "name": "审阅约定", "event": "SessionStart", "type": "prompt", "prompt": "审阅结论请附文件位置。" },
  { "id": "git-version", "name": "记录本机 Git 版本", "event": "SessionStart", "type": "command", "command": "git --version" }
] }
```

可用事件为 `SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`PostCompact`、`SubagentStart`、`SubagentStop`、`Stop`、`Interrupt`、`PreModelRequest`、`PostModelRequest`、`TurnEnd`、`BeforeCommit`。插件禁止声明 `PermissionRequest`。两种 Hook 均可提供正则 `matcher`。提示型可设 `defaultEnabled`。命令型可附 `commandWindows` 和 `timeoutSeconds`，读取宿主注入的 `PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT` 与 `PLUGIN_DATA` / `CLAUDE_PLUGIN_DATA`。已有生态包可使用 `hooks/hooks.json` 的按事件分组声明。

安装或更新后，请用户在主窗口的插件详情核对事件和命令原文，手动开启「信任并启用此命令 Hook」。变更命令需要重新授权。智能体和插件页面没有授信接口。「智能体 → Hooks」可查看来源和状态。

## 九、向秘书贡献扩展

在 `extensions.com.hongbaoshu.contributes.assistantExtensions` 中声明 `specialists`、`routineTemplates`、`telephonyProviders`、`cards`、`stickers` 或 `predictionDirections`。同包卡片的 `action.appId` 和提供方的 `settingsAppId` 引用本包 `apps`。秘书只加载已启用插件的贡献，单条错误通过 `diagnostics` 报告。外部电话网关第一版仅提供注册位置。

需要操作助理工作面的页面声明 `assistantHubV1`、`scope: "workbench"` 及 `read` 或 `read-write`。用 `assistant-hub:request` 请求 `snapshot`，收到 `hbs:workbench-changed` 后刷新。写操作使用公开包的 `HbsAssistantHubRequest`。纯文本草稿可用 `conversationDraftsV1` 的 `conversation-drafts:insert-text` 写入，用户自行发送。

拥有 `assistantHubV1` 读写权限的已启用页面可以发送 `enqueueExtensionEvent`，使用包内稳定的 `eventKey` 去重。`target` 可选主秘书 `chief` 或本包贡献的 `<packageId>/<specialistId>`。`wake: true` 启动后台处理。使用 `proposeExtensionAction` 提交 `title`、`summary`、`actionLabel` 和 JSON `payload`。页面按 `proposalId` 幂等处理 `extension-action-resolved` 事件，其 `decision` 为 `confirm` 或 `dismiss`。
