// SPDX-License-Identifier: MPL-2.0
import type { HbsGithubActivity, HbsRoutineCoverage, HbsTaskAuthority } from '@hongbaoshu/frontend-api/plugin'
import type { SecretaryStore } from './secretary-store'
import { GithubRequestError, GithubRateLimit, githubRequest, type GithubClientConfig } from './secretary-github-client'
import { publicGithubConfig, resolveGithubConfig } from './secretary-work-service'
import { githubAccess, githubQuotaScope, githubRetryAt, type GitPlan, type RoutineJob, type RoutinePlan } from './routine-plan'
import { record } from './secretary-validation'

type Change = HbsRoutineCoverage['changes'][number]
type Activity = Change & { revision:string; number:number; bot:boolean; closedAt?:number }
interface Page { etag?:string; items:Activity[]; next:boolean }
interface Cursor { through?:number; pages:Record<string,Page>; seen:string[] }
interface Sample { detail:HbsRoutineCoverage; cursor:Cursor; notice?:string }
interface RepoState {
  verified?: boolean
  pullIndex?: Activity[]
  reviewFailures: Map<string,unknown>
}
const timestamp = (v:unknown) => typeof v === 'string' ? Date.parse(v) : NaN

function activity(raw:unknown,event:HbsGithubActivity,repo:string,host:string):Activity | undefined {
  if (!record(raw)) throw new Error('无效的 GitHub 记录。')
  if (event === 'issues' && raw.pull_request) return
  if (event === 'reviews' && raw.state === 'PENDING') return
  const at = timestamp(event === 'reviews' ? raw.submitted_at : raw.updated_at ?? raw.created_at)
  if (!Number.isFinite(at) || !Number.isSafeInteger(raw.id) || event === 'pulls' && !Number.isSafeInteger(raw.number)) {
    throw new Error('GitHub 记录缺少标识或时间。')
  }
  const user = record(raw.user) ? raw.user : {}
  const author = typeof user.login === 'string' && /^[\w.\[\]-]+$/u.test(user.login) ? user.login : ''
  const association = raw.author_association
  const membership = !author ? 'unknown' : ['OWNER','MEMBER'].includes(String(association)) ? 'internal'
    : ['NONE','CONTRIBUTOR','FIRST_TIMER','FIRST_TIME_CONTRIBUTOR'].includes(String(association)) ? 'external' : 'unknown'
  const head = record(raw.head) && typeof raw.head.sha === 'string' ? raw.head.sha : ''
  const webHost = host === 'api.github.com' ? 'github.com' : host
  let url = 'https://' + webHost + '/' + repo
  if (typeof raw.html_url === 'string') {
    const link = new URL(raw.html_url)
    if (link.origin === 'https://' + webHost && link.pathname.toLowerCase().startsWith('/' + repo + '/')) url += link.pathname.slice(repo.length+1) + link.hash
  }
  return { id:String(raw.id),number:Number(raw.number ?? 0),at,author,url,membership,bot:user.type === 'Bot' || author.endsWith('[bot]'),
    ...(raw.closed_at && Number.isFinite(timestamp(raw.closed_at)) ? {closedAt:timestamp(raw.closed_at)} : {}),
    revision:JSON.stringify([raw.id,at,head,raw.state]) }
}

// Follow pagination by incrementing the page on the original, authorized host.
// Never forward credentials to a response-supplied URL.
async function pages(client:GithubClientConfig,repo:string,path:string,event:HbsGithubActivity,
  previous:Cursor,cache:Cursor,state:RepoState,check:()=>void,signal:AbortSignal,visit:(item:Activity)=>void) {
  const host = new URL(client.apiBaseUrl).hostname
  const visited = new Set<string>()
  for (let page=1; ; page++) {
    const endpoint = '/repos/' + repo + '/' + path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page
    // Rebuild the result in order on the closing pass. Already read pages (including
    // other PRs' reviews) belong to this run and must not be fetched a second time.
    let data = cache.pages[endpoint]
    if (!data) {
      if (state.reviewFailures.has(path)) throw state.reviewFailures.get(path)
      const prior = previous.pages[endpoint]
      const result = await githubRequest(client,'GET',endpoint,{etag:prior?.etag,signal})
      check()
      if (result.status === 304 && prior?.etag) data = prior
      else {
        if (result.status !== 200 || !Array.isArray(result.data)) throw new Error('GitHub 未返回完整列表。')
        const items = result.data.flatMap(item => activity(item,event,repo,host) ?? [])
        data = {items,etag:result.etag,next:!!result.nextPage}
      }
      cache.pages[endpoint] = data
    }
    for (const item of data.items) {
      if (visited.has(item.id)) throw new Error('分页内容发生变化，需要重新核对。')
      visited.add(item.id)
      visit(item)
    }
    if (!data.next) return
  }
}

