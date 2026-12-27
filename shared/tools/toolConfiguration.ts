// SPDX-License-Identifier: MPL-2.0
import { COMPUTER_USE_TOOL_NAMES } from '../computer-use/computerUseTools'
import { isExplicitNonPatchModel, supportsNativeApplyPatchModel } from '../providers/modelIdentity'
import { resolveBuiltinToolLogicalName } from './builtinToolWireNames'

/** These are stable configuration IDs, not necessarily the model-facing names. */
export const ADDITIONAL_SESSION_TOOL_NAMES = ['apply_patch', 'schedule'] as const
export const SESSION_CONFIGURABLE_TOOL_NAMES = [
  ...ADDITIONAL_SESSION_TOOL_NAMES,
  'publish_ui', 'inspect_runtime', 'control_runtime', 'spawn_agent', 'start_workflow', 'create_goal', 'update_settings', 'configure_service', 'configure_provider',
  'configure_agent', 'manage_model_library', 'manage_local_models', 'manage_plugins', 'manage_skills', 'skills_read', 'run_code',
] as const

export const LIFECYCLE_TOOL_NAMES: readonly string[] = [
  'wait_agent', 'interrupt_agent', 'send_agent_message', 'wait_workflow', 'control_workflow', 'get_goal', 'update_goal', 'read_program_result', 'wait_for_tools',
]

/** Companion discovery tools governed by a single user-facing toggle. */
export const COMPANION_HIDDEN_TOOL_NAMES: readonly string[] = [
  'skills_list',
]

export const TOOL_PRESENTATION_GROUPS = {
  files: ['glob_files', 'search_files', 'file_read', 'view_image', 'media_read', 'extract_keyframes', 'deliver_artifact', 'publish_ui', 'inspect_runtime', 'control_runtime', 'generate_image', 'generate_video', 'generate_audio', 'generate_3d', 'transcribe_media', 'file_write', 'file_edit', 'apply_patch', 'file_move', 'file_delete'],
  commands: ['live_watch', 'run_command', 'task_output', ...COMPUTER_USE_TOOL_NAMES],
  web: ['web_search', 'web_fetch', 'browser', 'present_browser'],
  collaboration: ['spawn_agent', 'wait_agent', 'interrupt_agent', 'send_agent_message', 'start_workflow', 'wait_workflow', 'control_workflow'],
  management: ['update_settings', 'configure_service', 'configure_provider', 'configure_agent', 'manage_model_library', 'manage_local_models', 'manage_plugins', 'manage_skills'],
  orchestration: ['wait_for_tools', 'run_code', 'read_program_result', 'skills_read', 'ask_user_question', 'todo_write', 'get_goal', 'create_goal', 'update_goal', 'schedule'],
} as const

const OPT_IN_SESSION_TOOL_NAMES: ReadonlySet<string> = new Set([
  'manage_local_models',
])

export function supportsNativePatchToolRoute(
  provider?: string | null,
  model?: string | null,
): boolean {
  const normalizedProvider = provider?.trim().toLowerCase()
  const isOpenAIRoute = normalizedProvider === 'openai' || normalizedProvider === 'openai-codex'
  const normalizedModel = model?.trim()
  if (normalizedModel) {
    if (supportsNativeApplyPatchModel(normalizedModel)) return true
    if (isOpenAIRoute) return !isExplicitNonPatchModel(normalizedModel)
    return false
  }
  return isOpenAIRoute
}

export function isSessionToolSelected(
  name: string,
  choices?: Readonly<Record<string, boolean>>,
  options?: Readonly<{ provider?: string | null; model?: string | null }>,
): boolean {
  const logicalName = resolveBuiltinToolLogicalName(name)
  if (logicalName === 'apply_patch') {
    if (choices?.[logicalName] !== undefined) return choices[logicalName] === true
    return supportsNativePatchToolRoute(options?.provider, options?.model)
  }
  if (logicalName === 'inspect_runtime' || logicalName === 'control_runtime') {
    return choices?.publish_ui !== false && choices?.[logicalName] !== false
  }
  if (logicalName === 'skills_list') {
    if (choices?.skills_list !== undefined) return choices.skills_list === true
    return choices?.skills_read !== false
  }
  if (logicalName === 'schedule') {
    if (choices?.schedule !== undefined) return choices.schedule !== false
    if (choices && choices.schedule_create === false && choices.schedule_list === false && choices.schedule_update === false) {
      return false
    }
    return true
  }
  if (OPT_IN_SESSION_TOOL_NAMES.has(logicalName)) return choices?.[logicalName] === true
  return choices?.[logicalName] !== false
}

/** Source-qualified preference only; it never supplies discovery or execution authority. */
export function mcpToolPreferenceKey(serverId: string, toolName: string): string {
  return `mcp-tool:${JSON.stringify([serverId, toolName])}`
}
