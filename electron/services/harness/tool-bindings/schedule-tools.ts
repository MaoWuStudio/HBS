// SPDX-License-Identifier: MPL-2.0
import type { HarnessTool, JsonValue } from '@hongbaoshu/harness-core'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { currentScheduledTaskService, type ScheduledTask } from '../schedules/scheduled-task-service'
import type { ChatGoalWorkRef } from '../sessions/chat-goal-controller'

export interface HbsScheduleToolOptions {
  readonly sessionId?: string
  readonly runtimeAuthorityGeneration?: number
  readonly signal?: AbortSignal
  readonly getGoalWork?: (includeWaiting?: boolean) => ChatGoalWorkRef | undefined
  readonly canRetainWaitingGoal?: (origin: NonNullable<ScheduledTask['goalOrigin']>) => boolean
}

function publicTask(value: ScheduledTask | { deleted: true; id: string }) {
  if ('deleted' in value) return value
  const { requestKey: _key, requestDigest: _digest, version: _version, goalOrigin, ...task } = value
  return { ...task, scope: goalOrigin ? goalOrigin.scope : 'independent', ...(goalOrigin?.wakeOnly && { wakeOnly: true, prompt: undefined }) }
}

const timing = {
  at: { type: 'string', description: 'ISO date/time with Z or an explicit offset. Past due times are delivered once on recovery.' },
  after_ms: { type: 'integer', minimum: 1, description: 'Delay from now in milliseconds, instead of at or daily. One check unless every_ms is set.' },
  every_ms: { type: 'integer', minimum: 1, description: 'Optional fixed recurrence interval from at. Missed occurrences coalesce into one delivery.' },
  daily: { type: 'object', properties: { time: { type: 'string', description: 'HH:mm local clock time' }, time_zone: { type: 'string', description: 'IANA time zone, for example Asia/Hong_Kong' },
    weekdays: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1, maximum: 7 } } }, required: ['time', 'time_zone'], additionalProperties: false,
    description: 'Daily or weekly local schedule, instead of at/every_ms. A nonexistent DST time is skipped; after delivery the next local occurrence is selected.' },
}

export function createHbsScheduleTools(options?: Readonly<HbsScheduleToolOptions>): readonly HarnessTool[] {
  if (!currentScheduledTaskService()) return []
  return [{
    name: 'schedule',
    description: 'Schedule a future turn in this chat. create needs title, prompt and one of at, after_ms or daily. A check created in active Goal work can wake that Goal. Use list or update/pause/resume/delete with id and expected_revision. Missed runs coalesce on restart.',
    concurrency: 'serial',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'update', 'pause', 'resume', 'delete'] },
        id: { type: 'string', description: 'Schedule ID for update, pause, resume, or delete.' },
        expected_revision: { type: 'integer', minimum: 1, description: 'Expected revision from latest list/create result.' },
        title: { type: 'string' },
        prompt: { type: 'string' },
          scope: { type: 'string', enum: ['goal_check', 'independent'], description: 'Create only. Defaults to goal_check within a Goal, independent otherwise. Independent reminders outlive the Goal.' },
        ...timing,
      },
      required: ['action'],
      additionalProperties: false,
    },
    execute(context) {
      try {
        context.signal.throwIfAborted()
        options?.signal?.throwIfAborted()
        if (options?.runtimeAuthorityGeneration !== undefined && (
          (options.sessionId !== undefined && context.sessionId !== options.sessionId)
          || getMainSessionRuntimeAuthorityGeneration(context.sessionId) !== options.runtimeAuthorityGeneration
        )) {
          throw new Error('schedule_turn_retired')
        }
        const service = currentScheduledTaskService()
        if (!service) throw new Error('Schedule service is unavailable')
        const rawArgs = context.arguments ?? {}
        const { action, ...restArgs } = rawArgs
        let result: ScheduledTask[] | ScheduledTask | { deleted: true; id: string }
        if (action === 'list') {
          if (Object.values(restArgs).some(value => value !== undefined)) {
            throw new Error('schedule action="list" does not accept extra fields')
          }
          result = service.list(context.sessionId)
        } else if (action === 'create') {
          result = service.create(context.sessionId, `${context.turnId}:${context.callId}`, restArgs, options?.getGoalWork?.(restArgs.scope === 'goal_check'))
        } else if (action === 'update' || action === 'pause' || action === 'resume' || action === 'delete') {
          result = service.update(context.sessionId, rawArgs, options?.getGoalWork?.(), options?.canRetainWaitingGoal)
        } else {
          throw new Error('Unknown schedule action')
        }
        const text = JSON.stringify(Array.isArray(result) ? result.map(publicTask) : publicTask(result))
        return {
          status: 'completed' as const,
          content: [{ type: 'text' as const, text }],
          metadata: { hbsProgramData: JSON.parse(text) as JsonValue },
        }
      } catch (error) {
        return {
          status: context.signal.aborted || options?.signal?.aborted ? 'cancelled' as const : 'failed' as const,
          content: [{ type: 'text' as const, text: String(error) }],
          retryable: false,
        }
      }
    },
  }]
}
