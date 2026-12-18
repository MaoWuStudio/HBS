// SPDX-License-Identifier: MPL-2.0
import { STAGE_WORKFLOW_TOOL_NAMES, type StageWorkflow, type StageWorkflowToolName } from '@shared/workflows/stageWorkflows'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { isToolResultRecord, readCompletedToolData } from '@/features/chat/activity/toolResultReadback'
// Preserve the presentation of old history after consolidating callable tools.
export const isStageWorkflowTool = (name: string): name is StageWorkflowToolName | 'inspect_workflows' | 'get_workflow' | 'pause_workflow' | 'resume_workflow' | 'cancel_workflow' => [...STAGE_WORKFLOW_TOOL_NAMES, 'get_workflow', 'pause_workflow', 'resume_workflow', 'cancel_workflow'].includes(resolveBuiltinToolLogicalName(name))
export function stageWorkflowForCall(call: ToolCall, workflows: readonly StageWorkflow[]): StageWorkflow | undefined {
  const data = readCompletedToolData(call)?.data
  const workflowRecord = isToolResultRecord(data?.workflow) ? data.workflow : undefined
  const taskRecord = isToolResultRecord(data?.task) ? data.task : undefined
  const rawId = typeof workflowRecord?.id === 'string' ? workflowRecord.id
    : typeof taskRecord?.ref === 'string' ? taskRecord.ref
    : typeof call.arguments?.workflow_id === 'string' ? call.arguments.workflow_id
    : typeof call.arguments?.target === 'string' ? call.arguments.target : undefined
  const id = rawId?.startsWith('./') ? rawId.slice(2) : rawId
  return (id ? workflows.find(workflow => workflow.id === id) : undefined)
    ?? workflows.find(workflow => workflow.spawnCallId === call.id)
}
/** Pausing scheduling leaves admitted nodes running; a user wait has no running node. */
export function isStageWorkflowWorking(workflow: StageWorkflow): boolean {
  return workflow.nodes.some(node => node.status === 'running')
    || workflow.status === 'running' && workflow.nodes.length > 0 && workflow.nodes.every(node => node.status === 'pending')
}
export function isStageWorkflowActive(workflow: StageWorkflow): boolean {
  return workflow.status === 'running' || workflow.status === 'paused'
    || workflow.nodes.some(node => node.status === 'running' || node.status === 'waiting')
}
