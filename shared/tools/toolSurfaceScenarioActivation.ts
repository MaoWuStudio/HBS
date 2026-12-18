// SPDX-License-Identifier: MPL-2.0
import type { RuntimeToolSurfaceScenario } from './runtimeToolSurfaceCompiler'
import type { ToolSurfaceEntryContext } from '../chat/workbenchMessageProtocol'
export type ToolSurfaceScenarioActivationReasonCode =
  | 'PLAN_MODE_REQUESTED'
  | 'CODING_DEFAULT'

export interface ToolSurfaceScenarioActivation {
  requestedScenario: 'coding' | 'plan-mode'
  effectiveScenario: RuntimeToolSurfaceScenario
  reasonCodes: ToolSurfaceScenarioActivationReasonCode[]
}

export function createToolSurfaceEntryContext(input: {
  planMode: boolean
}): ToolSurfaceEntryContext | undefined {
  const planMode = input.planMode === true
  return planMode ? { planMode: true } : undefined
}

export function normalizeToolSurfaceEntryContext(value: unknown): ToolSurfaceEntryContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const input = value as Record<string, unknown>
  return {
    ...(input.planMode === true ? { planMode: true } : {}),
  }
}

export function resolveToolSurfaceScenarioActivation(input: {
  entryContext: ToolSurfaceEntryContext
}): ToolSurfaceScenarioActivation {
  if (input.entryContext.planMode === true) {
    return {
      requestedScenario: 'plan-mode',
      effectiveScenario: 'plan-mode',
      reasonCodes: ['PLAN_MODE_REQUESTED'],
    }
  }
  return {
    requestedScenario: 'coding',
    effectiveScenario: 'coding',
    reasonCodes: ['CODING_DEFAULT'],
  }
}
