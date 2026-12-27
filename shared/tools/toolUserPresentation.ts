// SPDX-License-Identifier: MPL-2.0
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from './builtinToolWireNames'

/** Display only: configuration keys, capability names and saved receipts keep their identities. */
export function formatToolDisplayName(name: string): string {
  return resolveBuiltinToolWireAlias(name)
}

/** User-facing explanations, kept separate from the instructions sent to models. */
export const SESSION_TOOL_USER_PRESENTATION = {
  spawn_agent: ['派发子任务', '创建子任务，或继续指定的子任务。', '主聊天；子任务遵循继承权限'],
  wait_agent: ['查询子任务', '列出可见子任务，也可等待或读取指定子任务的结果。', '子任务服务可用时'],
  interrupt_agent: ['中断子任务', '停止指定子任务当前运行。', '会话已有子任务时'],
  send_agent_message: ['任务消息', '向运行中的子任务发送信息，或从子任务向上汇报进展、发现和异常。', '任务协作时'],
  start_workflow: ['启动工作流', '创建分阶段的协作流程。', '主聊天'],
  wait_workflow: ['查询工作流', '列出流程、读取状态或等待指定流程。', '工作流服务可用时'],
  control_workflow: ['控制工作流', '暂停、恢复或取消指定流程。', '会话已有工作流时'],
} as const satisfies Readonly<Record<string, readonly [string, string, string]>>

