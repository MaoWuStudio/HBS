// SPDX-License-Identifier: MPL-2.0
import type { HbsRoutineCoverage, HbsAssistantRoutineRun, HbsTaskAuthority } from '@hongbaoshu/frontend-api/plugin'
import type { ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { inspectGithub, saveCoverage } from './github-inspection'
import { currentJob, planId, type RoutineJob } from './routine-plan'
import type { SecretaryStore } from './secretary-store'

interface Host {
  check():void
  finish(job:RoutineJob, outcome:HbsAssistantRoutineRun['outcome'],summary:string,notify:boolean,verification:HbsAssistantRoutineRun['verificationStatus']):void
  flush(id:string):Promise<void>
  changed():void
}
const running = new Map<string,AbortController>()
export function abortRoutineJobs(id:string) {
  running.get(id)?.abort()
  running.delete(id)
}
export function stopInspections() {
  for (const id of running.keys()) abortRoutineJobs(id)
}

const verified = (row:HbsRoutineCoverage) => row.status === 'verified_changed' || row.status === 'verified_unchanged'
const labels = { pulls:'PR',issues:'Issue',comments:'普通评论',reviews:'Review',inline:'行内评论' }
function changes(rows:HbsRoutineCoverage[]) {
  return rows.filter(verified).flatMap(row => row.changes.map(change => [
    row.repo,labels[row.event],change.author || '未知作者',
    change.membership==='unknown' && '组织身份待核实',change.url,
  ].filter(Boolean).join(' · ')))
}

function summarize(store:SecretaryStore,task:ScheduledTask,job:RoutineJob,samples:Awaited<ReturnType<typeof inspectGithub>>) {
  const plan = planId(store,task.id)
  const rows = samples.map(sample => sample.detail)
  const problems = rows.filter(row => !verified(row))
  const fresh = changes(rows)
  const fingerprint = JSON.stringify(problems.map(row => [row.repo,row.event,row.status,row.failure]))
  const last = store.db.prepare('SELECT fault FROM secretary_plans WHERE id=?').pluck().get(task.id)
  const recovered = !job.trial && !!last && last !== '[]' && !problems.length
  if (!job.trial) store.db.prepare('UPDATE secretary_plans SET fault=? WHERE id=?').run(fingerprint,task.id)

  // Version fences late writers. Scope identifies a continuous set of cursors,
  // even if the user paused and resumed or edited the title between samples.
  const prior = job.final ? store.db.prepare(`SELECT document FROM secretary_run_evidence WHERE routineId=?
    AND json_extract(document,'$.owner')=? AND json_extract(document,'$.scopeVersion')=? AND json_extract(document,'$.trial')=0
    AND json_extract(document,'$.coverage') IS NOT NULL ORDER BY rowid`).pluck()
    .iterate(task.id,plan.owner,plan.scopeVersion) : []
  let runs = 1, count = fresh.length
  const pending:string[] = []
  for (const value of prior) {
    const entry = JSON.parse(String(value)) as {changeCount:number;deferred:boolean;coverage:HbsRoutineCoverage[]}
    runs++
    count += entry.changeCount
    if (entry.deferred) pending.push(...changes(entry.coverage))
  }
  const connection = plan.github!.connection === 'public' ? 'GitHub 匿名 API' : 'GitHub 托管连接'
  const limited = problems.filter(row=>row.failure==='rate_limit')
  const retryAt = limited.reduce((at,row)=>Math.max(at,row.retryAt ?? 0),0)
  const gaps = new Map<string,number>()
  for (const {detail,notice} of samples) {
    if (verified(detail) || detail.failure==='rate_limit') continue
    const reason = notice ?? '部分来源读取失败，请查看任务详情。'
    gaps.set(reason,(gaps.get(reason) ?? 0)+1)
  }
  const deferChanges = !job.trial && !job.final && plan.notify==='summary'
  const summary = [
    task.title + (job.trial ? ' · 试跑' : job.final ? ' · 巡检结束' : ''),
    job.catchUp && '离线补查至 '+new Date(job.through).toISOString()+'，合并 '+(job.missed+1)+' 个时点，按可读取的历史记录核对。',
    job.final && (plan.scopeVersion>1?'当前范围':'本次计划')+'共执行 '+runs+' 次'+
      (count || !problems.length ? '，核实新活动 '+count+' 条。' : '。'),
    '本次核实 '+(rows.length-problems.length)+'/'+rows.length+' 项。'+(problems.length ? '未覆盖部分无法判断。' : !fresh.length ? '未发现新活动。' : ''),
    ...pending,...(deferChanges ? [] : fresh),
    limited.length>0 && connection+' 限流，影响 '+limited.length+' 项。'+
      (!job.final && retryAt ? '最早可于 '+new Date(retryAt).toLocaleString('zh-CN',{timeZoneName:'short'})+' 按计划再查。' : ''),
    ...Array.from(gaps,([reason,n])=>n+' 项 · '+reason),
    recovered && '此前未覆盖的范围已补查。',
  ].filter(Boolean).join('\n')
  return {rows,summary,changes:fresh.length,gaps:problems.length,deferChanges,warning:recovered || problems.length>0 && fingerprint!==last}
}

async function execute(store:SecretaryStore,task:ScheduledTask,job:RoutineJob,authority:HbsTaskAuthority,
  host:Host,signal:AbortSignal) {
  const plan=planId(store,task.id)
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (!store.db.open || !currentJob(store,job.id)) throw new Error('计划已失效。')
    host.check()
  }
  let notify=false
  try {
    assertCurrent()
    const samples = await inspectGithub(store,plan,authority,job,task.timing.at,signal,assertCurrent)
    assertCurrent()
    store.db.transaction(() => {
      saveCoverage(store,job,samples)
      const result = summarize(store,task,job,samples)
      const { rows } = result
      notify = job.trial || job.final && plan.finalReport !== false || plan.notify!=='summary' && !!result.changes || result.warning
      const verification = !result.gaps ? result.changes ? 'verified_changed' : 'verified_unchanged'
        : rows.some(r=>verified(r) || r.status==='partial') ? 'partial'
        : rows.some(r=>r.status==='failed') ? 'failed' : 'unavailable'
      const outcome = verification==='verified_changed' || verification==='verified_unchanged'
        ? notify ? 'report_pending' : result.changes ? 'changed' : 'unchanged'
        : verification
      store.db.prepare('INSERT INTO secretary_run_evidence VALUES(?,?,?)').run(job.id,task.id,JSON.stringify({
        runSession:job.session,planVersion:job.version,coverage:rows,changeCount:result.changes,
        scopeVersion:plan.scopeVersion,deferred:result.deferChanges,
        through:job.through,missed:job.missed,trial:job.trial,final:job.final,
      }))
      host.finish(job,outcome,result.summary,notify,verification)
      if (!result.gaps && !job.trial) store.checkedRoutine(task.id,'已核实 '+rows.length+' 项，截止 '+new Date(job.through).toISOString(),Date.now())
    })()
  } catch (error) {
    if (signal.aborted || !store.db.open || !currentJob(store,job.id)) return
    const reason = error instanceof Error ? error.message : '核查失败'
    const last = store.db.prepare('SELECT fault FROM secretary_plans WHERE id=?').pluck().get(task.id)
    notify=job.trial || last !== reason || job.final
    store.db.transaction(() => {
      if (!job.trial) store.db.prepare('UPDATE secretary_plans SET fault=? WHERE id=?').run(reason,task.id)
      host.finish(job,'unavailable',task.title+' · 未完成核查。'+reason,notify,'unavailable')
    })()
  }
  host.changed()
  if (notify) await host.flush(job.id).catch(error => console.warn('[Secretary] Report pending',error))
}

/** A plan has one writer. Later due points wait for the last verified cursor. */
export function drainInspection(store:SecretaryStore,task:ScheduledTask,authority:HbsTaskAuthority,host:Host) {
  if (running.has(task.id)) return
  const controller = new AbortController()
  running.set(task.id,controller)
  const drain = async () => {
    while (!controller.signal.aborted && store.db.open) {
      const key = store.db.prepare('SELECT id FROM secretary_jobs WHERE routineId=? ORDER BY rowid LIMIT 1').pluck().get(task.id)
      if (typeof key !== 'string') return
      const job = currentJob(store,key)
      if (!job) return
      await execute(store,task,job,authority,host,controller.signal)
    }
  }
  void drain().catch(error => console.warn('[Secretary] Inspection pending',error)).finally(() => {
    if (running.get(task.id)===controller) running.delete(task.id)
  })
}
