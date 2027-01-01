// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_WORKBENCH_NOTIFICATION_PREFERENCES as notifications } from '../contracts/workbenchNotifications'
import type { BuiltinSettingDefinition } from './settingDefinition'
import { APPEARANCE_SETTINGS } from './appearanceSettings'

export type { BuiltinSettingDefinition, SettingOption } from './settingDefinition'

export const RETENTION_DAYS = { min: 1, max: 3650 } as const

const notify = { section: 'notify', scope: 'device', agentAccess: 'follow_mode', owner: 'notifications' } as const
const profile = { section: 'conversation', scope: 'account', agentAccess: 'always_ask', owner: 'user-profile' } as const
const window = { section: 'window', scope: 'device', agentAccess: 'follow_mode', owner: 'product-bootstrap' } as const

/** First registered settings are consumed by the existing UI. This is metadata, not a new write authority. */
export const BUILTIN_SETTINGS = {
  ...APPEARANCE_SETTINGS,
  'secretary.dreamPrompt': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'string',default:'',label:'秘书记忆提炼准则'},
  'secretary.autoDreamEnabled': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'boolean',default:true,label:'自动提炼秘书记忆'},
  'secretary.activityIdleMinutes': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'number',default:null,nullable:true,min:1,label:'秘书活跃时长（分钟，留空跟随渠道）'},
  'secretary.activityDefaultMinutes': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'number',default:30,min:1,label:'秘书默认活跃时长（分钟）'},
  'secretary.recentActivityCount': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'number',default:6,min:0,label:'秘书冷启动活动索引数'},
  'secretary.recentMessageCount': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'number',default:12,min:0,label:'秘书冷启动消息数'},
  'secretary.historyTokenBudget': {section:'profile',scope:'device',owner:'secretary',agentAccess:'follow_mode',type:'number',default:4096,min:0,label:'秘书冷启动历史 Token 预算'},
  localePreference: {
    section: 'language', scope: 'device', agentAccess: 'follow_mode', owner: 'locale', type: 'choice', default: 'system', label: '界面语言', aliases: ['language', 'locale', '中文', '繁體中文', '英文', '日本語', '한국어', 'Français', 'Deutsch', 'Español', 'Русский', 'Português', 'Italiano', '俄语', '葡萄牙语', '意大利语', '语言与地区'],
    options: [
      { value: 'system', label: '跟随系统' },
      { value: 'zh-CN', label: '简体中文' },
      { value: 'zh-TW', label: '繁體中文' },
      { value: 'en-US', label: 'English' },
      { value: 'ja-JP', label: '日本語' },
      { value: 'ko-KR', label: '한국어' },
      { value: 'fr-FR', label: 'Français' },
      { value: 'de-DE', label: 'Deutsch' },
      { value: 'es-ES', label: 'Español' },
      { value: 'ru-RU', label: 'Русский' },
      { value: 'pt-BR', label: 'Português' },
      { value: 'it-IT', label: 'Italiano' },
    ],
  },
  'voice.microphoneDeviceId': {
    section: 'voice', scope: 'device', agentAccess: 'follow_mode', owner: 'voice', type: 'string', default: 'default', label: '麦克风', group: '常规',
    description: '用于实时语音通话和语音听写的音频输入设备', aliases: ['microphone', '麦克风', '输入设备', '语音输入'],
  },
  'voice.recognitionLanguage': {
    section: 'voice', scope: 'device', agentAccess: 'follow_mode', owner: 'voice', type: 'choice', default: 'auto', label: '识别语言', group: '常规',
    description: '语音听写默认优先识别的语言；自动检测适合中英混说', aliases: ['dictation language', '听写语言', '语音识别语言'],
    options: [
      { value: 'auto', label: '自动检测' },
      { value: 'zh-CN', label: '简体中文' },
      { value: 'zh-TW', label: '繁體中文' },
      { value: 'en-US', label: 'English' },
      { value: 'ja-JP', label: '日本語' },
      { value: 'ko-KR', label: '한국어' },
      { value: 'fr-FR', label: 'Français' },
      { value: 'de-DE', label: 'Deutsch' },
      { value: 'es-ES', label: 'Español' },
      { value: 'ru-RU', label: 'Русский' },
      { value: 'pt-BR', label: 'Português' },
      { value: 'it-IT', label: 'Italiano' },
    ],
  },
  'voice.dictationBufferEnabled': {
    section: 'voice', scope: 'device', agentAccess: 'follow_mode', owner: 'voice', type: 'boolean', default: true, label: '最近录音', group: '听写',
    description: '在此设备上暂存最近 20 段听写录音，识别失败时可随时重转写', aliases: ['recent recordings', '最近录音', '重转写', '防丢录音'],
  },
  'voice.vocabulary': {
    section: 'voice', scope: 'device', agentAccess: 'follow_mode', owner: 'voice', type: 'json', default: [], label: '语音词典', group: '听写',
    description: '听写应优先识别的专有名词、人名、项目术语或短语', aliases: ['voice dictionary', 'vocabulary', '语音词典', '热词', '专有名词'],
  },
  commandLayout: {
    section:'conversation',scope:'device',agentAccess:'always_ask',owner:'command-layout',type:'json',default:[],label:'输入器布局',
    description:'仅保存布局差异。按 global、main、side、secretary、工作面@工作区或 plugin:项目分层，items 记录命令 id、place 与 shortcut，order 为顺序。位置支持 bar、menu、more、hidden。'
  },
  'mediaCapture.defaultAudioScope': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'media-capture', type: 'choice', default: 'target',
    label: '录制音频范围', description: '浏览器录制仅支持当前标签页音频或仅画面。',
    options: [
      { value: 'none', label: '仅画面' },
      { value: 'target', label: '目标标签页或应用（推荐）' },
      { value: 'system_exclude_hbs', label: '系统声音（排除鸿宝书）' },
    ],
  },
  'mediaCapture.muteBrowserOutputWhileRecording': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'media-capture', type: 'boolean', default: false,
    label: '录制网页时静音外放',
  },
  'conversation.runningSendMode': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'chat-turn-control', type: 'choice', default: 'queue', label: '运行中发送消息',
    description: '排队等待当前轮结束；引导在当前轮可接收时加入。只影响之后发送的消息。', aliases: ['queue', 'steer'],
    options: [{ value: 'queue', label: '排队' }, { value: 'steer', label: '引导' }],
  },
  'instructionPrediction.enabled': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'boolean', default: true, label: '指令智能预测',
    description: '按快捷键或点输入框按钮，预测下一步指令或顺着草稿续写', aliases: ['prediction', 'autocomplete', '自动预测', '补全'],
  },
  'instructionPrediction.showComposerButton': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'boolean', default: true, label: '显示输入框预测按钮',
    description: '在输入框底栏保留一键触发预测与续写的快捷按钮', aliases: ['prediction button', '预测按钮'],
  },
  'instructionPrediction.autoTriggerAfterTurn': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'boolean', default: false, label: '回合结束后自动预测',
    description: 'AI 回复完成且输入框为空时自动请求候选灰字，会消耗预测模型额度', aliases: ['auto prediction', '自动触发预测'],
  },
  'instructionPrediction.policy': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'json', default: null, nullable: true, label: '预测策略与提示词',
    description: '全局预测策略。读取后修改并保留其他字段。单个工作区请用 configure_agent 的 prediction 目标。',
  },
  'instructionPrediction.modelSelection': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'json', default: null, nullable: true, label: '预测专用模型',
    description: '默认跟随会话模型，也可单独选择。场景策略可覆盖此项。', aliases: ['prediction model', '预测模型'],
  },
  'instructionPrediction.profileAutoUpdateEnabled': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'boolean', default: false, label: '自动更新输入风格画像',
    description: '新增样本达到设定数量时，调用模型更新画像，可能产生费用。', aliases: ['prediction profile', '偏好学习', '风格画像'],
  },
  'instructionPrediction.profileAutoUpdateThreshold': {
    section: 'conversation', scope: 'device', agentAccess: 'follow_mode', owner: 'instruction-prediction', type: 'number', default: 20, min: 5, max: 200, label: '自动归纳样本阈值',
    description: '每累积多少条新交互样本后触发一次后台画像更新', aliases: ['prediction threshold', '归纳阈值'],
  },
  'workbenchNotifications.completed': {
    ...notify, type: 'choice', default: notifications.completed, label: '回合完成', description: 'AI 把一轮做完的时候',
    options: [{ value: 'always', label: '始终' }, { value: 'unfocused', label: '仅在未聚焦时' }, { value: 'never', label: '从不' }],
  },
  'workbenchNotifications.approval': { ...notify, type: 'boolean', default: notifications.approval, label: '需要我批准', description: '权限档要求确认，AI 停在那里等' },
  'workbenchNotifications.question': { ...notify, type: 'boolean', default: notifications.question, label: '需要我回答', description: 'AI 提了问题，不回答它不会继续' },
  'workbenchNotifications.subagentCompleted': { ...notify, type: 'boolean', default: notifications.subagentCompleted, label: '子智能体跑完', description: '派出去的任务有结果了' },
  'workbenchNotifications.failed': { ...notify, type: 'boolean', default: notifications.failed, label: '出错停下', description: '任务因错误而停止' },
  'workbenchNotifications.system': { ...notify, type: 'boolean', default: notifications.system, label: '系统通知', description: '走操作系统的通知中心，窗口在后台也能看到' },
  'workbenchNotifications.sound': { ...notify, type: 'boolean', default: notifications.sound, label: '提示音', aliases: ['声音', 'sound'] },
  'workbenchNotifications.quietHours.enabled': { ...notify, type: 'boolean', default: notifications.quietHours.enabled, label: '免打扰时段', description: '这段时间内只记不响', aliases: ['do not disturb', '勿扰'] },
  'workbenchNotifications.quietHours.start': {
    ...notify, type: 'string', default: notifications.quietHours.start, label: '起始', group: '免打扰时段',
    suggestions: [{ value: '21:00', label: '21:00' }, { value: '22:00', label: '22:00' }, { value: '23:00', label: '23:00' }],
  },
  'workbenchNotifications.quietHours.end': {
    ...notify, type: 'string', default: notifications.quietHours.end, label: '结束', group: '免打扰时段',
    suggestions: [{ value: '07:00', label: '07:00' }, { value: '08:00', label: '08:00' }, { value: '09:00', label: '09:00' }],
  },
  'windowBehavior.closeAction': {
    ...window, type: 'choice', default: 'hide', label: '关闭按钮行为', description: '点击标题栏关闭按钮时', aliases: ['close', 'tray'],
    options: [{ value: 'hide', label: '最小化到托盘' }, { value: 'quit', label: '退出' }],
  },
  'windowBehavior.floatingDockEnabled': { ...window, type: 'boolean', default: true, label: '悬浮助手', description: '在其他应用之上保留一个可随时唤起的小窗' },
  'windowBehavior.hardwareAccelerationEnabled': {
    ...window, type: 'boolean', default: true, label: '硬件加速', aliases: ['GPU', '显卡', '独显'],
    description: '使用显卡加速界面渲染和视频播放。更改后需重启工作台。',
  },
  'windowBehavior.startupSessionBehavior': {
    ...window, type: 'choice', default: 'new_session', label: '启动时会话',
    description: '重新打开工作台时默认进入的会话',
    aliases: ['startup', 'session', 'new chat', 'restore', '启动', '新会话', '恢复上次会话'],
    options: [{ value: 'new_session', label: '新建会话' }, { value: 'restore_last', label: '恢复上次会话' }],
  },
  terminalDefaultShell: {
    section: 'window', scope: 'device', agentAccess: 'follow_mode', owner: 'terminal', type: 'string', default: 'auto', label: '默认 Shell', group: '集成终端',
    description: '只影响以后新建的终端。', aliases: ['terminal default shell'],
  },
  'userProfile.name': { ...profile, type: 'string', default: '', label: '称呼', description: 'AI 在对话中如何称呼你', aliases: ['关于你', '对话偏好', 'preferred name'] },
  'userProfile.occupation': { ...profile, type: 'string', default: '', label: '你主要做什么工作', description: '帮助 AI 判断该用什么深度和术语', aliases: ['关于你', '职业', 'occupation'] },
  'userProfile.replyLanguage': {
    ...profile, type: 'string', default: '', label: '常用语言', description: 'AI 回复默认使用的语言', aliases: ['关于你', 'reply language'],
    suggestions: [{ value: '', label: '未设置' }, { value: '简体中文', label: '简体中文' }, { value: '繁體中文', label: '繁體中文' }, { value: 'English', label: 'English' }, { value: '日本語', label: '日本語' }],
  },
  'userProfile.instructions': { ...profile, type: 'string', default: '', label: '自定义指令', aliases: ['关于你', '给 AI 的说明', '写给 AI 的话', 'instructions', 'custom instructions'] },
  newSessionPermissionMode: { section: 'conversation', scope: 'device', agentAccess: 'never', owner: 'permissions', type: 'string', default: 'approve_for_me', label: '默认权限', aliases: ['权限', '批准', 'mode', 'full access', '新会话操作模式'] },
  newSessionPermissionProfileId: { section: 'conversation', scope: 'device', agentAccess: 'never', owner: 'permissions', type: 'string', default: ':workspace', label: '默认权限档位', aliases: ['权限档位', '完全访问', '沙箱', 'permission', 'sandbox'] },
  newSessionApprovalPolicy: { section: 'conversation', scope: 'device', agentAccess: 'never', owner: 'permissions', type: 'string', default: 'on-request', label: '审批策略', aliases: ['批准', 'approval policy'] },
  newSessionApprovalReviewer: { section: 'conversation', scope: 'device', agentAccess: 'never', owner: 'permissions', type: 'string', default: 'reviewer', label: '批准代理', aliases: ['帮我批准', 'reviewer'] },
  workspacePermissionDefaults: { section: 'conversation', scope: 'device', agentAccess: 'never', owner: 'permissions', type: 'json', default: null, label: '工作区权限覆盖', description: '按工作区保存的权限偏好。' },
  'webSearchSettings.activeProviderId': { scope: 'device', agentAccess: 'follow_mode', owner: 'web-search', section: 'search', type: 'string', default: 'disabled', label: '网页搜索服务', description: '选择已配置的搜索服务；密钥通过服务配置入口处理。' },
  'webSearchSettings.execution': { scope: 'device', agentAccess: 'follow_mode', owner: 'web-search', section: 'search', type: 'string', default: 'auto', label: '新会话搜索方式', description: '新 Agent 和无 Agent 会话的初始搜索偏好。' },
  'webSearchSettings.providers': { scope: 'device', agentAccess: 'follow_mode', owner: 'web-search', section: 'search', type: 'json', default: [], label: '搜索服务配置', description: '公开配置和是否已设置密钥；只写 providerId、status、maxResults、region。密钥使用 configure_service。' },
  'archiveSettings.autoArchiveDays': { section: 'archive', scope: 'device', agentAccess: 'follow_mode', owner: 'archive', type: 'number', default: null, nullable: true, ...RETENTION_DAYS, label: '自动归档天数', description: '闲置会话在启动时归档；null 关闭。归档不删除内容。' },
} as const satisfies Readonly<Record<string, BuiltinSettingDefinition>>

export type BuiltinSettingKey = keyof typeof BUILTIN_SETTINGS

/** A single close action changes both the tray behavior and how the window is restored. */
export function windowClosePreferences(
  closeAction: typeof BUILTIN_SETTINGS['windowBehavior.closeAction']['options'][number]['value'],
) {
  return {
    closeAction,
    minimizeToTray: closeAction === 'hide',
    reopenEntryPoint: closeAction === 'hide' ? 'system_tray' : 'titlebar_menu',
  } as const
}

export function isAutoArchiveDays(value: unknown): value is number | null {
  const definition = BUILTIN_SETTINGS['archiveSettings.autoArchiveDays']
  return value === null || (typeof value === 'number' && Number.isFinite(value)
    && value >= definition.min && value <= definition.max)
}

export function readSettingPath(value: unknown, parts: readonly string[]): unknown {
  for (const part of parts) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}
