// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_WORKSPACE_FILE_STALE_GATED_CAPABILITY_NAMES = [
  'file_write',
  'file_edit',
] as const

export const RUNTIME_WORKSPACE_FILE_COMMAND_CAPABILITY_NAMES = [
  'document.register_output',
] as const

const RUNTIME_WORKSPACE_FILE_STALE_GATED_CAPABILITY_NAME_SET = new Set<string>(
  RUNTIME_WORKSPACE_FILE_STALE_GATED_CAPABILITY_NAMES,
)

const RUNTIME_WORKSPACE_FILE_COMMAND_CAPABILITY_NAME_SET = new Set<string>(
  RUNTIME_WORKSPACE_FILE_COMMAND_CAPABILITY_NAMES,
)

export function isRuntimeWorkspaceFileStaleGatedCapabilityName(name: string): boolean {
  return RUNTIME_WORKSPACE_FILE_STALE_GATED_CAPABILITY_NAME_SET.has(name.trim())
}

export function isRuntimeWorkspaceFileCommandCapabilityName(name: string): boolean {
  return RUNTIME_WORKSPACE_FILE_COMMAND_CAPABILITY_NAME_SET.has(name.trim())
}
