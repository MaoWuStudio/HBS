// SPDX-License-Identifier: MPL-2.0
import { createHbsHarnessInteractionTools } from '../../electron/services/harness/tool-bindings/interaction-tools'
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_SETTINGS, type BuiltinSettingDefinition } from '../../shared/settings/settingsRegistry'
import { CANONICAL_TOOL_REGISTRY } from '../../shared/tools/canonicalToolRegistry'
import { TOOL_USER_PRESENTATION, localizeTool } from '../../shared/tools/toolUserPresentation'
import { localizeComposerCommands } from '../../shared/commands/composerCommandMatching'
import { createTranslator } from '../../shared/i18n/core'
import { translateSourceText } from '../../shared/i18n/sourceText'
import { KEY_DEFAULTS } from '../../shared/commands/workbenchKeyBindings'
import { HBS_PERMISSION_MODE_DEFINITIONS } from '../../shared/permissions/permissionProfiles'
import { STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES } from '../../electron/services/tools/workspace-files/structured-workspace-file-contracts'
import { CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES } from '../../shared/conversations/conversationExport'
import { RENDERER_MESSAGE_PAGE_SIZE } from '../../shared/chat/rendererMessagePage'
import { SESSION_RESOURCE_SCAN_PAGE_SIZE, RESOURCE_SEARCH_LINE_PAGE_SIZE } from '../../shared/links/appResources'
import { PROGRAMMATIC_TOOL_NAMES } from '../../shared/tools/programmaticToolModelDefinitions'
import { ADDITIONAL_SESSION_TOOL_NAMES } from '../../shared/tools/toolConfiguration'
import { resolveBuiltinToolWireAlias } from '../../shared/tools/builtinToolWireNames'

