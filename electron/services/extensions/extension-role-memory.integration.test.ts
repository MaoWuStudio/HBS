// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import type { HarnessModelRequest } from '@hongbaoshu/harness-core'
import { closeDatabase,getDb,getMessages } from '../persistence/database/app-database'
import { getExtensionManager } from './extension-manager-instance'
import { bindExtensionAgentDispatch,extensionAgentStream,extensionAgentTurnContext } from './extension-agent-runtime'

const state = vi.hoisted(()=>({ root:'' }))
vi.mock('electron',async()=> (await import('../../test-support/electron-mock')).createElectronMock({
  app:{isPackaged:false,getAppPath:()=>process.cwd()},
}).electronMock)
vi.mock('../persistence/app-storage-paths',()=>({resolveAppStorageBaseDir:()=>state.root}))
const parent = path.resolve('.tmp/test-artifacts')
beforeEach(async()=>{
  await fs.mkdir(parent,{recursive:true})
  state.root = await fs.mkdtemp(path.join(parent,'role-memory-'))
})
afterEach(async()=>{
  await closeDatabase()
  if (path.dirname(state.root)===parent) await fs.rm(state.root,{recursive:true,force:true,maxRetries:5})
})

it('separates two actors, personal grants and same-package apps, and rejects stale Dream and in-flight delivery after restore', async () => {
  const manager = getExtensionManager()
  const source = path.join(state.root,'stories')
  await fs.mkdir(source)
  await fs.writeFile(path.join(source,'page.html'),'<main></main>')
  const apps = ['play','edit'].map(id=>({id,title:id,entry:'page.html',requirements:[
    {capability:'agentRuntimeV1',access:'read-write',scope:'extension'}, {capability:'predictionV1',access:'read-write'},
  ]}))
  await fs.writeFile(path.join(source,'plugin.json'),JSON.stringify({name:'story-accounts',version:'1',extensions:{
    'com.hongbaoshu':{schemaVersion:1,contributes:{apps}},
  }}))
  const installed = await manager.installDirectory(source)
  const connect = async (app:string) => {
    const doc = await manager.readAppDocument(installed.id,app)
    return {url:doc.url, send:(type:string,data:object)=>manager.advancedRequest(installed.id,app,doc.url,{type:'agent-runtime:'+type,...data})}
  }
  const play = await connect('play'), edit = await connect('edit')
  const {MemoryLibrary,appSubject} = await import('../harness/memory/memory-library')
  const library = new MemoryLibrary(getDb())
  const application = manager.readWorkbenchInstallations().find(row=>row.id===installed.id)!
  library.save('user','personal',{id:'private',text:'Real-life preference',topic:'about'})
  library.share('user',{recipient:appSubject(application,'play'),collection:'personal',entry:'private',fixed:null},true)
  const instance = (request:object) => play.send('instance',{request}) as Promise<import('@hongbaoshu/frontend-api/plugin').HbsAgentInstance>
  const create = {action:'create',instanceId:'book',subjects:[
    {subjectId:'guard',cardVersion:'v1',roleInstructions:'Keep the gate.'},
    {subjectId:'abbot',cardVersion:'v1',roleInstructions:'Lead the temple.'},
  ]}
  const first = await instance(create)
  const timeline = {instanceId:first.instanceId,timelineId:first.timelineId,revision:first.revision}
  const guard = {...timeline,subjectId:'guard'}, abbot = {...timeline,subjectId:'abbot'}
  const memory = (scope:object|undefined,fields:object = {action:'search'}) => play.send('memory',{request:{scope,...fields}})
  const event = (text:string,expectedVersion=0) => ({action:'save',entry:{id:'night',topic:'news',text,expectedVersion}})
  await memory(undefined,event('Personal note'))
  await memory(guard,event('Gate opened'))
  await memory(abbot,event('Book missing'))
  expect(await memory(guard)).toMatchObject({items:[{text:'Gate opened'}]})
  expect(await memory(abbot)).toMatchObject({items:[{text:'Book missing'}]})
  await expect(memory({...guard,subjectId:'player'})).rejects.toThrow('Unknown subject')
  await expect(edit.send('memory',{request:{scope:guard,action:'search'}})).rejects.toThrow('Unknown memory instance')
  const checkpoint = await instance({...timeline,action:'checkpoint'})
  const newCard = {...create,subjects:[{...create.subjects[0],cardVersion:'v2',roleInstructions:'New edition'}]}
  await expect(instance(newCard)).rejects.toThrow('already exists')
  const nextBook = await instance({...newCard,instanceId:'second'})
  await expect(instance({...nextBook,action:'restore',checkpointId:checkpoint.checkpointId})).rejects.toThrow('Unknown memory checkpoint')
  await memory(guard,event('A fugitive returned',1))
  const prepare = {action:'dream_prepare',evidence:[{id:'day10',revision:'1',text:'The warrant was issued',at:10}]}
  const job = await memory(guard,prepare) as {prompt:string;snapshot:string}
  expect(job.prompt).toContain('A fugitive returned')
  expect(job.prompt).not.toMatch(/Personal note|Book missing/)
  const seq = JSON.parse(job.prompt.split('\n').at(-1)!).turns[0].seq
  const commit = {action:'dream_commit',snapshot:job.snapshot,result:{save:[
    {kind:'fact',id:'warrant',topic:'news',text:'Warrant issued',refs:[seq]},
  ],prune:[]}}
  await expect(memory(abbot,commit)).rejects.toThrow('expired')
  await expect(memory(guard,{...prepare,evidence:[{...prepare.evidence[0],text:'rewritten'}]})).rejects.toThrow('revision')
  const seen: {documentUrl:string;value:unknown}[] = []
  const off = manager.onAdvancedChanged(e=>seen.push(e))
  let complete!: (text:string)=>void
  const stop = vi.fn(async()=>{ complete('late delivery') })
  const run = vi.fn(async (id:string,turnId:string) => {
    extensionAgentStream(id,turnId,{delta:'private output'})
    return new Promise<string>(resolve=>{complete=resolve})
  })
  bindExtensionAgentDispatch(run,stop)
  const turn = {sessionKey:'slot',scope:guard,inputText:'Check the gate.'}
  await expect(play.send('run-turn',{request:{...turn,roleInstructions:'v2'}})).rejects.toThrow('fixed')
  const started = await play.send('run-turn',{request:turn}) as {turnId:string}
  await vi.waitFor(()=>expect(run).toHaveBeenCalledOnce())
  await edit.send('abort-turn',{turnId:started.turnId})
  expect(stop).not.toHaveBeenCalled()
  expect(await edit.send('list-sessions',{})).toEqual({items:[]})
  await expect(edit.send('delete-session',{sessionId:run.mock.calls[0][0]})).rejects.toThrow('Unknown extension session')
  const sessionId = run.mock.calls[0][0]
  await expect(edit.send('context',{request:{sessionId}})).rejects.toThrow('Unknown extension session')
  const restored = await instance({...timeline,action:'restore',checkpointId:checkpoint.checkpointId})
  expect(stop).toHaveBeenCalledOnce()
  expect(restored).toMatchObject({subjects:first.subjects,revision:2})
  expect(restored.timelineId).not.toBe(first.timelineId)
  expect(seen.every(e=>e.documentUrl===play.url)).toBe(true)
  expect(JSON.stringify(seen)).toContain('private output')
  expect(JSON.stringify(seen)).not.toContain('late delivery')
  const now = {instanceId:'book',timelineId:restored.timelineId,revision:restored.revision,subjectId:'guard'}
  const scene = {rolePlay:true,inputTarget:'line',objectId:'story',stateVersion:'10',instanceId:'book',participantId:'guard'}
  const predict = (patch:object) => manager.advancedRequest(installed.id,'play',play.url,
    {type:'prediction:environment',fields:['simulation'],scene:{...scene,...patch}})
  await expect(play.send('context',{request:{scope:guard,sessionId}})).rejects.toThrow('timeline changed')
  await expect(play.send('context',{request:{scope:now,sessionId}})).rejects.toThrow('Unknown extension session')
  await expect(predict({timelineId:guard.timelineId})).rejects.toThrow('timeline changed')
  await expect(predict({timelineId:now.timelineId,rolePlay:false})).rejects.toThrow('timeline changed')
  await expect(memory(guard,commit)).rejects.toThrow('timeline changed')
  await expect(memory(now,commit)).rejects.toThrow('expired')
  await expect(instance({...timeline,action:'restore',checkpointId:checkpoint.checkpointId})).rejects.toThrow('timeline changed')
  expect(await memory(now)).toMatchObject({items:[{text:'Gate opened'}]})
  expect(await memory({...now,subjectId:'abbot'})).toMatchObject({items:[{text:'Book missing'}]})
  expect(await memory(now,{action:'dream_prepare',evidence:[]})).toEqual({pending:false})
  expect(await memory(undefined)).toMatchObject({items:expect.arrayContaining([
    expect.objectContaining({text:'Personal note'}),expect.objectContaining({text:'Real-life preference',shared:true}),
  ])})
  off()
  await manager.uninstall(installed.id,{keepData:true,assertCurrent(){}})
  expect(getDb().prepare('SELECT COUNT(*) FROM app_memory_instances').pluck().get()).toBe(2)
  await manager.clearData(installed.id)
  for (const name of ['app_memory_instances','app_memory_versions','app_memory_checkpoints','app_memory_owners','dream_evidence']) {
    expect(getDb().prepare('SELECT COUNT(*) FROM '+name).pluck().get()).toBe(0)
  }
  expect(library.read('user')).toMatchObject([{text:'Real-life preference'}])
  expect(library.grants(appSubject(application,'play'))).toEqual([])
})

