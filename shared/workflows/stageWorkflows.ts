// SPDX-License-Identifier: MPL-2.0
export const STAGE_WORKFLOW_CHANNEL = 'stage-workflow:command'
export const STAGE_WORKFLOW_CHANGED_CHANNEL = 'stage-workflow:changed'
export interface StageNodeDefinition {
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly dependsOn: readonly string[]
  readonly stage?: string
  readonly profileId?: string
}
export interface StageWorkflowDefinition {
  readonly title: string
  readonly nodes: readonly StageNodeDefinition[]
  /** When omitted, all ready nodes may run; no implicit HBS concurrency limit. */
  readonly maxConcurrency?: number
}
export type StageNodeStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'blocked' | 'cancelled' | 'interrupted'
export type StageWorkflowStatus = 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export interface StageNodeState {
  readonly id: string
  readonly status: StageNodeStatus
  readonly attempts: readonly { readonly taskId: string; readonly executionId: string }[]
  readonly error?: string
}
export interface StageWorkflow {
  readonly id: string
  readonly rootSessionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly spawnCallId: string
  readonly goalId?: string
  readonly definition: StageWorkflowDefinition
  readonly status: StageWorkflowStatus
  readonly nodes: readonly StageNodeState[]
  readonly createdAt: number
  readonly updatedAt: number
  readonly revision: number
  readonly resultRef?: string
  readonly error?: string
}
export interface StageWorkflowSnapshot { readonly sessionId: string; readonly workflows: readonly StageWorkflow[] }
export type StageWorkflowRequest = { readonly type: 'list'; readonly sessionId: string }
  | { readonly type: 'pause' | 'resume' | 'cancel'; readonly sessionId: string; readonly workflowId: string; readonly requestId: string; readonly expectedRevision?: number }
  | { readonly type: 'rerun'; readonly sessionId: string; readonly workflowId: string; readonly requestId: string; readonly expectedRevision: number }
export type StageWorkflowResponse = { readonly ok: true; readonly snapshot: StageWorkflowSnapshot } | { readonly ok: false; readonly error: string }
export interface StageWorkflowChanged { readonly sessionId: string; readonly workflowId: string; readonly revision: number }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
export function parseStageWorkflowRequest(value: unknown): StageWorkflowRequest | null {
  if (!record(value) || !text(value.sessionId)) return null
  if (value.type === 'list') return Object.keys(value).every(key => ['type', 'sessionId'].includes(key)) ? value as StageWorkflowRequest : null
  if (typeof value.type !== 'string' || !['pause', 'resume', 'cancel', 'rerun'].includes(value.type) || !text(value.workflowId) || !text(value.requestId)
    || (value.type === 'rerun' || value.expectedRevision !== undefined) && (!Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0)
    || Object.keys(value).some(key => !['type', 'sessionId', 'workflowId', 'requestId', 'expectedRevision'].includes(key))) return null
  return value as unknown as StageWorkflowRequest
}
/** Returns a topological layout and rejects ambiguous/cyclic dependencies before any task starts. */
export function stageWorkflowLayers(definition: StageWorkflowDefinition): readonly (readonly string[])[] {
  if (!definition.title.trim() || !definition.nodes.length || definition.maxConcurrency !== undefined
    && (!Number.isSafeInteger(definition.maxConcurrency) || definition.maxConcurrency <= 0)) throw new Error('stage_workflow_definition_invalid')
  const positions = new Map(definition.nodes.map((node, index) => [node.id, index]))
  if (positions.size !== definition.nodes.length) throw new Error('stage_workflow_duplicate_node')
  const dependents = definition.nodes.map((): number[] => [])
  const remaining = new Array<number>(definition.nodes.length)
  const depths = new Array<number>(definition.nodes.length).fill(0)
  const ready: number[] = []
  for (const [index, node] of definition.nodes.entries()) {
    if (!node.id.trim() || !node.title.trim() || !node.prompt.trim()
      || new Set(node.dependsOn).size !== node.dependsOn.length) throw new Error('stage_workflow_dependency_invalid')
    remaining[index] = node.dependsOn.length
    for (const id of node.dependsOn) {
      const parent = positions.get(id)
      if (parent === undefined || parent === index) throw new Error('stage_workflow_dependency_invalid')
      dependents[parent]!.push(index)
    }
    if (remaining[index] === 0) ready.push(index)
  }
  for (let cursor = 0; cursor < ready.length; cursor++) {
    const index = ready[cursor]!
    for (const child of dependents[index]!) {
      depths[child] = Math.max(depths[child]!, depths[index]! + 1)
      remaining[child] = remaining[child]! - 1
      if (remaining[child] === 0) ready.push(child)
    }
  }
  if (ready.length !== definition.nodes.length) throw new Error('stage_workflow_dependency_cycle')
  // Readiness can be discovered in another order; displayed and dispatched layers follow the declaration order.
  const layers: string[][] = []
  for (const [index, node] of definition.nodes.entries()) {
    const depth = depths[index]!
    const layer = layers[depth] ??= []
    layer.push(node.id)
  }
  return layers
}
export function parseStageWorkflowDefinition(value: unknown): StageWorkflowDefinition | null {
  if (!record(value) || !text(value.title) || !Array.isArray(value.nodes)
    || Object.keys(value).some(key => value[key] !== undefined && !['title', 'nodes', 'maxConcurrency'].includes(key))) return null
  const normalizedNodes: StageNodeDefinition[] = []
  for (const node of value.nodes as unknown[]) {
    if (!record(node) || !text(node.id) || !text(node.title) || !text(node.prompt) || !Array.isArray(node.dependsOn) || node.dependsOn.some(id => !text(id))
      || ['stage', 'profileId'].some(key => node[key] != null && !text(node[key]))
      || Object.keys(node).some(key => node[key] !== undefined && !['id', 'title', 'prompt', 'dependsOn', 'stage', 'profileId'].includes(key))) return null
    normalizedNodes.push({
      id: node.id,
      title: node.title,
      prompt: node.prompt,
      dependsOn: node.dependsOn as string[],
      ...(node.stage != null ? { stage: node.stage as string } : {}),
      ...(node.profileId != null ? { profileId: node.profileId as string } : {}),
    })
  }
  const normalized: StageWorkflowDefinition = {
    title: value.title,
    nodes: normalizedNodes,
    ...(value.maxConcurrency != null ? { maxConcurrency: value.maxConcurrency as number } : {}),
  }
  try { stageWorkflowLayers(normalized); return normalized } catch { return null }
}

