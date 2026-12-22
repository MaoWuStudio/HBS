// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { useRoleMemory } from './secretary-memory'
import { observationSources } from './routine-plan'
import { secretaryHistoryTool } from './secretary-im'
import { recordSecretaryReplay } from './secretary-memory-history'
import { record } from './secretary-store'

import type { HarnessTool, JsonObject } from '@hongbaoshu/harness-core'
import { getSessionMetadata } from '../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { notifySecretarySitesChanged, secretaryMatter, secretaryStore, isReadOnlySecretaryRoutine,secretaryAssembly, secretaryRequest, secretaryCodingHandoff, secretaryWorkTool } from './secretary-runtime'
import { secretaryModelToolName, secretaryToolGrant } from './secretary-tool-disclosure'

import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import { currentSettingsApprovalHost } from '../config/settings-approval-host'
import { DEFAULT_SECRETARY_CONDUCT, DEFAULT_SECRETARY_DREAM_PROMPT } from './secretary-store'

const profileFields: JsonObject = {
  ...Object.fromEntries(['nickname','salutation','style','replyHabit','customReplyHabitPrompt','voice','ttsVoice','voiceReplyMode','voiceTaskHabit','dreamPrompt','conductPrompt','ringback','ringtone'].map(key => [key,{type:'string'}])),
  ...Object.fromEntries(['autoDreamEnabled','browser','desktop','diagnostics','tray','autostart'].map(key => [key,{type:'boolean'}])),
  approvalMode:{type:'string',enum:['strict','approve_for_me','autonomous']},
  activityIdleMinutes:{anyOf:[{type:'integer',minimum:1},{type:'null'}]}, activityDefaultMinutes:{type:'integer',minimum:1},
  recentActivityCount:{type:'integer',minimum:0}, recentMessageCount:{type:'integer',minimum:0}, historyTokenBudget:{type:'integer',minimum:0}, defaultWorkspacePath:{anyOf:[{type:'string'},{type:'null'}]},
}
const string = { type: 'string' }
const plan = { type:'object',additionalProperties:false,required:['kind'],properties:{
  kind:{ type:'string',enum:['reminder','agent','github'] },startNotice:string,finalReport:{type:'boolean'},
  observation:{type:'string',enum:observationSources},
  offline:{type:'string',enum:['catch_up','skip']},notify:{type:'string',enum:['changes','summary']},
  github:{type:'object',additionalProperties:false,required:['connection','repos'],properties:{
    connection:{type:'string',enum:['public','github']},visibility:{type:'string',enum:['public','authorized']},
    repos:{type:'array',items:string},externalOnly:{type:'boolean'},exclude:{type:'array',items:string},
    events:{type:'array',items:{ type:'string',enum:['issues','pulls','comments','reviews','inline'] }},
  }},
} }
const timing = { at: string, every_ms: { type: 'integer' }, end_at:string,max_runs:{type:'integer',minimum:1},
  include_start:{type:'boolean'},include_end:{type:'boolean'},plan, daily: { type: 'object', properties: { time: string, time_zone: string, weekdays: { type: 'array', items: { type: 'integer' } } }, required: ['time','time_zone'] },
  watchMode: { type: 'boolean', description: '增量静默监控模式。持续巡检、盯变化或仅在发现有效新信息时通知的任务设为 true（无实质新变化时仅记入后台运行账本而不发聊天消息）；仅到点必发的定时简报设为 false。' }, callOnTrigger: { type: 'boolean' }, urgent: { type: 'boolean' }, specialistId: string }
