// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceSessionUpdate, LiveVoiceToolExecutor } from './live-voice-session-service'
import type { LiveDelegationReceipts } from './live-delegation-receipts'
import { beginLiveTool } from './live-tool-batch'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'

type Send = (type: string, fields: Record<string, unknown>) => void
type Context = Parameters<LiveVoiceToolExecutor>[2]
type Job = { requestId: string; status: string; summary: string; done: boolean; cancelling?: boolean }

const validId = (value: unknown): value is string => typeof value === 'string' && !!value.trim()

/** Each operation has a distinct wire ID. A correction may share the host
 * request of its parent. No provider-supplied ID can select a host request. */
export function qwenDelegations(input: {
  callId: string
  sessionId?: string | undefined
  receipts: LiveDelegationReceipts
  execute: LiveVoiceToolExecutor
  emit: (event: LiveVoiceEventDto) => void
  send: Send
  signal: AbortSignal
}) {
  const { send, emit, callId, sessionId, receipts, signal } = input
  const seen = new Set<string>()
  const jobs = new Map<string, Job>()
  const admitting = new Map<string, Promise<void>>()

  function reply(id: string, content: string, failed = false) {
    send('session.commentary.append', { delegation_id: id, content, ...(failed && { error: { outcome: 'rejected' } }) })
  }

  async function submit(id: string, event: Record<string, unknown>, context: Context, updated: boolean) {
    const summary = typeof event.summary === 'string' ? event.summary.trim() : ''
    if (!summary) return reply(id, '委派缺少任务内容。', true)
    if (updated) {
      const target = event.target_delegation_id
      if (!validId(target) || target === id) return reply(id, '未指定有效的原任务。', true)
      await admitting.get(target)
      const job = jobs.get(target)
      if (!job || job.done || job.cancelling || job.requestId !== receipts.pending) {
        return reply(id, '原任务已结束或不再是当前任务，未修改。', true)
      }
    }
    if (signal.aborted) return
    const bind = receipts.beginClient()
    const finish = beginLiveTool(emit, callId, id, 'delegate_to_session_agent')
    let result: Record<string, unknown>
    try {
      result = await input.execute('delegate_to_session_agent', { request: summary,
        delivery: updated ? 'steer' : receipts.pending ? 'queue' : undefined }, context)
    } catch {
      result = { ok: false }
    }
    const requestId = result.requestId
    const accepted = result.ok === true && validId(requestId) && !result.desktopHandoff
    if (accepted) jobs.set(id, { requestId, status: result.delivery === 'queued' ? 'queued' : 'working',
      summary: typeof result.summary === 'string' ? result.summary : '', done: false })
    // Install the mapping before the host releases a result received during admission.
    bind(accepted ? requestId : undefined)
    if (signal.aborted) return
    finish(result)
    if (!accepted) {
      reply(id, typeof result.summary === 'string' && result.summary.trim() ? result.summary
        : result.ok === true ? '没有启动新的后台任务。' : '未能受理任务。', result.ok !== true)
    } else if (!receipts.finished(requestId) && sessionId && receipts.reportsWork(result)) {
      emit({ type: 'delegation_status', callId, sessionId, status: 'working' })
    }
  }

  async function inspect(id: string, event: Record<string, unknown>, context: Context, cancel: boolean) {
    const one = event.target_delegation_id
    const many = event.target_delegation_ids
    const ids = cancel && validId(one) && many === undefined ? [one]
      : one === undefined && Array.isArray(many) && many.every(validId) ? many : undefined
    if (!ids || ids.includes(id) || cancel && many !== undefined && (ids.length < 2 || new Set(ids).size !== ids.length)) {
      return reply(id, '目标任务无效。', true)
    }
    const targets = ids.length ? ids : [...new Set([...jobs.keys(), ...admitting.keys()])]
    await Promise.all(targets.map(target => admitting.get(target)))
    if (signal.aborted) return
    if (!cancel) {
      reply(id, targets.map(target => {
        const job = jobs.get(target)
        return target + ' ' + (job ? [job.status, job.summary].filter(Boolean).join(' ') : '未知任务')
      }).join('\n') || '当前没有委派任务。')
      return
    }
    const outcomes = new Map<string, boolean>()
    const failed: string[] = []
    for (const target of targets) {
      if (signal.aborted) return
      const job = jobs.get(target)
      if (!job) { failed.push(target); continue }
      const { requestId } = job
      if (!outcomes.has(requestId)) {
        if (job.done || job.cancelling) { failed.push(target); continue }
        const related = [...jobs.values()].filter(item => item.requestId === requestId)
        for (const item of related) item.cancelling = true
        const receipt = await input.execute('cancel_session_task', { scope: 'followup' },
          { ...context, spokenRequest: undefined, followupRequestId: requestId }).catch(() => undefined)
        const stopped = receipt?.ok === true && (receipt.stopped === true || receipt.taskStatus === 'withdrawn')
        outcomes.set(requestId, stopped)
        for (const item of related) {
          item.cancelling = false
          if (stopped) Object.assign(item, { done: true, status: 'cancelled', summary: '已停止' })
        }
      }
      if (!outcomes.get(requestId)) failed.push(target)
    }
    reply(id, failed.length ? '未确认停止的任务：' + failed.join('、') : '指定任务均已停止。', failed.length > 0)
  }

  return {
    accept(event: Record<string, unknown>, context: Context) {
      const id = event.delegation_id
      if (!validId(id) || seen.has(id) || signal.aborted) return
      seen.add(id)
      const type = event.type
      if (type === 'session.delegation.created' || type === 'session.delegation.update') {
        const pending = submit(id, event, context, type === 'session.delegation.update')
          .catch(() => reply(id, '委派结果未知。', true)).finally(() => admitting.delete(id))
        admitting.set(id, pending)
      } else if (type === 'session.delegation.get' || type === 'session.delegation.cancel') {
        void inspect(id, event, context, type === 'session.delegation.cancel').catch(() => reply(id, '操作结果未知。', true))
      }
    },
    update(update: LiveVoiceSessionUpdate) {
      const requestId = update.answeredRequestId ?? update.requestId
      if (!requestId || update.background !== undefined || update.kind === 'chat') return
      for (const [id, job] of jobs) {
        if (job.requestId !== requestId || job.done) continue
        job.summary = update.summary.trim()
        job.status = update.status
        job.done = receipts.finished(requestId)
        if (job.cancelling && update.kind === 'cancelled') continue
        const content = job.summary || job.status
        if (job.done) reply(id, content, update.status === 'failed')
        else if (update.kind === 'question' || update.kind === 'approval') {
          send('session.instruction.append', { delegation_id: id, content })
        } else if (job.summary) send('session.thinking.append', { delegation_id: id, content })
      }
    },
  }
}