export const STAGE_WORKFLOW_TOOL_NAMES = ['start_workflow', 'wait_workflow', 'control_workflow'] as const
export type StageWorkflowToolName = typeof STAGE_WORKFLOW_TOOL_NAMES[number]
export const STAGE_WORKFLOW_TOOL_DESCRIPTIONS: Record<StageWorkflowToolName, string> = {
  start_workflow: 'Start a multi-node DAG of native subtasks (nodes run as explicit depends_on succeed; stage is a display group). Returns a scheduling receipt; monitor via inspect_workflows.',
  wait_workflow: 'Wait for a workflow (default 30s; timeout_ms=0 snapshots; omit workflow_id to list). Read child outputs via inspect_agent_tasks.',
  control_workflow: 'Pause, resume, or cancel a workflow by workflow_id.',
}
export function stageWorkflowToolParameters(name: StageWorkflowToolName): Record<string, unknown> {
  const string = () => ({ type: 'string', minLength: 1 })
  if (name === 'start_workflow') return { type: 'object', additionalProperties: false, required: ['title', 'nodes'], properties: {
    title: string(), max_concurrency: { type: 'integer', minimum: 1 }, nodes: { type: 'array', minItems: 1, items: {
      type: 'object', additionalProperties: false, required: ['id', 'title', 'prompt', 'depends_on'], properties: {
        id: string(), title: string(), prompt: string(), depends_on: { type: 'array', items: string() }, stage: string(), profile_id: string(),
      },
    } },
  } }
  return { type: 'object', additionalProperties: false, required: name === 'control_workflow' ? ['workflow_id', 'action'] : [], properties: {
    workflow_id: string(), ...(name === 'control_workflow' ? { action: { type: 'string', enum: ['pause', 'resume', 'cancel'] } } : {}), ...(name === 'wait_workflow' ? { timeout_ms: { type: 'integer', minimum: 0 } } : {}),
  } }
}
export function parseStageWorkflowToolInput(name: StageWorkflowToolName, value: unknown): { definition?: StageWorkflowDefinition; workflowId?: string; timeoutMs?: number; action?: 'pause' | 'resume' | 'cancel' } {
  if (!record(value)) throw new Error('stage_workflow_arguments_invalid')
  if (name === 'start_workflow') {
    if (Object.keys(value).some(key => value[key] !== undefined && !['title', 'nodes', 'max_concurrency'].includes(key)) || !Array.isArray(value.nodes)) throw new Error('stage_workflow_arguments_invalid')
    const nodes = value.nodes.map((node: unknown) => {
      if (!record(node) || Object.keys(node).some(key => node[key] !== undefined && !['id', 'title', 'prompt', 'depends_on', 'stage', 'profile_id'].includes(key))) throw new Error('stage_workflow_arguments_invalid')
      return { id: node.id, title: node.title, prompt: node.prompt, dependsOn: node.depends_on,
        ...(node.stage != null ? { stage: node.stage } : {}), ...(node.profile_id != null ? { profileId: node.profile_id } : {}) }
    })
    const definition = parseStageWorkflowDefinition({ title: value.title, nodes, ...(value.max_concurrency != null ? { maxConcurrency: value.max_concurrency } : {}) })
    if (!definition) throw new Error('stage_workflow_definition_invalid')
    return { definition }
  }
  if (Object.keys(value).some(key => value[key] !== undefined && !['workflow_id', ...name === 'wait_workflow' ? ['timeout_ms'] : ['action']].includes(key))
    || (name === 'control_workflow' || value.workflow_id != null) && !text(value.workflow_id)
    || value.timeout_ms != null && (!Number.isSafeInteger(value.timeout_ms) || Number(value.timeout_ms) < 0)) throw new Error('stage_workflow_arguments_invalid')
  if (name === 'control_workflow' && !['pause', 'resume', 'cancel'].includes(String(value.action))) throw new Error('stage_workflow_arguments_invalid')
  return { ...(name === 'control_workflow' ? { action: value.action as 'pause' | 'resume' | 'cancel' } : {}), ...(value.workflow_id ? { workflowId: String(value.workflow_id) } : {}), ...(value.timeout_ms != null ? { timeoutMs: Number(value.timeout_ms) } : {}) }
}
