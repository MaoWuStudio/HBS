// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoCommand } from '@shared/live/liveIslandState'
import type { LiveVoiceDelegatedTaskStatus } from '@shared/contracts/voiceRouting'

const acknowledgement = /^(?:嗯|哦|噢|啊|好[的嘞啦吧]?|行|可以|明白了?|知道了|收到|了解了?|谢谢你?|ok(?:ay)?|yes|gotit)+$/iu
const farewell = /^(?:那|先|就|好的?|嗯|谢谢你?|大家|下次|我们|咱们|回头|先这样|啦|了|吧)*(?:再见|拜拜|回头见|bye(?:bye)?|goodbye)(?:啦|了|吧|咯|哦|啊|谢谢你?)*$/iu
const closing = /^(?:那|就|好|今天|我们|咱们|我|这次|本次|的|这个|通话|测试|差不多|可以|已经)*(?:先这样|到这里|到这儿|结束了|没别的事了|没事了|聊到这|辛苦了|怎么还挂不断)(?:了|吧|啦|就好)?$/u
const hangup = /^(?:那|好的?|嗯|谢谢|请|拜托|辛苦|麻烦|你|帮我|可以|现在|直接|给我|把|将|这[个次通]|本次|当前|的|语音|视频|电话|通话|先|赶紧|快|一下|我们)*(?:挂断|挂掉|挂了|结束(?:这次|本次|当前|这个)?(?:语音|视频)?通话|挂电话|挂(?:断|掉)?(?:这个)?(?:电话|通话)|结束电话|(?:please)?(?:hangup|end(?:the|this)?(?:voice|video)?call))(?:一下|了|吧|啦|就好|就行|谢谢|再见|拜拜|please|thanks)*$/iu
const polite = /^(?:请|你|帮我|麻烦|先|把|将|现在|给我|直接|那|一下|这个|的)*/u
const audio = /^(?:关闭|关掉|打开|开启|关|开|静音|别听|不要听|听一下)?(?:共享|当前|整个|这个|的|给|游戏|画面|窗口|系统|屏幕|视频|网页|标签页|背景)*(?:伴音|声音|背景音|音乐|音频|音)(?:给|先|也|都)*(?:打开|开启|关掉|关闭|关|开|静音)?(?:一下|了|吧|掉|起来)*$/u
const cancel = /^(?:停止|停|取消|别点了|别做了|不要点了|中止|终止)(?:一下|别点了|操作|点击|执行|当前|刚才|这个|后台|的|任务|了|吧|工作)*$/u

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

export function localCallIntent(request: string, assistant = '', status?: LiveVoiceDelegatedTaskStatus) {
  const split = (s: string) => s.normalize('NFKC').split(/[。.!！?？,，;；\n、]/u)
    .map(clause => clause.replace(/[\s\p{P}]/gu, '')).filter(Boolean)
  const clauses = split(request)
  if (!clauses.length) return
  if (clauses.every(c => acknowledgement.test(c))) {
    return status === 'waiting_approval' || status === 'waiting_question' ? undefined : 'acknowledge'
  }
  const tasks = clauses.filter(c => !acknowledgement.test(c) && !closing.test(c))
  if (tasks.length && tasks.every(c => farewell.test(c) || hangup.test(c))) return 'hangup'
  if (!tasks.length && split(assistant).some(c => farewell.test(c))) return 'hangup'
  if (tasks.length > 1 && tasks.every(c => cancel.test(c.replace(polite, '')))) return 'cancel'
  if (tasks.length !== 1) return
  const text = tasks[0]!.replace(polite, '')
  if (cancel.test(text)) return 'cancel'
  if (audio.test(text) && /伴音|画面|屏幕|窗口|游戏|背景音|共享/u.test(text)) {
    if (/关|别听|不要听|静音/u.test(text)) return 'mute'
    if (/开|听一下/u.test(text)) return 'unmute'
  }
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