// These descriptions also supply the established search terms for the programmatic catalog.
const CATALOG_PRESENTATION = {
  apply_patch: ['应用补丁', '按补丁增删改或移动文件，失败时保留已完成操作的回执。', '文件读取与编辑可用时'],
  edit_notebook: ['编辑 Notebook', '增删改指定单元格，保留其他单元格和元数据。', '文件读取与编辑可用时'],
  lsp: ['查询代码语义', '通过已安装的语言服务器查询定义、引用与类型。', '命令执行可用时'],
  get_context_remaining: ['查看上下文用量', '读取输入容量、已用量、剩余空间的估算与压缩状态。', '主聊天'],
  new_context: ['压缩上下文', '总结可压缩的早期内容，保留原始会话历史。', '摘要服务可用时'],
  schedule: ['定时任务', '创建、查看、修改、暂停、恢复或删除本会话的定时与周期任务。', '主聊天'],
  schedule_create: ['创建定时任务', '安排未来或周期任务；应用关闭期间错过的执行恢复后补投递一次。', '主聊天'],
  schedule_list: ['查看定时任务', '查看本会话的定时任务、下次时间与投递结果。', '主聊天'],
  schedule_update: ['管理定时任务', '修改、暂停、恢复或删除指定定时任务。', '主聊天'],
  wait_for_tools: ['等待工具', '等待尚未完成的异步工具返回结果。', '模型路由支持异步工具调用时'],
  send_user_message: ['向用户发送消息', '回答中途追问或报告重要发现，发送后继续当前任务。', 'Astra 6.3 主聊天直接提供向用户提问工具时'],
  browser: ['浏览器', '查看和操作网页，或按账号规则申请私有登录。', '浏览器插件启用且权限允许时'],
  present_browser: ['展示网页', '引用或展示已有网页，沿用同一页面与控制会话。', '浏览器展示能力与当前页面可用时'],
  window_manage: ['桌面窗口管理', '列出、聚焦、恢复窗口或启动应用。Wayland 还可请求和结束系统共享。', 'Windows 或 Linux 上已启用并就绪的桌面控制插件'],
  observe: ['桌面窗口感知', '读取目标窗口的控件和状态。Wayland 通过单独授权的共享源查看画面。', 'Windows 或 Linux 上已启用并就绪的桌面控制插件'],
  inspect_visual: ['桌面局部放大', '放大已观察窗口或已共享画面的局部区域。', '桌面控制插件已就绪，Wayland 需支持系统画面共享'],
  act: ['桌面交互执行', '按控件、位置或快捷键操作。Wayland 键鼠输入需要系统授权。', '桌面控制插件启用且权限允许时'],
  ...SESSION_TOOL_USER_PRESENTATION,
  get_goal: ['读取目标', '读取当前目标和进度。', '主聊天启用目标工具时'],
  create_goal: ['创建目标', '按用户明确请求或确认，建立需要跨多轮持续推进的目标。', '主聊天默认启用，可在工具配置中关闭'],
  update_goal: ['更新目标', '报告目标进度，或按用户指令控制目标。', '主聊天启用目标工具时'],
  update_settings: ['管理设置', '读取或批量修改设置，展示实际提交结果和界面撤销入口。', '主聊天的工具能力启用时'],
  configure_agent: ['配置智能体', '管理人格预设、提示词模块、生命周期 Hooks、搜索路由和上下文设置。', '直接连接模型且工具能力启用时'],
  configure_service: ['配置服务', '配置搜索、管理本地或远程 MCP、删除连接并检查依赖和认证。', '主聊天的工具能力启用时'],
  configure_provider: ['配置模型渠道', '管理 API 渠道、模型选择和订阅登录；密钥由 Host 保存。', '主聊天的工具能力启用时'],
  manage_model_library: ['管理本地模型', '检测设备，搜索、安装、验证和管理托管模型及生成路由。', '启用本地模型管理时'],
  manage_local_models: ['管理 Ollama', '通过现有命令与审批启动 Ollama、下载模型、接入并验证。', '本地 Host；命令动作需要本轮已准入的命令工具'],
  manage_plugins: ['管理插件', '浏览与搜索插件市场、推荐并安装市场插件、更新、启停、卸载、验证完整插件并管理公开设置。', '主聊天的工具能力启用时'],
  manage_skills: ['管理技能', '安装、更新、启停、卸载并验证技能及其资源文件。', '主聊天的工具能力启用时'],
  skills_list: ['查找技能', '按当前任务查找已启用技能的名称、用途和读取入口。', '当前会话启用工具时'],
  skills_read: ['读取技能', '读取技能正文或包内参考文件；文档技能正文读取同时准备或复用 HBS 共享运行环境，不增加执行权限。', '当前会话启用工具且技能可用时'],
  run_code: ['运行编排程序', '用程序组合本轮已准入工具，只将选定结果交给模型。', '直接连接模型且工具可用时'],
  read_program_result: ['读取执行结果', '读取当前会话中结果引用对应的已保存调用结果，不会重新执行操作。', '已开启脚本编排时'],
  glob_files: ['查找文件', '按文件名模式列出文件，也能列出说明书和会话。', '文件读取可用时'],
  search_files: ['搜索内容', '搜索文件、说明书或历史会话的可见正文。', '文件读取可用时'],
  file_read: ['读取文件', '读取文件、说明书、历史会话或当前会话附件；也可只读当前终端输出 `hongbaoshu://terminal-output/selected` 或用户引用的终端输出地址。', '文件读取获准或当前会话附件读取可用时；终端输出还需启用终端功能'],
  media_read: ['读取音视频', '用当前模型读取工作区或会话附件中的视频、音乐和音频。', '当前渠道支持音视频且读取获准时'],
  view_image: ['查看图片', '读取图片并交给支持图片的模型。', '模型支持图片且读取获准时'],
  deliver_artifact: ['交付文件', '将已完成的文件或网页交给用户。', '交付能力可用时'],
  live_watch: ['实时盯屏哨兵', '静默观察指定窗口、已共享显示器或浏览器标签页，条件命中时返回画面和摘要。', '实时视频渠道可用时'],
  inspect_runtime: ['查看运行实例', '查看当前会话交互视图声明的状态、当前帧和对象。', '交互视图可用时'],
  control_runtime: ['控制运行实例', '在当前会话的沙箱交互视图中暂停、单步、重置或恢复场景。', '交互视图可用且允许操作时'],
  publish_ui: ['展示交互视图', '在当前会话内展示离线沙箱化的交互视图（交互画板、演示台、动态可视化、可调参模拟器或智能看板 / UI 原型预览）。', '交互视图策略未关闭且工具可用时'],
  generate_audio: ['生成音频', '生成独立的 WAV 音效、环境声或配乐。', '音频生成已启用且渠道可用时'],
  generate_3d: ['生成 3D 模型', '根据文字或参考图生成 GLB 模型并保存到本地。', '3D 生成已启用且渠道可用时'],
  generate_video: ['生成视频', '使用配置的视频渠道按提示词和参考帧生成视频并交付到会话。', '视频路由已启用且渠道可用时'],
  generate_image: ['生成与编辑图片', '调用已配置的 OpenAI 或 Gemini 生图模型生成或编辑图片，在对话中展示画廊卡片并按需写入工作区或默认媒体库。', '生图路由已启用且渠道可用时'],
  transcribe_media: ['音视频语音转写', '调用已配置的 Google Vertex AI / Gemini、DeepSeek ASR 或 OpenAI 语音模型提取本地音视频语音文本。', '语音转文字路由已启用且渠道可用时'],
  file_write: ['写入文件', '创建或替换文件内容。', '工作区允许写入时'],
  file_edit: ['编辑文件', '按顺序替换文件中的原文，所有替换都匹配成功后一次保存。', '工作区允许写入时'],
  file_move: ['移动与重命名', '批量移动文件；同目录内移动就是重命名。', '工作区允许写入时'],
  file_delete: ['移入回收站', '将文件送入系统回收站。', '工作区允许写入时'],
  run_command: ['执行命令', '在当前权限范围内执行命令。', '命令执行可用时'],
  task_output: ['控制命令', '续读输出、输入内容，或停止指定命令并保留日志。', '命令执行可用时'],
  web_fetch: ['读取网页', '获取网页内容。', '网络与工具配置允许时'],
  web_search: ['网页搜索', '通过已配置的搜索服务查找资料。', '搜索服务与模型路径可用时'],
  ask_user_question: ['向用户提问', '收集完成任务需要的选择或信息。', '主聊天的工具能力启用时'],
  todo_write: ['更新待办', '记录当前工作的执行步骤。', '待办能力启用时'],
} as const satisfies Readonly<Record<string, readonly [string, string, string]>>

