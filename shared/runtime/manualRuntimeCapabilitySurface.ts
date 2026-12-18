// SPDX-License-Identifier: MPL-2.0
/** Exact builtin names owned by the manual Main workspace dispatcher. */
export const MANUAL_RUNTIME_WORKSPACE_CAPABILITY_NAMES = Object.freeze([
  'list_files',
  'glob_files',
  'search_files',
  'file_read',
  'file_write',
  'file_edit',
  'file_move',
  'file_delete',
  'document.register_output',
] as const)

const MANUAL_RUNTIME_WORKSPACE_CAPABILITY_NAME_SET = new Set<string>(
  MANUAL_RUNTIME_WORKSPACE_CAPABILITY_NAMES,
)

export function isManualRuntimeWorkspaceCapabilityName(name: string): boolean {
  return MANUAL_RUNTIME_WORKSPACE_CAPABILITY_NAME_SET.has(name.trim())
}
