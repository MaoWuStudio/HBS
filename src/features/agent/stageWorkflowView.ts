// SPDX-License-Identifier: MPL-2.0
import { stageWorkflowLayers, type StageWorkflow } from '@shared/workflows/stageWorkflows'
import type { AgentTask, AgentTaskExecution } from '@shared/agents/agentTasks'
import { agentTaskStatusKey } from './agentTaskPresentation'
import { isStageWorkflowActive, isStageWorkflowWorking } from './stageWorkflowPresentation'

const layouts = new WeakMap<StageWorkflow['definition'], ReturnType<typeof stageWorkflowLayers>>()

/** A rebuildable UI view of the admitted graph and its exact execution references. */
export function buildStageWorkflowView(workflow: StageWorkflow, tasks: readonly AgentTask[], now: number) {
  const byTask = new Map(tasks.map(task => [task.id, task]))
  const byNode = new Map(workflow.nodes.map(node => [node.id, node]))
  const definitions = new Map(workflow.definition.nodes.map(node => [node.id, node]))
  const elapsed = (execution: AgentTaskExecution | undefined) => execution?.startedAt === undefined || execution.durationIncomplete
    ? undefined : execution.finishedAt === undefined && execution.status !== 'running' && execution.status !== 'waiting' && execution.status !== 'starting'
      ? undefined : Math.max(0, (execution.finishedAt ?? now) - execution.startedAt)
  const members = workflow.definition.nodes.map(definition => {
    const node = byNode.get(definition.id)!, ref = node.attempts.at(-1), task = ref ? byTask.get(ref.taskId) : undefined
    const execution = ref ? task?.executions.find(item => item.id === ref.executionId) : undefined
    const waitingDependencies = node.status === 'pending' && definition.dependsOn.some(id => byNode.get(id)!.status !== 'completed')
    const statusKey = task && execution && (node.status === 'running' || node.status === 'waiting')
      ? agentTaskStatusKey({ ...task, queuePaused: false, executions: [execution] })
      : waitingDependencies ? 'prototype.workflow.waitDependencies' as const : `prototype.workflow.node.${node.status}` as const
    return { definition, node, ref, task, execution, elapsed: elapsed(execution), statusKey,
      dependencies: definition.dependsOn.map(id => definitions.get(id)!.title) }
  })
  const seen = new Set<string>(), executions: AgentTaskExecution[] = []
  let missing = false
  for (const member of members) for (const ref of member.node.attempts) {
    const key = `${ref.taskId}:${ref.executionId}`
    if (seen.has(key)) continue
    seen.add(key)
    const execution = byTask.get(ref.taskId)?.executions.find(item => item.id === ref.executionId)
    if (execution) executions.push(execution); else missing = true
  }
  const reported = executions.filter(execution => execution.usage?.totalTokens !== undefined)
  const tokens = reported.length ? reported.reduce((total, execution) => total + execution.usage!.totalTokens!, 0) : undefined
  const usageIncomplete = missing || reported.length !== executions.length || executions.some(execution => execution.usageIncomplete)
  const active = isStageWorkflowActive(workflow), starts = executions.flatMap(execution => execution.startedAt === undefined ? [] : [execution.startedAt])
  const finishKnown = !missing && executions.length > 0 && executions.every(execution => execution.finishedAt !== undefined && !execution.durationIncomplete)
  const firstStart = starts.reduce((earliest, start) => Math.min(earliest, start), Infinity)
  const lastFinish = executions.reduce((latest, execution) => Math.max(latest, execution.finishedAt ?? 0), 0)
  const duration = !missing && starts.length && !executions.some(execution => execution.durationIncomplete) && (active || finishKnown)
    ? Math.max(0, (active ? now : lastFinish) - firstStart) : undefined
  let layers = layouts.get(workflow.definition)
  if (!layers) { layers = stageWorkflowLayers(workflow.definition); layouts.set(workflow.definition, layers) }
  const byMember = new Map(members.map(member => [member.node.id, member]))
  const phases = layers.map((ids, index) => {
    const rows = ids.map(id => byMember.get(id)!)
    const labels = new Set(rows.map(member => member.definition.stage).filter(Boolean))
    return { id: JSON.stringify(ids), index, title: labels.size === 1 ? [...labels][0] : undefined, members: rows,
      active: rows.some(member => member.node.status === 'running' || member.node.status === 'waiting'),
      attention: rows.some(member => member.node.status === 'failed' || member.node.status === 'blocked' || member.node.status === 'interrupted'),
      completed: rows.filter(member => member.node.status === 'completed').length }
  })
  return { members, phases, active, working: isStageWorkflowWorking(workflow), duration, tokens, usageIncomplete,
    completed: members.filter(member => member.node.status === 'completed').length,
    failed: members.filter(member => member.node.status === 'failed').length,
    waitingForUser: members.filter(member => member.node.status === 'waiting' && (member.execution?.waitReason === 'approval' || member.execution?.waitReason === 'question')).length,
    preparing: workflow.status === 'running' && members.every(member => member.node.status === 'pending') }
}