export function toolCatalogSearchText(wireName: string): string {
  const logical = resolveBuiltinToolLogicalName(wireName)
  if (!Object.hasOwn(TOOL_USER_PRESENTATION, logical) || resolveBuiltinToolWireAlias(logical) !== wireName) return ''
  const [label, description] = TOOL_USER_PRESENTATION[logical as keyof typeof TOOL_USER_PRESENTATION]
  return `${label} ${description}`
}

export const TOOL_USER_PRESENTATION = {
  ...CATALOG_PRESENTATION,
  access_tool_catalog: ['工具目录', '搜索已准入工具，按名称读取一项或多项参数，也可调用其中一项。', '当前会话启用工具时'],
  access_mcp_service: ['访问外部服务', '列出指定 MCP 服务的工具，或调用其中一项工具。', '宿主提供此工具时'],
  followup_agent_task: ['继续子任务', '为指定子任务提交下一项工作。', '任务活动可用时'],
  list_task_activity: ['查看任务活动', '按类型查看智能体配置、任务、命令、收件箱或工作树。', '任务活动可用时'],
  wait_for_activity: ['等待任务活动', '等待指定任务、消息或后台命令产生新活动。', '任务活动可用时'],
  read_task_result: ['读取任务结果', '按结果引用读取任务输出、日志或记录的一页。', '任务活动可用时'],
  transfer_task_service: ['移交任务服务', '将运行中的服务移交给父任务监管。', '任务活动可用时'],
  control_task_worktree: ['管理任务工作树', '检查任务工作树，或处理合并、归档和恢复。', '任务活动可用时'],
  probe_media: ['检查媒体信息', '读取媒体文件的格式和流信息。', '宿主提供此工具时'],
  extract_ocr_text: ['识别图中文字', '从图像中识别并提取文字。', '宿主提供此工具时'],
  extract_keyframes: ['提取关键帧', '从视频中提取代表画面的帧。', '宿主提供此工具时'],
  convert_document_structure: ['转换文档结构', '将文档转换为可读取的结构化内容。', '宿主提供此工具时'],
  batch_process_resources: ['批量处理资源', '对选定的多项资源执行批量操作。', '宿主提供此工具时'],
  create_compatible_copy: ['创建兼容副本', '生成目标环境可读取的媒体副本。', '宿主提供此工具时'],
  ensure_media_compatible: ['检查媒体兼容性', '检查媒体能否在目标环境中使用。', '宿主提供此工具时'],
  list_files: ['列出文件', '浏览指定目录下的条目。', '宿主提供此工具时'],
  get_resource_index: ['读取资源索引', '列出已登记的资源及其引用。', '宿主提供此工具时'],
  command_status: ['查看命令状态', '查询命令是否仍在运行及其当前状态。', '宿主提供此工具时'],
  extend_background_command: ['延长后台命令运行时间', '调整已有后台命令的运行期限。', '宿主提供此工具时'],
  inspect_background_command: ['检查后台命令', '查看后台命令的执行信息。', '宿主提供此工具时'],
  create_destructive_action_candidate: ['准备文件变更', '准备一项需要确认的文件变更。', '宿主提供此工具时'],
  inspect_destructive_action_coverage: ['检查文件变更范围', '查看文件变更将涉及的目标。', '宿主提供此工具时'],
  list_plans: ['列出计划', '查看现有计划的列表。', '宿主提供此工具时'],
  read_plan: ['读取计划', '查看指定计划的内容和步骤。', '宿主提供此工具时'],
  create_plan: ['创建计划', '建立包含工作步骤的新计划。', '宿主提供此工具时'],
  modify_plan: ['修改计划', '修改现有计划的内容。', '宿主提供此工具时'],
  update_plan_step: ['更新计划步骤', '更新计划中指定步骤的进展。', '宿主提供此工具时'],
  plan_apply_patch: ['修改计划内容', '按补丁修改计划。', '宿主提供此工具时'],
  add_annotation: ['添加批注', '为计划中的内容添加批注。', '宿主提供此工具时'],
  move_plan_step: ['移动计划步骤', '调整步骤在计划中的位置。', '宿主提供此工具时'],
  respond_plan_approval: ['处理计划审批', '记录对计划审批请求的答复。', '宿主提供此工具时'],
  exit_plan_mode: ['移交执行计划', '结束规划阶段并将执行计划移交执行模型。', '双模协作规划阶段可用'],
  request_orchestrator_review: ['交回规划模型审查', '将计划偏差、遇阻或进度汇报交回规划模型审查。', '双模协作执行阶段可用'],
  'runtime.list_domains': ['查看运行域', '列出可用的运行时能力域。', '宿主提供此工具时'],
  'runtime.get_status': ['查看运行状态', '查询宿主运行时的当前状态。', '宿主提供此工具时'],
  'architecture.drift.detect': ['检查架构偏差', '检查代码与架构约定的差异。', '宿主提供此工具时'],
  'architecture.drift.report': ['查看架构偏差报告', '读取已有的架构偏差检查结果。', '宿主提供此工具时'],
  'code.context.build': ['整理代码上下文', '整理与代码任务相关的上下文。', '宿主提供此工具时'],
  'code.graph.callees': ['查看调用目标', '查找当前代码符号调用的目标。', '宿主提供此工具时'],
  'code.graph.callers': ['查看调用来源', '查找调用当前代码符号的位置。', '宿主提供此工具时'],
  'code.graph.impact': ['分析代码影响范围', '检查代码变更影响的符号。', '宿主提供此工具时'],
  'code.symbol.search': ['查找代码符号', '按名称搜索代码中的符号。', '宿主提供此工具时'],
  'document.register_output': ['登记输出文档', '记录生成的文档及其输出位置。', '宿主提供此工具时'],
  'source.patch_pack.create': ['创建补丁包', '将一组源码修改整理为补丁包。', '宿主提供此工具时'],
  'source.patch_pack.apply': ['应用补丁包', '将补丁包中的修改应用到源码。', '宿主提供此工具时'],
} as const satisfies Readonly<Record<string, readonly [string, string, string]>>

export type ToolPresentationKey = `tool.presentation.${keyof typeof TOOL_USER_PRESENTATION}.${'label' | 'description' | 'condition'}`

export function localizeTool(name: string, t: (key: ToolPresentationKey) => string) {
  // Display old saved command/deletion receipts without making them callable.
  const logicalName = name === 'write_stdin' ? 'task_output' : name === 'delete' ? 'file_delete' : name === 'read_file' ? 'file_read' : resolveBuiltinToolLogicalName(name)
  const known = Object.hasOwn(TOOL_USER_PRESENTATION, logicalName)
  const text = (field: 'label' | 'description' | 'condition') => known ? t(`tool.presentation.${logicalName}.${field}` as ToolPresentationKey) : ''
  return { name: logicalName, technicalName: formatToolDisplayName(name), label: text('label') || name, description: text('description'), condition: text('condition') }
}
