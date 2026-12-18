// SPDX-License-Identifier: MPL-2.0
import { assertObjectJsonSchema, type HarnessToolResolver, type JsonValue } from '@hongbaoshu/harness-core'
import { STAGE_WORKFLOW_TOOL_NAMES, STAGE_WORKFLOW_TOOL_DESCRIPTIONS, stageWorkflowToolParameters, parseStageWorkflowToolInput, type StageWorkflowToolName } from '@shared/workflows/stageWorkflows'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { currentChatTurnControlService } from './chat-turn-control-service'
import { createHbsHarnessToolResolver } from './hbs-harness-tool-resolver'
import { resolveAgentTaskScope, resolveAgentTaskWork } from '../agents/agent-task-authority'
import type { StageWorkflowService } from '../agents/stage-workflow-service'
import type { HbsHarnessAgentTaskToolOptions } from './hbs-harness-agent-tools'

export function createHbsHarnessStageWorkflowToolResolver(input: HbsHarnessAgentTaskToolOptions & { workflows: StageWorkflowService }): HarnessToolResolver {
  return createHbsHarnessToolResolver({ sessionId: input.sessionId, turnId: input.turnId,
    registrations: STAGE_WORKFLOW_TOOL_NAMES.filter(name => name !== 'start_workflow' || input.workflowStartEnabled !== false).map(name => {
      const parameters = stageWorkflowToolParameters(name); assertObjectJsonSchema(parameters)
      return { capabilityId: getCanonicalToolRegistryEntry(name)!.capabilityId,
        definition: { name: getCanonicalToolRegistryEntry(name)!.wireName, description: STAGE_WORKFLOW_TOOL_DESCRIPTIONS[name], inputSchema: parameters },
        concurrency: name === 'wait_workflow' ? 'parallel_safe' as const : 'serial' as const }
    }),
    executionPort: { execute: async request => {
      try {
        if (request.signal.aborted || input.signal?.aborted || getMainSessionRuntimeAuthorityGeneration(input.sessionId) !== input.runtimeAuthorityGeneration) throw new Error('stage_workflow_tool_authority_revoked')
        if (input.work) resolveAgentTaskWork(input.work, input.sessionId)
        const name = resolveBuiltinToolLogicalName(request.toolName) as StageWorkflowToolName, args = parseStageWorkflowToolInput(name, request.arguments)
        const scope = await input.createScope(name === 'start_workflow'), parent = resolveAgentTaskScope(scope)
        request.signal.throwIfAborted()
        if (parent.parentSessionId !== input.sessionId || parent.parentTurnId !== input.turnId) throw new Error('stage_workflow_parent_mismatch')
        let result: unknown
        if (name === 'start_workflow') result = { workflow: input.workflows.start(scope, args.definition!, request.invocationId, request.callId), receipt: 'accepted' }
        else if (name === 'wait_workflow' && !args.workflowId) {
          const workflows = input.workflows.listForModel(input.sessionId)
          for (const wf of workflows) {
            if (wf.parentSessionId === input.sessionId && wf.status !== 'running' && wf.status !== 'paused') {
              input.workflows.markWorkflowReadByTool(input.sessionId, wf, input.turnId)
            }
          }
          result = { workflows }
        }
        else if (name === 'wait_workflow') {
          const workflow = input.workflows.getForModel(input.sessionId, args.workflowId!)
          if (input.work && (args.timeoutMs ?? 30_000) > 0) {
            const currentTask = resolveAgentTaskWork(input.work, input.sessionId)
            if (workflow.nodes.some(node => node.attempts.some(attempt => attempt.taskId === currentTask.taskId))) throw new Error('stage_workflow_wait_cycle')
          }
          const turnControl = currentChatTurnControlService()
          if (input.work) input.service.waiting(input.work, 'children')
          try {
            const waited = await input.workflows.wait(
              input.sessionId,
              args.workflowId!,
              args.timeoutMs ?? 30_000,
              request.signal,
              {
                modelVisibleOnly: true,
                ...(turnControl ? {
                  subscribeSteering: listener => turnControl.subscribeSteering(input.sessionId, listener),
                  hasSteering: () => turnControl.hasPendingSteering(input.sessionId),
                } : {}),
              },
            )
            if (
              waited.workflow.parentSessionId === input.sessionId
              && waited.workflow.status !== 'running'
              && waited.workflow.status !== 'paused'
            ) {
              input.workflows.markWorkflowReadByTool(input.sessionId, waited.workflow, input.turnId)
            }
            result = waited
          }
          finally { if (input.work && !request.signal.aborted && !input.signal?.aborted) input.service.waiting(input.work) }
        } else {
          input.workflows.getForModel(input.sessionId, args.workflowId!)
          result = { workflow: await input.workflows.action({ type: args.action!,
            sessionId: input.sessionId, workflowId: args.workflowId!, requestId: request.invocationId }) }
        }
        const text = JSON.stringify(result)
        return { status: 'completed', content: [{ type: 'text', text }], programData: JSON.parse(text) as JsonValue }
      } catch (error) { return { status: request.signal.aborted || input.signal?.aborted ? 'cancelled' : 'failed', retryable: false,
        reasonCode: 'stage_workflow_operation_failed', content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } }
    } },
  })
}
