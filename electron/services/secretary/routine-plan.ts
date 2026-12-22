// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HbsGithubActivity, HbsRoutinePlan, HbsRoutinePreflight, HbsTaskAuthority } from '@hongbaoshu/frontend-api/plugin'
import { intervalEnd, type ScheduledTask, type ScheduleDeliveryMeta } from '../harness/schedules/scheduled-task-service'
import { normalizeRepoList, readGithubWorkToken, readStoredGithubAccount } from './secretary-work-accounts'
import { assertTaskRead } from './task-authority'
import { record, required } from './secretary-validation'
import type { SecretaryStore } from './secretary-store'

export const githubEvents: HbsGithubActivity[] = ['pulls','issues','comments','reviews','inline']
const observationTools = {
  web:['web_fetch','web_search','browser'], files:['file_read','glob_files','search_files','view_image','media_read','extract_keyframes'],
  screen:['observe','inspect_visual'], history:['secretary_history'], github:['secretary_github'],
  email:['secretary_email'], calendar:['secretary_calendar'], drive:['secretary_drive'],
} satisfies Record<NonNullable<HbsRoutinePlan['observation']>,string[]>
export const observationSources = Object.keys(observationTools)
export function observesSource(tool:string, source:HbsRoutinePlan['observation']) {
  return source ? observationTools[source].includes(tool)
    : Object.entries(observationTools).some(([name,tools])=>name!=='history' && tools.includes(tool))
}
export type GitPlan = NonNullable<HbsRoutinePlan['github']>
export interface RoutinePlan extends HbsRoutinePlan {
  version:number
  scopeVersion:number
  lastThrough?:number
  verifiedThrough?:number
  stopped:boolean
  owner:string
  executor?:string
  binding?:string
  sourceSession?:string
}
export interface RoutineWindow extends ScheduleDeliveryMeta {
  through:number
  missed:number
  final:boolean
  trial:boolean
}
export interface RoutineJob extends RoutineWindow {
  id:string
  routineId:string
  version:number
  session:string
}

export function planId(store: SecretaryStore, id:string): RoutinePlan {
  const data = store.db.prepare('SELECT document FROM secretary_plans WHERE id=?').pluck().get(id)
  if (typeof data !== 'string') throw new Error('计划不存在。')
  const plan = JSON.parse(data) as RoutinePlan
  if (plan.owner !== store.memoryOwner) throw new Error('计划所属安装实例已变化。')
  return plan
}
export function publicPlan({ kind,startNotice,finalReport,offline,notify,github,observation }:HbsRoutinePlan): HbsRoutinePlan {
  return { kind,startNotice,finalReport,offline,notify,github,observation }
}
export function readPlan(value:unknown): HbsRoutinePlan {
  if (!record(value) || !['reminder','github','agent'].includes(String(value.kind)) || typeof value.kind !== 'string'
    || value.finalReport !== undefined && typeof value.finalReport !== 'boolean'
    || value.offline !== undefined && value.offline !== 'catch_up' && value.offline !== 'skip'
    || value.notify !== undefined && value.notify !== 'changes' && value.notify !== 'summary'
    || value.kind !== 'github' && value.github !== undefined) throw new Error('无效的例程策略。')
  const kind = value.kind as HbsRoutinePlan['kind']
  const plan:HbsRoutinePlan = { kind,offline:value.offline ?? 'catch_up',notify:value.notify ?? 'changes',
    finalReport:value.finalReport, startNotice:value.startNotice == null ? undefined : required(value.startNotice) }
  if (value.observation !== undefined) {
    if (kind !== 'agent' || typeof value.observation !== 'string' || !Object.hasOwn(observationTools,value.observation)) {
      throw new Error('无效的观察来源。')
    }
    plan.observation = value.observation as HbsRoutinePlan['observation']
  }
  if (kind === 'github') {
    const github = value.github
    if (!record(github) || github.connection !== 'public' && github.connection !== 'github'
      || github.visibility !== undefined && github.visibility !== 'public' && github.visibility !== 'authorized'
      || github.externalOnly !== undefined && typeof github.externalOnly !== 'boolean'
      || !Array.isArray(github.repos) || github.repos.some(v => typeof v !== 'string' || !/^[\w.-]+\/[\w.-]+$/u.test(v) || v.split('/').includes('.'))) {
      throw new Error('请指定 GitHub 连接、可见范围和 owner/repo 仓库列表。')
    }
    if (github.connection === 'public' && github.visibility === 'authorized') {
      throw new Error('匿名连接仅支持公开仓库。读取已授权私有仓库需选择秘书托管账号。')
    }
    const repos = normalizeRepoList(github.repos.map(name => String(name).toLowerCase()))
    const events = github.events ?? githubEvents
    if (!repos.length || !Array.isArray(events) || !events.length || !events.every(e => githubEvents.includes(e))
      || github.exclude !== undefined && (!Array.isArray(github.exclude) || !github.exclude.every(e => typeof e === 'string'))) {
      throw new Error('仓库、排除账号或检查类型无效。')
    }
    plan.github = { connection:github.connection,repos,visibility:github.visibility ?? 'public',
      events:[...new Set<HbsGithubActivity>(events)],externalOnly:github.externalOnly ?? false,
      exclude:(github.exclude ?? []).map(name => required(name).toLowerCase()) }
  }
  return plan
}

