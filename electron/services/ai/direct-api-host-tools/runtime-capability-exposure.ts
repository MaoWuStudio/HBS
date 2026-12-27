// SPDX-License-Identifier: MPL-2.0
import { COMPUTER_USE_TOOL_NAMES, isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import { hasRequiredControlPlugin } from '../../host/control-tool-availability'

/**
 * Runtime capabilities with a complete Direct API Host execution path.
 * This is deliberately narrower than the canonical native-tool registry:
 * catalog visibility follows the owning Host executor, not a capability's
 * persisted `executable` claim or the Codex command-sandbox feature set.
 */
const DIRECT_API_HOST_IMPLEMENTED_RUNTIME_CAPABILITY_NAMES = new Set<string>([
  'browser',
  'present_browser',
  ...COMPUTER_USE_TOOL_NAMES,
  'deliver_artifact',
  'generate_image',
  'generate_video',
  'generate_audio',
  'generate_3d',
  'transcribe_media',
  'run_command',
  'task_output',
  CLARIFICATION_TOOL_NAME,
  'list_files',
  'glob_files',
  'search_files',
  'file_read',
  'view_image',
  'live_watch',
  'media_read',
  'extract_keyframes',
  'web_search',
  'web_fetch',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
])

const DIRECT_API_HOST_WORKSPACE_BOUND_RUNTIME_CAPABILITY_NAMES = new Set<string>([
  'deliver_artifact',
  'run_command',
  'task_output',
  'list_files',
  'glob_files',
  'search_files',
  'file_read',
  'view_image',
  'media_read',
  'extract_keyframes',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
])

export function isDirectApiHostImplementedRuntimeCapabilityName(name: string): boolean {
  return DIRECT_API_HOST_IMPLEMENTED_RUNTIME_CAPABILITY_NAMES.has(name.trim())
}

export function isDirectApiHostWorkspaceBoundRuntimeCapabilityName(name: string): boolean {
  return DIRECT_API_HOST_WORKSPACE_BOUND_RUNTIME_CAPABILITY_NAMES.has(name.trim())
}

/** Includes Host web calls that need a Turn context, without granting filesystem access. */
export function isDirectApiHostContextBoundRuntimeCapabilityName(name: string): boolean {
  const trimmed = name.trim()
  return isDirectApiHostWorkspaceBoundRuntimeCapabilityName(trimmed)
    || trimmed === 'live_watch'
    || trimmed === 'web_search'
    || trimmed === 'web_fetch'
    || trimmed === 'browser'
    || trimmed === 'present_browser'
    || isComputerUseToolName(trimmed)
    || trimmed === 'generate_video'
    || trimmed === 'generate_audio'
    || trimmed === 'generate_3d'
    || trimmed === 'generate_image'
    || trimmed === 'transcribe_media'
}

export function selectDirectApiHostImplementedRuntimeCapabilities(
  capabilityEntries?: readonly RuntimeCapabilityEntry[],
  allowedTools?: readonly string[],
): RuntimeCapabilityEntry[] {
  const allowedToolSet = Array.isArray(allowedTools)
    ? new Set(allowedTools.filter((toolName) => typeof toolName === 'string' && toolName.trim()))
    : null

  return (capabilityEntries ?? []).filter((entry) => {
    const explicitlyAllowed = allowedToolSet?.has(entry.name) === true
      || allowedToolSet?.has(entry.id) === true
    return entry.kind !== 'mcp.tool'
      && hasRequiredControlPlugin(entry.name)
      && isDirectApiHostImplementedRuntimeCapabilityName(entry.name)
      && entry.enabled
      && entry.mounted
      && entry.audit.executable
      && (!allowedToolSet || explicitlyAllowed)
  })
}
