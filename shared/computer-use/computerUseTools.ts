// SPDX-License-Identifier: MPL-2.0
export const COMPUTER_USE_WINDOW_MANAGE_TOOL_NAME = 'window_manage'
export const COMPUTER_USE_OBSERVE_TOOL_NAME = 'observe'
export const COMPUTER_USE_INSPECT_VISUAL_TOOL_NAME = 'inspect_visual'
export const COMPUTER_USE_ACT_TOOL_NAME = 'act'

export const COMPUTER_USE_TOOL_NAMES = [
  COMPUTER_USE_WINDOW_MANAGE_TOOL_NAME,
  COMPUTER_USE_OBSERVE_TOOL_NAME,
  COMPUTER_USE_INSPECT_VISUAL_TOOL_NAME,
  COMPUTER_USE_ACT_TOOL_NAME,
] as const

export type ComputerUseToolName = typeof COMPUTER_USE_TOOL_NAMES[number]

export function isComputerUseToolName(value: unknown): value is ComputerUseToolName {
  return typeof value === 'string' && (COMPUTER_USE_TOOL_NAMES as readonly string[]).includes(value)
}

export const COMPUTER_USE_TOOL_DESCRIPTIONS: Readonly<Record<ComputerUseToolName, string>> = Object.freeze({
  window_manage: 'List desktop windows with pagination, request focus, restore or launch an app. Use the active platform schema for additional operations.',
  observe: 'Inspect accessible controls and states using @snapshot_id:seq refs, or view an authorized screen share. Inspect subtrees with root_ref.',
  inspect_visual: 'Crop an observed region or control, record a Windows window or region, or request a session-authorized camera clip for media_read.',
  act: 'Perform a single action or batch on the observed target. Prefer accessibility actions and verify the result before continuing.',
})

export interface ComputerUseToolDefinition {
  name: ComputerUseToolName
  description: string
  parameters: Record<string, unknown>
}
