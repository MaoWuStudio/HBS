// SPDX-License-Identifier: MPL-2.0
import { installSecretaryIntegrationLifecycle, withWorkAccountTestHooks } from './test-support/secretary-integration-harness'
import { setImmediate as nextImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import type { HbsAssistantHubRoutine, HbsAssistantRoutineRun } from '@hongbaoshu/frontend-api/plugin'
import { installScheduledTaskService, type ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { getDb, getMessages } from '../persistence/database/app-database'
import { bindSecretaryQueue, chiefSession, deliverSecretaryRoutine, finishSecretaryTurn,
  secretaryRequest, secretaryRoutine } from './secretary-runtime'

describe('secretary routine scheduling, evidence, recovery and delivery', () => {
  installSecretaryIntegrationLifecycle({ prefix:'secretary-routines-', installScheduler:true })

  const start = Date.parse('2099-05-10T12:30:00+08:00'), step=300000
  const finite = {action:'create',title:'HBS 社区巡检',prompt:'只读检查外部活动',at:new Date(start).toISOString(),
    every_ms:step,end_at:new Date(start+6*step).toISOString(),
    plan:{ kind:'github',startNotice:'开始巡检',finalReport:true,github:{
      connection:'public',repos:['org/one','org/two'],externalOnly:true,
    }} }
  const history = async (id:string) => (await secretaryRequest('routine',{action:'runs',id}) as {items:HbsAssistantRoutineRun[]}).items
  function clock() {
    let now=start-step
    const fired:string[]=[]
    const scheduler=installScheduledTaskService({database:getDb,now:()=>now,onError(error){throw error},
      deliver(task,key,meta){fired.push(key); deliverSecretaryRoutine(task,key,meta)} })
    return {scheduler,fired,tick(at:number){now=at;scheduler.tick()}}
  }
  it('preflights actual restricted tools and delivers a plain reminder with no model or GitHub account',async () => {
    const enqueue=vi.fn()
    bindSecretaryQueue(enqueue)
    const chief=chiefSession()
    const {tick,scheduler}=clock()
    const authority={readOnly:true,allowedRepos:['org/one'],allowedTools:['browser'],allowedDomains:['github.com']}
    const preview=await secretaryRequest('routine',{...finite,action:'preflight',authority})
    expect(preview).toMatchObject({preflight:{ready:false,tools:[],problems:expect.arrayContaining([expect.stringContaining('api.github.com')])}})
    expect(scheduler.list()).toEqual([])
    expect(await secretaryRequest('routine',{...finite,authority})).toMatchObject({status:'paused',preflight:{ready:false}})
    const reminder = await secretaryRequest('routine',{action:'create',plan:{kind:'reminder'},title:'开始',prompt:'记得巡检 GitHub',at:finite.at}) as HbsAssistantHubRoutine
    tick(start)
    await vi.waitFor(()=>expect(getMessages(chief).map(m=>m.content)).toEqual(['记得巡检 GitHub']))
    expect(enqueue).not.toHaveBeenCalled()
    expect(await secretaryRequest('context',{sessionId:chief,action:'requests',messageId:getMessages(chief)[0].id}))
      .toMatchObject({rows:[],run:{routineId:reminder.id,requests:0}})
    const receipt = (await history(reminder.id))[0]
    expect(await secretaryRequest('listActivities',{})).toMatchObject({items:expect.arrayContaining([
      expect.objectContaining({routineId:reminder.id,runId:receipt.id}),
    ])})
    expect(await secretaryRequest('routine',{action:'runs',id:reminder.id,runId:'unknown'})).toEqual({items:[]})
    expect(await history(reminder.id)).toMatchObject([{receipt:{delivery:{text:{state:'sent'}}}}])
    expect(scheduler.list().find(row=>row.id===reminder.id)?.status).toBe('delivered')
  })

  it('runs seven bounded checks on two repositories, follows pagination and observes reviews even with an unchanged head',async () => {
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const enqueue=vi.fn()
      bindSecretaryQueue(enqueue)
      const chief=chiefSession(),{tick,fired,scheduler}=clock()
      let reviews=0,pulls=0,second=0
      const response=(data:unknown,headers={},status=200)=>({status,headers,text:JSON.stringify(data)})
      secretaryWorkTestHooks.setGithubTransport(async request=>{
        const url=new URL(request.url)
        expect(url.origin).toBe('https://api.github.com')
        expect(request.headers.authorization).toBeUndefined()
        if (!url.search) return response({private:false})
        if (url.pathname.endsWith('/pulls')) {
          pulls++
          if (request.headers['if-none-match']) return response(null,{},304)
          return response([{id:1,number:7,head:{sha:'same'},updated_at:new Date(start-1000).toISOString()}],{etag:'fixed'})
        }
        if (url.pathname.endsWith('/reviews')) {
          reviews++
          return response(url.pathname.includes('/one/') ? [{id:2,submitted_at:new Date(start+step).toISOString(),user:{login:'reviewer'}}] : [])
        }
        if (url.pathname.endsWith('/issues/comments') && url.pathname.includes('/one/')) {
          if (url.searchParams.get('page')==='1') return response([],{link:'<https://other.invalid/>; rel="next"'})
          second++
          return response([{id:3,updated_at:new Date(start+step).toISOString(),user:{login:'contributor'},author_association:'NONE'}])
        }
        return response([])
      })
      const task=await secretaryRequest('routine',finite) as HbsAssistantHubRoutine
      expect(task).toMatchObject({status:'active',preflight:{ready:true},timing:{endAt:start+6*step}})
      for(let i=0;i<7;i++){
        tick(start+i*step)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(i+1))
      }
      tick(start+7*step)
      expect(fired).toHaveLength(7)
      expect(scheduler.list()[0].status).toBe('delivered')
      expect([pulls,reviews,second]).toEqual([14,14,7])
      const runs=await history(task.id)
      expect(runs[0]).toMatchObject({final:true,summary:expect.stringContaining('核实新活动 2 条')})
      expect(new Set(runs.map(row=>row.runSession)).size).toBe(7)
      expect(await secretaryRequest('context',{sessionId:chief,action:'background'})).toMatchObject({
        tasks:expect.arrayContaining([expect.objectContaining({routineId:task.id,requests:0})]),
      })
      expect(await secretaryRequest('context',{sessionId:chief,action:'requests',runId:runs[0].id})).toMatchObject({rows:[]})
      await expect(secretaryRequest('context',{sessionId:runs[0].runSession,action:'requests'})).rejects.toThrow()
      expect(runs.every(row=>row.coverage?.length===10)).toBe(true)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(3))
      expect(getMessages(chief)[1].content).toContain('组织身份待核实')
      expect(enqueue).not.toHaveBeenCalled()
    })
  })

  it('coalesces thirteen hours offline into one original window and keeps partial coverage per source',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{fired,tick,scheduler}=clock()
      secretaryWorkTestHooks.setGithubTransport(async req=>{
        const url=new URL(req.url)
        if (!url.search) return {status:200,text:'{"private":false}',headers:{}}
        if (url.pathname.startsWith('/repos/org/two/')) return {status:403,text:'{}',headers:{}}
        return {status:200,headers:{},text:JSON.stringify([
          {id:1,updated_at:new Date(start+step).toISOString(),user:{login:'visible'}},
          {id:2,updated_at:new Date(start+7*step).toISOString(),user:{login:'late'}},
        ])}
      })
      const task=await secretaryRequest('routine',{...finite,plan:{...finite.plan,github:{...finite.plan.github,events:['comments']}}}) as HbsAssistantHubRoutine
      tick(start+13*3600000)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
      tick(start+14*3600000)
      expect(fired).toHaveLength(1)
      expect(scheduler.list()[0].status).toBe('delivered')
      const runs=await history(task.id)
      expect(runs).toMatchObject([{outcome:'partial',final:true,missed:6,coverage:[
        {status:'verified_changed',from:start,through:start+step*6,changes:[{author:'visible'}]},{status:'unavailable'},
      ]}])
      expect(runs[0].summary).not.toMatch(/late|开始巡检/u)
      expect(getDb().prepare('SELECT repo FROM secretary_source_cursors').pluck().all()).toEqual(['org/one'])
      await secretaryRequest('routine',{action:'delete',id:task.id})
      expect(await history(task.id)).toHaveLength(1)
      await secretaryRequest('routine',{action:'clear_history',id:task.id})
      expect(await history(task.id)).toEqual([])
    })
  })

  it('discovers only authorized account metadata, checks actual API host and does not follow a replaced token', async()=>{
    const { secretaryWorkTestHooks } = await import('./secretary-work-service')
    const { secretaryActivityState } = await import('./secretary-runtime')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick}=clock()
      let reads=0
      secretaryWorkTestHooks.setGithubTransport(async request=>{
        const user = new URL(request.url).pathname==='/user'
        if (!user) reads++
        return { status:200,text:user?'{"login":"verified-user"}':'[]',headers:{} }
      })
      const save=(token:string)=>secretaryRequest('workAccount',{action:'save_github',token,enabled:false,repos:'org/one'})
      await save('test-token-first')
      const state=secretaryActivityState(chief,['secretary_work_accounts'])
      expect(state.tasks.connections).toMatchObject([{login:'verified-user',managedRepos:['org/one'],connected:true}])
      expect(secretaryActivityState(chief,[]).tasks.connections).toEqual([])
      expect(JSON.stringify(state)).not.toContain('test-token')
      const spec={...finite,plan:{kind:'github',github:{connection:'github',visibility:'authorized',repos:['org/one'],events:['comments']}}}
      const blocked=await secretaryRequest('routine',{...spec,authority:{allowedDomains:['github.com']}}) as HbsAssistantHubRoutine
      expect(blocked.status).toBe('paused')
      const task=await secretaryRequest('routine',{...spec,authority:{allowedDomains:['api.github.com'],allowedRepos:['org/one']}}) as HbsAssistantHubRoutine
      tick(start)
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
      expect(reads).toBe(1)
      await save('test-token-replacement')
      tick(start+step)
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(2))
      expect(reads).toBe(1)
      expect((await history(task.id))[0].outcome).toBe('unavailable')
    })
  })

  it('prevents late agent completions after stopping and keeps unrelated evidence on a partial result',async()=>{
    const queue=vi.fn()
    bindSecretaryQueue(queue)
    const chief=chiefSession()
    const task=secretaryRoutine({action:'create',title:'Mix',prompt:'check',at:finite.at,watchMode:true},'mix') as ScheduledTask
    secretaryRoutine({action:'run',id:task.id},'trial')
    const [run,key]=queue.mock.calls[0]
    const insert=getDb().prepare('INSERT INTO secretary_source_observations VALUES(?,?,?,?,?)')
    insert.run(run,'a','secretary_github','org/a','未授权')
    insert.run(run,'b','web_fetch','org/b',null)
    await finishSecretaryTurn(run,'','{"observation":"checked B","summary":"B available"}','mixed-result',key)
    expect(await history(task.id)).toMatchObject([{outcome:'partial',observations:expect.arrayContaining([expect.objectContaining({repo:'org/b'})])}])
    expect(getMessages(chief)[0].content).toContain('B available')
    secretaryRoutine({action:'run',id:task.id},'retry')
    const [late,lateId]=queue.mock.calls[1]
    secretaryRoutine({action:'stop',id:task.id},'stop')
    await finishSecretaryTurn(late,'','{"observation":"later","summary":"stale"}','late',lateId)
    expect(getMessages(chief)).toHaveLength(1)
    expect((await history(task.id))[0].outcome).toBe('cancelled')
  })

  it('resumes a persisted final read after process restart once and does not repeat the start notice',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    const {closeDatabase}=await import('../persistence/database/app-database')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession()
      secretaryWorkTestHooks.setGithubTransport(request=>new Promise(resolve=>{
        request.signal!.addEventListener('abort',()=>resolve({status:200,text:'{}',headers:{}}),{once:true})
      }))
      const {tick,scheduler}=clock()
      const task=await secretaryRequest('routine',{...finite,plan:{...finite.plan,github:{...finite.plan.github,events:['comments']}}}) as HbsAssistantHubRoutine
      tick(start+13*3600000)
      expect(getDb().prepare('SELECT count(*) FROM secretary_jobs').pluck().get()).toBe(1)
      scheduler.shutdown()
      await closeDatabase()
      const transport=vi.fn(async (req:{url:string})=>({status:200,text:req.url.includes('?')?'[]':'{"private":false}',headers:{}}))
      secretaryWorkTestHooks.setGithubTransport(transport)
      const restored=clock()
      bindSecretaryQueue(vi.fn())
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
      restored.tick(start+14*3600000)
      expect(await history(task.id)).toMatchObject([{final:true,missed:6}])
      expect(restored.fired).toEqual([])
      expect(transport).toHaveBeenCalledTimes(4)
      expect(getDb().prepare('SELECT count(*) FROM secretary_jobs').pluck().get()).toBe(0)
    })
  })

  it('cancels the in-flight check without a late message and never reactivates the stopped plan',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{fired,tick}=clock()
      const signals:AbortSignal[]=[]
      secretaryWorkTestHooks.setGithubTransport(request=>new Promise(resolve=>{
        signals.push(request.signal!)
        request.signal!.addEventListener('abort',()=>resolve({status:200,text:'{"private":false}',headers:{}}),{once:true})
      }))
      const task=await secretaryRequest('routine',{...finite,plan:{...finite.plan,startNotice:undefined}}) as HbsAssistantHubRoutine
      tick(start)
      expect(signals).toHaveLength(1)
      await expect(secretaryRequest('routine',{id:task.id,action:'stop'})).resolves.toMatchObject({stopped:true,status:'paused'})
      expect(signals[0].aborted).toBe(true)
      await nextImmediate()
      tick(start+6*step)
      expect(fired).toHaveLength(1)
      expect(await history(task.id)).toMatchObject([{outcome:'cancelled'}])
      await expect(secretaryRequest('routine',{id:task.id,action:'resume'})).rejects.toThrow('停止')
      expect(getMessages(chief)).toEqual([])
    })
  })

  it('coalesces two repositories and three limited scans, preserving all gaps and a single closing report',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(), {tick}=clock()
      const calls:string[]=[]
      const now=vi.spyOn(Date,'now').mockReturnValue(start)
      try {
        secretaryWorkTestHooks.setGithubTransport(async request=>{
          expect(request.headers.authorization).toBeUndefined()
          calls.push(request.url)
          return {status:403,text:JSON.stringify({message:'API rate limit exceeded for 192.0.2.1.'}),
            headers:{'retry-after':'1200','x-ratelimit-remaining':'0','x-ratelimit-reset':String((start+1200000)/1000)}}
        })
        const task=await secretaryRequest('routine',{...finite,end_at:new Date(start+step*2).toISOString()}) as HbsAssistantHubRoutine
        for (let i=0;i<3;i++) {
          now.mockReturnValue(start+i*step)
          tick(start+i*step)
          await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(i+1))
        }
        await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(3))
        const rows=await history(task.id)
        expect(rows.map(row=>row.coverage?.length)).toEqual([10,10,10])
        expect(rows.flatMap(row=>row.coverage!).every(c=>c.status==='unavailable' && c.failure==='rate_limit' && c.retryAt===start+1200000)).toBe(true)
        expect(rows.map(row=>row.coverage!.reduce((n,c)=>n+c.requests,0))).toEqual([0,0,1])
        expect(rows[1].receipt?.delivery).toBeUndefined()
        expect(calls).toHaveLength(1)
        const reports=getMessages(chief).map(m=>m.content)
        expect(reports[0]).toBe('开始巡检')
        for (const report of reports.slice(1)) {
          expect(report.match(/限流/gu)).toHaveLength(1)
          expect(report).toContain('0/10')
          expect(report).not.toMatch(/192\.0\.2\.1|API rate limit|未发现新活动|新活动 0 条/u)
        }
        expect(reports[2]).toContain('共执行 3 次')
        expect(getDb().prepare('SELECT count(*) FROM secretary_source_cursors').pluck().get()).toBe(0)
        expect(await secretaryRequest('routine',{...finite,action:'preflight'})).toMatchObject({
          preflight:{ready:true,connection:'public',retryAt:start+1200000},
        })
      } finally { now.mockRestore() }
    })
  })

  it('isolates permission failures, shares only the same quota and resumes from the last verified cursor after restart',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    const {closeDatabase}=await import('../persistence/database/app-database')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(), initial=clock()
      const now=vi.spyOn(Date,'now').mockReturnValue(start)
      const requests:string[]=[]
      const plan={...finite.plan,startNotice:undefined,github:{...finite.plan.github,events:['issues','comments']}}
      try {
        secretaryWorkTestHooks.setGithubTransport(async req=>{
          const url=new URL(req.url)
          requests.push(req.url)
          if(url.pathname.startsWith('/repos/org/one')) return {status:403,headers:{},text:'{"message":"Forbidden"}'}
          return {status:200,headers:{},text:url.search?'[]':'{"private":false}'}
        })
        const task=await secretaryRequest('routine',{...finite,plan}) as HbsAssistantHubRoutine
        initial.tick(start)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
        expect(requests.filter(url=>url.includes('/org/one'))).toHaveLength(1)
        expect((await history(task.id))[0]).toMatchObject({verificationStatus:'partial',coverage:[
          {failure:'access',requests:1},{failure:'access',requests:0},{status:'verified_unchanged'},{status:'verified_unchanged'},
        ]})
        const reset=start+3*step
        const limited=vi.fn(async()=>({status:429,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset/1000)},text:'{}'}))
        secretaryWorkTestHooks.setGithubTransport(limited)
        now.mockReturnValue(start+step)
        initial.tick(start+step)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(2))
        expect(limited).toHaveBeenCalledOnce()
        initial.scheduler.shutdown()
        await closeDatabase()
        const restored=clock()
        bindSecretaryQueue(vi.fn())
        now.mockReturnValue(start+2*step)
        restored.tick(start+2*step)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(3))
        expect(limited).toHaveBeenCalledOnce()
        secretaryWorkTestHooks.setGithubTransport(async req=>{
          const url=new URL(req.url)
          return {status:200,headers:{},text:url.search?'[]':'{"private":false}'}
        })
        now.mockReturnValue(reset)
        restored.tick(reset)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(4))
        const recovered=(await history(task.id))[0]
        expect(recovered.coverage?.every(c=>c.from===start && c.through===reset && c.status==='verified_unchanged')).toBe(true)
        expect(recovered.verificationStatus).toBe('verified_unchanged')
        await vi.waitFor(()=>expect(getMessages(chief).at(-1)?.content).toContain('已补查'))
      } finally { now.mockRestore() }
    })
  })

  it('retains pending findings across pause and resume, separates verification from delivery and keeps deleted history discoverable',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick}=clock()
      const plan={kind:'github',notify:'summary',finalReport:true,github:{connection:'public',repos:['org/one'],events:['comments']}}
      secretaryWorkTestHooks.setGithubTransport(async request=>{
        const data=!new URL(request.url).search ? {private:false}
          : [{id:13,updated_at:new Date(start+60000).toISOString(),user:{login:'outsider'},author_association:'NONE'}]
        return {status:200,text:JSON.stringify(data),headers:{}}
      })
      const task=await secretaryRequest('routine',{...finite,plan}) as HbsAssistantHubRoutine
      const act=(action:string)=>secretaryRequest('routine',{action,id:task.id})
      for(let i=0;i<7;i++){
        if(i===2){
          await expect(act('clear_history')).rejects.toThrow('停止')
          await act('pause')
          await expect(act('clear_history')).rejects.toThrow('停止')
          await act('resume')
          await secretaryRequest('routine',{action:'update',id:task.id,title:'Revised title',authority:{readOnly:true}})
        }
        tick(start+i*step)
        await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(i+1))
      }
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
      const runs=await history(task.id)
      expect(runs[0]).toMatchObject({final:true,verificationStatus:'verified_unchanged',receipt:{delivery:{text:{state:'sent'}}}})
      expect(new Set(runs.map(row=>row.planVersion)).size).toBe(2)
      expect(runs[0].receipt?.checkedScope).toBe('Revised title')
      expect(new Set(runs.map(row=>row.scopeVersion)).size).toBe(1)
      const summary=getMessages(chief)[0].content
      expect(summary).toContain('共执行 7 次，核实新活动 1 条')
      expect(summary.match(/outsider/gu)).toHaveLength(1)
      await act('delete')
      const visible=async()=>((await secretaryRequest('context',{sessionId:chief,action:'background'})) as {tasks:{routineId:string}[]}).tasks
      expect(await visible()).toHaveLength(7)
      expect(await secretaryRequest('context',{sessionId:chief,action:'requests',runId:runs[0].id})).toMatchObject({rows:[]})
      const other=JSON.stringify({owner:'different-installation'})
      getDb().prepare('UPDATE secretary_run_evidence SET document=? WHERE id=?').run(other,runs[6].id)
      expect(await visible()).toHaveLength(6)
      expect(await history(task.id)).toHaveLength(6)
      await act('clear_history')
      expect(await visible()).toEqual([])
      expect(getDb().prepare('SELECT count(*) FROM secretary_run_evidence').pluck().get()).toBe(1)
      expect(getMessages(chief)).toHaveLength(1)
    })
  })

  it('requires a matching observation for an agent watch and isolates trials and late results',async()=>{
    const enqueue=vi.fn()
    bindSecretaryQueue(enqueue)
    const chief=chiefSession(),{tick}=clock()
    const spec={...finite,plan:{kind:'agent',observation:'web'},watchMode:true}
    const preview=(params:object)=>secretaryRequest('routine',{...spec,action:'preflight',...params})
    await expect(preview({plan:{kind:'agent'},authority:{allowedTools:['secretary_history']}})).resolves.toMatchObject({preflight:{ready:false}})
    await expect(preview({authority:{allowedTools:['file_read']}})).resolves.toMatchObject({preflight:{ready:false}})
    await expect(preview({authority:{allowedTools:['web_fetch']}})).resolves.toMatchObject({preflight:{ready:true,tools:['web_fetch']}})
    await expect(preview({plan:{kind:'agent',observation:'history'},authority:{allowedTools:['secretary_history']}}))
      .resolves.toMatchObject({preflight:{ready:true}})
    const task=await secretaryRequest('routine',spec) as HbsAssistantHubRoutine
    const state=()=>getDb().prepare('SELECT baselineObservation,checkedAt,signInRequired FROM secretary_routines WHERE id=?').get(task.id)
    const finish=async(i:number,value:string,tool='web_fetch')=>{
      const [session,key]=enqueue.mock.calls[i]
      getDb().prepare('INSERT INTO secretary_source_observations VALUES(?,?,?,?,?)').run(session,'c',tool,null,null)
      await finishSecretaryTurn(session,'',JSON.stringify({observation:value,summary:value}),'answer'+i,key)
    }
    await secretaryRequest('routine',{action:'run',id:task.id})
    await finish(0,'trial-view')
    expect(state()).toEqual({baselineObservation:null,checkedAt:null,signInRequired:null})
    expect((await history(task.id))[0].trial).toBe(true)
    tick(start)
    await finish(1,'unsupported','secretary_history')
    expect((await history(task.id))[0].verificationStatus).toBe('unavailable')
    expect(state()).toMatchObject({baselineObservation:null,checkedAt:null})
    tick(start+step)
    tick(start+2*step)
    await finish(3,'newer')
    const stable=state()
    expect(stable).toMatchObject({baselineObservation:'newer',checkedAt:expect.any(Number)})
    const messages=getMessages(chief).length
    await finish(2,'older')
    expect(state()).toEqual(stable)
    expect((await history(task.id))[0].outcome).toBe('skipped')
    expect(getMessages(chief)).toHaveLength(messages)
    await secretaryRequest('routine',{action:'run',id:task.id})
    const [id,key]=enqueue.mock.calls[4]
    await finishSecretaryTurn(id,'','{"requiresSignIn":{"reason":"login"}}','test-sign-in',key)
    expect(state()).toEqual(stable)
    tick(start+3*step)
    expect(JSON.stringify(enqueue.mock.calls[5])).toContain(String(start+2*step))
  })

  it('keeps explicit watchMode changed=false runs silent even when wording shifts and falls back to observation on closing summary', async () => {
    const enqueue = vi.fn()
    bindSecretaryQueue(enqueue)
    const chief = chiefSession(), { tick } = clock()
    const task = await secretaryRequest('routine', {
      action: 'create', title: '网页动态巡检', prompt: '核对新版本发布，无实质变化保持静默',
      at: new Date(start).toISOString(), every_ms: step, end_at: new Date(start + 2 * step).toISOString(),
      watchMode: true, plan: { kind: 'agent', observation: 'web', finalReport: true },
    }) as HbsAssistantHubRoutine
    const complete = async (callIndex: number, payload: object, answerId: string) => {
      const [runSession, runKey] = enqueue.mock.calls[callIndex]!
      getDb().prepare('INSERT INTO secretary_source_observations VALUES(?,?,?,?,?)').run(runSession, 'obs-' + callIndex, 'web_fetch', null, null)
      await finishSecretaryTurn(runSession, '', JSON.stringify(payload), answerId, runKey)
    }

    tick(start)
    await complete(0, { changed: false, observation: '最新正式版 v1.0', summary: '' }, 'ans-0')
    expect(getMessages(chief)).toHaveLength(0)

    tick(start + step)
    await complete(1, { changed: false, observation: '当前最新正式版仍为 v1.0', summary: '' }, 'ans-1')
    expect(getMessages(chief)).toHaveLength(0)
    expect((await history(task.id))[0]).toMatchObject({ outcome: 'unchanged', verificationStatus: 'verified_unchanged' })
    expect(getDb().prepare('SELECT baselineObservation FROM secretary_routines WHERE id=?').pluck().get(task.id)).toBe('当前最新正式版仍为 v1.0')

    tick(start + 2 * step)
    await complete(2, { changed: false, observation: '巡检期满，最新正式版仍为 v1.0', summary: '' }, 'ans-2')
    await vi.waitFor(() => expect(getMessages(chief)).toHaveLength(1))
    expect(getMessages(chief)[0]!.content).toContain('巡检结束')
    expect(getMessages(chief)[0]!.content).toContain('巡检期满，最新正式版仍为 v1.0')
  })

  it('fills transient gaps after all three managed repos, counting attempts and sharing the recovered PR list with Reviews',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick,fired}=clock()
      const repos=['org/one','org/two','org/three']
      const paths:string[]=[]
      const auth=new Set<string | undefined>()
      const at=new Date(start+6*step).toISOString()
      const ok=(data:unknown)=>({status:200,headers:{},text:JSON.stringify(data)})
      secretaryWorkTestHooks.setGithubTransport(async req=>{
        const url=new URL(req.url), path=url.pathname
        if (path==='/user') return ok({login:'me'})
        paths.push(path)
        auth.add(req.headers.authorization)
        if (['/repos/org/one/issues','/repos/org/one/pulls','/repos/org/one/issues/comments'].includes(path)
          && !paths.includes('/repos/org/three/pulls/comments')) {
          throw new Error('Client network socket disconnected before secure TLS connection was established')
        }
        if (path==='/repos/org/one/pulls') return ok([{id:1,number:7,updated_at:at,user:{login:'contributor'}}])
        if (path.endsWith('/reviews')) return ok([{id:2,submitted_at:at,user:{login:'reviewer'}}])
        return ok([])
      })
      await secretaryRequest('workAccount',{action:'save_github',token:'managed-token',enabled:false,repos:repos.join('\n')})
      const task=await secretaryRequest('routine',{...finite,plan:{kind:'github',github:{
        connection:'github',visibility:'authorized',repos,events:['issues','pulls','comments','reviews','inline'],
      }}}) as HbsAssistantHubRoutine
      tick(start+6*step)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1),{timeout:4000})
      const runs=await history(task.id)
      expect(fired).toHaveLength(1)
      expect(runs).toHaveLength(1)
      const [run]=runs
      expect(run).toMatchObject({verificationStatus:'verified_changed',final:true,through:start+6*step})
      expect(run.coverage?.slice(0,5)).toMatchObject([
        {requests:3,status:'verified_unchanged'},{requests:3,status:'verified_changed',changes:[{id:'1'}]},
        {requests:3,status:'verified_unchanged'},{requests:1,status:'verified_changed',changes:[{id:'2'}]},
        {requests:1,status:'verified_unchanged'},
      ])
      expect(run.coverage?.every(row=>row.through===start+6*step && !row.failure && !row.reason)).toBe(true)
      expect(run.coverage?.reduce((n,row)=>n+row.requests,0)).toBe(paths.length)
      expect(paths.slice(-4)).toEqual(['/repos/org/one/issues','/repos/org/one/pulls','/repos/org/one/issues/comments','/repos/org/one/pulls/7/reviews'])
      expect(paths).toHaveLength(19)
      expect(auth).toEqual(new Set(['Bearer managed-token']))
      expect(run.summary).toContain('15/15')
      expect(run.summary).toContain('核实新活动 2 条')
      expect(getDb().prepare('SELECT count(*) FROM secretary_source_cursors').pluck().get()).toBe(15)
    })
  })

  it('reuses pages and completed PRs and leaves permanent and persistent failures unverified on the closing pass',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick}=clock()
      const paths:string[]=[]
      const stamp=new Date(start+step).toISOString()
      const reset=Object.assign(new Error('untrusted 192.0.2.1'),{code:'ECONNRESET'})
      secretaryWorkTestHooks.setGithubTransport(async req=>{
        const url=new URL(req.url),path=url.pathname
        paths.push(path)
        if (!url.search) return {status:200,headers:{},text:'{"private":false}'}
        if (path.endsWith('/pulls')) return {status:200,headers:{},text:JSON.stringify(
          [1,2,3].map(number=>({number,id:number,updated_at:stamp})),
        )}
        if (path.endsWith('/2/reviews')) {
          if (url.searchParams.get('page')==='1') return {status:200,headers:{link:'<unused>; rel="next"'},text:JSON.stringify([{id:8,submitted_at:stamp}])}
          return {status:403,headers:{},text:'{"message":"private"}'}
        }
        if (path.endsWith('/3/reviews') && paths.filter(p=>p===path).length<3) throw reset
        if (path.endsWith('/issues')) throw reset
        if (path.endsWith('/comments')) {
          if (url.searchParams.get('page')==='1') return {status:200,headers:{link:'<unused>; rel="next"'},text:JSON.stringify([{id:10,updated_at:stamp}])}
          if (!paths.includes('/repos/org/one/issues')) throw reset
          return {status:200,headers:{},text:JSON.stringify([{id:11,updated_at:stamp}])}
        }
        return {status:200,headers:{},text:JSON.stringify([{id:path.endsWith('/1/reviews')?7:9,submitted_at:stamp}])}
      })
      const plan={kind:'github',github:{connection:'public',repos:['org/one'],events:['reviews','comments','issues']}}
      const task=await secretaryRequest('routine',{...finite,plan}) as HbsAssistantHubRoutine
      tick(start+6*step)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1),{timeout:4000})
      const [run]=await history(task.id)
      expect(run).toMatchObject({verificationStatus:'partial',coverage:[
        {event:'reviews',status:'partial',requests:8,failure:'access',changes:[{id:'7'},{id:'8'},{id:'9'}]},
        {event:'comments',status:'verified_changed',requests:4,changes:[{id:'10'},{id:'11'}]},
        {event:'issues',status:'failed',requests:3,failure:'read'},
      ]})
      expect(run.summary).toContain('1/3')
      expect(run.summary).toContain('GitHub 网络连接中断')
      expect(run.summary).toContain('403')
      expect(JSON.stringify(run)).not.toMatch(/192\.0\.2|untrusted|private|未发现新活动/u)
      expect(getDb().prepare('SELECT event FROM secretary_source_cursors').pluck().all()).toEqual(['comments'])
      expect(paths.filter(p=>p.endsWith('/pulls') || p.endsWith('/1/reviews') || p.endsWith('/2/reviews'))).toHaveLength(4)
    })
  })

  it('rechecks authorization while waiting and never uses a revoked managed connection on a retry or closing pass',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      chiefSession()
      const {tick}=clock()
      const calls:string[]=[]
      secretaryWorkTestHooks.setGithubTransport(async req=>{
        if (new URL(req.url).pathname==='/user') return {status:200,headers:{},text:'{"login":"me"}'}
        calls.push(new URL(req.url).pathname+' '+req.headers.authorization)
        if (new URL(req.url).pathname.startsWith('/repos/org/two/')) return {status:200,headers:{},text:'[]'}
        throw Object.assign(new Error('reset'),{code:'ECONNRESET'})
      })
      const save=(repos:string)=>secretaryRequest('workAccount',{action:'save_github',token:'first-token',enabled:false,repos})
      await save('org/one\norg/two')
      const plan={kind:'github',github:{connection:'github',visibility:'authorized',repos:['org/one','org/two'],events:['comments']}}
      const task=await secretaryRequest('routine',{...finite,plan}) as HbsAssistantHubRoutine
      tick(start+6*step)
      await nextImmediate()
      await save('org/two')
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
      expect(calls).toEqual(['/repos/org/one/issues/comments Bearer first-token','/repos/org/two/issues/comments Bearer first-token'])
      expect((await history(task.id))[0].coverage).toMatchObject([
        {failure:'access',requests:1,status:'unavailable'},{requests:1,status:'verified_unchanged'},
      ])
      expect(getDb().prepare('SELECT repo FROM secretary_source_cursors').pluck().all()).toEqual(['org/two'])
    })
  })

  it('does not send queued closing reads once another source exhausts the quota',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      chiefSession()
      const {tick}=clock()
      const calls:string[]=[]
      secretaryWorkTestHooks.setGithubTransport(async req=>{
        const path=new URL(req.url).pathname
        calls.push(path)
        if (path==='/repos/org/one') throw Object.assign(new Error('reset'),{code:'ECONNRESET'})
        return {status:429,headers:{'retry-after':'60'},text:'{}'}
      })
      const task=await secretaryRequest('routine',finite) as HbsAssistantHubRoutine
      tick(start+6*step)
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
      expect(calls).toEqual(['/repos/org/one','/repos/org/one','/repos/org/two'])
      const [run]=await history(task.id)
      expect(run.coverage?.slice(0,5).every(c=>c.failure==='read')).toBe(true)
      expect(run.coverage?.slice(5).every(c=>c.failure==='rate_limit')).toBe(true)
      expect(run.summary.match(/网络连接中断/gu)).toHaveLength(1)
      expect(run.summary).not.toContain('未发现新活动')
    })
  })

  it('does not report partial success when every GitHub request failed',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick}=clock()
      const transport=vi.fn(async()=>({status:503,headers:{},text:'{"message":"upstream detail"}'}))
      secretaryWorkTestHooks.setGithubTransport(transport)
      const task=await secretaryRequest('routine',{...finite,plan:{...finite.plan,startNotice:undefined}}) as HbsAssistantHubRoutine
      tick(start)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
      const [run]=await history(task.id)
      expect(run).toMatchObject({outcome:'failed',verificationStatus:'failed'})
      expect(run.coverage).toHaveLength(10)
      expect(transport).toHaveBeenCalledTimes(4)
      expect(run.coverage?.map(c=>c.requests)).toEqual([2,0,0,0,0,2,0,0,0,0])
      expect(run.summary).toContain('服务暂时不可用（503）')
      expect(run.summary).not.toMatch(/upstream detail|未发现新活动/u)
    })
  })

  it('preserves an exhausted successful response and defers its changes until the summary even on a coverage warning',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(), {tick}=clock()
      const now=vi.spyOn(Date,'now').mockReturnValue(start)
      const reset=start+step
      let reads=0
      try {
        const plan={kind:'github',notify:'summary',finalReport:true,github:{connection:'public',repos:['org/one'],events:['comments','issues']}}
        secretaryWorkTestHooks.setGithubTransport(async request=>{
          reads++
          const url=new URL(request.url)
          if (!url.search) return {status:200,headers:{},text:'{"private":false}'}
          if (url.pathname.endsWith('/comments')) {
            return {status:200,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset/1000)},
              text:JSON.stringify([{id:1,user:{login:'early-author'},updated_at:new Date(start).toISOString()}])}
          }
          return {status:200,headers:{},text:'[]'}
        })
        const task=await secretaryRequest('routine',{...finite,plan,end_at:new Date(reset).toISOString()}) as HbsAssistantHubRoutine
        tick(start)
        await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
        expect(reads).toBe(2)
        expect((await history(task.id))[0]).toMatchObject({outcome:'partial',coverage:[
          {status:'verified_changed'},{failure:'rate_limit',requests:0},
        ]})
        expect(getMessages(chief)[0].content).not.toContain('early-author')
        now.mockReturnValue(reset)
        tick(reset)
        await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(2))
        expect(getMessages(chief)[1].content.match(/early-author/gu)).toHaveLength(1)
        expect(getMessages(chief)[1].content).toContain('核实新活动 1 条')
      } finally { now.mockRestore() }
    })
  })

  it('starts a separate summary scope when the repository changes',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      const chief=chiefSession(),{tick}=clock()
      const plan=(repo:string)=>({kind:'github',notify:'summary',finalReport:true,github:{connection:'public',repos:[repo],events:['comments']}})
      secretaryWorkTestHooks.setGithubTransport(async request=>{
        const url=new URL(request.url)
        const data=!url.search ? {private:false} : url.pathname.includes('/one/')
          ? [{id:7,user:{login:'first-author'},updated_at:new Date(start).toISOString()}] : []
        return {status:200,headers:{},text:JSON.stringify(data)}
      })
      const task=await secretaryRequest('routine',{...finite,plan:plan('org/one')}) as HbsAssistantHubRoutine
      tick(start)
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
      await secretaryRequest('routine',{action:'update',id:task.id,title:'Second',plan:plan('org/two')})
      tick(start+6*step)
      await vi.waitFor(()=>expect(getMessages(chief)).toHaveLength(1))
      const runs=await history(task.id)
      expect(runs[0].scopeVersion).not.toBe(runs[1].scopeVersion)
      expect(runs[0].summary).not.toContain('first-author')
      expect(runs[0].summary).toContain('当前范围共执行 1 次')
      expect(runs[1].coverage?.[0].changes[0].author).toBe('first-author')
    })
  })

  it('holds the anonymous quota across plans but permits an explicitly bound managed repository',async()=>{
    const {secretaryWorkTestHooks}=await import('./secretary-work-service')
    await withWorkAccountTestHooks(async()=>{
      chiefSession()
      const {tick}=clock()
      let publicReads=0,managedReads=0
      secretaryWorkTestHooks.setGithubTransport(async request=>{
        if (new URL(request.url).pathname==='/user') return {status:200,headers:{},text:'{"login":"hbs-user"}'}
        if (request.headers.authorization) {
          managedReads++
          return {status:200,headers:{},text:'[]'}
        }
        publicReads++
        return {status:403,headers:{'retry-after':'600'},text:'{"message":"rate limit exceeded"}'}
      })
      const task=await secretaryRequest('routine',finite) as HbsAssistantHubRoutine
      tick(start)
      await vi.waitFor(async()=>expect(await history(task.id)).toHaveLength(1))
      await secretaryRequest('workAccount',{action:'save_github',token:'test-managed',enabled:false,repos:'org/one'})
      const again={...finite,at:new Date(start+step).toISOString()}
      const other=await secretaryRequest('routine',again) as HbsAssistantHubRoutine
      await expect(secretaryRequest('routine',{...again,plan:{kind:'github',github:{...finite.plan.github,visibility:'authorized'}}})).rejects.toThrow('匿名')
      const managed=await secretaryRequest('routine',{...again,plan:{kind:'github',github:{
        connection:'github',visibility:'authorized',repos:['org/one'],events:['issues'],
      }}}) as HbsAssistantHubRoutine
      tick(start+step)
      await vi.waitFor(async()=>expect(await history(managed.id)).toHaveLength(1))
      expect((await history(other.id))[0].verificationStatus).toBe('unavailable')
      expect((await history(managed.id))[0].verificationStatus).toBe('verified_unchanged')
      expect([publicReads,managedReads]).toEqual([1,1])
    })
  })
})