const cell = (value: unknown) => String(value ?? '未设置').replaceAll('|', '\\|').replaceAll('\n', '<br>')
const table = (headers: string[], rows: unknown[][]) => [headers, headers.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n')
const access = { never: '仅手动修改', always_ask: '每次人工确认', follow_mode: '遵循操作模式' }
const settings = Object.entries(BUILTIN_SETTINGS).map(([key, raw]) => {
  const entry: BuiltinSettingDefinition = raw
  return [key, entry.label, entry.description ?? '', entry.type === 'choice' ? entry.options.map((option) => `${option.value}（${option.label}）`).join('、') : `${entry.type}${entry.nullable ? ' / null' : ''}`, JSON.stringify(entry.default), access[entry.agentAccess]]
})

const zhManualToolDescriptions: Readonly<Record<string, string>> = {
  browser: '查看、操作和录制内置浏览器页面与已授权的外部浏览器伴侣标签页，或按已保存账号规则申请私有登录。',
  inspect_visual: '放大已观察窗口或已共享画面的局部区域；也支持录制 Windows 窗口/区域画面与伴音或跨平台摄像头短片（含 `record_checkpoint` 分段封存）。',
  configure_agent: '管理人格预设、提示词模块、生命周期 Hooks、正则规则、智能预测、个人命令、多模态与辅助能力路由及上下文设置。',
  configure_provider: '管理 API 渠道、模型选择、本地生成服务登记和订阅登录；密钥保存在 Host 凭据库。',
  manage_plugins: '浏览与搜索插件市场、安装与更新插件、准备受管创作目录、导出主题或生成语言包、启停卸载、验证清单并管理公开设置。',
  generate_image: '调用已配置的生图渠道（官方、兼容网关、本机生成服务或插件模态提供方）生成或编辑图片（支持 PNG/JPEG/WebP/GIF/SVG、Nano Banana 3 原生放大与拆层 ZIP、`file_only` 仅落盘交付及 `recoverStep` 本地步骤恢复）。',
  transcribe_media: '调用已配置的语音识别渠道（Vertex AI / Gemini、DeepSeek ASR、小米 MiMo、OpenAI、兼容语音渠道或插件提供方）提取本地音视频或当前会话附件的语音文本。',
  access_tool_catalog: '搜索已准入工具、按名称读取一项或多项参数并调用单项工具；也支持 `@models` 只读选型预检及主聊天 `@images`、`@context`、`@time`、`@commands` 查询。',
}

const enManualToolDescriptions: Readonly<Record<string, string>> = {
  browser: 'View, interact with, and record embedded browser pages and authorized companion tabs, or request private sign-in under saved account rules.',
  inspect_visual: 'Zoom into a region of an observed desktop window or shared screen, or record Windows window/region video+audio clips and cross-platform camera captures (including `record_checkpoint` segments).',
  configure_agent: 'Manage personas, prompt modules, lifecycle hooks, regex rules, prediction policy, personal commands, capability/auxiliary routing, and context settings.',
  configure_service: 'Configure web search, manage local or remote MCP servers, remove connections, and inspect dependencies and authentication.',
  configure_provider: 'Manage API channels, model selection, local generation registrations, and subscription sign-in; credentials stay in the Host vault.',
  manage_model_library: 'Inspect hardware, discover compatible public models, install or import weights, verify inference, configure generation routes and maintain managed storage.',
  manage_local_models: 'Start Ollama, pull or inspect models, and wire or verify local endpoints under existing command permissions and approvals.',
  manage_plugins: 'Browse and search the marketplace, install/update/enable/disable/remove extensions, prepare authoring folders, export themes, generate language packs, verify manifests, and manage public settings.',
  skills_read: 'Read a skill body or bundled reference file; reading Office/PDF skills also prepares or reuses the shared HBS document runtime without expanding execution authority.',
  file_read: 'Read workspace files, manual pages, accessible session transcripts, current session attachments, or selected/referenced terminal output (`hongbaoshu://terminal-output/...`).',
  generate_image: 'Generate or edit images (including GIF/SVG routes, Nano Banana 3 native upscale/layering ZIP bundles, `file_only` delivery without automatic visual feedback, and `recoverStep` local recovery) via configured official, compatible, local generation, or plugin image channels.',
  transcribe_media: 'Transcribe speech from local audio/video files or current-session attachments via configured Vertex AI / Gemini, DeepSeek ASR, Xiaomi MiMo, OpenAI, compatible speech, or plugin STT channels.',
  access_tool_catalog: 'Search admitted tools, read one or more definitions by name, invoke a single tool, or run read-only `@models` preflight and main-chat `@images`, `@context`, `@time`, and `@commands` queries.',
}

const toolText = (name: string) => localizeTool(name, createTranslator('zh-CN'))
const tools = CANONICAL_TOOL_REGISTRY.filter((entry) => entry.exposure === 'model-visible').map((entry) => {
  const text = TOOL_USER_PRESENTATION[entry.logicalName]
  if (!text) throw new Error(`Missing manual tool explanation: ${entry.logicalName}`)
  const description = zhManualToolDescriptions[entry.logicalName] ?? text[1]
  return [entry.wireName, toolText(entry.logicalName).label, description, toolText(entry.logicalName).condition, entry.logicalName === 'update_settings' ? '按设置分类；对话偏好与输入器布局始终由用户确认' : entry.logicalName === 'file_delete' ? '请求批准、帮我批准都由用户确认；完全访问遵循现有治理' : '按当前权限档、审批策略与具体操作判断']
})
const programs = [...PROGRAMMATIC_TOOL_NAMES, ...ADDITIONAL_SESSION_TOOL_NAMES.filter(name => name === 'apply_patch')].map(name => [resolveBuiltinToolWireAlias(name), toolText(name).label, toolText(name).description, toolText(name).condition, '沿用所调用工具的权限和确认规则；读取保留结果不重放操作'])
const interactionNames = [...createHbsHarnessInteractionTools({ userMessageModel: 'gpt-6.3-astra' }).map(tool => tool.name), 'access_tool_catalog', 'access_mcp_service']
const interactionTools = [
  ...interactionNames.map(name => [name, toolText(name).label, zhManualToolDescriptions[name] ?? toolText(name).description, toolText(name).condition]),
  ['request_voice_call', '邀请实时通话', '在前台会话向用户发出实时音视频通话邀请（可附带建议共享屏幕、窗口或摄像头）。', '前台会话实时通话渠道已配置时'],
  ['end_voice_call', '挂断实时通话', '结束当前会话正在进行的实时通话。', '当前会话持有活动实时通话时'],
]
const taskAndHandoffNames = [
  'list_task_activity',
  'followup_agent_task',
  'wait_for_activity',
  'read_task_result',
  'transfer_task_service',
  'control_task_worktree',
  'exit_plan_mode',
  'request_orchestrator_review',
] as const
const taskAndHandoffTools = taskAndHandoffNames
  .map(name => [name, toolText(name).label, toolText(name).description, toolText(name).condition])
const schedules = ADDITIONAL_SESSION_TOOL_NAMES.filter(name => name === 'schedule').map(name => [resolveBuiltinToolWireAlias(name), toolText(name).label, toolText(name).description, toolText(name).condition])
const programGuidance = [
  '## 查找与调用工具',
  '首轮直接提供已准入的文件读写搜改、音视频读取、命令、提问、待办、技能读取、网页搜索与抓取。用 `dispatch_agent_task` 派发子任务，按本轮声明用 `inspect_agent_tasks` 查询，或用 `wait_for_activity` 等待活动、`read_task_result` 分页读取结果。浏览器和桌面操作默认由当前会话执行。内置浏览器 `browser` 默认在首轮提供。可在工作面或工作区设置中调整提供时机。技能上下文关闭或目录过长而延迟加载时，首轮直接提供 `skills_list`。技能源已开启但没有可发现技能时，`skills_list` 仍在按需工具目录中。显式指定本轮工具时，子任务、工作流和 Goal 都逐项按清单准入。',
  '目标管理、网页展示、桌面、图片查看与生成、转写、文件移动与回收、产物交付、定时、工作流、子任务干预、工作台管理与外部 MCP 工具通常按需调用。实时通话所属会话优先直接列出获准的桌面工具。已在本轮声明的工具可以直接调用，无需先查目录。`access_tool_catalog` 的 query 搜索工具，name 读取单项完整说明和参数，names 一次读取多项，例如 `{"names":["window_manage","observe","act"]}`；`query="@models"` 只读查询本机模型目录候选与多步骤预检，主聊天另支持 `@images`、`@context`、`@time`、`@commands` 只读查询。定义通过工具结果返回。执行时传 name 和 arguments 对象，嵌套参数保留原结构。原有 arguments_json 字符串仍可用，两种格式只选一种。目录查询、执行和任务进度均沿用相同的顶层工具声明。',
  '挂载 MCP 服务时有 `access_mcp_service`，可在服务发现期间查询具体工具。开启脚本编排时有 `run_tool_script` 和 `read_tool_result`。支持异步工具调用的模型路由提供 `wait_for_tools`。关闭脚本编排仍可通过目录调用已启用的 `manage_ollama`，其命令动作沿用命令工具的准入和审批。',
  '### 并发与程序结果',
  '`control_command` 的 terminate:true 按返回的 session_id 停止指定命令，也支持非交互命令；不停止聊天或其他任务。停止请求不排在输出等待之后，日志仍可回读。根据 termination 与实际 status 判断终止是否确认。grep 的 multiline:true 支持跨行正则和点号匹配换行，分页仍保留物理行号，计数模式区分匹配行数和正则匹配次数。',
  '同一轮连续的 `parallel_safe` 调用可以并行；`serial` 或未声明的工具形成串行边界。程序里的 `Promise.all` / `Promise.allSettled` 并发提交子调用，实际执行仍遵循 Host 声明。独立 `exec_command` 可以并行；有共享文件或结果依赖时应顺序 await，Host 不分析脚本的读写依赖。同一运行中 session 的 `control_command` 按到达顺序处理输入和输出游标，不同 session 可以并行。',
  '单文件 `edit` 的 `edits[]` 顺序替换，全部成功后一次写入，不承诺跨文件原子回滚。',
  '目录 helper 的返回不同：`tools.catalog.search` 直接返回带 name、path 和 concurrency 的数组，query 按工具名、描述和参数词项排序，精确名称优先，支持多词及中文；空 query 列出当前可用叶子，无匹配返回空数组。`tools.catalog.get` 以精确名称读取输入 Schema 和 outputDescription；先读取陌生工具的契约，再调用或解析输出。`tools.results.read` 返回本会话的保留结果，不重放操作（回看已落盘图片画面需经当前授权调用 `view_image`）。宿主在 `run_tool_script` 返回中汇总子调用概况（含被脚本捕获的失败或终态未知项），调用计数不代表业务覆盖完整度。叶子调用返回 `{status,content,data?,resultRef}`，data 为已披露业务数据：文件正文读 `r.data.content`，命令读 `r.data.output`，MCP 使用 structuredContent；未知或纯文本输出可以没有 data。返回选定字段可减少上下文重复。',
  '文件批处理的人工审批等待暂停执行预算；用户停止仍立即取消。审批前未启动目标与已启动但终态未知分别记录；未知副作用不自动重放。文件系统 Glob 的 fullList 可交给同一工具，从头分页读取该次扫描的有序清单。后续照传 nextGlob，直到它为 null。scanLimited 或 skippedCount 表明初次扫描的覆盖不完整。每页复核当前读取权限，会话清理或应用重启后旧游标失效。',
  '文件系统 Grep 加 page_size 可分页读取同一次搜索。content 按源行展示，重叠上下文只出现一次。长行按 column_limit 个 Unicode 码点分片，照传 nextGrep 从原文下一列或下一行继续。files_with_matches 和 count 按文件分页。普通查询仍提前停止，显式 max_results 限制本次收录的匹配行或文件数。scanComplete 表示原扫描的覆盖情况。每页复核源文件读取权，目录遍历还复核原目录链的列举权。原地修改后可读回搜索时的正文，替换文件或复核权限失败会使该快照失效并释放私有正文。已交付的页按会话历史规则保留。',
  '小型正文快照留在内存。单份已入选的 UTF-8 正文达到 4 MiB，或继续保留将使本会话内存中的正文超过 16 MiB 时，桌面主进程将当前快照写入加密临时文件。每份快照使用独立密钥，密钥只留在主进程。两种存储方式使用相同的分页游标和逐页权限复核。Windows 上，若其他进程已打开该文件，密文可能保留到其句柄关闭，已失效的游标仍无法回读。',
  'Windows 上，交给 rg 的临时输入可能含有源文件全文和转为 UTF-8 的明文副本。批次结束时主进程释放输入句柄，主进程强退时由系统关闭。其他进程预先取得的兼容读句柄或硬链接仍可能保留明文。空目录在后台回收。重启时仅清理当前 profile 内、原主进程已退出且父子目录身份仍与创建时一致的空查询目录。同名替换件、尚未完成分配的目录和旧版系统临时目录均保留。详见[命令指南](../按需工具指南/命令执行与恢复.md)与[文件读取指南](../按需工具指南/文件与附件读取.md)。',
].join('\n\n')
const pages: Record<string, string> = {
  '设置一览': table(['设置键', '名称', '说明', '类型 / 选项', '默认值', 'AI 修改'], settings),
  '工具一览': '本轮工具由模型路由、当前配置、插件和权限共同决定。外部 MCP 工具以已挂载服务的声明为准。\n\n工具页按分类及 MCP 来源展示工具，并保留技术标识。胶囊开关修改所选人格在后续轮次的工具选择。主聊天默认在目录提供三个目标工具，关闭「创建目标」会禁用整组。页面计数表示已选择的可配置项目，实际请求的工具清单见上下文账本（`Ctrl+Alt+L`），可用时工具详情同时展示最终提交给模型渠道的声明摘要。\n\n' + table(['模型工具名', '名称', '用途', '挂载条件', '确认规则'], tools)
    + '\n\n## 模型编排工具\n\n编排入口从本轮已准入工具派生，本身不增加文件、网络或命令权限。普通工具仍可直接调用。\n\n' + table(['模型工具名', '名称', '用途', '挂载条件', '确认规则'], programs)
    + '\n\n## 会话辅助工具\n\n' + table(['模型工具名', '名称', '用途', '提供条件'], interactionTools)
    + '\n\n## 异步任务与双模移交工具\n\n' + table(['模型工具名', '名称', '用途', '提供条件'], taskAndHandoffTools)
    + '\n\n## 定时任务\n\n' + table(['模型工具名', '名称', '用途', '提供条件'], schedules)
    + '\n\n任务在应用运行时向原会话投递；重启后恢复，离线错过的执行合并补投递一次。一次性任务、固定间隔、指定时区的每日或每周任务均可配置。投递回执不代表模型已完成工作；投递失败时保留任务与错误，可在修复后恢复。删除定时任务不取消已投递的工作。\n\n已挂载 MCP 服务可通过 access_mcp_service 列出可用工具，按名称读取单项参数并调用。声明 resources 能力的服务另提供 resources/list、resources/templates/list 与 resources/read，URI 和游标沿用原服务的授权。'
    + '\n\n' + programGuidance + '\n',
  '斜杠命令': '输入 `/` 打开选择器，支持内置命令、已启用插件命令与个人命令（重名时显示来源）。支持当前界面的本地化名称、别名和标准英文命令，不区分大小写；全角 `／` 和英文字母也可识别。例如 `/压`、`/COM` 都能找到「压缩」，`/设置` 与 `/config` 打开相同设置。说明文字也参与搜索。\n\n本地化名称可以包含空格。`/目标 任务正文` 与 `/goal 任务正文` 都会创建目标；`/技能` 与 `/skill` 都会打开技能列表，选定技能后保留原有技能 ID 和参数语法；`/预测` 或 `/predict` 触发智能指令预测；`/mcp` 打开本轮 MCP 服务、工具与提示模板选择器。\n\n' + table(['名称', '标准命令', '本地化别名', '用途'], localizeComposerCommands(createTranslator('zh-CN')).map((entry) => [entry.label, entry.name, entry.aliases.join('、') || '—', entry.desc])),
  '快捷键': '这里是默认绑定；可以在设置中的快捷键页面修改。macOS 的 Control 操作可使用 Command。禁用的内置工作面不响应其快捷键。\n\n' + table(['操作', '默认快捷键'], Object.values(KEY_DEFAULTS).map((entry) => [entry.label, entry.key || '未设置'])),
  '权限与档位': '操作模式组合了权限档、审批策略和审批人。会话中的实际配置优先；除下表三种交互模式外，还支持内置只读档 `:read-only`、用户自定义 TOML 权限档与 `untrusted` 审批策略，只读档不提供文件写入、移动或删除能力。\n\n' + table(['模式', '权限档', '审批策略', '审批人'], Object.values(HBS_PERMISSION_MODE_DEFINITIONS).map((entry) => [({ request: '请求批准', approve_for_me: '帮我批准', full_access: '完全访问' })[entry.modeId], entry.profileId, entry.approvalPolicy, entry.reviewer === 'user' ? '用户' : '批准代理'])),
  '各种上限': '下面区分页大小和真实限制。页大小不代表历史总量上限，可以继续翻页。模型上下文和输出能力依所选 Provider、模型及配置而定，未知值保持未知。\n\n' + table(['项目', '当前值', '含义'], [
    ['文件读取默认窗口', STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES, '行 / 次（设置 offset 未指定 limit 时的默认窗口）；省略 offset 和 limit 可读取全文，或显式指定更大 limit，使用 nextRead 继续（终端输出与 PDF 字符窗口使用 nextOffset）'],
    ['界面历史消息页', RENDERER_MESSAGE_PAGE_SIZE, '条 / 页；不是历史总数上限'],
    ['会话搜索扫描页', SESSION_RESOURCE_SCAN_PAGE_SIZE, '篇 / 页；还有 nextCursor 时可继续'],
    ['只读资源搜索扫描行', RESOURCE_SEARCH_LINE_PAGE_SIZE, '行 / 页；可在同一长会话内继续，不截断历史总量'],
    ['会话导出自动转文件阈值', CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES, '字节；不截断内容'],
    ['运行命令输出', '持续写入完整日志', '内存预览和回读窗口有界，按游标继续读取；背压和取消仍生效'],
  ]),
}
const directory = path.resolve('docs/manual/zh-CN/参考')
const enDirectory = path.resolve('docs/manual/en-US/reference')

const enAccess = { never: 'Manual only', always_ask: 'Always ask', follow_mode: 'Follow permission mode' }
const enTranslator = createTranslator('en-US')
// Text without a UI translation, or with a different meaning in a settings table.
const settingTerms = new Map([
  ['秘书记忆提炼准则', 'Secretary memory distillation instructions'],
  ['自动提炼秘书记忆', 'Automatically distill secretary memory'],
  ['秘书活跃时长（分钟，留空跟随渠道）', 'Secretary active minutes (null follows channel)'],
  ['秘书默认活跃时长（分钟）', 'Secretary fallback active minutes'],
  ['秘书冷启动活动索引数', 'Secretary recent activities on restart'],
  ['秘书冷启动消息数', 'Secretary recent messages on restart'],
  ['秘书冷启动历史 Token 预算', 'Secretary history token budget on restart'],
  ['默认权限档位', 'Default permission profile'],
  ['批准代理', 'Approval reviewer'],
  ['按工作区保存的权限偏好。', 'Permission preferences saved for each workspace.'],
  ['输入器布局', 'Composer layout'],
  ['仅保存布局差异。按 global、main、side、secretary、工作面@工作区或 plugin:项目分层，items 记录命令 id、place 与 shortcut，order 为顺序。位置支持 bar、menu、more、hidden。', 'Stores layout overrides only. Scoped across global, main, side, secretary, surface@workspace, or plugin:project layers; items record command id, place, and shortcut, and order sets sequence. Supported placements: bar, menu, more, hidden.'],
  ['关闭', 'Off'],
  ['隐藏', 'Hidden'],
  ['折叠', 'Collapsed'],
  ['展开', 'Expanded'],
])
const enSettingText = (source: string) => !source ? '' : (settingTerms.get(source) ?? translateSourceText(source, enTranslator, undefined, 'en-US'))
const enSettings = Object.entries(BUILTIN_SETTINGS).map(([key, raw]) => {
  const entry: BuiltinSettingDefinition = raw
  const type = entry.type === 'choice'
    ? entry.options.map(option => `${option.value} (${enSettingText(option.label)})`).join(', ')
    : `${entry.type}${entry.nullable ? ' / null' : ''}`
  return [key, enSettingText(entry.label), enSettingText(entry.description ?? ''), type, JSON.stringify(entry.default), enAccess[entry.agentAccess]]
})
const enToolText = (name: string) => localizeTool(name, enTranslator)
const enTools = CANONICAL_TOOL_REGISTRY.filter((entry) => entry.exposure === 'model-visible').map((entry) => {
  const text = enToolText(entry.logicalName)
  const description = enManualToolDescriptions[entry.logicalName] ?? text.description
  return [entry.wireName, text.label, description, text.condition, entry.logicalName === 'update_settings' ? 'By setting category; conversation preferences and composer layout always ask' : entry.logicalName === 'file_delete' ? 'Always asks in Ask/Approve-for-me; Full Access follows governance' : 'Follows active permission profile, approval policy and operation']
})
const enPrograms = [...PROGRAMMATIC_TOOL_NAMES, ...ADDITIONAL_SESSION_TOOL_NAMES.filter(name => name === 'apply_patch')].map(name => [resolveBuiltinToolWireAlias(name), enToolText(name).label, enToolText(name).description, enToolText(name).condition, 'Inherits permission and approval rules of invoked tools; reading retained results does not replay actions'])
const enInteractionTools = [
  ...interactionNames.map(name => [name, enToolText(name).label, enManualToolDescriptions[name] ?? enToolText(name).description, enToolText(name).condition]),
  ['request_voice_call', 'Request live call', 'Invite the user to start a live voice or video call in the active foreground chat (optionally suggesting screen, window, or camera sharing).', 'When a live voice route is configured for the foreground chat'],
  ['end_voice_call', 'End live call', 'Hang up the active live call owned by the current conversation.', 'While the conversation owns an active live call'],
]
const enTaskAndHandoffTools = taskAndHandoffNames
  .map(name => [name, enToolText(name).label, enToolText(name).description, enToolText(name).condition])
const enSchedules = ADDITIONAL_SESSION_TOOL_NAMES.filter(name => name === 'schedule').map(name => [resolveBuiltinToolWireAlias(name), enToolText(name).label, enToolText(name).description, enToolText(name).condition])
const enProgramGuidance = [
  '## Finding and using tools',
  'First-turn requests directly expose admitted file read/write/search/edit tools, `media_read` (when the route supports audio or video), commands, `ask_user_question`, `todo_write`, `skills_read`, `web_search`, and `web_fetch`. Use `dispatch_agent_task` to delegate subtasks, and depending on the turn surface use `inspect_agent_tasks` or wait with `wait_for_activity` and page through results with `read_task_result`. The current session handles browser and desktop actions by default, and the embedded `browser` tool is offered on the first turn when permitted. Surface and workspace policies can change disclosure timing. When skill context is off or deferred because the list is long, `skills_list` is offered directly (`skills_list` stays in the on-demand catalog when skill sources are enabled with zero discovered skills). When a turn specifies an explicit tool allowlist, subtasks, workflows, and Goals each admit tools strictly against that list.',
  'Goal management, `present_browser`, desktop control, image viewing and generation, transcription, file move/trash, `deliver_artifact`, schedules, workflows, subtask interventions, workbench management, and external MCP tools are normally discovered on demand. During a live call, the owning session prioritizes permitted desktop tools in its direct declarations. Call tools already listed for this turn without a catalog lookup. In `access_tool_catalog`, use `query` to search, `name` to read one full schema, `names` to read several at once (for example `{"names":["window_manage","observe","act"]}`), `query="@models"` to inspect read-only local model candidates and multi-step preflight, or main-chat `@images`, `@context`, `@time`, and `@commands` queries. Pass `name` and an `arguments` object to execute a tool. Keep nested objects intact. The legacy `arguments_json` string remains available as an alternative.',
  'Mounted MCP services expose `access_mcp_service` for service-scoped discovery and execution. Enabling programmatic orchestration adds `run_tool_script` and `read_tool_result`; routes supporting asynchronous tool calls also expose `wait_for_tools`. Even when scripting is disabled, `manage_ollama` remains callable via the catalog and its command actions follow command admission and approval.',
  '### Concurrency and programmatic results',
  '`control_command` with `terminate: true` stops the target command by `session_id` (including non-interactive commands) without stopping the conversation or sibling tasks; termination requests bypass output-wait queues while keeping logs readable. Check `termination` and `status` to confirm exit. `grep` with `multiline: true` enables cross-line regular expressions and dot-matches-newline while keeping physical line numbers across pages and distinguishing matched lines from regex match counts.',
  'Consecutive `parallel_safe` calls in the same turn can execute concurrently; `serial` or undeclared tools form sequential boundaries. Inside `run_tool_script`, `Promise.all` / `Promise.allSettled` submit child calls concurrently while the Host still enforces declared concurrency. Independent `exec_command` calls may run in parallel, whereas shared-file or dependent operations must be `await`ed sequentially. `control_command` calls targeting the same live session serialize input and output cursors in arrival order; distinct sessions run in parallel.',
  'Single-file `edit` applies `edits[]` replacements in order and writes once after every replacement matches; cross-file atomic rollback is not implied.',
  'Programmatic helpers return structured values: `tools.catalog.search` returns `{ name, path, concurrency }[]` ranked by exact name then multi-term/CJK matches (empty `query` lists all admitted leaf tools); `tools.catalog.get` reads exact input schema and `outputDescription`; `tools.results.read` reads retained results in the current session without replaying side effects (use `view_image` under current permissions to re-inspect saved image pixels). The Host summary on `run_tool_script` reports settled child calls—including caught failures or unknown outcomes in `toolCalls`—and call counts alone do not imply full coverage. Leaf calls return `{ status, content, data?, resultRef }`, where `data` carries structured payloads (`r.data.content` for file reads, `r.data.output` for commands, `structuredContent` for MCP). Returning only selected fields reduces context duplication.',
  'Human approval waits on file batches pause execution-time budgets while user Stop still cancels immediately. Pre-approval unstarted targets and started targets with unknown outcomes are recorded separately; unknown side effects are never replayed automatically. Pass `fullList` back to `glob` and follow `nextGlob` until `null` (`scanLimited` or `skippedCount` indicates partial initial coverage). Every page re-verifies read permission, and cursors expire on session cleanup or app restart.',
  'Adding `page_size` to `grep` pages through one search snapshot (`content` deduplicates overlapping context lines, splits long lines by `column_limit` Unicode code points, and continues via `nextGrep`; `files_with_matches` and `count` page by file; `scanComplete` reports initial scan completeness). Each page rechecks file read and directory listing permissions; in-place edits still read back the captured snapshot, whereas file replacement or permission loss invalidates the snapshot and frees private text.',
  'Small text snapshots stay in memory. Once an admitted UTF-8 snapshot reaches 4 MiB—or keeping it would push session snapshot memory past 16 MiB—the desktop main process spills it to an encrypted temporary file with a per-snapshot in-memory key, preserving identical pagination cursors and per-page permission rechecks. On Windows, another process holding an open handle may delay ciphertext deletion until close, though invalidated cursors remain unreadable.',
  'On Windows, temporary inputs fed to `rg` may include full source text or UTF-8 plaintext copies. The main process releases handles at batch end (and the OS closes them on abrupt exit), though pre-existing compatible read handles or hard links held by external processes could retain plaintext. Empty directories are reclaimed in the background; on restart, HBS removes only empty query directories inside the active profile whose original main process exited and whose parent/child directory identities match creation time. See the [command guide](../../tool-guides/commands.md) and [file guide](../../tool-guides/reading.md) for details.',
].join('\n\n')
const enPages: Record<string, { title: string; body: string }> = {
  'settings': {
    title: 'Settings reference',
    body: table(['Setting key', 'Name', 'Description', 'Type / options', 'Default', 'Agent access'], enSettings),
  },
  'tools': {
    title: 'Tools reference',
    body: 'Available tools for each turn depend on the active model route, configuration, enabled plugins and permission profile. External MCP tools follow their mounted server declarations.\n\nThe Tools page groups entries by category and MCP source while keeping technical IDs visible. Toggles update the selected persona for subsequent turns. Main conversations enable the three goal tools in the catalog by default; disabling Create goal disables the group. Page counts show selected configurable items; open Context & Session Lineage (`Ctrl+Alt+L`) to inspect the actual sampled tool definitions, and check tool details for the final provider declaration summary when available.\n\n'
      + table(['Model tool name', 'Label', 'Purpose', 'Availability', 'Approval rule'], enTools)
      + '\n\n## Programmatic orchestration tools\n\nProgrammatic tools derive from admitted tools for the turn and never expand filesystem, network or command authority.\n\n'
      + table(['Model tool name', 'Label', 'Purpose', 'Availability', 'Approval rule'], enPrograms)
      + '\n\n## Session interaction tools\n\n'
      + table(['Model tool name', 'Label', 'Purpose', 'Availability'], enInteractionTools)
      + '\n\n## Async task and Dual-Model handoff tools\n\n'
      + table(['Model tool name', 'Label', 'Purpose', 'Availability'], enTaskAndHandoffTools)
      + '\n\n## Scheduled tasks\n\n'
      + table(['Model tool name', 'Label', 'Purpose', 'Availability'], enSchedules)
      + '\n\nSchedules support one-time, fixed-interval, and timezone-aware daily or weekly runs and deliver work to the original conversation while HBS is running. After a restart, missed runs are combined into one delivery. A delivery receipt confirms that the task reached the conversation, not that the model finished the work; failed deliveries retain the schedule and error so you can recover them. Deleting a schedule leaves work already delivered in place.\n\nMounted MCP servers expose tools through `access_mcp_service`, and servers declaring `resources` also provide `resources/list`, `resources/templates/list`, and `resources/read` under the same server authorization.'
      + '\n\n' + enProgramGuidance + '\n',
  },
  'slash-commands': {
    title: 'Slash commands',
    body: 'Type `/` (or full-width `／`) in the composer to open the command picker, including built-in commands, enabled plugin commands, and personal commands (disambiguated by source when names collide). Localized labels (including multi-word labels with spaces), aliases, descriptions, and canonical English names are all searchable case-insensitively.\n\nUse `/goal <task>` to start a multi-turn goal, `/skill` to pick an enabled skill, `/predict` to trigger instruction prediction or draft completion, and `/mcp` to open the per-turn MCP server, tool, and prompt-template picker.\n\n'
      + table(['Label', 'Command', 'Aliases', 'Description'], localizeComposerCommands(enTranslator).map((entry) => [entry.label, entry.name, entry.aliases.join(', ') || '—', entry.desc])),
  },
  'shortcuts': {
    title: 'Keyboard shortcuts',
    body: 'Default key bindings. Customize them under Settings -> Keyboard shortcuts. On macOS, Control actions accept Command. Disabled built-in surfaces ignore their shortcuts.\n\n'
      + table(['Action', 'Default shortcut'], Object.values(KEY_DEFAULTS).map((entry) => [entry.en, entry.key || 'Unbound'])),
  },
  'permissions': {
    title: 'Permissions and profiles',
    body: 'Permission modes combine a permission profile, approval policy and reviewer. Session-level configuration takes precedence; beyond the three interactive modes below, HBS also supports the built-in `:read-only` profile, user-defined custom TOML permission profiles, and the `untrusted` approval policy. Read-only profiles never expose file write, move or delete tools.\n\n'
      + table(['Mode', 'Profile', 'Approval policy', 'Reviewer'], Object.values(HBS_PERMISSION_MODE_DEFINITIONS).map((entry) => [({ request: 'Ask approval', approve_for_me: 'Approve for me', full_access: 'Full access' })[entry.modeId], entry.profileId, entry.approvalPolicy, entry.reviewer === 'user' ? 'User' : 'Approval agent'])),
  },
  'limits': {
    title: 'Windows and paging limits',
    body: 'Page sizes bound a single read or render window rather than total history capacity. Model context windows and output limits depend on the active provider and model.\n\n'
      + table(['Item', 'Current value', 'Meaning'], [
        ['File read default window', STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES, 'Lines per bounded window when offset is set without limit; omit both offset and limit for a full text read, pass a larger limit, and continue with nextRead (terminal output and PDF character windows use nextOffset)'],
        ['UI message history page', RENDERER_MESSAGE_PAGE_SIZE, 'Messages per loaded page; not a cap on total conversation history'],
        ['Session resource scan page', SESSION_RESOURCE_SCAN_PAGE_SIZE, 'Sessions per page; continue with nextCursor'],
        ['Read-only resource search lines', RESOURCE_SEARCH_LINE_PAGE_SIZE, 'Lines per page; continues within long sessions without truncating total history'],
        ['Conversation export auto-file threshold', CONVERSATION_EXPORT_AUTO_FILE_THRESHOLD_BYTES, 'Bytes before exporting directly to file without truncation'],
        ['Running command output', 'Continuous log', 'Bounded preview windows with offset continuation; backpressure and cancellation remain active'],
      ]),
  },
}

const check = process.argv.includes('--check')
if (!check) {
  fs.mkdirSync(directory, { recursive: true })
  fs.mkdirSync(enDirectory, { recursive: true })
}
let stale = false
for (const [name, body] of Object.entries(pages)) {
  const file = path.join(directory, `${name}.md`)
  const text = `# ${name}\n\n<!-- Generated by \`npm run manual:generate\`. Do not edit by hand. -->\n\n${body}\n\n[返回首页](../index.md)\n`
  if (check) { if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== text) { console.error(`Manual reference is stale: ${file}`); stale = true } }
  else fs.writeFileSync(file, text)
}
for (const [slug, { title, body }] of Object.entries(enPages)) {
  const file = path.join(enDirectory, `${slug}.md`)
  const text = `# ${title}\n\n<!-- Generated by \`npm run manual:generate\`. Do not edit by hand. -->\n\n${body}\n\n[Back to manual home](../index.md)\n`
  if (check) { if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== text) { console.error(`Manual reference is stale: ${file}`); stale = true } }
  else fs.writeFileSync(file, text)
}
if (stale) process.exitCode = 1
else console.log(`Manual reference: ${Object.keys(pages).length + Object.keys(enPages).length} pages ${check ? 'checked' : 'generated'}.`)
