// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, type HarnessToolResolver, type JsonValue } from '@hongbaoshu/harness-core'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import { AGENT_TASK_TOOL_NAMES, buildAgentTaskToolDescription, isAgentReportPriority, createAgentTaskToolParameters, parseAgentTaskToolArguments, type AgentTaskToolName, type AgentTaskProfileOption } from '@shared/agents/agentTaskTools'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { readTaskResultPage } from '../agents/task-result-reader'
import { canReadAgentReport } from '../agents/agent-task-reports'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { createHbsHarnessToolResolver, type HbsHarnessToolHostOutcome } from './tool-resolver'
import type { AgentTaskService } from '../agents/agent-task-service'
import { resolveAgentTaskScope, resolveAgentTaskWork, type AgentTaskScope, type AgentTaskWork } from '../agents/agent-task-authority'

export interface HbsHarnessAgentTaskToolOptions {
  readonly service: AgentTaskService
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly createScope: (dispatch?: boolean) => AgentTaskScope | Promise<AgentTaskScope>
  readonly work?: AgentTaskWork
  readonly signal?: AbortSignal
  readonly profiles?: readonly AgentTaskProfileOption[]
  readonly profileError?: string
  readonly spawnEnabled?: boolean
  readonly workflowStartEnabled?: boolean
}
export function createHbsHarnessAgentTaskToolResolver(input: HbsHarnessAgentTaskToolOptions): HarnessToolResolver {
  const reportedInTurn = new Set<string>()
  return createHbsHarnessToolResolver({ sessionId: input.sessionId, turnId: input.turnId,
    registrations: AGENT_TASK_TOOL_NAMES.filter(name => name !== 'spawn_agent' || input.spawnEnabled !== false).map(name => {
      const entry = getCanonicalToolRegistryEntry(name)!
      const parameters = createAgentTaskToolParameters(name, input.profiles); assertObjectJsonSchema(parameters)
      return { capabilityId: entry.capabilityId,
        definition: { name: entry.wireName, description: buildAgentTaskToolDescription(name, input.profiles, input.profileError), inputSchema: parameters },
        concurrency: name === 'wait_agent' ? 'parallel_safe' as const : 'serial' as const }
    }),
    executionPort: { execute: async (request): Promise<HbsHarnessToolHostOutcome> => {
      try {
        if (request.signal.aborted || input.signal?.aborted
          || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('agent_task_tool_authority_revoked')
        if (input.work) resolveAgentTaskWork(input.work, input.sessionId)
        const name = resolveBuiltinToolLogicalName(request.toolName) as AgentTaskToolName
        const args = parseAgentTaskToolArguments(name, request.arguments)
        if (!args) throw new Error('agent_task_arguments_invalid')
        const scope = await input.createScope(name === 'spawn_agent' && !args.task_id)
        request.signal.throwIfAborted()
        const parent = resolveAgentTaskScope(scope)
        if (parent.parentSessionId !== input.sessionId || parent.parentTurnId !== input.turnId) throw new Error('agent_task_parent_mismatch')
        let result: unknown
        if (name === 'spawn_agent' && !args.task_id) result = { task: input.service.spawn(scope,
          { title: String(args.title), prompt: String(args.prompt), ...(args.profile_id ? { profileId: String(args.profile_id) } : {}),
            ...(args.isolation ? { isolation: args.isolation as 'inherit' | 'worktree' } : {}),
            ...(args.context_mode ? { contextMode: args.context_mode as 'fresh' | 'fork' | 'portable' } : {}),
            ...(args.output_schema ? { outputSchema: String(args.output_schema) } : {}) }, request.invocationId, request.callId) }
        else if (name === 'spawn_agent') {
          input.service.getForModel(input.sessionId, String(args.task_id))
          const task = input.service.followup(input.sessionId, String(args.task_id), request.invocationId, String(args.prompt), parent.goalId, {
            scope,
            callId: request.callId,
            ...(args.output_schema ? { outputSchema: String(args.output_schema) } : {}),
          })
          const execution = task.executions.find(item => item.requestId === request.invocationId)!
          result = { task: input.service.getForModel(input.sessionId, task.id), execution_id: execution.id, receipt: execution.status === 'queued' ? 'queued' : 'accepted' }
        }
        else if (name === 'interrupt_agent') {
          const visible = input.service.getForModel(input.sessionId, String(args.task_id))
          if (!visible.executions.some(item => item.id === String(args.execution_id))) throw new Error('agent_task_execution_missing')
          await input.service.interrupt(input.sessionId, String(args.task_id), String(args.execution_id))
          result = { task: input.service.getForModel(input.sessionId, String(args.task_id)) }
        }
        else if (name === 'send_agent_message' && isAgentReportPriority(args.report)) {
          if (!input.work) throw new Error('agent_report_requires_child')
          const stored = input.service.sendMailboxMessage({
            senderSessionId: input.sessionId, senderTurnId: input.turnId, to: '..', message: String(args.message),
            requestId: request.invocationId, callId: request.callId, report: { priority: args.report, work: input.work },
          })
          result = { message_id: stored.message_ref, receipt: stored.status }
        }
        else if (name === 'send_agent_message') {
          const visible = input.service.getForModel(input.sessionId, String(args.task_id))
          if (!visible.executions.some(item => item.id === String(args.execution_id))) throw new Error('agent_task_execution_missing')
          result = input.service.sendMessage(input.sessionId, String(args.task_id), String(args.execution_id), request.invocationId, String(args.message))
        }
        else if (args.report_ref) {
          result = readTaskResultPage(input.service.rawDatabase(), {
            ref: String(args.report_ref), callerSessionId: input.sessionId, callerRootSessionId: parent.rootSessionId,
            callerTurnId: input.turnId, ...(args.cursor && { cursor: String(args.cursor) }),
            isSourceAuthorized: stored => canReadAgentReport(input.service, input.sessionId, stored),
          })
        }
        else if (!args.task_id) {
          const tasks = input.service.listForModel(input.sessionId)
          const settledRefs = tasks
            .filter(task => task.parentSessionId === input.sessionId)
            .flatMap(task => task.executions
              .filter(execution => !isAgentExecutionActive(execution.status))
              .map(execution => ({ taskId: task.id, executionId: execution.id })))
          if (settledRefs.length) input.service.markResultsReadByTool(input.sessionId, settledRefs, input.turnId)
          result = { tasks }
        }
        else {
          const turnControl = currentChatTurnControlService()
          if (input.work) input.service.waiting(input.work, 'children')
          try {
            const waited = await input.service.wait(
              input.sessionId,
              String(args.task_id),
              args.execution_id ? String(args.execution_id) : undefined,
              typeof args.timeout_ms === 'number' ? args.timeout_ms : 30_000,
              request.signal,
              {
                modelVisibleOnly: true, reportedInTurn,
                ...(turnControl ? {
                  subscribeSteering: listener => turnControl.subscribeSteering(input.sessionId, listener),
                  hasSteering: () => turnControl.hasPendingSteering(input.sessionId),
                } : {}),
              },
            )
            if (waited.task.parentSessionId === input.sessionId) {
              const targetExecutions = args.execution_id
                ? waited.task.executions.filter(e => e.id === String(args.execution_id))
                : waited.task.executions
              const settledRefs = targetExecutions
                .filter(e => !isAgentExecutionActive(e.status))
                .map(e => ({ taskId: waited.task.id, executionId: e.id }))
              if (settledRefs.length) input.service.markResultsReadByTool(input.sessionId, settledRefs, input.turnId)
            }
            result = waited
          }
          finally { if (input.work && !request.signal.aborted && !input.signal?.aborted) input.service.waiting(input.work) }
        }
        const text = JSON.stringify(result)
        return { status: 'completed', content: [{ type: 'text', text }], programData: JSON.parse(text) as JsonValue }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const hint = input.work && request.toolName === 'send_agent_message'
          && ['agent_task_arguments_invalid', 'agent_task_missing', 'agent_task_execution_missing'].includes(message)
          ? '. To report to your parent, pass report and message only, without IDs.' : ''
        return { status: request.signal.aborted || input.signal?.aborted ? 'cancelled' : 'failed', retryable: false,
          reasonCode: 'agent_task_operation_failed', content: [{ type: 'text', text: message + hint }] }
      }
    } },
  })
}
