// SPDX-License-Identifier: MPL-2.0
export const GET_CHAT_GOAL_TOOL_NAME = 'get_goal' as const
export const CREATE_CHAT_GOAL_TOOL_NAME = 'create_goal' as const
export const UPDATE_CHAT_GOAL_TOOL_NAME = 'update_goal' as const
export const GET_CHAT_GOAL_DESCRIPTION = 'Read this conversation\'s active goal (objective, criteria, progress, status, id, intentRevision), or null if none.'
export const CREATE_CHAT_GOAL_DESCRIPTION = 'Create a persistent goal when the user requests /goal, explicitly asks for a continuing goal, or confirms a Goal proposal. When proposing a Goal for work requiring sustained verification across turns, explain why and wait for explicit consent. Use ask_user_question when available. Handle ordinary multi-step work within the current turn. If the goal already exists, use get_goal and update_goal.'
export const UPDATE_CHAT_GOAL_DESCRIPTION = 'Update the active goal: report progress/waiting/achieved with summary, or apply an explicit human pause/resume/end/edit control using goalId and intentRevision from get_goal.'

export interface ChatGoalModelCreate {
  readonly objective: string
  readonly completionCriteria?: string
}

export interface ChatGoalModelControl {
  readonly status: 'pause' | 'resume' | 'end' | 'edit'
  readonly goalId: string
  readonly intentRevision: number
  readonly objective?: string
  readonly completionCriteria?: string
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const updateFields = ['status', 'summary', 'goalId', 'intentRevision', 'objective', 'completionCriteria']

/** Optional provider fields may be filled with null; only the selected action's fields are applied. */
function optionalText(description: string) {
  return { anyOf: [{ type: 'string' }, { type: 'null' }], description } as const
}

export function parseChatGoalModelCreate(value: unknown): ChatGoalModelCreate | null {
  if (!record(value) || Object.keys(value).some(key => !['objective', 'completionCriteria'].includes(key))
      || typeof value.objective !== 'string' || !value.objective.trim()
      || value.completionCriteria != null && typeof value.completionCriteria !== 'string') return null
  return { objective: value.objective.trim(), ...(value.completionCriteria?.trim() ? { completionCriteria: value.completionCriteria.trim() } : {}) }
}

export function parseChatGoalModelControl(value: unknown): ChatGoalModelControl | null {
  if (!record(value) || !['pause', 'resume', 'end', 'edit'].includes(String(value.status))
      || Object.keys(value).some(key => !updateFields.includes(key))
      || typeof value.goalId !== 'string' || !value.goalId.trim() || value.goalId !== value.goalId.trim()
      || !Number.isSafeInteger(value.intentRevision) || Number(value.intentRevision) < 0) return null
  if (value.status !== 'edit') return { status: value.status as ChatGoalModelControl['status'], goalId: value.goalId, intentRevision: Number(value.intentRevision) }
  if (value.objective != null && typeof value.objective !== 'string'
      || value.completionCriteria != null && typeof value.completionCriteria !== 'string') return null
  const objective = typeof value.objective === 'string' ? value.objective.trim() : ''
  const completionCriteria = typeof value.completionCriteria === 'string' ? value.completionCriteria.trim() : ''
  if (!objective && !completionCriteria) return null
  return { status: value.status as ChatGoalModelControl['status'], goalId: value.goalId, intentRevision: Number(value.intentRevision),
    ...(objective ? { objective } : {}), ...(completionCriteria ? { completionCriteria } : {}) }
}

export interface ChatGoalModelUpdate {
  readonly status: 'progress' | 'waiting' | 'achieved'
  readonly summary: string
}

export function parseChatGoalModelUpdate(value: unknown): ChatGoalModelUpdate | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !updateFields.includes(key))
      || !['progress', 'waiting', 'achieved'].includes(String(record.status))
      || typeof record.summary !== 'string' || !record.summary.trim()) return null
  return { status: record.status as ChatGoalModelUpdate['status'], summary: record.summary }
}

export function createChatGoalReadParameters() {
  return { type: 'object', properties: {}, additionalProperties: false } as const
}
export function createChatGoalCreateParameters() {
  return { type: 'object', properties: {
    objective: { type: 'string', minLength: 1, description: 'Concrete completion objective grounded in the user\'s explicit goal request.' },
    completionCriteria: optionalText('Optional observable completion criteria grounded in the human request.'),
  }, required: ['objective'], additionalProperties: false } as const
}
export function createChatGoalUpdateParameters() {
  return { type: 'object', properties: {
    status: { type: 'string', enum: ['progress', 'waiting', 'achieved', 'pause', 'resume', 'end', 'edit'] },
    summary: optionalText('Required for progress, waiting and achieved: non-empty concrete progress, blocker, or achieved result and evidence. Unused for controls.'),
    goalId: optionalText('Required for pause, resume, end and edit: exact current id returned by get_goal. Unused for reports.'),
    intentRevision: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }], description: 'Required for controls: exact current intentRevision returned by get_goal. Unused for reports.' },
    objective: optionalText('Replacement objective, only for edit. Empty or null is omitted.'),
    completionCriteria: optionalText('Replacement completion criteria, only for edit. Empty or null is omitted; supply at least one meaningful replacement.'),
  }, required: ['status'], additionalProperties: false } as const
}
