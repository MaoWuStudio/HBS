// SPDX-License-Identifier: MPL-2.0
import type { BuiltinSettingDefinition } from './settingDefinition'
import { DEFAULT_CHAT_NAVIGATION, DEFAULT_FILE_ICON_MODE, DEFAULT_MODEL_SELECTOR, READING_WIDTH_PREFERENCE } from './appearancePreferences'
const appearance = { section: 'appearance', scope: 'device', agentAccess: 'follow_mode' } as const

/** Small appearance catalog shared by first-paint preferences and the complete settings registry. */
export const APPEARANCE_SETTINGS = {
  'appearance.themePreset': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'light', label: '主题',
    aliases: ['theme', 'dark', 'light', '白色', '暗色', '外观'],
    options: [{ value: 'system', label: '跟随系统' }, { value: 'light', label: '标准白色' }, { value: 'dark', label: '深色科技' }, { value: 'paper', label: '茅坞纸墨' }, { value: 'eink', label: '墨水屏' }],
  },
  'appearance.extensionTheme': { ...appearance, owner: 'product-bootstrap', type: 'theme', default: null, label: '扩展主题', description: '已启用扩展提供的主题；使用 {extensionId, themeId}，null 恢复内置主题。', aliases: ['extension theme'] },
  'appearance.colors.composerSendFill': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '发送按钮颜色', group: '外观配色',
    description: '输入框发送与语音主按钮填充色（#RRGGBB 或按 light/dark/paper/eink 分设，null 跟随主题强调色）',
    aliases: ['send button color', 'composer send color', '发送按钮', '按钮颜色'],
  },
  'appearance.colors.workbenchBackground': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '工作台底色', group: '外观配色',
    description: '应用外框与侧边轨底色（#RRGGBB 或按基底主题分设，null 恢复当前主题底色）',
    aliases: ['workbench background', 'app background', '背景色', '界面底色', '外框底色'],
  },
  'appearance.colors.surfacePrimary': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '内容背景', group: '外观配色',
    description: '会话与主内容区面板底色（#RRGGBB 或按基底主题分设，null 恢复当前主题面板色）',
    aliases: ['surface color', 'panel background', 'content background', '主面板底色', '主面板', '背景', '聊天背景', '内容底色'],
  },
  'appearance.colors.surfaceSecondary': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '次级面板底色', group: '外观配色',
    description: '内嵌卡片与次级区域底色（#RRGGBB 或按基底主题分设，null 恢复当前主题次级底色）',
    aliases: ['secondary surface', 'inset background', '次级底色', '卡片底色'],
  },
  'appearance.colors.foregroundText': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '文字颜色', group: '外观配色',
    description: '界面与正文主文字颜色（#RRGGBB 或按基底主题分设，null 恢复当前主题文字色）',
    aliases: ['foreground color', 'text color', '前景', '前景色', '文字颜色', '字体颜色'],
  },
  'appearance.colors.chatBubbleFill': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '聊天气泡底色', group: '外观配色',
    description: '用户消息气泡底色（支持 #RRGGBB 或 #RRGGBBAA 及按基底主题分设，null 恢复当前主题气泡色）',
    aliases: ['chat bubble color', 'user message bubble', '气泡颜色', '消息气泡', '用户气泡'],
  },
  'appearance.colors.accentPrimary': {
    ...appearance, owner: 'product-bootstrap', type: 'color', default: null, nullable: true, label: '全局强调色', group: '外观配色',
    description: '全局主强调色与焦点色（#RRGGBB 或按基底主题分设，null 恢复当前主题强调色；仅改发送按钮请用 appearance.colors.composerSendFill）',
    aliases: ['accent color', 'primary color', '强调色', '主题主色'],
  },
  'appearance.uiFontFamily': {
    ...appearance, owner: 'product-bootstrap', type: 'string', default: '', label: '界面字体',
    description: '界面与正文优先使用的本机安装字体（留空恢复系统默认字体栈）',
    aliases: ['font', 'font family', 'system font', 'ui font', '字体', '界面字体'],
  },
  'appearance.uiFontSize': {
    ...appearance, owner: 'product-bootstrap', type: 'number', default: 14, min: 11, max: 20, label: '界面字号',
    aliases: ['ui font size', 'base font size', 'font size', '界面字号', '基础字号', '字号', '字体大小'],
  },
  'appearance.contentFontSize': {
    ...appearance, owner: 'product-bootstrap', type: 'number', default: 15, min: 12, max: 24, label: '内容字体大小',
    aliases: ['content font size', 'page font size', '内容字体大小', '正文字号'],
  },
  'appearance.codeFontSize': {
    ...appearance, owner: 'product-bootstrap', type: 'number', default: 12, min: 10, max: 22, label: '代码字体大小',
    aliases: ['code font size', 'monospace size', '代码字体大小', '代码字号'],
  },
  'appearance.reducedMotion': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'system', label: '减少动态效果',
    aliases: ['reduced motion', 'animation', '减少动态效果', '动画效果'],
    options: [{ value: 'system', label: '系统' }, { value: 'on', label: '开启' }, { value: 'off', label: '关闭' }],
  },
  'appearance.separateModeThemes': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: false, label: '分别设置浅色和深色模式',
    aliases: ['separate light dark', 'per mode theme', '分别设置浅色和深色模式', '深浅分设'],
  },
  'appearance.uiFontStyle': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'normal', label: '界面字体样式',
    description: '调整界面字体的默认字重样式',
    aliases: ['ui font weight', 'ui font style', '界面字体样式', '界面字重'],
    options: [{ value: 'normal', label: '常规' }, { value: 'medium', label: '中等' }, { value: 'semibold', label: '半粗' }],
  },
  'appearance.contentFontFamily': {
    ...appearance, owner: 'product-bootstrap', type: 'string', default: '', label: '内容字体',
    description: '会话与文档正文使用的字体（留空与界面字体相同）',
    aliases: ['content font', 'body font', '内容字体', '正文字体'],
  },
  'appearance.contentFontStyle': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'normal', label: '内容字体样式',
    description: '调整会话与文档正文的默认字重样式',
    aliases: ['content font weight', 'content font style', '内容字体样式', '正文字重'],
    options: [{ value: 'normal', label: '常规' }, { value: 'medium', label: '中等' }, { value: 'semibold', label: '半粗' }],
  },
  'appearance.codeFontFamily': {
    ...appearance, owner: 'product-bootstrap', type: 'string', default: '', label: '代码字体',
    description: '聊天代码块与差异视图使用的字体（留空使用系统等宽字体栈）',
    aliases: ['code font', 'monospace font', '代码字体', '等宽字体'],
  },
  'appearance.codeFontStyle': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'normal', label: '代码字体样式',
    description: '调整代码的默认字重样式',
    aliases: ['code font weight', 'code font style', '代码字体样式', '代码字重'],
    options: [{ value: 'normal', label: '常规' }, { value: 'medium', label: '中等' }, { value: 'semibold', label: '半粗' }],
  },
  'appearance.translucentSidebar': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: false, label: '半透明侧边栏',
    description: '侧边栏使用半透明毛玻璃底色',
    aliases: ['translucent sidebar', 'glass sidebar', '半透明侧边栏', '毛玻璃侧栏'],
  },
  'appearance.contrast': {
    ...appearance, owner: 'product-bootstrap', type: 'number', default: 45, min: 0, max: 100, label: '对比度',
    description: '调整界面边框、层级与次级文字的对比度（45 为标准）',
    aliases: ['contrast', '对比度'],
  },
  'appearance.smartPunctuation': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: false, label: '智能标点',
    description: '在输入时自动设置引号、破折号、省略号、箭头和数学符号的格式',
    aliases: ['smart punctuation', 'smart quotes', '智能标点', '破折号', '省略号'],
  },
  'appearance.fullWidthPage': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: false, label: '页面全宽显示',
    description: '以全宽显示页面，仅影响你的视图',
    aliases: ['full width', 'wide page', '页面全宽显示', '全宽'],
  },
  'appearance.diffMarkers': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'signs', label: '差异标记',
    description: '使用颜色或 +/- 标记显示更改',
    aliases: ['diff markers', 'diff signs', '差异标记'],
    options: [{ value: 'color', label: '颜色' }, { value: 'signs', label: '+/-' }],
  },
  'appearance.pointerCursor': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: true, label: '使用指针光标',
    description: '悬停交互元素时切换为指针光标',
    aliases: ['pointer cursor', 'hand cursor', '使用指针光标', '指针光标'],
  },
  'appearance.fileIconMode': {
    ...appearance, owner: 'file-icons', type: 'choice', default: DEFAULT_FILE_ICON_MODE, label: '样式', group: '文件图标',
    aliases: ['file icons', '图标', '彩色图标', '单色图标'],
    options: [{ value: 'color', label: '彩色' }, { value: 'mono', label: '单色' }],
  },
  'appearance.readingWidth': {
    ...appearance, owner: 'reading-width', type: 'number', ...READING_WIDTH_PREFERENCE,
    label: '正文阅读宽度', description: '文档与设置正文的最大宽度', aliases: ['reading width', '正文阅读宽度', '阅读宽度', '列宽'],
  },
  'appearance.fontScale': {
    ...appearance, owner: 'product-bootstrap', type: 'number', default: 100, min: 85, max: 130,
    label: '窗口整体缩放', aliases: ['window zoom', 'ui scale', 'zoom', 'density', '窗口整体缩放', '界面缩放', '缩放', '紧凑度'],
    suggestions: [{ value: 90, label: '紧凑' }, { value: 100, label: '标准' }, { value: 110, label: '宽松' }],
  },
  'appearance.chatNavigation.show': {
    ...appearance, owner: 'chat-navigation', type: 'choice', default: DEFAULT_CHAT_NAVIGATION.show, label: '显示', group: 'Chat 导航条',
    description: '自动：容器够宽才显示；始终显示：窄容器会压到正文边', aliases: ['navigation', '会话导航'],
    options: [{ value: 'auto', label: '自动' }, { value: 'always', label: '始终显示' }, { value: 'off', label: '关闭' }],
  },
  'appearance.chatNavigation.style': {
    ...appearance, owner: 'chat-navigation', type: 'choice', default: DEFAULT_CHAT_NAVIGATION.style, label: '风格', group: 'Chat 导航条',
    description: '胶囊聚合：长会话按时间段与压缩边界收拢为一屏圆点与纵向胶囊；全量鱼眼刻度：按整场会话总轮数展示等长伸缩刻度',
    aliases: ['navigation style', 'fisheye', 'capsule', '会话导航', '鱼眼', '胶囊聚合'],
    options: [{ value: 'capsules', label: '胶囊聚合' }, { value: 'fisheye', label: '全量鱼眼刻度' }],
  },
  'appearance.chatNavigation.side': {
    ...appearance, owner: 'chat-navigation', type: 'choice', default: DEFAULT_CHAT_NAVIGATION.side, label: '位置', group: 'Chat 导航条',
    description: '文档的章节导航在页面菜单里单独设置', aliases: ['navigation', '会话导航'],
    options: [{ value: 'left', label: '左' }, { value: 'right', label: '右' }],
  },
  'appearance.modelSelector.channelLayout': {
    ...appearance, owner: 'model-selector', type: 'choice', default: DEFAULT_MODEL_SELECTOR.channelLayout, label: '渠道展示', group: '模型选择器',
    description: '渠道行在菜单内分级切换；渠道栏在菜单外侧平铺图标，支持悬停停靠与拖拽排序', aliases: ['model selector', 'channel bar', '渠道行', '渠道栏', '模型选择器'],
    options: [{ value: 'row', label: '渠道行' }, { value: 'bar', label: '渠道栏' }],
  },
  'appearance.modelSelector.channelBarSide': {
    ...appearance, owner: 'model-selector', type: 'choice', default: DEFAULT_MODEL_SELECTOR.channelBarSide, label: '渠道栏位置', group: '模型选择器',
    description: '也可在渠道栏悬停拖动手柄停靠到顶部、左侧或右侧', aliases: ['model selector side', 'channel bar side', '渠道栏位置'],
    options: [{ value: 'top', label: '顶部' }, { value: 'left', label: '左侧' }, { value: 'right', label: '右侧' }],
  },
  'appearance.thinkingDisplayMode': {
    ...appearance, owner: 'interaction-preferences', type: 'choice', default: 'collapsed', label: '思考与摘要',
    description: '调整思考内容的显示方式，不改变模型推理强度', aliases: ['thinking', 'reasoning', '思考显示'],
    options: [{ value: 'hidden', label: '隐藏' }, { value: 'collapsed', label: '折叠' }, { value: 'expanded', label: '展开' }],
  },
  'appearance.showTurnEditedFilesSummary': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: true, label: '显示回复底部已编辑文件汇总', group: '回复变更汇总',
    description: '单轮回复结束后，在底部展示本轮新建或修改文件的低噪汇总栏与查看变更入口；关闭后仅保留消息流中的就地工具活动行',
    aliases: ['edited files summary', 'files changed', 'review changes', '已编辑文件', '底部汇总', '交付物统计', '查看变更'],
  },
  'appearance.composerAttachmentLayout': {
    ...appearance, owner: 'product-bootstrap', type: 'choice', default: 'clustered', label: '附件区展示方式', group: '输入器与附件',
    description: '同类展开托盘保留单张缩略图与独立卡片并按类型轻聚合，支持直接拖拽调序；折叠聚合胶囊将同类附件收为计数胶囊',
    aliases: ['composer attachments', 'attachment layout', '附件展示', '附件聚合', '输入器附件'],
    options: [{ value: 'clustered', label: '同类展开托盘' }, { value: 'collapsed', label: '折叠聚合胶囊' }],
  },
  'appearance.pasteLongTextAsAttachment': {
    ...appearance, owner: 'product-bootstrap', type: 'boolean', default: true, label: '长文本粘贴收起为附件卡片', group: '输入器与附件',
    description: '粘贴较长多行文本时自动收起为文本卡片，保持输入框整洁；卡片上可随时点「在文本框中显示」退回正文（输入框展开大窗或位于代码块内时不拦截）',
    aliases: ['paste long text', 'pasted text card', '长文本粘贴', '粘贴文本附件'],
  },
} as const satisfies Readonly<Record<string, BuiltinSettingDefinition>>
