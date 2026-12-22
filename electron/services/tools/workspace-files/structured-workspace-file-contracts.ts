// SPDX-License-Identifier: MPL-2.0
import { createNativeBuiltinRuntimeToolName } from '@shared/commands/nativeRuntimeToolNameContract'

export type StructuredWorkspaceToolName =
  | 'file_read'
  | 'media_read'
  | 'extract_keyframes'
  | 'view_image'
  | 'deliver_artifact'
  | 'list_files'
  | 'glob_files'
  | 'search_files'
  | 'file_write'
  | 'file_edit'
  | 'file_move'
  | 'file_delete'
  | 'file_rename'
  | 'document.register_output'
  | 'create_destructive_action_candidate'
  | 'inspect_destructive_action_coverage'
  | 'web_fetch'
  | 'web_search'
  | 'run_command'
  | 'task_output'
  | 'command_status'
  | 'inspect_background_command'
  | 'extend_background_command'

export const NATIVE_RUNTIME_EXECUTOR_TOOL_NAMES_FOR_PROMPT = {
  fileWrite: createNativeBuiltinRuntimeToolName('write'),
  fileEdit: createNativeBuiltinRuntimeToolName('edit'),
  searchFiles: createNativeBuiltinRuntimeToolName('grep'),
  runCommand: createNativeBuiltinRuntimeToolName('run_command'),
} as const

export type WorkspaceWriteReadbackStatus = 'content_match' | 'metadata_match' | 'metadata_only'

export const MAX_STRUCTURED_LIST_ENTRIES = 500

export { MAX_WORKSPACE_GLOB_RESULTS as MAX_STRUCTURED_GLOB_RESULTS } from '@shared/tools/workspaceGlobResult'

// Search output follows the requested result window. A wall-clock budget is
// optional and caller-selected; reaching it preserves observed matches.

export const STRUCTURED_SEARCH_ERROR_BUFFER_BYTES = 8 * 1024

export const STRUCTURED_FILE_READ_DEFAULT_WINDOW_LINES = 400


export const STRUCTURED_SOURCE_COPY_MAX_BYTES = 32 * 1024 * 1024

export const STRUCTURED_SOURCE_COPY_HASH_MAX_WALL_MS = 500

export interface StructuredWorkspaceDocumentProjection {
  isExcluded(relativePath: string): boolean
}
