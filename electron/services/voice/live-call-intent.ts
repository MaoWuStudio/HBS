// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoCommand } from '@shared/live/liveIslandState'
import type { LiveVoiceDelegatedTaskStatus } from '@shared/contracts/voiceRouting'
import type { ScrollControl } from '../computer-use/desktop-continuation'

export type VoiceDesktopIntent =
  | { kind: 'control'; action: ScrollControl | 'pause' | 'resume' | 'clear_annotations' }
  | { kind: 'scroll'; direction: 'up' | 'down'; mode: 'once' | 'continuous' | 'to_edge'; speed: 'slow' | 'normal' | 'fast' }
  | { kind: 'page'; key: 'PageDown' | 'PageUp' }
  | { kind: 'browser'; key: 'Left' | 'Right' }
  | { kind: 'focus'; app: string }
  | { kind: 'guide'; edit: { op: 'undo' | 'delete' | 'scale' | 'move' | 'recolor'; target?: 'last_text' | 'last'; scale?: number; delta?: [number, number]; color?: string } }

/** A request to create artwork may omit the app name when a canvas is already
 * visible. Keep that case distinct from pointing to an existing object. */
export function voiceDrawingTarget(words?: string) {
  if (!words) return
  const text = words.normalize('NFKC').trim()
  const guide = /标注|标出|圈出|圈一下|圈起来|圈住|指出|指向|高亮|用箭头|指一下|放大.*字|屏幕.*写|写.*屏幕|表情符号|emoji/iu.test(text)
    || /(?:在|往)(?:当前|这个)?(?:屏幕|桌面|画面|页面)上?.*(?:画|绘制)|\b(?:annotate|overlay|highlight|point (?:out|to|at)|on (?:the |my )?screen|circle (?:the|this|that))\b/iu.test(text)
  if (guide && !/(?:不要|不用|别).*?(?:标注|在屏幕上画)|\b(?:do not|don't) (?:annotate|overlay)\b/iu.test(text)) return 'guide'
  if (/(?:不要|(?<!分)别|不用)(?:再|帮我|给我)?(?:画|绘制)|\b(?:do not|don't) draw\b/iu.test(text)) return
  const canvas = /画布|画图(?:软件|程序|应用|工具|里|中|上)|(?:在|用|打开|启动|切到)(?:\s*Windows\s*)?画图|\b(?:canvas|mspaint|(?:in|open|using|launch) (?:ms |microsoft |windows )?paint)\b/iu.test(text)
  const drawing = /画(?:个|一|两|几|只|上|出|下|成)|绘制|涂色|上色/u.test(text)
    || /^画(?!图|面|布|质)/u.test(text.replace(polite, ''))
    || /\b(?:draw|sketch|redraw|paint (?:a|an|the))\b/iu.test(text)
    || canvas && /画(?:图|布).*画(?!面|质|布|图)/u.test(text)
  if (drawing) return canvas ? 'canvas' : 'drawing'
}

/** Only a direct microphone command can request the persistent Goal shortcut. */
export function spokenGoal(text: string | undefined) {
  const match = text?.normalize('NFKC').trim().match(/^(?:\/(?:goal|目标)\s+|(?:请|麻烦你)?(?:创建|建立|开启|启动)(?:一个)?持续目标[\s,:，。：]*|(?:please )?start (?:a )?persistent goal[\s,:]+)(.+)$/iu)
  return match?.[1]?.trim() || undefined
}

/** Only a direct, whole-task instruction can widen a voice withdrawal. Never use
 * a provider's paraphrase, scope or cancellation reason as the user's words. */
export function spokenSessionStop(spoken: string | undefined) {
  if (!spoken) return false
  const words = spoken.normalize('NFKC').toLowerCase().replace(/[。.!,、\s]+/gu, ' ').trim()
  const english = words.match(/^(?:please )?(?:stop|cancel|abort|end|halt) (.+?)(?: now| please)?$/u)
  if (english) return /^(?:everything|all(?: (?:the )?(?:work|tasks|goals))?|(?:the )?(?:whole|entire|main|original) (?:task|goal|session|job)|(?:the )?(?:current )?goal)$/u.test(english[1]!)
  const text = words.replaceAll(' ', '').replace(/^(?:那就|麻烦|请|你|帮我|现在|先|把|将)+/u, '').replace(/(?:一下|了|吧|谢谢)+$/u, '')
  const target = text.replace(/^停(?:止|下来?|掉)?|停(?:止|下来?|掉)?$|^(?:取消|中止|终止|结束)|(?:取消|中止|终止|结束)$/u, '')
  if (!target || text === target) return false
  if (/^(?:全|全部|全都|全部都|都|一切|所有)$/u.test(target)) return true
  const subject = target.replace(/(?:全都|全部|都|也)$/u, '')
  return /^(?:当前|整个会话的)?(?:所有|全部|一切|整个)的?(?:任务|工作|操作|目标|会话|goal)$/u.test(subject)
    || /^(?:当前|原来|原|本次|这个)?的?(?:主任务|持续目标|目标|goal)$/u.test(subject)
}

/** Suppress an unsolicited follow-up, never an approval or failure. */
export function screenOnlyReply(words?: string) {
  if (!words) return false
  const text = words.normalize('NFKC')
  if (/(?:现在|可以|恢复|继续|改用).{0,5}(?:用语音|用语言|说话|出声|朗读)|(?:不要|别)(?:静默|只用文字)/u.test(text)) return false
  return /(?:不要|不必|别|无需)(?:再)?(?:说话|用?语音|出声|朗读|播报)|静默(?:回复|回答|画)|(?:只|仅)(?:用文字|(?:在|用)(?:屏幕|画面)上?(?:写|答|回复|回答))|\b(?:silently|silent reply|no speech)\b/iu.test(text)
}

// Match the entire microphone utterance. A model-provided paraphrase, quoted example,
// conditional request or additional instruction must not become a local input event.
export function voiceDesktopIntent(spoken: string): VoiceDesktopIntent | undefined {
  const text = spoken.normalize('NFKC').toLowerCase().replace(/[\s,。.!！、]/gu, '')
    .replace(/^(?:请|帮我|麻烦你|你先|先|现在|给我|please)+/u, '').replace(/(?:吧|please)$/u, '')
  const clearMarks = text.replace(/^(?:好(?:的)?)?(?:我)?看到(?:了|啦)/u, '')
  if (/^(?:(?:把)?(?:屏幕上?的?)?(?:全部|所有|这些|刚才的)?标(?:注|记)(?:都|全部)?(?:清除掉?|清掉|清空|擦掉|去掉)|(?:清除掉?|清掉|清空|擦掉|去掉)(?:一下)?(?:屏幕上?的?)?(?:全部|所有|这些|刚才的)?标(?:注|记)|clear(?:all)?(?:screen)?annotations)$/u.test(clearMarks)) {
    return { kind: 'control', action: 'clear_annotations' }
  }
  if (/^(?:撤销|撤回)(?:上一次|上一步|刚才的|最后一次)?(?:标注|绘制|标注操作)$/u.test(text)) return { kind: 'guide', edit: { op: 'undo' } }
  const object = '(刚才的文字|刚才的字|上一个标注|最后一个标注|最后一条标注|最后一行字|刚才那行字|刚才那段文字)'
  const change = '(放大(?:两倍|2倍|一倍|一点)?|缩小(?:一半|一点)?|删掉|删除|擦掉|(?:向|往)[上下左右]移(?:动)?一点|(?:改成|换成)[红黄蓝绿黑白]色)'
  const edit = new RegExp('^(?:把)?' + object + change + '$', 'u').exec(text)
  const reversed = new RegExp('^' + change + object + '(两倍|2倍|一倍|一点|一半)?$', 'u').exec(text)
  const name = edit?.[1] ?? reversed?.[2]
  const command = edit?.[2] ?? (reversed && reversed[1]! + (reversed[3] ?? ''))
  if (name && command && new RegExp('^' + change + '$', 'u').test(command)) {
    const target = name.endsWith('标注') ? 'last' : 'last_text'
    if (/^放大|^缩小/u.test(command)) return { kind: 'guide', edit: {
      op: 'scale', target, scale: command.startsWith('放大') ? command.endsWith('一点') ? 1.25 : 2 : command.endsWith('一点') ? 0.8 : 0.5,
    } }
    if (/^(?:删掉|删除|擦掉)$/u.test(command)) return { kind: 'guide', edit: { op: 'delete', target } }
    const colors: Record<string, string> = { 红: '#ef4444', 黄: '#ffce33', 蓝: '#2563eb', 绿: '#22c55e', 黑: '#000000', 白: '#ffffff' }
    const color = colors[command.at(-2)!]
    if (color) return { kind: 'guide', edit: { op: 'recolor', target, color } }
    const delta: Record<string, [number, number]> = { 左: [-32, 0], 右: [32, 0], 上: [0, -32], 下: [0, 32] }
    const step = delta[command[1]!]
    if (step) return { kind: 'guide', edit: { op: 'move', target, delta: step } }
  }
  if (/^(?:停|停止|停止滚动|停止滑动|停下|停下来|别滚了|别滑了|别翻了|stop|stopscrolling)(?:一下|了)?$/u.test(text)) return { kind: 'control', action: 'stop' }
  if (/^(?:等等|等一下|等下|停一下|别动|暂停滚动|暂停一下|pause|wait|holdon|pausescrolling)$/u.test(text)) return { kind: 'control', action: 'pause' }
  if (/^(?:继续滚动|恢复滚动|resumescrolling)$/u.test(text)) return { kind: 'control', action: 'resume' }
  if (/^(?:再|滚动?|滑动?)?(?:快一点|快点|加快速度|faster)$/u.test(text)) return { kind: 'control', action: 'faster' }
  if (/^(?:再|滚动?|滑动?)?(?:慢一点|慢点|放慢速度|slower)$/u.test(text)) return { kind: 'control', action: 'slower' }
  if (/^(?:反向滚动|往回滚动?|换个方向|reversescroll)$/u.test(text)) return { kind: 'control', action: 'reverse' }
  if (/^(?:停下?)?往回(?:滚动?|翻)?(?:一下|一点|一点点)$/u.test(text)) return { kind: 'control', action: 'step-back' }
  if (/^(?:往|向)?(?:下翻一页|下滚动?一页|翻到下一页|翻下一页|下一页|pagedown|scrolldownonepage)$/u.test(text)) return { kind: 'page', key: 'PageDown' }
  if (/^(?:往|向)?(?:上翻一页|上滚动?一页|翻到上一页|翻上一页|上一页|pageup|scrolluponepage)$/u.test(text)) return { kind: 'page', key: 'PageUp' }
  if (/^(?:浏览器)?(?:返回上一页|后退一页|goback)$/u.test(text)) return { kind: 'browser', key: 'Left' }
  if (/^(?:浏览器)?(?:前进一页|goforward)$/u.test(text)) return { kind: 'browser', key: 'Right' }
  const focus = /^(?:切换到|切到|切回|switchto)([a-z0-9\u4e00-\u9fff]+?)(?:窗口)?$/u.exec(text)
  if (focus?.[1]) return { kind: 'focus', app: focus[1] }
  const edge = /^(?:往上|向上|往下|向下)?(?:滚动?|翻|滑动?|scroll)(?:到|to)(?:页面|网页|最)?(顶端|顶部|顶|底部|底|底端|页尾|页首|top|bottom)$/u.exec(text)
  if (edge) return { kind: 'scroll', direction: /顶|首|top/u.test(edge[1]!) ? 'up' : 'down', mode: 'to_edge', speed: 'fast' }
  const trailingPace = /^(?:一直|持续|连续|自动)?(?:向|往)(上|下)(?:滚动?|滑动?|翻)(?:网页|页面)?(慢一点|慢点|快一点|快点)$/u.exec(text)
  if (trailingPace) return { kind: 'scroll', direction: trailingPace[1] === '上' ? 'up' : 'down',
    mode: 'continuous', speed: trailingPace[2]?.startsWith('慢') ? 'slow' : 'fast' }
  const scroll = /^(持续|一直|不停地|连续|自动|继续)?(慢慢地?|缓慢地?|快速地?)?(?:地)?(?:向|往)?(上|下)(?:滚动?|滑动?|翻)(?:网页|页面|屏幕)?(一点|一下|一小段|一点点|直到我说停)?$/u.exec(text)
    ?? /^(keep|continuously)?(slowly|quickly)?scroll(up|down)(alittle)?$/u.exec(text)
  if (scroll) {
    const [, duration, pace, direction, distance] = scroll
    const sustained = distance ? distance === '直到我说停' : !!pace || !!duration && duration !== '继续'
    return { kind: 'scroll', direction: direction === '上' || direction === 'up' ? 'up' : 'down',
      mode: sustained ? 'continuous' : 'once', speed: !pace ? 'normal' : /快|quick/u.test(pace) ? 'fast' : 'slow' }
  }
}

export function isScrollStop(spoken: string) {
  const intent = voiceDesktopIntent(spoken)
  return intent?.kind === 'control' && intent.action === 'stop'
}

const acknowledgement = /^(?:嗯|哦|噢|啊|好[的嘞啦吧]?|行|可以|明白了?|知道了|收到|了解了?|谢谢你?|ok(?:ay)?|yes|gotit)+$/iu
const farewell = /^(?:那|先|就|好的?|嗯|谢谢你?|大家|下次|我们|咱们|回头|先这样|啦|了|吧)*(?:再见|拜拜|回头见|bye(?:bye)?|goodbye)(?:啦|了|吧|咯|哦|啊|谢谢你?)*$/iu
const closing = /^(?:那|就|好|今天|我们|咱们|我|这次|本次|的|这个|通话|测试|差不多|可以|已经)*(?:先这样|到这里|到这儿|结束了|没别的事了|没事了|聊到这|辛苦了)(?:了|吧|啦|就好)?$/u
const hangup = /^(?:那|好的?|嗯|谢谢|请|拜托|辛苦|麻烦|你|帮我|可以|现在|直接|给我|把|将|这[个次通]|本次|当前|的|语音|视频|电话|通话|先|赶紧|快|一下|我们)*(?:挂断|挂掉|挂了|结束(?:这次|本次|当前|这个)?(?:语音|视频)?通话|挂电话|挂(?:断|掉)?(?:这个)?(?:电话|通话)|结束电话|(?:please)?(?:hangup|end(?:the|this)?(?:voice|video)?call))(?:一下|了|吧|啦|就好|就行|谢谢|再见|拜拜|please|thanks)*$/iu
// Match the whole utterance so a second task still reaches the agent.
const spokenHangup = /^(?:[哦呃嗯啊]|那|行|好的?|等一下(?=那你)|你|请|现在|先再?|就|帮我|我们)*挂(?:一下|断|掉|吧|了)(?:一下|了|吧|啦|谢谢|再见|拜拜)*$/u
const polite = /^(?:请|你|帮我|麻烦|先|把|将|现在|给我|直接|那|一下|这个|的)*/u
const audio = /^(?:关闭|关掉|打开|开启|关|开|静音|别听|不要听|听一下)?(?:共享|当前|整个|这个|的|给|游戏|画面|窗口|系统|屏幕|视频|网页|标签页|背景)*(?:伴音|声音|背景音|音乐|音频|音)(?:给|先|也|都)*(?:打开|开启|关掉|关闭|关|开|静音)?(?:一下|了|吧|掉|起来)*$/u
const cancel = /^(?:(?:停止|停|取消|别点了|别做了|不要点了|中止|终止)(?:一下|别点了|操作|操控|控制|点击|执行|当前|刚才|这个|后台|窗口|桌面|的|任务|了|吧|工作)*|(?:please)?stop(?:controlling(?:the|this)?(?:window|desktop)|thetask)?(?:now)?)$/iu

/** Only standalone handoffs. Quoted examples, questions and mixed instructions
 * must never silently resume a paused desktop. */
export function desktopHandoffIntent(request: string) {
  const text = request.normalize('NFKC').replace(/[\s,。.!！、]/gu, '')
  if (/^(?:好的?|嗯|那|请|你|先|等一下|等下)*(?:(?:这个|这步|这一步|这里|验证码|这个验证码)?(?:让)?我(?:自己)?来(?:操作|输入|处理|接管)?|暂停(?:一下)?(?:桌面|电脑)?(?:操作|操控|控制)?|letmetakeover|pausedesktop)(?:一下|吧|就行|了)?$/iu.test(text)) return 'pause'
  if (/^(?:好了|可以了|好|嗯|那|请|现在|你)*(?:继续|恢复)(?:桌面|电脑)?(?:操作|控制|操控|执行)?(?:吧|了)?$|^(?:resumedesktop|youcancontinue)$/iu.test(text)) return 'resume'
}

// Bare "继续" may refer to the conversation. Require the desktop target
// or the user's explicit release of a previous handoff.
export function confirmsDesktopResume(spoken: string) {
  return desktopHandoffIntent(spoken) === 'resume'
    && /桌面|电脑|操作|操控|控制|好了|可以了|resume\s*desktop/iu.test(spoken.normalize('NFKC'))
}

export function confirmsVideoRequest(spoken: string, requested: LiveVideoCommand) {
  const actual = localVideoIntent(spoken)
  if (!actual || actual.action !== requested.action) return false
  if (actual.action !== 'share_window') return true
  return requested.action === 'share_window' && !!actual.query
    && actual.query.normalize('NFKC').toLowerCase() === requested.query?.normalize('NFKC').toLowerCase()
}

/** A client delegation may turn a remark about the conversation into a made-up
 * investigation. Match only standalone microphone speech. Mixed work requests,
 * quoted examples and answers to pending questions must still reach the task. */
export function liveConversationCue(spoken: string, status?: LiveVoiceDelegatedTaskStatus) {
  if (!spoken || status === 'waiting_approval' || status === 'waiting_question'
    || /[“”‘’「」『』"]/u.test(spoken)) return
  const text = spoken.normalize('NFKC').replace(/[\s,。.!?、…]/gu, '')
    .replace(/^(?:[啊哦嗯呃喂]|等一?下|就是|比如|刚刚|刚才|我?其实|我发现)+/u, '')
  if (/^(?:你?先?听我说(?:完)?|让我(?:先)?说完|(?:我?的?话)?我?还?没(?:有)?说完(?:你就)?|(?:please)?letmefinish|ihaven'?tfinished)(?:啊|呢|吧)?$/iu.test(text)) {
    return 'listening'
  }
  if (/^(?:你(?:还)?在吗|你?(?:能|可以)?听(?:到|见|得到|得见)我(?:说话|的声音)?吗|areyou(?:still)?there|canyouhearme)$/iu.test(text)) {
    return 'check'
  }
  if (/^(?:你?(?:为什么|怎么|为啥))?(?:你|老感觉|有时候|总是|老是|老|又|会|就|开始|别再?|不要)*(?:抢(?:我的)?话|打断我(?:说话)?)(?:了|啊|呢|呀|吗)?$/u.test(text)) {
    return 'feedback'
  }
}

export function localCallIntent(request: string, assistant = '', status?: LiveVoiceDelegatedTaskStatus) {
  const split = (s: string) => s.normalize('NFKC').split(/[。.!！?？,，;；\n、]/u)
    .map(clause => clause.replace(/[\s\p{P}]/gu, '')).filter(Boolean)
  const clauses = split(request)
  if (!clauses.length) return
  if (clauses.every(c => acknowledgement.test(c))) {
    return status === 'waiting_approval' || status === 'waiting_question' ? undefined : 'acknowledge'
  }
  const tasks = clauses.filter(c => !acknowledgement.test(c) && !closing.test(c))
  if (!/[?？“”‘’「」『』"']/u.test(request)) {
    if (tasks.length && (tasks.every(c => farewell.test(c) || hangup.test(c)) || spokenHangup.test(tasks.join('')))) return 'hangup'
    if (!tasks.length && split(assistant).some(c => farewell.test(c))) return 'hangup'
  }
  if (tasks.length > 1 && tasks.every(c => cancel.test(c.replace(polite, '')))) return 'cancel'
  if (tasks.length !== 1) return
  const text = tasks[0]!.replace(polite, '')
  if (cancel.test(text)) return 'cancel'
  if (audio.test(text) && /伴音|画面|屏幕|窗口|游戏|背景音|共享/u.test(text)) {
    if (/关|别听|不要听|静音/u.test(text)) return 'mute'
    if (/开|听一下/u.test(text)) return 'unmute'
  }
}

const indirectCommand = /不|无需|禁止|切勿|(?<!分)别|已经|刚才|刚刚|是否|应该|可能|可以|表示|意味着|之前|之后|的时候|的话|例如|比如|假设|如果|假如|[;:。!]/u

// A tool-less voice model cannot issue a click. Forward a direct UI instruction
// as spoken, leaving target identification and execution to the session agent.
function localClickRequest(text: string) {
  const words = text.replace(/\s+/gu, '').replace(/^(?:请你?|麻烦你|帮我|给我|现在|先|直接)+/u, '')
    .replace(/[。.!]+$/u, '')
  if (indirectCommand.test(words) || /点过|点了|点击了|点击率|会/u.test(words)) return false
  const command = words.replace(/^按(?:照)?[^,]*?顺序,?/u, '')
  if (!/屏幕|窗口|页面|网页|界面|按钮|图标|选项|标签页|菜单|工具栏|复选框/u.test(command)) return false
  return /^(?:依次|逐个|分别)?(?:点击|单击|双击|点一下)[^,]+$/u.test(command)
    || /^(?:把|将)[^,]+(?:点击|单击|双击|点)(?:一下|一遍|[一二两三四五六七八九十百\d]+次)$/u.test(command)
}

// Recognizing a drawing subject alone does not make a remark a command. Match
// the imperative separately, keeping the original words for the session agent.
function localDesktopRequest(text: string) {
  if (/[?？]|\b(?:if|why|how|example|before|instead of|do not|don't)\b/iu.test(text)) return
  const instruction = text.replace(/^(?:等等|等一?下|不对|纠正一下)[,。\s]*/u, '')
  const command = instruction.replace(/\s+/gu, '').replace(/^(?:别|不要)(?:帮我)?点(?:击)?[,。]?/u, '')
    .replace(/^(?:请你?|麻烦你|帮我|给我|现在|先|直接)+/u, '')
  if (/怎么|怎样|如何|什么|是不是|能不能|可不可以|会不会|能否|如果|假如|举例|例子|之前|很难|很容易|[吗呢][。.!]*$/u.test(command)
    || /(?:不要|不用|(?<!分)别)(?:再|帮我|给我)?(?:画|绘制|圈|标|改|填|写)/u.test(command)) return
  if (/^(?:请|帮我)?(?:改为|改成|改一下|先别做这个|换成)|^(?:please )?(?:instead\b|change (?:it|the task) to\b)/iu.test(instruction)) return 'steer'
  // A correction can name the part to change. Forward the whole utterance
  // without interpreting the subject, its position, or its replacement.
  const edit = instruction.replace(/\s+/gu, '').replace(/[。.!]+$/u, '')
  if (!indirectCommand.test(edit) && /^(?:请你?|帮我)?(?:把|将|第[一二三四五六七八九十百\d]+|左边|右边|上面|下面)[^,]+(?:改成|改为|换成)[^,]+$/u.test(edit)) return 'steer'
  if (localClickRequest(text)) return 'task'
  const target = /^(?:把|将|(?:在|用)(?:当前|这个)?(?:Windows)?(?:画布|画图|屏幕|页面|桌面|画面))/iu
  if (target.test(command) && /我刚|已经|画了|画过|刚才我/u.test(command)) return
  const drawing = /^(?:画(?:个|一|两|几|只|上|出|下|成)|绘制|涂色|上色|圈出|圈一下|圈住|标出|标注|高亮)/u
  if ((drawing.test(command) || target.test(command)) && voiceDrawingTarget(command)) return 'task'
  if (/^(?:please )?(?:draw|sketch|redraw|annotate|highlight|circle)\s+/iu.test(text) && voiceDrawingTarget(text)) return 'task'
  if (/^(?:核对|整理|提取|把|将|填写|填入|写入|录入)/u.test(command)
    && /(?:填入|填进|填写|写入|写进|录入|抄到|整理到|整理成).*(?:表格|工作表|电子表|Excel|单元格)/iu.test(command)) return 'task'
}

/** Tool-less services may forward only a completed, source-bound microphone utterance.
 * Ordinary conversation and an interruption alone never change the running task. */
export function localTranscriptAction(spoken: string, video: boolean, scrolling: boolean) {
  const text = spoken.normalize('NFKC').trim()
  if (!text || liveConversationCue(text) || /[“”‘’「」『』"]/u.test(text)) return
  const gesture = voiceDesktopIntent(text)
  if (gesture?.kind === 'control' && gesture.action === 'stop' && !scrolling
    && /^(?:请|please\s*)?(?:停|停下|停止|stop)[.。!！\s]*$/iu.test(text)) return
  if (gesture || desktopHandoffIntent(text) === 'pause' || confirmsDesktopResume(text)) {
    return { name: 'delegate_to_session_agent', args: { request: text } }
  }
  const intent = localCallIntent(text)
  if (intent === 'cancel' || spokenSessionStop(text) || /^(?:please )?cancel (?:the )?(?:current |background )?task[.!]?$/iu.test(text)) {
    return { name: 'cancel_session_task', args: { reason: text, scope: spokenSessionStop(text) ? 'session' : 'followup' } }
  }
  if (intent) return
  const picture = localVideoIntent(text)
  if (picture) return video ? { name: 'control_live_video', args: { ...picture } } : undefined
  const queue = /^(?:请|帮我)?(?:排队|加入队列|等(?:这个|当前)任务完成后|做完后再)|^(?:please )?(?:queue|after this task[,]? )\b/iu.test(text)
  const desktop = localDesktopRequest(text)
  if (!queue && !desktop && !spokenGoal(text)
    && !/^(?:请|请你|麻烦你|帮我|请帮我|让)?(?:在后台|后台(?:任务|执行)|委派|交给(?:后台|会话)|打开|切换到|运行(?:一下)?(?:测试|命令)|检查(?:一下)?(?:代码|项目|文件)|修改(?:一下)?(?:代码|文件)|修复|编写|写(?:一段|个|一个)?(?:代码|脚本|函数|测试)|新建文件|查看(?:屏幕|桌面))|^(?:please )?(?:delegate\b|ask (?:the )?(?:agent|assistant) to\b|run (?:the )?tests\b|open\b|fix the\b|write (?:a |the )?(?:file|function|script)\b)/iu.test(text)) return
  return { name: 'delegate_to_session_agent', args: {
    request: spoken.trim(), ...(queue || desktop === 'steer' ? { delivery: queue ? 'queue' : 'steer' } : {}),
  } }
}

export function videoCommand(action: unknown, query: unknown): LiveVideoCommand | undefined {
  if (action === 'share_window') return { action, ...(typeof query === 'string' && query.trim() ? { query: query.trim() } : {}) }
  if (action === 'share_camera' || action === 'share_screen' || action === 'stop' || action === 'open_picker') return { action }
}

const videoDisqualifier = /(?:别|不要|不用|毋|先.+再|怎么|如何|为什么|为啥|设置|分辨率|帧率|画质|闪烁?)/u
const videoQuestionTail = /(?:好吗|可以吗|行吗|行不行)[?？]?$/u

export function localVideoIntent(request: string): LiveVideoCommand | undefined {
  const normalized = request.normalize('NFKC').trim()
  if (!normalized || videoDisqualifier.test(normalized)) return
  const clauses = normalized.split(/[，,；;。.!！\n]+/u).map(clause => clause.trim()).filter(Boolean)
  if (clauses.length !== 1) return
  const head = clauses[0]!
  if (/[?？吗呢]$/u.test(head) && !videoQuestionTail.test(head)) return
  const text = head
    .replace(videoQuestionTail, '')
    .replace(/[。.!！?？]+$/u, '')
    .replace(polite, '')
    .replace(/(?:please|吧)+$/iu, '')
    .trim()
  const compact = text.replace(/(?:一下|下|了)+$/u, '').trim()
  if (/^(?:(?:关闭|关掉|停止|结束|停掉|关)(?:一下|下|掉)?(?:我的|当前)?(?:共享画面|画面共享|屏幕共享|共享屏幕|共享窗口|摄像头|实时画面|视频共享|桌面共享|画面|共享)(?:一下|下|了)?|(?:我的|当前)?(?:画面共享|屏幕共享|共享屏幕|摄像头|共享画面|实时画面|视频共享|桌面共享)(?:给)?(?:关掉|关闭|关了|关(?:一下|下)|停止|停掉)|stop sharing(?: my screen)?)$/iu.test(text)) {
    return { action: 'stop' }
  }
  if (/^(?:打开|展开|选择|切换)(?:一下|下)?(?:画面源|画面选择器|共享列表|共享画面列表)$/u.test(compact)) {
    return { action: 'open_picker' }
  }
  if (/^(?:(?:打开|开启|开始|切换到|切到|开)(?:一下|下|个)?(?:我的)?摄像头(?:画面)?|(?:我的)?摄像头(?:画面)?(?:给)?(?:打开|开启|开(?:一下|下)?)|(?:turn on|share) (?:my |the )?camera)(?:一下|下|了)?$/iu.test(text)) {
    return { action: 'share_camera' }
  }
  if (/^(?:(?:打开|开启|开始|切换到|切到|开)(?:一下|下|个)?(?:屏幕共享|画面共享|共享屏幕|整个屏幕|主屏幕|实时画面|视频共享|桌面共享)|共享(?:一下|下|个)?(?:我的|整个)?(?:屏幕|桌面|主屏幕)|(?:屏幕共享|画面共享|共享屏幕|整个屏幕|主屏幕|实时画面|视频共享|桌面共享)(?:给)?(?:打开|开启|开(?:一下|下)?)|share (?:my |the )?screen)(?:一下|下|了)?$/iu.test(text)) {
    return { action: 'share_screen' }
  }
  const match = /^(?:(?:画面|屏幕|共享)?(?:切换到|切到|切换共享到)|共享)(?:一下|下|个)?([^。！？,;?!]*?)(?:的)?(?:窗口|标签页)(?:画面)?$/u.exec(compact)
  if (match && !/然后|再把|设置|不要|怎么/u.test(match[1]!)) return videoCommand('share_window', match[1])
}