export function githubBinding(store:SecretaryStore) {
  const account = readStoredGithubAccount(store.db)
  const token = readGithubWorkToken(account.apiBaseUrl)
  return token ? createHash('sha256').update(JSON.stringify([account.apiBaseUrl,account.accountLogin,token])).digest('hex') : undefined
}
export function githubAccess(store:SecretaryStore, config:GitPlan, authority:HbsTaskAuthority, binding:string | undefined,repo:string) {
  const managed = config.connection === 'github'
  const account = readStoredGithubAccount(store.db)
  if (managed) {
    if (!binding) throw new Error('未绑定秘书 GitHub 连接，请在工作账号中确认账号后更新计划。')
    if (binding !== githubBinding(store)) throw new Error('GitHub 连接已变更，请重新确认计划。')
    if (!account.repos.some(name => name.toLowerCase() === repo)) throw new Error('不在后台获准的托管仓库列表。')
  }
  const host = managed ? new URL(account.apiBaseUrl).hostname : 'api.github.com'
  assertTaskRead(authority,'secretary_github','list_prs',config.connection,[host],repo)
  return { host,login:managed ? account.accountLogin : '' }
}

// All repository inspection endpoints consume the REST core quota. Binding
// includes the API origin and account revision, and never leaves Main.
export function githubQuotaScope(plan: RoutinePlan) {
  return plan.github?.connection === 'public' ? 'api.github.com:public:core' : plan.binding + ':core'
}
export function githubRetryAt(store:SecretaryStore, plan:RoutinePlan) {
  const at = store.db.prepare('SELECT retryAt FROM secretary_github_limits WHERE scope=? AND retryAt>?')
    .pluck().get(githubQuotaScope(plan),Date.now())
  return typeof at==='number' ? at : undefined
}

