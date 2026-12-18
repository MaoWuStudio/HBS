// SPDX-License-Identifier: MPL-2.0
export type MethodSkillFocusMode = 'create' | 'edit' | 'manage'
export type MethodSkillFocusTargetScope = 'system' | 'profile' | 'workspace'

export interface MethodSkillFocusRequest {
  mode?: MethodSkillFocusMode
  skillId?: string
  targetScope?: MethodSkillFocusTargetScope
  slotId?: string
  slotIds?: string[]
  requestId?: string
}

export const AGENT_WORKBENCH_STORAGE_KEY = 'hongbaoshu.agent-workbench.v1'
export const METHOD_SKILL_FOCUS_EVENT = 'hbs:method-skill-focus'

function createRequestId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function readAgentWorkbenchStorageRecord(): Record<string, unknown> {
  if (typeof window === 'undefined') {
    return {}
  }

  try {
    const parsed = JSON.parse(window.localStorage.getItem(AGENT_WORKBENCH_STORAGE_KEY) ?? '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

export function acknowledgeMethodSkillFocus(requestId: string): void {
  const current = readAgentWorkbenchStorageRecord()
  const pending = current.methodSkillFocus
  if (!pending || typeof pending !== 'object' || !('requestId' in pending) || pending.requestId !== requestId) return
  delete current.methodSkillFocus
  window.localStorage.setItem(AGENT_WORKBENCH_STORAGE_KEY, JSON.stringify(current))
}

export function requestMethodSkillFocus(
  mode: MethodSkillFocusMode,
  skillId?: string,
  options?: {
    targetScope?: MethodSkillFocusTargetScope
    slotId?: string
    slotIds?: readonly string[]
  },
): MethodSkillFocusRequest | null {
  if (typeof window === 'undefined') {
    return null
  }

  const request: MethodSkillFocusRequest = {
    mode,
    ...(skillId ? { skillId } : {}),
    ...(options?.targetScope ? { targetScope: options.targetScope } : {}),
    ...(options?.slotId ? { slotId: options.slotId } : {}),
    ...(options?.slotIds?.length ? { slotIds: [...options.slotIds] } : {}),
    requestId: createRequestId(),
  }
  const current = readAgentWorkbenchStorageRecord()

  window.localStorage.setItem(AGENT_WORKBENCH_STORAGE_KEY, JSON.stringify({
    ...current,
    section: 'methods',
    methodSkillFocus: request,
  }))
  window.dispatchEvent(new CustomEvent(METHOD_SKILL_FOCUS_EVENT, { detail: request }))

  return request
}
