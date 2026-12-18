// SPDX-License-Identifier: MPL-2.0
import { installSecretaryIntegrationLifecycle } from './test-support/secretary-integration-harness'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR, UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
  createHarnessCore, createModelHarnessCompactor, type HarnessModel, type HarnessModelRequest, type JsonObject,
} from '@hongbaoshu/harness-core'
import { bindDurableHbsHarnessCoreRuntime } from '../harness/chat/durable-hbs-harness-core-runtime'
import { commitDream, dreamInput } from '../harness/memory/dream-learning'
import { activityDuration } from '../harness/chat/conversation-activity'
import { closeDatabase, getDb, getMessages, getSessionMetadata } from '../persistence/database/app-database'
import { createHbsHarnessCoreUserMetadata } from '../persistence/database/hbs-harness-core-presentation'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { roleMemory, useRoleMemory } from './secretary-memory'
import { updateConfig } from '../config/config-store'
import { bindSecretaryQueue, finishSecretaryTurn, chiefSession, followUp, secretaryDecision, secretaryRoutine, secretaryStore, secretaryRequest, secretaryAssembly } from './secretary-runtime'
import { secretaryHistoryTool } from './secretary-im'
import { persistSecretaryReport } from './secretary-transcript'
import { prepareSecretaryActivity } from './secretary-activity'
import { createSecretaryTools } from './secretary-tools'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'

const grants = ['secretary_history', 'secretary_memory', 'web_fetch', 'schedule']
type SecretaryCall = { name:'secretary_history' | 'secretary_memory'; args:JsonObject }
function conversation(options: { compactAt?: number; onSample?: () => void } = {}) {
  const sessionId = chiefSession()
  const samples: HarnessModelRequest[] = []
  const load = () => new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
  const run = async (id: string, text: string, tool: boolean | SecretaryCall = false, memory = 'memory-v1') => {
    const inputMessageId = 'input-' + id
    const summaryModel: HarnessModel = { async *stream() {
      yield { type: 'text_delta', delta: 'summary-' + id }
      yield { type: 'done', finishReason: 'stop' }
    } }
    const binding = await bindDurableHbsHarnessCoreRuntime({
      authority: 'hbs_core_durable', sessionId, turnId: 'hbs-core-turn:' + id, inputMessageId, assistantMessageId: id,
      runtimeAuthorityGeneration: getMainSessionRuntimeAuthorityGeneration(sessionId),
      currentUserMessage: { role: 'user', content: text + '\n<temporary_tail/>' },
      userMetadata: createHbsHarnessCoreUserMetadata({ displayContent: text, userMessageId: inputMessageId }),
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: options.compactAt ? UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR : CJK_AWARE_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      autoCompactTriggerTokens: options.compactAt,
      prepareActivity: prepareSecretaryActivity({ sessionId, background: false, provider: 'openai', model: 'fixture',
        permitted: grants, selected: grants, memory, state: 'ready' }),
      inputCapacityTokens: 100_000, automaticTokenCompaction: true, compactionPolicy: { mode: 'host_summary', enabled: true },
      summaryModel,
      resolveTools: async () => typeof tool === 'object'
        ? createSecretaryTools(sessionId,grants,getMainSessionRuntimeAuthorityGeneration(sessionId))
        : [{ name: 'web_fetch', inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [{ type: 'text', text: 'tool-evidence' }] }) }],
      answerModel: { async *stream(request) {
        samples.push(request)
        options.onSample?.()
        if (tool && request.messages.at(-1)?.role === 'user') {
          const { name,args } = typeof tool === 'object' ? tool : {name:'web_fetch',args:{}}
          yield { type: 'tool_call', call: { id: 'call-' + id, name, arguments:args, argumentsJson:JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'answer-' + id }
        yield { type: 'usage', usage: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 6 }, final: true }
        yield { type: 'done', finishReason: 'stop' }
      } },
    })
    const events = []
    for await (const event of binding.runtime.runTurn(binding.turnInput)) {
      if (event.type === 'turn_failed') throw new Error(event.message)
      events.push(event.type)
    }
    expect(events.at(-1)).toBe('turn_completed')
    return summaryModel
  }
  const read = (action: string, args: Record<string, unknown> = {}, tools = grants) => secretaryHistoryTool(sessionId, { action, ...args }, tools)
  return { sessionId, load, run, read, samples }
}