function eligible(item:Activity, config:GitPlan, login:string) {
  if (config.exclude.includes(item.author.toLowerCase())) return false
  return !config.externalOnly || !item.bot && item.membership !== 'internal' && (!item.author || item.author.toLowerCase() !== login.toLowerCase())
}

export async function inspectGithub(store:SecretaryStore,plan:RoutinePlan,authority:HbsTaskAuthority,job:RoutineJob,
  start:number,signal:AbortSignal,assertCurrent:()=>void) {
  const config = plan.github!
  const samples:Sample[] = []
  const scope = githubQuotaScope(plan)
  // Hold the current scan as soon as one request is limited. A subsequent
  // scheduled run rechecks the persisted deadline, even after a restart.
  let limited: GithubRateLimit | undefined
  const onExhausted = (retryAt:number) => {
    assertCurrent()
    limited = new GithubRateLimit(retryAt)
    store.db.prepare(`INSERT INTO secretary_github_limits VALUES(?,?)
      ON CONFLICT(scope) DO UPDATE SET retryAt=MAX(retryAt,excluded.retryAt)`).run(scope,retryAt)
  }
  const scanRepo = async (repo:string, state:RepoState, repair?:Map<HbsGithubActivity,Sample>) => {
    const gaps = new Map<HbsGithubActivity,Sample>()
    const prior = (event:HbsGithubActivity):Cursor => {
      const doc = store.db.prepare('SELECT document FROM secretary_source_cursors WHERE routineId=? AND repo=? AND event=?')
        .pluck().get(job.routineId,repo,event)
      return typeof doc === 'string' ? JSON.parse(doc) as Cursor : { pages:{},seen:[] }
    }
    // Failures are shared by dependent sources only for this pass.
    let visibilityFailure:unknown, pullFailure:unknown
    for (const event of config.events) {
      const old = repair?.get(event)
      if (repair && !old) continue
      assertCurrent()
      const previous = prior(event)
      const through = job.through
      const from = Math.min(previous.through ?? start,through)
      const detail:HbsRoutineCoverage = { repo,event,from,through,checkedAt:Date.now(),requests:old?.detail.requests ?? 0,changes:[],status:'unavailable' }
      const cursor:Cursor = { pages:old?.cursor.pages ?? {},seen:[] }
      let notice:string | undefined
      let retryable = false
      let incompleteReviews = false
      const seen = new Set(previous.seen)
      const check = () => {
        signal.throwIfAborted()
        assertCurrent()
        return githubAccess(store,config,authority,plan.binding,repo)
      }
      try {
        const { login } = check()
        const base = config.connection === 'public' ? publicGithubConfig() : resolveGithubConfig(store.db)
        base.onExhausted = onExhausted
        base.retryRead = !repair
        base.checkAccess = () => {
          check()
          if (limited) throw limited
          const retryAt = githubRetryAt(store,plan)
          if (retryAt) {
            limited = new GithubRateLimit(retryAt)
            throw limited
          }
        }
        base.onAttempt = () => { detail.requests++ }
        const get = async (path:string,kind:HbsGithubActivity,visit:(item:Activity)=>void) => {
          await pages(base,repo,path,kind,previous,cursor,state,check,signal,visit)
        }
        if (!state.verified && config.visibility === 'public') {
          if (visibilityFailure) throw visibilityFailure
          try {
            const { data } = await githubRequest(base,'GET','/repos/'+repo,{signal})
            if (!record(data) || data.private !== false || data.visibility && data.visibility !== 'public') {
              throw new Error('无法确认公开可见性，未读取仓库内容。')
            }
            state.verified = true
          } catch (error) { visibilityFailure = error; throw error }
        }
        const visit = (item:Activity) => {
          if (item.at < from || item.at > through || !eligible(item,config,login)) return
          if (item.at === through) cursor.seen.push(item.revision)
          if (!seen.has(item.revision)) detail.changes.push({id:item.id,at:item.at,author:item.author,url:item.url,membership:item.membership})
        }
        if (event === 'pulls' || event === 'reviews') {
          if (!state.pullIndex) {
            const entries:Activity[] = []
            if (pullFailure) throw pullFailure
            try {
              await get('pulls?state=all&sort=updated&direction=desc','pulls',item => entries.push(item))
            } catch (error) { pullFailure = error; throw error }
            state.pullIndex = entries
          }
          if (event === 'pulls') state.pullIndex.forEach(visit)
          else {
            let failure:unknown
            for (const pull of state.pullIndex) {
              if (pull.closedAt !== undefined && pull.closedAt < from) continue
              const path = 'pulls/' + pull.number + '/reviews'
              try {
                await get(path,event,visit)
              } catch (error) {
                check()
                if (error instanceof GithubRateLimit) throw error
                incompleteReviews = true
                if (error instanceof GithubRequestError && error.retryable) retryable = true
                else state.reviewFailures.set(path,error)
                failure ??= error
              }
            }
            if (incompleteReviews) throw failure
          }
        } else {
          const path = event === 'inline' ? 'pulls/comments?' : event === 'comments' ? 'issues/comments?' : 'issues?state=all&'
          const since = encodeURIComponent(new Date(from-1000).toISOString())
          await get(path+'since='+since,event,visit)
        }
        check()
        cursor.through = through
        detail.status = detail.changes.length ? 'verified_changed' : 'verified_unchanged'
      } catch (error) {
        signal.throwIfAborted()
        assertCurrent()
        if (error instanceof GithubRateLimit) {
          if (error!==limited) onExhausted(error.retryAt)
          detail.retryAt = error.retryAt
          detail.failure = 'rate_limit'
          detail.reason = error.message
        } else if (error instanceof GithubRequestError) {
          retryable ||= error.retryable
          detail.failure = error.status && [401,403,404].includes(error.status) ? 'access' : 'read'
          detail.reason = error.message
          notice = error.message
        } else {
          const reason = error instanceof Error ? error.message : '读取失败'
          detail.failure = /未绑定|授权|连接|托管/u.test(reason) ? 'access' : /公开/u.test(reason) ? 'visibility' : 'read'
          detail.reason = reason
          if (detail.failure !== 'read') notice = reason
        }
        if (incompleteReviews) detail.reason = '部分 PR 的 Review 未能完整读取。' + detail.reason
        detail.status = detail.changes.length || /部分|分页|完整|上限|缺少/u.test(detail.reason) ? 'partial'
          : detail.failure === 'read' ? 'failed' : 'unavailable'
      }
      if (old) {
        Object.assign(old,{detail,cursor,notice})
      } else {
        const sample = {detail,cursor,notice}
        samples.push(sample)
        if (retryable) gaps.set(event,sample)
      }
    }
    return gaps
  }
  const pending = []
  for (const repo of config.repos) {
    const state:RepoState = {reviewFailures:new Map()}
    const gaps = await scanRepo(repo,state)
    if (job.final && !job.trial && gaps.size) pending.push({repo,state,gaps})
  }
  // One settlement, with the original through time. Never schedule another run
  // or delay an unrelated source behind a second round of retries.
  for (const {repo,state,gaps} of pending) {
    if (limited || githubRetryAt(store,plan)) break
    await scanRepo(repo,state,gaps)
  }
  return samples
}

export function saveCoverage(store:SecretaryStore,job:RoutineJob,samples:Sample[]) {
  for (const {detail,cursor} of samples) {
    if (cursor.through !== undefined && !job.trial) store.db.prepare(`INSERT INTO secretary_source_cursors VALUES(?,?,?,?)
      ON CONFLICT(routineId,repo,event) DO UPDATE SET document=excluded.document
      WHERE json_extract(document,'$.through') <= json_extract(excluded.document,'$.through')`)
      .run(job.routineId,detail.repo,detail.event,JSON.stringify(cursor))
  }
}
