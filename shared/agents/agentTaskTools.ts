// SPDX-License-Identifier: MPL-2.0
export const AGENT_TASK_TOOL_NAMES = ['spawn_agent', 'wait_agent', 'interrupt_agent', 'send_agent_message'] as const
export type AgentTaskToolName = typeof AGENT_TASK_TOOL_NAMES[number]
export const AGENT_REPORT_PRIORITIES = ['progress', 'finding', 'alert'] as const
export type AgentReportPriority = typeof AGENT_REPORT_PRIORITIES[number]
export function isAgentReportPriority(value: unknown): value is AgentReportPriority {
  return AGENT_REPORT_PRIORITIES.some(priority => priority === value)
}
export const SUBAGENT_DISPATCH_AUTHORIZATION = 'Dispatch directly with explicit user authorization or in the coordinator role. Otherwise, for independent investigations, research or implementation slices, explain why and how to split the work and wait for consent. Use ask_user_question when available. Handle browser and desktop interactions, targeted lookups and tightly coupled small changes in the current session unless the user requests delegation.'
export interface AgentTaskProfileOption { readonly id: string; readonly name: string; readonly role: string; readonly provider: string; readonly model?: string; readonly modelSource?: 'parent_session' | 'subagent_profile'; readonly thinkingTier?: string; readonly contextTurns?: number }
export const AGENT_TASK_TOOL_DESCRIPTIONS: Readonly<Record<AgentTaskToolName, string>> = {
  spawn_agent: `Start a native subtask (title + prompt) or continue an existing one (task_id + prompt). ${SUBAGENT_DISPATCH_AUTHORIZATION} Inherits workspace, provider, model and parent permissions. Use context_mode="fork" to reuse relevant parent context on the same model route, isolation="worktree" for an isolated Git worktree, or profile_id for a configured role. Await results via inspect_agent_tasks.`,
  wait_agent: 'Wait for a subtask or omit task_id to list. Check task.executions[] by execution_id. A report can return early while work continues. Read indexed reports with report_ref.',
  interrupt_agent: 'Interrupt an active child execution (requires task_id and execution_id) while retaining partial history.',
  send_agent_message: 'Steer an active child with task_id, execution_id and message. From a child, send a concise user-visible update to your parent with report and message only. Reports do not finish the task.',
}

function summarizeSubagentProfileOption(profile: AgentTaskProfileOption): string {
  const modelNote = profile.modelSource === 'subagent_profile' && profile.model
    ? `${profile.provider ? `${profile.provider}/` : ''}${profile.model}`
    : 'inherit parent model'
  return `${profile.id} (${profile.name}): ${profile.role} [${modelNote}]`
}

export function buildAgentTaskToolDescription(
  name: AgentTaskToolName,
  profiles?: readonly AgentTaskProfileOption[],
  profileError?: string,
): string {
  const base = AGENT_TASK_TOOL_DESCRIPTIONS[name]
  if (name !== 'spawn_agent') return base
  if (profileError) {
    return `${base} Configured subagents could not be read: ${profileError}. Named configurations are unavailable; ordinary delegation without profile_id still inherits the parent.`
  }
  if (!profiles?.length) return base
  return [
    base,
    'Configured subagent roles (pass profile_id):',
    ...profiles.map(profile => `- ${summarizeSubagentProfileOption(profile)}`),
  ].join('\n')
}

// Provider schemas must be JSON trees; each field owns its schema object.
const text = () => ({ type: 'string', minLength: 1 } as const)
export function createAgentTaskToolParameters(name: AgentTaskToolName, profiles?: readonly AgentTaskProfileOption[]) {
  const profileDescription = 'Optional enabled subagent profile ID (omit to inherit parent).'
    + (profiles?.length ? ` Available IDs: ${profiles.map(item => `${item.id} (${item.name})`).join(', ')}.` : '')
  const isolationDescription = 'New-task workspace isolation: "inherit" (default) or "worktree" (single-root Git). Omit with task_id.'
  const contextModeDescription = 'New-task parent context handoff: "fresh" (default clean slate), "fork" (same-route prefix & prompt-cache reuse, including completed tool steps in the active turn), or "portable" (sanitized cross-route history). Omit with task_id.'
  const outputSchemaDescription = 'Optional strict JSON object schema string requiring validated structured final output.'
  const properties: Record<string, unknown> = name === 'spawn_agent'
    ? {
        title: { ...text(), description: 'Required for a new task. Omit when continuing with task_id.' },
        prompt: { ...text(), description: 'Complete delegated assignment or continuation.' },
        task_id: { ...text(), description: 'Existing task to continue; omit to create a new task.' },
        profile_id: { ...text(), description: profileDescription },
        isolation: { type: 'string', enum: ['inherit', 'worktree'], description: isolationDescription },
        context_mode: { type: 'string', enum: ['fresh', 'fork', 'portable'], description: contextModeDescription },
        output_schema: { ...text(), description: outputSchemaDescription },
      }
    : name === 'send_agent_message' ? { task_id: text(), execution_id: text(), message: text(), report: { type: 'string', enum: [...AGENT_REPORT_PRIORITIES] } }
    : name === 'wait_agent' ? { task_id: text(), execution_id: text(), timeout_ms: { type: 'integer', minimum: 0, description: 'Default 30000 for one task; zero reads current status. Without task_id, return a list immediately.' }, report_ref: text(), cursor: text() }
    : { task_id: text(), execution_id: text() }
  const required = name === 'spawn_agent' ? ['prompt'] : name === 'send_agent_message' ? ['message'] : name === 'interrupt_agent' ? ['task_id', 'execution_id'] : []
  return { type: 'object', properties, required, additionalProperties: false } as const
}
export function parseAgentTaskToolArguments(name: AgentTaskToolName, value: unknown): Record<string, string | number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>, schema = createAgentTaskToolParameters(name)
  if (Object.keys(row).some(key => row[key] !== undefined && !Object.hasOwn(schema.properties, key))
    || schema.required.some(key => row[key] === undefined || row[key] === null)) return null
  const normalized: Record<string, string | number> = {}
  for (const [key, item] of Object.entries(row)) {
    if (item === undefined || item === null) continue
    if (key === 'timeout_ms') {
      if (!Number.isSafeInteger(item) || Number(item) < 0) return null
      normalized[key] = Number(item)
    } else if (key === 'isolation') {
      if (item !== 'inherit' && item !== 'worktree') return null
      normalized[key] = item
    } else if (key === 'context_mode') {
      if (item !== 'fresh' && item !== 'fork' && item !== 'portable') return null
      normalized[key] = item
    } else if (typeof item === 'string' && item.trim()) {
      normalized[key] = item
    } else return null
  }
  if (name === 'spawn_agent' && (normalized.task_id ? normalized.title !== undefined || normalized.profile_id !== undefined || normalized.isolation !== undefined || normalized.context_mode !== undefined : normalized.title === undefined)) return null
  if (name === 'wait_agent' && normalized.execution_id !== undefined && normalized.task_id === undefined) return null
  if (name === 'send_agent_message' && (normalized.report === undefined
    ? !normalized.task_id || !normalized.execution_id
    : !isAgentReportPriority(normalized.report) || normalized.task_id !== undefined || normalized.execution_id !== undefined)) return null
  if (name === 'wait_agent' && (normalized.report_ref
    ? normalized.task_id !== undefined || normalized.timeout_ms !== undefined
    : normalized.cursor !== undefined)) return null
  return normalized
}