describe('secretary conversation activity', () => {
  installSecretaryIntegrationLifecycle({ prefix: 'secretary-activity-' })
  afterEach(() => vi.restoreAllMocks())

  it('resolves tail retention independently from a long prefix and user overrides', () => {
    const ttl = (openaiPromptCacheTtl: '12h' | '12h_prefix' | 'off', override: number | null = null) =>
      activityDuration('openai', 'gpt-6.1-terra', { openaiPromptCacheTtl }, override, 17)
    expect(ttl('12h_prefix')).toMatchObject({ minutes: 30, source: 'channel' })
    expect(ttl('12h')).toMatchObject({ minutes: 720, source: 'channel' })
    expect(ttl('off')).toMatchObject({ minutes: 17, source: 'fallback' })
    expect(ttl('12h', 60)).toMatchObject({ minutes: 60, source: 'user' })
    expect(activityDuration('anthropic', 'claude-sonnet-4-5', { anthropicPromptCacheTtl: '1h' }, null, 17).minutes).toBe(60)
    expect(activityDuration('google', 'fixture', undefined, null, 30).minutes).toBe(5)
    expect(activityDuration('custom', 'fixture', undefined, null, 17).minutes).toBe(17)
  })

  it('distinguishes a live declaration preview from observed samples and checks the chapter and read permissions again', async () => {
    const { run,sessionId,load } = conversation()
    const view = (action:string,extra = {}) => secretaryRequest('context',{action,sessionId,...extra})
    const db = getDb()
    const total = () => db.prepare('SELECT COUNT(*) FROM secretary_context_requests WHERE session=?').pluck().get(sessionId)
    const preview = await view('preview')
    expect(preview).toMatchObject({ kind:'preview',reason:'initial',segments:expect.any(Array),compaction:{instruction:expect.any(String)},
      approval:{systemPrompt:expect.any(String)}, declarations:expect.arrayContaining([expect.objectContaining({name:'secretary_history'})]) })
    expect(await view('activities')).toMatchObject({activities:[]})
    expect(total()).toBe(0)
    expect(await load()).toBeNull()
    await run('sample','what changed? sk-veryprivatesecret',true)
    const list = await view('requests',{messageId:'sample'}) as {rows:{id:string}[]}
    expect(list.rows).toHaveLength(2)
    expect(list.rows[0]).toMatchObject({ status:'completed',usage:{inputTokens:100,cachedInputTokens:60} })
    expect((await view('requests',{messageId:'input-sample'}))).toEqual(list)
    expect(await view('requests',{messageId:'unrelated'})).toMatchObject({rows:[]})
    expect(await view('requests',{activityId:'not-this-activity'})).toMatchObject({rows:[]})
    const detail = () => view('request',{requestId:list.rows[0]!.id})
    const result = await detail()
    expect(result).toMatchObject({kind:'request',facts:{start:'initial',tools:['web_fetch']},index:{toolTokens:expect.any(Number)}})
    expect(JSON.stringify(result)).not.toContain('sk-veryprivatesecret')
    expect(JSON.stringify(result)).toContain('tool-evidence')
    expect(db.prepare('SELECT details FROM secretary_context_requests ORDER BY rowid DESC').pluck().get()).not.toContain('tool-evidence')
    expect(await view('background')).toMatchObject({kind:'background',tasks:[],followUps:[]})
    const { activities } = await view('activities') as {activities:{activityId:string}[]}
    const activity = {activityId:activities[0].activityId}
    const {turns} = await view('activity',activity) as {turns:{outputs:{messageId:string;result?:object}[]}[]}
    const messageId = turns[0].outputs.find(out=>out.result)!.messageId
    expect(await view('tool',{messageId})).toMatchObject({...activity,toolName:'web_fetch',callId:'call-sample',
      at:expect.any(Number),content:[{text:'tool-evidence'}]})
    const original = await view('turn',{messageId})
    expect(original).toMatchObject({...activity,messages:expect.arrayContaining([
      expect.objectContaining({text:expect.stringContaining('what changed?')}),
      expect.objectContaining({text:'answer-sample'}),
    ])})
    expect(JSON.stringify(original)).not.toMatch(/temporary_tail|sk-veryprivate|memory-v1/)
    await expect(view('tool',{messageId:'input-sample'})).rejects.toThrow()
    await expect(view('activity',{activityId:'missing'})).rejects.toThrow()
    await expect(view('turn',{messageId,runId:'not-a-run'})).rejects.toThrow()
    expect(total()).toBe(2)
    await expect(view('request',{requestId:list.rows[0]!.id,sessionId:'not-a-contact'})).rejects.toThrow()
    await expect(view('requests',{runId:'not-a-run'})).rejects.toThrow()
    await secretaryRequest('socialMessage',{sessionId,id:'sample',action:'hide'})
    expect(JSON.stringify(await detail())).not.toContain('tool-evidence')
    expect(await view('activity',activity)).toMatchObject({turns:[],totalTurns:1})
    for (const kind of ['turn','tool']) await expect(view(kind,{messageId})).rejects.toThrow('不可用')
    expect(total()).toBe(2)
  })

  it('indexes only the installed secretary’s follow-up events without copying private sources', async () => {
    const {sessionId} = conversation()
    const {rows} = followUp()
    const payload = {source:'mail' as const,title:'private title',body:'private mail',mailOwner:'old-account'}
    const item = rows.record(payload,42)!
    rows.record({...payload,state:'expired'},90)
    rows.db.prepare('INSERT INTO secretary_follow_events VALUES(?,?,?)').run('foreign','other',JSON.stringify({...item,id:'other'}))
    rows.db.prepare('INSERT INTO secretary_follow_events VALUES(?,?,?)').run(rows.owner,'broken','{')
    const events = await secretaryRequest('context',{action:'background',sessionId})
    expect(events).toMatchObject({followUps:[
      {at:90,source:'mail',state:'expired'},{id:item.id,at:42,source:'mail',state:'pending'},
    ]})
    expect(JSON.stringify(events)).not.toMatch(/private mail|private title|old-account|other/)
  })

  it('retains tools and the prefix across bindings, then cools exactly at 13:01 despite passive delivery', async () => {
    const { sessionId, run, samples, read, load } = conversation()
    const at = Date.parse('2026-12-17T12:31:00+08:00')
    const now = vi.spyOn(Date, 'now').mockReturnValue(at - 60_000)
    await run('one', 'original', true)
    now.mockReturnValue(at)
    await run('two', 'more', false, 'memory-v2')
    const warm = samples.at(-1)!.messages
    expect(warm.slice(0, samples[1]!.messages.length)).toEqual(samples[1]!.messages)
    expect(JSON.stringify(warm)).toContain('tool-evidence')
    expect(JSON.stringify(warm).match(/memory-v1/gu)).toHaveLength(1)
    expect(JSON.stringify(warm)).not.toContain('memory-v2')
    const snapshot = (await load())!
    const result = snapshot.messages.find(message => message.role === 'tool')!
    expect(getMessages(sessionId).find(message => message.id === 'input-one')?.content).toBe('original')
    now.mockReturnValue(at + 29 * 60_000)
    await persistSecretaryReport({ version: 1, id: 'passive', kind: 'report', fromSessionId: sessionId,
      toSessionId: sessionId, text: 'passive report', createdAt: Date.now() })
    now.mockReturnValue(at + 30 * 60_000)
    await run('three', 'next', false, 'memory-v2')
    const cold = JSON.stringify(samples.at(-1)!.messages)
    expect(cold).toContain('memory-v2')
    expect(cold).toContain('passive report')
    expect(cold).toContain('original')
    expect(cold).toContain('answer-one')
    expect(cold.match(/temporary_tail/gu)).toHaveLength(1)
    expect(cold).not.toMatch(/tool-evidence|memory-v1/u)
    expect(await read('activities')).toMatchObject({ activities: [{ turns: 2 }, { turns: 1 }] })
    expect(await read('activities', { messageId: result.id })).toMatchObject({
      lastModelRequestAt: at, lastActivityAt: at, turns: [expect.objectContaining({ turnId: 'hbs-core-turn:one' }), expect.any(Object)],
    })
    expect(await read('read_tool', { messageId: result.id })).toMatchObject({ callId: 'call-one', content: [{ text: 'tool-evidence' }] })
    await expect(read('read_tool', { messageId: result.id }, ['secretary_history'])).rejects.toThrow()
    const diagnostics = getDb().prepare('SELECT activity,usage,details FROM secretary_context_requests WHERE session=? ORDER BY rowid').all(sessionId)
    expect(diagnostics).toHaveLength(4)
    expect(diagnostics.at(-1)).toMatchObject({ usage: expect.stringContaining('"cachedInputTokens":60'), details: expect.stringContaining('"start":"cooldown"') })
    expect(JSON.stringify(diagnostics)).not.toContain('tool-evidence')
  })

  it('restores the baseline once in each sample when automatic compaction covers it during admission', async () => {
    const { run, samples, load, read, sessionId } = conversation({ compactAt:1500 })
    const store = secretaryStore(), subject = store.subject()
    const fact = store.library.save(subject,store.library.privateCollection(subject),{
      id:'route',topic:'about',text:'role-baseline',
    })!
    await run('early','x'.repeat(38000))
    expect(JSON.stringify(samples[0].messages)).toContain('role-baseline')
    await run('late','y'.repeat(31000),true)
    const session = (await load())!
    expect(session.contextCheckpoints.some(c => c.summary.length)).toBe(true)
    const after = samples.slice(1)
    expect(after.length).toBeGreaterThanOrEqual(2)
    for (const request of after) {
      const visible = JSON.stringify([request.messages,request.context,request.systemPrompt])
      expect(visible).toContain('summary-late')
      expect(visible.match(/role-baseline/gu)).toHaveLength(1)
      const receipt = await secretaryRequest('context',{ action:'request',sessionId,requestId:request.requestId })
      const checkpointId = (receipt as {facts:{boundary:{checkpointId:string}}}).facts.boundary.checkpointId
      expect(await secretaryRequest('context',{action:'checkpoint',sessionId,checkpointId})).toMatchObject({summary:['summary-late']})
      expect(receipt).toMatchObject({ facts:{ memoryInjected:true,memoryRestored:true,memoryBudget:3000,
        memorySelection:[{key:fact.key,version:1}] } })
    }
    expect(await read('activities')).toMatchObject({activities:[{turns:2}]})
    expect(JSON.stringify(session.messages).match(/role-baseline/gu)).toHaveLength(1)
  })

  it.each(['read_tool','read_context','search','read_checkpoint'])('propagates %s provenance across chapters, recall and revocation', async action => {
    const first = conversation(), store = secretaryStore(), library = store.library
    const subject = store.subject()
    store.saveProfile({recentMessageCount:0,recentActivityCount:0,historyTokenBudget:0})
    library.configure(subject,{...roleMemory(store,'chief').settings,budget:0})
    const fact = library.save('user','personal',{id:'loc',text:'private-sentinel',topic:'about'})!
    const grant = (enabled:boolean) => library.share('user',{ recipient:subject,collection:'personal',entry:'loc',fixed:null },enabled)
    grant(true)
    const model = await first.run('source','look-up-source' + 'x'.repeat(1500),{
      name:'secretary_memory',args:{action:'search'},
    },'')
    const original = (await first.load())!.messages.find(m => m.role === 'tool')!
    expect(JSON.stringify(original.content)).toContain('private-sentinel')
    const args: Record<string,string> = {action,chapterSessionId:first.sessionId}
    if (action === 'read_checkpoint') {
      const runtime = createHarnessCore({ model,compactor:createModelHarnessCompactor(model),
        storage:new HbsHarnessStorage({resolveDatabase:getDb}) })
      const result = await runtime.compactSession({sessionId:first.sessionId,inputCapacityTokens:100_000})
      args.checkpointId = result.checkpoint!.id
    } else if (action === 'search') args.query = 'look-up-source'
    else args.messageId = action === 'read_tool' ? original.id : 'input-source'
    await secretaryRequest('newChapter',{})
    const next = conversation()
    expect(next.sessionId).not.toBe(first.sessionId)
    await expect(secretaryRequest('context',{action:'activities',sessionId:first.sessionId})).rejects.toThrow('仅支持查看历史记录')
    await expect(secretaryRequest('context',{action:'tool',sessionId:first.sessionId,messageId:original.id})).rejects.toThrow()
    await expect(secretaryRequest('context',{action:'tool',sessionId:next.sessionId,messageId:original.id})).rejects.toThrow()
    await next.run('copy','read a prior chapter',{name:'secretary_history',args},'')
    const copy = (await next.load())!.messages.find(m => m.role === 'tool')!
    expect(copy.toolResult?.isError).toBe(false)
    expect(JSON.stringify(copy.content)).toContain(action === 'read_tool' ? 'private-sentinel'
      : action === 'read_checkpoint' ? 'summary-source' : 'look-up-source')
    expect(library.used(next.sessionId,'hbs-core-turn:copy')).toContainEqual({key:fact.key,version:1})
    const now = vi.spyOn(Date,'now').mockReturnValue(Date.now() + 13 * 3600000)
    await next.run('again','second copy',{name:'secretary_history',args:{action:'read_tool',messageId:copy.id}},'')
    const indirect = (await next.load())!.messages.filter(m => m.role === 'tool').at(-1)!
    expect(indirect.toolResult?.isError).toBe(false)
    expect(indirect.id).not.toBe(copy.id)
    await finishSecretaryTurn(next.sessionId,'remember this in a later session','answer-again','again')
    expect(store.dreams.pending(subject,false).turns.map(t => t.id)).not.toContain('again')
    const requestId = next.samples.at(-1)!.requestId
    grant(false)
    expect(library.suppressed(first.sessionId,'hbs-core-turn:source')).toBe(true)
    for (const messageId of [copy.id,indirect.id]) {
      await expect(next.read('read_tool',{messageId})).rejects.toThrow('不可用')
      await expect(secretaryRequest('context',{action:'tool',sessionId:next.sessionId,messageId})).rejects.toThrow('不可用')
      await expect(secretaryRequest('context',{action:'turn',sessionId:next.sessionId,messageId})).rejects.toThrow('不可用')
    }
    expect(await secretaryRequest('context',{action:'request',sessionId:next.sessionId,requestId})).toMatchObject({restricted:true})
    now.mockReturnValue(Date.now()+1000)
    await next.run('clean','continue',false,'')
    expect(JSON.stringify(next.samples.at(-1)!.messages)).not.toMatch(/private-sentinel|look-up-source|answer-again/u)
    expect(getMessages(first.sessionId).some(m => m.content.startsWith('look-up-source'))).toBe(true)
  })

  it('acknowledges an actual removal locally without sampling or replaying the stale context', async () => {
    const {run,sessionId,samples} = conversation()
    const store = secretaryStore(), subject = store.subject()
    store.library.save(subject,store.library.privateCollection(subject),{id:'loc',topic:'about',text:'old-place'})
    await run('remove','remove the entry',{name:'secretary_memory',args:{action:'delete',id:'loc'}},'')
    expect(store.library.read(subject,'private')).toEqual([])
    expect(samples).toHaveLength(1)
    expect(getMessages(sessionId).find(m => m.id === 'remove')?.content).toContain('已移除')
    await run('follow','continue',false,'')
    expect(JSON.stringify(samples.at(-1)!.messages)).not.toContain('old-place')
  })

  it('still blocks a concurrent revocation while a provider is answering', async () => {
    const store = secretaryStore()
    const grant = (enabled:boolean) => store.library.share('user',{
      recipient:store.subject(),collection:'personal',entry:'place',fixed:null,
    },enabled)
    store.library.save('user','personal',{id:'place',topic:'about',text:'shared-place'})
    grant(true)
    const {run,sessionId} = conversation({onSample:() => grant(false)})
    await expect(run('blocked','sample')).rejects.toThrow('权限已变化')
    expect(getMessages(sessionId).some(m => m.content.includes('answer-blocked'))).toBe(false)
  })

  it('budgets complete learned units including their markup and keeps handwritten persona independent', async () => {
    const {sessionId} = conversation()
    const store = secretaryStore(), subject = store.subject()
    await secretaryRequest('learning',{role:'chief',action:'persona',title:'手写',text:'固定语气'})
    store.dreams.record(subject,sessionId,'user-pref','msg','长期用一句话给我结论','ack')
    const job = store.dreams.freeze(store.dreams.pending(subject,false),'manual')
    commitDream(store.dreams,job,{save:[{kind:'preference',id:'brief',title:'简报',
      text:'prefer-brief </learned_preferences>',refs:[job.turns[0].seq]}],prune:[]},false)
    const memory = () => roleMemory(store,'chief')
    const {settings,selection} = memory()
    expect(selection.text).toContain('prefer-brief')
    expect(selection.text.match(/<\/learned_preferences>/gu)).toHaveLength(1)
    expect(selection.tokens).toBe(estimateTextTokens(selection.text))
    for (const budget of [selection.tokens-1,0]) {
      await secretaryRequest('memory',{action:'configure',role:'chief',policy:{...settings,budget}})
      expect(memory().selection).toMatchObject({tokens:0,selected:[],excluded:[{reason:'oversized'}]})
      expect(memory().text).not.toContain('prefer-brief')
      expect(secretaryAssembly(sessionId,getSessionMetadata(sessionId)!).persona).toContain('固定语气')
    }
  })

  it('keeps personal fields independently selectable and protects manual edits from unversioned model writes', async () => {
    const {sessionId} = conversation(), store = secretaryStore()
    updateConfig(() => ({userProfile:{schemaVersion:1,name:'River',occupation:'pilot',instructions:'desk-only',replyLanguage:'中文'}}))
    const settings = roleMemory(store,'chief').settings
    const configure = async (occupation:boolean,instructions:boolean) => {
      await secretaryRequest('memory',{action:'configure',role:'chief',policy:{...settings,profile:false,occupation,instructions}})
      return roleMemory(store,'chief').fields
    }
    expect(await configure(true,true)).toEqual({occupation:'pilot',instructions:'desk-only'})
    expect(await configure(false,true)).toEqual({instructions:'desk-only'})
    expect(await configure(true,false)).toEqual({occupation:'pilot'})
    const draft = {id:'zone',topic:'about',text:'initial'}
    expect(useRoleMemory(store,sessionId,'first',{action:'save',...draft})).toMatchObject({saved:true})
    store.saveMemory({...draft,expectedVersion:1,text:'manual-value'})
    const result = useRoleMemory(store,sessionId,'later',{action:'save',...draft,text:'guess',expectedVersion:2})
    expect(result).toMatchObject({saved:false})
    expect(store.memory()).toMatchObject([{text:'manual-value',version:2}])
  })

  it('keeps three real compactions in one activity and allows separate summary and original reads', async () => {
    const { sessionId, run, samples, read } = conversation()
    for (const id of ['a', 'b', 'c']) {
      const model = await run(id, 'question-' + id + 'x'.repeat(1500))
      const runtime = createHarnessCore({ model, compactor: createModelHarnessCompactor(model),
        storage: new HbsHarnessStorage({ resolveDatabase: getDb }) })
      const result = await runtime.compactSession({ sessionId, inputCapacityTokens: 100_000 })
      expect(result.status).toBe('compacted')
      expect(await read('read_checkpoint', { checkpointId: result.checkpoint!.id })).toMatchObject({ summary: ['summary-' + id] })
    }
    await run('d', 'after')
    expect(await read('activities')).toMatchObject({ activities: [{ turns: 4, checkpoints: [expect.any(String), expect.any(String), expect.any(String)] }] })
    expect(await read('read_context', { messageId: 'input-a' })).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('question-a') })]) })
    const current = JSON.stringify(samples.at(-1)!.messages)
    expect(current).toContain('summary-c')
    expect(current).not.toMatch(/summary-[ab]|question-a/u)
    const session = await new HbsHarnessStorage({ resolveDatabase: getDb }).load(sessionId)
    const view = (action:string,fields={}) => secretaryRequest('context',{action,sessionId,...fields})
    const {activities} = await view('activities') as {activities:{activityId:string}[]}
    expect(activities).toHaveLength(1)
    const {checkpointIndex} = await view('activity',{activityId:activities[0].activityId}) as {
      checkpointIndex:{checkpointId:string;from:number;to:number}[]
    }
    expect(checkpointIndex).toHaveLength(3)
    expect(JSON.stringify(checkpointIndex)).not.toContain('summary-')
    for (const [i,point] of checkpointIndex.entries()) {
      const {checkpointId,from,to} = point
      const source = session!.contextCheckpoints[i]
      expect(point).toMatchObject({at:source.createdAt,from:1,to:source.sourceMessageCount,checkpointId:source.id})
      const detail = await view('checkpoint',{checkpointId})
      expect(detail).toMatchObject({from,to,summary:['summary-'+['a','b','c'][i]],firstMessageId:'input-a',
        lastMessageId:session!.messages[to-1].id,nextMessageId:session!.messages[to].id})
      expect(await view('requests',{messageId:session!.messages[to-1].id})).toMatchObject({rows:[expect.anything()]})
    }
    getDb().prepare('INSERT INTO secretary_message_flags(session,id,hidden) VALUES(?,?,1)').run(sessionId, 'input-a')
    for (const {checkpointId} of checkpointIndex) await expect(view('checkpoint',{checkpointId})).rejects.toThrow('不可用')
    await expect(read('read_checkpoint', { checkpointId: session!.contextCheckpoints[2]!.id })).rejects.toThrow('不可用')
  })

  it('separates restart boundaries from summaries and revalidates tool access on every ledger read',async()=>{
    const {sessionId,run,load} = conversation()
    const now=vi.spyOn(Date,'now').mockReturnValue(Date.now())
    const view = (action:string,fields={}) => secretaryRequest('context',{sessionId,action,...fields})
    await run('before','prior episode')
    const start=(await load())!.messages.length
    now.mockReturnValue(Date.now()+13*3600000)
    const model = await run('after','observe'+'x'.repeat(1500),true)
    const runtime = createHarnessCore({model,compactor:createModelHarnessCompactor(model),
      storage:new HbsHarnessStorage({resolveDatabase:getDb})})
    const {checkpoint} = await runtime.compactSession({sessionId,inputCapacityTokens:100_000})
    const checkpointId = checkpoint!.id
    const messageId = (await load())!.messages.find(m=>m.role==='tool')!.id
    const {activities} = await view('activities') as {activities:{activityId:string}[]}
    expect(activities).toMatchObject([{checkpoints:[]},{checkpoints:[checkpointId]}])
    const detail = () => view('activity',{activityId:activities[1].activityId})
    expect(await detail()).toMatchObject({checkpointIndex:[{checkpointId,from:start+1}]})
    expect(await view('checkpoint',{checkpointId})).toMatchObject({firstMessageId:'input-after',from:start+1})
    expect(JSON.stringify(await view('tool',{messageId}))).toContain('tool-evidence')
    secretaryStore().saveProfile({allowedTools:['secretary_history']})
    expect(JSON.stringify(await detail())).not.toContain('web_fetch')
    await expect(view('tool',{messageId})).rejects.toThrow('不可用')
    await expect(view('checkpoint',{checkpointId})).rejects.toThrow('不可用')
    await expect(view('turn',{messageId})).rejects.toThrow('不可用')
    secretaryStore().saveProfile({allowedTools:[]})
    await expect(view('activities')).rejects.toThrow('不可用')
  })

  it('recovers interrupted work on a reopened database before admitting the next message', async () => {
    const { run, sessionId, samples, load, read } = conversation()
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await run('one', 'before', true)
    const original = (await load())!
    const at = Date.now()
    const metadata = { ...createHbsHarnessCoreUserMetadata({ displayContent: 'interrupted' }),
      hbsActivity: original.messages[0]!.metadata!.hbsActivity! }
    await new HbsHarnessStorage({ resolveDatabase: getDb }).save({
      ...original, revision: original.revision + 1, updatedAt: at,
      messages: [...original.messages,
        { id: 'running-user', role: 'user', createdAt: at, content: [{ type: 'text', text: 'interrupted' }], metadata },
        { id: 'running-call', role: 'assistant', createdAt: at, content: [],
          toolCalls: [{ id: 'pending-fetch', name: 'web_fetch', arguments: {}, argumentsJson: '{}' }] }],
      turns: [...original.turns, { id: 'running', status: 'running', startedAt: at,
        inputMessageId: 'running-user', outputMessageIds: ['running-call'], runtimeId: 'previous-process' }],
    }, original.revision)
    await closeDatabase()
    now.mockReturnValue(at + 13 * 3600_000)
    await run('two', 'continue')
    expect(await read('activities')).toMatchObject({ activities: [{ turns: 3 }] })
    const current = samples.at(-1)!.messages
    expect(current.filter(m => m.toolResult?.callId === 'pending-fetch')).toHaveLength(1)
    expect(current.find(m => m.toolResult?.callId === 'pending-fetch')?.toolResult?.isError).toBe(true)
    const result = original.messages.find(message => message.role === 'tool')!
    expect(await read('read_tool', { messageId: result.id })).toMatchObject({ content: [{ text: 'tool-evidence' }] })
    expect((await load())?.turns.map(t => t.status)).toEqual(['completed', 'failed', 'completed'])
  })

  it('includes only task status changes once and keeps a task across a cold rebuild without chat history', async () => {
    const { run, samples } = conversation()
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await run('a', 'unrelated old message')
    secretaryRoutine({ action: 'create', title: 'review-queue', prompt: 'private instructions', at: '2099-01-01T00:00:00Z' }, 'watch')
    await run('b', 'update')
    await run('c', 'follow')
    expect(JSON.stringify(samples.at(-1)!.messages).match(/review-queue/gu)).toHaveLength(1)
    secretaryStore().saveProfile({ historyTokenBudget: 0 })
    now.mockReturnValue(Date.now() + 13 * 3600_000)
    await run('d', 'next')
    const cold = JSON.stringify(samples.at(-1)!.messages)
    expect(cold).toContain('review-queue')
    expect(cold).not.toMatch(/unrelated old message|private instructions|recent_history/u)
  })

  it('scopes tool reads and writes to the actual role and rechecks grants on every assembly', async () => {
    const store = secretaryStore(), chief = chiefSession()
    updateConfig(() => ({ userProfile:{ schemaVersion:1, name:'River', replyLanguage:'中文', occupation:'pilot', instructions:'desk-only' } }))
    const create = async (id: string) => {
      await secretaryRequest('saveSpecialist',{ id, name:id, description:'service', allowedTools:['secretary_memory','secretary_history'] })
      return ((await secretaryRequest('openSpecialist',{ id })) as {sessionId:string}).sessionId
    }
    const a = await create('writer'), b = await create('reader')
    const context = (id: string) => secretaryAssembly(id,getSessionMetadata(id)!).memoryIndex
    expect(context(a)).toContain('River')
    expect(context(chief)).not.toMatch(/pilot|desk-only/u)
    const manage = (input: Record<string,unknown>) => secretaryRequest('memory',input)
    const inspect = await manage({ action:'inspect', role:'specialist:writer' }) as { policy: Record<string,unknown> }
    await manage({ action:'configure', role:'specialist:writer', policy:{ ...inspect.policy,name:'Editor' } })
    expect(context(a)).toContain('Editor')
    expect(context(b)).not.toContain('Editor')
    for (const [session,text] of [[chief,'primary'],[a,'A-only'],[b,'B-only']]) {
      useRoleMemory(store,session,'tool',{ action:'save', topic:'about', id:'same', text, role:'chief', collection:'personal' })
    }
    expect(useRoleMemory(store,a,'tool',{ action:'search', sessionId:b })).toMatchObject([{ text:'A-only' }])
    expect(context(b)).not.toMatch(/primary|A-only/u)
    await manage({ action:'save',collection:'personal',entry:{ id:'company',topic:'about',text:'shared-fact',expectedVersion:0 } })
    expect(context(chief)).not.toContain('shared-fact')
    for (const role of ['specialist:writer','specialist:reader']) await manage({ action:'share', role, collection:'personal', enabled:true })
    expect(context(a)).toContain('shared-fact')
    await manage({ action:'share', role:'specialist:writer', collection:'personal', enabled:false })
    expect(context(a)).not.toContain('shared-fact')
    expect(context(b)).toContain('shared-fact')
    await manage({ action:'configure', role:'specialist:reader', policy:{ ...inspect.policy,mode:'off',profile:false } })
    expect(context(b)).toBeUndefined()
    expect(() => useRoleMemory(store,b,'tool',{ action:'search' })).toThrow()
    await expect(manage({ action:'inspect', role:'specialist:missing' })).rejects.toThrow()
  })

  it('rebuilds before replay on revocation, protects evidence and keeps the original IM intact', async () => {
    const { run, samples, read, sessionId } = conversation()
    const store = secretaryStore(), memory = store.library
    const saved = memory.save('user','personal',{ id:'place', topic:'about', text:'revocable-place' })!
    const share = (enabled:boolean) => memory.share('user',{ recipient:store.subject(), collection:'personal',entry:'place',fixed:null },enabled)
    share(true)
    await run('a','source',true)
    await run('b','later')
    expect(JSON.stringify(samples.at(-1)!.messages)).toContain('revocable-place')
    const latest = async (messageId:string) => {
      const input = {sessionId,action:'requests',messageId}
      const {rows} = await secretaryRequest('context',input) as {rows:{id:string}[]}
      return secretaryRequest('context',{sessionId,action:'request',requestId:rows[0].id})
    }
    expect(JSON.stringify(await latest('b'))).toContain('revocable-place')
    const inspectUsage = () => secretaryRequest('memory',{action:'inspect',role:'chief'})
    expect(await inspectUsage()).toMatchObject({collections:expect.arrayContaining([
      expect.objectContaining({id:'personal',entries:expect.arrayContaining([
        expect.objectContaining({id:'place',usage:[{role:'chief',version:1,activities:1}]}),
      ])}),
    ])})
    share(false)
    expect(await latest('b')).toMatchObject({restricted:true})
    expect(JSON.stringify(await latest('b'))).not.toContain('revocable-place')
    await run('c','fresh')
    expect(JSON.stringify(await latest('c'))).toContain('fresh')
    expect(JSON.stringify(await latest('c'))).not.toContain('revocable-place')
    const current = JSON.stringify(samples.at(-1)!.messages)
    expect(current).not.toMatch(/revocable-place|answer-a|answer-b|tool-evidence/u)
    await expect(read('read_context',{ messageId:'input-a' })).rejects.toThrow()
    expect(getMessages(sessionId).find(row => row.id==='input-a')?.content).toBe('source')
    expect(roleMemory(store,'chief').items.some(m => m.key===saved.key)).toBe(false)
  })

  it('forgets a removed memory, blocks the source and refuses an in-flight Dream result', async () => {
    const { sessionId, run, read } = conversation()
    const store = secretaryStore(), enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    await run('seed','source with sensitive term')
    await finishSecretaryTurn(sessionId,'source with sensitive term','answer-seed','seed')
    const raw = { topic:'about', text:'sensitive term', id:'forget', source:{ sessionId,messageId:'input-seed' } }
    await secretaryRequest('saveMemory',raw)
    const [saved] = store.memory()
    const invoke = (action: string, extra = {}) => secretaryRequest('memory', { action,
      id:raw.id, collection:saved.collection, expectedVersion:saved.version, ...extra })
    await invoke('remove')
    expect(store.memory()).toEqual([])
    const view = await secretaryRequest('memory',{ action:'inspect', role:'chief' }) as { collections: { entries: {status:string}[] }[] }
    expect(view.collections.flatMap(c => c.entries)).toContainEqual(expect.objectContaining({ status:'removed' }))
    const job = store.dreams.freeze(store.dreams.pending(store.subject(),false),'manual')
    const preview = await invoke('preview_forget') as { preview:string }
    expect(preview).toMatchObject({ sources:1, matchingTurns:1, entries:1 })
    await expect(invoke('forget',{ preview:'obsolete' })).rejects.toThrow('预览')
    expect(await invoke('forget',{ preview:preview.preview })).toMatchObject({ forgotten:true, pending:[] })
    expect(() => commitDream(store.dreams,job,{
      save:[{kind:'fact',id:'alternate',topic:'preferences',text:'paraphrased',refs:[job.turns[0].seq]}],prune:[],
    },false)).toThrow('整理依据已变化')
    expect(store.memory()).toEqual([])
    expect(store.dreams.pending(store.subject(),false).turns).toEqual([])
    expect(store.saveMemory({ ...raw,id:'blocked' },true)).toBe(false)
    expect(getMessages(sessionId).some(m => m.content.includes('sensitive term'))).toBe(true)
    await expect(read('read_context',{ messageId:'input-seed' })).rejects.toThrow()
  })

  it('freezes learned modules across an active conversation, keeps handwritten persona protected and restores versions', async () => {
    const { run,samples,sessionId } = conversation()
    const store = secretaryStore(), subject = store.subject()
    const request = (action:string, fields = {}) => secretaryRequest('learning',{ role:'chief',action,...fields })
    const { presets } = await request('inspect') as {presets:{ id:string; name:string }[]}
    await expect(request('preview_preset',{id:presets[0].id})).resolves.toMatchObject({title:presets[0].name})
    await request('persona',{ title:'手写',text:'原始角色文案' })
    expect(secretaryAssembly(sessionId,getSessionMetadata(sessionId)!).persona).toContain('原始角色文案')
    store.dreams.record(subject,sessionId,'original','msg','长期用一句话给我结论','模型推测要先汇报所有进度')
    const freeze = () => store.dreams.freeze(store.dreams.pending(subject,false),'manual')
    const job = freeze()
    expect(dreamInput(job,'instruction')).not.toMatch(/模型推测|原始角色文案/u)
    const now = vi.spyOn(Date,'now').mockReturnValue(Date.now())
    await run('first','work')
    const ref = job.turns[0].seq
    const preference = { kind:'preference',id:'length',text:'短汇报',title:'简报',refs:[ref] }
    const persona = job.entries.find(e => e.learning?.kind === 'persona')!
    const result = { save:[preference,
      { ...preference,kind:'module',id:persona.id,text:'错误覆盖' },
      { ...preference,kind:'module',id:'format',text:'候选语气' },
      { ...preference,kind:'skill',id:'weekly',text:'候选流程',condition:'每周',verification:'用户确认' },
      { ...preference,kind:'permission',id:'admin',text:'全权' },
    ],prune:[] }
    commitDream(store.dreams,job,result,false)
    expect(() => commitDream(store.dreams,job,result,false)).toThrow('整理依据')
    await run('second','still here')
    expect(JSON.stringify(samples.at(-1)!.messages)).not.toContain('短汇报')
    now.mockReturnValue(Date.now()+31*60000)
    await run('third','back')
    const cold = JSON.stringify(samples.at(-1)!.messages)
    expect(cold).toContain('短汇报')
    expect(cold).not.toMatch(/候选流程|候选语气|错误覆盖|全权/u)
    const entry = (id:string) => store.dreams.entries(subject).find(e => e.id === id)!
    expect(entry(persona.id).text).toBe('原始角色文案')
    expect(store.memory()).toEqual([])
    await expect(request('enable',{key:entry('weekly').key,expectedVersion:1})).rejects.toThrow('Skill')
    await request('enable',{key:entry('format').key,expectedVersion:1})
    expect(roleMemory(store,'chief').text).toContain('候选语气')
    const key = entry('length').key
    store.dreams.record(subject,sessionId,'more','msg2','以后短一些','好')
    const update = freeze()
    commitDream(store.dreams,update,{save:[{ ...preference,text:'一句话',refs:[update.turns[0].seq] }],prune:[]},false)
    expect(entry('length')).toMatchObject({ version:2,text:'一句话' })
    await request('restore',{ key,expectedVersion:2,version:1 })
    expect(entry('length')).toMatchObject({ version:3,text:'短汇报',pinned:true })
    await expect(request('disable',{ key,expectedVersion:2 })).rejects.toThrow('变化')
    await request('disable',{ key,expectedVersion:3 })
    expect(roleMemory(store,'chief').text).not.toContain('短汇报')
    const preview = await request('preview_forget',{key,expectedVersion:4}) as {preview:string}
    await request('forget',{key,expectedVersion:4,preview:preview.preview})
    await expect(request('restore',{key,expectedVersion:4,version:1})).rejects.toThrow('不可用')
    expect(entry('format').status).toBe('review')
    await secretaryRequest('memory',{ action:'configure',role:'chief',policy:{ ...roleMemory(store,'chief').settings,mode:'off' } })
    expect(secretaryAssembly(sessionId,getSessionMetadata(sessionId)!).persona).toContain('原始角色文案')
    expect(roleMemory(store,'chief').text).not.toContain('候选语气')
    await expect(request('restore',{key:entry('format').key,expectedVersion:2,version:1})).rejects.toThrow('变化')
  })

  it('admits only authorized actual edits in the same session and revokes pending prediction learning', () => {
    const store = secretaryStore(), dreams = store.dreams, subject = store.subject()
    const text = '以后邮件一律先说结论'
    const job = () => dreams.pending(subject,true)
    dreams.configure(subject,0,{ ...job().policy,prediction:true })
    for (const id of ['accepted','edited','local']) dreams.markPrediction(subject,'s',id,text)
    dreams.confirmEdit(subject,'other','accepted',text)
    dreams.confirmEdit(subject,'s','edited',text)
    for (const id of ['accepted','edited','local']) dreams.record(subject,'s',id,id,text,'ok',Date.now(),id)
    expect(dreams.pending(subject,false).turns).toEqual([])
    expect(job().turns.map(t => t.id)).toEqual(['edited'])
    const frozen = dreams.freeze(job(),'manual')
    dreams.clearFeedback(subject,'s')
    expect(job().turns).toEqual([])
    expect(dreams.current(frozen,true)).toBe(false)
  })

  it('holds a pending decision across inactivity and respects hidden and oversized messages on the next restart', async () => {
    const { sessionId, run, samples, read } = conversation()
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await run('a', 'hide-me')
    secretaryDecision('pending', sessionId)
    now.mockReturnValue(Date.now() + 13 * 3600_000)
    try { await run('b', 'large-token-'.repeat(1000)) }
    finally { secretaryDecision('pending') }
    expect(await read('activities')).toMatchObject({ activities: [{ turns: 2 }] })
    getDb().prepare('INSERT INTO secretary_message_flags(session,id,hidden) VALUES(?,?,1)').run(sessionId, 'input-a')
    secretaryStore().saveProfile({ historyTokenBudget: 250, recentActivityCount: 0 })
    now.mockReturnValue(Date.now() + 13 * 3600_000)
    const next = await secretaryRequest('context',{action:'preview',sessionId})
    expect(next).toMatchObject({reason:'cooldown',inherited:[],history:{references:['input-b']}})
    expect(JSON.stringify(next)).not.toMatch(/hide-me|large-token-/u)
    await run('c', 'hello')
    const current = JSON.stringify(samples.at(-1)!.messages)
    expect(current).not.toMatch(/hide-me|large-token-/u)
    expect(current).toContain('omitted')
    expect(current).toContain('answer-b')
  })
})