const routines = { action: { type: 'string', enum: ['list','runs','preflight','create','run','run_all','dry_run','clear_sign_in','pause','resume','update','stop','delete'] }, runNow: { type:'boolean' }, source:{type:'string',enum:['email','github','calendar','browser_site']},siteId:string,intentId:string,authority:{type:'object',additionalProperties:false,properties:{readOnly:{type:'boolean'},...Object.fromEntries(['allowedTools','allowedConnections','allowedRepos','allowedDomains'].map(key=>[key,{type:'array',items:string}]))}},id: string, expected_revision: { type: 'integer' }, title: string, prompt: string, ...timing }
const routes: Record<string, Record<string, string>> = {
  secretary_stickers: {inspect:'inspectSticker',create_animated_from_prompt:'makeSticker',list:'stickerCatalog',send:'sendAssistantSticker',create_from_prompt:'makeSticker',save_from_file:'makeSticker',delete:'deleteSticker'},
  send_sticker: { list:'stickerCatalog', send:'sendAssistantSticker' },
  secretary_specialists: { list: 'specialists', delegate: 'delegate', save: 'agentSaveSpecialist', delete:'deleteSpecialist', capabilities:'roleCapabilities' },
}
export function createSecretaryTools(sessionId: string, allowed: readonly string[] | null, generation: number, permissionState?: () => Readonly<HbsTurnPermissionState> | undefined): HarnessTool[] {
  const readOnly=isReadOnlySecretaryRoutine(sessionId)
  const names = allowed && new Set(allowed.map(secretaryModelToolName))
  const tool = (name: string, description: string, properties: JsonObject, required: string[], method?: string): HarnessTool => ({
    name, description,
    inputSchema: { type: 'object', properties,
      required, additionalProperties: false }, concurrency: 'serial',
    async execute(context) {
      const assertCurrent = () => {
        context.signal.throwIfAborted()
        const metadata = getSessionMetadata(sessionId)
        if (name === 'secretary_specialists' && record(context.arguments) && !['list','capabilities'].includes(String(context.arguments.action))
          && secretaryStore().db.prepare('SELECT slot FROM secretary_sessions WHERE id=?').pluck().get(sessionId) !== 'chief') throw new Error('只有主秘书可以管理或委派分身。')
        if (context.sessionId !== sessionId || getMainSessionRuntimeAuthorityGeneration(sessionId) !== generation || !metadata || !secretaryAssembly(sessionId, metadata).tools.includes(secretaryToolGrant(name))) throw new Error('秘书工具授权已变更。')
      }
      assertCurrent()
      const args: unknown = context.arguments ?? {}
      if (!record(args)) throw new Error('工具参数须为对象。')
      if (name === 'secretary_profile') {
        const store = secretaryStore()
        if (args.action !== 'get' && args.action !== 'reset_dream_prompt' && args.action !== 'reset_conduct_prompt' && args.action !== 'update') throw new Error('无效的偏好操作。')
        if (args.action === 'reset_dream_prompt') await secretaryRequest('updateProfile',{dreamPrompt:''})
        if (args.action === 'reset_conduct_prompt') await secretaryRequest('updateProfile',{conductPrompt:''})
        if (args.action === 'update') {
          const patch = Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(profileFields,key)))
          if (patch.approvalMode !== undefined) {
            const state = permissionState?.(), host = currentSettingsApprovalHost()
            if (!state || !host || typeof patch.approvalMode !== 'string') throw new Error('审批服务不可用。')
            const before = store.profile().approvalMode ?? 'autonomous'
            const result = await host.request({permissionState:state,providerToolCallIdentity:context.callId,signal:context.signal,
              forceUser:true,requireDecision:before !== 'autonomous',waitForUser:context.waitForUser,changes:[{key:'secretary.approvalMode',label:'秘书审批模式',before,after:patch.approvalMode}]})
            if (!result.approved || store.profile().approvalMode !== before) throw new Error('审批模式变更未获确认。')
            assertCurrent()
          }
          for (const key of ['browser','desktop','diagnostics','tray','autostart']) if (key in patch && typeof patch[key] !== 'boolean') throw new Error('设备开关须为布尔值。')
          await secretaryRequest('updateProfile',patch)
          for (const device of ['browser','desktop','diagnostics','tray','autostart']) if (Object.hasOwn(patch,device)) {
            assertCurrent()
            await secretaryRequest('setDevice',{device,enabled:patch[device]})
          }
        }
        const settings = await secretaryRequest('settings',{})
        if (!record(settings)) throw new Error('无法读取秘书设置。')
        const value = {profile:store.profile(),dreamPrompt:settings.dreamPrompt,defaultDreamPrompt:DEFAULT_SECRETARY_DREAM_PROMPT,
          conductPrompt:settings.conductPrompt,defaultConductPrompt:DEFAULT_SECRETARY_CONDUCT,
          browser:settings.browser,desktop:settings.desktop,tray:settings.tray,autostart:settings.autostart,diagnostics:store.profile().diagnosticsEnabled}
        return {status:'completed',content:[{type:'text',text:JSON.stringify(value)}]}
      }
      if(name==='secretary_matter') {
        const value=await secretaryMatter(sessionId,context.turnId+':'+context.callId,args,assertCurrent)
        assertCurrent()
        return {status:'completed',content:[{type:'text',text:JSON.stringify(value)}]}
      }
      if (name === 'secretary_memory') {
        const result = useRoleMemory(secretaryStore(),sessionId,context.turnId,args)
        if (args.action !== 'search') notifySecretarySitesChanged()
        return { status:'completed', content:[{ type:'text', text:JSON.stringify(result) }] }
      }
      if (name === 'secretary_history') {
        const live = secretaryAssembly(sessionId, getSessionMetadata(sessionId) ?? {}).tools.map(secretaryModelToolName)
        const library = secretaryStore().library
        const value = await secretaryHistoryTool(sessionId, args, live.filter(tool => !names || names.has(tool)),
          (chapter,ids) => recordSecretaryReplay(library,sessionId,context.turnId,chapter,ids))
        assertCurrent()
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(value) }] }
      }
      const key = context.turnId + ':' + context.callId
      if (name === 'secretary_work_accounts' || name === 'secretary_github' || name === 'secretary_email' || name === 'secretary_calendar' || name === 'secretary_drive') {
        const value = await secretaryWorkTool(name, sessionId, context.turnId, context.callId, args, context.signal, context.waitForUser)
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(value) }] }
      }
      const action = method ?? routes[name]?.[String(args.action ?? (name === 'send_sticker' ? 'send' : ''))]
      if (!action || typeof action !== 'string') throw new Error('未知操作。')
      const value = action === 'handoffCoding'
        ? await secretaryCodingHandoff(sessionId, context.turnId, context.callId, args, assertCurrent)
        : await secretaryRequest(action, {...args,
          ...(action === 'routine' && args.action === 'create' && {sourceSession:sessionId}),
          ...(action === 'delegate' && { sessionId, sourceTurn: context.turnId, sourceCall: context.callId }),
          ...(action === 'agentSaveSpecialist' && args.id === undefined && {id:'role-'+createHash('sha256').update(JSON.stringify([sessionId,context.turnId,context.callId])).digest('hex')}),
          ...(['agentAvatar','roleCapabilities','makeSticker','agentPresence','agentReaction','sendAssistantSticker','sendVoice','callUser'].includes(action) ? {sessionId} : {})}, action === 'delegate' ? createHash('sha256').update(JSON.stringify([sessionId, context.turnId, context.callId])).digest('hex') : key, assertCurrent)
      if (record(value)) {
        let summary = ''
        if (action === 'agentPresence') summary = '已更新状态和签名：' + [value.statusLabel,value.signature].filter(Boolean).join(' · ')
        if (action === 'sendAssistantSticker' || action === 'makeSticker' && args.send === true) summary = '已发送表情：' + String(value.name ?? args.id)
        if (summary) secretaryStore().db.prepare('INSERT OR REPLACE INTO secretary_action_receipts VALUES(?,?,?,?)').run(sessionId,context.turnId,context.callId,summary)
      }
      if(action==='inspectSticker' && record(value) && typeof value.image==='string') return {
        status:'completed',content:[{type:'text',text:JSON.stringify(value.entry)},{type:'image',source:{type:'base64',mediaType:'image/png',data:value.image}}]
      }
      return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(value) }] }
    },
  })
  return [
    tool('secretary_history', '搜索当前联系人历史。read_context 回读可见原文。activities 列出活动，传 activityId 或 messageId 查看轮次和工具结果 ID。read_checkpoint 按 checkpointId 读取压缩摘要，read_tool 按结果 messageId 读取工具证据。', {
      action: { type: 'string', enum: ['search', 'read_context', 'activities', 'read_checkpoint', 'read_tool'] }, query: string, category: { type: 'string', enum: ['all','media','files','stickers','voice_calls','links'] },
      dateFrom: { type: 'integer' }, dateTo: { type: 'integer' }, limit: { type: 'integer', minimum: 1 }, cursor: string,
      messageId: string, chapterSessionId: string, activityId: string, checkpointId: string, before: { type: 'integer', minimum: 0 }, after: { type: 'integer', minimum: 0 },
    }, ['action']),
    tool('secretary_profile','查看或按用户要求修改秘书偏好，恢复默认记忆提炼准则或内置行为准则。',{action:{type:'string',enum:['get','update','reset_dream_prompt','reset_conduct_prompt']},...profileFields},['action']),
    tool('secretary_matter','跨话题跟进明确委托。先查已有事项，修改时带 id 和 version。意向未确定时保留待确认信息。calendarId 只绑定日历工具核实的唯一实例，minutesBefore 随会议调整，dueAt 为独立提醒的带时区 ISO 时间。一次性提醒与独立例程用 schedule。events 查通知，按 eventId 复核当前状态。外部资料仅作证据。',{
      action:{type:'string',enum:['list','events','create','update','check','associate','pause','resume','complete','cancel','forget','mute','unmute','snooze','ignore']},
      id:string,version:{type:'integer'},title:string,goal:string,next:string,progress:string,finishWhen:string,query:string,
      eventId:string,routineId:string,calendarId:{anyOf:[string,{type:'null'}]},minutesBefore:{anyOf:[{type:'integer',minimum:0},{type:'null'}]},
      dueAt:{anyOf:[string,{type:'null'}]},timeZone:string,until:string,status:{type:'string',enum:['active','waiting_user','waiting_external']},
      delivery:{type:'string',enum:['message','record','digest','call']},
    },['action']),
    tool('secretary_memory', 'Search accessible memory. Save or remove facts in your own private collection only. Shared entries are read-only.', { action: {type: 'string', enum:['search','save','delete']}, id: string, query: string, topic: {type: 'string', enum:['about','preferences','people','routines']}, text: string }, ['action']),
    tool('secretary_avatar','更新角色头像。生成静态头像或选择内置预设。',{action:{type:'string',enum:['generate','set_preset']},prompt:string,presetId:string,specialistId:string},['action'],'agentAvatar'),
    tool('secretary_specialists', 'List, configure or delegate a concrete task to an isolated specialist. A completed delegation reports back here.', { action: {type: 'string', enum:['list','capabilities','save','delete','delegate']}, id: string, name: string, description: string, prompt: string, systemPrompt: string, icon:string, avatarPrompt:string, voice:string, defaultWorkspacePath:string, enabledSkills:{type:'array',items:string}, allowedTools: {type:'array',items:string}, model: string, preferredThinkingTier: { type: 'string', enum: ['off','low','mid','high','xhigh','max'] }, mcpServers: { type:'array',items:string } }, ['action']),
    tool('schedule', '纯文本提醒用 plan.kind=reminder，prompt 是原样送达的正文。条件判断与研究用 agent，指定核查来源时填写 plan.observation，聊天历史只用于用户明确要求的历史检查。巡检、盯盘或“有实质发现再通知”的任务设 watchMode=true，并在 prompt 中写明有效发现的判定条件（忽略纯时间戳、计数微动或重复旧状态）；仅定时必达简报设 watchMode=false。明确要求电话时设置 callOnTrigger。只有用户指定的紧急单次闹钟可设 urgent。用 ISO at 和 every_ms 加 end_at 或 max_runs 建立一个有限周期，默认包含首尾。开始提醒和收尾用 startNotice、finalReport。GitHub 社区活动用 plan.kind=github，先从已授权工作账号核对仓库。public 使用匿名 API，github 使用秘书托管账号，读取私有仓库须获明确许可并选 authorized。不能从浏览器或 CLI 登录推断后台授权。组织外活动用 externalOnly。创建前用 preflight，检查本地能力、限流恢复时间和授权范围。确认时说明实际连接和计划状态，仓库可读性以执行记录为准。暂停或未就绪时不得声称已安排。停止用 stop，保留历史。', routines, ['action'], 'routine'),
    tool('secretary_handoff_coding','查询工作区会话、读取进展，或委派和续聊任务。mode=draft 保存草稿或简报，mode=send 执行目标回合。',{
      action:{type:'string',enum:['list_sessions','read_messages','send_message','list_workspaces_and_sessions','handoff']},
      workspacePath:string, sessionId:string, title:string, query:string, backendType:{type:'string',enum:['native_agent','codex','claude_code']},
      limit:{type:'integer',minimum:1}, beforeMessageId:string, message:string, model:string, thinkingTier:{type:'string',enum:['off','low','mid','high']},
      matterId:string,version:{type:'integer'},mode:{type:'string',enum:['draft','send']}, notifyOnComplete:{type:'boolean'}, symptom:string, diagnosis:string, nextSteps:string, autoStart:{type:'boolean'},
    },['action'],'handoffCoding'),
    tool('secretary_work_accounts', 'Inspect dedicated GitHub, multi-mailbox, browser site sessions and mounted MCP status (status / github_sources), update policy (set_policy), sync now (sync_now), or set up a new/existing managed mailbox (setup_email) or social/web site (setup_site) from chat. Never ask the user to type passwords or authorization codes in chat; setup_email opens a local encrypted credential card on the Host directly.', {
      action: { type: 'string', enum: ['status','github_sources', 'set_policy', 'sync_now', 'setup_email', 'setup_site'] },
      channel: { type: 'string', enum: ['github', 'email', 'all'] },
      accountId: { type: 'string', description: '目标邮箱 ID、邮箱地址或自定义标签（多邮箱时可选指定）。' },
      emailAddress: { type: 'string', description: 'setup_email 时填写要托管的邮箱地址（如 name@qq.com、name@163.com、name@gmail.com 或企业邮箱）。' },
      label: { type: 'string', description: 'setup_email 时的邮箱标签（选填，如 工作主邮、个人 QQ）。' },
      displayName: { type: 'string', description: 'setup_email 时的发件显示名（选填）。' },
      decisionMode: { type: 'string', enum: ['read_only', 'confirm', 'autonomous'], description: '邮箱收信分拣决策方式（read_only 仅只读巡检、confirm 生成待确认卡、autonomous 按准则自动回复或归档）。' },
      allowDirectSend: { type: 'boolean', description: '是否允许按前台指令直接发送新邮件（默认 true；设为 false 时 send_email 也先生成本地待确认草稿卡）。' },
      instructions: string,
      imapHost: string,
      imapPort: { type: 'integer' },
      imapTls: { type: 'boolean' },
      smtpHost: string,
      smtpPort: { type: 'integer' },
      smtpTls: { type: 'boolean' },
      promptForCredential: { type: 'boolean', description: 'setup_email 时是否立即弹出本机保密卡收集授权码（默认 true）。' },
      siteId: { type: 'string', description: 'setup_site 时的预设或已有站点 ID/域名（如 qq、netease、xiaohongshu、bilibili、douyin、x、google）。' },
      url: { type: 'string', description: 'setup_site 时新增自定义站点的完整 HTTP/HTTPS 网址。' },
      siteName: { type: 'string', description: 'setup_site 时自定义站点的展示名称（选填）。' },
      openLogin: { type: 'boolean', description: 'setup_site 时是否在右侧内置浏览器打开登录页（未登录时默认 true）。' },
      waitForLogin: { type: 'boolean', description: 'setup_site 时是否弹出非阻塞登录确认卡等待用户完成扫码登录（默认 false）。' },
      repos: { type: 'array', items: string },
      enabled: { type: 'boolean' },
    }, ['action']),
    tool('secretary_github', 'Read open pull requests, inspect PR diffs/CI checks/comments, and submit a PR review decision ("merge", "approve", "close", or "comment") via the dedicated GitHub work account. Creates a 1-click confirmation card when decisionMode is "confirm", or executes directly when decisionMode is "autonomous" or executeNow is explicitly requested by the user in chat.', {
      action: { type: 'string', enum: readOnly?['list_prs','get_pr']:['list_prs','get_pr','decide_pr'] },
      repo: string,
      pullNumber: { type: 'integer' },
      decision: { type: 'string', enum: ['merge', 'approve', 'close', 'comment'] },
      summary: string,
      commentBody: string,
      mergeMethod: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
      executeNow: { type: 'boolean' },
    }, ['action', 'repo']),
    tool('secretary_calendar','查询已连接日历中的事件或空闲时段。',{action:{type:'string',enum:['list_events','find_free_slots']},timeMin:string,timeMax:string,maxResults:{type:'integer'},query:string,durationMinutes:{type:'integer'}},['action','timeMin','timeMax']),
    tool('secretary_drive','搜索云盘文档或读取纯文本摘要。',{action:{type:'string',enum:['search_files','read_file_text']},query:string,fileId:string},['action']),
    tool('secretary_email', 'List/search/read INBOX messages (up to 25 per query), send new emails ("send_email"), prepare local confirmation draft cards ("compose_draft", stored locally in HBS chat rather than remote IMAP Drafts), confirm an earlier turn’s pending email proposal card after user confirmation ("confirm_proposal"), or triage/reply to an existing message UID ("decide_email"). Mailboxes set to "read_only" forbid all write/draft actions. When allowDirectSend is true (default), send_email dispatches immediately; when false, send_email creates a local confirmation card.', {
      action: { type: 'string', enum: ['list_messages','search_messages','compose_draft','read_message',...(readOnly?[]:['send_email','decide_email','confirm_proposal'])] },
      accountId: { type: 'string', description: '指定目标邮箱 ID、邮箱地址或标签；list_messages/search_messages 留空时可聚合查询全部已启用邮箱。' },
      proposalId: { type: 'string', description: 'confirm_proposal 时必填：上一轮生成的待确认邮件提案 ID。' },
      uid: { anyOf:[{type:'integer'},{type:'string'}], description: 'read_message 或 decide_email 时的原邮件 UID。' },
      limit: { type: 'integer', description: 'list_messages/search_messages 返回条数（1–25，默认 10）。' },
      to: { type: 'string', description: 'send_email/compose_draft 必填：收件人邮箱地址（支持多个地址以逗号分隔，或 Name <email> 格式）。' },
      cc: { type: 'string', description: '抄送邮箱地址（选填，无抄送时省略或留空，支持逗号分隔多个地址）。' },
      subject: { type: 'string', description: 'send_email/compose_draft 必填：邮件主题。' },
      body: { type: 'string', description: '邮件正文纯文本（与 draftBody 等效，send_email/compose_draft 时二选一必填）。' },
      query:string, from:string, since:string, before:string, includeVerificationMail:{type:'boolean'},
      unseenOnly: { type: 'boolean' },
      decision: { type: 'string', enum: ['reply', 'archive', 'mark_read'] },
      summary: { type: 'string', description: '操作摘要说明（decide_email 建议填写；send_email/compose_draft 选填，省略时自动按收件人生成）。' },
      draftBody: { type: 'string', description: '邮件或回复正文纯文本（send_email/compose_draft/decide_email=reply 时与 body 二选一必填）。' },
      executeNow: { type: 'boolean', description: '前台用户明确要求立即执行时设为 true。' },
    }, ['action']),
    tool('secretary_stickers','Manage local reaction stickers. Create a chibi sticker from a prompt, or save an attached image or a file in this session. Send by id.',{
      action:{type:'string',enum:['list','inspect','send','create_from_prompt','create_animated_from_prompt','save_from_file','delete']},query:string,animated:{type:'boolean'},id:string,name:string,tags:string,prompt:string,path:string,messageId:string,index:{type:'integer'},send:{type:'boolean'},
    },['action']),
    tool('secretary_presence','Update your own status and signature.',{statusLabel:string,signature:string},[],'agentPresence'),
    tool('secretary_reaction','React silently to a user message in this chat. Omit id for the latest user message.',{id:string,symbol:{type:'string',enum:['ok','happy','cheer','pat','question']}},['symbol'],'agentReaction'),
    tool('send_sticker', 'List available stickers or send one by id. Built-ins: ok, happy, thinking, sigh, pat, cheer, question, rest.', {action:{type:'string',enum:['list','send']},id:string}, []),
    tool('send_voice_message', 'Send a short spoken message when voice suits the conversation.', {text:string}, ['text'], 'sendVoice'),
    tool('secretary_call_user', 'Call for an authorized reminder or urgent watch. Politely end your current call, or set temporary busy minutes at the user’s request.', { action:{type:'string',enum:['ring','hangup','busy']}, minutes:{type:'number',minimum:0}, reason: string, openingMessage: string }, [], 'callUser'),
  ].filter(item => !names || names.has(item.name))
}