it('retains real Core messages across an explicit history restart and archives a chapter separately', async () => {
  const manager = getExtensionManager()
  const owner = await manager.installDirectory(path.resolve('examples/extensions/role-memory'))
  const doc = await manager.readAppDocument(owner.id,'stage')
  const request = (input:object) => manager.advancedRequest(owner.id,'stage',doc.url,input)
  const {bindDurableHbsHarnessCoreRuntime} = await import('../harness/chat/durable-hbs-harness-core-runtime')
  const {getMainSessionRuntimeAuthorityGeneration} = await import('../persistence/session-runtime-authority-lifecycle')
  const {extensionAgentTurnState} = await import('./extension-agent-runtime')
  const {CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR} = await import('@hongbaoshu/harness-core')
  const samples:HarnessModelRequest[]=[]
  const events = vi.fn()
  manager.onAdvancedChanged(events)
  const model:import('@hongbaoshu/harness-core').HarnessModel = {async *stream(input) {
    samples.push(input)
    yield {type:'text_delta',delta:'Understood'}
    yield {type:'usage',usage:{inputTokens:55,cachedInputTokens:13},final:true}
    yield {type:'done',finishReason:'stop'}
  }}
  bindExtensionAgentDispatch(async(id,turnId,turn) => {
    const binding = await bindDurableHbsHarnessCoreRuntime({
      sessionId:id,authority:'hbs_core_durable',turnId:'hbs-core-turn:'+turnId,inputMessageId:turnId+':input',assistantMessageId:turnId,
      runtimeAuthorityGeneration:getMainSessionRuntimeAuthorityGeneration(id),currentUserMessage:{role:'user',content:turn.inputText},
      inputTokenEstimator:UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,planningInputTokenEstimator:CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      prepareActivity:extensionAgentTurnState(id,turnId)!.prepareActivity, externalContext:extensionAgentTurnContext(id,turnId),
      systemPrompt:turn.roleInstructions,answerModel:model,summaryModel:model,
    })
    for await (const e of binding.runtime.runTurn(binding.turnInput)) if (e.type==='turn_failed') throw new Error(e.message)
    return 'Understood'
  },async()=>{})
  const first = await request({type:'agent-runtime:instance',request:{action:'create',instanceId:'A',subjects:[
    {subjectId:'guard',cardVersion:'1',roleInstructions:'Watch the gate.'},{subjectId:'abbot',cardVersion:'1',roleInstructions:'Find the book.'},
  ]}}) as import('@hongbaoshu/frontend-api/plugin').HbsAgentInstance
  const scope = {instanceId:'A',timelineId:first.timelineId,revision:1,subjectId:'guard'}
  const base = {sessionKey:'shared',scope}
  const preview = () => request({type:'agent-runtime:context',request:base}) as Promise<import('@hongbaoshu/frontend-api/plugin').HbsExtensionAgentContextReport>
  await request({type:'agent-runtime:memory',request:{action:'save',scope,entry:{id:'seen',topic:'news',text:'Gate opened'}}})
  expect(await preview()).toMatchObject({requests:[],preview:{cardVersion:'1',memory:{text:expect.stringContaining('Gate opened')}}})
  expect(await request({type:'agent-runtime:list-sessions'})).toEqual({items:[]})
  const send = async(inputText:string,extra={})=>{
    const started = await request({type:'agent-runtime:run-turn',request:{...base,inputText,...extra}}) as {turnId:string}
    await vi.waitFor(()=>expect(events.mock.calls.map(c=>c[0].value)).toContainEqual(expect.objectContaining({type:'turn_completed',turnId:started.turnId})))
    return samples.at(-1)!
  }
  const origin = await send('night')
  expect(JSON.stringify(origin.context)).toContain('Gate opened')
  expect(JSON.stringify((await send('morning')).messages)).toContain('night')
  const restart = await send('evening',{history:'restart'})
  expect(restart.sessionId).toBe(origin.sessionId)
  expect(JSON.stringify(restart.messages)).not.toMatch(/night|morning/)
  expect(getMessages(origin.sessionId)).toHaveLength(6)
  const report = await preview()
  expect(report.requests).toHaveLength(3)
  expect(report.requests[0].memory).toEqual(report.preview.memory?.selected)
  expect(report.requests[0].activityId).toBe(report.requests[1].activityId)
  expect(report.requests[2].activityId).not.toBe(report.requests[0].activityId)
  expect(report.requests[2]).toMatchObject({history:'restart',status:'completed',usage:{inputTokens:55,cachedInputTokens:13,final:true}})
  expect(JSON.stringify(report.requests)).not.toContain('Gate opened')
  const media = await import('./extension-plugin-service-bridge')
  let release!:()=>void
  const open = vi.spyOn(media,'openPluginMedia').mockImplementationOnce(async()=>{
    await new Promise<void>(done=>{release=done})
    throw new Error('fixture attachment unavailable')
  })
  const held = expect(send('wait',{mediaFiles:['pending.png']})).rejects.toThrow('fixture attachment unavailable')
  try {
    await vi.waitFor(()=>expect(open).toHaveBeenCalledOnce())
    await expect(send('conflict')).rejects.toThrow('changing')
    const other = await send('temple',{scope:{...scope,subjectId:'abbot'}})
    expect(other.sessionId).not.toBe(origin.sessionId)
    expect(JSON.stringify(other.messages)+JSON.stringify(other.context)).not.toMatch(/evening|Gate opened/)
  } finally {
    release?.()
    open.mockRestore()
    await held
  }
  const chapter = await send('new',{history:'new-chapter',memoryBudget:0})
  expect(chapter.sessionId).not.toBe(origin.sessionId)
  expect(JSON.stringify(chapter.context)).not.toContain('Gate opened')
  expect((await preview()).requests).toMatchObject([{history:'new-chapter'}])
  expect(await request({type:'agent-runtime:list-sessions',state:'archived'})).toMatchObject({items:[{sessionId:origin.sessionId}]})
  expect(getMessages(origin.sessionId)).toHaveLength(6)
  const inspect = (options:object) => request({type:'agent-runtime:context',request:options})
  const old = {sessionId:origin.sessionId,scope}
  const db = getDb()
  db.prepare(`UPDATE extension_context_requests SET document=json_set(document,'$.prompt','omitted',
    '$.usage.raw','omitted','$.memory[0].text','omitted') WHERE session=? AND request=?`)
    .run(origin.sessionId,report.requests[0].requestId)
  db.prepare("INSERT INTO extension_context_requests VALUES(?, 'broken', '{')").run(origin.sessionId)
  const archived = await inspect(old)
  expect(archived).toEqual({state:'archived',sessionId:origin.sessionId,requests:report.requests})
  expect(JSON.stringify(archived)).not.toMatch(/Gate opened|Watch the gate|Understood|night/)
  expect(await inspect({sessionId:chapter.sessionId,scope})).toEqual({
    state:'active',sessionId:chapter.sessionId,requests:(await preview()).requests,
  })
  for (const invalid of [{sessionId:origin.sessionId},{...old,scope:{...scope,subjectId:'abbot'}},{...old,sessionId:'missing'}]) {
    await expect(inspect(invalid)).rejects.toThrow('Unknown extension session')
  }
  for (const ambiguous of [{sessionKey:'shared'},{history:'restart'},{memoryBudget:0}]) {
    await expect(inspect({...old,...ambiguous})).rejects.toThrow('preview options')
  }
  await expect(send('wrong chapter',{sessionId:origin.sessionId})).rejects.toThrow('session key')
  await request({type:'agent-runtime:trash-session',sessionId:origin.sessionId})
  await expect(inspect(old)).rejects.toThrow('Unknown extension session')
  await request({type:'agent-runtime:restore-session',sessionId:origin.sessionId})
  expect(await inspect(old)).toEqual(archived)

  const next = await send('last private observation')
  expect(JSON.stringify(next.context)).toContain('Gate opened')
  await request({type:'agent-runtime:memory',request:{action:'remove',scope,id:'seen',expectedVersion:1}})
  expect((await preview()).preview).toMatchObject({history:'restart',restartReason:'memory',memory:{text:''}})
  const clean = await send('check again',{memoryBudget:0})
  expect(clean.sessionId).toBe(chapter.sessionId)
  expect(JSON.stringify([clean.messages,clean.context])).not.toMatch(/last private observation|Gate opened/)
  expect((await preview()).requests.at(-1)).toMatchObject({history:'restart',restartReason:'memory'})
  expect(JSON.stringify((await send('continue')).messages)).toContain('check again')
  expect((await preview()).requests.at(-1)).toMatchObject({history:'append'})
  await manager.uninstall(owner.id,{keepData:true,assertCurrent(){}})
  const fresh = await manager.installDirectory(path.resolve('examples/extensions/role-memory'))
  const page = await manager.readAppDocument(fresh.id,'stage')
  const installed = (input:object) => manager.advancedRequest(fresh.id,'stage',page.url,input)
  expect(await installed({type:'agent-runtime:list-sessions',state:'all'})).toEqual({items:[]})
  await expect(installed({type:'agent-runtime:context',request:old})).rejects.toThrow('Unknown memory instance')
  await expect(installed({type:'agent-runtime:context',request:{sessionId:origin.sessionId}})).rejects.toThrow('Unknown extension session')
  await manager.uninstall(fresh.id)
})