export function preflight(store:SecretaryStore, plan:RoutinePlan,authority:HbsTaskAuthority, watch:boolean,
  tools:readonly string[], exclusions:readonly {name:string;reason:string}[]):HbsRoutinePreflight {
  if (plan.kind === 'reminder') return { ready:true,tools:[],excluded:[],problems:[] }
  const excluded = [...exclusions], problems:string[] = []
  const available = tools.filter(name => !plan.github || name === 'secretary_github')
  if (plan.github) {
    for (const repo of plan.github.repos) {
      try { githubAccess(store,plan.github,authority,plan.binding,repo) }
      catch (error) { problems.push(repo + ' · ' + (error instanceof Error ? error.message : '无权访问')) }
    }
    if (problems.length === plan.github.repos.length) available.length = 0
  } else if (available.includes('secretary_github')) {
    const account = readStoredGithubAccount(store.db)
    if (!account.repos.some(repo => {
      try {
        assertTaskRead(authority,'secretary_github','list_prs','github',[new URL(account.apiBaseUrl).hostname],repo)
        return !!readGithubWorkToken(account.apiBaseUrl)
      } catch { return false }
    })) {
      available.splice(available.indexOf('secretary_github'),1)
      excluded.push({name:'secretary_github',reason:'没有匹配当前授权的托管仓库或连接'})
    }
  }
  if (plan.kind==='agent' && (watch || plan.observation)) {
    for (const name of available) if (!observesSource(name,plan.observation)) {
      excluded.push({name,reason:'不能单独证明已核查指定来源'})
    }
    if (!available.some(name=>observesSource(name,plan.observation))) {
      problems.push('没有可以读取目标的工具。如需检查聊天记录，请将观察来源设为聊天历史。')
    }
    return { ready:problems.length===0,tools:available.filter(name=>observesSource(name,plan.observation)),excluded,problems }
  }
  if (!available.length) {
    problems.push('后台没有可用核查路径。请核对分身、工具、只读权限和实际访问域名。')
    const allowedDomainSet = new Set(authority.allowedDomains)
    if (allowedDomainSet.has('github.com') && !allowedDomainSet.has('api.github.com')) {
      problems.push('github.com 网页授权不包含 api.github.com。')
    }
  }
  return { ready:available.length>0,tools:available,excluded,problems,
    ...(plan.github && {connection:plan.github.connection,retryAt:githubRetryAt(store,plan)}) }
}

// Compare the effective scope, including defaults. Form field order, display
// names and reordering an allowed set must not detach pending evidence.
export function routineScope(plan:RoutinePlan, task:ScheduledTask, authority:HbsTaskAuthority, watch:boolean) {
  const sorted = (values?:readonly string[]) => values && [...new Set(values)].sort()
  const {github} = plan, {timing} = task
  return JSON.stringify([
    plan.kind, plan.observation, plan.binding, plan.executor, watch, plan.kind==='agent' && task.prompt,
    timing.at,timing.everyMs,timing.endAt,timing.maxRuns,timing.includeStart!==false,timing.includeEnd!==false,
    timing.daily?.time,timing.daily?.timeZone,timing.daily?.weekdays?.slice().sort(),
    github && [github.connection,github.visibility,github.externalOnly,sorted(github.repos),sorted(github.events),sorted(github.exclude)],
    authority.readOnly,sorted(authority.allowedTools),sorted(authority.allowedConnections),
    sorted(authority.allowedDomains?.map(name=>name.toLowerCase())),sorted(authority.allowedRepos?.map(name=>name.toLowerCase())),
  ])
}

export function routineWindow(task: ScheduledTask, key:string, meta: ScheduleDeliveryMeta):RoutineWindow {
  const trial = key.startsWith('trial:')
  const last = intervalEnd(task.timing)
  const until = Math.min(meta.deliveredAt,last ?? Infinity)
  const missed = !trial && task.timing.everyMs ? Math.max(0,Math.floor((until-meta.scheduledAt)/task.timing.everyMs)) : 0
  const through = trial ? meta.deliveredAt : meta.scheduledAt + missed*(task.timing.everyMs ?? 0)
  return { ...meta,trial,through,missed,catchUp:!trial && (meta.catchUp || missed > 0 || last !== undefined && meta.deliveredAt > last + 300000),
    final:!trial && (last !== undefined ? through >= last : !task.timing.everyMs && !task.timing.daily) }
}
export function currentJob(store: SecretaryStore, key:string) {
  const row = store.db.prepare('SELECT document FROM secretary_jobs WHERE id=?').pluck().get(key)
  if (typeof row !== 'string') return
  const job = JSON.parse(row) as RoutineJob
  const plan = planId(store,job.routineId)
  if (plan.stopped || plan.version !== job.version) return
  return job
}
