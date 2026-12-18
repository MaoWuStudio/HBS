// SPDX-License-Identifier: MPL-2.0
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import { personalEvents } from '@shared/commands/personalAutomation'
import type { AgentHookInvocation } from '../harness/hooks/agent-hook-runtime'
import type { ScheduledTask } from '../harness/schedules/scheduled-task-service'
import { currentScheduledTaskService } from '../harness/schedules/scheduled-task-service'
import { getDb, onDatabaseClosing } from '../persistence/database/app-database'
import { digest } from './background-store'
import { personalKey, personalPrefix, PersonalStore, type Binding, type Attempt } from './personal-automation-store'

let store: PersonalStore | undefined
const executing = new AsyncLocalStorage<readonly string[]>()

export function personalStore() {
  const db = getDb()
  if (store?.db === db) return store
  const owner = new PersonalStore(db)
  store = owner
  for (const b of owner.bindings())
    if (owner.interrupted.has(b.nonce)) pauseBinding(owner, b, '执行结果待核对，请重新确认')
  onDatabaseClosing(db, () => {
    if (store === owner) store = undefined
    for (const entry of owner.active.values()) entry.stop.abort()
  })
  return owner
}

export function updateClock(s: PersonalStore, plan: Binding, action: 'pause' | 'resume' | 'delete') {
  if (!plan.schedule || !s.db.open) return
  const scheduler = currentScheduledTaskService()
  const session = personalPrefix + personalKey(plan)
  const task = scheduler?.get(session, plan.schedule)
  if (task && (action === 'delete' || task.status === (action === 'pause' ? 'active' : 'paused')))
    scheduler!.update(session, { id: task.id, expected_revision: task.revision, action })
}

export function pauseBinding(s: PersonalStore, b: Binding, reason: string) {
  if (!s.db.open) return
  const key = personalKey(b)
  const live = s.get(key)
  if (live?.nonce !== b.nonce || live.suspended) return
  s.withdraw(key)
  s.put(key, { ...b, suspended: reason })
  // The binding itself is inert even if a damaged clock row cannot be updated.
  try {
    updateClock(s, b, 'pause')
  } catch {
    console.warn('[Personal commands] 计划记录不可读，已停用关联命令。')
  }
}

export function inPersonalScope<T>(key: string, run: () => T) {
  return executing.run([...(executing.getStore() ?? []), key], run)
}
function dispatch(s: PersonalStore, entry: Attempt) {
  void import('./personal-automation')
    .then((owner) => owner.performAttempt(s, entry))
    .catch(() => {
      if (s.db.open) s.settle(entry, 'unknown', '结果待核对，请勿自动重试')
    })
}

export function recoverPersonalAutomations() {
  try {
    recover()
  } catch {
    console.warn('[Personal commands] 无法恢复的自动执行记录已保留。')
  }
}

function recover() {
  if (!getDb().prepare("SELECT 1 FROM sqlite_master WHERE name='personal_bindings'").get()) return
  const s = personalStore()
  void import('./personal-automation')
    .then((owner) => {
      if (s.db.open && store === s) owner.watchPersonalCommands(s)
    })
    .catch(() => console.warn('[Personal commands] 绑定检查不可用'))
  for (const attempt of s.unsettled()) {
    if (attempt.status !== 'queued') continue
    if (attempt.trigger === 'schedule' || attempt.trigger === 'event') dispatch(s, attempt)
    else s.settle(attempt, 'cancelled', '未提交的手动操作已取消')
  }
}

export function deliverPersonalAutomation(task: ScheduledTask, request: string) {
  if (!task.sessionId.startsWith(personalPrefix)) return false
  const key = task.sessionId.slice(personalPrefix.length)
  const s = personalStore()
  const plan = s.get(key)
  const now = currentScheduledTaskService()?.get(task.sessionId, task.id)
  if (now?.status !== 'active' || now.revision !== task.revision) return true
  if (
    !plan?.policy.schedule ||
    plan.schedule !== task.id ||
    plan.suspended ||
    plan.nonce !== task.prompt ||
    !sameTiming(task, plan)
  )
    throw new Error('schedule_invalid_configuration')
  const { created, entry } = s.claim(key, plan.nonce, request, 'schedule', plan.policy.data ?? '')
  if (created) dispatch(s, entry)
  return true
}

function sameTiming(task: ScheduledTask, plan: Binding) {
  const policy = plan.policy.schedule!
  return 'daily' in policy
    ? task.timing.daily?.time === policy.daily.time &&
        task.timing.daily.timeZone === policy.daily.time_zone &&
        !task.timing.daily.weekdays
    : !task.timing.daily && task.timing.at === Date.parse(policy.at) && task.timing.everyMs === policy.every_ms
}

export function hasPersonalEvent(event?: string) {
  if (!store?.db.open || (event && !personalEvents.some((kind) => kind === event))) return false
  try {
    return store.bindings().some((b) => !b.suspended && b.policy.event && (!event || b.policy.event === event))
  } catch {
    console.warn('[Personal commands] 暂无法读取事件绑定。')
    return false
  }
}

/** Hooks provide identity only. No prompts, tool data, session model, or permissions cross this boundary. */
export function deliverPersonalEvent(input: AgentHookInvocation) {
  const s = store
  if (!s?.db.open || input.signal?.aborted || !input.sessionId || executing.getStore()?.length) return
  const id = input.invocationId ?? (input.event === 'TurnEnd' ? input.turnId : undefined)
  if (!id) return
  for (const b of s.bindings()) {
    if (
      b.suspended ||
      b.policy.event !== input.event ||
      (b.workspacePath && (!input.cwd || path.relative(b.workspacePath, input.cwd) !== ''))
    )
      continue
    const key = personalKey(b)
    const event = digest([input.event, input.sessionId, input.turnId, id])
    try {
      const { created, entry } = s.claim(key, b.nonce, event, 'event', b.policy.data ?? '')
      if (created) dispatch(s, entry)
    } catch {
      console.warn('[Personal commands] 已跳过重复或无效事件。')
    }
  }
}