it('cancels only the affected actor and suppresses late content after same-timeline memory removal', async () => {
  const manager = getExtensionManager()
  const owner = await manager.installDirectory(path.resolve('examples/extensions/role-memory'))
  const doc = await manager.readAppDocument(owner.id,'stage')
  const send = (op:string,request:object) => manager.advancedRequest(owner.id,'stage',doc.url,{type:'agent-runtime:'+op,request})
  const {instanceId,timelineId,revision} = await send('instance',{action:'create',instanceId:'book',subjects:[
    {subjectId:'guard',cardVersion:'1',roleInstructions:'Watch'},{subjectId:'abbot',cardVersion:'1',roleInstructions:'Listen'},
  ]}) as import('@hongbaoshu/frontend-api/plugin').HbsAgentInstance
  const scope = {instanceId,timelineId,revision,subjectId:'guard'}
  await send('memory',{action:'save',scope,entry:{id:'fact',topic:'gate',text:'restricted fact'}})
  const prep = await send('memory',{action:'dream_prepare',scope,evidence:[{id:'n',revision:'1',at:1,text:'Observation'}]}) as {snapshot:string}
  const events:unknown[] = []
  const off = manager.onAdvancedChanged(e=>events.push(e.value))
  const pending = new Map<string,{session:string; finish:(answer:string)=>void; signal:AbortSignal}>()
  const stop = vi.fn(async()=>{})
  bindExtensionAgentDispatch((session,id,_turn,_files,_meta,signal) =>
    new Promise<string>(finish=>pending.set(id,{session,finish,signal})),stop)
  const launch = async (subjectId:string, ephemeral=false) => {
    const {turnId} = await send('run-turn',{sessionKey:'same',scope:{...scope,subjectId},inputText:'report',ephemeral}) as {turnId:string}
    await vi.waitFor(()=>expect(pending.has(turnId)).toBe(true))
    return {turnId,...pending.get(turnId)!}
  }
  const guard = await launch('guard'), other = await launch('abbot'), single = await launch('guard',true)
  try {
    expect(JSON.stringify(extensionAgentTurnContext(guard.session,guard.turnId))).toContain('restricted fact')
    await send('memory',{action:'remove',scope,id:'fact',expectedVersion:1})
    expect(stop).toHaveBeenCalledExactlyOnceWith(guard.session)
    expect(other.signal.aborted).toBe(false)
    for (const run of [guard,single]) {
      expect(run.signal.aborted).toBe(true)
      expect(extensionAgentTurnContext(run.session,run.turnId)).toEqual([])
      extensionAgentStream(run.session,run.turnId,{delta:'restricted late output'})
      run.finish('restricted answer')
    }
    other.finish('independent')
    await vi.waitFor(()=>expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({type:'turn_completed',turnId:other.turnId,text:'independent'}),
      ...[guard,single].map(run=>expect.objectContaining({type:'turn_failed',turnId:run.turnId,error:'Subject memory access changed.'})),
    ])))
    expect(JSON.stringify(events)).not.toContain('restricted')
    await expect(send('memory',{action:'dream_commit',scope,snapshot:prep.snapshot,result:{save:[],prune:[]}})).rejects.toThrow('snapshot')
  } finally {
    for (const run of pending.values()) run.finish('end')
    off()
    await manager.uninstall(owner.id)
  }
})

