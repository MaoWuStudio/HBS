// SPDX-License-Identifier: MPL-2.0
import { animatedSecretarySticker,fitGeneratedSticker } from '../secretary-sticker-image'
import { app, BrowserWindow, nativeImage, protocol, screen } from 'electron'
import { installHostPagePermissions,createHostPinnedAppLocation } from '../../../ipc/runtime/host-pinned-app-trust'
import { readFile,writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { SecretaryDesktopCallWindow } from '../../../main/secretary-desktop-call'
import { PluginUiResources } from '../../extensions/plugin-ui-resources'
import { readDesktopCall } from '@shared/secretary/secretaryDesktopCall'
import { showSecretaryIncomingWindow } from '../../../main/secretary-incoming-window'
import { verifyRichSecretary, verifySecretaryDeliverables } from './secretary-rich.fixture'
import { pathToFileURL } from 'node:url'

const [, , directory, uiRoot] = process.argv
app.setPath('userData', path.join(directory, 'profile'))
app.commandLine.appendSwitch('mute-audio')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
protocol.registerSchemesAsPrivileged([{ scheme: 'hbs-extension', privileges: { standard: true, secure: true, corsEnabled: true, supportFetchAPI: true } }])
async function verify() {
  await app.whenReady()
  app.on('window-all-closed',()=>{ /* The fixture opens multiple isolated surfaces in succession. */ })
  const source=nativeImage.createFromBitmap(Buffer.alloc(32,128),{width:4,height:2})
  assert.deepEqual(nativeImage.createFromBuffer(fitGeneratedSticker(source.toDataURL())).getSize(),{width:256,height:256})
  const pixels=Buffer.from([0,0,255,255, 0,255,0,255, 255,0,0,255, 255,255,255,255])
  const gif=animatedSecretarySticker(nativeImage.createFromBitmap(pixels,{width:2,height:2}).toDataURL())
  assert.equal(gif.toString('ascii',0,6),'GIF89a')
  await writeFile(path.join(directory,'frames.gif'),gif)
  const controls = ['controls', 'follow'].includes(process.argv[4]) ? new PluginUiResources(path.join(directory, 'plugin-ui')) : null
  protocol.handle('hbs-extension', async request => {
    const resource = new URL(request.url).pathname.slice(1)
    if (resource.startsWith('__hbs-ui/')) return await controls?.read('/' + resource, false) ?? new Response(null, { status: 404 })
    const ext = path.extname(resource)
    const mime: Record<string,string> = { '.html':'text/html', '.css':'text/css', '.mjs':'text/javascript', '.svg':'image/svg+xml', '.woff2':'font/woff2', '.woff':'font/woff', '.ttf':'font/ttf' }
    if (!Object.hasOwn(mime,ext) || !/^[a-z0-9._/-]+$/iu.test(resource) || resource.includes('..')) return new Response(null,{status:404})
    const binary = ext === '.woff2' || ext === '.woff' || ext === '.ttf'
    const body = binary ? new Uint8Array(await readFile(path.join(uiRoot, resource))) : await readFile(path.join(uiRoot, resource), 'utf8')
    return new Response(body, { headers: { 'content-type': binary ? mime[ext] : mime[ext] + ';charset=utf-8', 'access-control-allow-origin': '*' } })
  })
  const win = new BrowserWindow({ show:false,width:1260,height:800,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false} })
  const snapshot = { sleepNoticePending:true, proactiveResearch:{enabled:false,pollIntervalSec:300,sources:{email:{enabled:true,status:'ok',lastCheckedAt:1200},github:{enabled:true,status:'unavailable',lastError:'登录态失效'},calendar:{enabled:true,status:'idle'}},mutedMatterCount:1}, autostart:false, activitiesTotal:1, defaultDreamPrompt:'默认提炼准则：只保留长期事实与偏好。', dreamPrompt:'默认提炼准则：只保留长期事实与偏好。', dream:{running:false,lastAt:0,rounds:3,history:[]}, profile:{activityIdleMinutes:null,activityDefaultMinutes:30,recentActivityCount:6,recentMessageCount:12,historyTokenBudget:4096,replyHabit:'lively',nickname:'阿青',avatar:'preset:frog',defaultWorkspacePath:null,autoDreamEnabled:true},chiefTools:['view_image','file_read','web_search'],workspaces:[{id:'ws-default',name:'默认空间',path:'E:/DefaultSpace',isBuiltinDefault:true},{id:'ws-proj',name:'Project',path:'E:/Project'}],resolvedDefaultWorkspacePath:'E:/DefaultSpace',memory:[{id:'mem-1',topic:'preferences',text:'**重要偏好**：回复使用简洁列表。'}],models:[{id:'api_a::m',name:'Chat',channel:'A',supportedTiers:['off','low']}],defaultModel:'api_a::m',specialists:[{id:'web',name:'小蓝',description:'浏览网页'}],chapters:[{id:'old',title:'第一篇章',updatedAt:100}],routines:[],activities:[{id:'activity',title:'已核对行程',text:'已完成',at:100,unread:true}],contributions:[],tray:true,browser:true,desktop:false,device:'Test PC',lastActive:1234 }
  const wave=Buffer.alloc(44+96000)
  wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);wave.writeUInt32LE(16,16)
  wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(16000,24);wave.writeUInt32LE(32000,28)
  wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(96000,40)
  const shell = `<style>*{margin:0}iframe{width:100vw;height:100vh;border:0}</style><iframe sandbox="allow-scripts allow-forms"></iframe><script>
    const frame=document.querySelector('iframe'), snap=${JSON.stringify(snapshot)};
    const threads=['chief','web'].map((id,i)=>({id,sessionId:id,kind:i?'specialist':'chief',name:i?'小蓝':'阿青',avatar:i?'preset:blue':'preset:frog',updatedAt:1234,unreadCount:0,lastMessagePreview:'',busy:false}));
    const chats={chief:[{id:'hello',role:'assistant',text:'你好',at:1234}],web:[]};
    const archive={id:'old-msg',sessionId:'old',at:100,role:'assistant',text:'存档计划'};
    let browserSitesList=[{id:'github',name:'GitHub',url:'https://github.com/login',loginUrl:'https://github.com/login',domain:'github.com',hasSessionCookies:true},{id:'douyin',name:'抖音创作者中心',url:'https://creator.douyin.com/',loginUrl:'https://creator.douyin.com/',domain:'douyin.com',hasSessionCookies:false,companionTabAvailable:true}];
    let lifecycleItems=[{sessionId:'old',title:'第一篇章',contactName:'阿青',contactKind:'chief',contactSlot:'chief',state:'archived',updatedAt:100,archivedAt:100,trashedAt:null,messageCount:2,lastPreview:'存档计划',canRestoreContact:false}];
    const push=(value)=>frame.contentWindow.postMessage({channel:'hbs:workbench-changed',capability:'assistantHubV1',value},'*');
    window.addEventListener('message',({source,data})=>{
      if(source===frame.contentWindow && data?.type==='browser:overlay'){(window.overlayEvents??=[]).push(Boolean(data.active));return}
      if(source===frame.contentWindow && data?.type==='file-leases:drop-target'){(window.dropTargetEvents??=[]).push(Boolean(data.active));return}
      if(source!==frame.contentWindow || data.channel!=='hbs:app')return;
      if(data.type==='rich-content:render' && window.renderBlockRequest) return window.renderBlockRequest(source,data);
      if(data.type==='browser:request' && window.relayActivity && ['getState','getActivityFrame','controlActivity'].includes(data.request?.method)) return window.relayActivity(data);
      const {method,input}=data.request??{}; let value=null; let errorMessage=null;
      if(data.type==='prediction:suggest' && window.pauseSuggestion) {
        window.samples=(window.samples??0)+1
        window.resumePrediction=()=>source.postMessage({channel:'hbs:app-result',requestId:data.requestId,
          result:{ok:true,value:{predictionRequestId:data.request.predictionRequestId,candidates:['核对一下。'.repeat(80),'再看下一项。']}}},'*')
        return
      }
      if(window.relayFollow && ['followUp','discovery','deleteLifecycleSession'].includes(method)) return window.relayFollow(data);
      if(data.type==='assistant-hub:copy'){window.lastCopied=data.text;value=null}
      if(data.type==='assistant-hub:dictate'&&data.action==='stop')value='先别提交'
      if(data.type==='ui:confirm'){window.lastDecision=data;value=!!window.accept}
      if(data.type==='ui:notify'){window.notice=data.message}
      if(data.type==='connections:list'){value={connections:[{connectionId:'mcp:linear',provider:'mcp',label:'Linear MCP',status:'connected',capabilities:[],scopes:[]}]}}
      if(data.type==='workbench:action'){window.lastWorkbenchAction=data.action;value={ok:true}}
      if(data.type==='file-leases:pick'){window.fileLeasePickCalls=(window.fileLeasePickCalls??0)+1;value=[{leaseId:'lease-clip-1',name:'clip-big.mp4',size:26214400,mtimeMs:1700000000000,mimeType:'video/mp4',streamUrl:'hbs-extension://fixture/__file-lease/lease-clip-1'}]}
      if(data.type==='file-leases:revoke'){(window.revokedLeases??=[]).push(data.leaseId);value=null}
      if(method==='resolveFileReferences'){window.lastFileResolve=input;value=(input.candidates??[]).map(c=>c==='src/app.ts'?{candidate:c,resolved:true,displayName:'app.ts',displayPath:'E:/DefaultSpace/src/app.ts',mimeType:'text/plain',byteLength:512,kind:'file',revision:'rev-1'}:{candidate:c,resolved:false})}
      if(method==='actOnFileReference'){window.lastFileAct=input;value=input.action==='preview'?{url:'hbs-media://local/app-ts',name:'app.ts',mimeType:'text/plain',byteLength:512,startLine:input.startLine,endLine:input.endLine}:{ok:true}}
      if(method==='skillShortcuts')value={shortcuts:[{name:'秘书',command:'/skill @system/extension:hbs.secretary:secretary '}]}
      if(method==='capabilityChoices')value={toolGroups:[{name:'联网检索与受控浏览器',description:'检索公开信息',tools:[{id:'web_search',name:'网页搜索',description:'检索网页'}]},{name:'技能、插件与系统配置',description:'管理技能、插件与偏好设置',tools:[{id:'secretary_profile',name:'助手偏好自配置',description:'调整偏好'}]}],tools:['web_search','secretary_profile'],mcpServers:[{id:'news',name:'News'}],skills:[{id:'word',scope:'system',name:'Word 文档',description:'制作 Word',category:'office'}],workspaces:snap.workspaces,resolvedDefaultWorkspacePath:snap.resolvedDefaultWorkspacePath};
      if(method==='updateProfile'){window.updatedProfile={...(window.updatedProfile??{}),...input};Object.assign(snap.profile,input);if(input.proactiveResearch)snap.proactiveResearch={...snap.proactiveResearch,...input.proactiveResearch,sources:{...snap.proactiveResearch.sources,...input.proactiveResearch.sources}};if('dreamPrompt' in input)snap.dreamPrompt=String(input.dreamPrompt||'').trim()||snap.defaultDreamPrompt}
      if(method==='intentSuggestions'){value={items:[{intentId:'mail-important',source:'email',title:'帮我留意需要处理的邮件',checkedScope:'最近 20 封未读邮件',boundary:'只读预览，不代发不删信'}]}}
      if(method==='dryRunIntent'){window.lastDryRun=input;value={status:'verified',checkedScope:'最近 20 封未读邮件',totalSampled:12,wouldNotify:[{title:'合同签署截止提醒',summary:'周五前需确认',why:'临近截止日'}],skipped:{count:11,categories:['促销推广','登录通知']}}}
      if(method==='proactiveFeedback'){window.lastProactiveFeedback=input;if(input.action==='list_muted')value={items:[{matterKey:'m-aws',label:'AWS 账单通知',sourceId:'email'}]};else{if(input.action==='unmute_matter')snap.proactiveResearch.mutedMatterCount=0;value={ok:true}}}
      if(method==='acknowledgeSleepNotice'){window.ackedSleepNotice=true;snap.sleepNoticePending=false;value={ok:true}}
      if(method==='setDevice'){window.lastDeviceCall=input;if(input.device==='diagnostics')snap.profile.diagnosticsEnabled=input.enabled;else snap[input.device]=input.enabled}
      if(method==='learning'){
        const policy = {schedule:'daily',minimum:5,time:'03:00',timeZone:'',model:'',localOnly:false,prompt:'',chat:true,prediction:false,preferences:true,facts:true,modules:true,mountNew:false,skills:true}
        if(input.action==='configure')window.learningSaved=input
        value={role:input.role,roles:[{id:'chief',name:'阿青'},{id:'specialist:web',name:'小蓝'}],revision:1,policy,entries:[],history:[],defaults:{model:'',localOnly:false,revision:0},
          route:{source:'task',available:true,models:[{id:'api_a::m',local:true}]},allowed:true,prediction:true,automatic:true,rounds:1}
      }
      if(method==='followUp' && input.action==='list')value={matters:[],events:[{id:'timeline-item',source:'mail',title:'跟进通知详情',body:'来信已收到',at:1400,state:'sent',matterIds:[]}]};
      if(method==='context'){
        window.lastContext=input;
        if(input.action==='requests')value={kind:'requests',rows:[{id:'first',activity:'day',turn:'turn',reason:'append',routeChanged:0,model:'Actual',at:1200,status:'completed',usage:{inputTokens:100,cachedInputTokens:60,outputTokens:6,final:true}}]};
        if(input.action==='request')value={kind:'request',request:input.requestId,at:1200,activity:'day',turn:'turn',sessionId:input.sessionId,purpose:'answer',
          facts:{model:'Actual',start:'initial',route:{provider:'test'},systemVersion:'hash'},
          index:{systemTokens:182,messageTokens:1800},parts:{system:'past-system',declarations:[],segments:[{title:'协作与进度沟通',source:'buildNarrationGuidance',placement:'policy-system',cacheAffinity:'policy',version:'c43b6b886f9d3edd7c70f6d65dfa6478bdee27eda637bac9ccc8de9b33be8168',tokens:182,body:'narration-body'}],messages:[{role:'user',parts:[{type:'text',version:'57a3b898bf603a8e3a6e13f77ade2eca653d81b5d052a70c4f4c0a7541a3387c',tokens:1400}]},...Array.from({length:19},(_,idx)=>({role:idx%2?'user':'assistant',parts:[{type:'text',body:'msg-'+idx,tokens:20}]}))]}};
        if(input.action==='preview')value={kind:'preview',reason:'append',provider:'test',model:'Next',duration:{minutes:30},sessionId:input.sessionId,
          historyPolicy:{activities:6,messages:12,budget:4096},segments:[{title:'规则',body:'preview-only',version:'x'.repeat(100)}],
          compaction:{mode:'host_summary',enabled:true,instruction:'compress'},approval:{systemPrompt:'review',tools:[]}};
        const activity={activityId:'day',startedAt:1000,lastActivityAt:1800,checkpoints:['a','b','c']};
        if(input.action==='activities')value={kind:'activities',activities:[{...activity,turns:1}]};
        if(input.action==='activity')value={kind:'activity',...activity,checkpointIndex:activity.checkpoints.map((id,i)=>({
          checkpointId:id,from:1,to:(i+1)*4,before:8000,after:600,at:1100+i,
        })),totalTurns:1,turns:[{turnId:'turn',inputId:'hello',startedAt:1100,status:'completed',
          outputs:[{messageId:'result',at:1200,result:{callId:'call',toolName:'web_fetch'}}]}]};
        if(input.action==='checkpoint')value={kind:'checkpoint',chapterSessionId:input.sessionId,activityId:'day',at:1101,checkpointId:input.checkpointId,
          summary:['summary-'+input.checkpointId+' '+ 'x'.repeat(240)],firstMessageId:'hello',lastMessageId:'last',nextMessageId:'after',from:1,to:8,
          estimatedTokensBefore:8000,estimatedTokensAfter:600};
        if(input.action==='turn')value={kind:'turn',messages:[{id:input.messageId,role:'user',text:'original-'+input.messageId,at:1234}]};
        if(input.action==='tool')value={kind:'tool',messageId:input.messageId,at:1300,toolName:'web_fetch',callId:'call',argumentsText:'{}',content:[{text:'saved-result'}]};
        if(input.action==='background')value={kind:'background',tasks:[],operations:Array.from({length:15},(_,idx)=>({id:'op-'+idx,at:1500+idx,kind:'operation',operation:'prediction_plugin',trigger:'plugin_event',status:'cancelled',provider:'test',model:'Chat',requests:1,estimatedInputTokens:476})),delegations:[],accounts:[],research:[],
          followUps:[{id:'timeline-item',source:'mail',at:1400,state:'sent',matters:0}]};
      }
      if(method==='memory'){
        const shared=window.fixtureShared??=false;
        if(input.action==='inspect')value={ok:true,role:input.role,roles:[{id:'chief',name:'阿青',kind:'role'},{id:'specialist:web',name:'小蓝',kind:'role'}],
          fields:{name:'测试用户'},policy:{mode:'mixed',profile:true,budget:3000},selection:{tokens:0,budget:3000,selected:[],excluded:[]},
          collections:[{id:'personal',title:'个人记忆',personal:true,entries:[{id:'a',text:'共享示例',version:1,topic:'about',updatedAt:1}],grants:shared?[{role:'specialist:web',entry:'a'}]:[]}]};
        if(input.action==='share'){window.fixtureShared=input.enabled;window.lastMemoryGrant=input;value={ok:true}}
      }
      if(method==='saveMemory'){window.savedMemory=input;const idx=snap.memory.findIndex(x=>x.id===input.id);if(idx>=0)snap.memory[idx]={id:input.id,topic:input.topic,text:input.text};else snap.memory.push({id:input.id,topic:input.topic,text:input.text});value={ok:true}}
      if(method==='newTopic'){threads.push({id:'topic-1',sessionId:'topic-1',kind:'topic',name:input.name||'专项会话',avatar:'preset:bean',updatedAt:1235,unreadCount:0,lastMessagePreview:'',busy:false});chats['topic-1']=[];value={sessionId:'topic-1'}}
      if(method==='saveTopicConfig'){window.savedTopicConfig=input;const target=threads.find(x=>x.sessionId===input.sessionId);if(target)target.config={...input}}
      if(method==='contactAction'){if(input.action==='remove'){const idx=threads.findIndex(x=>x.sessionId===input.sessionId);if(idx>=0){const [removed]=threads.splice(idx,1);lifecycleItems.unshift({sessionId:removed.sessionId,title:removed.name,contactName:removed.name,contactKind:'topic',contactSlot:'topic:'+removed.sessionId,state:'trashed',updatedAt:Date.now(),archivedAt:null,trashedAt:Date.now(),messageCount:0,lastPreview:'',canRestoreContact:true});push({changed:true})}}}
      if(method==='deleteSpecialist'){window.deletedSpecialist=input.id;snap.specialists=snap.specialists.filter(x=>x.id!==input.id);const idx=threads.findIndex(x=>x.id===input.id||x.sessionId===input.id);if(idx>=0){const [removed]=threads.splice(idx,1);lifecycleItems.unshift({sessionId:removed.sessionId,title:removed.name,contactName:removed.name,contactKind:'specialist',contactSlot:'specialist:'+input.id,state:'trashed',updatedAt:Date.now(),archivedAt:null,trashedAt:Date.now(),messageCount:1,lastPreview:'小蓝记录',canRestoreContact:false});push({changed:true})}value={ok:true,id:input.id}}
      if(method==='resetSpecialist'){value={sessionId:input.id}}
      if(method==='chapters'){value=input?.sessionId==='web'?[{id:'web-old',title:'小蓝旧篇章',updatedAt:90}]:snap.chapters}
      if(method==='listLifecycleSessions'){const f=input?.filter??'all',q=(input?.query??'').toLowerCase();value={items:lifecycleItems.filter(it=>(f==='all'||it.state===f)&&(!q||(it.contactName+it.title).toLowerCase().includes(q)))}}
      if(method==='restoreLifecycleSession'){window.restoredLifecycle=input.sessionId;const target=lifecycleItems.find(x=>x.sessionId===input.sessionId);if(target){target.state='archived';target.trashedAt=null;if(target.canRestoreContact){lifecycleItems=lifecycleItems.filter(x=>x.sessionId!==input.sessionId);threads.push({id:target.sessionId,sessionId:target.sessionId,kind:target.contactKind,name:target.contactName,avatar:'preset:bean',updatedAt:Date.now(),unreadCount:0,lastMessagePreview:'',busy:false})}}value={ok:true}}
      if(method==='deleteLifecycleSession'){window.deletedLifecycle=input.sessionId;lifecycleItems=lifecycleItems.filter(x=>x.sessionId!==input.sessionId);value={ok:true}}
      if(method==='emptyLifecycleTrash'){lifecycleItems=lifecycleItems.filter(x=>x.state!=='trashed');value={ok:true}}
      if(method==='browserCompanion'){window.browserCompanionCalls=(window.browserCompanionCalls??[]);window.browserCompanionCalls.push(input);window.lastBrowserCompanionCall=input;const base=window.companionFixtureState??{extensionId:'jojboemgiaciopjhfckcifdkmlbifpac',extensionDir:'E:/CompanionExt',browserDetected:{chrome:true,edge:true},registrations:{chrome:'missing',edge:'registered'},profiles:[{profileId:'p1',profileName:'Chrome · 12345678',browser:'chrome',allowNewTabs:false,tabs:[{target:{engine:'companion',profileId:'p1',tabId:'7'},browser:'chrome',profileName:'Chrome · 12345678',url:'https://creator.douyin.com/',title:'抖音创作者中心',active:true,windowId:1,managed:false,documentRevision:1,phase:'waiting'}]}]};value={...base,registrations:{...base.registrations,chrome:input?.action==='install_host'?'registered':base.registrations.chrome}}}
      if(method==='browserSites'){window.lastBrowserSiteCall=input;if(input.action==='list')value={items:browserSitesList};else if(input.action==='inspect_import_sources')value={sources:[{id:'chrome-default',browser:'chrome',profileName:'Default',requiresElevationForAppBound:true}],inspection:{cookies:{status:'ready',importable:18,appBound:4}}};else if(input.action==='clear_site'){browserSitesList=browserSitesList.map(s=>s.id===input.id?{...s,hasSessionCookies:false}:s);value={ok:true}}else if(input.action==='add_custom'){browserSitesList.push({id:'custom-1',name:input.name||'自定义站',url:input.url,loginUrl:input.url,domain:'example.org',hasSessionCookies:false,custom:true});value={ok:true,id:'custom-1'}}else if(input.action==='remove_custom'){browserSitesList=browserSitesList.filter(s=>s.id!==input.id);value={ok:true}}else value={ok:true}}
      if(method==='listActivities'){value={items:[],next:null}}
      if(method==='clearActivities'){snap.activities=snap.activities.filter(x=>input.mode==='read'?x.unread:false);snap.activitiesTotal=snap.activities.length;value={ok:true}}
      if(method==='searchHistory')value={results:[archive],cursor:null};
      if(method==='openChapter')value={sessionId:input.id};
      if(method==='socialMessage')window.social=input;
      if(method==='snapshot'){window.snapshotCalls=(window.snapshotCalls??0)+1;value=snap}
      if(method==='listThreads')value=threads;
      if(method==='conversationModels'){
        const routes=window.assistantRoutes??={};
        const key=input.kind+':'+(input.id??'');
        const row=routes[key]??={};
        if(input.change)row[input.change.task]=input.change.selection;
        const data=task=>{
          const parent=(input.kind==='default'?null:routes['default:']?.[task])||'session';
          const selection=row[task]??'parent',next=selection==='parent'?parent:selection;
          return {selection,parent,effective:next==='inherit'?'api_a::m':next,localOnly:false}
        }
        value={ok:true,rows:{prediction:data('prediction'),compaction:data('compaction')},auxiliary:'api_a::m',localModels:[]}
      }
      if(method==='readMessages'){if(input.sessionId==='old'){value={sessionId:'old',messages:input.before?[archive]:[{id:'later',text:'尾页',role:'user',at:130}],revision:0,before:input.before?null:'later',hasEarlier:!input.before}}else if(!threads.some(x=>x.sessionId===input.sessionId)&&input.sessionId!=='web-old'){errorMessage='此联系人不可用。'}else{value={sessionId:input.sessionId,messages:chats[input.sessionId]??[],revision:window.streamRevision??0,before:null,hasEarlier:false}}}
      if(method==='sendMessage'){window.sent=input;chats[input.sessionId].push({id:input.requestId+':input',role:'user',text:input.text,at:Date.now()});value={requestId:input.requestId}}
      if(method==='updateContact'){window.saved=input;Object.assign(threads.find(x=>x.sessionId===input.sessionId),{name:input.name,avatar:input.avatar})}
      if(method==='media' && input.id==='voice')value='data:audio/wav;base64,'+${JSON.stringify(wave.toString('base64'))};
      if(method==='media' && input.id==='vid-msg')value={url:'data:video/mp4;base64,AAAA',posterUrl:window.imageData,name:'demo.mp4',mimeType:'video/mp4'};
      if(method==='media' && input.id==='delivery')value={url:input.index===0?window.deliveryVideo:'data:audio/wav;base64,'+${JSON.stringify(wave.toString('base64'))}};
      if(method==='played')window.played=input.id;
      if(method==='callDetails')value={audio:{url:'data:audio/wav;base64,'+${JSON.stringify(wave.toString('base64'))}},durationMs:78000,
        spans:[{role:'assistant',turnIndex:2,startMs:1000,endMs:2200,peaks:[2,50,98]}],
        transcript:input.id==='miss'?[]:[
          {role:'assistant',turnIndex:2,text:'明天见。',spanIndex:0,startMs:1000,endMs:2200},
          {role:'assistant',turnIndex:3,text:'路上小心。',timestamp:2300},
          {role:'user',turnIndex:4,text:'谢谢。',timestamp:2400},
          {role:'user',turnIndex:5,text:'稍后再联系。',timestamp:302400}
        ]};
      if(method==='readCallLine'){window.readLine=input.index;value='data:audio/wav;base64,'+${JSON.stringify(wave.toString('base64'))}}
      if(method==='dream'){snap.dream={running:false,lastAt:Date.now(),rounds:0,history:[{at:Date.now(),added:0,updated:0,removed:0}]};value={started:true}}
      if(method==='saveSpecialist'){window.specialist=input;const idx=snap.specialists.findIndex(x=>x.id===input.id);if(idx>=0)snap.specialists[idx]={...snap.specialists[idx],...input};else {snap.specialists.push(input);threads.push({id:input.id,sessionId:input.id,kind:'specialist',name:input.name,avatar:input.icon||'preset:bot',updatedAt:Date.now(),unreadCount:0,lastMessagePreview:'',busy:false});chats[input.id]=[]}}
      if(method==='openBrowser'){window.openedBrowser=input;value={tabId:'controlled',url:input.url??null}}
      if(method==='routine'){window.routineCall=input;if(input.action==='runs')value={items:[{id:'run-1',routineId:input.id,scheduledAt:Date.now()-60000,finishedAt:Date.now()-55000,outcome:'reported',verificationStatus:'verified_changed',summary:'检测到新版本 Electron 45.6.0',receipt:{triggerReason:'定时巡检到期',checkedScope:'electron/electron Releases',evidenceSummary:'发现 v45.6.0 发布说明',externalEffect:'none'}},{id:'run-2',routineId:input.id,scheduledAt:Date.now()-120000,finishedAt:Date.now()-115000,outcome:'unavailable',verificationStatus:'unavailable',summary:'网络超时，未能核查',receipt:{triggerReason:'定时巡检到期',checkedScope:'GitHub API',evidenceSummary:'连接超时未取得数据',externalEffect:'none'}}]};else value=input.action==='run_all'?{ok:true,count:snap.routines.length,routines:snap.routines}:snap.routines[0]??{id:'r1'}}
      if(method==='workAccount'){window.workAccountCall=input;if(input.action==='probe_github_cli')value={available:true,loggedIn:true,login:'cli-octocat',host:'github.com'};else if(input.action==='probe_cli'&&input.provider==='google')value={available:true,loggedIn:true,login:'gws@example.com'};else if(input.action==='connect_cli'&&input.provider==='google')value={ok:true,login:'gws@example.com'};else if(input.action==='upgrade_scopes')value={ok:true,flowId:'upg-1'};else if(input.action==='connect_github_cli'){snap.workAccounts={oauthClients:{google:{configured:false,source:'none'},microsoft:{configured:false,source:'none'},github:{configured:false,source:'none'}},github:{enabled:false,hasToken:true,tokenHint:'gho_…1234',apiBaseUrl:'https://api.github.com',accountLogin:'cli-octocat',repos:[],pollIntervalSec:120,decisionMode:'confirm',instructions:'',lastCheckedAt:null,lastError:null},email:{authType:'password',enabled:false,hasPassword:false,preset:'gmail',emailAddress:'',displayName:'',username:'',imapHost:'imap.gmail.com',imapPort:993,imapTls:true,smtpHost:'smtp.gmail.com',smtpPort:465,smtpTls:true,pollIntervalSec:60,decisionMode:'confirm',instructions:'',idleConnected:false,lastCheckedAt:null,lastError:null},pendingProposalCount:0};value={ok:true,login:'cli-octocat'}}else if(input.action==='list_github_repos')value={items:['org/hbs','org/docs'],nextPage:null};else if(input.action==='resolve_email_provider')value=String(input.emailAddress||'').endsWith('@qq.com')?{domain:'qq.com',imapHost:'imap.qq.com',imapPort:993,imapTls:true,smtpHost:'smtp.qq.com',smtpPort:465,smtpTls:true,recommendedAuth:'app_password',settingsUrl:'https://wx.mail.qq.com/account#/security'}:null;else if(input.action==='save_email_oauth_client')value={ok:true,oauthClients:{google:{configured:input.provider==='google',source:'custom',clientIdHint:'…cid'},microsoft:{configured:input.provider==='microsoft',source:'custom',clientIdHint:'…cid'},github:{configured:false,source:'none'}}};else if(input.action==='save_github'){snap.workAccounts={oauthClients:{google:{configured:false,source:'none'},microsoft:{configured:false,source:'none'},github:{configured:false,source:'none'}},github:{enabled:input.enabled,hasToken:true,tokenHint:'ghp_…9999',apiBaseUrl:input.apiBaseUrl,accountLogin:'hbs-bot',repos:['org/hbs'],pollIntervalSec:120,decisionMode:input.decisionMode,instructions:input.instructions,lastCheckedAt:null,lastError:null},email:{authType:'password',enabled:false,hasPassword:false,preset:'gmail',emailAddress:'',displayName:'',username:'',imapHost:'imap.gmail.com',imapPort:993,imapTls:true,smtpHost:'smtp.gmail.com',smtpPort:465,smtpTls:true,pollIntervalSec:60,decisionMode:'confirm',instructions:'',idleConnected:false,lastCheckedAt:null,lastError:null},pendingProposalCount:1};value=snap.workAccounts}else value=snap.workAccounts??{}}
      if(method==='resolveWorkProposal'){window.resolvedProposal=input;for(const list of Object.values(chats))for(const m of list)for(const p of m.proposals??[])if(p.id===input.id){if(String(p.channel??'').startsWith('extension:')){p.status=input.action==='confirm'?'confirmed':'dismissed';p.outcomeText=input.action==='confirm'?'已确认放行':'已忽略'}else if(p.kind==='email_compose'){p.status=input.action==='confirm'?'executed':'dismissed';p.outcomeText=input.action==='confirm'?'邮件已发送':'已忽略'}else{p.status='executed';p.outcomeText='已合并 org/hbs#42';}}value={id:input.id,status:input.action==='confirm'?'confirmed':'executed'}}
      if(method==='generateAvatar')value={avatar:window.imageData};
      if(method==='getState')value=window.browserState??{tabs:[]};
      if(method==='createTab'){window.createdBrowserTab=input;const nextTab={id:'tab-new',sessionId:input.ownerSessionId||'web',url:'about:blank',title:'新标签页'};window.browserState={activeTabId:nextTab.id,tabs:[...(window.browserState?.tabs??[]),nextTab]};value=window.browserState}
      if(method==='selectTab'){window.selectedBrowserTab=input;window.browserState={...(window.browserState??{tabs:[]}),activeTabId:input.tabId};value=window.browserState}
      if(method==='close'||method==='closeTab'){window.closedBrowserTab=input;window.browserState={activeTabId:null,tabs:(window.browserState?.tabs??[]).filter(t=>t.id!==input.tabId)};value=window.browserState}
      if(method==='openExternal'||method==='openPageExternal'){window.lastExternalOpen=input;value=null}
      if(method==='library'){window.lastLibraryCall=input;window.browserLibrary=window.browserLibrary??{downloads:[{id:'dl-1',safeFileName:'report.pdf',originalFileName:'report.pdf',state:'completed',totalBytes:2048,receivedBytes:2048,createdAtMs:Date.now()-60000,completedAtMs:Date.now()-30000,path:'E:/Downloads/report.pdf'}],history:[{id:'h-1',url:'https://example.com/docs',title:'Example Docs',visitedAt:Date.now()-120000,sessionId:'web',workspaceId:null}],downloadDirectory:'E:/Downloads'};if(input?.action==='remove-history')window.browserLibrary={...window.browserLibrary,history:window.browserLibrary.history.filter(x=>x.id!==input.id)};if(input?.action==='clear-history')window.browserLibrary={...window.browserLibrary,history:[]};if(input?.action==='clear-downloads')window.browserLibrary={...window.browserLibrary,downloads:[]};if(input?.action==='download'&&input.operation==='remove')window.browserLibrary={...window.browserLibrary,downloads:window.browserLibrary.downloads.filter(x=>x.id!==input.id)};value=window.browserLibrary}
      if(method==='getSiteInfo')value={url:'https://github.com/org/repo',origin:'https://github.com',title:'Repo',security:'secure',certificate:{issuer:'DigiCert'}};
      if(method==='getPreferences')value={retainSession:true};
      if(method==='getAutofillSuggestions')value={origin:'https://github.com',documentRevision:1,forms:[{id:'f1',kind:'account',fields:['username','password'],origin:'https://github.com',destinationOrigin:'https://github.com',label:'Login'}],accounts:[],cards:[],addresses:[],fields:[]};
      if(method==='getPageFrame'){window.pageFrameCalls=(window.pageFrameCalls??0)+1;value={dataUrl:window.currentFrameDataUrl??window.imageData??'',width:640,height:480,documentRevision:1,...(window.framePresentation?{presentation:window.framePresentation}:{})}}
      if(method==='setBounds')window.bounds=input;
      if(method==='controlPage'){window.control=input;window.browserState={tabs:[]};value=window.browserState}
      if(data.target)window.lastIntent=data.target;
      if(data.type==='workbench:shortcut')window.lastShortcut=data.command;
      if(data.type==='media-preview:open'){window.lastMediaPreview=data;value={sessionId:'preview-1',presentation:'lightbox'}}
      if(data.type==='media-preview:edit-image'){window.lastImageEdit=data;value={status:'cancelled'}}
      if(data.type==='assistant-hub:ui-artifact'){window.lastUiArtifact=data;value={ownerSessionId:'chief',artifactId:data.artifactId,revision:data.revision}}
      if(method==='stopGeneration')window.stopped=input.sessionId;
      if(method==='routine' && input.action==='preflight')value={ok:true,preflight:{ready:true,tools:['secretary_github'],excluded:[],problems:[]}}
      if(method==='routine' && input.action==='runs' && window.delivery) value.items[0].receipt.delivery=window.delivery;
      source.postMessage({channel:'hbs:app-result',requestId:data.requestId,result:errorMessage?{ok:false,error:{code:'unavailable',message:errorMessage}}:{ok:true,value}},'*')
    });
    frame.onload=()=>{
      const ui=${JSON.stringify(controls ? { version: 1, modules: controls.modules, services: ['confirm','notify'] } : null)};
      frame.contentWindow.postMessage({channel:'hbs:app-ready',...(ui && {ui}),capabilities:{assistantHubV1:'read-write',...${JSON.stringify(process.argv[4]==='controls'?{predictionV1:'read'}:{})},browserV1:'read-write',mediaPreviewV1:'read-write',connectionsV1:'read-write',...(ui && {uiEnvironmentV1:'read',uiInteractionsV1:'request'})}},'*');
      if(ui)frame.contentWindow.postMessage({channel:'hbs:ui-environment',theme:'light',tokens:{'--accent':'#2864ce','--surface-1':'#fff','--surface-2':'#f3f3f3','--surface-elevated':'#fff','--text-primary':'#242424','--text-secondary':'#565656','--text-tertiary':'#777','--border-subtle':'#ddd','--border-strong':'#ccc','--focus-border':'#2864ce','--focus-ring':'#2864ce24','--shadow-pop':'0 10px 26px #0002'},language:'zh-CN'},'*');
    };
    frame.src='hbs-extension://fixture/secretary.html';
  </script>`
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(shell))
    const frame = win.webContents.mainFrame.frames[0]
    const js = (script:string)=>frame.executeJavaScript(script,true).catch((cause: unknown) => {
      throw new Error(`Secretary fixture failed while executing ${script.slice(0, 240)}`, { cause })
    })
    const until = (test:string)=>js(`new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(${test})resolve(true);else if(Date.now()>end)reject(Error(JSON.stringify({body:document.body.innerText,test:${JSON.stringify(test)}})));else setTimeout(check,15)}check()})`)
    await until("document.querySelector('#flow').textContent.includes('你好')")
    if(process.argv[4]==='follow') {
      const fixture = await import(pathToFileURL(path.join(directory,'follow.cjs')).href)
      await fixture.default.verifyFollowUp(win,directory,js,until)
      console.log('secretary-follow-ok')
      return
    }
    if(process.argv[4]==='rich') {
      await verifyRichSecretary(win, directory, js, until)
      console.log('secretary-rich-ok')
      return
    }
    if(process.argv[4]==='media') {
      await verifySecretaryDeliverables(win,directory,js,until)
      console.log('secretary-media-ok')
      return
    }
    if(process.argv[4]==='activity') {
      const fixture = await import(pathToFileURL(path.join(directory,'activity.cjs')).href)
      await fixture.default.verifyBrowserActivity(win,directory,js,until)
      console.log('secretary-activity-ok')
      return
    }
    if (controls) {
      await js("document.querySelector('#tools button').click()")
      await js("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent==='技能').click()")
      await until("Array.from(document.querySelectorAll('[role=menuitem]')).some(b=>b.textContent==='秘书')")
      await js("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent==='秘书').click()")
      assert.equal(await js("document.querySelector('#draft').value"), '/skill @system/extension:hbs.secretary:secretary ')
      await win.webContents.executeJavaScript('window.pauseSuggestion=true')
      await js("const draftEl=document.querySelector('#draft');draftEl.value='帮我';draftEl.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#predict-reply').click()")
      const activate = (active:boolean) => win.webContents.executeJavaScript(
        "frame.contentWindow.postMessage({channel:'hbs:app-context',context:{active:" + active + "}},'*')")
      await activate(false)
      await until("document.querySelector('#predict-reply').disabled")
      await win.webContents.executeJavaScript('window.resumePrediction()')
      await until("!document.querySelector('#predict-reply').hasAttribute('aria-busy')")
      await activate(true)
      await until("!!document.querySelector('.reply-input .hbs-predict-mirror')")
      assert.equal(await js("draftEl.value"), '帮我')
      assert.equal(await js("document.querySelector('.hbs-predict-mirror').textContent"), '帮我' + '核对一下。'.repeat(80))
      await js("document.querySelector('.hbs-predict-nav button').click(); draftEl.blur()")
      await activate(false)
      await until("!document.querySelector('.hbs-predict-mirror')")
      await activate(true)
      await until("document.querySelector('.hbs-predict-mirror')?.textContent==='帮我再看下一项。'")
      await js("draftEl.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))")
      await until("!document.querySelector('.hbs-predict-mirror')")
      await js("draftEl.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))")
      await until("document.querySelector('.hbs-predict-mirror')?.textContent==='帮我再看下一项。'")
      await js("draftEl.value='帮我再';draftEl.dispatchEvent(new Event('input',{bubbles:true}))")
      await until("document.querySelector('.hbs-predict-mirror span:nth-child(2)')?.textContent==='看下一项。'")
      await js("draftEl.value='帮我改';draftEl.dispatchEvent(new Event('input',{bubbles:true}))")
      await until("!document.querySelector('.hbs-predict-mirror')")
      await js("document.querySelector('[data-session=web]').click()")
      await until("document.querySelector('.head-name').textContent==='小蓝' && !document.querySelector('#predict-reply').disabled")
      assert.equal(await js("!!document.querySelector('.hbs-predict-mirror')"), false)
      await win.webContents.executeJavaScript("window.streamRevision=8")
      await js("document.querySelector('[data-session=chief]').click()")
      await until("draftEl.value==='帮我改' && !document.querySelector('#predict-reply').disabled")
      await js("draftEl.value='帮我再';draftEl.dispatchEvent(new Event('input',{bubbles:true}))")
      await until("document.querySelector('.hbs-predict-mirror span:nth-child(2)')?.textContent==='看下一项。'")
      await js("draftEl.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))")
      await until("draftEl.value==='帮我再看下一项。' && !document.querySelector('.hbs-predict-mirror')")
      assert.equal(await win.webContents.executeJavaScript("window.samples"), 1)
      await js("draftEl.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));draftEl.value='';draftEl.dispatchEvent(new Event('input',{bubbles:true}))")
      await js("document.querySelector('#head [aria-label=聊天记录]').click()")
      await until("!!document.querySelector('.history-dialog .hbs-field-shell input') && document.querySelectorAll('input[type=date][data-hbs-date-field]').length===2")
      await js("document.querySelector('.history-filters button:last-child').click();document.querySelector('input[type=date]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true,cancelable:true}))")
      await until("!!document.querySelector('hbs-date-panel:popover-open .hbs-date-apply')")
      await js("[...document.querySelectorAll('.hbs-date-actions button')].find(b=>b.textContent.includes('7')).click()")
      await js("document.querySelector('.hbs-date-apply').click()")
      const [from, to] = await js("[...document.querySelectorAll('input[type=date]')].map(f=>f.valueAsNumber)") as number[]
      assert.equal(to - from, 6 * 86400000)
      await js("const field=document.querySelector('.history-dialog input[type=search]');field.value='计划';field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.hbs-field-clear').click()")
      assert.equal(await js("document.activeElement===field && !field.value"), true)
      await js("document.querySelector('#editor').close()")
      await until("!document.querySelector('dialog').open")
      await js("document.querySelector('#head [data-profile-trigger][aria-pressed=false]')?.click()")
      await until("!!document.querySelector('.profile-link')")
      await js("document.querySelector('[aria-label=助手中心管理]').click();[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='模型').click()")
      await until("!!document.querySelector('[data-model-scope=default] select.hbs-select[data-conversation-task=prediction]') && !!document.querySelector('[data-effective-models] button')")
      assert.equal(await js("!!document.querySelector('[data-conversation-task=compaction]')"), true)
      await js("window.chooseAssistantTask=(s,v)=>{const el=document.querySelector(s);el.value=v;el.dispatchEvent(new Event('change'))};chooseAssistantTask('[data-conversation-task=prediction]','api_a::m')")
      await until("!!document.querySelector('[data-model-scope=default] .icon-btn')")
      assert.equal(await js("document.querySelector('[data-effective-models] small').textContent"), 'Chat')
      await js("chooseAssistantTask('select[aria-label=主聊活跃时长]','60')")
      await until("!!document.querySelector('[data-conversation-task=compaction]')")
      assert.equal(await js(`new Set([...document.querySelectorAll('[data-conversation-task]')].map(s=>{
        const field=s.closest('.conversation-model-choice'), row=field.parentElement
        const rect=field.getBoundingClientRect(), edge=row.lastElementChild.getBoundingClientRect().right
        if(Math.abs(row.getBoundingClientRect().right-edge)>1)throw Error('Unaligned model control')
        return Math.round(rect.left)+'-'+Math.round(edge)
      })).size`), 1)
      await js("chooseAssistantTask('[data-conversation-task=compaction]','session')")
      await until("document.querySelectorAll('[data-model-scope=default] .icon-btn').length===2")
      await js("chooseAssistantTask('select[aria-label=主聊活跃时长]','auto')")
      await until("document.querySelector('[data-conversation-task=compaction]')?.value==='session'")
      await js("[...document.querySelectorAll('[data-effective-models] button')].find(b=>b.textContent.includes('小蓝')).click()")
      await until("!!document.querySelector('[data-model-scope=specialist] [data-conversation-task=prediction]')")
      await js("chooseAssistantTask('[data-conversation-task=prediction]','session')")
      await until("!!document.querySelector('[data-model-scope=specialist] .icon-btn')")
      assert.equal(await win.webContents.executeJavaScript("window.assistantRoutes['specialist:web'].prediction"), 'session')
      await js("document.querySelector('[data-model-scope=specialist] .icon-btn').click()")
      await until("document.querySelector('[data-conversation-task=prediction]')?.value==='parent'")
      assert.equal(await win.webContents.executeJavaScript("window.assistantRoutes['specialist:web'].prediction"), 'parent')
      assert.equal(await win.webContents.executeJavaScript("window.assistantRoutes['default:'].prediction"), 'api_a::m')
      await js("document.querySelector('#editor').close()")
      await until("!document.querySelector('dialog').open")
      await js("[...document.querySelectorAll('.profile-link')].find(x=>x.innerText.includes('近期活动')).click()")
      await until("document.querySelector('#editor').innerText.includes('新建例程')")
      await js("[...document.querySelectorAll('#editor .activity-toolbar button')].find(b=>b.textContent==='新建例程').click()")
      await until("!!document.querySelector('select.hbs-select') && !!document.querySelector('input[type=time][data-hbs-date-field]')")
      await js(`{
        const select = document.querySelector('select.hbs-select')
        const selected = select.selectedOptions[0]
        window.originalLabel = selected.textContent
        selected.textContent = '更新后的选项'
      }`)
      await until("document.querySelector('select.hbs-select selectedcontent')?.textContent === '更新后的选项'")
      await js("document.querySelector('select.hbs-select').selectedOptions[0].textContent = window.originalLabel")
      await js("const frequency=[...document.querySelectorAll('select')].find(s=>s.querySelector('option[value=daily]'));frequency.value='daily';frequency.dispatchEvent(new Event('change'));")
      assert.equal(await js("document.querySelector('input[type=datetime-local]').parentElement.hidden && !document.querySelector('input[type=time]').parentElement.hidden"), true)
      await js("document.querySelector('#editor').close()")
      await win.webContents.executeJavaScript("snap.routines=[{id:'demo',title:'示例巡检',prompt:'测试',status:'active',revision:7,nextRunAt:Date.now()+3600000,timing:{kind:'daily',time:'08:30'},signInRequired:{url:'https://github.com/login',reason:'需登录 GitHub'}}];push({changed:true})")
      await until("!!document.querySelector('.signin-alert')")
      await js("document.querySelector('.signin-alert').click()")
      await until("!!document.querySelector('[data-routine-runs]') && !!document.querySelector('#editor .danger-btn')")
      await js("document.querySelector('#editor .danger-btn').click()")
      await win.webContents.executeJavaScript("new Promise(r=>{const poll=()=>window.lastDecision?r(true):setTimeout(poll,10);poll()})")
      assert.equal(await win.webContents.executeJavaScript("window.lastDecision.body"), '示例巡检')
      assert.equal(await js("document.querySelector('#editor').open"), true)
      await win.webContents.executeJavaScript("window.accept=true")
      await js("document.querySelector('#editor .danger-btn').click()")
      await until("!document.querySelector('#editor').open")
      assert.deepEqual(await win.webContents.executeJavaScript("window.routineCall"), { action:'delete', id:'demo', expected_revision:7 })
      await win.webContents.executeJavaScript("new Promise(r=>{const poll=()=>window.notice?r(true):setTimeout(poll,10);poll()})")
      assert.equal(await win.webContents.executeJavaScript("window.notice"), '已删除定时例程')
      console.log('secretary-controls-ok')
      return
    }
    assert.equal(await js("document.querySelector('.contacts').offsetWidth"),236)
    assert.equal(await js("getComputedStyle(document.querySelector('#side')).position === 'relative' && parseFloat(getComputedStyle(document.querySelector('#side')).borderLeftWidth) > 0"),true)
    assert.equal(await js("document.querySelectorAll('.inspector-tabs [role=tab]').length"),2)
    await js("document.querySelector('.inspector-feed-item').click()")
    await until("!!document.querySelector('.inspector-timeline') && !!document.querySelector('#side [aria-label=返回活动列表]')")
    await js("document.querySelector('#side [aria-label=返回活动列表]').click()")
    await until("!!document.querySelector('.inspector-tabs')")
    assert.equal(await js("typeof window.workbench"),'undefined')
    assert.equal(await js("document.querySelector('[data-message=hello]').hasAttribute('tabindex')"),false)
    await js("[...document.querySelectorAll('.profile-link')].find(x=>x.innerText.includes('近期活动')).click()")
    await until("document.querySelector('#editor').innerText.includes('已核对行程')")
    await js("document.querySelector('#editor .form-head button').click(); document.querySelector('#head [aria-label=聊天记录]').click()")
    await until("document.querySelector('.history-result')?.innerText.includes('存档计划')")
    await js("window.historyHeight=document.querySelector('#editor').getBoundingClientRect().height;const old=document.querySelector('.history-result');document.querySelector('[data-category=media]').click();if(!old.isConnected||document.querySelector('.history-results').getAttribute('aria-busy')!=='true')throw Error('History cleared while loading')")
    await until("document.querySelector('.history-results').getAttribute('aria-busy')==='false'")
    assert.equal(await js("document.querySelector('#editor').getBoundingClientRect().height"),await js("window.historyHeight"))
    await js("const search=document.querySelector('.history-dialog input[type=search]');search.value='计划';search.dispatchEvent(new Event('input',{bubbles:true}))")
    await until("document.querySelector('.history-result mark')?.textContent==='计划'")
    await js("document.querySelector('.history-result [aria-label=定位到聊天位置]').click()")
    await until("document.querySelector('[data-message=old-msg]')?.classList.contains('located')")
    assert.equal(await js("document.querySelector('#draft').disabled"),true)
    assert.equal(await js("!!document.querySelector('.chapter-readonly-bar')"), true)
    await js("window.welcomeFlashes=0;new MutationObserver(()=>{if(document.querySelector('#flow .welcome'))window.welcomeFlashes++}).observe(document.querySelector('#flow'),{childList:true})")
    await js("document.querySelector('.chapter-readonly-bar button').click()")
    await until("!!document.querySelector('[data-message=hello]') && !document.querySelector('.chapter-readonly-bar')")
    assert.equal(await js("window.welcomeFlashes"),0)
    await js("window.helloRemoved=false;const msg=document.querySelector('[data-message=hello]');new MutationObserver(()=>{if(!msg.isConnected)window.helloRemoved=true}).observe(document.querySelector('#flow'),{childList:true});document.querySelector('[data-session=chief]').click()")
    assert.equal(await js("window.helloRemoved || !!document.querySelector('#flow .welcome')"),false)
    await js("document.querySelector('[data-message=hello] [aria-label=更多消息操作]').click()")
    await until("document.querySelector('#menu').innerText.includes('查看本次请求')")
    await js("[...document.querySelectorAll('#menu button')].find(b=>b.textContent.includes('查看本次请求')).click()")
    await until("!!document.querySelector('[data-request-id=first]') && !!document.querySelector('.ledger-filter-banner')")
    assert.equal(await win.webContents.executeJavaScript('window.lastContext.messageId'),'hello')
    assert.deepEqual(await js("[...document.querySelectorAll('.context-panel .activity-filters button')].map(b=>b.dataset.tab)"),['preview','ledger','background'])
    assert.ok(await js("document.querySelector('.ledger-body').innerText.includes('60.0%') && !document.querySelector('.ledger-body').innerText.includes('· 0')"))
    await js("document.querySelector('[data-request-id=first]').click()")
    await until("document.querySelector('.ledger-body')?.textContent.includes('past-system')")
    assert.equal(await js("document.querySelector('.ledger-body').textContent.includes('preview-only')"),false)
    assert.equal(await js("(()=>{const text=document.querySelector('.ledger-body').textContent;return text.includes('对话回复') && text.includes('系统规则') && text.includes('182 tok') && text.includes('原文未重复留存') && !text.includes('· answer') && !text.includes('policy-system') && !text.includes('buildNarrationGuidance') && !text.includes('c43b6b88') && !text.includes('57a3b898')})()"),true)
    assert.equal(await js("(()=>{const tips=[...document.querySelectorAll('.ledger-body [title]')].map(el=>el.title);return tips.some(t=>t.includes('buildNarrationGuidance')&&t.includes('c43b6b88')) && tips.some(t=>t.includes('57a3b898'))})()"),true)
    assert.equal(await js("(()=>{const body=document.querySelector('.ledger-body');return body.scrollHeight>body.clientHeight && [...body.querySelectorAll(':scope > .ledger-fold, :scope > .ledger-jump-group')].every(el=>el.getBoundingClientRect().height>=36)})()"),true)
    await js("document.querySelector('#editor [aria-label=返回]').click()")
    await until("!!document.querySelector('[data-request-id=first]') && !!document.querySelector('.ledger-filter-banner')")
    await js("document.querySelector('.ledger-filter-banner button').click()")
    await until("document.querySelectorAll('[data-checkpoint-id]').length===3 && !!document.querySelector('[data-turn-id=turn]')")
    assert.equal(await js("document.querySelector('.ledger-body').textContent.includes('summary-b')"),false)
    await js("document.querySelector('[data-checkpoint-id=b]').click()")
    await until("document.querySelector('.ledger-body')?.textContent.includes('summary-b')")
    await js("[...document.querySelectorAll('[data-boundary-turn]')].find(el=>el.textContent.includes('边界后首条')).click()")
    await until("document.querySelector('.ledger-chat-bubble')?.textContent.includes('original-after')")
    await js("document.querySelector('[data-turn-id=turn] > summary').click()")
    await until("[...document.querySelectorAll('.ledger-chat-bubble')].some(el=>el.textContent.includes('original-hello'))")
    await js("document.querySelector('[data-tool-message=result]').click()")
    await until("document.querySelector('.ledger-body')?.textContent.includes('saved-result')")
    await js("document.querySelector('#editor').style.width='320px';for(const d of document.querySelectorAll('.ledger-body details'))d.open=true")
    assert.equal(await js("document.querySelector('.ledger-body').scrollWidth<=document.querySelector('.ledger-body').clientWidth"),true)
    await js("document.querySelector('[data-tab=preview]').click()")
    await until("document.querySelector('.ledger-body')?.textContent.includes('preview-only') && !!document.querySelector('.ledger-overview-card .ledger-bar')")
    assert.equal(await js("document.querySelector('.ledger-body').textContent.includes('past-system')"),false)
    assert.equal(await js("[...document.querySelectorAll('.ledger-body > .ledger-fold, .ledger-body > .ledger-jump-group')].every(el=>el.getBoundingClientRect().height>=36)"),true)
    await js("for(const d of document.querySelectorAll('.ledger-body details'))d.open=true")
    assert.equal(await js("document.querySelector('.ledger-body').scrollWidth<=document.querySelector('.ledger-body').clientWidth"),true)
    await js("document.querySelector('#editor').style.width='';document.querySelector('[data-tab=background]').click()")
    await until("document.querySelector('.ledger-body')?.textContent.includes('分身委托') && !!document.querySelector('.ledger-standby-card')")
    assert.equal(await js("(()=>{const pred=[...document.querySelectorAll('.ledger-body .ledger-fold')].find(el=>el.textContent.includes('输入预测'));if(!pred)return false;pred.open=true;const text=pred.textContent;return pred.getBoundingClientRect().height>400 && text.includes('插件事件 · 已取消') && !text.includes('plugin_event') && !text.includes('cancelled')})()"),true)
    await js("const eventRow=document.querySelector('[data-follow-event=timeline-item]');eventRow.closest('details').open=true;eventRow.click()")
    await until("document.querySelector('#editor')?.textContent.includes('跟进通知详情')")
    await js("document.querySelector('#editor').close()")
    await js("document.querySelector('[data-message=hello] [aria-label=引用回复]').click()")
    assert.ok(await js("document.querySelector('#quote-draft').textContent.includes('你好')"))
    await js("document.querySelector('#quote-draft button').click();document.querySelector('[data-message=hello] [aria-label=贴表情]').click();document.querySelector('.reaction-picker button').onclick()")
    assert.deepEqual(await win.webContents.executeJavaScript('window.social'),{sessionId:'chief',id:'hello',action:'reaction',symbol:'ok'})
    assert.equal(await js("document.querySelector('[data-picker-open=true]')"),null)
    assert.equal(await win.webContents.executeJavaScript('window.sent'),undefined)
    await js("document.querySelector('[data-session=web]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:55,clientY:120}))")
    assert.ok(await js("document.querySelector('#menu').innerText.includes('置顶')"))
    await js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
    const center = () => js("{const r=document.querySelector('#composer').getBoundingClientRect();[r.x,r.width]}")
    const chatWidth = () => js("document.querySelector('.chat').getBoundingClientRect().width")
    const profileBounds = await center()
    const dockedChatWidth = await chatWidth()
    assert.equal(await js("document.querySelector('#send button').getAttribute('aria-label')"), '实时语音通话')
    await js("document.querySelector('#send button').onclick()")
    assert.equal(await win.webContents.executeJavaScript('window.lastIntent'), 'call')
    await js("document.querySelector('[aria-label=资料卡]').click()")
    assert.ok((await chatWidth() as number) > (dockedChatWidth as number))
    await js("document.querySelector('[aria-label=资料卡]').click()")
    assert.deepEqual(await center(), profileBounds)
    await js("if(!document.querySelector('.pills'))document.querySelector('[aria-label=资料卡]').click();document.querySelector('.pills button:last-child').click()")
    assert.equal(await js("(()=>{const tabs=document.querySelector('.tabs');return tabs.scrollWidth<=tabs.clientWidth && [...tabs.children].every(b=>getComputedStyle(b).whiteSpace==='nowrap')})()"),true)
    assert.ok(await js("document.querySelector('dialog').textContent.includes('阿青 · 角色设定') && document.querySelector('dialog').textContent.includes('指向工作区') && document.querySelector('dialog').textContent.includes('操作审批策略')"))
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='能力与工具').click()")
    await until("document.querySelector('.pack-count')?.textContent.includes('已启用') && document.querySelector('dialog').textContent.includes('外部 MCP 服务')")
    assert.equal(await js("getComputedStyle(document.querySelector('.capability-pack .checks')).overflowY"), 'visible')
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='扩展技能').click()")
    await until("document.querySelector('dialog').textContent.includes('办公与文档')")
    await js("document.querySelector('dialog').dispatchEvent(new MouseEvent('click',{clientX:0,clientY:0,bubbles:true}))")
    await until("!document.querySelector('dialog').open")
    await js("document.querySelector('[aria-label=助手中心管理]').click()")
    assert.equal(await js("document.querySelector('dialog footer')"), null)
    assert.equal(await js("(()=>{const tabs=document.querySelector('.tabs');return tabs.scrollWidth<=tabs.clientWidth && [...tabs.children].every(b=>getComputedStyle(b).whiteSpace==='nowrap')})()"),true)
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='记忆').click()")
    await js("Array.from(document.querySelectorAll('.settings-row')).find(b=>b.textContent.includes('记忆与共享')).click()")
    await until("!!document.querySelector('select[aria-label=使用者]')")
    await js("const memoryRole=document.querySelector('select[aria-label=使用者]');memoryRole.value='specialist:web';memoryRole.dispatchEvent(new Event('change'))")
    await until("document.querySelector('select[aria-label=使用者]')?.value==='specialist:web' && !!document.querySelector('.memory-entry')")
    await js("document.querySelector('.memory-entry .inline-link-btn').click()")
    await until("document.querySelector('dialog').innerText.includes('共享只读记忆')")
    await js("document.querySelector('dialog footer button').click()")
    await until("document.querySelector('.memory-entry')?.innerText.includes('取消单条授权')")
    assert.equal(await win.webContents.executeJavaScript('window.lastMemoryGrant.role'),'specialist:web')
    await js("document.querySelector('.memory-entry details button').click()")
    await until("document.querySelector('#editor .form-head')?.textContent.includes('取消共享')")
    await js("document.querySelector('#editor footer button').click()")
    await until("document.querySelector('.memory-entry')?.textContent.includes('共享此条')")
    assert.equal(await win.webContents.executeJavaScript('window.lastMemoryGrant.enabled'),false)
    await js("document.querySelector('[aria-label=返回]').click()")
    await until("!!document.querySelector('.tabs')")
    await js("Array.from(document.querySelectorAll('.settings-row')).find(b=>b.textContent.includes('重要偏好')).click()")
    await until("document.querySelector('dialog').classList.contains('doc-modal') && document.querySelector('.doc-preview-body strong')?.textContent==='重要偏好'")
    await js("document.querySelector('[data-doc-mode-toggle]').click()")
    await until("!!document.querySelector('.doc-editor-textarea')")
    await js("document.querySelector('[aria-label=返回]').click()")
    await until("document.querySelector('dialog').className==='drawer'")
    await js("Array.from(document.querySelectorAll('.settings-row')).find(b=>b.textContent.includes('Dream 整理模型')).click()")
    await win.webContents.executeJavaScript("new Promise(resolve=>{const check=()=>window.lastIntent==='auxiliary-routing'?resolve(true):setTimeout(check,10);check()})")
    await js("Array.from(document.querySelectorAll('.settings-row')).find(b=>b.textContent.includes('Dream 整理与提炼准则')).click()")
    assert.ok(await js("document.querySelector('[data-dream]').textContent.includes('待整理素材 · 3')"))
    await js("document.querySelector('[data-dream-prompt-row]').click()")
    await until("document.querySelector('dialog').classList.contains('doc-modal') && document.querySelector('.doc-preview-body')?.textContent.includes('默认提炼准则')")
    await win.webContents.executeJavaScript('window.lastCopied=undefined')
    await js("document.querySelector('[data-doc-copy]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastCopied?.includes('默认提炼准则'))resolve(true);else if(Date.now()>end)reject(Error('Missing copied dream prompt'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('[data-doc-reset]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.updatedProfile?.dreamPrompt==='')resolve(true);else if(Date.now()>end)reject(Error('Missing reset dreamPrompt'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('[aria-label=返回]').click()")
    await js("document.querySelector('[data-start-dream]').onclick()")
    await until("document.querySelector('[data-dream]').textContent.includes('未发现需要新增')")
    await js("[...document.querySelectorAll('#editor button')].find(b=>b.textContent==='角色学习与人格').click()")
    await until("!!document.querySelector('#editor select[aria-label=角色]')")
    await js("const role=document.querySelector('#editor select[aria-label=角色]');role.value='specialist:web';role.dispatchEvent(new Event('change'))")
    await until("document.querySelector('#editor select[aria-label=角色]')?.value==='specialist:web'")
    await js("[...document.querySelectorAll('#editor button')].find(b=>b.textContent==='角色模型与学习范围').click()")
    await js("document.querySelector('#editor select[aria-label=角色整理模型]').value='api_a::m';document.querySelector('#editor footer .primary').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.learningSaved?.role==='specialist:web'&&window.learningSaved.policy.model==='api_a::m')resolve(true);else if(Date.now()>end)reject(Error('Missing learning policy'));else setTimeout(check,10)}check()})")
    await until("!!document.querySelector('#editor select[aria-label=角色]')")
    await js("document.querySelector('[aria-label=返回]').click()")
    await until("!!document.querySelector('[data-dream]')")
    await js("document.querySelector('[aria-label=返回]').click()")
    await js("Array.from(document.querySelectorAll('.settings-row')).find(b=>b.textContent.includes('添加个人记忆')).click()")
    assert.equal(await js("document.querySelector('dialog').classList.contains('doc-modal')"), true)
    await js("document.querySelector('[aria-label=返回]').click()")
    assert.equal(await js("document.querySelector('dialog').className"), 'drawer')
    assert.ok(await js("!!document.querySelector('.tabs')"))
    await js("document.querySelector('dialog').dispatchEvent(new MouseEvent('click',{clientX:0,clientY:0,bubbles:true}))")
    await until("!document.querySelector('dialog').open")
    await js("document.querySelector('[aria-label=助手中心管理]').click();[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='分身').click();document.querySelector('.settings-row').click()")
    await until("!!document.querySelector('dialog select')")
    await js("const combo=document.querySelector('[role=combobox]');combo.click()")
    await until("document.querySelector('.choice-list:popover-open')?.contains(document.activeElement)")
    await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))")
    assert.equal(await js("!!document.querySelector('.choice-list:popover-open')"),false)
    assert.equal(await js("document.querySelector('dialog select').options[0].text"), '跟随秘书默认模型（Chat）')
    assert.equal(await js("document.querySelector('dialog footer')"), null)
    await js("const model=document.querySelector('dialog select');model.value='api_a::m';model.dispatchEvent(new Event('change'));model.dispatchEvent(new Event('input',{bubbles:true}))")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.specialist?.model==='api_a::m')resolve(true);else if(Date.now()>end)reject(Error('Specialist model did not auto-save'));else setTimeout(check,10)}check()})")
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='能力与工具').click()")
    await until("document.querySelectorAll('.checks input').length >= 3 && document.querySelector('dialog').textContent.includes('技能、插件与系统配置')")
    await js("Array.from(document.querySelectorAll('.checks input')).forEach(x=>x.click())")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.specialist?.allowedTools?.includes('web_search') && window.specialist?.mcpServers?.includes('news'))resolve(true);else if(Date.now()>end)reject(Error('Specialist tools/MCP did not auto-save'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('dialog').dispatchEvent(new MouseEvent('click',{clientX:0,clientY:0,bubbles:true}))")
    await until("!document.querySelector('dialog').open")
    assert.equal(await js("!!document.querySelector('.discard')"), false)
    const layout = (collapsed:boolean, peek:boolean) => win.webContents.executeJavaScript(`frame.contentWindow.postMessage({channel:'hbs:app-context',context:{sidebar:{width:264,side:'left',collapsed:${collapsed},peek:${peek}}}},'*')`)
    await win.webContents.executeJavaScript("frame.contentWindow.postMessage({channel:'hbs:ui-environment',theme:'paper',language:'zh-CN',tokens:{},shortcuts:[{command:'sidebar.toggle',binding:'Ctrl+B'}]},'*')")
    await until("document.documentElement.dataset.theme==='paper'")
    await js("document.querySelector('#draft').dispatchEvent(new KeyboardEvent('keydown',{key:'b',ctrlKey:true,bubbles:true}))")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.lastShortcut==='sidebar.toggle')resolve(true);else if(Date.now()>end)reject(Error('Missing sidebar.toggle'));else setTimeout(check,10)}check()})")
    await layout(true,false)
    await until("getComputedStyle(document.querySelector('.contacts')).visibility==='hidden'")
    await layout(true,true)
    await until("getComputedStyle(document.querySelector('.contacts')).visibility==='visible' && document.querySelector('.contacts').offsetWidth===264")
    await layout(false,false)
    await until("document.querySelector('.contacts').offsetWidth===264")
    await js("document.querySelector('.pills button').click()")
    await js("document.querySelector('[data-session=web]').click()")
    await until("document.querySelector('.head-name').textContent === '小蓝' && document.querySelector('#flow .welcome h2')?.textContent === '小蓝'")
    await js("if(!document.querySelector('.pills'))document.querySelector('[aria-label=资料卡]').click();document.querySelector('.pills button:last-child').click()")
    await until("document.querySelector('dialog').textContent.includes('小蓝 · 角色设定')")
    await js("document.querySelector('dialog .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open")
    await js("const mic=document.querySelector('#mic button:last-child');mic.click()")
    await until("mic.classList.contains('recording')")
    await js("mic.click()")
    await until("document.querySelector('.reply-dictation span')?.textContent==='先别提交'")
    assert.equal(await js("document.querySelector('#draft').value"),'')
    await js("document.querySelector('#draft').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))")
    assert.equal(await js("document.querySelector('#draft').value"),'先别提交')
    await js("document.execCommand('undo')")
    assert.equal(await js("document.querySelector('#draft').value"),'')
    const draftSizes = await js(`const draft=document.querySelector('#draft');
      const editDraft=text=>{draft.value=text;draft.dispatchEvent(new Event('input'));return draft.offsetHeight};
      let layoutReads=0;
      const scrollHeight=Object.getOwnPropertyDescriptor(Element.prototype,'scrollHeight').get;
      Object.defineProperty(draft,'scrollHeight',{configurable:true,get(){layoutReads++;return scrollHeight.call(this)}});
      const single=editDraft('查'), wrapped=editDraft('检查正式版本'.repeat(160)), shrunk=editDraft('查一下');
      delete draft.scrollHeight;
      ({expanded:wrapped>single && wrapped<=150,shrunk:shrunk===single,layoutReads})`)
    assert.deepEqual(draftSizes, { expanded: true, shrunk: true, layoutReads: 0 })
    assert.equal(await js("document.querySelector('#send button').title"),'发送')
    await js("draft.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))")
    await until("document.querySelector('#flow').textContent.includes('查一下')")
    assert.equal(await js("document.querySelector('.message.user > .portrait')"), null)
    assert.equal(await win.webContents.executeJavaScript('window.sent.sessionId'),'web')
    await win.webContents.executeJavaScript("push({type:'stream',sessionId:'web',messageId:'result',revision:1,delta:'找到',at:Date.now()});push({type:'stream',sessionId:'web',messageId:'result',revision:2,tool:'web_search',at:Date.now()})")
    await until("document.querySelector('.presence').textContent==='正在检索资讯…'")
    assert.equal(await js("document.querySelector('[data-message=result]')"), null)
    assert.equal(await js("document.querySelector('#send button').title"), '停止生成')
    await js("document.querySelector('#send button').onclick()")
    assert.equal(await win.webContents.executeJavaScript('window.stopped'),'web')
    await js("window.reveals=[];new MutationObserver(()=>{const n=document.querySelectorAll('[data-message=result],.continuation').length;if(n && window.reveals.at(-1)?.count!==n)window.reveals.push({count:n,at:performance.now()})}).observe(document.querySelector('#flow'),{childList:true})")
    await win.webContents.executeJavaScript("chats.web.push({id:'result',role:'assistant',text:'找到了。'+String.fromCharCode(10,10)+'发给你。',at:Date.now()});push({type:'history',sessionId:'web'})")
    await until("document.querySelector('[data-message=result]')?.textContent==='找到了。'")
    assert.equal(await js("!!document.querySelector('[data-message=result] > .portrait')"), true)
    await until("document.querySelector('.continuation')?.textContent==='发给你。'")
    const reveals=await js('window.reveals') as {count:number;at:number}[]
    assert.deepEqual(reveals.map(item=>item.count),[1,2])
    assert.ok(reveals[1].at-reveals[0].at>=300)
    await until("document.querySelector('.presence').textContent==='在线'")
    await win.webContents.executeJavaScript("chats.web.push({id:'voice',role:'assistant',text:'',at:Date.now(),voice:{transcript:'你好呀',durationMs:6000,played:false}},{id:'sticker',role:'user',text:'',at:Date.now(),sticker:{id:'ok',name:'收到'}},{id:'media',role:'assistant',text:'',at:Date.now(),attachments:[{type:'file',name:'clip.mp4',mimeType:'video/mp4'},{type:'file',name:'song.mp3',mimeType:'audio/mpeg'},{type:'file',name:'report.pdf',mimeType:'application/pdf'}]});push({type:'history',sessionId:'web'})")
    await until("!!document.querySelector('.voice-wrap.unplayed')")
    assert.deepEqual(await js("['result','result:1','voice','sticker'].map(id=>document.querySelector('[data-message=\"'+id+'\"]').dataset.cluster)"),['head','middle','tail','single'])
    await win.webContents.executeJavaScript("const previous=chats.web.at(-1);chats.web.push({id:'later-web',role:'assistant',at:previous.at+300000,text:'过了五分钟'},{id:'other-speaker',role:'assistant',senderId:'guest',senderName:'小白',at:previous.at+300001,text:'我也到了'});push({type:'history',sessionId:'web'})")
    await until("!!document.querySelector('[data-message=other-speaker]')")
    assert.deepEqual(await js("['media','later-web','other-speaker'].map(id=>document.querySelector('[data-message=\"'+id+'\"]').dataset.cluster)"),['single','single','single'])
    assert.equal(await js("document.querySelector('.transcript').hidden"),true)
    await js("document.querySelector('.voice-bar').focus()")
    assert.equal(await js("getComputedStyle(document.querySelector('.transcribe')).opacity"),'1')
    await js("document.querySelector('.voice-bar').onclick()")
    assert.equal(await win.webContents.executeJavaScript('window.played'),'voice')
    assert.equal(await js("!!document.querySelector('.voice-wrap.unplayed')"),false)
    await js("document.querySelector('.transcribe').click()")
    assert.equal(await js("document.querySelector('.transcript').textContent"),'你好呀')
    assert.ok(await js("!!document.querySelector('.media-only .sticker') && !!document.querySelector('.im-video-card video:not([controls])') && !!document.querySelector('.im-audio-card') && !!document.querySelector('.im-file-card')"))
    await js("document.querySelector('.im-video-card').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.lastMediaPreview?.items?.length===2)resolve(true);else if(Date.now()>end)reject(Error('Missing media-preview:open for video/audio'));else setTimeout(check,10)}check()})")
    await js(`const dt=new DataTransfer();dt.items.add(new File(['GIF89a'],'note.gif',{type:'image/gif'}));document.querySelector('#draft').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))`)
    await until("document.querySelectorAll('#files .draft-attachment').length===1")
    await win.webContents.executeJavaScript("window.lastMediaPreview=null")
    await js("document.querySelector('#files .draft-attachment-main').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.lastMediaPreview?.items?.[0]?.name==='note.gif')resolve(true);else if(Date.now()>end)reject(Error('Missing composer draft preview open'));else setTimeout(check,10)}check()})")
    assert.equal(await js("document.querySelectorAll('#files .draft-attachment').length"),1)
    await js("document.querySelector('#files [aria-label=移除附件]').click()")
    await until("document.querySelectorAll('#files .draft-attachment').length===0")
    await js(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['hello'],'dropped.txt',{type:'text/plain'}));const flowEl=document.querySelector('#flow');flowEl.dispatchEvent(new DragEvent('dragenter',{bubbles:true,cancelable:true,dataTransfer:dt}));flowEl.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}))})()`)
    assert.equal(await js("document.querySelector('.chat').dataset.dragActive==='true' && document.querySelector('#chat-dropzone').hidden===false"), true)
    await js(`(()=>{const dt=new DataTransfer();dt.items.add(new File(['hello'],'dropped.txt',{type:'text/plain'}));document.querySelector('#flow').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}))})()`)
    await until("document.querySelectorAll('#files .draft-attachment').length===1 && document.querySelector('#files').textContent.includes('dropped')")
    assert.equal(await js("document.querySelector('.chat').dataset.dragActive === undefined && document.querySelector('#chat-dropzone').hidden === true"), true)
    await js("document.querySelector('#files [aria-label=移除附件]').click()")
    await until("document.querySelectorAll('#files .draft-attachment').length===0")
    await win.webContents.executeJavaScript("chats.web.push({id:'ended',role:'user',at:Date.now(),text:'',call:{id:'call',start:1234,outcome:'completed',durationMs:78000}},{id:'miss',role:'assistant',at:Date.now(),text:'',call:{id:'miss',start:1234,outcome:'missed'}});push({type:'history',sessionId:'web'})")
    await until("document.querySelector('[data-message=ended]')?.textContent.includes('01:18')")
    await js("document.querySelector('[data-message=ended] .call-record').click()")
    await until("document.querySelector('#im').dataset.side==='call-transcript' && document.querySelector('#side .peaks input')")
    assert.equal(await js("document.querySelector('#side input[type=range]').max"),'78000')
    const trackWidth=await js("document.querySelector('#side input[type=range]').offsetWidth")
    await js("document.querySelector('.transcript-rate').click()")
    assert.equal(await js("document.querySelector('#side input[type=range]').offsetWidth"),trackWidth)
    assert.equal(await js("document.querySelector('.transcript-rate').innerText"),'1.25x')
    assert.equal(await js("document.querySelector('.transcript-utterance').dataset.speaker"),'web')
    assert.equal(await js("document.querySelectorAll('#side .peaks i').length"),3)
    assert.deepEqual(await js("[...document.querySelectorAll('.transcript-utterance')].map(row=>row.dataset.cluster)"),['head','tail','single','single'])
    assert.equal(await js("document.querySelectorAll('.call-transcript time.timestamp').length"),1)
    assert.equal(await js("getComputedStyle(document.querySelector('.transcript-utterance[data-cluster=tail]>.portrait')).visibility"),'hidden')
    await js("document.querySelector('#side .transcribe').click()")
    assert.equal(await js("document.querySelector('#side .transcript').innerText"),'明天见。')
    // Use a real pointer in the sandbox frame after the audio becomes seekable.
    await until("document.querySelector('#side audio').seekable.length && document.querySelector('#side audio').seekable.end(0) >= 2.2")
    win.webContents.debugger.attach()
    try {
      const point = await js(`(async () => {
        const target = document.querySelector('#side .peaks input')
        target.scrollIntoView({block:'nearest',behavior:'instant'})
        await document.fonts.ready
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const track = target.getBoundingClientRect()
        const x = Math.round(track.x + track.width * .25), y = Math.round(track.y + track.height / 2)
        if (document.elementFromPoint(x,y) !== target) throw new Error('Transcript slider is obscured')
        return { x, to: Math.round(track.x + track.width * .75), y }
      })()`) as { x: number; to: number; y: number }
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type:'mouseMoved', x:point.x, y:point.y })
      for (const [type,x,buttons] of [['mousePressed',point.x,1],['mouseMoved',point.to,1],['mouseReleased',point.to,0]] as const) {
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,x,y:point.y,button:'left',buttons,clickCount:1})
      }
      await until("Math.abs(document.querySelector('#side audio').currentTime-1.9)<.08")
    } finally {win.webContents.debugger.detach()}
    await js("document.querySelector('[aria-label=切换为纯文字视图]').click()")
    assert.equal(await js("!document.querySelector('#side .peaks') && document.querySelector('[aria-label=切换为语音气泡视图]').getAttribute('aria-pressed')==='true'"),true)
    assert.equal(await js("getComputedStyle(document.querySelector('.utterance-text')).userSelect"),'text')
    assert.equal(await js("document.querySelector('#side audio').controls"),false)
    await js("const line=document.querySelector('.utterance-text'),selection=window.getSelection(),range=document.createRange();range.selectNodeContents(line);selection.removeAllRanges();selection.addRange(range);line.click()")
    assert.equal(await js("document.querySelector('#side audio').paused"),true)
    await js("selection.removeAllRanges();line.dispatchEvent(new PointerEvent('pointerdown',{clientX:10}));line.dispatchEvent(new PointerEvent('pointerup',{clientX:16}));line.click()")
    assert.equal(await js("document.querySelector('#side audio').paused"),true)
    // The drag left only 300 ms of this clip. Start the play/pause check from
    // outside the clip so a click seeks to its beginning, even on a busy host.
    await js("document.querySelector('#side audio').currentTime = 0")
    await until("!document.querySelector('#side audio').seeking")
    await js("line.dispatchEvent(new PointerEvent('pointerdown',{clientX:10}));line.dispatchEvent(new PointerEvent('pointerup',{clientX:10}));line.click()")
    await until("document.querySelector('.transcript-utterance').dataset.playbackState==='playing'")
    await js("document.querySelector('.utterance-text').click()")
    await until("document.querySelector('.transcript-utterance').dataset.playbackState==='paused'")
    await js("document.querySelectorAll('.utterance-text')[1].click()")
    await until("document.querySelectorAll('.transcript-utterance')[1].dataset.playbackState==='playing'")
    assert.equal(await win.webContents.executeJavaScript('window.readLine'),1)
    assert.ok(await js("document.querySelector('[data-message=miss] .call-record').offsetWidth<document.querySelector('[data-message=ended] .call-record').offsetWidth"))
    await js("document.querySelector('#side header button').click();document.querySelector('[data-message=miss] [aria-label=回拨]').onclick()")
    assert.equal(await win.webContents.executeJavaScript('window.lastIntent'),'call')
    await js("document.querySelector('.identity').click();document.querySelector('[aria-label=\"形象 star\"]').click();document.querySelector('.save').click()")
    await until("!document.querySelector('dialog').open")
    assert.equal(await win.webContents.executeJavaScript('window.saved.avatar'),'preset:star')
    const image = await js("const c=document.createElement('canvas');c.width=100;c.height=50;c.getContext('2d').fillRect(0,0,100,50);c.toDataURL()") as string
    await win.webContents.executeJavaScript('window.imageData='+JSON.stringify(image))
    await js("document.querySelector('.identity').click();document.querySelector('.custom-add').click()")
    await js(`(async()=>{const f=new File([await (await fetch(${JSON.stringify(image)})).blob()],'avatar.png',{type:'image/png'}), dt=new DataTransfer();dt.items.add(f);const input=document.querySelector('.custom-controls input[type=file]');input.files=dt.files;input.dispatchEvent(new Event('change'))})()`)
    await until("document.querySelector('.preview img').getAttribute('src').startsWith('data:image/png')")
    await js("document.querySelector('.save').click()")
    await until("!document.querySelector('dialog').open")
    assert.match(await win.webContents.executeJavaScript('window.saved.avatar'),/^data:image\/png/u)
    await js("document.querySelector('.identity').click();document.querySelector('[aria-label=\"形象 blue\"]').click();document.querySelector('.custom-add').click();document.querySelector('.custom-controls input:not([type=file])').value='蓝色精灵';document.querySelector('.custom-controls button:last-child').click()")
    await until("document.querySelector('.preview img').getAttribute('src').startsWith('data:image/png')")
    await js("document.querySelector('.save').click()")
    await until("!document.querySelector('dialog').open")
    assert.equal(await js("document.querySelector('.profile')?.innerText.includes('的浏览器') ?? false"), false)
    await js("document.querySelector('#head [aria-label=\"浏览器分屏\"]').click()")
    await until("document.querySelector('.standby time')?.textContent")
    assert.equal(await js("document.querySelector('#head [aria-label=\"浏览器分屏\"]')?.getAttribute('aria-pressed') === 'true' && document.querySelector('.browser-pane-collapse') === null"), true)
    assert.equal(await js("document.querySelector('#side > header') === null && document.querySelector('#side > footer') === null"), true)
    assert.equal(await js("document.querySelector('.searchbar').offsetHeight === 44 && document.querySelector('#head').offsetHeight === 44 && document.querySelector('.browser-tabs').offsetHeight === 44"), true)
    assert.equal(await js("document.querySelector('.browser-go') === null && !!document.querySelector('.browser-bar .browser-site-btn') && !!document.querySelector('.browser-bar [aria-label=\"用默认浏览器打开\"]')"), true)
    assert.equal(await js("getComputedStyle(document.querySelector('.chat')).backgroundColor === getComputedStyle(document.querySelector('.contacts')).backgroundColor"), true)
    assert.equal(await js("(()=>{const url=document.querySelector('.browser-url');url.focus();return getComputedStyle(url).outlineStyle})()"), 'none')
    await js("const url=document.querySelector('.browser-url');url.value='github.com/org/repo';document.querySelector('.browser-bar').requestSubmit()")
    await until("!document.querySelector('.browser-url').hasAttribute('aria-busy')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.openedBrowser'), { sessionId: 'web', url: 'github.com/org/repo' })
    await win.webContents.executeJavaScript("window.browserState={activeTabId:'controlled',tabs:[{id:'controlled',sessionId:'web',url:'https://github.com/org/repo',title:'Repo',canGoBack:true,control:{phase:'running',owner:{sessionId:'web'}}},{id:'second',sessionId:'web',url:'https://example.com',title:'Example'}]};frame.contentWindow.postMessage({channel:'hbs:workbench-changed',capability:'browserV1',value:{type:'state',value:window.browserState}},'*')")
    await until("document.querySelector('.browser-control-chip')?.textContent.includes('接管') && document.querySelectorAll('.browser-tab').length===2")
    assert.equal(await js("document.querySelector('#side > header') === null && document.querySelector('#side > footer') === null && getComputedStyle(document.querySelector('.viewport')).borderTopWidth === '0px'"), true)
    const bounds = await win.webContents.executeJavaScript('window.bounds')
    assert.equal(bounds.tabId,'controlled');assert.ok(bounds.bounds.x>300 && bounds.bounds.width>200)
    assert.equal(await js("document.querySelector('.browser-bar [aria-label=\"用默认浏览器打开\"]').disabled"), false)
    await js("document.querySelector('.browser-bar [aria-label=\"用默认浏览器打开\"]').click()")
    await js("document.querySelector('.browser-pane-zoom[aria-label=\"放大为全页\"]').click()")
    await until("document.querySelector('#im').dataset.browserZoomed === 'true' && getComputedStyle(document.querySelector('.chat')).display === 'none' && document.querySelector('.browser-pane-zoom')?.getAttribute('aria-label') === '收回工作面板'")
    await js("document.querySelector('.browser-pane-zoom[aria-label=\"收回工作面板\"]').click()")
    await until("!document.querySelector('#im').dataset.browserZoomed && getComputedStyle(document.querySelector('.chat')).display !== 'none'")
    assert.deepEqual(await win.webContents.executeJavaScript('window.lastExternalOpen'), { tabId: 'controlled' })
    assert.equal(await win.webContents.executeJavaScript('window.pageFrameCalls ?? 0'), 0)
    const liveFrameDataUrl = nativeImage.createFromBitmap(Buffer.from([0, 200, 120, 255]), { width: 1, height: 1 }).toDataURL()
    const vp = await js("(()=>{const r=document.querySelector('.viewport').getBoundingClientRect();return {left:r.left,top:r.top}})()") as { left: number; top: number }
    await win.webContents.executeJavaScript(`window.currentFrameDataUrl=${JSON.stringify(liveFrameDataUrl)};window.framePresentation={x:${vp.left + 1},y:${vp.top + 2},width:412,height:320};window.overlayEvents=[]`)
    await js("document.querySelector('#head [aria-label=聊天记录]').click()")
    await until("document.querySelector('dialog').open && !document.querySelector('.browser-freeze-frame').hidden")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.overlayEvents?.at(-1)===true)resolve(true);else if(Date.now()>end)reject(Error('overlay true timeout'));else setTimeout(check,15)}check()})")
    assert.equal(await js("document.querySelector('.browser-freeze-frame').getAttribute('src')"), liveFrameDataUrl)
    assert.equal(await js("(()=>{const img=document.querySelector('.browser-freeze-frame');return `${img.style.left}|${img.style.top}|${img.style.width}|${img.style.height}`})()"), '1px|2px|412px|320px')
    await js("document.querySelector('#editor .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open && document.querySelector('.browser-freeze-frame').hidden")
    assert.deepEqual(await win.webContents.executeJavaScript('window.overlayEvents'), [true, false])
    const callsBeforePopovers = await win.webContents.executeJavaScript('window.overlayEvents=[]; window.pageFrameCalls')
    await js("document.querySelector('[aria-label=\"历史记录\"]').click()")
    await until("document.querySelector('.browser-popover-card.library-card')?.innerText.includes('Example Docs')")
    await js("document.querySelector('.browser-history-row .browser-library-row-btn').click()")
    await until("document.querySelector('.browser-popover-card.library-card')?.innerText.includes('暂无浏览历史')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.lastLibraryCall'), { action: 'remove-history', id: 'h-1' })
    await js("document.querySelector('[aria-label=\"下载\"]').click()")
    await until("document.querySelector('.browser-popover-card.library-card')?.innerText.includes('report.pdf')")
    await js("document.querySelector('.browser-popover-head [aria-label=\"关闭\"]').click()")
    await until("document.querySelector('.browser-popover-layer').hidden && document.querySelector('.browser-freeze-frame').hidden")
    assert.equal(await win.webContents.executeJavaScript('window.pageFrameCalls'), callsBeforePopovers + 1)
    assert.deepEqual(await win.webContents.executeJavaScript('window.overlayEvents'), [true, false])
    await js("document.querySelector('.browser-tab-add').click()")
    await until("document.querySelectorAll('.browser-tab').length===3")
    assert.deepEqual(await win.webContents.executeJavaScript('window.createdBrowserTab'), { ownerSessionId: 'web' })
    await js("document.querySelector('.browser-tab[data-tab-id=\"controlled\"]').click()")
    await until("document.querySelector('.browser-control-chip')?.textContent.includes('接管')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.selectedBrowserTab'), { tabId: 'controlled' })
    await js("document.querySelector('.browser-control-chip').click()")
    await until("document.querySelector('.standby time')?.textContent")
    assert.equal(await win.webContents.executeJavaScript('window.control.action'),'takeover')
    await js("document.querySelector('#head [aria-label=\"浏览器分屏\"]').click()")
    await until("document.querySelector('#im').dataset.side === 'none' && document.querySelector('#head [aria-label=\"浏览器分屏\"]')?.getAttribute('aria-pressed') === 'false'")
    await js("document.querySelector('#head [aria-label=\"资料卡\"]').click()")
    await until("document.querySelector('#im').dataset.side === 'profile' && document.querySelector('#head [aria-label=\"资料卡\"]')?.getAttribute('aria-pressed') === 'true'")
    await win.webContents.executeJavaScript("snap.routines=[{id:'r-gh',title:'HBS 上游兼容与安全巡检',prompt:'检查仓库',status:'active',revision:1,nextRunAt:Date.now()+3600000,checkedAt:Date.now(),baselineObservation:'Electron 45.6.0',watchMode:true,callOnTrigger:false,urgent:false,timing:{kind:'interval',at:Date.now(),everyMs:43200000},signInRequired:{url:'https://github.com/login',reason:'需登录 GitHub'}}];push({changed:true})")
    await until("!!document.querySelector('.signin-alert')")
    await js("document.querySelector('.signin-alert').click()")
    await until("document.querySelector('dialog').classList.contains('doc-modal') && document.querySelector('.routine-signin')?.innerText.includes('需登录 GitHub') && document.querySelector('.routine-baseline')?.innerText.includes('45.6.0') && document.querySelector('[data-routine-runs]')?.innerText.includes('Electron 45.6.0')")
    await js("document.querySelector('.routine-signin button').click()")
    await until("document.querySelector('#im').dataset.side==='browser'")
    assert.deepEqual(await win.webContents.executeJavaScript('window.openedBrowser'), { sessionId: 'web', url: 'https://github.com/login' })
    await js("document.querySelector('#head [aria-label=\"浏览器分屏\"]').click()")
    await until("document.querySelector('#im').dataset.side === 'none'")
    await js("document.querySelector('#head [aria-label=\"资料卡\"]').click()")
    await until("document.querySelector('#im').dataset.side === 'profile'")
    await js("[...document.querySelectorAll('.profile-link')].find(x=>x.innerText.includes('近期活动')).click()")
    await until("document.querySelector('#editor').innerText.includes('复查全部巡检')")
    await js("[...document.querySelectorAll('#editor .activity-toolbar button')].find(b=>b.textContent==='新建例程').click()")
    await until("!!document.querySelector('#editor input[type=number]')")
    assert.equal(await js("document.querySelector('.template-chip')"), null)
    await js(`{
      const set=(label,v)=>{ const select=document.querySelector('#editor select[aria-label="'+label+'"]');select.value=v;select.dispatchEvent(new Event('change')) }
      set('频率','interval');set('执行方式','github');set('结束条件','time')
      const times=document.querySelectorAll('#editor input[type=datetime-local]')
      times[0].value='2099-05-10T12:30';times[1].value='2099-05-10T13:00'
      const interval=document.querySelector('#editor input[type=number]');interval.value='5';interval.dispatchEvent(new Event('input'))
      document.querySelectorAll('#editor textarea')[1].value='org/one'
      ;[...document.querySelectorAll('#editor button')].find(b=>b.textContent==='检查后台能力').click()
    }`)
    await until("document.querySelector('#editor').innerText.includes('共 7 次') && document.querySelector('#editor').innerText.includes('secretary_github')")
    assert.ok(await js("document.querySelector('#editor').innerText.includes('GitHub 匿名 API') && document.querySelector('#editor').innerText.includes('本地配置通过')"))
    assert.deepEqual(await win.webContents.executeJavaScript("window.routineCall.plan.github.repos"),['org/one'])
    await js("document.querySelector('#editor .form-head button').click()")
    await until("document.querySelector('#editor').innerText.includes('复查全部巡检')")
    await js("[...document.querySelectorAll('#editor .activity-toolbar button')].find(b=>b.textContent==='复查全部巡检').click()")
    await until("!document.querySelector('dialog').open")
    assert.deepEqual(await win.webContents.executeJavaScript('window.routineCall'), { action: 'run_all' })
    await win.webContents.executeJavaScript("snap.routines=[];push({changed:true})")
    await until("!document.querySelector('.signin-alert')")
    await js("document.querySelector('.work-accounts-link').click()")
    await until("document.querySelector('#editor').innerText.includes('专属 GitHub 账号') && document.querySelector('[data-browser-sites]')?.innerText.includes('抖音创作者中心')")
    await js("[...document.querySelectorAll('#editor .settings-row')].find(b=>b.innerText.includes('专属 GitHub 账号')).click()")
    await until("!!document.querySelector('[data-connect-gh-cli]')")
    await js("document.querySelector('[data-connect-gh-cli]').click()")
    await until("document.querySelector('[data-gh-repos]')?.innerText.includes('org/hbs')")
    await js("const pwd=document.querySelector('#editor input[type=password]');pwd.value='ghp_secret_9999';const ta=document.querySelector('#editor textarea');ta.value='org/hbs';document.querySelector('[data-gh-enabled]').checked=true;document.querySelector('#editor footer .primary').click()")
    await until("document.querySelector('#editor').innerText.includes('@hbs-bot')")
    assert.equal(await win.webContents.executeJavaScript('window.workAccountCall.action'), 'save_github')
    await js("[...document.querySelectorAll('#editor .settings-row')].find(b=>b.innerText.includes('专属工作邮箱')).click()")
    await until("!!document.querySelector('[data-oauth-google]') && !!document.querySelector('[data-oauth-microsoft]')")
    await js("const em=document.querySelector('[data-email-address]');em.value='demo@qq.com';em.dispatchEvent(new Event('blur'))")
    await until("document.querySelector('[data-email-provider-tip]')?.innerText.includes('qq.com') && !!document.querySelector('[data-open-mail-settings]')")
    assert.equal(await js("document.querySelector('.email-server-details').open"), false)
    await js("document.querySelector('#editor .form-head button:first-child').click()")
    await until("document.querySelector('#editor').innerText.includes('专属 GitHub 账号')")
    await js("document.querySelector('#editor .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open")
    await js("document.querySelector('[data-session=chief]').click()")
    await win.webContents.executeJavaScript("chats.chief.push({id:'pr-msg',role:'assistant',text:'PR #42 审查通过，建议合并。',at:Date.now(),proposals:[{id:'prop-42',channel:'github',kind:'pr_review',status:'pending',decisionMode:'confirm',title:'org/hbs#42 · Fix race',summary:'CI 全绿，改动安全',recommendedAction:'merge',createdAt:Date.now(),github:{repo:'org/hbs',pullNumber:42,headSha:'abcdef123456',mergeMethod:'squash'}}]});push({type:'history',sessionId:'chief'})")
    await until("!!document.querySelector('.proposal-card.pending')")
    await js("[...document.querySelectorAll('.proposal-card .proposal-actions button')].find(b=>b.textContent==='同意合并').click()")
    await until("document.querySelector('.proposal-card.executed')?.innerText.includes('已合并 org/hbs#42')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.resolvedProposal'), { id: 'prop-42', action: 'merge' })
    await win.webContents.executeJavaScript("chats.chief.push({id:'ext-prop-msg',role:'assistant',text:'扩展请求确认。',at:Date.now(),proposals:[{id:'prop-ext-1',channel:'extension:demo.mod',kind:'extension_action',status:'pending',decisionMode:'confirm',title:'确认同步日程',summary:'来自扩展 demo.mod',actionLabel:'放行处理',createdAt:Date.now()}]});push({type:'history',sessionId:'chief'})")
    await until("!!document.querySelector('.proposal-card[data-proposal-id=\"prop-ext-1\"].pending')")
    assert.ok(await js("document.querySelector('.proposal-card[data-proposal-id=\"prop-ext-1\"]').innerText.includes('扩展动作 · demo.mod')"))
    await js("[...document.querySelectorAll('.proposal-card[data-proposal-id=\"prop-ext-1\"] .proposal-actions button')].find(b=>b.textContent==='放行处理').click()")
    await until("document.querySelector('.proposal-card[data-proposal-id=\"prop-ext-1\"].confirmed')?.innerText.includes('已确认')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.resolvedProposal'), { id: 'prop-ext-1', action: 'confirm' })
    await js("document.querySelector('[data-session=web]').click()")
    await win.webContents.executeJavaScript("frame.contentWindow.postMessage({channel:'hbs:ui-environment',theme:'eink',language:'en-US',tokens:{}},'*')")
    await until("document.body.innerText.includes('Recent activity') && document.documentElement.dataset.theme==='eink'")
    for (const theme of ['light','dark','paper','eink']) {
      await win.webContents.executeJavaScript(`frame.contentWindow.postMessage({channel:'hbs:ui-environment',theme:${JSON.stringify(theme)},language:'zh-CN',tokens:{}},'*')`)
      await until(`document.documentElement.dataset.theme===${JSON.stringify(theme)} && document.documentElement.scrollWidth===innerWidth`)
    }
    win.setContentSize(530,650)
    await layout(true,false)
    await until("innerWidth<600 && document.documentElement.scrollWidth===innerWidth")
    assert.ok(await js("{const chat=document.querySelector('.chat').getBoundingClientRect(),composer=document.querySelector('#composer').getBoundingClientRect();Math.abs(chat.x + chat.width/2 - composer.x - composer.width/2)<1}"))
    await layout(false,false)
    win.setContentSize(1260,800)
    await until("innerWidth>=1200")
    await js("document.querySelector('[aria-label=新建专职分身]').click()")
    await until("document.querySelector('dialog').textContent.includes('新建专职分身')")
    await js("const inputs=document.querySelectorAll('dialog input');inputs[0].value='剪辑分身';inputs[1].value='整理素材';document.querySelector('dialog footer .primary').click()")
    await until("!document.querySelector('dialog').open && document.querySelector('#threads').textContent.includes('剪辑分身')")
    await win.webContents.executeJavaScript("threads.push({id:'topic-1',sessionId:'topic-1',kind:'topic',name:'旅行安排',avatar:'preset:bean',updatedAt:1235,unreadCount:0,lastMessagePreview:'',busy:false});chats['topic-1']=[];push({changed:true})")
    await until("!!document.querySelector('[data-session=topic-1]')")
    await js("document.querySelector('[data-session=topic-1]').click()")
    await until("document.querySelector('.head-name').textContent === '旅行安排'")
    await js("document.querySelector('[data-session=topic-1]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:55,clientY:120}))")
    await js("[...document.querySelectorAll('#menu button')].find(b=>b.textContent==='移除事项').click()")
    await until("document.querySelector('dialog').textContent.includes('移除此事项对话')")
    await js("document.querySelector('dialog footer .primary').click()")
    await until("!document.querySelector('dialog').open && document.querySelector('.head-name').textContent === '阿青'")
    assert.equal(await js("document.querySelector('#status').textContent.includes('此联系人不可用')"), false)
    await js("document.querySelector('[data-session=web]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:55,clientY:120}))")
    assert.ok(await js("document.querySelector('#menu').innerText.includes('删除分身') && document.querySelector('#menu').innerText.includes('查看历史篇章')"))
    await js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
    await js("document.querySelector('[aria-label=助手中心管理]').click()")
    await until("[...document.querySelectorAll('.tabs button')].map(item=>item.textContent).join(',')==='账号,模型,记忆,分身,例程,归档'")
    assert.equal(await js("(()=>{const tabs=document.querySelector('.tabs');return tabs.scrollWidth<=tabs.clientWidth})()"), true)
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='归档').click()")
    await until("document.querySelector('[data-archive-list]')?.innerText.includes('旅行安排')")
    await js("[...document.querySelectorAll('[data-lifecycle-session=topic-1] button')].find(b=>b.textContent.includes('恢复')).click()")
    await until("!!document.querySelector('[data-session=topic-1]')")
    await js("document.querySelector('#editor .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open")
    await js("document.querySelector('[data-session=chief]').click()")
    await until("document.querySelector('.head-name').textContent === '阿青' && !!document.querySelector('[data-message=hello]')")
    await win.webContents.executeJavaScript(`
      chats.chief.push({
        id: 'ui-msg',
        role: 'assistant',
        text: '',
        at: 5678,
        uiArtifacts: [{
          artifactId: 'ui-trip-1',
          revision: 2,
          title: '周末行程看板',
          summaryText: '第一天：西湖徒步与茶园\\n第二天：博物馆与返程高铁\\n预算合计：1280 元，含酒店与餐饮预估明细。',
          preferredLayout: 'wide',
          sourceSessionId: 'coding-trip',
          canJumpToCodingSession: true,
        }],
      });
      push({ type: 'history', sessionId: 'chief' });
    `)
    await until("!!document.querySelector('.ui-artifact-card[data-ui-artifact=\"ui-trip-1\"]')")
    assert.equal(await js("document.querySelector('.ui-artifact-card').dataset.expanded"), 'false')
    await js("document.querySelector('.ui-artifact-toggle').click()")
    assert.equal(await js("document.querySelector('.ui-artifact-card').dataset.expanded"), 'true')
    assert.equal(await js("document.querySelector('.ui-artifact-toggle').getAttribute('aria-expanded')"), 'true')
    await js("document.querySelector('.ui-artifact-actions .primary').click()")
    const openedUiArtifact = await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+3000;function poll(){if(window.lastUiArtifact)resolve(window.lastUiArtifact);else if(Date.now()>end)reject(Error('Timed out waiting for lastUiArtifact'));else setTimeout(poll,15)}poll()})`)
    assert.equal(openedUiArtifact.sessionId, 'chief')
    assert.equal(openedUiArtifact.messageId, 'ui-msg')
    assert.equal(openedUiArtifact.artifactId, 'ui-trip-1')
    assert.equal(openedUiArtifact.revision, 2)
    await win.webContents.executeJavaScript(`
      push({
        type: 'ui-artifact-draft',
        sessionId: 'chief',
        messageId: 'ui-msg',
        artifactId: 'ui-trip-1',
        revision: 2,
        title: '周末行程看板',
        mode: 'attach_quote',
        summaryText: '预算合计：1280 元',
      });
    `)
    await until("document.querySelector('#quote-draft').textContent.includes('周末行程看板') && document.querySelector('#draft').value.includes('预算合计：1280 元')")
    // Verify specialist delegation card jump, pending decision contact badge, and inline video markers
    await win.webContents.executeJavaScript(`
      threads.find(t=>t.sessionId==='web').pendingDecisionCount = 1;
      chats.chief.push({
        id: 'del-msg',
        role: 'assistant',
        text: '已交给网页分身核查。',
        at: 6000,
        delegations: [{ sessionId: 'web', specialistId: 'web', name: '小蓝', status: 'running' }],
      });
      chats.chief.push({
        id: 'vid-msg',
        role: 'assistant',
        text: '粗剪结果已生成。',
        at: 6001,
        attachments: [{ name: 'demo.mp4', mimeType: 'video/mp4', size: 102400, kind: 'video', durationSec: 95, hasPoster: true, markers: [{ timeSec: 12, label: '精彩开场' }, { timeSec: 48, label: '高光片段' }] }],
      });
      push({ changed: true });
    `)
    await until("document.querySelector('[data-session=web]')?.textContent.includes('等待你的批准') && !!document.querySelector('.delegation-card[data-delegation-session=\"web\"]') && document.querySelectorAll('.im-media-marker-chip').length===2")
    await js("document.querySelector('.delegation-card[data-delegation-session=\"web\"]').click()")
    await until("document.querySelector('.head-name').textContent === '小蓝'")
    // Verify rich Markdown (KaTeX, code wrap/fold/copy, citations/sources, inline file pills, sign-in bar, timeRange quote, recentMessageCount, and fileLeasesV1)
    await js("document.querySelector('[data-session=chief]').click()")
    await until("document.querySelector('.head-name').textContent === '阿青'")
    const longCode = Array.from({ length: 32 }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`).join('\n')
    const richBody = `结果见 $E=mc^2$ 与参考资料。\n\n$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\n\n查看 \`src/app.ts:12-20\` 与 \`missing/nope.ts\`，或访问 [官方文档](https://docs.example.com/guide)。\n\n\`\`\`ts\n${longCode}\n\`\`\``
    const citationOffset = richBody.indexOf('。')
    await win.webContents.executeJavaScript(`
      snap.routines=[{id:'r-signin',title:'评论区巡检',prompt:'巡检评论',status:'active',revision:1,nextRunAt:Date.now()+3600000,checkedAt:Date.now(),baselineObservation:null,watchMode:true,callOnTrigger:false,urgent:false,signInRequired:{url:'https://x.com/login',reason:'会话已过期'}}];
      chats.chief.push(
        {
          id: 'rich-msg',
          role: 'assistant',
          text: ${JSON.stringify(richBody)},
          at: 6100,
          sources: [{ id: 's1', url: 'https://docs.example.com/ref', title: '参考文档', domain: 'docs.example.com', snippet: '关键参数说明', openable: true }],
          citations: [{ startOffset: 0, endOffset: ${citationOffset}, sourceIds: ['s1'] }],
        },
        {
          id: 'signin-msg',
          role: 'assistant',
          text: '[需登录核验] 例程「评论区巡检」在 https://x.com/login 需要重新登录。',
          at: 6101,
        }
      );
      push({ changed: true });
    `)
    await until("!!document.querySelector('[data-message=rich-msg] .katex') && !!document.querySelector('[data-message=rich-msg] .hbs-rich-file-pill[data-candidate=\"src/app.ts\"]')")
    assert.equal(await js("document.querySelectorAll('[data-message=rich-msg] .hbs-rich-math-block .katex').length >= 1"), true)
    assert.equal(await js("document.querySelector('[data-message=rich-msg] .hbs-rich-file-pill[data-candidate=\"missing/nope.ts\"]')"), null)
    assert.equal(await js("[...document.querySelectorAll('[data-message=rich-msg] code')].some(c => c.textContent === 'missing/nope.ts')"), true)
    await win.webContents.executeJavaScript('window.lastCopied=undefined')
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-math-copy').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastCopied!==undefined)resolve(true);else if(Date.now()>end)reject(Error('Missing lastCopied'));else setTimeout(check,10)}check()})")
    assert.equal(await win.webContents.executeJavaScript('window.lastCopied'), '\\int_0^1 x^2\\,dx = \\frac{1}{3}')
    assert.equal(await js("document.querySelector('[data-message=rich-msg] .hbs-rich-code').dataset.folded"), 'true')
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-code-fold').click()")
    assert.equal(await js("document.querySelector('[data-message=rich-msg] .hbs-rich-code').dataset.folded"), 'false')
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-code-btn[aria-pressed]').click()")
    assert.equal(await js("document.querySelector('[data-message=rich-msg] .hbs-rich-code').dataset.wrap"), 'true')
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-citation').dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }))")
    await until("document.querySelector('.hbs-rich-hovercard[role=tooltip]')?.textContent.includes('参考文档')")
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-citation').dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }))")
    await win.webContents.executeJavaScript('window.lastFileAct=null; window.lastMediaPreview=null')
    await js("document.querySelector('[data-message=rich-msg] .hbs-rich-file-pill[data-candidate=\"src/app.ts\"]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.lastFileAct && window.lastMediaPreview?.items?.[0]?.name==='app.ts')resolve(true);else if(Date.now()>end)reject(Error('Missing file pill preview'));else setTimeout(check,15)}check()})")
    assert.deepEqual(await win.webContents.executeJavaScript('window.lastFileAct'), { sessionId: 'chief', messageId: 'rich-msg', candidate: 'src/app.ts', revision: 'rev-1', action: 'preview', startLine: 12, endLine: 20 })
    // Test mediaPreviewV1 timeRange quote event on video message
    await win.webContents.executeJavaScript('window.lastMediaPreview=null')
    await js("document.querySelector('[data-message=vid-msg] .im-video-expand').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.lastMediaPreview?.items?.[0]?.id==='vid-msg:0')resolve(true);else if(Date.now()>end)reject(Error('Missing video preview open'));else setTimeout(check,15)}check()})")
    await win.webContents.executeJavaScript("frame.contentWindow.postMessage({channel:'hbs:workbench-changed',capability:'mediaPreviewV1',value:{type:'quote',sessionId:'preview-1',itemId:'vid-msg:0',timeRange:{startSec:12,endSec:25,label:'高光'}}},'*')")
    await until("document.querySelector('#quote-draft').textContent.includes('00:12–00:25 · 高光') && document.querySelector('#draft').value.includes('demo.mp4 [00:12–00:25 · 高光]')")
    await js("document.querySelector('#quote-draft button').click(); const d=document.querySelector('#draft'); d.value=''; d.dispatchEvent(new Event('input'))")
    // Test inline sign-in recovery bar
    await until("document.querySelectorAll('[data-message=signin-msg] .signin-actions button').length === 2")
    await win.webContents.executeJavaScript('window.openedBrowser=null; window.routineCall=null')
    await js("document.querySelector('[data-message=signin-msg] .signin-actions .primary').click()")
    await until("document.querySelector('#im').dataset.side==='browser'")
    assert.deepEqual(await win.webContents.executeJavaScript('window.openedBrowser'), { sessionId: 'chief', url: 'https://x.com/login' })
    await js("document.querySelector('#head [aria-label=\"浏览器分屏\"]').click()")
    await until("document.querySelector('#im').dataset.side === 'none'")
    await js("document.querySelector('[data-message=signin-msg] .signin-actions button:last-child').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.routineCall?.action==='clear_sign_in')resolve(true);else if(Date.now()>end)reject(Error('Missing clear_sign_in'));else setTimeout(check,15)}check()})")
    assert.deepEqual(await win.webContents.executeJavaScript('window.routineCall'), { action: 'clear_sign_in', id: 'r-signin', runNow: true })
    // Test Chief 3-tier approvalMode + custom recentMessageCount instant auto-save + autostart device toggle
    await js("if(!document.querySelector('.pills'))document.querySelector('[aria-label=资料卡]').click();document.querySelector('.pills button:last-child').click()")
    await until("document.querySelector('dialog').textContent.includes('主聊活跃时长') && document.querySelector('dialog').textContent.includes('替我批准')")
    await js("const selects=[...document.querySelectorAll('dialog select')]; const approvalSel=selects.at(-2); approvalSel.value='approve_for_me'; approvalSel.dispatchEvent(new Event('change')); const ctxSel=selects.at(-1); ctxSel.value='30'; ctxSel.dispatchEvent(new Event('change')); const custom=document.querySelector('[data-context-setting=recentMessageCount]'); custom.value='36'; custom.dispatchEvent(new Event('change'))")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.updatedProfile?.approvalMode==='approve_for_me' && window.updatedProfile?.recentMessageCount===36)resolve(true);else if(Date.now()>end)reject(Error('Missing auto-saved approvalMode/cold messages'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('dialog .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open")
    await js("if(!document.querySelector('.device-row'))document.querySelector('[aria-label=资料卡]').click();document.querySelector('.device-row').click()")
    await until("document.querySelector('dialog').textContent.includes('开机自动启动')")
    await js("const checks=[...document.querySelectorAll('dialog input[type=checkbox]')]; checks.at(-1).click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastDeviceCall?.device==='autostart' && window.lastDeviceCall?.enabled===true)resolve(true);else if(Date.now()>end)reject(Error('Missing autostart setDevice'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('dialog .form-head button:last-child').click()")
    await until("!document.querySelector('dialog').open")
    // Test zero-Base64 fileLeasesV1 pick + send + host drop handshake
    await win.webContents.executeJavaScript("window.beforeLeaseSnaps=window.snapshotCalls??0; frame.contentWindow.postMessage({channel:'hbs:app-ready',capabilities:{assistantHubV1:'read-write',browserV1:'read-write',mediaPreviewV1:'read-write',fileLeasesV1:'read',connectionsV1:'read-write'}},'*'); window.sent=null; window.dropTargetEvents=[]")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if((window.snapshotCalls??0)>window.beforeLeaseSnaps)resolve(true);else if(Date.now()>end)reject(Error('Timed out waiting for app-ready refresh'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('#tools [aria-label=添加]').click(); [...document.querySelectorAll('#menu button')].find(b=>b.textContent==='添加图片或文件').click()")
    await until("document.querySelector('#files').textContent.includes('clip-big')")
    await js("document.querySelector('#send button').onclick()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.sent?.attachments?.[0]?.leaseId==='lease-clip-1')resolve(true);else if(Date.now()>end)reject(Error('Missing lease attachment send'));else setTimeout(check,15)}check()})")
    assert.equal(await win.webContents.executeJavaScript("Object.hasOwn(window.sent.attachments[0], 'content')"), false)
    await js("(()=>{const dt=new DataTransfer();dt.items.add(new File(['v'],'host.mov',{type:'video/quicktime'}));document.querySelector('#flow').dispatchEvent(new DragEvent('dragenter',{bubbles:true,cancelable:true,dataTransfer:dt}))})()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+5000;function check(){if(window.dropTargetEvents?.at(-1)===true)resolve(true);else if(Date.now()>end)reject(Error('Missing file-leases:drop-target active'));else setTimeout(check,15)}check()})")
    await win.webContents.executeJavaScript("frame.contentWindow.postMessage({channel:'hbs:file-leases-drop-end'},'*'); frame.contentWindow.postMessage({channel:'hbs:workbench-changed',capability:'fileLeasesV1',value:{type:'dropped',leases:[{leaseId:'lease-drop-2',name:'host.mov',size:4096,mtimeMs:1700000000000,mimeType:'video/quicktime',streamUrl:'hbs-extension://fixture/__file-lease/lease-drop-2'}]}},'*')")
    await until("document.querySelector('#files').textContent.includes('host')")
    await js("document.querySelector('#files [aria-label=移除附件]').click()")
    await until("document.querySelectorAll('#files .draft-attachment').length===0")
    assert.deepEqual(await win.webContents.executeJavaScript('window.revokedLeases'), ['lease-drop-2'])
    // Stage A: layered Accounts UI, merged OAuth scopes, Google CLI, intent dry-run, sleep notice, proactive controls, editable/batch proposals & proactive cards
    await js("document.querySelector('[aria-label=助手中心管理]').click()")
    await until("document.querySelector('.mcp-connections-slot')?.textContent.includes('Linear MCP') && !document.querySelector('[data-browser-companion-card]') && !document.querySelector('[data-browser-import-card]') && document.querySelector('[data-site-id=\"douyin\"] [data-companion-ready=\"true\"]')?.textContent.includes('主力浏览器已就绪') && document.querySelector('[data-intent-suggestions]')?.textContent.includes('帮我留意需要处理的邮件')")
    await win.webContents.executeJavaScript(`
      browserSitesList = browserSitesList.map(s => s.id === 'github' ? { ...s, companionTabAvailable: true } : s);
      window.companionFixtureState = {
        extensionId: 'jojboemgiaciopjhfckcifdkmlbifpac',
        extensionDir: 'E:/CompanionExt',
        browserDetected: { chrome: true, edge: true },
        registrations: { chrome: 'registered', edge: 'registered' },
        profiles: [{
          profileId: 'p1',
          profileName: 'Chrome · 12345678',
          browser: 'chrome',
          allowNewTabs: false,
          tabs: [
            { target: { engine: 'companion', profileId: 'p1', tabId: '7' }, browser: 'chrome', profileName: 'Chrome · 12345678', url: 'https://creator.douyin.com/', title: '抖音创作者中心', active: false, windowId: 1, managed: false, documentRevision: 1, phase: 'waiting' },
            { target: { engine: 'companion', profileId: 'p1', tabId: '8' }, browser: 'chrome', profileName: 'Chrome · 12345678', url: 'https://github.com/org/hbs', title: 'GitHub', active: true, windowId: 1, managed: false, documentRevision: 1, phase: 'waiting' }
          ]
        }]
      };
      frame.contentWindow.postMessage({ channel: 'hbs:workbench-changed', capability: 'browserV1', value: { type: 'state', value: { tabs: [], companion: window.companionFixtureState } } }, '*');
    `)
    await until("document.querySelector('[data-site-id=\"github\"] [data-companion-ready=\"true\"]')?.textContent.includes('主力浏览器已就绪')")
    await js("document.querySelector('[data-dry-run-btn]').click()")
    await until("document.querySelector('[data-dry-run-result=\"verified\"]')?.textContent.includes('合同签署截止提醒')")
    await js("[...document.querySelectorAll('#editor .settings-row')].find(b=>b.innerText.includes('专属工作邮箱')).click()")
    await until("document.querySelectorAll('[data-oauth-capabilities] input[type=checkbox]').length === 5 && !!document.querySelector('[data-connect-google-cli]')")
    await js("document.querySelector('[data-connect-google-cli]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.workAccountCall?.action==='connect_cli' && window.workAccountCall?.provider==='google' && window.workAccountCall?.confirmed===true)resolve(true);else if(Date.now()>end)reject(Error('Missing Google CLI connect'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('#editor .form-head button:first-child').click()")
    await until("[...document.querySelectorAll('.tabs button')].some(item=>item.textContent==='例程')")
    await js("[...document.querySelectorAll('.tabs button')].find(b=>b.textContent==='例程').click()")
    await until("!!document.querySelector('[data-sleep-notice]') && !!document.querySelector('[data-proactive-card]')")
    await js("document.querySelector('[data-ack-sleep-notice]').click()")
    await until("!document.querySelector('[data-sleep-notice]')")
    assert.equal(await win.webContents.executeJavaScript('window.ackedSleepNotice'), true)
    await js("document.querySelector('[data-proactive-toggle]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.updatedProfile?.proactiveResearch?.enabled===true)resolve(true);else if(Date.now()>end)reject(Error('Missing proactiveResearch enabled'));else setTimeout(check,10)}check()})")
    await js("document.querySelector('[data-manage-muted]').click()")
    await until("document.querySelector('.proactive-muted-list')?.textContent.includes('AWS 账单通知')")
    await js("document.querySelector('.proactive-muted-row button').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastProactiveFeedback?.action==='unmute_matter' && window.lastProactiveFeedback?.matterKey==='m-aws')resolve(true);else if(Date.now()>end)reject(Error('Missing unmute_matter'));else setTimeout(check,10)}check()})")
    await until("document.querySelector('#editor').innerText.includes('评论区巡检')")
    await js("[...document.querySelectorAll('#editor .settings-row')].find(b=>b.innerText.includes('评论区巡检')).click()")
    await until("document.querySelector('[data-run-receipt]')?.textContent.includes('定时巡检到期') && document.querySelector('.doc-run-badge[data-outcome=\"unavailable\"]')?.textContent.includes('未检查')")
    await js("document.querySelector('#editor').dispatchEvent(new MouseEvent('click',{clientX:0,clientY:0,bubbles:true}))")
    await until("!document.querySelector('dialog').open")
    await win.webContents.executeJavaScript(`
      chats.chief.push(
        {
          id: 'compose-msg',
          role: 'assistant',
          text: '已拟好新邮件草稿。',
          at: 6200,
          proposals: [{
            id: 'prop-compose-1',
            channel: 'email',
            kind: 'email_compose',
            status: 'pending',
            decisionMode: 'confirm',
            title: '发送项目周报',
            summary: '发给 Alice 的进度同步邮件',
            recommendedAction: 'confirm',
            requiresScopeUpgrade: true,
            editableDraft: { to: 'alice@example.com', cc: '', subject: '周报初稿', body: '本周进展顺利。' },
            createdAt: 6200,
          }],
        },
        {
          id: 'batch-msg',
          role: 'assistant',
          text: '请勾选要执行的批量维护动作。',
          at: 6201,
          proposals: [{
            id: 'prop-batch-1',
            channel: 'extension:ops.bot',
            kind: 'extension_action',
            actionLabel: '放行所选',
            status: 'pending',
            decisionMode: 'confirm',
            title: '批量维护检查',
            summary: '来自扩展 ops.bot',
            recommendedAction: 'confirm',
            batchItems: [
              { id: 'b1', label: '清理临时缓存', detail: '释放 120 MB', defaultSelected: true },
              { id: 'b2', label: '重启测试服务', detail: '中断约 3 秒', defaultSelected: true },
            ],
            createdAt: 6201,
          }],
        },
        {
          id: 'proactive-msg',
          role: 'assistant',
          text: '检测到 AWS Lightsail 即将续费。',
          at: 6202,
          proactiveMeta: {
            matterKey: 'm-lightsail',
            sourceId: 'email',
            sourceLabel: 'Gmail',
            whyYouSeeThis: '与你关注的服务器部署直接相关',
            evidence: ['AWS 续费通知邮件', '记忆：正在评估 Lightsail'],
          },
        }
      );
      push({ type: 'history', sessionId: 'chief' });
    `)
    await until("!!document.querySelector('[data-proposal-id=\"prop-compose-1\"] [data-proposal-upgrade-scope]') && document.querySelectorAll('[data-proposal-id=\"prop-batch-1\"] [data-batch-item]').length===2 && !!document.querySelector('[data-message=proactive-msg]')")
    await win.webContents.executeJavaScript('window.workAccountCall=null')
    await js("document.querySelector('[data-proposal-id=\"prop-compose-1\"] [data-proposal-upgrade-scope]').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.workAccountCall?.action==='upgrade_scopes' && window.workAccountCall?.capabilities?.includes('mail.send'))resolve(true);else if(Date.now()>end)reject(Error('Missing upgrade_scopes'));else setTimeout(check,10)}check()})")
    await win.webContents.executeJavaScript('window.resolvedProposal=null')
    await js("[...document.querySelectorAll('[data-proposal-id=\"prop-compose-1\"] .proposal-actions button')].find(b=>b.textContent==='编辑草稿').click()")
    await until("!!document.querySelector('[data-proposal-field=\"subject\"]')")
    await js("document.querySelector('[data-proposal-field=\"subject\"]').value='最终周报'; document.querySelector('[data-proposal-field=\"body\"]').value='已修改正文'; document.querySelector('#editor footer .primary').click()")
    await until("!document.querySelector('dialog').open && document.querySelector('[data-proposal-id=\"prop-compose-1\"]').classList.contains('executed')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.resolvedProposal'), {
      id: 'prop-compose-1',
      action: 'confirm',
      draftPatch: { to: 'alice@example.com', cc: '', subject: '最终周报', body: '已修改正文' },
    })
    await win.webContents.executeJavaScript('window.resolvedProposal=null')
    await js("document.querySelector('[data-proposal-id=\"prop-batch-1\"] [data-batch-item=\"b2\"]').click(); [...document.querySelectorAll('[data-proposal-id=\"prop-batch-1\"] .proposal-actions button')].find(b=>b.textContent==='放行所选').click()")
    await until("document.querySelector('[data-proposal-id=\"prop-batch-1\"]').classList.contains('confirmed')")
    assert.deepEqual(await win.webContents.executeJavaScript('window.resolvedProposal'), {
      id: 'prop-batch-1',
      action: 'confirm',
      selectedItemIds: ['b1'],
    })
    await win.webContents.executeJavaScript('window.lastProactiveFeedback=null')
    assert.equal(await js("document.querySelector('[data-message=proactive-msg] .bubble').innerText"), '检测到 AWS Lightsail 即将续费。')
    await js("document.querySelector('[data-message=proactive-msg] [aria-label=更多消息操作]').click();[...document.querySelectorAll('#menu button')].find(b=>b.textContent==='静音此主题').click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastProactiveFeedback?.action==='mute_matter' && window.lastProactiveFeedback?.matterKey==='m-lightsail')resolve(true);else if(Date.now()>end)reject(Error('Missing mute_matter'));else setTimeout(check,10)}check()})")
    await win.webContents.executeJavaScript('window.lastProactiveFeedback=null')
    await js("document.querySelector('[data-message=proactive-msg]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:200}));[...document.querySelectorAll('#menu button')].find(b=>b.textContent.includes('停止后台查看此来源')).click()")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.lastProactiveFeedback?.action==='stop_source' && window.lastProactiveFeedback?.sourceId==='email')resolve(true);else if(Date.now()>end)reject(Error('Missing stop_source'));else setTimeout(check,10)}check()})")
    await win.webContents.executeJavaScript(`
      chats.chief=[];
      snap.chapters=[];
      snap.profile.onboardingDismissed=false;
      if(snap.workAccounts?.github)snap.workAccounts.github.hasToken=false;
      window.updatedProfile=null;
      push({changed:true});
      push({type:'history',sessionId:'chief'});
    `)
    await until("!!document.querySelector('[data-onboarding-guide]') && !!document.querySelector('[data-onboarding-gh-cli]')")
    await js("document.querySelector('[data-onboarding-skip]').click()")
    await until("!document.querySelector('[data-onboarding-guide]')")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.updatedProfile?.onboardingDismissed===true)resolve(true);else if(Date.now()>end)reject(Error('Missing onboardingDismissed after skip'));else setTimeout(check,10)}check()})")
    await win.webContents.executeJavaScript(`
      snap.profile.onboardingDismissed=false;
      window.updatedProfile=null;
      push({changed:true});
      push({type:'history',sessionId:'chief'});
    `)
    await until("!!document.querySelector('[data-onboarding-guide]')")
    await js("document.querySelector('#draft').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))")
    await until("!document.querySelector('[data-onboarding-guide]')")
    await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{const end=Date.now()+3000;function check(){if(window.updatedProfile?.onboardingDismissed===true)resolve(true);else if(Date.now()>end)reject(Error('Missing onboardingDismissed after outside click'));else setTimeout(check,10)}check()})")
    const page=path.join(directory,'microphone.html')
    await writeFile(page,'<!doctype html><title>Permission fixture</title><iframe srcdoc="<p>Embedded frame</p>" allow="microphone"></iframe>')
    const host=new BrowserWindow({show:false,webPreferences:{partition:'secretary-media-test',sandbox:true}})
    try {
      installHostPagePermissions(host.webContents.session,()=>host,createHostPinnedAppLocation({packagedEntryPath:page}))
      await host.loadFile(page)
      const capture=(audio:boolean,video:boolean)=>'(async()=>{try {const s=await navigator.mediaDevices.getUserMedia('+JSON.stringify({audio,video})+');const kinds=s.getTracks().map(t=>t.kind);s.getTracks().forEach(t=>t.stop());return kinds} catch(e){return e.name}})()'
      assert.deepEqual(await host.webContents.executeJavaScript(capture(true,false)),['audio'])
      assert.equal(await host.webContents.executeJavaScript(capture(true,true)),'NotAllowedError')
      assert.equal(await host.webContents.mainFrame.frames[0].executeJavaScript(capture(true,false)),'NotAllowedError')
    } finally {host.destroy()}
    const invitation = { id: 'fixture', sessionId: 'chief', name: '阿青', avatar: '青', voice: '', reason: '<script>unsafe</script>', openingMessage: '早安', state: 'ringing' as const, desktop: true, sound: false }
    let reply: boolean | undefined
    const popup = showSecretaryIncomingWindow(invitation, accepted => { reply = accepted })
    popup.showInactive = () => {}
    await new Promise<void>(resolve => popup.webContents.once('did-finish-load', () => resolve()))
    const body = await popup.webContents.executeJavaScript("({reason:document.querySelector('p').innerText,scripts:document.scripts.length,audio:!!document.querySelector('audio'),bridge:typeof require})")
    assert.deepEqual(body, { reason: '语音来电 · <script>unsafe</script>', scripts: 0, audio: false, bridge: 'undefined' })
    await popup.webContents.executeJavaScript("document.querySelector('a:last-child').click()", true)
    assert.equal(reply, true)
    popup.destroy()
    const actions:string[]=[]
    const desktop=new SecretaryDesktopCallWindow((_id,action)=>actions.push(action))
    const state=readDesktopCall({name:'青禾',status:'00:01',phase:'input',caption:'我 · 早上好'})
    let accepted=false
    desktop.ring(invitation,accept=>{accepted=accept})
    const floating=BrowserWindow.getAllWindows().find(w=>w!==win)!
    floating.showInactive=()=>{}
    const position=floating.getPosition()
    await new Promise<void>(resolve=>floating.webContents.once('did-finish-load',()=>resolve()))
    await floating.webContents.executeJavaScript("document.querySelector('a:last-child').click()",true)
    assert.equal(accepted,true)
    desktop.update(invitation.id,state)
    async function waitDisplay(expression:string) {
      for(let i=0;i<120;i++) {
        if(await floating.webContents.executeJavaScript(expression))return
        await new Promise(resolve=>setTimeout(resolve,20))
      }
      const display = await floating.webContents.executeJavaScript("({mini:document.querySelector('main')?.dataset.mini,width:innerWidth,transform:document.querySelector('main')?.style.transform})")
      throw new Error('Call display: '+expression+' '+JSON.stringify({display,bounds:floating.getBounds()}))
    }
    await waitDisplay("document.querySelector('#status')?.textContent==='00:01'")
    assert.deepEqual(floating.getPosition(),position)
    assert.equal(await floating.webContents.executeJavaScript("typeof require"),'undefined')
    await floating.webContents.executeJavaScript("document.querySelector('#captions').click()",true)
    await waitDisplay("document.querySelector('pre').hidden===false")
    await floating.webContents.executeJavaScript("document.querySelector('#mic').click()",true)
    assert.deepEqual(actions,['mic'])
    desktop.update(invitation.id,readDesktopCall({
      name:'青禾',
      status:'通话未接通',
      phase:'error',
      error:'OpenAI 通话需要自动使用 gpt-transcribe（或 gpt-live-transcribe）转写，请在「智能体 › 模型与渠道 › OpenAI」中检查该模型的启用范围和自动匹配设置。',
      settings:true,
      settingsLabel:'管理模型与渠道',
    }))
    await waitDisplay("document.querySelector('#settings')?.hidden===false && document.querySelector('#settings')?.textContent==='管理模型与渠道'")
    const errorLayout = await floating.webContents.executeJavaScript("({innerHeight,footerBottom:Math.round(document.querySelector('footer').getBoundingClientRect().bottom),hangupBottom:Math.round(document.querySelector('#hangup').getBoundingClientRect().bottom)})")
    assert.ok(errorLayout.footerBottom <= errorLayout.innerHeight && errorLayout.hangupBottom <= errorLayout.innerHeight, 'Call footer clipped in error state: ' + JSON.stringify(errorLayout))
    desktop.update(invitation.id,state)
    await waitDisplay("document.querySelector('#settings')?.hidden===true")
    await floating.webContents.executeJavaScript("document.querySelector('#mini').click()",true)
    await waitDisplay("document.querySelector('main').dataset.mini==='true'")
    assert.deepEqual(await floating.webContents.executeJavaScript("['width','height'].map(k=>document.querySelector('main').getBoundingClientRect()[k])"),[52,52])
    assert.ok(floating.getSize().every(v=>Math.abs(v-52)<=1)) // Fractional Windows scaling rounds native bounds.
    const cursor=screen.getCursorScreenPoint.bind(screen)
    const area=screen.getDisplayMatching(floating.getBounds()).workArea
    const [left,top]=floating.getPosition()
    let simulated={x:left+12,y:top+12}
    screen.getCursorScreenPoint=()=>simulated
    const action=(name:string)=>floating.webContents.executeJavaScript("window.open('hbs-secretary://"+name+"','_blank');void 0",true)
    try {
      await action('grab')
      simulated={x:area.x+12,y:top+12}
      await action('move');await action('drop')
      await waitDisplay("Math.round(document.querySelector('main').getBoundingClientRect().right)===26")
      await action('peek')
      await waitDisplay("Math.round(document.querySelector('main').getBoundingClientRect().right)===52 && innerWidth>=51")
      await action('grab');await action('drop')
      await waitDisplay("document.querySelector('main').dataset.mini==='false'")
    } finally {screen.getCursorScreenPoint=cursor}
    desktop.close(invitation.id)
    assert.ok(floating.isDestroyed())
    console.log('secretary-ui-ok')
  } finally { win.destroy() }
}
void verify().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