it('runs the installable role-memory example against the document bridge without inference', async()=>{
  const { JSDOM } = await import('jsdom')
  const source = path.resolve('examples/extensions/role-memory')
  const manager = getExtensionManager()
  const app = await manager.installDirectory(source)
  const doc = await manager.readAppDocument(app.id,'stage')
  const dom = new JSDOM(await fs.readFile(path.join(source,'ui/index.html'),'utf8'),{runScripts:'outside-only'})
  const win = dom.window
  const deliver = (data:object) => win.dispatchEvent(new win.MessageEvent('message',{source:win.document.defaultView,data}))
  const element = (id:string) => win.document.getElementById(id)!
  const ready = () => vi.waitFor(()=>expect(win.document.querySelector('fieldset')?.disabled).toBe(false))
  const click = async (id:string) => {element(id).click();await ready()}
  const select = async (id:string,value:string) => {
    const field = element(id) as HTMLSelectElement
    field.value=value
    field.dispatchEvent(new win.Event('change'))
    await ready()
  }
  try {
    const run = vi.fn(async ()=>'unexpected')
    bindExtensionAgentDispatch(run,async()=>{})
    vi.spyOn(win,'postMessage').mockImplementation((raw:unknown)=>{
      const request = structuredClone(raw) as {requestId:string}
      const result = (result:object) => deliver({channel:'hbs:app-result',requestId:request.requestId,result})
      void manager.advancedRequest(app.id,'stage',doc.url,request).then(value=>result({ok:true,value}),error=>result({ok:false,error}))
    })
    win.eval(await fs.readFile(path.join(source,'ui/page.js'),'utf8'))
    deliver({channel:'hbs:app-ready',capabilities:doc.capabilities})
    await click('create')
    await click('see')
    expect(element('notes').textContent).toContain('东门')
    await select('actor','abbot')
    expect(element('notes').textContent).not.toContain('东门')
    await click('checkpoint')
    await click('hear')
    expect(element('notes').textContent).toContain('封山')
    await click('restore')
    expect(element('version').textContent).toContain('时间线 2')
    expect(element('notes').textContent).not.toContain('封山')
    await select('actor','guard')
    expect(element('notes').textContent).toContain('东门')
    await select('book','second')
    await click('create')
    expect(element('card').textContent).toContain('巡山')
    await select('book','first')
    await click('open')
    expect(element('card').textContent).toContain('值夜')
    expect(element('notes').textContent).toContain('东门')
    expect(run).not.toHaveBeenCalled()
  } finally {win.close()}
})
